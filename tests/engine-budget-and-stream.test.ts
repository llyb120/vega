import { availableParallelism } from "node:os";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import builtinCaps from "../shared/builtin-model-capabilities.json";
import { enrichBuiltinModelCapabilities } from "../server/core/model-capabilities";
import {
  Context,
  ACP_NUDGE_CAP_TOKENS,
  ACP_STRONG_NUDGE_CAP_TOKENS,
  ACP_EMERGENCY_CAP_TOKENS,
  ACP_EMERGENCY_TARGET_CAP_TOKENS,
} from "../server/core/context";
import { outputBudget, Providers, ProviderError, type Tool } from "../server/core/provider";
import {
  sse,
  classifyProviderResponse,
  ResponseByteLimitError,
  StreamLimitError,
  sleep,
} from "../server/core/util";
import {
  createProgressWatchdog,
  extractPhaseCrashDigest,
  extractPhaseEvidence,
  specialistSystemPrompt,
  UI_POLISH_TOOLS,
} from "../server/core/agent-phase";
import { EMPLOYEE_SCENE_RULES } from "../server/core/prompt";
import { Tools } from "../server/core/tools";
import { historyImages } from "../server/core/history";
import { TaskBrowserTabs } from "../server/core/task-browser-tabs";
import { Store, type Message } from "../server/core/store";
import { Engine, retryable } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import type { Model } from "../server/core/config";

function makeModel(overrides: Partial<Model> = {}): Model {
  return {
    selection: "p/m",
    provider: "p",
    id: "m",
    api: "openai-completions",
    baseURL: "https://unused.test/v1",
    apiKey: "k",
    headers: {},
    contextWindow: 200_000,
    maxOutputTokens: 16_384,
    supportsImages: true,
    options: {},
    ...overrides,
  };
}

async function startStreamServer(t: TestContext, body: string, contentType = "text/event-stream") {
  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", contentType);
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return `http://127.0.0.1:${(server.address() as any).port}/v1`;
}

test("builtin model capabilities include gpt-6.2-sol matching gpt-6.1-sol conventions", () => {
  const caps = (builtinCaps as Record<string, any>)["gpt-6.2-sol"];
  assert.ok(caps, "gpt-6.2-sol must exist in shared/builtin-model-capabilities.json");
  assert.deepEqual(caps.limit, { context: 200000, output: 128000 });
  assert.equal(caps.reasoning, true);
  assert.deepEqual(Object.keys(caps.variants).sort(), ["high", "low", "medium"]);
  assert.equal(caps.options.supportsReasoningEffort, true);

  const enriched = enrichBuiltinModelCapabilities({ "provider-3/gpt-6.2-sol": {} });
  assert.deepEqual(enriched["provider-3/gpt-6.2-sol"].limit, { context: 200000, output: 128000 });
  assert.equal(enriched["provider-3/gpt-6.2-sol"].reasoning, true);
});

test("ACP caps nudge/auto/emergency thresholds on 1M-window models while preserving small-window percentages", async () => {
  const store = await Store.open(":memory:");
  try {
    const session = await store.newSession();
    const ctx = await Context.open(store, session.id, "acp");

    // Small window (200k): exact percentages preserved.
    await ctx.configure(200_000, 32_000, 100, "p/small");
    assert.equal(ctx.nudgeAtTokens(), 90_000);
    assert.equal(ctx.strongNudgeAtTokens(), 150_000);
    assert.equal(ctx.emergencyAtTokens(), 167_744);
    assert.equal(ctx.emergencyTargetTokens(), 150_000);

    // 1M+ window (1,050,000): absolute caps prevent waiting until 472k/966k tokens.
    await ctx.configure(1_050_000, 128_000, 100, "p/gpt-6.2-sol");
    assert.equal(ctx.nudgeAtTokens(), ACP_NUDGE_CAP_TOKENS);
    assert.equal(ctx.strongNudgeAtTokens(), ACP_STRONG_NUDGE_CAP_TOKENS);
    assert.equal(ctx.emergencyAtTokens(), ACP_EMERGENCY_CAP_TOKENS);
    assert.equal(ctx.emergencyTargetTokens(), ACP_EMERGENCY_TARGET_CAP_TOKENS);
    assert.equal((await ctx.budgetReport()).triggerTokens, ACP_EMERGENCY_CAP_TOKENS);

    const autoCtx = await Context.open(store, session.id, "auto");
    await autoCtx.configure(1_050_000, 128_000, 100, "p/gpt-6.2-sol");
    assert.equal((await autoCtx.budgetReport()).triggerTokens, ACP_EMERGENCY_CAP_TOKENS);

    // Populate ~190k tokens on a 1,050,000-window session -> nudge() must fire (not wait until 472.5k).
    await store.append(session.id, { role: "user", text: "audit styles" });
    for (let i = 0; i < 6; i++) {
      await store.append(session.id, { role: "assistant", calls: [{ id: `c${i}`, name: "read", arguments: {} }] });
      await store.append(session.id, { role: "tool", callId: `c${i}`, name: "read", text: "alpha beta ".repeat(11_500) });
      await store.append(session.id, { role: "assistant", text: "checked " + i });
    }
    await store.append(session.id, { role: "user", text: "keep going" });
    const statusMid = await ctx.status();
    assert(statusMid.used >= 160_000 && statusMid.used < 320_000, `expected 160k..320k tokens, got ${statusMid.used}`);
    const notice = await ctx.nudge();
    assert.ok(notice && notice.includes("<context-budget>"), "1M-window model must nudge at 160k cap");

    // Populate past 320k tokens -> shouldEmergency() is true AND emergency() actually compacts (not noop).
    for (let i = 6; i < 12; i++) {
      await store.append(session.id, { role: "assistant", calls: [{ id: `c${i}`, name: "read", arguments: {} }] });
      await store.append(session.id, { role: "tool", callId: `c${i}`, name: "read", text: "gamma delta ".repeat(11_500) });
      await store.append(session.id, { role: "assistant", text: "checked " + i });
    }
    await store.append(session.id, { role: "user", text: "finish" });
    assert.equal(await ctx.shouldEmergency(), true, "1M-window model must trigger emergency at 320k cap");
    const receipt = await ctx.emergency();
    assert.equal(receipt.status, "applied");
    assert(receipt.savedTokens > 0, `expected positive savedTokens on 1M emergency compact, got ${JSON.stringify(receipt)}`);
  } finally {
    await store.close();
  }
});

