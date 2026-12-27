import test from "node:test";
import assert from "node:assert/strict";
import { Employee, resolveDeliverable, type EmployeeRuntime } from "../server/core/employee";
import { MEMORY_CLAIM_MAX } from "../server/core/memory";
import { Store } from "../server/core/store";
import { Vault } from "../server/core/vault";
import { employeeCall } from "./public-call";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const body = "# 测试用例清单\n" + "TC-01 指标卡标题取管理端配置。\n".repeat(30);
const session: any[] = [
  { seq: 1, role: "user", text: "[热心市民任务] 派单" },
  { seq: 2, role: "assistant", model: "m", text: "先勘察页面。", calls: [{ id: "a", name: "chrome_inspect", arguments: {} }] },
  { seq: 3, role: "tool", text: "{\"ok\":true}" },
  { seq: 4, role: "assistant", model: "m", text: body, calls: [{ id: "b", ...employeeCall({ action: "progress" }) }] },
  { seq: 5, role: "tool", text: "{\"ok\":true,\"textRef\":4}" },
  { seq: 6, role: "assistant", text: "本轮未完成，将在原会话恢复。" },
  { seq: 7, role: "assistant", model: "m", text: "", calls: [{ id: "c", ...employeeCall({ action: "complete" }) }] },
];

test("omitted deliverableRefs auto-picks the latest substantial authored body", () => {
  const r = resolveDeliverable(session, undefined);
  assert.equal(r.error, undefined, r.error);
  assert.equal(r.auto, true);
  assert.deepEqual(r.refs, [4]);
  assert.deepEqual(r.texts, [body.trim()]);
});

test("omitted refs with no substantial body become an empty citation", () => {
  const short = session.filter((m) => m.seq !== 4);
  const r = resolveDeliverable(short, undefined);
  assert.equal(r.error, undefined);
  assert.deepEqual(r.refs, []);
  assert.equal(r.auto, true);
});

test("cited replies are returned verbatim in the cited order", () => {
  for (const ref of [[4], ["#4"], 4]) assert.deepEqual(resolveDeliverable(session, ref).texts, [body.trim()]);
  assert.deepEqual(resolveDeliverable(session, [4, 2]).texts, [body.trim(), "先勘察页面。"]);
  assert.deepEqual(resolveDeliverable(session, []).texts, []);
});

test("tool results without textRef, scheduler notes and empty replies cannot be cited", () => {
  for (const ref of [[3], [6], [7], [99], ["x"]]) assert.ok(resolveDeliverable(session, ref).error, JSON.stringify(ref));
});

test("progress tool receipt with textRef remaps to the assistant body and completes", () => {
  const r = resolveDeliverable(session, [5]);
  assert.equal(r.error, undefined, r.error);
  assert.deepEqual(r.refs, [4]);
  assert.deepEqual(r.texts, [body.trim()]);
  assert.deepEqual(r.remapped, ["#5→#4"]);
});

test("error hints say to retry task_complete with legal refs, not progress", () => {
  const r = resolveDeliverable(session, [3]);
  assert.match(r.error!, /立即再调 task_complete/);
  assert.match(r.error!, /不要改用 task_progress/);
});

test("a longer reply written after the cited one auto-upgrades to that newer body", () => {
  const later = [...session, { seq: 8, role: "assistant", model: "m", text: body + "TC-26 新增。" }];
  const upgraded = resolveDeliverable(later, [4]);
  assert.equal(upgraded.upgraded, true);
  assert.deepEqual(upgraded.refs, [8]);
  assert.deepEqual(upgraded.later, []);
  assert.deepEqual(resolveDeliverable(later, [8]).refs, [8]);
  // Remapped tool receipt also upgrades past the older body
  assert.deepEqual(resolveDeliverable(later, [5]).refs, [8]);
});

test("文本步骤产物可显式引用为最终正文，但不自动混入最终交付", () => {
  const messages: any[] = [
    { seq: 1, role: "assistant", model: "m", text: "简短进度" },
    { seq: 2, role: "tool", text: JSON.stringify({ textRef: 1 }) },
  ];
  const opts = { excludeAuto: [1], stepOutputs: [{ ref: 1, text: "独立步骤产物" }] };
  assert.deepEqual(resolveDeliverable(messages, undefined, opts).refs, []);
  assert.deepEqual(resolveDeliverable(messages, [1], opts).texts, ["独立步骤产物"]);
  assert.deepEqual(resolveDeliverable(messages, [2], opts).texts, ["独立步骤产物"], "工具回执仍能映射到原产物");
  assert(resolveDeliverable(messages, [1], { excludeAuto: [1], stepOutputs: [{ ref: 1, text: "" }] }).error, "纯文件产物不能冒充文本正文");
});

