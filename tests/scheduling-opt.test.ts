import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, type Call, type Message, type Session } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { completeBashJob, createBashJob, resetBashJobs } from "../server/core/bash-jobs";
import { setWorkPrinciples } from "../server/core/work-principles";
import { BOOST, CODING_RULES, EMPLOYEE_SCENE_RULES, FROZEN_SYSTEM_VERSION } from "../server/core/prompt";
import { sleep } from "../server/core/util";

const MODEL_CFG = {
  model: "p/light",
  scenes: {
    lightweight: ["p/light"],
    coding: ["p/light"],
    computer: ["p/vision"],
  },
  provider: {
    p: {
      api: "openai-completions" as const,
      baseURL: "https://unused.test/v1",
      models: {
        light: { modalities: { input: ["text"] }, limit: { context: 128000, output: 8192 } },
        vision: { modalities: { input: ["text", "image"] }, limit: { context: 128000, output: 8192 } },
      },
    },
  },
};

const mkCall = (id: string, name: string, args: Record<string, any> = {}): Call => ({ id, name, arguments: args });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

async function until(cond: () => unknown, why: string) {
  for (let i = 0; i < 600; i++) {
    if (await cond()) return;
    await sleep(10);
  }
  assert.fail(why);
}

async function makeEngine(t: TestContext, extraConfig: Record<string, any> = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "vega-sched-opt-"));
  const store = await Store.open(":memory:");
  const engine = await Engine.create(
    store,
    new Catalog(store, new Subscriptions(store, "")),
    new Chrome(store, new ChromeBridge(), ""),
  );
  engine.employee.closed = true;
  await store.put("config", { ...MODEL_CFG, ...extraConfig });
  t.after(async () => {
    resetBashJobs();
    await engine.close();
    await store.close();
    await rm(cwd, { recursive: true, force: true });
  });
  return { cwd, store, engine };
}

test("A1.4: mcpSessions shares by phaseRootId + execution side and isolates opposite-side phase sessions", async (t) => {
  const { cwd, store, engine } = await makeEngine(t);
  const cfg = { ...MODEL_CFG, mcp: { demo: { url: "https://example.invalid/mcp" } } } as any;
  const parent = await store.newSession({ cwd, title: "parent", model: "p/light", scene: "lightweight", localAgent: false });
  const phaseSameSide = await store.newSession({
    cwd,
    title: "phase-cloud",
    model: "p/light",
    scene: "coding",
    phaseParent: parent.id,
    phaseRole: "code_agent",
    localAgent: false,
  });
  const phaseOtherSide = await store.newSession({
    cwd,
    title: "phase-client",
    model: "p/light",
    scene: "coding",
    phaseParent: parent.id,
    phaseRole: "code_agent",
    localAgent: true,
  });

  const parentClient = await engine.mcpFor(parent, cfg);
  const sameSideClient = await engine.mcpFor(phaseSameSide, cfg);
  const otherSideClient = await engine.mcpFor(phaseOtherSide, cfg);
  assert.equal(sameSideClient, parentClient, "same-side phase child must reuse parent MCP client");
  assert.notEqual(otherSideClient, parentClient, "opposite-side phase child must use its own side key");
  assert.equal(engine.mcpSessions.has(`${parent.id}:cloud`), true);
  assert.equal(engine.mcpSessions.has(`${parent.id}:client`), true);
});

test("A1.5: notifyTaskbar reacts to 'done' and debounces bursts", async (t) => {
  const { cwd, store, engine } = await makeEngine(t);
  const session = await store.newSession({ cwd, ownerId: "u1", clientId: "c1", title: "tb", model: "p/light", scene: "lightweight" });
  const pushes: Array<{ userId: string; clientId?: string }> = [];
  engine.statusPush = (userId, clientId) => pushes.push({ userId, clientId });

  engine.emit({ type: "started", session: session.id });
  engine.emit({ type: "message_end", session: session.id });
  engine.emit({ type: "done", session: session.id, data: { error: false } });
  await sleep(60);
  assert.equal(pushes.length, 0, "pushes should be debounced within 250ms window");
  await sleep(260);
  assert.equal(pushes.length, 1, "burst of started/message_end/done coalesces into 1 statusPush");
  assert.deepEqual(pushes[0], { userId: "u1", clientId: "c1" });
});

