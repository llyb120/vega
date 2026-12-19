import { test } from "node:test";
import assert from "node:assert/strict";
import { AsyncCoordinator } from "../server/core/async-coordinator";
import { Store, type Call, type Message, type Session } from "../server/core/store";

function request(id: string, args: Record<string, any> = {}): Call {
  return { id, name: "delegate", arguments: { task: "inspect", scene: "coding", scope: id, ...args } };
}

const parent: Session = {
  id: "main", title: "Main", createdAt: 1, cwd: process.cwd(),
  taskId: "task", phaseToolsFrozen: ["code_agent", "browser_agent"], asyncCoordinator: true,
};
const passthrough = (text: string) => text;
const state = { steer: [] };
const signal = new AbortController().signal;

test("restart reconstructs an undelivered question once, never replays accepted operations", async () => {
  const store = await Store.open(":memory:");
  const root = await store.newSession({ ...parent });
  const executions: string[] = [];
  const make = () => new AsyncCoordinator(root, 2, 2, async c => {
    executions.push(c.arguments.resumePhase);
    return { outcome: { value: { status: "completed" } } };
  }, assert.fail, passthrough);
  try {
    const first = make();
    first.seq = 1;
    const work = first.accept(request("front")).phaseWork!;
    const lost = first.accept(request("back")).phaseWork!;
    const done = first.accept(request("done")).phaseWork!;
    for (const w of [work, lost, done]) {
      await store.append(root.id, { role: "tool", phaseWork: w, name: "delegate", text: "accepted" });
    }
    const stage = await store.newSession({ phaseParent: root.id, stageSource: root.id,
      phaseRole: "code_agent", phaseSeq: 1, phaseCallId: "front" });
    await store.append(stage.id, { role: "tool", name: "ask_parent", text: "which branch?" });
    const saved = await store.newSession({ phaseParent: root.id, stageSource: root.id,
      phaseRole: "code_agent", phaseSeq: 1, phaseCallId: "done" });
    await store.save("task_brief", root.id, { phases: [{ phaseSession: saved.id, role: "code_agent",
      seq: 1, callId: "done", resultSummary: "committed before crash", status: "completed" }] });
    const restarted = make();
    await restarted.restore(store);
    const events: Message[] = [];
    await restarted.flush(store, row => events.push(row));
    assert.equal(events.length, 3);
    assert.match(events[0].text!, /which branch/);
    assert.match(events[1].text!, /interrupted/);
    assert.match(events[2].text!, /committed before crash/);
    assert.deepEqual(executions, []);
    const restored = make();
    restored.seq = 9;
    await restored.restore(store);
    await restored.flush(store, () => assert.fail("duplicate event"));
    assert.equal(restored.unanswered.length, 1);
    assert.throws(() => restored.accept(request("untrusted", { resumePhase: "other" })));
    assert.throws(() => restored.accept(request("chain", { then: { scene: "computer" } })));
    assert.throws(() => restored.accept({ id: "bad", name: "send_message", arguments: { target: "unknown", message: "bad" } }));
    const reply = { id: "ok", name: "send_message", arguments: {
      target: work.id, message: "use feature branch", replyTo: restored.unanswered[0].questionId,
    } };
    restored.accept(reply);
    assert.throws(() => restored.accept(reply));
    restored.launch();
    await restored.wait(state, signal);
    await restored.flush(store, () => {});
    assert.deepEqual(executions, [stage.id]);
    assert.equal(restored.unanswered.length, 0);
    await restored.close();
  } finally { await store.close(); }
});

test("cancellation stops running jobs, drops late results and never starts queued writes", async () => {
  const calls: string[] = [];
  const notes: string[] = [];
  let started!: () => void;
  const start = new Promise<void>(resolve => { started = resolve; });
  const coordinator = new AsyncCoordinator(parent, 3, 2, async (call, _phase, control, onStage) => {
    calls.push(call.id);
    onStage(call.id);
    started();
    await new Promise<void>(resolve => control.signal.addEventListener("abort", () => resolve(), { once: true }));
    return { outcome: { value: { status: "completed" } } };
  }, (id, message) => notes.push(id + message), passthrough);
  coordinator.seq = 2;
  const first = coordinator.accept(request("front", { continueWork: true }));
  coordinator.accept(request("same-cwd"));
  assert.equal(calls.length, 0, "no launch before receipt commit");
  assert.equal(coordinator.launch(), false);
  await start;
  coordinator.accept({ id: "steer", name: "send_message", arguments: { target: first.phaseWork!.id, message: "use latest" } });
  assert.match(notes[0], /^front.*\nuse latest$/);
  await coordinator.close();
  assert.deepEqual(calls, ["front"]);
  assert.equal(coordinator.busy, false);
});

test("isolated browser and UI work overlap when allowed, then respect browser contention limits", async () => {
  for (const slots of [1, 2]) {
    const seen: boolean[] = [];
    let active = 0, peak = 0;
    const root: Session = { ...parent, phaseToolsFrozen: ["browser_agent", "ui_polish_agent"] };
    const coordinator = new AsyncCoordinator(root, 4, 2, async (_call, _phase, _control, _stage, concurrent) => {
      seen.push(concurrent);
      peak = Math.max(peak, ++active);
      if (active === 2) coordinator.throttleBrowser();
      await new Promise(resolve => setImmediate(resolve));
      active--;
      return { outcome: { value: { status: "completed" } } };
    }, assert.fail, passthrough, undefined, calls => {
      assert.equal(calls.length, 3);
      return slots;
    });
    coordinator.accept(request("web", { scene: "computer" }));
    coordinator.accept(request("styles", { scene: "ui_polish" }));
    coordinator.accept(request("other-tab", { scene: "computer" }));
    coordinator.launch();
    for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));
    await coordinator.close();
    assert.equal(peak, slots);
    assert.deepEqual(seen, Array(3).fill(slots > 1));
  }
});

