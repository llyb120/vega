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

test("natural RSI control changes only the original owner grant without a model turn", {timeout:60000},async t=>{
 const dir=await mkdtemp(join(tmpdir(),"vega-rsi-natural-control-http-"));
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


 const x=await bot("自然持续委托"),other=await bot("无关BOT");
 let model=0;engine.providers.chat=async()=>{model++;return {role:"assistant",text:"普通对话。"};};
 const dialog=await send(x,"持续检查测试日志");await send(other,"持续检查代码库");
 const [a]=await plans(x);assert(a?.matterId);const [b]=await plans(other);
 const ref={matterId:a.matterId,anchorTaskId:a.id};
 const original=await store.object("rsi-matter-grant",a.id);
 assert.equal(model,0);
 const firstId=messageId();
 await send(x,"暂停这个事项的持续改进",ref,200,firstId);
 await send(x,"暂停这个事项的持续改进",ref,200,firstId);
 assert.equal((await x.employee.findTask(a.id))?.rsi?.control?.revision,1,"retry must not mutate the same grant twice");
 assert.equal(model,0,"natural pause must not fall through to ordinary model");
 assert((await x.employee.findTask(a.id))?.rsi?.control?.paused);
 await send(x,"恢复原委托");
 assert.equal((await x.employee.findTask(a.id))?.rsi?.control?.action,"resume");
 // Object-first and bounded pause wording use the same exact owner binding;
 // a user can naturally ask to pause and resume without opening another job.
 await send(x,"请把这个事项的持续改进暂停一下",ref);
 assert.equal((await x.employee.findTask(a.id))?.rsi?.control?.action,"pause");
 await send(x,"把这个事项的持续改进恢复一下",ref);
 assert.equal((await x.employee.findTask(a.id))?.rsi?.control?.action,"resume");
 await send(x,"先停一下这个事项的持续改进",ref);
 assert.equal((await x.employee.findTask(a.id))?.rsi?.control?.action,"pause");
 await send(x,"继续");
 assert.equal((await x.employee.findTask(a.id))?.rsi?.control?.action,"resume");
 const negativeRevision=(await x.employee.findTask(a.id))?.rsi?.control?.revision;
 await send(x,"不要把这个事项的持续改进暂停",ref);
 await send(x,"如果没有新消息，先停一下这个事项的持续改进",ref);
 await send(x,"请把这个事项的持续改进暂停一下，同时查退款",ref);
 assert.equal((await x.employee.findTask(a.id))?.rsi?.control?.revision,negativeRevision);
 assert.equal(model,0);
 await send(x,"先别继续跟进");
 assert((await x.employee.findTask(a.id))?.rsi?.control?.paused);
 await send(x,"继续");
 assert.equal((await x.employee.findTask(a.id))?.rsi?.control?.action,"resume");
 const prior=(await x.employee.findTask(a.id))?.rsi?.control?.revision;
 await send(x,"暂停这件持续改进，同时查一下退款情况");
 const beforeMixed=(await store.messages(dialog.id)).length;
 await send(x,"暂停这个事项的持续改进，另开一个任务查退款",ref);
 assert((await store.messages(dialog.id)).slice(beforeMixed).some(m=>m.role==="user"&&m.text==="暂停这个事项的持续改进，另开一个任务查退款"));

 await send(x,"如果明天没有新内容，停止持续跟进");
 await send(x,"可以暂停持续改进吗？");
 assert.equal((await x.employee.findTask(a.id))?.rsi?.control?.revision,prior);
 assert.equal(model,0,"ambiguous/mixed action is not passed to a dispatch model");
 await send(x,"这个持续委托现在是什么状态？");
 assert.equal(model,1,"a status inquiry remains ordinary conversation");
 assert.equal((await x.employee.findTask(a.id))?.rsi?.control?.revision,prior);
 await send(x,"以后不要再跟进");
 assert.equal((await x.employee.findTask(a.id))?.status,"stopped");
 await send(x,"恢复原委托");
 assert.equal((await x.employee.findTask(a.id))?.status,"stopped");
 assert.deepEqual(await store.object("rsi-matter-grant",a.id),original);
 assert.equal((await plans(x)).length,1);
 assert.equal((await other.employee.findTask(b.id))?.rsi?.control,undefined);
 const stopReceipt=(await store.messages(dialog.id)).filter(r=>r.role==="assistant"&&r.text?.includes("已停止"));
 assert(stopReceipt.length,"actual chat result must acknowledge stopping");
 // Regrant is a fresh owner instruction, not a natural resume of a stopped plan.
 await send(x,"持续检查测试日志",ref);
 const renewed=(await plans(x)).find(p=>p.id!==a.id);
 assert(renewed?.rsi?.handoff?.purpose==="rsi_regrant");
 assert.equal((await x.employee.findTask(a.id))?.status,"stopped");
 // Real ordinary matter with two distinct grants on that same canonical anchor.
 const ambiguous=await bot("两个原授权");const text="调研 vega 仓库有哪些可改进的内容";let ordinaryCalls=0;
 engine.providers.chat=async()=>ordinaryCalls++?{role:"assistant",text:"已开始。"}:{role:"assistant",calls:[{id:"ordinary-natural",name:"employee_task_create",arguments:{instructions:text}}]};
 const dd=await send(ambiguous,text);const ordinary=(await ambiguous.employee.state({runs:false})).tasks.find(t=>t.text===text);assert(ordinary?.matterId);
 const chosenRef={matterId:ordinary.matterId,anchorTaskId:ordinary.id};
 engine.providers.chat=async()=>{model++;return {role:"assistant",text:"普通对话。"};};model=0;
 await send(ambiguous,"持续改进 vega",chosenRef);await send(ambiguous,"一直改进 vega",chosenRef);
 const grants=await plans(ambiguous);assert.equal(grants.length,2);
 const states=async()=>Promise.all(grants.map(p=>ambiguous.employee.findTask(p.id)));
 const offer=async()=>{await send(ambiguous,"暂停这件持续改进",chosenRef);const m=(await store.messages(dd.id)).findLast(m=>m.rsiNaturalChoice);assert(m?.rsiNaturalChoice);return m.rsiNaturalChoice;};
 const confirm=(choice:any,option:string,code=200,h=headers,path=ambiguous.base)=>call(path+"/rsi-control-choice",{decision:choice.id,option},code,h);
 const first=await offer();assert.equal(first.options.length,3);assert((await states()).every(p=>!p?.rsi?.control));
 const option=first.options.find(o=>o.label.includes("持续改进 vega"))!,cancel=first.options.find(o=>o.label.includes("取消"))!;
 await confirm(first,option.token,409,headers,other.base);
 await confirm(first,"0".repeat(64),409);
 await confirm(first,cancel.token);await confirm(first,cancel.token);await confirm(first,option.token,409);
 assert((await states()).every(p=>!p?.rsi?.control));assert.equal(model,0);
 const stale=await offer();await send(ambiguous,"现在是什么状态？");
 await confirm(stale,stale.options[0].token,409);assert((await states()).every(p=>!p?.rsi?.control));assert.equal(model,1);
 const selected=await offer(),target=selected.options.find(o=>o.label.includes("持续改进 vega"))!;
 await confirm(selected,target.token);await confirm(selected,target.token);await confirm(selected,selected.options.find(o=>o.token!==target.token)!.token,409);
 let changed=await states();assert.equal(changed.filter(t=>t?.rsi?.control?.paused).length,1);assert.equal(changed.find(t=>t?.rsi?.control?.paused)?.text,"持续改进 vega");
 const chosen=changed.find(t=>t?.rsi?.control?.paused)!;
 const current=(await call(ambiguous.base+"/chat?limit=30")).messages.find((m:any)=>m.rsiNaturalChoice?.id===selected.id);
 assert(current?.rsiNaturalChoice.resolved,"choice must stay consumed after refresh");
 await send(ambiguous,"继续");changed=await states();assert.equal(changed.find(t=>t?.id===chosen.id)?.rsi?.control?.action,"resume");assert.equal(changed.filter(t=>t?.rsi?.control).length,1);assert.equal(model,1);
 // Same latest user turn but the P0 owner UI changed a candidate token.
 const tokenStale=await offer(),pick=tokenStale.options.find(o=>o.label.includes("持续改进 vega"))!;
 const feed=()=>call(ambiguous.base+"/tasks/"+ordinary.id+"/matter-feed?lane=timeline");
 const status=(await feed()).rsiStatuses.find((r:any)=>r.plan===chosen.id);assert(status.controls.pause);
 await call(ambiguous.base+"/rsi-control",{plan:status.plan,matter:status.matter,token:status.controls.token,action:"pause"});
 const revision=(await ambiguous.employee.findTask(chosen.id))?.rsi?.control?.revision;
 await confirm(tokenStale,pick.token,409);
 assert.equal((await ambiguous.employee.findTask(chosen.id))?.rsi?.control?.revision,revision);
 const paused=(await feed()).rsiStatuses.find((r:any)=>r.plan===chosen.id);
 await call(ambiguous.base+"/rsi-control",{plan:paused.plan,matter:paused.matter,token:paused.controls.token,action:"resume"});

 // Stale preview: another human turn arrives before the writer runs.
 const solo=await bot("晚回执");const sdm=await send(solo,"持续检查工程日志");const [sp]=await plans(solo);assert(sp?.matterId);
 const action=solo.employee.executeRsiNaturalControl.bind(solo.employee);
 const late=t.mock.method(solo.employee,"executeRsiNaturalControl",async(...args:Parameters<typeof action>)=>{
   await store.append(sdm.id,{role:"user",actorId:owner.id,text:"先等等，暂时不操作。"});return action(...args);
 });
 try{await send(solo,"暂停持续改进");}finally{late.mock.restore();}
 assert.equal((await solo.employee.findTask(sp.id))?.rsi?.control,undefined);
 // A revoked actor and a shared operator must never consume an owner choice.
 const deniedChoice=await offer();
 const shared=await app.auth.add({username:"synthetic-rsi-member",role:"operator",password:"synthetic-shared-password"});
 await call(ambiguous.base+"/sharing",{userId:shared.id,access:"use"});const sharedHeaders:Record<string,string>={Origin:origin,"Content-Type":"application/json"};
 await call("/auth/login",{username:shared.username,password:"synthetic-shared-password"},200,sharedHeaders);
 await confirm(deniedChoice,deniedChoice.options[0].token,403,sharedHeaders);
 const confirmWriter=ambiguous.employee.confirmRsiNaturalControl.bind(ambiguous.employee);
 const revoke=t.mock.method(ambiguous.employee,"confirmRsiNaturalControl",async(...args:Parameters<typeof confirmWriter>)=>{
   await store.run("UPDATE web_users SET disabled=1 WHERE id=?",owner.id);return confirmWriter(...args);
 });
 try{await confirm(deniedChoice,deniedChoice.options[0].token,409);}finally{revoke.mock.restore();await store.run("UPDATE web_users SET disabled=0 WHERE id=?",owner.id);}
 assert(!(await states()).some(p=>p?.rsi?.control?.paused));
 // A global-off Bot does not wake because its user says resume.
 const quotedOriginal=(await store.messages(sdm.id)).find(m=>m.role==="user"&&m.text==="持续检查工程日志")!;
 let quoted=await call(solo.base+"/messages",{text:"暂停持续改进",quoteSeq:quotedOriginal.seq,clientMessageId:messageId()});await idle(quoted.id);
 assert((await solo.employee.findTask(sp.id))?.rsi?.control?.paused);
 await send(solo,"继续");assert.equal((await solo.employee.findTask(sp.id))?.rsi?.control?.action,"resume");
 await send(solo,"先别继续跟进");assert((await solo.employee.findTask(sp.id))?.rsi?.control?.paused);
 await call(solo.base+"/control",{action:"settings",rsiEnabled:false});
 await send(solo,"恢复原委托");assert(!(await solo.employee.profile()).rsiEnabled);assert((await solo.employee.findTask(sp.id))?.rsi?.control?.paused);
 // An ordinary status question may use the chat model for an explanation,
 // but even a deliberately wrong model cannot stop a persistent grant.
 const guarded=await bot("只读状态询问");await send(guarded,"持续检查测试日志");const [g]=await plans(guarded);assert(g);
 let rounds=0;engine.providers.chat=async()=>++rounds===1?{role:"assistant",calls:[{id:"invent-stop",name:"employee_task_manage",arguments:{taskId:g.id,request:{command:"stop"}}}]}:{role:"assistant",text:"仍在跟进。"};
 const statusDM=await send(guarded,"目前这个持续委托的进展怎么样？");
 assert.notEqual((await guarded.employee.findTask(g.id))?.status,"stopped");
 assert((await store.messages(statusDM.id)).some(m=>m.callId==="invent-stop"&&m.error));
});