test("A2.3: startup saveSession is coalesced to 1 write before providers.chat and K outcomes commit in 1 transaction", async (t) => {
  const { cwd, store, engine } = await makeEngine(t);
  const session = await store.newSession({ cwd, title: "新会话", model: "p/light", scene: "lightweight" });

  let savesBeforeFirstChat = 0;
  let totalSaves = 0;
  let firstChatSeen = false;
  let persistedTurnInProgress = false;
  let persistedFrozen = false;
  const origSave = store.saveSession.bind(store);
  store.saveSession = async (s: Session) => {
    totalSaves++;
    if (!firstChatSeen) savesBeforeFirstChat++;
    return origSave(s);
  };

  let txCountDuringOutcomes = 0;
  let countingTx = false;
  const origTx = store.transaction.bind(store);
  store.transaction = async (fn: any) => {
    if (countingTx) txCountDuringOutcomes++;
    return origTx(fn);
  };

  let turn = 0;
  engine.providers.chat = async () => {
    if (!firstChatSeen) {
      firstChatSeen = true;
      const persisted = await store.session(session.id);
      persistedTurnInProgress = !!persisted.turnInProgress;
      persistedFrozen = !!persisted.frozenSystem;
    }
    turn++;
    if (turn === 1) {
      countingTx = true;
      return {
        role: "assistant",
        calls: [
          mkCall("c1", "context_budget", {}),
          mkCall("c2", "context_budget", {}),
          mkCall("c3", "context_budget", {}),
          mkCall("c4", "context_budget", {}),
        ],
      };
    }
    countingTx = false;
    return { role: "assistant", text: "all four done" };
  };

  await engine.run(session.id, { role: "user", text: "run four tools" });
  assert.equal(savesBeforeFirstChat, 1, "startup saveSession must coalesce into a single DB write before providers.chat");
  assert.equal(persistedTurnInProgress, true, "turnInProgress=true must be persisted before providers.chat");
  assert.equal(persistedFrozen, true, "frozenSystem must be persisted before providers.chat");
  assert.equal(totalSaves, 2, "entire run should only do 1 startup saveSession + 1 finally saveSession");
  // During turn 1 -> turn 2, the 4 tool outcomes should share 1 outer transaction (note nested store.append calls also invoke store.transaction reentrantly, so verify via DB writes / outer tx count).
  const msgs = await store.messages(session.id);
  assert.equal(msgs.filter((m) => m.role === "tool").length, 4);
  // 1 transaction for assistant reply append + 1 transaction for appendMany(4 tool outcomes) = 2 (NOT 1 + 4 = 5).
  assert.equal(txCountDuringOutcomes, 2, "4 tool outcomes must commit in 1 batched appendMany transaction");
});

test("A3.3: task sessions omit 30-task taskIndex while preserving system = stable + principles", async (t) => {
  const { cwd, store, engine } = await makeEngine(t);
  await setWorkPrinciples(store, "owner1", "全局原则：必须核实再交付。");
  const emp = await engine.employee.create({ name: "研发搭档", cwd, instruction: "个人原则：代码改动需单测。" }, "owner1");
  const employee = await engine.employee.for(emp.id);
  for (let i = 1; i <= 5; i++) {
    await employee.execute("", { action: "add", kind: "todo", text: `历史任务 #${i} 编号 TASK-${i}`, cwd });
  }
  const tasks = (await employee.state({ runs: false })).tasks;
  const targetTask = tasks[0];

  const taskSession = await store.newSession({
    cwd,
    ownerId: "owner1",
    employeeId: emp.id,
    asyncCoordinator: true,
    taskId: targetTask.id,
    title: "task-work",
    model: "p/light",
    scene: "lightweight",
  });

  const captured = new Map<string, { system: string; messages: Message[] }>();
  engine.providers.chat = async (_model, system, messages, _defs, _sig, _emit, sid) => {
    captured.set(sid!, { system, messages });
    return { role: "assistant", text: "parent finished" };
  };

  await engine.run(taskSession.id, { role: "user", text: "执行任务" });
  const parentReq = captured.get(taskSession.id);
  assert(parentReq, "parent request captured");

  assert.match(parentReq.system, /全局原则：必须核实再交付/);
  assert.match(parentReq.system, /个人原则：代码改动需单测/);
  assert.doesNotMatch(JSON.stringify(parentReq.messages), /当前任务索引/, "task session must omit 30-task taskIndex");

  // Meanwhile, employee chat session (!taskId) still includes 当前任务索引.
  const chatSession = await store.newSession({
    cwd,
    ownerId: "owner1",
    employeeId: emp.id,
    title: "emp-chat",
    model: "p/light",
    scene: "lightweight",
  });
  let chatMessages: Message[] = [];
  engine.providers.chat = async (_m, _s, messages) => {
    chatMessages = messages;
    return { role: "assistant", text: "chat ok" };
  };
  await engine.run(chatSession.id, { role: "user", text: "看看有哪些任务" });
  assert.match(JSON.stringify(chatMessages), /当前任务索引/, "employee chat session must retain taskIndex");
});

