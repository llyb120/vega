import { test } from "node:test";
import assert from "node:assert/strict";
import { DeliveryReview, isNewWork } from "../server/core/delivery-review";
import { Store, type Message } from "../server/core/store";
import { openPhaseCoverage, recordPhaseInBrief } from "../server/core/phase-context";
import { Redactor } from "../server/core/util";
import type { Task } from "../server/core/employee";

const delivery = { evidence: "核实过页面", summary: "已完成", body: "", files: [], waived: [] as string[] };
const verdict = (refs: string[], basis = "receipts") => JSON.stringify({ passed: true, refs, basis, missing: [] });

async function fixture() {
  const store = await Store.open(":memory:");
  const root = await store.newSession({ taskId: "task", ownerId: "alice", employeeId: "agent", asyncCoordinator: true });
  const task: Task = {
    id: root.taskId!, text: "查全所有页面", workSession: root.id, profile: "lightweight",
    status: "running", createdAt: Date.now(), cwd: process.cwd(), owner: { token: "alice", name: "Alice" },
  };
  const signal = new AbortController();
  const redact = new Redactor();
  const reviewer = (answer: (input: any) => string) =>
    new DeliveryReview(store, root, signal.signal, async input => answer(JSON.parse(input)), redact);
  return { store, root, task, signal, redact, reviewer };
}

test("work proof distinguishes a completed observation from bookkeeping, failed or still running work", () => {
  const receipt = (name: string, text: string, extra: Partial<Message> = {}) =>
    isNewWork({ role: "tool", name, text, ...extra });
  for (const tool of ["delegate", "send_message", "ask_parent", "task_brief", "phase_context",
    "vault_get", "task_progress", "task_complete", "memory_propose", "recall", "search_context"])
    assert.equal(receipt(tool, "ok"), false);
  for (const result of [{ exitCode: 1 }, { failed: true, ok: false }, { status: "needs_review" },
    { killed: true }, { running: true }, { success: false }])
    assert.equal(receipt("bash", JSON.stringify(result)), false);
  assert(!receipt("read", "secret", { privateResultRef: "private" }));
  assert(!receipt("read", "failed", { error: true }));
  assert(receipt("read", "real evidence"));
  const event: Message = {
    role: "user", text: '{"status":"completed"}',
    phaseWork: { id: "w1", phase: { name: "code_agent", seq: 4 }, stage: "child", readOnly: true, coverage: false },
  };
  assert(!isNewWork(event));
  assert(isNewWork({ ...event, phaseObservation: 7 }));
});

test("review never credits a failed, private, nonexistent or prior cycle observation", async () => {
  const { store, task, signal, redact, reviewer } = await fixture();
  try {
    task.cycleBoundarySeq = 1;
    redact.add("key-not-for-judge");
    const rows: Message[] = [
      { role: "tool", seq: 1, name: "read", text: "previous cycle" },
      { role: "tool", seq: 2, name: "read", text: "private data", privateResultRef: "secret" },
      { role: "tool", seq: 3, name: "delegate", text: '{"status":"accepted"}' },
      { role: "tool", seq: 4, name: "bash", text: '{"exitCode":1}' },
      { role: "tool", seq: 5, name: "read", text: "new page key-not-for-judge" },
    ];
    for (const ref of [1, 2, 3, 4, 99]) {
      let sent: any;
      const result = await reviewer(input => { sent = input; return verdict(["main#" + ref]); }).check(task, rows, delivery);
      assert(!result.passed);
      assert.deepEqual(Object.fromEntries(sent.receipts.map((r: any) => [r.ref, r.ok])), { "main#4": false, "main#5": true });
      assert(!/key-not-for-judge|previous cycle|private data|accepted/.test(JSON.stringify(sent)));
    }
    for (const raw of ["invalid", "{}", verdict([]), verdict([], "answer"), JSON.stringify({ passed: true, basis: "answer", refs: [], missing: ["not done"] })])
      assert(!(await reviewer(() => raw).check(task, rows, delivery)).passed);
    assert((await reviewer(() => verdict(["main#5"])).check(task, rows, delivery)).passed);
    assert((await reviewer(() => verdict([], "answer")).check({ ...task, text: "写一段说明" }, [], { ...delivery, body: "正文" })).passed);
    await assert.rejects(reviewer(() => { signal.abort(); return verdict(["main#5"]); }).check(task, rows, delivery), /aborted/i);
  } finally { await store.close(); }
});

