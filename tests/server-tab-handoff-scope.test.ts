import {test} from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {createServer} from "node:http";
import vm from "node:vm";
import {createApp,toNodeListener} from "h3";
import {initialize,createShutdownLifecycle} from "../server/core/application";
import apiHandler from "../server/routes/api/[...path]";
import authMiddleware from "../server/middleware/auth";
import {ChromeBridge} from "../server/core/chrome-bridge";
import {HeadlessBrowser} from "../server/core/headless";
import {Catalog} from "../server/core/catalog";
import {captureBrowser,injectBrowser,type BrowserState} from "../server/core/browser-handoff";
import {chromium} from "./fixtures/tab-cdp";

const pause=()=>new Promise(r=>setTimeout(r,15));
test("real Chrome origin changed after inventory: neither read nor write unrelated page storage",{
 skip:!process.env.VEGA_POOL_TEST_CHROME,timeout:45000,
},async t=>{
 const dir=await fs.mkdtemp(join(tmpdir(),"vega-storage-origin-fence-"));
 const listen=async(body:string)=>{
  const s=createServer((_q,r)=>{r.setHeader("Content-Type","text/html");r.end(body)});
  await new Promise<void>((ok,no)=>s.once("error",no).listen(0,"127.0.0.1",ok));
  t.after(async()=>{s.closeAllConnections();await new Promise<void>(ok=>s.close(()=>ok()));});
  return "http://127.0.0.1:"+(s.address() as any).port;
 };
 const allowed=await listen("<title>authorized</title>"),other=await listen("<title>unrelated</title><script>localStorage.setItem('other-only','synthetic-other-value')</script>");
 const native=await chromium(t,dir,{withoutWindow:true});t.after(()=>fs.rm(dir,{recursive:true,force:true,maxRetries:8,retryDelay:100}));
 const tag=(await native("Target.createTarget",{url:allowed+"/"})).targetId;
 const session=(await native("Target.attachToTarget",{targetId:tag,flatten:true})).sessionId;
 const send=(method:string,params:any={})=>native(method,params,session);
 const navigate=async(url:string)=>{
  await send("Page.navigate",{url});
  const limit=Date.now()+3000;for(;;){
   const v=await send("Runtime.evaluate",{expression:"location.href+'|'+document.readyState",returnByValue:true});
   if(v.result?.value===url+"|complete")return;
   assert(Date.now()<limit,"native navigation did not settle");await pause();
  }
 };
 await navigate(allowed+"/");
 const calls:string[]=[];let race=true;
 const chrome:any={
  bridge:{request:async(op:string)=>{
   assert.equal(op,"tabs");
   const before=(await native("Target.getTargets")).targetInfos.filter((v:any)=>v.type==="page").map((v:any)=>({tag:v.targetId,url:v.url,title:v.title}));
   if(race){race=false;await navigate(other+"/");} // real navigation after the actual metadata snapshot
   return {tabs:before};
  }},
  cdp:async(tg:string,method:string,params:any)=>{assert.equal(tg,tag);calls.push(method);return send(method,params)},
 };
 const captured=await captureBrowser(chrome,[allowed],AbortSignal.timeout(5000));
 const escaped=JSON.stringify(captured).includes("synthetic-other-value");
 await navigate(allowed+"/");race=true;
 const fixture:BrowserState={version:1,origins:[allowed],capturedAt:Date.now(),warnings:[],cookies:[{name:"foreign",domain:"not-authorized.invalid",path:"/",value:"never-write"}],pages:[{url:allowed+"/",title:"fixture",localStorage:{needed:"synthetic-source-value"},sessionStorage:{step:"source-step"}}]};
 const result=await injectBrowser(chrome,fixture,AbortSignal.timeout(5000));
 const otherRead=await send("Runtime.evaluate",{expression:"[location.origin,localStorage.getItem('other-only'),localStorage.getItem('needed'),sessionStorage.getItem('step')]",returnByValue:true});
 assert.equal(escaped,false,"capture must not read the new unrelated origin as if authorized");
 assert.equal(captured.incomplete,true);assert.equal(captured.storageError,true);
 assert.equal(JSON.stringify(captured).includes("other-only"),false);
 assert.deepEqual(otherRead.result.value,[other,"synthetic-other-value",null,null],"stale authorized inventory must not write to actual unrelated origin");
 assert.equal(result.ok,false);assert.equal(result.storage,0);assert.equal(result.cookies,0);
 assert.equal(calls.some(c=>c==="Page.navigate"||c==="Page.reload"||c==="Network.setCookie"),false,"handoff must not navigate or apply foreign cookie");
 assert.equal((await native("Target.getTargets")).targetInfos.filter((v:any)=>v.type==="page").length,1);
 await navigate(allowed+"/"); // real authorized page is still usable
 await send("Runtime.evaluate",{expression:"localStorage.setItem('needed',''); true",returnByValue:true});
 const positive=await injectBrowser(chrome,fixture,AbortSignal.timeout(5000));
 assert.equal(positive.ok,true);
 assert.deepEqual((await send("Runtime.evaluate",{expression:"[localStorage.getItem('needed'),sessionStorage.getItem('step')]",returnByValue:true})).result.value,["","source-step"]);
});

