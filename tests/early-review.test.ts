import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { EarlyReview } from "../server/core/early-review";
import { addReviewReminder, DeliveryReview, type Proof } from "../server/core/delivery-review";
import type { ReviewAttempt, ReviewRequest } from "../server/core/review-requests";
import { mainCoverage, openPhaseCoverage, recordPhaseInBrief } from "../server/core/phase-context";
import { Store, type Message, type Session } from "../server/core/store";
import type { Task } from "../server/core/employee";
import { Redactor } from "../server/core/util";

const delivery = { summary: "核对", body: "核实配置", evidence: "已读取", files: [], waived: [] };
const accept = (input: any) => JSON.stringify({ passed: true, basis: "receipts", missing: [],
  refs: input.receipts.filter((p: any) => p.ok).map((p: any) => p.ref) });
const gap = JSON.stringify({ passed: false, basis: "receipts", refs: [], missing: ["核实单位"] });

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
  const notify = (session: Session) => early.observe(session, [{ id: "c", name: "task_brief", arguments: {
    op: "coverage", items: [{ status: "verified" }] } }], [{ value: { verified: 1 } }]);
  return { root, task, store, requests, finals, signals, early, review, phase, notify, tick, parent,
    respond: (fn: typeof respond) => { respond = fn; } };
}

test("phase and coverage merge once, grounded in visible text, final still requires a fresh verdict", async t => {
  const { task, store, requests, finals, early, review, phase, notify, tick } = await fixture(t);
  const child = await phase();
  const inv = (await openPhaseCoverage(store, child, task, true, 0))!;
  const url = "/api/files/page.jpg";
  await store.append(child.id, { role: "tool", name: "browser_view", text: JSON.stringify({
    url: "https://example.test/versions", text: "other ".repeat(120) + "Version 4.9 verified", images: [url],
  }) });
  await inv.update({ items: [{ id: "版本", status: "verified", evidence: url }], review: "核对版本" });
  notify(child);
  await tick(1200);
  early.phase(child.id, "页面写明「Version 4.9」");
  await tick(1799);
  assert.equal(requests.length, 0);
  await tick(1);
  assert.equal(requests.length, 1);
  assert.match(requests[0].receipts[0].result.text, /Version 4.9/);
  assert.equal(requests[0].receipts[0].covers[0].quote, url);
  assert.equal(finals.length, 0);
  const attempts: ReviewAttempt[] = [];
  assert((await review.check(task, [], delivery, attempts)).passed);
  assert.equal(finals.length, 1);
  assert(finals[0].prechecked.includes(child.id + "#2"));
  assert.equal(finals[0].proposal.body, delivery.body);
  assert(attempts[0].precheck);
  assert(attempts[1].reusedReceipts);
  assert.equal(early.notice(), "");
});

test("delta checks only new evidence, duplicate updates do not call a model and new requirements invalidate results", async t => {
  const { root, task, store, requests, finals, review, notify, tick } = await fixture(t);
  task.text += "。具体约束".repeat(800) + "附版本日期";
  const supplement = "\n用户补充：首批数据保留旧版本\n" + "范围说明".repeat(600) + "\n用户补充：再查现版";
  task.lastSupplement = "再查现版";
  task.answer = supplement;
  addReviewReminder(task, "重试时请保留交付正文");
  const add = async (id: string) => {
    await store.append(root.id, { role: "tool", name: "read", text: id });
    await mainCoverage(store, root, task, { items: [{ id, status: "verified", evidence: id }], review: "检查范围" });
    notify(root);
    await tick();
  };
  await add("配置");
  notify(root);
  await tick();
  await add("版本");
  assert.deepEqual(requests.map(r => r.receipts.map((p: any) => p.ref)), [["main#1"], ["main#2"]]);
  assert(requests.every(r => r.user === task.text && r.supplement === supplement));
  // A change in an earlier amendment must invalidate the reviewed observations
  // even if a restored task has the same revision and last supplement.
  task.answer = supplement.replace("旧版本", "测试版本");
  assert((await review.check(task, await store.messages(root.id), delivery)).passed);
  assert.equal(finals[0].prechecked, undefined);
});

