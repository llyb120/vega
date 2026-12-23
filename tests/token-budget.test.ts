import { workerOwner } from "./worker-fixture";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createApp, toNodeListener } from "h3";
import {
  DEFAULT_TOKEN_BUDGET_STATE,
  MAX_DAILY_COST_LIMIT_USD,
  MIN_DAILY_COST_LIMIT_USD,
  TOKEN_BUDGET_COST_TRIPPED_MESSAGE,
  TOKEN_BUDGET_ERROR_CODE,
  TOKEN_BUDGET_MAX_DAILY,
  TOKEN_BUDGET_MIN_DAILY,
  TOKEN_BUDGET_TOKENS_TRIPPED_MESSAGE,
  TOKEN_BUDGET_TRIPPED_MESSAGE,
  beijingDayWindow,
  computeTokenBudgetStatus,
  formatTokenBudgetTrippedMessage,
  formatTokenCountChinese,
  formatUsdAmount,
  nanosToUsd,
  normalizeTokenBudgetState,
  parseTokenBudgetPatch as sharedParseTokenBudgetPatch,
  summarizeTokenBudget,
  usdToNanos,
  validateDailyCostLimitUsd,
  validateDailyTokenLimit,
} from "../shared/token-budget";
import {
  TokenBudgetGuard,
  TokenBudgetTrippedError,
  isTokenBudgetTrippedError,
  parseTokenBudgetPatch,
} from "../server/core/token-budget";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Tools } from "../server/core/tools";
import { narrate } from "../server/core/narrator";
import { judgeGroupIntent } from "../server/core/group-dispatch";
import { verifyVaultUse } from "../server/core/vault-use";
import { runPolaris } from "../server/core/polaris";
import { generateTriggerScript } from "../server/core/trigger-script";
import { TownDramaEngine, normalizeBudgetLedger } from "../server/core/town-drama";
import { MemoryAuditor } from "../server/core/memory-audit";
import { redactSseEventForViewer } from "../server/core/user-config";
import { eventAllowed } from "../server/core/http-auth";
import { initialize } from "../server/core/application";
import authMiddleware from "../server/middleware/auth";
import apiHandler from "../server/routes/api/[...path]";
import { beijingTimestamp } from "../shared/time";

type MockRoute = (body: any, res: ServerResponse, req: IncomingMessage) => void;

async function mockLlmServer(t: TestContext, route: MockRoute) {
  let requests = 0;
  const server = createServer(async (req, res) => {
    requests++;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
    route(body, res, req);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, count: () => requests };
}

function jsonResponse(res: ServerResponse, data: any, status = 200) {
  res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(data));
}

function makeConfig(url: string, extra: Record<string, any> = {}) {
  return {
    model: "mock/fast",
    scenes: {
      lightweight: ["mock/fast"],
      coding: ["mock/fast"],
    },
    provider: {
      mock: {
        api: "openai-completions",
        baseURL: url,
        models: {
          fast: { limit: { context: 128000, output: 8192 } },
        },
      },
    },
    ...extra,
  };
}

async function createTestEngine(t: TestContext, dbPath = ":memory:", config?: Record<string, any>) {
  const store = await Store.open(dbPath);
  if (config) await store.put("config", config);
  await store.put("models.dev", { at: Date.now(), data: {} });
  const engine = await Engine.create(
    store,
    new Catalog(store, new Subscriptions(store, "")),
    new Chrome(store, new ChromeBridge(), ""),
  );
  engine.employee.closed = true;
  t.after(async () => {
    await engine.close();
    await store.close();
  });
  return { store, engine };
}

// ============================================================================
// 1. Shared validation, normalization, Beijing day boundary & formatting
// ============================================================================

test("shared token-budget validation, normalization, Beijing day boundaries & Chinese formatting", () => {
  assert.deepEqual(validateDailyTokenLimit(null), { ok: true, value: null });
  assert.deepEqual(validateDailyTokenLimit(""), { ok: true, value: null });
  assert.deepEqual(validateDailyTokenLimit("   "), { ok: true, value: null });
  assert.deepEqual(validateDailyTokenLimit(TOKEN_BUDGET_MIN_DAILY), { ok: true, value: 1 });
  assert.deepEqual(validateDailyTokenLimit(5_000_000), { ok: true, value: 5_000_000 });
  assert.deepEqual(validateDailyTokenLimit("250000"), { ok: true, value: 250000 });
  assert.deepEqual(validateDailyTokenLimit(TOKEN_BUDGET_MAX_DAILY), { ok: true, value: TOKEN_BUDGET_MAX_DAILY });

  for (const invalid of [
    0,
    -1,
    -100,
    1.5,
    NaN,
    Infinity,
    -Infinity,
    TOKEN_BUDGET_MAX_DAILY + 1,
    true,
    false,
    undefined,
    {},
    [],
    "0",
    "-10",
    "12.5",
    "abc",
  ]) {
    const res = validateDailyTokenLimit(invalid);
    assert.equal(res.ok, false, `expected invalid for ${String(invalid)}`);
  }

  assert.throws(() => parseTokenBudgetPatch({} as any), /dailyLimit|dailyCostLimitUsd/);
  assert.throws(() => parseTokenBudgetPatch({ dailyLimit: 100, extra: 1 } as any), /Unsupported/);
  assert.throws(() => parseTokenBudgetPatch({ dailyLimit: 0 } as any));
  assert.deepEqual(parseTokenBudgetPatch({ dailyLimit: null }), { dailyLimit: null });
  assert.deepEqual(parseTokenBudgetPatch({ dailyLimit: 1000 }), { dailyLimit: 1000 });
  assert.deepEqual(parseTokenBudgetPatch({ dailyCostLimitUsd: 12.5 }), { dailyCostLimitUsd: 12.5 });
  assert.deepEqual(parseTokenBudgetPatch({ dailyLimit: 5000, dailyCostLimitUsd: null }), {
    dailyLimit: 5000,
    dailyCostLimitUsd: null,
  });
  assert.deepEqual(sharedParseTokenBudgetPatch({ dailyCostLimitUsd: "0.0045" }), { dailyCostLimitUsd: 0.0045 });
  assert.throws(() => sharedParseTokenBudgetPatch({}), (err: any) => err.statusCode === 400);

  // Monetary budget validation, nanodollar conversion & USD formatting
  assert.equal(MAX_DAILY_COST_LIMIT_USD, 1_000_000);
  assert.equal(usdToNanos(0), 0);
  assert.equal(usdToNanos(-5), 0);
  assert.equal(usdToNanos(Number.NaN), 0);
  assert.equal(usdToNanos(0.1 + 0.2), 300_000_000);
  assert.equal(usdToNanos(12.34), 12_340_000_000);
  assert.equal(usdToNanos(MAX_DAILY_COST_LIMIT_USD), 1_000_000_000_000_000);
  assert.equal(Number.isSafeInteger(usdToNanos(MAX_DAILY_COST_LIMIT_USD)), true);
  assert.equal(nanosToUsd(0), 0);
  assert.equal(nanosToUsd(-10), 0);
  assert.equal(nanosToUsd(300_000_000), 0.3);
  assert.equal(nanosToUsd(4_500_000), 0.0045);

  assert.deepEqual(validateDailyCostLimitUsd(null), { ok: true, value: null });
  assert.deepEqual(validateDailyCostLimitUsd(""), { ok: true, value: null });
  assert.deepEqual(validateDailyCostLimitUsd("   "), { ok: true, value: null });
  assert.deepEqual(validateDailyCostLimitUsd(MIN_DAILY_COST_LIMIT_USD), { ok: true, value: 0.000001 });
  assert.deepEqual(validateDailyCostLimitUsd(0.0045), { ok: true, value: 0.0045 });
  assert.deepEqual(validateDailyCostLimitUsd("12.34"), { ok: true, value: 12.34 });
  assert.deepEqual(validateDailyCostLimitUsd(".5"), { ok: true, value: 0.5 });
  assert.deepEqual(validateDailyCostLimitUsd(12.3456789), { ok: true, value: 12.345679 });
  assert.deepEqual(validateDailyCostLimitUsd(MAX_DAILY_COST_LIMIT_USD), { ok: true, value: MAX_DAILY_COST_LIMIT_USD });
  for (const invalidCost of [
    0,
    -1,
    -0.01,
    1e-8,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    MAX_DAILY_COST_LIMIT_USD + 0.01,
    true,
    false,
    undefined,
    {},
    [],
    "0",
    "-5",
    "abc",
    "1e5",
    "$10",
  ]) {
    const res = validateDailyCostLimitUsd(invalidCost);
    assert.equal(res.ok, false, `expected invalid cost for ${String(invalidCost)}`);
  }

  assert.equal(formatUsdAmount(0), "$0.00");
  assert.equal(formatUsdAmount(12.34), "$12.34");
  assert.equal(formatUsdAmount(0.5), "$0.50");
  assert.equal(formatUsdAmount(0.0045), "$0.0045");
  assert.equal(formatUsdAmount(0.000001), "$0.000001");
  assert.equal(formatUsdAmount(1000), "$1,000.00");
  assert.equal(formatUsdAmount(-1.5), "-$1.50");

  assert.equal(formatTokenBudgetTrippedMessage("tokens"), TOKEN_BUDGET_TOKENS_TRIPPED_MESSAGE);
  assert.equal(formatTokenBudgetTrippedMessage("cost"), TOKEN_BUDGET_COST_TRIPPED_MESSAGE);
  assert.equal(formatTokenBudgetTrippedMessage(null), TOKEN_BUDGET_TRIPPED_MESSAGE);

  assert.deepEqual(normalizeTokenBudgetState(null), DEFAULT_TOKEN_BUDGET_STATE);
  assert.deepEqual(
    normalizeTokenBudgetState({
      dailyLimit: 0,
      dailyCostLimitUsd: -5,
      tripped: false,
      trippedAt: 12345,
      trippedDay: "2026-12-09",
      resumeDay: "bad-day",
      resumeOffset: 999,
      resumeCostOffsetNanos: 12345,
    }),
    DEFAULT_TOKEN_BUDGET_STATE,
  );
  // Backward-compatible legacy tripped state derives trippedMetric = "tokens" when trippedLimitTokens != null
  const legacyTripped = normalizeTokenBudgetState({
    dailyLimit: 1000,
    tripped: true,
    trippedAt: 12345,
    trippedDay: "2026-12-09",
    trippedUsedTokens: 1200,
    trippedLimitTokens: 1000,
  });
  assert.equal(legacyTripped.trippedMetric, "tokens");
  assert.equal(legacyTripped.dailyCostLimitUsd, null);
  assert.equal(legacyTripped.resumeCostOffsetNanos, 0);

  // Beijing midnight boundary: 2026-12-09 23:59:59.999 CST = 2026-12-09T15:59:59.999Z
  const beforeMidnight = Date.UTC(2026, 11, 9, 15, 59, 59, 999);
  const atMidnight = Date.UTC(2026, 11, 9, 16, 0, 0, 0);
  const win1 = beijingDayWindow(beforeMidnight);
  const win2 = beijingDayWindow(atMidnight);
  assert.equal(win1.dayKey, "2026-12-09");
  assert.equal(win2.dayKey, "2026-12-10");
  assert.equal(win1.nextResetAt, atMidnight);
  assert.equal(win2.dayStartAt, atMidnight);

  assert.equal(formatTokenCountChinese(0), "0");
  assert.equal(formatTokenCountChinese(5_000), "5,000");
  assert.equal(formatTokenCountChinese(15_000), "1.5 万");
  assert.equal(formatTokenCountChinese(5_000_000), "500 万");
  assert.equal(formatTokenCountChinese(120_000_000), "1.2 亿");

  const status = computeTokenBudgetStatus(
    {
      ...DEFAULT_TOKEN_BUDGET_STATE,
      dailyLimit: 1000,
      dailyCostLimitUsd: 5,
      tripped: true,
      trippedAt: 1234,
      trippedMetric: "tokens",
    },
    1200,
    1,
    beforeMidnight,
    { reportedNanos: 1_500_000_000, estimatedNanos: 500_000_000, totalCostNanos: 2_000_000_000, unknownCost: 1 },
  );
  assert.deepEqual(summarizeTokenBudget(status, false), { tripped: true, trippedAt: 1234 });
  assert.deepEqual(summarizeTokenBudget(status, true), {
    tripped: true,
    trippedAt: 1234,
    dailyLimit: 1000,
    effectiveUsed: 1200,
    todayTotal: 1200,
    dailyCostLimitUsd: 5,
    effectiveCostUsd: 2,
    todayCostUsd: 2,
    trippedMetric: "tokens",
  });
});

