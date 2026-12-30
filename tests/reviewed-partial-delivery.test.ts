import { advancedSince, LEGACY_ACCEPT, REVIEW_EXISTING } from "../server/core/task-turn-recovery";
import { resolveDeliverable } from "../server/core/employee";
import { codingAdviserScope } from "../server/core/coding-adviser-gate";
import { Tools } from "../server/core/tools";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Catalog } from "../server/core/catalog";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Engine } from "../server/core/engine";
import { REVIEW_MEMORY_KIND, Store } from "../server/core/store";
import { Subscriptions } from "../server/core/subscriptions";
import { HostDeliveryGate } from "../server/core/host-delivery-gate";
import { completionSummary, employeeTools, checkArgs, toInternal } from "../server/core/public-tools";
import { PARTIAL_OFFER_KIND, UNVERIFIED_DRAFT_KIND, type ReviewedPartial, type UnverifiedDraftOffer } from "../server/core/partial-delivery";
import { loadRevisionBase,readDeliveryVersion,restoreRevisionMaterial } from "../server/core/delivery-versions";
import { Redactor } from "../server/core/util";

const retained = "第一份样本中有 7 个可用项目。";
const omit = "核实第二份样本数量";
const caveat = "第二份样本未验证。";
const actor = {source:"ui_control" as const,actorId:"owner"};
const context = "独立核对两份样本；第一份以原始记录为准。";
async function fixture(partial = true, asyncCoordinator = true) {
  const dir = await mkdtemp(join(tmpdir(),"vega-partial-review-"));
  const store = await Store.open(join(dir,"test.sqlite"));
  await store.put("models.dev",{at:Date.now(),data:{}});
  const engine = await Engine.create(store,new Catalog(store,new Subscriptions(store,"")),new Chrome(store,new ChromeBridge(),""));
  engine.employee.closed = true;
  await store.put("config",{model:"p/t",scenes:{lightweight:["p/t"],coding:["p/t"],computer:["p/t"]},
    provider:{p:{api:"openai-completions",baseURL:"https://unused.test",models:{t:{limit:{context:128000,output:8192}}}}}});
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)","owner","owner","unused","admin",0,Date.now(),0);
  const employeeId=(await engine.employee.create({name:"审核版"}, "owner")).id;
  const emp=await engine.employee.for(employeeId);
  const chat=await emp.chat("owner");
  const id=(await emp.execute("",{action:"add",kind:"todo",text:context})).value.id;
  const session=await store.newSession({taskId:id,employeeId,ownerId:"owner",asyncCoordinator});
  await emp.update(s=>{
    const task=emp.task(s,id); task.status="running"; task.workSession=session.id;
    if(partial) {
      task.plan=[{content:"检查第一份样本",status:"completed"},{content:omit,status:"cancelled"}];
      task.planRevision=task.revision || 0;
    }
  });
  emp.busy.set(id,{session:session.id,computer:false});
  const row=await store.append(session.id,{role:"tool",name:"read",text:retained});
  const ref=(await store.append(session.id,{role:"assistant",model:"p/t",text:retained+"\n\n"+caveat})).seq!;
  const submit = (review?: HostDeliveryGate, files: {name:string;data:Buffer}[] = [], summary = retained, overrides: Record<string,unknown> = {}) => emp.execute(id,{
    action:"complete", text:"原始回执 main#"+row.seq, summary, deliverableRef:[ref], caveats:[caveat],
    ...(partial && {outlineReview:[{requirement:omit,status:"unmet",evidence:"未取得访问权限，限制已披露"}]}),
    ...overrides,
  },undefined,undefined,files,undefined,{hostDeliveryGate:review ?? allow});
  const allow=new HostDeliveryGate(store,session,new AbortController().signal,new Redactor());
  const asks:string[]=[];
  engine.providers.chat=async (...args)=>{asks.push(String(args[10]));throw Error("unexpected model in host-only fixture");};
  const task=async()=> (await emp.findTask(id))!;
  const control=(a:any,who=actor)=>emp.control({id,...a},undefined,true,undefined,who);
  const cleanup=async()=>{emp.busy.delete(id);await engine.close(); await store.close();await rm(dir,{recursive:true,force:true});};
  return {store,engine,emp,task,control,cleanup,session,id,employeeId,chat,asks,submit,allow,ref};
}

const proseDecision = "已核对两个页面。\n\n## 需要你定的一件事\n\n共享组件的缺陷要不要一起修？两种做法：\n\n" +
  "1. **保持现状**：仅记录限制。\n2. **修改组件**：调整 `Picker` 的判断，会影响其他页面。\n\n不说的话按 1 交付。";


