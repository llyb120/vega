import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createHash } from "node:crypto";
import { Store } from "../server/core/store";
import { Engine, AbortableSlotQueue } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { TaskHandoffs } from "../server/core/handoffs";
import { MCP } from "../server/core/mcp";
import { Providers } from "../server/core/provider";
import { resolveModel } from "../server/core/config";
import { readPrefix } from "../server/core/util";

class MemoryFs {
  files = new Map<string, Buffer>();
  async mkdir() {}
  async rm(path: string) {
    for (const key of [...this.files.keys()]) {
      if (key === path || key.startsWith(path + "/")) this.files.delete(key);
    }
  }
  async writeFile(path: string, data: any) {
    this.files.set(path, Buffer.from(data));
  }
  async readFile(path: string) {
    const data = this.files.get(path);
    if (!data) throw Error("ENOENT " + path);
    return data;
  }
  async stat(path: string) {
    return {
      isFile: () => this.files.has(path),
      isDirectory: () => true,
      size: this.files.get(path)?.length || 0,
    };
  }
  async lstat(path: string) {
    return {
      isSymbolicLink: () => false,
      isFile: () => this.files.has(path),
      isDirectory: () => !this.files.has(path),
      size: this.files.get(path)?.length || 0,
    };
  }
}

function handoffWorld(requestImpl: (agent: any, op: string, args: any, signal: AbortSignal) => Promise<any>) {
  const remote = new MemoryFs();
  const task: any = {
    id: "t1",
    text: "local checkpoint test",
    status: "running",
    cwd: "/local/work",
    execution: { localAgent: true, clientId: "c1", ownerId: "u1" },
    owner: { token: "u1", name: "" },
    workSession: "s1",
    plan: [],
    progress: [],
  };
  const state: any = {
    id: "e1",
    ownerId: "u1",
    execution: { ...task.execution },
    cwd: task.cwd,
    tasks: [task],
    duties: [],
    memories: [],
    runs: [],
    orbit: [],
  };
  const objects = new Map<string, any>();
  const agent = { userId: "u1", clientId: "c1", name: "local", instance: "i1", cwd: "/local", platform: "windows" };
  const store: any = {
    async transaction(fn: () => Promise<any>) { return fn(); },
    async object(kind: string, key: string) { return objects.get(kind + ":" + key); },
    async objects(kind: string) {
      return [...objects].filter(([k]) => k.startsWith(kind + ":")).map(([, v]) => v);
    },
    async save(kind: string, key: string, value: any) {
      objects.set(kind + ":" + key, JSON.parse(JSON.stringify(value)));
    },
  };
  const employee: any = {
    employeeId: "e1",
    async state() { return JSON.parse(JSON.stringify(state)); },
    task(s: any, id: string) { return s.tasks.find((item: any) => item.id === id); },
  };
  const deps: any = {
    store,
    employees: async () => [employee],
    employeeFor: async () => employee,
    agents: {
      active: () => agent,
      request: requestImpl,
    },
    isRunning: () => true,
    cloud: () => ({ async cwd(input: string) { return "/cloud/" + input; }, fs: remote }),
    browsers: {
      local: async () => { throw Error("unused"); },
      cloud: async () => { throw Error("unused"); },
    },
    seal: async (v: any) => JSON.stringify(v),
    open: async (b: string) => JSON.parse(b),
  };
  return { deps, remote, objects };
}

// ============================================================================
// (a) Non-hanging workspace checkpoint & engine.run abort cleanup
// ============================================================================

