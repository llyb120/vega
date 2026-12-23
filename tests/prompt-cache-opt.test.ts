import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Store, type Message, type Session } from "../server/core/store";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { resolveModel, type Config, type Model } from "../server/core/config";
import { Context } from "../server/core/context";
import {
  Providers,
  bodyFor,
  responsesContinuationAllowed,
  resetResponsesContinuationCache,
} from "../server/core/provider";
import {
  attachDynamic,
  BOOST,
  dynamicBoundaryAnchor,
  EMPLOYEE_CHAT_DELIVERY_RULES,
  EMPLOYEE_DECISION_RULES,
  EMPLOYEE_TASK_RULES,
  FROZEN_SYSTEM_VERSION,
  invalidateProjectInstructions,
  sessionDynamicPrompt,
  sessionFrozenToolRules,
  sessionStablePrompt,
  WORKSPACE_RULE,
} from "../server/core/prompt";
import { promptHistory, type HistoryEvictionState } from "../server/core/history";
import { EXECUTION_TARGET_PROPS } from "../server/core/execution-router";
import { runPolaris } from "../server/core/polaris";
import { narrate, narratorSetup } from "../server/core/narrator";
import {
  SOUL_KIND,
  BOND_KIND,
  bondStorageId,
  peerKeyForUser,
  deleteEmployeeSoul,
  flushSoulUpdates,
  initEmployeeSoul,
  queueObserveUserMessage,
} from "../server/core/soul";
import { resolveContextRefs } from "../server/core/phase-context";

test("auxiliary completion calls route by cacheKey and mark only reusable blocks for one-shot scenes", async t => {
  const bodies: any[] = [], headers: any[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk);
    bodies.push(JSON.parse(Buffer.concat(chunks).toString())); headers.push(req.headers);
    res.setHeader("content-type", "application/json"); res.end(JSON.stringify({choices:[{message:{content:"ok"},finish_reason:"stop"}]}));
  });
  server.listen(0,"127.0.0.1"); await once(server,"listening");
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const model = resolveModel({model:"p/m",provider:{p:{api:"openai-completions",baseURL:`http://127.0.0.1:${(server.address() as AddressInfo).port}`,models:{m:{}},options:{explicitCacheControl:true,sendSessionAffinityHeaders:true}}}});
  model.opencodeGateway = true; model.options.thinkingFormat = "opencode";
  const p = new Providers();
  for (const scene of ["memory-audit", "town-drama", "trigger-script"]) await p.chat(model, "sys", [{role:"user",text:"unique"}], [{name:"inspect",description:"inspect",parameters:{type:"object"}}], AbortSignal.timeout(4000), undefined, "", "batch-key", false, undefined, scene);
  for (const h of headers) { assert.equal(h["x-session-id"], "batch-key"); assert.equal(h["x-opencode-session"], "batch-key"); }
  for (const b of bodies.slice(0,2)) {
    assert(b.messages[0].content[0].cache_control && b.tools[0].cache_control);
    assert(!JSON.stringify(b.messages[1]).includes("cache_control"));
  }
  assert(bodies[2].messages.at(-1).content.at(-1).cache_control);
});

test("A1.1: Catalog.models() returns warm 60s RAM cache before querying SQLite model-cache", async (t) => {
  const store = await Store.open(":memory:");
  t.after(() => store.close());
  const catalog = new Catalog(store, new Subscriptions(store, ""));
  const provider = {
    api: "openai-completions",
    baseURL: "https://cached.example/v1",
    options: { baseURL: "https://cached.example/v1" },
  };
  const identity = catalog.identity(provider);
  await store.save("model-cache", identity, {
    at: Date.now(),
    models: { fast: { limit: { context: 128000, output: 8192 } } },
  });

  let modelCacheReads = 0;
  const origObject = store.object.bind(store);
  store.object = (async (kind: string, id: string) => {
    if (kind === "model-cache") modelCacheReads++;
    return await origObject(kind, id);
  }) as typeof store.object;

  const first = await catalog.models(provider);
  assert.equal(modelCacheReads, 1, "cold RAM cache loads from SQLite once");
  assert.ok(first.models.fast);

  const second = await catalog.models(provider);
  const third = await catalog.models(provider);
  assert.equal(modelCacheReads, 1, "warm 60s RAM cache must skip SQLite reads completely");
  assert.equal(second, first);
  assert.equal(third, first);
});

test("A3.1: EXECUTION_TARGET_PROPS stays concise while preserving cloud/client enum contract", () => {
  assert.deepEqual(EXECUTION_TARGET_PROPS.target.enum, ["cloud", "client"]);
  assert.equal(EXECUTION_TARGET_PROPS.target.type, "string");
  assert.equal(EXECUTION_TARGET_PROPS.clientId.type, "string");
  assert(EXECUTION_TARGET_PROPS.target.description.length <= 80);
  assert(EXECUTION_TARGET_PROPS.clientId.description.length <= 60);
});

