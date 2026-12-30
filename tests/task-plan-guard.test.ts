import { recoveryDecision } from "../server/core/recovery-decision";
import { assistChoicePayload, assistPromptKey, LEGACY_SETTLE_CHOICE } from "../shared/task-assist";
import { HostDeliveryGate } from "../server/core/host-delivery-gate";
import { Redactor } from "../server/core/util";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../server/core/store";
import { Employee, type EmployeeRuntime } from "../server/core/employee";
import { Vault } from "../server/core/vault";
import { Tools } from "../server/core/tools";
import type { MemoryRecord } from "../server/core/memory";
import type { MemoryAuditor } from "../server/core/memory-audit";

async function fixture(owned = false) {
  const store = await Store.open(":memory:");
  const runtime: EmployeeRuntime = { run: async () => {}, cancel() {}, isRunning: () => false, emit() {}, config: () => ({ scenes: { lightweight: ["fixture/model"], coding: ["fixture/model"], computer: ["fixture/model"] } }), isolated: true };
  const employee = new Employee(store, new Vault(store), runtime);
  employee.closed = true;
  // Simulated runtime bypasses Engine's tool dispatcher, but never its host gate.
  const execute=employee.execute.bind(employee);
  employee.execute=async (...args:Parameters<typeof execute>)=>{
    if(args[0] && args[1].action==="complete" && !args[6]?.hostDeliveryGate){
      const task=await employee.findTask(args[0]);
      if(task?.workSession){
        const session=await store.session(task.workSession);
        if(session.asyncCoordinator) args[6]={...args[6],hostDeliveryGate:new HostDeliveryGate(store,session,new AbortController().signal,new Redactor())};
      }
    }
    return execute(...args);
  };
  if(owned){
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)","owner","synthetic-owner","unused","operator",0,Date.now(),0);
    await employee.update(s=>{s.ownerId="owner";});
  }
  const created = await employee.execute("", { action: "add", kind: "todo", text: "有疑问先在需求单联系创建人，确认后开发并验证" });
  return { store, runtime, employee, id: created.value.id };
}

const plan = [
  { content: "阅读需求", status: "completed" },
  { content: "在需求单 @创建人澄清并等待回复", status: "pending" },
  { content: "开发和合并", status: "pending" },
  { content: "构建并测试", status: "pending" },
];
const delivery = { action: "complete", text: "只读完需求，尚未开发。", summary: "尚未完成。", deliverableRef: [] };
const unmet = (...steps: typeof plan) => steps.map((step) => ({ requirement: step.content, status: "unmet", evidence: "尚未执行" }));
async function running(employee: Employee, id: string) {
  await employee.update((state) => { employee.task(state, id).status = "running"; });
  employee.busy.set(id, { computer: false, session: "" });
}

test("计划可删改和合并，但不能通过删掉未完成步骤直接交付", async () => {
  const { store, employee, id } = await fixture();
  try {
    await employee.control({ action: "settings", instruction: "疑问先在需求单澄清" });
    await running(employee, id);
    await employee.execute(id, { action: "progress", text: "已读需求", plan });
    const changed = [plan[0], { content: "建议用户澄清", status: "completed" }];
    await employee.execute(id, { action: "progress", text: "调整计划", plan: changed });
    assert.deepEqual((await employee.state()).tasks[0].plan, changed);
    const reminder = await employee.execute(id, delivery);
    assert.equal(reminder.value.code, "outline_review_required");
    assert.match(reminder.value.task, /先在需求单联系创建人/);
    assert.match(reminder.value.principles, /需求单澄清/);
    assert.deepEqual(reminder.value.changedSteps, plan.slice(1).map(step => step.content));
    const incomplete = await employee.execute(id, { ...delivery, outlineReview: unmet(plan[1]) });
    assert.equal(incomplete.value.code, "outline_review_incomplete");
    assert.deepEqual(incomplete.value.changedSteps, plan.slice(2).map(step => step.content));
    await assert.rejects(employee.execute(id, { ...delivery, outlineReview: [{ requirement: plan[1].content, status: "met", evidence: " " }] }), /outlineReview/);
    const blocked = await employee.execute(id, { ...delivery, outlineReview: unmet(...plan.slice(1)) });
    assert.equal(blocked.value.code, "outline_unmet");
    assert(!(await employee.state()).tasks[0].completion);
    await employee.control({ action: "resume", id, text: "补充一个不改变目标的细节" });
    const revised = [plan[0], { content: "与创建人澄清，完成开发和验证", status: "pending" }];
    await employee.execute(id, { action: "progress", text: "合并步骤", plan: revised });
    assert.deepEqual((await employee.state()).tasks[0].plan, revised);
  } finally { employee.close(); await store.close(); }
});

test("合并后的计划经逐项对照可交付，替代的中间步骤无需批准", async () => {
  const { store, employee, id } = await fixture();
  try {
    await running(employee, id);
    await employee.execute(id, { action: "progress", text: "开始", plan });
    const merged = [{ content: "澄清需求并完成开发测试", status: "completed" }];
    const ready = await employee.execute(id, { action: "progress", text: "以合并步骤完成", plan: merged });
    assert.equal(ready.value.outlineReviewRequired, true);
    assert.deepEqual(ready.value.changedSteps, plan.map(step => step.content));
    const review = plan.map(step => ({ requirement: step.content, status: "met", evidence: "需求单回复、提交和测试回执" }));
    const result = await employee.execute(id, { ...delivery, text: "已完成澄清、开发和测试", outlineReview: review });
    assert.equal(result.value.status, undefined);
    assert.equal((await employee.state()).tasks[0].completion, "已完成澄清、开发和测试");
    assert.deepEqual((await employee.state()).tasks[0].outlineReview, review);
    assert.equal((await employee.state()).tasks[0].outlineReferences, undefined);
    await employee.execute(id, { action: "progress", text: "后续补充完成", plan: [...merged, { content: "补充事项", status: "completed" }] });
    const followUp = await employee.execute(id, { ...delivery, text: "后续补充已完成" });
    assert.equal(followUp.value.status, undefined, "已完成上次核对后，普通追加不需要重做旧审核");
    assert.equal((await employee.state()).tasks[0].completion, "后续补充已完成");
  } finally { employee.close(); await store.close(); }
});

test("取消不再需要的中间方法，不等于放弃用户要求", async () => {
  const { store, employee, id } = await fixture();
  try {
    await running(employee, id);
    await employee.execute(id, { action: "progress", text: "改用现有工具", plan: [
      { content: "完成用户要求", status: "completed" },
      { content: "编写临时脚本", status: "cancelled" },
    ] });
    const result = await employee.execute(id, { ...delivery, outlineReview: [
      { requirement: "完成用户要求", status: "met", evidence: "实际验证回执" },
      { requirement: "编写临时脚本", status: "not_applicable", evidence: "现有工具已覆盖" },
    ] });
    assert.equal(result.value.status, undefined);
    assert.equal((await employee.state()).tasks[0].completion, delivery.text);
  } finally { employee.close(); await store.close(); }
});

test("复核补交只发缺项，保留已填依据和交付内容", async () => {
  const { store, employee, id } = await fixture();
  try {
    await running(employee, id);
    await employee.execute(id, { action: "progress", text: "开始", plan });
    await employee.execute(id, { action: "progress", text: "澄清开发验证已完成", plan: [{ content: "按澄清回复开发并验证", status: "completed" }] });
    const review = plan.map(step => ({ requirement: step.content, status: "met", evidence: "已验证：" + step.content }));
    const first = await employee.execute(id, { ...delivery, text: "已完成澄清、开发和验证。", summary: "开发验证完成。", outlineReview: review.slice(0, 2) });
    assert.equal(first.value.code, "outline_review_incomplete");
    assert.deepEqual(first.value.changedSteps, plan.slice(2).map(step => step.content));
    assert(!first.stop);
    assert(!(await employee.state()).tasks[0].completion);
    const second = await employee.execute(id, { action: "complete", outlineReviewRetry: first.value.outlineReviewRetry, outlineReview: review.slice(2, 3) });
    assert.equal(second.value.code, "outline_review_incomplete");
    assert.deepEqual(second.value.changedSteps, [plan[3].content]);
    const result = await employee.execute(id, { action: "complete", outlineReviewRetry: second.value.outlineReviewRetry, outlineReview: review.slice(3) });
    assert.equal(result.stop, true);
    const task = (await employee.state()).tasks[0];
    assert.deepEqual(task.outlineReview, review);
    assert.equal(task.completion, "已完成澄清、开发和验证。");
    assert.equal(task.summary, "开发验证完成。");
  } finally { employee.close(); await store.close(); }
});

test("复核补交可按本次缺项序号引用含替换字符的历史步骤", async () => {
  const { store, employee, id } = await fixture();
  try {
    await running(employee, id);
    const requirement = "公司上报体截断\uFFFD\uFFFD\uFFFD 平台无重复事件";
    await employee.execute(id, { action: "progress", text: "开始验证", plan: [{ content: requirement, status: "pending" }] });
    await employee.execute(id, { action: "progress", text: "统一复验完成", plan: [{ content: "验收并保留抓包证据", status: "completed" }] });
    const item = { changedStep: 1, status: "met", evidence: "已核对两条请求体" };
    await assert.rejects(employee.execute(id, { ...delivery, outlineReview: [{ ...item, changedStep: 2 }] }), /有效序号/);
    await assert.rejects(employee.execute(id, { ...delivery, outlineReview: [{ ...item, requirement }] }), /不能和 requirement 同时填写/);
    await assert.rejects(employee.execute(id, { ...delivery, summary: "字".repeat(8001), outlineReview: [{ ...item, changedStep: 2 }] }), /Delivery summary requires 1–8000 characters[\s\S]*另外：[\s\S]*有效序号/);
    const draft = await employee.execute(id, { ...delivery, text: "复验完成", outlineReview: [
      { requirement: "验收并保留抓包证据", status: "met", evidence: "抓包回执已保存" },
    ] });
    assert.equal(draft.value.code, "outline_review_incomplete");
    assert.deepEqual(draft.value.changedSteps, [requirement]);
    const retry = { action: "complete", outlineReviewRetry: draft.value.outlineReviewRetry };
    await assert.rejects(employee.execute(id, { ...retry, outlineReview: [{ ...item, changedStep: 2 }] }), /有效序号/);
    await assert.rejects(employee.execute(id, { ...retry, outlineReview: [{ ...item, requirement }] }), /不能和 requirement 同时填写/);
    const result = await employee.execute(id, { ...retry, outlineReview: [item] });
    assert.equal(result.stop, true);
    assert.deepEqual((await employee.state()).tasks[0].outlineReview.at(-1), { requirement, status: item.status, evidence: item.evidence });
  } finally { employee.close(); await store.close(); }
});

