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
 const env={DB_TYPE:"sqlite",VEGA_DB:db,VEGA_TOKEN:setupToken,VEGA_WORKSPACE_ROOT:dir,VEGA_PUBLIC_URL:origin,VEGA_CLOUD_ISOLATION:"0"};
 const previous=new Map(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
 let stop:(()=>Promise<void>)|undefined;
 t.after(async()=>{const errors:unknown[]=[];try{http.closeAllConnections();await new Promise<void>((ok,no)=>http.close(e=>e?no(e):ok()));}catch(e){errors.push(e);}
  try{await stop?.();}catch(e){errors.push(e);}finally{for(const[k,v]of previous)v===undefined?delete process.env[k]:process.env[k]=v;}
  if(errors.length)throw new AggregateError(errors,"fixture cleanup failed");await rm(dir,{recursive:true,force:true});});
 t.mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:Date.now()}));t.mock.method(ChromeBridge.prototype,"start",async()=>{});t.mock.method(HeadlessBrowser.prototype,"start",async()=>{});
 const app=await initialize("",""),{engine,store}=app;engine.employee.closed=true;stop=createShutdownLifecycle(app,{disabled:true}).closeAll;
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
   if(scanIds.size===1&&!history.some(m=>m.role==="tool"&&m.callId==="status-create"))return {role:"assistant",calls:[{id:"status-create",name:"employee_task_create",arguments:{instructions:"核对本地合成项目 A",dedupeKey:"local-status-item-a",objective:{acceptance:"能够查到 A",reason:"缺少记录"}}}]};
   assert(tools.some(d=>d.name==="rsi_checkpoint"));
   return {role:"assistant",calls:[{id:"checkpoint-"+task.id,name:"rsi_checkpoint",arguments:{
    state:scanIds.size===1?"review":"idle",focus:"补全索引",observation:"已核对索引",next:"复查索引中未覆盖的记录"}}]};
  }
  workIds.add(task.id);workEntered=true;await hold;sig?.throwIfAborted();
  if(tools.some(d=>d.name==="task_complete")&&!history.some(m=>m.role==="tool"&&m.callId==="status-complete"))return {role:"assistant",text:"本地合成核对完成。",calls:[{id:"status-complete",name:"task_complete",arguments:{summary:"本地合成核对完成。",evidence:"仅验证本机调度和交付，无外部操作。",deliverableRefs:[]}}]};
  return {role:"assistant",text:"核对完成。"};
 };
 try{
  await tick(initialDue-1);await drained();assert.equal(scanIds.size,0);
  const paused=await projection();await control(paused,"resume");await control(pauseToken,"pause",409);assert.equal((await projection()).nextCheckAt,initialDue);
  await tick(initialDue);await drained();assert.equal(scanIds.size,1);
  const afterScan=await projection();assert.equal(afterScan.state,"working");assert.equal(afterScan.nextCheckAt,undefined);assert.equal(afterScan.lastCheck?.outcome,"found");assert.equal(afterScan.lastCheck?.count,1);assert.equal(afterScan.focus?.next,"复查索引中未覆盖的记录");
  assert.equal(afterScan.goalGap,"补全索引");
  assert.deepEqual(afterScan.progress,[{acceptance:"能够查到 A",state:"等待调度"}]);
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
  const empty=await projection();assert.equal(empty.lastCheck?.outcome,"empty");assert.equal(empty.lastCheck?.count,0);assert.equal(empty.nextCheckAt,Date.now()+45*60_000);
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
  // One BOT: a real scan creates five bound work items and fills the
  // scheduler ceiling. The second grant's maintenance retry (+10m) is not
  // a user-visible next-check promise.
  const cap=await bot("资源等待");await send(cap,"持续检查任务队列");await send(cap,"持续检查运行日志");
  const capPlans=await plans(cap),first=capPlans.find(p=>p.text==="持续检查任务队列")!,later=capPlans.find(p=>p.text==="持续检查运行日志")!;
  assert(first&&later);
  await send(cap,"以后每隔45分钟检查一次",{matterId:later.matterId!,anchorTaskId:later.id});
  let capRelease!:()=>void;const capHold=new Promise<void>(r=>capRelease=r);const capStarted=new Set<string>();
  engine.providers.chat=async(_m,_s,history,tools,sig,_emit,thread)=>{
   const session=thread&&await store.session(thread);const task=session&&session.taskId&&await cap.employee.findTask(session.taskId);
   if(!task)return {role:"assistant",text:"普通对话。"};
   if(task.rsi?.kind==="scan"){
    capStarted.add(task.rsi.planId);
    if(task.rsi.planId===first.id&&!history.some(m=>m.role==="tool"&&m.callId==="capacity-create-0"))return {role:"assistant",calls:Array.from({length:5},(_,i)=>({id:"capacity-create-"+i,name:"employee_task_create",arguments:{instructions:"核对本地合成资源 "+i,dedupeKey:"capacity-"+i}}))};
    return {role:"assistant",text:"没有其他合成工作。"};
   }
   await capHold;sig?.throwIfAborted();
   if(tools.some(d=>d.name==="task_complete")&&!history.some(m=>m.role==="tool"&&m.callId==="capacity-complete"))return {role:"assistant",text:"本地合成核对完成。",calls:[{id:"capacity-complete",name:"task_complete",arguments:{summary:"本地合成核对完成。",evidence:"仅验证本机调度和交付，无外部操作。",deliverableRefs:[]}}]};
   return {role:"assistant",text:"核对完成。"};
  };
  try{
   await cap.employee.tick(Date.now());assert(await cap.employee.waitIdle(10000));
   assert.equal((await cap.employee.state({runs:false})).tasks.filter(t=>t.rsi?.kind==="work"&&t.rsi.planId===first.id).length,5);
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