test("outputBudget applies optional calibration factor so inflated local estimates do not falsely reject", () => {
  const model = makeModel({ contextWindow: 100_000, maxOutputTokens: 16_000 });
  // ~120k local estimated tokens (480k ASCII chars / 4).
  const rows: Message[] = [{ role: "user", text: "a".repeat(480_000) }];

  assert.throws(() => outputBudget(model, "sys", rows, []), /no output budget/);
  // With provider calibration 0.34 (as observed on gpt-6.2-sol), effective input ~40.8k -> full 16k output budget available.
  assert.equal(outputBudget(model, "sys", rows, [], 0.34), 16_000);
  // Out-of-range calibration values safely fall back to 1.
  assert.throws(() => outputBudget(model, "sys", rows, [], 0.01), /no output budget/);
  assert.throws(() => outputBudget(model, "sys", rows, [], Number.NaN), /no output budget/);
});

test("RepetitionGuard catches repetitive streamed tool_calls JSON arguments across all streaming protocols", async (t) => {
  const tool: Tool = {
    name: "write",
    description: "write",
    parameters: { type: "object", properties: { content: { type: "string" } } },
  };
  const repeatUnit = "repeat-arg-chunk-0123456789 "; // 28 bytes (period <= 256B)
  const repeatCount = 340; // ~9.5 KiB > 8 KiB window

  // 1. OpenAI Completions
  const compFrames = [
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "write", arguments: '{"content":"' } }] } }] })}\n\n`,
    ...Array.from({ length: repeatCount }, () =>
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: repeatUnit } }] } }] })}\n\n`,
    ),
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"}' } }] }, finish_reason: "tool_calls" }] })}\n\n`,
    "data: [DONE]\n\n",
  ].join("");

  // 2. OpenAI Responses
  const respFrames = [
    `data: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc1", call_id: "c1", name: "write", arguments: "" } })}\n\n`,
    ...Array.from({ length: repeatCount }, () =>
      `data: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: "fc1", output_index: 0, delta: repeatUnit })}\n\n`,
    ),
    `data: ${JSON.stringify({ type: "response.completed", response: { id: "r1", status: "completed", output: [] } })}\n\n`,
  ].join("");

  // 3. Anthropic Messages
  const anthFrames = [
    `data: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 10 } } })}\n\n`,
    `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "c1", name: "write", input: {} } })}\n\n`,
    ...Array.from({ length: repeatCount }, () =>
      `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: repeatUnit } })}\n\n`,
    ),
    `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 10 } })}\n\n`,
    `data: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ].join("");

  // 4. CodeBuddy
  const cbFrames = compFrames;

  for (const [api, payload] of [
    ["openai-completions", compFrames],
    ["openai-responses", respFrames],
    ["anthropic-messages", anthFrames],
    ["codebuddy", cbFrames],
  ] as const) {
    const url = await startStreamServer(t, payload);
    const m = makeModel({ api, baseURL: url });
    await assert.rejects(
      () => new Providers().chat(m, "sys", [{ role: "user", text: "write file" }], [tool], AbortSignal.timeout(5000)),
      (err: any) => err instanceof ProviderError && err.kind === "repetitive",
      `${api} must trip RepetitionGuard on repetitive tool_calls JSON arguments`,
    );
  }
});

test("sseFromReader enforces configurable maxTotalBytes and maxThinkingChars ceilings cleanly", async () => {
  // 1. maxTotalBytes ceiling on SSE stream
  const byteStream = new Response(
    new ReadableStream({
      start(controller) {
        const frame = `data: ${JSON.stringify({ choices: [{ delta: { content: "x".repeat(400) } }] })}\n\n`;
        for (let i = 0; i < 10; i++) controller.enqueue(Buffer.from(frame));
        controller.close();
      },
    }),
    { headers: { "Content-Type": "text/event-stream" } },
  );
  await assert.rejects(async () => {
    for await (const _ of sse(byteStream, undefined, 5000, 8 << 20, { maxTotalBytes: 1024 })) {
      // consume
    }
  }, (err: any) => err instanceof ResponseByteLimitError && err.code === "RESPONSE_BYTE_LIMIT");

  // 2. maxThinkingChars ceiling via classifyProviderResponse
  const thinkStream = new Response(
    new ReadableStream({
      start(controller) {
        for (let i = 0; i < 6; i++) {
          controller.enqueue(
            Buffer.from(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: `step-${i}-` + "t".repeat(120) } }] })}\n\n`),
          );
        }
        controller.enqueue(Buffer.from("data: [DONE]\n\n"));
        controller.close();
      },
    }),
    { headers: { "Content-Type": "text/plain" } }, // mislabeled SSE also enforces limits!
  );
  const classified = await classifyProviderResponse(thinkStream, undefined, 5000, 1024 * 1024, 8 << 20, {
    maxThinkingChars: 400,
  });
  assert.equal(classified.kind, "sse");
  await assert.rejects(async () => {
    for await (const _ of classified.stream) {
      // consume
    }
  }, (err: any) => err instanceof StreamLimitError && err.kind === "thinking_limit");
});