// ============================================================================
// 2. Auto-trip on reaching daily budget, multi-turn flush gate, & zero calls after trip
// ============================================================================

test("Engine auto-trips when daily usage hits limit and blocks subsequent turns & multi-turn loops with 0 upstream calls", async (t) => {
  let turn = 0;
  const llm = await mockLlmServer(t, (_body, res) => {
    turn++;
    if (turn === 1) {
      return jsonResponse(res, {
        model: "fast",
        usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 },
        choices: [{ finish_reason: "stop", message: { content: "reply-1" } }],
      });
    }
    if (turn === 2) {
      return jsonResponse(res, {
        model: "fast",
        usage: { prompt_tokens: 30, completion_tokens: 20, total_tokens: 50 },
        choices: [{ finish_reason: "stop", message: { content: "reply-2" } }],
      });
    }
    return jsonResponse(res, {
      model: "fast",
      usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
      choices: [{ finish_reason: "stop", message: { content: "should-not-run" } }],
    });
  });

  const { store, engine } = await createTestEngine(t, ":memory:", makeConfig(llm.url));
  const changedEvents: any[] = [];
  engine.events.on("event", (e) => {
    if (e.type === "token_budget_changed") changedEvents.push(e.data);
  });

  await engine.tokenBudget.saveLimit(100);
  const session = await store.newSession({ ownerId: "alice" });

  // Turn 1: 60 / 100 -> allowed
  await engine.run(session.id, { role: "user", text: "first" });
  await engine.providers.flushUsage();
  let status = await engine.tokenBudget.getStatus();
  assert.equal(status.tripped, false);
  assert.equal(status.todayTotal, 60);
  assert.equal(status.effectiveUsed, 60);
  assert.equal(status.remaining, 40);
  assert.equal(llm.count(), 1);

  // Turn 2: +50 => 110 / 100 -> completes Turn 2 and trips circuit breaker
  await engine.run(session.id, { role: "user", text: "second" });
  await engine.providers.flushUsage();
  status = await engine.tokenBudget.getStatus();
  assert.equal(status.tripped, true);
  assert.equal(status.todayTotal, 110);
  assert.equal(status.trippedUsedTokens, 110);
  assert.equal(status.trippedLimitTokens, 100);
  assert.equal(llm.count(), 2);
  assert.ok(changedEvents.some((ev) => ev.tripped === true));

  // Turn 3: blocked immediately with TokenBudgetTrippedError & 0 additional upstream requests
  await assert.rejects(
    () => engine.run(session.id, { role: "user", text: "third" }),
    (err: any) => {
      assert.ok(isTokenBudgetTrippedError(err));
      assert.equal(err.statusCode, 503);
      assert.equal(err.code, TOKEN_BUDGET_ERROR_CODE);
      assert.match(err.message, /熔断/);
      return true;
    },
  );
  assert.equal(llm.count(), 2, "must not make any upstream LLM call while tripped");
});

test("multi-turn tool loop flushes Turn 1 usage before Turn 2 and stops mid-turn once tripped", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "vega-tb-tool-"));
  t.after(() => rm(workDir, { recursive: true, force: true }));

  let callNum = 0;
  const llm = await mockLlmServer(t, (_body, res) => {
    callNum++;
    if (callNum === 1) {
      return jsonResponse(res, {
        model: "fast",
        usage: { prompt_tokens: 80, completion_tokens: 40, total_tokens: 120 },
        choices: [
          {
            finish_reason: "tool_calls",
            message: {
              content: "",
              tool_calls: [
                {
                  id: "call_1",
                  type: "function",
                  function: { name: "context_budget", arguments: "{}" },
                },
              ],
            },
          },
        ],
      });
    }
    return jsonResponse(res, {
      model: "fast",
      usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
      choices: [{ finish_reason: "stop", message: { content: "turn-2-should-never-run" } }],
    });
  });

  const { store, engine } = await createTestEngine(t, ":memory:", makeConfig(llm.url));
  await engine.tokenBudget.saveLimit(100);
  const session = await store.newSession({ ownerId: "alice", cwd: workDir });

  await assert.rejects(
    () => engine.run(session.id, { role: "user", text: "check budget then continue" }),
    (err: any) => isTokenBudgetTrippedError(err),
  );
  assert.equal(llm.count(), 1, "Turn 2 inside the same Engine.run loop must be blocked after Turn 1 tripped");
});