test("real H3 policy receipts fence deferred encrypted handoff before decoding and before side effects",{
 timeout:45000,
},async t=>{
 const dir=await fs.mkdtemp(join(tmpdir(),"vega-deferred-scope-"));
 const http=createServer(toNodeListener(createApp().use(authMiddleware).use("/api",apiHandler)));
 await new Promise<void>((ok,no)=>http.once("error",no).listen(0,"127.0.0.1",ok));
 const origin="http://127.0.0.1:"+(http.address() as any).port,setupToken="synthetic-setup-fence";
 const env={VEGA_DB:join(dir,"state.db"),DB_TYPE:"sqlite",VEGA_TOKEN:setupToken,VEGA_PUBLIC_URL:origin,VEGA_CLOUD_ISOLATION:"0",VEGA_SERVER_PREVIEW_TAB_LIMIT:"1",VEGA_RUNTIME_TAB_ADMISSION:"1"};
 const old=new Map(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
 t.mock.method(Catalog.prototype,"modelMetadata",async()=>({at:Date.now(),data:{}}));
 t.mock.method(ChromeBridge.prototype,"start",async()=>{});t.mock.method(HeadlessBrowser.prototype,"start",async()=>{});
 const instance=await initialize("",""),{store:db,engine}=instance;
 engine.employee.closed=true;
 const shut=createShutdownLifecycle(instance,{disabled:true}).closeAll;
 t.after(async()=>{http.closeAllConnections();await new Promise<void>(ok=>http.close(()=>ok()));await shut();for(const[k,v]of old)v===undefined?delete process.env[k]:process.env[k]=v;await fs.rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100})});
 let headers:Record<string,string>={Origin:origin,"Content-Type":"application/json"};
 const post=async(path:string,body:object,expected=200)=>{
  const res=await fetch(origin+"/api"+path,{method:"POST",headers,body:JSON.stringify(body)});const data=await res.json() as any;
  assert.equal(res.status,expected,"unexpected H3 status for "+path);
  if(path==="/auth/setup"||path==="/auth/login")headers={...headers,Cookie:res.headers.get("set-cookie")!.split(";")[0],"X-CSRF-Token":data.csrfToken};
  return data;
 };
 const password="synthetic-handoff-policy-password";
 const {user}=await post("/auth/setup",{setupToken,username:"handoff-owner",password}),owner=user.id;
 const bot=await post("/employees",{name:"scope fixture",cwd:dir}),employee=await engine.employee.for(bot.id),base="/employees/"+bot.id;
 const deps=(engine.handoffs as any).deps;
 const cloudRoot=join(dir,"cloud");await fs.mkdir(cloudRoot,{recursive:true});
 deps.cloud=()=>({cwd:async(rel?:string)=>join(cloudRoot,rel||""),fs});
 deps.releaseLocal=async()=>{};deps.onlineClients=()=>[];
 const clientId="d".repeat(32);
 engine.localAgents.connect(owner,{clientId,instance:"e".repeat(32),name:"scope fixture",cwd:dir,platform:"linux",browser:"local"});
 t.mock.method(engine.localAgents,"request",async(_agent:any,op:string,args:any)=>{
  assert.equal(op,"file");assert.equal(args.op,"list");return {root:args.cwd,files:[]};
 });
 const site="https://authorized.invalid",sourceValue="synthetic-source-storage-marker";
 const source:any={bridge:{request:async()=>({tabs:[{tag:"src",url:site+"/"}]})},
  cdp:async(_tag:string,method:string,params:any)=>{
   if(method==="Network.getAllCookies")return {result:{cookies:[{name:"sid",value:"synthetic-cookie",domain:"authorized.invalid",path:"/"}]}};
   if(method==="Runtime.evaluate")return {result:{value:vm.runInNewContext(params.expression,{location:{origin:site},localStorage:{token:sourceValue},sessionStorage:{}})}};
   throw Error("unexpected synthetic source command");
  }};
 deps.browsers.local=async()=>source;
 let decrypts=0,writes=0,cloudReady=false,failStorage=false,afterDecode:(()=>Promise<void>)|undefined,afterCookieRead:(()=>Promise<void>)|undefined;
 const values=new Map<string,string>();
 const storage={getItem:(k:string)=>values.get(k)??null,setItem:(k:string,v:string)=>{++writes;values.set(k,v)}};
 const target:any={bridge:{request:async(op:string)=>{assert.equal(op,"tabs");return {tabs:[{tag:"target",url:site+"/"}]}}},
  cdp:async(_tag:string,method:string,params:any)=>{
   if(method==="Network.getAllCookies"){if(afterCookieRead){const fn=afterCookieRead;afterCookieRead=undefined;await fn();}return {result:{cookies:[]}};}
   if(method==="Network.setCookie"){++writes;return {result:{success:true}};}
   if(method==="Runtime.evaluate"){if(failStorage)throw Error("CDP response contains "+sourceValue);return {result:{value:vm.runInNewContext(params.expression,{location:{origin:site},localStorage:storage,sessionStorage:storage})}};}
   throw Error("unexpected synthetic target command");
  }};
 deps.browsers.cloud=async()=>cloudReady?target:undefined;
 const realOpen=deps.open;
 deps.open=async(...args:any[])=>{++decrypts;const value=await realOpen(...args);if(afterDecode){const fn=afterDecode;afterDecode=undefined;await fn();}return value};
 const fresh=async(mode:"auto"|"manual")=>{
  cloudReady=false;failStorage=false;afterDecode=afterCookieRead=undefined;decrypts=writes=0;values.clear();
  await post(base+"/handoff",{enabled:true,auto:true,sites:[site]});
  const task=(await employee.execute("",{action:"add",kind:"todo",title:"scope fixture",text:"synthetic"})).value.id;
  const session=await db.newSession({employeeId:bot.id,taskId:task,ownerId:owner,cwd:dir,localAgent:true,localBrowser:true,clientId});
  await employee.updateTask(task,x=>{x.status="waiting";x.workSession=session.id;x.execution={...(x.execution||{}),ownerId:owner,localAgent:true,localBrowser:true,clientId}});
  const rec=mode==="manual"?await post(base+"/tasks/"+task+"/handoff",{action:"to-cloud"}):await engine.handoffs.toCloud(bot.id,task,{source:"auto"});
  assert.equal(rec.browserRestorePending,true);assert.equal(rec.source,mode);assert(rec.browser);
  await employee.updateTask(task,x=>{x.status="running"});
  const active=await db.session(session.id);active.turnInProgress=true;await db.saveSession(active);
  cloudReady=true;decrypts=writes=0;
  return {task,active};
 };
 for(const c of [
  {label:"disabled manual",mode:"manual",config:{enabled:false}},
  {label:"disabled auto",mode:"auto",config:{auto:false}},
  {label:"site changed",mode:"manual",config:{sites:["https://else.invalid"]}},
  {label:"manual remains authorized when auto disabled",mode:"manual",config:{auto:false},positive:true},
  {label:"revocation after decrypt",mode:"manual",config:{},race:"decode"},
  {label:"revocation before cookie mutation",mode:"manual",config:{},race:"cookie"},
  {label:"raw CDP storage error is not persisted",mode:"manual",config:{},error:true},
 ] as const)await t.test(c.label,async()=>{
  const {task,active}=await fresh(c.mode);
  await post(base+"/handoff",c.config);
  if("race" in c&&c.race==="decode")afterDecode=async()=>{await post(base+"/handoff",{enabled:false})};
  if("race" in c&&c.race==="cookie")afterCookieRead=async()=>{await post(base+"/handoff",{enabled:false})};
  if("error" in c)failStorage=true;
  const result=await engine.handoffs.ensureBrowserState(active);
  const original=await employee.findTask(task);
  assert.equal(JSON.stringify(result||{}).includes(sourceValue),false,"raw CDP secret in returned warning");
  assert.equal(String(original?.browserSyncNote||"").includes(sourceValue),false,"raw CDP secret in persisted note");
  if("positive" in c){
   assert.equal(decrypts,1);assert(writes>0);assert.equal(result?.ok,true);assert.equal(values.get("token"),sourceValue);
  }else if("error" in c){
   assert.equal(decrypts,1);assert.equal(result?.ok,false);
  }else{
   assert.equal(decrypts,"race" in c?1:0,"revoked saved state must not be opened");
   assert.equal(writes,0,"revoked saved state must not be applied");
   assert.notEqual(result?.ok,true);assert((await engine.handoffs.record(task))?.browserRestorePending);
  }
  await employee.updateTask(task,x=>{x.status="stopped"});
 });
});