test("partial confirmation freezes, accepts exactly once, preserves body plus attachment, and never invokes a provider on click", async t=>{
  const f=await fixture(); t.after(f.cleanup);
  const summary = completionSummary({ summary: retained, nextAction: "第二份样本可用后再补充核查。" })!;
  const proposal=await f.submit(f.allow,[{name:"retained.txt",data:Buffer.from(retained)}],summary);
  assert.equal(proposal.value.status,"approval");
  const pending=await f.task(), version=pending.partialOfferVersion;
  assert(version);
  const saved=(await f.store.object<ReviewedPartial>(PARTIAL_OFFER_KIND,pending.id))!;
  assert.equal(saved.version,version);
  assert.equal(saved.summary, summary);
  const details=await f.emp.taskDetail(f.id);
  assert.equal(details?.partialReport.version,version);
  assert.deepEqual(details?.partialReport.caveats,[caveat,"未完成："+omit]);
  assert.match(details?.partialReport.text,/7 个/);
  f.emp.busy.delete(f.id); // The worker ended before the user saw the attention card.
  await assert.rejects(f.control({action:"approve",approved:true}),/指定的.*版本/);
  await assert.rejects(f.control({action:"accept_partial",text:version+"bad"}),/过期/);
  await assert.rejects(f.control({action:"accept_partial",text:version},{...actor,actorId:"not-owner"}),/发起人/);
  await assert.rejects(f.control({action:"accept_partial",text:version},{source:"model_chat",actorId:"owner"} as any),/发起人/);
  f.emp.busy.delete(f.id); // A fresh control after the worker ended: only the durable snapshot remains.
  assert.equal((await f.control({action:"accept_partial",text:version})).status,"done");
  assert.equal((await f.control({action:"accept_partial",text:version})).duplicate,true);
  const done=await f.task();
  assert.equal(done.deliveryQuality,"partial");assert.equal(done.summary,summary);
  assert.match(done.deliverable,/7 个/);assert.deepEqual(done.caveats,[caveat,"未完成："+omit]);
  assert.equal(done.deliverableFiles[0].name,"retained.txt");
  const final=(await f.store.messages(f.chat.id)).filter(m=>m.deliveryQuality==="partial");
  assert.equal(done.deliveryVersions?.length, 1);
  assert.equal(done.deliveryVersions?.[0].status, "host_partial");
  assert.equal(done.deliveryVersions?.[0].hostAcceptance?.semantic,"not_performed");
  assert.equal(final[0].deliveryVersion?.id, pending.deliveryVersions?.[0].id);
  assert.notEqual(final[0].deliveryVersion?.id, version);
  assert.equal(final.length,1);assert.equal(final[0].files?.[0].name,"retained.txt");
  assert(final[0].text?.includes(summary));
  assert.equal(await f.store.object(PARTIAL_OFFER_KIND,f.id),undefined);
});

for (const change of ["proof","execution","body","group-route"] as const) test("reject a stale or misrouted partial version: "+change,async t=>{
  const f=await fixture();t.after(f.cleanup);
  await f.submit(f.allow);
  const version=(await f.task()).partialOfferVersion;
  assert(version);
  if(change==="proof") await f.store.append(f.session.id,{role:"tool",name:"read",text:"起初的 7 项后来已变更"});
  if(change==="body") await f.store.clearSessionHistory(f.session.id);
  if(change==="execution") await f.emp.update(s=>{f.emp.task(s,f.id).execution={localAgent:true,clientId:"different"} as any;});
  if(change==="group-route") await f.emp.update(s=>{f.emp.task(s,f.id).group={groupId:"other",requester:{kind:"user",id:"owner",name:"Owner"},byOwner:true,hop:0,name:"other"};});
  await assert.rejects(f.control({action:"accept_partial",text:version}),/过期|原群聊/);
  assert.equal((await f.task()).status,"approval");
});

test("new scheduler rejects task_complete that bypasses the required host gate",async t=>{
  const f=await fixture(true,true);t.after(f.cleanup);
  await assert.rejects(f.emp.execute(f.id,{action:"complete",text:"unverified",summary:"fake",deliverableRef:[f.ref]}),/宿主门禁/);
  assert.equal((await f.task()).status,"running");
  assert.equal((await f.task()).partialOfferVersion,undefined);
});
test("answering a clarification preserves early constraints and the entire answer but not host retry reminders", async t => {
  const f = await fixture(false);
  t.after(f.cleanup);
  const { addReviewReminder } = await import("../server/core/delivery-review");
  const earlier = "\n用户补充：仅限只读，不得发布";
  const response = "补充内容".repeat(2100) + "末尾约束仍须保留";
  await f.emp.update(s => {
    const task = f.emp.task(s, f.id);
    task.status = "waiting";
    task.waiting = "需要哪些条件？";
    task.answer = earlier;
    addReviewReminder(task, "宿主重试提示");
  });
  f.emp.busy.delete(f.id);
  await f.control({ action: "answer", text: response });
  const answer = (await f.task()).answer!;
  assert(answer.startsWith(earlier));
  assert(answer.endsWith(response));
  assert(!answer.includes("宿主重试提示"));
});


