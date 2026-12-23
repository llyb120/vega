import { workerOwner, withReviewer } from "./worker-fixture";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, type Message } from "../server/core/store";
import { Engine, BatchYieldCoordinator, parseRetryAfterMs } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { ProviderError } from "../server/core/provider";
import { TaskHandoffs } from "../server/core/handoffs";
import { TaskBrowserTabs, taskTabsProtected } from "../server/core/task-browser-tabs";
import { STANDALONE_TOOLS } from "../server/core/public-tools";
import { attachDynamic, CODING_RULES } from "../server/core/prompt";
import { createToolLoopGuard } from "../server/core/agent-phase";
import { BACKGROUND_ADAPTIVE_GRACE_MS, BACKGROUND_GRACE_MS } from "../server/core/background-result";
import {
  BASH_YIELD_SECS,
  bashYieldSecs,
  bashJob,
  completeBashJob,
  createBashJob,
  hasPendingBash,
  resetBashJobs,
  retainRemoteBashExecution,
  type BashJob,
} from "../server/core/bash-jobs";
import { Tools } from "../server/core/tools";
import { Redactor, sleep } from "../server/core/util";

const until = async (condition: () => unknown, why: string, maxSteps = 600) => {
  for (let i = 0; i < maxSteps; i++) {
    if (await condition()) return;
    await sleep(10);
  }
  assert.fail(why);
};

const call = (id: string, name: string, args: object): Message => ({
  role: "assistant",
  calls: [{ id, name, arguments: args }],
});
const verified = (id: string) =>
  call(id + "-plan", "task_progress", {
    message: "verified",
    plan: [{ content: "verify work", status: "completed" }],
  });
const completed = (id: string) =>
  call(id + "-end", "task_complete", { evidence: "verified", deliverableRefs: [] });
const finish = (id: string, messages: Message[]) =>
  messages.some((m) => m.callId === id + "-plan") ? completed(id) : verified(id);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function createFixture(
  t: TestContext,
  scheduler = { globalSlots: 1, perEmployeeSlots: 1 },
) {
  resetBashJobs();
  const cwd = await mkdtemp(join(tmpdir(), "vega-sched-up-"));
  const store = await Store.open(":memory:");
  const engine = await Engine.create(
    store,
    new Catalog(store, new Subscriptions(store, "")),
    new Chrome(store, new ChromeBridge(), ""),
  );
  engine.employee.closed = true;
  await store.put("config", {
    scenes: {
      lightweight: ["p/light"],
      coding: ["p/code"],
    },
    provider: {
      p: {
        api: "openai-completions",
        baseURL: "https://unused.test",
        models: {
          light: { limit: { context: 128000, output: 8192 } },
          code: { limit: { context: 128000, output: 8192 } },
        },
      },
    },
    scheduler,
  });
  t.after(async () => {
    await engine.close();
    await store.close();
    resetBashJobs();
    await rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const makeEmployee = async (name: string, ownerId = "owner1", dir = cwd) => {
    await workerOwner(store, ownerId);
    const profile = await engine.employee.create({ name, cwd: dir }, ownerId);
    return engine.employee.for(profile.id);
  };
  const start = async () => {
    engine.employee.closed = false;
    await engine.employee.drain();
  };
  return { engine, store, cwd, makeEmployee, start };
}

// ---------------------------------------------------------------------------
// 1. Scheduler Lifecycle Safety, Zombie Self-Heal & Guards
// ---------------------------------------------------------------------------

test("sleeping: true clears backgroundWait, terminates jobs, avoids false fault recovery, and resumes cleanly on wake", { timeout: 12000 }, async (t) => {
  const { engine, store, makeEmployee, start } = await createFixture(t, { globalSlots: 1, perEmployeeSlots: 1 });
  const emp = await makeEmployee("Sleep Bot", "u1");
  const taskId = (await emp.execute("", { action: "add", kind: "todo", text: "background sleep test" })).value.id as string;
  const contenderId = (await emp.execute("", { action: "add", kind: "todo", text: "contender" })).value.id as string;

  let job: BashJob | undefined;
  let jobKilled = false;
  let jobSession = "";
  const exited = deferred<void>();
  engine.providers.chat = withReviewer(async (_m, _s, messages, _d, _sig, _e, sessionId) => {
    const tid = (await store.session(sessionId!)).taskId!;
    if (tid === taskId) {
      if (!job) {
        jobSession = sessionId!;
        job = createBashJob({
          session: sessionId!,
          waitable: true,
          timeoutSecs: 120,
          startedAt: Date.now() - 20_000, // aged -> 250ms adaptive grace!
          exited: exited.promise,
          kill: () => {
            jobKilled = true;
            exited.resolve();
          },
        });
        return { role: "assistant", text: "waiting for background bash" };
      }
      return finish(tid, messages);
    }
    return finish(tid, messages);
  });

  await start();
  await until(async () => (await emp.findTask(taskId))?.backgroundWait && (await emp.findTask(contenderId))?.status === "done", "taskId should park in backgroundWait while contender finishes");

  // Put employee to sleep while taskId is parked in backgroundWait.
  await emp.control({ action: "settings", sleeping: true });
  const sleepingTask = (await emp.findTask(taskId))!;
  assert.equal(sleepingTask.backgroundWait, undefined, "backgroundWait must be atomically cleared on sleep");
  assert.equal(jobKilled, true, "active background bash job must be terminated on sleep");
  assert.equal(emp.hasSlotContentionFor(emp.employeeId), false, "slot contention must be cleared on sleep");

  // Wake employee up: task must NOT stay stuck as a permanent zombie; it must recover and complete!
  await emp.control({ action: "settings", sleeping: false });
  await until(async () => (await emp.findTask(taskId))?.status === "done", "task must wake and complete without zombie deadlock");
});

test("sleeping: true during active running turn does not trigger false fault recovery", { timeout: 12000 }, async (t) => {
  const { engine, makeEmployee, start } = await createFixture(t, { globalSlots: 1, perEmployeeSlots: 1 });
  const emp = await makeEmployee("Active Sleep Bot", "u1");
  const taskId = (await emp.execute("", { action: "add", kind: "todo", text: "long llm turn" })).value.id as string;

  const entered = deferred<void>();
  let calls = 0;
  engine.providers.chat = withReviewer(async (_m, _s, messages, _d, signal) => {
    calls++;
    if (calls === 1) {
      entered.resolve();
      await new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason || Error("Aborted")), { once: true }));
    }
    return finish(taskId, messages);
  });

  await start();
  await entered.promise;
  await emp.control({ action: "settings", sleeping: true });
  await until(() => !emp.busy.has(taskId), "running task should settle after sleep");

  const paused = (await emp.findTask(taskId))!;
  assert.equal(paused.status, "queued", "sleeping must requeue without fault recovery");
  assert.equal(paused.failures || 0, 0, "sleeping must not increment t.failures");
  assert.equal(paused.recovery, undefined, "sleeping must not trigger fault recovery");

  await emp.control({ action: "settings", sleeping: false });
  await until(async () => (await emp.findTask(taskId))?.status === "done", "task should finish cleanly after wake");
});

test("tick() self-heals zombie backgroundWait without live suspension; seal and handoff reject active backgroundWait; taskTabs protects it", { timeout: 12000 }, async (t) => {
  const { engine, store, cwd, makeEmployee } = await createFixture(t, { globalSlots: 1, perEmployeeSlots: 1 });
  const emp = await makeEmployee("Guard Bot", "u1");
  const taskId = (await emp.execute("", { action: "add", kind: "todo", text: "guarded task" })).value.id as string;
  const session = await store.newSession({ cwd, ownerId: "u1", employeeId: emp.employeeId, taskId });

  await emp.update((s) => {
    const task = emp.task(s, taskId);
    task.workSession = session.id;
    task.status = "deferred";
    task.nextCheckAt = 0;
    task.backgroundWait = { token: "orphan-token", session: session.id };
  });

  // 1. Server-side seal guard must reject sealing a task with active backgroundWait.
  await assert.rejects(
    emp.control({ action: "seal", id: taskId, manual: true }),
    /活跃后台作业/,
  );

  // 2. Handoff guard must reject cloud<->local handoff when backgroundWait is active.
  const handoffs = new TaskHandoffs({
    store,
    employees: async () => [emp],
    employeeFor: async () => emp,
    agents: engine.localAgents,
    isRunning: () => false,
    hasActiveBackground: () => false,
    cloud: () => ({ cwd: async () => "/cloud/work", fs: {} as any } as any),
    browsers: { local: async () => { throw Error("unused"); }, cloud: async () => { throw Error("unused"); } },
    seal: async (v) => JSON.stringify(v),
    open: async (b) => JSON.parse(b),
  });
  await assert.rejects(handoffs.toCloud(emp.employeeId, taskId), /还在执行/);

  // 3. TaskBrowserTabs keeps deferred+backgroundWait (and background_wait) protected.
  assert.equal(taskTabsProtected("deferred"), true);
  assert.equal(taskTabsProtected("background_wait"), true);
  const tabs = new TaskBrowserTabs(store, async () => undefined, async () => {}, () => false);
  await tabs.opened(session, "tab-bg-1");
  assert.equal(await tabs.ownerOf("tab-bg-1", "other-task"), taskId);

  // 4. tick() zombie self-heal: clears missing-suspension backgroundWait and routes to recover("restart").
  engine.employee.closed = false;
  await emp.tick(Date.now(), { mode: "maintenance" });
  const healed = (await emp.findTask(taskId))!;
  assert.equal(healed.backgroundWait, undefined, "tick() must clear zombie backgroundWait");
  assert.equal(healed.status, "recovering", "tick() must route zombie backgroundWait to restart recovery");
  assert.equal(healed.recovery?.kind, "restart");
});

