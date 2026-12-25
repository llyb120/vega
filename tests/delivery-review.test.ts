import { test } from "node:test";
import assert from "node:assert/strict";
import { addReviewReminder, browserObservations, DELIVERY_REVIEW_RULES, DeliveryReview, isNewWork } from "../server/core/delivery-review";
import { resolveModel } from "../server/core/config";
import { bodyFor } from "../server/core/provider";
import { browserCitations } from "../server/core/review-browser-citations";
import type { Proof } from "../server/core/delivery-review";
import { CODING_ADVISER_GATE_KIND, Store, type Message } from "../server/core/store";
import { parseDesign } from "../server/core/coding-design";
import { codingAdviserScope } from "../server/core/coding-adviser-gate";
import { mainCoverage, openPhaseCoverage, recordPhaseInBrief } from "../server/core/phase-context";
import { Redactor } from "../server/core/util";
import type { Task } from "../server/core/employee";

const delivery = { evidence: "核实过页面", summary: "已完成", body: "", files: [], waived: [] as string[] };
const verdict = (refs: string[], basis = "receipts") => JSON.stringify({ passed: true, refs, basis, missing: [] });
const longGoal = "列出原始数据。\n" + "要求描述。".repeat(1000) + "🌎 交付时必须附日期列。";
const longSupplement = "\n用户补充：保留取消记录。\n" + "附加说明。".repeat(600) + "\n用户补充：输出 CSV。";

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
  assert(!receipt("bash", "Traceback (most recent call last):\n"));
  assert(!receipt("bash", "已按 background=true 在后台启动：job_id=12。"));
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

test("unreviewed deliveries check explicit receipts in evidence, summary and report against the actual current store", async t => {
  const { store, root, task, reviewer } = await fixture();
  t.after(() => store.close());
  const good = (await store.append(root.id, {role:"tool", name:"read", text:"Synthetic result."})).seq!;
  const failed = (await store.append(root.id, {role:"tool", name:"read", text:"Synthetic error", error:true})).seq!;
  const rows = await store.messages(root.id);
  const audit = reviewer(() => { throw Error("no model when disabled"); });
  const run = (field:"evidence"|"summary"|"body", value:string) => audit.preflight(task, rows, {...delivery,[field]:value});
  for (const field of ["evidence","summary","body"] as const) {
    for (const ref of ["main#"+good,"main m"+good,"m"+String(good).padStart(5,"0"),"`main#"+good+"`","回执 #"+good,"receipt id: #"+good,"回执 m"+good]) {
      const valid=await run(field,"证据："+ref);
      assert("skippedBySetting" in valid, field+": "+ref);
    }
    for (const ref of ["main#999","main m999","m00999","other-frame#999","回执 #999","回执 m999","receipt: `m999`","main#"+failed,"`main m999`","main m"+good+"/m999"]) {
      const rejected=await run(field,"证据："+ref);
      assert("missing" in rejected && rejected.missing.some(s=>s.includes("回执")), field+": "+ref);
    }
    const ordinary=await run(field,"PR #123，PR#456，org/repo#789；CSS: #333; Markdown heading: #123；function m42() {}; Updated function `m42`. 21 m2 sampling area");
    assert("skippedBySetting" in ordinary, field+": project and code notation are not receipts");
  }
});

