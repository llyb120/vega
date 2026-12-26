import { test } from "node:test";
import assert from "node:assert/strict";
import {
  declareRsiBatch, finishRsiBatch, refreshRsiBatches,
  type RsiBatchTask, type RsiBatchRequest,
} from "../server/core/rsi-batch";

const T = 1_800_000_000_000;
const min = 60_000;
const key = "atlas/ci/linux/base1";
const jobs = (ids: string): RsiBatchTask[] => [...ids].map(id => ({ id, status: "running", revision: 1 }));
const declare = (tasks: RsiBatchTask[], index: number, minutes: number, args: Partial<RsiBatchRequest> = {}) => {
  const task = tasks[index];
  return declareRsiBatch(tasks, task, {
    key, op: "ready", version: "v" + task.id, input: "ref-" + task.id, costSeconds: 480, ...args,
  }, T + minutes * min);
};
const prepare = (tasks: RsiBatchTask[], index: number, minutes: number, seconds: number) =>
  declare(tasks, index, minutes, { op: "prepare", etaSeconds: seconds });

test("RSI waits four minutes for A+B+C, ignores D/E and freezes all three inputs at the boundary", () => {
  const tasks = jobs("ABCDE");
  for (const i of [1, 2, 3, 4]) prepare(tasks, i, 0, [0, 120, 240, 1800, 7200][i]);
  const a = declare(tasks, 0, 0);
  assert.equal(a.phase, "ready");
  assert.equal(a.deadlineAt, T + 4 * min);
  assert.equal(a.wakeAt, T + 2 * min);
  tasks[0].status = "deferred";
  const b = declare(tasks, 1, 2);
  assert.equal(b.phase, "ready");
  assert.equal(a.wakeAt, T + 4 * min);
  assert.equal(b.deadlineAt, a.deadlineAt);
  tasks[1].status = "deferred";
  const c = declare(tasks, 2, 4);
  const leader = tasks[0].rsiBatch!;
  assert.equal(leader.phase, "leader");
  assert.equal(leader.startedAt, T + 4 * min);
  assert.equal(leader.wakeAt, undefined);
  assert.deepEqual(leader.members, [..."ABC"].map(id => ({ id, version: "v" + id, revision: 1, input: "ref-" + id })));
  assert.equal(c.phase, "member");
  assert.equal(c.leaderId, "A");
  assert.equal(c.batchId, leader.batchId);
  assert.equal(tasks[1].rsiBatch!.batchId, leader.batchId);
  assert.equal(tasks[3].rsiBatch!.phase, "prepare");
  assert.equal(tasks[4].rsiBatch!.phase, "prepare");
  assert.equal(refreshRsiBatches(tasks, T + 5 * min), false);
  // A late arrival never gets spliced into the job in progress.
  assert.equal(declare(tasks, 3, 6).phase, "solo");
  const stored = JSON.parse(JSON.stringify(tasks)) as RsiBatchTask[];
  const states = stored.map(t => t.status);
  finishRsiBatch(stored, stored[0], { batchId: c.batchId!, ok: true, ref: "main#42" }, T + 12 * min);
  assert.deepEqual(stored.map(t => t.status), states, "the engine owns completion and per-task verification");
  for (const task of stored.slice(0, 3)) {
    assert.equal(task.rsiBatch?.phase, "result");
    assert.equal(task.rsiBatch?.ref, "main#42");
    assert.equal(task.rsiBatch?.ok, true);
    assert.equal(task.rsiBatch?.wakeAt, undefined);
  }
  assert.equal(stored[3].rsiBatch?.ref, undefined);
  assert.equal(stored[4].rsiBatch?.ref, undefined);
});

test("RSI releases A+B immediately on revised forecast, on vanished candidate or on urgency", () => {
  for (const change of ["delay", "cancelled", "waiting", "approval", "review_paused", "urgent", "expired"]) {
    const tasks = jobs("ABC");
    prepare(tasks, 1, 0, 120);
    prepare(tasks, 2, 0, 240);
    declare(tasks, 0, 0);
    declare(tasks, 1, 2);
    assert.equal(tasks[1].rsiBatch?.phase, "ready");
    const release = change === "expired" ? 4 : 2;
    if (change === "delay") prepare(tasks, 2, 2, 18 * 60);
    else if (change === "urgent") declare(tasks, 1, 2, { urgent: true });
    else {
      if (change !== "expired") tasks[2].status = change;
      refreshRsiBatches(tasks, T + release * min);
    }
    assert.equal(tasks[0].rsiBatch?.phase, "leader", change);
    assert.equal(tasks[0].rsiBatch?.startedAt, T + release * min);
    assert.deepEqual(tasks[0].rsiBatch?.members?.map(m => m.id), ["A", "B"]);
  }
});

