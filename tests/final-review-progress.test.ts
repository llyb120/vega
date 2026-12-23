import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { addReviewReminder, DeliveryReview } from "../server/core/delivery-review";
import type { ReviewAttempt, ReviewRequest } from "../server/core/review-requests";
import { buildCodeCheckpointLedger } from "../server/core/agent-phase";
import { REVIEW_LEDGER_KIND, Store, type Message, type Session } from "../server/core/store";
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
  const parent = new AbortController();
  t.after(() => store.close());
  return { store, root, task, parent };
}

test("only a final refusal matching the live receipt and reviewer can restore gaps after resume", async t => {
  const { store, root, task, parent } = await fixture(t);
  const rows: Message[] = [{role:"tool",seq:1,name:"read",text:"inventory"}];
  const inputs: any[] = [];
  const review = (model = "audit-model") => new DeliveryReview(store, root, parent.signal, async raw => {
    inputs.push(JSON.parse(raw));
    return gap;
  }, new Redactor(), model);
  await store.save(REVIEW_LEDGER_KIND, root.id, {receipts:[["main#1","stale"]],sampled:["old"],refusal:"stale"});
  const first = await review().check(task, rows, delivery);
  assert(!first.passed);
  assert.equal(inputs[0].priorGaps, undefined);
  assert.equal(inputs[0].prechecked, undefined);
  const saved = await store.object<any>(REVIEW_LEDGER_KIND, root.id);
  assert(saved.refusal && !saved.receipts && !saved.sampled && !JSON.stringify(saved).includes("核实单位"));
  const receipt = (missing: string[]) => JSON.stringify({code:"delivery_evidence_missing",missing});
  rows.push({role:"tool",seq:2,name:"task_complete",text:receipt(first.missing)});
  await review().check(task, rows, delivery);
  assert.deepEqual(inputs.at(-1).priorGaps, ["核实单位"]);
  rows[1].text = receipt(["modified"]);
  await review().check(task, rows, delivery);
  assert.equal(inputs.at(-1).priorGaps, undefined);
  rows[1].text = receipt(first.missing);
  const other = review("other-model");
  await other.check(task, rows, delivery);
  assert.equal(inputs.at(-1).priorGaps, undefined);
  await other.invalidateProgress();
  assert.equal(await store.object(REVIEW_LEDGER_KIND,root.id), undefined);
});