test("explicit empty deliverableRefs never auto-pick a body: refused once naming it, then honored when confirmed", () => {
  const refused = resolveDeliverable(session, []);
  assert.deepEqual(refused.refs, []);
  assert.equal(refused.auto, undefined);
  assert.equal(refused.emptyGuard, 4);
  assert.match(refused.error!, /#4/);
  const confirmed = resolveDeliverable(session, [], { confirmEmpty: 4 });
  assert.equal(confirmed.error, undefined);
  assert.deepEqual(confirmed.texts, []);
});

test("step outputs are excluded from automatic final selection but remain explicitly citable", () => {
  assert.deepEqual(resolveDeliverable(session, undefined, { excludeAuto: [4] }).refs, []);
  assert.equal(resolveDeliverable(session, [], { excludeAuto: [4] }).error, undefined);
  assert.deepEqual(resolveDeliverable(session, [4], { excludeAuto: [4] }).texts, [body.trim()]);
  const newer = [...session, { seq: 8, role: "assistant", model: "m", text: body + "下一步骤" }];
  assert.deepEqual(resolveDeliverable(newer, [4], { excludeAuto: [8] }).refs, [4], "a newer step output must not replace an explicitly cited final body");
});

test("memory claim limit fits path-heavy environment facts", () => {
  assert.equal(MEMORY_CLAIM_MAX, 300);
});

test("resolveDeliverable sinceSeq prevents cross-cycle false emptyGuard and silent auto-pick of prior cycle bodies", () => {
  const prevCycleBody = "上一周期已交付的 635 字详细巡检正文。".repeat(30);
  const silentCycleNote = "中间静默周期的 180 字巡检记录，仅更新游标未交付。".repeat(8);
  const multiCycle: any[] = [
    { seq: 1, role: "user", text: "cycle 1", at: 1000 },
    { seq: 2, role: "assistant", model: "m", text: prevCycleBody, at: 1001 },
    { seq: 3, role: "tool", name: "task_complete", text: '{"ok":true}', at: 1002 },
    { seq: 4, role: "user", text: "cycle 2 (silent)", at: 2000 },
    { seq: 5, role: "assistant", model: "m", text: silentCycleNote, at: 2001 },
    { seq: 6, role: "user", text: "cycle 3", at: 3000 },
    { seq: 7, role: "assistant", model: "m", text: "", calls: [{ id: "c3", ...employeeCall({ action: "complete" }) }], at: 3001 },
  ];
  // With sinceSeq=5 (boundary after Cycle 2's silent exit), explicit [] must NOT warn about #2,
  // and omitted deliverableRefs must NOT silently steal #2 or #5!
  const empty = resolveDeliverable(multiCycle, [], { sinceSeq: 5 });
  assert.equal(empty.error, undefined);
  assert.deepEqual(empty.refs, []);
  const omitted = resolveDeliverable(multiCycle, undefined, { sinceSeq: 5 });
  assert.equal(omitted.error, undefined);
  assert.deepEqual(omitted.refs, []);
  // Intentional explicit citation of an earlier seq still works when requested.
  const explicit = resolveDeliverable(multiCycle, [2], { sinceSeq: 5 });
  assert.equal(explicit.error, undefined);
  assert.deepEqual(explicit.refs, [2]);
});

test("recurring task armSchedule advances cycleBoundarySeq across both delivered and silent cycles", async () => {
  const store = await Store.open(":memory:");
  let phase = 0;
  let body1Seq = 0;
  const runtime: EmployeeRuntime = {
    run: async (session) => {
      phase++;
      if (phase === 1) {
        await store.append(session, { role: "user", text: "cycle 1" });
        const b1 = await store.append(session, { role: "assistant", model: "m", text: "第一周期正文。".repeat(70) });
        body1Seq = b1.seq!;
        const r1 = await employee.execute(taskId, { action: "complete", text: "第一周期证据", summary: "第一周期摘要", deliverableRef: [body1Seq] });
        assert.equal(r1.value.ok, true);
      } else if (phase === 2) {
        await store.append(session, { role: "user", text: "cycle 2 silent" });
        await store.append(session, { role: "assistant", model: "m", text: "第二周期静默巡检记录，全部已知噪音去重，未交付。".repeat(4) });
      } else if (phase === 3) {
        await store.append(session, { role: "user", text: "cycle 3" });
        // Explicitly pass [] without writing a new body in Cycle 3 -> must succeed without falsely warning about body1Seq!
        const r3 = await employee.execute(taskId, { action: "complete", text: "第三周期证据", summary: "第三周期摘要", deliverableRef: [] });
        assert.equal(r3.value.ok, true);
      } else if (phase === 4) {
        await store.append(session, { role: "user", text: "cycle 4" });
        // Omit deliverableRefs without writing a new body -> must NOT silently steal Cycle 1 or Cycle 2's text!
        const r4 = await employee.execute(taskId, { action: "complete", text: "第四周期证据", summary: "第四周期摘要" });
        assert.equal(r4.value.ok, true);
      }
    },
    cancel() {},
    isRunning: () => false,
    emit() {},
    config: () => ({ scenes: { lightweight: ["fixture/model"], coding: ["fixture/model"], computer: ["fixture/model"] } }),
    isolated: true,
  };
  const employee = new Employee(store, new Vault(store), runtime);
  employee.closed = true;
  const created = await employee.execute("", { action: "add", kind: "todo", text: "每小时巡检" });
  const taskId = created.value.id;
  try {
    await employee.update((s) => {
      employee.task(s, taskId).schedule = { dueAt: Date.now() + 3600_000, repeat: { kind: "interval", everyMinutes: 60 }, request: "每小时巡检" };
    });
    for (let i = 0; i < 4; i++) {
      await employee.update((s) => { employee.task(s, taskId).status = "running"; });
      employee.busy.set(taskId, { computer: false, session: "" });
      await employee.run(employee.task(await employee.state(), taskId));
    }
    const finalTask = employee.task(await employee.state(), taskId);
    assert.deepEqual(finalTask.deliverableRefs, [], "Cycle 4 omitted deliverableRefs must not hijack prior cycle body");
    assert.equal(finalTask.deliverable, "");
    assert.ok((finalTask.cycleBoundarySeq || 0) > body1Seq);
  } finally {
    employee.close();
    await store.close();
  }
});

test("omitted deliverableRefs and emptyGuard ignore intermediate tool-calling narration and short prose (< BODY_CHARS)", () => {
  const midNarration111 =
    "确认这是迭代卡片：`情报 (1214-1225) w52`，项目 20427644，周期 2026-12-14 至 2026-12-25，下辖 12 条需求单。我再补齐 4 条描述被截断的需求，以便写清每个需求的推进方式。";
  const midNarrationLong =
    "正在拉取剩余需求的详细字段并逐条创建独立开发任务，下面先核对每一条需求单的分支规范与验收清单。".repeat(8);
  const shortFinalProse = "已为本迭代创建 11 条独立开发任务并全部排队执行，稍后在群内同步各需求的进展。";
  const rows: any[] = [
    { seq: 1, role: "user", text: "拆解迭代 w52 并为每条需求单创建任务" },
    { seq: 2, role: "assistant", model: "m", text: midNarration111, calls: [{ id: "t1", name: "stories_get", arguments: { id: "112" } }] },
    { seq: 3, role: "tool", name: "stories_get", text: '{"ok":true}' },
    { seq: 4, role: "assistant", model: "m", text: midNarrationLong, calls: [{ id: "t2", name: "employee_task_create", arguments: { instructions: "req1" } }] },
    { seq: 5, role: "tool", name: "employee_task_create", text: '{"id":"t1"}' },
    { seq: 6, role: "assistant", model: "m", text: shortFinalProse },
    { seq: 7, role: "assistant", model: "m", text: "", calls: [{ id: "c", ...employeeCall({ action: "complete" }) }] },
  ];

  // Omitted deliverableRefs must NOT hijack 111-char narration, 350+ char execution-tool narration, or <300-char prose
  const auto = resolveDeliverable(rows, undefined);
  assert.equal(auto.error, undefined);
  assert.deepEqual(auto.refs, []);
  assert.deepEqual(auto.texts, []);

  // Explicit [] must NOT falsely trigger emptyGuard for intermediate execution-tool narration
  const explicitEmpty = resolveDeliverable(rows, []);
  assert.equal(explicitEmpty.error, undefined);
  assert.deepEqual(explicitEmpty.refs, []);

  // Explicit citation of a mid-task message still works if deliberately requested
  const explicit = resolveDeliverable(rows, [2]);
  assert.equal(explicit.error, undefined);
  assert.deepEqual(explicit.texts, [midNarration111]);

  // A genuine final prose message >= 300 chars (no execution tool calls) IS still auto-picked
  const longFinal = "# 迭代拆解总结\n\n" + "需求开发方案与分支规范详细说明，含回滚与测试检查项。".repeat(15);
  const withFinal = [...rows.slice(0, 6), { seq: 7, role: "assistant", model: "m", text: longFinal }, rows[6]];
  const picked = resolveDeliverable(withFinal, undefined);
  assert.equal(picked.error, undefined);
  assert.deepEqual(picked.refs, [7]);
  assert.deepEqual(picked.texts, [longFinal.trim()]);
});

test("task.result assembles summary + 验证证据 + completion when deliverable is absent without false hasDeliverable", async () => {
  const store = await Store.open(":memory:");
  const midNarration111 =
    "确认这是迭代卡片：`情报 (1214-1225) w52`，项目 20427644，周期 2026-12-14 至 2026-12-25，下辖 12 条需求单。我再补齐 4 条描述被截断的需求，以便写清每个需求的推进方式。";
  const evidence = "iterations_get=ok；已为 11 条需求单调用 employee_task_create 建单。";
  const summary = "已为迭代 w52 拆分并创建 11 条需求开发任务。";
  const cwd=await mkdtemp(join(tmpdir(),"vega-deliverable-result-"));
  const path=join(cwd,"synthetic-observations.txt");
  await writeFile(path, evidence+"\n服务 200 OK。\n");
  const engine=await Engine.create(store,new Catalog(store,new Subscriptions(store,"")),new Chrome(store,new ChromeBridge(),""));
  engine.employee.closed=true;
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)","u1","u1","unused","operator",0,Date.now(),0);
  await store.put("config",{model:"p/main",scenes:{lightweight:["p/main"]},provider:{p:{api:"openai-completions",baseURL:"https://unused.test",models:{main:{limit:{context:128000,output:8192}}}}}});
  const employee=await engine.employee.for((await engine.employee.create({name:"Result fixture",cwd},"u1")).id);
  const chat=await employee.chat("u1");
  const created=await employee.execute("",{action:"add",kind:"todo",text:"拆解迭代 w52"});
  const taskId=created.value.id;
  let phase=0, obsoleteAudits=0;
  engine.providers.chat=async(model,_system,_rows,_defs,_signal,_emit,_sid,_cache,_defer,_scope,scene)=>{
    if(scene==="delivery-review"||scene==="delivery-precheck"){obsoleteAudits++;throw Error("retired reviewer must not run");}
    if(++phase===1)return {role:"assistant",model:model.selection,text:midNarration111,calls:[{id:"g1",name:"read",arguments:{path}}]};
    assert.equal(phase,2);
    return {role:"assistant",model:model.selection,calls:[{id:"done",name:"task_complete",arguments:{summary,evidence}}]};
  };
  const segment=async(id:string)=>{
    await employee.update(s=>{employee.task(s,id).status="running"});
    employee.busy.set(id,{computer:false,session:""});
    await employee.run(employee.task(await employee.state(),id));
  };
  try {
    await segment(taskId);
    const done = employee.task(await employee.state(), taskId);
    assert.equal(done.status, "done");
    assert.equal(done.deliverable, "", "111-char mid-task tool narration must not hijack deliverable");
    assert.equal(done.result, `${summary}\n\n---\n\n**验证证据**\n\n${evidence}`);
    assert(!done.result.includes(midNarration111));

    const chatDelivery = (await store.messages(chat.id)).find((m) => m.delivery)!;
    assert.ok(chatDelivery);
    assert.equal(chatDelivery.hasDeliverable, undefined, "no false hasDeliverable when only summary + evidence");
    assert(!String(chatDelivery.text).includes("完整交付物见任务详情"), "chat must not falsely promise a separate deliverable");

    // When summary === completion, task.result stays deduplicated
    const created2 = await employee.execute("", { action: "add", kind: "todo", text: "简单核查" });
    const tid2 = created2.value.id;
    assert.equal(done.deliveryReviewStatus,"host_checked");
    assert.equal(done.deliveryVersions?.at(-1)?.hostAcceptance?.semantic,"not_performed");
    phase=0;
    engine.providers.chat=async(_model,_system,_rows,_defs,_signal,_emit,_sid,_cache,_defer,_scope,scene)=>{
      if(scene==="delivery-review"||scene==="delivery-precheck"){obsoleteAudits++;throw Error("retired reviewer must not run");}
      if(++phase===1)return {role:"assistant",calls:[{id:"read2",name:"read",arguments:{path}}]};
      assert.equal(phase,2);
      return {role:"assistant",calls:[{id:"done2",name:"task_complete",arguments:{summary:"服务 200 OK。",evidence:"服务 200 OK。",deliverableRefs:[]}}]};
    };
    await segment(tid2);
    assert.equal(employee.task(await employee.state(), tid2).result, "服务 200 OK。");
    assert.equal(obsoleteAudits,0);
  } finally {
    await engine.close();
    await store.close();
    await rm(cwd,{recursive:true,force:true});
  }
});