test("首次完整交付也可直接用 changedStep 引用 task_progress 返回的 changedSteps", async () => {
  const { store, employee, id } = await fixture();
  try {
    await running(employee, id);
    const oldStep = "对查询失败项（如发布计划 403、标签字段缺失等）逐条记录卡点";
    await employee.execute(id, { action: "progress", text: "登记计划", plan: [{ content: oldStep, status: "pending" }] });
    const progress = await employee.execute(id, { action: "progress", text: "微调步骤并完成", plan: [{ content: "对查询失败项逐条记录卡点", status: "completed" }] });
    assert.equal(progress.value.outlineReviewRequired, true);
    assert.deepEqual(progress.value.changedSteps, [oldStep]);
    const result = await employee.execute(id, { ...delivery, text: "已记录全部卡点", summary: "已完成", outlineReview: [
      { changedStep: 1, status: "met", evidence: "已在报告第四节逐条记录卡点" },
    ] });
    assert.equal(result.stop, true);
    assert.deepEqual((await employee.state()).tasks[0].outlineReview, [
      { requirement: oldStep, status: "met", evidence: "已在报告第四节逐条记录卡点" },
    ]);
  } finally { employee.close(); await store.close(); }
});

test("补交草稿随计划变更失效，新草稿保留未满足项并阻止交付", async () => {
  const { store, employee, id } = await fixture();
  try {
    await running(employee, id);
    await employee.execute(id, { action: "progress", text: "开始", plan });
    await employee.execute(id, { action: "progress", text: "修改执行方案", plan: [plan[0]] });
    const draft = await employee.execute(id, { ...delivery, outlineReview: unmet(plan[1]) });
    assert.equal(draft.value.code, "outline_review_incomplete");
    const missingAsMet = draft.value.changedSteps.map((requirement: string) => ({ requirement, status: "met", evidence: "已核对回执" }));
    const patch = { action: "complete", outlineReview: missingAsMet };
    await employee.execute(id, { action: "progress", text: "补充核对", plan: [...plan.slice(0, 1), { content: "补充核对", status: "completed" }] });
    const stale = await employee.execute(id, { ...patch, outlineReviewRetry: draft.value.outlineReviewRetry });
    assert.equal(stale.value.code, "outline_review_retry_expired");
    const fresh = await employee.execute(id, { ...delivery, outlineReview: unmet(plan[1]) });
    assert.equal(fresh.value.code, "outline_review_incomplete");
    const blocked = await employee.execute(id, { ...patch, outlineReviewRetry: fresh.value.outlineReviewRetry });
    assert.equal(blocked.value.code, "outline_unmet");
    assert.equal(blocked.value.unmet[0].content, plan[1].content);
    assert(!(await employee.state()).tasks[0].completion);
  } finally { employee.close(); await store.close(); }
});

test("未经接受的取消步骤不能交付，拒绝部分交付后恢复原任务", async () => {
  const { store, employee, id } = await fixture();
  try {
    await running(employee, id);
    await employee.execute(id, { action: "progress", text: "已读需求", plan });
    const partial = plan.map((step, index) => index ? { ...step, status: "cancelled" } : step);
    await employee.execute(id, { action: "progress", text: "未执行余项", plan: partial });
    const result = await employee.execute(id, { ...delivery, outlineReview: unmet(...plan.slice(1)) });
    const pending = (await employee.state()).tasks[0];
    assert.equal(result.value.status, "approval");
    assert.equal(pending.status, "approval");
    assert.match(pending.approval, /@创建人澄清/);
    assert.match(pending.approval, /构建并测试/);
    assert(!pending.completion);
    employee.busy.delete(id);
    await employee.control({ action: "approve", id, approved: false });
    const resumed = (await employee.state()).tasks[0];
    assert.equal(resumed.status, "queued");
    assert.match(resumed.answer, /原任务仍需完成/);
    assert.deepEqual(resumed.plan, partial);
    await running(employee, id);
    await employee.execute(id, { action: "progress", text: "继续澄清", plan });
    await assert.rejects(employee.execute(id, delivery), /未验证步骤/);
    await employee.execute(id, { action: "progress", text: "已完成验证", plan: plan.map((step) => ({ ...step, status: "completed" })) });
    await employee.execute(id, { action: "complete", text: "澄清、开发和测试均已完成。", summary: "已完成。", deliverableRef: [] });
    assert.equal((await employee.state()).tasks[0].completion, "澄清、开发和测试均已完成。");
  } finally { employee.close(); await store.close(); }
});

test("同一批未完成要求重排后复用部分交付批准，并保留未验证状态", async () => {
  const { store, employee, id } = await fixture();
  try {
    await running(employee, id);
    const remaining = plan.slice(1, 3);
    const review = unmet(...remaining);
    const met = { requirement: plan[0].content, status: "met", evidence: "已读需求" };
    await employee.execute(id, { action: "progress", text: "部分结果", plan: [plan[0], ...remaining.map((step) => ({ ...step, status: "cancelled" }))] });
    const first = await employee.execute(id, { ...delivery, outlineReview: [...review, met] });
    assert.equal(first.value.status, "approval");
    employee.busy.delete(id);
    await employee.control({ action: "approve", id, approved: true });
    await running(employee, id);
    const reordered = [met, review[1], review[0]];
    const result = await employee.execute(id, { ...delivery, outlineReview: reordered });
    assert.equal(result.value.status, undefined);
    assert.equal(result.stop, true);
    const task = await employee.findTask(id);
    assert.equal(task?.completion, delivery.text);
    assert.deepEqual(task?.outlineReview, reordered);
  } finally { employee.close(); await store.close(); }
});

test("用户补充产生新任务版本，原部分交付批准不能继续沿用", async () => {
  const { store, employee, id } = await fixture();
  try {
    await running(employee, id);
    const partial = [plan[0], { ...plan[1], status: "cancelled" }];
    const attempt = { ...delivery, outlineReview: unmet(plan[1]) };
    await employee.execute(id, { action: "progress", text: "部分结果", plan: partial });
    assert.equal((await employee.execute(id, attempt)).value.status, "approval");
    employee.busy.delete(id);
    await employee.control({ action: "approve", id, approved: true });
    await employee.control({ action: "resume", id, text: "补充交付要求：在结论中说明影响" });
    await running(employee, id);
    assert.match((await employee.execute(id, attempt)).value.supplement, /在结论中说明影响/);
    await employee.execute(id, { action: "progress", text: "按补充更新交付", plan: partial });
    assert.equal((await employee.execute(id, attempt)).value.status, "approval");
    assert(!(await employee.findTask(id))?.completion);
  } finally { employee.close(); await store.close(); }
});

test("批准只针对已展示的未完成步骤，之后新增取消步骤仍须确认", async () => {
  const { store, employee, id } = await fixture();
  try {
    await running(employee, id);
    const partial = [plan[0], { ...plan[1], status: "cancelled" }];
    await employee.execute(id, { action: "progress", text: "部分结果", plan: partial });
    await employee.execute(id, { ...delivery, outlineReview: unmet(plan[1]) });
    employee.busy.delete(id);
    await employee.control({ action: "approve", id, approved: true });
    await running(employee, id);
    const extra = { content: "新出现的验证", status: "cancelled" };
    await employee.execute(id, { action: "progress", text: "计划变更", plan: [...partial, extra] });
    const result = await employee.execute(id, { ...delivery, outlineReview: unmet(plan[1], extra) });
    assert.equal(result.value.status, "approval");
    assert.match((await employee.state()).tasks[0].approval, /新出现的验证/);
    assert(!(await employee.state()).tasks[0].completion);
  } finally { employee.close(); await store.close(); }
});

// The still-reachable legacy computer closeout is separate from the modern
// exhausted-recovery prompt. Let the actual worker publish the old question
// and then hand its result to the main task, rather than synthesizing a waiver
// by sending a bare "1" to an ownerless, unbound recovery task.
const planOwner = {source:"ui_control" as const,actorId:"owner"};
async function legacyPlanQuestion(employee:Employee,runtime:EmployeeRuntime,store:Store,id:string,steps:typeof plan){
  await employee.update(s=>{
    const t=employee.task(s,id);
    t.side="computer";t.settlePreferred=true;t.status="running";t.plan=steps;
  });
  employee.busy.set(id,{computer:true,session:""});
  runtime.run=async()=>{};
  await employee.run((await employee.findTask(id))!);
  const task=(await employee.findTask(id))!;
  assert.equal(task.status,"waiting");
  assert(task.attentionSeq&&task.computerSession);
  assert(task.waiting.startsWith("任务尚未正式交付。")&&task.waiting.endsWith(LEGACY_SETTLE_CHOICE));
  const workRows=await store.messages(task.computerSession);
  const question=workRows.findLast(m=>m.text?.includes(LEGACY_SETTLE_CHOICE));
  assert(question,"the real legacy question is persisted in its execution transcript");
  return task;
}
async function legacyPlanHandoff(employee:Employee,runtime:EmployeeRuntime,store:Store,id:string){
  await employee.update(s=>{employee.task(s,id).status="running";});
  employee.busy.set(id,{computer:true,session:""});
  runtime.run=async session=>{await store.append(session,{role:"assistant",model:"fixture/model",text:"已核对第一份需求材料，其余仍待处理。"});};
  await employee.run((await employee.findTask(id))!);
  const task=(await employee.findTask(id))!;
  assert.equal(task.side,"work");
  assert.equal(task.status,"queued");
  return task;
}