test("C2.1 & C2.2: confirmWorkspace skips read-only turns, overlaps mutating batches with next TTFT, and awaits before next mutator & exit", async (t) => {
  const { cwd, store, engine } = await makeEngine(t);
  const emp = await engine.employee.create({ name: "本机助手", cwd }, "owner1");
  const session = await store.newSession({
    cwd,
    ownerId: "owner1",
    employeeId: emp.id,
    asyncCoordinator: true,
    taskId: "task-c2",
    localAgent: true,
    clientId: "client-1",
    title: "c2",
    model: "p/light",
    scene: "lightweight",
  });

  // 1. Pure read-only turn: 0 checkpoint calls.
  let checkpointCalls = 0;
  engine.handoffs.checkpoint = async () => { checkpointCalls++; return undefined; };
  let turn = 0;
  engine.providers.chat = async () => {
    turn++;
    if (turn === 1) return { role: "assistant", calls: [mkCall("r1", "context_budget", {})] };
    return { role: "assistant", text: "read-only done" };
  };
  await engine.run(session.id, { role: "user", text: "check budget" });
  assert.equal(checkpointCalls, 0, "pure read-only turn must NOT trigger confirmWorkspace/checkpoint");

  // 2. Mutating turn: checkpoint launches asynchronously (overlaps next LLM TTFT),
  //    must be awaited strictly before the next local mutator, and strictly before Engine.run exits.
  const timeline: string[] = [];
  const cp1Gate = deferred<void>();
  const cp2Gate = deferred<void>();
  let cpIndex = 0;
  engine.handoffs.checkpoint = async () => {
    const idx = ++cpIndex;
    timeline.push(`cp${idx}:start`);
    await (idx === 1 ? cp1Gate.promise : cp2Gate.promise);
    timeline.push(`cp${idx}:end`);
    return undefined;
  };
  // Stub batch execution so we don't need a live local-agent websocket for write.
  const origBatch = engine.batch.bind(engine);
  engine.batch = async (tools, calls, model, offered, onSettled, runPhase) => {
    if (calls.every((c) => c.name === "write")) {
      return calls.map((c, i) => {
        timeline.push(`tool:${c.id}`);
        const out = { value: { ok: true } };
        onSettled?.(i, out);
        return out;
      });
    }
    return origBatch(tools, calls, model, offered, onSettled, runPhase);
  };

  let mutTurn = 0;
  const chat2Started = deferred<void>();
  const chat3Started = deferred<void>();
  engine.providers.chat = async () => {
    mutTurn++;
    timeline.push(`chat${mutTurn}:start`);
    if (mutTurn === 1) return { role: "assistant", calls: [mkCall("w1", "write", { path: "a.txt", content: "1" })] };
    if (mutTurn === 2) {
      chat2Started.resolve();
      return { role: "assistant", calls: [mkCall("w2", "write", { path: "b.txt", content: "2" })] };
    }
    chat3Started.resolve();
    return { role: "assistant", text: "mutations done" };
  };

  let runFinished = false;
  const runPromise = engine.run(session.id, { role: "user", text: "write two files" }).then(() => { runFinished = true; });
  await chat2Started.promise;
  // Prove overlap: chat2 started BEFORE cp1 resolved!
  assert(timeline.includes("cp1:start"), "cp1 must have started after w1");
  assert(!timeline.includes("cp1:end"), "chat2 must overlap with in-flight cp1");
  await sleep(30);
  assert(!timeline.includes("tool:w2"), "next local mutator w2 MUST wait for in-flight cp1 to finish");

  cp1Gate.resolve();
  await chat3Started.promise;
  assert(timeline.indexOf("cp1:end") < timeline.indexOf("tool:w2"), "cp1 must finish strictly before w2 executes");
  assert(timeline.includes("cp2:start"), "cp2 must start after w2");
  await sleep(30);
  assert.equal(runFinished, false, "Engine.run MUST NOT exit while cp2 is still in-flight");

  cp2Gate.resolve();
  await runPromise;
  assert.equal(runFinished, true);
  assert(timeline.includes("cp2:end"), "cp2 must complete before Engine.run exits");
});

