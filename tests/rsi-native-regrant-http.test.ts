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

test("selected stopped native RSI receives new owner grant without reviving old work", {timeout:60000},async t=>{
 const dir=await mkdtemp(join(tmpdir(),"vega-rsi-regrant-http-"));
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
 const x=await bot("持续核查");
 let model=0;engine.providers.chat=async()=>{model++;return {role:"assistant",text:"普通对话。"};};
 const dm=await send(x,"持续检查测试日志");const [a]=await plans(x);assert(a?.matterId);
 assert.equal(model,0);
 const ref={matterId:a.matterId,anchorTaskId:a.id};
 const results=new Map<string,string>();
 const dispatch=new Set<string>();
 async function work(grant:string,marker:string){
  engine.providers.chat=async(_model,_system,history,tools,_sig,_emit,thread)=>{
   const session=thread?await store.session(thread):undefined,task=session?.taskId?await x.employee.findTask(session.taskId):undefined;
   assert(task?.rsi&&task.rsi.planId===grant,"only current grant can dispatch in this turn");
   assert.equal(session?.rsiGrant,grant);
   if(task.rsi.kind==="scan"){
    if(!history.some(m=>m.role==="tool"&&m.callId==="scan-"+marker)){dispatch.add(task.id);return {role:"assistant",calls:[{id:"scan-"+marker,name:"observe",arguments:{decision:"work",source:"owner",goal:"合成记录核查 "+marker,reason:"缺记录",acceptance:"可核实"}}]};}
    return {role:"assistant",text:"没有更多本地合成记录。"};
   }
   assert.equal(task.rsi.kind,"work");results.set(grant,task.id);
   if(tools.some(d=>d.name==="task_complete")&&!history.some(m=>m.role==="tool"&&m.callId==="done-"+marker)){
    return {role:"assistant",text:"本地合成核查 "+marker+" 已完成。",calls:[{id:"done-"+marker,name:"task_complete",arguments:{summary:"本地合成核查 "+marker+" 已完成。",evidence:"仅验证本机调度与交付，无外部访问。",deliverableRefs:[]}}]};
   }
   return {role:"assistant",text:"本机核查结束。"};
  };
  await x.employee.tick();assert(await x.employee.waitIdle(10000));
  await x.employee.tick();assert(await x.employee.waitIdle(10000));
  const id=results.get(grant);assert(id,"actual new work must have run");
  const result=await x.employee.findTask(id);assert.equal(result?.status,"done");assert(result?.deliveryVersions?.at(-1)?.id);return result;
 }
 const resultA=await work(a.id,"A");
 const original=(await call(x.base+"/tasks/"+a.id+"/matter-feed?lane=outcomes")).cards;
 assert.equal(original.length,1);assert.equal(original[0].task,resultA.id);
 await call(x.base+"/control",{action:"stop",id:a.id});assert.equal((await x.employee.findTask(a.id))?.status,"stopped");
 const frozenAtStop=await store.object<any>("rsi-owner-stop",a.id);assert(frozenAtStop?.grantBinding&&frozenAtStop.authority&&frozenAtStop.actorId===owner.id);
 // An existing malformed witness must fail closed, never silently derive
 // authority from the legacy ring. Restore the real test witness afterward.
 await store.save("rsi-owner-stop",a.id,{...frozenAtStop,grantBinding:"forged"});
 await send(x,"持续检查测试日志",ref,409);
 assert.equal((await plans(x)).length,1);
 await store.save("rsi-owner-stop",a.id,null);
 await send(x,"持续检查测试日志",ref,409);
 assert.equal((await plans(x)).length,1);
 await store.save("rsi-owner-stop",a.id,frozenAtStop);
 // Emulate a previous-version stop whose truthful receipt still exists
 // only in the bounded audit. GETs remain read-only; the new grant writer
 // adopts an identical immutable receipt exactly once.
 await store.remove("rsi-owner-stop",a.id);
 const feed=await call(x.base+"/tasks/"+a.id+"/matter-feed?lane=timeline");
 assert.equal(feed.canReply,true,"stopped owner must have explicit scoped reply entry");assert.equal(feed.replyMode,"rsi_regrant");
 assert.equal(await store.object("rsi-owner-stop",a.id),undefined,"GET cannot invent a persisted stop witness");
 const directory=await call(x.base+"/matters?view=directory&focus="+a.matterId);
 const row=directory.focused||directory.items.find((r:any)=>r.id===a.matterId);
 assert.equal(row?.canReply,true,"the real directory must allow opening the scoped renewal composer");
 const member=await app.auth.add({username:"rsi-member",password:"synthetic-member-password",role:"operator"});
 await changeShare(x.employee,owner,{userId:member.id,access:"use",settings:true});
 const h={Origin:origin,"Content-Type":"application/json"};await call("/auth/login",{username:"rsi-member",password:"synthetic-member-password"},200,h);
 await call(x.base+"/tasks/"+a.id+"/matter-feed?lane=timeline",undefined,404,h);
 await send(x,"持续检查测试日志",ref,409,messageId(),h);
 await send(x,"持续检查另一个来源",ref,409);
 await send(x,"再检查一次测试日志",ref,409);
 assert.equal((await plans(x)).length,1);
 engine.providers.chat=async()=>{model++;return {role:"assistant",text:"普通对话。"};};
 const clientMessageId=messageId();
 await send(x,"持续检查测试日志",ref,200,clientMessageId);
 const [old,b]=await plans(x);
 assert.equal(old.id,a.id);assert.equal(old.status,"stopped");assert(b?.id&&b.id!==old.id);
 assert.equal(b.rsi?.handoff?.purpose,"rsi_regrant");assert.equal(b.rsi?.handoff?.anchorTaskId,a.id);assert.equal(b.rsi?.handoff?.matterId,a.matterId);
 assert.deepEqual(await store.object("rsi-owner-stop",a.id),frozenAtStop,"legacy stop receipt adopted on new grant, not GET");
 assert(b.matterId);assert.notEqual(b.matterId,a.matterId,"the presentation origin cannot erase the independent launch identity");
 assert.equal(model,0);
 assert((await store.messages(dm.id)).some(m=>m.role==="assistant"&&m.text?.includes("旧委托保持停止")));
 await send(x,"持续检查测试日志",ref,200,clientMessageId);assert.equal((await plans(x)).length,2);
 await send(x,"持续检查测试日志",ref);assert.equal((await plans(x)).length,2,"same current explicit grant must not duplicate");
 await send(x,"持续优化 测试日志",ref);assert.equal((await plans(x)).length,2,"same selected stopped origin cannot open two differently worded live grants");
 assert.equal(model,0);
 const whileActive=await call(x.base+"/tasks/"+a.id+"/matter-feed?lane=timeline");
 assert.equal(whileActive.canReply,true);assert.equal(whileActive.replyMode,"rsi_cadence","only cadence adjustment, never overlapping renewal, while the replacement is live");
 // An actual repeated old-ID control must not evict the owner's original
 // stop authorization from the bounded audit ring or close the new grant.
 const oldAudit=(await x.employee.findTask(a.id))!.scheduleAudit;
 for(let n=0;n<31;n++)await call(x.base+"/control",{action:"stop",id:a.id});
 assert.deepEqual((await x.employee.findTask(a.id))?.scheduleAudit,oldAudit,"duplicate terminal stops preserve the real first audit");
 assert.deepEqual(await store.object("rsi-owner-stop",a.id),frozenAtStop);
 // The stopped RSI schedule cannot be edited via the real calendar API.
 await call(x.base+"/schedules/"+a.id+"/update",{title:"not a grant"},400);
 // Structural counterfactual: simulate an eventual audit ring containing
 // only other recent metadata events. It must not become the authority
 // source; this mutation is a synthetic DB fixture, not a legal user API.
 await x.employee.updateTask(a.id,t=>{t.scheduleAudit=Array.from({length:30},(_,i)=>({source:"system",action:"wake_skip",at:Date.now()+i,before:{status:"stopped"},after:{status:"stopped"}}));});
 assert(!((await x.employee.findTask(a.id))?.scheduleAudit||[]).some(e=>e.action==="pause"));
 assert.deepEqual(await store.object("rsi-owner-stop",a.id),frozenAtStop);
 assert.equal((await x.employee.findTask(a.id))?.status,"stopped");
 assert.notEqual((await x.employee.findTask(b.id))?.status,"stopped");
 const currentDirectory=await call(x.base+"/matters?view=directory");
 assert(currentDirectory.items.some((r:any)=>r.id===a.matterId));
 assert(!currentDirectory.items.some((r:any)=>r.id===b.matterId),"new grant's internal matter is not a second user-facing matter");
 const intents=await call(x.base+"/active-intents");
 assert(JSON.stringify(intents).includes(a.matterId)&&!JSON.stringify(intents).includes(b.matterId),"current intention points at original matter");
 await assert.rejects(x.employee.startRsi(owner.id,a.text,dm.id,a.chatSource!.seq),/新的明确委托/);
 const resultB=await work(b.id,"B");
 assert.notEqual(resultA.id,resultB.id);
 assert.notEqual(resultA.workSession,resultB.workSession);
 assert.equal((await store.session(resultB.workSession!)).rsiGrant,b.id);
 assert.equal((await store.session(resultA.workSession!)).rsiGrant,a.id);
 const released=(await call(x.base+"/tasks/"+a.id+"/matter-feed?lane=outcomes")).cards;
 assert.equal(released.length,2,"both grants' own previously published results remain on the one matter");
 assert.deepEqual(new Set(released.map((r:any)=>r.task)),new Set([resultA.id,resultB.id]));
 for(const card of released){const exact=await call(x.base+"/tasks/"+a.id+"/matter-feed?lane=outcomes&exact="+encodeURIComponent(card.key));assert.equal(exact.card.version,card.version);}
 // A real late attempt to publish a new old-grant version must not add an event.
 let late="";
 await x.employee.updateTask(resultA.id,async task=>{
   const text="停止后试图发布新结果";task.summary=text;
   const v=await saveDeliveryVersion(store,x.employee.employeeId,task,text,"final",undefined,text);assert(v);late=v.version.id;
   const chat=await x.employee.chat(owner.id);
   await (x.employee as any).publishFinalDeliveryToChat(chat.id,task,{role:"assistant",delivery:true,conclusion:"success",text,deliveryVersion:v.version,tasks:[{id:task.id,title:"late publication",status:"done"}]},false);
 });
 assert(late&&!released.some((r:any)=>r.version===late));
 assert.deepEqual((await call(x.base+"/tasks/"+a.id+"/matter-feed?lane=outcomes")).cards,released);
 // Old A stays terminal, and restart reads both previously authorized
 // releases with their original grant identities (actual SQLite disk reopen).
 // Keep the replacement grant live for a real disk restart after both
 // the replay storm and the bounded-ring counterfactual.
 const automatic=await bot("自动失效的旧授权");
 engine.providers.chat=async()=>({role:"assistant",text:"不应执行。" });
 await send(automatic,"持续检查测试日志");
 const [auto]=await plans(automatic);assert(auto?.matterId);
 await store.run("UPDATE web_users SET disabled=1 WHERE id=?",owner.id);
 try{await automatic.employee.tick();assert.equal((await automatic.employee.findTask(auto.id))?.status,"stopped");}
 finally{await store.run("UPDATE web_users SET disabled=0 WHERE id=?",owner.id);}
 await send(automatic,"持续检查测试日志",{matterId:auto.matterId,anchorTaskId:auto.id},409);
 assert.equal((await plans(automatic)).length,1,"automatic revocation is not a previously explicit owner stop receipt");
 const retired=await bot("已撤销原事项");
 engine.providers.chat=async()=>({role:"assistant",text:"不应执行。"});
 await send(retired,"持续检查测试日志");
 const [retiredA]=await plans(retired);assert(retiredA?.matterId);
 await call(retired.base+"/control",{action:"stop",id:retiredA.id});
 await send(retired,"持续检查测试日志",{matterId:retiredA.matterId,anchorTaskId:retiredA.id});
 const [,retiredB]=await plans(retired);assert(retiredB?.rsi?.handoff?.purpose==="rsi_regrant");
 await call(retired.base+"/schedules/"+retiredA.id+"/delete",{});
 assert.equal(await retired.employee.findTask(retiredA.id),undefined);
 let revokedCalls=0;engine.providers.chat=async()=>{revokedCalls++;return {role:"assistant",text:"授权已失效。"};};
 await retired.employee.tick();assert(await retired.employee.waitIdle(10000));
 assert.equal((await retired.employee.findTask(retiredB.id))?.status,"stopped");assert.equal(revokedCalls,0,"retired binding must not authorize a late scan");
 await stop!();stop=undefined;
 const fresh=await Store.open(db),next=await Engine.create(fresh,new Catalog(fresh,new Subscriptions(fresh,"")),new Chrome(fresh,new ChromeBridge(),""));next.employee.closed=true;
 stop=async()=>{await next.close();await fresh.close();};
 const restarted=await next.employee.for(x.profile.id),oldAfter=await restarted.findTask(a.id),newAfter=await restarted.findTask(b.id);
 assert.equal(oldAfter?.status,"stopped");assert.equal(newAfter?.status,"deferred");
 assert.deepEqual(await fresh.object("rsi-owner-stop",a.id),frozenAtStop);
 const mine={user:owner.id,mine:true,writable:true,alignment:true};
 const history=await readMatterFeed(fresh,restarted.employeeId,owner.id,oldAfter!,mine,"outcomes",20);
 assert(history&&"cards" in history);assert.deepEqual(history.cards,released);
 let lateCalls=0;next.providers.chat=async(_m,_s,_h,_d,_sig,_emit,thread)=>{
   lateCalls++;const session=thread?await fresh.session(thread):undefined;assert.equal(session?.rsiGrant,b.id);
   return {role:"assistant",text:"没有新的合成事项。"};
 };
 await restarted.tick(newAfter!.schedule!.dueAt);assert(await restarted.waitIdle(10000));
 assert.equal(lateCalls,1,"immutable stop witness survives actual disk restart and bounded audit eviction");
 assert.equal((await restarted.findTask(b.id))?.status,"deferred");
 await restarted.control({action:"stop",id:b.id},undefined,true,undefined,{actorId:owner.id,source:"ui_control"});
 await restarted.tick(Date.now()+86400000);assert(await restarted.waitIdle(10000));
 assert.equal(lateCalls,1,"stopping the new grant still prevents all later scans");
});