test("an unspecified browser workflow stays serial even when another delegate supplies a scope", async () => {
  const events: string[] = [];
  const coordinator = new AsyncCoordinator(parent, 3, 2, async call => {
    events.push("start " + call.id);
    await new Promise(resolve => setImmediate(resolve));
    events.push("finish " + call.id);
    return { outcome: { value: { status: "completed" } } };
  }, assert.fail, passthrough, undefined, () => 2, async () => () => {});
  coordinator.accept(request("form", { scene: "computer", scope: undefined }));
  coordinator.accept(request("summary", { scene: "computer" }));
  assert.throws(() => coordinator.accept(request("again", { scene: "computer", scope: "summary" })), /同一范围/);
  coordinator.launch();
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
  await coordinator.close();
  assert.deepEqual(events, ["start form", "finish form", "start summary", "finish summary"]);
});

test("UI polish and coding writes to the same checkout stay serialized with two browser slots", async () => {
  const root: Session = { ...parent, phaseToolsFrozen: ["code_agent", "ui_polish_agent"] };
  const events: string[] = [];
  const coordinator = new AsyncCoordinator(root, 4, 2, async call => {
    events.push("start " + call.id);
    await new Promise(resolve => setImmediate(resolve));
    events.push("finish " + call.id);
    return { outcome: { value: { status: "completed" } } };
  }, assert.fail, passthrough, undefined, () => 2);
  coordinator.accept(request("code"));
  coordinator.accept(request("styles", { scene: "ui_polish" }));
  coordinator.accept(request("theme", { scene: "ui_polish", cwd: root.cwd + "/." }));
  coordinator.launch();
  for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));
  await coordinator.close();
  assert.deepEqual(events, ["start code", "finish code", "start styles", "finish styles", "start theme", "finish theme"]);
});

for (const coverage of [false, true]) test("later independent work can join an isolated expert, coverage=" + coverage, async () => {
  const store = await Store.open(":memory:");
  const main = await store.newSession(parent);
  const live: string[] = [];
  const admissions: string[] = [];
  let unblock!: () => void;
  const gate = new Promise<void>(resolve => { unblock = resolve; });
  const coordinator = new AsyncCoordinator(main, 3, 2, async (c, _, control, onStage, isolated) => {
    assert(isolated);
    onStage("stage-" + c.id);
    live.push(c.id);
    await gate;
    return { outcome: { value: { status: "completed" } }, stageId: "stage-" + c.id };
  }, assert.fail, passthrough, undefined, () => 2, async c => () => { admissions.push(c.id); });
  try {
    coordinator.seq = 1;
    const w = coordinator.accept(request("left", { scene: "computer", coverage })).phaseWork!;
    coordinator.launch();
    await new Promise<void>(r => setImmediate(r));
    coordinator.seq = 2;
    coordinator.accept(request("right", { scene: "computer", coverage }));
    coordinator.launch();
    await new Promise<void>(r => setImmediate(r));
    assert.deepEqual(live, ["left", "right"]);
    assert.deepEqual(coordinator.assignments.map(a => a.scope), ["left", "right"]);
    unblock();
    await new Promise<void>(r => setImmediate(r));
    const rows: Message[] = [];
    await coordinator.flush(store, row => rows.push(row));
    assert.equal(rows.length, 2);
    assert(rows.every(row => row.phaseWork!.queueMs! >= 0 && row.phaseWork!.runMs! >= 0 && !row.text!.includes("queueMs")));
    assert.deepEqual(admissions, ["left", "right"]);
    const resume = (replyTo: string) => coordinator.accept({ name: "send_message", id: "more",
      arguments: { target: w.id, message: "补充", replyTo } });
    assert.throws(() => resume("stage-right"));
    assert.equal(resume("stage-left").value.status, "accepted");
  } finally { unblock(); await coordinator.close(); await store.close(); }
});

test("expert handoff preserves the concluding table past the old prefix and marks oversized omissions", async () => {
  const store = await Store.open(":memory:");
  const root = await store.newSession(parent);
  const table = "\n| product | version |\n| Alpha | 1214 |";
  const texts = ["资料".repeat(2000) + table, "页🌎".repeat(15000) + table];
  const coordinator = new AsyncCoordinator(root, 2, 2, async c => ({
    outcome: { value: { status: "completed", result: texts[Number(c.id)] } },
  }), assert.fail, passthrough);
  try {
    for (const i of [0, 1]) {
      coordinator.seq = i + 1;
      coordinator.accept(request(String(i), { scene: "computer" }));
      coordinator.launch();
      await coordinator.wait(state, signal);
      const rows: Message[] = [];
      await coordinator.flush(store, row => rows.push(row));
      const result = JSON.parse(rows[0].text!.split("\n")[1]).result;
      if (i === 0) assert.equal(result, texts[0]);
      else {
        assert.match(result, /中段已省略/);
        assert(result.endsWith(table));
        assert(result.isWellFormed());
        assert(Array.from(result).length <= 16000);
      }
    }
  } finally { await coordinator.close(); await store.close(); }
});