test("A3.2 & A2.1: attachDynamic skips code_agent/browser_agent re-anchoring, dedupes identical tool boundaries without prefix mutation, and keeps Turn-2 user BOOST", async (t) => {
  const store = await Store.open(":memory:");
  t.after(() => store.close());
  const session = await store.newSession({ cwd: process.cwd(), title: "dyn-dedupe" });
  const key = `${session.id}:lightweight`;
  const p = new Providers();

  const u1 = await store.append(session.id, { role: "user", text: "build feature" });
  const a1 = await store.append(session.id, {
    role: "assistant",
    calls: [{ id: "c1", name: "code_agent", arguments: { task: "impl" } }],
  });
  const r1 = await store.append(session.id, {
    role: "tool",
    callId: "c1",
    name: "code_agent",
    text: '{"status":"completed"}',
  });

  // Turn 1 attaches dynamic after user turn.
  const turn1 = await p.dynamicPromptPersisted(store, key, [u1], "DYN-1\n\n" + BOOST);
  assert.equal(turn1.filter((m) => m.runtime === "dynamic").length, 1);

  // After code_agent completes, boundary remains u1 -> hasPersistedDynamicSnapshot is true and no duplicate dynamic is inserted.
  assert.equal(dynamicBoundaryAnchor([u1, a1, r1]).isToolBoundary, false);
  assert.equal(await p.hasPersistedDynamicSnapshot(store, key, [u1, a1, r1]), true);
  const afterCode = await p.dynamicPromptPersisted(store, key, [u1, a1, r1], "DYN-CHANGED-IGNORED");
  assert.deepEqual(afterCode.slice(0, turn1.length), turn1);
  assert.equal(afterCode.filter((m) => m.runtime === "dynamic").length, 1);

  // Same for browser_agent.
  const a2 = await store.append(session.id, {
    role: "assistant",
    calls: [{ id: "c2", name: "browser_agent", arguments: { task: "verify" } }],
  });
  const r2 = await store.append(session.id, {
    role: "tool",
    callId: "c2",
    name: "browser_agent",
    text: '{"status":"completed"}',
  });
  assert.equal(await p.hasPersistedDynamicSnapshot(store, key, [u1, a1, r1, a2, r2]), true);
  const afterBrowser = await p.dynamicPromptPersisted(store, key, [u1, a1, r1, a2, r2], "DYN-CHANGED-2");
  assert.deepEqual(afterBrowser.slice(0, afterCode.length), afterCode);
  assert.equal(afterBrowser.filter((m) => m.runtime === "dynamic").length, 1);

  // Tool boundary (memory_propose) with identical dynamic text must NOT duplicate, AND must record a sentinel
  // so subsequent tool rounds cannot retroactively insert a mutated dynamic prompt into the sent prefix.
  const a3 = await store.append(session.id, {
    role: "assistant",
    calls: [{ id: "c3", name: "memory_propose", arguments: { claim: "draft" } }],
  });
  const r3 = await store.append(session.id, {
    role: "tool",
    callId: "c3",
    name: "memory_propose",
    text: '{"status":"draft"}',
  });
  assert.equal(await p.hasPersistedDynamicSnapshot(store, key, [u1, a1, r1, a2, r2, a3, r3]), true);
  const afterMemSame = await p.dynamicPromptPersisted(store, key, [u1, a1, r1, a2, r2, a3, r3], "DYN-1\n\n" + BOOST);
  assert.deepEqual(afterMemSame.slice(0, afterBrowser.length), afterBrowser);
  assert.equal(afterMemSame.filter((m) => m.runtime === "dynamic").length, 1, "identical dynamic on tool boundary is deduped");

  // Simulate restart + later read tool call where rebuilt dynamic differs: prefix at r3 MUST NOT be mutated!
  const a4 = await store.append(session.id, {
    role: "assistant",
    calls: [{ id: "c4", name: "read", arguments: { path: "a.ts" } }],
  });
  const r4 = await store.append(session.id, { role: "tool", callId: "c4", name: "read", text: "ok" });
  const pRestarted = new Providers();
  assert.equal(await pRestarted.hasPersistedDynamicSnapshot(store, key, [u1, a1, r1, a2, r2, a3, r3, a4, r4]), true);
  const afterRead = await pRestarted.dynamicPromptPersisted(store, key, [u1, a1, r1, a2, r2, a3, r3, a4, r4], "DYN-DIFFERENT");
  assert.deepEqual(afterRead.slice(0, afterMemSame.length), afterMemSame, "sentinel prevents retroactive prefix mutation across restarts");

  // Turn 2 user message MUST still attach its dynamic snapshot even when identical to Turn 1 (preserves Epic BOOST reminder).
  const u2 = await store.append(session.id, { role: "user", text: "next turn" });
  assert.equal(await pRestarted.hasPersistedDynamicSnapshot(store, key, [u1, a1, r1, a2, r2, a3, r3, a4, r4, u2]), false);
  const turn2 = await pRestarted.dynamicPromptPersisted(store, key, [u1, a1, r1, a2, r2, a3, r3, a4, r4, u2], "DYN-1\n\n" + BOOST);
  assert.deepEqual(turn2.slice(0, afterRead.length), afterRead);
  assert.equal(turn2.at(-1)?.runtime, "dynamic");
  assert.equal(turn2.at(-1)?.text, BOOST, "identical body is not needed for the per-turn reminder");
  assert.equal(turn2.filter((m) => m.runtime === "dynamic").length, 2);

  // Memory tools never rebuild the user boundary, even if volatile context changed.
  const snaps = new Map<string, Message[]>();
  const s1 = attachDynamic([u1], "DYN-A", snaps);
  const s2 = attachDynamic([u1, a3, r3], "DYN-B", snaps);
  assert.deepEqual(s2.slice(0, s1.length), s1);
  assert.deepEqual(s2.at(-1), r3);
});