test("updateSchedule and runScheduleNow atomically clear backgroundWait and terminate background jobs", { timeout: 12000 }, async (t) => {
  const { store, cwd, makeEmployee } = await createFixture(t, { globalSlots: 1, perEmployeeSlots: 1 });
  const emp = await makeEmployee("Schedule Bot", "u1");
  const created = await emp.createSchedule({
    text: "daily check",
    dueAt: Date.now() + 3600_000,
  });
  const taskId = created.id as string;
  const session = await store.newSession({ cwd, ownerId: "u1", employeeId: emp.employeeId, taskId });

  let killed1 = false;
  createBashJob({ session: session.id, waitable: true, timeoutSecs: 120, kill: () => { killed1 = true; } });
  await emp.update((s) => {
    const task = emp.task(s, taskId);
    task.workSession = session.id;
    task.status = "deferred";
    task.backgroundWait = { token: "sched-bg-1", session: session.id };
  });

  await emp.updateSchedule(taskId, { text: "daily check updated", dueAt: Date.now() + 7200_000 });
  assert.equal((await emp.findTask(taskId))?.backgroundWait, undefined, "updateSchedule must clear backgroundWait");
  await until(() => killed1, "updateSchedule must terminate background jobs");

  let killed2 = false;
  createBashJob({ session: session.id, waitable: true, timeoutSecs: 120, kill: () => { killed2 = true; } });
  await emp.update((s) => {
    const task = emp.task(s, taskId);
    task.status = "deferred";
    task.backgroundWait = { token: "sched-bg-2", session: session.id };
  });
  await emp.runScheduleNow(taskId);
  const afterRunNow = (await emp.findTask(taskId))!;
  assert.equal(afterRunNow.backgroundWait, undefined, "runScheduleNow must clear backgroundWait");
  assert.equal(afterRunNow.status, "queued");
  await until(() => killed2, "runScheduleNow must terminate background jobs");
});

// ---------------------------------------------------------------------------
// 2. Scoped Slot Contention, Adaptive Grace & Fair Two-Phase Multi-Tenant Dispatch
// ---------------------------------------------------------------------------

test("scoped slot contention isolates per-employee contention from other employees, and saveConfig wakes scheduler", { timeout: 12000 }, async (t) => {
  const { engine, store, makeEmployee, start } = await createFixture(t, { globalSlots: 3, perEmployeeSlots: 1 });
  const empA = await makeEmployee("Emp A", "u1");
  const empB = await makeEmployee("Emp B", "u2");

  const gateA = deferred<void>();
  const gateB = deferred<void>();
  const enteredA = deferred<void>();
  const enteredB = deferred<void>();

  const a1 = (await empA.execute("", { action: "add", kind: "todo", text: "A1" })).value.id as string;
  const a2 = (await empA.execute("", { action: "add", kind: "todo", text: "A2" })).value.id as string;
  const b1 = (await empB.execute("", { action: "add", kind: "todo", text: "B1" })).value.id as string;

  engine.providers.chat = withReviewer(async (_m, _s, messages, _d, signal, _e, sessionId) => {
    const tid = (await store.session(sessionId!)).taskId!;
    if (tid === a1 && !messages.some((m) => m.callId === tid + "-plan")) {
      enteredA.resolve();
      await Promise.race([gateA.promise, new Promise<never>((_, rej) => signal.addEventListener("abort", () => rej(signal.reason), { once: true }))]);
    }
    if (tid === b1 && !messages.some((m) => m.callId === tid + "-plan")) {
      enteredB.resolve();
      await Promise.race([gateB.promise, new Promise<never>((_, rej) => signal.addEventListener("abort", () => rej(signal.reason), { once: true }))]);
    }
    return finish(tid, messages);
  });

  await start();
  await Promise.all([enteredA.promise, enteredB.promise]);
  await until(() => engine.employee.hasSlotContentionFor(empA.employeeId), "Emp A should be locally contended");
  assert.equal(engine.employee.globalContended, false, "globalSlots=3 has 1 free slot");
  assert.equal(engine.employee.hasSlotContentionFor(empB.employeeId), false, "Emp B must NOT see Emp A's local contention");
  assert.equal(engine.employee.hasSlotContention(), true, "hasSlotContention() stays compatible");

  // Raising perEmployeeSlots via saveConfig() immediately wakes scheduler and starts A2!
  const cfg = await engine.config();
  await engine.saveConfig({ ...cfg, scheduler: { globalSlots: 3, perEmployeeSlots: 2 } });
  await until(async () => (await empA.findTask(a2))?.status === "done", "saveConfig must wake scheduler so A2 runs and completes");

  gateA.resolve();
  gateB.resolve();
  await until(async () => (await empA.findTask(a1))?.status === "done" && (await empB.findTask(b1))?.status === "done", "all tasks finish");
});

test("fair multi-tenant drain enforces elastic 60% per-tenant cap under contention and borrows freely when idle", { timeout: 12000 }, async (t) => {
  // globalSlots = 5 => multi-tenant cap = floor(5 * 0.6) = 3!
  const { engine, store, makeEmployee, start } = await createFixture(t, { globalSlots: 5, perEmployeeSlots: 5 });
  const empA = await makeEmployee("Tenant A Bot", "tenant-a");
  const empB = await makeEmployee("Tenant B Bot", "tenant-b");

  const gates = new Map<string, ReturnType<typeof deferred<void>>>();
  const startedOrder: string[] = [];
  const tenantATasks: string[] = [];
  const tenantBTasks: string[] = [];

  for (let i = 0; i < 5; i++) {
    const id = (await empA.execute("", { action: "add", kind: "todo", text: `A-${i}` })).value.id as string;
    tenantATasks.push(id);
    gates.set(id, deferred<void>());
  }
  for (let i = 0; i < 2; i++) {
    const id = (await empB.execute("", { action: "add", kind: "todo", text: `B-${i}` })).value.id as string;
    tenantBTasks.push(id);
    gates.set(id, deferred<void>());
  }

  engine.providers.chat = withReviewer(async (_m, _s, messages, _d, signal, _e, sessionId) => {
    const tid = (await store.session(sessionId!)).taskId!;
    if (!startedOrder.includes(tid)) startedOrder.push(tid);
    const gate = gates.get(tid);
    if (gate && !messages.some((m) => m.callId === tid + "-plan")) {
      await Promise.race([gate.promise, new Promise<never>((_, rej) => signal.addEventListener("abort", () => rej(signal.reason), { once: true }))]);
    }
    return finish(tid, messages);
  });

  await start();
  await until(() => empA.busy.size + empB.busy.size === 5, "all 5 global slots should be occupied");
  assert.equal(empA.busy.size, 3, "Tenant A must be capped at floor(5 * 0.6) = 3 while Tenant B has runnable tasks");
  assert.equal(empB.busy.size, 2, "Tenant B must receive both of its tasks");

  // Complete Tenant B tasks -> Tenant A should elastically borrow all remaining slots!
  for (const id of tenantBTasks) gates.get(id)!.resolve();
  await until(() => empB.busy.size === 0 && empA.busy.size === 5, "Tenant A should elastically borrow all 5 slots once Tenant B is idle");

  for (const id of tenantATasks) gates.get(id)!.resolve();
  await until(() => empA.busy.size === 0, "all tasks complete");
});

