import { EMPLOYEE_CHAT_RULES } from "../server/core/prompt";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Tools, shell } from "../server/core/tools";
import { employeeCall } from "./public-call";

async function fixture() {
  const store = await Store.open(":memory:");
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "admin", "admin", "unused", "operator", 0, Date.now(), 0);
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  await store.put("config", { scenes: { lightweight: ["fixture/model"], coding: ["fixture/model"], computer: ["fixture/model"] }, model: "fixture/model", provider: {} });
  await store.run("INSERT INTO web_users(id,username,password,role,disabled,createdAt,lastLogin) VALUES(?,?,?,?,0,0,0)", "member", "member", "fixture", "operator");
  const employee = await engine.employee.for((await engine.employee.create({ name: "Team" }, "admin")).id);
  const created = await employee.execute("", { action: "add", kind: "todo", text: "authorized task" });
  const task = employee.task(await employee.state(), created.value.id);
  const chat = await employee.chat("admin");
  const tools = await Tools.create(engine, chat, await engine.config(), new AbortController().signal, () => {});
  tools.actorId = "member";
  const stop = () => tools.execute({ id: "stop", ...employeeCall({ action: "stop", id: task.id }) }, {} as any);
  return { store, engine, employee, task, chat, tools, stop };
}

test("chat stop aborts both execution sessions and confirms termination without steering or touching unrelated work", async () => {
  const { store, engine, employee, task, chat, tools, stop } = await fixture();
  const work = await store.newSession({ taskId: task.id, employeeId: employee.employeeId, scene: "lightweight" });
  const computer = await store.newSession({ taskId: task.id, employeeId: employee.employeeId, scene: "computer" });
  const unrelated = await store.newSession({ title: "unrelated" });
  const controls = [new AbortController(), new AbortController()], other = new AbortController();
  try {
    await store.append(chat.id, { role: "user", text: "original authorized task" });
    const source = { session: chat.id, seq: (await store.messages(chat.id)).at(-1)!.seq! };
    await store.append(chat.id, { role: "user", text: "停止，你搞错了" });
    await employee.update((state) => Object.assign(state.tasks[0], { status: "running", workSession: work.id, computerSession: computer.id, side: "work", chatSource: source, answer: "prior supplement" }));
    employee.busy.set(task.id, { session: computer.id, computer: true });
    for (const [index, session] of [work, computer].entries()) {
      engine.active.set(session.id, { control: controls[index], steer: [] });
      controls[index].signal.addEventListener("abort", () => queueMicrotask(() => {
        engine.active.delete(session.id);
        if (!engine.active.has(work.id) && !engine.active.has(computer.id)) employee.busy.delete(task.id);
      }), { once: true });
    }
    engine.active.set(unrelated.id, { control: other, steer: [] });
    const definition = (await tools.definitions({} as any)).find((tool) => tool.name === "employee_task_manage")!;
    assert(JSON.stringify(definition.parameters).includes('"stop"'));
    assert(EMPLOYEE_CHAT_RULES.includes("不能用resume") && EMPLOYEE_CHAT_RULES.includes("直接用employee_task_create") && definition.description.includes("executionStopped"));
    const result = await stop();
    assert(controls.every((control) => control.signal.aborted));
    assert.equal(other.signal.aborted, false);
    assert.equal(result.value.executionStopped, true);
    assert.equal(result.value.status, "stopped");
    assert.equal(result.task?.id, task.id);
    const current = employee.task(await employee.state(), task.id);
    assert.equal(current.status, "stopped");
    assert.equal(current.answer, "prior supplement");
    assert.deepEqual(current.chatSource, source);
    assert.equal((await employee.state()).tasks.length, 1, "stop does not create replacement work or remove its history");
  } finally { engine.active.clear(); employee.busy.clear(); await engine.close(); await store.close(); }
});

