import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { EarlyReview } from "../server/core/early-review";
import { addReviewReminder, DeliveryReview, type Proof } from "../server/core/delivery-review";
import type { ReviewAttempt, ReviewRequest } from "../server/core/review-requests";
import { mainCoverage, recordPhaseInBrief } from "../server/core/phase-context";
import { buildCoverageSummary } from "../server/core/coverage";
import { buildCodeCheckpointLedger } from "../server/core/agent-phase";
import { CODING_ADVISER_GATE_KIND, Store, type Message, type Session } from "../server/core/store";
import type { Task } from "../server/core/employee";
import { Redactor } from "../server/core/util";

const delivery = { summary: "核对", body: "核实配置", evidence: "已读取", files: [], waived: [] };
const accept = (input: any) => JSON.stringify({ passed: true, basis: "receipts", missing: [],
  refs: input.receipts.filter((p: any) => p.ok).map((p: any) => p.ref) });
const gap = JSON.stringify({ passed: false, basis: "receipts", refs: [], missing: ["核实单位"] });

const report = (refs: string) => refs + "\n" + "逐项核实本期的配置及版本变动，原文和限定条件见附表。".repeat(270);

async function fixture(t: TestContext) {
  const store = await Store.open(":memory:");
  const root = await store.newSession({ ownerId: "owner", employeeId: "bot", taskId: "task", asyncCoordinator: true });
  const task: Task = { id: "task", profile: "lightweight", status: "running", createdAt: Date.now(), workSession: root.id,
    cwd: process.cwd(), text: "核实配置和版本", owner: { name: "owner", token: "owner" } };
  store.employeeTask = async () => ({ employee: root.employeeId!, task });
  const requests: any[] = [], finals: any[] = [], signals: AbortSignal[] = [];
  let respond = async (input: any, _signal: AbortSignal) => accept(input);
  const ask: ReviewRequest = async (raw, signal, retry, _progress, precheck) => {
    const input = JSON.parse(raw);
    if (!precheck) { finals.push(input); return accept(input); }
    assert.equal(retry, false);
    requests.push(input);
    signals.push(signal);
    return respond(input, signal);
  };
  const parent = new AbortController(), redact = new Redactor();
  const early = new EarlyReview(store, root, parent.signal, ask, redact);
  const review = new DeliveryReview(store, root, parent.signal, ask, redact, early);
  t.after(async () => { early.close(); await store.close(); });
  const phase = async () => {
    const child = await store.newSession({ phaseParent: root.id, stageSource: root.id, phaseRole: "browser_agent",
      phaseSeq: 1, taskId: task.id, employeeId: root.employeeId, ownerId: root.ownerId, asyncCoordinator: true });
    await store.append(child.id, { role: "tool", name: "read", text: "配置已启用" });
    await recordPhaseInBrief(store, root.id, { phaseSession: child.id, seq: 1, role: "browser_agent", status: "completed",
      task: "核对", result: "配置已启用" });
    return child;
  };
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const tick = async (n = 3000) => {
    t.mock.timers.tick(n);
    // Drain the store worker as well as promises scheduled by each query.
    for (let i = 0; i < 10; i++) await store.session(root.id);
  };
  const notify = (session: Session, total: number, verified: number) => early.observe(session,
    [{ id: "c", name: "task_brief", arguments: { op: "coverage", items: [{ status: "verified" }] } }],
    [{ value: { total, verified, pending: total - verified } }]);
  const longPhase = async () => {
    const child = await phase();
    await store.append(child.id, { role: "tool", name: "read", text: "版本记录" });
    return child;
  };
  const inventory = async (size: number, count: number) => {
    const items = Array.from({length: size}, (_, i) => i < count ?
      { id: String(i), status: "verified", evidence: "value-" + i + "." } : { id: String(i) });
    const summary = buildCoverageSummary(await mainCoverage(store, root, task, { items }));
    notify(root, summary.total, summary.verified);
  };
  return { root, task, store, requests, finals, signals, early, review, phase, notify, tick, parent, longPhase, inventory,
    respond: (fn: typeof respond) => { respond = fn; } };
}