// ============================================================================
// 3. ALL auxiliary LLM entry points + external coding CLI + unscoped metering
// ============================================================================

test("all auxiliary LLM entry points and Tools.runCodingCLI are blocked with zero upstream calls when tripped, and unscoped calls are metered", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "vega-tb-aux-"));
  t.after(() => rm(workDir, { recursive: true, force: true }));

  const llm = await mockLlmServer(t, (_body, res) => {
    jsonResponse(res, {
      model: "fast",
      usage: { prompt_tokens: 60, completion_tokens: 60, total_tokens: 120 },
      choices: [{ finish_reason: "stop", message: { content: "ok" } }],
    });
  });

  const { store, engine } = await createTestEngine(
    t,
    ":memory:",
    makeConfig(llm.url, { codingExecutor: "codex" }),
  );
  await engine.tokenBudget.saveLimit(100);

  // Unscoped providers.chat() call (no usageScope) MUST still be metered and trip the budget!
  const cfg = await engine.systemConfig();
  const model = await engine.catalog.resolve(cfg, "mock/fast");
  await engine.providers.chat(model, "sys", [{ role: "user", text: "hi" }], [], AbortSignal.timeout(5000));
  await engine.providers.flushUsage();
  assert.equal(llm.count(), 1);
  assert.equal((await engine.tokenBudget.getStatus()).tripped, true, "unscoped call should meter under __system__ and trip");

  const callsAfterTrip = llm.count();

  // 1) Tools.runCodingCLI (codex & antigravity)
  const session = await store.newSession({ ownerId: "alice", cwd: workDir });
  const tools = await Tools.create(engine, session, await engine.config(session), new AbortController().signal, () => {});
  await assert.rejects(() => tools.runCodingCLI("codex", "fix bug"), (e) => isTokenBudgetTrippedError(e));
  await assert.rejects(() => tools.runCodingCLI("antigravity", "fix bug"), (e) => isTokenBudgetTrippedError(e));

  // 2) narrator & group intent
  await assert.rejects(
    () =>
      narrate(engine, {
        session: "",
        current: false,
        setup: "{}",
        members: [{ id: "e1", name: "小明", instruction: "" }],
        notes: async () => ({ since: [], carry: [] }),
        message: "hello",
        usage: { userId: "alice" },
        open: async () => "s-narrator",
      }),
    (e) => isTokenBudgetTrippedError(e),
  );
  await assert.rejects(
    () =>
      judgeGroupIntent(engine, {
        groupId: "g1",
        groupName: "测试群",
        targets: [{ id: "e1", name: "小明" }],
        authorName: "alice",
        text: "@小明 定位问题",
        usage: { userId: "alice" },
      }),
    (e) => isTokenBudgetTrippedError(e),
  );

  // 3) vault-use
  await assert.rejects(
    () =>
      verifyVaultUse(
        engine,
        { name: "cred", condition: "for example.com" },
        { purpose: "login", task: "open site", pages: [] },
        AbortSignal.timeout(5000),
        { userId: "alice" },
      ),
    (e) => isTokenBudgetTrippedError(e),
  );

  // 4) polaris
  await assert.rejects(
    () =>
      runPolaris({
        engine,
        config: cfg,
        cwd: workDir,
        root: workDir,
        task: "find foo",
        signal: AbortSignal.timeout(5000),
        usage: { userId: "alice" },
      }),
    (e) => isTokenBudgetTrippedError(e),
  );

  // 5) trigger-script (non-admin user still receives clear tripped error, NOT opaque redacted)
  await assert.rejects(
    () =>
      generateTriggerScript(
        engine,
        "alice",
        { prompt: "send webhook on message" },
        { validate: async () => ({ ok: true }) } as any,
        async () => ({ status: 200, ok: true, headers: {}, text: "" }),
      ),
    (e: any) => isTokenBudgetTrippedError(e) && /熔断/.test(e.message),
  );

  // 6) town-drama: graceful silent fallback to zero-token template (no throw, 0 upstream calls)
  const drama = new TownDramaEngine({
    store,
    providers: engine.providers,
    catalog: engine.catalog,
    config: () => engine.systemConfig(),
    emit: () => {},
  });
  const fakeTown: any = {
    vividness: "vivid",
    budget: normalizeBudgetLedger(undefined, "vivid", Date.now()),
    dramas: [],
    rumorBoard: { rumors: [], reactions: [] },
    tavernTopics: { topics: [] },
    chronicles: [],
  };
  await drama.generateStreetBubble({
    groupId: "g1",
    town: fakeTown,
    townHour: 10,
    actor: {
      employeeId: "e1",
      name: "小明",
      soul: { personality: "warm" } as any,
      mood: "calm" as any,
      world: { zone: "plaza", activity: "strolling" } as any,
    },
    paused: false,
    userId: "alice",
    verifyState: async () => true,
    onTokensUsed: async () => {},
  });

  // 7) memory-audit: graceful silent skip (0 upstream calls)
  const auditor = new MemoryAuditor({
    getEmployeeSnapshot: async () => ({
      id: "e1",
      ownerId: "alice",
      instruction: "be careful",
      memories: [
        {
          id: "m1",
          text: "some unverified note",
          status: "unverified",
          createdAt: Date.now() - 10_000,
          updatedAt: Date.now() - 10_000,
        } as any,
      ],
      sleeping: false,
      deleting: false,
      resetting: false,
    }),
    updateProfile: async () => true,
    listOwnerEmployeeIds: async () => ["e1"],
    getEffectivePrinciples: async () => "rule 1",
    getConfig: () => engine.systemConfig(),
    resolveModel: (c, sel) => engine.catalog.resolve(c, sel),
    chat: (m, sys, msgs, tdefs, sig, sc) =>
      engine.providers.chat(m, sys, msgs, tdefs as any, sig, undefined, undefined, undefined, false, sc, "memory-audit"),
  });
  const auditRes = await auditor.auditEmployeeNow("e1");
  assert.equal(auditRes?.audited ?? 0, 0);
  await auditor.close();

  assert.equal(llm.count(), callsAfterTrip, "NONE of the 7 auxiliary/CLI paths may hit upstream once tripped");
});

// ============================================================================
// 3b. Engine.batch() propagates TokenBudgetTrippedError instead of swallowing it
// ============================================================================

test("Engine.batch() rethrows TokenBudgetTrippedError from phase/auxiliary tool calls instead of swallowing into error receipt", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "vega-tb-batch-"));
  t.after(() => rm(workDir, { recursive: true, force: true }));

  const llm = await mockLlmServer(t, (_body, res) => {
    jsonResponse(res, {
      model: "fast",
      usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
      choices: [{ finish_reason: "stop", message: { content: "ok" } }],
    });
  });

  const { store, engine } = await createTestEngine(t, ":memory:", makeConfig(llm.url));
  await store.recordTokenUsage({ userId: "alice", at: Date.now(), input: 100, output: 100, total: 200 });
  await engine.tokenBudget.saveLimit(100);
  const trippedStatus = await engine.tokenBudget.getStatus();
  assert.equal(trippedStatus.tripped, true);

  const session = await store.newSession({ ownerId: "alice", cwd: workDir });
  const cfg = await engine.config(session);
  const model = await engine.catalog.resolve(cfg, "mock/fast");
  const tools = await Tools.create(engine, session, cfg, new AbortController().signal, () => {});

  // 1) Phase tool throwing TokenBudgetTrippedError inside Engine.batch()
  await assert.rejects(
    () =>
      engine.batch(
        tools,
        [{ id: "call_phase_1", name: "code_agent", arguments: { task: "edit file" } }],
        model,
        new Set(["code_agent"]),
        undefined,
        async () => {
          throw new TokenBudgetTrippedError(trippedStatus);
        },
      ),
    (err: any) => isTokenBudgetTrippedError(err) && err.statusCode === 503,
  );

  // 2) Polaris tool calling runPolaris() inside Engine.batch() with a distinct lightweight model
  const dualCfg = {
    model: "mock/main",
    scenes: {
      lightweight: ["mock/light"],
      coding: ["mock/main"],
    },
    provider: {
      mock: {
        api: "openai-completions",
        baseURL: llm.url,
        models: {
          main: { limit: { context: 128000, output: 8192 } },
          light: { limit: { context: 128000, output: 8192 } },
        },
      },
    },
  };
  await store.put("config", dualCfg);
  const dualEffective = await engine.config(session);
  const mainModel = await engine.catalog.resolve(dualEffective, "mock/main");
  const dualTools = await Tools.create(engine, session, dualEffective, new AbortController().signal, () => {});
  await assert.rejects(
    () =>
      engine.batch(
        dualTools,
        [{ id: "call_polaris_1", name: "polaris", arguments: { root: workDir, task: "locate files" } }],
        mainModel,
        new Set(["polaris"]),
      ),
    (err: any) => isTokenBudgetTrippedError(err) && err.statusCode === 503,
  );
  assert.equal(llm.count(), 0, "Engine.batch() must abort cleanly with 0 upstream calls");
});