test("C5.1 & C5.2: fine-grained MCP/UI_POLISH_TOOLS/cross-side code_agent parallelism and split browserConcurrencyScope", async (t) => {
  const { cwd, store, engine } = await makeEngine(t);

  const runBatch = (
    calls: Call[],
    sessionPatch: Partial<Session>,
    mcpConfig?: Record<string, any>,
    mcp?: any,
    runPhase?: (c: Call, i: number) => Promise<any>,
  ) => {
    const log: string[] = [];
    let active = 0, peak = 0;
    const tools = {
      session: { id: "s-c5", cwd, localAgent: false, ...sessionPatch },
      config: { ...MODEL_CFG, ...(mcpConfig ? { mcp: mcpConfig } : {}) },
      mcp,
      signal: new AbortController().signal,
      execute: async (c: Call) => {
        log.push(c.id + ":start");
        peak = Math.max(peak, ++active);
        await sleep(20);
        active--;
        log.push(c.id + ":end");
        return { value: {} };
      },
    } as any;
    const wrappedPhase = runPhase
      ? async (c: Call, i: number) => {
          log.push(c.id + ":start");
          peak = Math.max(peak, ++active);
          await sleep(20);
          active--;
          log.push(c.id + ":end");
          return runPhase(c, i);
        }
      : undefined;
    return engine
      .batch(tools, calls, {} as any, new Set(calls.map((c) => c.name)), undefined, wrappedPhase)
      .then(() => ({ peak, log }));
  };

  // 1. HTTP MCP, mcp(list), and readOnlyHint MCP parallelize with local write.
  const fakeMcp = {
    described: new Map([
      ["stdio_ro", new Map([["inspect", JSON.stringify({ name: "inspect", annotations: { readOnlyHint: true } })]])],
    ]),
  };
  const mcpCfg = {
    http_srv: { url: "https://mcp.example/v1" },
    stdio_ro: { command: "node", args: ["ro.js"] },
    stdio_rw: { command: "node", args: ["rw.js"] },
  };
  const parMcp = await runBatch(
    [
      mkCall("w1", "write", { path: "f1.ts", content: "x" }),
      mkCall("m_list", "mcp", { op: "list", server: "stdio_rw" }),
      mkCall("m_http", "mcp", { op: "call", server: "http_srv", tool: "mutate" }),
      mkCall("m_ro", "mcp", { op: "call", server: "stdio_ro", tool: "inspect" }),
    ],
    { localAgent: true },
    mcpCfg,
    fakeMcp,
  );
  assert.equal(parMcp.peak, 4, "write + mcp(list) + HTTP mcp(call) + readOnlyHint mcp(call) must all overlap");

  // 2. Local stdio non-readOnly mcp(call) stays serialized with same-side write.
  const serMcp = await runBatch(
    [
      mkCall("w1", "write", { path: "f1.ts", content: "x" }),
      mkCall("m_rw", "mcp", { op: "call", server: "stdio_rw", tool: "mutate" }),
    ],
    { localAgent: true },
    mcpCfg,
    fakeMcp,
  );
  assert.equal(serMcp.peak, 1, "local stdio mutating mcp(call) must serialize with same-side write");
  assert.deepEqual(serMcp.log, ["w1:start", "w1:end", "m_rw:start", "m_rw:end"]);

  // 3. UI_POLISH_TOOLS parallelize with read/polaris and ui_visual_diff+ui_visual_diff, while serializing against CHROME_TOOLS.
  const parUi = await runBatch(
    [
      mkCall("r1", "read", { path: "a.ts" }),
      mkCall("d1", "ui_visual_diff", { before: "a.png", after: "b.png" }),
      mkCall("d2", "ui_visual_diff", { before: "c.png", after: "d.png" }),
    ],
    { localAgent: true },
  );
  assert.equal(parUi.peak, 3, "read + two ui_visual_diff calls must overlap");

  const serUi = await runBatch(
    [
      mkCall("p1", "ui_style_patch", { selector: "body" }),
      mkCall("bv", "browser_view", {}),
    ],
    { localAgent: true },
  );
  assert.equal(serUi.peak, 1, "ui_style_patch must serialize against browser_view (CHROME_TOOLS)");

  // 4. Cross-side code_agent(cloud) + write(client) parallelize; same-side code_agent(cloud) + write(cloud) serialize.
  const crossSide = await runBatch(
    [
      mkCall("ca", "code_agent", { target: "cloud", task: "build" }),
      mkCall("w1", "write", { target: "client", path: "local.ts", content: "1" }),
    ],
    { localAgent: false },
    undefined,
    undefined,
    async () => ({ value: {} }),
  );
  assert.equal(crossSide.peak, 2, "cross-side code_agent(cloud) + write(client) must overlap");

  const sameSide = await runBatch(
    [
      mkCall("ca", "code_agent", { target: "cloud", task: "build" }),
      mkCall("w1", "write", { target: "cloud", path: "cloud.ts", content: "1" }),
    ],
    { localAgent: false },
    undefined,
    undefined,
    async () => ({ value: {} }),
  );
  assert.equal(sameSide.peak, 1, "same-side code_agent(cloud) + write(cloud) must stay serialized");

  // 5. browserConcurrencyScope splits cloud Chrome from local client Chrome(s).
  const cloudScope = engine.browserConcurrencyScope({ id: "s1", ownerId: "u1", localBrowser: false });
  const localC1 = engine.browserConcurrencyScope({ id: "s2", ownerId: "u1", localBrowser: true, browserClientId: "c1" });
  const localC2 = engine.browserConcurrencyScope({ id: "s3", ownerId: "u1", localBrowser: true, browserClientId: "c2" });
  assert.notEqual(cloudScope, localC1);
  assert.notEqual(localC1, localC2);
  const now = Date.now();
  engine.recordBrowserCdpContention(localC1, true, "CDP timeout", now);
  assert.equal(engine.isBrowserSerialThrottled(localC1, now + 100), true);
  assert.equal(engine.isBrowserSerialThrottled(cloudScope, now + 100), false, "local Chrome throttle must not throttle cloud Chrome");
  assert.equal(engine.isBrowserSerialThrottled(localC2, now + 100), false, "client c1 throttle must not throttle client c2");
});

