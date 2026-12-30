import {test} from "node:test";
import assert from "node:assert/strict";
import {createServer} from "node:http";
import type {AddressInfo} from "node:net";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createApp,toNodeListener} from "h3";
import {Catalog} from "../server/core/catalog";
import {ChromeBridge} from "../server/core/chrome-bridge";
import {HeadlessBrowser} from "../server/core/headless";
import {initialize,createShutdownLifecycle} from "../server/core/application";
import authMiddleware from "../server/middleware/auth";
import apiHandler from "../server/routes/api/[...path]";
import {botDialog} from "../server/core/bot-sharing";
import {taskNoticeId} from "../server/core/task-notice-id";
import {assistChoicePayload,assistPromptKey,inlineTaskAssist} from "../shared/task-assist";

test("host recovery exhausted uses original task structured decision in chat and matter, never fabricates delivery",async t=>{
 const dir=await mkdtemp(join(tmpdir(),"vega-recovery-choice-")),app=createApp().use(authMiddleware).use("/api",apiHandler),server=createServer(toNodeListener(app));
 await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
 const origin="http://127.0.0.1:"+(server.address() as AddressInfo).port,setupToken="fictional-recovery-fixture";
 const env={DB_TYPE:"sqlite",VEGA_DB:join(dir,"state.db"),VEGA_TOKEN:setupToken,VEGA_WORKSPACE_ROOT:dir,VEGA_PUBLIC_URL:origin,VEGA_CLOUD_ISOLATION:"0"},previous=new Map(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
 let shutdown:(()=>Promise<void>)|undefined;
 t.after(async()=>{await new Promise<void>(r=>server.close(()=>r()));await shutdown?.();for(const[k,v] of previous)v===undefined?delete process.env[k]:process.env[k]=v;await rm(dir,{recursive:true,force:true});});
 t.mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:Date.now()}));t.mock.method(ChromeBridge.prototype,"start",async()=>{});t.mock.method(HeadlessBrowser.prototype,"start",async()=>{});
 const instance=await initialize("","");instance.engine.employee.closed=true;shutdown=createShutdownLifecycle(instance,{disabled:true}).closeAll;
 const {store,engine}=instance,password="synthetic-recovery-fixture-password";
 type Headers=Record<string,string>;let headers:Headers={Origin:origin,"Content-Type":"application/json"};
 const request=async(path:string,body?:object,expected=200,from=headers)=>{
   const res=await fetch(origin+"/api"+path,{method:body?"POST":"GET",headers:from,...(body&&{body:JSON.stringify(body)})}),data=await res.json() as any;
   assert.equal(res.status,expected,path+" "+JSON.stringify(data).slice(0,350));
   if(["/auth/setup","/auth/login"].includes(path))headers={...headers,Cookie:res.headers.get("set-cookie")!.split(";")[0],"X-CSRF-Token":data.csrfToken};return data;
 };
 const {user:owner}=await request("/auth/setup",{setupToken,username:"recovery-owner",password}),ownerHeaders=headers;
 const other=await instance.auth.add({username:"recovery-other",role:"operator",password});
 const readonly=await instance.auth.add({username:"recovery-readonly",role:"viewer",password});
 const bot=await request("/employees",{name:"恢复选项测试",cwd:dir}),base="/employees/"+bot.id,employee=await engine.employee.for(bot.id);
 employee.closed=true;
 await request(base+"/sharing",{userId:other.id,access:"use"});await request(base+"/sharing",{userId:readonly.id,access:"read"});
 const login=async(name:string)=>{headers={Origin:origin,"Content-Type":"application/json"};await request("/auth/login",{username:name,password});return headers;};
 const otherHeaders=await login(other.username),readOnlyHeaders=await login(readonly.username);headers=ownerHeaders;
 let modelCalls=0;engine.providers.chat=async()=>{modelCalls++;throw Error("unexpected provider");};
 const dialog=await botDialog(employee,owner);
 async function createExhausted(title:string,withDraft:boolean,old:boolean){
  const row=await store.append(dialog.id,{role:"user",actorId:owner.id,text:title});
  const id=String((await employee.execute("",{action:"add",kind:"todo",title,text:title},undefined,undefined,[],undefined,{origin:"model_chat",actorId:owner.id,sessionId:dialog.id,dmSource:{session:dialog.id,seq:row.seq!},matterContext:{session:dialog.id,seq:row.seq!}})).value.id);
  const current=await employee.findTask(id);assert(current?.matterId);
  const session=withDraft?await store.newSession({taskId:id,employeeId:bot.id,ownerId:owner.id,asyncCoordinator:true,cwd:dir}):undefined;
  const draft=withDraft?await store.append(session!.id,{role:"assistant",model:"fixture/model",text:"已核对合成测试记录，报告仍待事实校验。".repeat(24)}):undefined;
  await employee.updateTask(id,x=>{x.status="running";if(session)x.workSession=session.id;
   x.plan=[{content:"检查基线",status:"completed"},{content:"继续剩余步骤",status:"pending",dependsOn:[1]}];
   x.planRevision=x.revision||0;
   for(let i=0;i<12&&x.status!=="waiting";i++)employee.recover(x,"ENOSPC: no space left on device, mkdir 'chains/synthetic'",Date.now()+i);
   assert.equal(x.status,"waiting");assert(x.recovery?.exhausted);
   if(old){x.waiting="自动恢复已达上限（恢复次数用尽）："+x.recovery.reason+"\n未完成步骤：\n2. 继续剩余步骤\n请选择：1) 接受当前已有结论作为最终交付；2) 说明仍需继续的具体步骤。回复前不会自动恢复执行。";
    x.waitingAssist={kind:"choice",title:"自动恢复已达上限，请选择处理方式",options:[{label:"接受当前已有结论作为最终交付",value:"1",recommended:true},{label:"继续完成剩余步骤（需补充说明）",value:"2",needsDetail:true}],allowCustom:true};}
  });
  return {id,session:session?.id,seq:draft?.seq,matterId:current.matterId};
 }
 // Actual indexed legacy prompt appears in both the matter timeline and
 // the compact original-conversation decision card. Keep the stored original.
 const historicalDisplay=await createExhausted("历史磁盘中断，无可交付结果",false,true);
 const rawHistorical=(await employee.findTask(historicalDisplay.id))!;
 async function originalNotice(task:any){
  const key=taskNoticeId(bot.id,task,"waiting");
  return await store.clientMessage(dialog.id,"$task-notice",key)||
    (await store.upsertTaskNotice(dialog.id,key,()=>({role:"assistant",delivery:true,
      text:"**需要你处理**\n\n"+task.waiting,at:Date.now(),topicTaskId:task.id,decisionSeq:task.attentionSeq,
      tasks:[{id:task.id,title:task.title,status:"waiting"}]})))!.row;
 }
 const historicalNoticeId=taskNoticeId(bot.id,rawHistorical,"waiting");
 const historicalNotice=await originalNotice(rawHistorical);
 const decisionFeed=await request(base+"/tasks/"+historicalDisplay.id+"/matter-feed?lane=timeline");
 const nativeHistorical=decisionFeed.cards.find((x:any)=>x.kind==="decision"&&x.task===historicalDisplay.id);
 assert(nativeHistorical?.decision);
 const conversationFeed=await request(base+"/tasks/"+historicalDisplay.id+"/matter-decisions?task="+historicalDisplay.id);
 const conversationHistorical=conversationFeed.cards.find((x:any)=>x.kind==="decision"&&x.current&&x.task===historicalDisplay.id);
 assert(conversationHistorical?.decision&&conversationHistorical.key===nativeHistorical.key,"actual indexed source must be used");
 assert.equal(conversationHistorical.text,conversationHistorical.decision.task.waiting,"current indexed conversation must display the exact executable question");
 assert.equal(conversationHistorical.text,nativeHistorical.text);
 const historicalView=await request(base+"/tasks/"+historicalDisplay.id);
 assert.equal(historicalView.waiting,conversationHistorical.text);
 assert.equal(historicalView.waitingAssist.recoveryDisplay,"continue_only");
 assert.equal(conversationHistorical.decision.task.waitingAssist.recoveryDisplay,"continue_only");
 assert.match(historicalView.waiting,/暂无可核对的报告/);
 assert.match(historicalView.waiting,/ENOSPC/);
 assert.match(historicalView.waiting,/继续剩余步骤/);
 assert.doesNotMatch(historicalView.waiting,/选择：1\)|接受当前已有结论作为最终交付|若已有可核验/);
 assert.equal(historicalView.recoveryOriginalQuestion,rawHistorical.waiting);
 assert.equal(conversationHistorical.decision.task.recoveryOriginalQuestion,rawHistorical.waiting);
 assert.equal((await employee.findTask(historicalDisplay.id))?.waiting,rawHistorical.waiting);
 assert(!(await employee.findTask(historicalDisplay.id))?.recoveryOriginalQuestion,"display must not be persisted");
 assert.equal((await store.message(dialog.id,historicalNotice.seq!))?.text,historicalNotice.text,"stored original notice is unchanged");
 const noDraft=await createExhausted("磁盘中断，无已有结果",false,false);
 const taskList=(await request(base+"?stepSummaries=1&chatSummaries=1")).tasks;
 const live=taskList.find((x:any)=>x.id===noDraft.id);
 const timeline=await request(base+"/tasks/"+noDraft.id+"/matter-feed?lane=timeline");
 const card=timeline.cards.find((x:any)=>x.kind==="decision"&&x.task===noDraft.id);
 assert(card,"current recovery must be published on matter timeline");
 assert(inlineTaskAssist(live),"chat must expose a structured recovery decision, not just text");
 assert(card.decision,"matter must expose the same decision");
 assert.equal(live.waitingAssist.options.length,1,"no existing draft must not offer final delivery");assert.equal(card.decision.task.waitingAssist.options.length,1);
 assert(live.waitingAssist.options[0].needsDetail);
 assert.equal(live.waitingAssist.recoveryDisplay,"continue_only");
 assert.equal(card.decision.task.waitingAssist.recoveryDisplay,"continue_only");
 assert.equal(live.waiting,card.text);
 assert.match(live.waiting,/暂无可核对的报告/);
 const continuation={id:noDraft.id,action:"answer",text:"选择：说明仍需继续的具体步骤\n补充说明：请先处理空间不足，再继续原步骤",
   expectedPrompt:assistPromptKey(card.decision.task),assistChoice:assistChoicePayload(card.decision.task,{selectedOptions:[0],customText:"请先处理空间不足，再继续原步骤"}),
   matterDecision:{anchor:noDraft.id,matter:noDraft.matterId,event:card.key,binding:card.decision.binding}};
 const pendingNoDraft=await employee.findTask(noDraft.id);
 await request(base+"/control",continuation,403,readOnlyHeaders);
 await request(base+"/control",continuation,409,otherHeaders);
 for(const action of ["answer","resume"]){
  const plain=await fetch(origin+"/api"+base+"/control",{method:"POST",headers:otherHeaders,
   body:JSON.stringify({id:noDraft.id,action,text:"继续处理这项原任务"})});
  assert(plain.status>=400,"shared use cannot bypass original host recovery request via "+action);await plain.text();
 }
 assert.equal((await employee.findTask(noDraft.id))?.status,"waiting");
 await request(base+"/control",continuation);
 const resumedNoDraft=await employee.findTask(noDraft.id);
 assert.equal(resumedNoDraft?.status,"queued");assert.equal(resumedNoDraft?.id,noDraft.id);assert.equal(resumedNoDraft?.matterId,noDraft.matterId);
 assert.equal(resumedNoDraft?.workSession,pendingNoDraft?.workSession);assert.equal(resumedNoDraft?.revision,(pendingNoDraft?.revision||0)+1);
 assert(!resumedNoDraft?.delivered&&!resumedNoDraft?.approvedPartial&&!resumedNoDraft?.recovery&&!resumedNoDraft?.settlePreferred);
 await request(base+"/control",continuation,409);
 const review=await createExhausted("旧恢复卡，已有报告",true,true);
 const detail=await request(base+"/tasks/"+review.id);
 const ownPages=await request(base+"/tasks/"+review.id+"/matter-feed?lane=timeline");
 const oldCard=ownPages.cards.find((x:any)=>x.kind==="decision"&&x.task===review.id);
 assert(oldCard?.decision);assert(inlineTaskAssist(detail));
 const rawReview=(await employee.findTask(review.id))!;
 const reviewNotice=await originalNotice(rawReview);
 const reviewConversation=(await request(base+"/tasks/"+review.id+"/matter-decisions?task="+review.id)).cards.find((x:any)=>x.kind==="decision"&&x.current&&x.task===review.id);
 assert(reviewConversation?.decision&&reviewConversation.key===oldCard.key);
 assert.equal(reviewConversation.text,detail.waiting);
 assert.equal(oldCard.text,detail.waiting);
 assert.equal(detail.waitingAssist.recoveryDisplay,"review_available");
 assert.equal(reviewConversation.decision.task.waitingAssist.recoveryDisplay,"review_available");
 assert.match(detail.waiting,/通过校验后才交付/);
 assert.match(detail.waiting,/ENOSPC/);
 assert.doesNotMatch(detail.waiting,/接受当前已有结论作为最终交付/);
 assert.equal(detail.recoveryOriginalQuestion,rawReview.waiting);
 assert.equal((await store.message(dialog.id,reviewNotice.seq!))?.text,reviewNotice.text);

 const index=detail.waitingAssist.options.findIndex((x:any)=>/核对/.test(x.label));
 assert(index>=0,"existing authorized draft must offer rechecking, not direct acceptance");
 const payload={id:review.id,action:"answer",text:detail.waitingAssist.options[index].label,assistChoice:assistChoicePayload(detail,{selectedOptions:[index]}),expectedPrompt:assistPromptKey(detail)};
 const foreign=await fetch(origin+"/api"+base+"/control",{method:"POST",headers:otherHeaders,body:JSON.stringify(payload)});
 assert(foreign.status>=400);await foreign.text();
 await request(base+"/control",payload,403,readOnlyHeaders);
 await store.append(review.session!,{role:"assistant",model:"fixture/model",text:"这是更新后的待核查报告。".repeat(36)});
 const stale=await fetch(origin+"/api"+base+"/control",{method:"POST",headers:ownerHeaders,body:JSON.stringify(payload)});
 assert(stale.status>=400);await stale.text();
 assert.equal((await employee.findTask(review.id))?.status,"waiting");
 const fresh=(await request(base+"?stepSummaries=1&chatSummaries=1")).tasks.find((x:any)=>x.id===review.id);
 const freshIndex=fresh.waitingAssist.options.findIndex((x:any)=>/核对/.test(x.label));
 assert(freshIndex>=0);assert.notEqual(fresh.waitingAssist.options[freshIndex].id,detail.waitingAssist.options[index].id);
 const before=await employee.findTask(review.id);
 await request(base+"/control",{id:review.id,action:"answer",text:fresh.waitingAssist.options[freshIndex].label,
   assistChoice:assistChoicePayload(fresh,{selectedOptions:[freshIndex]}),expectedPrompt:assistPromptKey(fresh)});
 const after=await employee.findTask(review.id);assert.equal(after?.status,"queued");assert.equal(after?.workSession,review.session);assert.equal(after?.revision,before?.revision);
 assert(!after?.delivered&&!after?.approvedPartial);assert(!after?.recovery);
 assert.equal((await store.message(review.session!,review.seq!))?.role,"assistant");
 const foreignBinding=await createExhausted("错误指向另一任务会话",false,false);
 const originalForeignView=await request(base+"/tasks/"+foreignBinding.id);
 assert(inlineTaskAssist(originalForeignView));
 const priorForeignChoice={id:foreignBinding.id,action:"answer",text:"继续处理原任务",
   expectedPrompt:assistPromptKey(originalForeignView),assistChoice:assistChoicePayload(originalForeignView,{selectedOptions:[0],customText:"继续原任务"})};
 await employee.updateTask(foreignBinding.id,x=>{x.workSession=review.session;});
 const foreignView=await request(base+"/tasks/"+foreignBinding.id);
 assert(!inlineTaskAssist(foreignView),"an existing mismatched session must have no offer");
 const foreignPage=await request(base+"/tasks/"+foreignBinding.id+"/matter-feed?lane=timeline");
 assert(!foreignPage.cards.find((x:any)=>x.kind==="decision"&&x.task===foreignBinding.id)?.decision);
 const invalidControls=[priorForeignChoice,...["answer","resume"].map(action=>({id:foreignBinding.id,action,text:"继续处理原任务"}))];
 for(const invalid of invalidControls){
  const rejected=await fetch(origin+"/api"+base+"/control",{method:"POST",headers:ownerHeaders,body:JSON.stringify(invalid)});
  assert(rejected.status>=400,"cannot resume against another task's live session");await rejected.text();
 }
 const stillForeign=await employee.findTask(foreignBinding.id);
 assert.equal(stillForeign?.status,"waiting");assert.equal(stillForeign?.workSession,review.session);assert(stillForeign?.recovery?.exhausted);
 const foreignComputer=await createExhausted("错误指向另一任务浏览器会话",false,false);
 await employee.updateTask(foreignComputer.id,x=>{x.computerSession=review.session;});
 const computerView=await request(base+"/tasks/"+foreignComputer.id);assert(!inlineTaskAssist(computerView));
 const rejectedComputer=await fetch(origin+"/api"+base+"/control",{method:"POST",headers:ownerHeaders,
   body:JSON.stringify({id:foreignComputer.id,action:"answer",text:"继续原任务"})});
 assert(rejectedComputer.status>=400);await rejectedComputer.text();assert.equal((await employee.findTask(foreignComputer.id))?.status,"waiting");
 const lost=await createExhausted("原工作会话确实不存在",false,false);
 await employee.updateTask(lost.id,x=>{x.workSession="fixture-lost-session";});
 const lostView=await request(base+"/tasks/"+lost.id);
 assert(inlineTaskAssist(lostView));assert.equal(lostView.waitingAssist.options.length,1);
 await request(base+"/control",{id:lost.id,action:"answer",text:"恢复后继续",expectedPrompt:assistPromptKey(lostView),
   assistChoice:assistChoicePayload(lostView,{selectedOptions:[0],customText:"恢复后继续"})});
 assert.equal((await employee.findTask(lost.id))?.status,"queued");
 const legacyNoDraft=await createExhausted("无元数据的旧恢复卡",false,true);
 await employee.updateTask(legacyNoDraft.id,x=>{delete x.waitingAssist;});
 const legacy=await request(base+"/tasks/"+legacyNoDraft.id);
 const legacyRaw=await fetch(origin+"/api"+base+"/control",{method:"POST",headers:ownerHeaders,body:JSON.stringify({id:legacyNoDraft.id,action:"answer",text:"1"})});
 assert(legacyRaw.status>=400);await legacyRaw.text();
 assert.equal((await employee.findTask(legacyNoDraft.id))?.status,"waiting");
 assert(inlineTaskAssist(legacy));assert.equal(legacy.waitingAssist.options.length,1);
 await request(base+"/control",{id:legacyNoDraft.id,action:"answer",text:"请在空间恢复后继续原任务",expectedPrompt:assistPromptKey(legacy)});
 assert.equal((await employee.findTask(legacyNoDraft.id))?.status,"queued");assert(!(await employee.findTask(legacyNoDraft.id))?.delivered);
 assert.equal(modelCalls,0);
});
