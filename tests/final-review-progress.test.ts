import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { addReviewReminder, DeliveryReview } from "../server/core/delivery-review";
import { nextReplyRepair, refreshStandingRules, reviewAnswer } from "../server/core/review-input";
import type { ReviewAttempt, ReviewRequest } from "../server/core/review-requests";
import { buildCodeCheckpointLedger } from "../server/core/agent-phase";
import { REVIEW_LEDGER_KIND, Store, type Message, type Session } from "../server/core/store";
import type { Task } from "../server/core/employee";
import { Redactor } from "../server/core/util";
import { fixturePacket, fixtureReview } from "./model-text-fixture";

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
  let fail = true, largest = 0;
  const ask: ReviewRequest = async (raw, _signal, _retry, progress) => {
    const data = JSON.parse(raw);
    const page = data.section.index;
    calls.push(page);
    largest = Math.max(largest, raw.length + JSON.stringify(progress.turn?.history).length);
    if (page === 7 && fail) {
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
  const checkpoint = await store.object<any>(REVIEW_LEDGER_KIND, root.id);
  const done = checkpoint.sections.map((s: any) => s.index + 1);
  assert(done.includes(1) && done.includes(6));
  assert(!done.includes(7) && !calls.includes(10));
  assert.doesNotMatch(JSON.stringify(checkpoint), /正文|TAIL-GAP|private|inventory/);
  calls.length = 0;
  fail = false;
  const outcome = await run();
  assert.equal(outcome.passed, false);
  assert.deepEqual(outcome.missing, ["核实单位"]);
  assert.equal(calls.at(-1), 10);
  assert.deepEqual(calls.sort((a, b) => a - b), [1,2,3,4,5,6,7,8,9,10].filter(n => !done.includes(n)));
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
  for (const [command, cause] of [
    ["READ ../../etc 0","read_target"], ["READ main#2 0","read_target"], ["READ P99 0","read_target"],
    ["READ P1 0","read_duplicate"], ["FIND needle","read_duplicate"], ["READ main#1 0\n" + gap,"read_format"],
    ["READ main#1 9000","read_offset"], ["READ P1 999","read_offset"],
  ]) {
    const attempts: ReviewAttempt[] = [];
    const review = new DeliveryReview(store, root, parent.signal, async () => command, new Redactor(), "primary", "standby");
    const result = await review.check(task, rows, delivery, attempts);
    assert(!result.passed && "unavailable" in result && result.unavailable);
    assert.equal(attempts.at(-1)?.failure, cause);
    assert.match(result.missing[0], /连续三次/);
    assert.deepEqual(attempts.filter(a => a.readCorrection).map(a => a.readCorrection), [cause, cause]);
    assert(!attempts.some(a => a.backup));
    assert.equal(attempts.length, cause === "read_duplicate" ? 4 : 3);
  }
});

test("answer-only review resumes after a restart but refreshes pages that consulted a changed passage", async t => {
  const { root, store, task, parent } = await fixture(t);
  let outage = true;
  let committed!: () => void;
  const firstGroupDone = new Promise<void>(resolve => { committed = resolve; });
  const save = store.save.bind(store);
  store.save = async (kind, key, value) => {
    await save(kind, key, value);
    if (kind === REVIEW_LEDGER_KIND && value.sections.some((s:any) => s.index === 1)) committed();
  };
  const pages: number[] = [];
  const ask: ReviewRequest = async raw => {
    const input = JSON.parse(raw);
    if (input.section) {
      const page = input.section.index;
      pages.push(page);
      if (page === 1) return "READ P5 0";
      if (outage && page === 4) {
        await firstGroupDone;
        throw Error("interrupted");
      }
    }
    return JSON.stringify({ passed:true, basis:"answer", refs:[], missing:[] });
  };
  const run = (tail: string) => new DeliveryReview(store,root,parent.signal,ask,new Redactor(),"audit")
    .check(task, [], { ...delivery, body:"文".repeat(64500) + tail });
  assert(!(await run("原稿")).passed);
  const saved = await store.object<any>(REVIEW_LEDGER_KIND, root.id);
  assert(saved.sections.some((s: any) => s.index === 0 && s.whole));
  assert.deepEqual(pages.splice(0).sort(), [1,2,3,4]);
  outage = false;
  assert((await run("改稿")).passed);
  assert.deepEqual(pages.sort(), [1,4,5]);
  assert.equal(await store.object(REVIEW_LEDGER_KIND,root.id), undefined);
});

test("million-character review isolates both groups, joins ordered findings and always rechecks the tail", async t => {
  const { store, root, task, parent } = await fixture(t);
  const rows: Message[] = [{role:"tool", seq:1, name:"read", text:"inventory"}];
  const body = Array.from({length:63}, (_, i) => ("page-" + (i+1) + " ").padEnd(i === 62 ? 8000 : 16000, "文")).join("");
  const pages: number[] = [];
  const committed: number[][] = [];
  const save = store.save.bind(store);
  let writing = 0, peakWrites = 0, peak = 0, active = 0;
  store.save = async (kind, key, value) => {
    if (kind !== REVIEW_LEDGER_KIND) return save(kind, key, value);
    peakWrites = Math.max(peakWrites, ++writing);
    await new Promise(resolve => setImmediate(resolve));
    committed.push(value.sections.map((s: any) => s.index + 1));
    await save(kind, key, value);
    writing--;
  };
  let reject = true;
  // The two workers independently await current-source checks before their
  // first reviewer request. A single setImmediate is not a rendezvous: even
  // genuinely parallel workers may reach their first requests on different
  // event-loop turns. Hold P1 and P32 until both real requests have entered.
  const firstPages = new Set<number>();
  let releaseFirstPages!: () => void;
  const bothFirstPages = new Promise<void>(resolve => { releaseFirstPages = resolve; });
  const awaitPeer = async (page: number) => {
    assert(!firstPages.has(page), "first group request must not repeat");
    firstPages.add(page);
    if (firstPages.size === 2) releaseFirstPages();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([bothFirstPages, new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(Error("parallel review did not enter both P1 and P32")), 10_000);
      })]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  };
  const ask: ReviewRequest = async (raw, _signal, _retry, {turn}) => {
    const packet = JSON.parse(raw);
    const history = turn!.history;
    if (turn!.read) {
      assert.match(packet.snapshotRead.result, /^page-31 /);
      return reject ? gap : accept(JSON.parse(history.at(-2)!.text!));
    }
    const page = packet.section.index;
    pages.push(page);
    peak = Math.max(peak, ++active);
    try {
      if (page === 1 || page === 32) await awaitPeer(page);
      await new Promise(resolve => setImmediate(resolve));
    } finally {
      active--;
    }
    if (page === 32) {
      assert.equal(history.length, 0);
      assert.equal(packet.snapshot.precedingExcerpts.at(-1).page, "P31");
      assert.match(packet.snapshot.precedingExcerpts.at(-1).excerpt, /^page-31 /);
    }
    if (page === 63) {
      assert.equal(active, 0);
      assert.equal(committed.at(-1)?.length, 62);
      assert.match(packet.snapshot.finalCheck, /P31 与 P32/);
      assert.deepEqual(packet.snapshot.boundary.map((p: any) => p.page), Array.from({length:16}, (_,i) => "P"+(24+i)));
      assert.deepEqual(history.filter(m => m.role === "assistant").map(m => m.text!.split("\n")[0]),
        Array.from({length:8}, (_,i) => "page: P"+(55+i)));
      return "READ P31 0";
    }
    assert(!packet.snapshot.finalCheck);
    return accept(packet);
  };
  const run = () => new DeliveryReview(store, root, parent.signal, ask, new Redactor(), "audit")
    .check(task, rows, { ...delivery, body });
  const first = await run();
  assert.deepEqual(first.missing, ["核实单位"]);
  assert.deepEqual([...firstPages].sort((a,b)=>a-b), [1,32]);
  assert.equal(peak, 2);
  assert.equal(peakWrites, 1);
  assert.equal(pages.at(-1), 63);
  assert.deepEqual(pages.splice(0).sort((a,b)=>a-b), Array.from({length:63}, (_,i)=>i+1));
  assert(committed.every((a,i) => !i || committed[i-1].every(n=>a.includes(n))));
  reject = false;
  assert((await run()).passed);
  assert.deepEqual(pages, [63]);
  assert.equal(await store.object(REVIEW_LEDGER_KIND, root.id), undefined);
});

