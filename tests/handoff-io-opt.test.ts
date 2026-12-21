import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { Store } from "../server/core/store";
import { Auth } from "../server/core/auth";
import { LocalAgents } from "../server/core/local-agent";
import { ClientSockets } from "../server/core/client-socket";
import { Triggers } from "../server/core/triggers";
import { TaskHandoffs } from "../server/core/handoffs";
import { captureBrowser, injectBrowser } from "../server/core/browser-handoff";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { NARRATOR_SYSTEM } from "../server/core/narrator";
import { GROUP_INTENT_SYSTEM } from "../server/core/group-dispatch";
import {
  awaitPendingBash,
  backgroundBashResult,
  cancelSessionBash,
  completeBashJob,
  createBashJob,
  pollBash,
  waitBashReady,
} from "../server/core/bash-jobs";

// ============================================================================
// A1.2: Multi-bash earliest-first wakeup, remote waitBashReady, and truncated
// ============================================================================

test("A1.2: waitBashReady, awaitPendingBash, and backgroundBashResult wake earliest-first across multiple bash jobs while preserving lowest-ID tie-break", async () => {
  const s1 = "s-a12-earliest-" + Date.now();
  try {
    const slow = createBashJob({ session: s1, waitable: true, timeoutSecs: 300, kill: () => {} });
    const fast = createBashJob({ session: s1, waitable: true, timeoutSecs: 300, kill: () => {} });
    setTimeout(() => completeBashJob(fast, { output: "fast-done", exitCode: 0 }), 35);

    const t0 = Date.now();
    await waitBashReady(s1, AbortSignal.timeout(2000));
    const dt = Date.now() - t0;
    assert(dt < 1000, `expected early wakeup < 1000ms, got ${dt}ms`);

    const receipt = await awaitPendingBash(s1, new AbortController().signal);
    assert(receipt, "expected receipt from awaitPendingBash");
    assert.match(receipt!, new RegExp(`后台任务 ${fast.id} 已完成`));
    assert.match(receipt!, /fast-done/);
    assert.equal(slow.done, false, "slow job stays running while fast job delivers");
  } finally {
    cancelSessionBash(s1);
  }

  // backgroundBashResult(session) without explicit id races all pending jobs & acknowledges only the settled one.
  const s2 = "s-a12-bg-" + Date.now();
  try {
    const slow = createBashJob({ session: s2, waitable: true, timeoutSecs: 300, kill: () => {} });
    const fast = createBashJob({ session: s2, waitable: true, timeoutSecs: 300, kill: () => {} });
    setTimeout(() => completeBashJob(fast, { output: "second-done", exitCode: 0 }), 30);

    const t0 = Date.now();
    const bg = backgroundBashResult(s2);
    assert(bg, "expected BackgroundResult");
    const text = await bg!.wait(new AbortController().signal);
    const dt = Date.now() - t0;
    assert(text, "expected delivered result text");
    assert.match(text!, new RegExp(`后台任务 ${fast.id} 已完成`));
    assert.match(text!, /second-done/);
    assert(dt < 1000, `expected early wakeup < 1000ms, got ${dt}ms`);
    bg!.acknowledge?.();

    // Slow job must still be tracked and deliverable once it finishes.
    completeBashJob(slow, { output: "slow-done", exitCode: 0 });
    const nextBg = backgroundBashResult(s2);
    assert(nextBg);
    const nextText = await nextBg!.wait(new AbortController().signal);
    assert.match(nextText!, new RegExp(`后台任务 ${slow.id} 已完成`));
    nextBg!.acknowledge?.();
  } finally {
    cancelSessionBash(s2);
  }

  // Tie-break invariant: when multiple jobs are ALREADY finished, lowest ID delivers first.
  const s3 = "s-a12-tie-" + Date.now();
  try {
    const first = createBashJob({ session: s3, waitable: true, timeoutSecs: 60, kill: () => {} });
    const second = createBashJob({ session: s3, waitable: true, timeoutSecs: 60, kill: () => {} });
    completeBashJob(second, { output: "second", exitCode: 0 });
    completeBashJob(first, { output: "first", exitCode: 0 });
    const bg1 = backgroundBashResult(s3)!;
    const text1 = await bg1.wait(new AbortController().signal);
    assert.match(text1!, new RegExp(`后台任务 ${first.id} 已完成`), "lowest-ID tie-break must be preserved when multiple jobs are already finished");
    bg1.acknowledge?.();
    const bg2 = backgroundBashResult(s3)!;
    const text2 = await bg2.wait(new AbortController().signal);
    assert.match(text2!, new RegExp(`后台任务 ${second.id} 已完成`));
    bg2.acknowledge?.();
  } finally {
    cancelSessionBash(s3);
  }
});