test("adaptive grace in waitForBackground shrinks to 250ms when oldest pending op has run >= 15s", { timeout: 12000 }, async (t) => {
  const { engine, store, makeEmployee, start } = await createFixture(t, { globalSlots: 1, perEmployeeSlots: 1 });
  const emp = await makeEmployee("Adaptive Grace Bot", "u1");
  const first = (await emp.execute("", { action: "add", kind: "todo", text: "aged bg op" })).value.id as string;
  const second = (await emp.execute("", { action: "add", kind: "todo", text: "urgent contender" })).value.id as string;

  let job: BashJob | undefined;
  let waitedAt = 0;
  engine.providers.chat = withReviewer(async (_m, _s, messages, _d, _sig, _e, sessionId) => {
    const tid = (await store.session(sessionId!)).taskId!;
    if (tid === first && !job) {
      waitedAt = Date.now();
      job = createBashJob({
        session: sessionId!,
        waitable: true,
        timeoutSecs: 120,
        startedAt: Date.now() - (BASH_YIELD_SECS * 1000 + 500),
        kill: () => {},
      });
      return { role: "assistant", text: "waiting for aged background job" };
    }
    return finish(tid, messages);
  });

  await start();
  await until(async () => (await emp.findTask(second))?.status === "done", "contender must finish quickly via 250ms adaptive grace");
  const yieldLatency = Date.now() - waitedAt;
  assert.ok(yieldLatency < 2500, `expected sub-second adaptive grace (~${BACKGROUND_ADAPTIVE_GRACE_MS}ms) instead of ${BACKGROUND_GRACE_MS}ms, got ${yieldLatency}ms`);

  completeBashJob(job!, { output: "aged job done", exitCode: 0 });
  await until(async () => (await emp.findTask(first))?.status === "done", "first task resumes and finishes");
});

// ---------------------------------------------------------------------------
// 3. Ref-Counted Multi-Directory Workspace Locks + Windows Shell Policy + Handoff Ordering
// ---------------------------------------------------------------------------

test("multi-directory workspace locks retain dir A when dir B is claimed and allow Windows robocopy /L read-only probes", { timeout: 12000 }, async (t) => {
  const { engine, store, cwd, makeEmployee } = await createFixture(t, { globalSlots: 2, perEmployeeSlots: 2 });
  const emp = await makeEmployee("Lock Bot", "u1");
  const dirA = join(cwd, "dir-a");
  const dirB = join(cwd, "dir-b");
  await mkdir(dirA, { recursive: true });
  await mkdir(dirB, { recursive: true });

  const t1 = (await emp.execute("", { action: "add", kind: "todo", text: "multi-dir writer" })).value.id as string;
  const t2 = (await emp.execute("", { action: "add", kind: "todo", text: "rival writer" })).value.id as string;
  await emp.update((s) => {
    emp.task(s, t1).status = "running";
    emp.task(s, t2).status = "running";
  });

  const s1 = await store.newSession({ cwd: dirA, ownerId: "u1", employeeId: emp.employeeId, taskId: t1, scene: "coding" });
  const s2 = await store.newSession({ cwd: dirA, ownerId: "u1", employeeId: emp.employeeId, taskId: t2, scene: "coding" });

  // Claim dirA then dirB for t1: dirA MUST remain locked!
  assert.equal(await emp.claimWorkspace(s1, true, dirA), true);
  assert.equal(await emp.claimWorkspace(s1, true, dirB), true);
  assert.equal(engine.employee.writers.size, 2, "both dirA and dirB must remain concurrently locked");
  assert.equal(await emp.claimWorkspace(s2, true, dirA), false, "t2 must be blocked on dirA even after t1 claimed dirB");

  // Windows read-only probe check via Tools: robocopy /L and PowerShell backtick probe must NOT grab workspace locks!
  const winClientId = "11111111-1111-1111-1111-111111111111";
  const winInstance = "22222222-2222-2222-2222-222222222222";
  const t3 = (await emp.execute("", { action: "add", kind: "todo", text: "win probe" })).value.id as string;
  await emp.update((s) => { emp.task(s, t3).status = "running"; });
  const winSession = await store.newSession({
    cwd: "C:\\work",
    ownerId: "u1",
    employeeId: emp.employeeId,
    taskId: t3,
    localAgent: true,
    clientId: winClientId,
    localPlatform: "windows",
  });
  let execCalls = 0;
  engine.localAgents.connect("u1", {
    clientId: winClientId,
    name: "WinPC",
    instance: winInstance,
    cwd: "C:\\work",
    platform: "windows",
    backgroundBash: false,
    bashIdempotentPoll: false,
    adaptiveYield: false,
  }, {
    send: (msg: any) => {
      execCalls++;
      engine.localAgents.result("u1", { instance: winInstance, id: msg.id, result: { output: "ok", exitCode: 0 } });
    },
    close: () => {},
  });
  const tools = await Tools.create(engine, winSession, await engine.config(), new AbortController().signal, () => {});
  const writersBefore = engine.employee.writers.size;
  const r1 = await tools.execute({ id: "robo-ro", name: "bash", arguments: { command: "robocopy C:\\src C:\\dst /L /NFL /NDL" } }, {} as any);
  assert.equal(r1.error, false);
  assert.equal(engine.employee.writers.size, writersBefore, "robocopy /L on Windows must be read-only and NOT grab workspace write lock");
  const r2 = await tools.execute({ id: "ps-bt", name: "bash", arguments: { command: "Write-Output \"hello`nworld\"" } }, {} as any);
  assert.equal(r2.error, false);
  assert.equal(engine.employee.writers.size, writersBefore, "PowerShell backtick probe must NOT grab workspace write lock");
  assert.equal(execCalls, 2);

  emp.releaseWorkspace(t1, false, undefined, true);
  assert.equal(engine.employee.writers.size, 0);
});

test("completed background write job sets live.ready and resumes original task BEFORE workspaceWait rival can mutate dir", { timeout: 12000 }, async (t) => {
  const { engine, store, cwd, makeEmployee, start } = await createFixture(t, { globalSlots: 2, perEmployeeSlots: 2 });
  const emp = await makeEmployee("Lock Handoff Bot", "u1");
  const first = (await emp.execute("", { action: "add", kind: "todo", text: "writer A" })).value.id as string;
  const rival = (await emp.execute("", { action: "add", kind: "todo", text: "rival B" })).value.id as string;
  const blocker = (await emp.execute("", { action: "add", kind: "todo", text: "slot holder C" })).value.id as string;
  const contender = (await emp.execute("", { action: "add", kind: "todo", text: "slot contender D" })).value.id as string;

  const exited = deferred<void>();
  const blockerGate = deferred<void>();
  let job: BashJob | undefined;
  const timeline: string[] = [];

  engine.providers.chat = withReviewer(async (_m, _s, messages, _d, signal, _e, sessionId) => {
    const tid = (await store.session(sessionId!)).taskId!;
    if ((tid === first || tid === rival) && messages.some(m => m.callId === tid + "-plan") && !messages.some(m => m.callId === "check"))
      return call("check", "read", { path: join(cwd, "data.txt") });
    if (tid === first) {
      if (!messages.some((m) => m.name === "write" && !m.error)) {
        return call("a-write", "write", { path: join(cwd, "data.txt"), content: "v1-from-A" });
      }
      if (!job) {
        job = createBashJob({
          session: sessionId!,
          waitable: true,
          timeoutSecs: 120,
          startedAt: Date.now() - 20_000,
          exited: exited.promise,
          kill: () => exited.resolve(),
        });
        return { role: "assistant", text: "waiting for write job" };
      }
      // When first resumes after background job completes, data.txt MUST still be "v1-from-A" (not overwritten by rival)!
      if (!messages.some((m) => m.callId === tid + "-plan")) {
        const content = await readFile(join(cwd, "data.txt"), "utf8");
        assert.equal(content, "v1-from-A", "rival must NOT mutate directory before original task resumes");
        timeline.push("A-resumed-safely");
      }
      return finish(tid, messages);
    }
    if (tid === rival) {
      if (!messages.some((m) => m.name === "write" && !m.error)) {
        return call("b-write", "write", { path: join(cwd, "data.txt"), content: "v2-from-B" });
      }
      if (!messages.some((m) => m.callId === tid + "-plan")) timeline.push("B-wrote-after-A");
      return finish(tid, messages);
    }
    if (tid === blocker && !messages.some((m) => m.callId === tid + "-plan")) {
      await Promise.race([
        blockerGate.promise,
        new Promise<never>((_, rej) => signal.addEventListener("abort", () => rej(signal.reason), { once: true })),
      ]);
    }
    return finish(tid, messages);
  });

  await start();
  await until(
    async () => (await emp.findTask(first))?.backgroundWait && (await emp.findTask(rival))?.workspaceWait && (await emp.findTask(contender))?.status === "done",
    "A must park holding lock, B must wait on workspaceWait, and contender D must run",
  );

  // Release blocker so a Control Slot is completely FREE for rival B — maximum possible race pressure!
  blockerGate.resolve();
  await until(async () => (await emp.findTask(blocker))?.status === "done", "blocker finishes leaving free slot");

  // Resolve exited BEFORE completeBashJob (worst-case race order!) — pinned lock must STILL keep B out until A resumes!
  exited.resolve();
  await sleep(40);
  assert.equal((await emp.findTask(rival))?.status, "queued", "rival must stay blocked while A's handoff pin is active");
  completeBashJob(job!, { output: "build ok", exitCode: 0 });

  await until(
    async () => (await emp.findTask(first))?.status === "done" && (await emp.findTask(rival))?.status === "done",
    "all tasks finish",
  );
  assert.deepEqual(timeline, ["A-resumed-safely", "B-wrote-after-A"]);
});