test("only a broad, still-open inventory at halfway can be sampled, once per source", async t => {
  const { root, store, requests, early, inventory, tick } = await fixture(t);
  for (let i = 0; i < 12; i++) await store.append(root.id, { role: "tool", name: "read", text: "value-" + i + "." });
  for (const [size, count] of [[6, 5], [11, 6], [14, 6]]) {
    await inventory(size, count);
    await tick();
    assert.equal(requests.length, 0);
    assert.equal(early.progress.pending, 0);
  }
  await inventory(14, 7);
  await tick(2999);
  assert.equal(requests.length, 0);
  await inventory(14, 8);
  await tick(1);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].receipts.length, 8);
  assert(requests[0].receipts.every((p: Proof) => p.covers?.length));
  await inventory(14, 11);
  await tick();
  assert.equal(requests.length, 1);
});

test("finishing an inventory before dispatch, a forged summary or a single source costs no call", async t => {
  const { root, store, requests, notify, inventory, tick } = await fixture(t);
  notify(root, 12, 6);
  await tick();
  await store.append(root.id, { role: "tool", name: "read", text: Array.from({length:12}, (_,i) => "value-"+i+".").join(" ") });
  await inventory(12, 6);
  await tick();
  assert.equal(requests.length, 0);
  await store.append(root.id, { role: "tool", name: "read", text: "value-6." });
  await inventory(12, 7);
  await inventory(12, 12);
  await tick();
  assert.equal(requests.length, 0);
});

test("a long report uses the full user scope, revisions invalidate its hints and final still runs", async t => {
  const { root, task, store, early, requests, finals, review, tick } = await fixture(t);
  task.text += "。具体约束".repeat(800) + "附版本日期";
  const supplement = "\n用户补充：首批数据保留旧版本\n" + "范围说明".repeat(600) + "\n用户补充：再查现版";
  task.lastSupplement = "再查现版";
  task.answer = supplement;
  addReviewReminder(task, "重试时请保留交付正文");
  for (const text of ["配置", "版本"]) await store.append(root.id, { role: "tool", name: "read", text });
  const text = report("引用 main#1 main#2");
  task.stepOutputs = [{ session: root.id, text, ref: 3 }];
  const publish = () => early.observe(root, [{ id: "step", name: "task_progress", arguments: { stepOutput: { text } } }],
    [{ value: { stepOutput: { ref: 3 } } }]);
  publish();
  await tick();
  publish();
  await tick();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].user, task.text);
  assert.equal(requests[0].supplement, supplement);
  task.answer = supplement.replace("旧版本", "测试版本");
  assert((await review.check(task, await store.messages(root.id), delivery)).passed);
  assert.equal(finals[0].prechecked, undefined);
});

test("only one precheck runs at a time and final preempts it and the queue", async t => {
  const { task, requests, finals, signals, early, review, longPhase, tick, respond } = await fixture(t);
  const children = await Promise.all([longPhase(), longPhase(), longPhase()]);
  let finish!: (text: string) => void;
  respond(async () => new Promise<string>(resolve => { finish = resolve; }));
  for (const child of children) early.phase(child.id, report("m1 m2"));
  await tick();
  assert.equal(requests.length, 1);
  assert.equal(early.progress.running, 1);
  assert.equal(early.progress.pending, 1);
  finish(gap);
  await tick(0);
  assert.equal(requests.length, 2);
  assert.match(early.notice(), /核实单位/);
  assert.equal(early.notice(), "");
  assert((await review.check(task, [], delivery)).passed);
  assert(!finals[0].prechecked);
  assert(signals.every(s => s.aborted));
  finish(gap);
  await tick();
  assert.equal(early.notice(), "");
  assert.equal(requests.length, 2);
});