test("coverage is judged by verified scope, one batch can prove multiple items", async () => {
  const { store, root, task, reviewer } = await fixture();
  try {
    const child = await store.newSession({
      phaseParent: root.id, phaseSeq: 1, phaseRole: "code_agent", stageSource: root.id,
      taskId: root.taskId, ownerId: root.ownerId, employeeId: root.employeeId,
    });
    await recordPhaseInBrief(store, root.id, {
      phaseSession: child.id, role: "code_agent", seq: 1, status: "completed", task: "查看筛选条件", result: "已全部检查",
    });
    const coverage = (await openPhaseCoverage(store, child, task, true, 0))!;
    await store.append(child.id, { role: "tool", name: "read", text: "订单页筛选项、库存页筛选项" });
    await coverage.update({ items: [
      { id: "订单", status: "verified", evidence: "订单页筛选项" }, { id: "库存", status: "pending" },
    ] });
    let calls = 0;
    const review = reviewer(input => {
      calls++;
      assert.equal(input.phases[0].coverage.verified, 2);
      assert.equal(input.receipts.length, 1);
      return verdict([child.id + "#1"]);
    });
    const gap = await review.check(task, [], delivery);
    assert(!gap.passed);
    assert.match(gap.missing.join(""), /库存/);
    assert(!(await review.check(task, [], { ...delivery, waived: ["其他范围"], waivedStages: ["other"] })).passed);
    assert.equal(calls, 0);
    await coverage.update({ items: [{ id: "库存", status: "verified", evidence: "库存页筛选项" }], review: "与路由清单核对" });
    assert((await review.check(task, [], delivery)).passed);
    assert.equal(calls, 1);
  } finally { await store.close(); }
});

test("cosmetic changes cannot clear missing work, a new requirement gets a fresh review", async () => {
  const { store, task, reviewer } = await fixture();
  try {
    let requests = 0;
    const review = reviewer(input => {
      requests++;
      if (requests === 1) return JSON.stringify({ passed: false, basis: "receipts", refs: ["main#1"], missing: ["缺少翻页实测"] });
      assert.equal(input.revision, 1);
      assert.equal(input.recheck, undefined);
      return verdict(["main#1"]);
    });
    const rows: Message[] = [{ role: "tool", name: "read", seq: 1, text: "订单页" }];
    assert(!(await review.check(task, rows, delivery)).passed);
    rows.push({ role: "tool", name: "send_message", seq: 2, text: "please fix" });
    assert(!(await review.check(task, rows, { ...delivery, evidence: "真的已经完成" })).passed);
    rows.push({ role: "tool", name: "bash", seq: 3, text: '{"exitCode":1}' });
    assert(!(await review.check(task, rows, delivery)).passed);
    assert.equal(requests, 1);
    assert((await review.check({ ...task, revision: 1, answer: "只核查订单页配置" }, rows, delivery)).passed);
    assert.equal(requests, 2);
  } finally { await store.close(); }
});

test("a recheck cannot pass by citing only the old receipt", async () => {
  const { store, task, reviewer } = await fixture();
  try {
    const rows: Message[] = [{ role: "tool", name: "read", seq: 1, text: "订单页" }];
    let calls = 0;
    const review = reviewer(() => ++calls === 1
      ? JSON.stringify({ passed: false, basis: "receipts", refs: ["main#1"], missing: ["缺库存页"] })
      : verdict(["main#1"]));
    assert(!(await review.check(task, rows, delivery)).passed);
    rows.push({ role: "tool", name: "read", seq: 2, text: "商品页" });
    assert(!(await review.check(task, rows, delivery)).passed);
    assert.equal(calls, 2);
  } finally { await store.close(); }
});

test("an inventoried session missing its checklist cannot be replaced by an unrelated read", async () => {
  const { store, task, reviewer } = await fixture();
  try {
    let calls = 0;
    const review = reviewer(() => { calls++; return verdict(["main#3"]); });
    const result = await review.check(task, [
      { role: "user", seq: 2, phaseWork: {
        id: "w2", phase: { name: "browser_agent", seq: 1 }, stage: "gone", readOnly: false, coverage: true,
      } },
      { role: "tool", name: "read", seq: 3, text: "other" },
    ], delivery);
    assert(!result.passed);
    assert.match(result.missing.join(""), /w2.*清单/);
    assert.equal(calls, 0);
  } finally { await store.close(); }
});