test("A1.2: waitBashReady polls pollRemote local-agent jobs and BashPoll exposes truncated", async () => {
  const session = "s-a12-remote-" + Date.now();
  try {
    let calls = 0;
    const remote = createBashJob({
      session,
      waitable: true,
      timeoutSecs: 60,
      kill: () => {},
      pollRemote: async () => {
        calls++;
        if (calls === 1) return { running: true, output: "working..." };
        return { running: false, output: "remote-ok", exitCode: 0, truncated: true };
      },
    });
    const t0 = Date.now();
    await waitBashReady(session, AbortSignal.timeout(5000));
    const dt = Date.now() - t0;
    assert(calls >= 2);
    assert(dt < 2000, `remote waitBashReady should wake promptly, got ${dt}ms`);

    const polled = await pollBash(session, remote.id, 0, new AbortController().signal, false);
    assert.equal(polled.status, "finished");
    assert.equal(polled.truncated, true, "BashPoll finished variant must expose truncated");
    assert.match(polled.text, /remote-ok/);
  } finally {
    cancelSessionBash(session);
  }
});

// ============================================================================
// C4.1 + A2.2/A2.3: Store.appendMany sequential seq & rollback-safe caches
// ============================================================================

test("C4.1: store.appendMany writes gapless sequential seq + dynamicPrompts atomically and caches stay rollback-safe", async () => {
  const store = await Store.open(":memory:");
  try {
    const session = await store.newSession({ title: "batch test", cwd: tmpdir() });
    const record = {
      snapshots: { "u:1": [{ role: "user", text: "dyn-prompt-1", runtime: "dynamic" as const }] },
      latest: "u:1",
    };
    const saved = await store.appendMany(
      session.id,
      [
        { role: "user", text: "m1" },
        { role: "assistant", text: "m2" },
        { role: "user", text: "m3" },
      ],
      { dynamicPrompts: { key: session.id, record } },
    );
    assert.deepEqual(saved.map((m) => m.seq), [1, 2, 3]);
    assert.equal(await store.lastSeq(session.id), 3);
    assert.equal((await store.lastMessage(session.id))?.text, "m3");
    assert.equal((await store.messages(session.id)).length, 3);

    const loadedDyn = await store.dynamicPrompts(session.id);
    assert.deepEqual(loadedDyn?.snapshots, record.snapshots);
    assert.equal(loadedDyn?.latest, "u:1");

    const fourth = await store.append(session.id, { role: "assistant", text: "m4" });
    assert.equal(fourth.seq, 4);

    // Write-through cache for config + user-work-principles stays rollback-safe on failed transactions.
    await store.put("config", { model: "alpha" });
    assert.deepEqual(await store.get("config", {}), { model: "alpha" });
    await store.save("user-work-principles", "u1", { text: "keep clean" });
    assert.deepEqual(await store.object("user-work-principles", "u1"), { text: "keep clean" });

    // Mutating returned object must NOT corrupt cached value.
    const copy = await store.get<any>("config", {});
    copy.model = "mutated";
    assert.deepEqual(await store.get("config", {}), { model: "alpha" });

    // Rolled-back transaction must NOT pollute RAM cache.
    await assert.rejects(
      store.transaction(async () => {
        await store.put("config", { model: "uncommitted" });
        await store.save("user-work-principles", "u1", { text: "uncommitted" });
        // Inside the transaction, reads must see uncommitted writes.
        assert.deepEqual(await store.get("config", {}), { model: "uncommitted" });
        assert.deepEqual(await store.object("user-work-principles", "u1"), { text: "uncommitted" });
        throw Error("force rollback");
      }),
      /force rollback/,
    );
    assert.deepEqual(await store.get("config", {}), { model: "alpha" });
    assert.deepEqual(await store.object("user-work-principles", "u1"), { text: "keep clean" });

    // Committed transaction synchronously updates/evicts cache before transaction() resolves.
    await store.transaction(async () => {
      await store.put("config", { model: "beta" });
      await store.save("user-work-principles", "u1", { text: "updated" });
    });
    assert.deepEqual(await store.get("config", {}), { model: "beta" });
    assert.deepEqual(await store.object("user-work-principles", "u1"), { text: "updated" });
  } finally {
    await store.close();
  }
});

// ============================================================================
// A4.3: Triggers usersWithEnabledTriggers fast-path + synchronous invalidation
// ============================================================================