test("a delivered clarification list prompts for answers without treating examples or credentials as questions", async () => {
  const { deliveryNotice } = await import("../server/core/employee");
  const report = "## 待澄清清单（按重要程度排序）\n**A（必须拍板）选哪种布局？** 依据见图。\nB（范围确认）移动端也做吗？\n" +
    "C（范围确认）密码是什么？\n\n## 附录\nD. 其他示例？";
  const message = deliveryNotice({ summary: "已核对当前界面。", deliverable: report }).text;
  assert.match(message, /有 2 项待你确认/);
  assert.match(message, /选哪种布局？/);
  assert.match(message, /移动端也做吗？/);
  assert.doesNotMatch(message, /密码|其他示例|依据见图/);
  assert.doesNotMatch(deliveryNotice({ summary: "示例。", deliverable: "~~~\n"+report+"\n~~~" }).text, /项待你确认/);
});


test("a plain decision at turn end pauses before recovery, notifies once and resumes with the selected scope", async t => {
  const f = await fixture(false);
  t.after(f.cleanup);
  f.emp.runtime.run = async session => {
    await f.store.append(session, { role: "assistant", model: "p/t", text: "检查结果。".repeat(70) + "\n" + proseDecision });
  };
  await f.emp.run(await f.task());
  const held = await f.task();
  assert.equal(held.status, "waiting", held.result);
  assert.equal(held.waiting, "共享组件的缺陷要不要一起修？");
  assert(!held.recovery && !held.completion && !held.unverifiedDraftVersion);
  assert.equal(held.waitingAssist?.kind, "choice");
  assert.deepEqual(held.waitingAssist?.options, [
    { label: "1. 保持现状", description: "仅记录限制。" },
    { label: "2. 修改组件", description: "调整 Picker 的判断，会影响其他页面。" },
  ]);
  const chat = await f.store.messages(f.chat.id);
  const notices = chat.filter(m => m.role === "assistant" && m.decisionSeq === held.attentionSeq);
  assert.equal(notices.length, 1);
  assert(!chat.some(m => m.deliveryVersion), "a real decision should ask the question without publishing the waiting draft");
  assert(held.reviewHold?.versionId, "the exact draft remains attached to the held task");
  assert.match(notices[0].text!, /要不要一起修/);
  assert.match(notices[0].text!, /修改组件.*影响其他页面/);
  assert.equal(notices[0].decisionSeq, held.attentionSeq);
  assert(held.attentionSeq);
  assert.doesNotMatch(notices[0].text!, /不说的话|重试复核|继续补证/);
  const { assistChoicePayload } = await import("../shared/task-assist");
  const assistChoice = assistChoicePayload(held, { selectedOptions: [1] });
  await f.control({ action: "answer", text: "2", assistChoice });
  const resumed = await f.task();
  assert.equal(resumed.status, "queued");
  assert.match(resumed.answer!, /会影响其他页面。\n.*答：2. 修改组件/);
  assert(!resumed.reviewHold && !resumed.approvedPartial && !resumed.deliverable && !resumed.completion);
});


test("a decision sent directly for review is held before the judge, with no duplicate prompt on stale resubmission", async t => {
  const f = await fixture(false);
  t.after(f.cleanup);
  const row = await f.store.append(f.session.id, { role: "assistant", model: "p/t", text: proseDecision });
  const submit = () => f.emp.execute(f.id, { action: "complete", text: "核对过页面", deliverableRef: [row.seq] },
    undefined, undefined, [], undefined, { hostDeliveryGate: f.allow });
  assert.equal((await submit()).value.code, "delivery_decision_required");
  assert.equal((await f.task()).waitingAssist?.kind, "choice");
  f.emp.busy.delete(f.id);
  await f.control({ action: "answer", text: "只修第一个页面" });
  await f.emp.update(s => { f.emp.task(s, f.id).status = "running"; });
  f.emp.busy.set(f.id, { session: f.session.id, computer: false });
  assert.equal((await submit()).value.code, "delivery_decision_answered");
  assert.equal(f.asks.length, 0);
  assert.equal((await f.task()).deliveryVersions?.length, 1);
});


