import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Store} from "../server/core/store";
import {ServerTabPool} from "../server/core/server-tab-pool";
import {EmployeeBrowsers} from "../server/core/employee-browsers";
import {ChromeBridge} from "../server/core/chrome-bridge";
import {HeadlessBrowser,headlessArguments} from "../server/core/headless";
import {Auth} from "../server/core/auth";
import {chromium} from "./fixtures/tab-cdp";
const latch=()=>{let fire!:()=>void;return{wait:new Promise<void>(r=>fire=r),fire:()=>fire()}};
const until=async(fn:()=>boolean|Promise<boolean>)=>{const end=Date.now()+6000;while(!await fn()){assert(Date.now()<end,"condition not reached");await new Promise(r=>setTimeout(r,10));}};
const physical=!!process.env.VEGA_POOL_TEST_CHROME;
const inventory=async(cdp:Awaited<ReturnType<typeof chromium>>)=>(await cdp("Target.getTargets")).targetInfos.filter((r:any)=>r.type==="page").map((r:any)=>r.targetId);
const request=(profile:string,key:string,signal=new AbortController().signal)=>({owner:profile,profile,scope:"fixture",request:key,signal,authorize:async()=>true});

test("private managed startup asks Chromium for no initial page; personal and opt-out paths keep original argv",()=>{
  const normal=headlessArguments("/fixture","/extension",{port:1});
  const managed=headlessArguments("/fixture","/extension",{port:1,managedTabs:true});
  assert(normal.includes("about:blank"));assert(!normal.includes("--no-startup-window"));
  assert(!managed.includes("about:blank"));assert(managed.includes("--no-startup-window"));
});

test("actual native cap1: cold manager shares the pending process, does not spawn while full, one caller cancels, then starts once after physical close",{
  skip:!physical,timeout:30000,
},async t=>{
  const prevLimit=process.env.VEGA_SERVER_PREVIEW_TAB_LIMIT,prev=process.env.VEGA_RUNTIME_TAB_ADMISSION;
  process.env.VEGA_SERVER_PREVIEW_TAB_LIMIT="1";process.env.VEGA_RUNTIME_TAB_ADMISSION="1";
  t.after(()=>{for(const[k,v] of [["VEGA_SERVER_PREVIEW_TAB_LIMIT",prevLimit],["VEGA_RUNTIME_TAB_ADMISSION",prev]] as const)v===undefined?delete process.env[k]:process.env[k]=v});
  const dir=await mkdtemp(join(tmpdir(),"vega-cold-manager-"));const db=await Store.open(join(dir,"db"));
  const manager=new EmployeeBrowsers(db,"");const pool=manager.tabPool!;
  t.after(async()=>{await manager.close();await db.close();await rm(dir,{recursive:true,force:true,maxRetries:4,retryDelay:50});});
  const existing=await chromium(t,join(dir,"existing"));
  const held=(await inventory(existing))[0];assert(held);
  pool.attach("owner-A",{active:()=>true,inventory:()=>inventory(existing)});
  const auth=new Auth(db,"setup"),account=await auth.setup({setupToken:"setup",username:"boot-owner",password:"fixture-only-password"});
  const profile="user_"+account.principal.user.id;
  let launches=0,parks=0,resumes=0,cdp:Awaited<ReturnType<typeof chromium>>|undefined;
  t.mock.method(HeadlessBrowser.prototype,"start",async function(this:HeadlessBrowser,_db:string,opts:any){
    assert.equal(!!opts.managedTabs,true);
    cdp=await opts.spawnFence(()=>{++launches;return chromium(t,join(dir,"new-owner"),{withoutWindow:true,spawned:child=>{this.child=child;opts.spawned(child);}});});
  });
  t.mock.method(ChromeBridge.prototype,"start",async function(){});
  t.mock.method(ChromeBridge.prototype,"status",()=>({connected:!!cdp}));
  t.mock.method(ChromeBridge.prototype,"request",async(op:string)=>{if(op==="host_capacity_inventory")return {tags:await inventory(cdp!)};assert.equal(op,"status");return {connected:true};});
  const ctrl=new AbortController();const waiter={park(){++parks;},async resume(){++resumes;}};
  const first=assert.rejects(manager.get(profile,ctrl.signal,waiter),/fixture cancel/);
  const second=manager.get(profile,undefined,waiter);let secondReady=false;void second.then(()=>secondReady=true,()=>{});
  try{
    await until(async()=> (await db.get<any>(pool.storageKey,{requests:[]})).requests.some((r:any)=>r.state==="queued"));
    assert.equal(parks,2);assert.equal(launches,0);assert.equal(secondReady,false);assert.equal(await db.get("independent",false),false);
    await db.put("independent",true);ctrl.abort(Error("fixture cancel"));await first;
    assert.equal(launches,0);assert.equal((await inventory(existing)).length,1);
    await existing("Target.closeTarget",{targetId:held});pool.changed("owner-A");
    await second;
    assert.equal(launches,1);assert.equal(resumes,1);assert.equal((await inventory(cdp!)).length,0);
    const before=await db.get<any>(pool.storageKey,{requests:[]});assert.equal(before.requests.filter((r:any)=>r.state==="sending").length,0);
    await pool.open(request(profile,"real-page"),async fence=>{fence();return (await cdp!("Target.createTarget",{url:"about:blank"})).targetId;});
    assert.equal((await inventory(cdp!)).length,1);
  }finally{ctrl.abort();await manager.close();}
});

