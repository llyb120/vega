import {test, type TestContext} from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Store} from "../server/core/store";
import {ServerTabPool,serverTabLimit} from "../server/core/server-tab-pool";
import {openTaskBrowserTab} from "../server/core/browser-preview";
import type {Chrome} from "../server/core/chrome";
import type {TaskBrowserTabs} from "../server/core/task-browser-tabs";
import {chromium} from "./fixtures/tab-cdp";

const settle=()=>new Promise<void>(ok=>setTimeout(ok,10));
async function until(fn:()=>Promise<boolean> | boolean) {
  for(let i=0;i<450;i++) { if(await fn()) return; await settle(); }
  assert.fail("condition was not reached");
}
async function dbFile(t:TestContext) {
  const dir=await mkdtemp(join(tmpdir(),"vega-pool-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  return {dir,path:join(dir,"vega.db")};
}
const noSignal=new AbortController().signal;
const opts=(profile:string,r:string,signal=noSignal,authorize=async()=>true)=>({profile,owner:profile,request:r,scope:"fixture",signal,authorize});
const ledger=(db:Store,pool:ServerTabPool)=>db.get<any>(pool.storageKey,{requests:[],profiles:[]});

test("operator-selected limits reject malformed values and do not alter the per-profile cap",()=>{
  assert.equal(serverTabLimit({}),undefined);
  assert.equal(serverTabLimit({VEGA_SERVER_PREVIEW_TAB_LIMIT:"20"}),20);
  assert.equal(serverTabLimit({VEGA_SERVER_PREVIEW_TAB_LIMIT:"2"}),2);
  for(const v of ["0","-1","a","1.2","10001"])assert.throws(()=>serverTabLimit({VEGA_SERVER_PREVIEW_TAB_LIMIT:v}));
});

test("full pool parks outside the preview mutex + DB; cancellation, reauthorization, dedup and ambiguous sends",async t=>{
  const db=await Store.open(":memory:");t.after(()=>db.close());
  const pool=new ServerTabPool(db,2,"test",15); t.after(()=>pool.close());
  const a=["tab1","tab2"], b:string[]=[];
  const sa={inventory:async()=>[...a],active:()=>true};
  let connected=true;
  const sb={inventory:async()=>[...b],active:()=>connected};
  pool.attach("A",sa);pool.attach("B",sb);
  const cancel=new AbortController();let allowed=true,creates=0,protectedChecks=0;
  function add(id:string,signal=noSignal,auth=async()=>true) {
    const chrome={bridge:{status:()=>({connected:true}),request:async(op:string)=>{
      assert.equal(op,"open");++creates;b.push("B"+creates);return {tabTag:b.at(-1)};
    }},gate:{run:()=>assert.fail("capacity waiter held preview mutex")}} as unknown as Chrome;
    const attach={attachForTask:async()=>{protectedChecks++}} as unknown as TaskBrowserTabs;
    return openTaskBrowserTab(chrome,{id:"s",ownerId:"B",employeeId:"bot",taskId:"task"} as any,attach,"https://open.invalid/",{
      pool,profile:"B",actor:"caller",request:id,signal,authorize:auth,
    });
  }
  const first=assert.rejects(add("cancel",cancel.signal),/cancel/);
  const revoked=assert.rejects(add("revoke",noSignal,async()=>allowed),/权限/);
  const final=add("valid");
  await until(async()=>(await ledger(db,pool)).requests.filter((r:any)=>r.state==="queued").length===3);
  assert.equal(creates,0);
  await db.put("independent-work",true); assert.equal(await db.get("independent-work",false),true);
  cancel.abort(Error("fixture cancelled"));allowed=false;
  await Promise.all([first,revoked]);
  connected=false; a.pop(); pool.changed(); await new Promise(r=>setTimeout(r,60)); assert.equal(creates,0);
  connected=true;pool.changed();
  assert.equal((await final).tabTag,"B1");assert.equal(creates,1);
  assert.equal((await add("valid")).tabTag,"B1");assert.equal(creates,1);assert.equal(protectedChecks,2);
  // Failure after the command was sent is not evidence of closure, even if an unrelated
  // read currently returns no added target. Exactly one unit stays charged on restart.
  a.pop();
  await assert.rejects(pool.open(opts("B","ambiguous"),async()=>{throw Error("lost reply");}),/lost reply/);
  await assert.rejects(pool.open(opts("B","ambiguous"),async()=>"duplicate"),/不会重复/);
  const state=await ledger(db,pool);assert.equal(state.requests.filter((x:any)=>x.state==="sending").length,1);
  assert(!JSON.stringify(state).includes("https://open.invalid/"));
  await pool.confirmedExit("B",sa);assert.equal((await ledger(db,pool)).requests.filter((x:any)=>x.state==="sending").length,1);
  await pool.confirmedExit("B",sb);assert.equal((await ledger(db,pool)).requests.filter((x:any)=>x.state==="sending").length,0);
});

test("round-robin across owners, FIFO per owner; lower capacity does not close any existing pages",async t=>{
  const db=await Store.open(":memory:");t.after(()=>db.close());
  const p=new ServerTabPool(db,1,"fair",10);t.after(()=>p.close());
  const pages:Record<string,string[]>={A:["pre","existing"],B:[]};
  const order:string[]=[];
  for(const owner of ["A","B"])p.attach(owner,{inventory:async()=>[...pages[owner]!],active:()=>true});
  const launch=(owner:string,k:string)=>p.open(opts(owner,k),async()=>{order.push(k);pages[owner]!.push(k);return k});
  const runs:Promise<string>[]=[];
  for(const [o,key] of [["A","A1"],["A","A2"],["B","B1"]]) {
    runs.push(launch(o!,key!));await until(async()=>(await ledger(db,p)).requests.length===runs.length);
  }
  await settle();assert.deepEqual(order,[]);assert.deepEqual(pages.A,["pre","existing"]);
  pages.A!.pop();p.changed();await settle();assert.deepEqual(order,[]);
  pages.A!.pop();p.changed();assert.equal(await runs[0],"A1");
  pages.A!.pop();p.changed();assert.equal(await runs[2],"B1");
  pages.B!.pop();p.changed();assert.equal(await runs[1],"A2");
  assert.deepEqual(order,["A1","B1","A2"]);
});

// Real CDP target census, not a synthetic 'tab opened' callback. No network, cloud
// credentials or paid model. Each test process/external context is exclusively ours.

test("native Chromium: available capacity after host restart is based on actual, private targets, not cancellation or close intent",{
  skip:!process.env.VEGA_POOL_TEST_CHROME,timeout:45000,
},async t=>{
  const {dir,path}=await dbFile(t);
  const cdp=await chromium(t,join(dir,"chrome"));
  const ctx=(await cdp("Target.createBrowserContext")).browserContextId;
  const all=async()=>(await cdp("Target.getTargets")).targetInfos.filter((x:any)=>x.type==="page");
  const initial=await all(); assert.equal(initial.length,1);
  const owners:Record<string,string|undefined>={A:initial[0].browserContextId,B:ctx};
  const tags=(owner:string)=>async()=>(await all()).filter((x:any)=>x.browserContextId===owners[owner]).map((x:any)=>x.targetId);
  let peak=0,bCreated=0;
  const record=async()=>{const n=(await all()).length;peak=Math.max(peak,n);assert(n<=2)};
  const create=(owner:string)=>async()=>{
    const id=(await cdp("Target.createTarget",{url:"about:blank",...(owner==="B"?{browserContextId:ctx}:{})})).targetId;
    if(owner==="B")bCreated++;await record();return id;
  };
  let db=await Store.open(path);
  const broker=()=>{const p=new ServerTabPool(db,2,"physical-host",25);
    for(const name of ["A","B"])p.attach(name,{inventory:tags(name),active:()=>true});
    return p;
  };
  let p=broker();
  const second=await p.open(opts("A","A1"),create("A"));assert.equal((await tags("A")()).length,2);
  const ctrl=new AbortController();
  const reject=assert.rejects(p.open(opts("B","cancel",ctrl.signal),create("B")),/cancel/);
  await until(async()=>(await ledger(db,p)).requests.some((x:any)=>x.state==="queued"));
  ctrl.abort(Error("cancelled"));await reject;assert.equal(bCreated,0);
  // Persisted intent with no tab close confirmation: abruptly restart the coordinator
  // (without killing its Chrome); the caller resumes its surviving request below.
  const interrupted=assert.rejects(p.open(opts("B","survivor"),create("B")),/取消/);
  await until(async()=>(await ledger(db,p)).requests.some((x:any)=>x.state==="queued"));
  p.close();await interrupted;
  assert.equal((await ledger(db,p)).requests.filter((x:any)=>x.state==="queued").length,1);
  await db.close();db=await Store.open(path);t.after(()=>db.close());p=broker();t.after(()=>p.close());
  await assert.rejects(p.open(opts("B","cancel"),create("B")),/取消/);
  const b=p.open(opts("B","survivor"),create("B"));
  await until(async()=>(await ledger(db,p)).requests.some((x:any)=>x.state==="queued"));
  await record();assert.equal(bCreated,0);
  // Merely deciding to close A, or observing unrelated metadata, never grants B a tab.
  await cdp("Target.getTargetInfo",{targetId:second});await settle();assert.equal(bCreated,0);
  await cdp("Target.closeTarget",{targetId:second});
  const received=await b;assert.equal(bCreated,1);assert((await tags("B")()).includes(received));
  assert(!(await tags("A")()).includes(received));assert.equal(peak,2);
});

test("operator example: seven separate physical Chromium profiles hold 20 pages; the 21st dispatch waits for an actual close",{
  skip:!process.env.VEGA_POOL_TEST_CHROME || process.env.VEGA_POOL_TEST_TWENTY!=="1",timeout:75000,
},async t=>{
  const dir=await mkdtemp(join(tmpdir(),"vega-pool-"));
  const db=await Store.open(":memory:").catch(async error=>{await rm(dir,{recursive:true,force:true});throw error;});
  const p=new ServerTabPool(db,20,"example",35);
  const nativeClosers:(()=>Promise<void>)[]=[], openings:Promise<string>[]=[];
  // One cleanup hook, with dependent resources released in order. Node skips
  // later after hooks when an earlier one rejects; deleting live Chrome
  // profiles first can hide the original failure and leave seven processes.
  t.after(async()=>{
    const failures:unknown[]=[];
    const attempt=async(close:()=>void|Promise<void>)=>{try{await close();}catch(error){failures.push(error);}};
    await attempt(()=>p.close());
    // Let any in-flight CDP sends finish or reject before closing their ledger.
    for(const result of await Promise.allSettled(nativeClosers.map(close=>Promise.resolve().then(close)))){
      if(result.status==="rejected")failures.push(result.reason);
    }
    await Promise.allSettled(openings);
    await attempt(()=>db.close());
    // Browser exit and its stdio closure are confirmed before removing profiles.
    await attempt(()=>rm(dir,{recursive:true,force:true}));
    if(failures.length)throw new AggregateError(failures,"20+1 managed browser fixture cleanup failed");
  });
  const profiles:{cdp:Awaited<ReturnType<typeof chromium>>;owner:string;inventory:()=>Promise<string[]>}[]=[];
  for(let i=0;i<7;i++) {
    const cdp=await chromium(t,join(dir,"profile-"+i),{gracefulCleanup:true,registerCleanup:close=>nativeClosers.push(close)}), owner="synthetic-owner-"+i;
    const inventory=async()=>(await cdp("Target.getTargets")).targetInfos.filter((x:any)=>x.type==="page").map((x:any)=>x.targetId) as string[];
    assert.equal((await inventory()).length,1);
    p.attach(owner,{inventory,active:()=>true});
    profiles.push({cdp,owner,inventory});
  }
  let dispatched=0;
  const open=(idx:number,key:string)=>{const {owner,cdp}=profiles[idx]!;
    const opening=p.open(opts(owner,key),async()=>{
      dispatched++;return (await cdp("Target.createTarget",{url:"about:blank"})).targetId;
    });
    // The original Promise.all/await assertions still propagate rejection.
    // Retain every request so an earlier assertion failure cannot strand it.
    openings.push(opening);void opening.catch(()=>{});return opening;
  };
  const all=await Promise.all(Array.from({length:13},(_,i)=>open(i%7,"initial"+i)));
  const counts=await Promise.all(profiles.map(async s=>(await s.inventory()).length));
  assert.equal(counts.reduce((a,b)=>a+b,0),20);assert(counts.every(n=>n<=3));
  const pending=open(6,"twenty-first");
  await until(async()=>(await ledger(db,p)).requests.some((r:any)=>r.state==="queued"));
  await new Promise(ok=>setTimeout(ok,120));assert.equal(dispatched,13);
  await profiles[0]!.cdp("Target.closeTarget",{targetId:all[0]});
  const tag=await pending;assert.equal(dispatched,14);
  assert((await profiles[6]!.inventory()).includes(tag));
  const post=await Promise.all(profiles.map(async s=>(await s.inventory()).length));
  assert.equal(post.reduce((a,b)=>a+b,0),20);assert(post.every(n=>n<=3));
});

const deferred=()=>{let resolve!:()=>void;const promise=new Promise<void>(r=>{resolve=r});return {promise,resolve};};

test("a newly registered profile during final authorization invalidates an unsent permit",async t=>{
  const db=await Store.open(":memory:");t.after(()=>db.close());
  const p=new ServerTabPool(db,2,"auth-census",15);t.after(()=>p.close());const a=["A1"],b=["B1"];
  p.attach("A",{active:()=>true,inventory:async()=>[...a]});
  const checking=deferred(),resume=deferred();let paused=false,creates=0,recounts=0;
  const authorization=async()=>{
    if(!paused&&(await ledger(db,p)).requests.some((r:any)=>r.state==="sending")){
      paused=true;checking.resolve();await resume.promise;
    }
    return true;
  };
  const opening=p.open(opts("A","original",noSignal,authorization),async()=>{++creates;a.push("A2");return "A2"});
  await checking.promise;
  p.attach("B",{active:()=>true,inventory:async()=>{recounts++;return [...b]}});
  resume.resolve();
  await until(()=>recounts>0 || creates>0);
  assert.equal(creates,0,"must not send on the epoch before authorization awaited");
  assert.equal(a.length+b.length,2);assert((await ledger(db,p)).requests.some((r:any)=>r.state==="queued"));
  b.length=0;p.changed("B");assert.equal(await opening,"A2");assert.equal(creates,1);
});

test("native Chromium: joining an A-only census cannot hide B's live page when admitting a B request",{
  skip:!process.env.VEGA_POOL_TEST_CHROME,timeout:45000,
},async t=>{
  const dir=await mkdtemp(join(tmpdir(),"vega-pool-")),path=join(dir,"vega.db");
  const started=deferred(),resume=deferred(),cancel=new AbortController();
  let store:Store|undefined,pool:ServerTabPool|undefined,closeBrowser:(()=>Promise<void>)|undefined;
  const pending:Promise<unknown>[]=[];
  // A failed assertion can leave A's census latched and B's native request
  // waiting. Settle those exact fixture operations with their real owners
  // still open. The temporary directory is removed last, even on failure.
  t.after(async()=>{
    resume.resolve();cancel.abort(Error("native census fixture cleanup"));
    const errors:unknown[]=[];
    try{pool?.close();}catch(error){errors.push(error);}
    try{await Promise.allSettled(pending);}catch(error){errors.push(error);}
    try{await store?.close();}catch(error){errors.push(error);}
    try{await closeBrowser?.();}catch(error){errors.push(error);}
    // Keep the directory if any owned resource did not confirm closure,
    // and surface the real cleanup failure rather than a secondary unlink.
    if(errors.length===1)throw errors[0];
    if(errors.length>1)throw new AggregateError(errors,"native census fixture cleanup failed");
    await rm(dir,{recursive:true,force:true});
  });
  const db=store=await Store.open(path);
  const cdp=await chromium(t,join(dir,"chrome"),{registerCleanup:close=>{closeBrowser=close;}});
  const all=async()=>(await cdp("Target.getTargets")).targetInfos.filter((x:any)=>x.type==="page");
  const original=(await all())[0],ctx=(await cdp("Target.createBrowserContext")).browserContextId;
  await cdp("Target.createTarget",{url:"about:blank",browserContextId:ctx});
  const inventory=async(context:string)=>(await all()).filter((x:any)=>x.browserContextId===context).map((x:any)=>x.targetId);
  assert.equal((await all()).length,2);const p=pool=new ServerTabPool(db,2,"register-during-census",20);
  let bSamples=0,creates=0;
  p.attach("A",{active:()=>true,inventory:async()=>{started.resolve();await resume.promise;return inventory(original.browserContextId)}});
  const aOnly=p.refresh();pending.push(aOnly);void aOnly.catch(()=>{});
  await started.promise;
  p.attach("B",{active:()=>true,inventory:async()=>{++bSamples;return inventory(ctx)}});
  const b=p.open(opts("B","original-B",cancel.signal),async()=>{
    creates++;return (await cdp("Target.createTarget",{url:"about:blank",browserContextId:ctx})).targetId;
  });
  pending.push(b);void b.catch(()=>{});
  await until(async()=>(await ledger(db,p)).requests.some((r:any)=>r.state==="queued"));
  await new Promise(ok=>setTimeout(ok,25));resume.resolve();await aOnly;
  await until(()=>bSamples>0||creates>0);assert.equal(creates,0,"the unseen B page was already occupying the second slot");
  assert.equal((await all()).length,2);
  await cdp("Target.closeTarget",{targetId:original.targetId});p.changed("A");
  const admitted=await b;assert.equal(creates,1);assert((await inventory(ctx)).includes(admitted));assert.equal((await all()).length,2);
});