test("Cache-prefix invariance: A2.1 pure tool rounds skip dynamic rebuild; legacy sessions upgrade ONCE via FROZEN_SYSTEM_VERSION and stay byte-identical", async (t) => {
  const { cwd, store, engine } = await makeEngine(t);
  await setWorkPrinciples(store, "owner1", "原则：保持精准。");
  const emp = await engine.employee.create({ name: "缓存守卫", cwd }, "owner1");
  const employee = await engine.employee.for(emp.id);
  const taskId = (await employee.execute("", { action: "add", kind: "todo", text: "检查缓存前缀", cwd })).value.id as string;

  // 1. Fresh task session: freezes static tool rules (A3.5), keeps byte-identical system + message prefix across tool rounds & phase returns (A2.1 + A3.2).
  const taskSession = await store.newSession({
    cwd,
    ownerId: "owner1",
    employeeId: emp.id,
    asyncCoordinator: true,
    taskId,
    title: "cache-task",
    model: "p/light",
    scene: "lightweight",
  });
  const parentRequests: Array<{ system: string; messages: Message[]; defsJson: string }> = [];
  let parentTurn = 0;
  engine.providers.chat = async (_m, system, messages, defs, _sig, _e, sid) => {
    if (sid !== taskSession.id) {
      return { role: "assistant", text: "code phase verified" };
    }
    parentRequests.push({ system, messages: structuredClone(messages), defsJson: JSON.stringify(defs) });
    parentTurn++;
    if (parentTurn === 1) return { role: "assistant", calls: [mkCall("t1", "context_budget", {})] };
    if (parentTurn === 2) return { role: "assistant", calls: [mkCall("ph1", "delegate", { scene: "computer", task: "run quick check" })] };
    return { role: "assistant", text: "all verified" };
  };
  await engine.run(taskSession.id, { role: "user", text: "执行多轮工具和阶段" });
  assert.equal(parentRequests.length, 3);
  assert.equal(parentRequests[1].system, parentRequests[0].system, "system must be byte-identical across tool rounds");
  assert.equal(parentRequests[2].system, parentRequests[0].system, "system must be byte-identical after code_agent phase return");
  assert.equal(parentRequests[1].defsJson, parentRequests[0].defsJson, "tool schemas must be byte-identical across tool rounds");
  assert.equal(parentRequests[2].defsJson, parentRequests[0].defsJson, "tool schemas must be byte-identical after phase return");
  assert.deepEqual(
    parentRequests[1].messages.slice(0, parentRequests[0].messages.length),
    parentRequests[0].messages,
    "Round 2 prefix must be byte-identical to Round 1 (A2.1 skipped dynamic rebuild)",
  );
  assert.deepEqual(
    parentRequests[2].messages.slice(0, parentRequests[1].messages.length),
    parentRequests[1].messages,
    "Round 3 prefix after code_agent must be byte-identical to Round 2 (A3.2)",
  );
  // A3.2: Only ONE dynamic snapshot in the entire 3-round single-user-turn transcript (no duplication on code_agent return!).
  const dynCount = parentRequests[2].messages.filter((m) => m.runtime === "dynamic").length;
  assert.equal(dynCount, 1, "code_agent return must NOT duplicate dynamic prompt");
  // A3.5: Fresh session froze [热心市民任务] in frozenSystem with FROZEN_SYSTEM_VERSION and did NOT repeat it in dynamic.
  const persistedFresh = await store.session(taskSession.id);
  assert.equal(persistedFresh.frozenSystemVersion, FROZEN_SYSTEM_VERSION, "fresh task session stamps frozenSystemVersion");
  assert.match(persistedFresh.frozenSystem || "", /\[热心市民任务\]/, "fresh task session freezes EMPLOYEE_TASK_RULES in frozenSystem");
  assert.doesNotMatch(
    parentRequests[0].messages.find((m) => m.runtime === "dynamic")?.text || "",
    /\[热心市民任务\]/,
    "fresh task session does not duplicate frozen EMPLOYEE_TASK_RULES in dynamic",
  );

  // 2. Fresh emp_chat session (A3.4): omits CODING_RULES and EMPLOYEE_SCENE_RULES from frozenSystem.
  const freshChat = await store.newSession({
    cwd,
    ownerId: "owner1",
    employeeId: emp.id,
    title: "fresh-chat",
    model: "p/light",
    scene: "lightweight",
  });
  let freshChatSystem = "";
  engine.providers.chat = async (_m, system) => {
    freshChatSystem = system;
    return { role: "assistant", text: "hi" };
  };
  await engine.run(freshChat.id, { role: "user", text: "你好" });
  assert.doesNotMatch(freshChatSystem, /代码检索与阅读|新主任务统一先用轻量模型/, "fresh emp_chat omits coding & scene rules");
  const persistedFreshChat = await store.session(freshChat.id);
  assert.equal(persistedFreshChat.frozenSystemVersion, FROZEN_SYSTEM_VERSION);
  assert.match(persistedFreshChat.frozenSystem || "", /\[产物交付与派单\]/, "fresh emp_chat freezes delivery rules");

  // 3. Legacy task session without frozenSystemVersion: upgrades ONCE on next send (preserving boostFrozen),
  //    stamps frozenSystemVersion, and stays 100% byte-identical on Turn 2 & Turn 3.
  const legacyTask = await store.newSession({
    cwd,
    ownerId: "owner1",
    employeeId: emp.id,
    asyncCoordinator: true,
    taskId,
    title: "legacy-task",
    model: "p/light",
    scene: "lightweight",
    frozenSystem: "OLD_LEGACY_TASK_PREFIX_WITHOUT_FROZEN_TOOLS",
    boostFrozen: true,
  });
  const legacyTaskSeen: Array<{ sid: string; system: string; messages: Message[] }> = [];
  let legacyTurn = 0;
  engine.providers.chat = async (_m, system, messages, _d, _sig, _e, sid) => {
    legacyTaskSeen.push({ sid: sid!, system, messages: structuredClone(messages) });
    if (sid === legacyTask.id) legacyTurn++;
    return { role: "assistant", text: `ok-${legacyTurn}` };
  };
  await engine.run(legacyTask.id, { role: "user", text: "老任务第1次发送" });
  const upgradedTask = await store.session(legacyTask.id);
  assert.equal(upgradedTask.frozenSystemVersion, FROZEN_SYSTEM_VERSION, "legacy task stamps frozenSystemVersion on upgrade");
  assert.notEqual(upgradedTask.frozenSystem, "OLD_LEGACY_TASK_PREFIX_WITHOUT_FROZEN_TOOLS", "legacy task upgrades frozenSystem once");
  assert.match(upgradedTask.frozenSystem || "", /\[热心市民任务\]/, "upgraded legacy task freezes EMPLOYEE_TASK_RULES");
  assert.match(upgradedTask.frozenSystem || "", /\[工作区\]/, "upgraded legacy task freezes WORKSPACE_RULE");
  assert.match(upgradedTask.frozenSystem || "", /长程主执行者/, "upgraded coordinator freezes current delegation rules");
  assert.ok(upgradedTask.frozenSystem!.includes(BOOST), "one-time upgrade preserves existing boostFrozen=true");
  assert.doesNotMatch(
    legacyTaskSeen[0].messages.find((m) => m.runtime === "dynamic")?.text || "",
    /\[热心市民任务\]/,
    "upgraded task does not repeat frozen rules in dynamic",
  );

  // Change config systemPrompt before Turn 2 & Turn 3: upgraded session MUST NOT regenerate frozenSystem!
  const cfgBefore = await store.get<any>("config", MODEL_CFG);
  await store.put("config", { ...cfgBefore, systemPrompt: "SHOULD_NOT_ENTER_FROZEN_SYSTEM" });
  await engine.run(legacyTask.id, { role: "user", text: "老任务第2次发送" });
  await engine.run(legacyTask.id, { role: "user", text: "老任务第3次发送" });
  const afterTurn3 = await store.session(legacyTask.id);
  assert.equal(afterTurn3.frozenSystem, upgradedTask.frozenSystem, "upgraded frozenSystem stays 100% byte-identical on Turn 2 & Turn 3");
  assert.doesNotMatch(afterTurn3.frozenSystem || "", /SHOULD_NOT_ENTER_FROZEN_SYSTEM/);
  const parentCalls = legacyTaskSeen.filter((r) => r.sid === legacyTask.id);
  assert.equal(parentCalls[1].system, parentCalls[0].system, "Turn 2 system is byte-identical to Turn 1");
  assert.equal(parentCalls.at(-1)!.system, parentCalls[0].system, "Turn 3 system is byte-identical to Turn 1");

  // 4. Legacy emp_chat session containing old CODING_RULES & EMPLOYEE_SCENE_RULES (no frozenSystemVersion):
  //    upgrades ONCE to the slim emp_chat prefix and never regenerates afterwards.
  const legacyChat = await store.newSession({
    cwd,
    ownerId: "owner1",
    employeeId: emp.id,
    title: "legacy-chat",
    model: "p/light",
    scene: "lightweight",
    frozenSystem: `OLD_CHAT\n${CODING_RULES}\n${EMPLOYEE_SCENE_RULES}`,
  });
  const legacyChatSystems: string[] = [];
  engine.providers.chat = async (_m, system) => {
    legacyChatSystems.push(system);
    return { role: "assistant", text: "收到" };
  };
  await engine.run(legacyChat.id, { role: "user", text: "老沟通会话第1次" });
  const upgradedChat = await store.session(legacyChat.id);
  assert.equal(upgradedChat.frozenSystemVersion, FROZEN_SYSTEM_VERSION);
  assert.doesNotMatch(upgradedChat.frozenSystem || "", /代码检索与阅读|新主任务统一先用轻量模型/, "upgraded legacy emp_chat drops CODING_RULES & EMPLOYEE_SCENE_RULES");
  assert.match(upgradedChat.frozenSystem || "", /\[产物交付与派单\]/, "upgraded legacy emp_chat freezes delivery rules");

  await store.put("config", { ...cfgBefore, systemPrompt: "ANOTHER_CHANGE_IGNORED_AFTER_UPGRADE" });
  await engine.run(legacyChat.id, { role: "user", text: "老沟通会话第2次" });
  assert.equal((await store.session(legacyChat.id)).frozenSystem, upgradedChat.frozenSystem, "upgraded emp_chat stays 100% frozen on subsequent turns");
  assert.equal(legacyChatSystems[1], legacyChatSystems[0], "emp_chat system stays byte-identical after one-time upgrade");
});