test("a slow native cold start with a reserved slot does not serialize another owner's physical Create when capacity remains",{
  skip:!physical,timeout:30000,
},async t=>{
  const dir=await mkdtemp(join(tmpdir(),"vega-cold-parallel-")),db=await Store.open(":memory:");
  const pool=new ServerTabPool(db,2,"fixture-host",10);
  t.after(async()=>{pool.close();await db.close();await rm(dir,{recursive:true,force:true,maxRetries:4,retryDelay:50});});
  const other=await chromium(t,join(dir,"other"),{withoutWindow:true});
  pool.attach("other",{active:()=>true,inventory:()=>inventory(other)});
  let native:Awaited<ReturnType<typeof chromium>>|undefined,preparing=true;
  const started=latch(),release=latch();
  const source={preparing:()=>preparing,active:()=>!!native,inventory:()=>inventory(native!)};
  const boot=pool.startProfile("cold",source,new AbortController().signal,async()=>true,async fence=>{
    native=await fence(()=>chromium(t,join(dir,"cold"),{withoutWindow:true}));started.fire();await release.wait;return inventory(native);
  }).finally(()=>{preparing=false;pool.changed("cold")});
  await started.wait;
  try{
    const b=await pool.open(request("other","real-page"),async fence=>{fence();return (await other("Target.createTarget",{url:"about:blank"})).targetId;});
    assert(b);assert.equal((await inventory(other)).length,1);
    assert.equal((await db.get<any>(pool.storageKey,{})).requests.filter((r:any)=>r.state==="sending").length,1);
  }finally{release.fire();await boot;}
  assert.equal((await inventory(native!)).length,0);
  await pool.open(request("cold","real-cold-page"),async fence=>{fence();return(await native!("Target.createTarget",{url:"about:blank"})).targetId;});
  assert.equal((await inventory(native!)).length+(await inventory(other)).length,2);
});