test("failed, cancelled, foreign and fabricated prechecks never prove delivery or trigger retries", async t => {
  const { root, task, requests, finals, early, review, longPhase, tick, respond, store } = await fixture(t);
  const child = await longPhase();
  const foreign = await store.newSession({ phaseParent: root.id, phaseRole: "code_agent", ownerId: "other", taskId: task.id });
  for (const text of ["other", "data"]) await store.append(foreign.id, { role: "tool", name: "read", text });
  early.phase(foreign.id, report("m1 m2"));
  await tick();
  assert.equal(requests.length, 0);
  respond(async () => { throw new DOMException("timeout", "TimeoutError"); });
  early.phase(child.id, report("m1 m2"));
  await tick();
  early.phase(child.id, report("m1 m2"));
  await tick();
  assert.equal(requests.length, 1);
  respond(async () => JSON.stringify({ passed: true, basis: "receipts", refs: ["main#99"], missing: [] }));
  early.phase((await longPhase()).id, report("m1 m2"));
  await tick();
  assert.equal(requests.length, 2);
  assert.equal(early.notice(), "");
  await review.check(task, [], delivery);
  assert.equal(finals[0].prechecked, undefined);
});

test("ordinary reads, successful or failed checks and bookkeeping never schedule model prechecks", async t => {
  const { root, task, requests, finals, early, review, tick, store } = await fixture(t);
  const calls = ["read", "task_progress", "task_brief", "bash"].map(name => ({ id: name, name, arguments: { command: "npm test" } }));
  early.observe(root, calls, calls.map(c => ({ value: "ok", error: c.name === "bash" })));
  await tick();
  assert.equal(requests.length, 0);
  const rows: Message[] = [{ role: "assistant", calls: [calls[3]] }, { role: "tool", name: "bash", callId: "bash", text: '{"exitCode":0}' }];
  for (const row of rows) await store.append(root.id, row);
  early.observe(root, [calls[3]], [{ value: { exitCode: 0 } }]);
  await tick();
  assert.equal(requests.length, 0);
  assert.equal(early.progress.pending, 0);
  early.observe(root, [{ name: "edit", id: "e", arguments: {} }], [{ value: "ok" }]);
  await review.check(task, await store.messages(root.id), delivery);
  assert.equal(finals[0].prechecked, undefined);
});

test("unproven step artifacts and duplicates do not rerun; a corrected final report can still be refused", async t => {
  const { root, task, store, requests, early, tick, parent } = await fixture(t);
  await store.append(root.id, { role: "tool", name: "read", text: "库存 100" });
  task.stepOutputs = [2, 3].map(ref => ({ ref, session: root.id, text: "报告" + ref }));
  const publish = (ref: number, duplicate = false) => early.observe(root,
    [{ name: "task_progress", id: "c", arguments: {} }], [{ value: { stepOutput: { ref, duplicate } } }]);
  publish(2);
  publish(3);
  await tick();
  publish(3, true);
  await tick();
  assert.equal(requests.length, 0);
  let final: any;
  const finalReview = new DeliveryReview(store, root, parent.signal, async raw => {
    final = JSON.parse(raw);
    return gap;
  }, new Redactor(), early);
  const result = await finalReview.check(task, await store.messages(root.id), { ...delivery, body: "库存 100 吨" });
  assert(!result.passed);
  assert.equal(final.proposal.body, "库存 100 吨");
  assert.equal(final.prechecked, undefined);
  assert.deepEqual(result.missing, ["核实单位"]);
});

test("the two-source cap counts failures, survives a resume and keeps stale judgments out", async t => {
  const { store, task, root, parent, early, longPhase, tick, respond, requests } = await fixture(t);
  const a = await longPhase(), b = await longPhase(), c = await longPhase();
  respond(async () => { throw Error("outage"); });
  early.phase(a.id, report("m1 m2"));
  await tick();
  await early.close();
  const resumed = new EarlyReview(store, root, parent.signal, async () => {
    task.revision = 1;
    requests.push("new");
    return gap;
  }, new Redactor());
  await resumed.restore();
  for (const { id } of [a, b, c]) {
    resumed.phase(id, report("m1 m2"));
    await tick();
  }
  assert.equal(requests.length, 2);
  assert.equal(resumed.notice(), "");
  assert.equal(resumed.progress.checkedReceipts, 0);
  await resumed.close();
});