test("handoffs.checkpoint aborts promptly during slow local-agent scanDelta and stops queued file reads", async () => {
  const seenSignals: AbortSignal[] = [];
  let readCalls = 0;
  let releaseFirstRead!: () => void;
  const firstReadStarted = new Promise<void>((r) => (releaseFirstRead = r));

  const { deps } = handoffWorld(async (_agent, _op, args, signal) => {
    seenSignals.push(signal);
    signal.throwIfAborted();
    if (args.op === "list") {
      return {
        root: args.cwd,
        files: Array.from({ length: 20 }, (_, i) => ({
          path: `f${i}.txt`,
          size: 5,
          hash: createHash("sha256").update(`v${i}`).digest("hex"),
        })),
      };
    }
    readCalls++;
    if (readCalls === 1) releaseFirstRead();
    // Hang until signal aborts (simulates 120s slow local-agent file read).
    return await new Promise((_resolve, reject) => {
      const onAbort = () => reject(signal.reason ?? new Error("Aborted"));
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
    });
  });

  const handoffs = new TaskHandoffs(deps);
  const ac = new AbortController();
  const started = Date.now();
  const pending = handoffs.checkpoint("e1", "t1", { note: "step 1", signal: ac.signal });

  await firstReadStarted;
  ac.abort(new Error("user stopped task"));

  await assert.rejects(pending, /user stopped task/);
  const elapsed = Date.now() - started;
  assert(elapsed < 500, `checkpoint should abort promptly, took ${elapsed}ms`);
  assert(seenSignals.some((s) => s.aborted), "underlying agents.request signal must be aborted");
  assert(readCalls <= 6, `remaining files must not be read after abort (got ${readCalls} reads)`);

  // Also verify an already-aborted signal rejects immediately before any agent request.
  const before = seenSignals.length;
  await assert.rejects(
    handoffs.checkpoint("e1", "t1", { signal: ac.signal }),
    /user stopped task/,
  );
  assert.equal(seenSignals.length, before, "already-aborted checkpoint must not dispatch agent requests");
});

test("handoffs.checkpoint aborts immediately while waiting in per-task exclusive lock", async () => {
  let unlockFirst!: () => void;
  const firstBlocked = new Promise<void>((r) => (unlockFirst = r));
  let firstStarted!: () => void;
  const firstEntered = new Promise<void>((r) => (firstStarted = r));

  const { deps } = handoffWorld(async (_agent, _op, args) => {
    if (args.op === "list") {
      firstStarted();
      await firstBlocked;
      return { root: args.cwd, files: [] };
    }
    return { content: "" };
  });

  const handoffs = new TaskHandoffs(deps);
  const first = handoffs.checkpoint("e1", "t1");
  await firstEntered;

  const ac = new AbortController();
  const second = handoffs.checkpoint("e1", "t1", { signal: ac.signal });
  const t0 = Date.now();
  setTimeout(() => ac.abort(new Error("cancelled while locked")), 25);

  await assert.rejects(second, /cancelled while locked/);
  const dt = Date.now() - t0;
  assert(dt < 400, `queued checkpoint should abort promptly while waiting on lock, took ${dt}ms`);

  unlockFirst();
  await first;
});