test("ResponseByteLimitError is retryable, bounded to 1 retry before model fallback, and persists session.model", async (t) => {
  assert.equal(retryable(new ResponseByteLimitError(32 * 1024 * 1024, "text/event-stream", "data:")), true);
  assert.equal(retryable(new ProviderError("Response exceeds byte limit", 0, "byte_limit")), true);

  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  t.after(async () => {
    await engine.close();
    await store.close();
  });

  await store.put("config", {
    scenes: {
      lightweight: ["p/primary", "p/fallback"],
      coding: ["p/primary", "p/fallback"],
      computer: ["p/primary", "p/fallback"],
    },
    provider: {
      p: {
        api: "openai-completions",
        baseURL: "https://unused.test",
        models: {
          primary: { limit: { context: 128000, output: 8192 }, modalities: { input: ["text", "image"] } },
          fallback: { limit: { context: 128000, output: 8192 }, modalities: { input: ["text", "image"] } },
        },
      },
    },
  });

  const session = await store.newSession({
    cwd: process.cwd(),
    scene: "coding",
    model: "p/primary",
    phaseRole: "code_agent",
    title: "fallback persistence",
  });

  const callsByModel: string[] = [];
  engine.providers.chat = async (model) => {
    callsByModel.push(model.selection);
    if (model.selection === "p/primary") {
      throw new ProviderError("上游模型响应体超过字节上限（Response exceeds byte limit）", 0, "byte_limit");
    }
    return { role: "assistant", text: "recovered on fallback", model: model.selection, usage: { input: 100, output: 10 } };
  };

  await engine.run(session.id, { role: "user", text: "run step" });

  // Bounded 1 retry on primary (2 attempts total), then immediately falls back to p/fallback.
  assert.deepEqual(callsByModel, ["p/primary", "p/primary", "p/fallback"]);
  const persisted = await store.session(session.id);
  assert.equal(persisted.model, "p/fallback", "mid-phase fallback must persist session.model via store.saveSession");
});

test("Engine invokes trimOldImages on no output budget recovery and retries with trimmed read images", async (t) => {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  t.after(async () => {
    await engine.close();
    await store.close();
  });

  await store.put("config", {
    scenes: { lightweight: ["p/m"], coding: ["p/m"], computer: ["p/m"] },
    provider: {
      p: {
        api: "openai-completions",
        baseURL: "https://unused.test",
        models: { m: { limit: { context: 128000, output: 8192 }, modalities: { input: ["text", "image"] } } },
      },
    },
  });

  const session = await store.newSession({ cwd: process.cwd(), scene: "lightweight", model: "p/m" });
  await store.append(session.id, { role: "user", text: "check screenshots" });
  for (let i = 1; i <= 5; i++) {
    await store.append(session.id, { role: "assistant", calls: [{ id: `r${i}`, name: "read", arguments: { path: `/tmp/s${i}.png` } }] });
    await store.append(session.id, {
      role: "tool",
      callId: `r${i}`,
      name: "read",
      text: `Read file [image/png]\npath: /tmp/s${i}.png`,
      images: [{ mime: "image/png", path: `/tmp/s${i}.png` }],
    });
  }

  const imageCountsPerAttempt: number[] = [];
  engine.providers.chat = async (_model, _sys, messages) => {
    const imgCount = messages.reduce((n, m) => n + (m.images?.length || 0), 0);
    imageCountsPerAttempt.push(imgCount);
    if (imageCountsPerAttempt.length === 1) {
      throw new Error("Context window input leaves no output budget");
    }
    return { role: "assistant", text: "trimmed and ok", usage: { input: 1000, output: 20 } };
  };

  await engine.run(session.id, { role: "user", text: "summarize" });
  assert.deepEqual(imageCountsPerAttempt, [5, 2], "no output budget must invoke trimOldImages before failing");
});