test("30 browser pages alone cost no review, a grounded phase conclusion costs one, and final sees new contradictions", async t => {
  const { task, store, requests, finals, early, review, phase, tick } = await fixture(t);
  const child = await phase();
  const visit = (name: string, page: object, extra: Partial<Message> = {}) =>
    store.append(child.id, { role: "tool", name, text: JSON.stringify(page), ...extra });
  const one = "https://example.test/one", two = "https://example.test/two";
  const first = await visit("browser_view", { tab: "a", url: one, text: "Alpha version 1214" });
  const second = await visit("browser_view", { tab: "b", url: two, text: "Beta version 1214" });
  await visit("browser_view", { tab: "bad", url: one, text: "invisible" }, { error: true });
  for (let n = 0; n < 28; n++) {
    await visit("browser_view", { tab: "c", url: "https://example.test/" + n, text: "Unclassified " + n });
    await tick();
  }
  assert.equal(requests.length, 0);
  const refs = [first, second].map(row => child.id + "#" + row.seq);
  const result = report("核对了两个版本 " + refs.join(" "));
  early.phase(child.id, result);
  await tick(2999);
  assert.equal(requests.length, 0);
  await tick(1);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].result, result);
  assert.deepEqual(requests[0].receipts.map((p: any) => p.ref), refs);
  assert(!JSON.stringify(requests[0]).includes("invisible"));
  early.phase(child.id, result);
  await tick();
  assert.equal(requests.length, 1);
  const changed = await visit("browser_view", { tab: "a", url: one, text: "Alpha version 1214 withdrawn" });
  assert((await review.check(task, [], { ...delivery, body: "Alpha version 1214 withdrawn " + child.id + "#" + changed.seq + " earlier " + refs[0] })).passed);
  const ref = child.id + "#" + changed.seq;
  assert(finals[0].prechecked.includes(refs[0]));
  assert(!finals[0].prechecked.includes(ref));
  assert(finals[0].receipts.some((p: any) => p.ref === ref && JSON.stringify(p).includes("withdrawn")));
});

test("a report needs length and at least two real sources, even if the author claims more", async t => {
  const { store, early, phase, tick, requests } = await fixture(t);
  const child = await phase();
  early.phase(child.id, report("m1 m2"));
  await tick();
  await store.append(child.id, { role: "tool", name: "read", text: "第二条" });
  early.phase(child.id, "m1 m2");
  await tick();
  early.phase(child.id, report("无引用"));
  await tick();
  assert.equal(requests.length, 0);
  early.phase(child.id, report("m1 m2"));
  await tick();
  assert.equal(requests.length, 1);
});

test("supplements cancel queued work and discard stale precheck results", async t => {
  const { early, longPhase, tick, requests, respond, signals } = await fixture(t);
  let finish!: (text: string) => void;
  respond(async () => new Promise<string>(resolve => { finish = resolve; }));
  for (const child of [await longPhase(), await longPhase()]) early.phase(child.id, report("m1 m2"));
  await tick();
  early.invalidate();
  finish(gap);
  await tick();
  assert(signals[0].aborted);
  assert.equal(requests.length, 1);
  assert.equal(early.progress.pending, 0);
  assert.equal(early.notice(), "");
});

test("stopped phase, superseding coverage and stale frame cannot add hints in flight", async t => {
  const { root, store, task, early, phase, tick, respond, requests } = await fixture(t);
  const child = await phase();
  const reached = await store.append(child.id, { role: "tool", name: "read", text: "current source" });
  task.cycleBoundarySeq = 0;
  let finish!: () => void;
  respond(async input => new Promise(resolve => { finish = () => resolve(accept(input)); }));
  early.phase(child.id, report("m1 " + child.id + "#" + reached.seq));
  await tick();
  assert.equal(requests.length, 1);
  await store.clearSessionHistory(child.id);
  finish();
  await tick(0);
  assert.equal(early.progress.checkedReceipts, 0);
  assert.equal(early.notice(), "");
});