test("A4.3: triggers skips DB queries for 0-trigger users and invalidates synchronously on mutations and cold start", async () => {
  const store = await Store.open(":memory:");
  try {
    const auth = new Auth(store, "trigger-opt-setup-token");
    const setup = await auth.setup({ setupToken: "trigger-opt-setup-token", username: "admin", password: "Long trigger password 123" });
    const admin = setup.principal.user;
    const other = await auth.add({ username: "bob", password: "Long trigger password 456", role: "operator" });
    const fakeVault: any = {
      seal: async (v: any) => JSON.stringify(v),
      open: async (s: string) => JSON.parse(s),
      sealObject: async (v: any) => JSON.stringify(v),
      openObject: async (s: string) => JSON.parse(s),
    };
    const triggers = new Triggers(store, fakeVault, async () => true);

    // Cold-start hydration finds 0 enabled triggers.
    assert.equal(await triggers.hasEnabledTriggersFor(admin.id), false);
    assert.equal(triggers.hasEnabledTriggers(admin.id), false);
    assert.equal(triggers.hasEnabledTriggers(other.id), false);

    // Count DB queries during fire() for a 0-trigger user -> must be 0.
    let dbReads = 0;
    const origOne = store.one.bind(store);
    const origObjects = store.objects.bind(store);
    (store as any).one = async (...args: any[]) => { dbReads++; return (origOne as any)(...args); };
    (store as any).objects = async (...args: any[]) => { dbReads++; return (origObjects as any)(...args); };
    triggers.fire(admin.id, {
      employeeId: "e1",
      employeeName: "小甲",
      message: "hello",
      groupName: "",
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(dbReads, 0, "0-trigger user fire() must incur 0 DB queries");
    (store as any).one = origOne;
    (store as any).objects = origObjects;

    // Save enabled trigger -> synchronously flips to true.
    const saved = await triggers.save(admin.id, {
      name: "hook",
      condition: "employee_message",
      action: "http",
      enabled: true,
      url: "https://example.com/hook",
      body: '{"msg":"{{message}}"}',
      scope: { all: false, employees: ["e1"], groups: [] },
    });
    assert.equal(triggers.hasEnabledTriggers(admin.id), true);
    assert.equal(triggers.hasEnabledTriggers(other.id), false);

    // setEnabled(false) -> synchronously flips to false.
    await triggers.setEnabled(admin.id, saved.id, false);
    assert.equal(triggers.hasEnabledTriggers(admin.id), false);

    // setEnabled(true) -> synchronously flips to true.
    await triggers.setEnabled(admin.id, saved.id, true);
    assert.equal(triggers.hasEnabledTriggers(admin.id), true);

    // Fresh instance cold-start hydrates enabled set from DB.
    const cold = new Triggers(store, fakeVault, async () => true);
    assert.equal(cold.hasEnabledTriggers(admin.id), undefined, "not hydrated before first lookup");
    assert.equal(await cold.hasEnabledTriggersFor(admin.id), true);
    assert.equal(cold.hasEnabledTriggers(other.id), false);

    // remove() -> synchronously flips to false.
    await cold.remove(admin.id, saved.id);
    assert.equal(cold.hasEnabledTriggers(admin.id), false);

    // dropEmployee() disables trigger when its last scoped employee is dropped and flips enabled set to false.
    const t2 = await cold.save(admin.id, {
      name: "hook2",
      condition: "employee_message",
      action: "http",
      enabled: true,
      url: "https://example.com/hook",
      body: '{"msg":"{{message}}"}',
      scope: { all: false, employees: ["e-drop"], groups: [] },
    });
    assert.equal(cold.hasEnabledTriggers(admin.id), true);
    await cold.dropEmployee(admin.id, "e-drop");
    assert.equal(cold.hasEnabledTriggers(admin.id), false, "dropping the sole scoped employee disables trigger and updates enabled set");
    await cold.remove(admin.id, t2.id);
    assert.equal(cold.hasEnabledTriggers(admin.id), false);

    triggers.close();
    cold.close();
  } finally {
    await store.close();
  }
});

// ============================================================================
// A1.3, A4.3, C2.3, C5.3: Handoffs locks cleanup, autoCloudTasks index,
// clients() scan dedupe, fast blobReady + tamper detection, browser sync cache
// ============================================================================

class MemoryFs {
  files = new Map<string, Buffer>();
  readCount = new Map<string, number>();
  put(path: string, text: string) { this.files.set(path, Buffer.from(text)); }
  text(path: string) { return this.files.get(path)?.toString() ?? ""; }
  async mkdir() {}
  async rm(path: string) {
    for (const key of [...this.files.keys()]) if (key === path || key.startsWith(path + "/")) this.files.delete(key);
  }
  async writeFile(path: string, data: any) { this.files.set(path, Buffer.from(data)); }
  async readFile(path: string) {
    this.readCount.set(path, (this.readCount.get(path) || 0) + 1);
    const data = this.files.get(path);
    if (!data) throw Error("ENOENT " + path);
    return data;
  }
  async stat(path: string) {
    return { isFile: () => this.files.has(path), isDirectory: () => true, size: this.files.get(path)?.length || 0 };
  }
  async readdir(dir: string) {
    const entries = new Map<string, boolean>();
    for (const path of this.files.keys()) {
      if (!path.startsWith(dir + "/")) continue;
      const [head, ...rest] = path.slice(dir.length + 1).split("/");
      entries.set(head, rest.length > 0 || [...this.files.keys()].some((other) => other.startsWith(dir + "/" + head + "/")));
    }
    return [...entries].map(([name, isDirectory]) => ({ name, isDirectory: () => isDirectory }));
  }
}

function handoffWorld(options: { clientOnline?: boolean } = {}) {
  const local = new MemoryFs();
  const remote = new MemoryFs();
  const task: any = {
    id: "t1", text: "dev", status: "queued", cwd: "/local/work",
    execution: { localAgent: true, clientId: "c1", ownerId: "u1" }, owner: { token: "u1", name: "" },
    workSession: "s1", plan: [], progress: [],
  };
  const state: any = { id: "e1", ownerId: "u1", execution: { ...task.execution }, cwd: task.cwd, tasks: [task], duties: [], memories: [], runs: [], orbit: [] };
  const sessions = new Map<string, any>([["s1", { id: "s1", cwd: task.cwd, localAgent: true, clientId: "c1", taskId: "t1", employeeId: "e1", ownerId: "u1", title: "work" }]]);
  const objects = new Map<string, any>();
  const agent = { userId: "u1", clientId: "c1", name: "local", instance: "i1", cwd: "/local", platform: "windows" };
  let employeesCalls = 0;
  let stateCalls = 0;
  const store: any = {
    async transaction(fn: () => Promise<any>) { return fn(); },
    async object(kind: string, key: string) { return objects.get(kind + ":" + key); },
    async objects(kind: string) { return [...objects].filter(([key]) => key.startsWith(kind + ":")).map(([, value]) => value); },
    async save(kind: string, key: string, value: any) { objects.set(kind + ":" + key, JSON.parse(JSON.stringify(value))); },
    async remove(kind: string, key: string) { objects.delete(kind + ":" + key); },
    async session(id: string) { return JSON.parse(JSON.stringify(sessions.get(id))); },
    async saveSession(session: any) { sessions.set(session.id, JSON.parse(JSON.stringify(session))); },
  };
  const employee: any = {
    employeeId: "e1",
    async state() { stateCalls++; return JSON.parse(JSON.stringify(state)); },
    task(s: any, id: string) { const found = s.tasks.find((item: any) => item.id === id); assert.ok(found); return found; },
    async update(fn: any) { const next = await fn(state); Object.assign(state, next); return JSON.parse(JSON.stringify(state)); },
  };
  const under = (memory: MemoryFs, root: string) =>
    [...memory.files.keys()].filter((p) => p.startsWith(root + "/")).map((p) => [p, memory.text(p)] as const);
  const agents: any = {
    active() { return options.clientOnline === false ? undefined : agent; },
    async request(_agent: any, op: string, args: any) {
      assert.equal(op, "file");
      const root = args.cwd as string;
      if (args.op === "list") {
        return {
          root,
          files: under(local, root).map(([path, text]) => {
            const data = Buffer.from(text);
            return { path: path.slice(root.length + 1), size: data.length, hash: createHash("sha256").update(data).digest("hex") };
          }),
        };
      }
      const full = root + "/" + args.path;
      if (args.op === "read") return { path: full, content: local.files.get(full)!.toString("base64") };
      if (args.op === "sync_write") {
        const old = local.files.get(full), h = old ? createHash("sha256").update(old).digest("hex") : "";
        if (h !== args.expectedHash) return { error: "目标文件已变化" };
        local.files.set(full, Buffer.from(args.content, "base64"));
        return { path: full };
      }
      throw Error("unexpected " + args.op);
    },
  };
  const cloud = { async cwd(input: string) { return "/cloud/" + input; }, fs: remote };
  const deps: any = {
    store,
    employees: async () => { employeesCalls++; return [employee]; },
    employeeFor: async () => employee,
    agents,
    isRunning: () => false,
    cloud: () => cloud,
    browsers: { local: async () => { throw Error("no local"); }, cloud: async () => { throw Error("no cloud"); } },
    seal: async (v: any) => JSON.stringify(v),
    open: async (s: string) => JSON.parse(s),
  };
  return {
    deps, local, remote, state, task,
    get employeesCalls() { return employeesCalls; },
    get stateCalls() { return stateCalls; },
    resetCounters() { employeesCalls = 0; stateCalls = 0; },
  };
}

test("A1.3 + A4.3: handoffs exclusive Map cleans up on resolve/reject, autoCloudTasks makes backHome O(1), and clients() dedupes scans", async () => {
  const opts: any = { clientOnline: true };
  const w = handoffWorld(opts);
  w.local.put("/local/work/a.ts", "v1");
  const handoffs = new TaskHandoffs(w.deps);

  // A1.3: locks Map must clean up after resolved & rejected calls.
  await handoffs.checkpoint("e1", "t1");
  assert.equal((handoffs as any).locks.size, 0, "locks Map must be empty after resolved exclusive call");
  await assert.rejects(handoffs.toLocal("e1", "t1"), /已经在本机执行/);
  assert.equal((handoffs as any).locks.size, 0, "locks Map must be empty after rejected exclusive call");

  // A4.3: backHome with 0 auto-cloud tasks incurs 0 employee scans after hydration.
  await handoffs.backHome("u1");
  w.resetCounters();
  await handoffs.backHome("u1");
  assert.equal(handoffs.hasAutoCloudTasks("u1"), false);
  assert.equal(w.employeesCalls, 0, "backHome must not scan employees when no auto-cloud tasks exist");
  assert.equal(w.stateCalls, 0);

  // A4.3: clientsGone updates autoCloudTasks synchronously; backHome moves it back & clears index.
  opts.clientOnline = false;
  await handoffs.clientsGone("c1", "u1");
  assert.equal(handoffs.hasAutoCloudTasks("u1"), true);
  opts.clientOnline = true;
  await handoffs.backHome("u1");
  assert.equal(handoffs.hasAutoCloudTasks("u1"), false);
  assert.equal(w.state.tasks[0].execution.localAgent, true);

  // A4.3: clients() scans employees only ONCE instead of 3x.
  w.resetCounters();
  await handoffs.clients({ type: "clients_changed", targetUser: "u1" });
  assert.equal(w.employeesCalls, 1, "clients() should scan employees once");
  assert.equal(w.stateCalls, 2, "only 1 profile + 1 state call per employee (not 3x scans)");

  // dropEmployee invalidates autoCloudTasks too.
  opts.clientOnline = false;
  await handoffs.clientsGone("c1", "u1");
  assert.equal(handoffs.hasAutoCloudTasks("u1"), true);
  await handoffs.dropEmployee("e1", ["t1"]);
  assert.equal(handoffs.hasAutoCloudTasks("u1"), false);
});

test("C2.3: fast blobReady skips unchanged blob reads while materialize and readShadow still catch same-size tampering via SHA-256", async () => {
  const opts: any = { clientOnline: true };
  const w = handoffWorld(opts);
  w.local.put("/local/work/a.ts", "v1");
  w.local.put("/local/work/b.ts", "v2");
  const handoffs = new TaskHandoffs(w.deps);

  const first = (await handoffs.checkpoint("e1", "t1"))!;
  const hashA = first.base.find((f) => f.path === "a.ts")!.hash;
  const blobPathA = `/cloud/.vega/checkpoints/t1/objects/${hashA}`;

  // Second checkpoint with no changes: blobReady hits verifiedBlobs cache -> 0 readFile calls on objects/a.
  w.remote.readCount.clear();
  const second = (await handoffs.checkpoint("e1", "t1"))!;
  assert.equal(second.checkpoint!.seq, 1);
  assert.equal(w.remote.readCount.get(blobPathA) || 0, 0, "fast blobReady should not re-read cached blob");

  // Same-size tamper in objects/ must STILL be caught by materialize() when b.ts changes!
  w.remote.put(blobPathA, "XX"); // same length (2 bytes) as "v1"
  w.local.put("/local/work/b.ts", "v2-changed");
  await assert.rejects(handoffs.checkpoint("e1", "t1"), /检查点内容与摘要不一致/);

  // Restore valid object blob, create clean checkpoint, then tamper shadowCwd with same-size bytes -> readShadow MUST catch it!
  w.remote.put(blobPathA, "v1");
  const clean = (await handoffs.checkpoint("e1", "t1"))!;
  assert.equal(clean.checkpoint!.seq, 2);
  w.remote.put(clean.shadowCwd + "/a.ts", "ZZ"); // same length (2 bytes) as "v1"
  opts.clientOnline = false;
  const resumed = await handoffs.toCloud("e1", "t1");
  assert.deepEqual(resumed.base, [], "readShadow must reject same-size tampered shadow file");
  assert.equal(w.remote.text(resumed.cloudCwd + "/a.ts"), "");
});

test("C5.3: captureBrowser reads cookies once, mergeCookies writes concurrently, and ensureBrowserState throttles unchanged unopened origins without blocking error retries", async () => {
  // 1. captureBrowser calls Network.getAllCookies ONCE across 3 open tabs.
  let getAllCount = 0;
  const multiTabChrome: any = {
    bridge: {
      request: async () => ({
        tabs: [
          { tag: "t1", url: "https://a.test/1", title: "1" },
          { tag: "t2", url: "https://a.test/2", title: "2" },
          { tag: "t3", url: "https://b.test/1", title: "3" },
        ],
      }),
    },
    cdp: async (_tag: string, method: string) => {
      if (method === "Network.getAllCookies") {
        getAllCount++;
        return { result: { cookies: [{ name: "sid", value: "1", domain: "a.test", path: "/" }] } };
      }
      return { result: { value: JSON.stringify({ local: { k: "v" }, session: {} }) } };
    },
  };
  const captured = await captureBrowser(multiTabChrome, ["https://a.test", "https://b.test"], AbortSignal.timeout(5000));
  assert.equal(getAllCount, 1, "Network.getAllCookies must be called only once regardless of open tab count");
  assert.equal(captured.cookies.length, 1);

  // 2. mergeCookies batches Network.setCookie concurrently (in-flight > 1).
  let inFlight = 0, maxInFlight = 0;
  const batchTarget: any = {
    bridge: { request: async () => ({ tabs: [{ tag: "t1", url: "https://a.test/" }] }) },
    cdp: async (_tag: string, method: string) => {
      if (method === "Network.getAllCookies") return { result: { cookies: [] } };
      if (method === "Network.setCookie") {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 15));
        inFlight--;
        return { result: { success: true } };
      }
      return { result: { value: { written: 0, failed: 0 } } };
    },
  };
  const manyCookies = Array.from({ length: 16 }, (_, i) => ({ name: `c${i}`, value: `v${i}`, domain: "a.test", path: "/" }));
  const synced = await injectBrowser(batchTarget, {
    version: 1, origins: ["https://a.test"], cookies: manyCookies, pages: [], capturedAt: Date.now(), warnings: [],
  }, AbortSignal.timeout(5000));
  assert.equal(synced.ok, true);
  assert.equal(synced.cookies, 16);
  assert(maxInFlight >= 2 && maxInFlight <= 8, `expected bounded concurrent cookie writes (2..8), got ${maxInFlight}`);

  // 3. ensureBrowserState throttles unchanged unopened origins, then retries immediately once origin opens.
  const w = handoffWorld();
  w.task.execution = { localAgent: false, localBrowser: false, ownerId: "u1" };
  let sourceCdpCalls = 0;
  let targetTabUrl = "about:blank";
  const targetChrome: any = {
    bridge: { request: async () => ({ tabs: [{ tag: "t", url: targetTabUrl }] }) },
    cdp: async (_tag: string, method: string) => {
      if (method === "Network.getAllCookies") return { result: { cookies: [] } };
      if (method === "Network.setCookie") return { result: { success: true } };
      return { result: { value: { written: 1, failed: 0 } } };
    },
  };
  const sourceChrome: any = {
    bridge: { request: async () => ({ tabs: [{ tag: "s", url: "https://a.test/" }] }) },
    cdp: async (_tag: string, method: string) => {
      sourceCdpCalls++;
      if (method === "Network.getAllCookies") return { result: { cookies: [{ name: "sid", value: "1", domain: "a.test", path: "/" }] } };
      return { result: { value: JSON.stringify({ local: { token: "1" }, session: {} }) } };
    },
  };
  w.deps.browsers = { cloud: async () => targetChrome, local: async () => sourceChrome };
  w.deps.onlineClients = () => [{ id: "c1" }];
  const handoffs = new TaskHandoffs(w.deps);
  await handoffs.configure("e1", { sites: ["https://a.test"] });
  const session: any = { id: "s1", taskId: "t1", employeeId: "e1", ownerId: "u1", localBrowser: false };

  const r1 = await handoffs.ensureBrowserState(session);
  assert.equal(r1?.ok, false);
  const callsAfterFirst = sourceCdpCalls;
  assert(callsAfterFirst > 0);

  // Second call while target is STILL on about:blank -> throttled (0 extra CDP calls!).
  const r2 = await handoffs.ensureBrowserState(session);
  assert.equal(r2?.ok, false);
  assert.equal(sourceCdpCalls, callsAfterFirst, "unchanged unopened origins should throttle redundant CDP sync");

  // Once target navigates to https://a.test/ -> retries immediately and completes!
  targetTabUrl = "https://a.test/";
  const r3 = await handoffs.ensureBrowserState(session);
  assert.equal(r3?.ok, true);
  assert(sourceCdpCalls > callsAfterFirst);

  // Once completed -> cached in RAM, 0 further calls!
  const callsAfterComplete = sourceCdpCalls;
  assert.equal(await handoffs.ensureBrowserState(session), undefined);
  assert.equal(sourceCdpCalls, callsAfterComplete);
});