test("ordinary comparisons, examples, credentials and partial approvals never become inferred choices", async () => {
  const { deliveryChoice } = await import("../server/core/delivery-questions");
  const short = deliveryChoice("**请你拍板**\n需要调整吗？ 有两个方案：\n方案 A：是\n方案 B：否");
  assert.deepEqual(short?.assist.options?.map(o => o.label), ["A. 是", "B. 否"]);
  for (const report of [proseDecision.replace("需要你定的一件事", "可选方案"), "~~~\n" + proseDecision + "\n~~~",
    proseDecision.replace(/^/gm, "> "), proseDecision.replace("保持现状", "提供验证码"),
    proseDecision.replace("修改组件", "接受部分交付"), proseDecision.replace("2. ", "3. ")])
    assert.equal(deliveryChoice(report), undefined);
});


test("disabled delivery review performs local checks, never calls the provider or promotes a memory", async t => {
  const f = await fixture(false); t.after(f.cleanup);

  const freshRef = (await f.store.append(f.session.id,{role:"assistant",model:"p/t",text:retained})).seq!;
  await f.emp.execute(f.id, {action:"memory_propose",claim:"未复核的执行结果不是已验收的记忆",memoryKind:"environment",evidence:retained},
    undefined,undefined,[],undefined,{hostDeliveryGate:f.allow});
  assert(await f.store.object(REVIEW_MEMORY_KIND,f.session.id));
  const res = await f.submit(f.allow,[],retained,{deliverableRef:[freshRef],caveats:undefined});
  assert.equal(res.value.ok,true,JSON.stringify(res.value));
  assert.equal(res.value.deliveryQuality,"full");
  assert.equal(res.value.hostAcceptance?.semantic,"not_performed");
  assert.equal(f.asks.length,0);
  const done = await f.task();
  assert.equal(done.hostAcceptance?.semantic,"not_performed");
  assert.equal((await f.emp.state()).memories.length,0);
  assert(!done.deliveryVersions?.some(v=>v.status==="reviewing"));
  assert.equal(done.deliveryVersions?.at(-1)?.hostAcceptance?.semantic,"not_performed");
});


test("historical reviewer objection requires exact unreviewed partial acceptance", async t => {
  const f = await fixture(); t.after(f.cleanup);
  await f.emp.update(state=>{
    const task=f.emp.task(state,f.id);
    task.deliveryObjection={session:f.session.id,revision:task.revision||0,cycle:task.cycleBoundarySeq||0,missing:[omit]};
  });

  const result = await f.submit(f.allow,[{name:"partial.txt",data:Buffer.from(retained)}]);
  assert.equal(result.value.ok,true,JSON.stringify(result.value));
  assert.equal(result.value.status,"waiting");
  assert.equal(result.value.requiresAcceptance,true);
  assert.notEqual(result.value.partialReviewed,true);
  assert.equal(f.asks.length,0);
  const pending = await f.task(), version=pending.unverifiedDraftVersion!;
  assert.ok(version);
  assert.equal(pending.partialOfferVersion,undefined);
  const draft=(await f.store.object<UnverifiedDraftOffer>(UNVERIFIED_DRAFT_KIND,f.id))!;
  assert(draft.missing?.includes(omit));
  const detail=await f.emp.taskDetail(f.id);
  assert.equal(detail?.partialReport.unverifiedVersion,version);
  assert.match(detail?.partialReport.text,/7 个/);
  assert(detail?.partialReport.caveats.includes("未完成："+omit));
  f.emp.busy.delete(f.id);
  await assert.rejects(f.control({action:"accept_unverified_draft",text:version+"bad"}),/过期/);
  await assert.rejects(f.control({action:"accept_unverified_draft",text:version},{...actor,actorId:"not-owner"}),/发起人/);
  assert.equal((await f.control({action:"accept_unverified_draft",text:version})).status,"done");
  assert.equal((await f.control({action:"accept_unverified_draft",text:version})).duplicate,true);
  const done=await f.task();
  assert.equal(done.deliveryQuality,"partial");
  assert.equal(done.hostAcceptance?.semantic,"not_performed");
  assert.equal(done.deliveryVersions?.at(-1)?.hostAcceptance?.semantic,"not_performed");
  assert.equal(done.deliverableFiles?.[0]?.name,"partial.txt");
  assert.equal(f.asks.length,0);
  const messages=(await f.store.messages(f.chat.id)).filter(m=>m.deliveryQuality==="partial");
  assert.equal(messages.length,1);
  assert.equal(messages[0].deliveryVersion?.hostAcceptance?.semantic,"not_performed");
});