test("engine.run unwinds promptly on abort even when a pending checkpoint ignores AbortSignal", async (t) => {
  const store = await Store.open(":memory:");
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

  await store.put("config", {
    scenes: { lightweight: ["p/m"], coding: ["p/m"], computer: ["p/m"] },
    model: "p/m",
    provider: {
      p: {
        api: "openai-completions",
        baseURL: "http://127.0.0.1:1",
        models: { m: { limit: { context: 128000, output: 4096 } } },
      },
    },
  });

  const created = await engine.employee.create({ name: "Worker" }, "admin");
  const emp = await engine.employee.for(created.id);
  const added = await emp.execute("", { action: "add", kind: "todo", text: "local file work" });
  const taskId = added.value.id;
  const session = await store.newSession({
    title: "local-task",
    cwd: process.cwd(),
    employeeId: emp.employeeId,
    taskId, asyncCoordinator: true,
    localAgent: true,
    clientId: "c1",
    ownerId: "admin",
    scene: "lightweight",
  });

  let checkpointSignal: AbortSignal | undefined;
  let releaseStuckCheckpoint!: () => void;
  const stuckCheckpoint = new Promise<void>((r) => (releaseStuckCheckpoint = r));
  let checkpointStarted!: () => void;
  const onCheckpointStarted = new Promise<void>((r) => (checkpointStarted = r));

  // Stub checkpoint to ignore signal and hang (worst-case 120s scan).
  (engine.handoffs as any).checkpoint = async (_empId: string, _taskId: string, opts?: { note?: string; signal?: AbortSignal }) => {
    checkpointSignal = opts?.signal;
    checkpointStarted();
    await stuckCheckpoint;
    return undefined;
  };

  // Stub engine.batch so the first turn executes a mutating local tool call quickly without touching disk.
  (engine as any).batch = async () => [{ value: { ok: true, restorePoint: "wrote a.txt" } }];

  // Turn 1 returns a mutating `write` call (triggers background `scheduleConfirmWorkspace`);
  // Turn 2 blocks waiting on abort signal so we can abort while `pendingCheckpoint` is stuck.
  let turn = 0;
  let turn2Started!: () => void;
  const onTurn2Started = new Promise<void>((r) => (turn2Started = r));
  (engine.providers as any).chat = async (
    _model: any,
    _system: any,
    _messages: any,
    _tools: any,
    signal: AbortSignal,
  ) => {
    turn++;
    if (turn === 1) {
      return {
        role: "assistant",
        text: "",
        calls: [{ id: "call-write-1", name: "write", arguments: { path: "a.txt", content: "hi" } }],
        usage: {},
      };
    }
    turn2Started();
    return await new Promise((_resolve, reject) => {
      const onAbort = () => reject(signal.reason ?? new Error("Cancelled"));
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
    });
  };

  const runPromise = engine.run(session.id, { role: "user", text: "write file" });
  await Promise.all([onCheckpointStarted, onTurn2Started]);
  assert(checkpointSignal, "confirmWorkspace must pass control.signal to handoffs.checkpoint");

  const abortAt = Date.now();
  engine.cancel(session.id, "Cancelled by user");

  await assert.rejects(runPromise, /Cancelled by user/);
  const unwindMs = Date.now() - abortAt;
  assert.equal(checkpointSignal!.aborted, true, "checkpoint signal must be aborted");
  assert(unwindMs < 1000, `engine.run must not stall on hung checkpoint after abort (took ${unwindMs}ms)`);
  assert.equal(engine.active.has(session.id), false, "engine.active must clear promptly");
  assert.equal((await store.session(session.id)).turnInProgress, false, "turnInProgress must clear promptly");

  // Unblock detached promise cleanly so nothing lingers.
  releaseStuckCheckpoint();
});

// ============================================================================
// (b) Bounded & idempotent mcp.close() and engine.releaseSession()
// ============================================================================

test("MCP.close() is idempotent and returns within bounded timeout when client.close() or connecting hangs", async () => {
  const mcp = new MCP({}, process.cwd());
  let closeCalls = 0;
  const hungClient: any = {
    close: () => {
      closeCalls++;
      return new Promise<void>(() => {});
    },
  };
  mcp.connections.set("hung", hungClient);
  (mcp as any).connecting.set("slow-init", new Promise(() => {}));

  const t0 = Date.now();
  await Promise.all([mcp.close(120), mcp.close(120), mcp.close(120)]);
  const dt = Date.now() - t0;

  assert(dt < 600, `bounded mcp.close(120) must return promptly, took ${dt}ms`);
  assert.equal(closeCalls, 1, "concurrent mcp.close() calls must only invoke client.close() once");
  assert.equal(mcp.connections.size, 0, "connections map must be cleared");

  // Repeated sequential close returns immediately without re-invoking client.close().
  const t1 = Date.now();
  await mcp.close(120);
  const dt2 = Date.now() - t1;
  assert(dt2 < 50, `repeated mcp.close() must resolve immediately, took ${dt2}ms`);
  assert.equal(closeCalls, 1);
});

test("MCP.close() enforces its default 2500ms timeout cap on a hung client", async () => {
  const mcp = new MCP({}, process.cwd());
  let closeCalls = 0;
  mcp.connections.set("hung-default", {
    close: () => {
      closeCalls++;
      return new Promise<void>(() => {});
    },
  } as any);

  const t0 = Date.now();
  await mcp.close();
  const dt = Date.now() - t0;

  assert.equal(closeCalls, 1);
  assert(dt >= 2000 && dt < 4000, `default mcp.close() should cap around 2500ms, got ${dt}ms`);
});

