import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdir,mkdtemp,writeFile,rm} from "node:fs/promises";
import {join,basename} from "node:path";
import {createApp,createRouter,toNodeListener} from "h3";
import type {AddressInfo} from "node:net";
import vue from "@vitejs/plugin-vue";
import {createServer} from "vite";
import {Catalog} from "../server/core/catalog";
import {ChromeBridge} from "../server/core/chrome-bridge";
import {HeadlessBrowser} from "../server/core/headless";
import {initialize,createShutdownLifecycle} from "../server/core/application";
import authMiddleware from "../server/middleware/auth";
import eventsGet from "../server/routes/api/events.get";
import eventsPost from "../server/routes/api/events.post";
import eventsSubscribe from "../server/routes/api/events/subscribe.post";
import apiHandler from "../server/routes/api/[...path]";
import {flowAuditKind} from "../server/core/flow-audit";
import {browserFixtureResult} from "./browser-fixture-result";

test("real execution record retries the same missing ID, preserves historical scope and fences late or denied reads",{
 skip:process.env.VEGA_TEST_CHROME!=="1",timeout:150000,
},async t=>{
 const root=process.cwd(),tmp=join(root,".tmp");await mkdir(tmp,{recursive:true});
 const dir=await mkdtemp(join(tmp,"employee-session-retry-"));
 const router=createRouter().get("/events",eventsGet).post("/events",eventsPost).post("/events/subscribe",eventsSubscribe);
 const listener=toNodeListener(createApp().use(authMiddleware).use("/api",router.handler).use("/api",apiHandler));
 let transition:((step:string)=>Promise<void>)|undefined,shutdown:(()=>Promise<void>)|undefined;
 const server=await createServer({configFile:false,root,logLevel:"error",plugins:[vue(),{
  name:"real-record-api",configureServer(vite){
   vite.middlewares.use((req,res,next)=>{
    if(req.url?.startsWith("/api/")){listener(req,res);return;}
    if(req.url?.startsWith("/__record_transition/")&&req.method==="POST"){
     const step=req.url.slice("/__record_transition/".length);
     void(async()=>{try{assert(transition);await transition(step);res.writeHead(204).end();}catch(e){res.writeHead(500).end(String(e));}})();return;
    }
    next();
   });
  },
 }],server:{host:"127.0.0.1",port:0,watch:null,fs:{allow:[root,join(root,"..")]}}});
 let prior:Map<string,string|undefined>|undefined;
 t.after(async()=>{
  await server.close();await shutdown?.();
  if(prior)for(const[k,v]of prior)v===undefined?delete process.env[k]:process.env[k]=v;
  await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});
 });
 await server.listen();
 const origin="http://127.0.0.1:"+(server.httpServer!.address() as AddressInfo).port;
 const token="synthetic-record-retry-setup",password="synthetic-record-retry-password";
 const env={DB_TYPE:"sqlite",VEGA_DB:join(dir,"state.db"),VEGA_TOKEN:token,VEGA_WORKSPACE_ROOT:dir,VEGA_PUBLIC_URL:origin,VEGA_CLOUD_ISOLATION:"0"};
 prior=new Map(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
 t.mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:Date.now()}));
 t.mock.method(ChromeBridge.prototype,"start",async()=>{});t.mock.method(HeadlessBrowser.prototype,"start",async()=>{});
 const instance=await initialize("",""),{store,engine}=instance;
 instance.engine.employee.closed=true;shutdown=createShutdownLifecycle(instance,{disabled:true}).closeAll;
 let headers:Record<string,string>={Origin:origin,"Content-Type":"application/json"};
 const post=async(path:string,body:object)=>{
  const r=await fetch(origin+"/api"+path,{method:"POST",headers,body:JSON.stringify(body)}),value=await r.json() as any;
  assert.equal(r.status,200,JSON.stringify(value).slice(0,200));
  if(path==="/auth/setup"||path==="/auth/login")headers={...headers,Cookie:r.headers.get("set-cookie")!.split(";")[0],"X-CSRF-Token":value.csrfToken};
  return value;
 };
 const {user:owner}=await post("/auth/setup",{setupToken:token,username:"record-owner",password}),ownerHeaders=headers;
 await instance.auth.updateOnboarding(owner.id,"skip",(await instance.auth.onboarding(owner.id))!.revision);
 const addBot=async(name:string,ownerId:string,marker:string,many=false)=>{
  const bot=await post("/employees",{name,cwd:dir}),worker=await engine.employee.for(bot.id);
  const id=(await worker.execute("",{action:"add",kind:"todo",title:name+" public task",text:"Read public fixture"})).value.id as string;
  const session=await store.newSession({cwd:dir,employeeId:bot.id,ownerId,taskId:id,title:marker+" TITLE",scene:"lightweight"});
  await worker.updateTask(id,t=>{t.status="done";t.finishedAt=Date.now();t.workSession=session.id;},{schedule:false,notify:false});
  if(many)for(let i=0;i<88;i++)await store.append(session.id,{role:"assistant",text:"B_RECORD_PAGE_"+i+" "+("Long synthetic previous record. ".repeat(30))});
  await store.append(session.id,{role:"assistant",text:marker});
  return {bot:bot.id,id,session,worker};
 };
 const a=await addBot("Record A",owner.id,"EXACT_OWNER_A");
 const legacy=await store.newSession({cwd:dir,employeeId:a.bot,ownerId:owner.id,taskId:a.id,title:"LEGACY_RECORD_TITLE",scene:"lightweight"});
 await store.append(legacy.id,{role:"assistant",text:"EXACT_LEGACY_ORIGINAL"});
 const oldWithoutBot=await store.newSession({cwd:dir,ownerId:owner.id,taskId:a.id,title:"LEGACY_SCOPELESS_TITLE",scene:"lightweight"});
 await store.append(oldWithoutBot.id,{role:"assistant",text:"EXACT_LEGACY_WITHOUT_BOT"});
 const unrelated=await store.newSession({cwd:dir,ownerId:owner.id,taskId:a.id,title:"UNLINKED_SCOPELESS_TITLE",scene:"lightweight"});
 await store.append(unrelated.id,{role:"assistant",text:"EXACT_UNLINKED_WITHOUT_BOT"});
 await a.worker.updateTask(a.id,t=>{t.legacyWorkSession=legacy.id;t.previousSessions=[oldWithoutBot.id];},{schedule:false,notify:false});
 const b=await addBot("Record B",owner.id,"EXACT_OWNER_B",true);
 const flowParent=await addBot("Flow Parent",owner.id,"EXACT_FLOW_PARENT");
 const flowOnly=await addBot("Flow Call",owner.id,"EXACT_FLOW_CALL");
 const flowSwitch=await addBot("Flow Switch",owner.id,"EXACT_FLOW_SWITCH");
 const seedFlow=async(target:typeof a,marker:string)=>{
  const id="fixture-"+marker,at=Date.now();
  const anchor=(await store.append(target.session.id,{role:"assistant",calls:[{id:"submit-"+id,name:"task_complete",arguments:{summary:"Synthetic report"}}]})).seq!;
  await store.save("flow-call:"+target.session.id,id,{id,role:"audit",at,endedAt:at+3,anchor,status:"returned"});
  await store.save(flowAuditKind(target.session.id),id,{id,role:"audit",mode:"review",at,endedAt:at+3,status:"returned",model:"p/"+marker,providerScope:"system",input:"Synthetic",proposal:{summary:marker},parsedReply:{kind:"verdict",passed:true,basis:"receipts",refs:[],missing:[]}});
  await store.append(target.session.id,{role:"user",text:"Synthetic parent follow-up"});
  await store.append(target.session.id,{role:"assistant",text:"EXACT_AUTHORIZED_PARENT_MESSAGE"});
  return id;
 };
 const parentCall=await seedFlow(flowParent,"EXACT_PARENT_DETAIL"),onlyCall=await seedFlow(flowOnly,"EXACT_ONLY_DETAIL"),switchCall=await seedFlow(flowSwitch,"EXACT_SWITCH_DETAIL");
 const delayed=await store.newSession({cwd:dir,employeeId:a.bot,ownerId:owner.id,taskId:a.id,title:"RESTORED_RECORD_TITLE",scene:"lightweight"});
 // Deliberately model a retained historic dangling ID. A normal new
 // task session is persisted before linking; this does not simulate or
 // assert a nonexistent normal startup race.
 await store.deleteSession(delayed.id);
 const foreign=await instance.auth.add({username:"record-foreign",role:"operator",password});
 headers={Origin:origin,"Content-Type":"application/json"};
 await post("/auth/login",{username:"record-foreign",password});
 const privateBot=await addBot("Shared Record",foreign.id,"EXACT_FOREIGN_PRIVATE_RECORD");
 await post("/employees/"+privateBot.bot+"/sharing",{userId:owner.id,access:"use"});
 headers=ownerHeaders;
 // Same denial for missing and valid but foreign. Sharing results and
 // administrative role do not authorize raw normal-session inspection.
 const read=async(id:string)=>fetch(origin+"/api/sessions/"+id+"?limit=1",{headers});
 const denial=await read(privateBot.session.id),missing=await read(delayed.id);
 assert.equal(denial.status,404);assert.equal(missing.status,404);
 const denyBody=await denial.json() as any,missingBody=await missing.json() as any;
 assert.equal(denyBody.statusMessage??denyBody.message,missingBody.statusMessage??missingBody.message);
 assert(!JSON.stringify(denyBody).includes("EXACT_FOREIGN_PRIVATE_RECORD"));
 const real=await read(legacy.id);assert.equal(real.status,200);assert.equal((await real.json() as any).session.id,legacy.id);
 transition=async step=>{
  if(step==="restore"){
   assert.equal(await store.hasSession(delayed.id),false);
   await store.saveSession(delayed);
   await store.append(delayed.id,{role:"assistant",text:"EXACT_RESTORED_SAME_ID"});
  }else if(step==="remove-b"){
   assert.equal(await store.hasSession(b.session.id),true);await store.deleteSession(b.session.id);
  }else if(step==="remove-flow-parent"){
   assert.equal(await store.hasSession(flowParent.session.id),true);await store.deleteSession(flowParent.session.id);
  }else if(step==="remove-flow-call"){
   assert.equal(await store.hasSession(flowOnly.session.id),true);
   await store.remove("flow-call:"+flowOnly.session.id,onlyCall);
   await store.remove(flowAuditKind(flowOnly.session.id),onlyCall);
  }else throw Error("unknown synthetic action");
 };
 const fixture={password,flowParent:{bot:flowParent.bot,id:flowParent.session.id,call:parentCall,marker:"EXACT_PARENT_DETAIL",title:"EXACT_FLOW_PARENT TITLE"},flowOnly:{bot:flowOnly.bot,id:flowOnly.session.id,call:onlyCall,marker:"EXACT_ONLY_DETAIL",title:"EXACT_FLOW_CALL TITLE"},flowSwitch:{bot:flowSwitch.bot,id:flowSwitch.session.id,call:switchCall,marker:"EXACT_SWITCH_DETAIL",title:"EXACT_FLOW_SWITCH TITLE"},aBot:a.bot,aSession:a.session.id,bBot:b.bot,bSession:b.session.id,legacy:legacy.id,oldWithoutBot:oldWithoutBot.id,unrelated:unrelated.id,aTask:a.id,delayed:delayed.id,foreignBot:privateBot.bot,foreignSession:privateBot.session.id};
 await writeFile(join(dir,"index.html"),'<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><div id="app"></div><output id="result" style="position:fixed;left:-9999px">pending</output><script>window.__recordFixture='+JSON.stringify(fixture).replace(/</g,"\\u003c")+'</script><script type="module" src="/tests/employee-session-retry.browser-fixture.js"></script>');
 const provider=t.mock.method(engine.providers,"chat",async()=>{throw Error("record read invoked a model");});
 const browser=process.env.VEGA_CHROME_PATH||"chromium",url=origin+"/.tmp/"+basename(dir)+"/index.html";
 const only=process.env.VEGA_RECORD_RETRY_SCENARIO;
 // The retry scenario runs compact first; the race/deletion scenario
 // exercises the desktop view. A separate profile has real cookies.
 for(const [width,scenario] of [[390,"retry"],[1280,"scope"],[390,"shared"],[390,"unknown"],[1280,"race"],[1280,"flow-parent"],[1280,"flow-call"],[1280,"flow-switch"]] as const){
  if(only&&only!==scenario)continue;
  const output=await browserFixtureResult(browser,url+"?scenario="+scenario,join(dir,"profile-"+scenario),{width,height:900,timeoutMs:35000});
  assert.equal(output,"PASS",width+" "+scenario+": "+output);
 }
 assert.equal(provider.mock.callCount(),0);
});