test("unknown native startup is charged until confirmed process exit; neither a closed page nor a failed census frees the unknown lease",{
  skip:!physical,timeout:30000,
},async t=>{
  const dir=await mkdtemp(join(tmpdir(),"vega-cold-unknown-")),db=await Store.open(":memory:");
  const pool=new ServerTabPool(db,1,"unknown-host",10);
  t.after(async()=>{pool.close();await db.close();await rm(dir,{recursive:true,force:true,maxRetries:4,retryDelay:50});});
  const other=await chromium(t,join(dir,"other"),{withoutWindow:true});
  pool.attach("other",{active:()=>true,inventory:()=>inventory(other)});
  let child:import("node:child_process").ChildProcess|undefined,native:Awaited<ReturnType<typeof chromium>>|undefined,preparing=true;
  const source={preparing:()=>preparing,active:()=>!!native,inventory:()=>inventory(native!)};
  await assert.rejects(pool.startProfile("cold",source,new AbortController().signal,async()=>true,async fence=>{
    native=await fence(()=>chromium(t,join(dir,"uncertain"),{spawned:x=>child=x}));throw Error("lost actual startup response");
  }).finally(()=>{preparing=false;pool.changed("cold")}),/lost actual startup response/);
  const [page]=await inventory(native!);assert(page);
  let created=0;
  const pending=pool.open(request("other","next"),async fence=>{fence();++created;return(await other("Target.createTarget",{url:"about:blank"})).targetId;});
  await until(async()=> (await db.get<any>(pool.storageKey,{requests:[]})).requests.some((r:any)=>r.state==="queued"));
  await native!("Target.closeTarget",{targetId:page});pool.changed("cold");await pool.refresh();
  assert.equal(created,0);assert.equal((await db.get<any>(pool.storageKey,{})).requests.filter((r:any)=>r.state==="sending").length,1);
  if(child!.exitCode===null&&child!.signalCode===null)await new Promise<void>(r=>{child!.once("exit",()=>r());child!.kill();});await pool.confirmedExit("cold",source);
  await pending;assert.equal(created,1);assert.equal((await inventory(other)).length,1);
});

test("normal Linux: actual private full Chrome starts tabless, handles cookies without pages, queues cold profile until physical release (MV3)",{
  skip:!process.env.VEGA_POOL_TEST_FULL_CHROME,timeout:90000,
},async t=>{
  const dir=await mkdtemp(join(tmpdir(),"vega-full-mv3-cold-"));
  const env={VEGA_DB:join(dir,"state.db"),VEGA_CLOUD_ISOLATION:"0",VEGA_BROWSER_MODE:"local",VEGA_CHROMIUM_NO_SANDBOX:"1",
    VEGA_CHROME_PATH:process.env.VEGA_POOL_TEST_FULL_CHROME!,VEGA_SERVER_PREVIEW_TAB_LIMIT:"1",VEGA_RUNTIME_TAB_ADMISSION:"1"};
  const prior=new Map(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
  const db=await Store.open(env.VEGA_DB),manager=new EmployeeBrowsers(db,""),auth=new Auth(db,"setup");
  const pool=manager.tabPool!;const account=await auth.setup({setupToken:"setup",username:"cold-A",password:"example-fixture-123456"});
  const a="user_"+account.principal.user.id;
  const b="user_"+(await auth.add({username:"cold-B",password:"example-only-123456",role:"operator"})).id;
  t.after(async()=>{await manager.close();await db.close();for(const[k,v]of prior)v===undefined?delete process.env[k]:process.env[k]=v;await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100});});
  const A=await manager.get(a),count=async(c:typeof A)=>(await c.bridge.request("host_capacity_inventory",{})).tags.length;
  assert.equal(await count(A),0,"production MV3 startup must truly not open a default page");
  await A.bridge.request("cookies_import",{cookies:[{name:"fixture-A",value:"example",domain:"example.test",path:"/",httpOnly:true}]});
  assert((await A.bridge.request("cookies_export",{})).cookies.some((c:any)=>c.name==="fixture-A"));assert.equal(await count(A),0);
  const tag=await pool.open(request(a,"open-first"),async fence=>{fence();return (await A.bridge.request("open",{},undefined,undefined,{managedTabAdmission:true})).tabTag});
  assert.equal(await count(A),1);
  let started=false;const queued=manager.get(b).then(c=>{started=true;return c;});
  try{
    await until(async()=> (await db.get<any>(pool.storageKey,{requests:[]})).requests.some((r:any)=>r.state==="queued"));
    assert.equal(started,false);assert.equal(manager.entries.get(b)?.browser.child,undefined);
    await A.bridge.request("close_tab",{tabTag:tag});pool.changed(a);
    const B=await queued;assert.equal(await count(B),0);
    assert(!(await B.bridge.request("cookies_export",{})).cookies.some((c:any)=>c.name==="fixture-A"));
    assert.equal(await count(B),0);
  }finally{if(!started)await manager.close();}
});