// ---------------------------------------------------------------------------
// 4. Yield Point 1 — Turn-Boundary Time-Slicing + RunRuntimeState Retention
// ---------------------------------------------------------------------------

test("large measured cache hits extend only the default quantum, never an operator limit", (t) => {
  const engine = Object.create(Engine.prototype);
  const ms = process.env.VEGA_TURN_QUANTUM_MS, turns = process.env.VEGA_TURN_QUANTUM_TURNS;
  delete process.env.VEGA_TURN_QUANTUM_MS;
  delete process.env.VEGA_TURN_QUANTUM_TURNS;
  t.after(() => {
    if (ms !== undefined) process.env.VEGA_TURN_QUANTUM_MS = ms;
    if (turns !== undefined) process.env.VEGA_TURN_QUANTUM_TURNS = turns;
  });
  assert.deepEqual(engine.resolveTurnQuantum(19999), { maxMs: 45000, maxTurns: 4 });
  assert.deepEqual(engine.resolveTurnQuantum(20000), { maxMs: 90000, maxTurns: 8 });
  engine.turnQuantumTurns = 2;
  engine.turnQuantumMs = 1000;
  assert.deepEqual(engine.resolveTurnQuantum(99999), { maxMs: 1000, maxTurns: 2 });
});

test("Yield Point 1 yields Control Slot at turn boundary under contention, preserves RunRuntimeState, and runs straight through when uncontended", { timeout: 12000 }, async (t) => {
  const { engine, store, cwd, makeEmployee, start } = await createFixture(t, { globalSlots: 1, perEmployeeSlots: 1 });
  engine.turnQuantumTurns = 2;
  const emp = await makeEmployee("Quantum Bot", "u1");
  const longId = (await emp.execute("", { action: "add", kind: "todo", text: "multi-turn long task" })).value.id as string;
  const shortId = (await emp.execute("", { action: "add", kind: "todo", text: "short contender" })).value.id as string;

  await writeFile(join(cwd, "note.txt"), "hello quantum");
  let longSession = "";
  let longTurns = 0;
  let shortCompletedBeforeLongFinished = false;
  let redactorPreserved = false;
  let savedRedactorRef: unknown;

  engine.providers.chat = withReviewer(async (_m, _s, messages, _d, _sig, _e, sessionId) => {
    const tid = (await store.session(sessionId!)).taskId!;
    if (tid === longId) {
      longSession ||= sessionId!;
      longTurns++;
      if (longTurns === 1) {
        // Seed RunRuntimeState secret + counter on slice 1!
        const rt = engine.runStates.get(sessionId!);
        assert.ok(rt, "RunRuntimeState must exist during run");
        rt!.redactor.add("TOP_SECRET_QUANTUM_TOKEN");
        rt!.codeOomKills = 1;
        savedRedactorRef = rt!.redactor;
        return call("r1", "read", { path: join(cwd, "note.txt") });
      }
      if (longTurns === 2) {
        return call("r2", "read", { path: join(cwd, "note.txt") });
      }
      // Slice 2 (after yielding to shortId and resuming silently!):
      if (longTurns === 3) {
        const rt = engine.runStates.get(sessionId!);
        assert.ok(rt, "RunRuntimeState must survive across quantum yield");
        assert.equal(rt!.redactor, savedRedactorRef, "Redactor instance must be preserved across quantum yield");
        assert.equal(rt!.redactor.text("leak TOP_SECRET_QUANTUM_TOKEN here"), "leak [credential redacted] here");
        assert.equal(rt!.codeOomKills, 1, "counters in RunRuntimeState must survive across quantum yield");
        redactorPreserved = true;
        if ((await emp.findTask(shortId))?.status === "done") shortCompletedBeforeLongFinished = true;
      }
      return finish(tid, messages);
    }
    return finish(tid, messages);
  });

  await start();
  await until(async () => (await emp.findTask(longId))?.status === "done" && (await emp.findTask(shortId))?.status === "done", "both tasks should finish");

  assert.equal(shortCompletedBeforeLongFinished, true, "short contender must get the slot when long task hits turn quantum");
  assert.equal(redactorPreserved, true, "RunRuntimeState must be preserved across quantum yield");
  assert.equal(engine.runStates.has(longSession), false, "RunRuntimeState must be cleared on terminal state");
  const longTask = (await emp.findTask(longId))!;
  assert.equal(longTask.recovery, undefined, "quantum yield must incur zero recovery penalty");
  const rows = await store.messages(longSession);
  assert.equal(rows.filter((m) => m.notice).length, 0, "quantum yield must not append synthetic notice messages");
  assert.equal(rows.filter((m) => m.role === "user" && m.text?.includes("续做，不是新派单")).length, 0, "quantum yield must silent-wake");
});

// ---------------------------------------------------------------------------
// 5. Yield Point 2 — Adaptive Batch Yield, bash(background: true), bash_poll, _after, Race-Any
// ---------------------------------------------------------------------------

test("coordinated shells finish short parallel work in place and unblock dependent calls", async (t) => {
  const { engine, store, cwd } = await createFixture(t);
  const session = await store.newSession({ cwd, ownerId: "u1", scene: "coding", asyncCoordinator: true });
  assert.equal(bashYieldSecs(await store.session(session.id)), 10);
  assert.equal(bashYieldSecs({ asyncCoordinator: true }), 15, "existing frozen schemas retain their original window");
  assert.equal(bashYieldSecs({ asyncCoordinator: false }), 15);
  const tools = await Tools.create(engine, session, await engine.config(), new AbortController().signal, () => {});
  const slow = process.platform === "win32" ? "Start-Sleep -Seconds 3; echo ready" : "sleep 2.2; echo ready";
  const outcomes = await engine.batch(tools, [
    { id: "slow", name: "bash", arguments: { command: slow, timeout: 8 } },
    { id: "fast", name: "bash", arguments: { command: "echo fast" } },
    { id: "dependent", name: "bash", arguments: { command: "echo dependent", _after: [1] } },
  ], {} as any, new Set(["bash"]));
  assert.deepEqual(outcomes.map(o => o.value.output?.trim()), ["ready", "fast", "dependent"]);
  assert(!outcomes.some(o => o.value.running || o.error));
  assert(!hasPendingBash(session.id));
});

test("coordinated client calls overlap, keep their own windows and never request early yield", async (t) => {
  const { engine, store } = await createFixture(t);
  const clientId = "33333333-3333-3333-3333-333333333333";
  const instance = "44444444-4444-4444-4444-444444444444";
  const session = await store.newSession({
    cwd: "/work", localPlatform: "linux", localAgent: true, clientId, ownerId: "u1", scene: "coding", asyncCoordinator: true,
  });
  const exec: any[] = [];
  let shrunk = false;
  engine.localAgents.connect("u1", {
    clientId, instance, name: "PC", cwd: "/work", platform: "linux",
    backgroundBash: true, bashIdempotentPoll: true, adaptiveYield: true,
  }, {
    send: (msg: any) => {
      if (msg.op === "exec_yield_now") shrunk = true;
      if (msg.op !== "exec") return;
      exec.push(msg);
      if (exec.length === 2) {
        const finish = (id: string) => engine.localAgents.result("u1", { instance, id, result: { output: "ok", exitCode: 0 } });
        finish(exec[1].id);
        setTimeout(() => finish(exec[0].id), 30);
      }
    },
    close: () => {},
  });
  const tools = await Tools.create(engine, session, await engine.config(), AbortSignal.timeout(4000), () => {});
  const outcomes = await engine.batch(tools, [
    { id: "a", name: "bash", arguments: { command: "echo a", timeout: 20 } },
    { id: "b", name: "bash", arguments: { command: "echo b", timeout: 4 } },
  ], {} as any, new Set(["bash"]));
  assert.deepEqual(exec.map(m => m.args.yieldMs).sort((a, b) => a - b), [4000, 10000]);
  assert.equal(shrunk, false);
  assert(outcomes.every(o => !o.error && !o.value.running));
});