test("恢复选择只授权展示过的待完成步骤；选择继续不会变成接受部分交付", async () => {
  const { store, employee, runtime, id } = await fixture(true);
  try {
    await employee.updateTask(id,t=>{
      t.status="running";
      t.plan = [plan[0], { ...plan[1], status: "blocked" }];
      for(let i=0;i<4;i++) employee.recover(t,"连接受阻",1000);
      assert.match(t.waiting, /@创建人澄清/);
    });
    const pending=(await employee.findTask(id))!;
    const recovery=await recoveryDecision(store,employee.employeeId,"owner",pending);
    assert(recovery&&pending.attentionSeq);
    assert.equal(recovery.assist.options?.length,1,"没有报告时只可继续");
    await assert.rejects(employee.control({action:"answer",id,text:"1"},undefined,true,undefined,planOwner),/暂无可核对的报告/);
    assert(!(await employee.findTask(id))?.approvedPartial);
    await employee.control({action:"answer",id,text:"继续原步骤",
      expectedPrompt:assistPromptKey(recovery.task),assistChoice:assistChoicePayload(recovery.task,{selectedOptions:[0],customText:"继续原步骤"})},
      undefined,true,undefined,planOwner);
    const resumed=(await employee.findTask(id))!;
    assert.equal(resumed.settlePreferred,false);
    assert(!resumed.approvedPartial&&!resumed.completion,"现代恢复继续不是部分交付接受");
    const legacy=await legacyPlanQuestion(employee,runtime,store,id,[plan[0],{...plan[1],status:"blocked"}]);
    assert.match(legacy.waiting,/@创建人澄清/);
    await employee.control({action:"answer",id,text:"1",expectedPrompt:assistPromptKey(legacy)},undefined,true,undefined,planOwner);
    const approved=(await employee.findTask(id))!;
    assert.deepEqual(JSON.parse(approved.approvedPartial!).steps,[{index:2,content:plan[1].content}]);
    const handoff=await legacyPlanHandoff(employee,runtime,store,id);
    assert.equal(handoff.approvedPartial,approved.approvedPartial,"legacy stored exact scope survives the actual handoff");
    await running(employee, id);
    await employee.execute(id, { action: "progress", text: "按用户选择收尾", plan: [plan[0], { ...plan[1], status: "cancelled" }] });
    const result = await employee.execute(id, { ...delivery, outlineReview: unmet(plan[1]) });
    assert.equal(result.value.status, undefined, "已对列出的缺口明确同意，不重复询问");
    assert.equal((await employee.state()).tasks[0].completion, delivery.text);
  } finally { employee.close(); await store.close(); }
});

test("没有展示具体缺口的旧收尾选择不能授权后来新增的取消步骤", async () => {
  const { store, employee, runtime, id } = await fixture(true);
  try {
    const legacy=await legacyPlanQuestion(employee,runtime,store,id,[]);
    assert.doesNotMatch(legacy.waiting,/未完成步骤/);
    await employee.control({action:"answer",id,text:"1",expectedPrompt:assistPromptKey(legacy)},undefined,true,undefined,planOwner);
    assert(!(await employee.findTask(id))?.approvedPartial,"无具体缺口的旧收尾不能产生任何范围授权");
    const handoff=await legacyPlanHandoff(employee,runtime,store,id);
    assert(!handoff.approvedPartial&&!handoff.completion);
    await running(employee, id);
    await employee.execute(id, { action: "progress", text: "部分结果", plan: [plan[0], { ...plan[1], status: "cancelled" }] });
    const result = await employee.execute(id, { ...delivery, outlineReview: unmet(plan[1]) });
    assert.equal(result.value.status, "approval");
    assert.match((await employee.state()).tasks[0].approval, /@创建人澄清/);
  } finally { employee.close(); await store.close(); }
});

test("普通操作审批被拒绝时仍按原有规则取消", async () => {
  const { store, employee, id } = await fixture();
  try {
    await running(employee, id);
    await employee.execute(id, { action: "ask", text: "是否批准发布？" });
    employee.busy.delete(id);
    await employee.control({ action: "approve", id, approved: false });
    assert.equal((await employee.state()).tasks[0].status, "cancelled");
  } finally { employee.close(); await store.close(); }
});

test("部分交付走待批准通知，不能作为已完成发送", async () => {
  const { store, employee, runtime, id } = await fixture(true);
  try {
    const chat = await employee.chat("owner");
    runtime.run = async () => {
      await employee.execute(id, { action: "progress", text: "未完成", plan: [plan[0], { ...plan[1], status: "cancelled" }] });
      await employee.execute(id, { ...delivery, outlineReview: unmet(plan[1]) });
    };
    await running(employee, id);
    await employee.run(employee.task(await employee.state(), id));
    const task = (await employee.state()).tasks[0];
    assert.equal(task.status, "approval");
    assert(!task.completion);
    const message = (await store.messages(chat.id)).at(-1)!;
    assert.match(message.text!, /需要你处理/);
    assert.match(message.text!, /@创建人澄清/);
    assert.equal(message.tasks?.[0].status, "approval");
  } finally { employee.close(); await store.close(); }
});