// ============================================================================
// A4.4: ClientSockets grant TTL cache + synchronous revoke + result decouple
// ============================================================================

test("A4.4: ClientSockets caches grant valid() briefly, invalidates synchronously on revoke, and decouples result from slow ping", async () => {
  const store = await Store.open(":memory:");
  const auth = new Auth(store, "socket-opt-setup-token");
  const hub = new LocalAgents();
  let releasePing!: () => void;
  let blockPing = false;
  const clientInUse = async () => {
    if (blockPing) await new Promise<void>((resolve) => { releasePing = resolve; });
    return false;
  };
  const sockets = new ClientSockets(store, auth, hub, clientInUse);
  try {
    const login = await auth.setup({ setupToken: "socket-opt-setup-token", username: "admin", password: "Long socket password 123" });
    const user = login.principal.user;
    const clientId = "a".repeat(32);
    const instance = "b".repeat(32);
    const ticket = hub.ticket(login.principal, instance).ticket;
    const paired = await sockets.pair({ clientId, ticket });

    const sent: any[] = [];
    const wire: any = {
      id: "sock-1",
      request: { url: "http://localhost/api/local-agent/socket", headers: new Headers({ authorization: `Bearer ${paired.deviceToken}` }) },
      send(msg: any) { sent.push(msg); return true; },
      close() {},
    };
    await sockets.open(wire);
    await sockets.message("sock-1", {
      type: "hello",
      clientId,
      instance,
      name: "box",
      cwd: tmpdir(),
      platform: "linux",
      version: "0.5.6",
      resume: true,
      autoUpdate: true,
    });
    assert.equal(sent.at(-1)?.type, "ready");

    // Count DB lookups inside valid() across 4 back-to-back result frames -> cached!
    let tokenReads = 0;
    const origObject = store.object.bind(store);
    (store as any).object = async (kind: string, key: string) => {
      if (kind === "client-token") tokenReads++;
      return origObject(kind, key);
    };
    const agent = hub.active(user.id, clientId)!;
    for (let i = 0; i < 4; i++) {
      const pending = hub.request(agent, "file", { op: "list" }, AbortSignal.timeout(5000));
      const req = sent.at(-1);
      await sockets.message("sock-1", { type: "result", id: req.id, result: { ok: i } });
      assert.deepEqual(await pending, { ok: i });
    }
    assert.equal(tokenReads, 0, "valid() should hit 5s TTL cache after open/hello");
    (store as any).object = origObject;

    // Decoupled result: start a slow ping that hangs on clientInUse; result must still resolve immediately!
    blockPing = true;
    const pingPromise = sockets.message("sock-1", { type: "ping" });
    const pendingJob = hub.request(agent, "file", { op: "read" }, AbortSignal.timeout(5000));
    const jobMsg = sent.at(-1);
    const t0 = Date.now();
    await sockets.message("sock-1", { type: "result", id: jobMsg.id, result: { fast: true } });
    const jobRes = await pendingJob;
    assert.deepEqual(jobRes, { fast: true });
    assert(Date.now() - t0 < 500, "result frame must not wait behind slow ping");

    // Now unblock ping and confirm pong arrives.
    blockPing = false;
    releasePing();
    await pingPromise;
    assert(sent.some((m) => m.type === "pong"));

    // Synchronous invalidation on revoke: socket closes & cache clears immediately.
    let closed = false;
    wire.close = () => { closed = true; };
    await sockets.revoke(user.id, clientId);
    assert.equal(closed, true);
    assert.equal((sockets as any).validGrants.size, 0, "grant cache must clear synchronously on revoke");
  } finally {
    sockets.closeAll();
    hub.close();
    await store.close();
  }
});