test("historical objection acceptance is fenced after fresh observations", async t => {
  const f=await fixture(); t.after(f.cleanup);
  await f.emp.update(state=>{
    const task=f.emp.task(state,f.id);
    task.deliveryObjection={session:f.session.id,revision:task.revision||0,cycle:task.cycleBoundarySeq||0,missing:[omit]};
  });

  await f.submit(f.allow);
  const version=(await f.task()).unverifiedDraftVersion!;
  assert.ok(version);
  f.emp.busy.delete(f.id);
  await f.store.append(f.session.id,{role:"tool",name:"read",text:"更新观测，原有版本已过期"});
  await assert.rejects(f.control({action:"accept_unverified_draft",text:version}),/过期/);
  assert.equal((await f.task()).status,"waiting");
  assert.equal(f.asks.length,0);
});


test("disabled delivery review does not authorize nonexistent report references or invalid evidence receipts", async t=>{
  const f=await fixture(false); t.after(f.cleanup);

  await assert.rejects(f.submit(f.allow,[],retained,{deliverableRef:[999999]}),/不是正文/);
  assert.equal((await f.task()).deliveryReviewStatus,undefined);
  const bad=await f.submit(f.allow,[],retained,{text:"原始回执 main#999999"});
  assert.equal(bad.value.code,"delivery_evidence_missing",JSON.stringify(bad.value));
  assert(bad.value.missing.some((reason:string)=>reason.includes("main#999999")));
  assert.equal((await f.task()).deliveryReviewStatus,"host_gaps");
  assert.equal((await f.task()).status,"running");
  assert.equal(f.asks.length,0);
});



test("report revision preserves immutable binary and unedited text and fences cross-cycle reads", async t=>{
  const f=await fixture(false);t.after(f.cleanup);
  const bytes=Buffer.from([0,1,2,3,255]),first=await f.submit(undefined,[{name:"sample.bin",data:bytes}]);
  assert.equal(first.value.ok,true);
  let task=await f.task(),baseline=await loadRevisionBase(f.store,f.employeeId,task);
  assert(baseline);assert.match(baseline.body,/7 个/);
  assert.equal(baseline.fileNames[0],"sample.bin");
  const restore=await restoreRevisionMaterial(f.store,baseline,["sample.bin"],false);
  assert.deepEqual(restore.files[0].data,bytes);
  // Same work session, same execution cycle, but a new requirement.
  await f.emp.update(s=>{const t=f.emp.task(s,f.id);t.status="running";t.revision=(t.revision||0)+1;t.plan=[{content:"验证变更",status:"completed"}];t.planRevision=t.revision;});
  const read=await f.emp.execute(f.id,{action:"progress",readReport:{offset:0}},undefined,undefined,[],undefined,{sessionId:f.session.id});
  assert.equal(read.value.base,baseline.id);
  const next=await f.submit(undefined,[],retained,{deliverableRef:undefined,revision:{base:baseline.id,edits:[{old:"7 个",new:"8 个"}]}});
  assert.equal(next.value.ok,true,JSON.stringify(next.value));
  task=await f.task();const edited=await loadRevisionBase(f.store,f.employeeId,task);
  assert(edited);assert.match(edited.body,/8 个/);assert.match(edited.body,/第二份样本未验证/);
  assert.deepEqual((await restoreRevisionMaterial(f.store,edited,["sample.bin"],false)).files[0].data,bytes);
  const historical=await readDeliveryVersion(f.store,f.employeeId,task,baseline.id);
  assert(historical&&"text" in historical);assert.match(historical.text,/7 个/);
  await f.emp.update(s=>{const t=f.emp.task(s,f.id);t.cycleBoundarySeq=(t.cycleBoundarySeq||0)+100;});
  assert.equal(await loadRevisionBase(f.store,f.employeeId,await f.task()),undefined);
});


