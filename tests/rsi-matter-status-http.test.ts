import {assistPromptKey} from "../shared/task-assist";
import {test} from "node:test";
import assert from "node:assert/strict";
import {createServer} from "node:http";
import type {AddressInfo} from "node:net";
import {mkdtemp,rm,writeFile,readFile,unlink} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createApp,toNodeListener} from "h3";
import {Catalog} from "../server/core/catalog";
import {ChromeBridge} from "../server/core/chrome-bridge";
import {HeadlessBrowser} from "../server/core/headless";
import {initialize,createShutdownLifecycle} from "../server/core/application";
import authMiddleware from "../server/middleware/auth";
import apiHandler from "../server/routes/api/[...path]";
import {changeShare} from "../server/core/bot-sharing";
import {saveDeliveryVersion} from "../server/core/delivery-versions";
import {readMatterFeed} from "../server/core/matter-outcomes";
import {Engine} from "../server/core/engine";
import {Store} from "../server/core/store";
import {Chrome} from "../server/core/chrome";
import {Subscriptions} from "../server/core/subscriptions";

test("owner-facing living RSI status and control keep the same grant", {timeout:60000},async t=>{
 const dir=await mkdtemp(join(tmpdir(),"vega-rsi-matter-status-http-"));
 const http=createServer(toNodeListener(createApp().use(authMiddleware).use("/api",apiHandler)));
 await new Promise<void>(r=>http.listen(0,"127.0.0.1",r));
 const origin="http://127.0.0.1:"+(http.address() as AddressInfo).port;
 const setupToken="synthetic-rsi-regrant-setup",db=join(dir,"fixture.db");
 const env={DB_TYPE:process.env.VEGA_RSI_MYSQL_FIXTURE==="1"?"mysql":"sqlite",VEGA_DB:db,VEGA_TOKEN:setupToken,VEGA_WORKSPACE_ROOT:dir,VEGA_PUBLIC_URL:origin,VEGA_CLOUD_ISOLATION:"0"};
 const previous=new Map(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
 let stop:(()=>Promise<void>)|undefined;
 t.after(async()=>{const errors:unknown[]=[];try{http.closeAllConnections();await new Promise<void>((ok,no)=>http.close(e=>e?no(e):ok()));}catch(e){errors.push(e);}
  try{await stop?.();}catch(e){errors.push(e);}finally{for(const[k,v]of previous)v===undefined?delete process.env[k]:process.env[k]=v;}
  if(errors.length)throw new AggregateError(errors,"fixture cleanup failed");await rm(dir,{recursive:true,force:true});});
 t.mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:Date.now()}));t.mock.method(ChromeBridge.prototype,"start",async()=>{});t.mock.method(HeadlessBrowser.prototype,"start",async()=>{});
 const app=await initialize("",""),{engine,store}=app;assert.equal(store.db.dialect,env.DB_TYPE);engine.employee.closed=true;stop=createShutdownLifecycle(app,{disabled:true}).closeAll;
 await store.put("config",{model:"p/m",scenes:{lightweight:["p/m"],coding:["p/m"]},scheduler:{globalSlots:6,perEmployeeSlots:6},provider:{p:{api:"openai-completions",baseURL:"http://127.0.0.1:1",models:{m:{limit:{context:128000,output:8192}}}}}});
 const headers:Record<string,string>={Origin:origin,"Content-Type":"application/json"};
 const call=async(path:string,body?:object,code=200,h=headers)=>{const res=await fetch(origin+"/api"+path,{method:body?"POST":"GET",headers:h,...(body&&{body:JSON.stringify(body)})});const data=await res.json() as any;
  assert.equal(res.status,code,path+" "+JSON.stringify(data));if(path==="/auth/setup"||path==="/auth/login"){h.Cookie=res.headers.get("set-cookie")!.split(";")[0];h["X-CSRF-Token"]=data.csrfToken;}return data;};
 const {user:owner}=await call("/auth/setup",{setupToken,username:"rsi-owner",password:"synthetic-password-regrant"});
 let serial=0;const messageId=()=>("rsi-regrant-fixture-"+String(++serial).padStart(5,"0"));
 async function idle(dm:string){const deadline=Date.now()+8000;while(engine.active.has(dm)&&Date.now()<deadline)await new Promise(r=>setTimeout(r,10));assert(!engine.active.has(dm),"DM did not settle");}
 async function bot(name:string){const profile=await call("/employees",{name,cwd:dir}),base="/employees/"+profile.id,employee=await engine.employee.for(profile.id);
  await call(base+"/control",{action:"settings",rsiEnabled:true});return {base,employee,profile};}
 async function send(x:Awaited<ReturnType<typeof bot>>,text:string,ref?:{matterId:string;anchorTaskId:string},code=200,clientMessageId=messageId(),h=headers){
  const dm=await call(x.base+"/messages",{text,clientMessageId,...(ref&&{matterReply:ref})},code,h);
  if(code===200)await idle(dm.id);return dm;}
 const plans=async(x:Awaited<ReturnType<typeof bot>>)=>(await x.employee.state({runs:false})).tasks.filter(r=>r.rsi?.kind==="plan");

 const x=await bot("持续委托状态"),second=await bot("独立事项");
 let model=0;
 engine.providers.chat=async()=>{model++;return {role:"assistant",text:"普通对话。"};};
 await send(x,"持续检查测试日志");
 await send(second,"持续检查代码库");
 const [a]=await plans(x);assert(a?.matterId);const [b]=await plans(second);assert(b?.matterId);
 const ref={matterId:a.matterId,anchorTaskId:a.id};
 const projection=async()=>{
  const feed=await call(x.base+"/tasks/"+a.id+"/matter-feed?lane=timeline");
  assert.equal(feed.rsiStatuses?.length,1);
  const intent=await call(x.base+"/active-intents");
  if(feed.rsiStatuses[0].state!=="stopped")assert.deepEqual(intent.cards.find((c:any)=>c.task===a.id)?.rsiStatus,feed.rsiStatuses[0]);
  else assert(!intent.cards.some((c:any)=>c.task===a.id));
  return feed.rsiStatuses[0];
 };
 const control=(status:any,action:string,code=200,h=headers)=>call(x.base+"/rsi-control",{plan:status.plan,matter:status.matter,token:status.controls.token,action},code,h);
 let status=await projection();assert.equal(status.state,"waiting_scan");assert.deepEqual(status.cadence,{kind:"adaptive"});assert.equal(status.nextCheckAt,a.schedule!.dueAt);assert.equal(status.lastCheck,undefined);
 await send(x,"以后每隔45分钟复扫新增事项",ref);
 status=await projection();assert.deepEqual(status.cadence,{kind:"fixed",minutes:45});const initialDue=status.nextCheckAt;assert(initialDue>Date.now());
 const original=await store.object("rsi-matter-grant",a.id),pauseToken=status;
 await control(status,"pause");await control(pauseToken,"pause");status=await projection();
 assert.equal(status.state,"paused");assert.equal(status.nextCheckAt,undefined);assert(status.controls.resume);
 assert.equal((await x.employee.findTask(a.id))?.schedule?.dueAt,initialDue);assert.deepEqual(await store.object("rsi-matter-grant",a.id),original);
 const member=await app.auth.add({username:"rsi-status-member",password:"synthetic-member-password",role:"operator"});
 await changeShare(x.employee,owner,{userId:member.id,access:"use",settings:true});
 const h={Origin:origin,"Content-Type":"application/json"};await call("/auth/login",{username:"rsi-status-member",password:"synthetic-member-password"},200,h);
 await control(status,"resume",403,h);const shared=await call(x.base+"/active-intents",undefined,200,h);assert(!shared.cards.some((c:any)=>c.task===a.id));
 await call(second.base+"/rsi-control",{plan:a.id,matter:a.matterId,token:status.controls.token,action:"resume"},409);
 t.mock.timers.enable({apis:["Date"],now:Date.now()});const tick=async(at=Date.now())=>{assert(at>=Date.now());t.mock.timers.setTime(at);await x.employee.tick(at);};
 const drained=async()=>{assert(await x.employee.waitIdle(10000),"workers drained")};
 const scanIds=new Set<string>(),workIds=new Set<string>();let workEntered=false,releaseWork!:()=>void;
 const hold=new Promise<void>(r=>releaseWork=r);
 engine.providers.chat=async(_model,_system,history,tools,sig,_emit,thread)=>{
  const session=thread?await store.session(thread):undefined,task=session?.taskId?await x.employee.findTask(session.taskId):undefined;
  if(!task){model++;return {role:"assistant",text:"普通对话。"};}
  assert.equal(task.rsi?.planId,a.id);
  if(task.rsi?.kind==="scan"){
   scanIds.add(task.id);
   assert.deepEqual(tools.map(d=>d.name),["observe"]);
   return {role:"assistant",calls:[{id:"observation-"+task.id,name:"observe",arguments:scanIds.size===1?
    {decision:"work",source:"owner",goal:"补全索引",acceptance:"能够查到 A",reason:"缺少记录"}:
    {decision:"idle",reason:"没有读取到外部记录"}}]};
  }
  workIds.add(task.id);workEntered=true;await hold;sig?.throwIfAborted();
  if(tools.some(d=>d.name==="task_complete")&&!history.some(m=>m.role==="tool"&&m.callId==="status-complete"))return {role:"assistant",text:"本地合成核对完成。",calls:[{id:"status-complete",name:"task_complete",arguments:{summary:"本地合成核对完成。",evidence:"仅验证本机调度和交付，无外部操作。",deliverableRefs:[]}}]};
  return {role:"assistant",text:"核对完成。"};
 };
 try{
  await tick(initialDue-1);await drained();assert.equal(scanIds.size,0);
  const paused=await projection();await control(paused,"resume");await control(pauseToken,"pause",409);assert.equal((await projection()).nextCheckAt,initialDue);
  await tick(initialDue);await drained();assert.equal(scanIds.size,1);
  const afterScan=await projection();assert.equal(afterScan.state,"working");assert.equal(afterScan.nextCheckAt,undefined);assert.equal(afterScan.lastCheck?.outcome,"found");assert.equal(afterScan.lastCheck?.count,1);assert.equal(afterScan.focus?.next,"能够查到 A");
  assert.equal(afterScan.goalGap,"补全索引");
  assert.deepEqual(afterScan.progress,[{acceptance:"能够查到 A",state:"等待调度"}]);
  const update={plan:a.id,matter:a.matterId,token:afterScan.controls.token,action:"supplement",text:"先核查日志 A，再处理其他资料"};
  await call(x.base+"/rsi-control",update,403,h);
  await call(x.base+"/rsi-control",update);
  await call(x.base+"/rsi-control",update,409);
  const updated=(await x.employee.state()).tasks.filter(t=>t.rsi?.kind==="work");
  assert.equal(updated.length,1);
  assert.match(updated[0].answer||"",/先核查日志 A/);
  await tick();const end=performance.now()+10000;while(!workEntered&&performance.now()<end)await new Promise(r=>setTimeout(r,10));assert(workEntered);
  const working=await projection();assert.equal(working.state,"working");assert.equal(working.nextCheckAt,undefined);
  // In-flight fixed work may only set an internal polling wake; never display it.
  const pendingDue=(await x.employee.findTask(a.id))!.schedule!.dueAt;
  await tick(pendingDue);const inFlight=await projection();assert.equal(inFlight.state,"working");assert.equal(inFlight.nextCheckAt,undefined);
  assert.equal((await x.employee.findTask(a.id))!.schedule!.dueAt,Date.now()+2*60_000);
  // Pause the in-flight task. The same work/session is queued, not stopped.
  await control(working,"pause");assert.equal((await projection()).state,"paused");
  releaseWork();await drained();const workId=[...workIds][0];
  const pausedWork=await x.employee.findTask(workId);assert.equal(pausedWork?.status,"queued");assert.equal(workIds.size,1);
  await control(await projection(),"resume");await tick();await drained();
  const finished=await x.employee.findTask(workId);assert.equal(finished?.status,"done",JSON.stringify({reason:finished?.result,recovery:finished?.recovery,status:finished?.status}));assert.equal(workIds.size,1);
  const idle=await projection();assert.equal(idle.state,"waiting_scan");assert.equal(idle.nextCheckAt,(await x.employee.findTask(workId))!.finishedAt!+45*60_000);
  const messagesBefore=(await store.messages((await x.employee.profile()).chatSession!)).length;
  await tick(idle.nextCheckAt);await drained();assert.equal(scanIds.size,2);
  const empty=await projection();assert.equal(empty.lastCheck?.outcome,"blocked","no source is not evidence of an empty queue");assert.equal(empty.lastCheck?.count,0);assert.equal(empty.nextCheckAt,Date.now()+45*60_000);
  assert.equal((await store.messages((await x.employee.profile()).chatSession!)).length,messagesBefore,"quiet scan sends no extra chat message");
  await call(x.base+"/control",{action:"settings",rsiEnabled:false});assert.equal((await projection()).state,"global_off");
  await call(x.base+"/control",{action:"settings",rsiEnabled:true});const live=await projection();assert.equal(live.state,"waiting_scan");
  await control(live,"stop");await control(live,"stop");assert.equal((await projection()).state,"stopped");
  await tick(Date.now()+86400000);await drained();assert.equal(scanIds.size,2);
  assert.equal((await second.employee.findTask(b.id))?.status,"deferred","sibling BOT is unchanged");
  const revoked=await bot("权限撤回");await send(revoked,"持续检查测试日志");const [r]=await plans(revoked);
  await store.run("UPDATE web_users SET disabled=1 WHERE id=?",owner.id);
  try{await revoked.employee.tick(Date.now());assert.equal((await revoked.employee.findTask(r.id))?.status,"stopped");}
  finally{await store.run("UPDATE web_users SET disabled=0 WHERE id=?",owner.id);}
  const denied=await call(revoked.base+"/tasks/"+r.id+"/matter-feed?lane=timeline");
  assert.equal(denied.rsiStatuses[0].state,"authority_invalid");assert.equal(denied.rsiStatuses[0].controls,undefined);
  await writeFile(join(dir,"job-41.json"),JSON.stringify({id:41,state:"pending"}));
  const decision=await bot("用户决策");
  await send(decision,"持续检查测试日志");
  const [d]=await plans(decision);
  let turns=0;
  const advance=async()=>{await decision.employee.tick(Date.now());assert(await decision.employee.waitIdle(10000));};
  engine.providers.chat=async(_m,_s,_h,defs)=>{
   turns++;
   if(defs.some(t=>t.name==="observe"))return {role:"assistant",calls:[{id:"question",name:"observe",arguments:{
     decision:"ask",reason:"核对范围需要用户选择",question:"请确认这次统计范围。"}}]};
   if(turns===2)return {role:"assistant",calls:[{id:"check",name:"read",arguments:{path:join(dir,"job-41.json")}}]};
   if(turns===3)return {role:"assistant",calls:[{id:"external",name:"task_wait",arguments:{checkpoint:"核对上游日志导出任务 41 的结果，不重发。"}}]};
   return {role:"assistant",calls:[{id:"approve",name:"task_request_approval",arguments:{request:"是否允许将日志发到指定的外部测试邮箱？"}}]};
  };
  await advance();await advance();
  const items=async()=>(await decision.employee.state()).tasks.filter(t=>t.rsi?.kind==="work");
  const [q]=await items();
  assert.equal(q?.status,"waiting",JSON.stringify([q?.status,q?.result,q?.waiting]));
  assert.equal(turns,1);
  const path=decision.base+"/tasks/"+d.id+"/matter-decisions?task="+q.id+"&current=1";
  const current=await call(path),card=current.cards.find((c:any)=>c.current&&c.task===q.id);
  assert(card?.decision,JSON.stringify(current));
  await call(decision.base+"/control",{id:q.id,action:"answer",text:"仅核对今天的结果",expectedPrompt:assistPromptKey(card.decision.task),
   matterDecision:{matter:current.matterId,anchor:d.id,event:card.key,binding:card.decision.binding}});
  await advance();const [deferred]=await items();
  assert.equal(deferred.status,"deferred",JSON.stringify([deferred.status,deferred.result]));
  assert.equal(deferred.workSession,q.workSession);assert.equal(turns,3);
  t.mock.timers.setTime(deferred.nextCheckAt!);await advance();
  const [approval]=await items();assert.equal(approval.status,"approval");
  const pending=await call(path),permission=pending.cards.find((c:any)=>c.current&&c.task===q.id);
  assert(permission?.decision);
  await call(decision.base+"/control",{id:q.id,action:"approve",approved:false,
   matterDecision:{matter:pending.matterId,anchor:d.id,event:permission.key,binding:permission.decision.binding}});
  assert.equal((await items())[0].status,"cancelled");
  assert.equal((await items()).length,1);assert.equal(turns,4);
  // Five independent grants may claim slots together. A single grant
  // cannot fill the queue. The maintenance retry is not a promise.
  const cap=await bot("资源等待");
  for(const label of ["任务队列","服务日志","测试日志","报表目录","资料索引","运行日志"])await send(cap,"持续检查"+label);
  const capPlans=await plans(cap),first=capPlans.find(p=>p.text==="持续检查任务队列")!,later=capPlans.find(p=>p.text==="持续检查运行日志")!;
  assert.equal(capPlans.length,6);
  assert(first&&later);
  await send(cap,"以后每隔45分钟检查一次",{matterId:later.matterId!,anchorTaskId:later.id});
  let capRelease!:()=>void;const capHold=new Promise<void>(r=>capRelease=r);const capStarted=new Set<string>();
  engine.providers.chat=async(_m,_s,history,tools,sig,_emit,thread)=>{
   const session=thread&&await store.session(thread);const task=session&&session.taskId&&await cap.employee.findTask(session.taskId);
   if(!task)return {role:"assistant",text:"普通对话。"};
   if(task.rsi?.kind==="scan"){
    capStarted.add(task.rsi.planId);
    return {role:"assistant",calls:[{id:"capacity-"+task.id,name:"observe",arguments:{decision:"work",source:"owner",goal:"核实本地资源",reason:"核查记录",acceptance:"有记录"}}]};
   }
   await capHold;sig?.throwIfAborted();
   if(tools.some(d=>d.name==="task_complete")&&!history.some(m=>m.role==="tool"&&m.callId==="capacity-complete"))return {role:"assistant",text:"本地合成核对完成。",calls:[{id:"capacity-complete",name:"task_complete",arguments:{summary:"本地合成核对完成。",evidence:"仅验证本机调度和交付，无外部操作。",deliverableRefs:[]}}]};
   return {role:"assistant",text:"核对完成。"};
  };
  try{
   await cap.employee.tick(Date.now());assert(await cap.employee.waitIdle(10000));
   const claimed=(await cap.employee.state({runs:false})).tasks.filter(t=>t.rsi?.kind==="work");
   assert.equal(claimed.length,5);
   assert.equal(new Set(claimed.map(w=>w.rsi!.planId)).size,5);
   const laterDue=(await cap.employee.findTask(later.id))!.schedule!.dueAt;
   t.mock.timers.setTime(laterDue);await cap.employee.tick(laterDue);
   const capFeed=await call(cap.base+"/tasks/"+later.id+"/matter-feed?lane=timeline"),review=capFeed.rsiStatuses[0];
   assert.equal(review.state,"waiting_capacity");assert.equal(review.nextCheckAt,undefined);assert(!capStarted.has(later.id));
   assert.equal((await cap.employee.findTask(later.id))!.schedule!.dueAt,Date.now()+10*60_000);
  }finally{capRelease();assert(await cap.employee.waitIdle(10000));}
  const sibling=await call(second.base+"/tasks/"+b.id+"/matter-feed?lane=timeline");
  const s=sibling.rsiStatuses[0];
  await call(second.base+"/rsi-control",{plan:s.plan,matter:s.matter,token:s.controls.token,action:"pause"});
  const durable=await second.employee.findTask(b.id);assert(durable?.rsi?.control?.paused);
 }finally{releaseWork();await drained();}
 await t.test("ordinary ongoing sources resume after unavailable and do not loop on completion",async()=>{
  for(const [file,objective] of [["audit.log","持续核对本地记录"],["report.data","持续核对指定数据"],["git.data","持续改进私有仓库 github.com/example/test，依据"]]){
   const path=join(dir,file),ordinary=file==="audit.log",quality=file==="git.data";
   const check=await bot("定期核实 "+file);
   await check.employee.chat(owner.id);
   await call(check.base+"/control",{action:"settings",rsiEnabled:true,instruction:objective+" "+path});
   const plan=async()=>(await plans(check))[0],grant=await plan();
   const works=async()=>(await check.employee.state()).tasks.filter(t=>t.rsi?.kind==="work");
   const step=async(due=false)=>{
    const at=due?Math.max(Date.now(),(await plan()).schedule!.dueAt):Date.now();
    t.mock.timers.setTime(at);await check.employee.tick(at,{maxClaim:1});assert(await check.employee.waitIdle(10000));
   };
   let scans=0,turns=0,unavailable=false;
   const reads:string[]=[];
   engine.providers.chat=async(_m,_s,history,defs,_sig,_emit,key,_cache,_defer,_scope,scene)=>{
    if(scene==="planner")return {role:"assistant",model:_m.selection,text:JSON.stringify({approach:"读取本地证据，核实变化。",
      criteria:[{decision:"检查本地记录",acceptance:"实读文件并引用读取回执"}]})};
    if(scene==="verifier"){
     const start=history.findLastIndex(r=>r.role==="user"&&!r.runtime);
     if(!history.slice(start+1).some(r=>r.role==="tool"&&r.name==="read"&&!r.error))
      return {role:"assistant",calls:[{id:"verify",name:"read",arguments:{path}}]};
     return {role:"assistant",model:_m.selection,text:JSON.stringify({findings:[{id:"D1",status:"aligned",note:"文件可读取。",refs:["verifier_read"]}]})};
    }
    assert(++turns<20,file+" "+JSON.stringify(history.at(-1)).slice(0,450));
    if(defs.some(t=>t.name==="observe")){
     scans++;
     assert(!history.at(-1)?.text?.includes("internal-marker"));
     return {role:"assistant",calls:[{id:"scan-"+scans,name:"observe",arguments:unavailable?
      {decision:"unavailable",reason:"无法核实"}:
      {decision:"work",source:"owner",goal:scans===1?"核实原始记录":"核对后续差异",reason:"核实指定记录",acceptance:"有实际读取回执"}}]};
    }
    const rows=await store.messages(key!);
    const read=rows.find(r=>r.role==="tool"&&r.callId==="input"&&!r.error);
    if(!read)return {role:"assistant",calls:[{id:"input",name:"read",arguments:{path}}]};
    const report=rows.find(r=>r.role==="assistant"&&r.text==="已核查指定文件。"&&r.model);
    if(!report){
     reads.push(JSON.stringify(read));
     return {role:"assistant",text:"已核查指定文件。",model:"p/m",calls:[{id:"progress",name:"task_progress",arguments:{message:"已核实"}}]};
    }
    return {role:"assistant",calls:[{id:"done",name:"task_complete",arguments:{summary:"已核查指定文件。",evidence:"main#"+read.seq,deliverableRefs:[report.seq]}}]};
   };
   await writeFile(path,"internal-marker A\n");await step(true);await step();
   assert.equal((await works())[0]?.status,"done",file+" "+(await works())[0]?.result);
   assert.equal(reads.length,1);assert.match(reads[0],/internal-marker A/);
   if(!quality){
    await step(true);assert.equal((await works()).length,1,"no immediate replay on completion");
    unavailable=true;await step(true);
    const unknown=await plan();assert.equal(unknown.rsi?.lastCheck?.outcome,"blocked");assert(!unknown.rsi?.quietSource);
    const before=scans;await step(true);assert.equal(scans,before+1,"incomplete observation must not suppress the next due scan");
    unavailable=false;
   }
   await writeFile(path,"internal-marker A\nnew B\n");await step(true);
   const jobs=await works();assert.equal(jobs.length,2,file+" "+JSON.stringify((await plan()).rsi?.lastCheck));
   assert.equal(jobs[1].rsi?.planId,grant.id);assert.equal(jobs[1].rsi?.basis?.kind,ordinary?"file":"review");
   assert.notEqual(jobs[1].key,jobs[0].key);await step();
   assert.equal((await works())[1].status,"done");assert.match(reads[1],/new B/);
   await step(true);assert.equal((await works()).length,2,"a review cannot trigger an immediate review loop");
   if(ordinary){
    unavailable=true;await step(true);assert.equal((await plan()).rsi?.lastCheck?.outcome,"blocked");
    const before=scans;
    unavailable=false;await writeFile(path,"internal-marker A\nnew B\nnew C\n");await step(true);
    assert.equal(scans,before+1);await step();assert.match(reads[2],/new C/);
    assert.equal((await works()).filter(t=>t.status==="done").length,3);
   }
  }
 });
 await t.test("a verified write can close the source, write its report and deliver in the same ordinary session",async()=>{
  const check=await bot("同一工作核查和交付");
  const path=join(dir,"records.json"),out=join(dir,"verified.txt"),summary="清单 A 已核实关闭，报告已读回。";
  const open=JSON.stringify([{id:"A",state:"open",version:1}]);
  const closed=JSON.stringify([{id:"A",state:"closed",version:2}]);
  await writeFile(path,open);await check.employee.chat(owner.id);
  await call(check.base+"/control",{action:"settings",rsiEnabled:true,instruction:"持续检查 "+path+"，核实项目后关闭，写报告 "+out+" 并读回两份文件"});
  const [grant]=await plans(check);let turns=0;
  const issue=(id:string,name:string,args:Record<string,unknown>)=>({role:"assistant" as const,calls:[{id,name,arguments:args}]});
  engine.providers.chat=async(_m,_s,_rows,defs,_sig,_emit,key)=>{
   assert(++turns<13);
   if(defs.some(t=>t.name==="observe"))return issue("scan","observe",{decision:"work",source:"s1",goal:"核实并关闭 A 后写报告",reason:"A 开放",acceptance:"核对两个文件"});
   const rows=await store.messages(key!);
   const ok=(id:string)=>rows.find(r=>r.role==="tool"&&r.callId===id&&!r.error);
   if(!ok("before"))return issue("before","read",{path});
   if(!ok("close"))return issue("close","write",{_workKind:"general",path,content:closed});
   if(!ok("after"))return issue("after","read",{path});
   assert.match(ok("after")!.text!,/closed/);
   if(!ok("save"))return issue("save","write",{_workKind:"general",path:out,content:"A 已关闭。"});
   if(!ok("read-report"))return issue("read-report","read",{path:out});
   assert.match(ok("read-report")!.text!,/A 已关闭/);
   if(!ok("verify"))return issue("verify","bash",{_workKind:"general",command:"cat "+out});
   assert.match(ok("verify")!.text!,/A 已关闭/);
   const report=rows.find(r=>r.role==="assistant"&&r.text===summary&&r.model);
   if(!report)return {...issue("progress","task_progress",{message:"已核查"}),model:"p/m",text:summary};
   return issue("complete","task_complete",{summary,evidence:"main#"+ok("before")!.seq,deliverableRefs:[report.seq]});
  };
  for(let n=0;n<2;n++){
   await check.employee.tick(Date.now(),{maxClaim:1});assert(await check.employee.waitIdle(10000));
  }
  const jobs=(await check.employee.state()).tasks.filter(t=>t.rsi?.kind==="work");
  assert.equal(jobs.length,1);const [w]=jobs;
  assert.equal(w.status,"done",JSON.stringify((await store.messages(w.workSession!)).filter(m=>m.role==="tool").slice(-5).map(m=>[m.name,m.error,m.text?.slice(0,380)])));assert.equal(w.rsi?.planId,grant.id);
  assert.equal(w.rsi?.basis?.version,"1","dispatch identity is immutable");
  assert.equal(w.deliveryVersions?.length,1);assert.equal(w.deliveryReviewStatus,"host_checked");
  assert.equal(await readFile(path,"utf8"),closed);assert.equal(await readFile(out,"utf8"),"A 已关闭。");
  const effects=(await store.messages(w.workSession!)).filter(m=>m.role==="tool"&&m.name==="write");
  assert.deepEqual(effects.map(m=>m.callId),["close","save"]);assert(!effects.some(m=>m.error));
  // A new work on this very grant sees A reopened at version 3. Restoring
  // identical bytes from work 1 cannot lend its old write receipt to work 2.
  const reopened=JSON.stringify([{id:"A",state:"open",version:3}]);
  await writeFile(path,reopened);
  let workers=0;
  engine.providers.chat=async(_m,_s,_rows,defs)=>{
   if(defs.some(t=>t.name==="observe"))return issue("rescan","observe",{decision:"work",source:"s1",goal:"核查重新打开的 A",reason:"A 再次开放",acceptance:"重新核实状态"});
   ++workers;throw Error("stale queued work cannot use a past receipt");
  };
  await check.employee.tick(Date.now(),{maxClaim:1});assert(await check.employee.waitIdle(10000));
  await writeFile(path,closed);
  await check.employee.tick(Date.now(),{maxClaim:1});assert(await check.employee.waitIdle(10000));
  const work=(await check.employee.state()).tasks.filter(t=>t.rsi?.kind==="work");
  assert.equal(work.length,2);const second=work.find(t=>t.id!==w.id)!;
  assert.equal(second.rsi?.basis?.version,"3");assert.equal(second.rsi?.planId,grant.id);
  assert.equal(workers,0);assert.equal(second.status,"cancelled");assert(!second.deliveryVersions?.length);
  assert.equal(await readFile(out,"utf8"),"A 已关闭。");
 });

 await t.test("full contents at dispatch and first claim fence stale work and keep the same grant available",async()=>{
  const check=await bot("启动前复核"),path=join(dir,"amount.json");
  const amount=(value:number)=>writeFile(path,JSON.stringify({items:[{id:"A",version:1,state:"open",title:"核对",amount:value}]}));
  await amount(10);await check.employee.chat(owner.id);
  await call(check.base+"/control",{action:"settings",rsiEnabled:true,instruction:"持续检查 "+path+" 的实际金额"});
  const [grant]=await plans(check);
  const jobs=async()=>(await check.employee.state()).tasks.filter(t=>t.rsi?.kind==="work");
  const step=async()=>{await check.employee.tick(Date.now(),{maxClaim:1});assert(await check.employee.waitIdle(10000));};
  let observations=0,workers=0;
  engine.providers.chat=async(_m,_s,rows,defs)=>{
   if(defs.some(t=>t.name==="observe")){
    assert.match(rows.at(-1)?.text||"",/"object":"A"/);
    assert(!rows.at(-1)?.text?.includes('"amount":'));
    if(++observations===1)await amount(99);
    return {role:"assistant",calls:[{id:"s"+observations,name:"observe",arguments:{decision:"work",source:"s1",goal:"核实 A",reason:"核对金额",acceptance:"有实读凭据"}}]};
   }
   ++workers;throw Error("the source changed before startup");
  };
  await step();assert.equal((await jobs()).length,0,"amount changed while scout was responding");
  await step();const [original]=await jobs();assert.equal(original.rsi?.discovery?.state,"queued");
  await amount(37);await step();
  const [stale]=await jobs();assert.equal(stale.status,"cancelled");assert.equal(workers,0);
  assert.equal(stale.rsi?.discovery?.state,"stale");assert(!stale.deliveryVersions?.length);
  await step();const work=await jobs();assert.equal(work.length,2);
  assert.equal(work.filter(w=>w.status==="queued").length,1);
  assert(work.every(w=>w.rsi?.planId===grant.id&&w.rsi.basis?.object==="A"));
  await unlink(path);await step();
  assert((await jobs()).every(w=>w.status==="cancelled"&&!w.deliveryVersions?.length));
  assert.equal(workers,0);assert.equal(observations,3);
  assert((await plans(check))[0].schedule!.dueAt>Date.now(),"continuous churn backs off");
 });

 await t.test("ordinary Bash and owner-approved continuation both finish the report on the same work",async()=>{
  for(const mode of ["bash","answer"]){
   const check=await bot("报告"+mode),path=join(dir,mode+".json"),out=join(dir,mode+"-report.txt");
   const closed=JSON.stringify([{id:"A",version:2,state:"closed"}]);
   await writeFile(path,JSON.stringify([{id:"A",version:1,state:"open"}]));await check.employee.chat(owner.id);
   await call(check.base+"/control",{action:"settings",rsiEnabled:true,instruction:"持续检查 "+path+"，允许 Shell 或文件工具关闭 A 并写报告 "+out+" 后核验"});
   const [grant]=await plans(check);
   const step=async()=>{await check.employee.tick(Date.now(),{maxClaim:1});assert(await check.employee.waitIdle(10000));};
   const jobs=async()=>(await check.employee.state()).tasks.filter(t=>t.rsi?.kind==="work");
   const issue=(id:string,name:string,args:Record<string,unknown>)=>({role:"assistant" as const,calls:[{id,name,arguments:args}]});
   const summary="已核实 A 关闭并读回报告。";
   let turns=0;
   engine.providers.chat=async(_m,_s,_rows,defs,_sig,_emit,key)=>{
    assert(++turns<14);
    if(defs.some(t=>t.name==="observe"))return issue("select","observe",{decision:"work",source:"s1",goal:"核实并关闭 A 后写报告",reason:"A 开放",acceptance:"确认两份文件"});
    const rows=await store.messages(key!);
    const ok=(id:string)=>rows.find(r=>r.role==="tool"&&r.callId===id&&!r.error);
    if(!ok("initial"))return issue("initial","read",{path});
    assert.match(ok("initial")!.text!,/open/);
    if(!ok("close"))return mode==="bash"?issue("close","bash",{_workKind:"general",command:"printf '%s' '"+closed+"' > '"+path+"'"}):
      issue("close","write",{_workKind:"general",path,content:closed});
    if(!ok("source"))return issue("source","read",{path});
    assert.match(ok("source")!.text!,/closed/);
    if(mode==="answer"&&!ok("hold"))return issue("hold","task_ask_user",{question:"是否继续写报告？",options:[{label:"继续原报告"},{label:"停止"}]});
    // Reconcile after the owner answer, without replaying the operation.
    if(mode==="answer"){
     if(!ok("current"))return issue("current","read",{path});
     assert.match(ok("current")!.text!,/closed/);
    }
    if(!ok("save"))return issue("save","write",{_workKind:"general",path:out,content:"A 已关闭。"});
    if(!ok("read"))return issue("read","read",{path:out});
    assert.match(ok("read")!.text!,/A 已关闭/);
    const report=rows.find(r=>r.role==="assistant"&&r.text===summary&&r.model);
    if(!report)return {...issue("progress","task_progress",{message:"已核查"}),model:"p/m",text:summary};
    return issue("finish","task_complete",{summary,evidence:"main#"+ok("initial")!.seq,deliverableRefs:[report.seq]});
   };
   await step();await step();
   const [original]=await jobs();
   if(mode==="answer"){
    assert.equal(original.status,"waiting");assert.equal(original.rsi?.discovery?.state,"started");
    const actual=await call(check.base+"/tasks/"+grant.id+"/matter-decisions?task="+original.id+"&current=1");
    const card=actual.cards.find((c:any)=>c.current&&c.task===original.id);assert(card?.decision);
    await call(check.base+"/control",{id:original.id,action:"answer",text:"继续原报告",expectedPrompt:assistPromptKey(card.decision.task),
      matterDecision:{matter:actual.matterId,anchor:grant.id,event:card.key,binding:card.decision.binding}});
    await step();
   }
   const work=await jobs();assert.equal(work.length,1);const [done]=work;
   assert.equal(done.id,original.id);assert.equal(done.workSession,original.workSession);assert.equal(done.rsi?.planId,grant.id);
   const rows=await store.messages(done.workSession!);
   assert.equal(done.status,"done",JSON.stringify(rows.filter(m=>m.role==="tool").slice(-4).map(r=>[r.name,r.error,r.text?.slice(0,300)])));
   assert.equal(done.deliveryReviewStatus,"host_checked");
   assert.deepEqual(rows.filter(r=>r.role==="tool"&&["close","save"].includes(r.callId!)).map(r=>r.callId),["close","save"]);
   assert.equal(await readFile(path,"utf8"),closed);assert.equal(await readFile(out,"utf8"),"A 已关闭。");
  }
 });
 await t.test("checklist work follows actual rows, including a same-version change, without repeating a sibling or a reformat",async()=>{
  const check=await bot("清单内容核对"),path=join(dir,"prices.json");
  const item=(id:string,amount:number)=>({id,version:1,state:"open",title:"条目 "+id,amount,detail:{unit:"元",parts:[1,2]}});
  const a=item("A",10),b=item("B",20);
  const write=(...items:unknown[])=>writeFile(path,JSON.stringify({items}));
  await write(a,b);await check.employee.chat(owner.id);
  await call(check.base+"/control",{action:"settings",rsiEnabled:true,instruction:"持续核对本地清单 "+path+" 的实际金额，内容变化后检查新金额"});
  const plan=async()=>(await plans(check))[0],grant=await plan();
  const works=async()=>(await check.employee.state()).tasks.filter(t=>t.rsi?.kind==="work");
  const step=async()=>{
   const at=Math.max(Date.now(),(await plan()).schedule!.dueAt);
   t.mock.timers.setTime(at);await check.employee.tick(at,{maxClaim:1});assert(await check.employee.waitIdle(10000));
  };
  let choose="A",scans=0;
  const values:string[]=[],handled:Record<string,boolean>[]=[];
  const issue=(id:string,name:string,args:Record<string,unknown>)=>({role:"assistant" as const,calls:[{id,name,arguments:args}]});
  engine.providers.chat=async(_m,_s,history,defs,_sig,_emit,key)=>{
   if(defs.some(t=>t.name==="observe")){
    const text=history.at(-1)!.text!;
    const {sources}=JSON.parse(text.slice(text.indexOf("{"))) as {sources:{object:string;handled:boolean;ref:string}[]};
    assert(!text.includes('"row":')&&!text.includes('"amount":'));
    handled.push(Object.fromEntries(sources.filter(s=>s.ref!=="owner").map(s=>[s.object,s.handled])));
    const source=sources.find(s=>s.object===choose)!.ref;
    return issue("select"+(++scans),"observe",{decision:"work",source,reason:"原清单待核查",goal:"实读 "+choose+" 金额",acceptance:"实读后交付金额"});
   }
   const rows=await store.messages(key!);
   const receipt=rows.find(r=>r.role==="tool"&&r.callId==="input"&&!r.error);
   if(!receipt)return issue("input","read",{path});
   const contents=JSON.parse(receipt.text!.replace(/^\d+\|/gm,""));
   const value=choose+"="+contents.items.find((x:{id:string})=>x.id===choose).amount;
   const summary="核对金额 "+value+" 元。";
   const report=rows.find(r=>r.role==="assistant"&&r.text===summary&&r.model);
   if(!report){values.push(value);return {...issue("progress","task_progress",{message:"已核实"}),model:"p/m",text:summary};}
   return issue("done","task_complete",{summary,evidence:"main#"+receipt.seq,deliverableRefs:[report.seq]});
  };
  const inspect=async(id:string,expected:Record<string,boolean>,run=false)=>{
   choose=id;const before=(await works()).length;
   await step();assert.deepEqual(handled.at(-1),expected);
   const jobs=await works();assert.equal(jobs.length,before+Number(run));
   if(!run)return;
   const [fresh]=jobs.filter(w=>w.status==="queued");
   assert.equal(fresh.rsi?.basis?.object,id);assert.equal(fresh.rsi?.planId,grant.id);
   assert.equal(fresh.rsi?.basis?.version,"1");const edge=await store.object<{plan:string}>("rsi-matter-work",fresh.id);
   assert.equal(edge?.plan,grant.id);
   assert(fresh.rsi?.discovery?.row);assert(!fresh.rsi.basis.row);
   await check.employee.tick(Date.now(),{maxClaim:1});assert(await check.employee.waitIdle(10000));
   const done=await check.employee.findTask(fresh.id);
   assert.equal(done?.status,"done",done?.result);assert.equal(done?.deliveryReviewStatus,"host_checked");
  };
  await inspect("A",{A:false,B:false},true);
  await inspect("A",{A:true,B:false});
  const reordered={detail:{parts:[1,2],unit:"元"},amount:10,title:"条目 A",state:"open",version:1,id:"A"};
  await writeFile(path,JSON.stringify({items:[b,reordered]},null,2));
  await inspect("A",{A:true,B:false});
  await inspect("B",{A:true,B:false},true);
  const newB=item("B",21);await write(a,newB);
  await inspect("A",{A:true,B:false});
  await inspect("B",{A:true,B:false},true);
  await write(item("A",99),newB);
  await inspect("A",{A:false,B:true},true);
  await inspect("A",{A:true,B:true});
  await write(a,newB);await inspect("A",{A:true,B:true});
  assert.deepEqual(values,["A=10","B=20","B=21","A=99"]);
  const jobs=await works();assert.equal(new Set(jobs.map(w=>w.key)).size,4);
  const feed=await call(check.base+"/tasks/"+grant.id+"/matter-feed?lane=timeline");
  assert.equal(feed.rsiStatuses[0].matter,grant.matterId);assert.equal(feed.rsiStatuses[0].plan,grant.id);
  // Shape of a pre-row receipt. Its first verified comparison point belongs
  // to the plan. Neither history nor the old delivery is rewritten.
  const old=jobs.find(w=>w.summary?.includes("B=21"))!;
  await check.employee.updateTask(old.id,t=>{delete t.rsi!.discovery!.row;});
  const saved=await check.employee.findTask(old.id);
  await inspect("B",{A:true,B:true});
  assert.equal((await plan()).rsi?.legacyRows?.[old.id],old.rsi!.discovery!.row);
  await write(a,item("B",22));await inspect("B",{A:true,B:false},true);
  assert.deepEqual(await check.employee.findTask(old.id),saved);
  assert.deepEqual(values,["A=10","B=20","B=21","A=99","B=22"]);
 });
 // Persistence and scheduler fencing survive an actual DB close/reopen.
 const originalSibling=await second.employee.findTask(b.id);const fence=originalSibling!.rsi!.control;
 await stop!();stop=undefined;
 const fresh=await Store.open(db),next=await Engine.create(fresh,new Catalog(fresh,new Subscriptions(fresh,"")),new Chrome(fresh,new ChromeBridge(),""));
 next.employee.closed=true;stop=async()=>{await next.close();await fresh.close();};
 const restarted=await next.employee.for(second.profile.id);
 next.providers.chat=async()=>{throw Error("paused grant must not reach model");};
 await restarted.tick(Date.now()+86400000);assert(await restarted.waitIdle(10000));
 const restored=await restarted.findTask(b.id);assert.deepEqual(restored?.rsi?.control,fence);assert.equal(restored?.scheduleStats?.totalRuns??0,0);
});
