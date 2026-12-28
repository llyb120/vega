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

test("independent legacy new context must not authorize an implicit cadence edit", {timeout:60000},async t=>{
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

 const x=await bot("独立上下文");
 let model=0;engine.providers.chat=async()=>{model++;return {role:"assistant",text:"普通对话。"};};
 const dm=await send(x,"持续检查测试日志"),[a]=await plans(x);assert(a?.matterId);assert.equal(model,0);
 const before=await x.employee.findTask(a.id);
 await engine.newChatContext(dm.id);
 assert((await store.messages(dm.id)).some(m=>m.role==="assistant"&&m.notice&&m.newSession));
 await send(x,"改为45分钟");
 const after=await x.employee.findTask(a.id);
 console.log(JSON.stringify({before:before?.rsi?.cadence??null,after:after?.rsi?.cadence??null,model,last:(await store.messages(dm.id)).at(-1)?.text}));
 assert.deepEqual(after?.rsi?.cadence,before?.rsi?.cadence,"a new context divider severs implicit adjacency even though history remains");
 assert.equal(model,1,"new-context generic duration should remain normal chat");
 const ref={matterId:a.matterId,anchorTaskId:a.id};
 await send(x,"改为45分钟",ref);
 assert.equal((await x.employee.findTask(a.id))?.rsi?.cadence?.intervalMinutes,45,"explicit current matter remains valid across the divider");
 assert.equal(model,1);
 // Synthetic persisted host marker counterfactuals are not live external
 // group or independent-task operations. The following durations are actual
 // H3 owner messages and must not cross either stored boundary.
 await store.append(dm.id,{role:"assistant",notice:true,newTask:true,text:"合成新事项分隔"});
 await send(x,"改为60分钟");assert.equal((await x.employee.findTask(a.id))?.rsi?.cadence?.intervalMinutes,45);assert.equal(model,2);
 await send(x,"改为60分钟",ref);assert.equal((await x.employee.findTask(a.id))?.rsi?.cadence?.intervalMinutes,60);assert.equal(model,2);
 await store.append(dm.id,{role:"assistant",notice:true,text:"合成历史群组分隔",group:{groupId:"synthetic-cadence-boundary",name:"合成组",seq:1,from:{kind:"user",id:"synthetic-group-user",name:"合成用户"},byOwner:false}});
 await send(x,"改为75分钟");assert.equal((await x.employee.findTask(a.id))?.rsi?.cadence?.intervalMinutes,60);assert.equal(model,3);
 await send(x,"改为75分钟",ref);const final=await x.employee.findTask(a.id);assert.equal(final?.rsi?.cadence?.intervalMinutes,75);assert.equal(final?.text,a.text);assert.equal((await plans(x)).length,1);assert.equal(model,3);

});