test("coordinated event wake saves simultaneous background completions once, including failures", async (t) => {
  const { engine, store, cwd } = await createFixture(t);
  const session = await store.newSession({ cwd, ownerId: "u1", scene: "coding", asyncCoordinator: true });
  const jobs = [0, 1].map(() => createBashJob({ session: session.id, waitable: true, timeoutSecs: 60, kill: () => {} }));
  const settle = () => engine.settleBackground(session, () => {}, new Redactor(), new AbortController(), { steer: [] }, true);
  const waiting = settle();
  completeBashJob(jobs[0], { output: "first", exitCode: 0 });
  completeBashJob(jobs[1], { output: "second", exitCode: 1 });
  assert.equal(await waiting, true);
  assert.equal(await settle(), false);
  const rows = await store.messages(session.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].backgroundReceipt, true);
  assert.match(rows[0].text!, /已完成.*first.*执行失败.*second/s);
  assert(!hasPendingBash(session.id));
});

test("Adaptive Batch Yield shrinks slow bash to ~1.5s once fast sibling settles, and _after skips when prerequisite backgrounds", { timeout: 15000 }, async (t) => {
  const { engine, store, cwd } = await createFixture(t);
  const session = await store.newSession({ cwd, ownerId: "u1", scene: "coding" });
  const tools = await Tools.create(engine, session, await engine.config(), new AbortController().signal, () => {});
  const offered = new Set(["bash", "edit", "read"]);
  const slowCmd = process.platform === "win32" ? "Start-Sleep -Seconds 20; Write-Output 'slow-done'" : "sleep 20; echo slow-done";
  const fastCmd = process.platform === "win32" ? "Write-Output 'fast-done'" : "echo fast-done";

  const startedAt = Date.now();
  const outcomes = await engine.batch(
    tools,
    [
      { id: "c1", name: "bash", arguments: { command: slowCmd, timeout: 60 } },
      { id: "c2", name: "bash", arguments: { command: fastCmd, timeout: 60 } },
      { id: "c3", name: "edit", arguments: { path: join(cwd, "x.txt"), edits: [{ oldText: "a", newText: "b" }], _after: [1] } },
    ],
    {} as any,
    offered,
  );
  const elapsed = Date.now() - startedAt;

  assert.ok(elapsed < 6000, `Adaptive Batch Yield must shrink slow bash to ~1.5s instead of 15s (took ${elapsed}ms)`);
  assert.equal(outcomes[0].value?.running, true, "slow bash must move to background");
  assert.equal(outcomes[1].error, false, "fast bash must complete synchronously");
  assert.match(String(outcomes[1].value?.output || ""), /fast-done/);
  assert.equal(outcomes[2].error, true, "dependent _after call must be skipped when prerequisite moved to background");
  assert.equal(outcomes[2].value?.skipped, true);
  assert.equal(outcomes[2].value?.reason, "prerequisite_backgrounded");
  assert.equal(outcomes[2].value?.jobId, outcomes[0].value?.jobId);

  // Instant bash_poll(wait: 0) peeks without blocking, and kill=true awaits killBashJobAsync!
  const peekStart = Date.now();
  const peek = await tools.execute({ id: "p0", name: "bash_poll", arguments: { job_id: outcomes[0].value.jobId, wait: 0 } }, {} as any);
  assert.ok(Date.now() - peekStart < 500, "bash_poll(wait=0) must be an instant non-blocking peek");
  assert.equal(peek.value?.running, true);

  const killed = await tools.execute({ id: "pk", name: "bash_poll", arguments: { job_id: outcomes[0].value.jobId, kill: true } }, {} as any);
  assert.equal(killed.value?.killed, true);
  assert.equal(killed.error, false, "explicit bash_poll(kill=true) must return error: false when termination succeeds");
  await assert.rejects(
    tools.execute({ id: "pk-missing", name: "bash_poll", arguments: { job_id: 999999, kill: true } }, {} as any),
    /没有可终止的后台任务/,
  );

  // Chaining a follow-up bash command via _after on bash_poll(kill=true) executes instead of skipping.
  const slow2 = await tools.execute({ id: "bg-kill-chain", name: "bash", arguments: { command: slowCmd, background: true, timeout: 60 } }, {} as any);
  assert.equal(slow2.value?.running, true);
  const chainOutcomes = await engine.batch(
    tools,
    [
      { id: "k1", name: "bash_poll", arguments: { job_id: slow2.value.jobId, kill: true } },
      { id: "k2", name: "bash", arguments: { command: fastCmd, timeout: 60, _after: [1] } },
    ],
    {} as any,
    new Set(["bash", "bash_poll"]),
  );
  assert.equal(chainOutcomes[0].error, false);
  assert.equal(chainOutcomes[0].value?.killed, true);
  assert.equal(chainOutcomes[1].error, false);
  assert.match(String(chainOutcomes[1].value?.output || ""), /fast-done/);
});

test("bash(background: true) starts immediately as waitable auto-delivery job and bash_poll trips loopGuard after 3 polls", { timeout: 12000 }, async (t) => {
  const { engine, store, cwd } = await createFixture(t);
  const session = await store.newSession({ cwd, ownerId: "u1", scene: "coding" });
  const tools = await Tools.create(engine, session, await engine.config(), new AbortController().signal, () => {});
  const cmd = process.platform === "win32" ? "Start-Sleep -Milliseconds 900; Write-Output 'bg-auto-ok'" : "sleep 0.9; echo bg-auto-ok";

  // Reject background + detach together.
  await assert.rejects(
    () => tools.execute({ id: "bad", name: "bash", arguments: { command: cmd, background: true, detach: true } }, {} as any),
    /background 和 detach/,
  );

  const t0 = Date.now();
  const res = await tools.execute({ id: "bg1", name: "bash", arguments: { command: cmd, background: true } }, {} as any);
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 2000, `background: true should return quickly (~200ms), took ${elapsed}ms`);
  assert.equal(res.value?.running, true);
  const job = bashJob(res.value.jobId);
  assert.ok(job && job.waitable === true, "background: true must create a waitable (auto-delivery) job");

  // loopGuard must catch 3 consecutive running bash_poll turns even if tail output changes every time!
  const guard = createToolLoopGuard({ threshold: 5 });
  assert.equal(guard.observe([{ name: "bash_poll", arguments: { job_id: job!.id, wait: 0 } }], [{ value: { running: true, output: "step 1" } }]), null);
  assert.equal(guard.observe([{ name: "bash_poll", arguments: { job_id: job!.id, wait: 5 } }], [{ value: { running: true, output: "step 2" } }]), null);
  const verdict = guard.observe([{ name: "bash_poll", arguments: { job_id: job!.id, wait: 0 } }], [{ value: { running: true, output: "step 3" } }]);
  assert.ok(verdict && verdict.includes("bash_poll"), "loopGuard must catch 3 consecutive running bash_poll turns");
});

// ---------------------------------------------------------------------------
// 6. Yield Point 4 — LLM 429 / Retry-After & 5xx Backoff Yield
// ---------------------------------------------------------------------------

test("parseRetryAfterMs parses seconds, HTTP-date, headers, and message text", () => {
  assert.equal(parseRetryAfterMs({ retryAfterMs: 4200 }), 4200);
  assert.equal(parseRetryAfterMs({ retryAfter: "8" }), 8000);
  assert.equal(parseRetryAfterMs({ headers: new Headers({ "Retry-After": "12" }) }), 12000);
  const now = Date.UTC(2026, 5, 1, 12, 0, 0);
  assert.equal(parseRetryAfterMs({ retryAfter: new Date(now + 15_000).toUTCString() }, now), 15000);
  assert.equal(parseRetryAfterMs(new Error("Rate limit exceeded. Retry-After: 6s")), 6000);
});