test("a resumed parallel review reuses only the completed and unchanged receipt-backed section", async t => {
  const { root, store, task, parent } = await fixture(t);
  const rows: Message[] = [{ role: "tool", seq: 1, name: "read", text: "inventory" }];
  const proposal = { ...delivery, body: "a".repeat(16000) + "b".repeat(2000) };
  const calls: number[] = [];
  let fail = true;
  const run = async (body = proposal.body, backup?: string) => {
    const ask: ReviewRequest = async raw => {
      const input = JSON.parse(raw);
      calls.push(input.section.index);
      if (fail && input.section.index === 2) {
        await new Promise(resolve => setImmediate(resolve));
        throw Error("outage");
      }
      return accept(input);
    };
    const attempts: ReviewAttempt[] = [];
    const result = await new DeliveryReview(store, root, parent.signal, ask, new Redactor(), "audit-model", backup)
      .check(task, rows, { ...proposal, body }, attempts);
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
  assert.deepEqual(calls.splice(0), [1, 2, 1, 2, 1, 2, 1, 2]);
  fail = false;
  await run(proposal.body, "new-backup");
  assert.deepEqual(calls, [1, 2], "changing the backup invalidates old section approvals");
});

function recordTools(store: Store, root: Session) {
  let next = 0;
  return async (name: string, args: Record<string, unknown>, value: Record<string, unknown>,
    commandReceipt?: Message["commandReceipt"]) => {
    const call = { id: "call-" + ++next, name, arguments: args };
    await store.append(root.id, { role: "assistant", calls: [call] });
    const row = await store.append(root.id, { role: "tool", name, callId: call.id, text: JSON.stringify(value), commandReceipt });
    return "main#" + row.seq;
  };
}

test("foreground commands and polls populate the deterministic ledger independently of the audit", async t => {
  const { root, store } = await fixture(t);
  const record = recordTools(store, root);
  const ledger = async () => buildCodeCheckpointLedger(await store.messages(root.id), new Redactor(), true);
  for (let n = 0; n < 16; n++) {
    await record("bash", { command: "npm test" }, { exitCode: 0, output: "done " + n });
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
});

test("a ten-page attachment checkpoints each page, resumes the same snapshot and never passes a rejected tail", async t => {
  const { root, store, task, parent } = await fixture(t);
  const rows: Message[] = [{ role:"tool", seq:1, name:"read", text:"inventory" }];
  const report = "a".repeat(15999) + "🌎" + "正文".repeat(69000) + "TAIL-GAP";
  const seen: string[] = [];
  const calls: number[] = [];
  let fail = true, checkpoint = "", largest = 0;
  const ask: ReviewRequest = async (raw, _signal, _retry, progress) => {
    const data = JSON.parse(raw);
    const page = data.section.index;
    calls.push(page);
    largest = Math.max(largest, raw.length + JSON.stringify(progress.turn?.history).length);
    if (page === 7 && fail) {
      checkpoint = JSON.stringify(await store.object(REVIEW_LEDGER_KIND, root.id));
      throw Error("interrupted");
    }
    seen[page - 1] = data.proposal.body;
    return data.proposal.body.includes("TAIL-GAP") ? gap : accept(data);
  };
  const run = () => {
    const review = new DeliveryReview(store, root, parent.signal, ask, new Redactor(), "audit");
    return review.check(task, rows, { ...delivery, body:"", files:review.files([
      { name:"report.md", data:Buffer.from(report), reviewPath:"/host/private" },
    ]) });
  };
  assert.equal((await run()).passed, false);
  assert.equal(JSON.parse(checkpoint).sections.length, 6);
  assert.doesNotMatch(checkpoint, /正文|TAIL-GAP|private|inventory/);
  fail = false;
  const outcome = await run();
  assert.equal(outcome.passed, false);
  assert.deepEqual(outcome.missing, ["核实单位"]);
  assert.deepEqual(calls, [1,2,3,4,5,6,7,7,8,9,10]);
  assert.equal(seen.join(""), report);
  assert(seen.every(x => Buffer.from(x).toString() === x));
  assert(largest < 26000, String(largest));
});

test("section can find an omitted receipt, page through the snapshot and continue on standby with identical history", async t => {
  const { root, store, task, parent } = await fixture(t);
  const redactor = new Redactor();
  redactor.add("secret-value");
  task.cycleBoundarySeq = 1;
  const rows: Message[] = Array.from({length:42}, (_, i) => ({
    role:"tool", seq:i+1, name:"read", text:i===0 ? "old-frame needle" : i===1 ?
      "z".repeat(10000) + "needle secret-value" : "inventory " + i,
  }));
  const calls: { input:string; history:string; backup?:string }[] = [];
  let found = "", ref = "";
  const ask: ReviewRequest = async (input, _signal, _retry, progress) => {
    const packet = JSON.parse(input);
    const history = JSON.stringify(progress.turn?.history);
    calls.push({input, history, backup:progress.backupModel});
    if (calls.length === 1) {
      assert(!packet.receipts.some((p:any) => p.ref === "main#2"));
      return "FIND needle";
    }
    if (calls.length === 2) {
      const [hit] = packet.snapshotRead.hits;
      found = hit.result;
      ref = hit.ref;
      return "READ main#2 0";
    }
    if (!progress.backupModel) throw Error("provider unavailable");
    if (calls.length === 4) return "READ main#2 4096";
    return JSON.stringify({ passed:true, basis:"receipts", refs:[ref], missing:[] });
  };
  const review = new DeliveryReview(store, root, parent.signal, ask, redactor, "primary", "standby");
  const verdict = await review.check(task, rows, delivery);
  assert(verdict.passed, JSON.stringify(verdict.missing));
  assert.deepEqual(verdict.refs, ["main#2"]);
  assert.match(found, /needle \[credential redacted\]/);
  assert.equal(calls.length,5);
  assert.equal(calls[4].backup,"standby");
  assert.equal(calls[3].backup,"standby");
  assert.equal(calls[2].history,calls[3].history);
  assert.equal(calls[2].input,calls[3].input);
  assert.match(calls[3].history,/FIND needle/);
  assert.doesNotMatch(JSON.stringify(calls),/old-frame|secret-value/);
});

test("invalid or repeated reads never become approvals, redirects or backup votes", async t => {
  const { root, store, task, parent } = await fixture(t);
  const rows: Message[] = [{ role:"tool", seq:1, name:"read", text:"a".repeat(9000) }];
  for (const command of ["READ ../../etc 0","READ main#2 0","READ P99 0","READ P1 0","FIND needle","READ main#1 0\n" + gap]) {
    const attempts: ReviewAttempt[] = [];
    const review = new DeliveryReview(store, root, parent.signal, async () => command, new Redactor(), "primary", "standby");
    const result = await review.check(task, rows, delivery, attempts);
    assert(!result.passed && "unavailable" in result && result.unavailable);
    assert.equal(attempts.at(-1)?.failure,"read_limit");
    assert(!attempts.some(a => a.backup));
    assert(attempts.length <= 2);
  }
});

test("answer-only review resumes after a restart but refreshes pages that consulted a changed passage", async t => {
  const { root, store, task, parent } = await fixture(t);
  let outage = true;
  const pages: number[] = [];
  const ask: ReviewRequest = async raw => {
    const input = JSON.parse(raw);
    if (input.section) {
      const page = input.section.index;
      pages.push(page);
      if (page === 1) return "READ P5 0";
      if (outage && page === 4) throw Error("interrupted");
    }
    return JSON.stringify({ passed:true, basis:"answer", refs:[], missing:[] });
  };
  const run = (tail: string) => new DeliveryReview(store,root,parent.signal,ask,new Redactor(),"audit")
    .check(task, [], { ...delivery, body:"文".repeat(64500) + tail });
  assert(!(await run("原稿")).passed);
  outage = false;
  assert((await run("改稿")).passed);
  assert.deepEqual(pages, [1,2,3,4,1,4,5]);
  assert.equal(await store.object(REVIEW_LEDGER_KIND,root.id), undefined);
});