test("coordinator keeps explicit and remapped bodies over later status notes, including retries", () => {
  const note = { seq: 8, role: "assistant", model: "m", text: "已提交报告，尚在复核。".repeat(32) };
  const rows = [...session, note];
  const opts = { exactRefs: true };
  assert.deepEqual(resolveDeliverable(rows, [4]).refs, [8]);
  assert.deepEqual(resolveDeliverable(rows, [5], opts).texts, [body.trim()]);
  assert.deepEqual(resolveDeliverable(rows, [4], opts).refs, [4]);
  assert(resolveDeliverable(rows, [5], { ...opts, sinceSeq: 4 }).error);
  const retry = [...rows, { role: "assistant", seq: 9, model: "m",
    calls: [{ id: "complete", name: "task_complete", arguments: { deliverableRefs: [4] } }] }];
  assert.deepEqual(resolveDeliverable(retry, undefined, opts).refs, [4]);
  assert.deepEqual(resolveDeliverable([...retry, { ...note, seq: 10 }], undefined, opts).refs, [10]);
  assert.deepEqual(resolveDeliverable([...retry, { role: "user", seq: 10, taskInput: { answer: "新范围" } }], undefined, opts).refs, [8]);
  const step = { ...opts, stepOutputs: [{ ref: 7, text: "步骤报告" }], excludeAuto: [7] };
  assert.deepEqual(resolveDeliverable(rows, [7], step).texts, ["步骤报告"]);
  assert(resolveDeliverable(rows, [7], { ...step, sinceSeq: 7 }).error);
});

