import assert from "node:assert/strict";
import {join} from "node:path";
import {test} from "node:test";
import {assistPromptKey} from "../shared/task-assist";
import {browserFixtureResult} from "./browser-fixture-result";
import {fixture} from "./rsi-paused-work.fixture";

test("real H3 owner-only paused work: exact grant/matter/root, one explicit retry; shared and stale controls rejected",{timeout:180000},async t=>{
 const f=await fixture(t),x=await f.prepare(),a=await x.offer();
 const directory=await f.req(x.base+"/matters?view=directory");
 const matter=directory.items.find((i:any)=>i.id===x.plan.matterId);
 assert.equal(matter?.attention.marked,false);assert.equal(matter?.attention.requests.length,1);assert.equal(matter.attention.requests[0].kind,"resume");
 const sharedDirectory=await f.req(x.base+"/matters?view=directory",undefined,200,f.memberH);
 assert(!sharedDirectory.items.some((i:any)=>i.id===x.plan.matterId));await x.feed(f.memberH,404);await x.feed(f.viewerH,404);
 await x.submit(a,403,f.memberH);await x.submit(a,403,f.viewerH);await x.submit({...a,task:x.plan.id},409);
 assert.equal((await x.employee.findTask(x.work.id))?.status,"review_paused");
 const status=(await x.feed()).rsiStatuses[0],control=(s:any,action:string)=>f.req(x.base+"/rsi-control",{plan:s.plan,matter:s.matter,token:s.controls.token,action});
 await control(status,"pause");await x.submit(a,409);assert.equal((await x.feed()).rsiStatuses[0].pausedWork,undefined);
 await control((await x.feed()).rsiStatuses[0],"resume");await x.submit(a,409);
 const current=await x.offer();assert.notEqual(current.token,a.token);
 assert.deepEqual(await x.submitRace(current),[200,409],"two concurrent owner clicks commit only one retry");await x.submit(current,409);
 const queued=(await x.employee.findTask(x.work.id))!;assert.equal(queued.status,"queued");assert.equal(queued.workSession,x.work.workSession);assert.equal(queued.matterId,x.work.matterId);assert(!queued.deliverable&&!queued.approvedPartial);
 assert.equal((await x.feed()).rsiStatuses[0].pausedWork,undefined);
 x.success();await x.tick();const done=(await x.employee.findTask(x.work.id))!;
 assert.equal(done.status,"done");assert.equal(done.workSession,x.work.workSession);assert.equal(done.deliveryReviewStatus,"host_checked");assert.equal((await x.employee.state()).tasks.filter(t=>t.rsi?.kind==="work").length,1);
 assert.match(done.deliverable||"",/deliveredRuns 为 1，verified 为 false/);await x.submit(current,409);
 const y=await f.prepare(),offer=await y.offer();await f.req(y.base+"/control",{action:"settings",rsiEnabled:false});await y.submit(offer,409);
 assert(!((await y.feed()).rsiStatuses||[]).some((s:any)=>s.pausedWork?.length));
 const decision=await f.prepare("decision"),d=await decision.feed();assert.equal(d.rsiStatuses[0].state,"needs_owner");assert.equal(d.rsiStatuses[0].pausedWork,undefined);
 await decision.submit({...offer,task:decision.work.id,plan:decision.plan.id,matter:decision.plan.matterId},409);
 assert.equal((await decision.employee.findTask(decision.work.id))?.status,"waiting");
 const decisionPath=decision.base+"/tasks/"+decision.plan.id+"/matter-decisions?task="+encodeURIComponent(decision.work.id);
 const read=()=>f.req(decisionPath),page=await read(),card=page.cards.find((c:any)=>c.current);
 assert(card?.decision&&card.key.startsWith("q.")&&card.text.includes("请选择统计口径"),JSON.stringify(page));
 assert.equal(card.task,decision.work.id);assert.equal(page.matterId,decision.plan.matterId);
 await f.req(decisionPath,undefined,404,f.memberH);
 await f.req(decisionPath,undefined,403,f.viewerH);
 const prompt=assistPromptKey(card.decision.task);
 const body={id:card.task,action:"answer",text:"已交付",expectedPrompt:prompt,
  assistChoice:{taskId:card.task,prompt,refs:[{index:0,key:card.decision.task.waitingAssist.options[0].id||card.decision.task.waitingAssist.options[0].value||card.decision.task.waitingAssist.options[0].label}]},
  matterDecision:{matter:page.matterId,anchor:decision.plan.id,event:card.key,binding:card.decision.binding}};
 await f.req(decision.base+"/control",body,409,f.memberH);
 await f.req(decision.base+"/control",body);
 const answeredTask=(await decision.employee.findTask(decision.work.id))!;assert.equal(answeredTask.status,"queued");assert.equal(answeredTask.workSession,decision.work.workSession);
 await f.req(decision.base+"/control",body,409);
 const history=await read(),reply=history.cards.find((c:any)=>c.kind==="decision_reply"),question=history.cards.find((c:any)=>c.kind==="decision");
 assert(reply&&question&&!question.current&&!question.decision&&reply.at>=question.at&&reply.text.includes("已交付"),JSON.stringify(history));

 await t.test("actual matter timeline 390 and 1280: resume the original RSI work without navigating into execution records",{skip:process.env.VEGA_TEST_CHROME!=="1",timeout:150000},async()=>{
  for(const width of [390,1280]){
   const x=await f.prepare(),a=await x.offer(),url=f.origin+"/employees/"+x.profile.id+"?"+new URLSearchParams({plan:x.plan.id,work:x.work.id});
   const report=await browserFixtureResult(process.env.VEGA_CHROME_PATH||"chromium",url,join(f.dir,"owner-"+width),{width,height:844,timeoutMs:45000});
   assert.equal(report,"ok",width+"px "+report);const queued=(await x.employee.findTask(x.work.id))!;assert.equal(queued.status,"queued");assert.equal(queued.workSession,x.work.workSession);assert.equal(queued.matterId,x.work.matterId);await x.submit(a,409);
  }
  for(const width of [390,1280]){
   const x=await f.prepare("decision"),url=f.origin+"/employees/"+x.profile.id+"?"+new URLSearchParams({decision:"1",plan:x.plan.id,work:x.work.id});
   const report=await browserFixtureResult(process.env.VEGA_CHROME_PATH||"chromium",url,join(f.dir,"decision-"+width),{width,height:844,timeoutMs:45000});
   assert.equal(report,"ok",width+"px direct decision "+report);
   const queued=(await x.employee.findTask(x.work.id))!;assert.equal(queued.status,"queued");assert.equal(queued.workSession,x.work.workSession);assert.equal(queued.matterId,x.work.matterId);
   assert.equal((await x.employee.state()).tasks.filter(t=>t.rsi?.kind==="work").length,1,"one original work item, not redispatched");
   const dialog=(await x.employee.profile()).chatSession!,rows=await f.store.messages(dialog);
   const original=rows.find(m=>m.role==="assistant"&&m.taskNoticeId&&m.tasks?.[0]?.id===x.work.id&&m.text?.includes("请选择统计口径"));
   assert(original?.seq,"actual original question retained in private chat");
   const replies=rows.filter(m=>m.role==="user"&&m.taskControlEcho&&m.quote?.seq===original.seq&&m.text?.includes("已交付"));
   assert.equal(replies.length,1,"actual original chat keeps the one exact answer receipt");
  }
  const x=await f.prepare();
  for(const [user,width] of [["rsi-action-member",390],["rsi-action-viewer",1280]] as const){
   const url=f.origin+"/employees/"+x.profile.id+"?member="+user;
   const report=await browserFixtureResult(process.env.VEGA_CHROME_PATH||"chromium",url,join(f.dir,user),{width,height:844,timeoutMs:35000});assert.equal(report,"ok",user+" "+report);
  }
  assert.equal((await x.employee.findTask(x.work.id))?.status,"review_paused");
 });
});
