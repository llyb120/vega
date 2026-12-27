import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../server/core/store";
import { Vault } from "../server/core/vault";
import { Employee } from "../server/core/employee";
import { planIntake, type WorkEvent } from "../server/core/work-intake";
import { raceBackgroundResults } from "../server/core/background-result";

async function fixture(t: TestContext, globalSlots = 1) {
  const store = await Store.open(":memory:");
  const errors: string[] = [];
  const employee = new Employee(store, new Vault(store), {
    run: async () => {},
    cancel: () => {},
    isRunning: () => false,
    emit: (type, data) => { if (type === "employee_error") errors.push(data.message); },
    config: () => ({ scenes: { lightweight: ["fixture/model"] }, scheduler: { globalSlots, perEmployeeSlots: 1 } }),
  });
  const wakes: number[] = [];
  employee.wake = at => { wakes.push(at); };
  const started: string[] = [];
  employee.run = async job => { started.push(job.id); };
  const add = async (text: string) => (await employee.execute("", { action: "add", kind: "todo", text })).value.id as string;
  t.after(async () => {
    employee.busy.clear();
    employee.close();
    await store.close();
  });
  return { store, employee, add, errors, wakes, started };
}

test("a single slot rotates through all long tasks before a second slice", async t => {
  const { employee, add, started } = await fixture(t);
  const ids = [await add("A"), await add("B"), await add("C")];
  const now = Date.now();
  for (let i = 0; i < 6; i++) {
    await employee.drain();
    assert.equal(employee.busy.size, 1);
    const current = started[i];
    await employee.updateTask(current, task => {
      task.status = "queued";
      task.quantumYield = { at: now + i, deferOnce: true };
    });
    employee.busy.delete(current);
  }
  assert.deepEqual(started, [...ids, ...ids]);
});

for (const sharedOwner of [false, true]) test(`rotation survives a changing runnable set (${sharedOwner ? "one owner" : "three owners"})`, async t => {
  const { employee, started } = await fixture(t);
  const workers: Employee[] = [];
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) {
    const profile = await employee.create({ name: "worker" + i }, sharedOwner ? "owner" : "owner" + i);
    const member = await employee.for(profile.id);
    member.run = employee.run;
    workers.push(member);
    ids.push((await member.execute("", { action: "add", kind: "todo", text: "long" + i })).value.id);
  }
  for (let i = 0; i < 6; i++) {
    await employee.drain();
    const current = started[i];
    const worker = workers[ids.indexOf(current)];
    await worker.updateTask(current, task => {
      task.status = "queued";
      task.quantumYield = { at: Date.now(), deferOnce: true };
    });
    worker.busy.delete(current);
  }
  assert.deepEqual(started, [...ids, ...ids]);
});

test("a due schedule gets a turn after the existing foreground tasks yield", async t => {
  const { employee, started, add } = await fixture(t);
  const ids = [await add("long A"), await add("long B")];
  const template = await employee.acceptUserSchedule("每隔 10 分钟检查构建", Date.now() - 601_000);
  for (const id of ids) {
    await employee.drain();
    assert.ok(employee.busy.has(id));
    await employee.updateTask(id, task => {
      task.status = "queued";
      task.quantumYield = { at: Date.now(), deferOnce: true };
    });
    employee.busy.delete(id);
  }
  await employee.drain();
  assert.ok(template?.taskId);
  assert.equal((await employee.findTask(started[2]))?.scheduleTemplateId, template.taskId);
});

test("new arrivals cannot keep overtaking an aging continuation and overdue schedule", async t => {
  const { employee, started, add } = await fixture(t);
  const now = Date.now();
  const long = await add("long");
  await employee.updateTask(long, task => { task.quantumYield = { at: now - 60_000, deferOnce: false }; });
  const template = await employee.acceptUserSchedule("每隔 10 分钟检查构建", now - 650_000);
  assert.ok(template?.taskId);
  await add("new foreground A");
  await employee.drain();
  assert.equal(started[0], long);
  await employee.updateTask(long, task => { task.status = "done"; });
  employee.busy.delete(long);
  await add("new foreground B");
  await employee.drain();
  assert.equal((await employee.findTask(started[1]))?.scheduleTemplateId, template.taskId);
});