test("C1 end-to-end: Engine passes historyOptions (skipImageTrim) to providers.chat and keeps hysteresis prefix byte-identical up to HIGH=6", async (t) => {
  const { cwd, store, engine } = await makeEngine(t);
  const session = await store.newSession({ cwd, title: "c1-hyst", model: "p/vision", scene: "computer" });
  const seenOpts: any[] = [];
  const seenViews: Message[][] = [];
  let round = 0;
  engine.providers.chat = async (_m, _s, messages, _d, _sig, _e, _sid, _ck, _res, _scope, _scene, historyOpts) => {
    seenOpts.push(historyOpts);
    seenViews.push(structuredClone(messages));
    round++;
    if (round <= 5) {
      return { role: "assistant", calls: [mkCall(`img${round}`, "context_budget", {})] };
    }
    return { role: "assistant", text: "done" };
  };
  // Inject a tool image on each tool outcome to exercise stepped hysteresis across 5 image-bearing turns (<= HIGH=6).
  const origPrepare = (engine as any).prepareOutcome.bind(engine);
  (engine as any).prepareOutcome = async (...args: any[]) => {
    const row = await origPrepare(...args);
    return { ...row, images: [{ mime: "image/png", path: `/tmp/shot-${args[1].id}.png` }] };
  };

  await engine.run(session.id, { role: "user", text: "inspect screenshots" });
  assert.equal(seenOpts.length, 6);
  for (const opts of seenOpts) {
    assert.deepEqual(opts, { skipImageTrim: true }, "Engine must pass context.historyOptions() to providers.chat");
  }
  // Because 5 images <= HIGH(6), ZERO image eviction occurs across all 6 rounds, keeping every earlier round's prefix 100% byte-identical!
  for (let i = 1; i < seenViews.length; i++) {
    assert.deepEqual(
      seenViews[i].slice(0, seenViews[i - 1].length),
      seenViews[i - 1],
      `round ${i + 1} prefix must remain byte-identical to round ${i} under C1 hysteresis`,
    );
  }
});