test("engine.releaseSession() deduplicates concurrent and repeated calls without double-waiting", async (t) => {
  const store = await Store.open(":memory:");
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

  const sessionKey = "sess-release-idempotent";
  let mcpCloseCount = 0;
  let browserReleaseCount = 0;
  const fakeMcp: any = {
    close: async () => {
      mcpCloseCount++;
      await new Promise((r) => setTimeout(r, 80));
    },
  };
  engine.mcpSessions.set(sessionKey, { key: "k", client: fakeMcp, rootId: sessionKey });
  engine.mcpSessions.set(`${sessionKey}:cloud`, { key: "k", client: fakeMcp, rootId: sessionKey });

  const origRelease = engine.localBrowsers.release.bind(engine.localBrowsers);
  (engine.localBrowsers as any).release = async (key: string, remove?: boolean) => {
    if (key === sessionKey) {
      browserReleaseCount++;
      await new Promise((r) => setTimeout(r, 80));
      return;
    }
    return origRelease(key, remove);
  };

  // Concurrent calls must deduplicate into one release pass (and run MCP + browser release in parallel).
  const t0 = Date.now();
  await Promise.all([
    engine.releaseSession(sessionKey),
    engine.releaseSession(sessionKey),
    engine.releaseSession(sessionKey),
  ]);
  const dt = Date.now() - t0;

  assert.equal(mcpCloseCount, 1, "concurrent releaseSession calls must close MCP client once");
  assert.equal(browserReleaseCount, 1, "concurrent releaseSession calls must release local browser once");
  assert(dt < 300, `parallel deduplicated releaseSession should finish in ~80ms, took ${dt}ms`);
  assert.equal(engine.mcpSessions.size, 0);

  // Subsequent sequential call must NOT re-close MCP (already removed).
  await engine.releaseSession(sessionKey);
  assert.equal(mcpCloseCount, 1, "sequential repeat releaseSession must not re-close MCP");
});

// ============================================================================
// (c) Child-session abort propagation & abort-aware phase wait queues
// ============================================================================

test("AbortableSlotQueue aborts queued waiters immediately without leaking active slots and respects dynamic setLimit", async () => {
  const pool = new AbortableSlotQueue(1);
  const c1 = new AbortController();
  const c2 = new AbortController();
  const c3 = new AbortController();

  await pool.acquire(c1.signal);
  assert.equal(pool.activeCount, 1);
  assert.equal(pool.queuedCount, 0);

  const p2 = pool.acquire(c2.signal);
  const p3 = pool.acquire(c3.signal);
  assert.equal(pool.queuedCount, 2);

  // Abort queued waiter #2 while #1 still holds the slot.
  const t0 = Date.now();
  c2.abort(new Error("stop queued phase"));
  await assert.rejects(p2, /stop queued phase/);
  assert(Date.now() - t0 < 100, "aborted waiter must reject immediately");
  assert.equal(pool.activeCount, 1, "active slot count must remain unchanged when queued waiter aborts");
  assert.equal(pool.queuedCount, 1, "aborted waiter must be removed from queue");

  // Releasing #1 wakes #3 cleanly.
  pool.release();
  await p3;
  assert.equal(pool.activeCount, 1);
  assert.equal(pool.queuedCount, 0);
  pool.release();
  assert.equal(pool.activeCount, 0);

  // Dynamic limit reduction (browser CDP contention fallback: 2 -> 1).
  const browserPool = new AbortableSlotQueue(2);
  await browserPool.acquire();
  await browserPool.acquire();
  let thirdAcquired = false;
  const queued = browserPool.acquire().then(() => { thirdAcquired = true; });
  browserPool.setLimit(1);
  browserPool.release(); // active drops 2 -> 1 (still at new limit 1)
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(thirdAcquired, false, "must not wake waiter while activeCount still equals lowered limit 1");
  browserPool.release(); // active drops 1 -> 0 -> wakes waiter
  await queued;
  assert.equal(thirdAcquired, true);
  assert.equal(browserPool.activeCount, 1);
  browserPool.release();
  assert.equal(browserPool.activeCount, 0);
});