test("a full local queue cannot make unrelated workers yield, even when all slots are full", async t => {
  const { employee, add } = await fixture(t, 2);
  const member = await employee.for((await employee.create({ name: "other" }, "owner")).id);
  const a = await add("busy");
  await add("local backlog");
  employee.busy.set(a, { session: "", computer: false });
  member.busy.set("active", { session: "", computer: false });
  await employee.drain();
  assert.equal(employee.hasSlotContentionFor(employee.employeeId), true);
  assert.equal(employee.hasSlotContentionFor(member.employeeId), false);
});

test("a failed probe reports the error and arms a retry without another external event", async t => {
  const { store, employee, add, errors, wakes, started } = await fixture(t);
  const id = await add("retry");
  const read = store.employeeTickTasks.bind(store);
  t.mock.method(store, "employeeTickTasks", async () => { throw Error("probe failed"); }, { times: 1 });
  wakes.length = 0;
  await employee.drain();
  assert.deepEqual(started, []);
  assert.deepEqual(errors, ["probe failed"]);
  assert.ok(wakes.some(at => at > Date.now() && at <= Date.now() + 5000));
  assert.equal((await read(employee.employeeId)).length, 1);
  await employee.drain();
  assert.deepEqual(started, [id]);
});

test("ordinary claims and quantum promotion do not scan or rewrite history", async t => {
  const { store, employee, add, started } = await fixture(t);
  const a = await add("yielded"), b = await add("new");
  await employee.updateTask(a, task => { task.quantumYield = { at: Date.now(), deferOnce: true }; });
  await store.putEmployeeTask("default", "old", false, 1, JSON.stringify({ id: "old", status: "done" }));
  await store.insertEmployeeRun("default", "old", JSON.stringify({ taskId: "old", status: "done" }));
  const tasks = t.mock.method(store, "employeeTasks");
  const runs = t.mock.method(store, "employeeRuns");
  await employee.drain();
  assert.deepEqual(started, [b]);
  assert.equal(tasks.mock.callCount(), 0);
  assert.equal(runs.mock.callCount(), 0);
  assert.equal((await employee.findTask("old"))?.status, "done");
  assert.equal((await store.employeeRuns("default")).length, 1);
});

test("a real backoff settles just its own run and preserves an elapsed deadline", async t => {
  const { store, employee, add } = await fixture(t);
  const id = await add("backoff"), other = await add("another");
  await store.insertEmployeeRun("default", other, JSON.stringify({ taskId: other, status: "done", result: "old" }));
  const deadline = Date.now() - 100;
  employee.run = Employee.prototype.run;
  employee.runtime.run = async () => ({
    kind: "backoff", nextCheckAt: deadline, result: Promise.resolve(undefined), cancel() {},
  });
  const tasks = t.mock.method(store, "employeeTasks");
  const runs = t.mock.method(store, "employeeRuns");
  await employee.drain();
  assert.ok(await employee.waitIdle());
  assert.equal(tasks.mock.callCount(), 0);
  assert.equal(runs.mock.callCount(), 0);
  const state = await employee.state();
  assert.equal(employee.task(state, id).nextCheckAt, deadline);
  assert.equal(employee.task(state, other).status, "queued");
  assert.deepEqual(state.runs.map(run => [run.taskId, run.status]), [[other, "done"], [id, "deferred"]]);
});