test("a failed group stops its sibling, keeps untouched checkpoints and preserves rejection order", async t => {
  const { store, root, task, parent } = await fixture(t);
  const body = "文".repeat(9 * 16000);
  let round = 1, cancelled = 0;
  const pages: number[] = [];
  const ask: ReviewRequest = async (input, signal) => {
    const page = JSON.parse(input).section.index;
    pages.push(page);
    if (round === 1 && page === 1) return new Promise((_, reject) => {
      signal.addEventListener("abort", () => { cancelled++; reject(signal.reason); }, {once:true});
    });
    if (round === 1 && page === 8 || round === 2 && page === 1) throw Error("outage");
    if (page === 2 || page === 8) return JSON.stringify({passed:false, basis:"answer", refs:[], missing:["缺口"+page]});
    return JSON.stringify({passed:true, basis:"answer", refs:[], missing:[]});
  };
  const run = () => new DeliveryReview(store, root, parent.signal, ask, new Redactor(), "audit")
    .check(task, [], { ...delivery, body });
  for (; round <= 2; round++) {
    const result = await run();
    assert("unavailable" in result && result.unavailable);
    assert(!pages.includes(9));
    const saved = await store.object<any>(REVIEW_LEDGER_KIND, root.id);
    assert.deepEqual(saved.sections.map((s:any)=>s.index), [4,5,6]);
  }
  assert.equal(cancelled, 1);
  pages.length = 0;
  assert.deepEqual((await run()).missing, ["缺口2","缺口8"]);
  assert.deepEqual(pages.sort(), [1,2,3,4,8,9]);
});

test("more than twelve pages and 48000 characters may be read; no-progress still stops without a backup vote", async t => {
  const { store, root, task, parent } = await fixture(t);
  const rows: Message[] = [{role:"tool",seq:1,name:"read",text:"x".repeat(100000)}];
  for (const mode of ["complete","stalled"]) {
    const attempts: ReviewAttempt[] = [];
    const remaining: unknown[] = [];
    let calls=0;
    const ask: ReviewRequest = async (raw) => {
      const n=calls++;
      if(n)remaining.push(JSON.parse(raw).readsLeft);
      if(mode==="stalled")return n===0?"READ main#1 0":"FIND absent-"+n;
      if(n===25)return JSON.stringify({passed:true,basis:"receipts",refs:["R1"],missing:[]});
      return "READ main#1 "+4096*n;
    };
    const verdict = await new DeliveryReview(store, root, parent.signal, ask, new Redactor(), "primary","backup")
      .check(task, rows, delivery, attempts);
    assert.equal(verdict.passed,mode==="complete");
    assert.equal(attempts.length,mode==="complete"?26:6);
    assert(remaining.every(r=>r===null),"there is no fixed lifetime read count");
    if(!verdict.passed)assert.equal(attempts.at(-1)?.failure,"read_no_progress");
    assert(!attempts.some(a => a.backup));
  }
});

test("parallel text sessions isolate read budgets, standby history and citations, then clear cold checkpoints", async t => {
  const { root, store, task, parent } = await fixture(t);
  root.modelTextV1 = true;
  const rows: Message[] = [{role:"tool", seq:1, name:"read", text:"inventory"}];
  const counts = [0,0,0,0,0,0];
  let handoff = "", standby = 0;
  const ask: ReviewRequest = async (input, _signal, _retry, {turn, backupModel}) => {
    const {read, history} = turn!;
    const first = read ? history.at(-2*read)!.text! : input;
    const page = fixturePacket(first).section.index;
    counts[page]++;
    if (backupModel) {
      standby++;
      assert.equal(backupModel,"standby");
      assert.equal(page,1);
      if (read === 1) assert.equal(JSON.stringify([input,history]),handoff);
    }
    if (page === 1 && read === 1 && !backupModel) {
      handoff = JSON.stringify([input,history]);
      throw Error("outage");
    }
    if (page === 1 || page === 3) {
      assert.doesNotMatch(JSON.stringify(history), page === 1 ? /needle3-/ : /needle1-/);
      if (read < 12) return "READ P"+(1+((Math.floor(read/3)+(page===3?2:0))%4))+" "+((read%3)*4096);
    }
    return "REVIEW\tPASS\nBASIS\treceipts\nREFS\tR1\nEND";
  };
  const review = new DeliveryReview(store,root,parent.signal,ask,new Redactor(),"primary","standby");
  const verdict = await review.check(task,rows,{...delivery, body:"文".repeat(65000)});
  assert(verdict.passed,JSON.stringify(verdict));
  assert.deepEqual(counts.slice(1),[14,1,13,1,1]);
  assert.equal(standby,12);
  assert.deepEqual(verdict.refs,["main#1"]);
  assert.equal(await store.object(REVIEW_LEDGER_KIND,root.id),undefined);
});

test("an interrupted read chain restarts at its page, keeping the other group's completed pages", async t => {
  const {store, root, task, parent} = await fixture(t);
  let outage = true, resumedOffset=0;
  const body = "文".repeat(65000);
  const ask: ReviewRequest = async (raw, _signal, _retry, {turn}) => {
    const n = turn!.read;
    const packet=JSON.parse(n ? turn!.history.at(-2*n)!.text! : raw);
    const page=packet.section.index;
    if(page===2&&!outage&&n===0){resumedOffset=packet.snapshot.retrievalCheckpoint?.ranges||0;assert.equal(resumedOffset,6);}
    if (page === 2 && n + resumedOffset < 12) {
      if (outage && n === 6) throw Error("outage");
      const offset=n+resumedOffset;
      return "READ P"+(1+Math.floor(offset/3))+" "+(4096*(offset%3));
    }
    return JSON.stringify({passed:true,basis:"answer",refs:[],missing:[]});
  };
  const attempts: ReviewAttempt[] = [];
  const run = () => new DeliveryReview(store, root, parent.signal, ask, new Redactor(), "audit")
    .check(task, [], {...delivery,body}, attempts);
  assert("unavailable" in await run());
  assert.equal(attempts.filter(a=>a.section===2).length,7);
  const saved = await store.object<any>(REVIEW_LEDGER_KIND, root.id);
  assert.deepEqual(saved.sections.map((s:any)=>s.index),[0,2,3]);
  assert.doesNotMatch(JSON.stringify(saved), /word|文/);
  attempts.length = 0;
  outage = false;
  assert((await run()).passed);
  assert.equal(attempts.filter(a=>a.outcome==="reused").length,3);
  const fresh = attempts.filter(a=>a.outcome!=="reused");
  assert.deepEqual(fresh.map(a=>a.section),[...Array(7).fill(2),5]);
  assert.deepEqual(fresh.slice(0,7).map(a=>a.read || 0), Array.from({length:7},(_,i)=>i));
});