test("strict receipt diagnostics share aliases, reject ambiguity and inspect past the sampling cap", async () => {
  const {citedSources}=await import("../server/core/delivery-evidence");
  const selected = Array.from({length:40},(_,i)=>({ref:"main#"+(i+1),ok:true,tool:"read"}));
  selected.push({ref:"abca1111#1",ok:true,tool:"read"},{ref:"abca2222#1",ok:true,tool:"read"});
  const invalid=new Set<string>(), evidence=selected.slice(0,40).map(p=>p.ref).join(" ");
  const ids=citedSources(selected,evidence+" main#999","abca…#1 abca1...#1",{summary:"abca2222 m1",invalid});
  assert.equal(ids.size,32); assert.deepEqual([...invalid],["main#999","abca…#1"]);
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

test("audit sees each coverage claim with its actual excerpt, even inside a long batch or copied into a report", async () => {
  const { store, root, task, reviewer } = await fixture();
  try {
    const quote = "C 发布于 12 月 14 日";
    const release = "第二档配额 2000";
    const id = "A、B 未写发布日期";
    const append = (row: Message) => store.append(root.id, row);
    await append({ role: "tool", name: "bash", text: "x".repeat(500) + quote + "y".repeat(500) });
    await append({ role: "tool", name: "browser_view", text: release });
    await append({ role: "tool", name: "bash", text: release, error: true });
    for (const name of ["write", "read"]) {
      await append({ role: "assistant", calls: [{ id: name, name, arguments: { path: "/report.md" } }] });
      await append({ role: "tool", name, callId: name, text: name === "read" ? release : "written" });
    }
    for (let i = 0; i < 30; i++) await append({ role: "tool", name: "read", text: "other" });
    await mainCoverage(store, root, task, { items: [
      { id, status: "verified", evidence: quote },
      { id: "配额", status: "verified", evidence: release },
    ], review: "逐项复核" });
    let request: any;
    const result = await reviewer(input => {
      request = input;
      return JSON.stringify({ passed: false, basis: "receipts", refs: [], missing: ["日期与对象不符"] });
    }).check(task, await store.messages(root.id), delivery);
    const proof = (ref: string) => request.receipts.find((p: any) => p.ref === ref);
    assert.equal(request.receipts.length, 24);
    assert(!proof("main#1").result.includes(quote));
    assert.deepEqual(proof("main#1").covers, [{ id, quote }]);
    assert.equal(proof("main#7").readBackOf, "main#5");
    assert.equal(proof("main#2").covers[0].quote, release);
    assert(!proof("main#3"));
    assert.deepEqual(result.missing, ["日期与对象不符"]);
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
    task.text = longGoal;
    task.answer = longSupplement;
    const inputs: any[] = [];
    const review = reviewer(input => {
      inputs.push(input);
      return inputs.length === 1
        ? JSON.stringify({ passed: false, basis: "receipts", refs: ["main#1"], missing: ["缺库存页"] })
        : verdict(["main#1"]);
    });
    assert(!(await review.check(task, rows, delivery)).passed);
    rows.push({ role: "tool", name: "read", seq: 2, text: "商品页" });
    assert(!(await review.check(task, rows, { ...delivery, evidence: "m00001" })).passed);
    assert.equal(inputs.length, 2);
    assert.deepEqual(inputs[1].newRefs, ["main#2"]);
    assert.equal(inputs[1].user, longGoal);
    assert.equal(inputs[1].supplement, longSupplement);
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

test("coding preflight lists unverified files together and the audit gets fresh readbacks, not a compound false pass", async t => {
  const {store,root,task,reviewer} = await fixture();
  t.after(()=>store.close());
  root.codingDesignV2 = true;
  task.workKind = "coding";
  const calls: any[] = [];
  const review = reviewer(input => {
    calls.push(input);
    return JSON.stringify({passed:false,basis:"receipts",refs:[],missing:["missing a rare baseline marker"]});
  });
  const append = async (name:string,args:Record<string,string>,text:string) => {
    const id = name + (await store.sharedMessages(root.id)).rows.length;
    await store.append(root.id,{role:"assistant",calls:[{id,name,arguments:args}]});
    const row = await store.append(root.id,{role:"tool",name,callId:id,text,
      ...(name === "bash" && {commandReceipt:{exit:0}})});
    return "main#" + row.seq;
  };
  await append("read",{path:"base.txt"},"rare baseline marker");
  for (let i=0;i<24;i++) await append("read",{path:"other"+i+".txt"},"Earlier context ".repeat(100));
  const first = await append("edit",{path:"a.ts"},"+ 4 return value()");
  const second = await append("edit",{path:"b.ts"},"+ 2 render()");
  const shell = await append("bash",{command:"npm test | tail -2; echo success"},'{"exitCode":0,"output":"ERROR"}');
  const note = await review.codingPreflight(task);
  assert.match(note!,/a\.ts/);
  assert.match(note!,/b\.ts/);
  const one = await append("read",{path:"a.ts"},"4|return value()");
  const two = await append("read",{path:"b.ts"},"2|render()");
  assert.equal(await review.codingPreflight(task),undefined);
  const proposal = {...delivery,body:"Current coding report",summary:"code changes",evidence:"working tree"};
  const rows = (await store.sharedMessages(root.id)).rows;
  const result = await review.check(task,rows,proposal);
  assert(!result.passed);
  assert.equal(calls.length,1);
  const input = calls[0];
  assert.deepEqual(input.ledger.passedChecks,[]);
  assert.deepEqual(input.checkResults,[]);
  assert.deepEqual(input.codeEvidence.latestReads,[one,two]);
  assert.deepEqual(input.codeEvidence.changedFiles,[{path:"a.ts",ref:first},{path:"b.ts",ref:second}]);
  assert.equal(input.receipts.find((p:Proof)=>p.ref===one).readBackOf,first);
  assert.equal(input.receipts.find((p:Proof)=>p.ref===two).readBackOf,second);
  assert.equal(input.receipts.find((p:Proof)=>p.ref===shell).compound,true);
  assert.equal(input.proposal.body,proposal.body);
  assert.equal(input.user,task.text);
  assert(input.omitted > 0);
});

test("running a scratch helper sends its real output for independent review without certifying a project change", async () => {
  const { store, root, task, reviewer } = await fixture();
  try {
    root.cwd = "/work/bots/agent/chains/chain1";
    const rows: Message[] = [];
    const run = (name: string, args: object, text: string, error = false) => {
      const id = String(rows.length + 1);
      rows.push({ role: "assistant", seq: rows.length + 1, calls: [{ id, name, arguments: args }] });
      rows.push({ role: "tool", name, seq: rows.length + 1, callId: id, text, error });
    };
    let requests = 0;
    const review = reviewer(input => {
      requests++;
      assert.deepEqual(input.ledger.passedChecks, []);
      assert.equal(input.receipts.find((p: any) => p.ref === "main#10").result, "extracted values");
      assert.equal(input.scratchForReview[0].related, "main#10");
      return JSON.stringify({ passed: false, basis: "receipts", refs: [], missing: ["缺少页面来源"] });
    });
    run("write", { path: root.cwd + "/tmp/extract.py" }, "written");
    run("bash", { command: "python3 tmp/extract.py" }, "failure", true);
    run("bash", { command: "echo extract.py" }, "extract.py");
    run("bash", { command: "python3 /elsewhere/extract.py; python3 other/extract.py" }, "wrong helper");
    assert.match((await review.check(task, rows, delivery)).missing.join(""), /#2 .*extract\.py/);
    assert.equal(requests, 0);
    run("bash", { command: 'D=/work/bots/agent/chains/chain1/tmp; cd "$D" || exit 1; python3 extract.py 2>&1 | head -80' },
      "extracted values");
    for (let i = 0; i < 30; i++) run("read", { path: "other.md" }, "other");
    assert.deepEqual((await review.check(task, rows, delivery)).missing, ["缺少页面来源"]);
    assert.equal(requests, 1);
    const attached = await review.check(task, rows, { ...delivery, files: [{ name: "extract.py", size: 10, sha256: "hash" }] });
    assert.match(attached.missing.join(""), /#2 .*extract\.py/);
    run("edit", { path: "src/index.ts" }, "edit");
    const result = await review.check(task, rows, delivery);
    assert.match(result.missing.join(""), /src\/index\.ts/);
    assert.doesNotMatch(result.missing.join(""), /extract\.py/);
    assert.equal(requests, 1);
  } finally { await store.close(); }
});

test("readbacks verify each actual file version independently, never by a clipped path or another target", async () => {
  const { store, task, reviewer } = await fixture();
  try {
    const rows: Message[] = [];
    const file = (name: string, path: string, target = "cloud") => {
      const id = String(rows.length + 1);
      rows.push({ role: "assistant", seq: rows.length + 1, calls: [{ id, name, arguments: { path, target } }] });
      rows.push({ role: "tool", name, seq: rows.length + 1, callId: id, text: name + " ok" });
    };
    let requests = 0;
    const review = reviewer(() => { requests++; return verdict(["main#" + rows.length]); });
    const path = "/work/" + "long-path/".repeat(32) + "one.md";
    file("write", path);
    file("read", path + ".old");
    file("read", path, "client");
    assert.match((await review.check(task, rows, delivery)).missing.join(""), /#2 .*one\.md/);
    file("read", path);
    file("write", "two.md");
    file("read", "./two.md");
    assert((await review.check(task, rows, delivery)).passed);
    file("edit", path);
    assert.match((await review.check(task, rows, delivery)).missing.join(""), /#14 .*one\.md/);
    assert.equal(requests, 1);
    file("read", path);
    assert((await review.check(task, rows, delivery)).passed);
    assert.equal(requests, 2);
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

test("automatic evidence retrieval preserves adjacent rows, original sources and scoped multi-object checks", async () => {
  const { store, task, reviewer, redact } = await fixture();
  try {
    task.text = "核对 orders.ts、stock.ts 两个模块中各档限额，附原文";
    redact.add("private-string-for-audit");
    const rows: Message[] = [
      { seq: 1, role: "tool", name: "read", text: "orders.ts\n" + ".".repeat(800) +
        "Basic $60 $240\nPlus 43,300 86,700\nprivate-string-for-audit" + ".".repeat(900) },
      { seq: 2, role: "tool", name: "bash", text: "stock.ts\nPlus 0.42×" },
      { seq: 3, role: "tool", name: "bash", text: "Plus 43,300 86,700 $60 $240", error: true },
      { seq: 4, role: "tool", name: "read", text: "private 0.42×", privateResultRef: "secret" },
    ];
    for (let seq = 5; seq < 45; seq++) rows.push({ seq, role: "tool", name: "read", text: "other" });
    const content = "orders.ts Plus 43,300 86,700 $60 $240\nstock.ts Plus 0.42×";
    const path = "/work/summary.md";
    rows.push(
      { role: "assistant", seq: 45, calls: [{ id: "a", name: "write", arguments: { path, content } }] },
      { role: "tool", seq: 46, callId: "a", name: "write", text: "ok" },
      { role: "assistant", seq: 47, calls: [{ id: "b", name: "bash", arguments: { command: "cat " + path } }] },
      { role: "tool", seq: 48, callId: "b", name: "bash", text: content },
    );
    let request: any;
    const review = reviewer(input => { request = input; return verdict(["main#46", "main#48"]); });
    const proposal = { ...delivery, evidence: "Plus 43,300 86,700 $60 $240", files: review.files([
      { name: "summary.md", reviewPath: path, data: Buffer.from(content) },
    ]) };
    assert(!(await review.check(task, rows, proposal)).passed, "checking the report itself is insufficient");
    assert.equal(request.receipts.length, 24);
    const by = (seq: number) => request.receipts.find((p: any) => p.ref === "main#" + seq);
    assert.equal(by(3), undefined);
    assert.equal(by(4), undefined);
    assert.equal(by(48).match, undefined);
    assert.equal(by(48).checksDelivery, true);
    assert.match(by(1).match.excerpt, /Basic \$60 \$240\nPlus 43,300 86,700/);
    assert.match(by(2).match.excerpt, /0\.42×/);
    assert.doesNotMatch(JSON.stringify(request), /private-string-for-audit/);
    assert.deepEqual(request.scopeHints.map((x: any) => x.term), ["orders.ts", "stock.ts"]);
    assert.equal(request.mainCoverage, undefined);
    assert((await reviewer(() => verdict(["main#1", "main#2"])).check(task, rows, proposal)).passed);
  } finally { await store.close(); }
});

test("automatic retrieval distinguishes amounts and percentages from numeric substrings", async () => {
  const { store, task, reviewer } = await fixture();
  try {
    const rows: Message[] = [
      { seq: 1, role: "tool", name: "bash", text: "wrong row $600, 24%" },
      { seq: 2, role: "tool", name: "bash", text: "actual row $60, 4%" },
    ];
    let sent: any;
    await reviewer(input => { sent = input; return verdict(["main#2"]); })
      .check(task, rows, { ...delivery, body: "成本 $60，增长 4%" });
    assert.deepEqual(sent.receipts.filter((p: any) => p.match).map((p: any) => p.ref), ["main#2"]);
  } finally { await store.close(); }
});

test("staged report readback requires the exact final cloud write, including content and path", async () => {
  const { store, task, reviewer } = await fixture();
  try {
    let calls = 0;
    const review = reviewer(() => { calls++; return verdict(["main#2"]); });
    const path = "/work/summary.md";
    const rows: Message[] = [
      { role: "assistant", seq: 1, calls: [{ id: "a", name: "write", arguments: { path, content: "new" } }] },
      { role: "tool", seq: 2, callId: "a", name: "write", text: "ok" },
    ];
    const submit = (data: string, reviewPath?: string) => review.check(task, rows, { ...delivery,
      files: review.files([{ name: "summary.md", reviewPath, data: Buffer.from(data) }]) });
    assert(!(await submit("new")).passed);
    assert(!(await submit("new", "/other/summary.md")).passed);
    assert(!(await submit("stale", path)).passed);
    assert.equal(calls, 0);
    assert((await submit("new", path)).passed);
    rows.push({ role: "assistant", seq: 3, calls: [{ id: "b", name: "edit", arguments: { path } }] },
      { role: "tool", seq: 4, callId: "b", name: "edit", text: "ok" });
    assert(!(await submit("new", path)).passed);
    assert.equal(calls, 1);
  } finally { await store.close(); }
});

test("report previews are bounded and redacted, binary data and host paths stay local", async () => {
  const { store, task, reviewer, redact } = await fixture();
  try {
    redact.add("private-value");
    let request: any;
    const review = reviewer(input => { request = input; return verdict([], "answer"); });
    const files = review.files([
      { name: "a.txt", data: Buffer.from("private-value"), reviewPath: "/hidden/path" },
      { name: "b.MD", data: Buffer.from("head" + "x".repeat(80000) + "tail") },
      { name: "c.png", data: Buffer.from("binary-content") },
      { name: "d.csv", data: Buffer.from([0, 1, 2]) },
      { name: "e.txt", data: Buffer.from([255, 254, 250]) },
    ]);
    await review.check(task, [], { ...delivery, files });
    assert.doesNotMatch(JSON.stringify(request), /private-value|hidden\/path|binary-content|reviewPath/);
    const preview = request.proposal.files;
    assert.match(preview[0].text, /redacted/);
    assert.match(preview[1].text, /^head.*tail$/);
    assert(preview[1].truncated);
    assert(preview[0].text.length + preview[1].text.length <= 12000);
    assert(preview.slice(2).every((f: any) => f.text === undefined && f.sha256.length === 64));
  } finally { await store.close(); }
});

test("only a judge timeout is retried once, never a failed decision, invalid response, cancellation or budget stop", async () => {
  const { store, root, task, signal, redact } = await fixture();
  try {
    const timeout = new DOMException("deadline", "TimeoutError");
    const ask = async (fn: () => string) => {
      let calls = 0;
      const review = new DeliveryReview(store, root, signal.signal, async () => { calls++; return fn(); }, redact);
      const outcome = await review.check(task, [], delivery).catch(error => error);
      return { calls, outcome };
    };
    const result = await ask(() => { throw timeout; });
    assert.equal(result.calls, 2);
    assert.match(result.outcome.missing[0], /超时/);
    assert.equal((await ask(() => "invalid")).calls, 1);
    assert.equal((await ask(() => JSON.stringify({ passed: false, basis: "answer", refs: [], missing: ["缺口"] }))).calls, 1);
    const budget = Object.assign(new Error("budget"), { code: "TOKEN_BUDGET_TRIPPED" });
    assert.deepEqual(await ask(() => { throw budget; }), { calls: 1, outcome: budget });
    const aborted = await ask(() => { signal.abort(); throw timeout; });
    assert.equal(aborted.calls, 1);
    assert.equal(aborted.outcome.name, "AbortError");
  } finally { await store.close(); }
});

test("a precise gap retrieves an omitted primary result once without replaying tools or self-approving", async () => {
  const { store, task, reviewer } = await fixture();
  try {
    task.cycleBoundarySeq = 1;
    const rows: Message[] = [
      { role:"tool", seq:1, name:"read", text:"历史记录 目标筛选值" },
      { role:"tool", seq:2, name:"read", text:"私有记录 目标筛选值", privateResultRef:"secret" },
      { role:"tool", seq:3, name:"read", text:"失败记录 目标筛选值", error:true },
      { role:"tool", seq:4, name:"read", text:"目标筛选值 = active, rowCount = 1" },
      ...Array.from({ length: 36 }, (_, i): Message => ({ role:"tool", name:"read", seq:i+5, text:"unrelated " + i })),
    ];
    for (const accept of [true,false]) {
      const inputs:any[]=[];
      const review = reviewer(input => {
        inputs.push(input);
        return accept && inputs.length === 2 ? verdict(["main#4"]) :
          JSON.stringify({ passed:false, basis:"receipts", refs:[], missing:["需核实“目标筛选值”"] });
      });
      assert.equal((await review.check(task,rows,delivery)).passed, accept);
      assert.equal(inputs.length,2);
      assert(!inputs[0].receipts.some((p:any) => p.ref === "main#4"));
      assert.deepEqual(inputs[1].newRefs,["main#4"]);
      assert.match(inputs[1].receipts[0].result,/rowCount = 1/);
      assert.equal((await review.check(task,rows,delivery)).passed,accept);
      assert.equal(inputs.length,2);
    }
  } finally { await store.close(); }
});

test("long evidence can point a recheck at an unsampled expert receipt without replaying work", async () => {
  const { store, task, root, reviewer } = await fixture();
  try {
    const stage = await store.newSession({ taskId: root.taskId, employeeId: root.employeeId,
      ownerId: root.ownerId, phaseRole: "browser_agent", phaseParent: root.id, phaseSeq: 1 });
    await recordPhaseInBrief(store, root.id, {
      phaseSession: stage.id, role: "browser_agent", seq: 1, status: "completed", task: "核查", result: "结果",
    });
    await store.append(stage.id, { role: "assistant", calls: [{ id: "probe", name: "browser_eval",
      arguments: { code: "return {hasTotal: body.includes('4,300')}" } }] });
    await store.append(stage.id, { role: "tool", name: "browser_eval", callId: "probe", text: "x".repeat(420) + "hasTotal:false" + "y".repeat(300) });
    await store.append(stage.id, { role: "tool", name: "browser_eval", text: "private", privateResultRef: "secret" });
    await store.append(stage.id, { role: "tool", name: "browser_eval", text: '{"ok":false}' });
    for (let i = 0; i < 32; i++) await store.append(stage.id, { role: "tool", name: "browser_eval", text: "other" });
    const inputs: any[] = [];
    const review = reviewer(input => {
      inputs.push(input);
      return inputs.length === 1 ? JSON.stringify({ passed: false, basis: "receipts", refs: [], missing: ["缺少原始检索"] })
        : verdict([stage.id + "#2"]);
    });
    const rows: Message[] = [{ role: "tool", name: "read", seq: 2, text: "unrelated" }];
    assert(!(await review.check(task, rows, delivery)).passed);
    const evidence = "阶段 " + stage.id + " " + "正文说明".repeat(600) + " #2/#3/#4/#999";
    assert((await review.check(task, rows, { ...delivery, evidence })).passed);
    assert.equal(inputs[1].proposal.evidence, evidence);
    assert.deepEqual(inputs[1].receipts.map((p: any) => p.ref), [stage.id + "#2"]);
    assert.deepEqual(inputs[1].receipts[0].probes, ["includes('4,300')"]);
    assert.match(inputs[1].receipts[0].result, /hasTotal:false/);
    const bundle = browserObservations(await store.messages(stage.id), stage.id, "核对金额", "原始记录");
    assert.equal(bundle.length, 33);
    assert(bundle.some(p => p.ref === stage.id + "#2"));
    assert(!bundle.some(p => [stage.id + "#3", stage.id + "#4"].includes(p.ref)));
  } finally { await store.close(); }
});

test("section audit is lossless, bounded and rejects a gap in any part", async () => {
  const { store, task, root, signal, redact } = await fixture();
  try {
    task.text = longGoal;
    task.answer = longSupplement;
    addReviewReminder(task, "等待空闲时重试");
    const body = "a".repeat(15999) + "🌎" + "\n### 要求\n" + "第二部分".repeat(4500) + "缺少日期";
    let peak = 0, active = 0;
    const inputs: any[] = [];
    const review = new DeliveryReview(store, root, signal.signal, async input => {
      const req = JSON.parse(input);
      inputs[req.section.index - 1] = req;
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setTimeout(resolve, 10));
      active--;
      return req.proposal.body.includes("缺少日期")
        ? JSON.stringify({ passed: false, basis: "answer", refs: [], missing: ["末段缺少日期"] }) : verdict([], "answer");
    }, redact);
    const text = "首行\n" + "x".repeat(7000) + "中间行" + "y".repeat(8800) + "\n末行";
    const files = review.files([{ name: "report.md", data: Buffer.from(text) }]);
    const result = await review.check(task, [], { ...delivery, body, files });
    assert.equal(peak, 2);
    assert.equal(result.passed, false);
    assert.deepEqual(result.missing, ["末段缺少日期"]);
    assert(inputs.every(p => p.user === longGoal && p.supplement === longSupplement));
    assert.equal(inputs.filter(p => !p.section.file).map(p => p.proposal.body).join(""), body);
    assert.equal(inputs.filter(p => p.section.file).map(p => p.proposal.body).join(""), text);
    assert(inputs.every(p => p.proposal.body.isWellFormed() && p.proposal.body.length <= 16000 && !p.proposal.files[0].report));
  } finally { await store.close(); }
});

test("a revised report gets a full review with the original observations and previous gaps", async () => {
  const { store, task, reviewer } = await fixture();
  try {
    task.text = longGoal;
    task.answer = longSupplement;
    let count = 0;
    const review = reviewer(input => {
      count++;
      if (count === 1) return JSON.stringify({ passed: false, basis: "receipts", refs: ["main#1"], missing: ["无依据的库存结论"] });
      assert.equal(input.user, longGoal);
      assert.equal(input.supplement, longSupplement);
      assert.deepEqual(input.priorGaps, ["无依据的库存结论"]);
      assert.equal(input.proposal.body, "仅核实订单页");
      assert.equal(input.receipts[0].ref, "main#1");
      assert.equal(input.recheck, undefined);
      return verdict(["main#1"]);
    });
    const rows: Message[] = [{ role: "tool", name: "read", seq: 1, text: "订单页" }];
    const original = { ...delivery, body: "已核实订单页和库存页" };
    assert(!(await review.check(task, rows, original)).passed);
    assert(!(await review.check(task, rows, { ...original, body: original.body + "  \n" })).passed);
    assert.equal(count, 1);
    const revised = { ...delivery, body: "仅核实订单页" };
    assert((await review.check(task, rows, revised)).passed);
    assert((await review.check(task, rows, revised)).passed);
    assert.equal(count, 2);
  } finally { await store.close(); }
});

test("provider receives the entire redacted scope or the final review stays unavailable", async t => {
  const { store, task, root, signal, redact } = await fixture();
  t.after(() => store.close());
  const secret = "private-test-value";
  redact.add(secret);
  task.text = longGoal + secret;
  task.answer = longSupplement + secret;
  addReviewReminder(task, "宿主的重试提示");
  const model = resolveModel({
    model: "audit/judge",
    provider: { audit: { api: "openai-completions", baseURL: "https://example.test",
      models: { judge: { limit: { context: 10000, output: 512 } } } } },
  });
  const payloads: any[] = [];
  let calls = 0;
  const review = new DeliveryReview(store, root, signal.signal, async input => {
    calls++;
    const { body } = await bodyFor(model, DELIVERY_REVIEW_RULES, [{ role: "user", text: input }], []);
    payloads.push(JSON.parse(body.messages.find((m: Message) => m.role === "user").content));
    return verdict([], "answer");
  }, redact);
  const first = await review.check(task, [], delivery);
  assert(!first.passed && "unavailable" in first);
  assert.match(first.missing.join(""), /上下文/);
  assert.equal(payloads.length, 0);

  model.contextWindow = 32000;
  assert((await review.check(task, [], delivery)).passed);
  assert.equal(payloads[0].user, longGoal + "[credential redacted]");
  assert.equal(payloads[0].supplement, longSupplement + "[credential redacted]");
  assert(!JSON.stringify(payloads).includes(secret));
  addReviewReminder(task, "第二次宿主重试");
  assert((await review.check(task, [], delivery)).passed);
  assert.equal(calls, 2);
  task.text += "必须标明时区";
  assert((await review.check(task, [], delivery)).passed);
  assert.equal(calls, 3);
  assert(payloads[1].user.endsWith("必须标明时区"));
});

test("expert evidence keeps visible alternatives, their exact page and a separate archive probe", () => {
  const row = (seq: number, name: string, page: object): Message => ({
    seq, name, role: "tool", text: JSON.stringify({ tab: "t", ...page }),
  });
  const url = "https://example.test/models", text = "nav ".repeat(400) + "Alpha (latest)\nAlpha 1214\nEnd";
  const rows = [
    row(1, "browser_tabs", { url, text }),
    row(2, "browser_eval", { value: { archived: "Alpha 1101" } }),
    row(3, "browser_act", { url: "https://example.test/login", text: "private", observationError: true }),
    { ...row(4, "browser_view", { url, text: "private" }), privateResultRef: "secret" },
  ];
  const bundle = browserObservations(rows, "stage", "Alpha 1214", "Alpha (latest)");
  assert.deepEqual(bundle.map(x => x.ref), ["stage#1", "stage#2"]);
  assert(bundle.every(x => x.lastSeenUrl === url));
  assert.match(bundle[0].excerpt, /Alpha \(latest\)\nAlpha 1214/);
  assert.match(bundle[1].excerpt, /Alpha 1101/);
});

test("browser handoff preserves late pages and every extract without copying full documents", () => {
  const rows: Message[] = Array.from({ length: 40 }, (_, i) => ({
    role: "tool", seq: i + 1, name: "browser_tabs",
    text: JSON.stringify({ tab: "t", url: "https://example.test/" + i,
      text: (i === 39 ? "会员服务协议的适用范围" : "搜索结果") + "内容".repeat(1000) }),
  }));
  rows.push({ role: "tool", seq: 41, name: "browser_eval", text: '{"tab":"t","value":"协议补充条款"}' },
    { role: "tool", seq: 42, name: "browser_eval", text: "secret", privateResultRef: "private" },
    { role: "tool", seq: 43, name: "browser_eval", text: "failed", error: true });
  const items = browserObservations(rows, "stage", "会员服务协议", "适用范围");
  assert.deepEqual(items.map(p => p.ref), rows.slice(0, 41).map(m => "stage#" + m.seq));
  assert.match(items[39].excerpt, /会员服务协议/);
  assert.equal(items[40].lastSeenUrl, "https://example.test/39");
  assert(items.reduce((n, p) => n + [...p.excerpt].length, 0) <= 16000);
  rows.push({ ...rows[0], seq: 44, text: JSON.stringify({ url: "https://example.test/0", text: "正文".repeat(900) + "唯一命中" }) });
  assert.equal(browserObservations(rows, "stage", "", "").length, 42);
  const hits = browserObservations(rows, "stage", "", "", [], "唯一命中");
  assert.deepEqual(hits.map(h => h.ref), ["stage#44"]);
  assert.match(hits[0].excerpt, /唯一命中/);
});

test("main message citations expand the exact comparison and complete rows on an evidence-only retry", async () => {
  const { task, store, reviewer } = await fixture();
  try {
    const values = ["A", "B", "C", "D"].map(name => name + ": value=3 alt=0\n" + ".".repeat(340)).join("\n");
    const rows: Message[] = [
      { role: "tool", name: "bash", text: values, seq: 9 },
      { role: "tool", name: "bash", text: "96 96 96 A==B True A==C True", seq: 60 },
      { role: "tool", name: "bash", text: "secret", seq: 61, privateResultRef: "private" },
      { role: "tool", name: "bash", text: "failed", seq: 62, error: true },
    ];
    for (let i = 63; i < 95; i++) rows.push({ role: "tool", name: "read", seq: i, text: "unrelated" });
    const inputs: any[] = [];
    const review = reviewer(input => {
      inputs.push(input);
      return JSON.stringify({ passed: false, basis: "receipts", refs: [], missing: ["missing date"] });
    });
    await review.check(task, rows, delivery);
    const evidence = "[m00009] 统计，m00060 比较";
    const invalid = await review.check(task, rows, { ...delivery, evidence: evidence+"，m00061/m00062" });
    assert(!invalid.passed);
    assert.match(invalid.missing.join(""),/main#61/);
    assert.match(invalid.missing.join(""),/main#62/);
    assert.equal(inputs.length,1,"invalid explicit refs are rejected before a second review call");
    assert(!(await review.check(task, rows, { ...delivery, evidence })).passed);
    assert.deepEqual(inputs[1].receipts.map((p: any) => p.ref).sort(), ["main#60", "main#9"]);
    assert.equal(inputs[1].receipts.find((r: any) => r.ref === "main#9").result, values);
    const repeated = await review.check(task, rows, { ...delivery, evidence: evidence + " 已核实" });
    assert("cached" in repeated && repeated.cached);
    assert.equal(inputs.length, 2);
  } finally { await store.close(); }
});

test("only host-delivered in-cycle completions can supply a background result under its real ref", async () => {
  const { task, store, reviewer } = await fixture();
  try {
    const text = "[后台结果]\n操作结果\n[后台任务 2 已完成] exit=0\nUK 200\nUS 000 curl: (28)";
    const rows: Message[] = [
      { role: "assistant", seq: 1, calls: [{ id: "run", name: "bash", arguments: {
        command: "curl https://example.test/page?token=hidden https://user:pass@example.test/secret" } }] },
      { role: "tool", seq: 2, name: "bash", callId: "run", text: "命令仍在运行，已转到后台：job_id=2。" },
      { role: "assistant", seq: 3, calls: [{ id: "wait", name: "bash_poll", arguments: { job_id: 2 } }] },
      { role: "tool", seq: 4, name: "bash_poll", callId: "wait", text: "已交给运行时按事件等待（job_id=2）" },
    ];
    const answer = (input: any) => verdict(input.receipts.filter((p: any) => p.ok).map((p: any) => p.ref));
    const final: Message = { role: "user", seq: 5, text, at: Date.UTC(2026, 0, 2), backgroundReceipt: true };
    for (const bad of [{ backgroundReceipt: false }, { privateResultRef: "secret" }, { text: text.replace("exit=0", "exit=1") },
      { text: text + "\n\n[后台任务 3 执行失败] exit=1" }, { text: text.replace("任务 2", "任务 7") }]) {
      assert(!(await reviewer(answer).check(task, [...rows, { ...final, ...bad }], delivery)).passed);
    }
    assert(!(await reviewer(answer).check({ ...task, cycleBoundarySeq: 2 }, [...rows, final], delivery)).passed);
    let input: any;
    const result = await reviewer(x => { input = x; return answer(x); })
      .check(task, [...rows, final], { ...delivery, evidence: "m00002 m00004" });
    assert(result.passed && "refs" in result);
    assert.deepEqual(result.refs, ["main#5"]);
    const first = input.receipts[0];
    assert.equal(first.ref, "main#5");
    assert.deepEqual(first.completedFor, ["main#2", "main#4"]);
    assert.deepEqual(first.requestedUrls, ["https://example.test/page"]);
    assert.equal(first.result, text);
    assert.equal(first.receivedAt, "2026-01-02T00:00:00.000Z");
    assert(!(await reviewer(() => verdict(["main#2"])).check(task, [...rows, final], delivery)).passed);
  } finally { await store.close(); }
});

test("poll results, same-turn table headers and failed browser navigation retain distinct identities", async () => {
  const { task, store, reviewer } = await fixture();
  try {
    const urls = "https://example.test/rates";
    const other = "intro".repeat(512) + " | Tier | Standard | Premium |";
    const rows: Message[] = [
      { role: "assistant", seq: 1, calls: [
        { name: "bash", id: "job", arguments: { command: "curl " + urls } },
        { name: "bash", id: "head", arguments: { command: "print table headers" } },
      ] },
      { role: "tool", seq: 2, name: "bash", callId: "job", text: "命令仍在运行，已转到后台：job_id=8。" },
      { role: "tool", seq: 3, name: "bash", callId: "head", text: other },
      { role: "assistant", seq: 4, calls: [{ name: "bash_poll", id: "poll", arguments: { job_id: 8 } }] },
      { role: "tool", seq: 5, name: "bash_poll", callId: "poll", text: "rates 200" },
      { role: "tool", seq: 6, name: "browser_tabs", text: JSON.stringify({
        url: "chrome-error://chromewebdata/", elements: ".".repeat(900), text: "ERR_CONNECTION_REFUSED" }) },
    ];
    for (let i = 7; i < 40; i++) rows.push({ role: "tool", name: "read", seq: i, text: "unrelated" });
    let input: any;
    await reviewer(data => { input = data; return verdict(["main#5"]); })
      .check(task, rows, { ...delivery, evidence: "m00002" });
    assert.equal(input.receipts[0].ref, "main#5");
    assert.deepEqual(input.receipts[0].completedFor, ["main#2"]);
    assert.equal(input.receipts.find((r: any) => r.ref === "main#3").result, other);
    assert.equal(input.receipts.find((r: any) => r.ref === "main#6").navigationError, "ERR_CONNECTION_REFUSED");
  } finally { await store.close(); }
});

test("a dense short report checks captures in parallel with global acceptance and requires both decisions", async t => {
  const { root, store, task, signal, redact } = await fixture();
  t.after(() => store.close());
  const child = await store.newSession({ phaseParent: root.id, phaseRole: "browser_agent",
    taskId: task.id, employeeId: root.employeeId, ownerId: root.ownerId });
  await recordPhaseInBrief(store, root.id, { phaseSession: child.id, seq: 1, role: "browser_agent",
    status: "completed", task: "核查", result: "已逐项核对" });
  const citations: string[] = [];
  for (let i = 0; i < 5; i++) {
    const url = "https://example.test/page/" + i, capture = "/api/files/image" + i + ".png";
    const id = "abcdef88-1234-1111-bbbb-12345678900" + i;
    citations.push(id + " ![截图](" + capture + ")");
    const add = (name: string, data: object) => store.append(child.id, { role: "tool", name, text: JSON.stringify(data) });
    await add("browser_act", { tab: "a", url, text: "设置", elements: '[1] input val="6" editable [overlay]' });
    await add("browser_eval", { tab: "a", value: "查询结果" });
    await add("ui_capture_element", { tabTag: "a", pageUrl: url, url: capture });
    await add("browser_act", { tab: "b", url: "https://example.test/records/" + id, text: "完成" });
  }
  const inputs: any[] = [];
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  const checker = new DeliveryReview(store, root, signal.signal, async raw => {
    const input = JSON.parse(raw);
    inputs.push(input);
    if (inputs.length === 2) release();
    await ready;
    if (input.section.index === 2)
      return JSON.stringify({ passed: false, basis: "receipts", refs: [], missing: ["第 3 项单位不符"] });
    return verdict(["main#1"]);
  }, redact);
  const rows: Message[] = [{ seq: 1, role: "tool", name: "read", text: "对照表" }];
  const proposal = { ...delivery, body: citations.join("\n") };
  const result = await checker.check(task, rows, proposal);
  assert.equal(inputs.length, 2);
  assert.equal(result.passed, false);
  assert.deepEqual(result.missing, ["第 3 项单位不符"]);
  assert(inputs.every(x => x.proposal.body === proposal.body && x.section.total === 2));
  assert.deepEqual(inputs[0].receipts.map((r: any) => r.ref), ["main#1"]);
  const pages = inputs[1].receipts;
  const captures = pages.filter((r: any) => r.tool === "ui_capture_element");
  assert.equal(captures.length, 5);
  for (const shot of captures) {
    const observed = pages.find((r: any) => r.ref === shot.result.priorObservation);
    assert.match(observed.result.controls[0], /val="6"/);
    assert.equal(observed.result.tab, shot.result.tabTag);
  }
  for (const row of citations) assert(pages.some((r: any) => r.result.url?.includes(row.split(" ")[0])));
  const forged = await new DeliveryReview(store, root, signal.signal, async () => verdict(["main#1"]), redact)
    .check(task, rows, proposal);
  assert(!forged.passed && "unavailable" in forged);
  const pass = await new DeliveryReview(store, root, signal.signal, async raw =>
    verdict([JSON.parse(raw).receipts[0].ref]), redact).check(task, rows, proposal);
  assert(pass.passed && "refs" in pass && pass.refs.length === 2);
});

test("capture URLs never borrow values from another page, tab, expert, failed or private observation", () => {
  const url = "https://example.test/form", file = "/api/files/a.png";
  const capture: Proof = { ref: "a#3", tool: "ui_capture_element", ok: true, result: "" };
  const page: Proof = { ref: "a#1", tool: "browser_view", ok: true, result: "" };
  const form = { tab: "x", url, elements: 'input val="6"\npassword val="hidden"' };
  const shot = JSON.stringify({ tabTag: "x", pageUrl: url, url: file });
  const inspect = (proof: Proof, content?: object) => {
    const raw = new Map([[capture, shot]]);
    if (content) raw.set(proof, JSON.stringify(content));
    return [...browserCitations(file, [proof, capture], raw).values()];
  };
  const valid = inspect(page, form);
  assert.equal(valid.length, 2);
  assert(!JSON.stringify(valid).includes("hidden"));
  for (const result of [inspect(page, { ...form, url: url + "2" }), inspect(page, { ...form, tab: "y" }),
    inspect({ ...page, ref: "b#1" }, form), inspect({ ...page, ok: false }, form), inspect(page)]) {
    assert.deepEqual(result, [{ url: file, pageUrl: url, tabTag: "x" }]);
  }
});

test("repeated download windows retain source events once and an HTTP response stays under its actual expert", async t => {
  const { store, task, reviewer } = await fixture();
  t.after(() => store.close());
  const complete = { id: "19", url: "blob:https://example.test/uuid", path: "/private/one.xlsx",
    state: "complete", startTime: "2026-01-01T01:00:00Z", totalBytes: 730 };
  const records = [complete, { ...complete, id: "20", state: "interrupted", path: "/private/two.xlsx" },
    { ...complete, id: "7", path: "/private/unrelated.pdf" }];
  const rows: Message[] = [
    { seq: 1, role: "tool", name: "browser_debug", text: JSON.stringify({ downloads: [complete] }) },
    { seq: 2, role: "tool", name: "browser_debug", text: JSON.stringify({ downloads: records }) },
    { seq: 3, role: "tool", name: "browser_eval", text: JSON.stringify({ tab: "a",
      value: { url: "https://example.test/endpoint", httpStatus: 401, rawText: "access denied" } }) },
    { seq: 4, role: "tool", name: "browser_debug", privateResultRef: "secret", text: JSON.stringify({ downloads: records }) },
    { seq: 5, role: "tool", name: "browser_debug", error: true, text: JSON.stringify({ downloads: records }) },
    ...Array.from({ length: 32 }, (_, i) => ({ seq: i + 6, role: "tool" as const, name: "read", text: "other" })),
  ];
  let input: any;
  await reviewer(x => { input = x; return verdict(["main#1"]); }).check(task, rows, {
    ...delivery, body: "下载编号 19 和 20。接口返回 401。记录时间 7:00。"
  });
  const events = input.receipts.filter((p: any) => p.tool === "browser_debug");
  assert.deepEqual(events.map((p: any) => p.ref), ["main#1", "main#2"]);
  assert.deepEqual(events.flatMap((p: any) => p.result.downloads.map((d: any) => [d.id, d.state])),
    [["19", "complete"], ["20", "interrupted"]]);
  assert.equal(events[0].result.downloads[0].origin, "https://example.test");
  assert(!JSON.stringify(events).includes("/private/"));
  assert.equal(input.receipts.find((p: any) => p.ref === "main#3").result.value.httpStatus, 401);
});

test("shortened expert refs must be unique before resolving the sequence", async () => {
  const { citedSources } = await import("../server/core/delivery-evidence");
  const proof = (ref: string) => ({ ref, ok: true, tool: "browser_eval" });
  const rows = [proof("abcd1234#17"), proof("abcd6789#18"), proof("efgh1234#17"), proof("main#17")];
  assert.deepEqual([...citedSources(rows, "", "abcd…#17 efgh…#17 abcd6...#18")].map(r => r.ref),
    ["efgh1234#17", "abcd6789#18"]);
  assert.equal(citedSources(rows, "main xxxx…#17", "abc…#17").size, 0);
});


test("same-evidence paraphrases reuse a refusal, skip model classification, then anchored withdrawal gets a fresh final audit", async () => {
  const { store, root, task, signal, redact } = await fixture();
  try {
    const requests: any[] = [];
    const review = new DeliveryReview(store, root, signal.signal, async raw => {
      const input = JSON.parse(raw);
      requests.push(input);
      return input.proposal.summary.includes("库存数已确认")
        ? JSON.stringify({ passed: false, basis: "receipts", refs: ["main#1"], missing: ["库存数没有原始依据"],
          repairs: [{ index:1, quote:"库存数已确认 100 件" }] })
        : verdict(["main#1"]);
    }, redact);
    const rows: Message[] = [{ role: "tool", seq: 1, name: "read", text: "订单页仅显示筛选条件" }];
    const first = { ...delivery, summary: "订单页已核对\n库存数已确认 100 件", body: "订单页只显示筛选条件。" };
    const refused = await review.check(task, rows, first);
    assert(!refused.passed && "retractable" in refused);
    assert.deepEqual(refused.retractable, [1]);
    assert(!("repairs" in refused));
    for (const summary of ["订单筛选已检查，库存共 100 件", "核实后，库存合计为 100 件", "库存正好 100 件"]) {
      const repeated = await review.check(task, rows, { ...first, summary });
      assert(!repeated.passed && "cached" in repeated && repeated.cached);
    }
    assert.equal(requests.length, 1);
    assert((await review.check(task, rows, { ...first, summary: "订单页已核对" })).passed);
    assert.equal(requests.length, 2);
  } finally { await store.close(); }
});

test("withdrawing an inline claim reopens the full audit even when the sentence punctuation changes", async t => {
  const { store, task, reviewer } = await fixture();
  t.after(() => store.close());
  const rows: Message[] = [{ role: "tool", seq: 1, name: "read", text: "订单页筛选条件" }];
  const requests: any[] = [];
  const review = reviewer(input => {
    requests.push(input);
    return JSON.stringify({ passed: false, basis: "receipts", refs: ["main#1"],
      missing: ["仍须检查库存"], repairs: [{ index: 1, quote: "库存为 10 件" }] });
  });
  assert(!(await review.check(task, rows, { ...delivery, body: "订单页已核实，库存为 10 件。" })).passed);
  const result = await review.check(task, rows, { ...delivery, body: "订单页已核实。" });
  assert(!result.passed);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].priorGaps, ["仍须检查库存"]);
  assert.equal(requests[1].receipts[0].ref, "main#1");
});

test("unanchored narrowing gets at most one fresh audit and cannot turn a refusal into approval", async t => {
  const { store, task, reviewer } = await fixture();
  t.after(() => store.close());
  let calls = 0;
  const review = reviewer(() => {
    calls++;
    return JSON.stringify({ passed: false, basis: "receipts", refs: ["main#1"], missing: ["缺少覆盖证明"] });
  });
  const rows: Message[] = [{ role: "tool", seq: 1, name: "read", text: "订单页筛选条件" }];
  for (const body of ["已核实订单、库存、采购和财务全部四个页面", "已核实订单和库存两个页面", "仅核实订单页"]) {
    const verdict = await review.check(task, rows, { ...delivery, body });
    assert(!verdict.passed);
  }
  assert.equal(calls, 2);
});

test("the same command bytes on a different target remain fresh proof, while repeated identical receipts do not reopen a gap", async () => {
  const { store, task, reviewer } = await fixture();
  try {
    const inputs: any[] = [];
    const review = reviewer(input => {
      inputs.push(input);
      return JSON.stringify({ passed: false, basis: "receipts", refs: [], missing: ["缺访问目标的回执"] });
    });
    const rows: Message[] = [];
    function append(path: string, target: string) {
      const seq = rows.length + 1;
      rows.push({ seq, role: "assistant", calls: [{ id: "c" + seq, name: "read", arguments: { path, target } }] },
        { seq: seq + 1, role: "tool", callId: "c" + seq, name: "read", text: "same data" });
    }
    append("/input", "cloud");
    assert(!(await review.check(task, rows, delivery)).passed);
    append("/input", "cloud");
    assert(!(await review.check(task, rows, { ...delivery, body: "仅换了措辞。" })).passed);
    assert.equal(inputs.length, 1);
    append("/input", "client");
    assert(!(await review.check(task, rows, delivery)).passed);
    assert.equal(inputs.length, 2);
    assert.deepEqual(inputs[1].newRefs, ["main#6"]);
  } finally { await store.close(); }
});

test("scopeReview supports earlier authenticated supplements, quote normalization, and fresh post-gap resolution receipts", async () => {
  const { store, root, task, reviewer } = await fixture();
  try {
    const stage1 = await store.newSession({ taskId: root.taskId, employeeId: root.employeeId,
      ownerId: root.ownerId, phaseRole: "browser_agent", phaseParent: root.id, phaseSeq: 1 });
    await recordPhaseInBrief(store, root.id, {
      phaseSession: stage1.id, role: "browser_agent", seq: 1, status: "blocked", task: "海外核查", result: "超时", verificationStatus: "unverified",
    });
    const stage1OldProof = await store.append(stage1.id, { role: "tool", name: "browser_eval", text: "partial page" });
    const stage2 = await store.newSession({ taskId: root.taskId, employeeId: root.employeeId,
      ownerId: root.ownerId, phaseRole: "browser_agent", phaseParent: root.id, phaseSeq: 6 });
    await recordPhaseInBrief(store, root.id, {
      phaseSession: stage2.id, role: "browser_agent", seq: 6, status: "completed", task: "海外补查", result: "完成",
    });
    const stage2Proof = await store.append(stage2.id, { role: "tool", name: "browser_eval", text: "海外订单已核对 12 条" });
    const supp1 = "只查订单，海外取消";
    const supp2 = "表格金额保留两位小数。示例行原样显示：\n用户补充：示例值";
    const answer1 = "\n用户补充：" + supp1;
    const answer2 = answer1 + "\n用户补充：" + supp2;
    Object.assign(task, { revision: 2, lastSupplement: supp2, answer: answer2 });
    addReviewReminder(task, "重试提示举例\n用户补充：继续");
    const rows: Message[] = [
      { role: "tool", seq: 1, name: "read", text: "早先读取" },
      { role: "user", seq: 2, phaseWork: { id: "w1", stage: stage1.id, coverage: true, readOnly: false,
        phase: { name: "browser_agent", seq: 1 } } },
      { role: "user", seq: 3, text: supp1, taskInput: { answer: answer1 } },
      { role: "tool", seq: 4, name: "read", text: "订单已验证" },
      { role: "user", seq: 8, text: supp2, taskInput: { answer: answer2 } },
    ];
    let seenInput: any;
    const withEarlierQuote = await reviewer(input => {
      seenInput = input;
      return JSON.stringify({
        passed: true, basis: "receipts", refs: ["main#4"],
        excluded: [{ id: "w1", quote: "“只查订单，海外取消”" }], missing: [],
      });
    }).check(task, rows, delivery);
    assert.equal(withEarlierQuote.passed, true);
    assert.deepEqual(seenInput.scopeSupplements, [supp1, supp2]);
    assert.equal(seenInput.latestInstruction, supp2);
    assert.equal(seenInput.supplement, answer2);
    assert.deepEqual(withEarlierQuote.excluded, [{ id: "w1", quote: supp1 }]);

    // Resolving w1 with a fresh completed post-gap stage receipt passes and records resolved.
    const stage2Ref = stage2.id + "#" + stage2Proof.seq;
    const withResolved = await reviewer(input => JSON.stringify({
      passed: true, basis: "receipts", refs: [stage2.id.slice(0, 12) + "#" + stage2Proof.seq],
      resolved: [{ id: "w1", refs: [input.receipts.find((p: Proof) => p.ref === stage2Ref).cite] }], missing: [],
    })).check(task, rows, delivery);
    assert.equal(withResolved.passed, true);
    assert.deepEqual(withResolved.resolved, [{ id: "w1", refs: [stage2Ref] }]);

    // Old receipt from the failed stage itself or before w1 cannot resolve w1.
    const stage1Ref = stage1.id + "#" + stage1OldProof.seq;
    for (const badRefs of [[stage1Ref], ["main#1"]]) {
      const bad = await reviewer(() => JSON.stringify({
        passed: true, basis: "receipts", refs: ["main#4"],
        resolved: [{ id: "w1", refs: badRefs }], missing: [],
      })).check(task, rows, delivery);
      assert.equal(bad.passed, false);
      assert.match(bad.missing[0], /范围变更原文/);
    }

    // An earlier supplement before w2 started cannot exclude w2.
    const stageMid = await store.newSession({ taskId: root.taskId, employeeId: root.employeeId,
      ownerId: root.ownerId, phaseRole: "browser_agent", phaseParent: root.id, phaseSeq: 5 });
    await recordPhaseInBrief(store, root.id, {
      phaseSession: stageMid.id, role: "browser_agent", seq: 5, status: "blocked", task: "库存核查", result: "超时", verificationStatus: "unverified",
    });
    const rowsWithMid: Message[] = [
      ...rows,
      { role: "user", seq: 7, phaseWork: { id: "w_mid", stage: stageMid.id, coverage: true, readOnly: false,
        phase: { name: "browser_agent", seq: 5 } } },
    ];
    const invalidEarlyQuote = await reviewer(() => JSON.stringify({
      passed: true, basis: "receipts", refs: [stage2Ref],
      excluded: [{ id: "w1", quote: supp1 }, { id: "w_mid", quote: supp1 }], missing: [],
    })).check(task, rowsWithMid, delivery);
    assert.equal(invalidEarlyQuote.passed, false);
    assert.match(invalidEarlyQuote.missing[0], /范围变更原文/);

    // Mixed resolution: w1 excluded by supp1 + w_mid resolved by fresh completed stage2 receipt.
    const mixed = await reviewer(() => JSON.stringify({
      passed: true, basis: "receipts", refs: [stage2Ref],
      excluded: [{ id: "w1", quote: supp1 }],
      resolved: [{ id: "w_mid", refs: [stage2Ref] }], missing: [],
    })).check(task, rowsWithMid, delivery);
    assert.equal(mixed.passed, true);
    assert.deepEqual(mixed.excluded, [{ id: "w1", quote: supp1 }]);
    assert.deepEqual(mixed.resolved, [{ id: "w_mid", refs: [stage2Ref] }]);
  } finally { await store.close(); }
});

test("each section expands its own sources and same-turn headers, preserving shared proof and conflicts", async t => {
  const { store, task, reviewer } = await fixture();
  t.after(() => store.close());
  const rows: Message[] = [{ role: "tool", seq: 1, name: "read", text: "common table legend".repeat(35) }];
  const bodies: string[] = [];
  for (let i = 0; i < 4; i++) {
    const seq = rows.length + 1;
    rows.push(
      { role:"assistant", seq, calls: [
        { name:"read", id:"data" + i, arguments:{ path:"data-" + i } },
        { name:"read", id:"head" + i, arguments:{ path:"header-" + i } },
      ] },
      { role:"tool", seq:seq + 1, callId:"data" + i, name:"read", text:"row " + i + " ".repeat(3000) + "middle-" + i + ".".repeat(3000) },
      { role:"tool", seq:seq + 2, callId:"head" + i, name:"read", text:" ".repeat(700) + "units-" + i + ".".repeat(700) },
    );
    bodies.push(("## Section " + i + " main#" + (seq + 1) + "\n").padEnd(15999, "文") + "\n");
  }
  rows.push({ role:"tool", seq:14, name:"read", text:"conflicting later value" });
  const prompts: any[] = [];
  let chars = 0;
  const review = reviewer(input => {
    const i = input.section.index - 1;
    prompts[i] = input;
    chars += JSON.stringify(input).length;
    return i === 3 ? JSON.stringify({ passed:false, basis:"receipts", refs:[], missing:["第四段不符"] }) :
      verdict(["main#" + (3 + 3 * i)]);
  });
  const result = await review.check(task, rows, { ...delivery, evidence:"main#1", body:bodies.join("") });
  assert.deepEqual(result.missing, ["第四段不符"]);
  assert.equal(prompts.length, 4);
  for (const [i, input] of prompts.entries()) {
    assert.equal(input.proposal.body, bodies[i]);
    const receipts = input.receipts;
    assert.equal(receipts.find((r:any) => r.ref === "main#1").result, rows[0].text);
    assert.equal(receipts.find((r:any) => r.ref === "main#14").result, rows.at(-1)!.text);
    const text = JSON.stringify(receipts);
    assert.match(text, new RegExp("middle-" + i));
    assert.match(text, new RegExp("units-" + i));
    assert.doesNotMatch(text, new RegExp("(middle|units)-" + ((i + 1) % 4)));
  }
  assert(chars < 125000, "repeated full sources displaced the section's own evidence");
});

test("long attachments are reviewed once in full while preview-only data keeps its original budget", async t => {
  const { store, task, reviewer } = await fixture();
  t.after(() => store.close());
  const data = "head" + "🌎中文".repeat(13000) + "tail";
  const csv = "v,1\n".repeat(1200);
  const prompts: any[] = [];
  const review = reviewer(input => {
    prompts[input.section.index - 1] = input;
    return verdict([], "answer");
  });
  const files = review.files([{ name:"report.md", data:Buffer.from(data) }, { name:"results.csv", data:Buffer.from(csv) }]);
  assert((await review.check(task, [], { ...delivery, files, body:"全文见附件" })).passed);
  assert.equal(prompts.filter(p=>p.section.file==="report.md").map(p=>p.proposal.body).join(""), data);
  for (const input of prompts) {
    const [report, table] = input.proposal.files;
    assert(report.text.startsWith("head") && report.text.endsWith("tail") && report.text.isWellFormed());
    assert(Array.from(report.text).length <= 601);
    assert.equal(report.truncated, true);
    assert.equal(table.text, csv);
    assert.equal(report.sha256, files[0].sha256);
  }
});

test("failed or still running work alone cannot spend a final model call or block later successful evidence", async t => {
  const { store, task, reviewer } = await fixture();
  t.after(() => store.close());
  let calls = 0;
  const review = reviewer(() => { calls++; return verdict(["main#3"]); });
  const rows: Message[] = [
    { role:"tool", name:"bash", seq:1, error:true, text:"private error details" },
    { role:"tool", name:"bash", seq:2, text:'{"running":true}' },
  ];
  const result = await review.check(task, rows, delivery);
  assert.equal(calls, 0);
  assert(!result.passed && !("unavailable" in result));
  assert.match(result.missing.join(""), /main#1.*main#2/);
  assert.doesNotMatch(result.missing.join(""), /private/);
  rows.push({ role:"tool", name:"read", seq:3, text:"fresh" });
  assert((await review.check(task, rows, delivery)).passed);
  assert.equal(calls, 1);
});

test("identical background previews share text without merging references, targets or hidden changes", async t => {
  const { store, task, reviewer } = await fixture();
  t.after(() => store.close());
  const rows: Message[] = [];
  const add = (target: string, value = "unchanged") => {
    const seq = rows.length + 1, id = "call" + seq;
    rows.push({ role:"assistant", seq, calls:[{ name:"read", id, arguments:{ path:"/config", target } }] },
      { role:"tool", name:"read", seq:seq+1, callId:id, text:"a".repeat(300) + value + "z".repeat(300) });
  };
  add("cloud");
  add("cloud");
  add("cloud");
  add("client");
  add("cloud", "changed");
  const inputs: any[] = [];
  const review = reviewer(input => { inputs.push(input); return verdict(["main#2"]); });
  assert((await review.check(task, rows, { ...delivery, evidence:"main#6" })).passed);
  const values = new Map<string, any>(inputs[0].receipts.map((r:any)=>[r.ref,r.result]));
  assert.equal(values.size, 5);
  assert.equal(values.get("main#6"), rows[5].text);
  assert.equal(typeof values.get("main#10"), "string");
  assert.equal(typeof values.get("main#8"), "string");
  assert.equal(typeof values.get("main#4"), "string");
  assert.deepEqual(values.get("main#2"), {sameResultAs:"main#4"});
});

test("a paragraph without inline citations retains the original evidence from a later bibliography", async t => {
  const { store, task, reviewer } = await fixture();
  t.after(() => store.close());
  const inputs: any[] = [];
  const review = reviewer(input => { inputs[input.section.index - 1] = input; return verdict(["main#1"]); });
  const source = "x".repeat(3000) + "归档权限已经关闭" + "z".repeat(2000);
  const body = "核对结果显示归档权限已经关闭。".padEnd(15999, "文") + "\n参考资料 main#1";
  const rows: Message[] = [{ seq:1, role:"tool", name:"read", text:source }, { seq:2, role:"tool", name:"read", text:"另有通用资料" }];
  assert((await review.check(task, rows, { ...delivery, body, evidence:"main#2" })).passed);
  assert.equal(inputs.length, 2);
  assert(!inputs[0].proposal.body.includes("main#1"));
  assert.equal(inputs[0].receipts.find((p:any)=>p.ref==="main#1").result, source);
});

test("transcript citations resolve an actual expert and never guess across conflicting sources", async () => {
  const { citedSources } = await import("../server/core/delivery-evidence");
  const stage = "2bca8913", other = "2bca7693";
  const rows = [stage+"#930", stage+"#931", other+"#930", "main#931", stage+"#942", stage+"#943"]
    .map(ref => ({ ref, ok: !ref.endsWith("#943"), tool: "browser_eval" }));
  const refs = (s: string) => [...citedSources(rows, s, "")].map(p => p.ref);
  assert.deepEqual(refs("2bca8 m930/m931, 2bca8#942"), [stage+"#930", stage+"#931", stage+"#942"]);
  assert.deepEqual(refs("m00931 m942 m943"), ["main#931", stage+"#942"]);
  assert.deepEqual(refs("2bca#930 2bca m942 m930 #931 unknown#942 正文 #942"), []);
});

test("a missed browser field can reopen an identical submission once without redispatching the expert", async t => {
  const { store, root, task, reviewer } = await fixture();
  t.after(() => store.close());
  const child = await store.newSession({ taskId: root.taskId, employeeId: root.employeeId, ownerId: root.ownerId,
    phaseRole: "browser_agent", phaseParent: root.id, phaseSeq: 1 });
  await recordPhaseInBrief(store, root.id, {
    phaseSession: child.id, role: "browser_agent", seq: 1, status: "completed", task: "检查列表", result: "已查看",
  });
  const observed = JSON.stringify({ value: { rows: "a".repeat(2800), locale: "en-GB", itemCount: 18 } });
  await store.append(child.id, { role: "tool", name: "browser_eval", text: observed });
  await store.append(child.id, { role: "tool", name: "browser_eval", text: "en-GB private", privateResultRef: "secret" });
  for (let i = 0; i < 35; i++) await store.append(child.id, { role: "tool", name: "browser_eval", text: "another observation" });
  const calls: any[] = [];
  const review = reviewer(input => {
    calls.push(input);
    return JSON.stringify({ passed: false, basis: "receipts", refs: [], missing: ["缺少 en-GB 的 itemCount"] });
  });
  assert.equal((await review.check(task, [], delivery)).passed, false);
  assert.equal(calls.length, 2, "recover browser evidence before requesting more work");
  assert.equal((await review.check(task, [], delivery)).passed, false);
  assert.equal(calls.length, 2);
  assert(!calls[0].receipts.some((r: Proof) => r.ref === child.id+"#1"));
  assert.deepEqual(calls[1].newRefs, [child.id+"#1"]);
  assert.equal(calls[1].receipts[0].result, observed);
  assert(!JSON.stringify(calls).includes("en-GB private"));
});

test("a corrected long draft gets a fresh independent verdict even without structured repair tags", async t => {
  const { store, task, reviewer } = await fixture();
  t.after(() => store.close());
  const rows: Message[] = [{ role: "tool", name: "read", text: "商品类别和其他顺序独立", seq: 1 }];
  const old = { ...delivery, body: "参考资料内容。\n".repeat(970) + "商品弹窗的数据源分组也按同一清单排列。" };
  const inputs: any[] = [];
  const review = reviewer(input => {
    inputs.push(input);
    return inputs.length > 1 ? verdict(["main#1"]) :
      JSON.stringify({ passed: false, basis: "receipts", refs: ["main#1"], missing: ["正文中“商品弹窗的数据源分组”与原文矛盾，应撤回该判断"] });
  });
  assert(!(await review.check(task, rows, old)).passed);
  assert(!(await review.check(task, rows, { ...old, summary: "更新了文案" })).passed);
  const corrected = { ...old, body: old.body.replace("商品弹窗的数据源分组也按同一清单排列", "商品弹窗按类别分组，其他顺序独立") };
  assert((await review.check(task, rows, corrected)).passed);
  assert.equal(inputs.length, 2);
  assert.equal(inputs[1].proposal.body, corrected.body);
  assert.match(inputs[1].priorGaps[0], /矛盾/);
  assert.equal(inputs[1].recheck, undefined);
});

test("new evidence on the same report carries changed limitations into the incremental review", async t => {
  const { store, task, reviewer } = await fixture();
  t.after(() => store.close());
  const calls: any[] = [];
  const review = reviewer(input => {
    calls.push(input);
    return JSON.stringify({ passed: false, basis: "receipts", refs: [], missing: ["还缺一张表"] });
  });
  const rows: Message[] = [{ role: "tool", name: "read", text: "列表", seq: 1 }];
  const first = { ...delivery, body: "比较两张表。", caveats: ["第二张表待补。"] };
  await review.check(task, rows, first);
  rows.push({ role: "tool", name: "read", text: "新证据", seq: 2 });
  const next = { ...first, caveats: ["第二项仅有部分记录。"], summary: "已取得部分数据" };
  assert(!(await review.check(task, rows, next)).passed);
  assert.deepEqual(calls[1].newRefs, ["main#2"]);
  assert.deepEqual(calls[1].previousCaveats, first.caveats);
  assert.deepEqual(calls[1].proposal.caveats, next.caveats);
});

test("section citations, unique expert prefixes and padded transcript labels resolve only to successful sampled receipts", async t => {
  const { receiptNamespaces } = await import("../server/core/delivery-evidence");
  const { ReviewReferences } = await import("../server/core/review-references");
  const samples = [
    { ref: "main#21", ok: true }, { ref: "ef01-stage#21", ok: true }, { ref: "aaaa-first#18", ok: true },
    { ref: "main#17", ok: false }, { ref: "ef01-stage#22", ok: true },
  ];
  const sources = receiptNamespaces([...samples, { ref: "aaaa-second#23" }, { ref: "other#17" }]);
  const citations = new ReviewReferences(samples, sources);
  assert.deepEqual(citations.label(samples).map((p: any) => p.cite), ["R1", "R2", "R3", undefined, "R5"]);
  assert.deepEqual(citations.normalize(["R2", "ef01#21", "ef01…#21", "ef01 m21", "[R2]", "m00021", "#22"]),
    [...Array(5).fill("ef01-stage#21"), "main#21", "ef01-stage#22"]);
  const invalid = ["aaaa#18", "ef0#21", "m21", "#21", "#17", "R4", "R6", "other#17", "main#17", "ef01#99"];
  assert.deepEqual(citations.normalize(invalid), invalid);
  const valid = new Set(samples.filter(p => p.ok).map(p => p.ref));
  for (const value of [...invalid, "R1、R4", "R1 andR999", "R2 + unknown", "R3-R5", "R1 / #21", {}, 1]) {
    await assert.rejects(citations.repair(["main#21", value], valid, async () => assert.fail("cannot guess evidence")),
      { code: "invalid_refs" });
  }
  const { store, task, reviewer } = await fixture();
  t.after(() => store.close());
  const rows: Message[] = [{ role: "tool", name: "read", seq: 21, text: "订单页" }];
  const decision = await reviewer(input => verdict([input.receipts[0].cite])).check(task, rows, delivery);
  assert(decision.passed);
  assert.deepEqual(decision.refs, ["main#21"]);
});

test("malformed lists get one isolated formatting request, with no authority to change a finding or its sources", async t => {
  const { store, root, signal, task, redact } = await fixture();
  t.after(() => store.close());
  const rows: Message[] = [
    { role: "tool", name: "read", seq: 18, text: "private observation" },
    { role: "tool", name: "read", seq: 19, text: "another observation" },
  ];
  for (const mode of ["valid", "invent", "drop", "verdict", "timeout", "unknown"]) {
    const attempts: import("../server/core/review-requests").ReviewAttempt[] = [];
    const packets: any[] = [];
    const review = new DeliveryReview(store, root, signal.signal, async (raw, _signal, retry, progress) => {
      const input = JSON.parse(raw);
      packets.push({ input, retry, repair: !!progress.referenceRepair });
      progress.select("fixture");
      if (packets.length === 1) {
        return JSON.stringify({ passed: false, basis: "receipts", refs: [mode === "unknown" ? "R9999" : "回执 [R1]、[R2]"],
          missing: ["还缺汇总"], interim: { facts: [{ text: "已核对两个来源", refs: ["R1"] }], limits: [{ index: 1, text: "缺汇总" }] } });
      }
      if (mode === "timeout") throw new DOMException("untrusted response", "TimeoutError");
      return JSON.stringify({ refs: [mode === "invent" ? ["R1", "R3"] : mode === "drop" ? ["R1"] : ["R1", "R2"]],
        ...(mode === "verdict" && { passed: true, missing: [] }) });
    }, redact);
    const decision = await review.check(task, rows, delivery, attempts);
    assert.equal(decision.passed, false);
    assert.equal(packets.length, mode === "unknown" ? 1 : 2);
    assert(!JSON.stringify(attempts).match(/private|untrusted|还缺汇总|回执/));
    assert.equal(attempts.length, packets.length);
    if (mode !== "unknown") {
      assert.deepEqual(packets[1], { input: { groups: ["回执 [R1]、[R2]"] }, retry: false, repair: true });
      assert.equal(attempts[1].referenceRepair, true);
    }
    if (mode === "valid") {
      assert("refs" in decision);
      assert.deepEqual(decision.missing, ["还缺汇总"]);
      assert.deepEqual(new Set(decision.refs), new Set(["main#18", "main#19"]));
      assert.deepEqual(decision.interim?.facts[0].refs, [packets[0].input.receipts[0].ref]);
      assert.equal(attempts[0].verdict, "gaps");
    } else {
      assert("unavailable" in decision && decision.unavailable);
      assert.equal(attempts.at(-1)?.failure, "invalid_refs");
    }
  }
});

test("browser acceptance uses current observed results on a resumed stage, not shell success or the previous page", async t => {
  const {store,root,task,reviewer}=await fixture();
  t.after(()=>store.close());
  root.codingDesignV2=true;
  const { codingAdviserScope }=await import("../server/core/coding-adviser-gate");
  const { CODING_ADVISER_GATE_KIND }=await import("../server/core/store");
  const { parseDesign }=await import("../server/core/coding-design");
  const plan=async (basis:string,decision="在新页面实测下拉筛选，附截图")=>{
    const design=parseDesign(JSON.stringify({approach:"Use existing controls",criteria:[
      {decision:"Keep layout",acceptance:"Reuse component"},
      {decision,acceptance:"After selecting one record check selectedIds and count",basis},
    ]}),3);
    await store.save(CODING_ADVISER_GATE_KIND,root.id,{plan:codingAdviserScope(task),design});
  };
  const child=await store.newSession({taskId:root.taskId,employeeId:root.employeeId,ownerId:root.ownerId,phaseRole:"browser_agent",
    phaseParent:root.id,stageSource:root.id,phaseSeq:1,phaseRuns:[{seq:1,startedAt:1,startMsgSeq:1},{seq:6,startedAt:6,startMsgSeq:2,resumed:true}]});
  await recordPhaseInBrief(store,root.id,{phaseSession:child.id,role:"browser_agent",seq:6,status:"completed",task:"Check UI",result:"Done"});
  const observe=(text:string)=>store.append(child.id,{role:"tool",name:"browser_eval",text});
  const stale=await observe('{"value":{"selectedIds":[],"count":30}}');
  await observe('{"ok":false,"error":"no page"}');
  const rows:Message[]=[
    {seq:2,role:"assistant",calls:[{name:"edit",id:"e",arguments:{path:"src/a.ts"}}]},
    {seq:3,role:"tool",name:"edit",callId:"e",text:"+1 run()"},
    {seq:4,role:"assistant",calls:[{name:"read",id:"r",arguments:{path:"src/a.ts"}}]},
    {seq:5,role:"tool",name:"read",callId:"r",text:"1|run()"},
  ];
  await plan("browser");
  const never=()=>assert.fail("must fail before model judgment");
  const gap=await reviewer(never).check(task,rows,delivery);
  assert.match(gap.missing.join(" "),/D2.*浏览器/);
  assert.doesNotMatch(gap.missing.join(" "),/当前工作区/);
  const fresh=await observe('{"value":{"selectedIds":["one"],"count":1}}');
  const bad=await reviewer(()=>verdict([child.id+"#"+stale.seq])).check(task,rows,delivery);
  assert.equal(bad.passed,false);
  assert.match(bad.missing.join(" "),/尚未引用/);
  for (let i=0;i<35;i++) await observe(JSON.stringify({value:{visible:i}}));
  for (const basis of ["browser","verification"]) {
    await plan(basis);
    const result=await reviewer(input=>{
      assert.equal(input.plannedChecks[0].basis,"browser");
      assert.deepEqual(input.checkResults,[]);
      const current=input.receipts.find((p:Proof)=>p.ref===child.id+"#"+fresh.seq);
      assert.equal(current?.browserCheck,true);
      return verdict([current.cite]);
    }).check(task,rows,delivery);
    assert.equal(result.passed,true,JSON.stringify(result.missing));
  }
  await plan("verification","Run npm test and collect screenshots");
  assert.match((await reviewer(never).check(task,rows,delivery)).missing.join(" "),/当前工作区/);
});

test("coordinator can cite a current expert receipt without a second fetch, and review rechecks the source", async () => {
  const { store, root, task, reviewer } = await fixture();
  try {
    const child = await store.newSession({
      phaseParent: root.id, phaseSeq: 1, phaseRole: "browser_agent", taskId: task.id,
      ownerId: root.ownerId, employeeId: root.employeeId, asyncCoordinator: true,
    });
    const entry = { phaseSession: child.id, role: "browser_agent" as const, seq: 1,
      status: "completed", verificationStatus: "verified" as const, task: "查看协议", result: "已核实协议",
      evidence: { visitedUrls: [{ url: "https://example.com/rules" }], screenshots: [], tabs: [], errors: [], documentPaths: [] } };
    await recordPhaseInBrief(store, root.id, { ...entry, verificationStatus: "unverified" });
    const quote = "协议第七条规定每月结算";
    const row: Message = { role: "tool", name: "browser_eval", text: quote };
    for (const extra of [{}, { error: true }, { privateResultRef: "private" }, { role: "assistant" as const },
      { name: "read", text: "无关材料" }, { retiredContextReceipt: true as const }]) await store.append(child.id, { ...row, ...extra });
    const coverage = (await openPhaseCoverage(store, child, task, true, 0))!;
    const item = { id: "结算", status: "verified", evidence: quote };
    await coverage.update({ items: [item], review: "核对条款" });
    const ref = child.id + "#1";
    const index = browserObservations(await store.messages(child.id), child.id, "", "", coverage.state.items);
    assert.deepEqual(index.find(o => o.ref === ref)?.checks, [{ id: item.id, quote }]);
    const cite = (source = ref, evidence = quote) =>
      mainCoverage(store, root, task, { items: [{ ...item, evidence, ref: source }], review: "对照协议" });
    await assert.rejects(cite());
    await recordPhaseInBrief(store, root.id, entry);
    for (const n of [2, 3, 4, 5, 6, 7]) await assert.rejects(cite(child.id + "#" + n));
    await assert.rejects(cite(ref, "协议明确要求每周结算"));
    await assert.rejects(cite("missing#1"));
    await assert.rejects(mainCoverage(store, { ...root, ownerId: "eve" }, task, { items: [{ ...item, ref }] }));
    assert.equal((await cite()).items[0].ref, ref);
    let sent: any;
    const check = () => reviewer(input => { sent = input; return verdict([ref]); }).check(task, [], delivery);
    assert((await check()).passed);
    assert(sent.receipts.some((p: any) => p.ref === ref && p.covers.some((c: any) => c.quote === quote)));
    await recordPhaseInBrief(store, root.id, { ...entry, checkpointed: true });
    await assert.rejects(cite());
    assert.equal((await check()).passed, false);
    await recordPhaseInBrief(store, root.id, entry);
    task.cycleBoundarySeq = 1;
    await assert.rejects(cite());
  } finally { await store.close(); }
});

test("inconclusive extras need current receipts and independent acceptance of disclosed limitations", async () => {
  const { store, root, task, reviewer } = await fixture();
  try {
    task.text = "月费是多少？";
    const quote = "月费 30 元";
    const row = await store.append(root.id, { role: "tool", name: "read", text: quote });
    const delta = { items: [
      { id: "月费", status: "verified", evidence: quote },
      { id: "旧客户折扣", optional: true, status: "unconfirmed", evidence: quote, reason: "公开价目表只显示月费" },
    ], review: "已核对当前价目表" };
    await assert.rejects(mainCoverage(store, root, { ...task, workKind: "coding" }, delta));
    await mainCoverage(store, root, task, delta);
    const result = { ...delivery, body: "月费 30 元。公开价目表未能确认是否有旧客户折扣。" };
    const judge = (acceptedLimits?: string[]) => reviewer(input => {
      assert.equal(input.mainCoverage.verified, 1);
      assert.equal(input.unresolved[0].ref, "main#1");
      assert.equal(input.unresolved[0].id, "旧客户折扣");
      return JSON.stringify({ ...JSON.parse(verdict(["main#1"])), acceptedLimits });
    });
    for (const keys of [undefined, ["U2"], ["U1"]])
      assert.equal((await judge(keys).check(task, [row], result)).passed, keys?.[0] === "U1");
    assert(!(await judge(["U1"]).check(task, [], result)).passed);
    assert(!(await judge(["U1"]).check({ ...task, workKind: "coding" }, [row], result)).passed);
  } finally { await store.close(); }
});

test("a corrected draft reuses only confirmed whole claims, trims their source and still needs a fresh global verdict", async t => {
  const { store, task, reviewer } = await fixture();
  t.after(() => store.close());
  const fact = "当前月费为 30 元。";
  const long = "背景".repeat(800) + fact + "附表".repeat(900);
  const rows: Message[] = [
    { role: "tool", seq: 1, name: "read", text: long },
    { role: "tool", seq: 2, name: "read", text: "价目表中仅有月费" },
  ];
  for (const change of ["none", "source", "revision", "extra"]) {
    const inputs: any[] = [];
    const review = reviewer(input => {
      inputs.push(input);
      const cite = input.receipts.find((p: any) => p.ref === "main#1").cite;
      return JSON.stringify({ passed: false, basis: "receipts", refs: ["main#2"], missing: ["缺少年费依据"],
        repairs: [{ index: 1, quote: "年费为 300 元。" }],
        verifiedClaims: [{ text: "当前月费", refs: [cite] }, { text: fact, refs: ["main#2"] },
          { text: fact, refs: ["R99"] }, { text: fact, refs: [cite] }] });
    });
    const first = { ...delivery, body: fact + "\n年费为 300 元。", evidence: "main#1 main#2" };
    const refused = await review.check(task, rows, first);
    assert(!refused.passed && !("verifiedClaims" in refused));
    const nextRows: Message[] = change === "source" ? [{ ...rows[0], text: long + "已变更" }, rows[1]] :
      change === "extra" ? [...rows, { role: "tool", seq: 3, name: "read", text: "新月费为 35 元" }] : rows;
    const nextTask = change === "revision" ? { ...task, revision: 12 } : task;
    const final = await review.check(nextTask, nextRows, { ...first, body: fact });
    assert(!final.passed);
    assert.equal(inputs.length, 2);
    if (change !== "none") {
      assert.equal(inputs[1].unchangedClaims, undefined);
      continue;
    }
    assert.deepEqual(inputs[1].unchangedClaims, [{ text: fact, refs: ["main#1"] }]);
    assert.deepEqual(inputs[1].priorGaps, ["缺少年费依据"]);
    assert.equal(inputs[1].proposal.body, fact);
    const proof = inputs[1].receipts.find((p: any) => p.ref === "main#1");
    assert(proof.truncated && proof.result.includes(fact) && proof.result.length < long.length / 2);
  }
});

test("supplemental sources preserve independent checks but cannot replace their original evidence", async t => {
  const {store, task, reviewer} = await fixture();
  t.after(() => store.close());
  const fact = "月费为 30 元。";
  const report = {...delivery,body:fact+"\n年费为 300 元。"};
  for (const type of ["added", "changed", "reread", "conflict"]) {
    const inputs: any[] = [];
    const review = reviewer(input => {
      inputs.push(input);
      if (inputs.length === 1) return JSON.stringify({passed:false,basis:"receipts",refs:["main#3"],missing:["缺年费凭据"],
        verifiedClaims:[{text:fact,refs:["main#2"]}]});
      return verdict(["main#5"]);
    });
    const rows: Message[] = [
      {role:"assistant",seq:1,calls:[{id:"a",name:"read",arguments:{path:"monthly.txt"}}]},
      {role:"tool",name:"read",seq:2,callId:"a",text:fact},
      {role:"tool",name:"read",seq:3,text:"年费待核对"},
    ];
    assert(!(await review.check(task,rows,report)).passed);
    if(type==="changed") rows[1]={...rows[1],text:"月费改为 40 元。"};
    rows.push({role:"assistant",seq:4,calls:[{id:"b",name:"read",arguments:{path:type==="reread"?"monthly.txt":"annual.txt"}}]},
      {role:"tool",name:"read",seq:5,callId:"b",text:"年费为 300 元。"});
    if(type==="conflict") rows.push({role:"tool",name:"read",seq:6,error:true,text:"读取失败"});
    await review.check(task,rows,report);
    assert.equal(inputs.length,2);
    assert.deepEqual(inputs[1].unchangedClaims,type==="added"?[{text:fact,refs:["main#2"]}]:undefined);
    if(type==="added"){
      assert.deepEqual(inputs[1].newRefs,["main#5"]);
      assert(inputs[1].receipts.some((p:any)=>p.ref==="main#2"));
      assert.deepEqual(inputs[1].priorGaps,["缺年费凭据"]);
      assert.equal(inputs[1].proposal.body,report.body);
    }
  }
});

test("whole-task DeliveryReview ignores ui_polish_agent internal phase blocks while rejecting temporary style patches, offline sandboxes, and pre-edit observations", async () => {
  const { store, root, task, reviewer } = await fixture();
  try {
    root.codingDesignV2 = true;
    task.workKind = "coding";
    const planBrowser = async () => {
      const design = parseDesign(
        JSON.stringify({
          approach: "调整卡片圆角与间距",
          criteria: [
            { decision: "更新卡片组件样式", acceptance: "修改 card.tsx", basis: "implementation" },
            { decision: "真实页面验证圆角", acceptance: "页面实测圆角 12px", basis: "browser" },
          ],
        }),
        1,
      );
      await store.save(CODING_ADVISER_GATE_KIND, root.id, {
        kind: "coding",
        framePlan: true,
        plan: codingAdviserScope(task),
        design,
      });
    };
    await planBrowser();

    const uiStage = await store.newSession({
      phaseParent: root.id,
      phaseSeq: 1,
      phaseRole: "ui_polish_agent",
      stageSource: root.id,
      taskId: root.taskId,
      ownerId: root.ownerId,
      employeeId: root.employeeId,
      asyncCoordinator: true,
    });

    // Leave ui_polish_agent with unverified status, unmetChecks, and an unclosed child coverage item ("pending"):
    // whole-task DeliveryReview MUST NOT block on ui_polish_agent's internal phase state!
    await recordPhaseInBrief(store, root.id, {
      phaseSession: uiStage.id,
      role: "ui_polish_agent",
      seq: 1,
      status: "completed",
      verificationStatus: "unverified",
      unmetChecks: ["ui_visual_recheck"],
      task: "精调卡片圆角",
      result: "已调整",
    });
    const childCov = (await openPhaseCoverage(store, uiStage, task, true, 0))!;
    await store.append(uiStage.id, {
      role: "tool",
      name: "ui_spec_check",
      text: JSON.stringify({ mode: "preflight", pageUrl: "https://app.example.test/cards", summary: { passed: 0, failed: 1, total: 1 } }),
    });
    await childCov.update({ items: [{ id: "内部未闭环项", status: "pending" }] });

    // 1. Observation taken while ui_style_patch is active (even if cleared right after!) + observation on offline sandbox URL
    await store.append(uiStage.id, {
      role: "tool",
      name: "ui_style_patch",
      text: JSON.stringify({ op: "apply", patchId: "p1", activeCount: 1 }),
    });
    const dirtyPatchedObs = await store.append(uiStage.id, {
      role: "tool",
      name: "ui_capture_element",
      text: JSON.stringify({ selector: ".card", url: "/api/files/cap-patched.png", pageUrl: "https://app.example.test/cards" }),
    });
    await store.append(uiStage.id, {
      role: "tool",
      name: "ui_style_patch",
      text: JSON.stringify({ op: "clear", ok: true, activeCount: 0 }),
    });
    const sandboxObs = await store.append(uiStage.id, {
      role: "tool",
      name: "ui_inspect_styles",
      text: JSON.stringify({
        tabTag: "T-SB",
        selector: ".card",
        pageUrl: "http://127.0.0.1:43123/ui-sandbox/sb-99/index.html",
        found: true,
        computedStyles: { "border-radius": "12px" },
      }),
    });
    const failedSpecObs = await store.append(uiStage.id, {
      role: "tool",
      name: "ui_spec_check",
      text: JSON.stringify({
        mode: "assert",
        pass: false,
        pageUrl: "https://app.example.test/cards",
        summary: { passed: 0, failed: 1, total: 1 },
        assertions: [{ id: "card", selector: ".card", property: "border-radius", status: "FAIL" }],
      }),
    });

    // Main edits src/card.tsx AFTER those dirty/sandbox observations
    const mainRows: Message[] = [
      {
        seq: 2,
        role: "user",
        phaseObservation: 1,
        phaseWork: { id: "ui-work-1", phase: { name: "ui_polish_agent", seq: 1 }, stage: uiStage.id, readOnly: false, coverage: true },
        text: '{"status":"completed"}',
      },
      { seq: 3, role: "assistant", calls: [{ id: "e1", name: "edit", arguments: { path: "src/card.tsx" } }] },
      { seq: 4, role: "tool", callId: "e1", name: "edit", text: "+1 borderRadius: 12" },
      { seq: 5, role: "assistant", calls: [{ id: "r1", name: "read", arguments: { path: "src/card.tsx" } }] },
      { seq: 6, role: "tool", callId: "r1", name: "read", text: "1|borderRadius: 12" },
    ];

    // Dirty patched observation & offline sandbox observation MUST NOT satisfy D2 live browser check!
    const blockedBeforeCleanLive = await reviewer(() => assert.fail("dirty patch or sandbox must not unlock browser check")).check(
      task,
      mainRows,
      delivery,
    );
    assert.equal(blockedBeforeCleanLive.passed, false);
    assert.match(blockedBeforeCleanLive.missing.join(" "), /D2.*浏览器/);
    assert.doesNotMatch(blockedBeforeCleanLive.missing.join(" "), /ui-work-1|内部未闭环项|unverified/, "must not fail on ui_polish_agent internal phase state");

    // Offline sandbox & failed assert spec check cannot be cited as verified mainCoverage items,
    // whereas preflight spec check CAN be cited for baseline disclosure even on unverified ui_polish_agent
    await assert.rejects(
      mainCoverage(store, root, { ...task, workKind: "general" }, {
        items: [{ id: "沙盒假证据", status: "verified", evidence: "12px", ref: `${uiStage.id}#${sandboxObs.seq}` }],
      }),
    );
    await assert.rejects(
      mainCoverage(store, root, { ...task, workKind: "general" }, {
        items: [{ id: "失败断言", status: "verified", evidence: "FAIL", ref: `${uiStage.id}#${failedSpecObs.seq}` }],
      }),
    );
    await assert.rejects(
      mainCoverage(store, root, { ...task, workKind: "general" }, {
        items: [{ id: "临时补丁截图", status: "verified", evidence: "cap-patched.png", ref: `${uiStage.id}#${dirtyPatchedObs.seq}` }],
      }),
    );

    // 2. Resume ui_polish_agent after main's edit (run seq 7 > main#4) and append a clean post-edit, post-clear live observation (ui_capture_element)
    const cleanLiveObs = await store.append(uiStage.id, {
      role: "tool",
      name: "ui_capture_element",
      text: JSON.stringify({
        selector: ".card",
        url: "/api/files/cap-clean.png",
        pageUrl: "https://app.example.test/cards",
        cssRect: { x: 20, y: 40, width: 320, height: 160 },
      }),
    });
    uiStage.phaseSeq = 7;
    uiStage.phaseRuns = [
      { seq: 1, startMsgSeq: 1, startedAt: 1, status: "completed", taskSummary: "初检" },
      { seq: 7, startMsgSeq: cleanLiveObs.seq, startedAt: 2, status: "completed", taskSummary: "真页复测" },
    ];
    await store.saveSession(uiStage);
    await recordPhaseInBrief(store, root.id, {
      phaseSession: uiStage.id,
      role: "ui_polish_agent",
      seq: 7,
      status: "completed",
      verificationStatus: "unverified",
      unmetChecks: ["ui_visual_recheck"],
      task: "真页复测",
      result: "已复测",
    });
    const rowsWithPostEditUi: Message[] = [
      ...mainRows,
      {
        seq: 8,
        role: "user",
        phaseObservation: 2,
        phaseWork: { id: "ui-work-2", phase: { name: "ui_polish_agent", seq: 7 }, stage: uiStage.id, readOnly: false, coverage: false },
        text: '{"status":"completed"}',
      },
    ];

    // Both coding and general tasks can cite clean ui_polish_agent live observations in mainCoverage even when uiStage verificationStatus === "unverified"
    const covCited = await mainCoverage(store, root, task, {
      items: [{ id: "卡片实测截图", status: "verified", evidence: "cap-clean.png", ref: `${uiStage.id}#${cleanLiveObs.seq}` }],
      review: "已核对真实页面无损截图",
    });
    assert.equal(covCited.items[0].ref, `${uiStage.id}#${cleanLiveObs.seq}`);

    // Now whole-task DeliveryReview passes, omits ui_polish_agent from `phases` metadata, keeps failedSpecObs visible in raw receipts,
    // and marks cleanLiveObs as browserCheck=true (while dirtyPatchedObs is NOT browserCheck)!
    let auditPayload: any;
    const passedReview = await reviewer((input) => {
      auditPayload = input;
      const cleanProof = input.receipts.find((p: Proof) => p.ref === `${uiStage.id}#${cleanLiveObs.seq}`);
      assert.ok(cleanProof, "clean live ui_capture_element receipt must be delivered to audit");
      assert.equal(cleanProof.browserCheck, true);
      const dirtyProof = input.receipts.find((p: Proof) => p.ref === `${uiStage.id}#${dirtyPatchedObs.seq}`);
      assert.notEqual(dirtyProof?.browserCheck, true, "observation under active ui_style_patch must never be marked browserCheck");
      assert.deepEqual(input.phases || [], [], "ui_polish_agent internal phase metadata must not clutter whole-task audit phases");
      assert.match(input.uiWholeTaskRule, /UI 精调阶段内部过程状态不单独作为门槛/);
      assert.match(input.uiWholeTaskRule, /temporaryStylePatch 或 offlineSandbox/);
      return verdict([cleanProof.cite, input.receipts.find((p: Proof) => p.ref === "main#6").cite]);
    }).check(task, rowsWithPostEditUi, delivery);
    assert.equal(passedReview.passed, true, JSON.stringify(passedReview.missing));
    assert.ok(auditPayload);

    // 3. If ui_polish_agent subsequently edits a CSS file without a newer live observation after that edit,
    //    changedAt advances past cleanLiveObs so pre-edit cleanLiveObs is invalidated!
    await store.append(uiStage.id, {
      role: "assistant",
      calls: [{ id: "ui-edit-late", name: "edit", arguments: { path: "src/card.css" } }],
    });
    await store.append(uiStage.id, {
      role: "tool",
      callId: "ui-edit-late",
      name: "edit",
      text: "+1 border-radius: 16px;",
    });
    await store.append(uiStage.id, {
      role: "assistant",
      calls: [{ id: "ui-read-late", name: "read", arguments: { path: "src/card.css" } }],
    });
    await store.append(uiStage.id, {
      role: "tool",
      callId: "ui-read-late",
      name: "read",
      text: "1|border-radius: 16px;",
    });
    const staleAfterChildEdit = await reviewer(() => assert.fail("pre-edit observation must not satisfy post-edit browser check")).check(
      task,
      rowsWithPostEditUi,
      delivery,
    );
    assert.equal(staleAfterChildEdit.passed, false);
    assert.match(staleAfterChildEdit.missing.join(" "), /D2.*浏览器/);

    // 4. Missing pageUrl on ui_inspect_styles / ui_spec_check is kept as diagnostic history, NOT accepted as live pageRefs
    const sourcelessInspect = await store.append(root.id, {
      role: "tool",
      name: "ui_inspect_styles",
      text: JSON.stringify({ found: true, computedStyles: { "border-radius": "16px" } }),
    });
    const sourcelessSpec = await store.append(root.id, {
      role: "tool",
      name: "ui_spec_check",
      text: JSON.stringify({ mode: "assert", summary: { total: 1, passed: 1, allPassed: true } }),
    });
    const rowsWithSourceless: Message[] = [
      ...rowsWithPostEditUi,
      { ...sourcelessInspect, seq: 12 },
      { ...sourcelessSpec, seq: 13 },
    ];
    const rejectedSourceless = await reviewer(() => assert.fail("sourceless UI records must not unlock browser check")).check(
      task,
      rowsWithSourceless,
      delivery,
    );
    assert.equal(rejectedSourceless.passed, false);
    assert.match(rejectedSourceless.missing.join(" "), /D2.*浏览器/);

    // 5. Async interleaving (P0-2): main#1 launches UI -> UI#2 edits CSS -> UI#3 captures screenshot -> main#4 edits src/card.tsx -> main#8 receives UI completion:
    //    UI#3 predates main#4 (even though UI completion arrived at main#8), so UI#3 MUST NOT pass browserCheck;
    //    appending a post-main#4, post-main#8 live observation restores pass!
    const interleavedStage = await store.newSession({
      phaseParent: root.id,
      phaseSeq: 1,
      phaseRole: "ui_polish_agent",
      stageSource: root.id,
      taskId: root.taskId,
      ownerId: root.ownerId,
      employeeId: root.employeeId,
      asyncCoordinator: true,
    });
    interleavedStage.phaseRuns = [{ seq: 1, startMsgSeq: 1, startedAt: 10, status: "completed", taskSummary: "并行精调" }];
    await store.saveSession(interleavedStage);
    await store.append(interleavedStage.id, {
      role: "assistant",
      calls: [{ id: "il-e1", name: "edit", arguments: { path: "src/card.css" } }],
    });
    await store.append(interleavedStage.id, {
      role: "tool",
      callId: "il-e1",
      name: "edit",
      text: "+1 .card { gap: 12px; }",
    });
    await store.append(interleavedStage.id, {
      role: "assistant",
      calls: [{ id: "il-r1", name: "read", arguments: { path: "src/card.css" } }],
    });
    await store.append(interleavedStage.id, {
      role: "tool",
      callId: "il-r1",
      name: "read",
      text: "1|.card { gap: 12px; }",
    });
    await store.append(interleavedStage.id, {
      role: "tool",
      name: "ui_capture_element",
      text: JSON.stringify({ selector: ".card", url: "/api/files/cap-early.png", pageUrl: "https://app.example.test/cards" }),
    });
    // Temporarily isolate brief phases to interleavedStage
    await store.save("task_brief", root.id, {
      parentSession: root.id,
      taskId: root.taskId,
      notes: [],
      phases: [
        {
          phaseSession: interleavedStage.id,
          role: "ui_polish_agent",
          seq: 1,
          status: "completed",
          taskSummary: "并行精调",
          resultSummary: "完成",
          updatedAt: Date.now(),
        },
      ],
      updatedAt: Date.now(),
    });
    const interleavedMainRows: Message[] = [
      { seq: 3, role: "assistant", calls: [{ id: "m-e4", name: "edit", arguments: { path: "src/card.tsx" } }] },
      { seq: 4, role: "tool", callId: "m-e4", name: "edit", text: "+1 borderRadius: 12" },
      { seq: 5, role: "assistant", calls: [{ id: "m-r4", name: "read", arguments: { path: "src/card.tsx" } }] },
      { seq: 6, role: "tool", callId: "m-r4", name: "read", text: "1|borderRadius: 12" },
      {
        seq: 8,
        role: "user",
        phaseObservation: 5,
        phaseWork: { id: "il-w1", phase: { name: "ui_polish_agent", seq: 1 }, stage: interleavedStage.id, readOnly: false, coverage: false },
        text: '{"status":"completed"}',
      },
    ];
    const blockedInterleaved = await reviewer(() => assert.fail("interleaved pre-main-edit UI screenshot must not pass")).check(
      task,
      interleavedMainRows,
      delivery,
    );
    assert.equal(blockedInterleaved.passed, false);
    assert.match(blockedInterleaved.missing.join(" "), /D2.*浏览器/);

    // Appending a post-completion live recheck (resumed run seq 9 > main#4 & > main#8) unlocks browser check
    const postInterleavedCap = await store.append(interleavedStage.id, {
      role: "tool",
      name: "ui_capture_element",
      text: JSON.stringify({ selector: ".card", url: "/api/files/cap-final.png", pageUrl: "https://app.example.test/cards" }),
    });
    interleavedStage.phaseSeq = 9;
    interleavedStage.phaseRuns.push({ seq: 9, startMsgSeq: postInterleavedCap.seq, startedAt: 50, status: "completed", taskSummary: "最终复测" });
    await store.saveSession(interleavedStage);
    await recordPhaseInBrief(store, root.id, {
      phaseSession: interleavedStage.id,
      role: "ui_polish_agent",
      seq: 9,
      status: "completed",
      task: "最终复测",
      result: "已核实最终页面",
    });
    const unlockedInterleaved = await reviewer((input) => {
      const finalProof = input.receipts.find((p: Proof) => p.ref === `${interleavedStage.id}#${postInterleavedCap.seq}`);
      assert.equal(finalProof?.browserCheck, true);
      return verdict([finalProof.cite, input.receipts.find((p: Proof) => p.ref === "main#6").cite]);
    }).check(task, interleavedMainRows, delivery);
    assert.equal(unlockedInterleaved.passed, true, JSON.stringify(unlockedInterleaved.missing));
  } finally {
    await store.close();
  }
});

test("split reviewers can locate an authorized cross-group receipt without granting guessed or foreign cites", async t => {
  const {root,store,task,signal,redact}=await fixture();
  t.after(()=>store.close());
  const child=await store.newSession({phaseParent:root.id,phaseRole:"browser_agent",taskId:task.id,employeeId:root.employeeId,ownerId:root.ownerId});
  await recordPhaseInBrief(store,root.id,{phaseSession:child.id,seq:2,role:"browser_agent",status:"completed",task:"核查",result:"已查看"});
  const old="foreign version private marker";
  const refs:string[]=[];
  for(let i=0;i<10;i++){
    const uuid="abcdef88-1234-1111-bbbb-1234567890"+String(i).padStart(2,"0");
    const url="https://example.test/page/"+uuid;
    refs.push(uuid);
    await store.append(child.id,{role:"tool",name:"browser_view",text:JSON.stringify({tab:"a",url,text:"页面版本 "+i})});
  }
  const actual=await store.append(child.id,{role:"tool",name:"browser_eval",text:JSON.stringify({tab:"a",value:"observed-new-version"})});
  await store.append(child.id,{role:"tool",name:"browser_eval",text:old,privateResultRef:"private"});
  await store.append(child.id,{role:"tool",name:"browser_eval",text:old,error:true});
  const rows:Message[]=[
    {seq:1,role:"assistant",calls:[{id:"cmd",name:"bash",arguments:{command:"curl https://example.test/assets/new-version.css?private=never"}}]},
    {seq:2,role:"tool",name:"bash",callId:"cmd",text:"HTTP 200 size=123"},
    {seq:3,role:"tool",name:"read",text:"manifest stable"},
    {seq:4,role:"tool",name:"read",text:old,privateResultRef:"private"}
  ];
  const packets:any[][]=[[],[]];
  const checker=new DeliveryReview(store,root,signal.signal,async(raw,_s,_r,{turn})=>{
    const packet=JSON.parse(raw);
    const section=packet.section?.index ?? JSON.parse(turn!.history[0].text!).section.index;
    const history=packets[section-1];
    history.push(packet);
    if(history.length===1) return section===1 ? "FIND observed-new-version" : "FIND new-version.css";
    if(history.length===2){
      const hit=packet.snapshotRead.hits.find((h:any)=>h.crossGroup);
      assert(hit?.cite);
      if(section===1) {
        assert.equal(hit.ref,child.id+"#"+actual.seq);
        assert.match(hit.result,/observed-new-version/);
      } else {
        assert.equal(hit.ref,"main#2");
        assert.equal(hit.matchField,"requestParameter");
        assert.match(hit.result,/HTTP 200 size=123/);
        assert.deepEqual(hit.requestedUrls,["https://example.test/assets/new-version.css"]);
        assert.doesNotMatch(hit.target,/private=never/);
      }
      // A metadata match does not let the judge read an undiscovered receipt
      // from the opposite section by guessing its ref.
      return section===1 ? "READ "+child.id+"#1 0" : "READ main#3 0";
    }
    if(history.length===3) {
      assert.equal(packet.readError,"read_target");
      return "FIND private=never";
    }
    if(history.length===4) {
      assert.deepEqual(packet.snapshotRead.hits,[]);
      return "FIND foreign version private marker";
    }
    assert.deepEqual(packet.snapshotRead.hits,[]);
    const initial=history[0].receipts.find((p:any)=>p.ok);
    const cross=history[1].snapshotRead.hits.find((h:any)=>h.crossGroup);
    return verdict([initial.cite,cross.cite]);
  },redact);
  const result=await checker.check(task,rows,{...delivery,body:refs.join("\n")});
  assert(result.passed,JSON.stringify(result));
  assert.equal(packets[0].length,5);
  assert.equal(packets[1].length,5);
  assert(packets.every(p=>p[0].snapshot.crossGroupGuide));
});

test("cropped legacy capture geometry is retained in receipt projection without claiming a layout viewport", async t=>{
  const {root,store,task,reviewer}=await fixture();
  t.after(()=>store.close());
  let packet:any;
  const rows:Message[]=[
    {role:"assistant",seq:1,calls:[{id:"view",name:"browser_view",arguments:{zoom:{x:300,y:20,width:160,height:90}}}]},
    {role:"tool",seq:2,name:"browser_view",callId:"view",text:JSON.stringify({tab:"a",url:"https://example.test/",viewport:[160,90],
      text:"x".repeat(9000),images:[{pixelWidth:160,pixelHeight:90,x:300,y:20,width:160,height:90}]})},
  ];
  const result=await reviewer(data=>{packet=data; return verdict(["main#2"])}).check(task,rows,delivery);
  assert(result.passed);
  assert.match(packet.geometryGuide,/不一定是页面 CSS 视口/);
  assert.deepEqual(packet.receipts[0].geometry,{cropRect:[300,20,160,90],imagePixelSize:[160,90]});
});