test("RSI never waits without a usable estimate, certain savings and matching resource", () => {
  for (const [etaSeconds, expectedKey, costSeconds, urgent] of [
    [0, key, 480, false], [undefined, key, 480, false], [301, key, 900, false],
    [120, "atlas/ci/linux/base2", 480, false], [120, key, undefined, false],
    [120, key, 0, false], [120, key, 480, true], [180, key, 120, false],
  ] as const) {
    const tasks = jobs("AB");
    declare(tasks, 1, 0, { op: "prepare", etaSeconds, key: expectedKey });
    const a = declare(tasks, 0, 0, { costSeconds, urgent });
    assert.equal(a.phase, "solo");
    assert.equal(a.wakeAt, undefined);
  }
});

test("RSI holds original absolute cutoff across arrivals, retries, restart and first participant leaving", () => {
  const tasks = jobs("ABCD");
  prepare(tasks, 1, 0, 120);
  prepare(tasks, 2, 0, 300);
  prepare(tasks, 3, 0, 360);
  assert.equal(declare(tasks, 0, 0, { costSeconds: 1800 }).deadlineAt, T + 5 * min);
  assert.equal(declare(tasks, 0, 1, { costSeconds: 3600 }).deadlineAt, T + 5 * min);
  assert.throws(() => prepare(tasks, 0, 1, 360), /重置/);
  assert.equal(declare(tasks, 1, 2, { costSeconds: 1800 }).deadlineAt, T + 5 * min);
  tasks[0].status = "stopped";
  const restarted: RsiBatchTask[] = JSON.parse(JSON.stringify(tasks));
  refreshRsiBatches(restarted, T + 3 * min);
  assert.equal(restarted[1].rsiBatch?.wakeAt, T + 5 * min);
  refreshRsiBatches(restarted, T + 5 * min);
  assert.equal(restarted[1].rsiBatch?.phase, "solo");
  assert.equal(refreshRsiBatches(restarted, T + 6 * min), false);
});

function pair() {
  const tasks = jobs("AB");
  prepare(tasks, 1, 0, 180);
  declare(tasks, 0, 0);
  declare(tasks, 1, 1);
  const batchId = tasks[0].rsiBatch!.batchId!;
  return { tasks, report: { batchId, ref: "main#7", ok: false } };
}

test("RSI binds result to one leader and one operation, failures remain failures", () => {
  const { tasks, report } = pair();
  const [a, b] = tasks;
  const now = T + min * 2;
  assert.throws(() => finishRsiBatch(tasks, b, report, now));
  assert.throws(() => finishRsiBatch(tasks, a, { ...report, batchId: "other" }, now));
  assert.throws(() => finishRsiBatch(tasks, a, { ...report, ref: "" }, now));
  assert.throws(() => declare(tasks, 0, 2, { version: "new" }));
  assert.equal(declare(tasks, 0, 2).startedAt, T + min);
  finishRsiBatch(tasks, a, report, now);
  assert.equal(b.rsiBatch?.ok, false);
  assert.equal(b.rsiBatch?.ref, report.ref);
  assert.throws(() => finishRsiBatch(tasks, a, { ...report, ok: true }, now));
  assert.equal(declare(tasks, 0, 3).phase, "result", "re-announcement must not submit a second operation");
  a.revision = 2;
  refreshRsiBatches(tasks, now + min);
  assert.equal(a.rsiBatch?.ref, undefined);
  assert.equal(b.rsiBatch?.ref, report.ref);
});

test("RSI invalidates the frozen group on changed requirements, version, stopped task or timeout", () => {
  for (const change of ["revision", "version", "input", "missing", "expired", "cancelled", "failed", "sealed", "stopped"]) {
    const { tasks, report } = pair();
    const [leader, peer] = tasks;
    if (change === "revision") peer.revision = 2;
    else if (change === "version") peer.rsiBatch!.version = "new";
    else if (change === "input") peer.rsiBatch!.input = "replacement";
    else if (change === "missing") tasks.pop();
    else if (change !== "expired") peer.status = change;
    finishRsiBatch(tasks, leader, { ...report, ok: true }, change === "expired" ? peer.rsiBatch!.wakeAt! : T + 2 * min);
    for (const t of tasks) {
      assert.equal(t.rsiBatch?.phase, "solo", change);
      assert.equal(t.rsiBatch?.ref, undefined);
      assert.equal(t.rsiBatch?.wakeAt, undefined);
    }
  }
  const { tasks } = pair();
  tasks.shift();
  refreshRsiBatches(tasks, T + min * 2);
  assert.equal(tasks[0].rsiBatch?.phase, "solo");
});

test("RSI rejects malformed declarations before persisting partial inputs", () => {
  const tasks = jobs("AB");
  for (const args of [{ key: "" }, { version: "a\nb" }, { input: "x".repeat(501) },
    { costSeconds: -1 }, { etaSeconds: Infinity }, { etaSeconds: NaN }, { costSeconds: 86401 }]) {
    assert.throws(() => declare(tasks, 0, 0, args));
    assert.equal(tasks[0].rsiBatch, undefined);
  }
  tasks[0].status = "done";
  assert.throws(() => declare(tasks, 0, 1));
});