for (const action of ["cancel", "steer"] as const) test(`engine.run stops queued phases on ${action}`, async (t) => {
  const phaseName = action === "steer" ? "ui_polish_agent" : "browser_agent";
  const store = await Store.open(":memory:");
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

  await store.put("config", {
    scenes: { lightweight: ["p/m"], coding: ["p/m"], computer: ["p/m"] },
    model: "p/m",
    provider: {
      p: {
        api: "openai-completions",
        baseURL: "http://127.0.0.1:1",
        models: {
          m: {
            limit: { context: 128000, output: 4096 },
            modalities: { input: ["text", "image"] },
          },
        },
      },
    },
  });

  const session = await store.newSession({
    title: "phase-queue-abort",
    cwd: process.cwd(),
    scene: "lightweight",
  });

  // Force maxBrowserConcurrent = 1 so call #1 runs while calls #2 and #3 wait in acquireBrowserPhase.
  (engine as any).resolveMaxBrowserConcurrent = () => 1;

  const startedCallIds: string[] = [];
  let firstPhaseEntered!: () => void;
  const onFirstPhaseEntered = new Promise<void>((r) => (firstPhaseEntered = r));
  let releaseFirstPhase!: () => void;

  (engine as any).executeSinglePhase = async (
    _session: any,
    call: any,
    _phase: any,
    _latest: any,
    _tools: any,
    _emit: any,
    _redact: any,
    _control: AbortController,
    groupControl: AbortController,
  ) => {
    startedCallIds.push(call.id);
    if (startedCallIds.length === 1) firstPhaseEntered();
    await new Promise<void>((resolve, reject) => {
      releaseFirstPhase = resolve;
      const onAbort = () => reject(groupControl.signal.reason ?? new Error("Cancelled"));
      if (groupControl.signal.aborted) return onAbort();
      groupControl.signal.addEventListener("abort", onAbort, { once: true });
    });
    return { outcome: { value: { status: "completed" } }, stop: false };
  };

  (engine.providers as any).chat = async () => startedCallIds.length ? { role: "assistant", text: "updated", usage: {} } : ({
    role: "assistant",
    text: "",
    calls: [
      { id: "bp-1", name: phaseName, arguments: { task: "visit page 1" } },
      { id: "bp-2", name: phaseName, arguments: { task: "visit page 2" } },
      { id: "bp-3", name: phaseName, arguments: { task: "visit page 3" } },
    ],
    usage: {},
  });

  const runPromise = engine.run(session.id, { role: "user", text: "open three pages" });
  await onFirstPhaseEntered;
  // Let calls #2 and #3 enter the browserPhasePool wait queue.
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(startedCallIds, ["bp-1"]);

  const t0 = Date.now();
  if (action === "cancel") {
    engine.cancel(session.id, "Cancelled by user");
    await assert.rejects(runPromise, /Cancelled by user/);
  } else {
    engine.steer(session.id, { role: "user", text: "stop polishing" });
    await runPromise;
    const rows = await store.messages(session.id);
    assert.ok(rows.some(row => row.text === "updated"));
    assert.ok(rows.some(row => row.callId === "bp-2" && row.text?.includes("interrupted_by_steer")));
  }
  const dt = Date.now() - t0;

  assert(dt < 500, `queued browser phases must abort immediately, took ${dt}ms`);
  assert.deepEqual(startedCallIds, ["bp-1"], "queued phases must never start after abort");
  assert.equal(engine.active.has(session.id), false);
  void releaseFirstPhase;
});

test("terminateTaskBackground aborts active child and grandchild sessions without self-aborting root or unrelated sessions", async (t) => {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(
    store,
    new Catalog(store, new Subscriptions(store, "")),
    new Chrome(store, new ChromeBridge(), ""),
  );
  engine.employee.closed = true;
  t.after(async () => {
    engine.active.clear();
    await engine.close();
    await store.close();
  });

  const root = await store.newSession({ title: "root", cwd: process.cwd(), scene: "lightweight" });
  const phaseChild = await store.phaseStage(root, "code_agent", "coding", "p/m", 1, "c1", "child phase");
  const browserChild = await store.phaseStage(root, "browser_agent", "computer", "p/m", 1, "c2", "browser phase");
  const nestedGrandchild = await store.newSession({ title: "nested-stage", cwd: process.cwd(), stageSource: phaseChild.id });
  const unrelated = await store.newSession({ title: "unrelated", cwd: process.cwd() });

  const rootAc = new AbortController();
  const childAc = new AbortController();
  const browserAc = new AbortController();
  const grandAc = new AbortController();
  const otherAc = new AbortController();

  engine.active.set(root.id, { control: rootAc, steer: [] });
  engine.active.set(phaseChild.id, { control: childAc, steer: [] });
  engine.active.set(browserChild.id, { control: browserAc, steer: [] });
  engine.active.set(nestedGrandchild.id, { control: grandAc, steer: [] });
  engine.active.set(unrelated.id, { control: otherAc, steer: [] });

  await engine.terminateTaskBackground([root.id]);

  assert.equal(childAc.signal.aborted, true, "active direct phase child session must be aborted");
  assert.equal(browserAc.signal.aborted, true, "active sibling phase child session must be aborted");
  assert.equal(grandAc.signal.aborted, true, "active nested stageSource grandchild session must be aborted");
  assert.equal(rootAc.signal.aborted, false, "root session must not be self-aborted (safe for task_complete)");
  assert.equal(otherAc.signal.aborted, false, "unrelated active session must not be touched");
});