test("at most two reviews run concurrently; final preempts hung requests without waiting or reusing them", async t => {
  const { task, requests, finals, signals, early, review, phase, tick, respond } = await fixture(t);
  const children = await Promise.all([phase(), phase(), phase()]);
  let finish!: (text: string) => void;
  respond(async () => new Promise<string>(resolve => { finish = resolve; }));
  for (const child of children) early.phase(child.id, "核查结果");
  await tick();
  assert.equal(requests.length, 2);
  finish(gap);
  await tick(0);
  assert.equal(requests.length, 3);
  assert.match(early.notice(), /核实单位/);
  assert.equal(early.notice(), "");
  assert((await review.check(task, [], delivery)).passed);
  assert(!finals[0].prechecked);
  assert(signals.every(s => s.aborted));
  finish(gap);
  await tick();
  assert.equal(early.notice(), "");
});

test("failed, cancelled, foreign and fabricated reviews never provide proof or create a waiting loop", async t => {
  const { root, task, requests, finals, early, review, phase, tick, parent, respond, store } = await fixture(t);
  const child = await phase();
  const foreign = await store.newSession({ phaseParent: root.id, phaseRole: "code_agent", ownerId: "other", taskId: task.id });
  await store.append(foreign.id, { role: "tool", name: "read", text: "secret" });
  early.phase(foreign.id, "other");
  respond(async () => { throw new DOMException("timeout", "TimeoutError"); });
  early.phase(child.id, "first");
  await tick();
  assert.equal(requests.length, 1);
  respond(async () => JSON.stringify({ passed: true, basis: "receipts", refs: ["main#99"], missing: [] }));
  await store.append(child.id, { role: "tool", name: "read", text: "new source" });
  early.phase(child.id, "changed " + child.id + "#2");
  await tick();
  assert.equal(requests.length, 2);
  assert.equal(early.notice(), "");
  await review.check(task, [], delivery);
  assert.equal(finals[0].prechecked, undefined);
  early.phase(child.id, "new");
  parent.abort();
  await tick();
  assert.equal(requests.length, 2);
});

test("ordinary reads, failed checks and bookkeeping never schedule a review, and writes invalidate checked code", async t => {
  const { root, task, requests, finals, early, review, tick, store } = await fixture(t);
  const calls = ["read", "task_progress", "task_brief", "bash"].map(name => ({ id: name, name, arguments: { command: "npm test" } }));
  early.observe(root, calls, calls.map(c => ({ value: "ok", error: c.name === "bash" })));
  await tick();
  assert.equal(requests.length, 0);
  const rows: Message[] = [{ role: "assistant", calls: [calls[3]] }, { role: "tool", name: "bash", callId: "bash", text: '{"exitCode":0}' }];
  for (const row of rows) await store.append(root.id, row);
  early.observe(root, [calls[3]], [{ value: { exitCode: 0 } }]);
  await tick();
  assert.equal(requests.length, 1);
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
  assert.equal(requests.length, 1);
  assert.equal(requests[0].result, "报告2");
  let final: any;
  const finalReview = new DeliveryReview(store, root, parent.signal, async raw => {
    final = JSON.parse(raw);
    return gap;
  }, new Redactor(), early);
  const result = await finalReview.check(task, await store.messages(root.id), { ...delivery, body: "库存 100 吨" });
  assert(!result.passed);
  assert.equal(final.proposal.body, "库存 100 吨");
  assert.deepEqual(final.prechecked, ["main#1"]);
  assert.deepEqual(result.missing, ["核实单位"]);
});