test("a failed claim keeps a parked writer pinned until a successful retry", async t => {
  const { employee, store, add, started } = await fixture(t);
  const id = await add("resume writer");
  await employee.updateTask(id, task => {
    task.backgroundWait = { session: task.workSession, token: "park", ready: true };
  });
  employee.writers.set("dir", { taskId: id, hold: true, parkedForToken: "park", release: true });
  t.mock.method(store, "putEmployeeTask", async () => { throw Error("write failed"); }, { times: 1 });
  await employee.drain();
  assert.equal(employee.busy.size, 0);
  assert.equal(employee.writers.get("dir")?.parkedForToken, "park");
  assert.ok((await employee.findTask(id))?.backgroundWait?.ready);
  assert.deepEqual(started, []);
  await employee.drain();
  assert.deepEqual(started, [id]);
  assert.equal(employee.writers.get("dir")?.parkedForToken, undefined);
  assert.ok(employee.writers.get("dir")?.holders?.has("turn:" + id));
});

test("duplicate and rolled-back intake events do not wake the scheduler", async t => {
  const { employee, store, wakes } = await fixture(t);
  const event: WorkEvent = {
    id: "mention", at: Date.now(), kind: "mention", item: { kind: "issue", id: "42" },
    text: "review", directed: true,
  };
  await assert.rejects(store.transaction(async () => {
    await employee.intake(event);
    throw Error("rollback");
  }), /rollback/);
  assert.deepEqual(wakes, []);
  const decisions = await Promise.all([employee.intake(event), employee.intake(event)]);
  assert.deepEqual(decisions.map(d => d.action).sort(), ["ignore", "start"]);
  assert.equal(wakes.length, 1);
  assert.equal((await employee.state()).tasks.length, 1);
});

test("stale background markers cannot restart a task awaiting approval or user input", async t => {
  const { employee, add, started } = await fixture(t);
  const a = await add("approval"), b = await add("question");
  await employee.update(s => {
    for (const task of s.tasks) {
      task.status = task.id === a ? "approval" : "waiting";
      task.backgroundWait = { token: "stale", session: task.workSession };
    }
  });
  await employee.start();
  await employee.drain();
  assert.deepEqual(started, []);
  assert.equal((await employee.findTask(a))?.status, "approval");
  assert.equal((await employee.findTask(b))?.status, "waiting");
  assert.equal((await employee.findTask(b))?.recovery, undefined);
});

test("sleep and wake preserve approval and user gates even with a stale background receipt", async t => {
  const { employee, add, started } = await fixture(t);
  const a = await add("approval"), b = await add("question");
  await employee.update(s => {
    for (const task of s.tasks) {
      task.status = task.id === a ? "approval" : "waiting";
      task.backgroundWait = { token: "stale", session: task.workSession, ready: task.id === a };
    }
  });
  await employee.control({ action: "settings", sleeping: true });
  await employee.control({ action: "settings", sleeping: false });
  await employee.drain();
  assert.deepEqual(started, []);
  assert.equal((await employee.findTask(a))?.status, "approval");
  assert.equal((await employee.findTask(b))?.status, "waiting");
});

test("hold events cannot reopen a stopped, archived or approval-gated task", () => {
  const event: WorkEvent = {
    id: "hold", at: 1, kind: "comment", item: { kind: "issue", id: "17" },
    hold: "scope", text: "review",
  };
  for (const status of ["stopped", "sealed", "cancelled", "approval"]) {
    assert.equal(planIntake([{ id: "a", key: "issue:17", status }], event, 1).action, "leave");
  }
});

test("a slow observer cannot delay or receive acknowledgement for a different background result", async () => {
  let resolveSlow!: (value: string) => void;
  const slow = new Promise<string>(resolve => { resolveSlow = resolve; });
  const ack: string[] = [];
  const handle = raceBackgroundResults([
    { wait: async () => "first", acknowledge: () => ack.push("first") },
    { wait: () => slow, acknowledge: () => ack.push("late") },
  ], 0);
  const output = handle.wait(new AbortController().signal);
  await new Promise<void>(resolve => setImmediate(resolve));
  resolveSlow("late");
  const text = await output;
  assert.match(text!, /first/);
  assert.doesNotMatch(text!, /late/);
  handle.acknowledge!();
  assert.deepEqual(ack, ["first"]);
});