test("Yield Point 4 releases Control Slot on 429 Retry-After >= 3s without fault penalty or error noise", { timeout: 12000 }, async (t) => {
  const { engine, store, makeEmployee, start } = await createFixture(t, { globalSlots: 1, perEmployeeSlots: 1 });
  const emp = await makeEmployee("Backoff Bot", "u1");
  const rateLimitedId = (await emp.execute("", { action: "add", kind: "todo", text: "429 task" })).value.id as string;
  const healthyId = (await emp.execute("", { action: "add", kind: "todo", text: "healthy contender" })).value.id as string;

  let firstAttempt = true;
  let rateLimitedSession = "";
  let healthyFinishedBeforeRetry = false;

  engine.providers.chat = withReviewer(async (_m, _s, messages, _d, _sig, _e, sessionId) => {
    const tid = (await store.session(sessionId!)).taskId!;
    if (tid === rateLimitedId) {
      rateLimitedSession ||= sessionId!;
      if (firstAttempt) {
        firstAttempt = false;
        const rt = engine.runStates.get(sessionId!);
        rt?.redactor.add("BACKOFF_SECRET_VALUE");
        throw Object.assign(new ProviderError("Too Many Requests HTTP 429", 429), { retryAfterMs: 3100 });
      }
      if ((await emp.findTask(healthyId))?.status === "done") healthyFinishedBeforeRetry = true;
      assert.equal(
        engine.runStates.get(sessionId!)?.redactor.text("x BACKOFF_SECRET_VALUE y"),
        "x [credential redacted] y",
        "RunRuntimeState must survive 429 backoff yield",
      );
      return finish(tid, messages);
    }
    return finish(tid, messages);
  });

  await start();
  // Healthy contender runs IMMEDIATELY while 429 task is silently parked in deferred backoff!
  await until(async () => (await emp.findTask(healthyId))?.status === "done", "healthy contender must acquire yielded slot immediately");
  const parked = (await emp.findTask(rateLimitedId))!;
  assert.equal(parked.status, "deferred", "429 backoff yield must park in deferred");
  assert.equal(parked.backoffYield, true);
  assert.equal(parked.recovery, undefined, "429 backoff yield must NOT increment faultAttempts or set recovery");
  assert.equal(parked.failures || 0, 0, "429 backoff yield must NOT increment failures");

  // Fast-forward nextCheckAt so the test finishes rapidly without waiting 3.1s!
  await emp.update((s) => { emp.task(s, rateLimitedId).nextCheckAt = Date.now(); });
  await until(async () => (await emp.findTask(rateLimitedId))?.status === "done", "rate-limited task resumes silently and completes");
  assert.equal(healthyFinishedBeforeRetry, true);
  const rows = await store.messages(rateLimitedSession);
  assert.equal(rows.some((m) => m.error), false, "429 backoff yield must append zero error messages");
});

// ---------------------------------------------------------------------------
// 7. Instant Steer Everywhere, Terminal Cleanup, clientInUse, Engine.close(), Hygiene
// ---------------------------------------------------------------------------

test("instant steer wakes parked backgroundWait task immediately while keeping background job alive and injecting active jobId", { timeout: 12000 }, async (t) => {
  const { engine, store, makeEmployee, start } = await createFixture(t, { globalSlots: 1, perEmployeeSlots: 1 });
  const emp = await makeEmployee("Steer Parked Bot", "u1");
  const taskId = (await emp.execute("", { action: "add", kind: "todo", text: "steerable bg task" })).value.id as string;
  const contenderId = (await emp.execute("", { action: "add", kind: "todo", text: "quick contender" })).value.id as string;

  let job: BashJob | undefined;
  let sawActiveBgNotice = false;
  let steeredWoke = false;

  engine.providers.chat = withReviewer(async (_m, _s, messages, _d, _sig, _e, sessionId) => {
    const tid = (await store.session(sessionId!)).taskId!;
    if (tid === taskId) {
      if (!job) {
        job = createBashJob({
          session: sessionId!,
          waitable: true,
          timeoutSecs: 300,
          startedAt: Date.now() - 20_000,
          kill: () => {},
        });
        return { role: "assistant", text: "waiting for long background job" };
      }
      if (messages.some((m) => m.text?.includes("改做B方向"))) {
        steeredWoke = true;
        if (messages.some((m) => m.runtime === "dynamic" && m.text?.includes("[活跃后台作业]") && m.text?.includes(String(job!.id)))) {
          sawActiveBgNotice = true;
        }
        // Background job MUST still be alive when model wakes so model can choose to pivot or kill it!
        assert.equal(job.cancelled, false, "instant steer must NOT kill running background job");
        return finish(tid, messages);
      }
      return { role: "assistant", text: "waiting" };
    }
    return finish(tid, messages);
  });

  await start();
  await until(async () => (await emp.findTask(taskId))?.backgroundWait && (await emp.findTask(contenderId))?.status === "done", "taskId parked in backgroundWait");

  // User sends supplement while taskId is parked in backgroundWait: must wake IMMEDIATELY (<500ms), NOT wait 300s!
  const t0 = Date.now();
  await emp.control({ action: "resume", id: taskId, text: "改做B方向" });
  await until(async () => (await emp.findTask(taskId))?.status === "done", "parked task must wake immediately on steer and complete");
  assert.ok(Date.now() - t0 < 3000, "steer on parked backgroundWait must wake immediately");
  assert.equal(steeredWoke, true);
  assert.equal(sawActiveBgNotice, true, "resumed turn must receive dynamic notice of active running background jobId");
  assert.equal(job!.cancelled, true, "task_complete must clean up still-running background job");
});

test("instant steer interrupts in-memory settleBackground / deliverPendingBash in <100ms without killing job", { timeout: 12000 }, async (t) => {
  const { engine, store, cwd } = await createFixture(t);
  const session = await store.newSession({ cwd, ownerId: "u1", scene: "coding" });
  let jobKilled = false;
  const job = createBashJob({
    session: session.id,
    waitable: true,
    timeoutSecs: 300,
    kill: () => { jobKilled = true; },
  });

  const control = new AbortController();
  const state: { steer: Message[]; wakeBackground?: () => void } = { steer: [] };
  const waitPromise = engine.settleBackground(session, () => {}, engine.runStates.get(session.id)?.redactor || ({ text: (s: string) => s, value: (v: any) => v } as any), control, state, false);

  await until(() => typeof state.wakeBackground === "function", "settleBackground must register wakeBackground");
  const t0 = Date.now();
  state.steer.push({ role: "user", text: "pivot now" });
  state.wakeBackground!();
  const res = await waitPromise;
  const elapsed = Date.now() - t0;

  assert.equal(res, true, "steered settleBackground should return true so loop injects steer");
  assert.ok(elapsed < 100, `steer must interrupt in-memory wait in <100ms, took ${elapsed}ms`);
  assert.equal(jobKilled, false, "steer must NOT kill the background job");
  assert.equal(hasPendingBash(session.id), true);
  completeBashJob(job, { output: "done", exitCode: 0 });
});

test("task_complete terminates detached and waitable bash jobs; clientInUse checks remote jobs; prompt/public-tools hygiene verified", { timeout: 12000 }, async (t) => {
  const { engine, makeEmployee, start } = await createFixture(t, { globalSlots: 1, perEmployeeSlots: 1 });
  const emp = await makeEmployee("Cleanup Bot", "u1");
  const taskId = (await emp.execute("", { action: "add", kind: "todo", text: "cleanup test" })).value.id as string;

  let detachedKilled = false;
  let waitableJob: BashJob | undefined;

  engine.providers.chat = withReviewer(async (_m, _s, messages, _d, _sig, _e, sessionId) => {
    if (!messages.some((m) => m.callId === taskId + "-plan")) {
      createBashJob({
        session: sessionId!,
        waitable: false, // detached!
        timeoutSecs: 300,
        kill: () => { detachedKilled = true; },
      });
      waitableJob = createBashJob({
        session: sessionId!,
        waitable: true,
        timeoutSecs: 300,
        kill: () => {},
      });
      return verified(taskId);
    }
    return completed(taskId);
  });

  await start();
  await until(async () => (await emp.findTask(taskId))?.status === "done", "task must complete");
  assert.equal(detachedKilled, true, "task_complete must kill detached bash jobs");
  assert.equal(waitableJob!.cancelled, true, "task_complete must terminate leftover waitable bash jobs");

  // clientInUse checks hasActiveRemoteJobsForClient even for hybrid cloud sessions!
  const remoteJob = createBashJob({
    session: "hybrid-cloud-session",
    waitable: true,
    timeoutSecs: 120,
    clientId: "hybrid-client-99",
    clientInstance: "inst-99",
    kill: () => {},
  });
  retainRemoteBashExecution(remoteJob);
  assert.equal(await engine.clientInUse("hybrid-client-99"), true, "clientInUse must detect active remote jobs on hybrid sessions");
  completeBashJob(remoteJob, { output: "ok", exitCode: 0 });
  assert.equal(await engine.clientInUse("hybrid-client-99"), false, "clientInUse clears once remote job completes");

  // A retired tool receipt cannot create a dynamic boundary.
  assert.equal(STANDALONE_TOOLS.has("task_reschedule"), true);
  const snapshots = new Map<string, Message[]>();
  const rows: Message[] = [
    { seq: 1, role: "user", text: "polish button" },
    { seq: 2, role: "assistant", calls: [{ id: "u1", name: "ui_polish_agent", arguments: {} }] },
    { seq: 3, role: "tool", callId: "u1", name: "ui_polish_agent", text: "done" },
  ];
  const withDyn = attachDynamic(rows, "POST_UI_DYNAMIC", snapshots);
  assert.equal(withDyn.filter((m) => m.runtime === "dynamic").length, 1, "isolated ui_polish_agent must not duplicate dynamic boundary");
  assert.equal(withDyn.at(-1)?.text, "done", "ui_polish_agent leaves dynamic anchored at the user turn");
  const switchRows: Message[] = [
    ...rows,
    { seq: 4, role: "assistant", calls: [{ id: "s1", name: "switch_scene", arguments: { scene: "coding" } }] },
    { seq: 5, role: "tool", callId: "s1", name: "switch_scene", text: "switched" },
  ];
  const withSwitchDyn = attachDynamic(switchRows, "POST_SWITCH_DYNAMIC", snapshots);
  assert.notEqual(withSwitchDyn.at(-1)?.text, "POST_SWITCH_DYNAMIC", "legacy tool receipt is not a dynamic boundary");
  assert.match(CODING_RULES, /background=true/);
  assert.match(CODING_RULES, /bash_poll\(wait=0\)/);
  assert.match(CODING_RULES, /Windows/);
  assert.ok(BatchYieldCoordinator);
});