test("stop does not claim execution ended while the runtime is still unwinding", async () => {
  const { store, engine, employee, task, stop } = await fixture();
  const work = await store.newSession({ taskId: task.id, employeeId: employee.employeeId });
  try {
    await employee.update((state) => Object.assign(state.tasks[0], { status: "running", workSession: work.id }));
    employee.busy.set(task.id, { session: work.id, computer: false });
    const result = await stop();
    assert.equal(result.value.executionStopped, false);
    assert.equal(result.value.status, "stopping");
    assert.match(result.value.next, /不能宣称已经停止/);
    assert.equal(employee.task(await employee.state(), task.id).status, "stopped", "terminal scheduling state prevents automatic recovery");
  } finally { employee.busy.clear(); await engine.close(); await store.close(); }
});

test("queued work stops immediately and already completed work keeps its completed result", async () => {
  const { store, engine, employee, task, stop } = await fixture();
  try {
    const result = await stop();
    assert.equal(result.value.status, "stopped");
    assert.equal(result.value.executionStopped, true);
    await employee.update((state) => Object.assign(state.tasks[0], { status: "done", result: "verified original result" }));
    const completed = await stop();
    assert.equal(completed.value.status, "done");
    assert.equal(employee.task(await employee.state(), task.id).result, "verified original result");
  } finally { await engine.close(); await store.close(); }
});

test("control(stop) returns within <400ms for unresponsive running session and persists status=stopped immediately", async () => {
  const { store, engine, employee, task } = await fixture();
  const work = await store.newSession({ taskId: task.id, employeeId: employee.employeeId });
  const stuckControl = new AbortController();
  try {
    await employee.update((state) => Object.assign(state.tasks[0], { status: "running", workSession: work.id }));
    employee.busy.set(task.id, { session: work.id, computer: false });
    // Session ignores abort and stays in engine.active / employee.busy
    engine.active.set(work.id, { control: stuckControl, steer: [] });

    const t0 = Date.now();
    const res = await employee.control({ action: "stop", id: task.id });
    const elapsed = Date.now() - t0;

    assert.equal(stuckControl.signal.aborted, true, "abort signal fired immediately");
    assert.equal(res.executionStopped, false);
    assert.equal(res.status, "stopping");
    assert.equal((await employee.findTask(task.id))!.status, "stopped", "status=stopped persisted immediately");
    assert.ok(elapsed < 450, `control(stop) must return promptly (<=250ms spin cap), took ${elapsed}ms`);
  } finally {
    engine.active.clear();
    employee.busy.clear();
    await engine.close();
    await store.close();
  }
});

test("control(stop) runs checkpointWorkspace fire-and-forget in background so slow 10s scans never block HTTP stop", async () => {
  const { store, engine, employee, task } = await fixture();
  let checkpointCalls = 0;
  let releaseCheckpoint!: () => void;
  const checkpointStarted = new Promise<void>((resolve) => {
    employee.runtime.checkpointWorkspace = async () => {
      checkpointCalls++;
      resolve();
      await new Promise<void>((r) => {
        releaseCheckpoint = r;
        const timer = setTimeout(r, 10_000);
        timer.unref?.();
      });
    };
  });
  try {
    await employee.update((state) => Object.assign(state.tasks[0], { status: "waiting", waiting: "等你回复" }));
    const t0 = Date.now();
    const res = await employee.control({ action: "stop", id: task.id });
    const elapsed = Date.now() - t0;

    assert.equal(res.status, "stopped");
    assert.equal(res.executionStopped, true);
    assert.equal((await employee.findTask(task.id))!.status, "stopped");
    assert.ok(elapsed < 400, `control(stop) must not wait for 10s checkpointWorkspace, took ${elapsed}ms`);
    await checkpointStarted;
    assert.equal(checkpointCalls, 1, "checkpointWorkspace still runs in background");
  } finally {
    releaseCheckpoint?.();
    await engine.close();
    await store.close();
  }
});