test("A4.4: handleResult does not resurrect a closed socket if close() runs while valid() awaits DB", async () => {
  const store = await Store.open(":memory:");
  const auth = new Auth(store, "socket-race-setup-token");
  const hub = new LocalAgents();
  const sockets = new ClientSockets(store, auth, hub, () => false);
  try {
    const login = await auth.setup({ setupToken: "socket-race-setup-token", username: "admin", password: "Long socket race password" });
    const user = login.principal.user;
    const clientId = "c".repeat(32);
    const instance = "d".repeat(32);
    const ticket = hub.ticket(login.principal, instance).ticket;
    const paired = await sockets.pair({ clientId, ticket });

    const sent: any[] = [];
    const wire: any = {
      id: "sock-race",
      request: { url: "http://localhost/api/local-agent/socket", headers: new Headers({ authorization: `Bearer ${paired.deviceToken}` }) },
      send(msg: any) { sent.push(msg); return true; },
      close() {},
    };
    await sockets.open(wire);
    await sockets.message("sock-race", {
      type: "hello",
      clientId,
      instance,
      name: "race-box",
      cwd: tmpdir(),
      platform: "linux",
      version: "0.5.6",
      resume: true,
    });
    assert.equal(sent.at(-1)?.type, "ready");
    assert(hub.active(user.id, clientId));

    // Expire grant cache so handleResult hits the async DB valid() path.
    (sockets as any).validGrants.clear();
    let releaseLookup!: () => void;
    let lookupEntered!: () => void;
    const entered = new Promise<void>((resolve) => { lookupEntered = resolve; });
    const origObject = store.object.bind(store);
    (store as any).object = async (kind: string, key: string) => {
      if (kind === "client-token") {
        lookupEntered();
        await new Promise<void>((resolve) => { releaseLookup = resolve; });
      }
      return origObject(kind, key);
    };

    const beforeCount = sent.length;
    const inFlight = sockets.message("sock-race", { type: "result", id: "job-1", result: { ok: true } });
    await entered;
    // Close the socket permanently while handleResult is paused inside await valid().
    sockets.close("sock-race", true);
    assert.equal(hub.active(user.id, clientId), undefined);

    // Let valid() resolve — handleResult MUST bail out instead of calling hub.connect() or sending ack.
    releaseLookup();
    await inFlight;
    (store as any).object = origObject;

    assert.equal(hub.active(user.id, clientId), undefined, "closed socket must not be resurrected by stale handleResult");
    assert.equal(sent.length, beforeCount, "closed socket must not receive ack from stale handleResult");
  } finally {
    sockets.closeAll();
    hub.close();
    await store.close();
  }
});