test("ProgressWatchdog enforces soft duration and token budget checkpoints even during forward progress", () => {
  assert(UI_POLISH_TOOLS.has("ui_sample_pixels"));

  // 1. Duration checkpoint (injectable clock)
  let now = 1_000_000;
  const durDog = createProgressWatchdog({
    role: "ui_polish_agent",
    maxDurationMs: 10 * 60_000,
    maxTokens: 0,
    now: () => now,
  });
  const editTurn = (i: number) =>
    durDog.observe(
      [{ name: "edit", arguments: { path: `/repo/a${i}.scss`, edits: [{ oldText: "x", newText: `y${i}` }] } }],
      [{ value: { path: `/repo/a${i}.scss`, diff: `+y${i}` } }],
    );

  assert.equal(editTurn(1).action, "ok");
  now += 8.5 * 60_000; // 85% -> gentle nudge once
  const near = editTurn(2);
  assert.equal(near.action, "nudge");
  assert.match(near.reason, /resumePhase/);
  assert.equal(editTurn(3).action, "ok"); // nudge emitted once
  now += 2 * 60_000; // 105% -> checkpoint even on substantive edit!
  const hitDur = editTurn(4);
  assert.equal(hitDur.action, "checkpoint");
  if (hitDur.action === "checkpoint") {
    assert.equal(hitDur.trigger, "duration");
  }

  // 2. Token checkpoint
  const tokDog = createProgressWatchdog({
    role: "code_agent",
    maxDurationMs: 0,
    maxTokens: 1_000_000,
  });
  tokDog.recordUsage({ input: 700_000, output: 150_000 }); // 850k = 85%
  const tokNear = tokDog.observe(
    [{ name: "write", arguments: { path: "/repo/x.ts", content: "v1" } }],
    [{ value: { path: "/repo/x.ts" } }],
  );
  assert.equal(tokNear.action, "nudge");
  tokDog.recordUsage({ totalTokens: 200_000 }); // 1.05M >= 1M
  const tokHit = tokDog.observe(
    [{ name: "write", arguments: { path: "/repo/y.ts", content: "v2" } }],
    [{ value: { path: "/repo/y.ts" } }],
  );
  assert.equal(tokHit.action, "checkpoint");
  if (tokHit.action === "checkpoint") {
    assert.equal(tokHit.trigger, "tokens");
    assert.equal(tokHit.totalTokens, 1_050_000);
  }
});

test("Engine bounds browser task experts per task for private, client and explicitly configured browsers", async (t) => {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  t.after(async () => {
    await engine.close();
    await store.close();
  });

  const serverHeadlessSession = {
    id: "s-cloud",
    ownerId: "alice",
    employeeId: "emp-1",
    taskId: "t-1",
    localAgent: false,
    localBrowser: false,
  };
  const browserCalls = [
    { id: "1", name: "browser_agent", arguments: { task: "a" } },
    { id: "2", name: "browser_agent", arguments: { task: "b" } },
  ];
  assert.equal(engine.resolveMaxBrowserConcurrent(serverHeadlessSession, 4, browserCalls), availableParallelism() >= 2 ? 2 : 1);

  // A task has at most two browser experts, even when enough local resources exist.
  const localBrowserSession = { ...serverHeadlessSession, localAgent: true, localBrowser: true, browserClientId: "client-1" };
  assert.equal(engine.resolveMaxBrowserConcurrent(localBrowserSession, 4, browserCalls), 2);

  // Explicit client target calls keep higher concurrency.
  const explicitClientCalls = [{ id: "1", name: "browser_agent", arguments: { task: "a", target: "client" } }];
  assert.equal(engine.resolveMaxBrowserConcurrent(serverHeadlessSession, 4, explicitClientCalls), 2);

  // Explicit override takes precedence (clamped to maxPhaseConcurrent).
  engine.maxBrowserConcurrentOverride = 2;
  assert.equal(engine.resolveMaxBrowserConcurrent(serverHeadlessSession, 4, browserCalls), 2);
  engine.maxBrowserConcurrentOverride = undefined;
});