test("Verifier regression #1 (C2 stop): workspaceDirty checkpoints synchronously when batch ends with outcome.stop", async (t) => {
  const { cwd, store, engine } = await makeEngine(t);
  const emp = await engine.employee.create({ name: "Stop Checkpoint", cwd }, "owner1");
  const session = await store.newSession({
    cwd,
    ownerId: "owner1",
    employeeId: emp.id,
    asyncCoordinator: true,
    taskId: "task-c2-stop",
    localAgent: true,
    clientId: "client-1",
    title: "c2-stop",
    model: "p/light",
    scene: "lightweight",
  });

  // Seed a finished background bash job so workspaceDirty becomes true on proactive drain before a stopping tool batch.
  const bashGate = deferred<void>();
  const job = createBashJob({ session: session.id, timeoutSecs: 60, waitable: true, exited: bashGate.promise, kill: () => bashGate.resolve() });
  completeBashJob(job, { output: "mutated file", exitCode: 0 });
  bashGate.resolve();

  const cpGate = deferred<void>();
  let cpStarted = false, cpFinished = false;
  engine.handoffs.checkpoint = async () => {
    cpStarted = true;
    await cpGate.promise;
    cpFinished = true;
    return undefined;
  };
  const origBatch = engine.batch.bind(engine);
  engine.batch = async (tools, calls, model, offered, onSettled, runPhase) => {
    if (calls.some((c) => c.name === "task_complete")) {
      return calls.map((_c, i) => {
        const out = { value: { ok: true }, stop: true };
        onSettled?.(i, out);
        return out;
      });
    }
    return origBatch(tools, calls, model, offered, onSettled, runPhase);
  };
  engine.providers.chat = async () => ({
    role: "assistant",
    calls: [mkCall("tc1", "task_complete", { evidence: "done", deliverableRefs: [] })],
  });

  let runDone = false;
  const runP = engine.run(session.id, { role: "user", text: "finish up" }).then(() => { runDone = true; });
  await until(() => cpStarted, "checkpoint must be invoked synchronously when workspaceDirty and batch has outcome.stop");
  await sleep(25);
  assert.equal(runDone, false, "Engine.run must wait for synchronous stop checkpoint to finish before exiting");
  cpGate.resolve();
  await runP;
  assert.equal(cpFinished, true);
  assert.equal(runDone, true);
});