test("only new scheduler writers receive the implementation guidance", () => {
  const task = { taskId: "t", employeeId: "e", asyncCoordinator: true } as Session;
  const rule = /\[简洁编码\]/;
  assert.match(sessionFrozenToolRules(task), rule);
  assert.match(sessionFrozenToolRules({ ...task, phaseRole: "ui_polish_agent" }), rule);
  for (const phaseRole of ["browser_agent", "planner", "verifier"] as const)
    assert.doesNotMatch(sessionFrozenToolRules({ ...task, phaseRole }), rule);

  const legacy = { ...task, asyncCoordinator: false };
  assert.doesNotMatch(sessionFrozenToolRules(legacy), rule);
  assert.doesNotMatch(sessionFrozenToolRules({ ...legacy, phaseRole: "ui_polish_agent" }), rule);
});

test("A3.4, A3.5 & A2.2: emp_chat trims dead coding/AGENTS/skills bloat, frozen tool rules preserve existing sessions, and AGENTS.md cache invalidates cleanly", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "vega-agents-cache-"));
  const store = await Store.open(":memory:");
  t.after(async () => {
    invalidateProjectInstructions();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(join(dir, "AGENTS.md"), "rule-v1");
  const cfg = { systemPrompt: "", contextMode: "acp" } as Config;

  // emp_chat omits CODING_RULES, AGENTS.md, and skills dump while keeping EMPLOYEE_DECISION_RULES & IMAGE_MARKDOWN_RULES.
  const chatSession = { id: "chat-1", title: "c", cwd: dir, employeeId: "emp-1", createdAt: Date.now() } as Session;
  const chatStable = sessionStablePrompt(chatSession);
  assert.ok(chatStable.includes(EMPLOYEE_DECISION_RULES));
  assert.match(chatStable, /图片和截图用 Markdown/);
  assert.doesNotMatch(chatStable, /修改已有文件用 edit/);

  const chatDyn = await sessionDynamicPrompt(chatSession, cfg, store);
  assert.doesNotMatch(chatDyn, /rule-v1/);
  assert.doesNotMatch(chatDyn, /技能索引/);
  assert.doesNotMatch(chatDyn, /bash 使用/);

  // Non-chat task session keeps CODING_RULES, AGENTS.md (cached), and skills index.
  const taskSession = { id: "task-1", title: "t", cwd: dir, employeeId: "emp-1", taskId: "t-1", createdAt: Date.now() } as Session;
  assert.match(sessionStablePrompt(taskSession), /修改已有文件用 edit/);
  const taskDyn1 = await sessionDynamicPrompt(taskSession, cfg, store);
  assert.match(taskDyn1, /rule-v1/);
  assert.match(taskDyn1, /技能索引/);

  // Updating AGENTS.md on disk stays served from short-TTL cache until invalidated.
  await writeFile(join(dir, "AGENTS.md"), "rule-v2");
  const taskDynCached = await sessionDynamicPrompt(taskSession, cfg, store);
  assert.match(taskDynCached, /rule-v1/, "short-TTL cache avoids redundant FS walk within TTL");

  invalidateProjectInstructions(join(dir, "AGENTS.md"));
  const taskDynRefreshed = await sessionDynamicPrompt(taskSession, cfg, store);
  assert.match(taskDynRefreshed, /rule-v2/, "explicit invalidation picks up edited AGENTS.md immediately");

  // A3.5: sessionFrozenToolRules freezes static tool rules for all sessions (fresh or one-time versioned upgrade).
  assert.equal(FROZEN_SYSTEM_VERSION, 6);
  const frozenTaskRules = sessionFrozenToolRules(taskSession, {
    hasWorkspaceProbe: true,
    hasPhaseDelegation: true,
    hasUiPolish: true,
    yieldBackground: true,
    hasBash: true,
  });
  assert.ok(frozenTaskRules.includes(EMPLOYEE_TASK_RULES));
  assert.ok(frozenTaskRules.includes(WORKSPACE_RULE));
  assert.match(frozenTaskRules, /\[阶段委派\]/);
  assert.match(frozenTaskRules, /\[后台结果\]/);
  assert.doesNotMatch(frozenTaskRules, /\[Chrome 场景\]/, "scene-dependent CHROME_GATE_RULE stays in dynamic");

  const frozenChatRules = sessionFrozenToolRules(chatSession);
  assert.ok(frozenChatRules.includes(EMPLOYEE_CHAT_DELIVERY_RULES));
  assert.doesNotMatch(frozenChatRules, /\[热心市民任务\]|\[工作区\]/);

  const codePhaseSession = { ...taskSession, id: "phase-code", phaseRole: "code_agent" as const };
  const frozenCodePhase = sessionFrozenToolRules(codePhaseSession, { hasWorkspaceProbe: true, hasPhaseDelegation: true, yieldBackground: true, hasBash: true });
  assert.ok(frozenCodePhase.includes(WORKSPACE_RULE), "code_agent phaseRole freezes WORKSPACE_RULE when workspace_probe is exposed");
  assert.doesNotMatch(frozenCodePhase, /\[热心市民任务\]|\[阶段委派\]|\[后台结果\]/, "phaseRole excludes coordinator-only frozen tool rules");
  const browserPhaseSession = { ...taskSession, id: "phase-browser", phaseRole: "browser_agent" as const };
  assert.equal(sessionFrozenToolRules(browserPhaseSession, { hasWorkspaceProbe: false }), "");
});