test("a helper write keeps remote receipts through a host resume, never local checks or a final verdict", async t => {
  const { task, store, root, parent, early, phase, tick, review } = await fixture(t);
  const child = await phase();
  for (const url of ["https://example.test/ver", "http://localhost:3000/ver"]) {
    await store.append(child.id, { role: "tool", name: "browser_view",
      text: JSON.stringify({ tab: "x", url, text: "version 5" }) });
  }
  early.phase(child.id, report("version 5 m2 m3"));
  await tick();
  assert.equal(early.progress.checkedReceipts, 2);
  early.observe(root, [{ name: "write", id: "e", arguments: { path: ".tmp/check.py" } }], [{ value: "ok" }]);
  assert.equal(early.progress.checkedReceipts, 1);
  assert.equal(early.progress.invalidatedReceipts, 1);
  const attempts: ReviewAttempt[] = [];
  await review.check(task, [], delivery, attempts);
  assert.equal(attempts[0].precheckResult, "checked");
  assert.equal(attempts[0].verifiedReceipts, 2);
  assert.equal(attempts[1].reusedReceipts, 1);
  await early.close();
  addReviewReminder(task, "上次正文已保存，请重提交付");
  const finals: any[] = [];
  const ask: ReviewRequest = async raw => { finals.push(JSON.parse(raw)); return gap; };
  const restore = async () => {
    const fresh = new EarlyReview(store, root, parent.signal, ask, new Redactor());
    await fresh.restore();
    return fresh;
  };
  const restored = await restore();
  assert.equal(restored.progress.restoredReceipts, 1);
  const resumed = new DeliveryReview(store, root, parent.signal, ask, new Redactor(), restored);
  assert.equal((await resumed.check(task, [], delivery)).passed, false);
  assert.deepEqual(finals[0].prechecked, [child.id + "#2"]);
  await restored.close();

  const rows: Message[] = [{ role: "tool", name: "task_complete", seq: 20, error: true,
    text: JSON.stringify({ code: "delivery_evidence_missing", missing: ["核实单位"] }) }];
  const retry = await restore();
  assert.equal(retry.priorGaps(task, [{ ...rows[0], text: rows[0].text!.replace("单位", "地址") }]), undefined);
  await new DeliveryReview(store, root, parent.signal, ask, new Redactor(), retry)
    .check(task, rows, { ...delivery, body: "补充单位" });
  assert.deepEqual(finals[1].priorGaps, ["核实单位"]);
  await retry.close();
  task.revision = 1;
  const amended = await restore();
  assert.equal(amended.progress.restoredReceipts, 0);
  assert.equal(amended.priorGaps(task, rows), undefined);
  await amended.close();
  task.revision = 0;
  await store.clearSessionHistory(root.id);
  const empty = await restore();
  assert.equal(empty.progress.restoredReceipts, 0);
  assert.equal(empty.priorGaps(task, rows), undefined);
  await empty.close();
});

test("an edit racing a batch cannot restore a stale read and changed raw observations miss", async t => {
  const { task, store, root, parent, early, phase, tick, respond } = await fixture(t);
  const child = await phase();
  const page = { tab: "a", url: "https://example.test/page", text: "a".repeat(320) + "v1" + "b".repeat(320) };
  await store.append(child.id, { role: "tool", name: "browser_view", text: JSON.stringify(page) });
  let finish!: () => void;
  respond(async input => new Promise(resolve => { finish = () => resolve(accept(input)); }));
  early.phase(child.id, report("check " + child.id + "#1 " + child.id + "#2"));
  await tick();
  early.observe(root, [{ name: "edit", id: "e", arguments: {} }], [{ value: "ok" }]);
  finish();
  await tick(0);
  assert.equal(early.progress.checkedReceipts, 1);
  const inputs: any[] = [];
  const review = new DeliveryReview(store, root, parent.signal, async raw => {
    inputs.push(JSON.parse(raw)); return accept(inputs.at(-1));
  }, new Redactor(), early);
  await review.check(task, [], delivery);
  assert.deepEqual(inputs[0].prechecked, [child.id + "#2"]);
  const messages = store.sharedMessages.bind(store);
  store.sharedMessages = async id => {
    const data = await messages(id);
    return id !== child.id ? data : { ...data, rows: data.rows.map(m => ({ ...m, text: m.text?.replace("v1", "v2") })) };
  };
  await review.check(task, [], delivery);
  assert.equal(inputs.length, 2);
  assert.equal(inputs[1].prechecked, undefined);
});