test("startup wait bound to captured caller authorization cannot launch after sole caller revocation",{
  skip:!physical,timeout:30000,
},async t=>{
  const dir=await mkdtemp(join(tmpdir(),"vega-cold-invalid-")),db=await Store.open(":memory:");
  const pool=new ServerTabPool(db,1,"revoke-host",10);
  t.after(async()=>{pool.close();await db.close();await rm(dir,{recursive:true,force:true,maxRetries:4,retryDelay:50});});
  const A=await chromium(t,join(dir,"A")),page=(await inventory(A))[0];
  pool.attach("A",{active:()=>true,inventory:()=>inventory(A)});
  let stillValid=true,launched=0;
  const B={preparing:()=>true,active:()=>false,inventory:async()=>assert.fail("cold source is not an empty native census")};
  const waiter=assert.rejects(pool.startProfile("B",B,new AbortController().signal,async()=>stillValid,async fence=>{
    await fence(()=>{++launched;});return [];
  }),/权限已变化/);
  await until(async()=> (await db.get<any>(pool.storageKey,{requests:[]})).requests.some((r:any)=>r.state==="queued"));
  stillValid=false;await A("Target.closeTarget",{targetId:page});pool.changed("A");
  await waiter;assert.equal(launched,0);assert.equal(pool.hasProfile("B"),false);
});

test("cold original registration never acquires a page slot or makes a sent/unknown request replayable",async t=>{
  const db=await Store.open(":memory:");t.after(()=>db.close());
  const p=new ServerTabPool(db,1,"register-orig",10);t.after(()=>p.close());
  let tags=["first"],sent=0;
  p.attach("A",{active:()=>true,inventory:async()=>tags});
  const key={owner:"A",profile:"A",scope:"current-intent",request:"original-call",signature:"exact-call"};
  const signal=new AbortController().signal;
  await p.registerOriginal(key,signal,async()=>true);
  assert(await p.knownUnsent(key));
  const d=await db.get<any>(p.storageKey,{});assert.equal(d.requests[0].state,"queued");assert.equal(d.profiles.length,0);
  await assert.rejects(p.registerOriginal({...key,signature:"different"},signal,async()=>true),/重复创建/);
  await p.cancelOriginal({...key,signature:"different"});assert(await p.knownUnsent(key));
  const run=p.open({...key,signal,authorize:async()=>true,resumeOnly:true},async fence=>{fence();++sent;tags.push("real");return "real"});
  await until(async()=>!await p.knownUnsent(key));
  await p.cancelOriginal(key);assert.equal(sent,0,"finalizer cannot cancel a currently scheduled physical grant");
  tags=[];p.changed("A");await run;assert.equal(sent,1);
  await assert.rejects(p.registerOriginal(key,signal,async()=>true),/重复创建/);
  await assert.rejects(p.registerOriginal({...key,request:"other"},signal,async()=>false),/权限已变化/);
  assert.equal((await db.get<any>(p.storageKey,{})).requests.length,1);
});

test("cold original cancellation belongs to its current exact scope and does not revive missing or cancelled requests on restart",async t=>{
  const db=await Store.open(":memory:");t.after(()=>db.close());
  const p=new ServerTabPool(db,1,"cold-cancel",10);t.after(()=>p.close());
  const key={owner:"A",profile:"A",scope:"task-and-revision",request:"one-call",signature:"exact-body"};
  const signal=new AbortController().signal;
  await assert.rejects(p.registerOriginal(key,signal,async()=>true,true),/权限已变化/);
  await p.registerOriginal(key,signal,async()=>true);
  await p.cancelOriginal({...key,scope:"old-task"});assert(await p.knownUnsent(key));
  await p.cancelOriginal(key);assert(!await p.knownUnsent(key));
  await assert.rejects(p.registerOriginal(key,signal,async()=>true,true),/重复创建/);
  assert.equal((await db.get<any>(p.storageKey,{})).requests[0].state,"cancelled");
});

