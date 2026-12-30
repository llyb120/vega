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
import {contextualRsiCadence,rsiDirection} from "../server/core/rsi";
import {changeShare} from "../server/core/bot-sharing";

test("contextual recurring owner DM remains scoped", {timeout:60000},async t=>{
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
 async function idle(dm:string){const deadline=performance.now()+8000;while(engine.active.has(dm)&&performance.now()<deadline)await new Promise(r=>setTimeout(r,10));assert(!engine.active.has(dm),"DM did not settle");}
 async function bot(name:string){const profile=await call("/employees",{name,cwd:dir}),base="/employees/"+profile.id,employee=await engine.employee.for(profile.id);
  await call(base+"/control",{action:"settings",rsiEnabled:true});return {base,employee,profile};}
 async function send(x:Awaited<ReturnType<typeof bot>>,text:string,ref?:{matterId:string;anchorTaskId:string},code=200,clientMessageId=messageId(),h=headers){
  const dm=await call(x.base+"/messages",{text,clientMessageId,...(ref&&{matterReply:ref})},code,h);
  if(code===200)await idle(dm.id);return dm;}
 const plans=async(x:Awaited<ReturnType<typeof bot>>)=>(await x.employee.state({runs:false})).tasks.filter(r=>r.rsi?.kind==="plan");
 async function ordinary(x:Awaited<ReturnType<typeof bot>>,text:string){let model=0;engine.providers.chat=async()=>model++?{role:"assistant",text:"已开始。"}:{role:"assistant",calls:[{id:"ordinary-"+serial,name:"employee_task_create",arguments:{instructions:text}}]};
  const dm=await send(x,text);const row=(await x.employee.state({runs:false})).tasks.find(r=>r.text===text);assert(row?.matterId&&!row.rsi);return {row,dm,ref:{matterId:row.matterId,anchorTaskId:row.id}};}
 {
 await t.test("free-form recurring goal is an owner-confirmed proposal and preserves every restriction",async()=>{
   const x=await bot("复杂长期目标");
   const text="以后你自己在 Vega 里持续找影响手机操作的问题，先处理影响大的，做完一项再看下一项，只做本地验证，不要推送";
   let calls=0;
   engine.providers.chat=async(_m,_s,_h,tools)=>{
     assert(tools.some(d=>d.name==="rsi_propose"));
     return ++calls===1?{role:"assistant",calls:[{id:"propose",name:"rsi_propose",arguments:{}}]}:{role:"assistant",text:"没有自动启动。"};
   };
   const dm=await send(x,text);
   const rows=await store.messages(dm.id),last=rows.at(-1)!,choice=last.rsiNaturalChoice;
   assert(choice&&last.text?.includes(text),JSON.stringify(rows.slice(-3)));
   assert.equal(calls,1);assert.equal((await plans(x)).length,0);
   const body={decision:choice.id,option:choice.options[0].token};
   await call(x.base+"/rsi-control-choice",body);
   assert.equal((await call(x.base+"/rsi-control-choice",body)).duplicate,true);
   const created=await plans(x);assert.equal(created.length,1);assert.equal(created[0].text,text);
   await send(x,"开启自动循环");
   assert.equal((await plans(x)).length,1);
   const y=await bot("失效目标");calls=0;
   const other=await send(y,text);
   const stale=(await store.messages(other.id)).at(-1)!.rsiNaturalChoice!;
   await send(y,"这件事我再想想。");
   await call(y.base+"/rsi-control-choice",{decision:stale.id,option:stale.options[0].token},409);
   assert.equal((await plans(y)).length,0);
 });
 await t.test("owner can pick an exact earlier scope from chat after an interruption and a repeated request",async()=>{
   const x=await bot("跨轮目标");
   const a=await ordinary(x,"检查 synthetic-test 日志");
   const b=await ordinary(x,"检查 synthetic-docs 日志");
   engine.providers.chat=async()=>({role:"assistant",text:"正在检查。"});
   await send(x,"现在进展如何？");
   await send(x,"持续改进");
   const card=async()=>(await store.messages(a.dm.id)).at(-1)!;
   const first=(await card()).rsiNaturalChoice;assert(first);
   await send(x,"开启自动循环");
   const second=await card(),choice=second.rsiNaturalChoice;assert(choice);
   assert(second.text?.includes(a.row.text)&&second.text?.includes(b.row.text));
   assert.equal(choice.options.length,3);
   await call(x.base+"/rsi-control-choice",{decision:first.id,option:first.options[0].token},409);
   assert.equal((await plans(x)).length,0);
   await call(x.base+"/rsi-control-choice",{decision:choice.id,option:choice.options[1].token});
   const [p]=await plans(x);assert.equal(p.rsi?.handoff?.anchorTaskId,a.row.id);
   assert.equal(p.rsi?.handoff?.context?.scopeText,a.row.text);
   await send(x,"持续改进");
   assert.equal((await plans(x)).length,1);
   assert((await card()).text?.includes("已经开启"));
 });
 const full="持续改进 github.com/llyb120/vega，只动本地分支不推远端，每批交付报告+patch，验收后才合";
 const inquiry="调研 github.com/llyb120/vega 仓库有哪些可改动/可改进的内容";
 await t.test("explicit complete scope in selected original investigation attaches the same literal repo matter",async()=>{
  const x=await bot("independent-selected");const a=await ordinary(x,inquiry);let model=0;
  engine.providers.chat=async()=>{model++;return {role:"assistant",text:"普通模型回复，不伪造循环。"};};
  await send(x,full,a.ref);const rows=await plans(x),p=rows[0];
  assert.equal(rows.length,1,"the complete instruction and its exact repository in the selected original matter must be accepted");
  assert.equal(p.rsi?.handoff?.anchorTaskId,a.row.id);assert.equal(p.rsi?.handoff?.matterId,a.row.matterId);assert.equal(p.text,full);assert.equal(model,0);
 });
 await t.test("adjacent full scope for the exact inspected repository attaches existing matter rather than a separate plan",async()=>{
  const x=await bot("independent-adjacent");const a=await ordinary(x,inquiry);let model=0;
  engine.providers.chat=async()=>{model++;return {role:"assistant",text:"普通模型回复，不伪造循环。"};};
  await send(x,full);const rows=await plans(x),p=rows[0];
  assert.equal(rows.length,1);assert.equal(p.rsi?.handoff?.anchorTaskId,a.row.id,"adjacent exact-scope continuation cannot create a detached matter");assert.equal(p.text,full);assert.equal(model,0);
 });
 await t.test("unrelated named repo cannot be attached to a selected earlier matter",async()=>{
  const x=await bot("independent-mismatch");const a=await ordinary(x,"调研 synthetic-other-repo 仓库有哪些可改动/可改进的内容");let model=0;
  engine.providers.chat=async()=>{model++;return {role:"assistant",text:"请明确范围。"};};
  await send(x,full,a.ref);assert.equal((await plans(x)).length,0);
 });
 await t.test("pure scope status question does not grant; mixed question does not silently swallow the independent request",async()=>{
  const x=await bot("independent-mixed");const a=await ordinary(x,inquiry);let model=0;
  engine.providers.chat=async()=>{model++;return {role:"assistant",text:"已经收到另一个独立请求。"};};
  await send(x,"为什么自动循环还没开启？",a.ref);assert.equal((await plans(x)).length,0);assert.equal(model,0);
  await send(x,"为什么自动循环还没开启？同时查一下退款情况");assert.equal((await plans(x)).length,0);
  assert(model>0,"mixed status question plus independent new work must reach normal intent routing");
 });
 }
 await t.test("owner DM: the actual suggested sentence grants only its named scope, not a template or a question",async()=>{
   const x=await bot("真实范围"),text="持续改进 github.com/llyb120/vega，只动本地分支不推远端，每批交付报告+patch，验收后才合";
   let count=0;engine.providers.chat=async()=>{count++;return {role:"assistant",text:"收到提问。"};};
   await send(x,"BOT 让我说「"+text+"」，为何不给开自动循环？");
   let proposed=false;
   engine.providers.chat=async()=>{count++;return !proposed?(proposed=true,{role:"assistant",calls:[{name:"employee_task_create",id:"model-only-scope",arguments:{continuous:true,instructions:text}}]}):{role:"assistant",text:"仅供讨论。"};};
   const quoted=await send(x,"这句话是示例：「"+text+"」");assert(proposed);
   assert((await store.messages(quoted.id)).some(m=>m.role==="tool"&&m.callId==="model-only-scope"&&m.error),"model-proposed persistence from quoted text was denied");
   assert.equal((await plans(x)).length,0,"quoted model-written scope is not execution authority");
   count=0;const dm=await send(x,text);const [p]=await plans(x);
   assert(p?.matterId);assert.equal(p.text,text);assert.equal(count,0);assert(await store.object("rsi-matter-grant",p.id));
   const ref={matterId:p.matterId,anchorTaskId:p.id};
   await send(x,"持续改进",ref);await send(x,"持续改进");assert.equal((await plans(x)).length,1);
   assert((await store.messages(dm.id)).at(-1)?.text?.includes("已经开启"));assert.equal(count,0);
   await send(x,"继续原事项",ref);assert.equal((await plans(x)).length,1);assert.equal(count,0);
   await send(x,"自动循环还是不给开（系统第三次拦了）为何不给开",ref);assert((await store.messages(dm.id)).at(-1)?.text?.includes("已经开启"));
   await send(x,"暂停这个事项的持续改进",ref);await send(x,"开启自动循环",ref);
   assert((await x.employee.findTask(p.id))?.rsi?.control?.paused);assert((await store.messages(dm.id)).at(-1)?.text?.includes("已暂停"));
   await call(x.base+"/control",{action:"stop",id:p.id});await send(x,"持续改进",ref);
   assert.equal((await plans(x)).length,1);assert.equal((await x.employee.findTask(p.id))?.status,"stopped");
 });
 await t.test("persisted original recurring direction binds current human follow-up without retyping; ordinary old scope needs one actual decision",async()=>{
   const direct=await bot("原事项持续申请");
   await call(direct.base+"/control",{action:"settings",rsiEnabled:false});
   const old=await ordinary(direct,"持续改进 synthetic-repo，只动本地分支不推远端");
   await call(direct.base+"/control",{action:"settings",rsiEnabled:true});
   let model=0;engine.providers.chat=async()=>{model++;return {role:"assistant",text:"普通消息。"};};
   await send(direct,"今天的进度如何？");model=0;
   await send(direct,"按原范围持续改进",old.ref);const [p]=await plans(direct);
   assert(p?.rsi?.handoff);assert.equal(p.rsi.handoff.sourceSeq,old.row.chatSource?.seq);
   assert.equal(p.rsi.handoff.context?.scopeText,old.row.text);assert.equal(p.rsi.handoff.context?.scopeMode,"prior");assert.equal(model,0);
   await send(direct,"开启自动循环",old.ref);assert.equal((await plans(direct)).length,1);
   const x=await bot("单次事项"),a=await ordinary(x,"检查 synthetic-test 日志");model=0;
   engine.providers.chat=async()=>{model++;return {role:"assistant",text:"普通消息。"};};
   const why=await send(x,"自动循环还是不给开（系统第三次拦了）为何不给开",a.ref);
   assert.equal((await plans(x)).length,0);assert((await store.messages(why.id)).at(-1)?.text?.includes("单次"));
   const ask=await send(x,"开启自动循环",a.ref);const card=(await store.messages(ask.id)).findLast(m=>m.rsiNaturalChoice);
   assert(card?.rsiNaturalChoice&&card.text?.includes(a.row.text));assert.equal((await plans(x)).length,0);
   const decision=card.rsiNaturalChoice.id,option=card.rsiNaturalChoice.options[0].token;
   const cached=await call(x.base+"/chat?limit=30"),cachedHead=Math.max(...cached.messages.map((m:any)=>m.seq));assert(cachedHead>=card.seq!);
   const member=await app.auth.add({username:"scope-confirm-member",role:"operator",password:"synthetic-scope-member"});
   await changeShare(x.employee,owner,{userId:member.id,access:"use",settings:true});
   const h={Origin:origin,"Content-Type":"application/json"};await call("/auth/login",{username:member.username,password:"synthetic-scope-member"},200,h);
   await call(x.base+"/rsi-control-choice",{decision,option},403,h);
   await send(x,"开启自动循环",undefined,200,messageId(),h);assert.equal((await plans(x)).length,0);
   await call(x.base+"/rsi-control-choice",{decision,option});const [applied]=await plans(x);assert(applied?.rsi?.handoff);
   assert.equal(applied.rsi.handoff.context?.scopeMode,"confirm");
   assert.equal(applied.rsi.handoff.matterId,a.row.matterId);assert.equal(applied.rsi.handoff.context?.scopeText,a.row.text);
   const delta=await call(x.base+"/chat?after="+cachedHead+"&updatedAfter="+(cached.updateRev||0));
   assert(delta.messages.some((m:any)=>m.seq===card.seq&&m.rsiNaturalChoice?.resolved),"a cached transcript receives the original card's resolved state");
   assert(!(await store.messages(ask.id)).some(m=>m.intentAnnotation),"granting RSI never synthesizes an intent correction");
   const persisted=await store.object<any>("rsi-natural-control-decision",decision);assert.equal(persisted.selected.planId,applied.id);
   assert.equal((await call(x.base+"/rsi-control-choice",{decision,option})).duplicate,true);
   await send(x,"持续改进",a.ref);assert.equal((await plans(x)).length,1);assert.equal(model,0);
   const altered=await bot("无效确认"),b=await ordinary(altered,"检查 authentication-test 日志");
   engine.providers.chat=async()=>({role:"assistant",text:"普通消息。"});
   await send(altered,"开启自动循环",b.ref);const c=(await store.messages(b.dm.id)).findLast(m=>m.rsiNaturalChoice)!.rsiNaturalChoice!;
   await send(altered,"只想看看进度");await call(altered.base+"/rsi-control-choice",{decision:c.id,option:c.options[0].token},409);
   assert.equal((await plans(altered)).length,0);
   const expires=await send(altered,"开启自动循环",b.ref);const last=(await store.messages(expires.id)).findLast(m=>m.rsiNaturalChoice)!.rsiNaturalChoice!;
   const d=await store.object<any>("rsi-natural-control-decision",last.id);d.expires=Date.now()-1;await store.save("rsi-natural-control-decision",last.id,d);
   await call(altered.base+"/rsi-control-choice",{decision:last.id,option:last.options[0].token},409);
   await send(altered,"开启自动循环，同时把 synthetic-test 推到远端",b.ref);
   assert.equal((await plans(altered)).length,0);await send(altered,"持续改进",a.ref,409);
 });
 await t.test("ordinary origin explicit cadence positive and unscoped fresh grant negative",async()=>{
  const x=await bot("普通事项核查");const a=await ordinary(x,"调研 vega 仓库有哪些可改动/可改进的内容");let model=0;
  engine.providers.chat=async()=>{model++;return {role:"assistant",text:"普通对话。"};};
  await send(x,"持续改进 vega",a.ref);const [p]=await plans(x);assert.equal(p?.rsi?.handoff?.anchorTaskId,a.row.id);
  assert.equal(model,0);
  const y=await bot("无明确事项");await send(y,"半小时后再看看");assert.equal((await plans(y)).length,0);
  await send(y,"持续检查测试日志");const [old]=await plans(y);assert(old?.matterId);
  await call(y.base+"/control",{action:"stop",id:old.id});assert.equal((await y.employee.findTask(old.id))?.status,"stopped");
  await send(y,"持续检查测试日志");const [a2,b2]=await plans(y);assert.equal(a2.id,old.id);assert(b2&&b2.id!==a2.id&&b2.matterId!==a2.matterId&&!b2.rsi?.handoff);
 });
 for(const mode of ["timed","confirm","prior"] as const)await t.test("durable "+mode+" owner grant: original work -> timer -> real work -> quiet next scan -> stop",async clock=>{
  const x=await bot("持续改进员 "+mode);
  if(mode==="prior")await call(x.base+"/control",{action:"settings",rsiEnabled:false});
  const a=await ordinary(x,mode==="prior"?"持续改进 nightly-fixtures，只动本地分支不推远端":"调研 vega 仓库有哪些可改动/可改进的内容");
  if(mode==="prior")await call(x.base+"/control",{action:"settings",rsiEnabled:true});
  let model=0;engine.providers.chat=async()=>{model++;return {role:"assistant",text:"普通对话。"};};
  const text=mode==="timed"?"做完不要停着，过上半个小时再看看有没有新的要做的":"开启自动循环";
  const message=messageId();const dm=await send(x,text,mode==="timed"?undefined:a.ref,200,message);
  if(mode==="confirm"){
    assert.equal((await plans(x)).length,0,"do not start from a one-off message");
    const card=(await store.messages(dm.id)).at(-1)?.rsiNaturalChoice;assert(card);
    await call(x.base+"/rsi-control-choice",{decision:card.id,option:card.options[0].token});
  }
  if(mode!=="timed")await send(x,"每隔30分钟复扫新增事项",a.ref);
  const [p]=await plans(x);assert(p,"must schedule a durable grant");
  assert.equal(p.rsi?.handoff?.matterId,a.row.matterId);assert.equal(p.rsi?.handoff?.anchorTaskId,a.row.id);assert.equal(p.text,text);
  assert.equal(p.rsi?.handoff?.context?.scopeText,a.row.text);assert.equal(model,0);
  assert.equal(p.schedule?.repeat?.kind==="interval"&&p.schedule.repeat.everyMinutes,30);
  if(mode==="timed"){
  assert((await store.messages(dm.id)).some(m=>m.role==="assistant"&&m.text?.includes("每批工作完成后，等 30 分钟")&&m.text.includes("无新的就静默")));
  await send(x,text,undefined,200,message);assert.equal((await plans(x)).length,1);
  assert.equal(model,0,"same client replay cannot invoke the model or add authority");
  // A differently worded new cadence is not permission to run two grants
  // for the same selected scope or silently drop additional restrictions.
  await send(x,"完成这批后接着跟进，每隔45分钟复查新增事项，只读核查",a.ref);
  assert.equal((await plans(x)).length,1,"same matter cannot spawn overlapping live grants");
  assert.equal((await x.employee.findTask(p.id))?.rsi?.handoff?.context?.intervalMinutes,30);assert.equal((await x.employee.findTask(p.id))?.rsi?.cadence,undefined);
  }else{
    assert.equal(p.rsi?.handoff?.context?.scopeMode,mode);
    assert.equal(p.rsi?.handoff?.context?.intervalMinutes,undefined,"no invented 30-minute default");
    assert.equal(p.rsi?.cadence?.intervalMinutes,30,"explicit subsequent owner cadence is independently recorded");
  }
  // The real scheduler, DB and Engine use a deterministic wall clock only:
  // no actual 30-minute waits and no synthetic claim of a worker receipt.
  clock.mock.timers.enable({apis:["Date"],now:Date.now()});
  const wait=async(fn:()=>boolean|Promise<boolean>,label:string)=>{const end=performance.now()+10000;while(!await fn()&&performance.now()<end)await new Promise(r=>setTimeout(r,10));assert(await fn(),label);};
  const scans=()=>x.employee.state({runs:false}).then(s=>s.tasks.filter(q=>q.rsi?.kind==="scan"));
  const livingStatus=async()=>{
    const feed=await call(x.base+"/tasks/"+a.row.id+"/matter-feed?lane=timeline");
    const card=(await call(x.base+"/active-intents")).cards.find((q:any)=>q.task===p.id);
    assert(card?.rsiStatus);assert.deepEqual(feed.rsiStatuses,[card.rsiStatus]);
    return card.rsiStatus;
  };
  assert.equal((await livingStatus()).state,"waiting_origin");
  assert.equal((await livingStatus()).nextCheckAt,undefined);
  const scanIds=new Set<string>(),workIds=new Set<string>();
  let allowWork!:()=>void;const gate=new Promise<void>(r=>allowWork=r);
  let workEntered=false;
  engine.providers.chat=async(_model,_system,history,tools,_sig,_emit,thread)=>{
    const session=thread?await store.session(thread):undefined,task=session?.taskId?await x.employee.findTask(session.taskId):undefined;
    assert(task,"fixture model invocation is scoped to the real task");
    if(task.rsi?.kind==="scan"){
      scanIds.add(task.id);
      assert(JSON.stringify(history).includes(a.row.text),"RSI scan must see exact original owner's scope");
      if(scanIds.size===1&&!history.some(m=>m.role==="tool"&&m.callId==="synthetic-new-item")){
        assert(tools.some(d=>d.name==="observe"));
        return {role:"assistant",calls:[{id:"synthetic-new-item",name:"observe",arguments:{decision:"work",source:"owner",goal:"核查本机合成记录 A",reason:"需核实",acceptance:"核对 A"}}]};
      }
      return {role:"assistant",text:"没有其他新的合成记录。"};
    }
    if(task.rsi?.kind==="work"){
      workIds.add(task.id);
      if(!history.some(m=>m.role==="tool"&&m.callId==="synthetic-done-"+task.id)){workEntered=true;await gate;}
    }else assert.equal(task.id,a.row.id,"no unrelated task may run");
    if(tools.some(d=>d.name==="task_complete")&&!history.some(m=>m.role==="tool"&&m.callId==="synthetic-done-"+task.id)){
      return {role:"assistant",text:"本机合成核查完成。",calls:[{id:"synthetic-done-"+task.id,name:"task_complete",arguments:{summary:"本机合成核查完成。",evidence:"仅验证本机调度和交付，不声明外部核查。",deliverableRefs:[]}}]};
    }
    return {role:"assistant",text:"本机核查结束。"};
  };
  const state=()=>x.employee.findTask(p.id);
  const tick=async(at=Date.now())=>{assert(at>=Date.now());clock.mock.timers.setTime(at);await x.employee.tick(at);};
  const drained=()=>wait(()=>x.employee.waitIdle(0),"real worker drained");
  try{
    await tick();await drained();
    const prior=await x.employee.findTask(a.row.id);assert.equal(prior?.status,"done");assert(prior.deliveryVersions?.at(-1)?.id);
    assert.equal((await scans()).length,0,"must not scan immediately when original task publishes");
    // A genuine handoff receipt is released exactly once; at the interval
    // deadline the next scheduler pass starts the newly scoped scan.
    const due=(await state())!.schedule!.dueAt;
    assert.equal(due,prior.finishedAt!+30*60_000);
    assert.equal((await state())?.rsi?.handoff?.releasedVersion,prior.deliveryVersions!.at(-1)!.id);
    assert.equal((await store.object<any>("rsi-handoff-released",p.id))?.version,prior.deliveryVersions!.at(-1)!.id);
    const eligible=await livingStatus();assert.equal(eligible.state,"waiting_scan");assert.equal(eligible.nextCheckAt,due);
    assert.deepEqual(eligible.cadence,{kind:"fixed",minutes:30});
    await tick(due-1);await drained();assert.equal((await scans()).length,0);
    await tick(due);await drained();assert.equal(scanIds.size,1);
    await tick();await wait(()=>workEntered,"actual scoped work is running");
    const fallback=(await state())!.schedule!.dueAt;await tick(fallback);
    assert.equal(scanIds.size,1,"no overlapping scan while first batch remains live");
    allowWork();await drained();
    assert.equal(workIds.size,1);
    const work=(await x.employee.state({runs:false})).tasks.find(q=>q.rsi?.kind==="work"&&q.rsi.planId===p.id);
    assert.equal(work?.status,"done");assert(work?.deliveryVersions?.at(-1)?.id);
    const nextDue=(await state())!.schedule!.dueAt;assert.equal(nextDue,work.finishedAt!+30*60_000);
    const feed=await call(x.base+"/tasks/"+a.row.id+"/matter-feed?lane=timeline");
    assert(feed.cards.some((q:any)=>q.kind==="report"&&q.task===work.id),"new publication belongs to the existing matter");
    // Pause, resume before the user's due time, then allow the actual quiet
    // scan. Turning the default mode on must not move this explicit due early.
    await call(x.base+"/control",{action:"settings",rsiEnabled:false});
    await tick(nextDue-1);await drained();assert.equal(scanIds.size,1);
    await call(x.base+"/control",{action:"settings",rsiEnabled:true});
    await tick();await drained();assert.equal(scanIds.size,1);
    const priorNotices=(await store.messages(dm.id)).filter(m=>m.role==="assistant"&&m.delivery).length;
    await tick(nextDue);await drained();assert.equal(scanIds.size,2);
    assert.equal(workIds.size,1,"quiet scan must not fabricate a new work");
    assert.equal((await store.messages(dm.id)).filter(m=>m.role==="assistant"&&m.delivery).length,priorNotices,"quiet scan has no new delivery bubble");
    const quietDue=(await state())!.schedule!.dueAt;assert.equal(quietDue,Date.now()+30*60_000);
    // Stop terminates authority even when a previously computed timer arrives.
    await call(x.base+"/control",{action:"stop",id:p.id});
    await tick(quietDue);await drained();assert.equal(scanIds.size,2);
    assert.equal((await state())?.status,"stopped");
  }finally{allowWork();await drained();}
 });
 await t.test("ordinary and contextual cadence cannot open overlapping grants for one verified matter in either direction",async()=>{
   const contextual="做完不要停着，过上半个小时再看看有没有新的要做的",standard="持续改进 vega";
   for(const [first,second,minutes] of [[contextual,standard,30],[standard,contextual,15]] as const){
     const x=await bot("双向委托边界 "+minutes);const a=await ordinary(x,"调研 vega 仓库有哪些可改动/可改进的内容");
     let model=0;engine.providers.chat=async()=>{model++;return {role:"assistant",text:"普通对话。"};};
     const originalClient=messageId();await send(x,first,a.ref,200,originalClient);const [old]=await plans(x);assert(old?.rsi?.handoff?.matterId===a.row.matterId);
     await send(x,first,a.ref,200,originalClient);await send(x,first,a.ref);assert.equal((await plans(x)).length,1,"original client retry and same owner directive with new client id reuse grant");
     const dm=await send(x,second,a.ref);
     const now=await plans(x);assert.equal(now.length,1,"no second standard/contextual grant for the same verified matter");
     assert.equal(now[0].id,old.id);assert.equal(now[0].schedule?.repeat?.kind==="interval"&&now[0].schedule.repeat.everyMinutes,30);
     assert.equal(now[0].text,old.text);assert.deepEqual(now[0].rsi?.handoff?.context,old.rsi?.handoff?.context);
     if(minutes===30)assert((await store.messages(dm.id)).some(m=>m.role==="assistant"&&m.error&&m.text?.includes("原事项已有运行中的持续委托")), "reject overlapping standard direction without a requested time");
     else assert.equal(now[0].rsi?.cadence?.intervalMinutes,30,"clear timing-only request updates the same original grant");
     assert.equal(model,0,"deterministic refusal does not run a classifier round");
     await send(x,"持续检查测试日志");
     const independent=(await plans(x)).filter(v=>v.id!==old.id);
     assert.equal(independent.length,1);assert(!independent[0].rsi?.handoff&&independent[0].matterId!==old.matterId,"a genuinely independent resource can still be delegated");
   }
 });
 await t.test("verified predecessor releases before any polling, including grants created after it finished",async()=>{
  for(const before of [true,false]){
    const x=await bot(before?"发布前授权":"发布后授权");const a=await ordinary(x,"调研 vega 仓库有哪些可改动/可改进的内容");
    let calls=0,entered=false,release!:()=>void;const gate=new Promise<void>(r=>release=r);
    engine.providers.chat=async(_m,_s,history,tools,_signal,_emit,thread)=>{
      const session=thread&&await store.session(thread);
      if(session&&session.taskId===a.row.id&&tools.some(d=>d.name==="task_complete")&&!history.some(m=>m.role==="tool"&&m.callId==="antecedent-done")){
        calls++;entered=true;await gate;
        return {role:"assistant",text:"本地合成核查完成。",calls:[{id:"antecedent-done",name:"task_complete",arguments:{summary:"本地合成核查完成。",evidence:"仅验证本机交付，未访问外部数据。",deliverableRefs:[]}}]};
      }
      return {role:"assistant",text:"本地合成核查结束。"};
    };
    await x.employee.tick();const expiry=performance.now()+8000;
    while(!entered&&performance.now()<expiry)await new Promise(r=>setTimeout(r,10));assert(entered);
    const phrase="做完不要停着，过上半个小时再看看有没有新的要做的";
    try{
      if(before){
        await send(x,phrase,a.ref);
        const [p]=await plans(x);
        assert(!p.rsi?.handoff?.releasedVersion);
        const feed=await call(x.base+"/tasks/"+a.row.id+"/matter-feed?lane=timeline");
        assert.equal(feed.rsiStatuses[0].state,"waiting_origin");assert.equal(feed.rsiStatuses[0].nextCheckAt,undefined);
      }
      // No intervening scheduler tick; a genuine final publication alone wakes the exact registered grant.
      release();assert(await x.employee.waitIdle(10000));
      const done=await x.employee.findTask(a.row.id);assert.equal(done?.status,"done");const version=done.deliveryVersions?.at(-1)?.id;assert(version);
      if(!before)await send(x,phrase,a.ref);
      const [p]=await plans(x);assert.equal(p.rsi?.handoff?.releasedVersion,version);
      assert.equal((await store.object<any>("rsi-handoff-released",p.id))?.version,version);
      const due=Math.max(p.createdAt,done.finishedAt!)+30*60_000;
      assert.equal(p.schedule?.dueAt,due);
      const feed=await call(x.base+"/tasks/"+a.row.id+"/matter-feed?lane=timeline"),r=feed.rsiStatuses[0];
      assert.equal(r.state,"waiting_scan");assert.equal(r.nextCheckAt,due);
      assert.deepEqual((await call(x.base+"/active-intents")).cards.find((q:any)=>q.task===p.id)?.rsiStatus,r);
      assert.equal(calls,1);assert(!(await x.employee.state({runs:false})).tasks.some(q=>q.rsi?.kind==="scan"));
    }finally{release();assert(await x.employee.waitIdle(10000));}
  }
 });
 await t.test("unsafe or unbound cadence cannot open a model-proposed loop or one-shot task",async()=>{
   for(const [text,minutes] of [
     ["完成这批后接着跟进，每隔45分钟复查新增事项",45],
     ["每半个小时检查新待办",30],
     ["做完后别停，过上一刻钟再核查新的问题，只读核查，不发布",15],
   ] as const){assert.equal(contextualRsiCadence(text)?.intervalMinutes,minutes,text);assert(!rsiDirection(text));}
   for(const text of ["过半小时再看看有没有新的要做的","做完不要停着，过半小时再看看有没有新的要做的，先征得我同意",
     "做完不要停着，过半小时再看看有没有新的要做的，不要执行","完成后停下来，30分钟后检查新任务",
     "完成后继续，半小时后检查新任务，但有未知条件","完成后不要停，零分钟后检查新工作","完成后不要停，5分钟后检查新工作",
     "这只是讨论：做完不要停着，半小时后核查新任务","半小时后检查新的事项"])assert.equal(contextualRsiCadence(text),undefined,text);
   const x=await bot("无目标持续");
   let calls=0;engine.providers.chat=async()=>++calls===1?{role:"assistant",calls:[{id:"fabricated-task",name:"employee_task_create",arguments:{instructions:"改进所有项目",nextCheckInMinutes:30}}]}:{role:"assistant",text:"请先指定范围。"};
   await send(x,"做完不要停着，过上半个小时再看看有没有新的要做的");
   assert.equal((await plans(x)).length,0);
   assert.equal((await x.employee.state({runs:false})).tasks.length,0,"unbound contextual cadence cannot be converted to a fabricated one-shot");
   const y=await bot("共享权限");const a=await ordinary(y,"调研 vega 仓库有哪些可改动/可改进的内容");
   const member=await app.auth.add({username:"rsi-member",password:"synthetic-member-password",role:"operator"});
   await changeShare(y.employee,owner,{userId:member.id,access:"use",settings:true});
   const h={Origin:origin,"Content-Type":"application/json"};await call("/auth/login",{username:"rsi-member",password:"synthetic-member-password"},200,h);
   await send(y,"做完不要停着，过上半个小时再看看有没有新的要做的",a.ref,409,messageId(),h);
   assert.equal((await plans(y)).length,0);
 });
 await t.test("later owner turn invalidates contextual preflight; revoked owner cannot wake a grant",async()=>{
   const phrase="做完不要停着，过上半个小时再看看有没有新的要做的";
   const x=await bot("变更范围");const a=await ordinary(x,"调研 vega 仓库有哪些可改动/可改进的内容");
   const start=x.employee.startRsi.bind(x.employee);
   const hook=t.mock.method(x.employee,"startRsi",async(...args:Parameters<typeof start>)=>{
     await store.append(a.dm.id,{role:"user",actorId:owner.id,text:"先暂停，尚未授权。"});return start(...args);
   });
   engine.providers.chat=async()=>({role:"assistant",text:"未授权。"});
   try{await send(x,phrase,a.ref);}finally{hook.mock.restore();}
   assert.equal((await plans(x)).length,0,"stale preflight cannot save a persistent grant");
   const y=await bot("撤权范围");const original=await ordinary(y,"调研 vega 仓库有哪些可改动/可改进的内容");
   await send(y,phrase,original.ref);const [p]=await plans(y);assert(p);
   await store.run("UPDATE web_users SET disabled=1 WHERE id=?",owner.id);
   let calls=0;engine.providers.chat=async()=>{calls++;return {role:"assistant",text:"不得运行。"};};
   try{await y.employee.tick();assert.equal((await y.employee.findTask(p.id))?.status,"stopped");assert.equal(calls,0);}
   finally{await store.run("UPDATE web_users SET disabled=0 WHERE id=?",owner.id);}
 });
});
