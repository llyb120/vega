import {test} from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createServer} from "node:http";
import {Store} from "../server/core/store";
import {Engine} from "../server/core/engine";
import {Chrome} from "../server/core/chrome";
import {ChromeBridge} from "../server/core/chrome-bridge";
import {Catalog} from "../server/core/catalog";
import {Subscriptions} from "../server/core/subscriptions";
import {Auth} from "../server/core/auth";
import {PrivateBrowserCookies} from "../server/core/private-browser-cookies";
import {chromium} from "./fixtures/tab-cdp";

// Real SQLite task/record/session/owner, original TaskHandoffs and physical
// broker/Chrome targets. The local client file transport and extension wire
// are fixture adapters; no production accounts or external sites.
for(const scenario of ["restore","task-starts","task-starts-delayed","caller-leaves","redirect","reload-deletes","reload-changes","preserve-target","source-read-error","target-read-error"] as const)test("explicit managed handoff: "+scenario,{
  skip:!process.env.VEGA_POOL_TEST_CHROME,timeout:45000,
},async t=>{
  const dir=await fs.mkdtemp(join(tmpdir(),"vega-restore-pool-"));
  const requests:string[]=[];const privateMarker="synthetic-private-browser-error-marker";
  const taskStarts=scenario==="task-starts"||scenario==="task-starts-delayed";
  let releaseDelayedResponse:(()=>void)|undefined;
  let delayedTargetRequested=false;
  let delayedTargetReleased=false;
  const other=createServer((_req,res)=>{res.setHeader("Content-Type","text/html");res.end("<title>separate login origin</title>");});
  await new Promise<void>((ok,no)=>other.once("error",no).listen(0,"127.0.0.1",ok));
  const otherUrl="http://127.0.0.1:"+(other.address() as any).port+"/login";
  const http=createServer((req,res)=>{
    const header=req.headers.cookie||"";requests.push(header);
    if(scenario==="redirect"&&header.includes("sid=target")){res.statusCode=302;res.setHeader("Location",otherUrl);res.end();return;}
    const targeted=header.includes("sid=target")&&["reload-deletes","reload-changes","preserve-target"].includes(scenario);
    const action=scenario==="reload-deletes"?"localStorage.removeItem('needed')":scenario==="reload-changes"?"sessionStorage.setItem('step','new-page-value')":"";
    const script=targeted?`<script>
      localStorage.setItem('unrelated','keep');
      if(performance.getEntriesByType('navigation')[0]?.type==='reload'){${action}}
      else if(${JSON.stringify(scenario==="preserve-target")}){
        localStorage.setItem('needed','');
        sessionStorage.setItem('step','target-current');
      }
    </script>`:"";
    const finish=()=>{res.setHeader("Content-Type","text/html");res.end("<title>local page fixture</title>"+script);};
    // Hold the first actual target document response, not the CDP command.
    // This leaves the admitted target on its initial complete about:blank.
    if(scenario==="task-starts-delayed"&&header.includes("sid=target")&&!delayedTargetRequested){
      delayedTargetRequested=true;
      releaseDelayedResponse=()=>{if(delayedTargetReleased)return;delayedTargetReleased=true;finish();};
      return;
    }
    finish();
  });
  await new Promise<void>((ok,no)=>http.once("error",no).listen(0,"127.0.0.1",ok));
  const origin="http://127.0.0.1:"+(http.address() as any).port,url=origin+"/home";
  t.after(async()=>{releaseDelayedResponse?.();for(const server of [http,other]){server.closeAllConnections();await new Promise<void>(ok=>server.close(()=>ok()));}});
  const env={VEGA_DB:join(dir,"state.db"),DB_TYPE:"sqlite",VEGA_CLOUD_ISOLATION:"0",VEGA_SERVER_PREVIEW_TAB_LIMIT:"1",VEGA_RUNTIME_TAB_ADMISSION:"1"};
  const old=new Map(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
  const db=await Store.open(env.VEGA_DB),auth=new Auth(db,"setup");
  t.mock.method(Catalog.prototype,"modelMetadata",async()=>({at:Date.now(),data:{}}));
  const engine=await Engine.create(db,new Catalog(db,new Subscriptions(db,"")),new Chrome(db,new ChromeBridge(),""));
  engine.employee.closed=true;
  t.after(async()=>{await engine.close();await db.close();for(const[k,v]of old)v===undefined?delete process.env[k]:process.env[k]=v;});
  const signed=await auth.setup({setupToken:"setup",username:"owner",password:"fixture-private-123456"});
  const owner=signed.principal.user.id,key=engine.browserProfileKey(owner),pool=engine.browsers.tabPool!;
  const make=async(name:string,managed:boolean)=>{
    let root!:PrivateBrowserCookies;
    const native=await chromium(t,join(dir,name),{withoutWindow:true,spawned:c=>{root=new PrivateBrowserCookies(c);}});
    const inventory=async()=>(await native("Target.getTargets")).targetInfos.filter((x:any)=>x.type==="page");
    const bridge=new ChromeBridge(true);bridge.requireTabAdmission=managed;bridge.privateBrowserCookies=root;
    bridge.clients.set("fixture",{at:Date.now(),browser:"Chrome"});
    const chrome=new Chrome(db,bridge,"");let creates=0;const commands:string[]=[];
    const sessions=new Map<string,string>();
    const pageCommand=async(tag:string,method:string,params:any={})=>{
      let session=sessions.get(tag);
      if(!session){session=(await native("Target.attachToTarget",{targetId:tag,flatten:true})).sessionId;sessions.set(tag,session!);}
      commands.push(method==="Runtime.evaluate"&&String(params.expression).includes("setItem")?"storage-write":method);
      return native(method,params,session);
    };
    t.mock.method(chrome,"cdp",async(tag:string,method:string,params:any)=>{
      if(scenario==="source-read-error"&&name==="local-source"&&method==="Runtime.evaluate")throw Error("source CDP "+privateMarker);
      if(scenario==="target-read-error"&&name==="target-private"&&method==="Network.getAllCookies")throw Error("target CDP "+privateMarker);
      return pageCommand(tag,method,params);
    });
    t.mock.method(bridge,"request",async(op:string,args:any,_signal?:AbortSignal,_client?:string,options?:{managedTabAdmission?:true})=>{
      if(op==="tabs")return {tabs:(await inventory()).map((x:any)=>({tag:x.targetId,url:x.url,controllable:true,active:true,title:x.title}))};
      if(op==="host_capacity_inventory")return {tags:(await inventory()).map((x:any)=>x.targetId)};
      if(op==="open"){
        assert(!managed||options?.managedTabAdmission===true,"managed restore must reserve a real physical page");
        ++creates;const tag=(await native("Target.createTarget",{url:args.url||"about:blank"})).targetId;
        bridge.onCapacityChanged?.();return {tabTag:tag};
      }
      throw Error("unexpected fixture browser op "+op);
    });
    const close=async(tag:string)=>{
      await native("Target.closeTarget",{targetId:tag});
      const end=Date.now()+3000;while((await inventory()).some((p:any)=>p.targetId===tag)){
        assert(Date.now()<end);await new Promise(r=>setTimeout(r,10));
      }
      bridge.onCapacityChanged?.();
    };
    const readiness=async(tag:string,expected:string)=>{
      const r=await pageCommand(tag,"Runtime.evaluate",{expression:"({ready:document.readyState,url:location.href,origin:location.origin})",returnByValue:true});
      const document=r.result?.value;
      const tab=(await inventory()).find((x:any)=>x.targetId===tag);
      // Diagnostics deliberately contain no URL, cookie, storage value, or tag.
      return {ready:document?.ready,documentMatches:document?.url===expected,
        blankDocument:document?.url==="about:blank",originMatches:document?.origin===new URL(expected).origin,
        listed:!!tab,inventoryMatches:tab?.url===expected};
    };
    const ready=async(tag:string,expected:string,onWaiting?:()=>void)=>{
      const end=Date.now()+4000;
      for(;;){
        const state=await readiness(tag,expected);
        // Target inventory may already advertise the requested URL while
        // Runtime.evaluate still sees the initial, complete about:blank.
        // Only the actual authorized document on this exact target is ready.
        if(state.ready==="complete"&&state.documentMatches&&state.originMatches&&state.inventoryMatches)return state;
        onWaiting?.();
        assert(Date.now()<end,"native page not ready: "+JSON.stringify(state));await new Promise(r=>setTimeout(r,15));
      }
    };
    return {chrome,bridge,root,native,inventory,close,ready,readiness,pageCommand,commands,creates:()=>creates};
  };
  const source=await make("local-source",false),target=await make("target-private",true),holder=await make("holder-private",true);
  t.after(async()=>{for(const f of [source,target,holder])f.root.close();await fs.rm(dir,{recursive:true,force:true,maxRetries:8,retryDelay:100});});
  const cookie=(name:string,value:string)=>({name,value,domain:"127.0.0.1",path:"/",httpOnly:true});
  await source.root.execute("cookies_import",{cookies:[cookie("sid","source"),cookie("added","fresh")]});
  await target.root.execute("cookies_import",{cookies:[cookie("sid","target")]});
  const localTag=(await source.native("Target.createTarget",{url})).targetId;
  await source.ready(localTag,url);
  await source.pageCommand(localTag,"Runtime.evaluate",{expression:"localStorage.setItem('needed','source-value');sessionStorage.setItem('step','fixture');true",returnByValue:true});
  const blocked=(await holder.native("Target.createTarget",{url:"about:blank"})).targetId;
  pool.attach("fixture-other-owner",{active:()=>true,inventory:async()=>(await holder.inventory()).map((x:any)=>x.targetId)});
  holder.bridge.onCapacityChanged=()=>pool.changed("fixture-other-owner");
  pool.attach(key,{active:()=>true,inventory:async()=>(await target.inventory()).map((x:any)=>x.targetId)});
  target.bridge.onCapacityChanged=()=>pool.changed(key);
  assert.equal((await target.inventory()).length,0);
  // The simulated server profile is already running and tabless. Its startup
  // admission has separate native tests; use the actual pool for page admission.
  t.mock.method(engine.browsers,"peek",(id:string)=>id===key?target.chrome:undefined);
  t.mock.method(engine.browsers,"get",async(id:string,_sig?:AbortSignal,_wait?:unknown,authorize?:()=>Promise<boolean>)=>{
    assert.equal(id,key);if(authorize)assert(await authorize());return target.chrome;
  });
  const deps=(engine.handoffs as any).deps;
  const cloudRoot=join(dir,"cloud");await fs.mkdir(cloudRoot,{recursive:true});
  deps.cloud=()=>({cwd:async(rel?:string)=>join(cloudRoot,rel||""),fs});
  deps.browsers.local=async()=>source.chrome;
  deps.releaseLocal=async()=>{};
  deps.onlineClients=()=>[];
  const clientId="d".repeat(32);
  engine.localAgents.connect(owner,{clientId,instance:"e".repeat(32),name:"fixture",cwd:dir,platform:"linux",browser:"local"});
  t.mock.method(engine.localAgents,"request",async(_agent:any,op:string,args:any)=>{
    assert.equal(op,"file");assert.equal(args.op,"list");return {root:args.cwd,files:[]};
  });
  const employee=await engine.employee.for((await engine.employee.create({name:"handoff fixture",cwd:dir},owner)).id);
  await engine.handoffs.configure(employee.employeeId,{sites:[origin]});
  const task=(await employee.execute("",{action:"add",kind:"todo",title:"explicit handoff",text:"fixture"})).value.id;
  const session=await db.newSession({employeeId:employee.employeeId,taskId:task,ownerId:owner,cwd:dir,localAgent:true,localBrowser:true,clientId});
  await employee.updateTask(task,x=>{
    x.status="waiting";x.workSession=session.id;x.execution={...(x.execution||{}),ownerId:owner,localAgent:true,localBrowser:true,clientId};
  });
  const controller=new AbortController();
  let settled=false;
  const operation=engine.handoffs.toCloud(employee.employeeId,task,{source:"manual",browserRestore:{
    signal:controller.signal,authorize:async()=>!!await auth.resolveHash(signed.principal.hash),
  }}).then(value=>{settled=true;return value},error=>{settled=true;throw error});
  operation.catch(()=>{});
  if(scenario==="source-read-error"){
    const record=await operation,stored=await engine.handoffs.record(task);
    assert.equal(record.where,"cloud");assert.equal(record.browserRestorePending,false);
    assert.equal(record.browser,undefined);assert.equal(target.creates(),0);
    assert.match(String(stored?.browserNote),/登录态未迁移/);
    assert.equal(JSON.stringify(record).includes(privateMarker),false,"source CDP response must not be persisted or returned");
    assert.equal(JSON.stringify(stored).includes(privateMarker),false);
    return;
  }
  const end=Date.now()+10000;
  while(!(await db.get<any>(pool.storageKey,{requests:[]})).requests.some((x:any)=>x.profile===key&&x.state==="queued")){
    assert(!settled && Date.now()<end,"accepted handoff did not wait for its one real restore page");
    await new Promise(r=>setTimeout(r,15));
  }
  const mid=await engine.handoffs.record(task);
  assert.equal(mid!.where,"cloud");assert.equal(mid!.browserRestorePending,true);assert(mid!.browser);
  assert.equal(target.creates(),0);assert.equal((await target.inventory()).length,0);
  if(taskStarts){
    await employee.updateTask(task,x=>{x.status="running"});
    const active=await db.session(session.id);active.turnInProgress=true;await db.saveSession(active);
  }else if(scenario==="caller-leaves"){
    controller.abort();
    await auth.logout(signed.principal.hash);
  }
  await holder.close(blocked);
  const record=await operation;
  if(scenario==="target-read-error"){
    assert.equal(target.creates(),1);assert.equal((await target.inventory()).length,1);
    assert.equal(record.browserRestorePending,true);assert(record.browser);
    assert.equal(target.commands.filter(c=>c==="Page.navigate"||c==="Page.reload"||c==="storage-write").length,0);
    const stored=await engine.handoffs.record(task);
    assert.match(String(stored?.browserNote),/恢复失败/);
    assert.equal(JSON.stringify(record).includes(privateMarker),false,"target CDP response must not be persisted or returned");
    assert.equal(JSON.stringify(stored).includes(privateMarker),false);
  }else if(scenario==="restore"||scenario==="preserve-target"||scenario==="reload-deletes"||scenario==="reload-changes"){
    assert.equal(target.creates(),1);assert.equal((await target.inventory()).length,1);
    const tag=(await target.inventory())[0].targetId;
    assert.equal((await target.inventory())[0].url,url);
    const result=await target.pageCommand(tag,"Runtime.evaluate",{expression:"[localStorage.getItem('needed'),sessionStorage.getItem('step')]",returnByValue:true});
    const expected=scenario==="preserve-target"?["","target-current"]:scenario==="reload-deletes"?[null,"fixture"]:scenario==="reload-changes"?["source-value","new-page-value"]:["source-value","fixture"];
    assert.deepEqual(result.result.value,expected,"native page must actually contain the post-reload values");
    const counts=(name:string)=>target.commands.filter(c=>c===name).length;
    assert.equal(counts("Page.navigate"),1);assert.equal(counts("Page.reload"),1);assert.equal(counts("storage-write"),1);
    if(scenario!=="restore"){
      const other=await target.pageCommand(tag,"Runtime.evaluate",{expression:"localStorage.getItem('unrelated')",returnByValue:true});
      assert.equal(other.result.value,"keep","unrelated key should remain and cannot be mistaken for restored target key");
    }
    const cookies=(await target.root.execute("cookies_export",{})).cookies;
    assert.equal(cookies.find(x=>x.name==="sid")?.value,"target");
    assert.equal(cookies.find(x=>x.name==="added")?.value,"fresh");
    assert(requests.some(header=>header.includes("sid=target")&&header.includes("added=fresh")),"actual target page request must carry the preserved and merged cookies");
    if(scenario==="reload-deletes"||scenario==="reload-changes"){
      assert.equal(record.browserRestorePending,true,"a missing or changed exact key cannot be confirmed by total storage count");
      assert(record.browser,"uncertain encrypted state must be kept");
      assert(!String(record.browserNote).includes("已检查实际页面"));
      assert(!String(record.browserNote).includes("source-value")&&!String(record.browserNote).includes("new-page-value"));
    }else{
      assert.equal(record.browserRestorePending,false);assert.match(record.browserNote||"",/已检查实际页面/);
    }
  }else if(scenario==="redirect"){
    assert.equal(target.creates(),1);assert.equal((await target.inventory()).length,1);
    const page=(await target.inventory())[0];assert.equal(page.url,otherUrl);
    const wrongOrigin=await target.pageCommand(page.targetId,"Runtime.evaluate",{expression:"localStorage.getItem('needed')",returnByValue:true});
    assert.equal(wrongOrigin.result.value,null,"never apply source storage to a redirected different origin");
    assert.equal(record.browserRestorePending,true);
    assert(!String(record.browserNote).includes("已检查实际页面"));
  }else{
    assert.equal(target.creates(),0,"a stale/new-running handoff must not create or navigate a page");
    assert.equal((await target.inventory()).length,0);assert.equal(record.browserRestorePending,true);assert(record.browser);
    assert(!String(record.browserNote).includes("已检查实际页面"));
    assert.equal(target.commands.filter(c=>c==="Page.navigate"||c==="Page.reload"||c==="storage-write").length,0,"stale original call may not navigate, reload or write after physical release");
    if(taskStarts){
      // The exact current owner task can now merge its preserved state before
      // opening the real page. It is not permitted to claim unobserved storage.
      const running=await db.session(session.id);
      const preliminary=await engine.handoffs.ensureBrowserState(running);
      assert.equal(preliminary!.ok,false);
      assert.equal((await target.inventory()).length,0);
      assert((await target.root.execute("cookies_export",{})).cookies.some(x=>x.name==="added"&&x.value==="fresh"));
      const tag=await pool.open({owner:key,profile:key,scope:"fixture-owner-task",request:"original-task-open",signal:new AbortController().signal,authorize:async()=>true},async fence=>{
        fence();return (await target.bridge.request("open",{url},undefined,undefined,{managedTabAdmission:true})).tabTag;
      });
      if(scenario==="task-starts-delayed"){
        const until=Date.now()+4000;
        while(!delayedTargetRequested){assert(Date.now()<until,"native target never requested its document");await new Promise(r=>setTimeout(r,15));}
        const initial=await target.readiness(tag,url);
        assert.equal(initial.ready,"complete",JSON.stringify(initial));
        assert.equal(initial.blankDocument,true,JSON.stringify(initial));
        assert.equal(initial.originMatches,false,JSON.stringify(initial));
        assert.equal(initial.listed,true,JSON.stringify(initial));
        assert.equal(initial.inventoryMatches,true,JSON.stringify(initial));
        assert.equal(delayedTargetReleased,false);
      }
      const readyState=await target.ready(tag,url,()=>{
        if(scenario==="task-starts-delayed"&&!delayedTargetReleased)releaseDelayedResponse?.();
      });
      const before=(await db.get<any>(pool.storageKey,{requests:[]})).requests.map((x:any)=>x.request);
      const complete=await engine.handoffs.ensureBrowserState(running);
      const after=(await db.get<any>(pool.storageKey,{requests:[]})).requests.map((x:any)=>x.request);
      assert.deepEqual(after,before,"existing admitted page must not queue another capacity request");
      assert.equal(target.commands.filter(c=>c==="Page.navigate"||c==="Page.reload").length,0,"existing task page must not be forcibly navigated or reloaded");
      const observed=await target.readiness(tag,url);
      const stored=await engine.handoffs.record(task);
      const diagnostic={readyState,observed,delayedTargetRequested,delayedTargetReleased,
        restorePending:stored?.browserRestorePending,warningCount:complete?.warnings.length,
        missingOrigin:complete?.warnings.some(w=>w.includes("没有打开的页签")),
        originMismatch:complete?.warnings.some(w=>w.includes("实际页面已离开授权站点")),
        deferredStorage:complete?.warnings.some(w=>w.includes("页面存储仍需对应网页核对")),
        incomplete:complete?.warnings.some(w=>w.includes("原交接登录态暂未补齐"))};
      assert.equal(complete!.ok,true,JSON.stringify(diagnostic));
      assert.equal(readyState.documentMatches,true,JSON.stringify(diagnostic));
      assert.equal(readyState.originMatches,true,JSON.stringify(diagnostic));
      assert.equal(observed.inventoryMatches,true,JSON.stringify(diagnostic));
      if(scenario==="task-starts-delayed")assert.equal(delayedTargetReleased,true);
      const result=await target.pageCommand(tag,"Runtime.evaluate",{expression:"[localStorage.getItem('needed'),sessionStorage.getItem('step')]",returnByValue:true});
      assert.deepEqual(result.result.value,["source-value","fixture"]);
      assert(requests.some(header=>header.includes("sid=target")&&header.includes("added=fresh")));
      assert.equal(target.creates(),1);assert.equal((await target.inventory()).length,1);
    }
  }
});