test("C1: stepped hysteresis keeps message prefix byte-identical across Turns 1..10, batch-evicts to 2 on Turn 11, honors trimImages & openai-responses parity", async (t) => {
  const store = await Store.open(":memory:");
  t.after(() => store.close());
  const session = await store.newSession({ cwd: process.cwd(), scene: "computer", title: "hysteresis" });
  const ctx = await Context.open(store, session.id, "acp", "computer");

  const appendBrowserTurn = async (n: number) => {
    await store.append(session.id, {
      role: "assistant",
      calls: [{ id: `c-${n}`, name: "browser_view", arguments: { tab: "C1" } }],
    });
    await store.append(session.id, {
      role: "tool",
      callId: `c-${n}`,
      name: "browser_view",
      text: JSON.stringify({
        tabTag: "C1",
        snapshotId: `s-${n}`,
        elements: `[1] button "Btn ${n}"`,
        text: `body ${n}`,
        images: [{ path: `/shot-${n}.jpg`, url: `/api/files/shot-${n}.jpg`, frameStream: "C1:viewport" }],
      }),
      images: [{ mime: "image/jpeg", path: `/shot-${n}.jpg` }],
    });
  };

  await store.append(session.id, { role: "user", text: "browse" });
  const views: Message[][] = [];
  for (let n = 1; n <= 10; n++) {
    await appendBrowserTurn(n);
    const v = await ctx.promptView();
    views.push(v);
    const keptImgs = v.flatMap((m) => (m.images || []).map((im) => im.path));
    assert.equal(keptImgs.length, n, `Turn ${n} retains all ${n} screenshots up to HIGH=10`);
    if (n > 1) {
      assert.deepEqual(
        v.slice(0, views[n - 2].length),
        views[n - 2],
        `Turn ${n} must keep Turn ${n - 1} prefix 100% byte-identical (KV cache hit!)`,
      );
    }
  }

  // Turn 11 exceeds HIGH=10 -> batch-evict turns 1..9 in one step, keeping 10 & 11.
  await appendBrowserTurn(11);
  const turn11 = await ctx.promptView();
  assert.deepEqual(
    turn11.flatMap((m) => (m.images || []).map((im) => im.path)),
    ["/shot-10.jpg", "/shot-11.jpg"],
  );
  // Persisted eviction watermark survives Context reload.
  const reloaded = await Context.open(store, session.id, "acp", "computer");
  assert.deepEqual(await reloaded.promptView(), turn11);

  // Turns 12..19 stay 100% byte-identical on prefix with zero re-eviction!
  let prev = turn11;
  for (let n = 12; n <= 19; n++) {
    await appendBrowserTurn(n);
    const v = await reloaded.promptView();
    assert.deepEqual(v.slice(0, prev.length), prev, `Turn ${n} prefix stays byte-identical after batch eviction`);
    prev = v;
  }

  // Verify openai-responses with ctx.historyOptions() preserves all 6 retained images and keeps previous_response_id continuation intact across Turns 1..6!
  const responsesRequests: any[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    responsesRequests.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.writeHead(200, { "Content-Type": "text/event-stream" }).end(
      `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "ok" })}\n\n` +
        `data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", id: `resp-${responsesRequests.length}`, usage: { input_tokens: 100, output_tokens: 5 } } })}\n\n`,
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((r) => server.close(() => r()));
  });

  const respModel = resolveModel({
    model: "p/m",
    provider: {
      p: {
        api: "openai-responses",
        baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        models: { m: { modalities: { input: ["text", "image"] }, limit: { context: 128000, output: 8192 } } },
      },
    },
  });
  const providers = new Providers();
  providers.resolveImage = async (im) => ({ mime: im.mime, data: "AA==" });
  // Turn 1..4 on a fresh session: previous_response_id stays valid on every turn because historyImages does not re-trim to 2!
  const s2 = await store.newSession({ cwd: process.cwd(), scene: "computer", title: "resp-hysteresis" });
  const ctx2 = await Context.open(store, s2.id, "acp", "computer");
  await store.append(s2.id, { role: "user", text: "start" });
  for (let n = 1; n <= 4; n++) {
    await store.append(s2.id, { role: "assistant", calls: [{ id: `rc-${n}`, name: "browser_view", arguments: {} }] });
    await store.append(s2.id, {
      role: "tool",
      callId: `rc-${n}`,
      name: "browser_view",
      text: JSON.stringify({ tabTag: "T1", snapshotId: `rs-${n}`, elements: `[1] b${n}`, images: [{ path: `/r${n}.jpg` }] }),
      images: [{ mime: "image/jpeg", path: `/r${n}.jpg` }],
    });
    const pv = await ctx2.promptView();
    const reply = await providers.chat(respModel, "sys", pv, [], AbortSignal.timeout(5000), undefined, s2.id, undefined, false, undefined, "computer", ctx2.historyOptions());
    await store.append(s2.id, reply);
  }
  assert.deepEqual(
    responsesRequests.map((r) => r.previous_response_id),
    [undefined, "resp-1", "resp-2", "resp-3"],
    "openai-responses continuation stays intact through Turn 4 without sliding-window cache bust",
  );
  // Also verify bodyFor with skipImageTrim keeps all 4 images (does not re-trim to 2).
  const pv4 = await ctx2.promptView();
  const resolvedPaths: string[] = [];
  await bodyFor(respModel, "sys", pv4, [], async (im) => {
    resolvedPaths.push(im.path || "");
    return { mime: im.mime, data: "AA==" };
  }, undefined, undefined, ctx2.historyOptions());
  assert.deepEqual(resolvedPaths, ["/r1.jpg", "/r2.jpg", "/r3.jpg", "/r4.jpg"]);

  // trimImages: true immediately tightens 4 retained screenshots down to LOW=2.
  const trimmed = await ctx2.trimOldImages();
  assert.equal(trimmed, true);
  assert.deepEqual(
    (await ctx2.promptView()).flatMap((m) => (m.images || []).map((im) => im.path)),
    ["/r3.jpg", "/r4.jpg"],
  );

  let hot = await ctx2.promptView();
  for (let n = 5; n <= 8; n++) {
    await store.appendMany(s2.id, [{ role: "assistant", calls: [{ id: `rc-${n}`, name: "browser_view", arguments: {} }] }, {
      role: "tool", callId: `rc-${n}`, name: "browser_view", text: JSON.stringify({ tabTag: "T1", elements: `b${n}` }), images: [{ mime: "image/jpeg", path: `/r${n}.jpg` }],
    }]);
    const next = await ctx2.promptView();
    assert.deepEqual(next.slice(0, hot.length), hot);
    hot = next;
  }
  assert.equal(await ctx2.trimOldImages(), true, "a later emergency can shrink again");

  // Global image cap across multiple tabs never exceeds default 10 images (and honors explicit overrides).
  const watermarks: HistoryEvictionState = { dom: {}, images: {} };
  const multiRows: Message[] = [];
  let seq = 1;
  for (let n = 1; n <= 14; n++) {
    const tab = n % 2 === 0 ? "TabA" : "TabB";
    multiRows.push(
      { seq: seq++, role: "assistant", calls: [{ id: `m-${n}`, name: "browser_view", arguments: {} }] },
      {
        seq: seq++,
        role: "tool",
        callId: `m-${n}`,
        name: "browser_view",
        text: JSON.stringify({ tabTag: tab, snapshotId: `ms-${n}`, images: [{ path: `/${tab}-${n}.jpg` }] }),
        images: [{ mime: "image/jpeg", path: `/${tab}-${n}.jpg` }],
      },
    );
    const out = promptHistory(multiRows, { hysteresis: { watermarks } });
    const count = out.reduce((sum, m) => sum + (m.images?.length || 0), 0);
    assert(count <= 10, `global retained image count ${count} must never exceed 10 at turn ${n}`);
    if (n === 11) {
      assert.equal(count, 2, "crossing default global maxTotalImages=10 batch-evicts down to low=2");
    }
  }

  // Explicit high/maxTotalImages overrides remain honored cleanly.
  const customWatermarks: HistoryEvictionState = { dom: {}, images: {} };
  const customOut = promptHistory(multiRows.slice(0, 14), {
    hysteresis: { watermarks: customWatermarks, high: 6, low: 2, maxTotalImages: 6 },
  });
  const customCount = customOut.reduce((sum, m) => sum + (m.images?.length || 0), 0);
  assert.equal(customCount, 2, "explicit maxTotalImages=6 override evicts 7-turn multi-tab history down to low=2");
});