// ============================================================================
// 3c. Concurrent file-backed SQLite WAL test: zero double-counting or drift
// ============================================================================

test("concurrent file-backed SQLite WAL usage writes & guard checks have zero double-counting or drift vs SQL", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "vega-tb-wal-"));
  const dbPath = join(dir, "wal.db");

  const store = await Store.open(dbPath);
  const now = beijingTimestamp(2026, 11, 9, 15, 0);
  const win = beijingDayWindow(now);
  const guard = new TokenBudgetGuard(store, { now: () => now });
  t.after(async () => {
    guard.detach();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  });

  await guard.saveLimit(100_000);

  // Interleave 40 concurrent writes with concurrent observeUsage / assertCanInvoke / getStatus / saveLimit
  const N = 40;
  const perRow = 15;
  const ops: Promise<unknown>[] = [];
  for (let i = 0; i < N; i++) {
    ops.push(
      store.recordTokenUsage({
        userId: i % 2 === 0 ? "alice" : "bob",
        at: now + i,
        input: 10,
        output: 5,
        total: perRow,
      }),
    );
    if (i % 3 === 0) ops.push(guard.observeUsage());
    if (i % 4 === 0) ops.push(guard.assertCanInvoke());
    if (i % 5 === 0) ops.push(guard.getStatus());
    if (i === 20) ops.push(guard.saveLimit(50_000));
  }
  await Promise.all(ops);

  const sqlTotals = await store.dailyTokenUsageTotals(win.dayStartAt, win.nextResetAt);
  const status = await guard.getStatus();
  assert.equal(sqlTotals.total, N * perRow, "SQL must hold exact total");
  assert.equal(status.todayTotal, sqlTotals.total, "guard todayTotal must exactly match SQL (no double-count/drift)");
  assert.equal(status.effectiveUsed, sqlTotals.total);
  assert.equal(status.tripped, false);

  // Second concurrent burst crossing a 700-token limit
  await guard.saveLimit(700);
  const burst: Promise<unknown>[] = [];
  for (let i = 0; i < 10; i++) {
    burst.push(
      store.recordTokenUsage({
        userId: "alice",
        at: now + 1000 + i,
        input: 15,
        output: 5,
        total: 20,
      }),
    );
    burst.push(guard.observeUsage().catch(() => {}));
  }
  await Promise.all(burst);
  await guard.observeUsage();

  const finalSql = await store.dailyTokenUsageTotals(win.dayStartAt, win.nextResetAt);
  const finalStatus = await guard.getStatus();
  assert.equal(finalSql.total, N * perRow + 10 * 20);
  assert.equal(finalStatus.todayTotal, finalSql.total, "post-trip guard total must exactly match SQL");
  assert.equal(finalStatus.tripped, true);
});

// ============================================================================
// 4. Sticky latch across restart, Beijing day rollover, limit changes & lowering limit
// ============================================================================

test("sticky latch survives restart, Beijing day rollover, and limit updates; lowering limit below effectiveUsed trips immediately", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "vega-tb-persist-"));
  const dbPath = join(dir, "persist.db");
  t.after(() => rm(dir, { recursive: true, force: true }));

  const day1Noon = beijingTimestamp(2026, 11, 9, 12, 0); // 2026-12-09 12:00 CST
  const day2Morning = beijingTimestamp(2026, 11, 10, 9, 0); // 2026-12-10 09:00 CST

  // Instance 1: record usage below limit, then lower limit -> immediate trip!
  {
    const store = await Store.open(dbPath);
    const guard = new TokenBudgetGuard(store, { now: () => day1Noon });
    await guard.saveLimit(500);
    await store.recordTokenUsage({ userId: "alice", at: day1Noon, input: 150, output: 100, total: 250 });
    assert.equal((await guard.getStatus()).tripped, false);

    // Lowering limit below current effectiveUsed (250 >= 200) immediately trips!
    const lowered = await guard.saveLimit(200);
    assert.equal(lowered.tripped, true);
    assert.equal(lowered.trippedDay, "2026-12-09");
    assert.equal(lowered.trippedUsedTokens, 250);
    assert.equal(lowered.trippedLimitTokens, 200);
    guard.detach();
    await store.close();
  }

  // Instance 2 (simulating server restart on NEXT Beijing day): MUST stay tripped!
  {
    const store = await Store.open(dbPath);
    const guard = new TokenBudgetGuard(store, { now: () => day2Morning });
    await guard.hydrate();
    assert.equal(guard.isTrippedSync(), true, "persisted tripped state must hydrate across restart");

    const day2Status = await guard.getStatus();
    assert.equal(day2Status.dayKey, "2026-12-10");
    assert.equal(day2Status.todayTotal, 0, "new Beijing day has 0 usage");
    assert.equal(day2Status.tripped, true, "tripped MUST NOT auto-clear across day rollover");
    await assert.rejects(() => guard.assertCanInvoke(), (e) => isTokenBudgetTrippedError(e));

    // Raising limit or setting unlimited (null) while tripped MUST NOT auto-clear tripped
    const raised = await guard.saveLimit(999_999);
    assert.equal(raised.tripped, true);
    const unlimited = await guard.saveLimit(null);
    assert.equal(unlimited.tripped, true);
    await assert.rejects(() => guard.assertCanInvoke(), (e) => isTokenBudgetTrippedError(e));

    // Restore a limit and manually resume on Day 2 -> baselineReset = false since todayTotal = 0 < 200
    await guard.saveLimit(200);
    const resumed = await guard.resume("admin");
    assert.equal(resumed.tripped, false);
    assert.equal(resumed.baselineReset, false);
    assert.equal(resumed.activeResumeOffset, 0);
    assert.equal(resumed.effectiveUsed, 0);
    assert.equal(resumed.remaining, 200);
    assert.equal(resumed.resumedBy, "admin");
    await guard.assertCanInvoke(); // allowed now!

    guard.detach();
    await store.close();
  }
});

// ============================================================================
// 5. Same-day manual resume baseline offset, re-trip, raised-limit resume & idempotency
// ============================================================================