test("Engine caps same-turn code_agent concurrency to 2 by default, supports env/override, and guides against read-only fan-out", async (t) => {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  const prevEnv = process.env.VEGA_MAX_CODE_CONCURRENT;
  t.after(async () => {
    if (prevEnv === undefined) delete process.env.VEGA_MAX_CODE_CONCURRENT;
    else process.env.VEGA_MAX_CODE_CONCURRENT = prevEnv;
    await engine.close();
    await store.close();
  });

  // 1. resolveMaxCodeConcurrent defaults to 2 (clamped to maxPhaseConcurrent), honors env & explicit override.
  delete process.env.VEGA_MAX_CODE_CONCURRENT;
  assert.equal(engine.resolveMaxCodeConcurrent(6), 2);
  assert.equal(engine.resolveMaxCodeConcurrent(1), 1);
  process.env.VEGA_MAX_CODE_CONCURRENT = "3";
  assert.equal(engine.resolveMaxCodeConcurrent(6), 3);
  assert.equal(engine.resolveMaxCodeConcurrent(2), 2);
  engine.maxCodeConcurrentOverride = 4;
  assert.equal(engine.resolveMaxCodeConcurrent(6), 4);
  assert.equal(engine.resolveMaxCodeConcurrent(3), 3);
  engine.maxCodeConcurrentOverride = undefined;
  delete process.env.VEGA_MAX_CODE_CONCURRENT;

  // 2. Real runtime execution: 4 same-turn code_agent calls are throttled to peak concurrency 2 and all 4 finish cleanly.
  const cfg = {
    model: "p/m",
    scenes: { lightweight: ["p/m"], coding: ["p/m"] },
    provider: {
      p: {
        api: "openai-completions",
        baseURL: "https://unused.test",
        models: { m: { limit: { context: 128000, output: 8192 }, modalities: { input: ["text", "image"] } } },
      },
    },
  };
  await store.put("config", cfg);
  const session = await store.newSession({ scene: "lightweight", ownerId: "alice" });

  let inFlightCode = 0;
  let peakCode = 0;
  let completedCode = 0;
  let parentTurn = 0;
  engine.providers.chat = async (_m, _s, _rows, _tools, _sig, _emit, sessId) => {
    if (sessId === session.id) {
      parentTurn++;
      if (parentTurn === 1) {
        return {
          role: "assistant",
          calls: [1, 2, 3, 4].map((n) => ({
            id: `code-${n}`,
            name: "code_agent",
            arguments: { task: `read-only check ${n}`, readOnly: true },
          })),
        };
      }
      return { role: "assistant", text: "all done" };
    }
    inFlightCode++;
    peakCode = Math.max(peakCode, inFlightCode);
    await sleep(45);
    inFlightCode--;
    completedCode++;
    return { role: "assistant", text: `phase-done-${completedCode}` };
  };

  await engine.run(session.id, { role: "user", text: "check four modules" });
  assert.equal(completedCode, 4, "all 4 queued code_agent calls should complete cleanly");
  assert.equal(peakCode, 2, "same-turn code_agent peak concurrency must be capped at default 2");

  // 3. Coordinator prompt, code_agent tool schema, and code_agent system prompt enforce default cap 2 & batching read-only probes.
  assert.match(EMPLOYEE_SCENE_RULES, /同轮并发 code_agent 默认上限 2/);
  assert.match(EMPLOYEE_SCENE_RULES, /严禁把同仓库、同目录或同批文件的只读取证/);
  assert.match(specialistSystemPrompt("code_agent"), /一次性批处理脚本/);
  const tools = await Tools.create(engine, session, cfg as any, new AbortController().signal, () => {});
  const codeDef = (await tools.definitions()).find((d) => d.name === "code_agent");
  assert.ok(codeDef, "code_agent tool should be offered");
  assert.match(codeDef.description, /默认并发上限 2/);
  assert.match(codeDef.description, /同仓库\/同目录\/同批文件的只读取证/);
});

test("Engine drain mode exposes isDraining/beginDrain/waitIdle and blocks new turns & phase fan-outs while letting in-flight turns finish", async (t) => {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  t.after(async () => {
    await engine.close();
    await store.close();
  });

  await store.put("config", {
    scenes: { lightweight: ["p/m"], coding: ["p/m"], computer: ["p/m"] },
    provider: {
      p: {
        api: "openai-completions",
        baseURL: "https://unused.test",
        models: { m: { limit: { context: 128000, output: 8192 }, modalities: { input: ["text", "image"] } } },
      },
    },
  });

  assert.equal(engine.isDraining(), false);
  assert.equal(await engine.waitIdle(100), true);

  const s1 = await store.newSession({ cwd: process.cwd(), scene: "lightweight", model: "p/m" });
  const s2 = await store.newSession({ cwd: process.cwd(), scene: "lightweight", model: "p/m" });

  let enteredInFlight!: () => void;
  let releaseInFlight!: () => void;
  const inFlightEntered = new Promise<void>((r) => (enteredInFlight = r));
  const inFlightGate = new Promise<void>((r) => (releaseInFlight = r));
  let step = 0;

  engine.providers.chat = async () => {
    step++;
    if (step === 1) {
      enteredInFlight();
      await inFlightGate;
      // Attempt to launch a new phase fan-out while draining -> must be blocked cleanly instead of spawning child run!
      return { role: "assistant", calls: [{ id: "ph-1", name: "code_agent", arguments: { task: "do work" } }] };
    }
    return { role: "assistant", text: "finished cleanly" };
  };

  const inFlightRun = engine.run(s1.id, { role: "user", text: "start" });
  await inFlightEntered;

  engine.beginDrain();
  assert.equal(engine.isDraining(), true);

  // New top-level turns must be rejected during drain.
  await assert.rejects(() => engine.run(s2.id, { role: "user", text: "new turn" }), /draining/i);

  // waitIdle times out cleanly with false while s1 is still active.
  assert.equal(await engine.waitIdle(50), false);

  // Release s1: it should finish cleanly (phase fan-out rejected with draining=true), and waitIdle resolves true.
  releaseInFlight();
  await inFlightRun;
  assert.equal(await engine.waitIdle(500), true);

  const msgs = await store.messages(s1.id);
  const phaseToolResult = msgs.find((m) => m.role === "tool" && m.callId === "ph-1");
  assert.ok(phaseToolResult, "phase call during drain should return structured draining receipt");
  assert.equal(JSON.parse(phaseToolResult!.text!).draining, true);
});