test("review and publication use the entire revised report, not merely the changed sentence; loss and stale base are fenced",async t=>{
  const f=await fixture(false);t.after(f.cleanup);
  const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WlKc9sAAAAASUVORK5CYII=","base64");
  const imagePath=await f.store.files.write(f.session,"revision.png",png),image=f.store.files.url(imagePath);
  const original=retained+"\n\n## 保留章节\n第一份样本已经查看实际原始记录，以下保留现场图片以供用户核对完整报告。\n\n![]("+image+")";
  const row=await f.store.append(f.session.id,{role:"assistant",model:"p/t",text:original});
  assert.equal((await f.submit(undefined,[{name:"record.bin",data:Buffer.from([1,2,3])}],retained,{deliverableRef:[row.seq]})).value.ok,true);
  await f.emp.update(s=>{const t=f.emp.task(s,f.id);t.status="running";t.revision=(t.revision||0)+1;t.plan=[{content:"验证修订",status:"completed"}];t.planRevision=t.revision;});
  const baseline=await loadRevisionBase(f.store,f.employeeId,await f.task());assert(baseline);
  const short=await f.store.append(f.session.id,{role:"assistant",model:"p/t",text:"简要结论"});
  await assert.rejects(f.submit(f.allow,[],"简要结论",{deliverableRef:[short.seq]}),/少了 1 处图片引用/);
  assert.equal(f.asks.length,0,"guard must not call independent reviewer yet");
  const receipt=await f.store.append(f.session.id,{role:"tool",name:"read",text:"更新核对：第一份样本现有8个项目。"});
  const applied=await f.submit(f.allow,[],"第一份样本中有 8 个可用项目。",{text:"更新核对，原始回执 main#"+receipt.seq,deliverableRef:undefined,revision:{base:baseline.id,edits:[{old:"7 个",new:"8 个"}]}});
  assert.equal(applied.value.ok,true,JSON.stringify(applied.value));assert.equal(f.asks.length,0);
  const done=await f.task(),head=await loadRevisionBase(f.store,f.employeeId,done);assert(head);assert.equal(done.deliverable,head.body);assert.match(head.body,/8 个/);assert(head.body.includes(image));
  assert.deepEqual((await restoreRevisionMaterial(f.store,head,["record.bin"],false)).files[0].data,Buffer.from([1,2,3]));
  await f.emp.update(s=>{f.emp.task(s,f.id).status="running";});
  await assert.rejects(f.submit(undefined,[],"另修",{deliverableRef:undefined,revision:{base:baseline.id,edits:[{old:"7 个",new:"9 个"}]}}),/基线已变化/);
});


test("review-off revision preserves assets with an answer-first next action", async t => {
  const f = await fixture(false); t.after(f.cleanup);

  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WlKc9sAAAAASUVORK5CYII=", "base64");
  const image = f.store.files.url(await f.store.files.write(f.session, "revision.png", png));
  const original = retained + "\n\n## 保留章节\n原始记录已经核对，可按附件和现场截图复查。\n\n![](" + image + ")";
  const originalRef = (await f.store.append(f.session.id,{role:"assistant",model:"p/t",text:original})).seq!;
  const bytes = Buffer.from([0,1,2,255]);
  const initial = await f.submit(f.allow, [{name:"record.bin",data:bytes}], retained, {deliverableRef:[originalRef],caveats:undefined});
  assert.equal(initial.value.ok, true, JSON.stringify(initial.value));
  assert.equal(initial.value.hostAcceptance?.semantic, "not_performed");
  await f.emp.update(s => { const task=f.emp.task(s,f.id); task.status="running"; task.revision=(task.revision||0)+1; task.plan=[{content:"验证修订",status:"completed"}]; task.planRevision=task.revision; });
  const base = await loadRevisionBase(f.store, f.employeeId, await f.task()); assert(base);
  const read = await f.store.append(f.session.id,{role:"tool",name:"read",text:"再次核对确认8个项目。"});
  const ctx = {kind:"task" as const};
  const schema = employeeTools(ctx).find(x => x.name === "task_complete")!.parameters;
  const invalid = (await f.store.append(f.session.id,{role:"assistant",model:"p/t",text:"项目8个"})).seq!;
  await assert.rejects(f.submit(f.allow,[],"第一份样本已确认8个项目。",{deliverableRef:[invalid],caveats:undefined}), /少了 1 处图片引用/);
  const args = {evidence:"本轮记录 main#"+read.seq,summary:"复核原始记录后确认8个项目。",nextAction:"建议用保留附件核对项目明细。",revision:{base:base.id,edits:[{old:"7 个",new:"8 个"}]}};
  const mapped = toInternal("task_complete", checkArgs(schema,args), ctx).args;
  assert.deepEqual(mapped.revision,args.revision);
  const completed = await f.emp.execute(f.id,mapped,undefined,undefined,[],undefined,{hostDeliveryGate:f.allow});
  assert.equal(completed.value.ok,true,JSON.stringify(completed.value));
  assert.equal(completed.value.hostAcceptance?.semantic,"not_performed");
  assert.equal(f.asks.length,0);
  const done = await f.task();
  assert.equal(done.summary,completionSummary(args));
  assert.equal(done.hostAcceptance?.semantic,"not_performed");
  const current = await loadRevisionBase(f.store,f.employeeId,done);assert(current);
  assert.match(current.body,/8 个/);
  assert.match(current.body,/保留章节/);
  assert(current.body.includes(image));
  assert.deepEqual((await restoreRevisionMaterial(f.store,current,["record.bin"],false)).files[0].data,bytes);
  const archived=await readDeliveryVersion(f.store,f.employeeId,done,base.id);
  assert(archived&&"text" in archived&&archived.text?.includes(retained));
});