// ============================================================================
// A1.3 + A4.1: Groups narrating Map cleanup, memberSession fast-path, fan-out
// ============================================================================

test("A1.3 + A4.1: groups narrating cleans up on reject, memberSession avoids redundant write TX, and @A @B fans out in parallel", async () => {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  try {
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "u1", "alice", "x", "operator", 0, Date.now(), 0);
    await store.put("config", {
      scenes: { lightweight: ["fixture/model"], coding: ["fixture/model"] },
      provider: { fixture: { api: "openai-completions", baseURL: "https://unused.test", models: { model: { limit: { context: 128000, output: 8192 } } } } },
    });
    const u1 = { id: "u1", role: "operator" } as any;
    const empA = (await engine.employee.create({ name: "小A" }, "u1")).id as string;
    const empB = (await engine.employee.create({ name: "小B" }, "u1")).id as string;
    const group = await engine.groups.create(u1, { name: "优化群", employees: [empA, empB] });

    let inFlight = 0, maxInFlight = 0, completedTurns = 0, narratorCalls = 0;
    engine.providers.chat = (async (_model: any, system: string) => {
      if (system === NARRATOR_SYSTEM) {
        narratorCalls++;
        throw Error("simulated narrator failure");
      }
      if (system === GROUP_INTENT_SYSTEM) {
        return { role: "assistant", calls: [{ id: "gi", name: "judge_intent", arguments: { intent: "work", teamwork: false, reason: "work" } }] };
      }
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 80));
      inFlight--;
      completedTurns++;
      return { role: "assistant", model: "fixture/model", text: "收到" };
    }) as any;

    const waitUntil = async (ready: () => boolean) => {
      const end = Date.now() + 5000;
      while (Date.now() < end && !ready()) await new Promise((r) => setTimeout(r, 15));
      assert(ready(), "timed out waiting for group condition");
    };
    const waitIdle = async () => {
      await waitUntil(() => (engine.groups as any).narrating.size === 0 && engine.active.size === 0);
      await new Promise((r) => setTimeout(r, 20));
      await waitUntil(() => (engine.groups as any).narrating.size === 0 && engine.active.size === 0);
    };

    // 1. A1.3: narrator throws -> narrating Map must clean up to size 0!
    await engine.groups.send(u1, group.id, { text: "触发旁白失败" });
    await waitUntil(() => narratorCalls >= 1 && (engine.groups as any).narrating.size === 0);
    assert.equal((engine.groups as any).narrating.size, 0, "narrating Map must be empty after narrator rejection");

    // 2. A4.1: multi-member @小A @小B fans out concurrently (maxInFlight === 2).
    await engine.groups.send(u1, group.id, { text: "@小A @小B 请同时响应" });
    await waitUntil(() => completedTurns >= 2);
    await waitIdle();
    assert.equal(maxInFlight, 2, "multi-member @A @B turns must fan out concurrently");

    // 3. A4.1: subsequent turn reuses memberSession without opening a group write transaction or emitting memberSession group_changed.
    let groupSaves = 0;
    let memberSessionGroupChanged = 0;
    const origSave = store.save.bind(store);
    (store as any).save = async (kind: string, key: string, value: any) => {
      if (kind === "group" && key === group.id) groupSaves++;
      return origSave(kind, key, value);
    };
    const liveGroup = (await engine.groups.get(group.id))!;
    const origEmit = engine.emit.bind(engine);
    engine.emit = ((event: any) => {
      if (event.type === "group_changed" && event.data?.groupId === group.id) memberSessionGroupChanged++;
      return origEmit(event);
    }) as any;
    const reused = await (engine.groups as any).memberSession(liveGroup, liveGroup.employees.find((e: any) => e.id === empA));
    assert.equal(reused, liveGroup.memberSessions[empA]);
    assert.equal(groupSaves, 0, "memberSession fast-path must not open a group write transaction");
    assert.equal(memberSessionGroupChanged, 0, "memberSession fast-path must not emit spurious group_changed");
    engine.emit = origEmit;

    await engine.groups.send(u1, group.id, { text: "@小A 第二轮" });
    await waitUntil(() => completedTurns >= 3);
    await waitIdle();
    (store as any).save = origSave;
    assert.equal(groupSaves, 0, "reusing existing memberSession during send() must not open a group write transaction");
  } finally {
    await engine.close();
    await store.close();
  }
});