test("executeSinglePhase closes phase-ephemeral browser tabs on exit while preserving pre-existing and human-protected tabs", async (t) => {
  class PhaseBrowserFixture extends ChromeBridge {
    tabs: any[] = [{ tag: "user-tab", url: "https://existing.test/", active: true, controllable: true }];
    closed: string[] = [];
    serial = 0;
    override status() {
      return { ...super.status(), connected: true };
    }
    override async request(operation: string, args: any) {
      if (operation === "tabs") return { tabs: this.tabs.map((x) => ({ ...x })) };
      if (operation === "open" || operation === "new_tab") {
        const tab = { tag: `ephemeral-${++this.serial}`, url: args.url, active: true, controllable: true };
        this.tabs.push(tab);
        return { tabTag: tab.tag, tabs: this.tabs };
      }
      if (operation === "goto") return { tabTag: args.tabTag, tabs: this.tabs };
      if (operation === "close_tab") {
        this.closed.push(args.tabTag);
        this.tabs = this.tabs.filter((x) => x.tag !== args.tabTag);
        return { tabTag: args.tabTag };
      }
      throw Error("unexpected op " + operation);
    }
  }

  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  t.after(async () => {
    await engine.close();
    await store.close();
  });

  const bridge = new PhaseBrowserFixture();
  const chrome = new Chrome(store, bridge, "");
  engine.browsers.get = async () => chrome;
  engine.browsers.peek = () => chrome;
  engine.handoffs.ensureBrowserState = async () => undefined;

  await store.put("config", {
    scenes: { lightweight: ["p/m"], coding: ["p/m"], computer: ["p/m"] },
    provider: {
      p: {
        api: "openai-completions",
        baseURL: "https://unused.test",
        models: { m: { limit: { context: 128000, output: 8192 }, modalities: { input: ["text", "image"] } } },
      },
    },
  });

  const emp = await engine.employee.for((await engine.employee.create({ name: "Browser worker" }, "alice")).id);
  const taskId = (await emp.execute("", { action: "add", kind: "todo", text: "browse" })).value.id;
  const parent = await store.newSession({ ownerId: "alice", employeeId: emp.employeeId, taskId, scene: "lightweight", model: "p/m" });
  await emp.update((s) => Object.assign(emp.task(s, taskId), { status: "running", workSession: parent.id }));

  let parentTurn = 0;
  let phaseTurn = 0;
  engine.providers.chat = async (_m, _sys, _msgs, _tools, _sig, _emit, sessId) => {
    if (sessId === parent.id) {
      parentTurn++;
      if (parentTurn === 1) {
        return { role: "assistant", calls: [{ id: "b-phase", name: "browser_agent", arguments: { task: "open 2 tabs" } }] };
      }
      return { role: "assistant", text: "all done" };
    }
    phaseTurn++;
    if (phaseTurn === 1) {
      return { role: "assistant", calls: [{ id: "o1", name: "browser_tabs", arguments: { action: "open", url: "https://temp1.test", view: false } }] };
    }
    if (phaseTurn === 2) {
      return { role: "assistant", calls: [{ id: "o2", name: "browser_tabs", arguments: { action: "open", url: "https://temp2.test", view: false } }] };
    }
    if (phaseTurn === 3) {
      // Simulate human inspecting ephemeral-2 -> protects it from auto-close!
      await engine.taskTabs.protect("ephemeral-2");
      return { role: "assistant", text: "Inspected temp1 and temp2." };
    }
    return { role: "assistant", text: "done" };
  };

  await engine.run(parent.id, { role: "user", text: "check pages" });

  // ephemeral-1 was opened in phase and NOT protected -> closed immediately on phase exit!
  assert.deepEqual(bridge.closed, ["ephemeral-1"]);
  assert(bridge.tabs.some((tab) => tab.tag === "user-tab"), "pre-existing tab must stay open");
  assert(bridge.tabs.some((tab) => tab.tag === "ephemeral-2"), "human-protected tab must stay open");
});