test("edits invalidate earlier checks including a late background result; a fresh test unlocks audit", async () => {
  const { store, task, reviewer } = await fixture();
  try {
    let calls = 0;
    const review = reviewer(input => {
      calls++;
      assert.equal(input.ledger.passedChecks.length, 1);
      return verdict(["main#10"]);
    });
    const rows: Message[] = [];
    const run = (name: string, args: object, value: object) => {
      const id = String(rows.length + 1);
      rows.push({ role: "assistant", seq: rows.length + 1, calls: [{ name, arguments: args, id }] });
      rows.push({ role: "tool", name, seq: rows.length + 1, callId: id, text: JSON.stringify(value) });
    };
    run("bash", { command: "npm test" }, { exitCode: 0 });
    run("bash", { command: "npm run build" }, { running: true, jobId: 4 });
    run("edit", { path: "index.ts" }, { path: "index.ts" });
    run("bash_poll", { job_id: 4 }, { exitCode: 0, jobId: 4 });
    const blocked = await review.check(task, rows, delivery);
    assert(!blocked.passed);
    assert.match(blocked.missing.join(""), /最后一次修改/);
    assert.equal(calls, 0);
    run("bash", { command: "npm test" }, { exitCode: 0 });
    assert((await review.check(task, rows, delivery)).passed);
    assert.equal(calls, 1);
  } finally { await store.close(); }
});

test("missing and foreign evidence cannot turn a scoped review into a text-only delivery", async () => {
  const { store, root, task, reviewer } = await fixture();
  try {
    const review = reviewer(() => assert.fail("incomplete receipts must be rejected locally"));
    const missing = await review.check(task, [{ role: "tool", name: "task_brief", seq: 1, text: "ok", coverageRecorded: true }], delivery);
    assert.match(missing.missing.join(""), /主会话本轮/);
    const foreign = await store.newSession({ taskId: root.taskId, ownerId: "other", phaseRole: "code_agent", phaseParent: root.id });
    await recordPhaseInBrief(store, root.id, {
      phaseSession: foreign.id, role: "code_agent", seq: 1, status: "completed", task: "现场核查", result: "已完成",
    });
    const result = await review.check(task, [], delivery);
    assert.match(result.missing.join(""), /专家会话/);
  } finally { await store.close(); }
});

test("an unrelated successful main read cannot substitute for the expert's work", async () => {
  const { store, root, task, reviewer } = await fixture();
  try {
    const stage = await store.newSession({ taskId: root.taskId, employeeId: root.employeeId,
      ownerId: root.ownerId, phaseRole: "code_agent", phaseParent: root.id, phaseSeq: 1 });
    await recordPhaseInBrief(store, root.id, {
      phaseSession: stage.id, role: "code_agent", seq: 1, status: "completed", task: "验收", result: "全部通过",
    });
    const review = reviewer(() => verdict(["main#1"]));
    const result = await review.check(task, [{ role: "tool", seq: 1, name: "read", text: "README" }], delivery);
    assert.equal(result.passed, false);
    assert.match(result.missing.join(""), /专家自述/);
  } finally { await store.close(); }
});

test("unrelated supplements, untrusted scope hints, missing references and new assignments cannot waive checks", async () => {
  const { store, task, reviewer } = await fixture();
  try {
    const instruction = "只查订单，海外取消";
    const answer = "\n用户补充：" + instruction;
    Object.assign(task, { revision: 1, lastSupplement: instruction, answer });
    const rows: Message[] = [
      { role: "user", seq: 2, text: instruction, taskInput: { answer } },
      { role: "user", seq: 3, phaseWork: { id: "w1", stage: "old", coverage: true, readOnly: false,
        phase: { name: "browser_agent", seq: 1 } } },
      { role: "tool", seq: 4, name: "read", text: "订单已验证" },
    ];
    const reply = (quote: string, id = "w1", refs = ["main#4"]) => JSON.stringify({
      passed: true, basis: "receipts", refs, excluded: [{ id, quote }], missing: [],
    });
    for (const raw of [reply("撤销任务"), reply(instruction, "w9"), reply(instruction, "w1", []), verdict(["main#4"])])
      assert(!(await reviewer(() => raw).check(task, rows, delivery)).passed);
    const judge = reviewer(() => reply(instruction));
    assert(!(await judge.check(task, rows.slice(1), delivery)).passed);
    assert(!(await judge.check({ ...task, supplementPending: true }, rows, delivery)).passed);
    const extra = "增加核查库存";
    assert(!(await judge.check({ ...task, lastSupplement: extra, answer: "\n用户补充：" + extra },
      [{ ...rows[0], taskInput: { answer: "\n用户补充：" + extra } }, ...rows.slice(1)], delivery)).passed);
    assert((await judge.check(task, rows, delivery)).passed);
    rows.push({ role: "user", seq: 6, phaseWork: { id: "w2", stage: "new", coverage: true, readOnly: false,
      phase: { name: "browser_agent", seq: 5 } } });
    assert(!(await judge.check(task, rows, delivery)).passed);
  } finally { await store.close(); }
});