test("a resumed parallel review reuses only the completed and unchanged receipt-backed section", async t => {
  const { root, store, task, parent } = await fixture(t);
  const rows: Message[] = [{ role: "tool", seq: 1, name: "read", text: "inventory" }];
  const proposal = { ...delivery, body: "a".repeat(16000) + "b".repeat(2000) };
  const calls: number[] = [];
  let fail = true;
  const run = async (body = proposal.body) => {
    const ask: ReviewRequest = async raw => {
      const input = JSON.parse(raw);
      calls.push(input.section.index);
      if (fail && input.section.index === 2) {
        await new Promise(resolve => setImmediate(resolve));
        throw Error("outage");
      }
      return accept(input);
    };
    const early = new EarlyReview(store, root, parent.signal, ask, new Redactor());
    await early.restore();
    const attempts: ReviewAttempt[] = [];
    const result = await new DeliveryReview(store, root, parent.signal, ask, new Redactor(), early)
      .check(task, rows, { ...proposal, body }, attempts);
    await early.close();
    return { result, attempts };
  };
  assert(!(await run()).result.passed);
  addReviewReminder(task, "用户要求重试复核。");
  fail = false;
  const retry = await run(proposal.body + "修订第二段");
  assert(retry.result.passed);
  assert.deepEqual(calls.splice(0), [1, 2, 2]);
  assert.deepEqual(retry.attempts.map(r => r.outcome), ["reused", "received"]);
  fail = true;
  await run();
  rows[0].text = "inventory changed";
  await run();
  task.revision = 1;
  await run();
  task.answer = "补充新要求";
  await run();
  assert.deepEqual(calls, [1, 2, 1, 2, 1, 2, 1, 2]);
});

function recordTools(store: Store, root: Session, early: EarlyReview) {
  let next = 0;
  return async (name: string, args: Record<string, unknown>, value: Record<string, unknown>,
    commandReceipt?: Message["commandReceipt"]) => {
    const call = { id: "call-" + ++next, name, arguments: args };
    await store.append(root.id, { role: "assistant", calls: [call] });
    const row = await store.append(root.id, { role: "tool", name, callId: call.id, text: JSON.stringify(value), commandReceipt });
    early.observe(root, [call], [{ value }]);
    return "main#" + row.seq;
  };
}

test("foreground commands and polls still populate the deterministic ledger without model calls", async t => {
  const { root, store, early, tick, requests } = await fixture(t);
  const record = recordTools(store, root, early);
  const ledger = async () => buildCodeCheckpointLedger(await store.messages(root.id), new Redactor(), true);
  for (let n = 0; n < 16; n++) {
    await record("bash", { command: "npm test" }, { exitCode: 0, output: "done " + n });
    await tick();
  }
  const launch = (command: string, job: number) => record("bash", { command, background:true },
    { running:true, jobId:job }, { job, running:true, identity:"boot:" + job });
  await launch("npm run lint", 12);
  await launch("uname", 16);
  await record("bash_poll", { job_id:16 }, { jobId:12, exitCode:0 }, { job:16, exit:0, identity:"boot:16" });
  assert.deepEqual((await ledger()).passedChecks, ["npm test"]);
  await record("bash_poll", { job_id:12 }, { jobId:16, exitCode:0 }, { job:12, exit:0, identity:"boot:12" });
  assert.deepEqual((await ledger()).passedChecks.sort(), ["npm run lint", "npm test"]);
  await launch("npm run build", 19);
  await record("bash_poll", { job_id:19 }, { jobId:19, exitCode:0 }, { job:19, exit:0, identity:"new:19" });
  assert.equal((await ledger()).passedChecks.length, 2);
  await record("bash", { command: "npm test" }, { exitCode: 1 });
  assert.deepEqual((await ledger()).passedChecks, ["npm run lint"]);
  await record("edit", { path:"app.ts" }, { ok:true });
  assert.deepEqual((await ledger()).passedChecks, []);
  await tick();
  assert.equal(requests.length, 0);
  assert.equal(early.progress.pending, 0);
});