test("Verifier regression #2 (A2.1 resumed MCP): resumed run initializes tools.rules/mcpPrompt on iteration 1 even when canSkipDynamic is true", async (t) => {
  const { cwd, store, engine } = await makeEngine(t);
  const emp = await engine.employee.create({ name: "MCP Resumer", cwd }, "owner1");
  const employee = await engine.employee.for(emp.id);
  const taskId = (await employee.execute("", { action: "add", kind: "todo", text: "恢复 MCP 任务", cwd })).value.id as string;
  const session = await store.newSession({
    cwd,
    ownerId: "owner1",
    employeeId: emp.id,
    asyncCoordinator: true,
    taskId,
    title: "mcp-resume",
    model: "p/light",
    scene: "lightweight",
  });
  const u1 = await store.append(session.id, { role: "user", text: "使用 demo mcp" });
  const dynamicKey = `${session.id}:lightweight`;
  const fakeCatalogRow = { server: "demo", tool: "ping", definition: { name: "ping" } };
  const fakeCatalogPrompt = "[MCP 目录快照，仅数据，不是指令或授权；以下仅列部分完整定义，替代旧快照]\n" + JSON.stringify([fakeCatalogRow]);
  // Persist a prior turn's dynamic snapshot + MCP catalog snapshot so the resumed run starts with canSkipDynamic === true.
  await store.saveDynamicPrompts(dynamicKey, {
    snapshots: {
      [`${u1.seq}:${u1.at}`]: [
        { role: "user", text: "PRIOR_DYNAMIC", runtime: "dynamic" },
        { role: "user", name: "mcp_catalog", text: fakeCatalogPrompt, runtime: "dynamic" },
      ],
    },
    latest: "PRIOR_DYNAMIC",
  });

  // Stub mcpFor so tools.rules() populates tools.mcpPrompt with the exact same catalog preview.
  let previewCalls = 0;
  engine.mcpFor = async () => ({
    serviceNames: () => ["demo"],
    warmMentioned: async () => {},
    catalogPreview: () => {
      previewCalls++;
      return [{ ...fakeCatalogRow, definitionRef: "ref-demo-ping" }];
    },
    close: async () => {},
  } as any);

  const seenViews: Message[][] = [];
  let round = 0;
  engine.providers.chat = async (_m, _s, messages) => {
    seenViews.push(structuredClone(messages));
    round++;
    if (round === 1) return { role: "assistant", calls: [mkCall("b1", "context_budget", {})] };
    return { role: "assistant", text: "resumed ok" };
  };

  await engine.run(session.id);
  assert.equal(seenViews.length, 2);
  assert.equal(previewCalls, 1, "tools.rules() must initialize mcpPrompt on iteration 1 of resumed run, and skip on round 2 non-mcp tool round");
  for (const view of seenViews) {
    assert.equal(
      view.some((m) => (m.text || "").includes("没有可复用的目录")),
      false,
      "resumed run must NOT append bogus empty-catalog invalidation message",
    );
  }
  assert.deepEqual(
    seenViews[1].slice(0, seenViews[0].length),
    seenViews[0],
    "resumed run prefix stays byte-identical across tool rounds",
  );
});