test("same-day manual resume offsets baseline to grant fresh budget window, re-trips when exhausted, and is idempotent when not tripped", async (t) => {
  const store = await Store.open(":memory:");
  t.after(() => store.close());

  let currentNow = beijingTimestamp(2026, 11, 9, 14, 0);
  const guard = new TokenBudgetGuard(store, { now: () => currentNow });
  t.after(() => guard.detach());

  await guard.saveLimit(100);

  // Idempotent no-op when NOT tripped
  const noop = await guard.resume("admin");
  assert.equal(noop.tripped, false);
  assert.equal(noop.baselineReset, false);
  assert.equal(noop.resumedAt, null);

  // Spend 120 tokens -> trip
  await store.recordTokenUsage({ userId: "alice", at: currentNow, input: 100, output: 20, total: 120 });
  await guard.observeUsage();
  assert.equal((await guard.getStatus()).tripped, true);

  // Same-day manual resume without raising limit -> baselineReset = true, resumeOffset = 120
  const r1 = await guard.resume("admin");
  assert.equal(r1.tripped, false);
  assert.equal(r1.baselineReset, true);
  assert.equal(r1.todayTotal, 120);
  assert.equal(r1.activeResumeOffset, 120);
  assert.equal(r1.effectiveUsed, 0);
  assert.equal(r1.remaining, 100);
  await guard.assertCanInvoke();

  // Spend 60 more -> total 180, effective 60 < 100 -> still open
  await store.recordTokenUsage({ userId: "alice", at: currentNow + 1000, input: 50, output: 10, total: 60 });
  await guard.observeUsage();
  let st = await guard.getStatus();
  assert.equal(st.tripped, false);
  assert.equal(st.todayTotal, 180);
  assert.equal(st.effectiveUsed, 60);
  assert.equal(st.remaining, 40);
  await guard.assertCanInvoke();

  // Spend 50 more -> total 230, effective 110 >= 100 -> RE-TRIPS!
  await store.recordTokenUsage({ userId: "alice", at: currentNow + 2000, input: 40, output: 10, total: 50 });
  await guard.observeUsage();
  st = await guard.getStatus();
  assert.equal(st.tripped, true);
  assert.equal(st.todayTotal, 230);
  assert.equal(st.effectiveUsed, 110);
  await assert.rejects(() => guard.assertCanInvoke(), (e) => isTokenBudgetTrippedError(e));

  // Raise limit ABOVE todayTotal (e.g. 500 > 230), then resume -> baselineReset = false, remaining = 270
  await guard.saveLimit(500);
  assert.equal((await guard.getStatus()).tripped, true, "raising limit alone must not clear tripped");
  const r2 = await guard.resume("admin");
  assert.equal(r2.tripped, false);
  assert.equal(r2.baselineReset, false);
  assert.equal(r2.activeResumeOffset, 0);
  assert.equal(r2.todayTotal, 230);
  assert.equal(r2.effectiveUsed, 230);
  assert.equal(r2.remaining, 270);

  // Next Beijing day resets todayTotal & activeResumeOffset cleanly
  currentNow = beijingTimestamp(2026, 11, 10, 8, 0);
  const nextDay = await guard.getStatus();
  assert.equal(nextDay.dayKey, "2026-12-10");
  assert.equal(nextDay.todayTotal, 0);
  assert.equal(nextDay.activeResumeOffset, 0);
  assert.equal(nextDay.effectiveUsed, 0);
  assert.equal(nextDay.remaining, 500);
});

// ============================================================================
// 6. Employee scheduler pauses cleanly when tripped and wakes on manual resume
// ============================================================================

test("Employee scheduler pauses dispatch while tripped without fault penalty and resumes after manual start", async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), "vega-tb-emp-"));
  t.after(() => rm(workDir, { recursive: true, force: true }));

  const llm = await mockLlmServer(t, (_body, res) => {
    jsonResponse(res, {
      model: "fast",
      usage: { prompt_tokens: 15, completion_tokens: 10, total_tokens: 25 },
      choices: [{ finish_reason: "stop", message: { content: "done" } }],
    });
  });

  const { store, engine } = await createTestEngine(t, ":memory:", makeConfig(llm.url));
  engine.employee.closed = false;

  await workerOwner(store, "alice");
  const created = await engine.employee.create({ name: "预算测试员", cwd: workDir }, "alice");
  const emp = await engine.employee.for(created.id);

  // Pre-trip the budget before queueing a task
  await store.recordTokenUsage({ userId: "alice", at: Date.now(), input: 100, output: 100, total: 200 });
  await engine.tokenBudget.saveLimit(100);
  assert.equal(engine.tokenBudget.isTrippedSync(), true);

  const taskId = "task-budget-pause-1";
  await emp.update((s) => {
    s.tasks.push({
      id: taskId,
      text: "run queued work",
      status: "queued",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      nextCheckAt: 0,
      cwd: workDir,
    } as any);
  });

  // Tick while tripped MUST claim 0 tasks and leave task queued with 0 failures & no recovery
  const tickTripped = await emp.tick(Date.now());
  assert.equal(tickTripped.claimed, 0);
  assert.equal(llm.count(), 0);
  let task = await emp.findTask(taskId);
  assert.equal(task?.status, "queued");
  assert.equal(task?.failures || 0, 0);
  assert.equal(task?.recovery, undefined);

  // Manual resume clears tripped and wakes scheduler -> tick now claims the task!
  const resumed = await engine.tokenBudget.resume("admin");
  assert.equal(resumed.tripped, false);
  assert.equal(resumed.baselineReset, true);
  assert.equal(engine.tokenBudget.isTrippedSync(), false);

  const tickResumed = await emp.tick(Date.now());
  assert.equal(tickResumed.claimed, 1, "scheduler must resume dispatching queued tasks after manual resume");
  await engine.employee.waitIdle(5000);
  assert.ok(llm.count() >= 1);

  // Mid-task circuit-breaker trip: task pauses back to queued with 0 fault penalty and no recovery record
  const midTaskId = "task-budget-midtrip-1";
  await store.recordTokenUsage({ userId: "alice", at: Date.now(), input: 80, output: 0, total: 80 });
  await engine.tokenBudget.saveLimit(90); // effectiveUsed = 25 + 80 = 105 >= 90 -> tripped!
  // Simulate task already claimed just before trip by resetting cache briefly so tick claims, then run hits TokenBudgetTrippedError
  const prevIsTripped = emp.isBudgetPaused.bind(emp);
  (emp as any).isBudgetPaused = () => false;
  await emp.update((s) => {
    s.tasks.push({
      id: midTaskId,
      text: "mid-turn tripped work",
      status: "queued",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      nextCheckAt: 0,
      cwd: workDir,
    } as any);
  });
  const midTick = await emp.tick(Date.now());
  (emp as any).isBudgetPaused = prevIsTripped;
  assert.ok(midTick.claimed >= 1);
  await engine.employee.waitIdle(5000);
  const midTask = await emp.findTask(midTaskId);
  assert.equal(midTask?.status, "queued", "mid-task trip should pause task cleanly to queued");
  assert.equal(midTask?.failures || 0, 0, "mid-task trip must not increment failures");
  assert.equal(midTask?.recovery, undefined, "mid-task trip must not trigger fault recovery");
  assert.match(String(midTask?.queueReason || ""), /熔断/);

  engine.employee.closed = true;
});

// ============================================================================
// 7. Full HTTP API, Auth (403 non-admin / 200 admin), 503 fast-fail, Bootstrap & SSE redaction
// ============================================================================