test("a report argument resolves only through the host's current turn identity and exact content",async()=>{
  const {captureCompletionReport,resolveCompletionReport}=await import("../server/core/completion-report-source");
  const s={id:"s",taskId:"t",employeeId:"e",asyncCoordinator:true,explicitReportBodyV1:true,ownerId:"o"} as any;
  const t={id:"t",workSession:"s",employeeId:"e",status:"running",revision:3,runSeq:2,owner:{token:"a"}} as any;
  const a={role:"assistant",model:"model",seq:8,at:88,text:"communication",calls:[{id:"x",name:"task_complete",arguments:{reportBody:"  新稿\r\n"}}]};
  const src=captureCompletionReport(s,t,a,"g");assert.ok(src);assert.equal(resolveCompletionReport([a],t,src,"g"),"  新稿\r\n");
  for(const mut of [{workSession:"alien"},{runSeq:3},{revision:4},{id:"other"},{owner:{token:"other"}},{cycleBoundarySeq:8}])
    assert.equal(resolveCompletionReport([a],{...t,...mut},src,"g"),undefined);
  for(const row of [{...a,calls:[{...a.calls[0],id:"y"}]},{...a,seq:7},{...a,calls:[{...a.calls[0],arguments:{reportBody:"另稿"}}]},{...a,role:"tool"},{...a,runtime:"dynamic" as const},{...a,privateResultRef:"id"}])
    assert.equal(resolveCompletionReport([row],t,src,"g"),undefined);
  assert.equal(resolveCompletionReport([a],t,src,"new-gen"),undefined);
  for(const b of [{...a,calls:[...a.calls,...a.calls]},{...a,model:""},{...a,calls:[{...a.calls[0],arguments:{reportBody:" "}}]}])
    assert.equal(captureCompletionReport(s,t,b,"g"),undefined);
  assert.equal(captureCompletionReport({...s,novaChecks:["x"]},t,a,"g"),undefined);
  for(const conflicting of [{deliverableRefs:[]},{deliverableRefs:[8]},{revision:{edits:[]}},{revision:{edits:[{old:"a",new:"b"}]}},{outlineReviewRetry:"actual-token"}])
    assert.equal(captureCompletionReport(s,t,{...a,calls:[{...a.calls[0],arguments:{reportBody:"正文",...conflicting}}]},"g"),undefined);
});