test("prechecks have a per-run cost cap, no automatic retries and no cross-revision hints", async t => {
  const { task, store, early, phase, tick, respond, requests } = await fixture(t);
  const child = await phase();
  respond(async () => { task.revision = (task.revision || 0) + 1; return gap; });
  for (let n = 0; n < 19; n++) {
    const row = await store.append(child.id, { role: "tool", name: "read", text: "fresh result " + n });
    early.phase(child.id, "revision-" + n + " " + child.id + "#" + row.seq);
    await tick();
  }
  assert.equal(early.notice(), "");
  assert.equal(requests.length, 16);
  assert.equal(early.progress.checkedReceipts, 0);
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
  const result = "核对了两个版本 " + refs.join(" ");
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

test("disjoint conclusions from one source run concurrently, overlapping refs wait and contradictions get rechecked", async t => {
  const { root, store, task, requests, early, tick, respond } = await fixture(t);
  const finish: (() => void)[] = [];
  respond(async input => new Promise(resolve => { finish.push(() => resolve(accept(input))); }));
  const publish = (ref: number) => early.observe(root, [{ name: "task_progress", id: "publish", arguments: {} }],
    [{ value: { stepOutput: { ref } } }]);
  const add = async (text: string, claim: string, cite?: number) => {
    const observation = await store.append(root.id, { role: "tool", name: "read", text });
    const report = await store.append(root.id, { role: "assistant", text: claim });
    task.stepOutputs = [...(task.stepOutputs || []), { ref: report.seq!, session: root.id,
      text: claim + " main#" + (cite ?? observation.seq) }];
    publish(report.seq!);
    return observation.seq!;
  };
  const a = await add("A has 7 items", "A: 7 items");
  const b = await add("B has 9 items", "B: 9 items");
  const again = await store.append(root.id, { role: "assistant", text: "A: 17 items" });
  task.stepOutputs = [...task.stepOutputs!, { ref: again.seq!, session: root.id, text: "A: 17 items main#" + a }];
  publish(again.seq!);
  await tick();
  assert.equal(requests.length, 2);
  assert.deepEqual(requests.map(r => r.receipts.map((p: any) => p.ref)).sort(), [["main#" + a], ["main#" + b]]);
  const first = requests.findIndex(r => r.result.startsWith("A: 7"));
  const other = 1 - first;
  finish[other]();
  await tick(0);
  assert.equal(requests.length, 2); // Free global capacity, but the same proof is still leased.
  finish[first]();
  await tick(0);
  assert.equal(requests.length, 3);
  assert.match(requests[2].result, /17 items/);
  assert.equal(early.progress.checkedReceipts, 2);
  early.invalidate();
  finish[2]();
  await tick(0);
  assert.equal(early.progress.checkedReceipts, 0);
});

test("new production coverage items can use both review slots within the same expert while a repeat does not", async t => {
  const { task, store, early, phase, tick, respond, requests } = await fixture(t);
  const child = await phase();
  const inventory = (await openPhaseCoverage(store, child, task, true, 0))!;
  const finish: (() => void)[] = [];
  respond(async input => new Promise(resolve => { finish.push(() => resolve(accept(input))); }));
  const record = async (id: string, refreshOnly = false) => {
    const quote = "verified value of " + id;
    if (!refreshOnly) await store.append(child.id, { role: "tool", name: "browser_view",
      text: JSON.stringify({ tab:id, url:"https://example.test/" + id, text:quote }) });
    const item = { id, status: "verified", evidence: quote };
    await inventory.update({ items: [item] });
    early.observe(child, [{ id:"coverage", name:"task_brief", arguments:{ op:"coverage", items:[item] } }], [{ value:{ ok:true } }]);
    await tick();
  };
  await record("A");
  await record("B");
  assert.equal(requests.length, 2);
  assert.deepEqual(requests.map(r => r.receipts.map((p: any) => p.covers[0].id)), [["A"], ["B"]]);
  await record("A", true);
  finish[1]();
  await tick(0);
  assert.equal(requests.length, 2);
  finish[0]();
  await tick(0);
  assert.equal(requests.length, 2);
  assert.equal(early.progress.checkedReceipts, 2);
});

test("stopped phase, superseding coverage and stale frame cannot add hints in flight", async t => {
  const { root, store, task, early, phase, tick, respond, requests } = await fixture(t);
  const child = await phase();
  const reached = await store.append(child.id, { role: "tool", name: "read", text: "current source" });
  task.cycleBoundarySeq = 0;
  let finish!: () => void;
  respond(async input => new Promise(resolve => { finish = () => resolve(accept(input)); }));
  early.phase(child.id, "current " + child.id + "#" + reached.seq);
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
  early.phase(child.id, "version 5");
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
  early.phase(child.id, "check " + child.id + "#1 " + child.id + "#2");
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

test("debounced checks review only newly completed check commands and their matching polls", async t => {
  const { root, store, early, tick, requests } = await fixture(t);
  const record = recordTools(store, root, early);
  const finished = { exitCode: 0, output: "done" };
  const first = await record("bash", { command: "npm test" }, finished);
  await record("bash", { command: "ls" }, finished);
  await record("bash", { command: "npm run lint", background: true }, { running: true, jobId: 19 });
  await record("bash", { command: "uname", background: true }, { running: true, jobId: 23 });
  await record("bash_poll", { job_id: 23 }, { ...finished, jobId: 23 });
  const second = await record("bash_poll", { job_id: 19 }, { ...finished, jobId: 19 });
  await tick();
  assert.deepEqual(requests.map(r => r.receipts.map((p: any) => p.ref).sort()), [[first, second].sort()]);
  assert.deepEqual(requests[0].checks.sort(), ["npm run lint", "npm test"]);

  await record("bash", { command: "pwd" }, finished);
  await record("bash_poll", { job_id: 99 }, { ...finished, jobId: 99 });
  await tick();
  assert.equal(requests.length, 1);
});

test("identical check results save a request without granting a new receipt or skipping changed checks", async t => {
  const { root, task, store, early, review, tick, requests, finals } = await fixture(t);
  const record = recordTools(store, root, early);
  const args = { command: "npm test", target: "client", clientId: "one" };
  const scope = { workspace: "project", cwd: "root", assigned: true, windows: false };
  const output = "x".repeat(500) + "one" + "y".repeat(500);
  let job = 0;
  const check = async (arguments_ = args, text = output, workspace = scope.workspace) => {
    const ref = await record("bash", arguments_, { exitCode: 0, output: text },
      { exit: 0, scope: { ...scope, workspace }, job: ++job, identity: "host:" + job });
    await tick();
    return ref;
  };
  const first = await check();
  const duplicate = await check();
  assert.equal(requests.length, 1);
  assert.equal(early.progress.checkedReceipts, 1);
  await review.check(task, await store.messages(root.id), { ...delivery, evidence: [first, duplicate].join(" ") });
  assert.deepEqual(finals[0].prechecked, [first]);

  const otherClient = await check({ ...args, clientId: "two" });
  const otherWorkspace = await check(args, output, "other-project");
  const otherCommand = await check({ ...args, command: "npm test -- two" });
  const changedResult = await check(args, output.replace("one", "two"));
  await record("edit", { path: "app.ts" }, { ok: true });
  const afterEdit = await check();
  await record("bash", { command: "generate-config" }, { exitCode: 0 });
  const afterShell = await check();
  task.revision = 1;
  const afterRevision = await check();
  early.phase(root.id, "测试证明完整交付 " + afterRevision);
  await tick();
  assert.deepEqual(requests.map(r => r.receipts.map((p: any) => p.ref)),
    [first, otherClient, otherWorkspace, otherCommand, changedResult, afterEdit, afterShell, afterRevision, afterRevision].map(ref => [ref]));
});

test("an in-flight coverage repeat leaves the second slot free for new items in the same batch", async t => {
  const { root, task, store, early, notify, tick, requests, respond } = await fixture(t);
  const finish: (() => void)[] = [];
  respond(async input => new Promise(resolve => { finish.push(() => resolve(accept(input))); }));
  const cover = async (id: string) => {
    await store.append(root.id, { role: "tool", name: "read", text: id });
    await mainCoverage(store, root, task, { items: [{ id, status: "verified", evidence: id }] });
    notify(root); // An unspecified item id requests all verified entries, including the active one.
    await tick();
  };
  await cover("配置");
  await cover("版本");
  assert.deepEqual(requests.map(r => r.receipts.map((p: any) => p.ref)), [["main#1"], ["main#2"]]);
  assert.equal(early.progress.running, 2);
  for (const resolve of finish) resolve();
  await tick(0);
  assert.equal(early.progress.checkedReceipts, 2);
});

test("a failing rerun supersedes a check while its precheck is pending", async t => {
  const { root, store, early, tick, requests, respond } = await fixture(t);
  const record = recordTools(store, root, early);
  let finish!: () => void;
  respond(async input => new Promise(resolve => { finish = () => resolve(accept(input)); }));
  const args = { command: "npm test" };
  await record("bash", args, { exitCode: 0, output: "passed" });
  await tick();
  assert.equal(requests.length, 1);
  await record("bash", args, { exitCode: 1, output: "failed" });
  finish();
  await tick();
  assert.equal(requests.length, 1);
  assert.equal(early.progress.checkedReceipts, 0);
});

test("a failing rerun also revokes a completed hint without discarding unrelated checks", async t => {
  const { root, store, task, early, tick, review, finals } = await fixture(t);
  const record = recordTools(store, root, early);
  const first = await record("bash", { command:"npm test" }, { exitCode:0 });
  const lint = await record("bash", { command:"npm run lint" }, { exitCode:0 });
  await tick();
  assert.equal(early.progress.checkedReceipts, 2);
  const failed = await record("bash", { command:"npm test" }, { exitCode:1 });
  await review.check(task, await store.messages(root.id), delivery);
  assert.deepEqual(finals[0].prechecked, [lint]);
  assert(finals[0].receipts.some((p: any) => p.ref === first));
  assert(finals[0].receipts.some((p: any) => p.ref === failed && !p.ok));
});

test("repeated provider failures briefly suppress speculation without delaying final review or replaying the backlog", async t => {
  const { task, store, early, review, phase, tick, requests, finals, respond } = await fixture(t);
  const child = await phase();
  const update = async () => {
    const row = await store.append(child.id, { role:"tool", name:"read", text:"result " + requests.length });
    early.phase(child.id, "check " + child.id + "#" + row.seq);
    await tick();
  };
  respond(async () => { throw Error("provider outage"); });
  for (let i = 0; i < 6; i++) await update();
  assert.equal(requests.length, 2);
  assert.equal(early.progress.pending, 0);
  assert((await review.check(task, [], delivery)).passed);
  assert.equal(finals.length, 1);
  assert.equal(finals[0].prechecked, undefined);
  await tick(30000);
  assert.equal(requests.length, 2);
  respond(async input => accept(input));
  await update();
  assert.equal(requests.length, 3);
  assert.equal(early.progress.checkedReceipts, 1);
});

test("JSON in stdout cannot move a poll between commands or across host restarts", async t => {
  const { root, store, early, tick, requests } = await fixture(t);
  const record = recordTools(store, root, early);
  const launch = (command: string, job: number) => record("bash", { command, background:true },
    { running:true, jobId:job }, { job, running:true, identity:"boot:" + job });
  await launch("npm test", 12);
  await launch("uname", 16);
  await record("bash_poll", { job_id:16 }, { jobId:12, exitCode:0 }, { job:16, exit:0, identity:"boot:16" });
  await tick();
  assert.equal(requests.length, 0);
  const ref = await record("bash_poll", { job_id:12 }, { jobId:16, exitCode:0 }, { job:12, exit:0, identity:"boot:12" });
  await tick();
  assert.deepEqual(requests.map(r=>r.checks), [["npm test"]]);
  assert.equal(requests[0].receipts[0].ref, ref);
  await launch("npm run lint", 19);
  await record("bash_poll", { job_id:19 }, { jobId:19, exitCode:0 }, { job:19, exit:0, identity:"new:19" });
  await tick();
  assert.equal(requests.length, 1);
});

test("partial precheck keeps only explicitly verified rows, retains gaps and still audits the final report", async t => {
  const { task, store, requests, finals, early, review, phase, tick, respond } = await fixture(t);
  const child = await phase();
  const target = JSON.stringify({ value: { rows: "R".repeat(2300), metricCount: 18, locale: "en-GB" } });
  await store.append(child.id, { role: "tool", name: "browser_eval", text: target });
  await store.append(child.id, { role: "tool", name: "browser_eval", text: '{"value":"other"}' });
  respond(async packet => JSON.stringify({ passed: false, basis: "receipts", refs: [child.id.slice(0, 4)+"#3"],
    verifiedRefs: [packet.receipts.find((p: Proof) => p.ref === child.id+"#2").cite], missing: ["另一个筛选项缺证据"] }));
  early.phase(child.id, "m2 的 metricCount 是 18，m3 是筛选结果");
  await tick();
  assert.equal(requests[0].receipts.find((p: Proof) => p.ref === child.id+"#2").result, target);
  assert.equal(early.progress.checkedReceipts, 1);
  assert.match(early.notice(), /缺证据/);
  assert((await review.check(task, [], delivery)).passed);
  assert.equal(finals.length, 1);
  assert.deepEqual(finals[0].prechecked, [child.id+"#2"]);
});