for (const kind of ["profile", "workKind", "promoted"] as const) {
  test("coding tasks bypass even large inventories and long reports: " + kind, async t => {
    const { task, root, store, early, review, requests, finals, longPhase, inventory, tick } = await fixture(t);
    if (kind === "promoted") await store.save(CODING_ADVISER_GATE_KIND, root.id, {kind:"coding"});
    else task[kind] = "coding";
    for (let i = 0; i < 12; i++) await store.append(root.id, { role: "tool", name: "read", text: "value-" + i + "." });
    await inventory(12, 6);
    early.phase((await longPhase()).id, report("m1 m2"));
    await tick();
    await tick();
    assert.equal(requests.length, 0);
    await mainCoverage(store, root, task, { items: Array.from({length: 12}, (_,i) =>
      ({ id: String(i), status: "verified", evidence: "value-" + i + "." })), review: "核对全部字段" });
    await review.check(task, await store.messages(root.id), delivery);
    assert.equal(finals.length, 1);
    assert.equal(finals[0].prechecked, undefined);
  });
}

test("an in-flight sample becomes unusable when a task switches to coding", async t => {
  const { root, store, early, longPhase, tick, respond } = await fixture(t);
  respond(async () => {
    await store.save(CODING_ADVISER_GATE_KIND, root.id, {kind:"coding"});
    return gap;
  });
  early.phase((await longPhase()).id, report("m1 m2"));
  await tick();
  assert.equal(early.notice(), "");
  assert.equal(early.progress.checkedReceipts, 0);
});

test("partial precheck keeps only explicitly verified rows, retains gaps and still audits the final report", async t => {
  const { task, store, requests, finals, early, review, phase, tick, respond } = await fixture(t);
  const child = await phase();
  const target = JSON.stringify({ value: { rows: "R".repeat(2300), metricCount: 18, locale: "en-GB" } });
  await store.append(child.id, { role: "tool", name: "browser_eval", text: target });
  await store.append(child.id, { role: "tool", name: "browser_eval", text: '{"value":"other"}' });
  respond(async packet => JSON.stringify({ passed: false, basis: "receipts", refs: [child.id.slice(0, 4)+"#3"],
    verifiedRefs: [packet.receipts.find((p: Proof) => p.ref === child.id+"#2").cite], missing: ["另一个筛选项缺证据"] }));
  early.phase(child.id, report("m2 的 metricCount 是 18，m3 是筛选结果"));
  await tick();
  assert.equal(requests[0].receipts.find((p: Proof) => p.ref === child.id+"#2").result, target);
  assert.equal(early.progress.checkedReceipts, 1);
  assert.match(early.notice(), /缺证据/);
  assert((await review.check(task, [], delivery)).passed);
  assert.equal(finals.length, 1);
  assert.deepEqual(finals[0].prechecked, [child.id+"#2"]);
});

test("selected precheck can reuse an exact verified conclusion, never grant delivery or carry it past a conflict", async t => {
  const { task, store, early, review, longPhase, tick, requests, finals, respond } = await fixture(t);
  const child = await longPhase();
  const fact = "配置已启用";
  const ref = child.id + "#1";
  respond(async input => JSON.stringify({ ...JSON.parse(accept(input)), verifiedClaims: [
    { text: fact, refs: [input.receipts.find((p: any) => p.ref === ref).cite] },
    { text: "版本已发布", refs: ["R99"] },
  ] }));
  early.phase(child.id, report("m1 m2\n" + fact));
  await tick();
  assert.equal(requests.length, 1);
  const draft = { ...delivery, body: fact + "\n版本仍待确认" };
  assert((await review.check(task, [], draft)).passed);
  assert.deepEqual(finals[0].unchangedClaims, [{ text: fact, refs: [ref] }]);
  assert.equal(finals[0].proposal.body, draft.body);
  await store.append(child.id, { role: "tool", name: "read", text: "修正记录：配置已关闭" });
  await review.check(task, [], draft);
  assert.equal(finals.length, 2);
  assert.equal(finals[1].unchangedClaims, undefined);
  assert(finals[1].receipts.some((r: any) => r.result.includes("配置已关闭")));
  assert.equal(requests.length, 1);
});