test("recovery: simulated calls never consume or become a report, fresh work breaks the 30 minute streak", async t => {
  const f = await fixture(false);
  t.after(f.cleanup);
  const fake = '[Called tool read with {"path":"' + "x".repeat(350) + '"}]';
  const rows = [fake, "<thinking>check</thinking>\n"+fake].map((text,i) =>
    ({seq:i+1,role:"assistant",model:"p/t",text,calls:[]}));
  assert.deepEqual(resolveDeliverable(rows, undefined).refs, []);
  assert.ok(resolveDeliverable(rows, [2], {exactRefs:true}).error);
  assert.deepEqual(resolveDeliverable([{...rows[0],text:"示例\n"+fake}], undefined).refs,[1]);
  let text = fake;
  let worked = false;
  f.emp.runtime.run = async session => {
    if (worked) await f.store.append(session, {role:"tool",callId:"probe",name:"read",text:"new content"});
    await f.store.append(session,{role:"assistant",model:"p/t",text,calls:[]});
  };
  const segment = async () => {
    await f.emp.update(s => { f.emp.task(s,f.id).status="running"; });
    f.emp.busy.set(f.id,{computer:false,session:f.session.id});
    await f.emp.run(await f.task());
    return f.task();
  };
  for (let i=1;i<=2;i++) {
    const task=await segment();
    assert.equal(task.simulatedCallNudges,i);
    assert.equal(task.settleNudges,undefined);
    assert.equal(task.bodyNudges,undefined);
    assert.equal(task.status,"queued",task.result);
  }
  assert.equal((await segment()).status,"recovering");
  await f.emp.update(s=>{
    const job=f.emp.task(s,f.id);
    job.recovery.faultStartedAt=Date.now()-40*60_000;
    job.settleNudges=2;
  });
  worked=true;
  text="详细验收结果。".repeat(80);
  const next=await segment();
  assert.equal(next.status,"queued",next.result);
  assert.equal(next.recovery,undefined);
  assert.equal(next.bodyNudges,1);
  assert.match(next.answer!,/task_complete/);
  const second=await segment();
  assert.equal(second.bodyNudges,2,"identical reads do not buy another retry");
  const paused=await segment();
  assert.equal(paused.status,"waiting");
  assert.doesNotMatch(paused.waiting!,/task_complete|deliverableRefs|自动恢复已达/);
  assert.equal((await f.emp.partialReport(paused))?.text,text);
  await f.control({action:"answer",text:REVIEW_EXISTING});
  const retry=await f.task();
  assert.equal(retry.status,"queued");
  assert.equal(retry.revision,paused.revision);
  assert.equal(retry.completion,"");
});

test("an unfinished runnable step continues in the same session instead of requesting draft sign-off, with bounded retries", async t=>{
  const f=await fixture(false); t.after(f.cleanup);
  const draft="已核对基线，以下是截至目前的调研草稿。".repeat(26);
  await f.emp.update(s=>{const job=f.emp.task(s,f.id);job.planRevision=job.revision||0;job.plan=[
    {content:"核对基线",status:"completed"},{content:"在原范围内实现并运行本地测试",dependsOn:[1],status:"pending"}];});
  f.emp.runtime.run=async session=>{await f.store.append(session,{role:"assistant",model:"p/t",text:draft,calls:[]});};
  const turn=async()=>{await f.emp.update(s=>{f.emp.task(s,f.id).status="running";});f.emp.busy.set(f.id,{computer:false,session:f.session.id});
    await f.emp.run(await f.task());return f.task();};
  let job=await turn();
  assert.equal(job.id,f.id);assert.equal(job.workSession,f.session.id);assert.equal(job.status,"queued");
  assert.equal(job.bodyNudges,undefined,"do not suggest closing an unfinished plan");
  assert.match(job.answer||"",/在原范围内实现并运行本地测试/);
  assert.equal(job.waitingAssist,undefined);assert(!job.delivered);
  for(let n=1;n<=3;n++){ job=await turn();assert.equal(job.status,"recovering");assert.equal(job.recovery?.faultAttempts,n);assert(!job.waitingAssist); }
  job=await turn();assert.equal(job.status,"waiting");assert(job.recovery?.exhausted);
  assert.match(job.waiting||"",/在原范围内实现并运行本地测试/);assert(!job.closeoutDraft&&!job.delivered);
  assert(!(job.waitingAssist?.quickActions||[]).some(a=>a.label===REVIEW_EXISTING));
  assert((await f.store.sharedMessages(f.session.id)).rows.some(r=>r.role==="assistant"&&r.text===draft));
});

