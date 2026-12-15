import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { AsyncCoordinator, type Work } from "../server/core/async-coordinator";
import { PhaseAudit } from "../server/core/phase-audit";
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

test("shadow audit coalesces updates, ignores changed requirements, and discards a late answer", async () => {
  let revision = 1;
  const saved: any[] = [], asked: string[] = [], answers: ((s: string) => void)[] = [];
  const store = {
    employeeTask: async () => ({ task: { status: "running", revision, text: "inspect" } }),
    save: async (_kind: string, _id: string, r: unknown) => saved.push(r),
  } as unknown as Store;
  const review = new PhaseAudit(store, parent, async text => {
    asked.push(text);
    return new Promise(resolve => answers.push(resolve));
  }, passthrough);
  const event = (seq: number): Message => ({ role: "user", seq, text: "receipt " + seq,
    phaseWork: { id: "front", phase: { seq, name: "code_agent" }, readOnly: false, coverage: false } satisfies Work });
  async function until(condition: () => boolean) {
    for (let i = 0; i < 100 && !condition(); i++) await delay(10);
    assert(condition());
  }
  review.enqueue(event(1));
  await until(() => asked.length === 1);
  revision++;
  answers[0]("old answer");
  await delay(10);
  assert.equal(saved.length, 0);
  review.enqueue(event(2));
  review.enqueue(event(3));
  await until(() => asked.length === 2);
  assert.equal(JSON.parse(asked[1]).receipts.length, 2);
  answers[1]("check scope");
  await until(() => saved.length === 1);
  assert.equal(saved[0].revision, 2);
  review.enqueue(event(4));
  await until(() => asked.length === 3);
  review.close();
  answers[2]("late");
  await delay(10);
  assert.equal(saved.length, 1);
});