// ---------------------------------------------------------------------------
// 8. Additional Edge-Case Coverage (Uncontended Quantum, 5xx Backoff,
//    Remote Adaptive Batch Yield + bash_poll cliff removal, live.ready Resume Race, Engine.close)
// ---------------------------------------------------------------------------

test("Yield Point 1 runs straight through with zero yield overhead when uncontended", { timeout: 12000 }, async (t) => {
  const { engine, store, cwd, makeEmployee, start } = await createFixture(t, { globalSlots: 1, perEmployeeSlots: 1 });
  engine.turnQuantumTurns = 2;
  const emp = await makeEmployee("Solo Quantum Bot", "u1");
  const soloId = (await emp.execute("", { action: "add", kind: "todo", text: "solo multi-turn task" })).value.id as string;
  await writeFile(join(cwd, "solo.txt"), "solo");

  let turns = 0;
  engine.providers.chat = withReviewer(async (_m, _s, messages) => {
    turns++;
    if (turns <= 4) return call(`r${turns}`, "read", { path: join(cwd, "solo.txt") });
    return finish(soloId, messages);
  });

  await start();
  await until(async () => (await emp.findTask(soloId))?.status === "done", "solo task completes");
  const state = await emp.state({ runs: true });
  const runs = state.runs.filter((r) => r.taskId === soloId);
  assert.equal(runs.length, 1, "uncontended task must run straight through in 1 run without yielding");
});

test("Yield Point 4 yields Control Slot silently on 2 consecutive 5xx errors while contended", { timeout: 12000 }, async (t) => {
  const { engine, store, makeEmployee, start } = await createFixture(t, { globalSlots: 1, perEmployeeSlots: 1 });
  const emp = await makeEmployee("5xx Backoff Bot", "u1");
  const flakyId = (await emp.execute("", { action: "add", kind: "todo", text: "flaky 5xx task" })).value.id as string;
  const healthyId = (await emp.execute("", { action: "add", kind: "todo", text: "healthy task" })).value.id as string;

  let flakyCalls = 0;
  let healthyFinishedFirst = false;

  engine.providers.chat = withReviewer(async (_m, _s, messages, _d, _sig, _e, sessionId) => {
    const tid = (await store.session(sessionId!)).taskId!;
    if (tid === flakyId) {
      flakyCalls++;
      if (flakyCalls <= 2) {
        throw new ProviderError("Service Unavailable HTTP 503", 503);
      }
      if ((await emp.findTask(healthyId))?.status === "done") healthyFinishedFirst = true;
      return finish(tid, messages);
    }
    return finish(tid, messages);
  });

  await start();
  await until(async () => (await emp.findTask(healthyId))?.status === "done", "healthy contender runs immediately after 2nd 5xx yields slot");
  const parked = (await emp.findTask(flakyId))!;
  assert.equal(parked.status, "deferred");
  assert.equal(parked.backoffYield, true);
  assert.equal(parked.recovery, undefined);
  assert.equal(parked.failures || 0, 0);

  await emp.update((s) => { emp.task(s, flakyId).nextCheckAt = Date.now(); });
  await until(async () => (await emp.findTask(flakyId))?.status === "done", "flaky task resumes and completes");
  assert.equal(healthyFinishedFirst, true);
});

test("bash_poll(wait: 5) on scheduled task hands off event-driven without 15s cliff, and remote adaptiveYield sends exec_yield_now on sibling settle", { timeout: 12000 }, async (t) => {
  const { engine, store, cwd } = await createFixture(t);
  const session = await store.newSession({ cwd, ownerId: "u1", scene: "coding" });
  const tools = await Tools.create(engine, session, await engine.config(), new AbortController().signal, () => {});
  tools.yieldBackground = true;

  // 1. bash_poll(wait: 5) on running waitable job returns { background } immediately (no wait >= 15 cliff)!
  const job = createBashJob({
    session: session.id,
    waitable: true,
    timeoutSecs: 120,
    kill: () => {},
  });
  const t0 = Date.now();
  const [pollOut] = await engine.batch(
    tools,
    [{ id: "poll-5", name: "bash_poll", arguments: { job_id: job.id, wait: 5 } }],
    {} as any,
    new Set(["bash_poll"]),
  );
  assert.ok(Date.now() - t0 < 500, "scheduled bash_poll(wait=5) must return background handle immediately instead of sleeping 5s");
  assert.ok(pollOut.background, "scheduled bash_poll(wait=5) must hand off an event-driven BackgroundResult");
  completeBashJob(job, { output: "done", exitCode: 0 });

  // 2. Remote client with adaptiveYield=true receives exec_yield_now when fast sibling settles in Engine.batch()!
  const clientId = "33333333-3333-3333-3333-333333333333";
  const instance = "44444444-4444-4444-4444-444444444444";
  const remoteSession = await store.newSession({
    cwd: "/work",
    ownerId: "u1",
    scene: "coding",
    localAgent: true,
    clientId,
    localPlatform: "linux",
  });
  const yieldNowMsgs: any[] = [];
  let slowExecRpcId = "";
  let slowRemoteJobId = "";
  engine.localAgents.connect("u1", {
    clientId,
    name: "AdaptPC",
    instance,
    cwd: "/work",
    platform: "linux",
    backgroundBash: true,
    bashIdempotentPoll: true,
    adaptiveYield: true,
  }, {
    send: (msg: any) => {
      if (msg.op === "exec") {
        if (String(msg.args?.command).includes("fast")) {
          engine.localAgents.result("u1", { instance, id: msg.id, result: { output: "fast-remote", exitCode: 0 } });
        } else {
          slowExecRpcId = msg.id;
          slowRemoteJobId = msg.args?.jobId;
        }
      } else if (msg.op === "exec_yield_now") {
        yieldNowMsgs.push(msg.args);
        engine.localAgents.result("u1", { instance, id: msg.id, result: { ok: true } });
        // Simulate client yielding immediately to background upon receiving exec_yield_now!
        engine.localAgents.result("u1", {
          instance,
          id: slowExecRpcId,
          result: { running: true, jobId: slowRemoteJobId, output: "started" },
        });
      }
    },
    close: () => {},
  });

  const remoteTools = await Tools.create(engine, remoteSession, await engine.config(), new AbortController().signal, () => {});
  const batchStart = Date.now();
  const outs = await engine.batch(
    remoteTools,
    [
      { id: "rb1", name: "bash", arguments: { command: "sleep 60", timeout: 120 } },
      { id: "rb2", name: "bash", arguments: { command: "echo fast", timeout: 60 } },
    ],
    {} as any,
    new Set(["bash"]),
  );
  assert.ok(Date.now() - batchStart < 5000, "remote adaptive yield must settle promptly");
  assert.equal(yieldNowMsgs.length, 1, "must send exec_yield_now to adaptiveYield remote client");
  assert.equal(yieldNowMsgs[0].jobId, slowRemoteJobId);
  assert.equal(yieldNowMsgs[0].graceMs, 1500);
  assert.equal(outs[0].value?.running, true);
  assert.equal(outs[1].error, false);
});