test("failed sleep roster or profile scans retain a bounded retry and cannot delay an earlier transition", async t => {
  const { employee, errors } = await fixture(t);
  const now = Date.now();
  employee.all = async () => { throw Error("roster offline"); };
  assert.equal((await employee.reconcileSleepSchedules(now)).nextTransitionAt, now + 5000);
  employee.all = async () => [employee];
  employee.profile = async () => { throw Error("profile offline"); };
  assert.equal(await employee.armSleepTimer(now + 100), now + 5000);
  assert.deepEqual(errors, ["roster offline", "profile offline"]);
  (employee as any).reconcileOwnSleepSchedule = async () => ({ transitioned: false, nextTransitionAt: now + 1500 });
  assert.equal((await employee.reconcileSleepSchedules(now + 200)).nextTransitionAt, now + 1500);
  assert.equal(await employee.armSleepTimer(now + 300), now + 1500);
  (employee as any).reconcileOwnSleepSchedule = async () => ({ transitioned: false, nextTransitionAt: null });
  assert.equal((await employee.reconcileSleepSchedules(now + 1500)).nextTransitionAt, null);
  assert.equal((employee as any).sleepTimer, undefined);
});

test("tab-pressure parent remains owned and cancellable but lends its sole global and employee runnable seat; resume goes through scheduler without a second task run",async t=>{
  const {store,employee,add,started}=await fixture(t,1);
  const a=await add("blocked browser phase"),b=await add("nonbrowser independent query");
  await employee.drain();assert.deepEqual(started,[a]);const entry=employee.busy.get(a)!;entry.session="same-active-root";
  const seat=employee.tabTaskSeat(a,entry.session,()=>true)!;
  employee.writers.set("test-writable",{taskId:a,hold:true});
  assert.equal(seat.park(),false,"surrendering a seat cannot silently unlock an uncheckpointed writer");
  employee.writers.delete("test-writable");
  assert(seat.park());assert(employee.busy.has(a));assert.equal(employee.busyTotal(),1);assert.equal(employee.occupiedTotal(),0);
  await employee.drain();assert.deepEqual(started,[a,b]);assert.equal(employee.occupiedTotal(),1);
  const ctrl=new AbortController();let granted=false;
  const awaiting=seat.resume(ctrl.signal).then(()=>{granted=true});
  await employee.drain();assert.equal(granted,false);assert.equal(employee.busyTotal(),2);assert.equal(employee.occupiedTotal(),1);
  await employee.updateTask(b,t=>{t.status="done"});employee.busy.delete(b);
  const oldAfterCommit=store.afterCommit.bind(store);let injected=false;
  const fault=t.mock.method(store,"afterCommit",(fn:()=>void)=>{
    if(!injected && !entry.tabParked){injected=true;throw Error("synthetic transaction rollback")}
    oldAfterCommit(fn);
  });
  await assert.rejects(employee.tick(Date.now(),{mode:"phase1",maxClaim:1}),/synthetic transaction rollback/);
  fault.mock.restore();
  assert(injected);assert(entry.tabParked);assert.equal(employee.occupiedTotal(),0);
  assert.equal(granted,false,"an aborted DB transaction must neither leak capacity nor resume the owner");
  await employee.drain();await awaiting;
  assert.equal(employee.occupiedTotal(),1);assert.equal(employee.busy.get(a),entry);assert.equal(entry.tabParked,undefined);
  assert.deepEqual(started,[a,b],"did not schedule a replacement root or ask a model to retry");
  assert(seat.park());const cancelled=new AbortController(),ending=assert.rejects(seat.resume(cancelled.signal),/cancelled/);
  cancelled.abort(Error("cancelled"));await ending;await employee.drain();assert.equal(employee.occupiedTotal(),0);
  await employee.updateTask(a,t=>{t.status="stopped"});employee.busy.delete(a);assert(!employee.busyTotal());
});