test("phase crash digest extracts verified progress on empty-finalText crash and recoverPending settles abandoned child stages", async (t) => {
  // 1. Direct unit test of extractPhaseCrashDigest
  const sampleMsgs: Message[] = [
    {
      seq: 1,
      role: "assistant",
      calls: [
        { id: "e1", name: "edit", arguments: { path: "/repo/src/chart.scss" } },
        { id: "g1", name: "bash", arguments: { command: "git -C /repo commit -m 'fix legend'" } },
        { id: "c1", name: "ui_capture_element", arguments: { selector: ".chart-box" } },
        { id: "d1", name: "ui_visual_diff", arguments: { design: "d.png", actual: "a.png" } },
      ],
    },
    { seq: 2, role: "tool", callId: "e1", name: "edit", text: JSON.stringify({ path: "/repo/src/chart.scss" }) },
    { seq: 3, role: "tool", callId: "g1", name: "bash", text: JSON.stringify({ exitCode: 0, output: "[feat/chart abc1234] fix legend" }) },
    { seq: 4, role: "tool", callId: "c1", name: "ui_capture_element", text: JSON.stringify({ selector: ".chart-box", url: "/api/files/cap.png", pixelWidth: 800, pixelHeight: 350 }) },
    { seq: 5, role: "tool", callId: "d1", name: "ui_visual_diff", text: JSON.stringify({ verdict: "pass", metrics: { edgeSimilarity: 0.96, pixelDiffRatio: 0.012 }, outputs: { sideBySide: { url: "/api/files/diff.png" } } }) },
  ];
  const digest = extractPhaseCrashDigest("ui_polish_agent", sampleMsgs);
  assert.ok(digest);
  assert.equal(digest.completedToolCalls, 4);
  assert.deepEqual(digest.filesChanged, ["/repo/src/chart.scss"]);
  assert(digest.gitCommits?.[0].includes("abc1234"));
  assert.equal(digest.visualDiffs?.[0].verdict, "pass");
  assert.equal(digest.captures?.[0].url, "/api/files/cap.png");
  assert.match(digest.summary, /chart\.scss/);
  assert.match(digest.summary, /ui_visual_diff/);

  // 2. End-to-end Engine: phase fails with runError & empty finalText -> receipt carries digest + phase_context/resumePhase!
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  t.after(async () => {
    await engine.close();
    await store.close();
  });

  await store.put("config", {
    scenes: { lightweight: ["p/m"], coding: ["p/m"], computer: ["p/m"], ui_polish: ["p/m"] },
    provider: {
      p: {
        api: "openai-completions",
        baseURL: "https://unused.test",
        models: { m: { limit: { context: 128000, output: 8192 }, modalities: { input: ["text", "image"] } } },
      },
    },
  });

  const parent = await store.newSession({ cwd: process.cwd(), scene: "lightweight", model: "p/m" });
  let parentTurn = 0;
  let childTurn = 0;
  engine.providers.chat = async (_m, _sys, _msgs, _tools, _sig, _emit, sessId) => {
    if (sessId === parent.id) {
      parentTurn++;
      if (parentTurn === 1) {
        return { role: "assistant", calls: [{ id: "p-code", name: "code_agent", arguments: { task: "run check then crash" } }] };
      }
      return { role: "assistant", text: "handled crash receipt" };
    }
    childTurn++;
    if (childTurn === 1) {
      return { role: "assistant", calls: [{ id: "b1", name: "bash", arguments: { command: "echo verified-progress" } }] };
    }
    throw new ProviderError("fatal non-retryable failure", 400);
  };

  await engine.run(parent.id, { role: "user", text: "delegate code" });
  const parentMsgs = await store.messages(parent.id);
  const receiptMsg = parentMsgs.find((m) => m.role === "tool" && m.callId === "p-code");
  assert.ok(receiptMsg);
  const receipt = JSON.parse(receiptMsg!.text!);
  assert.equal(receipt.status, "error");
  assert.ok(receipt.digest, "crashed phase with empty finalText must include auto-extracted digest");
  assert.equal(receipt.digest.completedToolCalls, 1);
  assert.ok(receipt.result && receipt.result.includes("阶段中断前已核验进度摘要"));
  assert.match(receipt.next, /phase_context/);
  assert.match(receipt.next, /resumePhase/);

  // 3. recoverPending cleanly settles unsettled child stage sessions when parent crashed mid-phase.
  const crashedParent = await store.newSession({ cwd: process.cwd(), scene: "lightweight", model: "p/m" });
  const callMsg = await store.append(crashedParent.id, {
    role: "assistant",
    calls: [{ id: "c-abandoned", name: "code_agent", arguments: { task: "unfinished work" } }],
  });
  const childStage = await store.phaseStage(crashedParent, "code_agent", "coding", "p/m", callMsg.seq!, "c-abandoned", "unfinished work");
  childStage.turnInProgress = true;
  await store.saveSession(childStage);
  await store.append(childStage.id, { role: "user", text: "unfinished work" });
  await store.append(childStage.id, {
    role: "assistant",
    calls: [{ id: "child-tool-1", name: "bash", arguments: { command: "echo hi" } }],
  });

  await engine.recoverPending(crashedParent.id, "restart");

  const settledChild = await store.session(childStage.id);
  assert.equal(settledChild.turnInProgress, false, "abandoned child stage must have turnInProgress cleared");
  const childMsgs = await store.messages(childStage.id);
  assert(childMsgs.some((m) => m.role === "tool" && m.callId === "child-tool-1" && m.error), "child pending tool call must be settled");
  assert(childMsgs.some((m) => m.runtime === "turn_aborted"), "child stage must record turn_aborted marker");
});

test("Engine phase watchdog token checkpoint cleanly wraps up with structured partial checkpoint and resumePhase hint", async (t) => {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  engine.phaseWatchdogOptions = { maxTokens: 1000, maxDurationMs: 0 };
  t.after(async () => {
    await engine.close();
    await store.close();
  });

  await store.put("config", {
    scenes: { lightweight: ["p/m"], coding: ["p/m"], computer: ["p/m"] },
    provider: {
      p: {
        api: "openai-completions",
        baseURL: "https://unused.test",
        models: { m: { limit: { context: 128000, output: 8192 }, modalities: { input: ["text", "image"] } } },
      },
    },
  });

  const parent = await store.newSession({ cwd: process.cwd(), scene: "lightweight", model: "p/m" });
  let parentTurn = 0;
  let childTurn = 0;
  let wrapUpToolsCount = -1;
  engine.providers.chat = async (_m, _sys, _msgs, defs, _sig, _emit, sessId) => {
    if (sessId === parent.id) {
      parentTurn++;
      if (parentTurn === 1) {
        return { role: "assistant", calls: [{ id: "p-ckpt", name: "code_agent", arguments: { task: "long refactor" } }] };
      }
      return { role: "assistant", text: "received checkpoint" };
    }
    childTurn++;
    if (childTurn === 1) {
      return {
        role: "assistant",
        calls: [{ id: "cmd1", name: "bash", arguments: { command: "echo step1" } }],
        usage: { input: 900, output: 300, totalTokens: 1200 },
      };
    }
    wrapUpToolsCount = defs.length;
    return {
      role: "assistant",
      text: "Checkpoint progress: step1 complete; remaining: step2 (resume with resumePhase).",
      usage: { input: 100, output: 30, totalTokens: 130 },
    };
  };

  await engine.run(parent.id, { role: "user", text: "start refactor" });
  assert(wrapUpToolsCount > 0, "checkpoint wrap-up retains the frozen tool schema; the host rejects calls on that turn");
  const parentMsgs = await store.messages(parent.id);
  const receiptMsg = parentMsgs.find((m) => m.role === "tool" && m.callId === "p-ckpt");
  assert.ok(receiptMsg);
  const receipt = JSON.parse(receiptMsg!.text!);
  assert.equal(receipt.checkpointed, true);
  assert.equal(receipt.checkpoint.trigger, "tokens");
  assert.match(receipt.next, /resumePhase/);
  assert.match(receipt.next, /phase_context/);
});