test("control('resume') race when live.ready is already resolved commits result once and calls acknowledge() once", { timeout: 12000 }, async (t) => {
  const { engine, store, makeEmployee, start } = await createFixture(t, { globalSlots: 1, perEmployeeSlots: 1 });
  const emp = await makeEmployee("Resume Race Bot", "u1");
  const taskId = (await emp.execute("", { action: "add", kind: "todo", text: "race bg task" })).value.id as string;
  const contenderId = (await emp.execute("", { action: "add", kind: "todo", text: "contender" })).value.id as string;

  let job: BashJob | undefined;
  let workSession = "";

  engine.providers.chat = withReviewer(async (_m, _s, messages, _d, _sig, _e, sessionId) => {
    const tid = (await store.session(sessionId!)).taskId!;
    if (tid === taskId) {
      workSession ||= sessionId!;
      if (!job) {
        job = createBashJob({
          session: sessionId!,
          waitable: true,
          timeoutSecs: 120,
          startedAt: Date.now() - 20_000,
          kill: () => {},
        });
        return { role: "assistant", text: "waiting" };
      }
      return finish(tid, messages);
    }
    return finish(tid, messages);
  });

  await start();
  await until(
    async () => (await emp.findTask(taskId))?.backgroundWait && (await emp.findTask(contenderId))?.status === "done",
    "taskId parked in backgroundWait",
  );

  // Freeze scheduler drain temporarily so live.ready resolves BEFORE tick() runs, then immediately call control("resume")!
  engine.employee.closed = true;
  completeBashJob(job!, { output: "UNIQUE_RACE_PAYLOAD_42", exitCode: 0 });
  await sleep(30); // Let live.wait.result.then(...) set live.ready while drain is paused.

  await emp.control({ action: "resume", id: taskId, text: "also check output" });
  engine.employee.closed = false;
  await engine.employee.drain();

  await until(async () => (await emp.findTask(taskId))?.status === "done", "task resumes and finishes");
  const msgs = await store.messages(workSession);
  const deliveries = msgs.filter((m) => m.role === "user" && m.text?.includes("UNIQUE_RACE_PAYLOAD_42"));
  assert.equal(deliveries.length, 1, "background result must be committed and delivered EXACTLY once (no loss, no duplicate)");
  assert.equal(hasPendingBash(workSession), false, "acknowledge() must have consumed the delivered bash job");
});

test("Engine.close() waits for both active sessions and in-flight employee.run() commits to settle", { timeout: 12000 }, async (t) => {
  const { engine, store, makeEmployee, start } = await createFixture(t, { globalSlots: 1, perEmployeeSlots: 1 });
  const emp = await makeEmployee("Close Wait Bot", "u1");
  const taskId = (await emp.execute("", { action: "add", kind: "todo", text: "inflight close task" })).value.id as string;

  const entered = deferred<void>();
  engine.providers.chat = withReviewer(async (_m, _s, _msgs, _d, signal) => {
    entered.resolve();
    return await new Promise<Message>((_, rej) => {
      signal.addEventListener("abort", () => {
        setTimeout(() => rej(signal.reason || Error("Aborted")), 80);
      }, { once: true });
    });
  });

  await start();
  await entered.promise;
  assert.equal(engine.employee.busyTotal(), 1);

  await engine.close();
  assert.equal(engine.active.size, 0, "Engine.close() must wait until active sessions settle");
  assert.equal(engine.employee.busyTotal(), 0, "Engine.close() must wait until employee.run() finally finishes and releases busy");
});

test("drain() Phase 2C dispatches promoted quantumYield immediately into remaining idle globalSlots (zero stranding)", { timeout: 12000 }, async (t) => {
  const { engine, store, makeEmployee, start } = await createFixture(t, { globalSlots: 2, perEmployeeSlots: 2 });
  const emp = await makeEmployee("Phase2C Bot", "u1");
  const tA = (await emp.execute("", { action: "add", kind: "todo", text: "deferred quantum A" })).value.id as string;
  const tB = (await emp.execute("", { action: "add", kind: "todo", text: "contender B" })).value.id as string;

  await emp.update((s) => {
    emp.task(s, tA).quantumYield = { at: Date.now(), deferOnce: true };
  });

  const gateA = deferred<void>();
  const gateB = deferred<void>();
  const startedA = deferred<void>();
  const startedB = deferred<void>();

  engine.providers.chat = withReviewer(async (_m, _s, messages, _d, signal, _e, sessionId) => {
    const tid = (await store.session(sessionId!)).taskId!;
    if (tid === tA && !messages.some((m) => m.callId === tid + "-plan")) {
      startedA.resolve();
      await Promise.race([gateA.promise, new Promise<never>((_, rej) => signal.addEventListener("abort", () => rej(signal.reason), { once: true }))]);
    }
    if (tid === tB && !messages.some((m) => m.callId === tid + "-plan")) {
      startedB.resolve();
      await Promise.race([gateB.promise, new Promise<never>((_, rej) => signal.addEventListener("abort", () => rej(signal.reason), { once: true }))]);
    }
    return finish(tid, messages);
  });

  await start();
  // Both tB (Phase 2) AND tA (promoted in Phase 2C) must occupy the 2 global slots immediately without stranding tA!
  await Promise.all([startedB.promise, startedA.promise]);
  assert.equal(emp.busy.size, 2, "promoted quantumYield task must immediately fill idle slot 2");

  gateA.resolve();
  gateB.resolve();
  await until(async () => (await emp.findTask(tA))?.status === "done" && (await emp.findTask(tB))?.status === "done", "both tasks finish");
});

test("remote bash_poll(wait: 0) delegates to pollBash(..., 0) to fetch fresh remote output and detect detach completion", { timeout: 12000 }, async (t) => {
  const { engine, store } = await createFixture(t);
  const clientId = "55555555-5555-5555-5555-555555555555";
  const instance = "66666666-6666-6666-6666-666666666666";
  const session = await store.newSession({
    cwd: "/work",
    ownerId: "u1",
    scene: "coding",
    localAgent: true,
    clientId,
    localPlatform: "linux",
  });
  const pollCalls: Array<{ wait: number; jobId: string }> = [];
  let pollCount = 0;
  engine.localAgents.connect("u1", {
    clientId,
    name: "RemotePollPC",
    instance,
    cwd: "/work",
    platform: "linux",
    backgroundBash: true,
    bashIdempotentPoll: true,
    adaptiveYield: true,
  }, {
    send: (msg: any) => {
      if (msg.op === "exec") {
        engine.localAgents.result("u1", {
          instance,
          id: msg.id,
          result: { running: true, jobId: msg.args.jobId, output: "booting" },
        });
      } else if (msg.op === "exec_poll") {
        pollCalls.push({ wait: msg.args.wait, jobId: msg.args.jobId });
        pollCount++;
        if (pollCount === 1) {
          engine.localAgents.result("u1", {
            instance,
            id: msg.id,
            result: { running: true, output: "fresh remote log line" },
          });
        } else {
          engine.localAgents.result("u1", {
            instance,
            id: msg.id,
            result: { running: false, exitCode: 0, output: "remote detach completed" },
          });
        }
      } else if (msg.op === "exec_ack") {
        engine.localAgents.result("u1", { instance, id: msg.id, result: { ok: true } });
      }
    },
    close: () => {},
  });

  const tools = await Tools.create(engine, session, await engine.config(), new AbortController().signal, () => {});
  const launched = await tools.execute({ id: "d1", name: "bash", arguments: { command: "serve", detach: true } }, {} as any);
  assert.equal(launched.value?.running, true);
  const jobId = launched.value.jobId;

  // Omitted wait defaults to 0 -> must call remote exec_poll with wait=0 and see fresh remote output!
  const peek1 = await tools.execute({ id: "p1", name: "bash_poll", arguments: { job_id: jobId } }, {} as any);
  assert.equal(pollCalls.length, 1);
  assert.equal(pollCalls[0].wait, 0);
  assert.equal(peek1.value?.running, true);
  assert.match(String(peek1.value?.output || ""), /fresh remote log line/);

  // Second peek (wait: 0) must detect remote completion!
  const peek2 = await tools.execute({ id: "p2", name: "bash_poll", arguments: { job_id: jobId, wait: 0 } }, {} as any);
  assert.equal(pollCalls.length, 2);
  assert.equal(pollCalls[1].wait, 0);
  assert.equal(peek2.value?.running, undefined);
  assert.equal(peek2.value?.exitCode, 0);
  assert.match(String(peek2.value?.output || ""), /remote detach completed/);
});

test("control('stop') force-releases workspace locks and releaseSession clears inactive runStates", { timeout: 12000 }, async (t) => {
  const { engine, store, cwd, makeEmployee } = await createFixture(t);
  const emp = await makeEmployee("Stop Lock Bot", "u1");
  const taskId = (await emp.execute("", { action: "add", kind: "todo", text: "locked task" })).value.id as string;
  const session = await store.newSession({ cwd, ownerId: "u1", employeeId: emp.employeeId, taskId, scene: "coding" });
  await emp.update((s) => {
    const task = emp.task(s, taskId);
    task.status = "running";
    task.workSession = session.id;
  });
  assert.equal(await emp.claimWorkspace(session, true, cwd), true);
  assert.equal(engine.employee.writers.size, 1);

  engine.runStates.set(session.id, { sessionId: session.id } as any);
  await emp.control({ action: "stop", id: taskId });
  await until(() => engine.employee.writers.size === 0, "control('stop') must force-release workspace locks");
  assert.equal(engine.runStates.has(session.id), false, "control('stop') must clear retained runStates");

  const otherSession = await store.newSession({ cwd, ownerId: "u1", scene: "lightweight" });
  engine.runStates.set(otherSession.id, { sessionId: otherSession.id } as any);
  await engine.releaseSession(otherSession.id);
  assert.equal(engine.runStates.has(otherSession.id), false, "releaseSession must clear inactive runStates");
});