test("control(stop) pre-aborts outside Db.writer while writer is busy and avoids false fault recovery", async () => {
  const { store, engine, employee, task } = await fixture();
  const work = await store.newSession({ taskId: task.id, employeeId: employee.employeeId });
  const control = new AbortController();
  let abortedAt = 0;
  control.signal.addEventListener("abort", () => { abortedAt = Date.now(); }, { once: true });
  let releaseWriter: (() => void) | undefined;
  let holder: Promise<void> | undefined;
  try {
    await employee.update((state) => Object.assign(state.tasks[0], { status: "running", workSession: work.id }));
    employee.busy.set(task.id, { session: work.id, computer: false });
    engine.active.set(work.id, { control, steer: [] });

    let writerEntered!: () => void;
    const enteredPromise = new Promise<void>((r) => { writerEntered = r; });
    holder = store.transaction(async () => {
      writerEntered();
      await new Promise<void>((r) => { releaseWriter = r; });
    });
    await enteredPromise;

    const stopStart = Date.now();
    const stopPromise = employee.control({ action: "stop", id: task.id });
    // Even while Db.writer is held, pre-abort must fire immediately (< 150ms)
    for (let i = 0; i < 30 && !abortedAt; i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(abortedAt > 0, "runtime.cancel must fire outside Db.writer while writer mutex is held");
    assert.ok(abortedAt - stopStart < 150, `pre-abort took ${abortedAt - stopStart}ms`);

    engine.active.delete(work.id);
    employee.busy.delete(task.id);
    releaseWriter?.();
    await holder;
    const res = await stopPromise;
    assert.equal(res.status, "stopped");
    assert.equal(res.executionStopped, true);
    const saved = (await employee.findTask(task.id))!;
    assert.equal(saved.status, "stopped");
    assert.equal(saved.failures || 0, 0);
  } finally {
    releaseWriter?.();
    await holder?.catch(() => {});
    engine.active.clear();
    employee.busy.clear();
    await engine.close();
    await store.close();
  }
});

test("employee.run() stopped during startup never inserts a stray running row in employee_runs", async () => {
  const { store, engine, employee, task } = await fixture();
  let pauseStartup: (() => void) | undefined;
  try {
    await employee.update((state) => Object.assign(state.tasks[0], { status: "running" }));
    employee.busy.set(task.id, { computer: false, session: "" });

    const reachedStartup = new Promise<void>((resolve) => {
      const origShared = store.sharedMessages.bind(store);
      store.sharedMessages = async (sessionId: string) => {
        store.sharedMessages = origShared;
        resolve();
        await new Promise<void>((r) => { pauseStartup = r; });
        return origShared(sessionId);
      };
    });

    const runPromise = employee.run(employee.task(await employee.state(), task.id));
    await reachedStartup;

    // Stop the task right before the startup tx at employee.run() commits
    const stopRes = await employee.control({ action: "stop", id: task.id });
    assert.equal((await employee.findTask(task.id))!.status, "stopped");
    assert.ok(stopRes.status === "stopping" || stopRes.status === "stopped");

    pauseStartup?.();
    await runPromise;

    const finalTask = (await employee.findTask(task.id))!;
    assert.equal(finalTask.status, "stopped", "startup abort must preserve status=stopped");
    assert.equal(employee.busy.has(task.id), false, "busy slot cleared");
    const runs = await store.employeeRuns(employee.employeeId);
    assert.equal(runs.length, 0, "no bogus running row inserted into employee_runs when stopped during startup");
  } finally {
    pauseStartup?.();
    employee.busy.clear();
    await engine.close();
    await store.close();
  }
});

test("shell() abort finishes promptly within bounded grace timeout", async () => {
  const ac = new AbortController();
  const cmd = `"${process.execPath}" -e "setTimeout(() => {}, 30000)"`;
  const t0 = Date.now();
  const timer = setTimeout(() => ac.abort(), 120);
  timer.unref?.();
  try {
    const out = await shell(process.cwd(), { command: cmd, timeout: 30 }, ac.signal, () => {});
    const elapsed = Date.now() - t0;
    assert.equal(out.error, true);
    assert.equal(out.value.error, "Cancelled/timeout");
    assert.ok(elapsed < 3500, `shell() abort must settle within bounded grace timeout, took ${elapsed}ms`);
  } finally {
    clearTimeout(timer);
  }
});

