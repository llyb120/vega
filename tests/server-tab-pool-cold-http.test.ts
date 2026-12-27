import {test} from "node:test";
import assert from "node:assert/strict";
import {createServer} from "node:http";
import {mkdtemp,rm} from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {createApp,toNodeListener} from "h3";
import authGate from "../server/middleware/auth";
import route from "../server/routes/api/[...path]";
import {initialize,createShutdownLifecycle} from "../server/core/application";
import {Catalog} from "../server/core/catalog";
import {ChromeBridge} from "../server/core/chrome-bridge";
import {HeadlessBrowser} from "../server/core/headless";


// Run this in its own Node test process: the application initializer is a singleton.
// This fixture drives the ordinary authenticated H3 HTTP path, the actual
// shared SQLite broker and the real EmployeeBrowsers startup waiter. Only
// extension transport is substituted with native Chromium CDP. No real
// service, user data, browser login state or model request is used.
test("authenticated cold HTTP open relinquishes its process request on disconnect, and a later same-id caller creates exactly once",{
  skip:!process.env.VEGA_POOL_TEST_CHROME,timeout:45000,
},async t=>{
  const {chromium}=await import("./fixtures/tab-cdp");
  const dir=await mkdtemp(join(tmpdir(),"vega-http-cold-cancel-"));
  const server=createServer(toNodeListener(createApp().use(authGate).use("/api",route)));
  await new Promise<void>((ok,no)=>server.once("error",no).listen(0,"127.0.0.1",ok));
  const origin="http://127.0.0.1:"+(server.address() as {port:number}).port;
  const setupToken="fixture-integration-only",password="fixture-private-123456";
  const env={VEGA_DB:join(dir,"state.db"),DB_TYPE:"sqlite",VEGA_CLOUD_ISOLATION:"0",VEGA_PUBLIC_URL:origin,
    VEGA_SERVER_PREVIEW_TAB_LIMIT:"2",VEGA_RUNTIME_TAB_ADMISSION:"1",VEGA_WORKSPACE_ROOT:dir,VEGA_TOKEN:setupToken,VEGA_BROWSER_MODE:"local"};
  const previous=new Map(Object.keys(env).map(k=>[k,process.env[k]]));
  Object.assign(process.env,env);
  let close:(()=>Promise<unknown>)|undefined;
  t.after(async()=>{
    server.closeAllConnections();await new Promise<void>(ok=>server.close(()=>ok()));await close?.();
    for(const[k,v] of previous)v===undefined?delete process.env[k]:process.env[k]=v;
    await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});
  });
  t.mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:Date.now()}));
  const bridges=new Map<number,ChromeBridge>();
  const native=new WeakMap<ChromeBridge,Awaited<ReturnType<typeof chromium>>>();
  const spawned=new Map<string,number>(),created=new Map<ChromeBridge,number>();
  let port=55000;
  t.mock.method(ChromeBridge.prototype,"start",async function(this:ChromeBridge){
    this.port=++port;bridges.set(this.port,this);
    this.clients.set("fixture",{at:Date.now(),browser:"Chrome"});
  });
  t.mock.method(HeadlessBrowser.prototype,"start",async function(this:HeadlessBrowser,_db:string,opts:any){
    if(!opts)return; // application-wide non-private browser is disabled in this fixture
    const bridge=bridges.get(opts.port);assert(bridge&&opts.spawnFence&&opts.spawned);
    const profile=String(opts.profile);
    const cdp=await opts.spawnFence(()=>{
      spawned.set(profile,(spawned.get(profile)||0)+1);
      return chromium(t,join(dir,"native-"+opts.port),{withoutWindow:true,spawned:child=>{this.child=child;opts.spawned(child);}});
    });
    native.set(bridge,cdp);
  });
  const tags=async(bridge:ChromeBridge)=>(await native.get(bridge)!("Target.getTargets")).targetInfos.filter((x:any)=>x.type==="page").map((x:any)=>x.targetId) as string[];
  t.mock.method(ChromeBridge.prototype,"request",async function(this:ChromeBridge,op:string,args:Record<string,any>,_signal?:AbortSignal,_client?:string,options?:{managedTabAdmission?:true}){
    if(op==="host_capacity_inventory")return {tags:await tags(this)};
    if(op==="status"||op==="set_proxy")return {};
    if(op==="tabs")return {tabs:(await tags(this)).map(tag=>({tag,url:"about:blank",controllable:true,active:true}))};
    if(op==="open"||op==="new_tab"){
      // Preserve the production bridge's physical gate in this native fixture.
      assert(!this.requireTabAdmission||options?.managedTabAdmission,"服务器新建标签必须经容量调度");
      const tag=(await native.get(this)!("Target.createTarget",{url:"about:blank"})).targetId;
      created.set(this,(created.get(this)||0)+1);this.onCapacityChanged?.();
      return {tabTag:tag,tabs:(await tags(this)).map(tag=>({tag,url:"about:blank",controllable:true,active:true}))};
    }
    if(op==="close_tab"){
      await native.get(this)!("Target.closeTarget",{targetId:args.tabTag});
      const limit=Date.now()+5000;
      while((await tags(this)).includes(args.tabTag)){
        assert(Date.now()<limit,"Native target did not actually close");
        await new Promise(r=>setTimeout(r,10));
      }
      this.onCapacityChanged?.();return {};
    }
    throw Error("Unexpected bridge op "+op);
  });
  const instance=await initialize("","");
  close=createShutdownLifecycle(instance,{disabled:true}).closeAll;
  instance.engine.employee.closed=true;
  const {store,engine}=instance,pool=engine.browsers.tabPool!;
  let modelCalls=0;
  t.mock.method(engine.providers,"chat",async()=>{++modelCalls;throw Error("HTTP resource admission must not call a model");});
  const baseHeaders={Origin:origin,"Content-Type":"application/json"};
  const http=async(path:string,body?:any,headers:Record<string,string>=baseHeaders,signal?:AbortSignal)=>{
    const response=await fetch(origin+"/api"+path,{method:body?"POST":"GET",headers,body:body?JSON.stringify(body):undefined,signal});
    return {response,data:await response.json() as any};
  };
  const authorized=(r:Awaited<ReturnType<typeof http>>)=>({...baseHeaders,Cookie:r.response.headers.get("Set-Cookie")!.split(";")[0]!,"X-CSRF-Token":r.data.csrfToken});
  const setup=await http("/auth/setup",{setupToken,username:"cold-a",password});
  assert.equal(setup.response.status,200);
  const account=async(name:string)=>{
    const u=await instance.auth.add({username:name,role:"operator",password});
    const r=await http("/auth/login",{username:name,password});assert.equal(r.response.status,200);return {id:u.id,headers:authorized(r)};
  };
  const make=async(id:string,name:string,headers:Record<string,string>)=>{
    const employee=await engine.employee.for((await engine.employee.create({name,cwd:dir},id)).id);
    const task=(await employee.execute("",{action:"add",kind:"todo",title:"fixture",text:"fixture"})).value.id as string;
    const profile=engine.browserProfileKey(id);
    return {profile,headers,base:"/employees/"+employee.employeeId+"/tasks/"+task+"/chrome",profilePath:engine.browsers.profile(profile),owner:id,employee,task};
  };
  const b=await account("cold-b"),c=await account("cold-c"),d=await account("cold-d");
  const A=await make(setup.data.user.id,"A",authorized(setup)),B=await make(b.id,"B",b.headers),C=await make(c.id,"C",c.headers),D=await make(d.id,"D",d.headers);
  const open=async(f:typeof A,requestId:string,signal?:AbortSignal)=>http(f.base+"/open",{requestId},f.headers,signal);
  const ao=await open(A,"fixture_cold_a_0001"),bo=await open(B,"fixture_cold_b_0001");
  assert.equal(ao.response.status,200);assert.equal(bo.response.status,200);
  assert.equal(spawned.get(A.profilePath),1);assert.equal(spawned.get(B.profilePath),1);
  const ac=engine.browsers.peek(A.profile)!,bc=engine.browsers.peek(B.profile)!;
  assert.equal((await tags(ac.bridge)).length,1);assert.equal((await tags(bc.bridge)).length,1);
  assert(!engine.browsers.peek(C.profile));
  assert((await open(C,"invalid")).response.status>=400);
  assert(!engine.browsers.peek(C.profile),"invalid request must not enroll a cold profile");
  const queued=async(profile:string)=>{
    const end=Date.now()+6000;
    while(Date.now()<end){
      const r=(await store.get<any>(pool.storageKey,{requests:[]})).requests;
      if(r.some((x:any)=>x.profile===profile&&x.state==="queued"))return;
      await new Promise(r=>setTimeout(r,20));
    }
    assert.fail("cold browser startup did not enter physical queue");
  };
  const waitForClose=()=>new Promise<void>(resolve=>{
    const watch=(req:import("node:http").IncomingMessage,res:import("node:http").ServerResponse)=>{
      if(req.url!=="/api"+C.base+"/open")return;
      server.off("request",watch);res.once("close",resolve);
    };
    server.on("request",watch);
  });
  const closed=waitForClose(),cancel=new AbortController(),rid="fixture_cold_cancel_0001";
  const abandoned=assert.rejects(open(C,rid,cancel.signal));
  await queued(C.profile);assert.equal(spawned.get(C.profilePath)||0,0);
  const pending=engine.browsers.entries.get(C.profile)!.starting!;
  cancel.abort();await abandoned;await closed;
  // The old route leaves a detached HTTP caller enrolled in a cold start.
  // Releasing a *real* occupied page exposes that needless native spawn.
  await ac.bridge.request("close_tab",{tabTag:ao.data.tabTag});
  await pending.catch(()=>{});
  assert.equal(spawned.get(C.profilePath)||0,0,"disconnected sole HTTP caller started an unnecessary browser");
  const cc=engine.browsers.peek(C.profile);assert.equal(cc&&created.get(cc.bridge)||0,0);
  assert.deepEqual(await tags(ac.bridge),[]);assert.equal((await tags(bc.bridge)).length,1);
  // Explicit reconnect/retry is allowed under the still-valid authority.
  const retried=await open(C,rid);assert.equal(retried.response.status,200);
  assert.equal(spawned.get(C.profilePath),1);
  const live=engine.browsers.peek(C.profile)!;assert.equal(created.get(live.bridge),1);
  const duplicate=await open(C,rid);assert.equal(duplicate.data.tabTag,retried.data.tabTag);
  assert.equal(created.get(live.bridge),1);assert.equal((await tags(live.bridge)).length,1);
  // Revoking the actual HTTP session, not merely disabling the owner, also
  // invalidates the cold waiter; a still enabled account is not enough.
  const denied=open(D,"fixture_cold_revoked_0001");await queued(D.profile);
  await instance.auth.revoke(D.owner);
  await bc.bridge.request("close_tab",{tabTag:bo.data.tabTag});
  assert((await denied).response.status>=400);
  assert.equal(spawned.get(D.profilePath)||0,0,"revoked HTTP authority started an unnecessary profile");
  assert.equal((await tags(live.bridge)).length,1);
  // A fresh login is valid, but changes to the original task while the new
  // request waits must also invalidate it before native startup.
  const relogin=await http("/auth/login",{username:"cold-d",password});
  assert.equal(relogin.response.status,200);
  const D2={...D,headers:authorized(relogin)};
  const refill=await open(A,"fixture_cold_a_0002");assert.equal(refill.response.status,200);
  const stale=open(D2,"fixture_cold_stale_0001");await queued(D2.profile);
  await D2.employee.updateTask(D2.task,x=>{x.revision=(x.revision||0)+1;});
  await ac.bridge.request("close_tab",{tabTag:refill.data.tabTag});
  assert((await stale).response.status>=400);
  assert.equal(spawned.get(D2.profilePath)||0,0,"changed original task started a cold profile");

  // Two known-unsent stale authorizations did not attempt to start a device.
  // Newly authorized, still-current work should be admitted immediately,
  // using the same original physical profile, without phantom startup backoff.
  const legal=await open(D2,"fixture_direct_legal_after_revoke");
  assert.equal(legal.response.status,200,"valid original-profile retry must not inherit native startup failure backoff: "+JSON.stringify(legal.data));
  assert.equal(spawned.get(D2.profilePath),1);
  const recovered=engine.browsers.peek(D2.profile)!;
  assert.equal(created.get(recovered.bridge),1);
  assert.equal((await tags(recovered.bridge)).length,1);
  await recovered.bridge.request("close_tab",{tabTag:legal.data.tabTag});

  // The registered human-facing legacy tool routes are authorized to create
  // pages as well. They must not fail at the managed bridge merely because
  // their task-independent request has no model call/frame identity.
  const directPath=(x:typeof A)=>"/employees/"+x.employee.employeeId+"/chrome/tool";
  const fill=await open(A,"fixture_direct_holder_01");assert.equal(fill.response.status,200);
  const warmReq={operation:"open",observe:"none",requestId:"fixture_direct_warm_001"};
  const beforeB=created.get(bc.bridge)||0;
  let settled=false;
  const first=http(directPath(B),warmReq,B.headers).then(x=>{settled=true;return x});
  const queuedOrSettled=async(profile:string)=>{
    const end=Date.now()+6000;
    while(Date.now()<end){
      assert(!settled,"authorized direct human open must wait, not return early");
      const r=(await store.get<any>(pool.storageKey,{requests:[]})).requests;
      if(r.some((x:any)=>x.profile===profile&&x.state==="queued"))return;
      await new Promise(r=>setTimeout(r,15));
    }assert.fail("direct human operation did not enter shared queue");
  };
  await queuedOrSettled(B.profile);
  assert.equal(created.get(bc.bridge)||0,beforeB);assert.equal((await tags(ac.bridge)).length+(await tags(live.bridge)).length,2);
  await ac.bridge.request("close_tab",{tabTag:fill.data.tabTag});
  const got=await first;assert.equal(got.response.status,200,JSON.stringify(got.data));assert(got.data.tabTag);
  assert.equal(created.get(bc.bridge),beforeB+1);
  const same=await http(directPath(B),warmReq,B.headers);
  assert.equal(same.data.tabTag,got.data.tabTag);assert.equal(created.get(bc.bridge),beforeB+1);
  // The ordinary global API selects the very same owner's private browser in
  // the actual cloud-isolated mode. Only the fixture cwd transport is synthetic.
  const {CloudRuntime}=await import("../server/core/cloud");
  t.mock.method(CloudRuntime.prototype,"cwd",async()=>dir);
  process.env.VEGA_CLOUD_ISOLATION="1";
  const globalReq={operation:"browser_tabs",action:"open",view:false,requestId:"fixture_direct_global_01"};
  settled=false;
  const global=http("/chrome/tool",globalReq,A.headers).then(x=>{settled=true;return x});
  await queuedOrSettled(A.profile);
  await live.bridge.request("close_tab",{tabTag:retried.data.tabTag});
  const glob=await global;assert.equal(glob.response.status,200,JSON.stringify(glob.data));assert(glob.data.tab);
  assert.equal((await tags(ac.bridge)).length,1);assert.equal((await tags(bc.bridge)).length,1);
  process.env.VEGA_CLOUD_ISOLATION="0";
  // A new request must use the latest account/session authority at grant time.
  const deniedDirect=http(directPath(B),{operation:"new_tab",observe:"none",requestId:"fixture_direct_revoke_01"},B.headers);
  await queued(B.profile);await instance.auth.revoke(B.owner);
  await ac.bridge.request("close_tab",{tabTag:glob.data.tab});
  assert((await deniedDirect).response.status>=400);
  assert.equal(created.get(bc.bridge),beforeB+1);
  // A sole disconnected direct caller for a cold profile must not spawn
  // after somebody else releases a real page.
  const holding=await open(A,"fixture_direct_holder_02");assert.equal(holding.response.status,200);
  // Use a fresh cold profile rather than the separately revoked/stale D.
  // Repeated authority rejection of D may trigger its existing backoff.
  const e=await account("cold-direct-e"),E=await make(e.id,"E",e.headers);
  const disconnect=new AbortController();
  const directClosed=new Promise<void>(ok=>{
    const watch=(req:import("node:http").IncomingMessage,res:import("node:http").ServerResponse)=>{
      if(req.url!=="/api"+directPath(E))return;
      server.off("request",watch);res.once("close",ok);
    };server.on("request",watch);
  });
  const lost=assert.rejects(http(directPath(E),{operation:"open",observe:"none",requestId:"fixture_direct_cancel_01"},E.headers,disconnect.signal));
  await queued(E.profile);
  const cold=engine.browsers.entries.get(E.profile)!.starting!;
  disconnect.abort();await lost;await directClosed;
  await ac.bridge.request("close_tab",{tabTag:holding.data.tabTag});await cold.catch(()=>{});
  assert.equal(spawned.get(E.profilePath)||0,0);
  // A management-page refresh is not a model call or a request to create a
  // visible page, but it may cold-start the profile. Its incoming HTTP lifetime
  // must also survive the full pool, so navigating away never launches later.
  const f=await account("cold-status-f"),F=await make(f.id,"F",f.headers);
  const fillStatus=await open(A,"fixture_status_holder_0001");assert.equal(fillStatus.response.status,200);
  const managementPath="/employees/"+F.employee.employeeId+"/chrome/tabs";
  const leave=new AbortController();
  const statusClosed=new Promise<void>(ok=>{
    const watch=(req:import("node:http").IncomingMessage,res:import("node:http").ServerResponse)=>{
      if(req.url!=="/api"+managementPath)return;
      server.off("request",watch);res.once("close",ok);
    };server.on("request",watch);
  });
  const statusGone=assert.rejects(http(managementPath,undefined,F.headers,leave.signal));
  await queued(F.profile);const statusStart=engine.browsers.entries.get(F.profile)!.starting!;
  leave.abort();await statusGone;await statusClosed;
  await ac.bridge.request("close_tab",{tabTag:fillStatus.data.tabTag});await statusStart.catch(()=>{});
  assert.equal(spawned.get(F.profilePath)||0,0,"a disconnected management page must not cause a later native spawn");
  const status=await http(managementPath,undefined,F.headers);
  assert.equal(status.response.status,200);assert.equal(spawned.get(F.profilePath),1);
  const fBrowser=engine.browsers.peek(F.profile)!;
  assert.equal((await tags(fBrowser.bridge)).length,0,"a real status refresh does not allocate a helper page");
  // The ordinary cloud stop route must not cold-start an absent profile
  // merely to stop it. Its existing owner and session remain the same.
  await instance.auth.add({username:"cold-stop-g",role:"admin",password});
  const g=await http("/auth/login",{username:"cold-stop-g",password});
  assert.equal(g.response.status,200);
  process.env.VEGA_CLOUD_ISOLATION="1";
  const getSpy=t.mock.method(engine.browsers,"get",async()=>{throw Error("a stop must not launch a cold profile");});
  const stopped=await http("/chrome",{operation:"close"},authorized(g));
  assert.equal(stopped.response.status,200,JSON.stringify(stopped.data));assert.equal(getSpy.mock.callCount(),0);
  getSpy.mock.restore();process.env.VEGA_CLOUD_ISOLATION="0";
  // A local filesystem session may explicitly use the server's browser.
  // The filesystem location is not the browser location: no global inactive
  // Chromium or other owner's profile may be selected for that original call.
  const holderLocal=await open(A,"fixture_localfs_holder_01");assert.equal(holderLocal.response.status,200);
  const clientId="f".repeat(32);
  engine.localAgents.connect(C.owner,{instance:"e".repeat(32),clientId,name:"fixture local filesystem",cwd:dir,platform:"linux",browser:"cloud",prefer:"client"});
  process.env.VEGA_CLOUD_ISOLATION="1";
  const standalone=await store.newSession({ownerId:C.owner,localAgent:true,clientId,scene:"computer",cwd:dir});
  standalone.turnInProgress=true;await store.saveSession(standalone);
  assert(await engine.chromeFor(standalone)===live,"local filesystem + cloud browser must resolve its private managed browser");
  assert.equal(standalone.localBrowser,false);
  const {Tools}=await import("../server/core/tools");
  const call={id:"fixture-localfs-browser",name:"browser_tabs",arguments:{action:"open",view:false}};
  const reply=await store.append(standalone.id,{role:"assistant",calls:[call],toolScene:"computer"});
  const toolControl=new AbortController();
  const tools=await Tools.create(engine,standalone,{model:"",provider:{}},toolControl.signal,()=>{});
  tools.runtimeCallSeq=reply.seq;
  const beforeLocal=created.get(live.bridge)||0;
  const localCall=(tools as any).chrome({operation:"browser_tabs",...call.arguments},call);
  try{
    await queued(C.profile);
    assert.equal(created.get(live.bridge)||0,beforeLocal);
    await ac.bridge.request("close_tab",{tabTag:holderLocal.data.tabTag});
    const actual=await localCall;assert(actual.value.tab);assert.equal(created.get(live.bridge),beforeLocal+1);
    assert.equal((await tags(live.bridge)).length,1);assert.equal((await tags(bc.bridge)).length,1);
  }finally{toolControl.abort();await localCall.catch(()=>{});await tools.close();}
  process.env.VEGA_CLOUD_ISOLATION="0";
  assert.equal(modelCalls,0);
});