test("C6.1: openai-responses skips previous_response_id upfront on stateless hosts/options and caches 404 failures process-wide", async (t) => {
  resetResponsesContinuationCache();
  t.after(() => resetResponsesContinuationCache());

  const makeModel = (baseURL: string, extraOptions: Record<string, any> = {}, localAuth?: string): Model => ({
    ...resolveModel({
      model: "p/gpt-5",
      provider: {
        p: {
          api: "openai-responses",
          baseURL,
          options: extraOptions,
          models: { "gpt-5": { limit: { context: 128000, output: 8192 } } },
        },
      },
    }),
    ...(localAuth ? { localAuth } : {}),
  });

  assert.equal(responsesContinuationAllowed(makeModel("https://api.openai.com/v1")), false);
  assert.equal(responsesContinuationAllowed(makeModel("https://chatgpt.com/backend-api/codex", {}, "codex")), false);
  assert.equal(responsesContinuationAllowed(makeModel("https://gateway.test/v1", { responsesContinuation: false })), false);
  assert.equal(responsesContinuationAllowed(makeModel("https://gateway.test/v1", { supportsPreviousResponseId: false })), false);
  assert.equal(responsesContinuationAllowed(makeModel("https://api.openai.com/v1", { responsesContinuation: true })), true);
  assert.equal(responsesContinuationAllowed(makeModel("https://gateway.test/v1")), true);

  // Stateless proxy returns 404 on Session 1 Turn 2 -> process-wide cache skips previous_response_id on Session 2 Turn 2!
  const seenPrevIds: Array<string | undefined> = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    seenPrevIds.push(body.previous_response_id);
    if (body.previous_response_id) {
      res.writeHead(404, { "Content-Type": "application/json" }).end(JSON.stringify({ error: { message: "previous_response_id not found" } }));
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" }).end(
      `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "ok" })}\n\n` +
        `data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", id: `r-${seenPrevIds.length}`, usage: { input_tokens: 10, output_tokens: 2 } } })}\n\n`,
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((r) => server.close(() => r()));
  });

  const proxyModel = makeModel(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  const p = new Providers();
  const m1: Message = { role: "user", text: "one" };
  const r1 = await p.chat(proxyModel, "sys", [m1], [], AbortSignal.timeout(5000), undefined, "sess-A");
  await p.chat(proxyModel, "sys", [m1, r1, { role: "user", text: "two" }], [], AbortSignal.timeout(5000), undefined, "sess-A");
  assert.deepEqual(seenPrevIds, [undefined, "r-1", undefined], "Session A falls back once on 404");

  // Brand-new session (and even a brand-new Providers instance) skips previous_response_id upfront!
  const p2 = new Providers();
  const r2 = await p2.chat(proxyModel, "sys", [m1], [], AbortSignal.timeout(5000), undefined, "sess-B");
  await p2.chat(proxyModel, "sys", [m1, r2, { role: "user", text: "two" }], [], AbortSignal.timeout(5000), undefined, "sess-B");
  assert.deepEqual(seenPrevIds, [undefined, "r-1", undefined, undefined, undefined], "Session B avoids Turn-2 404 completely");
});