// ============================================================================
// (d) Abort-aware readPrefix & provider non-200 error body read
// ============================================================================

test("readPrefix aborts promptly on slow stream (even with hung cancel) and still reads normally without abort", async () => {
  // Normal read & truncation
  const normal = new Response("hello world 123456");
  const prefix = await readPrefix(normal, 5);
  assert.equal(prefix.toString("utf8"), "hello");

  // Already-aborted signal rejects immediately without consuming stream.
  let pulled = false;
  const preAborted = new AbortController();
  preAborted.abort(new Error("already stopped"));
  const preRes = new Response(
    new ReadableStream({
      pull() {
        pulled = true;
      },
    }),
  );
  await assert.rejects(readPrefix(preRes, 4096, preAborted.signal), /already stopped/);
  assert.equal(pulled, false);

  // Slow stream that emits one chunk then stalls forever + hangs in cancel().
  let cancelCalled = false;
  const stalledStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("partial-error-"));
    },
    cancel() {
      cancelCalled = true;
      return new Promise<void>(() => {});
    },
  });
  const ac = new AbortController();
  const t0 = Date.now();
  setTimeout(() => ac.abort(new Error("stop error body read")), 35);

  await assert.rejects(
    readPrefix(new Response(stalledStream, { status: 502 }), 4096, ac.signal),
    /stop error body read/,
  );
  const dt = Date.now() - t0;
  assert(dt < 300, `readPrefix must abort promptly on stalled stream, took ${dt}ms`);
  assert.equal(cancelCalled, true, "underlying reader must be cancelled on abort");
});

test("Providers.chat cancels stalled non-200 error body read immediately when signal aborts", async (t) => {
  let serverRes: import("node:http").ServerResponse | undefined;
  const server = createServer((_req, res) => {
    serverRes = res;
    res.writeHead(500, { "Content-Type": "text/plain" });
    res.write("upstream error prefix...");
    // Intentionally never end() to simulate a stalled non-200 error body.
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    try { serverRes?.destroy(); } catch {}
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const model = resolveModel({
    model: "p/m",
    provider: {
      p: {
        api: "openai-completions",
        baseURL,
        models: { m: { limit: { context: 128000, output: 4096 } } },
      },
    },
  });

  const providers = new Providers();
  const ac = new AbortController();
  const t0 = Date.now();
  setTimeout(() => ac.abort(new Error("user clicked stop")), 50);

  await assert.rejects(
    providers.chat(model, "sys", [{ role: "user", text: "hi" }], [], ac.signal),
    /user clicked stop/,
  );
  const dt = Date.now() - t0;
  assert(dt < 600, `Providers.chat must abort stalled non-200 readPrefix promptly, took ${dt}ms`);
});

test("session admission is exclusive and rechecks cancellation and drain after budget wait", async (t) => {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  t.after(async () => { await engine.close(); await store.close(); });
  const session = await store.newSession({ title: "admission", cwd: process.cwd() });
  for (const action of ["cancel", "drain"]) {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let entries = 0;
    engine.tokenBudget.assertCanInvoke = async () => { entries++; await gate; };
    const run = engine.run(session.id, { role: "user", text: "pending" });
    await assert.rejects(engine.run(session.id), /already running/);
    assert.equal(entries, 1);
    if (action === "cancel") engine.cancel(session.id, "cancel admission");
    else engine.beginDrain();
    release();
    await assert.rejects(run, /cancel admission|draining/);
    assert.equal(engine.active.has(session.id), false);
    assert.equal((await store.messages(session.id)).length, 0);
  }
});