test("a duplicate after one read can be corrected without losing the original material or replaying an invalid reply", async t => {
  const { root, store, task, parent } = await fixture(t);
  const rows: Message[] = [{role:"tool", seq:1, name:"read", text:"x".repeat(4096) + "second-window" + "y".repeat(5000)}];
  for (const modelTextV1 of [false, true]) {
    root.modelTextV1 = modelTextV1 ? true : undefined;
    const attempts: ReviewAttempt[] = [];
    const packets: any[] = [];
    const histories: Message[][] = [];
    const commands = [
      "READ main#1 0", "READ main#1 0", "READ main#1 0\nprivate-content", "READ main#1 4096",
      "READ R1 0", "READ main#1 99999",
      modelTextV1 ? "REVIEW\tPASS\nBASIS\treceipts\nREFS\tR1\nEND" : JSON.stringify({passed:true,basis:"receipts",refs:["R1"],missing:[]}),
    ];
    const ask: ReviewRequest = async (input, _signal, _retry, {turn}) => {
      histories.push(turn!.history);
      packets.push(fixturePacket(input));
      return commands[packets.length-1];
    };
    const result = await new DeliveryReview(store,root,parent.signal,ask,new Redactor(),"primary","backup")
      .check(task,rows,{...delivery,body:""},attempts);
    assert(result.passed, JSON.stringify(result.missing));
    assert.deepEqual(result.refs, ["main#1"]);
    assert.equal(packets[1].snapshotRead.next,4096);
    assert.match(packets[4].snapshotRead.result,/^second-window/);
    assert.deepEqual(packets.slice(1).map(p=>p.readsLeft),Array(6).fill(null));
    assert.deepEqual(packets.slice(1).map(p=>p.readCount),[1,2,3,4,5,6]);
    assert.deepEqual(packets.slice(1).map(p=>p.readError),[undefined,"read_duplicate","read_format",undefined,"read_target","read_offset"]);
    assert(packets.filter(p=>p.readError).every(p=>p.hint && !p.snapshotRead && !p.cite));
    assert.deepEqual(attempts.map(a=>a.read || 0),[0,1,1,1,2,2,2]);
    assert(!attempts.some(a=>a.backup || a.retry || a.failure));
    for (let i=1;i<histories.length;i++) assert.deepEqual(histories[i].slice(0,-2),histories[i-1]);
    assert.doesNotMatch(JSON.stringify([histories,attempts]),/private-content/);
    assert.doesNotMatch(JSON.stringify(attempts),/second-window|main#1/);
  }
});

test("correction before the first successful read remains on standby, only within its own group", async t => {
  const {root, store, task, parent} = await fixture(t);
  const rows: Message[] = [{role:"tool",seq:1,name:"read",text:"inventory"}];
  const calls: [number, string | undefined][] = [];
  const attempts: ReviewAttempt[] = [];
  const ask: ReviewRequest = async (raw, _signal, _retry, {turn,backupModel}) => {
    const packet = JSON.parse(raw);
    const page = packet.section?.index || JSON.parse(turn!.history[0].text!).section.index;
    calls.push([page,backupModel]);
    if (page === 1 && !backupModel) throw Error("outage");
    if (page === 1 && !packet.readError) return "READ P999 0";
    if (page === 1) assert.equal(packet.readError,"read_target");
    else assert.doesNotMatch(JSON.stringify([packet,turn]),/read_target|P999/);
    return JSON.stringify({passed:true,basis:"receipts",refs:["R1"],missing:[]});
  };
  const verdict = await new DeliveryReview(store,root,parent.signal,ask,new Redactor(),"primary","standby")
    .check(task,rows,{...delivery,body:"文".repeat(65000)},attempts);
  assert(verdict.passed,JSON.stringify(verdict));
  assert.deepEqual(calls.filter(([page])=>page===1).map(([,backup])=>backup),[undefined,"standby","standby"]);
  assert.equal(calls.filter(([page,backup])=>page!==1 && !backup).length,4);
  assert.equal(attempts.filter(a=>a.readCorrection).length,1);
  assert.equal(attempts.find(a=>a.readCorrection)?.read,undefined);
});

test("corrective turns do not authorize omitted receipts, re-vote a refusal or evade the no-progress guard", async t => {
  const {root, store, task, parent} = await fixture(t);
  const rows: Message[] = Array.from({length:42}, (_, i) => ({role:"tool",seq:i+1,name:"read",text:"inventory "+i}));
  for (const mode of ["invalid","refusal","limit"]) {
    const attempts: ReviewAttempt[] = [];
    let calls = 0;
    const ask: ReviewRequest = async raw => {
      const packet = JSON.parse(raw);
      if (++calls === 1) {
        assert(!packet.receipts.some((p:any)=>p.ref==="main#1"));
        return "READ main#1 9999";
      }
      if (mode === "invalid") return JSON.stringify({passed:true,basis:"receipts",refs:["main#1"],missing:[]});
      if (mode === "refusal") return gap;
      return calls % 2 ? "READ P999 0" : "FIND word"+calls;
    };
    const result = await new DeliveryReview(store,root,parent.signal,ask,new Redactor(),"primary","standby")
      .check(task,rows,delivery,attempts);
    assert(!result.passed);
    assert.equal(attempts[1].readCorrection,"read_offset");
    assert(!attempts.some(a=>a.backup));
    if (mode === "refusal") assert.deepEqual(result.missing,["核实单位"]);
    else assert.equal(attempts.at(-1)?.failure,mode === "limit" ? "read_no_progress" : "invalid_refs");
    assert.equal(calls,mode === "limit" ? 5 : 2);
  }
});

const approved = "REVIEW\tPASS\nBASIS\treceipts\nREFS\tR1\nEND";
const refused = "REVIEW\tFAIL\nBASIS\treceipts\nREFS\nMISSING\t核实单位\nEND";
async function simulateVerdict(t: TestContext, replies: string[], long = false, backup = false) {
  const { root, store, task, parent } = await fixture(t);
  root.modelTextV1 = true;
  const calls: {input:string; history:Message[]; standby?:string; session:boolean}[] = [];
  const attempts: ReviewAttempt[] = [];
  const redactor = new Redactor();
  redactor.add("private-value");
  const review = new DeliveryReview(store, root, parent.signal, async (input,_signal,_retry,progress) => {
    calls.push({ input, history: progress.turn?.history ?? progress.formatHistory ?? [],
      standby: progress.backupModel, session: !!progress.turn });
    if (backup && calls.length === 1) throw Error("outage");
    return replies.shift() ?? "unexpected";
  }, redactor, "primary", "standby");
  const rows: Message[] = [{role:"tool",seq:1,name:"read",text:"inventory" + (long ? "x".repeat(9000) : "")}];
  const result = await review.check(task,rows,delivery,attempts);
  return { result, calls, attempts };
}

test("fixed tokens are normalized locally and broken optional records never erase a refusal", async t => {
  const fixed = await simulateVerdict(t,["REVIEW PASS\nBASIS receipts\nREFS R1 R1\nEND"]);
  assert(fixed.result.passed);
  assert.equal(fixed.calls.length,1);
  assert.equal(fixed.attempts[0].formatIssue?.action,"normalized");
  const bad = await simulateVerdict(t,["REVIEW PASS\nBASIS receipts\nREFS R99 R99\nEND"]);
  assert(!bad.result.passed);
  const broken = refused.replace("END","MISSING\t补充出处\nFACT\t局部内容\tR1\nLIMIT\t3\t遗漏\nREPAIR\t7\t原文\nVERIFIED_CLAIM\tbad\nEND");
  const { result, calls, attempts } = await simulateVerdict(t,[broken]);
  assert.deepEqual(result.missing,["核实单位","补充出处"]);
  assert(!result.passed && !("interim" in result && result.interim));
  assert.equal(calls.length,1);
  assert.equal(attempts[0].formatIssue?.action,"discarded");
  assert.equal(attempts[0].verdict,"gaps");
});

test("a short verdict can only confirm the exact records and gets at most two corrections", async t => {
  const cut = approved.slice(0,-4);
  const ok = await simulateVerdict(t,[cut,cut,approved]);
  assert(ok.result.passed);
  assert.equal(ok.calls.length,3);
  assert(ok.calls.every(c => !c.session && !c.standby));
  assert.deepEqual(ok.calls[2].history.map(m=>m.text),[ok.calls[0].input,cut,ok.calls[1].input,cut]);
  assert.deepEqual(ok.attempts.map(a=>a.formatRound),[undefined,1,2]);
  const capped = await simulateVerdict(t,[cut,cut,cut,approved]);
  assert(!capped.result.passed);
  assert.equal(capped.calls.length,3);
  assert.match(capped.result.missing[0],/第 4 行 END/);
  const altered = await simulateVerdict(t,[cut,approved.replace("R1","R2"),approved]);
  assert(!altered.result.passed);
  assert.equal(altered.calls.length,2);
  assert.equal(altered.attempts.at(-1)?.formatIssue?.reason,"changed");
});

test("format correction on standby retains the snapshot and cannot issue reads or reverse a refusal", async t => {
  const bare = refused.replace("MISSING\t核实单位\n","");
  const { result, calls, attempts } = await simulateVerdict(t,["READ main#1 0",bare,refused],true,true);
  assert.deepEqual(result.missing,["核实单位"]);
  assert.deepEqual(calls.map(c=>c.standby),[undefined,"standby","standby","standby"]);
  assert(calls.every(c=>c.session));
  assert.deepEqual(calls[3].history.map(m=>m.text),[calls[1].input,"READ main#1 0",calls[2].input,bare]);
  assert.equal(attempts.at(-1)?.formatRound,1);
  for (const replacement of [approved,"READ main#1 0","FIND inventory",refused.replace("REFS","REFS\tR1")]) {
    const bad = await simulateVerdict(t,[bare,replacement,approved],true);
    assert(!bad.result.passed);
    assert.equal(bad.calls.length,2);
    assert.equal(bad.attempts.at(-1)?.failure,"invalid_shape");
  }
});

test("ambiguous or sensitive text fails closed with bounded diagnostics and no judge rotation", async t => {
  for (const reply of [approved.replace("END","MISSING\tprivate-value\nEND"), approved.replace("END","private-value\tbad\nEND"),
    refused.replace("END","APPROVE_MEMORY\tprivate-value\nEND"), refused.replace("核实单位\nEND","private-value"),
    refused.replace("END","REVIEW\tPASS\nEND"),approved.replace("END","FACT\tbad\nEND")]) {
    const { result, calls, attempts } = await simulateVerdict(t,[reply,approved]);
    assert(!result.passed);
    assert.equal(calls.length,1);
    assert.equal(attempts[0].formatIssue?.action,"stopped");
    assert.doesNotMatch(JSON.stringify([attempts,result.missing]),/private-value/);
  }
});

test("a verified original sentence can use an omitted source fetched via FIND without granting a pass", async t => {
  const { root, store, task, parent } = await fixture(t);
  root.modelTextV1 = true;
  const fact = "第一份共有七条。";
  const proposal = {...delivery,body:fact+"\n其余待核对。"};
  const rows: Message[] = Array.from({length:42},(_,i)=>({
    role:"tool",seq:i+1,name:"read",text:i===0 ? "UNIQUE "+fact : "inventory "+i,
  }));
  const packets:any[]=[];
  const review = new DeliveryReview(store,root,parent.signal,async raw=>{
    const p=fixturePacket(raw);
    packets.push(p);
    if(packets.length===1)return "FIND UNIQUE";
    if(packets.length===2)return refused.replace("END","VERIFIED_CLAIM\t"+fact+"\t"+p.snapshotRead.hits[0].cite+"\nEND");
    return approved.replace("R1",p.receipts.find((r:any)=>r.ref==="main#1").cite);
  },new Redactor());
  assert.deepEqual((await review.check(task,rows,proposal)).missing,["核实单位"]);
  assert(!packets[0].receipts.some((p:any)=>p.ref==="main#1"));
  rows.push({role:"tool",seq:43,name:"read",text:"独立新增记录"});
  assert(!(await review.check(task,rows,proposal)).passed);
  assert.deepEqual(packets[2].unchangedClaims,[{text:fact,refs:["main#1"]}]);
  assert.deepEqual(packets[2].newRefs,["main#43"]);
});

test("a previous gap locates hidden original text without counting it as fresh evidence", async t => {
  const { root, store, task, parent } = await fixture(t);
  const marker = "批次AB2490";
  const proposal = {...delivery,body:marker+"数量待核实。"};
  const rows: Message[] = [{role:"tool",seq:1,name:"read",text:"a".repeat(7000)+marker+" 共 54 件"+"z".repeat(7000)}];
  const packets:any[]=[];
  const review = new DeliveryReview(store,root,parent.signal,async raw=>{
    const p=JSON.parse(raw);
    packets.push(p);
    return packets.length===1 ? JSON.stringify({passed:false,basis:"receipts",refs:[],missing:["请核实“"+marker+"”的数量"]})
      : JSON.stringify({passed:true,basis:"receipts",refs:["main#1"],missing:[]});
  },new Redactor());
  assert(!(await review.check(task,rows,proposal)).passed);
  assert(!(await review.check(task,rows,proposal)).passed);
  assert.equal(packets.length,1);
  assert.doesNotMatch(JSON.stringify(packets[0].receipts),/共 54 件/);
  rows.push({role:"tool",seq:2,name:"read",text:"补充说明"});
  assert(!(await review.check(task,rows,proposal)).passed);
  const old=packets[1].receipts.find((p:any)=>p.ref==="main#1");
  assert.match(old.gapExcerpt,/批次AB2490 共 54 件/);
  assert(old.gapExcerpt.length<=520);
  assert.deepEqual(packets[1].newRefs,["main#2"]);
});

test("batched reads preserve order and provenance beyond twelve commands in both protocols", async t => {
  const { root, store, task, parent } = await fixture(t);
  const rows: Message[] = Array.from({ length: 40 }, (_, i) => ({
    role: "tool", seq: i + 1, name: "read", text: "distinct item " + (i + 1) + ".",
  }));
  for (const text of [true, false]) for (const excess of [false, true]) {
    root.modelTextV1 = text ? true : undefined;
    const packets: any[] = [];
    const attempts: ReviewAttempt[] = [];
    const ask: ReviewRequest = async input => {
      const p = fixturePacket(input);
      packets.push(p);
      if (packets.length <= (excess?4:3)) {
        const base = 4 * (packets.length - 1);
        return "READ BATCH " + JSON.stringify(["READ main#"+(base+1)+" 0", "FIND item "+(base+2)+".",
          "READ main#"+(base+3)+" 0", "READ main#"+(base+4)+" 0"]);
      }
      const cite = p.snapshotRead.batch[1].hits[0].cite;
      return text ? approved.replace("R1",cite) : JSON.stringify({ passed:true, basis:"receipts", refs:[cite], missing:[] });
    };
    const result = await new DeliveryReview(store,root,parent.signal,ask,new Redactor(),"primary","backup")
      .check(task,rows,delivery,attempts);
    assert(result.passed,JSON.stringify(result));
    assert.deepEqual(result.refs,[excess?"main#14":"main#10"]);
    assert.equal(packets.length,excess?5:4);
    assert.match(packets[0].snapshot.readGuide,/READ BATCH/);
    assert.deepEqual(packets.slice(1).map(p=>p.readsLeft),Array(excess?4:3).fill(null));
    assert.deepEqual(attempts.map(a=>a.read ?? 0),excess?[0,4,8,12,16]:[0,4,8,12]);
    assert.deepEqual(packets[1].snapshotRead.batch.map((item:any)=>item.ref ?? item.hits[0].ref),
      ["main#1","main#2","main#3","main#4"]);
  }
});

test("a rejected batch grants no hidden citations, retains no command and consumes a correction", async t => {
  const { root, store, task, parent } = await fixture(t);
  const rows: Message[] = Array.from({length:40},(_,i)=>({role:"tool",seq:i+1,name:"read",text:"entry "+i}));
  for (const batch of [['READ main#1 0','READ invalid-path 0'],['READ main#1 0','READ main#1 0'],
      ['FIND entry','READ main#1 0\nEND'],Array(5).fill("READ main#1 0")]) {
    const packets:any[]=[];
    let history="";
    const review=new DeliveryReview(store,root,parent.signal,async(input,_s,_r,{turn})=>{
      packets.push(fixturePacket(input));
      if (packets.length===1) return "READ BATCH "+JSON.stringify(batch);
      history=JSON.stringify(turn?.history);
      return JSON.stringify({passed:true,basis:"receipts",refs:["main#1"],missing:[]});
    },new Redactor());
    assert(!(await review.check(task,rows,delivery)).passed);
    assert.equal(packets.length,2);
    assert(packets[1].readError && !packets[1].snapshotRead);
    assert.equal(packets[1].readsLeft,null);
    assert.equal(packets[1].readCount,1);
    assert.doesNotMatch(history,/invalid-path|READ main#1 0|entry 0"/);
  }
});

test("automatic retrieval reuses standby history, citations and budget, requiring the new source", async t => {
  const { root, store, task, parent } = await fixture(t);
  const rows: Message[] = Array.from({length:40},(_,i)=>({role:"tool",seq:i+1,name:"read",
    text:i===0 ? "独立检查记录 原始筛选值" : i===1 ? "先前取得的内容" : "unrelated "+i}));
  for (const text of [false,true]) for (const fresh of [true,false]) {
    root.modelTextV1 = text ? true : undefined;
    const inputs:string[]=[], packets:any[]=[], histories:Message[][]=[], models:(string|undefined)[]=[];
    const review=new DeliveryReview(store,root,parent.signal,async(input,_s,_r,progress)=>{
      if (!inputs.length && !progress.backupModel) { inputs.push("outage"); throw Error("provider outage"); }
      inputs.push(input);
      histories.push(progress.turn!.history);
      models.push(progress.backupModel);
      const p=fixturePacket(input);
      packets.push(p);
      if (packets.length===1) return "READ main#2 0";
      if (packets.length===2) return text ? refused.replace("核实单位","请核实“原始筛选值”") :
        JSON.stringify({passed:false,basis:"receipts",refs:[],missing:["请核实“原始筛选值”"]});
      if (packets.length===3) return "READ main#2 0";
      const cite=fresh ? packets[2].receipts[0].cite : packets[1].snapshotRead.cite;
      return text ? approved.replace("R1",cite) : JSON.stringify({passed:true,basis:"receipts",refs:[cite],missing:[]});
    },new Redactor(),"primary","standby");
    const result=await review.check(task,rows,delivery);
    assert.equal(result.passed,fresh,JSON.stringify(result));
    if(result.passed)assert.deepEqual(result.refs,["main#1"]);
    else assert.match(result.missing[0],/原始筛选值/);
    assert.deepEqual(models,Array(4).fill("standby"));
    assert.deepEqual(histories[2].slice(0,3).map(m=>m.text),[inputs[1],"READ main#2 0",inputs[2]]);
    assert.equal(packets[2].proposal,undefined);
    assert.deepEqual(packets[2].newRefs,["main#1"]);
    assert.deepEqual(packets[2].receipts.map((p:any)=>p.ref),["main#1"]);
    assert.notEqual(packets[2].receipts[0].cite,packets[1].snapshotRead.cite);
    assert.equal(packets[2].readsLeft,null);
    assert.equal(packets[3].readsLeft,null);
    assert.equal(packets[3].readError,"read_duplicate");
  }
});

test("a compact same-snapshot recovery preserves the original non-session prompt on failover", async t => {
  const { root, store, task, parent } = await fixture(t);
  const rows: Message[]=[{role:"tool",seq:1,name:"read",text:"x".repeat(1500)+"原始筛选项"+"y".repeat(400)}];
  const calls:any[]=[];
  const review=new DeliveryReview(store,root,parent.signal,async(input,_s,_r,progress)=>{
    calls.push({input,history:progress.formatHistory,backup:progress.backupModel,turn:progress.turn});
    if(calls.length===1) return JSON.stringify({passed:false,basis:"receipts",refs:[],missing:["需核实“原始筛选项”"]});
    if(calls.length===2) throw Error("outage");
    return accept(JSON.parse(input));
  },new Redactor(),"primary","standby");
  assert((await review.check(task,rows,delivery)).passed);
  assert.equal(calls.length,3);
  assert(calls.every(c=>!c.turn));
  assert.equal(calls[1].history[0].text,calls[0].input);
  assert.deepEqual(calls[2].history,calls[1].history);
  assert.equal(calls[2].input,calls[1].input);
  assert.equal(calls[2].backup,"standby");
});

test("first review retrieves rendered labels, status and distinct states around a cited screenshot", async t => {
  const { root, store, task, parent } = await fixture(t);
  const page = { tab:"T1", url:"https://example.test/results" };
  const shot = "1".repeat(32), view = "2".repeat(32);
  const rows:Message[]=[];
  const add=(name:string, data:object, opts:Partial<Message>={})=>rows.push({
    seq:rows.length+1, role:"tool", name, text:JSON.stringify(data), ...opts,
  });
  add("browser_tabs",{...page,elements:'[5] div "结果类型 Any" @(512,248)',text:"a".repeat(1100)});
  add("browser_act",{...page,text:"x".repeat(7000)+" Access denied 403\n"+"y".repeat(7000)});
  add("browser_view",{...page,text:"z".repeat(9000)+"Period Q1～Q4",snapshotId:view});
  add("browser_act",{...page,actions:["click"],locale:"zh-CN",text:"选择范围",elements:'radio "活跃用户" checked=true'});
  add("ui_capture_element",{tabTag:"T1",pageUrl:page.url,url:"/api/files/ui-cap-"+shot+".png"});
  add("browser_act",{...page,actions:["click"],locale:"en-US",text:"Select range",elements:'radio "Active users" checked=true'});
  add("browser_view",{...page,text:"秘密字段"},{privateResultRef:"secret"});
  add("browser_act",{...page,text:"错误字段"},{error:true});
  add("browser_tabs",{...page,text:"过期字段"},{historicalRead:true});
  add("browser_view",{...page,text:"折叠字段",evidenceOmitted:true,contextCompacted:true});
  add("browser_tabs",{...page,url:"https://example.test/405",elements:'[405] div "ok" @(405,405)',text:"ok"});
  for(let i=0;i<42;i++)add("read",{item:i});
  const proposal={...delivery,body:'筛选「结果类型」显示 `Any`。检查 403、405、`Q1～Q4`。\n'+
    '「秘密字段」「错误字段」「过期字段」「折叠字段」\n/api/files/ui-cap-'+shot+'.png /api/files/'+view+'.jpg'};
  for(const text of [false,true]){
    root.modelTextV1=text ? true : undefined;
    const packets:any[]=[];
    const review=new DeliveryReview(store,root,parent.signal,async input=>{
      const p=fixturePacket(input);
      packets.push(p);
      const cite=p.receipts.find((r:any)=>r.ref==="main#1")?.cite;
      return text ? approved.replace("R1",cite) : JSON.stringify({passed:true,basis:"receipts",refs:[cite],missing:[]});
    },new Redactor());
    const result=await review.check(task,rows,proposal);
    assert(result.passed,JSON.stringify(result.missing));
    assert.equal(packets.length,1);
    const matches=packets[0].receipts.filter((p:any)=>p.browserMatch);
    const match=(n:number)=>matches.find((p:any)=>p.ref==="main#"+n)?.browserMatch;
    assert.match(match(1).excerpts.join(" "),/结果类型 Any/);
    assert.match(match(2).excerpts.join(" "),/Access denied 403/);
    assert.match(match(3).excerpts.join(" "),/Period Q1～Q4/);
    assert.equal(match(3).snapshotId,view);
    assert.equal(match(4).locale,"zh-CN");
    assert.equal(match(6).locale,"en-US");
    assert.match(match(4).excerpts.join(" "),/活跃用户/);
    assert.doesNotMatch(match(4).excerpts.join(" "),/Active users/);
    assert.match(match(6).excerpts.join(" "),/Active users/);
    for(let n=7;n<=11;n++)assert.equal(match(n),undefined);
  }
});

test("an overlooked long browser receipt is recovered once, without a new task or a new claim", async t=>{
  const { root, store, task, parent } = await fixture(t);
  const rows:Message[]=[{seq:1,role:"tool",name:"browser_tabs",text:JSON.stringify({
    tab:"T1",url:"https://example.test/checkout",text:"a".repeat(16000)+"核实配送状态"+"z".repeat(9000),
  })}];
  for(let i=0;i<38;i++)rows.push({role:"tool",seq:i+2,name:"read",text:"background "+i});
  const packets:any[]=[];
  const review=new DeliveryReview(store,root,parent.signal,async input=>{
    const p=JSON.parse(input);
    packets.push(p);
    return JSON.stringify({passed:false,basis:"receipts",refs:[],missing:["需查“核实配送状态”"]});
  },new Redactor());
  assert(!(await review.check(task,rows,delivery)).passed);
  assert(!(await review.check(task,rows,delivery)).passed);
  assert.equal(packets.length,2);
  assert.doesNotMatch(JSON.stringify(packets[0].receipts),/核实配送状态/);
  assert.deepEqual(packets[1].newRefs,["main#1"]);
  assert.match(packets[1].receipts[0].browserMatch.excerpts.join(" "),/核实配送状态/);
  assert.equal(packets[1].receipts[0].truncated,true);
  assert(!packets[1].proposal);
});

test("short replies still check a fallback answer, explicit body and caveats before full review", async t => {
  const { store, root, task, parent } = await fixture(t);
  task.text = "核实配置。回复最多 64 字。";
  const rows: Message[] = [{ role: "tool", seq: 1, name: "read", text: "模拟配置" }];
  const packets: any[] = [];
  const review = new DeliveryReview(store, root, parent.signal, async raw => {
    packets.push(JSON.parse(raw));
    return gap;
  }, new Redactor());
  const reply = { ...delivery, summary: "测试使用模拟配置。", body: "", evidence: "记录".repeat(60) };
  for (const draft of [{ ...reply, summary: "" }, { ...reply, summary: "已完成" },
    { ...reply, body: "正文".repeat(31) }, { ...reply, caveats: ["限制".repeat(31)] }]) {
    const result = await review.check(task, rows, draft);
    assert(!result.passed && "replyLength" in result);
  }
  assert.equal(packets.length, 0);
  const result = await review.check(task, rows, reply);
  assert(!result.passed);
  assert.equal(packets.length, 1);
  assert.equal(packets[0].proposal.evidence, reply.evidence);
  assert.deepEqual(result.missing, ["核实单位"]);
});

test("reply repair is bounded even with slow improvements and resets on a new scope", () => {
  let prior: Task["replyRepair"];
  for (const count of [95, 94, 93, 92, 91]) {
    prior = nextReplyRepair(prior, "original", count);
    assert(prior);
  }
  assert.equal(nextReplyRepair(prior, "original", 90), undefined);
  assert.equal(nextReplyRepair(prior, "new", 95)?.attempts, 1);
});

test("a reply length edit always gets a real audit, even under 15 percent, without new receipts", async t => {
  const { store, root, task, parent } = await fixture(t);
  task.text = "查告警，无命中则静默。回复不超过 200 字，不要贴原始日志和明细 JSON。";
  const rows: Message[] = [{ role: "tool", seq: 1, name: "read", text: "命中 2 条，推送成功" }];
  let requests = 0;
  const review = new DeliveryReview(store, root, parent.signal, async raw => {
    requests++;
    return accept(JSON.parse(raw));
  }, new Redactor());
  const draft = (n: number) => ({ ...delivery, summary: "", body: "🌎".repeat(n) });
  for (const n of [340, 215, 201]) {
    const result = await review.check(task, rows, draft(n));
    assert(!result.passed && "replyLength" in result);
    assert.deepEqual(result.replyLength, { count: n, limit: 200 });
  }
  assert.equal(requests, 0);
  assert((await review.check(task, rows, draft(200))).passed);
  assert.equal(requests, 1);
  assert(!(await review.check(task, rows, { ...draft(199), summary: "标题" })).passed);
  assert.equal(requests, 1);
  const deny = new DeliveryReview(store, root, parent.signal, async () => { requests++; return gap; }, new Redactor());
  assert(!(await deny.check(task, rows, draft(199))).passed);
  assert.equal(requests, 2);
  task.answer = "这次改成不超过 500 字";
  assert((await review.check(task, rows, draft(340))).passed);
  task.answer = "";
  task.text = "对照旧提示「回复不超过 200 字」，每条回复不超过 100 字。";
  assert((await review.check(task, rows, draft(340))).passed);
  assert.equal(requests, 4);
});

test("a recheck separates explicit closure notes without turning a refusal into approval", async t => {
  const { store, root, task, parent } = await fixture(t);
  const rows: Message[] = [{ role: "tool", seq: 1, name: "read", text: "原始结果" }];
  const closed = "（已补查）作者已由新增回执 R2 补齐，该项缺口已解决。";
  for (const missing of [[closed, "图例缺少证据"], [closed], [closed, "（已补查）仍缺第二份记录，该项缺口已解决。"]]) {
    const steps = [...rows];
    const review = new DeliveryReview(store, root, parent.signal, async () =>
      steps.length === 1 ? gap : JSON.stringify({ passed:false, basis:"receipts", refs:[], missing }), new Redactor());
    await review.check(task, steps, delivery);
    steps.push({ role:"tool", seq:2, name:"read", text:"补查记录" });
    const result = await review.check(task, steps, delivery);
    assert(!result.passed);
    assert.deepEqual(result.missing, missing.length === 1 ? missing : missing.slice(1));
  }
});

test("locale evidence retains two 401 states and the action before a serialized probe", async t => {
  const { store, root, task, parent } = await fixture(t);
  const page = { tab: "T", url: "https://example.test/mobile" };
  const rows: Message[] = [];
  const add = (name: string, data: object) => rows.push({
    role:"tool", name, seq:rows.length + 1, text:JSON.stringify(data),
  });
  add("browser_view", { ...page, text: "首页\n" + "页面".repeat(450) + "\nUnauthorized 401" });
  add("browser_eval", { tab:"T", value:{ loc:"zh-CN", url:page.url } });
  add("browser_act", { ...page, actions:["clicked switch"], text:"Home\nUnauthorized 401" });
  add("browser_act", { ...page, url:page.url+"/next", actions:["clicked next"], text:"Next" });
  add("browser_eval", { tab:"T", value:null });
  add("browser_eval", { tab:"T", value:JSON.stringify({ loc:"en-US", url:page.url+"/next" }) });
  add("browser_eval", { tab:"other", value:{ loc:"fr-FR", url:page.url+"/next" } });
  for (let i=0;i<32;i++) add("read",{ i });
  let request: any;
  const review = new DeliveryReview(store, root, parent.signal, async input => {
    request = JSON.parse(input);
    return accept(request);
  }, new Redactor());
  await review.check(task, rows, { ...delivery, body:"中文态 401，切换后仍为 401，导航后为英文。" });
  const match = (n: number) => request.receipts.find((p:any) => p.ref === "main#"+n)?.browserMatch;
  assert.match(match(1).excerpts.join(" "), /首页/);
  assert.match(match(1).excerpts.join(" "), /401/);
  assert.equal(match(1).locale, undefined);
  assert.equal(match(2).locale, "zh-CN");
  assert.match(match(3).excerpts.join(" "), /Home/);
  assert.deepEqual(match(4).actions, ["clicked next"]);
  assert.equal(match(6).locale, "en-US");
  assert.equal(match(7), undefined);
});

test("a recovered read keeps the exact recovery hint and reviewer in the next turn", async t => {
  const { store, root, task, parent } = await fixture(t);
  const rows: Message[] = [{role:"tool",seq:1,name:"read",text:"receipt".repeat(2000)}];
  for (const backup of [undefined, "standby"]) {
    const history: Message[][] = [];
    const models: (string | undefined)[] = [];
    let initial = "", hint = "";
    const review = new DeliveryReview(store, root, parent.signal, async (input, _, retry, progress) => {
      history.push(progress.turn!.history);
      models.push(progress.backupModel);
      if (history.length === 1) {
        initial = input;
        progress.emit("thinking_delta","private");
        return " ";
      }
      if (retry) {
        assert.equal(input, initial);
        hint = progress.recoveryHint!;
        return "READ main#1 0";
      }
      return JSON.stringify({passed:true, basis:"receipts", refs:["R1"], missing:[]});
    }, new Redactor(), "primary", backup);
    const result = await review.check(task, rows, delivery);
    assert(result.passed, JSON.stringify(result));
    assert.match(hint, /直接按规定格式输出结论/);
    assert.deepEqual(models, [undefined, backup, backup]);
    assert.deepEqual(history[2].map(m=>m.text), [initial, hint, "READ main#1 0"]);
  }
});

test("scheduled reviews keep direct evidence and require a read before citing background previews", async t => {
  const { root, store, task, parent } = await fixture(t);
  task.scheduleTemplateId = "schedule";
  const rows: Message[] = Array.from({length: 28}, (_, i) => ({
    role: "tool", name: "read", seq: i + 1, text: "样例" + i + "始".repeat(180) + "核对编号" + i + "末".repeat(180),
    ...(i === 11 && { error: true }),
  }));
  const packets: any[] = [];
  const submit = { ...delivery, evidence: "main#8" };
  const make = (read: boolean) => new DeliveryReview(store, root, parent.signal, async raw => {
    const packet = JSON.parse(raw);
    packets.push(packet);
    const ref = packets[0].snapshot.background[0].ref;
    if (read && !packet.snapshotRead) return "READ " + ref + " 0";
    return JSON.stringify({passed:true, basis:"receipts", refs:[ref], missing:[]});
  }, new Redactor());
  const approved = await make(true).check(task, rows, submit);
  assert(approved.passed, JSON.stringify(approved));
  assert.equal(packets.length, 2);
  const first = packets[0], item = first.snapshot.background[0];
  assert(!item.cite && !first.receipts.some((p: any) => p.ref === item.ref));
  assert.equal(first.receipts.find((p: any) => p.ref === "main#8").result, rows[7].text);
  assert.equal(first.receipts.find((p: any) => p.ref === "main#12").ok, false);
  assert.equal(packets[1].snapshotRead.result, rows[Number(item.ref.slice(5)) - 1].text);
  assert.deepEqual(approved.refs, [item.ref]);
  assert(!(await make(false).check(task, rows, submit)).passed);
});

test("resuming legacy schedules only updates verified prefixes and keeps the host reminder out of review", async t => {
  const { task } = await fixture(t);
  const template = { ...task, id: "template", scheduleSupplements: ["旧版", "覆盖全部长期补充：新版"] };
  task.scheduleTemplateId = template.id;
  task.answer = "[定时模板长期补充]\n旧版\n覆盖全部长期补充：新版\n用户补充：仅本轮";
  addReviewReminder(task, "本轮恢复提醒");
  const unmatched = { ...task, answer: "引用示例\n" + task.answer };
  const before = unmatched.answer;
  refreshStandingRules(unmatched, template);
  assert.equal(unmatched.answer, before);
  refreshStandingRules(task, template);
  assert.equal(reviewAnswer(task), "[定时模板长期补充]\n覆盖全部长期补充：新版\n用户补充：仅本轮");
  assert.equal(task.answer, reviewAnswer(task) + "\n本轮恢复提醒");
});

test("append-only current-frame report uses the last independent review as its global impact gate", async t => {
  // Long, line-based source extracts share disclosures and table rows. Every
  // chapter also has a distinct assertion deep below the 240-character preview.
  const line = "The archived rate applies at the close of business. See the original settlement schedule for units.";
  const chapter=(n:number)=>[...Array.from({length:148},(_,i)=>i===88?
    "Market "+n+": audited quantity = "+(n===3?"73 shares":"41 lots")+", not provisional." : line),
    "End of market "+n].join("\n");
  const body = Array.from({length:8},(_,i)=>chapter(i+1)).join("\n")+"\nTAIL missing currency unit";
  type Case = { kind:string; count:number; result?:boolean; text?:boolean };
  async function run(c:Case) {
    const {root,store,task,parent}=await fixture(t), record=recordTools(store,root);
    const web=(lang:string)=>({tab:"t",url:"https://example.test/board",text:"state "+lang});

    let expert:any;
    if(c.kind.startsWith("multi")){
      const {recordPhaseInBrief}=await import("../server/core/phase-context");
      for(let n=0;n<2;n++){
        const stage=await store.newSession({taskId:root.taskId,employeeId:root.employeeId,ownerId:root.ownerId,
          phaseParent:root.id,phaseRole:"browser_agent",phaseSeq:n+1});
        await recordPhaseInBrief(store,root.id,{phaseSession:stage.id,role:"browser_agent",seq:n+1,status:"completed",task:"verify market "+n,result:"observed"});
        await recordTools(store,stage)("browser_view",{tab:"t"},{tab:"t",url:"https://market"+n+".test/board",text:"quote table "+n});
        if(n===1)expert=stage;
      }
    }
    const baseline=c.kind==="state" ? await record("browser_view",{tab:"t"},web("en")) :
      await record("read",{path:"quote.csv"},{text:"price, quote for 3 items"});
    root.modelTextV1=c.text ? true : undefined;
    let pass=0; const seen:{i:number; chars:number; delta:boolean}[]=[];
    let addition="";
    const ask:ReviewRequest=async (raw)=>{
      const x=c.text?fixturePacket(raw):JSON.parse(raw);
      const i=x.section.index, d=!!x.appendReview;
      seen.push({i,chars:raw.length,delta:d});
      const sources=x.receipts.map((p:any)=>p.ref);
      if(d) {
        assert.equal(i,8);
        assert(raw.includes("currency=USD") || raw.includes("contradiction"));
        assert.equal(x.appendReview.prior.length,c.kind==="middle"||c.kind==="head"||c.kind==="multiexpert"?6:7);
        const original = x.appendReview.priorText;
        const recovered = original.pages.map((p:any)=>p.runs.flatMap((r:any)=>Array.isArray(r)?
          Array(r[1]).fill(original.lines[r[0]]):[original.lines[r]]).join("\n")).join("");
        assert.equal(recovered,proposal.body.slice(0,recovered.length));
        assert(/Market 3: (?:audited|revised) quantity = 73 shares/.test(recovered));
        assert(!raw.includes("contradiction") || recovered.includes("73 shares"));
      }
      const ok = i!==8 || pass>0 && c.kind!=="irrelevant" && c.kind!=="same" && c.kind!=="replay" && c.kind!=="conflict";
      const missing=ok ? [] : ["Please substantiate the currency unit"];
      if(c.text) return (d ? "IMPACT CLEAR\n" : "") + fixtureReview(raw,{passed:ok,basis:"receipts",
        refs:[d && sources.includes(addition) ? addition : sources[0]],missing});
      if(x.reopened) assert(x.receipts.some((p:any)=>p.ref===addition && p.result.includes(c.kind==="conflict"?"contradiction":"currency=USD")));
      return JSON.stringify({passed:ok,basis:"receipts",refs:ok?(i===8&&addition&&sources.includes(addition)?[addition]:[sources[0]]):[sources[0]],missing,
        ...(d && c.kind!=="nomarker" && {impact:c.kind==="conflict"?"FULL":"CLEAR"})});
    };
    const make=()=>new DeliveryReview(store,root,parent.signal,ask,new Redactor(),"model");
    const proposal={...delivery,body};
    let review=make();
    const initial=await review.check(task,await store.messages(root.id),proposal);
    assert(!initial.passed,JSON.stringify(initial)); assert.equal(seen.length,8,JSON.stringify(seen));
    const seal=await store.object<any>(REVIEW_LEDGER_KIND,root.id);
    assert(seal.append,"missing seal "+JSON.stringify(seal).slice(0,180));
    await store.append(root.id,{role:"tool",name:"task_complete",text:JSON.stringify({code:"delivery_evidence_missing",missing:initial.missing})});
    if(c.kind==="full") await review.invalidateProgress();
    if(expert){
      const r=await recordTools(store,expert)("browser_view",{tab:"t"},{tab:"t",url:c.kind==="multi-state"?
        "https://market1.test/board":"https://settlement.test/currency",text:"currency=USD; explicitly observed current market 1"});
      addition=expert.id+"#"+r.split("#")[1];
    } else if(c.kind==="state") addition=await record("browser_view",{tab:"t"},web("zh"));
    else if(c.kind!=="same" && c.kind!=="same-restart") addition=await record("read",{path:c.kind==="replay"?"quote.csv":"settlement-unit.csv"},
      {text:c.kind==="replay"?"price, quote for 3 items":c.kind==="irrelevant"?"currency=USD for unrelated instrument":
        c.kind==="conflict"?"contradiction: Market 3 audited quantity = 0 shares; currency=USD":"currency=USD for the 3 original items"});
    if(c.kind==="head") proposal.body="Q"+proposal.body.slice(1);
    if(c.kind==="middle"||c.kind==="multiexpert") proposal.body=proposal.body.replace("Market 3: audited quantity","Market 3: revised quantity");
    if(c.kind==="tail") proposal.body+="; now confirmed";
    if(c.kind==="requirement") task.text+=" and compare all providers";
    if(c.kind==="attachment") (proposal as any).files=[{name:"new.txt",size:3,sha256:"new",text:"new"}];
    if(c.kind!=="same" && c.kind!=="replay") review=make();
    pass=1;seen.length=0;
    const attempts:ReviewAttempt[]=[];
    const outcome=await review.check(task,await store.messages(root.id),proposal,attempts);
    assert.equal(outcome.passed,c.result!==false,c.kind+JSON.stringify(outcome));
    assert.equal(seen.length,c.count,c.kind+JSON.stringify(seen));
    if(c.count===1) { assert.equal(seen[0].delta,true);assert.equal(attempts.filter(a=>a.outcome==="reused").length,7); }
    return {calls:seen.length,chars:seen.reduce((n,c)=>n+c.chars,0),outcome,baseline};
  }
  const fast=await run({kind:"eligible",count:1}), slow=await run({kind:"full",count:8});
  assert.equal(fast.outcome.passed,slow.outcome.passed);
  assert(fast.chars < slow.chars/2);
  t.diagnostic("synthetic 8-section retry: "+JSON.stringify({fast:[fast.calls,fast.chars],full:[slow.calls,slow.chars]})+" (requests/initial characters; not latency)");
  await run({kind:"tail",count:1});
  await run({kind:"text",count:1,text:true});
  await run({kind:"head",count:2});
  await run({kind:"middle",count:2});
  await run({kind:"multiexpert",count:2});
  await run({kind:"multi-state",count:8});
  await run({kind:"state",count:8});
  await run({kind:"requirement",count:8});
  await run({kind:"attachment",count:8});
  await run({kind:"irrelevant",count:1,result:false});
  await run({kind:"nomarker",count:9});
  await run({kind:"conflict",count:9,result:false});
  await run({kind:"same",count:0,result:false});
  await run({kind:"same-restart",count:0,result:false});
  await run({kind:"replay",count:0,result:false});
});

test("gap candidates stay scoped, printed once per source batch and never count as validation", async()=>{
  const {locateGaps,trackGapStatus,planGapContinuation}=await import("../server/core/review-gaps");
  const mk=(ref:string,id:string,ok=true)=>({ref,tool:"read",ok,result:"invoice currency baseline",covers:[{id}]});
  const proofs=[mk("client-123#1","invoice.active"),mk("client-123#2","invoice.active"),
    mk("client-123#3","invoice.closed"),mk("client-123#4","invoice.active",false)];
  const raw=new Map(proofs.map(p=>[p,p.result]));
  const gap1="invoice.active 缺「invoice currency」的币种",gap2="invoice.active 缺「invoice currency」的生效日期";
  const inspect=(gaps:string[],frame="f1")=>locateGaps(frame,gaps,"invoice currency",proofs,raw,new Redactor(),
    ["invoice.active","invoice.closed"],new Map([["client-123","work7"]]));
  const gaps=inspect([gap1,gap2,"无名缺口"]);
  assert.deepEqual(gaps.items[0].requirements,["invoice.active"]);
  assert.deepEqual(gaps.items[0].fields,["invoice currency"]);
  assert.notEqual(gaps.items[0].id,gaps.items[1].id);
  assert.equal(gaps.items[2].status,"not_located");
  assert.deepEqual(gaps.batches.map(({id,fingerprints,...batch})=>batch),[{source:"client-123",workId:"work7",refs:["client-123#1","client-123#2"],
    gaps:[gaps.items[0].id,gaps.items[1].id]}]);
  const batch=gaps.batches[0],open=new Set(gaps.items.map(i=>i.id)),current=new Map(proofs.map(p=>[p.ref,p.result]));
  const plan=planGapContinuation(gaps,[gap1,gap2,"无名缺口"],batch.id!,"work7","client-123",current,open)!;
  assert(plan.message.includes(gap1) && plan.message.includes(gap2));
  assert(!planGapContinuation(gaps,[gap1,gap2],batch.id!,"foreign","client-123",current,open));
  current.set("client-123#1","state changed");
  assert(!planGapContinuation(gaps,[gap1,gap2],batch.id!,"work7","client-123",current,open));
  assert.equal(inspect([gap2,gap1+"。"]).items[1].id,gaps.items[0].id);
  assert.notEqual(inspect([gap1],"f2").items[0].id,gaps.items[0].id);
  const separate=inspect(["PR #42 缺字段","PR #52 缺字段","还需 1.5 mg","还需 15 mg"]).items;
  assert.equal(new Set(separate.map(g=>g.id)).size,4);
  const tracked=trackGapStatus(gaps.items,inspect([gap1]));
  assert.deepEqual(tracked.map(t=>t.status),["inspect_existing","not_reported","not_reported"]);
});

test("global-impact directory never hides unique lines or silently truncates large inputs",async()=>{
  const {priorPageText}=await import("../server/core/review-append");
  const page="\nα\n".repeat(150)+"risk buried\nold price=4\n";
  const result=priorPageText([{body:page},{body:page,file:"test.md"}])!;
  for(const p of result.pages) assert.equal(p.runs.flatMap(r=>Array.isArray(r)?Array(r[1]).fill(result.lines[r[0]]):[result.lines[r]]).join("\n"),page);
  assert.equal(priorPageText([{body:"z".repeat(50000)}]),undefined);
});

test("explicit numbered MISSING records normalize only an exact sequential refusal", async t => {
  const numbered = "REVIEW\tFAIL\nBASIS\treceipts\nREFS\tR1\nMISSING\t1\t核实第一项\nMISSING\t2\t核实第二项\nREPAIR\t1\t核实配置\nEND";
  const ok = await simulateVerdict(t, [numbered, approved]);
  assert.equal(ok.calls.length, 1);
  assert.equal(ok.attempts[0].formatIssue?.action, "normalized");
  assert.equal(ok.attempts[0].verdict, "gaps");
  assert.deepEqual(ok.result.missing, ["核实第一项","核实第二项"]);
  for (const bad of [numbered.replace("MISSING\t2", "MISSING\t3"),
    numbered.replace("MISSING\t2\t", "MISSING\t"),
    numbered.replace("FAIL", "PASS"), numbered.replace("REFS\tR1", "REFS\tR99"),
    numbered.slice(0,-4), numbered.replace("REPAIR\t1", "REPAIR\t9")]) {
    const result = await simulateVerdict(t, [bad, approved]);
    assert(!result.result.passed);
    assert.equal(result.calls.length, 1);
  }
});

test("local format failure lets an independent in-flight section finish and reuses exact validated rejection only", async t => {
  const {root,store,task,parent} = await fixture(t);
  root.modelTextV1 = true;
  const rows:Message[] = [{role:"tool",seq:1,name:"read",text:"result inventory"}];
  const proposal = {...delivery, body:"a".repeat(16000)+"b".repeat(1000)};
  let mode = "failure";
  const calls:number[] = [];
  let entered!:()=>void;
  let ready = new Promise<void>(resolve=>entered=resolve);
  let unblock!:()=>void;
  let settled = new Promise<void>(resolve=>unblock=resolve);
  const run = async (body = proposal.body) => {
    const attempts:ReviewAttempt[]=[];
    const checker = new DeliveryReview(store, root, parent.signal, async(raw,signal) => {
      const packet=fixturePacket(raw), index=packet.section.index;
      calls.push(index);
      if(mode==="failure" && index===1) {
        entered();
        await settled;
        signal.throwIfAborted();
        return refused.replace("核实单位","核实真实缺口");
      }
      if(mode==="failure" && index===2) {
        await ready;
        return "REVIEW\tPASS\nBASIS\treceipts\nREFS\tR1\nMISSING\t1\t格式冲突\nEND";
      }
      return approved;
    },new Redactor(),"audit");
    const pending=checker.check(task,rows,{...proposal,body},attempts);
    if(mode==="failure") {
      await ready;
      await new Promise(resolve=>setImmediate(resolve));
      // Without isolation the healthy in-flight request is aborted before release.
      unblock();
    }
    return {result:await pending,attempts};
  };
  const first = await run();
  assert(!first.result.passed && "unavailable" in first.result);
  assert(first.result.missing.some(g=>g.includes("第 2 段")));
  assert(first.result.missing.includes("核实真实缺口"));
  assert(first.attempts.some(a=>a.section===1&&a.verdict==="gaps"));
  const ledger=await store.object<any>(REVIEW_LEDGER_KIND,root.id);
  assert.equal(ledger.rejected.length,1);
  assert.doesNotMatch(JSON.stringify(ledger),/核实真实缺口/);
  rows.push({role:"tool",seq:2,name:"task_complete",text:JSON.stringify({code:"delivery_review_unavailable",missing:first.result.missing})});
  calls.length=0; mode="retry";
  const retry=await run();
  assert(!retry.result.passed);
  assert.deepEqual(retry.result.missing,["核实真实缺口"]);
  assert.deepEqual(calls,[2]);
  assert(retry.attempts.some(a=>a.section===1&&a.outcome==="reused"&&a.verdict==="gaps"));
  // Changed content cannot reuse the earlier technical checkpoint rejection.
  calls.length=0;
  assert((await run(proposal.body+"changed")).result.passed);
  assert(calls.includes(1) && calls.includes(2));
});

test("a format-error checkpoint cannot survive a source revision, stored owner change or user cancellation", async t => {
  for (const mode of ["local-revision","stored-revision","stored-owner","stored-employee","deleted","cancel"]) {
    const {root,store,task,parent}=await fixture(t);
    const durable=structuredClone(task);
    let storedEmployee=root.employeeId!, deleted=false;
    store.employeeTask=async()=>deleted?undefined:{employee:storedEmployee,task:structuredClone(durable)};
    root.modelTextV1=true;
    const rows:Message[]=[{role:"tool",seq:1,name:"read",text:"inventory"}];
    let enter!:()=>void, release!:()=>void;
    const ready=new Promise<void>(r=>enter=r), settled=new Promise<void>(r=>release=r);
    const checker=new DeliveryReview(store,root,parent.signal,async(raw,signal)=>{
      const page=fixturePacket(raw).section.index;
      if(page===1) { enter(); await settled; signal.throwIfAborted(); return approved; }
      await ready;
      return "REVIEW\tPASS\nBASIS\treceipts\nREFS\tR1\nMISSING\t1\tinvalid\nEND";
    },new Redactor(),"audit");
    const pending=checker.check(task,rows,{...delivery,body:"a".repeat(16000)+"b".repeat(1000)});
    await ready;
    await new Promise(r=>setImmediate(r));
    if(mode==="cancel") parent.abort();
    else if(mode==="local-revision") task.revision=1;
    else if(mode==="stored-revision") durable.revision=1;
    else if(mode==="stored-owner") durable.owner={...durable.owner,token:"another-owner"};
    else if(mode==="stored-employee") storedEmployee="another-employee";
    else deleted=true;
    release();
    if(mode==="cancel") await assert.rejects(pending); else assert(!(await pending).passed);
    assert.equal(await store.object(REVIEW_LEDGER_KIND,root.id),undefined);
  }
});

test("completed pass survives only a local format error on its peer, retaining the original receipt", async t=>{
  const {root,store,task,parent}=await fixture(t);
  root.modelTextV1=true;
  const rows:Message[]=[{role:"tool",seq:1,name:"read",text:"original verified receipt"}];
  const proposal={...delivery,body:"a".repeat(16000)+"b".repeat(1000)};
  let fail=true;
  const calls:number[]=[];
  let enter!:()=>void, release!:()=>void;
  const ready=new Promise<void>(r=>enter=r), settled=new Promise<void>(r=>release=r);
  const run=async()=>{
    const attempts:ReviewAttempt[]=[];
    const pending=new DeliveryReview(store,root,parent.signal,async(raw,signal)=>{
      const index=fixturePacket(raw).section.index;
      calls.push(index);
      if(fail&&index===1){enter();await settled;signal.throwIfAborted();return approved;}
      if(fail&&index===2){await ready;return "REVIEW\tPASS\nBASIS\treceipts\nREFS\tR1\nMISSING\t1\tconflict\nEND";}
      return approved;
    },new Redactor(),"audit").check(task,rows,proposal,attempts);
    if(fail){await ready;await new Promise(r=>setImmediate(r));release();}
    return {result:await pending,attempts};
  };
  const first=await run();
  assert(!first.result.passed && "unavailable" in first.result);
  assert(first.attempts.some(a=>a.section===1 && a.verdict==="passed"));
  const saved=await store.object<any>(REVIEW_LEDGER_KIND,root.id);
  assert.deepEqual(saved.sections.map((s:any)=>[s.index,s.refs]),[[0,["main#1"]]]);
  fail=false;calls.length=0;
  const retry=await run();
  assert(retry.result.passed);
  assert.deepEqual(calls,[2]);
  assert(retry.attempts.some(a=>a.section===1&&a.outcome==="reused"));
});