test("unforeseen native site popup is counted but never force-closed; all subsequent controlled creates wait for actual free capacity",{
  skip:!physical,timeout:30000,
},async t=>{
  const dir=await mkdtemp(join(tmpdir(),"vega-popup-census-")),db=await Store.open(":memory:");
  const p=new ServerTabPool(db,1,"popup-fixture",10);
  t.after(async()=>{p.close();await db.close();await rm(dir,{recursive:true,force:true,maxRetries:4,retryDelay:50});});
  const cdp=await chromium(t,join(dir,"native"));
  const first=(await inventory(cdp))[0];p.attach("A",{active:()=>true,inventory:()=>inventory(cdp)});
  let sends=0;
  const pending=p.open(request("A","original-managed"),async fence=>{fence();++sends;return(await cdp("Target.createTarget",{url:"about:blank"})).targetId;});
  await until(async()=> (await db.get<any>(p.storageKey,{requests:[]})).requests.some((r:any)=>r.state==="queued"));
  const {sessionId}=await cdp("Target.attachToTarget",{targetId:first});
  await cdp("Target.sendMessageToTarget",{sessionId,message:JSON.stringify({id:100,method:"Runtime.evaluate",
    params:{expression:'void window.open("about:blank","_blank")',userGesture:true}})});
  await until(async()=>(await inventory(cdp)).length===2);
  // With no extension event transport in this native fixture, the broker may
  // have a still-fresh pre-popup snapshot. Verify the real fallback census
  // discovers both pages; do not assume the first cached refresh is a new read.
  await until(async()=>{await p.refresh();return (await db.get<any>(p.storageKey,{profiles:[]})).profiles[0]?.tags.length===2;});
  const current=await inventory(cdp);assert.equal(current.length,2);assert.equal(sends,0);
  assert.equal((await db.get<any>(p.storageKey,{})).profiles[0].tags.length,2);
  // Removing the popup still leaves the original physical page occupying the
  // only slot. The host must neither close it nor pretend capacity is free.
  const popup=current.find((v:string)=>v!==first);
  assert(popup);
  await cdp("Target.closeTarget",{targetId:popup});
  // CDP acknowledges the close request before the physical target is
  // necessarily gone. Confirm the actual inventory rather than racing it.
  await until(async()=>!(await inventory(cdp)).includes(popup));
  p.changed("A");await p.refresh();
  assert.equal(sends,0);assert.deepEqual(await inventory(cdp),[first]);
  await cdp("Target.closeTarget",{targetId:first});p.changed("A");await pending;assert.equal(sends,1);
  assert.equal((await inventory(cdp)).length,1);
});