test("ui_sample_pixels integrates with evidence, crash digest, and epoch image pruning; closePhaseTabs retains keepTags for resumed exit", async () => {
  // 1. ui_sample_pixels using `image` arg + `saveCapture: true` (`url`) populates evidence screenshot & crash digest target.
  const rows: Message[] = [
    {
      seq: 1,
      role: "assistant",
      calls: [{ id: "sp1", name: "ui_sample_pixels", arguments: { image: "/api/files/chart.png", points: [{ x: 10, y: 10 }] } }],
    },
    {
      seq: 2,
      role: "tool",
      callId: "sp1",
      name: "ui_sample_pixels",
      text: JSON.stringify({
        image: "/api/files/chart.png",
        url: "/api/files/sampled-capture.png",
        path: "/data/sampled-capture.png",
        points: [{ x: 10, y: 10, hex: "#ff0000" }],
      }),
    },
  ];
  const { evidence, activity } = extractPhaseEvidence("browser_agent", rows);
  assert.equal((evidence as any).screenshots[0]?.url, "/api/files/sampled-capture.png");
  assert(activity.steps.some((s) => s.action === "像素采样" && s.detail.includes("/api/files/chart.png")));
  const digest = extractPhaseCrashDigest("browser_agent", rows, evidence);
  assert.ok(digest);
  assert(digest!.recentSuccesses.some((s) => s.includes("ui_sample_pixels: /api/files/chart.png")));

  // 2. ui_sample_pixels attachments participate in epoch pruning (minKeep=3, stride=4 -> flush oldest 4 at 7 captures).
  const sampleMsgs: Message[] = [];
  for (let i = 1; i <= 7; i++) {
    sampleMsgs.push(
      { role: "assistant", calls: [{ id: `s${i}`, name: "ui_sample_pixels", arguments: {} }] },
      {
        role: "tool",
        callId: `s${i}`,
        name: "ui_sample_pixels",
        text: JSON.stringify({ url: `/api/files/sp-${i}.png`, images: [{ path: `/data/sp-${i}.png` }] }),
        images: [{ mime: "image/png", path: `/data/sp-${i}.png` }],
      },
    );
  }
  const pruned = historyImages(sampleMsgs);
  assert.deepEqual(
    pruned.flatMap((m) => (m.images || []).map((im) => im.path)),
    ["/data/sp-5.png", "/data/sp-6.png", "/data/sp-7.png"],
  );

  // 3. closePhaseTabs with keepTags retains preserved non-task phase tab so resumed exit closes it cleanly.
  const store = await Store.open(":memory:");
  try {
    const liveTabs = [{ tag: "login-tab", url: "https://auth.test", active: true, controllable: true }];
    const closed: string[] = [];
    const bridge = new ChromeBridge() as any;
    bridge.status = () => ({ connected: true });
    bridge.request = async (op: string, args: any) => {
      if (op === "tabs") return { tabs: [...liveTabs] };
      if (op === "close_tab") {
        closed.push(args.tabTag);
        const idx = liveTabs.findIndex((x) => x.tag === args.tabTag);
        if (idx >= 0) liveTabs.splice(idx, 1);
        return { tabTag: args.tabTag };
      }
      throw Error("unexpected " + op);
    };
    const chrome = new Chrome(store, bridge, "");
    const tabs = new TaskBrowserTabs(store, async () => chrome, async () => {}, () => false);
    const nonTaskPhase: any = { id: "phase-nontask", title: "p", cwd: ".", phaseRole: "browser_agent", createdAt: Date.now() };
    await tabs.opened(nonTaskPhase, "login-tab");

    // First exit keeps login-tab (e.g. login-blocked); it must remain tracked for next exit!
    assert.deepEqual(await tabs.closePhaseTabs(nonTaskPhase.id, { keepTags: ["login-tab"] }), []);
    assert.deepEqual(closed, []);
    assert.deepEqual(await tabs.phaseTagsFor(nonTaskPhase.id), ["login-tab"]);

    // Second (resumed) exit without keepTags closes login-tab cleanly.
    assert.deepEqual(await tabs.closePhaseTabs(nonTaskPhase.id), ["login-tab"]);
    assert.deepEqual(closed, ["login-tab"]);
  } finally {
    await store.close();
  }
});
