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