test("research-only headless-shell flag blocks both normal popup routes before target creation but is not a Vega full-Chrome setting",{
  skip:!physical||!process.env.VEGA_POOL_TEST_CHROME?.includes("chrome-headless-shell"),timeout:15000,
},async t=>{
  const dir=await mkdtemp(join(tmpdir(),"vega-shell-popup-"));
  t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:4,retryDelay:50}));
  const events:any[]=[];
  const cdp=await chromium(t,dir,{extraArgs:["--block-new-web-contents"],event:e=>events.push(e)});
  const first=(await inventory(cdp))[0];await cdp("Target.setDiscoverTargets",{discover:true});
  const {sessionId}=await cdp("Target.attachToTarget",{targetId:first});
  const act=async(id:number,expression:string)=>{
    await cdp("Target.sendMessageToTarget",{sessionId,message:JSON.stringify({id,method:"Runtime.evaluate",params:{expression,userGesture:true,returnByValue:true}})});
    let result:any;await until(()=>!!(result=events.filter(e=>e.method==="Target.receivedMessageFromTarget").map(e=>JSON.parse(e.params.message)).find(e=>e.id===id)));
    return result.result?.result?.value;
  };
  const mark=events.length;
  assert.equal(await act(100,'window.open("about:blank","_blank")===null'),true);
  await act(101,'(()=>{const a=document.createElement("a");a.href="about:blank";a.target="_blank";document.body.append(a);a.click();return true})()');
  assert.equal((await inventory(cdp)).length,1);
  assert.equal(events.slice(mark).filter(e=>e.method==="Target.targetCreated"&&e.params.targetInfo.type==="page").length,0);
  assert((await cdp("Target.createTarget",{url:"about:blank"})).targetId);
  assert.equal((await inventory(cdp)).length,2);
});


test("native startup authority is rechecked again after slow profile preparation, before physical spawn",async t=>{
  const db=await Store.open(":memory:");t.after(()=>db.close());
  const p=new ServerTabPool(db,1,"pre-spawn-auth",10);t.after(()=>p.close());
  let authorized=true,spawns=0;
  const prepared=latch(),dispatch=latch();
  const denied=assert.rejects(p.startProfile("cold",{preparing:()=>true,active:()=>false,inventory:async()=>[]},
    new AbortController().signal,async()=>authorized,async fence=>{
      prepared.fire();await dispatch.wait;await fence(()=>{++spawns;});return [];
    }),/权限已变化/);
  await prepared.wait;authorized=false;dispatch.fire();await denied;
  assert.equal(spawns,0);
  assert(!p.hasProfile("cold"));assert.equal((await db.get<any>(p.storageKey,{})).requests[0].state,"cancelled");
});

test("managed native process exit still applies startup fault backoff and prevents a third dispatch",async t=>{
  const {spawn}=await import("node:child_process");
  const prev=process.env.VEGA_SERVER_PREVIEW_TAB_LIMIT,priorRuntime=process.env.VEGA_RUNTIME_TAB_ADMISSION;
  process.env.VEGA_SERVER_PREVIEW_TAB_LIMIT="1";process.env.VEGA_RUNTIME_TAB_ADMISSION="1";
  const store=await Store.open(":memory:"),manager=new EmployeeBrowsers(store,""),auth=new Auth(store,"setup");
  t.after(async()=>{
    await manager.close();await store.close();
    for(const[k,v]of [["VEGA_SERVER_PREVIEW_TAB_LIMIT",prev],["VEGA_RUNTIME_TAB_ADMISSION",priorRuntime]] as const)v===undefined?delete process.env[k]:process.env[k]=v;
  });
  const account=await auth.setup({setupToken:"setup",username:"spawn-fault",password:"example-fixture-123456"});
  const key="user_"+account.principal.user.id;
  t.mock.method(ChromeBridge.prototype,"start",async()=>{});
  let attempts=0;
  t.mock.method(HeadlessBrowser.prototype,"start",async function(this:HeadlessBrowser,_db:string,opts:any){
    await opts.spawnFence(()=>{
      ++attempts;
      // Real process exit, with the same monitored native lifecycle as an
      // immediately failing Chromium. No fake successful inventory or exit.
      const child=spawn(process.execPath,["-e","process.exit(21)"],{stdio:"ignore"});
      this.child=child;opts.spawned(child);
      return new Promise<never>((_,reject)=>child.once("exit",code=>{
        this.child=undefined;reject(Error("fixture native browser process exit "+code));
      }));
    });
  });
  await assert.rejects(manager.get(key),/fixture native browser process exit 21/);
  await assert.rejects(manager.get(key),/连续失败 2 次，5 秒后/);
  await assert.rejects(manager.get(key),/5 秒后才会再次尝试启动/);
  assert.equal(attempts,2,"only actual failed native dispatches are backed off");
});
