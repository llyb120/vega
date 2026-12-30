import assert from "node:assert/strict";
import {join} from "node:path";
import {test} from "node:test";
import {assistPromptKey} from "../shared/task-assist";
import {browserFixtureResult} from "./browser-fixture-result";
import {fixture} from "./rsi-paused-work.fixture";

import {taskNoticeId} from "../server/core/task-notice-id";

test("RSI current owner action and exact private-chat matter navigation",{timeout:180000},async t=>{
 const f=await fixture(t);
// The original worker callback can finish publishing a question after the
// owner already answered in task detail. It must not create a new misleading
// "需要你处理" chat notice while the exact ongoing RSI work is queued again.
await t.test("real RSI current question is actionable, answered/late notices cannot reappear, plain text has no authority",{timeout:120000},async ()=>{
 const x=await f.prepare("decision"),employee=x.employee;
 const dialog=(await employee.profile()).chatSession!,path=x.base+"/tasks/"+x.plan.id+"/matter-decisions?task="+x.work.id;
 const initial=await f.req(path+"&current=1"),card=initial.cards.find((c:any)=>c.current&&c.task===x.work.id);
 assert(card?.decision,"real task_ask_user on RSI work must have an inline current decision");
 const question=await f.store.clientMessage(dialog,"$task-notice",taskNoticeId(employee.employeeId,x.work,"waiting"));assert(question?.seq);
 await f.req(x.base+"/control",{id:x.work.id,action:"answer",text:"已交付",expectedPrompt:assistPromptKey(card.decision.task),matterDecision:{matter:initial.matterId,anchor:x.plan.id,event:card.key,binding:card.decision.binding}});
 assert.equal((await employee.findTask(x.work.id))?.status,"queued");
 assert.deepEqual((await f.req(path+"&current=1")).cards,[]);
 assert((await f.store.message(dialog,question.seq))?.text?.includes("请选择统计口径"),"already-published original must remain readable");
 // Real writer transition into a fresh question whose notification has not
 // completed yet. The owner can answer directly in the original task; this
 // is an independent receiving path, not fake permission from text.
 await employee.updateTask(x.work.id,w=>{w.status="waiting";w.waiting="这条是新的未发布问题";w.waitingAssist={kind:"general",capturedAt:Date.now()};});
 const late=(await employee.findTask(x.work.id))!,notice=taskNoticeId(employee.employeeId,late,"waiting");
 assert.notEqual(notice,question.taskNoticeId);
 const directory=await f.req(x.base+"/matters?view=directory");
 assert(directory.items.find((i:any)=>i.id===x.plan.matterId)?.attention?.requests?.some((r:any)=>r.task===x.work.id&&r.kind==="input"),"even a question before publication needs the authorized original task entry");
 const exactActivity=await f.req(x.base+"/matters?view=records&lane=activity&anchor="+x.plan.id+"&task="+x.work.id);
 assert(exactActivity.records.some((r:any)=>r.task===x.work.id&&r.status==="waiting"),"exact activity supplies the native task fallback when the question is not indexed");
 await f.req(x.base+"/control",{id:x.work.id,action:"answer",text:"继续原工作",expectedPrompt:assistPromptKey(late)});
 assert.equal((await employee.findTask(x.work.id))?.status,"queued");
 assert((await employee.publishCurrentAttentionNotice(dialog,undefined,{role:"assistant",text:"**需要你处理**\n\n"+late.waiting,delivery:true,decisionSeq:late.attentionSeq,taskNoticeId:notice,tasks:[{id:late.id,title:late.title||late.text,status:"waiting"}]},true)));
 assert.equal(await f.store.clientMessage(dialog,"$task-notice",notice),undefined,"old waiting callback must not post a newly misleading request after a genuine owner answer");
 const plain=await f.store.append(dialog,{role:"assistant",text:"**需要你处理**\n\n普通建议，不是任务决策。",topicTaskId:x.work.id});
 assert(plain.seq);assert.deepEqual((await f.req(path+"&current=1")).cards,[],"plain prose cannot revive answered work or confer approval authority");
 assert.equal((await x.feed()).rsiStatuses[0].state,"working");
 const after=await f.req(x.base+"/matters?view=directory");assert(!after.items.find((i:any)=>i.id===x.plan.matterId)?.attention?.requests?.length);
 await f.req(path,undefined,404,f.memberH);await f.req(path,undefined,403,f.viewerH);
});


await t.test("actual private chat task header opens its canonical RSI matter and exact work at desktop/mobile widths",{skip:process.env.VEGA_TEST_CHROME!=="1",timeout:150000},async ()=>{
 const x=await f.prepare("decision"),dialog=(await x.employee.profile()).chatSession!;
 await f.store.append(dialog,{role:"user",actorId:x.work.creatorId,text:"检查原工作进度"});
 await f.store.append(dialog,{role:"assistant",text:"原工作进度引用测试",topicTaskId:x.work.id});
 const dir=x.base+"/matters?view=directory&from="+x.work.id;
 const exact=await f.req(dir);assert.equal(exact.focused.id,x.plan.matterId);assert.equal(exact.focused.anchor,x.plan.id);
 assert.equal((await f.req(dir,undefined,200,f.memberH)).focused,null);assert.equal((await f.req(dir,undefined,200,f.viewerH)).focused,null);
 for(const width of [390,1280]){
  const url=f.origin+"/employees/"+x.profile.id+"?"+new URLSearchParams({source:"1",plan:x.plan.id,work:x.work.id});
  const report=await browserFixtureResult(process.env.VEGA_CHROME_PATH||"chromium",url,join(f.dir,"chat-current-source-"+width),{width,height:844,timeoutMs:60000});
  assert.equal(report,"ok",width+"px source navigation "+report);
 }
 assert.equal((await x.employee.findTask(x.work.id))?.status,"waiting","navigation must not answer or advance the original task");
});

await t.test("actual H3 same-status question replacement: reject stale A, publish and answer genuine B", {timeout:90000}, async ()=>{
 const x=await f.prepare("decision"),worker=x.employee;
 const dialog=(await worker.profile()).chatSession!,path=x.base+"/tasks/"+x.plan.id+"/matter-decisions?task="+x.work.id;
 const initial=await f.req(path+"&current=1");assert(initial.cards.find((c:any)=>c.current&&c.task===x.work.id)?.decision);
 const set=async(text:string)=>{await worker.updateTask(x.work.id,w=>{w.status="waiting";w.waiting=text;w.waitingAssist={kind:"general",capturedAt:Date.now()};});return (await worker.findTask(x.work.id))!};
 const old=await set("合成A问题，尚未发布"),oldNotice=taskNoticeId(worker.employeeId,old,"waiting");
 const current=await set("合成B问题，现在真正等待用户"),newNotice=taskNoticeId(worker.employeeId,current,"waiting");
 assert.equal(current.status,"waiting");assert.notEqual(oldNotice,newNotice);assert.notEqual(old.attentionSeq,current.attentionSeq);
 const deliver=async(task:typeof old,notice:string)=>worker.publishCurrentAttentionNotice(dialog,undefined,{role:"assistant",delivery:true,text:"**需要你处理**\n\n"+task.waiting,decisionSeq:task.attentionSeq,taskNoticeId:notice,tasks:[{id:task.id,title:task.title||task.text,status:"waiting"}]},true);
 assert(await deliver(old,oldNotice));
 assert.equal(await f.store.clientMessage(dialog,"$task-notice",oldNotice),undefined,"same waiting status must NOT bless the old superseded question");
 assert(await deliver(current,newNotice));const real=await f.store.clientMessage(dialog,"$task-notice",newNotice);
 assert(real?.text?.includes("合成B问题"),"genuine latest question still publishes through normal host path");
 // Real host answer is authorized from task detail even when indexing has not
 // yet projected the newer notice to the direct inline matter form.
 await f.req(x.base+"/control",{id:current.id,action:"answer",text:"继续B问题原工作",expectedPrompt:assistPromptKey(current)});
 assert.equal((await worker.findTask(current.id))?.status,"queued");
 assert.deepEqual((await f.req(path+"&current=1")).cards,[]);
 assert((await f.store.message(dialog,real!.seq!))?.text?.includes("合成B问题"),"already-published genuine notice remains history");
 assert.equal((await x.feed()).rsiStatuses[0].state,"working");
});

});