test("HTTP E2E: admin token-budget endpoints, non-admin 403, 503 chat fast-fail, bootstrap & SSE redaction", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "vega-tb-http-"));
  const dbPath = join(dir, "http.db");
  const wsRoot = join(dir, "workspace");
  await mkdir(wsRoot, { recursive: true });
  const setupToken = "setup-token-budget-http-e2e-123456";

  const llm = await mockLlmServer(t, (_body, res) => {
    jsonResponse(res, {
      model: "fast",
      usage: { prompt_tokens: 60, completion_tokens: 60, total_tokens: 120 },
      choices: [{ finish_reason: "stop", message: { content: "hello from llm" } }],
    });
  });

  const prevEnv = {
    VEGA_DB: process.env.VEGA_DB,
    VEGA_TOKEN: process.env.VEGA_TOKEN,
    VEGA_WORKSPACE_ROOT: process.env.VEGA_WORKSPACE_ROOT,
    VEGA_CHROMIUM_EXTERNAL: process.env.VEGA_CHROMIUM_EXTERNAL,
    VEGA_PUBLIC_URL: process.env.VEGA_PUBLIC_URL,
  };
  process.env.VEGA_DB = dbPath;
  process.env.VEGA_TOKEN = setupToken;
  process.env.VEGA_WORKSPACE_ROOT = wsRoot;
  process.env.VEGA_CHROMIUM_EXTERNAL = "1";

  const h3App = createApp();
  h3App.use(authMiddleware);
  h3App.use("/api", apiHandler);
  const server = createServer(toNodeListener(h3App));
  await new Promise<void>((yes) => server.listen(0, "127.0.0.1", yes));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.VEGA_PUBLIC_URL = origin;

  const instance = await initialize("", "");
  instance.engine.employee.closed = true;
  await instance.store.put("models.dev", { at: Date.now(), data: {} });
  await instance.store.put("config", makeConfig(llm.url));

  t.after(async () => {
    await new Promise<void>((yes) => server.close(() => yes()));
    instance.eventsSocket.closeAll();
    instance.clientSockets.closeAll();
    await instance.engine.close();
    await instance.store.close();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(dir, { recursive: true, force: true });
  });

  const makeClient = (cookie: string, csrf: string) => {
    const req = async (path: string, method: "GET" | "POST", data?: any) => {
      const res = await fetch(`${origin}/api${path}`, {
        method,
        headers: {
          Cookie: cookie,
          Origin: origin,
          ...(method === "POST" ? { "X-CSRF-Token": csrf, "Content-Type": "application/json" } : {}),
        },
        body: method === "POST" ? JSON.stringify(data ?? {}) : undefined,
      });
      const body = await res.json().catch(() => null);
      return { status: res.status, body };
    };
    return { get: (p: string) => req(p, "GET"), post: (p: string, d?: any) => req(p, "POST", d) };
  };

  const setupRes = await fetch(`${origin}/api/auth/setup`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ setupToken, username: "admin", password: "admin-password-1234" }),
  });
  assert.equal(setupRes.status, 200);
  const adminJson = (await setupRes.json()) as any;
  const admin = makeClient(setupRes.headers.get("set-cookie")!.split(";")[0]!, adminJson.csrfToken);

  assert.equal((await admin.post("/users", { username: "alice", password: "alice-password-1234", role: "operator" })).status, 200);
  assert.equal((await admin.post("/users", { username: "reader", password: "reader-password-1234", role: "viewer" })).status, 200);

  const loginAs = async (username: string, password: string) => {
    const res = await fetch(`${origin}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify({ username, password }),
    });
    assert.equal(res.status, 200);
    const data = (await res.json()) as any;
    return { user: data.user, client: makeClient(res.headers.get("set-cookie")!.split(";")[0]!, data.csrfToken) };
  };
  const { user: aliceUser, client: alice } = await loginAs("alice", "alice-password-1234");
  const { user: readerUser, client: reader } = await loginAs("reader", "reader-password-1234");

  // Non-admins get 403 on all /api/token-budget* endpoints
  for (const nonAdmin of [alice, reader]) {
    assert.equal((await nonAdmin.get("/token-budget")).status, 403);
    assert.equal((await nonAdmin.post("/token-budget", { dailyLimit: 5000 })).status, 403);
    assert.equal((await nonAdmin.post("/token-budget/resume", {})).status, 403);
  }

  // Admin GET initial status & validation checks
  const initial = await admin.get("/token-budget");
  assert.equal(initial.status, 200);
  assert.equal(initial.body.dailyLimit, null);
  assert.equal(initial.body.tripped, false);

  assert.equal((await admin.post("/token-budget", { dailyLimit: 0 })).status, 400);
  assert.equal((await admin.post("/token-budget", { dailyLimit: -5 })).status, 400);
  assert.equal((await admin.post("/token-budget", { dailyLimit: 1.5 })).status, 400);
  assert.equal((await admin.post("/token-budget", { bogus: 1 })).status, 400);

  // Admin sets dailyLimit = 100
  const saved = await admin.post("/token-budget", { dailyLimit: 100 });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.dailyLimit, 100);
  assert.equal(saved.body.tripped, false);

  // Create session, employee, and group for alice
  const sessRes = await alice.post("/sessions", { cwd: wsRoot, title: "budget-chat" });
  assert.equal(sessRes.status, 200);
  const sessionId = sessRes.body.id;

  const empRes = await alice.post("/employees", { name: "小助手", cwd: wsRoot });
  assert.equal(empRes.status, 200);
  const employeeId = empRes.body.id;

  const grpRes = await alice.post("/groups", { name: "测试群", employeeIds: [employeeId] });
  assert.equal(grpRes.status, 200);
  const groupId = grpRes.body.id;

  // 1st message consumes 120 tokens (>= 100) -> completes and trips!
  const msg1 = await alice.post(`/sessions/${sessionId}/messages`, { text: "hello" });
  assert.equal(msg1.status, 200);
  // Wait for turn + usage flush
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && (instance.engine.active.has(sessionId) || !(await instance.engine.tokenBudget.getStatus()).tripped)) {
    await new Promise((r) => setTimeout(r, 20));
  }
  await instance.engine.providers.flushUsage();
  assert.equal((await admin.get("/token-budget")).body.tripped, true);
  assert.equal(llm.count(), 1);

  // Bootstrap & /auth/me?bootstrap=1: admin sees full summary, non-admin sees ONLY { tripped, trippedAt }
  const adminBoot = await admin.get("/bootstrap");
  assert.equal(adminBoot.status, 200);
  assert.equal(adminBoot.body.tokenBudget.tripped, true);
  assert.equal(adminBoot.body.tokenBudget.dailyLimit, 100);
  assert.equal(adminBoot.body.tokenBudget.todayTotal, 120);

  const aliceMeBoot = await alice.get("/auth/me?bootstrap=1");
  assert.equal(aliceMeBoot.status, 200);
  assert.equal(aliceMeBoot.body.bootstrap.tokenBudget.tripped, true);
  assert.equal(aliceMeBoot.body.tokenBudget.tripped, true);
  assert.equal("dailyLimit" in aliceMeBoot.body.bootstrap.tokenBudget, false, "non-admin must not see dailyLimit");
  assert.equal("todayTotal" in aliceMeBoot.body.bootstrap.tokenBudget, false, "non-admin must not see todayTotal");
  assert.equal("effectiveUsed" in aliceMeBoot.body.bootstrap.tokenBudget, false, "non-admin must not see effectiveUsed");

  // SSE allowlist & redaction check
  const rawSseEvent = {
    type: "token_budget_changed",
    data: await instance.engine.tokenBudget.getStatus(),
  };
  assert.equal(await eventAllowed(aliceUser, rawSseEvent), true);
  assert.equal(await eventAllowed(readerUser, rawSseEvent), true);
  const redactedSse = redactSseEventForViewer(rawSseEvent, false);
  assert.deepEqual(Object.keys(redactedSse.data).sort(), ["tripped", "trippedAt"]);
  assert.equal(redactedSse.data.tripped, true);
  const adminSse = redactSseEventForViewer(rawSseEvent, true);
  assert.equal(adminSse.data.dailyLimit, 100);

  // Fast-fail HTTP 503 with TOKEN_BUDGET_TRIPPED across all user chat & script generation endpoints!
  for (const [label, path, payload] of [
    ["session messages", `/sessions/${sessionId}/messages`, { text: "blocked" }],
    ["employee messages (awake)", `/employees/${employeeId}/messages`, { text: "blocked" }],
    ["group messages", `/groups/${groupId}/messages`, { text: "blocked" }],
    ["trigger script gen", "/me/triggers/generate-script", { prompt: "post to webhook" }],
  ] as const) {
    const res = await alice.post(path, payload);
    assert.equal(res.status, 503, `${label} must return 503 when tripped, got ${res.status}`);
    assert.equal(res.body?.data?.code, TOKEN_BUDGET_ERROR_CODE, `${label} missing TOKEN_BUDGET_TRIPPED code`);
    assert.equal(res.body?.data?.snapshot?.tripped, true, `${label} missing snapshot.tripped`);
    assert.equal("dailyLimit" in (res.body?.data?.snapshot || {}), false, `${label} must not leak dailyLimit`);
  }

  // Sleeping employee: settings control works while tripped, and /employees/:id/messages saves message with 200 & 0 LLM calls
  const sleepOn = await alice.post(`/employees/${employeeId}/control`, { action: "settings", sleeping: true });
  assert.equal(sleepOn.status, 200, "settings control must remain allowed while tripped");
  const sleepMsg = await alice.post(`/employees/${employeeId}/messages`, { text: "saved while sleeping" });
  assert.equal(sleepMsg.status, 200, "sleeping employee message must still save with 200");
  assert.equal(sleepMsg.body.sleeping, true);
  assert.equal((await alice.post(`/employees/${employeeId}/control`, { action: "settings", sleeping: false })).status, 200);

  // Schedule manual run (/employees/:id/schedules/:sid/run) fails fast with 503 while tripped
  const schedCreate = await alice.post(`/employees/${employeeId}/schedules`, {
    text: "daily check",
    repeat: { kind: "daily", time: "09:00" },
  });
  assert.equal(schedCreate.status, 200, `schedule create failed: ${JSON.stringify(schedCreate.body)}`);
  const schedId = schedCreate.body.id;
  const schedRun = await alice.post(`/employees/${employeeId}/schedules/${schedId}/run`, {});
  assert.equal(schedRun.status, 503, "manual schedule run must fail fast with 503 when tripped");
  assert.equal(schedRun.body?.data?.code, TOKEN_BUDGET_ERROR_CODE);

  // /employees/:id/control: stop is allowed while tripped; resume & redispatch fail fast with 503
  const empInst = await instance.engine.employee.for(employeeId);
  const ctrlTaskId = "task-ctrl-budget-1";
  await empInst.update((s) => {
    s.tasks.push({
      id: ctrlTaskId,
      text: "control check task",
      status: "queued",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      nextCheckAt: 0,
      cwd: wsRoot,
      group: { groupId, name: "测试群", requester: { kind: "user", id: aliceUser.id, name: "alice" }, byOwner: true },
    } as any);
  });
  const stopRes = await alice.post(`/employees/${employeeId}/control`, { action: "stop", id: ctrlTaskId });
  assert.equal(stopRes.status, 200, "stop control must remain allowed while tripped");
  for (const action of ["resume", "redispatch"] as const) {
    const empCtrl = await alice.post(`/employees/${employeeId}/control`, { action, id: ctrlTaskId });
    assert.equal(empCtrl.status, 503, `/employees/:id/control ${action} must fail fast with 503`);
    assert.equal(empCtrl.body?.data?.code, TOKEN_BUDGET_ERROR_CODE);
    const grpCtrl = await alice.post(`/groups/${groupId}/tasks/${employeeId}/${ctrlTaskId}`, { action });
    assert.equal(grpCtrl.status, 503, `/groups/:id/tasks ${action} must fail fast with 503`);
    assert.equal(grpCtrl.body?.data?.code, TOKEN_BUDGET_ERROR_CODE);
  }

  // Direct engine.groups.send() (used by clientChat & external-mcp): normal message rejects with TokenBudgetTrippedError, /new alone succeeds
  await assert.rejects(
    () => instance.engine.groups.send(aliceUser, groupId, { text: "direct group send while tripped" }),
    (err: any) => isTokenBudgetTrippedError(err) && err.statusCode === 503,
  );
  const groupNewAlone = await instance.engine.groups.send(aliceUser, groupId, { text: "/new" });
  assert.ok((groupNewAlone.seq ?? 0) > 0, "/new alone in group chat must still work while tripped");

  assert.equal(llm.count(), 1, "still zero additional upstream LLM calls while tripped");

  // Admin manually resumes -> same-day baselineReset=true, subsequent chat succeeds!
  const resumeRes = await admin.post("/token-budget/resume", {});
  assert.equal(resumeRes.status, 200);
  assert.equal(resumeRes.body.tripped, false);
  assert.equal(resumeRes.body.baselineReset, true);
  assert.equal(resumeRes.body.activeResumeOffset, 120);
  assert.equal(resumeRes.body.effectiveUsed, 0);

  const msgAfterResume = await alice.post(`/sessions/${sessionId}/messages`, { text: "resumed" });
  assert.equal(msgAfterResume.status, 200);
  const deadline2 = Date.now() + 5000;
  while (Date.now() < deadline2 && llm.count() < 2) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(llm.count(), 2, "LLM calls must work again after admin manual resume");
  await instance.engine.providers.flushUsage();

  // --- Monetary (USD) Budget HTTP E2E checks ---
  assert.equal((await admin.post("/token-budget", {})).status, 400);
  assert.equal((await admin.post("/token-budget", { dailyCostLimitUsd: 0 })).status, 400);
  assert.equal((await admin.post("/token-budget", { dailyCostLimitUsd: -1 })).status, 400);
  assert.equal((await admin.post("/token-budget", { dailyCostLimitUsd: 1_000_001 })).status, 400);
  assert.equal((await admin.post("/token-budget", { dailyCostLimitUsd: 5, extra: true })).status, 400);

  // Partial patch: set cost limit only -> preserves existing dailyLimit (100)
  const costOnly = await admin.post("/token-budget", { dailyCostLimitUsd: 1.5 });
  assert.equal(costOnly.status, 200);
  assert.equal(costOnly.body.dailyLimit, 100);
  assert.equal(costOnly.body.dailyCostLimitUsd, 1.5);

  // Partial patch: raise dailyLimit only -> preserves dailyCostLimitUsd (1.5)
  const tokenOnly = await admin.post("/token-budget", { dailyLimit: 50_000 });
  assert.equal(tokenOnly.status, 200);
  assert.equal(tokenOnly.body.dailyLimit, 50_000);
  assert.equal(tokenOnly.body.dailyCostLimitUsd, 1.5);

  // Dual patch: update both together (resume if currently tripped from msgAfterResume)
  if (tokenOnly.body.tripped) {
    await admin.post("/token-budget/resume", {});
  }
  const dualSaved = await admin.post("/token-budget", { dailyLimit: 100_000, dailyCostLimitUsd: 0.5 });
  assert.equal(dualSaved.status, 200);
  assert.equal(dualSaved.body.dailyLimit, 100_000);
  assert.equal(dualSaved.body.dailyCostLimitUsd, 0.5);
  assert.equal(dualSaved.body.tripped, false);

  // Record $0.75 spend (750,000,000 nanos, 100 tokens << 100,000) -> cost trips!
  await instance.store.recordTokenUsage({
    userId: aliceUser.id,
    at: Date.now(),
    input: 60,
    output: 40,
    total: 100,
    reportedNanos: 750_000_000,
  });
  await instance.engine.tokenBudget.observeUsage();

  // Admin bootstrap exposes cost fields; non-admin strictly sees { tripped, trippedAt }
  const adminCostBoot = await admin.get("/bootstrap");
  assert.equal(adminCostBoot.status, 200);
  assert.equal(adminCostBoot.body.tokenBudget.tripped, true);
  assert.equal(adminCostBoot.body.tokenBudget.trippedMetric, "cost");
  assert.equal(adminCostBoot.body.tokenBudget.dailyCostLimitUsd, 0.5);
  assert.equal(adminCostBoot.body.tokenBudget.todayCostUsd, 0.75);
  assert.equal(adminCostBoot.body.tokenBudget.effectiveCostUsd, 0.75);

  const aliceCostBoot = await alice.get("/bootstrap");
  assert.equal(aliceCostBoot.status, 200);
  assert.deepEqual(Object.keys(aliceCostBoot.body.tokenBudget).sort(), ["tripped", "trippedAt"]);
  assert.equal(aliceCostBoot.body.tokenBudget.tripped, true);

  // Non-admin chat fails fast with HTTP 503, cost tripped message, and zero leaked limits
  const blockedByCost = await alice.post(`/sessions/${sessionId}/messages`, { text: "blocked by cost" });
  assert.equal(blockedByCost.status, 503);
  assert.equal(blockedByCost.body?.data?.code, TOKEN_BUDGET_ERROR_CODE);
  assert.equal(blockedByCost.body?.data?.error, TOKEN_BUDGET_COST_TRIPPED_MESSAGE);
  assert.equal("dailyCostLimitUsd" in (blockedByCost.body?.data?.snapshot || {}), false);

  // Admin resume returns independent baseline reset flags (cost reset only, token NOT reset!)
  const costResumed = await admin.post("/token-budget/resume", {});
  assert.equal(costResumed.status, 200);
  assert.equal(costResumed.body.tripped, false);
  assert.equal(costResumed.body.baselineReset, true);
  assert.equal(costResumed.body.tokenBaselineReset, false);
  assert.equal(costResumed.body.costBaselineReset, true);
  assert.equal(costResumed.body.effectiveCostUsd, 0);
  assert.equal(costResumed.body.remainingCostUsd, 0.5);
  assert.equal(costResumed.body.activeResumeOffset, 0);
});

// ============================================================================
// 8. Daily Monetary (USD) Budget: exact nanodollar trip, dual OR-trip,
//    independent resume baselines, unknownCost tracking & day rollover
// ============================================================================

test("monetary budget uses exact integer nanodollar comparison, tracks unknownCost, and trips cost-only breaker", async (t) => {
  const store = await Store.open(":memory:");
  t.after(() => store.close());

  const now = beijingTimestamp(2026, 11, 9, 11, 0);
  const guard = new TokenBudgetGuard(store, { now: () => now });
  t.after(() => guard.detach());

  // Set ONLY monetary limit ($0.30 = 300,000,000 nanos); dailyLimit stays null!
  const saved = await guard.saveLimit({ dailyCostLimitUsd: 0.3 });
  assert.equal(saved.dailyLimit, null);
  assert.equal(saved.dailyCostLimitUsd, 0.3);
  assert.equal(saved.tripped, false);
  assert.equal(saved.remainingCostUsd, 0.3);
  assert.equal(saved.costPercent, 0);

  // Record 2 x $0.10 (reported + estimated) plus 1 unknown-cost row
  await store.recordTokenUsage({ userId: "alice", at: now, input: 100, output: 50, total: 150, reportedNanos: 100_000_000 });
  await store.recordTokenUsage({ userId: "bob", at: now + 1000, input: 80, output: 20, total: 100, estimatedNanos: 100_000_000 });
  await store.recordTokenUsage({ userId: "alice", at: now + 2000, input: 10, output: 10, total: 20 });
  await guard.observeUsage();
  await guard.assertCanInvoke();

  let st = await guard.getStatus();
  assert.equal(st.tripped, false);
  assert.equal(st.todayCostUsd, 0.2);
  assert.equal(st.todayReportedCostUsd, 0.1);
  assert.equal(st.todayEstimatedCostUsd, 0.1);
  assert.equal(st.todayUnknownCost, 1);
  assert.equal(st.effectiveCostUsd, 0.2);
  assert.equal(st.remainingCostUsd, 0.1);

  // Add 99,999,999 nanos (total 299,999,999 < 300,000,000): must NOT trip yet!
  // Also include both reportedNanos and estimatedNanos on this row to prove no double-counting!
  await store.recordTokenUsage({
    userId: "alice",
    at: now + 3000,
    input: 50,
    output: 50,
    total: 100,
    reportedNanos: 99_999_999,
    estimatedNanos: 50_000_000,
  });
  await guard.observeUsage();
  await guard.assertCanInvoke();
  st = await guard.getStatus();
  assert.equal(st.tripped, false);
  assert.equal(st.todayCostUsd, 0.299999999);
  assert.equal(st.remainingCostUsd, 0.000000001);

  // Add 1 more nano -> exact 300,000,000 === usdToNanos(0.3) -> TRIPS!
  await store.recordTokenUsage({
    userId: "alice",
    at: now + 4000,
    input: 1,
    output: 1,
    total: 2,
    estimatedNanos: 1,
  });
  await guard.observeUsage();
  st = await guard.getStatus();
  assert.equal(st.tripped, true);
  assert.equal(st.trippedMetric, "cost");
  assert.equal(st.trippedUsedCostUsd, 0.3);
  assert.equal(st.trippedLimitCostUsd, 0.3);
  assert.equal(st.trippedUsedTokens, null);
  assert.equal(st.trippedLimitTokens, null);
  assert.match(String(st.trippedReason || ""), /\$0\.30/);
  assert.equal(st.costPercent, 100);
  assert.equal(st.remainingCostUsd, 0);

  await assert.rejects(
    () => guard.assertCanInvoke(),
    (err: any) => {
      assert.ok(isTokenBudgetTrippedError(err));
      assert.equal(err.statusCode, 503);
      assert.equal(err.message, TOKEN_BUDGET_COST_TRIPPED_MESSAGE);
      return true;
    },
  );
});

test("dual token+cost OR-trip, lowering cost limit trips immediately, independent resume baselines & Beijing day rollover", async (t) => {
  // Scenario A: Cost exhausted while token limit is NOT exhausted
  {
    const store = await Store.open(":memory:");
    t.after(() => store.close());

    let currentNow = beijingTimestamp(2026, 11, 9, 10, 0);
    const guard = new TokenBudgetGuard(store, { now: () => currentNow });
    t.after(() => guard.detach());

    await guard.saveLimit({ dailyLimit: 10_000, dailyCostLimitUsd: 1.0 });
    await store.recordTokenUsage({ userId: "alice", at: currentNow, input: 300, output: 200, total: 500, reportedNanos: 1_200_000_000 });
    await guard.observeUsage();

    let st = await guard.getStatus();
    assert.equal(st.tripped, true);
    assert.equal(st.trippedMetric, "cost");
    assert.equal(st.trippedUsedCostUsd, 1.2);
    assert.equal(st.trippedLimitCostUsd, 1.0);

    // Manual resume resets ONLY cost baseline (tokens stayed 500 < 10,000!)
    const r1 = await guard.resume("admin");
    assert.equal(r1.tripped, false);
    assert.equal(r1.trippedMetric, null);
    assert.equal(r1.trippedUsedCostUsd, null);
    assert.equal(r1.trippedLimitCostUsd, null);
    assert.equal(r1.baselineReset, true);
    assert.equal(r1.tokenBaselineReset, false);
    assert.equal(r1.costBaselineReset, true);
    assert.equal(r1.activeResumeOffset, 0);
    assert.equal(r1.effectiveUsed, 500);
    assert.equal(r1.remaining, 9_500);
    assert.equal(r1.activeResumeCostOffsetUsd, 1.2);
    assert.equal(r1.effectiveCostUsd, 0);
    assert.equal(r1.remainingCostUsd, 1.0);

    // Spend $0.60 more (effectiveCostUsd = $0.60 < $1.00) -> still running
    await store.recordTokenUsage({ userId: "alice", at: currentNow + 1000, input: 100, output: 0, total: 100, estimatedNanos: 600_000_000 });
    await guard.observeUsage();
    st = await guard.getStatus();
    assert.equal(st.tripped, false);
    assert.equal(st.effectiveUsed, 600);
    assert.equal(st.effectiveCostUsd, 0.6);

    // Lowering cost limit below effectiveCostUsd ($0.50 <= $0.60) immediately trips, preserving dailyLimit!
    const lowered = await guard.saveLimit({ dailyCostLimitUsd: 0.5 });
    assert.equal(lowered.dailyLimit, 10_000, "partial patch must preserve dailyLimit");
    assert.equal(lowered.dailyCostLimitUsd, 0.5);
    assert.equal(lowered.tripped, true);
    assert.equal(lowered.trippedMetric, "cost");
    assert.equal(lowered.trippedUsedCostUsd, 0.6);
    assert.equal(lowered.trippedLimitCostUsd, 0.5);

    // Raising cost limit above today's total ($5.00 > $1.80) does NOT auto-clear tripped
    const raised = await guard.saveLimit({ dailyCostLimitUsd: 5.0 });
    assert.equal(raised.tripped, true);

    // Resuming now does NOT need any baseline reset since todayTotal=600 < 10000 and todayCost=$1.80 < $5.00
    const r2 = await guard.resume("admin");
    assert.equal(r2.tripped, false);
    assert.equal(r2.baselineReset, false);
    assert.equal(r2.tokenBaselineReset, false);
    assert.equal(r2.costBaselineReset, false);
    assert.equal(r2.activeResumeCostOffsetUsd, 0);
    assert.equal(r2.effectiveCostUsd, 1.8);
    assert.equal(r2.remainingCostUsd, 3.2);

    // Next Beijing day rollover resets cost spend & offset cleanly
    currentNow = beijingTimestamp(2026, 11, 10, 8, 0);
    const nextDay = await guard.getStatus();
    assert.equal(nextDay.dayKey, "2026-12-10");
    assert.equal(nextDay.todayCostUsd, 0);
    assert.equal(nextDay.effectiveCostUsd, 0);
    assert.equal(nextDay.activeResumeCostOffsetUsd, 0);
    assert.equal(nextDay.remainingCostUsd, 5.0);
  }

  // Scenario B: Token exhausted while cost limit is NOT exhausted
  {
    const store = await Store.open(":memory:");
    t.after(() => store.close());

    const currentNow = beijingTimestamp(2026, 11, 9, 16, 0);
    const guard = new TokenBudgetGuard(store, { now: () => currentNow });
    t.after(() => guard.detach());

    await guard.saveLimit({ dailyLimit: 100, dailyCostLimitUsd: 10.0 });
    await store.recordTokenUsage({ userId: "alice", at: currentNow, input: 100, output: 20, total: 120, reportedNanos: 500_000_000 });
    await guard.observeUsage();

    const tripped = await guard.getStatus();
    assert.equal(tripped.tripped, true);
    assert.equal(tripped.trippedMetric, "tokens");
    assert.equal(tripped.trippedUsedTokens, 120);
    assert.equal(tripped.trippedLimitTokens, 100);
    assert.equal(tripped.trippedUsedCostUsd, null);

    // Resume resets ONLY token baseline; cost stays at $0.50 / $10.00 (remaining $9.50)
    const resumed = await guard.resume("admin");
    assert.equal(resumed.tripped, false);
    assert.equal(resumed.baselineReset, true);
    assert.equal(resumed.tokenBaselineReset, true);
    assert.equal(resumed.costBaselineReset, false);
    assert.equal(resumed.activeResumeOffset, 120);
    assert.equal(resumed.effectiveUsed, 0);
    assert.equal(resumed.remaining, 100);
    assert.equal(resumed.activeResumeCostOffsetUsd, 0);
    assert.equal(resumed.effectiveCostUsd, 0.5);
    assert.equal(resumed.remainingCostUsd, 9.5);
  }
});
