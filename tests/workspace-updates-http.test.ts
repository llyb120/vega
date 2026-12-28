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
test("actual scoped workspace updates acknowledge only a visible frozen head, keep independent view/account state",async t=>{
 const dir=await mkdtemp(join(tmpdir(),"workspace-updates-")),app=createApp().use(authMiddleware).use("/api",apiHandler),server=createServer(toNodeListener(app));
 await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
 const origin="http://127.0.0.1:"+(server.address() as AddressInfo).port,setupToken="fictional-setup-workspace-updates";
 const env={DB_TYPE:"sqlite",VEGA_DB:join(dir,"test.db"),VEGA_TOKEN:setupToken,VEGA_WORKSPACE_ROOT:dir,VEGA_PUBLIC_URL:origin,VEGA_CLOUD_ISOLATION:"0"};
 const old=new Map(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
 let shutdown:(()=>Promise<void>)|undefined;
 t.after(async()=>{await new Promise<void>(resolve=>server.close(()=>resolve()));await shutdown?.();for(const[k,v]of old)v===undefined?delete process.env[k]:process.env[k]=v;await rm(dir,{recursive:true,force:true});});
 t.mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:Date.now()}));t.mock.method(ChromeBridge.prototype,"start",async()=>{});t.mock.method(HeadlessBrowser.prototype,"start",async()=>{});
 const instance=await initialize("","");instance.engine.employee.closed=true;shutdown=createShutdownLifecycle(instance,{disabled:true}).closeAll;
 const {store,engine}=instance,password="synthetic-fixture-workspace-password";
 let headers:Record<string,string>={Origin:origin,"Content-Type":"application/json"};
 const request=async(path:string,body?:object,expected=200)=>{
  const res=await fetch(origin+"/api"+path,{method:body?"POST":"GET",headers,...(body&&{body:JSON.stringify(body)})}),data=await res.json() as any;
  assert.equal(res.status,expected,path+" "+JSON.stringify(data));
  if(path==="/auth/setup"||path==="/auth/login")headers={...headers,Cookie:res.headers.get("set-cookie")!.split(";")[0],"X-CSRF-Token":data.csrfToken};
  return data;
 };
 const {user:owner}=await request("/auth/setup",{setupToken,username:"update-owner",password}),ownerHeaders=headers;
 const bot=await request("/employees",{name:"更新提示测试",cwd:dir}),base="/employees/"+bot.id,employee=await engine.employee.for(bot.id);
 await employee.updateProfile(p=>{p.experimentalAlignment=true;});
 const viewer=await instance.auth.add({username:"update-viewer",role:"viewer",password});
 await request(base+"/sharing",{userId:viewer.id,access:"read"});
 const login=async(username:string)=>{headers={Origin:origin,"Content-Type":"application/json"};await request("/auth/login",{username,password});return headers;};
 const viewerHeaders=await login(viewer.username);headers=ownerHeaders;
 const url=base+"/workspace-updates",get=()=>request(url),ack=(tab:string,token:string,expected=200)=>request(url,{tab,token},expected);
 const presented=async(tab:string)=>request(base+(tab==="intent"?"/matters?view=directory":tab==="artifacts"?"/artifact-feed":"/active-intents"));
 await request(base+"/messages",{text:"/tag 研究组"});
 const empty=await get();assert.deepEqual(empty.tabs,{intent:false,artifacts:false,intentions:false});
 const task=String((await employee.execute("",{action:"add",kind:"todo",title:"真实更新事项",text:"测试发布"})).value.id);
 const session=(await store.newSession({employeeId:bot.id,ownerId:owner.id,taskId:task,cwd:dir})).id;
 await employee.updateTask(task,t=>{t.tag="研究组";t.status="running";t.workSession=session;t.plan=[{content:"提交实际产物",status:"in_progress"}];});
 async function publish(text:string){
  employee.busy.set(task,{session,computer:false});
  try{const row=await store.append(session,{role:"assistant",model:"fixture/model",text});
    const result=await employee.execute(task,{action:"progress",text:"提交实际产物",stepOutput:{step:1,label:"真实输出",ref:row.seq}});
    assert(result.value?.stepOutput);}
  finally{employee.busy.delete(task);}
 }
 let providerCalls=0;engine.providers.chat=async()=>{providerCalls++;throw Error("unexpected model")};
 await publish("真实第一份资料。");
 const first=await get();assert.deepEqual(first.tabs,{intent:true,artifacts:true,intentions:false});
 assert.deepEqual(await get(),first,"repeated GET must not invent a change or mutate read state");
 const m1=await presented("intent"),a1=await presented("artifacts");assert(m1.updateReceipt&&a1.updateReceipt);
 await ack("intent",m1.updateReceipt);assert.deepEqual((await get()).tabs,{intent:false,artifacts:true,intentions:false});
 headers=viewerHeaders;const shared=await get();assert.deepEqual(shared.tabs,{intent:true,artifacts:true,intentions:false});
 const sharedPage=await presented("artifacts");assert(sharedPage.updateReceipt&&sharedPage.updateReceipt!==a1.updateReceipt);
 await ack("artifacts",a1.updateReceipt,409);assert((await get()).tabs.artifacts);
 await ack("artifacts",sharedPage.updateReceipt);assert.equal((await get()).tabs.artifacts,false);
 headers=ownerHeaders;assert((await get()).tabs.artifacts);
 await publish("真实另一份资料。");
 const second=await get();assert(second.tabs.intent&&second.tabs.artifacts);
 await ack("artifacts",a1.updateReceipt,409);assert((await get()).tabs.artifacts);
 const a2=await presented("artifacts");assert(a2.updateReceipt!==a1.updateReceipt);await ack("artifacts",a2.updateReceipt);
 assert.equal((await get()).tabs.artifacts,false);
 await employee.updateTask(task,t=>{t.revision=0;t.requirementHistory=[{version:1,revision:0,at:Date.now(),goal:"真实当前目标",acceptance:"实际核对",counterexample:"不可猜测"}]});
 const active=await get();assert(active.tabs.intentions&&active.tabs.intent);assert.equal(active.tabs.artifacts,false);
 const i1=await presented("intentions");assert(i1.updateReceipt);
 await ack("intentions",i1.updateReceipt);assert.equal((await get()).tabs.intentions,false);
 await employee.updateTask(task,t=>{t.revision=1;t.requirementHistory!.push({version:2,revision:1,at:Date.now(),goal:"调整后真实有效目标",acceptance:"新版核对",counterexample:"不可猜测"});});
 const i2=await presented("intentions");assert(i2.updateReceipt&&i2.updateReceipt!==i1.updateReceipt&&i2.cards.some((c:any)=>c.title==="调整后真实有效目标"));
 assert.deepEqual((await get()).tabs,{intent:true,artifacts:false,intentions:true});
 await ack("intentions",i1.updateReceipt,409);
 await employee.updateTask(task,t=>{t.status="done";});
 assert.equal((await get()).tabs.intentions,false,"finished task must not produce an active intent badge");
 await ack("intentions",i2.updateReceipt,409);
 const freshOwner=await login(owner.username);assert.equal((await get()).tabs.artifacts,false);
 await request(base+"/messages",{text:"/tag 其他组"});assert((await get()).tabs.intent,"chat default tag is not a workspace filter");
 await request(base+"/messages",{text:"/tag 研究组"});assert.equal((await get()).tabs.artifacts,false);
 await request(base+"/sharing",{userId:viewer.id,access:"revoked"});
 headers=viewerHeaders;await request(url,undefined,404);await ack("artifacts",sharedPage.updateReceipt,404);
 headers=freshOwner;
 // A published report, a private repair/draft, then a genuinely delivered
 // revision. Read receipts come from actual H3 directory/artifact projections.
 const reportTask=String((await employee.execute("",{action:"add",kind:"todo",title:"正式报告",text:"冻结版本"})).value.id);
 const reportSession=(await store.newSession({employeeId:bot.id,ownerId:owner.id,taskId:reportTask,cwd:dir})).id;
 const {saveDeliveryVersion}=await import("../server/core/delivery-versions");
 const report=async(text:string,deliver:boolean)=>{
  await employee.updateTask(reportTask,async t=>{
   t.status=deliver?"done":"running";t.summary=text;t.workSession=reportSession;t.deliverable=text;
   const saved=await saveDeliveryVersion(store,bot.id,t,text,deliver?"final":"reviewing",undefined,text);assert(saved);
   if(deliver){const p=await employee.profile();await (employee as any).publishFinalDeliveryToChat(p.chatSession||(await employee.chat(owner.id)).id,t,
      {role:"assistant",delivery:true,conclusion:"success",text,deliveryVersion:saved.version,tasks:[{id:reportTask,title:"正式报告",status:"done"}]},false);}
  });
 };
 await report("V1 已正式交付的准确报告。",true);
 const firstReport=await presented("artifacts"),firstMatter=await presented("intent");
 assert(firstReport.cards.some((c:any)=>c.text?.includes("V1 已正式"))&&firstReport.updateReceipt&&firstMatter.updateReceipt);
 await ack("artifacts",firstReport.updateReceipt);await ack("intent",firstMatter.updateReceipt);
 assert.deepEqual((await get()).tabs,{intent:false,artifacts:false,intentions:false});
 await report("V2 仅保存待补证修订，未正式发布。",false);
 assert.deepEqual((await get()).tabs,{intent:false,artifacts:false,intentions:false});
 const beforeRelease=await presented("artifacts");
 assert(beforeRelease.cards.some((c:any)=>c.text?.includes("V1 已正式"))&&!beforeRelease.cards.some((c:any)=>c.text?.includes("V2 仅保存")));
 await employee.updateTask(reportTask,t=>{t.status="queued";t.progress=[{at:Date.now(),text:"内部工具状态"}]});
 assert.deepEqual((await get()).tabs,{intent:false,artifacts:false,intentions:false});
 await report("V3 新版正式交付。",true);
 const v3=await presented("artifacts");
 assert(v3.updateReceipt&&v3.updateReceipt!==firstReport.updateReceipt&&v3.cards.some((c:any)=>c.text?.includes("V3 新版")));
 const v3Matter=v3.cards.find((c:any)=>c.text?.includes("V3 新版")).matter.id;
 const focusedV3=await request(base+"/artifact-feed?matter="+encodeURIComponent(v3Matter));assert(focusedV3.cards.some((c:any)=>c.text?.includes("V3 新版")));
 assert.equal(focusedV3.updateReceipt,undefined,"explicit single-matter filter must not consume the full BOT's artifact unread scope");
 await ack("artifacts",firstReport.updateReceipt,409);assert((await get()).tabs.artifacts);
 await ack("artifacts",v3.updateReceipt);assert.equal((await get()).tabs.artifacts,false);
 // Owner-only accepted current intent is a real owner event, never a
 // public index head or an indication that another user's private record exists.
 const privateBot=await request("/employees",{name:"独立私有更新",cwd:dir}),privateBase="/employees/"+privateBot.id,privateEmployee=await engine.employee.for(privateBot.id);
 await privateEmployee.updateProfile(p=>{p.experimentalAlignment=true;});
 const privateTask=String((await privateEmployee.execute("",{action:"add",kind:"todo",title:"仅主人原件",text:"私有意图"})).value.id);
 const ps=(await store.newSession({employeeId:privateBot.id,ownerId:owner.id,taskId:privateTask,cwd:dir})).id;
 await privateEmployee.updateTask(privateTask,async t=>{
   t.status="running";t.workSession=ps;t.revision=0;
   const saved=await saveDeliveryVersion(store,privateBot.id,t,"合成私有未发布正文","reviewing",undefined,"合成私有未发布正文",undefined,false,undefined,undefined,owner.id);
   assert(saved);t.requirementHistory=[{version:1,revision:0,at:Date.now(),goal:"主人专属当前目标",acceptance:"真实验收",counterexample:"不可猜测"}];
 });
 assert.deepEqual((await request(privateBase+"/workspace-updates")).tabs,{intent:true,artifacts:false,intentions:true});
 const privateOwnerReceipt=(await request(privateBase+"/active-intents")).updateReceipt;assert(privateOwnerReceipt);
 await request(privateBase+"/sharing",{userId:viewer.id,access:"read"});
 headers=viewerHeaders;
 assert.deepEqual((await request(privateBase+"/workspace-updates")).tabs,{intent:false,artifacts:false,intentions:false});
 assert.equal((await request(privateBase+"/active-intents")).updateReceipt,undefined);
 await request(privateBase+"/workspace-updates",{tab:"intentions",token:privateOwnerReceipt},409);
 const bad=await fetch(origin+"/api"+privateBase+"/workspace-updates",{method:"POST",headers:{Origin:origin,"Content-Type":"application/json",Cookie:viewerHeaders.Cookie},body:JSON.stringify({tab:"intentions",token:privateOwnerReceipt})});assert.equal(bad.status,403);
 await request(privateBase+"/control",{action:"stop",id:privateTask},403);
 headers=freshOwner;
 const publicRows=await store.all("SELECT id FROM objects WHERE kind=? OR kind=?","workspace-update:"+privateBot.id+":public:intent","workspace-update:"+privateBot.id+":public:intentions");
 assert.equal(publicRows.length,0,"private current updates must not enter public index");
 assert.equal(providerCalls,0);
});