test("recovery: faults without real progress are bounded and metadata is not evidence", async t=>{
  const f=await fixture(false);
  t.after(f.cleanup);
  const task=await f.task();
  const now=Date.now();
  f.emp.recover(task,"interrupted",now);
  assert.equal(f.emp.recover(task,"interrupted",now+31*60000),"waiting");
  const failure={seq:10,role:"tool",name:"read",text:"error",error:true};
  assert.equal(advancedSince([failure,{...failure,seq:11,error:false,codingGate:true},
    {seq:12,role:"tool",name:"task_progress",text:"working"},{seq:13,role:"tool",name:"mcp",text:'{"isError":true}'}],9,0),false);
  assert.equal(advancedSince([{seq:11,role:"user",backgroundReceipt:true,backgroundJobs:[{id:3,identity:"job",exit:0}]}],9,0),true);
});

test("recovery: accepting current results preserves coding scope without granting partial approval",async t=>{
  const f=await fixture(false);
  t.after(f.cleanup);
  f.emp.busy.delete(f.id);
  // The saved concise report is explicitly cited by a real closeout call;
  // a bare status narration is not an available report for recovery.
  await f.store.append(f.session.id,{role:"assistant",model:"p/t",calls:[
    {name:"task_complete",id:"recovery-report-attempt",arguments:{deliverableRefs:[f.ref]}}
  ]});
  await f.store.append(f.session.id,{role:"tool",name:"task_complete",callId:"recovery-report-attempt",
    error:true,text:"本次尚未通过宿主校验"});
  await f.emp.update(s=>{
    const task=f.emp.task(s,f.id);
    task.revision=3;
    task.lastSupplement="keep existing constraints";
    for(let i=0;i<4;i++) f.emp.recover(task,"fault");
  });
  const before=await f.task();
  await f.control({action:"answer",text:LEGACY_ACCEPT});
  const retry=await f.task();
  assert.equal(codingAdviserScope(retry),codingAdviserScope(before));
  assert.equal(retry.status,"queued");
  assert.equal(retry.recovery,undefined);
  assert.equal(retry.approvedPartial,undefined);
  assert.equal(retry.revision,before.revision);
  assert.equal(retry.workSession,before.workSession);
  assert(!retry.delivered);
  assert.match(retry.answer!,/沿用既有方案/);
  assert(retry.answer!.includes(JSON.stringify([f.ref])));
  assert.equal(f.asks.length,0);
});

test("recovery: a rejected coding batch retains its detailed deliverable across a stale citation",async t=>{
  const f=await fixture(false);
  t.after(f.cleanup);
  const detailed=retained.repeat(30);
  const seq=(await f.store.lastSeq(f.session.id))+1;
  await f.store.append(f.session.id,{role:"assistant",model:"p/t",text:detailed,
    calls:[{name:"task_complete",id:"attempt",arguments:{deliverableRefs:[seq]}}]});
  await f.store.append(f.session.id,{role:"tool",name:"task_complete",callId:"attempt",codingGate:true,error:true,text:"alignment_needed"});
  await assert.rejects(f.submit(),/回退到较短/);
  await f.submit(undefined,[],retained,{deliverableRef:[seq]});
  assert.equal((await f.task()).deliverable,detailed);
});

test("read tolerates structured-output crop on source ranges without broadening the selected lines",async t=>{
  const f=await fixture(false);
  t.after(f.cleanup);
  const dir=await mkdtemp(join(tmpdir(),"vega-source-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const tools=await Tools.create(f.engine,{...f.session,cwd:dir},await f.engine.config(),new AbortController().signal,()=>{});
  const path=join(dir,"route.tsx");
  await writeFile(path,"line one\nline two\n");
  const args={path,offset:2,limit:1,ranges:[{offset:2,limit:1}],crop:{x:0,y:0,width:1,height:1}};
  const read=await tools.read(args);
  assert.match(read.text!,/line two/);
  assert.doesNotMatch(read.text!,/line one/);
  const wider=await tools.read({...args,crop:{...args.crop,width:2}});
  assert.deepEqual(wider.value,read.value);
  assert.match(wider.text!,/已忽略 crop/);
});
