import { workerOwner, withReviewer } from "./worker-fixture";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, type Message, type Call } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Tools, type Outcome } from "../server/core/tools";
import { completeBashJob, createBashJob, type BashJob } from "../server/core/bash-jobs";
import { Redactor, sleep } from "../server/core/util";

const until = async (condition: () => unknown, why: string) => {
  for (let i = 0; i < 600; i++) {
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
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function createFixture(t: TestContext, opts?: { globalSlots?: number; perEmployeeSlots?: number }) {
  const cwd = await mkdtemp(join(tmpdir(), "vega-lock-release-"));
  const store = await Store.open(":memory:");
  const engine = await Engine.create(
    store,
    new Catalog(store, new Subscriptions(store, "")),
    new Chrome(store, new ChromeBridge(), ""),
  );
  engine.employee.closed = true;
  await store.put("config", {
    scenes: { lightweight: ["p/light"], coding: ["p/light"], computer: ["p/light"] },
    provider: {
      p: {
        api: "openai-completions",
        baseURL: "https://unused.test",
        models: { light: { limit: { context: 128000, output: 8192 }, vision: true } },
      },
    },
    scheduler: {
      globalSlots: opts?.globalSlots ?? 2,
      perEmployeeSlots: opts?.perEmployeeSlots ?? 2,
    },
  });
  await workerOwner(store);
  const empId = (await engine.employee.create({ name: "Lock Release Worker", cwd }, "owner")).id;
  const employee = await engine.employee.for(empId);
  const add = async (text: string, dir = cwd) =>
    (await employee.execute("", { action: "add", kind: "todo", text, cwd: dir })).value.id as string;
  const task = async (id: string) => (await employee.findTask(id))!;
  const hasLock = (taskId: string) =>
    [...engine.employee.writers.values()].some((w) => w.taskId === taskId);
  const start = async () => {
    engine.employee.closed = false;
    await engine.employee.drain();
  };
  t.after(async () => {
    await engine.close();
    await until(() => !employee.busy.size, "fixture worker should stop");
    await store.close();
    await rm(cwd, { recursive: true, force: true });
  });
  return { engine, store, employee, cwd, add, task, hasLock, start };
}

test("Bug 2: parallel [bash (fast), browser_agent (slow)] releases transient lock immediately when bash finishes", { timeout: 10000 }, async (t) => {
  const { engine, store, employee, cwd, add, hasLock } = await createFixture(t);
  const taskA = await add("task A");
  const taskB = await add("task B");
  await employee.update((s) => {
    employee.task(s, taskA).status = "running";
    employee.task(s, taskB).status = "running";
  });
  const sessionA = await store.newSession({ cwd, employeeId: employee.employeeId, taskId: taskA, scene: "lightweight" });
  const sessionB = await store.newSession({ cwd, employeeId: employee.employeeId, taskId: taskB, scene: "lightweight" });
  const tools = await Tools.create(engine, sessionA, await engine.config(), new AbortController().signal, () => {});

  const browserGate = deferred<void>();
  const browserStarted = deferred<void>();
  let bashFinished = false;
  tools.execute = async (c: Call): Promise<Outcome> => {
    assert.equal(c.name, "bash");
    assert.equal(await employee.claimWorkspace(sessionA, false, cwd), true);
    assert.equal(hasLock(taskA), true);
    bashFinished = true;
    return { value: { output: "mkdir: Permission denied", exitCode: 0 }, text: "ok", error: false };
  };

  const calls: Call[] = [
    { id: "c1", name: "bash", arguments: { _workKind: "general", command: "mkdir -p /root/nope; pwd" } },
    { id: "c2", name: "browser_agent", arguments: { task: "slow browser inspection" } },
  ];
  const offered = new Set(["bash", "browser_agent"]);
  const batchPromise = engine.batch(
    tools,
    calls,
    {} as any,
    offered,
    undefined,
    async () => {
      browserStarted.resolve();
      await browserGate.promise;
      return { value: { status: "completed", result: "done" }, text: "done" };
    },
    employee,
  );

  await browserStarted.promise;
  await until(() => bashFinished && !hasLock(taskA), "transient lock must release immediately after fast bash finishes while browser_agent is still running");

  // Rival task B can immediately claim the same directory while A's browser_agent is still in flight.
  assert.equal(await employee.claimWorkspace(sessionB, false, cwd), true);
  assert.equal(hasLock(taskB), true);
  employee.releaseWorkspace(taskB, true, `turn:${taskB}`);
  assert.equal(hasLock(taskB), false);

  browserGate.resolve();
  const outcomes = await batchPromise;
  assert.equal(outcomes.length, 2);
  assert.equal(outcomes[0].error, false);
  assert.equal(hasLock(taskA), false);
});

test("Bug 2: [bash_1 (fast), bash_2 (slow), browser_agent (very slow)] holds lock until bash_2 finishes, then releases before browser_agent", { timeout: 10000 }, async (t) => {
  const { engine, store, employee, cwd, add, hasLock } = await createFixture(t);
  const taskA = await add("multi-bash task");
  await employee.update((s) => {
    employee.task(s, taskA).status = "running";
  });
  const sessionA = await store.newSession({ cwd, employeeId: employee.employeeId, taskId: taskA, scene: "lightweight" });
  const tools = await Tools.create(engine, sessionA, await engine.config(), new AbortController().signal, () => {});

  const bash1Done = deferred<void>();
  const bash2Started = deferred<void>();
  const bash2Gate = deferred<void>();
  const browserStarted = deferred<void>();
  const browserGate = deferred<void>();

  tools.execute = async (c: Call): Promise<Outcome> => {
    assert.equal(await employee.claimWorkspace(sessionA, false, cwd), true);
    if (c.id === "b1") {
      bash1Done.resolve();
      return { value: { output: "b1", exitCode: 0 }, text: "b1" };
    }
    bash2Started.resolve();
    await bash2Gate.promise;
    return { value: { output: "b2", exitCode: 0 }, text: "b2" };
  };

  const calls: Call[] = [
    { id: "b1", name: "bash", arguments: { command: "echo 1 > a.txt" } },
    { id: "b2", name: "bash", arguments: { command: "echo 2 > b.txt" } },
    { id: "br", name: "browser_agent", arguments: { task: "very slow browser" } },
  ];
  const offered = new Set(["bash", "browser_agent"]);
  const batchPromise = engine.batch(
    tools,
    calls,
    {} as any,
    offered,
    undefined,
    async () => {
      browserStarted.resolve();
      await browserGate.promise;
      return { value: { status: "completed", result: "ok" }, text: "ok" };
    },
    employee,
  );

  await Promise.all([bash1Done.promise, bash2Started.promise, browserStarted.promise]);
  await sleep(30);
  assert.equal(hasLock(taskA), true, "transient lock must stay held while bash_2 is still in flight");

  bash2Gate.resolve();
  await until(() => !hasLock(taskA), "transient lock must release as soon as bash_2 finishes while browser_agent is still running");

  browserGate.resolve();
  const outcomes = await batchPromise;
  assert.equal(outcomes.length, 3);
  assert.equal(hasLock(taskA), false);
});

test("Bug 2: [bash (backgrounds job), browser_agent] keeps transient lock while background bash runs", { timeout: 10000 }, async (t) => {
  const { engine, store, employee, cwd, add, hasLock } = await createFixture(t);
  const taskA = await add("bg bash + browser");
  await employee.update((s) => {
    employee.task(s, taskA).status = "running";
  });
  const sessionA = await store.newSession({ cwd, employeeId: employee.employeeId, taskId: taskA, scene: "lightweight" });
  const tools = await Tools.create(engine, sessionA, await engine.config(), new AbortController().signal, () => {});

  const exited = deferred<void>();
  let job: BashJob | undefined;
  t.after(() => {
    exited.resolve();
    if (job) completeBashJob(job);
  });

  const browserGate = deferred<void>();
  const browserStarted = deferred<void>();
  const bashReturned = deferred<void>();

  tools.execute = async (): Promise<Outcome> => {
    assert.equal(await employee.claimWorkspace(sessionA, false, cwd), true);
    job = createBashJob({
      session: sessionA.id,
      timeoutSecs: 120,
      waitable: true,
      exited: exited.promise,
      kill() {
        exited.resolve();
      },
    });
    bashReturned.resolve();
    return { value: { running: true, jobId: job.id, message: "backgrounded" }, text: "backgrounded" };
  };

  const calls: Call[] = [
    { id: "b1", name: "bash", arguments: { command: "curl -o a.png https://example.test" } },
    { id: "br", name: "browser_agent", arguments: { task: "slow browser" } },
  ];
  const offered = new Set(["bash", "browser_agent"]);
  const batchPromise = engine.batch(
    tools,
    calls,
    {} as any,
    offered,
    undefined,
    async () => {
      browserStarted.resolve();
      await browserGate.promise;
      return { value: { status: "completed", result: "ok" }, text: "ok" };
    },
    employee,
  );

  await Promise.all([bashReturned.promise, browserStarted.promise]);
  await sleep(30);
  assert.equal(hasLock(taskA), true, "transient lock must NOT release while background bash job is still running");

  browserGate.resolve();
  await batchPromise;
  assert.equal(hasLock(taskA), true, "transient lock must STILL be held after batch ends because background bash is running");

  completeBashJob(job!, { exitCode: 0, output: "done" });
  exited.resolve();
  await sleep(20);
  employee.releaseWorkspace(taskA, true, `turn:${taskA}`);
  assert.equal(hasLock(taskA), false);
});

test("Bug 2: [write (hold=true), browser_agent] preserves persistent lock, and [bash (transient)] preserves sibling phase/agent holder", { timeout: 10000 }, async (t) => {
  const { engine, store, employee, cwd, add, hasLock } = await createFixture(t);
  const taskA = await add("persistent write + browser");
  await employee.update((s) => {
    employee.task(s, taskA).status = "running";
  });
  const sessionA = await store.newSession({ cwd, employeeId: employee.employeeId, taskId: taskA, scene: "lightweight" });
  const phaseSession = await store.newSession({
    cwd,
    employeeId: employee.employeeId,
    taskId: taskA,
    scene: "lightweight",
    phaseRole: "code_agent",
    phaseParent: sessionA.id,
  });
  const tools = await Tools.create(engine, sessionA, await engine.config(), new AbortController().signal, () => {});

  // 1) Persistent write lock (hold=true) must NOT be released by transientOnly early release.
  const browserGate1 = deferred<void>();
  const browserStarted1 = deferred<void>();
  const writeDone = deferred<void>();
  tools.execute = async (): Promise<Outcome> => {
    assert.equal(await employee.claimWorkspace(sessionA, true, cwd), true);
    writeDone.resolve();
    return { value: { ok: true }, text: "written" };
  };
  const batch1 = engine.batch(
    tools,
    [
      { id: "w1", name: "write", arguments: { path: join(cwd, "a.txt"), content: "hi" } },
      { id: "br1", name: "browser_agent", arguments: { task: "slow" } },
    ],
    {} as any,
    new Set(["write", "browser_agent"]),
    undefined,
    async () => {
      browserStarted1.resolve();
      await browserGate1.promise;
      return { value: { status: "completed", result: "ok" }, text: "ok" };
    },
    employee,
  );
  await Promise.all([writeDone.promise, browserStarted1.promise]);
  await sleep(30);
  assert.equal(hasLock(taskA), true, "persistent write (hold=true) lock must remain held");
  browserGate1.resolve();
  await batch1;
  assert.equal(hasLock(taskA), true, "persistent write lock must remain held until turn end");
  employee.releaseWorkspace(taskA, false, undefined, true);
  assert.equal(hasLock(taskA), false);

  // 2) Main turn transient release must use holderToken `turn:${taskId}` so concurrent phase transient holder stays intact.
  const dirB = await mkdtemp(join(tmpdir(), "vega-lock-phase-"));
  t.after(() => rm(dirB, { recursive: true, force: true }));
  assert.equal(await employee.claimWorkspace(phaseSession, false, dirB), true);
  const browserGate2 = deferred<void>();
  const browserStarted2 = deferred<void>();
  const bashDone = deferred<void>();
  tools.execute = async (): Promise<Outcome> => {
    assert.equal(await employee.claimWorkspace(sessionA, false, cwd), true);
    bashDone.resolve();
    return { value: { ok: true }, text: "ok" };
  };
  const batch2 = engine.batch(
    tools,
    [
      { id: "b1", name: "bash", arguments: { command: "touch x" } },
      { id: "br2", name: "browser_agent", arguments: { task: "slow" } },
    ],
    {} as any,
    new Set(["bash", "browser_agent"]),
    undefined,
    async () => {
      browserStarted2.resolve();
      await browserGate2.promise;
      return { value: { status: "completed", result: "ok" }, text: "ok" };
    },
    employee,
  );
  await Promise.all([bashDone.promise, browserStarted2.promise]);
  await until(
    () => ![...engine.employee.writers.keys()].some((k) => k.toLowerCase().endsWith(cwd.toLowerCase())),
    "main turn's own transient lock on cwd must release immediately",
  );
  assert.equal(
    [...engine.employee.writers.keys()].some((k) => k.toLowerCase().endsWith(dirB.toLowerCase())),
    true,
    "concurrent phase holder's transient lock on dirB must NOT be evicted by main turn release",
  );
  browserGate2.resolve();
  await batch2;
  employee.releaseWorkspace(taskA, false, `phase:${phaseSession.id}`);
  assert.equal(hasLock(taskA), false);
});

test("Bug 2: queued/blocked or throwing bash safely releases only own transient locks without disturbing rival lock or workspaceWait", { timeout: 10000 }, async (t) => {
  const { engine, store, employee, cwd, add, task, hasLock } = await createFixture(t);
  const holder = await add("holder");
  const waiter = await add("waiter");
  await employee.update((s) => {
    employee.task(s, holder).status = "running";
    employee.task(s, waiter).status = "running";
  });
  const holderSession = await store.newSession({ cwd, employeeId: employee.employeeId, taskId: holder, scene: "coding" });
  const waiterSession = await store.newSession({ cwd, employeeId: employee.employeeId, taskId: waiter, scene: "lightweight" });
  assert.equal(await employee.claimWorkspace(holderSession, true, cwd), true);

  const tools = await Tools.create(engine, waiterSession, await engine.config(), new AbortController().signal, () => {});
  const browserGate = deferred<void>();
  const browserStarted = deferred<void>();
  const bashBlocked = deferred<void>();

  tools.execute = async (): Promise<Outcome> => {
    const claimed = await employee.claimWorkspace(waiterSession, false, cwd, { waitMs: 0 });
    assert.equal(claimed, false);
    bashBlocked.resolve();
    return { value: { status: "paused_for_lock" }, error: true, stop: true };
  };

  const batchPromise = engine.batch(
    tools,
    [
      { id: "b1", name: "bash", arguments: { command: "touch blocked.txt" } },
      { id: "br1", name: "browser_agent", arguments: { task: "slow" } },
    ],
    {} as any,
    new Set(["bash", "browser_agent"]),
    undefined,
    async () => {
      browserStarted.resolve();
      await browserGate.promise;
      return { value: { status: "completed", result: "ok" }, text: "ok" };
    },
    employee,
  );

  await Promise.all([bashBlocked.promise, browserStarted.promise]);
  await sleep(30);
  assert.equal(hasLock(holder), true, "rival holder's lock MUST remain untouched");
  assert.ok((await task(waiter)).workspaceWait, "waiter's workspaceWait MUST remain intact");

  browserGate.resolve();
  await batchPromise;
  assert.equal(hasLock(holder), true);
  assert.ok((await task(waiter)).workspaceWait);

  // Also verify throwing bash still releases its own transient lock before slow sibling finishes.
  employee.releaseWorkspace(holder, false, undefined, true);
  await employee.update((s) => {
    const w = employee.task(s, waiter);
    w.status = "running";
    delete w.workspaceWait;
  });
  const throwDone = deferred<void>();
  const siblingGate = deferred<void>();
  const siblingStarted = deferred<void>();
  tools.execute = async (): Promise<Outcome> => {
    assert.equal(await employee.claimWorkspace(waiterSession, false, cwd), true);
    throwDone.resolve();
    throw new Error("simulated bash crash");
  };
  const crashBatch = engine.batch(
    tools,
    [
      { id: "b2", name: "bash", arguments: { command: "touch crash.txt" } },
      { id: "br2", name: "browser_agent", arguments: { task: "slow" } },
    ],
    {} as any,
    new Set(["bash", "browser_agent"]),
    undefined,
    async () => {
      siblingStarted.resolve();
      await siblingGate.promise;
      return { value: { status: "completed", result: "ok" }, text: "ok" };
    },
    employee,
  );
  await Promise.all([throwDone.promise, siblingStarted.promise]);
  await until(() => !hasLock(waiter), "throwing bash must still release its transient lock early");
  siblingGate.resolve();
  const crashOut = await crashBatch;
  assert.equal(crashOut[0].error, true);
});

test("Bug 1 (Collision #8 E2E): in-turn waitForBackground completion releases transient bash lock even when subsequent calls are non-bash read tools", { timeout: 12000 }, async (t) => {
  const { engine, store, employee, cwd, add, task, hasLock, start } = await createFixture(t, {
    globalSlots: 2,
    perEmployeeSlots: 2,
  });
  const sampleFile = join(cwd, "note.txt");
  await writeFile(sampleFile, "hello", "utf8");

  const taskA = await add("Session B analogue: bg bash -> bash_poll -> read loop");
  const taskB = await add("Session A analogue: blocked writer");

  const exited = deferred<void>();
  const bgReadyToPoll = deferred<void>();
  const readHoldGate = deferred<void>();
  const aEnteredReadLoop = deferred<void>();
  let job: BashJob | undefined;
  t.after(() => {
    exited.resolve();
    readHoldGate.resolve();
    if (job) completeBashJob(job);
  });

  // Intercept Tools.execute for our synthetic background bash on taskA, while letting read/write/bash_poll execute normally.
  const origExec = Tools.prototype.execute;
  t.mock.method(Tools.prototype, "execute", async function (this: Tools, c: Call, model: any): Promise<Outcome> {
    if (this.session.taskId === taskA && c.name === "bash") {
      const emp = await this.engine.employeeFor(this.session);
      const claimed = await emp.claimWorkspace(this.session, false, cwd);
      assert.equal(claimed, true);
      job = createBashJob({
        session: this.session.id,
        timeoutSecs: 120,
        waitable: true,
        exited: exited.promise,
        kill() {
          exited.resolve();
        },
      });
      bgReadyToPoll.resolve();
      return { value: { running: true, jobId: job.id, message: "moved to background" }, text: "moved to background" };
    }
    return origExec.call(this, c, model);
  });

  let aTurns = 0;
  engine.providers.chat = withReviewer(async (_m, _s, messages, _d, _sig, _e, sessionId) => {
    const tid = (await store.session(sessionId!)).taskId!;
    if (tid === taskA) {
      aTurns++;
      if (aTurns === 1) return call("a-bash", "bash", { _workKind: "general", command: "echo bg > out.txt" });
      if (aTurns === 2) return call("a-poll", "bash_poll", { job_id: job!.id, wait: 25 });
      if (aTurns === 3) {
        // After waitForBackground delivered job result in-turn, model calls non-bash `read` (just like B[42]).
        return call("a-read-1", "read", { path: sampleFile });
      }
      if (aTurns === 4) {
        // Keep taskA's turn alive indefinitely while verifying taskB unblocks & completes!
        aEnteredReadLoop.resolve();
        await readHoldGate.promise;
        return verified(tid);
      }
      return finish(tid, messages);
    }
    if (tid === taskB) {
      // Wait until taskA has claimed the transient lock before attempting a write so taskB deterministically hits workspaceWait.
      await bgReadyToPoll.promise;
      if (!messages.some((m) => m.name === "write" && !m.error)) {
        return call("b-write", "write", { path: join(cwd, "b.txt"), content: "from B" });
      }
      if (!messages.some(m => m.callId === "b-check")) return call("b-check", "read", { path: join(cwd, "b.txt") });
      return finish(tid, messages);
    }
    return finish(tid, messages);
  });

  await start();
  await until(
    async () => (await task(taskB)).workspaceWait && hasLock(taskA),
    "taskB must queue on workspaceWait while taskA holds transient lock for background bash",
  );

  // Wait until taskA has invoked bash_poll and entered in-turn waitForBackground.
  await until(async () => {
    const rows = await store.messages((await task(taskA)).workSession!);
    return rows.some((m) => m.role === "tool" && m.name === "bash_poll");
  }, "taskA must enter waitForBackground via bash_poll");

  // Complete background bash job while taskA stays in the SAME turn (never yielding or calling another bash).
  completeBashJob(job!, { output: "download complete", exitCode: 0 });
  exited.resolve();

  await aEnteredReadLoop.promise;
  // Critical regression assertion: taskA's turn is STILL running (blocked in readHoldGate after a `read` tool),
  // yet its transient workspace lock MUST already be released so taskB unblocks and finishes completely!
  assert.equal(hasLock(taskA), false, "taskA's transient lock must be released right after waitForBackground settles");
  await until(
    async () => (await task(taskB)).status === "done",
    "taskB must resume and finish while taskA's turn is still running non-bash turns",
  );
  assert.equal((await task(taskA)).status, "running", "taskA should still be in its original running turn");

  readHoldGate.resolve();
  await until(async () => (await task(taskA)).status === "done" && !employee.busy.size, "taskA finishes cleanly");
  assert.equal(hasLock(taskA), false);
});

test("Bug 1: partial settle with 2 background bash jobs keeps transient lock until the LAST job finishes", { timeout: 10000 }, async (t) => {
  const { engine, store, employee, cwd, add, hasLock } = await createFixture(t);
  const taskA = await add("two bg jobs");
  await employee.update((s) => {
    employee.task(s, taskA).status = "running";
  });
  const sessionA = await store.newSession({ cwd, employeeId: employee.employeeId, taskId: taskA, scene: "lightweight" });
  assert.equal(await employee.claimWorkspace(sessionA, false, cwd), true);

  const exited1 = deferred<void>();
  const exited2 = deferred<void>();
  const job1 = createBashJob({
    session: sessionA.id,
    timeoutSecs: 120,
    waitable: true,
    exited: exited1.promise,
    kill() {
      exited1.resolve();
    },
  });
  const job2 = createBashJob({
    session: sessionA.id,
    timeoutSecs: 120,
    waitable: true,
    exited: exited2.promise,
    kill() {
      exited2.resolve();
    },
  });
  t.after(() => {
    exited1.resolve();
    exited2.resolve();
    completeBashJob(job1);
    completeBashJob(job2);
  });

  const control = new AbortController();
  const state = { steer: [] as Message[] };
  const redact = new Redactor();

  // Settle job1 while job2 is STILL running.
  const firstSettle = engine.settleBackground(sessionA, () => {}, redact, control, state, true);
  completeBashJob(job1, { output: "job1 done", exitCode: 0 });
  exited1.resolve();
  assert.equal(await firstSettle, true);
  assert.equal(hasLock(taskA), true, "transient lock MUST remain held while job2 is still running");

  // Now complete job2 and settle again.
  const secondSettle = engine.settleBackground(sessionA, () => {}, redact, control, state, true);
  completeBashJob(job2, { output: "job2 done", exitCode: 0 });
  exited2.resolve();
  assert.equal(await secondSettle, true);
  assert.equal(hasLock(taskA), false, "transient lock MUST release immediately once the last background bash finishes");
});

test("Bug 1: settleBackground fast-path and non-scheduled path release transient locks while preserving persistent coding locks", { timeout: 10000 }, async (t) => {
  const { engine, store, employee, cwd, add, hasLock } = await createFixture(t);
  const taskA = await add("fast-path & coding preservation");
  await employee.update((s) => {
    employee.task(s, taskA).status = "running";
  });
  const sessionA = await store.newSession({ cwd, employeeId: employee.employeeId, taskId: taskA, scene: "lightweight" });
  const control = new AbortController();
  const state = { steer: [] as Message[] };
  const redact = new Redactor();

  // 1) Fast-path (job already completed before settleBackground is called): transient lock releases immediately.
  assert.equal(await employee.claimWorkspace(sessionA, false, cwd), true);
  const ex1 = deferred<void>();
  const j1 = createBashJob({ session: sessionA.id, timeoutSecs: 60, waitable: true, exited: ex1.promise, kill() { ex1.resolve(); } });
  completeBashJob(j1, { output: "already done", exitCode: 0 });
  ex1.resolve();
  await Promise.resolve();
  assert.equal(await engine.settleBackground(sessionA, () => {}, redact, control, state, true), true);
  assert.equal(hasLock(taskA), false, "fast-path settleBackground must release transient lock");

  // 2) Non-scheduled path (e.g., direct / non-scheduled session): transient lock releases on completion.
  const directSession = await store.newSession({
    cwd,
    employeeId: employee.employeeId,
    taskId: taskA,
    scene: "lightweight",
  });
  assert.equal(await employee.claimWorkspace(directSession, false, cwd), true);
  const ex2 = deferred<void>();
  const j2 = createBashJob({ session: directSession.id, timeoutSecs: 60, waitable: true, exited: ex2.promise, kill() { ex2.resolve(); } });
  const nonSched = engine.settleBackground(directSession, () => {}, redact, control, state, false);
  await sleep(20);
  assert.equal(hasLock(taskA), true);
  completeBashJob(j2, { output: "direct bg done", exitCode: 0 });
  ex2.resolve();
  assert.equal(await nonSched, true);
  assert.equal(hasLock(taskA), false, "non-scheduled settleBackground must release transient lock");

  // 3) Persistent coding/write lock (hold=true) MUST be preserved by settleBackground.
  const codingSession = await store.newSession({ cwd, employeeId: employee.employeeId, taskId: taskA, scene: "coding" });
  assert.equal(await employee.claimWorkspace(codingSession, true, cwd), true);
  const ex3 = deferred<void>();
  const j3 = createBashJob({ session: codingSession.id, timeoutSecs: 60, waitable: true, exited: ex3.promise, kill() { ex3.resolve(); } });
  completeBashJob(j3, { output: "coding bg done", exitCode: 0 });
  ex3.resolve();
  await Promise.resolve();
  assert.equal(await engine.settleBackground(codingSession, () => {}, redact, control, state, true), true);
  assert.equal(hasLock(taskA), true, "persistent (hold=true) coding lock must NOT be released by settleBackground");
  employee.releaseWorkspace(taskA, false, undefined, true);
  assert.equal(hasLock(taskA), false);
});

test("Bug 1: background bash exiting mid-turn during non-workspace read batch releases transient lock after that batch", { timeout: 12000 }, async (t) => {
  const { engine, store, employee, cwd, add, task, hasLock, start } = await createFixture(t, {
    globalSlots: 2,
    perEmployeeSlots: 2,
  });
  const sampleFile = join(cwd, "status.txt");
  await writeFile(sampleFile, "ok", "utf8");

  const taskA = await add("bg bash then read without bash_poll");
  const exited = deferred<void>();
  const read1Entered = deferred<void>();
  const read2Hold = deferred<void>();
  const read2Reached = deferred<void>();
  let job: BashJob | undefined;
  t.after(() => {
    exited.resolve();
    read2Hold.resolve();
    if (job) completeBashJob(job);
  });

  const origExec = Tools.prototype.execute;
  t.mock.method(Tools.prototype, "execute", async function (this: Tools, c: Call, model: any): Promise<Outcome> {
    if (this.session.taskId === taskA && c.name === "bash") {
      const emp = await this.engine.employeeFor(this.session);
      assert.equal(await emp.claimWorkspace(this.session, false, cwd), true);
      job = createBashJob({
        session: this.session.id,
        timeoutSecs: 120,
        waitable: true,
        exited: exited.promise,
        kill() {
          exited.resolve();
        },
      });
      return { value: { running: true, jobId: job.id, message: "bg" }, text: "bg" };
    }
    if (this.session.taskId === taskA && c.name === "read" && c.id === "a-read-1") {
      // Simulate the background job finishing while the non-workspace `read` tool runs.
      read1Entered.resolve();
      completeBashJob(job!, { output: "bg finished mid-read", exitCode: 0 });
      exited.resolve();
      await Promise.resolve();
    }
    return origExec.call(this, c, model);
  });

  let turn = 0;
  engine.providers.chat = withReviewer(async (_m, _s, messages) => {
    turn++;
    if (turn === 1) return call("a-bash", "bash", { _workKind: "general", command: "echo bg > a.txt" });
    if (turn === 2) return call("a-read-1", "read", { path: sampleFile });
    if (turn === 3) {
      read2Reached.resolve();
      await read2Hold.promise;
      return verified(taskA);
    }
    return finish(taskA, messages);
  });

  await start();
  await read1Entered.promise;
  await read2Reached.promise;
  assert.equal(
    hasLock(taskA),
    false,
    "transient lock must be released as soon as the post-completion non-workspace batch settles",
  );

  read2Hold.resolve();
  await until(async () => (await task(taskA)).status === "done" && !employee.busy.size, "taskA completes cleanly");
});

test("Bug 2 (Collision #6 E2E): full scheduled engine.run unblocks rival task while slow sibling tool is still running in the same batch", { timeout: 12000 }, async (t) => {
  const { engine, store, employee, cwd, add, task, hasLock, start } = await createFixture(t, {
    globalSlots: 2,
    perEmployeeSlots: 2,
  });
  const sampleFile = join(cwd, "sibling.txt");
  await writeFile(sampleFile, "data", "utf8");

  const taskA = await add("Collision #6 holder: fast bash + slow sibling");
  const taskB = await add("Collision #6 rival: writer");

  const bashAcquired = deferred<void>();
  const allowBashFinish = deferred<void>();
  const slowSiblingStarted = deferred<void>();
  const releaseSlowSibling = deferred<void>();
  t.after(() => {
    allowBashFinish.resolve();
    releaseSlowSibling.resolve();
  });

  const origExec = Tools.prototype.execute;
  t.mock.method(Tools.prototype, "execute", async function (this: Tools, c: Call, model: any): Promise<Outcome> {
    if (this.session.taskId === taskA && c.name === "bash") {
      const emp = await this.engine.employeeFor(this.session);
      assert.equal(await emp.claimWorkspace(this.session, false, cwd), true);
      bashAcquired.resolve();
      await allowBashFinish.promise;
      return { value: { output: "mkdir: Permission denied", exitCode: 0 }, text: "ok", error: false };
    }
    if (this.session.taskId === taskA && c.name === "read") {
      slowSiblingStarted.resolve();
      await releaseSlowSibling.promise;
      return origExec.call(this, c, model);
    }
    return origExec.call(this, c, model);
  });

  engine.providers.chat = withReviewer(async (_m, _s, messages, _d, _sig, _e, sessionId) => {
    const tid = (await store.session(sessionId!)).taskId!;
    if (tid === taskA) {
      if (!messages.some((m) => m.name === "bash")) {
        return {
          role: "assistant",
          calls: [
            { id: "a-bash", name: "bash", arguments: { _workKind: "general", command: "mkdir -p /root/nope; pwd" } },
            { id: "a-read", name: "read", arguments: { path: sampleFile } },
          ],
        };
      }
      return finish(tid, messages);
    }
    if (tid === taskB) {
      await bashAcquired.promise;
      if (!messages.some((m) => m.name === "write" && !m.error)) {
        return call("b-write", "write", { path: join(cwd, "rival.txt"), content: "ok" });
      }
      if (!messages.some(m => m.callId === "b-check")) return call("b-check", "read", { path: join(cwd, "rival.txt") });
      return finish(tid, messages);
    }
    return finish(tid, messages);
  });

  await start();
  await Promise.all([bashAcquired.promise, slowSiblingStarted.promise]);
  // While A's bash is in-flight, B must queue on workspaceWait.
  await until(async () => Boolean((await task(taskB)).workspaceWait), "taskB must queue while A's bash is running");
  assert.equal(hasLock(taskA), true);

  // Let A's bash finish while A's slow sibling `read` remains blocked in the same batch!
  allowBashFinish.resolve();
  await until(
    async () => !hasLock(taskA) && (await task(taskB)).status === "done",
    "taskA must release transient lock and taskB must complete while taskA's sibling tool is still running",
  );
  assert.equal((await task(taskA)).status, "running", "taskA's batch must still be waiting on its slow sibling");

  releaseSlowSibling.resolve();
  await until(async () => (await task(taskA)).status === "done" && !employee.busy.size, "taskA finishes cleanly");
});

test("Bug 1 & 2 fallback paths: 6-arg engine.batch() without worker arg and deliverPendingBash release transient lock via employeeFor", { timeout: 10000 }, async (t) => {
  const { engine, store, employee, cwd, add, hasLock } = await createFixture(t);
  const taskA = await add("direct API callers");
  await employee.update((s) => {
    employee.task(s, taskA).status = "running";
  });
  const sessionA = await store.newSession({ cwd, employeeId: employee.employeeId, taskId: taskA, scene: "lightweight" });
  const tools = await Tools.create(engine, sessionA, await engine.config(), new AbortController().signal, () => {});

  // 1) Direct 6-arg engine.batch() (without optional worker arg) releases transient lock before slow sibling finishes.
  const slowStarted = deferred<void>();
  const slowGate = deferred<void>();
  const bashDone = deferred<void>();
  tools.execute = async (c: Call): Promise<Outcome> => {
    if (c.name === "bash") {
      assert.equal(await employee.claimWorkspace(sessionA, false, cwd), true);
      bashDone.resolve();
      return { value: { ok: true }, text: "ok" };
    }
    slowStarted.resolve();
    await slowGate.promise;
    return { value: { ok: true }, text: "read ok" };
  };
  const p = engine.batch(
    tools,
    [
      { id: "b1", name: "bash", arguments: { command: "touch f" } },
      { id: "r1", name: "read", arguments: { path: join(cwd, "f") } },
    ],
    {} as any,
    new Set(["bash", "read"]),
  );
  await Promise.all([bashDone.promise, slowStarted.promise]);
  await until(() => !hasLock(taskA), "6-arg engine.batch must release transient lock via employeeFor before slow sibling finishes");
  slowGate.resolve();
  await p;

  // 2) deliverPendingBash releases transient lock once the background bash finishes.
  assert.equal(await employee.claimWorkspace(sessionA, false, cwd), true);
  const exited = deferred<void>();
  const job = createBashJob({ session: sessionA.id, timeoutSecs: 60, waitable: true, exited: exited.promise, kill() { exited.resolve(); } });
  const deliverP = engine.deliverPendingBash(sessionA, () => {}, new Redactor(), new AbortController(), { steer: [] });
  await sleep(20);
  assert.equal(hasLock(taskA), true);
  completeBashJob(job, { output: "delivered", exitCode: 0 });
  exited.resolve();
  assert.equal(await deliverP, true);
  assert.equal(hasLock(taskA), false, "deliverPendingBash must release transient lock once idle");
});