test("C6.2 & C6.3: polaris and narrator emit consistent prompt_cache_key; one-shot aux calls use short Anthropic retention (no 1h TTL)", async (t) => {
  // 1. Direct Anthropic 1h TTL vs 5m short retention on one-shot aux calls
  const anthropicModel: Model = resolveModel({
    model: "a/claude-sonnet-4-6",
    provider: {
      a: {
        api: "anthropic-messages",
        baseURL: "https://api.anthropic.com",
        models: { "claude-sonnet-4-6": { limit: { context: 200000, output: 8192 } } },
      },
    },
  });
  const regularBody = (await bodyFor(anthropicModel, "sys", [{ role: "user", text: "hi" }], [])).body;
  assert.equal(regularBody.system[0].cache_control.ttl, "1h", "regular interactive session keeps 1h TTL");

  const shortModel = { ...anthropicModel, options: { ...anthropicModel.options, cacheRetention: "short" } };
  const shortBody = (await bodyFor(shortModel, "sys", [{ role: "user", text: "hi" }], [])).body;
  assert.deepEqual(shortBody.system[0].cache_control, { type: "ephemeral" }, "short retention omits 1h TTL");

  // Verify Providers.chat automatically applies short retention to polaris / acp-emergency / vault-use
  const sentBodies: any[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    sentBodies.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.writeHead(200, { "Content-Type": "text/event-stream" }).end(
      `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n` +
        `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } })}\n\n` +
        `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } })}\n\n` +
        `data: ${JSON.stringify({ type: "message_stop" })}\n\n`,
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((r) => server.close(() => r()));
  });

  const longCapModel = resolveModel({
    model: "a/claude-sonnet-4-6",
    provider: {
      a: {
        api: "anthropic-messages",
        baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        options: { supportsLongCacheRetention: true },
        models: { "claude-sonnet-4-6": { limit: { context: 200000, output: 8192 } } },
      },
    },
  });
  const providers = new Providers();
  await providers.chat(longCapModel, "sys", [{ role: "user", text: "normal" }], [], AbortSignal.timeout(5000), undefined, "s1");
  await providers.chat(longCapModel, "sys", [{ role: "user", text: "aux1" }], [], AbortSignal.timeout(5000), undefined, "", undefined, false, undefined, "polaris");
  await providers.chat(longCapModel, "sys", [{ role: "user", text: "aux2" }], [], AbortSignal.timeout(5000), undefined, "", undefined, false, undefined, "acp-emergency");
  await providers.chat(longCapModel, "sys", [{ role: "user", text: "aux3" }], [{ name: "check_credential_use", description: "check", parameters: { type: "object" } }], AbortSignal.timeout(5000));

  assert.equal(sentBodies[0].system[0].cache_control.ttl, "1h");
  assert.equal(sentBodies[1].system[0].cache_control.ttl, undefined, "polaris uses 5m ephemeral");
  assert.equal(sentBodies[2].system[0].cache_control.ttl, undefined, "acp-emergency uses 5m ephemeral");
  assert.equal(sentBodies[3].system[0].cache_control.ttl, undefined, "vault-use uses 5m ephemeral");
  for (const b of sentBodies.slice(2, 4)) assert(!JSON.stringify(b.messages).includes("cache_control"));

  // 2. Polaris passes a consistent per-call cacheKey across multiple turns + short retention
  const dir = await mkdtemp(join(tmpdir(), "vega-polaris-cache-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "index.ts"), "export const answer = 42;\n");
  const polarisCacheKeys: Array<string | undefined> = [];
  const polarisRetentions: Array<string | undefined> = [];
  let polarisTurn = 0;
  const fakeEngine: any = {
    providers: {
      chat: async (model: Model, _sys: string, _msgs: Message[], _tools: any[], _sig: AbortSignal, _emit: any, _sess: string, cacheKey?: string) => {
        polarisCacheKeys.push(cacheKey);
        polarisRetentions.push(model.options.cacheRetention);
        polarisTurn++;
        if (polarisTurn === 1) {
          return { role: "assistant", text: JSON.stringify({ read: [{ path: "index.ts", lines: "1-10" }], done: false }) };
        }
        return { role: "assistant", text: JSON.stringify({ brief: "found", select: [{ path: "index.ts", full: true }], done: true }) };
      },
    },
  };
  await runPolaris({
    engine: fakeEngine,
    config: {} as Config,
    currentModel: longCapModel,
    cwd: dir,
    root: dir,
    task: "find answer",
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(polarisCacheKeys.length, 2);
  assert.match(polarisCacheKeys[0] || "", /^polaris:/);
  assert.equal(polarisCacheKeys[1], polarisCacheKeys[0], "Polaris turns 1 and 2 share one per-call cacheKey");
  assert.deepEqual(polarisRetentions, ["short", "short"]);

  // 3. Narrator sends the exact same deterministic cacheKey on Turn 1 (before DB session exists) and Turn 2!
  const store = await Store.open(":memory:");
  t.after(() => store.close());
  const narratorCalls: Array<{ session: string | undefined; cacheKey: string | undefined }> = [];
  let openCalls = 0;
  const narratorEngine: any = {
    config: async () => ({ scenes: { lightweight: ["p/m"] } }),
    configForUser: async () => ({ scenes: { lightweight: ["p/m"] } }),
    catalog: {
      resolve: async () => resolveModel({ model: "p/m", provider: { p: { api: "openai-completions", baseURL: "https://x.test", models: { m: { limit: { context: 128000, output: 8192 } } } } } }),
    },
    store,
    providers: {
      chat: async (_m: Model, _sys: string, _msgs: Message[], _tools: any[], _sig: AbortSignal, _emit: any, session?: string, cacheKey?: string) => {
        narratorCalls.push({ session, cacheKey });
        return { role: "assistant", calls: [{ id: `rc-${narratorCalls.length}`, name: "route_message", arguments: { targets: ["小A"], reason: "ok" } }] };
      },
    },
  };
  const setup = narratorSetup("研发群", "测试公告", [{ id: "e1", name: "小A", instruction: "写代码" }]);
  const first = await narrate(narratorEngine, {
    session: "",
    current: false,
    setup,
    members: [{ id: "e1", name: "小A", instruction: "写代码" }],
    notes: async () => ({ since: [], carry: [] }),
    message: "你好",
    usage: { userId: "u1", session: "group-sess-1" },
    open: async () => {
      openCalls++;
      return (await store.newSession({ title: "旁白" })).id;
    },
  });
  assert.equal(openCalls, 1);
  assert.equal(narratorCalls[0].session, undefined, "Turn 1 does not open a DB session before calling provider");
  assert.match(narratorCalls[0].cacheKey || "", /^narrator:[a-f0-9]{32}$/);

  await narrate(narratorEngine, {
    session: first!.session,
    current: true,
    setup,
    members: [{ id: "e1", name: "小A", instruction: "写代码" }],
    notes: async () => ({ since: ["#2 小A：在"], carry: [] }),
    message: "继续",
    usage: { userId: "u1", session: "group-sess-1" },
    open: async () => {
      openCalls++;
      return (await store.newSession({ title: "旁白2" })).id;
    },
  });
  assert.equal(openCalls, 1);
  assert.equal(narratorCalls[1].session, first!.session);
  assert.equal(narratorCalls[1].cacheKey, narratorCalls[0].cacheKey, "Turn 1 and Turn 2 share the exact same deterministic narrator cacheKey");
});

test("A2.4 & A2.3: background usage/soul queues flush cleanly without resurrecting deleted employees; resolveContextRefs avoids N+1 parent scans", async (t) => {
  const store = await Store.open(":memory:");
  t.after(() => store.close());

  // 1. Providers.flushUsage() drains queued async metering writes cleanly in order.
  const recorded: string[] = [];
  const server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" }).end(
      JSON.stringify({ model: "m", usage: { prompt_tokens: 10, completion_tokens: 2 }, choices: [{ finish_reason: "stop", message: { content: "ok" } }] }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((r) => server.close(() => r()));
  });
  const m = resolveModel({
    model: "p/m",
    provider: { p: { api: "openai-completions", baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, models: { m: { limit: { context: 64000, output: 4096 } } } } },
  });
  const p = new Providers();
  p.onRequestUsage = async (u) => {
    await new Promise((r) => setTimeout(r, 25));
    recorded.push(u.session || "");
  };
  await p.chat(m, "sys", [{ role: "user", text: "1" }], [], AbortSignal.timeout(5000), undefined, "s1", undefined, false, { userId: "u1", session: "s1" });
  assert.equal(recorded.length, 0, "async metering write does not block chat() return");
  await p.chat(m, "sys", [{ role: "user", text: "2" }], [], AbortSignal.timeout(5000), undefined, "s2", undefined, false, { userId: "u1", session: "s2" });
  await p.flushUsage();
  assert.deepEqual(recorded, ["s1", "s2"], "flushUsage drains queued metering writes in strict order");

  // 2. Soul queue flushes cleanly AND deleteEmployeeSoul prevents queued updates from resurrecting deleted employees.
  await initEmployeeSoul(store, "emp-live", "u1");
  queueObserveUserMessage(store, { employeeId: "emp-live", ownerId: "u1", userId: "u1", text: "谢谢你", channel: "private" });
  await flushSoulUpdates(store);
  const liveBond = await store.object<any>(BOND_KIND, bondStorageId("emp-live", peerKeyForUser("u1")));
  assert.equal(liveBond.totalTurns, 1);

  await initEmployeeSoul(store, "emp-del", "u1");
  queueObserveUserMessage(store, { employeeId: "emp-del", ownerId: "u1", userId: "u1", text: "谢谢你", channel: "private" });
  await store.transaction(async () => {
    await deleteEmployeeSoul(store, "emp-del");
  });
  await flushSoulUpdates(store);
  assert.equal(await store.object(SOUL_KIND, "emp-del"), undefined, "deleted employee soul must not be resurrected by queued write");

  // 3. resolveContextRefs reads parent via sharedMessages once (no N+1) across multiple phase:* refs without mutating frozen rows.
  const parent = await store.newSession({ cwd: process.cwd(), title: "parent" });
  const stage1 = await store.phaseStage(parent, "code_agent", "coding", "p/code", 1, "call-c1");
  const stage2 = await store.phaseStage(parent, "browser_agent", "computer", "p/vision", 2, "call-b1");
  await store.append(stage1.id, { role: "assistant", text: "code result alpha" });
  await store.append(stage2.id, { role: "assistant", text: "browser result beta" });
  await store.append(parent.id, { role: "user", text: "root task" });

  let rawParentReads = 0;
  let sharedParentReads = 0;
  const origMessages = store.messages.bind(store);
  const origShared = store.sharedMessages.bind(store);
  store.messages = (async (sid: string) => {
    if (sid === parent.id) rawParentReads++;
    return await origMessages(sid);
  }) as typeof store.messages;
  store.sharedMessages = (async (sid: string) => {
    if (sid === parent.id) sharedParentReads++;
    return await origShared(sid);
  }) as typeof store.sharedMessages;

  const mounted = await resolveContextRefs(store, parent, [`phase:${stage1.id}`, `phase:${stage2.id}`, "msg:1"]);
  assert.match(mounted, /code result alpha/);
  assert.match(mounted, /browser result beta/);
  assert.match(mounted, /root task/);
  assert.equal(sharedParentReads, 1, "parent messages loaded once via sharedMessages across multiple phase:* refs (no N+1)");
  const coldRawReads = rawParentReads;
  await resolveContextRefs(store, parent, [`phase:${stage1.id}`, `phase:${stage2.id}`, "msg:1"]);
  assert.equal(rawParentReads, coldRawReads, "warm sharedMessages serves subsequent resolveContextRefs with zero extra store.messages reads");
});

test("emp_chat exposes owner-only sqlite:skill handles without leaking descriptions or group chat handles", async (t) => {
  const store = await Store.open(":memory:");
  t.after(() => store.close());
  await store.save("skill:emp-1", "cls-alert-duty", {
    id: "cls-alert-duty",
    name: "cls-alert-duty",
    description: "SECRET PRIVATE DESCRIPTION DO NOT LEAK",
    content: "SECRET PRIVATE BODY",
  });
  const cfg = { systemPrompt: "", contextMode: "acp" } as Config;
  const privateChat = { id: "chat-p", title: "c", cwd: process.cwd(), employeeId: "emp-1", createdAt: Date.now() } as Session;
  const privateDyn = await sessionDynamicPrompt(privateChat, cfg, store);
  assert.match(privateDyn, /sqlite:skill\/cls-alert-duty/);
  assert.doesNotMatch(privateDyn, /SECRET PRIVATE DESCRIPTION/);
  assert.doesNotMatch(privateDyn, /SECRET PRIVATE BODY/);
  assert.doesNotMatch(privateDyn, /技能索引/);

  const groupChat = { ...privateChat, id: "chat-g", groupId: "grp-1" } as Session;
  const groupDyn = await sessionDynamicPrompt(groupChat, cfg, store);
  assert.doesNotMatch(groupDyn, /sqlite:skill\/cls-alert-duty/);
});