// ============================================================================
// C5.3: Chrome.run fast settle on static non-loading pages for optional steps
// ============================================================================

test("C5.3: chrome.run skips optional step quickly on static non-loading page instead of burning 3000ms", async () => {
  const store = await Store.open(":memory:");
  const chrome = new Chrome(store, new ChromeBridge(), "");
  try {
    const owner = "owner-1";
    const tag = "C1";
    const staticObs: any = {
      id: "obs-1",
      tag,
      pages: [
        {
          frame: 0,
          url: "https://example.test/page",
          title: "Static Page",
          loading: false,
          viewport: [1280, 800, 1],
          scroll: [0, 0, 1280, 800],
          items: [{ ref: "r1", role: "button", name: "Submit", rect: [10, 10, 100, 40] }],
          text: "Static content",
        },
      ],
      images: [],
    };
    (chrome as any).observations.set(owner + ":" + tag, staticObs);
    (chrome as any).feedback = async () => ({ snapshotId: "obs-1", tabTag: tag });

    const t0 = Date.now();
    const res = await chrome.run(
      owner,
      tmpdir(),
      {
        tabTag: tag,
        visual: "none",
        feedback: "none",
        plan: {
          task: "skip optional missing banner",
          steps: [{ action: "click", name: "Close non-existent modal", optional: true }],
        },
      },
      AbortSignal.timeout(10_000),
    );
    const dt = Date.now() - t0;
    assert.equal(res.altairRun.status, "completed");
    assert.equal(res.altairRun.history[0]?.skipped, true);
    assert(dt < 1800, `expected fast optional skip (< 1800ms, was 3000ms), got ${dt}ms`);
  } finally {
    await store.close();
  }
});