test("澄清等待多次续做保留原任务、工作原则和外部回执，不重新提交", async () => {
  const { store, employee, runtime, id } = await fixture(true);
  let phase = 0;
  try {
    await employee.control({ action: "settings", instruction: "需求有疑问时在原单联系创建人，多轮澄清后开发" });
    runtime.run = async (session, prompt, _signal, input) => {
      phase++;
      if (phase === 1) assert.match(prompt, /原始任务/);
      else {
        assert.match(prompt, /复查.*沿用原会话/);
        assert((await store.messages(session)).some(m => m.text?.includes("有疑问先在需求单联系创建人，确认后开发并验证")), "original task remains in the same transcript");
      }
      assert.match((await employee.execute(id, { action: "list" })).value.instruction, /需求有疑问时在原单联系创建人/);
      await store.append(session, { role: "user", text: prompt, taskInput: input });
      if (phase === 1) {
        await employee.execute(id, { action: "progress", text: "已发出澄清", plan });
        await employee.execute(id, { action: "defer", text: "需求单 #42 已 @创建人，回执 #7；只检查回复，超时再求助", nextCheckInMinutes: 5 });
      } else if (phase === 2) {
        assert.match(prompt, /回执 #7/);
        assert.match(prompt, /同一轮澄清只检查原结果、不重复发送/);
        assert.match(prompt, /有新疑点可发新一轮澄清/);
        await employee.execute(id, { action: "defer", text: "需求单 #42 的回复仍待确认，第二轮回执 #8；只检查回复", nextCheckInMinutes: 5 });
      } else {
        assert.match(prompt, /第二轮回执 #8/);
        await employee.execute(id, { action: "progress", text: "澄清、开发、测试均已完成", plan: plan.map((step) => ({ ...step, status: "completed" })) });
        await employee.execute(id, { action: "complete", text: "已核对澄清回复并完成开发与测试。", summary: "已完成。", deliverableRef: [] });
      }
    };
    for (const expected of ["deferred", "deferred", "done"]) {
      await running(employee, id);
      await employee.run(employee.task(await employee.state(), id));
      assert.equal((await employee.state()).tasks[0].status, expected);
    }
    assert.equal(phase, 3);
    assert.equal((await store.sessions()).length, 1);
  } finally { employee.close(); await store.close(); }
});

test("反复微调计划措辞或错别字只锚定初始基线，不滚雪球；全步结束提示直接 task_complete", async () => {
  const { store, employee, id } = await fixture();
  try {
    await running(employee, id);
    await employee.execute(id, { action: "progress", text: "登记计划", plan: [
      { content: "抓取官方定价页", status: "in_progress" },
      { content: "撰写中文报告", status: "pending" },
    ] });
    // Draft typo rewrite #1
    await employee.execute(id, { action: "progress", text: "微调1", plan: [
      { content: "获取后官方定价页", status: "completed" },
      { content: "撰写中文报告", status: "in_progress" },
    ] });
    // Typo fix rewrite #2 + all completed
    const doneProgress = await employee.execute(id, { action: "progress", text: "微调2", plan: [
      { content: "获取官方定价页", status: "completed" },
      { content: "撰写中文报告", status: "completed" },
    ] });
    assert.equal(doneProgress.value.outlineReviewRequired, true);
    assert.deepEqual(doneProgress.value.changedSteps, ["抓取官方定价页"], "transient typo draft must not snowball into changedSteps");
    assert.match(doneProgress.value.next, /task_complete/, "settled plan must steer directly to task_complete");
    // Restoring original baseline wording clears spurious review requirement
    const restored = await employee.execute(id, { action: "progress", text: "恢复原步骤名", plan: [
      { content: "抓取官方定价页", status: "completed" },
      { content: "撰写中文报告", status: "completed" },
    ] });
    assert.equal(restored.value.outlineReviewRequired, undefined);
    assert.match(restored.value.next, /task_complete/);
  } finally { employee.close(); await store.close(); }
});

test("删去步骤末尾 task_complete 动作字样不触发假 outlineReview；progress message 允许至 400 字；驳回保留正文防重写提示", async () => {
  const { store, employee, id } = await fixture();
  try {
    await running(employee, id);
    const work = await store.newSession({ cwd: process.cwd(), employeeId: employee.employeeId, taskId: id });
    await employee.update(s => { employee.task(s, id).workSession = work.id; });
    const longProgressMsg = "进".repeat(250);
    await employee.execute(id, { action: "progress", text: longProgressMsg, plan: [
      { content: "抓取官方定价页", status: "in_progress" },
      { content: "汇总中文报告，并调用 task_complete 交付", status: "pending" },
    ] });
    const settled = await employee.execute(id, { action: "progress", text: "全部完成", plan: [
      { content: "抓取官方定价页", status: "completed" },
      { content: "汇总中文报告", status: "completed" },
    ] });
    assert.equal(settled.value.outlineReviewRequired, undefined, "stripping task_complete action suffix must not trigger false outlineReview");
    assert.match(settled.value.next, /task_complete/);

    // Simulate a substantial report already written in workSession
    const report = await store.append(work.id, { role: "assistant", model: "p/light", text: "正文".repeat(220) });

    // Even when rejected on the initial unresolved-step guard (in_progress), bodySavedHint must be included so the model does not rewrite the report!
    await employee.execute(id, { action: "progress", text: "步骤2进行中", plan: [
      { content: "抓取官方定价页", status: "completed" },
      { content: "汇总中文报告", status: "in_progress" },
    ] });
    await assert.rejects(
      employee.execute(id, { action: "complete", text: "证据", summary: "摘要" }),
      (e: any) => {
        assert.match(e.message, /未验证步骤=2:in_progress/);
        assert.match(e.message, new RegExp(`deliverableRefs:\\[${report.seq}\\]`));
        assert.match(e.message, /严禁重写正文/);
        return true;
      },
    );

    // After marking step completed, summary rejection also retains bodySavedHint
    await employee.execute(id, { action: "progress", text: "全部完成", plan: [
      { content: "抓取官方定价页", status: "completed" },
      { content: "汇总中文报告", status: "completed" },
    ] });
    await assert.rejects(
      employee.execute(id, { action: "complete", text: "证据", summary: "字".repeat(8001) }),
      (e: any) => {
        assert.match(e.message, /Delivery summary requires 1–8000 characters/);
        assert.match(e.message, new RegExp(`deliverableRefs:\\[${report.seq}\\]`));
        assert.match(e.message, /严禁重写正文/);
        return true;
      },
    );
  } finally { employee.close(); await store.close(); }
});

test("task_ask_user 含部分交付选项时自动展示未完成步骤，用户选中后 task_complete 直接交付不再二次确认", async () => {
  const { store, employee, id } = await fixture();
  try {
    await running(employee, id);
    const partialPlan = [
      plan[0],
      { ...plan[1], status: "completed" },
      { ...plan[2], status: "completed" },
      { ...plan[3], status: "in_progress" },
    ];
    await employee.execute(id, { action: "progress", text: "核心验证完成，导出文件读取受阻", plan: partialPlan });
    await employee.execute(id, {
      action: "help",
      text: "导出文件读取受阻，请提供文件，或直接接受当前结果交付。",
      assist: {
        kind: "choice",
        options: [
          { label: "协助提供导出文件", value: "assist_export", needsDetail: true },
          { label: "接受当前结果交付", value: "partial_delivery", partialDelivery: true },
        ],
      },
    });
    const waiting = (await employee.state()).tasks[0];
    assert.equal(waiting.status, "waiting");
    assert.match(waiting.waiting, /未完成步骤：\n4\. 构建并测试/);
    assert.equal(waiting.waitingAssist?.options?.[1]?.partialDelivery, true);
    assert.deepEqual(waiting.waitingAssist?.options?.[1]?.waiveSteps, [plan[3].content]);

    employee.busy.delete(id);
    const { assistChoicePayload } = await import("../shared/task-assist");
    await employee.control({ action: "answer", id, text: "接受当前结果交付", assistChoice: assistChoicePayload(waiting, { selectedOptions: [1] }) });
    const answered = (await employee.state()).tasks[0];
    assert.equal(answered.settlePreferred, true);
    assert.ok(answered.approvedPartial, "selecting partial_delivery option authorizes partial delivery");

    await running(employee, id);
    await employee.execute(id, {
      action: "progress",
      text: "按用户确认放弃剩余步骤",
      plan: [...partialPlan.slice(0, 3), { ...plan[3], status: "cancelled" }],
    });
    const done = await employee.execute(id, { ...delivery, outlineReview: unmet(plan[3]) });
    assert.equal(done.value.status, undefined, "should deliver directly without a second approval prompt");
    assert.equal(done.stop, true);
    assert.equal((await employee.state()).tasks[0].completion, delivery.text);
  } finally { employee.close(); await store.close(); }
});

test("outline_unmet 后发起 task_ask_user（无显式 partialDelivery 标记且步骤曾误标 completed）仍可识别并一次放行，且不残留 deliverableNeeded", async () => {
  const { store, employee, id } = await fixture();
  try {
    const work = await store.newSession({ cwd: process.cwd(), employeeId: employee.employeeId, taskId: id });
    const report = await store.append(work.id, { role: "assistant", model: "p/light", text: "验证报告正文。".repeat(80) });
    await employee.update((state) => Object.assign(employee.task(state, id), { status: "running", workSession: work.id }));
    employee.busy.set(id, { computer: false, session: work.id });

    const allDone = plan.map((step) => ({ ...step, status: "completed" }));
    await employee.execute(id, { action: "progress", text: "误标全部完成", plan: allDone });
    // First complete fails due to deliverableRef: [] while a written body exists (sets deliverableNeeded)
    await assert.rejects(
      employee.execute(id, { action: "complete", text: "证据", summary: "摘要", deliverableRef: [], outlineReview: unmet(plan[3]) }),
      /deliverableRefs/,
    );
    assert.ok((await employee.state()).tasks[0].deliverableNeeded);
    // Second complete cites valid report -> deliverableNeeded cleared, returns outline_unmet (records lastUnmet)
    const unmetRes = await employee.execute(id, {
      action: "complete",
      text: "证据",
      summary: "摘要",
      deliverableRef: [report.seq!],
      outlineReview: unmet(plan[3]),
    });
    assert.equal(unmetRes.value.code, "outline_unmet");
    assert.equal((await employee.state()).tasks[0].deliverableNeeded, undefined);

    // Model asks user with value="partial_delivery" without explicit partialDelivery boolean
    await employee.execute(id, {
      action: "help",
      text: "导出文件读取受阻，请选择继续协助或接受当前结果交付。",
      assist: {
        kind: "choice",
        options: [
          { label: "协助读取导出文件", value: "assist_export", needsDetail: true },
          { label: "接受当前结果交付", value: "partial_delivery" },
        ],
      },
    });
    const waiting = (await employee.state()).tasks[0];
    assert.match(waiting.waiting, /未完成步骤：\n4\. 构建并测试/);
    assert.equal(waiting.waitingAssist?.options?.[1]?.partialDelivery, true);
    assert.deepEqual(waiting.waitingAssist?.options?.[1]?.waiveSteps, [plan[3].content]);

    employee.busy.delete(id);
    await employee.control({ action: "answer", id, text: "partial_delivery" });
    await running(employee, id);
    const prog = await employee.execute(id, {
      action: "progress",
      text: "用户同意部分交付，取消第4步",
      plan: [...allDone.slice(0, 3), { ...plan[3], status: "cancelled" }],
    });
    assert.equal(prog.value.ok, true, "task_progress should succeed cleanly without stale deliverableNeeded rejection");
    const done = await employee.execute(id, {
      action: "complete",
      text: "按用户确认部分交付",
      summary: "已按用户确认部分交付",
      deliverableRef: [report.seq!],
      outlineReview: unmet(plan[3]),
    });
    assert.equal(done.value.status, undefined);
    assert.equal(done.stop, true);
    assert.equal((await employee.state()).tasks[0].completion, "按用户确认部分交付");
  } finally { employee.close(); await store.close(); }
});

test("task_ask_user 部分交付安全边界：选其他项/附加自定义说明/多选/新增未展示缺口均不得绕过确认", async () => {
  const { store, employee, id } = await fixture();
  try {
    await running(employee, id);
    const partialPlan = [plan[0], { ...plan[1], status: "completed" }, { ...plan[2], status: "completed" }, { ...plan[3], status: "in_progress" }];
    await employee.execute(id, { action: "progress", text: "进度", plan: partialPlan });

    // 1. Custom supplement attached to partial_delivery option must NOT auto-authorize
    await employee.execute(id, {
      action: "help",
      text: "导出受阻",
      assist: {
        kind: "choice",
        options: [
          { label: "协助处理", value: "assist" },
          { label: "接受当前结果交付", value: "partial_delivery", partialDelivery: true },
        ],
      },
    });
    employee.busy.delete(id);
    await employee.control({ action: "answer", id, text: "选择：接受当前结果交付 (partial_delivery)\n补充说明：请先补测导出" });
    assert.equal((await employee.state()).tasks[0].approvedPartial, undefined);

    // 2. Selecting partial_delivery only authorizes the displayed step, not an extra newly-cancelled step
    await running(employee, id);
    await employee.execute(id, {
      action: "help",
      text: "导出受阻",
      assist: {
        kind: "choice",
        options: [
          { label: "协助处理", value: "assist" },
          { label: "接受当前结果交付", value: "partial_delivery", partialDelivery: true },
        ],
      },
    });
    employee.busy.delete(id);
    await employee.control({ action: "answer", id, text: "partial_delivery" });
    await running(employee, id);
    await employee.execute(id, {
      action: "progress",
      text: "额外取消第3步",
      plan: [plan[0], { ...plan[1], status: "completed" }, { ...plan[2], status: "cancelled" }, { ...plan[3], status: "cancelled" }],
    });
    const extraBlocked = await employee.execute(id, { ...delivery, outlineReview: unmet(plan[2], plan[3]) });
    assert.equal(extraBlocked.value.status, "approval", "unshown extra unmet step must still require approval");
    assert.match((await employee.state()).tasks[0].approval, /开发和合并/);

    // 3. multiSelect option never gets partialDelivery flag
    employee.busy.delete(id);
    await employee.control({ action: "approve", id, approved: false });
    await running(employee, id);
    await employee.execute(id, {
      action: "help",
      text: "多选测试",
      assist: {
        kind: "choice",
        multiSelect: true,
        options: [{ label: "接受当前结果交付", value: "partial_delivery", partialDelivery: true }],
      },
    });
    assert.equal((await employee.state()).tasks[0].waitingAssist?.options?.[0]?.partialDelivery, undefined);
  } finally { employee.close(); await store.close(); }
});

test("outline_unmet 后无新实质执行时，标 cancelled 并把原 unmet 改口为 not_applicable 不能绕过部分交付确认", async () => {
  const { store, employee, id } = await fixture();
  try {
    const work = await store.newSession({ cwd: process.cwd(), employeeId: employee.employeeId, taskId: id });
    await employee.update((state) => Object.assign(employee.task(state, id), { status: "running", workSession: work.id }));
    employee.busy.set(id, { computer: false, session: work.id });

    // Record an initial substantive tool call before first task_complete attempt
    await store.append(work.id, { role: "tool", name: "browser_agent", callId: "c1", text: "[BLOCKED] 登录墙" });

    await employee.execute(id, { action: "progress", text: "开始", plan });
    await employee.execute(id, { action: "progress", text: "将未完成项标完成尝试交卷", plan: plan.map((s) => ({ ...s, status: "completed" })) });
    const first = await employee.execute(id, { ...delivery, outlineReview: unmet(plan[3]) });
    assert.equal(first.value.code, "outline_unmet");

    // Without running any new substantive tool, mark step 4 cancelled and try to relabel the same step as not_applicable
    await employee.execute(id, {
      action: "progress",
      text: "取消第4步",
      plan: [...plan.slice(0, 3).map((s) => ({ ...s, status: "completed" })), { ...plan[3], status: "cancelled" }],
    });
    const bypass = await employee.execute(id, {
      ...delivery,
      outlineReview: [{ requirement: plan[3].content, status: "not_applicable", evidence: "改用替代证据，标注未确认" }],
    });
    assert.equal(bypass.value.status, "approval", "relabeling a prior unmet step to not_applicable without new substantive work must still require approval");
    assert.match((await employee.state()).tasks[0].approval, /构建并测试/);
    assert(!(await employee.state()).tasks[0].completion);
  } finally { employee.close(); await store.close(); }
});

test("outline_unmet 后执行了新实质工具获得新证据时，允许重新评估为 not_applicable 自我推进", async () => {
  const { store, employee, id } = await fixture();
  try {
    const work = await store.newSession({ cwd: process.cwd(), employeeId: employee.employeeId, taskId: id });
    await employee.update((state) => Object.assign(employee.task(state, id), { status: "running", workSession: work.id }));
    employee.busy.set(id, { computer: false, session: work.id });

    await store.append(work.id, { role: "tool", name: "browser_agent", callId: "c1", text: "[BLOCKED] 登录页" });
    await employee.execute(id, { action: "progress", text: "开始", plan });
    await employee.execute(id, { action: "progress", text: "尝试交卷", plan: plan.map((s) => ({ ...s, status: "completed" })) });
    const first = await employee.execute(id, { ...delivery, outlineReview: unmet(plan[3]) });
    assert.equal(first.value.code, "outline_unmet");

    // Substantive follow-up work runs and yields new evidence
    await store.append(work.id, { role: "tool", name: "bash", callId: "c2", text: "verified via alternative check" });
    await employee.execute(id, {
      action: "progress",
      text: "取消多余步骤",
      plan: [...plan.slice(0, 3).map((s) => ({ ...s, status: "completed" })), { ...plan[3], status: "cancelled" }],
    });
    const res = await employee.execute(id, {
      ...delivery,
      outlineReview: [{ requirement: plan[3].content, status: "not_applicable", evidence: "新工具实测确认该步不适用" }],
    });
    assert.equal(res.value.status, undefined, "new substantive tool result clears no-progress lock and allows self-propulsion");
    assert.equal((await employee.state()).tasks[0].completion, delivery.text);
  } finally { employee.close(); await store.close(); }
});

test("重复定时任务周期结束重置 plan/baselinePlan/outline/toldUserAt，跨周期新计划不触发旧周期 outlineReview；同周期删改与 mid-cycle task_wait 仍受保护", async () => {
  const { store, employee, runtime, id } = await fixture();
  try {
    const dueAt = Date.now() + 60 * 60_000;
    await employee.update((state) => {
      const t = employee.task(state, id);
      t.schedule = { dueAt, repeat: { kind: "interval", everyMinutes: 60 }, request: "每小时巡检" };
      t.revision = 2; // Simulate an earlier user supplement in Cycle 1
      t.planRevision = 2;
      t.hadRecovery = true;
      t.toldUserAt = Array.from({ length: 12 }, (_, i) => i + 1);
    });

    // Cycle 1: submit 2-step plan and complete via run() -> armSchedule resets per-cycle state
    runtime.run = async (session) => {
      await store.append(session, { role: "user", text: "cycle 1" });
      await employee.execute(id, {
        action: "progress",
        text: "第1轮计划",
        plan: [
          { content: "窗口 12-03 17:17–18:17 巡检", status: "completed" },
          { content: "修复 toLowerCase 缺陷并推送", status: "completed" },
        ],
      });
      await employee.execute(id, { action: "complete", text: "第1轮完成证据", summary: "第1轮完成", deliverableRef: [] });
    };
    await running(employee, id);
    await employee.run(employee.task(await employee.state(), id));

    const afterCycle1 = employee.task(await employee.state(), id);
    assert.equal(afterCycle1.status, "deferred");
    assert.deepEqual(afterCycle1.plan, []);
    assert.equal(afterCycle1.baselinePlan, undefined);
    assert.equal(afterCycle1.outlineReviewRequired, undefined);
    assert.equal(afterCycle1.outlineReferences, undefined);
    assert.equal(afterCycle1.toldUserAt, undefined);
    assert.equal(afterCycle1.hadRecovery, undefined);
    assert.equal(afterCycle1.cycleBaselineRevision, 2);
    assert.ok((afterCycle1.cycleBoundarySeq || 0) >= 1);

    // Cycle 2: simple 1-step recurring cycle can complete directly (planOptional honors cycleBaselineRevision)
    await running(employee, id);
    const directComplete = await employee.execute(id, { action: "complete", text: "第2轮简单交付证据", summary: "第2轮完成", deliverableRef: [] });
    assert.equal(directComplete.value.ok, true);
    employee.busy.delete(id);

    // Cycle 3: brand-new plan with different timestamps must NOT diff against Cycle 1's plan!
    await running(employee, id);
    const cycle3Plan = [
      { content: "窗口 12-07 14:18–14:50 巡检", status: "completed" },
      { content: "修复 insights_cr10 500 缺陷", status: "completed" },
    ];
    const p3 = await employee.execute(id, { action: "progress", text: "第3轮计划完成", plan: cycle3Plan });
    assert.equal(p3.value.outlineReviewRequired, undefined, "new cycle plan must not demand review of previous cycle steps");
    // Dropping a step WITHIN Cycle 3 MUST still trigger outlineReviewRequired for Cycle 3's step only!
    const p3Dropped = await employee.execute(id, {
      action: "progress",
      text: "删掉第2步",
      plan: [{ content: "窗口 12-07 14:18–14:50 巡检", status: "completed" }],
    });
    assert.equal(p3Dropped.value.outlineReviewRequired, true);
    assert.deepEqual(p3Dropped.value.changedSteps, ["修复 insights_cr10 500 缺陷"]);
    // Mid-cycle task_wait must preserve current cycle's plan & baselinePlan
    const wait = { action: "defer", text: "等外部构建 #42" };
    assert.equal((await employee.execute(id, wait)).value.code, "recurring_wait_no_external_work");
    const work = afterCycle1.workSession!;
    await store.append(work, { role: "assistant", calls: [{ id: "build", name: "mcp", arguments: {op: "call", server: "ci", tool: "submit"} }] });
    await store.append(work, { role: "tool", name: "mcp", callId: "build", text: "build #42 accepted" });
    assert.equal((await employee.execute(id, wait)).value.ok, true);
    employee.busy.delete(id);
    const midWait = employee.task(await employee.state(), id);
    assert.equal(midWait.status, "deferred");
    assert.equal(midWait.plan?.length, 1);
    assert.deepEqual(midWait.baselinePlan, cycle3Plan.map((s) => s.content));

    // Silent Cycle 4 (ends without task_complete -> armSchedule) must also reset plan/baselinePlan
    runtime.run = async (session) => {
      await store.append(session, { role: "assistant", model: "p/light", text: "静默轮次，全零命中，游标已推进。" });
    };
    await running(employee, id);
    await employee.run(employee.task(await employee.state(), id));
    const afterSilent = employee.task(await employee.state(), id);
    assert.equal(afterSilent.status, "deferred");
    assert.deepEqual(afterSilent.plan, []);
    assert.equal(afterSilent.baselinePlan, undefined);
    assert.equal(afterSilent.outlineReviewRequired, undefined);
  } finally { employee.close(); await store.close(); }
});

test("outlineReview 参数报错精确指出冲突项、越界范围与缺失字段", async () => {
  const { store, employee, id } = await fixture();
  try {
    await running(employee, id);
    await employee.execute(id, { action: "progress", text: "初始计划", plan: [{ content: "步骤一", status: "pending" }] });
    await employee.execute(id, { action: "progress", text: "改写计划", plan: [{ content: "新步骤一", status: "completed" }] });

    await assert.rejects(
      employee.execute(id, { ...delivery, outlineReview: [{ changedStep: 1, requirement: "步骤一", status: "met", evidence: "ok" }] }),
      /第 1 项.*不能和 requirement 同时填写/,
    );
    await assert.rejects(
      employee.execute(id, { ...delivery, outlineReview: [{ changedStep: 3, status: "met", evidence: "ok" }] }),
      /第 1 项.*changedStep=3 越界.*有效序号（当前范围 1–1）/,
    );
    await assert.rejects(
      employee.execute(id, { ...delivery, outlineReview: [{ status: "met", evidence: "只填了状态和依据" }] }),
      /outlineReview 第 1 项缺少 requirement 或 changedStep/,
    );

    // When no changedSteps exist, using changedStep reports empty range clearly
    await employee.execute(id, { action: "progress", text: "恢复原步骤", plan: [{ content: "步骤一", status: "completed" }] });
    await assert.rejects(
      employee.execute(id, { ...delivery, outlineReview: [{ changedStep: 1, status: "met", evidence: "ok" }] }),
      /无待复核 changedSteps（有效序号范围为空）/,
    );
  } finally { employee.close(); await store.close(); }
});

test("重复定时任务 stepOutputs 超过 50 条时滚动保留最近 50 条而不永久报错", async () => {
  const { store, employee, id } = await fixture();
  try {
    const work = await store.newSession({ cwd: process.cwd(), employeeId: employee.employeeId, taskId: id });
    await employee.update((state) => {
      const t = employee.task(state, id);
      t.status = "running";
      t.workSession = work.id;
      t.schedule = { dueAt: Date.now() + 3600_000, repeat: { kind: "interval", everyMinutes: 60 }, request: "每小时巡检" };
      t.plan = [{ content: "巡检报告", status: "completed" }];
      t.stepOutputs = Array.from({ length: 50 }, (_, i) => ({
        step: 1,
        label: "巡检报告",
        text: `old-${i}`,
        session: work.id,
        ref: i + 1,
        fingerprint: `fp-${i}`,
        at: i + 1,
      }));
    });
    employee.busy.set(id, { computer: false, session: work.id });
    await store.append(work.id, {
      role: "assistant",
      model: "fixture/model",
      calls: [{ id: "sp-51", name: "task_progress", arguments: { message: "第51条步骤产物", stepOutput: { step: 1, text: "fresh-51" } } }],
    });
    const res = await employee.execute(id, {
      action: "progress",
      text: "第51条步骤产物",
      plan: [{ content: "巡检报告", status: "completed" }],
      stepOutput: { step: 1, text: "fresh-51" },
    });
    assert.equal(res.value.ok, true);
    const outputs = employee.task(await employee.state(), id).stepOutputs || [];
    assert.equal(outputs.length, 50);
    assert.equal(outputs.at(-1)?.text, "fresh-51");
  } finally { employee.close(); await store.close(); }
});

test("旧版重复定时任务在升级后首次正常周期唤醒时自动清理历史残留 baselinePlan 并建立周期边界", async () => {
  const { store, employee, runtime, id } = await fixture();
  try {
    const work = await store.newSession({ cwd: process.cwd(), employeeId: employee.employeeId, taskId: id });
    await store.append(work.id, { role: "user", text: "legacy cycle 1" });
    const oldBody = await store.append(work.id, { role: "assistant", model: "fixture/model", text: "旧周期已交付正文。".repeat(60) });
    const dueAt = Date.now() - 1000;
    await employee.update((state) => {
      const t = employee.task(state, id);
      t.status = "deferred";
      t.nextCheckAt = dueAt;
      t.workSession = work.id;
      t.schedule = { dueAt, repeat: { kind: "interval", everyMinutes: 60 }, request: "每小时巡检" };
      // Simulate pre-fix stale fields (no cycleBoundarySeq yet)
      t.plan = [{ content: "2026-12-03 旧步骤", status: "completed" }];
      t.baselinePlan = ["2026-12-03 旧步骤"];
      t.outlineReviewRequired = true;
      t.outlineReferences = ["2026-12-03 旧步骤"];
    });
    let ran = false;
    let finish!: () => void;
    const done = new Promise<void>((resolve) => { finish = resolve; });
    runtime.run = async () => {
      try {
        ran = true;
        const live = employee.task(await employee.state(), id);
        assert.deepEqual(live.plan, []);
        assert.equal(live.baselinePlan, undefined);
        assert.equal(live.outlineReviewRequired, undefined);
        assert.equal(live.cycleBoundarySeq, oldBody.seq);
        const p = await employee.execute(id, {
          action: "progress",
          text: "新周期计划",
          plan: [{ content: "2026-12-07 新步骤", status: "completed" }],
        });
        assert.equal(p.value.outlineReviewRequired, undefined);
        const c = await employee.execute(id, { action: "complete", text: "新周期证据", summary: "新周期完成", deliverableRef: [] });
        assert.equal(c.value.ok, true);
      } finally {
        finish();
      }
    };
    employee.closed = false;
    try {
      const tickRes = await employee.tick(Date.now());
      assert.equal(tickRes.claimed, 1);
      await done;
      await Promise.all([...(((employee as any).inFlightRuns as Set<Promise<void>> | undefined) || [])]);
      assert.equal(ran, true);
    } finally {
      employee.closed = true;
    }
  } finally { employee.close(); await store.close(); }
});

function mockEngineForTools(store: Store, employee: Employee) {
  return {
    store,
    vault: new Vault(store),
    mcpFor: async () => ({}),
    employeeFor: async () => employee,
    handoffs: { commandSide: async () => undefined },
    redactors: new Map(),
    localAgents: { active: () => undefined, list: () => [] },
  } as any;
}

test("全量覆写基线计划立刻告警，getActivePlanSummary 与 compress 折叠回执均保留生效计划", async () => {
  const { store, employee, id } = await fixture();
  try {
    const work = await store.newSession({ cwd: process.cwd(), scene: "lightweight", employeeId: employee.employeeId, taskId: id, asyncCoordinator: true });
    await employee.update((state) => {
      const t = employee.task(state, id);
      t.status = "running";
      t.workSession = work.id;
    });
    employee.busy.set(id, { computer: false, session: work.id });

    await employee.execute(id, {
      action: "progress",
      text: "初始化 3 步基线计划",
      plan: [
        { content: "核对上游仓库与基线分支", status: "completed" },
        { content: "完成核心实现与单测", status: "in_progress" },
        { content: "回归测试并提交交付", status: "pending" },
      ],
    });

    const overwrite = await employee.execute(id, {
      action: "progress",
      text: "误以为未建计划并整份覆盖",
      plan: [
        { content: "重新规划全新步骤甲", status: "in_progress" },
        { content: "重新规划全新步骤乙", status: "pending" },
      ],
    });
    assert.match(String(overwrite.value.next || ""), /覆盖了原任务已登记的全部 3 条基线步骤/);
    assert.equal(employee.task(await employee.state(), id).outlineReviewRequired, true);

    const summary = await employee.getActivePlanSummary(id);
    assert(summary, "getActivePlanSummary should return formatted plan");
    assert(summary.includes("[当前生效任务计划"));
    assert(summary.includes("基线步骤=3"));
    assert(summary.includes("已偏离原基线"));
    assert(summary.includes("1. [in_progress] 重新规划全新步骤甲"));

    // Append atomic tool units (same structure as acp.test.ts) so m00003-m00006 compresses cleanly.
    await store.append(work.id, { role: "user", text: "原始任务说明" });
    for (let n = 0; n < 5; n++) {
      await store.append(work.id, {
        role: "assistant",
        calls: [{ id: `cmp-c${n}`, name: "read", arguments: { path: `file-${n}.ts` } }],
      });
      await store.append(work.id, {
        role: "tool",
        callId: `cmp-c${n}`,
        name: "read",
        text: (`阶段 ${n} 排查输出内容，包含仓库配置与日志详情。\n`).repeat(40),
      });
      await store.append(work.id, { role: "assistant", text: `阶段 ${n} 结论摘要` });
    }
    await store.append(work.id, { role: "user", text: "继续推进剩余步骤" });

    const tools = await Tools.create(
      mockEngineForTools(store, employee),
      work,
      { model: "", provider: {}, contextMode: "acp" },
      new AbortController().signal,
      () => {},
    );
    assert.equal(typeof tools.offersPhaseTools, "boolean");
    assert.equal(tools.offersPhaseTools, true);

    const compressed = await tools.execute(
      {
        id: "cmp-1",
        name: "compress",
        arguments: {
          ranges: [
            {
              startRef: "m00003",
              endRef: "m00006",
              summary: "已合并阶段一与阶段二的仓库配置、依赖核对以及构建日志定位排查记录，保留关键结论以备后续核验。",
            },
          ],
        },
      },
      {} as any,
    );
    assert(!compressed.error, JSON.stringify(compressed.value));
    assert(String(compressed.text || "").includes("[当前生效任务计划"), compressed.text);
    assert(String(compressed.text || "").includes("重新规划全新步骤甲"), compressed.text);
  } finally { employee.close(); await store.close(); }
});

test("运行时高危 Git 门禁拦截未授权操作，按精确指纹审批放行（拒绝搭车/二次复用），驳回时不取消任务并污染相关记忆", async () => {
  const { store, employee, id } = await fixture();
  const scheduled: Array<{ employeeId: string; opts?: any }> = [];
  employee.setMemoryAuditor({
    scheduleEmployeeAudit: (employeeId: string, opts?: any) => { scheduled.push({ employeeId, opts }); },
    auditEmployeeNow: async () => ({ audited: 0, archived: 0, drafted: 0, kept: 0, skipped: 0 }),
    needsAudit: () => false,
  } as unknown as MemoryAuditor);
  try {
    const work = await store.newSession({ cwd: process.cwd(), scene: "coding", employeeId: employee.employeeId, taskId: id });
    const phaseChild = await store.newSession({
      cwd: process.cwd(),
      scene: "coding",
      employeeId: employee.employeeId,
      taskId: id,
      phaseParent: work.id,
      phaseRole: "code_agent",
    });

    const now = Date.now();
    await employee.update((state) => {
      const t = employee.task(state, id);
      t.status = "running";
      t.workSession = work.id;
      t.recalledMemoryIds = ["mem-git-recalled"];
      state.memories = [
        {
          id: "mem-git-recalled",
          claim: "feat/demo 工作分支交付前先对齐 origin/base-two 基线并同步状态",
          kind: "procedure",
          status: "active",
          source: "model",
          origin: "model_task",
          scope: "global",
          scene: "coding",
          tags: ["feat/demo", "origin/base-two"],
          confidence: 0.6,
          usefulness: 0.5,
          strength: 5,
          importance: 2,
          createdAt: now - 1000,
          updatedAt: now - 1000,
          at: now - 1000,
          links: {},
        },
        {
          id: "mem-task-own",
          claim: "本任务记录的临时环境约定",
          kind: "environment",
          status: "active",
          source: "model",
          origin: "model_task",
          scope: "global",
          scene: "coding",
          tags: ["env"],
          confidence: 0.7,
          usefulness: 0.6,
          strength: 5,
          importance: 2,
          createdAt: now - 1000,
          updatedAt: now - 1000,
          at: now - 1000,
          links: {},
          provenance: { taskId: id, byOwner: true },
        },
      ] as unknown as any[];
    });
    employee.busy.set(id, { computer: false, session: work.id });

    const coordTools = await Tools.create(
      mockEngineForTools(store, employee),
      work,
      { model: "", provider: {} },
      new AbortController().signal,
      () => {},
    );
    const phaseTools = await Tools.create(
      mockEngineForTools(store, employee),
      phaseChild,
      { model: "", provider: {} },
      new AbortController().signal,
      () => {},
    );

    // 1. Coordinator blocked on destructive branch rewrite.
    const blocked1 = await coordTools.execute(
      { id: "b1", name: "bash", arguments: { command: "git checkout -B feat/demo origin/base-two" } },
      {} as any,
    );
    assert.equal(blocked1.error, true);
    assert.equal(blocked1.value.code, "git_approval_required");
    assert.equal(blocked1.value.kind, "force_branch_reset");
    assert(typeof blocked1.value.actionId === "string" && blocked1.value.actionId.length > 0);
    assert.match(blocked1.value.next, /task_request_approval/);
    const actionId1 = blocked1.value.actionId as string;
    const fp1 = (blocked1.value.fingerprints as string[])[0];

    // 2. Specialist blocked on force push with [BLOCKED] handoff instruction.
    const blockedPhase = await phaseTools.execute(
      { id: "b2", name: "bash", arguments: { command: "git push --force origin feat/demo" } },
      {} as any,
    );
    assert.equal(blockedPhase.error, true);
    assert.equal(blockedPhase.value.code, "git_approval_required");
    assert.match(blockedPhase.value.next, /\[BLOCKED\]/);
    assert(blockedPhase.value.next.includes(blockedPhase.value.actionId));

    // 3. Request approval bound to actionId1 -> verbatim command header in task.approval.
    const askRes = await employee.execute(id, { action: "ask", text: "需要将 feat/demo 工作分支对齐 origin/base-two 基线", actionId: actionId1 });
    assert.equal(askRes.stop, true);
    employee.busy.delete(id);
    let taskState = employee.task(await employee.state(), id);
    assert.equal(taskState.status, "approval");
    assert.equal(taskState.pendingActionApproval?.actionId, actionId1);
    assert(taskState.approval?.includes("git checkout -B feat/demo origin/base-two"), taskState.approval);
    const revBeforeReject = taskState.revision || 0;

    // 4. Reject pendingActionApproval -> MUST resume (queued), NOT cancel, NOT bump revision, taint + penalize memories.
    await employee.control({ action: "approve", id, approved: false });
    taskState = employee.task(await employee.state(), id);
    assert.equal(taskState.status, "queued");
    assert.equal(taskState.revision || 0, revBeforeReject);
    assert.equal(taskState.pendingActionApproval, undefined);
    assert.match(taskState.answer || "", /拒绝了该高危 Git 操作/);
    const stAfterReject = await employee.state();
    const taskOwnMem = (stAfterReject.memories as unknown as MemoryRecord[]).find((m) => m.id === "mem-task-own")!;
    assert(taskOwnMem.provenance?.tainted?.includes("unapproved_destructive_op"));
    const recalledMem = (stAfterReject.memories as unknown as MemoryRecord[]).find((m) => m.id === "mem-git-recalled")!;
    assert.equal(recalledMem.stats?.rejectionCount, 1);
    assert(scheduled.length > 0, "rejection should schedule memory audit");

    // 5. Re-approve actionId1 -> scoped single-use grant; compound piggyback still blocked without consuming grant!
    await running(employee, id);
    await employee.execute(id, { action: "ask", text: "用户二次确认允许重置 feat/demo", actionId: actionId1 });
    employee.busy.delete(id);
    await employee.control({ action: "approve", id, approved: true });
    taskState = employee.task(await employee.state(), id);
    assert.equal(taskState.status, "queued");
    assert.equal(taskState.pendingActionApproval, undefined);
    assert(taskState.approvedActions?.some((g) => g.fingerprint === fp1 && !g.used));

    // Compound command trying to piggyback an unapproved force-push MUST be blocked and preserve the unused checkout -B grant.
    await running(employee, id);
    const piggyback = await coordTools.execute(
      { id: "b3", name: "bash", arguments: { command: "git checkout -B feat/demo origin/base-two && git push --force origin feat/demo" } },
      {} as any,
    );
    assert.equal(piggyback.error, true);
    assert.equal(piggyback.value.code, "git_approval_required");
    assert.equal(await employee.consumeApprovedActions(id, [fp1]), true, "original approved grant should remain intact and succeed once");
    assert.equal(await employee.consumeApprovedActions(id, [fp1]), false, "grant must be single-use");

    // Stop clears ephemeral action approval state.
    employee.busy.delete(id);
    await employee.control({ action: "stop", id });
    taskState = employee.task(await employee.state(), id);
    assert.equal(taskState.blockedActions, undefined);
    assert.equal(taskState.pendingActionApproval, undefined);
    assert.equal(taskState.approvedActions, undefined);
  } finally { employee.close(); await store.close(); }
});

test("task_complete 宿主 Git 审计拦截 outlineReview 矛盾、分流未审批高危操作到审批卡，并在交付时附带审计徽章", async () => {
  const { store, employee, id } = await fixture();
  try {
    const work = await store.newSession({ cwd: process.cwd(), scene: "coding", employeeId: employee.employeeId, taskId: id });
    await employee.update((state) => {
      const t = employee.task(state, id);
      t.status = "running";
      t.workSession = work.id;
    });
    employee.busy.set(id, { computer: false, session: work.id });

    await employee.execute(id, {
      action: "progress",
      text: "初始化分支基线计划",
      plan: [
        { content: "从指定初始基线切出新功能分支并开发", status: "in_progress" },
        { content: "运行构建与测试验证", status: "pending" },
      ],
    });

    // Simulate an executed unapproved branch_rewrite + force_push recorded in the workSession transcript.
    await store.append(work.id, {
      role: "assistant",
      calls: [
        { id: "git-1", name: "bash", arguments: { command: "git checkout -B feat/demo origin/other-base && git push --force origin feat/demo" } },
      ],
    });
    await store.append(work.id, {
      role: "tool",
      callId: "git-1",
      name: "bash",
      text: JSON.stringify({ exitCode: 0, output: "+ aaa111...bbb222 feat/demo -> feat/demo (forced update)" }),
    });

    // Overwrite plan so outlineReview is required, then try claiming the baseline branch step is "met".
    await employee.execute(id, {
      action: "progress",
      text: "计划收口",
      plan: [{ content: "已完成编码与推送", status: "completed" }],
    });

    const contradicted = await employee.execute(id, {
      action: "complete",
      text: "已完成所有开发并推送分支。",
      summary: "已完成开发。",
      deliverableRef: [],
      outlineReview: [
        { requirement: "从指定初始基线切出新功能分支并开发", status: "met", evidence: "已切出并推送" },
        { requirement: "运行构建与测试验证", status: "met", evidence: "单测通过" },
      ],
    });
    assert.equal(contradicted.value.code, "outline_review_contradiction");
    assert((contradicted.value.unapprovedHighRisk || []).length >= 2);

    // Marking the baseline step not_applicable avoids contradiction, but unapproved high-risk ops still divert to approval!
    const diverted = await employee.execute(id, {
      action: "complete",
      text: "已完成所有开发并推送分支。",
      summary: "已完成开发。",
      deliverableRef: [],
      outlineReview: [
        { requirement: "从指定初始基线切出新功能分支并开发", status: "not_applicable", evidence: "改用已有目标基线" },
        { requirement: "运行构建与测试验证", status: "met", evidence: "单测通过" },
      ],
    });
    assert.equal(diverted.stop, true);
    assert.equal(diverted.value.status, "approval");
    employee.busy.delete(id);
    const awaiting = employee.task(await employee.state(), id);
    assert.equal(awaiting.status, "approval");
    assert(awaiting.approval?.includes("宿主 Git 审计"), awaiting.approval);
    assert(awaiting.partialDelivery, "disclosure card should store partialDelivery key");

    // User accepts disclosure card -> completion now succeeds with host gitAudit + badge + hadApprovedPartial flag.
    await employee.control({ action: "approve", id, approved: true });
    await running(employee, id);
    const completed = await employee.execute(id, {
      action: "complete",
      text: "已完成所有开发并推送分支。",
      summary: "已完成开发。",
      deliverableRef: [],
      outlineReview: [
        { requirement: "从指定初始基线切出新功能分支并开发", status: "not_applicable", evidence: "改用已有目标基线" },
        { requirement: "运行构建与测试验证", status: "met", evidence: "单测通过" },
      ],
    });
    assert.equal(completed.value.status, undefined);
    const doneTask = employee.task(await employee.state(), id);
    assert(doneTask.gitAudit && doneTask.gitAudit.unapprovedHighRisk.length >= 2);
    assert(doneTask.completion?.includes("[宿主 Git 审计]"), doneTask.completion);
    assert.equal(doneTask.hadApprovedPartial, true);
  } finally { employee.close(); await store.close(); }
});

test("群聊非归属用户任务保留记忆工具定义、拒绝记忆调用并跳过交付自动抽取", async () => {
  const { store, employee, id } = await fixture();
  try {
    const work = await store.newSession({ cwd: process.cwd(), scene: "coding", employeeId: employee.employeeId, taskId: id });
    await employee.update((state) => {
      const t = employee.task(state, id);
      t.status = "running";
      t.workSession = work.id;
      t.group = {
        groupId: "grp-1",
        name: "协作群",
        hop: 0,
        requester: { kind: "user", id: "guest-u1", name: "外部成员" },
        byOwner: false,
      };
    });
    employee.busy.set(id, { computer: false, session: work.id });

    const tools = await Tools.create(
      mockEngineForTools(store, employee),
      work,
      { model: "", provider: {} },
      new AbortController().signal,
      () => {},
    );
    const guest = await tools.guestRequest();
    assert.equal(guest?.id, "guest-u1");
    const ctx = await tools.toolContext();
    assert.equal(ctx.kind, "task");
    assert.equal(ctx.member, true);
    const defs = await tools.definitions({} as any);
    assert(["memory_search", "memory_propose", "memory_manage"].every(name => defs.some(d => d.name === name)));

    await assert.rejects(
      employee.execute(id, { action: "memory_propose", claim: "以后统一用 YAML 格式交付", memoryKind: "preference" }),
      /归属用户/,
    );
    await assert.rejects(
      tools.execute({ id: "mem-1", name: "memory_propose", arguments: { claim: "以后统一用 YAML 格式交付", memoryKind: "preference" } }, {} as any),
      /Tool unavailable|非归属用户|归属用户/,
    );

    const completed = await employee.execute(id, {
      action: "complete",
      text: "已核对完成。",
      summary: "交付表格请用 Excel 格式。以后统一走太湖 SSO 登录。",
      deliverableRef: [],
    });
    assert.equal(completed.value.status, undefined);
    const st = await employee.state();
    assert.deepEqual(employee.task(st, id).memorySuggestions ?? [], []);
    assert.equal(st.memories.length, 0);
  } finally { employee.close(); await store.close(); }
});

test("记忆写入强制可信 origin/byUser、原则变更与手动审计触发 MemoryAuditor、employee_status 透出自动清理计数", async () => {
  const { store, employee } = await fixture();
  const scheduled: Array<{ employeeId: string; opts?: any }> = [];
  const auditedNow: Array<{ employeeId: string; opts?: any }> = [];
  employee.setMemoryAuditor({
    scheduleEmployeeAudit: (employeeId: string, opts?: any) => { scheduled.push({ employeeId, opts }); },
    auditEmployeeNow: async (employeeId: string, opts?: any) => {
      auditedNow.push({ employeeId, opts });
      return { audited: 2, archived: 1, drafted: 0, kept: 1, skipped: 0 };
    },
    needsAudit: () => false,
  } as unknown as MemoryAuditor);
  try {
    assert.equal(employee.isDeletingOrResetting(), false);
    // Spoofed source="user" & pinned=true from model_chat MUST be stripped!
    const proposed = await employee.execute(
      "",
      { action: "memory_propose", claim: "项目统一使用绝对路径排查日志", memoryKind: "procedure", source: "user", pinned: true },
      undefined,
      undefined,
      [],
      undefined,
      { origin: "model_chat", sessionId: "chat-1", actorId: "owner-1" },
    );
    assert(proposed.value.id);
    const saved = (await employee.state()).memories.find((m: any) => m.id === proposed.value.id) as unknown as MemoryRecord;
    assert.equal(saved.source, "model");
    assert.equal(saved.provenance?.sessionId, "chat-1");
    assert.equal(saved.provenance?.actorId, "owner-1");
    assert(!saved.pinned);
    assert(scheduled.some((e) => e.employeeId === employee.employeeId));

    // memory_audit rejects non-UI origin, accepts UI origin.
    await assert.rejects(
      employee.execute("", { action: "memory_audit" }, undefined, undefined, [], undefined, { origin: "model_chat" }),
      /owner\/UI only/,
    );
    const auditRes = await employee.execute("", { action: "memory_audit" }, undefined, undefined, [], undefined, { origin: "ui" });
    assert.equal(auditRes.value.archived, 1);
    assert.equal(auditedNow.length, 1);
    assert.equal(auditedNow[0].opts?.force, true);

    // Changing employee instruction triggers principlesChanged audit.
    const prevCount = scheduled.length;
    await employee.control({ action: "settings", instruction: "所有高危操作必须先审批" });
    assert.equal(scheduled.length, prevCount + 1);
    assert.equal(scheduled.at(-1)?.opts?.principlesChanged, true);
    assert.equal(scheduled.at(-1)?.opts?.force, true);

    // Archived auto-cleaned memories are counted in employee_status (list).
    await employee.update((s) => {
      const m = (s.memories as unknown as MemoryRecord[]).find((x) => x.id === saved.id)!;
      m.status = "archived";
      m.audit = { verdict: "archived", autoCleaned: true, reason: "test", auditedAt: Date.now() };
    });
    const status = await employee.execute("", { action: "list" });
    assert.equal(status.value.memoryAutoCleanedCount, 1);
  } finally { employee.close(); await store.close(); }
});

test("run() 终态生命周期：宿主交付不自动语义佐证记忆，异常恢复和无关失败不影响旁观记忆", async () => {
  const { store, employee, runtime, id: seedId } = await fixture(true);
  const scheduled: string[] = [];
  employee.setMemoryAuditor({
    scheduleEmployeeAudit: (employeeId: string) => { scheduled.push(employeeId); },
    auditEmployeeNow: async () => ({ audited: 0, archived: 0, drafted: 0, kept: 0, skipped: 0 }),
    needsAudit: () => false,
  } as unknown as MemoryAuditor);
  try {
    const now = Date.now();
    await employee.update((s) => {
      employee.task(s, seedId).status = "done";
      s.memories = [
        {
          id: "mem-recalled-1",
          claim: "测试环境网关地址是 gw.internal.test，核验时读取配置即可",
          kind: "environment",
          status: "active",
          source: "model",
          origin: "model_task",
          scope: "global",
          scene: "any",
          tags: ["网关", "测试环境"],
          provenance: { validatedAt: now - 500 },
          confidence: 0.7,
          usefulness: 0.55,
          strength: 5,
          importance: 2,
          createdAt: now - 1000,
          updatedAt: now - 1000,
          at: now - 1000,
          links: {},
        },
      ] as unknown as any[];
    });

    // Helper to execute a single task through employee.tick() -> employee.run().
    const runTask = async (_taskId: string, fn: () => Promise<void>) => {
      let doneResolve!: () => void;
      const donePromise = new Promise<void>((r) => { doneResolve = r; });
      runtime.run = async () => {
        try {
          await fn();
        } finally {
          doneResolve();
        }
      };
      employee.closed = false;
      try {
        await employee.tick(Date.now());
        await donePromise;
        await Promise.all([...(((employee as any).inFlightRuns as Set<Promise<void>> | undefined) || [])]);
      } finally {
        employee.closed = true;
      }
    };

    const passive = await employee.execute("", { action: "add", kind: "todo", text: "核验测试环境网关地址 gw.internal.test 配置" });
    await runTask(passive.value.id, async () => {
      await employee.execute(passive.value.id, { action: "complete", text: "核验通过", summary: "配置正常", deliverableRef: [] });
    });
    const afterPassive = await employee.state();
    assert.equal(employee.task(afterPassive, passive.value.id).status,"done");
    assert.equal(employee.task(afterPassive, passive.value.id).deliveryReviewStatus,"host_checked");
    assert(employee.task(afterPassive, passive.value.id).recalledMemoryIds.includes("mem-recalled-1"));
    assert.equal(afterPassive.memories.find(m => m.id === "mem-recalled-1")!.stats, undefined);

    // Explicit helpful feedback is not an independent semantic confirmation.
    const clean = await employee.execute("", { action: "add", kind: "todo", text: "核验测试环境网关地址 gw.internal.test 配置" });
    const cleanId = clean.value.id as string;
    await runTask(cleanId, async () => {
      await employee.execute(cleanId, { action: "memory_resolve", resolveAction: "feedback", signal: "helpful", id: "mem-recalled-1" });
      await employee.execute(cleanId, { action: "complete", text: "核验通过", summary: "配置正常", deliverableRef: [] });
    });
    const afterClean=await employee.state();
    assert.equal(employee.task(afterClean,cleanId).status,"done");
    assert.equal(employee.task(afterClean,cleanId).deliveryReviewStatus,"host_checked");
    let mem = afterClean.memories.find((m: any) => m.id === "mem-recalled-1") as unknown as MemoryRecord;
    assert(!mem.stats?.corroboratedTaskIds?.includes(cleanId), JSON.stringify(mem.stats));
    assert.equal(mem.stats?.recalledCount ?? 0, 0);

    // 2. Recovery task done -> MUST NOT corroborate recalled memory.
    const rec = await employee.execute("", { action: "add", kind: "todo", text: "再次核验测试环境网关地址 gw.internal.test" });
    const recId = rec.value.id as string;
    await employee.update((s) => { employee.task(s, recId).hadRecovery = true; });
    await runTask(recId, async () => {
      await employee.execute(recId, { action: "memory_resolve", resolveAction: "feedback", signal: "helpful", id: "mem-recalled-1" });
      await employee.execute(recId, {
        action: "progress",
        text: "核验完成",
        plan: [{ content: "核验测试环境网关地址 gw.internal.test", status: "completed" }],
      });
      await employee.execute(recId, { action: "complete", text: "恢复后完成", summary: "恢复完成", deliverableRef: [] });
    });
    const recState = await employee.state();
    assert.equal(employee.task(recState, recId).status, "done");
    mem = recState.memories.find((m: any) => m.id === "mem-recalled-1") as unknown as MemoryRecord;
    assert(!mem.stats?.corroboratedTaskIds?.includes(recId), "recovered task must not corroborate");

    // 3. An unrelated failure still taints this task’s own writes.
    const fail = await employee.execute("", { action: "add", kind: "todo", text: "排查测试环境网关地址 gw.internal.test 逻辑故障" });
    const failId = fail.value.id as string;
    await employee.update((s) => {
      const t = employee.task(s, failId);
      t.recovery = { attempts: 3, lastAt: Date.now() };
      (s.memories as any[]).push({
        id: "mem-from-fail",
        claim: "网关校验跳过证书检查",
        kind: "environment",
        status: "active",
        source: "model",
        origin: "model_task",
        scope: "global",
        scene: "any",
        tags: ["网关"],
        confidence: 0.7,
        usefulness: 0.5,
        strength: 5,
        importance: 2,
        createdAt: now,
        updatedAt: now,
        at: now,
        links: {},
        provenance: { taskId: failId, byOwner: true },
      });
    });
    await runTask(failId, async () => {
      throw new Error("assertion failed: schema mismatch in build output");
    });
    const finalState = await employee.state();
    assert.equal(employee.task(finalState, failId).status, "waiting");
    const penalized = (finalState.memories as unknown as MemoryRecord[]).find((m) => m.id === "mem-recalled-1")!;
    assert.equal(penalized.stats?.failureCount ?? 0, 0);
    const tainted = (finalState.memories as unknown as MemoryRecord[]).find((m) => m.id === "mem-from-fail")!;
    assert(tainted.provenance?.tainted?.includes("task_failed"));
    assert(scheduled.includes(employee.employeeId));
  } finally { employee.close(); await store.close(); }
});

test("Git 指纹一致性：宿主平台 Windows 路径与复合命令前段 -C 在运行时门禁与 task_complete 审计中完全对齐", async () => {
  const { store, employee, id } = await fixture();
  try {
    const hostCwd = process.cwd();
    const otherRepo = process.platform === "win32" ? "C:\\Users\\Dev\\OtherRepo" : "/tmp/other-repo";
    const work = await store.newSession({ cwd: hostCwd, scene: "coding", employeeId: employee.employeeId, taskId: id });
    await employee.update((state) => {
      const t = employee.task(state, id);
      t.status = "running";
      t.cwd = hostCwd;
      t.workSession = work.id;
    });
    employee.busy.set(id, { computer: false, session: work.id });

    const tools = await Tools.create(
      mockEngineForTools(store, employee),
      work,
      { model: "", provider: {} },
      new AbortController().signal,
      () => {},
    );

    // 1. Compound command where segment 1 has `git -C <otherRepo> status` and segment 2 runs `git push -f` in session cwd.
    //    `tools.ts` MUST NOT leak segment-1 `-C` dir into segment 2's fingerprint.
    const compoundCmd = `git -C "${otherRepo}" status && git push --force origin feat/parity`;
    const blocked1 = await tools.execute(
      { id: "p-block-1", name: "bash", arguments: { command: compoundCmd } },
      {} as any,
    );
    assert.equal(blocked1.error, true);
    assert.equal(blocked1.value.code, "git_approval_required");
    const fpCompound = (blocked1.value.fingerprints as string[])[0];
    assert(!fpCompound.toLowerCase().includes("otherrepo"), `segment-1 -C dir must not leak into segment-2 fingerprint: ${fpCompound}`);

    // 2. Explicit `-C` path on host platform (exercises Windows path normalization parity on Win32 without localAgent).
    const explicitCmd = `git -C "${otherRepo}" checkout -B feat/parity origin/base-x`;
    const blocked2 = await tools.execute(
      { id: "p-block-2", name: "bash", arguments: { command: explicitCmd } },
      {} as any,
    );
    assert.equal(blocked2.error, true);
    assert.equal(blocked2.value.code, "git_approval_required");
    const actionId1 = blocked1.value.actionId as string;
    const actionId2 = blocked2.value.actionId as string;

    // Approve both actions through the real ask -> approve flow.
    await employee.execute(id, { action: "ask", text: "批准强推 feat/parity", actionId: actionId1 });
    employee.busy.delete(id);
    await employee.control({ action: "approve", id, approved: true });
    await running(employee, id);
    await employee.execute(id, { action: "ask", text: "批准在目标仓重置 feat/parity", actionId: actionId2 });
    employee.busy.delete(id);
    await employee.control({ action: "approve", id, approved: true });
    await running(employee, id);

    // Record both commands as executed in the workSession transcript.
    await store.append(work.id, {
      role: "assistant",
      calls: [
        { id: "exec-1", name: "bash", arguments: { command: compoundCmd } },
        { id: "exec-2", name: "bash", arguments: { command: explicitCmd } },
      ],
    });
    await store.append(work.id, {
      role: "tool",
      callId: "exec-1",
      name: "bash",
      text: JSON.stringify({ exitCode: 0, output: "+ aaa111...bbb222 feat/parity -> feat/parity (forced update)" }),
    });
    await store.append(work.id, {
      role: "tool",
      callId: "exec-2",
      name: "bash",
      text: JSON.stringify({ exitCode: 0, output: "Switched to and reset branch 'feat/parity'" }),
    });

    // task_complete MUST recognize BOTH ops as approved (zero unapprovedHighRisk, NO false diversion to approval!).
    const done = await employee.execute(id, {
      action: "complete",
      text: "已完成两项已审批操作并验证。",
      summary: "已交付 feat/parity。",
      deliverableRef: [],
    });
    assert.equal(done.value.status, undefined, `approved ops must not be diverted: ${JSON.stringify(done.value)}`);
    const finished = employee.task(await employee.state(), id);
    assert.equal(finished.gitAudit?.unapprovedHighRisk.length, 0, JSON.stringify(finished.gitAudit));
    assert.equal(finished.gitAudit?.approvedHighRisk.length, 2, JSON.stringify(finished.gitAudit));
    assert(finished.completion?.includes("[宿主 Git 审计]"), finished.completion);
    assert(finished.completion?.includes("已审批"), finished.completion);
  } finally { employee.close(); await store.close(); }
});
