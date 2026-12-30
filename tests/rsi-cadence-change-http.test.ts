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

test("owner changes the current RSI cadence without opening another grant", {timeout:60000},async t=>{
 const dir=await mkdtemp(join(tmpdir(),"vega-rsi-cadence-change-http-"));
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
 const x=await bot("周期更新");
 let model=0;engine.providers.chat=async()=>{model++;return {role:"assistant",text:"普通对话。"};};
 const dm=await send(x,"持续检查测试日志");const [a]=await plans(x);assert(a?.matterId);
 const ref={matterId:a.matterId,anchorTaskId:a.id};
 const originalGrant=await store.object("rsi-matter-grant",a.id);
 const plan=async()=>{const row=await x.employee.findTask(a.id);assert(row?.rsi&&row.schedule);return row;};
 const sameGrant=async()=>{const p=await plan();assert.equal((await plans(x)).length,1);assert.equal(p.id,a.id);assert.equal(p.text,a.text);assert.deepEqual(p.chatSource,a.chatSource);assert.deepEqual(p.rsi?.handoff,a.rsi?.handoff);assert.deepEqual(await store.object("rsi-matter-grant",a.id),originalGrant);return p;};
 const timing=async(minutes:number,revision:number)=>{const p=await sameGrant();assert.equal(p.schedule?.repeat?.kind==="interval"&&p.schedule.repeat.everyMinutes,minutes);assert.equal(p.rsi?.cadence?.revision,revision);assert.equal(p.rsi?.cadence?.intervalMinutes,minutes);assert.deepEqual(await store.object("rsi-cadence-current",p.id),p.rsi?.cadence);return p;};
 assert.equal(model,0);
 const feed=await call(x.base+"/tasks/"+a.id+"/matter-feed?lane=timeline");
 assert.equal(feed.canReply,true,"active owner may change cadence in the same matter");assert.equal(feed.replyMode,"rsi_cadence");
 const first="以后每隔45分钟复扫新增事项",id=messageId();
 await send(x,first,ref,200,id);const initial=await timing(45,1);assert.equal(initial.schedule?.dueAt,initial.rsi!.cadence!.at+45*60_000);
 await send(x,first,ref,200,id);await send(x,first,ref);assert.equal((await timing(45,1)).schedule?.dueAt,initial.schedule?.dueAt,"same period is idempotent, not a new timer");
 // Now the previous owner's genuine timing turn selects the same grant in DM.
 await send(x,"以后每隔60分钟检查一次");const current=await timing(60,2);
 await send(x,first,ref,200,id);assert.equal((await timing(60,2)).schedule?.dueAt,current.schedule?.dueAt,"old client retransmission cannot roll back a newer period");
 const intentResponse=await call(x.base+"/active-intents");const intent=intentResponse.cards.find((c:any)=>c.task===a.id);
 assert(intent&&intent.matter.id===a.matterId&&intent.title===a.text&&intent.text.includes("60 分钟")&&intent.version===3,"one current intent keeps original text, displays revised cadence");
 const intentExact=await call(x.base+"/active-intents?exact="+encodeURIComponent(intent.key));assert.equal(intentExact.card.key,intent.key);
 assert(intentExact.card.rsiGrant&&!intentExact.card.canCorrect,"owner grant is not editable model understanding");
 await call(x.base+"/active-intents/correct",{key:intent.key,slot:intent.slot,task:intent.task,matterId:intent.matter.id,anchorTaskId:intent.matter.anchor,revision:current.revision||0,fence:"0".repeat(64),text:"改为持续检查另一个仓库",clientMessageId:"rsi-forged-intent-correction-001"},409);
 await timing(60,2);

 assert((await store.messages(dm.id)).some(m=>m.role==="assistant"&&m.text?.includes("原委托的复扫周期为 60 分钟")));
 // True latest-human-turn race between evaluation and the transactional writer.
 const change=x.employee.changeRsiCadence.bind(x.employee);
 const late=t.mock.method(x.employee,"changeRsiCadence",async(...args:Parameters<typeof change>)=>{
   await store.append(dm.id,{role:"user",actorId:owner.id,text:"先别调整，确认一下。"});return change(...args);
 });try{await send(x,"复扫周期改为75分钟",ref);}finally{late.mock.restore();}await timing(60,2);
 // Deliberately inject a stale positive revision at the actual writer entry;
 // the HTTP source is genuine, but the expected version is no longer valid.
 const stale=t.mock.method(x.employee,"changeRsiCadence",async(...args:Parameters<typeof change>)=>change(args[0],args[1],args[2],{...args[3],revision:args[3].revision-1}));
 try{await send(x,"复扫周期改为75分钟",ref);}finally{stale.mock.restore();}await timing(60,2);
 await send(x,"复扫周期改为75分钟，同时检查其他仓库",ref,409);
 await send(x,"75分钟后再检查一次",ref,409);await send(x,"每隔75分钟复扫新增事项就处理",ref,409);await timing(60,2);
 const member=await app.auth.add({username:"rsi-cadence-member",password:"synthetic-member-password",role:"operator"});
 await changeShare(x.employee,owner,{userId:member.id,access:"use",settings:true});
 const h={Origin:origin,"Content-Type":"application/json"};await call("/auth/login",{username:"rsi-cadence-member",password:"synthetic-member-password"},200,h);
 await send(x,"复扫周期改为75分钟",ref,409,messageId(),h);
 const foreign=await bot("另一个对象");await send(foreign,"复扫周期改为75分钟",ref,409);await timing(60,2);
 assert.equal(model,0,"all actual owner amendments/refusals use zero model calls");
 t.mock.timers.enable({apis:["Date"],now:Date.now()});
 const wait=async(fn:()=>boolean|Promise<boolean>,label:string)=>{const end=performance.now()+10000;while(!await fn()&&performance.now()<end)await new Promise(r=>setTimeout(r,10));assert(await fn(),label);};
 const tick=async(at=Date.now())=>{assert(at>=Date.now());t.mock.timers.setTime(at);await x.employee.tick(at);};
 const drained=()=>wait(()=>x.employee.waitIdle(0),"real workers drained");
 let allowWork!:()=>void;const gate=new Promise<void>(r=>allowWork=r);let workEntered=false;
 const scanIds=new Set<string>(),workIds=new Set<string>();
 engine.providers.chat=async(_model,_system,history,tools,_sig,_emit,thread)=>{
  const session=thread?await store.session(thread):undefined,task=session?.taskId?await x.employee.findTask(session.taskId):undefined;
  if(!task){model++;return {role:"assistant",text:"普通对话。"};}assert.equal(task.rsi?.planId,a.id);assert.equal(session?.rsiGrant,a.id);assert(JSON.stringify(history).includes(a.text));
  if(task.rsi?.kind==="scan"){
   scanIds.add(task.id);
   if(scanIds.size===1&&!history.some(m=>m.role==="tool"&&m.callId==="timing-scan"))return {role:"assistant",calls:[{id:"timing-scan",name:"observe",arguments:{decision:"work",source:"owner",goal:"核对本地合成项目 A",reason:"核查记录",acceptance:"可查到 A"}}]};
   return {role:"assistant",text:"没有新的合成事项。"};
  }
  assert.equal(task.rsi?.kind,"work");workIds.add(task.id);
  if(!history.some(m=>m.role==="tool"&&m.callId==="timing-done")){workEntered=true;await gate;}
  if(tools.some(d=>d.name==="task_complete")&&!history.some(m=>m.role==="tool"&&m.callId==="timing-done"))return {role:"assistant",text:"本地合成核对完成。",calls:[{id:"timing-done",name:"task_complete",arguments:{summary:"本地合成核对完成。",evidence:"仅验证本机调度和交付，无外部操作。",deliverableRefs:[]}}]};
  return {role:"assistant",text:"本地合成核对结束。"};
 };
 try{
   await call(x.base+"/control",{action:"settings",rsiEnabled:false});
   await send(x,"改成半小时一次",ref);const paused=await timing(30,3);assert.notEqual((await x.employee.profile()).rsiEnabled,true);
   const priorDue=paused.schedule!.dueAt;await tick(priorDue-1);await drained();assert.equal(scanIds.size,0,"adjusting while paused must not resume a grant");
   await call(x.base+"/control",{action:"settings",rsiEnabled:true});await tick();await drained();assert.equal(scanIds.size,0);
   await tick(priorDue);await drained();assert.equal(scanIds.size,1);
   await tick();await wait(()=>workEntered,"real current batch entered actual Engine work");
   const workId=[...workIds][0];assert.equal((await x.employee.findTask(workId))?.status,"running");
   await send(x,"复扫周期改为90分钟",ref);const running=await timing(90,4);assert.equal((await x.employee.findTask(workId))?.status,"running");
   await tick(Math.max(Date.now(),running.schedule!.dueAt)+1);assert.equal(scanIds.size,1,"no overlapping scan while original work remains active");
   allowWork();await drained();const work=await x.employee.findTask(workId);assert.equal(work?.status,"done");assert(work.deliveryVersions?.at(-1)?.id);
   const nextDue=(await timing(90,4)).schedule!.dueAt;assert.equal(nextDue,work.finishedAt!+90*60_000);
   assert.equal(workIds.size,1);assert.equal(model,0);
   await tick(nextDue-1);await drained();assert.equal(scanIds.size,1);
 }finally{allowWork();await drained();}
 // Separate original stopped-grant/regrant path: the old matter stays the
 // presentation and only its unique live replacement gets the timing edit.
 const renewed=await bot("新授权周期");engine.providers.chat=async()=>{model++;return {role:"assistant",text:"普通对话。"};};
 await send(renewed,"持续检查测试日志");const [old]=await plans(renewed);assert(old?.matterId);
 const oldRef={matterId:old.matterId,anchorTaskId:old.id};await call(renewed.base+"/control",{action:"stop",id:old.id});
 await send(renewed,"持续检查测试日志",oldRef);const [,replacement]=await plans(renewed);assert(replacement?.rsi?.handoff?.purpose==="rsi_regrant");
 const replacementGrant=await store.object("rsi-matter-grant",replacement.id);
 await send(renewed,"复扫周期改为55分钟",oldRef);const unchangedOld=await renewed.employee.findTask(old.id),changedB=await renewed.employee.findTask(replacement.id);
 assert.equal(unchangedOld?.status,"stopped");assert(!unchangedOld?.rsi?.cadence);assert.equal(changedB?.rsi?.cadence?.intervalMinutes,55);assert.deepEqual(await store.object("rsi-matter-grant",replacement.id),replacementGrant);
 await call(renewed.base+"/schedules/"+old.id+"/delete",{});await send(renewed,"复扫周期改为60分钟",oldRef,409);await renewed.employee.tick(changedB!.schedule!.dueAt);assert.equal((await renewed.employee.findTask(replacement.id))?.status,"stopped");assert.equal(model,0);
 // Timing-only change of a stopped / retired / foreign / revoked grant is
 // not a fresh authority. A direct owner request after stop cannot revive it.
 const stopped=await bot("停止的授权");await send(stopped,"持续检查测试日志");const [terminal]=await plans(stopped);assert(terminal?.matterId);
 await call(stopped.base+"/control",{action:"stop",id:terminal.id});await send(stopped,"复扫周期改为60分钟",{matterId:terminal.matterId,anchorTaskId:terminal.id},409);
 await send(stopped,"复扫周期改为60分钟");assert.equal((await plans(stopped)).length,1);assert.equal((await stopped.employee.findTask(terminal.id))?.status,"stopped");
 // Two distinct, real existing scoped grants on one ordinary matter: never
 // guess which grant to edit. Both were explicitly created by the owner.
 const ambiguous=await bot("两个原授权");const ordinaryText="调研 vega 仓库有哪些可改进的内容";let ordinaryCalls=0;
 engine.providers.chat=async()=>ordinaryCalls++?{role:"assistant",text:"已开始。"}:{role:"assistant",calls:[{id:"ordinary-ambiguous",name:"employee_task_create",arguments:{instructions:ordinaryText}}]};
 await send(ambiguous,ordinaryText);const ordinary=(await ambiguous.employee.state({runs:false})).tasks.find(p=>p.text===ordinaryText);assert(ordinary?.matterId);
 const ordinaryRef={matterId:ordinary.matterId,anchorTaskId:ordinary.id};engine.providers.chat=async()=>{model++;return {role:"assistant",text:"普通对话。"};};
 await send(ambiguous,"持续改进 vega",ordinaryRef);await send(ambiguous,"一直改进 vega",ordinaryRef);
 const before=await plans(ambiguous);assert.equal(before.length,2,"fixture has two real standard grants for the selected matter");assert(before.every(p=>p.rsi?.handoff?.matterId===ordinary.matterId));
 await send(ambiguous,"复扫周期改为45分钟",ordinaryRef);assert.deepEqual(await plans(ambiguous),before,"ambiguous target cannot change any grant");assert.equal(model,0);
 const revoked=await bot("已撤权");await send(revoked,"持续检查测试日志");const [rev]=await plans(revoked);assert(rev?.matterId);
 await send(revoked,"复扫周期改为45分钟",{matterId:rev.matterId,anchorTaskId:rev.id});await store.run("UPDATE web_users SET disabled=1 WHERE id=?",owner.id);
 try{await revoked.employee.tick((await revoked.employee.findTask(rev.id))!.schedule!.dueAt);assert.equal((await revoked.employee.findTask(rev.id))?.status,"stopped");assert.equal(model,0);}finally{await store.run("UPDATE web_users SET disabled=0 WHERE id=?",owner.id);}
 const ordinaryOnly=await bot("普通时长调整");let normal=0;engine.providers.chat=async()=>{normal++;return {role:"assistant",text:"已了解普通时长。"};};
 await send(ordinaryOnly,"改为45分钟");assert.equal(normal,1,"without a real RSI target an ordinary duration change remains normal chat");assert.equal((await plans(ordinaryOnly)).length,0);
 // Actual SQLite close/reopen while x is still live after the adjusted batch.
 const beforeRestart=await timing(90,4);await stop!();stop=undefined;
 const fresh=await Store.open(db),next=await Engine.create(fresh,new Catalog(fresh,new Subscriptions(fresh,"")),new Chrome(fresh,new ChromeBridge(),""));next.employee.closed=true;stop=async()=>{await next.close();await fresh.close();};
 const restarted=await next.employee.for(x.profile.id),after=await restarted.findTask(a.id);assert.equal(after?.status,"deferred");assert.equal(after?.schedule?.dueAt,beforeRestart.schedule?.dueAt);assert.deepEqual(after?.rsi?.cadence,beforeRestart.rsi?.cadence);assert.deepEqual(await fresh.object("rsi-matter-grant",a.id),originalGrant);
 let restartCalls=0;next.providers.chat=async(_m,_s,_h,_d,_sig,_emit,thread)=>{restartCalls++;assert.equal((await fresh.session(thread!)).rsiGrant,a.id);return {role:"assistant",text:"没有新的合成事项。"};};
 await restarted.tick(after!.schedule!.dueAt-1);assert(await restarted.waitIdle(10000));assert.equal(restartCalls,0);
 t.mock.timers.setTime(after!.schedule!.dueAt);await restarted.tick();assert(await restarted.waitIdle(10000));assert.equal(restartCalls,1);
 const final=await restarted.findTask(a.id);assert.equal(final?.schedule?.dueAt,Date.now()+90*60_000);
 await restarted.control({action:"stop",id:a.id},undefined,true,undefined,{actorId:owner.id,source:"ui_control"});
 await restarted.tick(Date.now()+86400000);assert(await restarted.waitIdle(10000));assert.equal(restartCalls,1,"stopped amended grant has no late scan");
});
