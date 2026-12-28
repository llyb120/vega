import {test} from "node:test";
import assert from "node:assert/strict";
import {Store} from "../server/core/store";
import {ServerTabPool} from "../server/core/server-tab-pool";
const diagnosticResources=()=>{const counts:Record<string,number>={};for(const type of process.getActiveResourcesInfo())counts[type]=(counts[type]||0)+1;return counts;};
if(process.env.VEGA_NATIVE_DIAGNOSTIC==="1"){const monitor=setInterval(()=>console.info("NATIVE_RESOURCES "+JSON.stringify(diagnosticResources())),10000);monitor.unref();}

const next = () => Promise.resolve().then(()=>new Promise<void>(r=>setTimeout(r,5)));
async function waitFor(p:()=>boolean){for(let i=0;i<500;i++){if(p())return;await next();}assert.fail("wait condition missed");}
function latch(){let fire!:()=>void;const wait=new Promise<void>(ok=>{fire=ok});return {wait,fire};}
const op=(id:string,signal:AbortSignal)=>({owner:id,request:id,scope:"frame-1",profile:"shared-test-source",authorize:async()=>true,signal});

test("resource_wait resume does not hold a SQLite writer, private profile mutex, physical permit, or block another owner",async t=>{
  const db=await Store.open(":memory:");t.after(()=>db.close());
  const p=new ServerTabPool(db,1,"host",10);t.after(()=>p.close());const pages=["old"];
  p.attach("shared-test-source",{active:()=>true,inventory:async()=>[...pages]});
  const signal=new AbortController().signal;
  const ready=latch(),slowResume=latch();
  let parks=0,resumes=0,creates=0;
  const a=p.open({...op("A",signal),lifecycle:{
    park(){parks++},async resume(){++resumes;ready.fire();await slowResume.wait}
  }},async()=>{++creates;pages.push("a");return "a"});
  await waitFor(()=>parks===1);
  pages.length=0;p.changed();await ready.wait;
  const b=await p.open(op("B",signal),async()=>{pages.push("b");return "b"});
  assert.equal(b,"b");assert.equal(creates,0);
  await db.put("unrelated-write",true);assert.equal(await db.get("unrelated-write",false),true);
  slowResume.fire();await waitFor(()=>parks===2);assert.equal(creates,0);
  pages.length=0;p.changed();
  assert.equal(await a,"a");assert.equal(creates,1);assert.equal(resumes,2);
});

test("cancel while reacquiring actor permits does not send or replay original create",async t=>{
  const db=await Store.open(":memory:");t.after(()=>db.close());
  const p=new ServerTabPool(db,1,"host",10);t.after(()=>p.close());const pages=["old"];
  p.attach("shared-test-source",{active:()=>true,inventory:async()=>[...pages]});
  const ctrl=new AbortController(),started=latch();let parked=false,created=0;
  const a=assert.rejects(p.open({...op("A",ctrl.signal),lifecycle:{
    park(){parked=true},resume(signal){started.fire();return new Promise<void>((_,reject)=>signal.addEventListener("abort",()=>reject(signal.reason),{once:true}));}
  }},async()=>{++created;return "wrong"}),/cancel/);
  await waitFor(()=>parked);pages.length=0;p.changed();await started.wait;ctrl.abort(Error("cancel"));await a;
  await assert.rejects(p.open(op("A",new AbortController().signal),async()=>{++created;return "wrong"}),/取消/);
  assert.equal(created,0);
});

import {Chrome} from "../server/core/chrome";
import {ChromeBridge} from "../server/core/chrome-bridge";

test("canonical Chrome boundary admits an isolated expert's implicit first open and explicit legacy opens, but never charges goto/list; never holds Chrome gate while full",async t=>{
  const db=await Store.open(":memory:");t.after(()=>db.close());
  const pool=new ServerTabPool(db,1,"physical-fixture",15);t.after(()=>pool.close());
  const bridge=new ChromeBridge(true),chrome=new Chrome(db,bridge,"");
  const tabs:{tag:string,url:string}[]=[{tag:"T0",url:"https://example.test/pre"}], wire:string[]=[];let seq=0;
  bridge.request=async(op,args:any)=>{
    wire.push(op);if(op==="open"||op==="new_tab")tabs.push({tag:"T"+(++seq),url:args.url});
    return {tabTag:args.tabTag??tabs.at(-1)?.tag,tabs:[...tabs]};
  };
  pool.attach("private",{active:()=>true,inventory:async()=>tabs.map(t=>t.tag)});
  const ctrl=new AbortController();let parks=0,resumes=0;
  const run=(request:string,args:Record<string,unknown>)=>chrome.execute("expert-A",process.cwd(),args,ctrl.signal,[],{
    inventory:true,exclusive:true,browserExpert:true,used:async()=>{},opened:async()=>{},
    runtimeAdmission:pool.runtime({profile:"private",owner:"account-A",request,scope:"bound-session/frame",
      authorize:async()=>true,lifecycle:{park(){parks++},resume(){resumes++}}})
  });
  const first=run("open-1",{operation:"browser_tabs",action:"goto",url:"https://example.test/new",view:false});
  await waitFor(()=>parks===1);assert(!wire.includes("open"));
  await chrome.gate.run(async()=>{}); // would deadlock if a waiting legacy actor retained Chrome's mutex
  await run("probe",{operation:"browser_tabs",action:"list",view:false});
  assert.equal(parks,1);tabs.length=0;pool.changed();const opened=await first;assert.equal(opened.tab,"T1");
  assert.equal(wire.filter(op=>op==="open").length,1);
  const replay=await run("open-1",{operation:"browser_tabs",action:"open",url:"https://example.test/new",view:false});
  assert.equal(replay.alreadyOpened,true);assert.equal(replay.tab,"T1");
  await run("goto",{operation:"browser_tabs",action:"goto",tab:"T1",url:"https://example.test/current",view:false});
  assert.equal(parks,1);assert.equal(wire.filter(op=>op==="open").length,1);
  const legacy=run("legacy",{operation:"new_tab",url:"https://example.test/legacy",observe:"none"});
  await waitFor(()=>parks===2);await chrome.gate.run(async()=>{});assert(!wire.includes("new_tab"));
  tabs.length=0;pool.changed();assert.equal((await legacy).tabTag,"T2");assert.equal(resumes,2);
  // Pre-bridge local policy result must not poison the host forever with an unknown physical slot.
  tabs.length=0;pool.changed();
  const local=pool.runtime({owner:"account-A",profile:"private",scope:"f",request:"local-budget",authorize:async()=>true});
  assert.equal((await local(ctrl.signal,async()=>({status:"not_executed",reason:"tab_budget"}))).reason,"tab_budget");
  assert.equal((await db.get<any>(pool.storageKey,{})).requests.filter((r:any)=>r.state==="sending").length,0);
});

import {AsyncCoordinator} from "../server/core/async-coordinator";
import {TabStageLease} from "../server/core/tab-stage-lease";
import {Engine} from "../server/core/engine";
import {Catalog} from "../server/core/catalog";
import {Subscriptions} from "../server/core/subscriptions";
import {Auth} from "../server/core/auth";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {chromium} from "./fixtures/tab-cdp";
import {AbortableSlotQueue} from "../server/core/slot-queue";

test("only a fully suspended browser phase lends its execution permit; each sibling still reacquires it before running",async()=>{
  const queue=new AbortableSlotQueue(1),signal=new AbortController().signal;await queue.acquire(signal);
  let surrendered=0,reacquired=0;
  const permit=new TabStageLease(async s=>{await queue.acquire(s);reacquired++},()=>{queue.release();surrendered++});
  let now=0;const executionTime=permit.executionClock(()=>now);
  const batch=permit.batch(3);
  await Promise.all([batch.start(0,signal),batch.start(1,signal)]);
  await batch.wait(0).park();assert.equal(surrendered,0);
  now=10;batch.finish(1);assert.equal(surrendered,1);now=10010;assert.equal(executionTime(),10);
  await queue.acquire(signal); // Another legitimate running phase has the only slot.
  const join=batch.start(2,signal);
  const resume=batch.wait(0).resume(signal);
  assert.equal(reacquired,0);
  queue.release();await Promise.all([join,resume]);assert.equal(reacquired,1);now+=11;assert.equal(executionTime(),21);
  batch.finish(2);batch.finish(0);await batch.finishBatch(signal);assert.equal(surrendered,1);queue.release();
});

for (const scenario of ["available","busy","intent-updated","owner-revoked","reboot","reboot-steered","reboot-cold","reboot-cold-steered","ui-sandbox","ui-deleted","direct-owner","direct-revoked"] as const) test("actual expert/engine/Chromium: original provider/tool invocation: "+scenario,{
  skip:!process.env.VEGA_POOL_TEST_CHROME,timeout:45000,
},async t=>{
  const traceAt=Date.now();
  const trace=(label:string,detail:Record<string,unknown>={})=>{if(process.env.VEGA_NATIVE_DIAGNOSTIC==="1")console.info("NATIVE_TRACE "+JSON.stringify({scenario,ms:Date.now()-traceAt,label,...detail}));};
  trace("test.begin");
  const blocked=scenario!=="available", invalid=scenario==="intent-updated"||scenario==="owner-revoked";
  const prev=process.env.VEGA_RUNTIME_TAB_ADMISSION,prevLimit=process.env.VEGA_SERVER_PREVIEW_TAB_LIMIT,prevMode=process.env.VEGA_CLOUD_ISOLATION;
  process.env.VEGA_RUNTIME_TAB_ADMISSION="1";process.env.VEGA_SERVER_PREVIEW_TAB_LIMIT="2";process.env.VEGA_CLOUD_ISOLATION="0";
  t.after(()=>{for(const[k,v] of [["VEGA_RUNTIME_TAB_ADMISSION",prev],["VEGA_SERVER_PREVIEW_TAB_LIMIT",prevLimit],["VEGA_CLOUD_ISOLATION",prevMode]] as const)v===undefined?delete process.env[k]:process.env[k]=v;});
  trace("store.open.begin");
  const dir=await mkdtemp(join(tmpdir(),"vega-expert-native-")),db=await Store.open(join(dir,"db"));trace("store.open.end");
  t.after(async()=>{trace("fixture.cleanup.begin");try{await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:50});trace("fixture.cleanup.end");}catch(e){trace("fixture.cleanup.error",{kind:e instanceof Error?e.name:typeof e,code:(e as NodeJS.ErrnoException)?.code});throw e;}});
  trace("rootChrome.begin");const cdp=await chromium(t,join(dir,"cdp")),ctx=(await cdp("Target.createBrowserContext")).browserContextId;trace("rootChrome.ready");
  const coldMode=scenario.startsWith("reboot-cold");
  let bootCdp:Awaited<ReturnType<typeof chromium>>|undefined,bootWaits=0,bootLaunches=0;
  const rootPages=async()=>(await cdp("Target.getTargets")).targetInfos.filter((p:any)=>p.type==="page");
  const all=async()=>[...await rootPages(),...(bootCdp?(await bootCdp("Target.getTargets")).targetInfos.filter((p:any)=>p.type==="page"):[])];
  const other=blocked?(await cdp("Target.createTarget",{url:"about:blank"})).targetId:undefined;
  const privateTabs=async()=>coldMode?(bootCdp?(await bootCdp("Target.getTargets")).targetInfos.filter((p:any)=>p.type==="page"):[]):(await rootPages()).filter((p:any)=>p.browserContextId===ctx);
  const bridge=new ChromeBridge(true),chrome=new Chrome(db,bridge,"");let creates=0;
  const tags=new Map<string,string>();
  const tabList=async()=>(await privateTabs()).map((p:any)=>{
    if(!tags.has(p.targetId))tags.set(p.targetId,"C1-"+(tags.size+1));
    return {tag:tags.get(p.targetId)!,active:true,controllable:true,url:p.url};
  });
  bridge.request=async(op)=>{
    if(op==="open"){++creates;const made=(await (coldMode?bootCdp!:cdp)("Target.createTarget",{url:"about:blank",...(!coldMode&&{browserContextId:ctx})})).targetId;
      const tabs=await tabList();return {tabTag:tags.get(made),tabs};}
    if(op==="tabs")return {tabs:await tabList()};
    if(op==="host_capacity_inventory")return {tags:(await tabList()).map((r:any)=>r.tag)};
    if(op==="status")return {connected:true};
    throw Error("unexpected browser operation "+op);
  };
  t.mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:Date.now()}));
  trace("engine.create.begin");const engine=await Engine.create(db,new Catalog(db,new Subscriptions(db,"")),chrome);trace("engine.create.end");
  const watchClose=(eng:Engine,label:string)=>{
    if(eng.rawResponses){const raw=eng.rawResponses.close.bind(eng.rawResponses);eng.rawResponses.close=async()=>{trace(label+".rawClose.begin");try{await raw();}finally{trace(label+".rawClose.end");}};}
    const tabs=eng.taskTabs.close.bind(eng.taskTabs);eng.taskTabs.close=async()=>{trace(label+".taskTabsClose.begin");try{await tabs();}finally{trace(label+".taskTabsClose.end");}};
    const browsers=eng.browsers.close.bind(eng.browsers);eng.browsers.close=async()=>{trace(label+".browsersClose.begin");try{await browsers();}finally{trace(label+".browsersClose.end");}};
  };
  watchClose(engine,"first");
  engine.employee.closed=true;
  t.after(async()=>{trace("first.engineClose.begin",{active:engine.active.size,busy:engine.employee.busyTotal()});await engine.close();trace("first.engineClose.end");await db.close();trace("first.dbClose.end",{resources:diagnosticResources()});});
  await db.put("config",{model:"p/test",scenes:{lightweight:["p/test"],computer:["p/test"]},provider:{p:{api:"openai-completions",baseURL:"https://unused.invalid",models:{test:{modalities:{input:["text","image"]},limit:{context:128000,output:8192}}}}}});
  const auth=new Auth(db,"setup"),acct=await auth.setup({setupToken:"setup",username:"browser-owner",password:"test-only-123456"});
  const emp=await engine.employee.for((await engine.employee.create({name:"native test",cwd:dir},acct.principal.user.id)).id);
  const id=(await emp.execute("",{action:"add",kind:"todo",title:"open page",text:"native fixture"})).value.id;
  const master=await db.newSession({employeeId:emp.employeeId,taskId:id,ownerId:acct.principal.user.id,cwd:dir,asyncCoordinator:true,scene:"lightweight",phaseToolsFrozen:["browser_agent"]});
  await emp.updateTask(id,task=>{task.workSession=master.id;task.status="running"});
  const profile=engine.browserProfileKey(acct.principal.user.id),pool=engine.browsers.tabPool!;
  const configure=(eng:Engine,p:ServerTabPool,browser:Chrome)=>{
    p.attach("externally-registered-test-owner",{active:()=>true,inventory:async()=>(await rootPages()).filter((row:any)=>row.browserContextId!==ctx).map((row:any)=>row.targetId)});
    if(!coldMode){
      p.attach(profile,{active:()=>true,inventory:async()=>(await tabList()).map((row:any)=>row.tag)});
      t.mock.method(eng,"chromeFor",async()=>browser);t.mock.method(eng.browsers,"peek",()=>browser);return;
    }
    let ready=false;
    t.mock.method(eng.browsers,"peek",()=>ready?browser:undefined);
    t.mock.method(eng,"chromeFor",async(_session:Parameters<Engine["chromeFor"]>[0],signal?:AbortSignal,wait?:import("../server/core/server-tab-pool").TabWaitLifecycle,authorize?:()=>Promise<boolean>)=>{
      if(ready)return browser;
      ++bootWaits;let preparing=true;trace("profile.request",{bootWaits,hasWait:!!wait,aborted:!!signal?.aborted});
      if(wait){trace("profile.park.begin");await wait.park();trace("profile.park.end");}
      signal?.addEventListener("abort",()=>trace("profile.abort",{bootWaits}),{once:true});
      try{
        // Use the same durable startup broker as the actual EmployeeBrowsers
        // cold path. Native independent headless-shell process, not fake pages.
        trace("profile.start.begin");await p.startProfile(profile,{preparing:()=>preparing,active:()=>!!bootCdp,inventory:async()=>(await tabList()).map((r:any)=>r.tag)},
          signal!,authorize!,async fence=>{bootCdp=await fence(()=>{++bootLaunches;trace("profile.spawn");return chromium(t,join(dir,"worker-native"),{withoutWindow:true});});
            return (await tabList()).map((r:any)=>r.tag);});
        ready=true;trace("profile.start.end",{bootLaunches});return browser;
      }finally{preparing=false;p.changed(profile);trace("profile.finally",{aborted:!!signal?.aborted,bootWaits,bootLaunches});if(wait&&!signal?.aborted){trace("profile.resume.begin");await wait.resume(signal!);trace("profile.resume.end");}}
    });
  };
  configure(engine,pool,chrome);
  t.mock.method(engine.handoffs,"ensureBrowserState",async()=>{});
  const original="only-one-browser-tool",call={id:original,name:"browser_tabs",arguments:{action:"open",url:"https://example.test/observed",view:false}};
  if(scenario==="ui-sandbox"||scenario==="ui-deleted"||scenario==="direct-owner"||scenario==="direct-revoked"){
    const {Tools}=await import("../server/core/tools");
    const standalone=scenario.startsWith("direct-");
    const stage=standalone?await db.newSession({ownerId:acct.principal.user.id,scene:"computer",cwd:dir})
      :await db.phaseStage(master,"ui_polish_agent","computer","p/test",7,"visual","visual");
    stage.turnInProgress=true;await db.saveSession(stage);
    const snapshot="sb-0123456789abcdef",scopeKey="task:"+emp.employeeId+":"+id;
    if(!standalone)engine.uiSnapshots.register({
      id:snapshot,token:"fixture",sessionId:stage.id,scopeKey,name:"local fixture",sourceUrl:"about:blank",sourceTitle:"source",
      viewport:{width:1,height:1,dpr:1},dir:join(dir,"fixture-snapshot"),localUrl:"http://example.test/preview",serverPath:dir,
      stats:{stylesheets:0,crossOriginStylesheets:0,assetsInlined:0,assetsFailed:0,canvasesFrozen:0,scriptsStripped:0,totalBytes:0},
      warnings:[],createdAt:Date.now(),expiresAt:Date.now()+30000});
    const control=new AbortController();
    const command=standalone?call:{id:original,name:"ui_snapshot_sandbox",arguments:{op:"open",snapshotId:snapshot,matchViewport:false}};
    const m=await db.append(stage.id,{role:"assistant",calls:[command],toolScene:"computer"});
    const tools=await Tools.create(engine,stage,await engine.config(stage),control.signal,()=>{});
    tools.runtimeCallSeq=m.seq;
    let requests=0;
    const raw=bridge.request;
    bridge.request=async(op,args,signal,client,opts)=>{
      if(op==="open"){assert(opts?.managedTabAdmission===true,"all managed tool paths transmit a fenced physical request");++requests;}
      return raw(op,args,signal,client,opts);
    };
    const execution=(standalone
      ? (tools as any).chrome({operation:"browser_tabs",...command.arguments},command)
      : (tools as any).executeUiPolishTool(command.name,command.arguments,command));
    const rejected=scenario==="ui-deleted"||scenario==="direct-revoked"?assert.rejects(execution,/快照已删除|权限已变化/):undefined;
    try{
      const end=Date.now()+5000;for(;;){
        if((await db.get<any>(pool.storageKey,{requests:[]})).requests.some((r:any)=>r.state==="queued"))break;
        assert(Date.now()<end,"original non-browser-specialist tool did not queue");await new Promise(r=>setTimeout(r,10));
      }
      assert.equal(requests,0);assert.equal(creates,0);assert.equal((await all()).length,2);
      await db.put("independent-write",true);assert.equal(await db.get("independent-write",false),true);
      if(scenario==="ui-deleted")await engine.uiSnapshots.delete(snapshot,scopeKey);
      if(scenario==="direct-revoked"){await auth.add({username:"other-admin",password:"test-example-123456",role:"admin"});await auth.update(acct.principal.user.id,{disabled:true});}
      await cdp("Target.closeTarget",{targetId:other});pool.changed();
      if(rejected){await rejected;assert.equal(creates,0);assert.equal((await privateTabs()).length,0);}
      else {const result=await execution;assert.equal(requests,1);assert.equal(creates,1);assert.equal((await all()).length,2);
        assert.match(String(result.value.tabTag||result.value.sandboxTabTag||result.value.tab),/^C1-/);}
    }finally{control.abort();await execution.catch(()=>{});}
    return;
  }
  let turns=0;
  engine.providers.chat=async(_m,_s,rs)=>{++turns;
    if(turns===1)return{role:"assistant",calls:[call]};
    if(turns===2)return{role:"assistant",text:invalid?"[BLOCKED] 当前授权或用户要求已变化，未创建本次测试页。":"已创建本次测试页。"};
    if(turns===3){assert.match(String(rs.at(-1)?.text),/no_browser_evidence/);return{role:"assistant",text:"[BLOCKED] 仅确认已新建标签，未核验网页内容。"};}
    throw Error("unplanned extra model turn: "+JSON.stringify(rs.slice(-3)).slice(-2200));
  };
  let stage="",worked=false;const errors:string[]=[];
  const done=latch();
  const coord=new AsyncCoordinator(master,1,async(c,phase,sc,onStage,_concurrent,_restore,lease)=>{
    if(c.id==="other"){worked=true;return{outcome:{value:{status:"completed"}}};}
    try{
      const s=await db.phaseStage(master,"browser_agent","computer","p/test",phase.seq,phase.callId,"native");stage=s.id;onStage(s.id);trace("first.phaseRun.begin",{lease:!!lease});
      await engine.run(s.id,{role:"user",text:"仅打开一个新测试页，然后结束。"},undefined,sc.signal,false,
        {tabStageLease:lease?.bindStage(s)});
      return{outcome:{value:{status:"completed"}},stageId:s.id};
    }catch(e){errors.push(String(e));trace("first.phaseRun.error",{kind:e instanceof Error?e.name:typeof e,aborted:sc.signal.aborted});throw e;}finally{trace("first.phaseRun.done",{aborted:sc.signal.aborted});done.fire();}
  },()=>{},s=>s);
  t.after(()=>{trace("coordinator.cleanup");coord.close();});
  coord.seq=7;
  const delegate=(key:string)=>({id:key,name:"delegate",arguments:{task:"inspect "+key,scene:"computer",scope:key}});
  if(scenario.startsWith("reboot")){
    master.turnInProgress=true;await db.saveSession(master);
    await db.append(master.id,{role:"user",text:"只打开本次独立测试页。"});
    const first=delegate("first");
    coord.seq=(await db.append(master.id,{role:"assistant",calls:[first],toolScene:"lightweight"})).seq!;
    const dispatch=coord.accept(first);
    await db.append(master.id,{role:"tool",name:first.name,callId:first.id,phaseWork:dispatch.phaseWork,text:JSON.stringify(dispatch.value)});
  }else coord.accept(delegate("first"));
  coord.launch();
  const until=async(fn:()=>Promise<boolean>,note:string)=>{for(let i=0;i<240;i++){if(await fn())return;await new Promise(r=>setTimeout(r,10));}
    assert.fail(note+"; errors="+errors+" turns="+turns+" stage="+stage+" last="+JSON.stringify(stage&&await db.lastMessage(stage)));};
  if(blocked){
  trace("initial.wait.begin");await until(async()=>(await db.get<any>(pool.storageKey,{requests:[]})).requests.filter((r:any)=>r.state==="queued").length>=(coldMode?2:1),"the exact original tool should be waiting");
  trace("initial.wait.end",{bootWaits,bootLaunches,turns,creates});if(coldMode){assert.equal(bootWaits,1);assert.equal(bootLaunches,0);assert(!bootCdp);}
  assert.equal(turns,1);assert.equal(creates,0);assert.equal((await all()).length,2);
  assert.equal((await db.messages(stage)).filter(m=>m.role==="tool"&&m.callId===original).length,0);
  if(scenario.startsWith("reboot")){
    const {queuedOriginalTab}=await import("../server/core/tab-continuation");
    // Atomic disk image of an actual suspended engine, keeping the OS browser
    // and both physical targets alive. Neither an in-memory waiter nor an
    // ambiguous sent request is transferred to the fresh Store/Engine.
    const snapshot=join(dir,"restart.db");
    trace("snapshot.begin");await db.db.exec("VACUUM INTO '"+snapshot.replaceAll("'","''")+"'");trace("snapshot.end");
    trace("coordinator.close.begin");coord.close();trace("coordinator.close.return");await done.wait;trace("coordinator.done");
    trace("cold.store.begin");const cold=await Store.open(snapshot),newChrome=new Chrome(cold,bridge,"");trace("cold.store.end");
    const nextEngine=await Engine.create(cold,new Catalog(cold,new Subscriptions(cold,"")),newChrome);trace("cold.engine.created");watchClose(nextEngine,"cold");
    nextEngine.employee.closed=true;t.after(async()=>{trace("cold.engineClose.begin",{active:nextEngine.active.size,busy:nextEngine.employee.busyTotal()});await nextEngine.close();trace("cold.engineClose.end");await cold.close();trace("cold.dbClose.end",{resources:diagnosticResources()});});
    const cp=nextEngine.browsers.tabPool!;
    configure(nextEngine,cp,newChrome);
    t.mock.method(nextEngine.handoffs,"ensureBrowserState",async()=>{});
    const originalWorker=await cold.session(stage),originalTab=await queuedOriginalTab(cold,cp,originalWorker,profile);trace("cold.original.discovered",{found:!!originalTab});
    assert(originalTab,"an exact persisted approved browser call must be discoverable after the server disappears");
    const wrong={...originalTab.identity,scope:originalTab.identity.scope+"other"};
    assert(!await cp.knownUnsent(wrong));
    const none={...originalTab.identity,signature:"different"};
    await assert.rejects(cp.open({...none,signal:new AbortController().signal,authorize:async()=>true,resumeOnly:true},async()=>assert.fail("wrong request was sent")));
    assert(await cp.knownUnsent(originalTab.identity),"a signature mismatch may not cancel the rightful waiter");
    // Counterfactual snapshots: these states are NOT a pending unsent grant.
    // Neither discovery nor resume-only may turn any of them into a physical send.
    const originalLedger=await cold.get<any>(cp.storageKey,{requests:[]});
    for(const state of ["sending","live","closed","cancelled","expired","missing"]){
      const changed=structuredClone(originalLedger),r=changed.requests.find((v:any)=>v.state==="queued"&&v.signature===originalTab.identity.signature);assert(r);
      if(state==="missing")changed.requests=changed.requests.filter((v:any)=>v!==r);
      else if(state==="expired")r.at=Date.now()-2*86400000;
      else r.state=state;
      await cold.put(cp.storageKey,changed);assert(!await cp.knownUnsent(originalTab.identity),state);
      await assert.rejects(cp.open({...originalTab.identity,signal:new AbortController().signal,authorize:async()=>true,resumeOnly:true},
        async()=>assert.fail("unexpected recovery of "+state)));
    }
    await cold.put(cp.storageKey,originalLedger);trace("cold.counterfactuals.end");
    const worker=await nextEngine.employee.for(emp.employeeId);
    await worker.updateTask(id,t=>{t.supplementPending=true;},{schedule:false});
    assert(!await queuedOriginalTab(cold,cp,originalWorker,profile));
    await worker.updateTask(id,t=>{t.supplementPending=false;},{schedule:false});
    assert(await queuedOriginalTab(cold,cp,originalWorker,profile));
    let main=0,expert=0;
    nextEngine.providers.chat=async(_m,_s,rs,_t,_sig,_cb,thread)=>{
      if(thread===stage){
        ++expert;
        const op=rs.find(r=>r.role==="tool"&&r.callId===original);
        assert(op&&!op.error,"first resumed provider call must already see the real original receipt");
        return {role:"assistant",text:"[BLOCKED] 已打开测试页；没有核对站点内容。"};
      }
      assert.equal(thread,master.id);++main;
      nextEngine.employee.beginDrain();nextEngine.cancel(master.id,"fixture reached parent after original phase");
      throw Error("fixture stopped after original work receipt");
    };
    // Start the actual service scheduler: it has to rediscover the orphan,
    // move it back to running, and feed its ordinary recovery prompt to Engine.
    trace("cold.scheduler.start.begin");await nextEngine.employee.start();trace("cold.scheduler.start.end");
    const sample=()=>({active:nextEngine.active.size,stageActive:nextEngine.active.has(stage),busy:nextEngine.employee.busyTotal(),occupied:nextEngine.employee.occupiedTotal(),main,expert,bootWaits,bootLaunches,creates,stageAborted:nextEngine.active.get(stage)?.control.signal.aborted,stageSteers:nextEngine.active.get(stage)?.steer.length,wake:!!nextEngine.active.get(stage)?.wakeBackground});
    const sampler=setInterval(()=>trace("cold.tick",sample()),5000);sampler.unref();t.after(()=>clearInterval(sampler));
    try{
      const limit=Date.now()+12000;
      while(!(nextEngine.active.has(stage)&&(coldMode?bootWaits===2:!await cp.knownUnsent(originalTab.identity)))){
        if(main+expert || Date.now()>limit){
          const latest=await worker.findTask(id);
          assert.fail("fresh Employee scheduler did not recover original child: "+JSON.stringify([main,expert,latest?.status,latest?.result,
            latest?.recovery?.reason,Array.from(nextEngine.active.keys()),(await cold.messages(master.id)).slice(-3).map(m=>[m.role,m.error,m.text?.slice(0,300)])]));
        }
        await new Promise(r=>setTimeout(r,12));
      }
      trace("cold.original.waiting",sample());assert.equal(main+expert,0,"no model is needed to rediscover or poll the original operation");
      assert.equal(creates,0);assert.equal((await all()).length,2);
      if(coldMode){assert.equal(bootLaunches,0);assert(await cp.knownUnsent(originalTab.identity));}
      trace("cold.steer.before",sample());if(scenario.endsWith("-steered"))nextEngine.steer(stage,{role:"user",text:"不要打开刚才那一页"});trace("cold.steer.after",sample());
      trace("cold.releasePressure.begin");await cdp("Target.closeTarget",{targetId:other});cp.changed();trace("cold.releasePressure.end",sample());
      trace("cold.waitIdle.begin");const idle=await nextEngine.employee.waitIdle(15000);trace("cold.waitIdle.end",{...sample(),idle});assert(idle);
      if(scenario.endsWith("-steered")){
        assert.equal(creates,0,"do not send the restored operation under a superseded instruction");
        if(coldMode)assert.equal(bootLaunches,0,"do not start browser for stale original");
        assert.equal(expert,0,"a rejected original must not spawn an unowned worker turn");
        assert((await cold.messages(stage)).some(r=>r.runtime==="steer"&&r.text?.includes("不要打开刚才那一页")));
        const outcomes=(await cold.messages(stage)).filter(r=>r.role==="tool"&&r.callId===original);
        assert.equal(outcomes.length,1);assert(outcomes[0].error);assert.equal((await privateTabs()).length,0);trace("cold.steered.assertions.end",sample());
        return;
      }
      assert.equal(main,1);assert.equal(expert,1);assert.equal(creates,1);
      if(coldMode)assert.equal(bootLaunches,1);
      const rows=await cold.messages(stage),real=rows.filter(r=>r.role==="tool"&&r.callId===original);
      assert.equal(real.length,1);assert(!real[0].error,real[0].text);assert.match(real[0].text||"",/C1-/);
      assert.equal(rows.filter(r=>r.role==="assistant"&&r.calls?.some(c=>c.id===original)).length,1);
      assert.equal((await cold.session(stage)).phaseRuns?.length,originalWorker.phaseRuns?.length);
      assert.equal((await cold.sessionsByStageSource(master.id)).length,1);
      assert.equal((await privateTabs()).length,1);
      const returns=(await cold.messages(master.id)).filter(r=>r.role==="user"&&r.phaseWork?.stage===stage);
      assert.equal(returns.length,1);
    }finally{trace("cold.finally.begin",sample());nextEngine.employee.beginDrain();nextEngine.cancel(master.id);const drained=await nextEngine.employee.waitIdle(3000);trace("cold.finally.end",{...sample(),drained});clearInterval(sampler);}
    return;
  }
  coord.seq=8;coord.accept(delegate("other"));coord.launch();await until(async()=>worked,"unrelated work could not acquire the yielded stage");
  if(scenario==="owner-revoked"){await auth.add({username:"recovery-admin",password:"example-only-123456",role:"admin"});await auth.update(acct.principal.user.id,{disabled:true});}
  if(scenario==="intent-updated")await emp.updateTask(id,t=>{t.supplementPending=true;t.lastSupplement="不要再打开新标签"});
  await cdp("Target.closeTarget",{targetId:other});pool.changed();
  }
  await done.wait;
  const rows=await db.messages(stage);assert.deepEqual(errors,[]);assert.equal(turns,invalid?2:3);
  assert.equal(rows.filter(m=>m.role==="assistant"&&m.calls?.some(c=>c.id===original)).length,1);
  const out=rows.filter(m=>m.role==="tool"&&m.callId===original);assert.equal(out.length,1);
  if(invalid){
    assert(out[0].error,String(out[0].text));assert.equal(creates,0);assert.equal((await privateTabs()).length,0);
    assert.equal((await db.get<any>(pool.storageKey,{requests:[]})).requests.filter((r:any)=>r.state==="cancelled").length,1);
    return;
  }
  assert(!out[0].error,String(out[0].text));
  assert.equal(creates,1);assert.equal((await privateTabs()).length,1);assert.equal((await all()).length,2);
});

test("the parent can surrender only if it is waiting AND every live child is parked, then reclaims before a child runs or a steered parent returns",async t=>{
  const old=process.env.VEGA_RUNTIME_TAB_ADMISSION;process.env.VEGA_RUNTIME_TAB_ADMISSION="1";
  t.after(()=>{if(old===undefined)delete process.env.VEGA_RUNTIME_TAB_ADMISSION;else process.env.VEGA_RUNTIME_TAB_ADMISSION=old});
  const db=await Store.open(":memory:");t.after(()=>db.close());
  const s=await db.newSession({title:"parent",cwd:process.cwd(),taskId:"only",phaseToolsFrozen:["browser_agent"],asyncCoordinator:true});
  const begun=latch(),ended=latch(),raw=latch(),started=latch(),resume=latch(),ctrl=new AbortController();let lends=0,takes=0,pass=false;
  const coord=new AsyncCoordinator(s,2,async(call,_p,control)=>{
    const batch=TabStageLease.active()!.batch(1);await batch.start(0,control.signal);
    if(call.id==="a"){
      await batch.wait(0).park();begun.fire();await raw.wait;
      await batch.wait(0).resume(control.signal);pass=true;
    }else{started.fire();await ended.wait;}
    batch.finish(0);await batch.finishBatch(control.signal);
    return{outcome:{value:{status:"completed"}}};
  },()=>{},x=>x,undefined,()=>2,undefined,undefined,{park:()=>{lends++;return true},resume:async()=>{takes++;await resume.wait}});
  t.after(()=>coord.close());
  const call=(id:string)=>({name:"delegate",id,arguments:{scene:"computer",task:"original "+id,scope:id}});
  coord.accept(call("a"));coord.accept(call("b"));coord.launch();await Promise.all([begun.wait,started.wait]);
  const st={steer:[] as any[]};const wait=coord.wait(st,ctrl.signal);assert.equal(lends,0);
  ended.fire();await wait;assert.equal(lends,0,"a completed sibling wakes the parent rather than lending it away");
  await coord.flush(db,()=>{});
  const nextWait=coord.wait(st,ctrl.signal);assert.equal(lends,1);raw.fire();
  await waitFor(()=>takes===1);assert.equal(pass,false);resume.fire();await nextWait;
  assert.equal(pass,true);assert.equal(lends,1);assert.equal(takes,1);
});

test("restart recovery binds the exact original parent delegation and preserves its continue-working flag",async()=>{
  const {recoveryDelegate}=await import("../server/core/tab-continuation");
  const w={id:"w1",scope:"read",phase:{name:"browser_agent",seq:2,callId:"orig"},readOnly:true,coverage:false} as const;
  const c={id:"orig",name:"delegate",arguments:{scene:"computer",scope:"read",task:"Inspect the page",continueWork:true}};
  const row={role:"assistant",seq:2,calls:[c]};
  assert.equal(recoveryDelegate(w,row)?.more,true);
  assert.equal(recoveryDelegate(w,{...row,calls:[{...c,arguments:{...c.arguments,continueWork:false}}]})?.more,false);
  for(const changed of [{coverage:true},{sharedChecks:true as const},{questionId:"answer"},{stage:"superseded"},{target:"client"},{scope:"unrelated"}])
    assert.equal(recoveryDelegate({...w,...changed},row),undefined);
  for(const changed of [{role:"user"},{seq:3},{calls:[c,c]},{calls:[{...c,id:"other"}]},
    {calls:[{...c,arguments:{...c.arguments,contextRefs:["recheck private refs"]}}]},
    {calls:[{...c,arguments:{...c.arguments,_after:["an earlier tool"]}}]}])
    assert.equal(recoveryDelegate(w,{...row,...changed}),undefined);
});

test("once managed bridge enforcement is enabled no direct open may bypass host admission",async()=>{
  const bridge=new ChromeBridge(true);bridge.requireTabAdmission=true;
  for(const op of ["open","new_tab"]){
    await assert.rejects(bridge.request(op,{},undefined,"fixture"),/容量调度/);
    assert.equal(bridge.pending.size,0);
  }
  const abort=new AbortController();abort.abort(Error("fixture cancelled"));
  await assert.rejects(bridge.request("open",{},abort.signal,"fixture",{managedTabAdmission:true}),/fixture cancelled/);
  assert.equal(bridge.pending.size,0);
});

// Compose the two previously separate native-stage and scheduler-seat tests:
// the genuine Employee scheduler claims two independent owners' tasks, with
// one actual runnable seat and two actual native browser profile slots.
// The provider and extension transport in this fixture are scripted, but
// task dispatch, persisted call/receipt, native target opens/closes, page
// bytes, pool, authorization, host evidence and task cleanup are the real paths.
import {createServer} from "node:http";
import {mkdir,writeFile} from "node:fs/promises";
import {workerOwner} from "./worker-fixture";
import {readDeliveryVersion,readHostProofSummary,deliveryProofSlice} from "../server/core/delivery-versions";

for(const scenario of ["release","stop","both"] as const)test("actual Employee/Engine across isolated owners with one runnable task seat and full native tab pool: "+scenario,{
  skip:!process.env.VEGA_POOL_TEST_CHROME,timeout:60000,
},async t=>{
  const envKeys=["VEGA_RUNTIME_TAB_ADMISSION","VEGA_SERVER_PREVIEW_TAB_LIMIT","VEGA_CLOUD_ISOLATION"] as const;
  const prior=envKeys.map(k=>[k,process.env[k]] as const);
  process.env.VEGA_RUNTIME_TAB_ADMISSION="1";process.env.VEGA_SERVER_PREVIEW_TAB_LIMIT="2";process.env.VEGA_CLOUD_ISOLATION="0";
  t.after(()=>{for(const [k,v] of prior)v===undefined?delete process.env[k]:process.env[k]=v});
  const dir=await mkdtemp(join(tmpdir(),"vega-real-scheduler-tabs-")),db=await Store.open(join(dir,"db"));
  const ownerA="owner-a",ownerB="owner-b",markerA="A visible fixture text",markerB="B file fixture text",browserMarkerB="B browser fixture text";
  const server=createServer((req,res)=>{res.setHeader("content-type","text/html; charset=utf-8");res.end(
    req.url==="/a"?"<!doctype html><title>A fixture</title><main>"+markerA+"</main>":"<!doctype html><title>B fixture</title><main>"+browserMarkerB+"</main>");});
  let cleaned=false,cleanupEngine:Engine|undefined,unblock=()=>{},sessionIds=()=>[] as string[];
  const cleanup=async()=>{
    if(cleaned)return;
    cleaned=true;unblock();
    try{
      if(cleanupEngine){
        cleanupEngine.employee.beginDrain();
        for(const id of sessionIds())if(id)cleanupEngine.cancel(id);
        await cleanupEngine.employee.waitIdle(3000);
        await cleanupEngine.close();
      }
    }finally{
      try{await db.close();}finally{
        if(server.listening)await new Promise<void>(ok=>server.close(()=>ok()));
        await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:50});
      }
    }
  };
  t.after(cleanup);
  await new Promise<void>(ok=>server.listen(0,"127.0.0.1",ok));
  const origin="http://127.0.0.1:"+(server.address() as {port:number}).port;
  const urlA=origin+"/a",urlB=origin+"/b";
  // Two separate actual native processes, not a fabricated page count.
  const aCdp=await chromium(t,join(dir,"native-a"),{withoutWindow:true}),bCdp=await chromium(t,join(dir,"native-b"));
  const pages=async(cdp:typeof aCdp)=>(await cdp("Target.getTargets")).targetInfos.filter((r:any)=>r.type==="page");
  assert.equal((await pages(aCdp)).length,0);
  const firstB=(await pages(bCdp))[0]?.targetId;
  assert(firstB);
  const secondB=(await bCdp("Target.createTarget",{url:urlB})).targetId;
  assert.equal((await pages(bCdp)).length,2);
  const rootBridge=new ChromeBridge(true),rootChrome=new Chrome(db,rootBridge,"");
  t.mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:Date.now()}));
  await db.put("config",{model:"p/test",scheduler:{globalSlots:1,perEmployeeSlots:1},scenes:{lightweight:["p/test"],computer:["p/test"]},
    provider:{p:{api:"openai-completions",baseURL:"https://unused.invalid",models:{test:{modalities:{input:["text","image"]},limit:{context:128000,output:8192}}}}}});
  const engine=cleanupEngine=await Engine.create(db,new Catalog(db,new Subscriptions(db,"")),rootChrome);
  engine.employee.closed=true;
  // No real provider, and no live account or external URL is consulted.
  await workerOwner(db,ownerA);await workerOwner(db,ownerB);
  const cwdA=join(dir,"work-a"),cwdB=join(dir,"work-b");
  await mkdir(cwdA);await mkdir(cwdB);const localFile=join(cwdB,"record.txt");await writeFile(localFile,markerB);
  const empA=await engine.employee.for((await engine.employee.create({name:"A fixture",cwd:cwdA},ownerA)).id);
  const empB=await engine.employee.for((await engine.employee.create({name:"B fixture",cwd:cwdB},ownerB)).id);
  await empA.chat(ownerA);await empB.chat(ownerB);
  const pool=engine.browsers.tabPool!;assert(pool);
  const profileA=engine.browserProfileKey(ownerA),profileB=engine.browserProfileKey(ownerB);
  let aOpens=0,aCloses=0,bOpens=0,bCloses=0;
  const physical=new Map<string,string>();
  const makeBrowser=(name:string,profile:string,cdp:typeof aCdp)=>{
    const bridge=new ChromeBridge(true),browser=new Chrome(db,bridge,"");
    const tags=new Map<string,string>();
    const tabs=async():Promise<{tag:string;active:boolean;controllable:boolean;url:string;title:string}[]> =>(await pages(cdp)).map((r:any)=>{
      if(!tags.has(r.targetId))tags.set(r.targetId,name+"-"+(tags.size+1));
      const tag=tags.get(r.targetId)!;physical.set(tag,r.targetId);
      return {tag,active:true,controllable:true,url:r.url,title:r.title};
    });
    pool.attach(profile,{active:()=>true,inventory:async()=>(await tabs()).map(r=>r.tag)});
    const status=bridge.status.bind(bridge);t.mock.method(bridge,"status",()=>({...status(),connected:true}));
    const observed=async(targetId:string)=>{
      const {sessionId}=await cdp("Target.attachToTarget",{targetId,flatten:true});
      try{
        for(let n=0;n<150;n++){
          const r=await cdp("Runtime.evaluate",{expression:"({url:location.href,title:document.title,text:document.body?.innerText||'',ready:document.readyState})",returnByValue:true},sessionId);
          const result=r.result?.value;
          if(result?.ready==="complete"&&result.url===(name==="A"?urlA:urlB)&&result.text===(name==="A"?markerA:browserMarkerB))return {...result,viewport:[800,600],items:[]};
          await next();
        }
        assert.fail("native fixture page was not observed");
      }finally{await cdp("Target.detachFromTarget",{sessionId}).catch(()=>{});}
    };
    bridge.request=async(op,args:any,_sig,_client,opts)=>{
      if(op==="status")return {connected:true};
      if(op==="tabs")return {tabs:await tabs()};
      if(op==="host_capacity_inventory")return {tags:(await tabs()).map(r=>r.tag)};
      if(op==="open"){
        assert.equal(opts?.managedTabAdmission,true,"physical send must carry host admission");
        assert(profile===profileA||scenario==="both"&&profile===profileB,"non-browser task must never send a physical create");
        if(name==="A")aOpens++;else bOpens++;
        const {targetId}=await cdp("Target.createTarget",{url:args.url});
        const view=args.viewOpts?await observed(targetId):undefined;
        const list=await tabs();
        assert((await pages(aCdp)).length+(await pages(bCdp)).length<=2,"cannot exceed real pool capacity");
        return {tabTag:tags.get(targetId),tabs:list,...(view&&{view})};
      }
      if(op==="close_tab"){
        const target=physical.get(String(args?.tabTag));
        assert(target&&tags.get(target)===args.tabTag,"cross-profile close refused by fixture transport");
        if(name==="A")aCloses++;else bCloses++;
        await cdp("Target.closeTarget",{targetId:target});pool.changed(profile);return {tabs:await tabs()};
      }
      throw Error("unexpected browser operation "+op);
    };
    return {browser,tabs};
  };
  const aBrowser=makeBrowser("A",profileA,aCdp),bBrowser=makeBrowser("B",profileB,bCdp);
  const browsers=new Map([[profileA,aBrowser.browser],[profileB,bBrowser.browser]]);
  t.mock.method(engine.browsers,"peek",(key:string)=>browsers.get(key));
  t.mock.method(engine.browsers,"get",async (key:string)=>{const found=browsers.get(key);assert(found,"unknown private profile");return found;});
  // Both test profiles are already physically started and have no handoff to restore.
  const add=async(emp:typeof empA,owner:string,text:string,cwd:string)=>
    (await emp.execute("",{action:"add",kind:"todo",text,cwd,workKind:"general"},undefined,undefined,[],undefined,{origin:"ui",actorId:owner,auditSource:"ui_control"})).value.id as string;
  const taskA=await add(empA,ownerA,"请使用云端浏览器读取这个本地测试页的当前可见文字："+urlA,cwdA);
  let taskB="",aRoot="",aStage="",bRoot="",bStage="";
  const counts={aMain:0,aExpert:0,bMain:0,bExpert:0};
  const bInFinal=latch(),finishB=latch();
  unblock=()=>finishB.fire();sessionIds=()=>[aStage,aRoot,bStage,bRoot];
  const original="original-native-open";
  const call=(id:string,name:string,args:Record<string,unknown>)=>({id,name,arguments:args});
  const providerFailures:string[]=[];
  engine.providers.chat=async(model,_sys,rows,_defs,_signal,_emit,thread,_key,_defer,_scope,scene)=>{
    try{
      const s=await db.session(thread!);
      assert(!/audit:|delivery-(?:review|preview)/.test(scene||""));
      if(s.taskId===taskA&&s.phaseRole==="browser_agent"){
        aStage=s.id;
        assert.equal(s.ownerId,ownerA);assert.equal(s.stageSource,aRoot);
        const n=++counts.aExpert;
        if(n===1)return {role:"assistant",model:model.selection,calls:[call(original,"browser_tabs",{action:"open",url:urlA,view:true})]};
        assert.equal(n,2,"original browser call never generates a retry-round");
        const result=rows.find(r=>r.role==="tool"&&r.callId===original);
        assert(result&&!result.error&&result.text?.includes(markerA),result?.text);
        assert(!rows.some(r=>r.text?.includes(markerB)||r.text?.includes(browserMarkerB)));
        return {role:"assistant",model:model.selection,text:"已读取本次页面的实际可见文字："+markerA+"。"};
      }
      if(s.taskId===taskA&&!s.phaseRole){
        aRoot=s.id;assert.equal(s.ownerId,ownerA);
        const n=++counts.aMain;
        if(n===1)return {role:"assistant",model:model.selection,calls:[call("delegate-original","delegate",{scene:"computer",task:"用云端浏览器读取指定测试页的可见文字："+urlA,scope:"a-page",target:"cloud"})]};
        assert.equal(n,2,"parking must not make a parent poll the model");
        const result=(await db.messages(aStage)).find(r=>r.role==="tool"&&r.callId===original);
        assert(result&&!result.error&&result.text?.includes(markerA));
        const ref=aStage+"#"+result.seq;
        assert(rows.some(r=>r.phaseWork?.stage===aStage&&r.text?.includes(markerA)),"parent receives the actual stage result");
        return {role:"assistant",model:model.selection,calls:[call("done-A","task_complete",{summary:"本次页面显示 "+markerA+"。",evidence:"读取本次浏览器原始记录。",deliverableRefs:[],coverage:[{id:"page-visible",claim:"本次页面显示 "+markerA+"。",ref,evidence:markerA}]})]};
      }
      if(scenario==="both"&&s.taskId===taskB&&s.phaseRole==="browser_agent"){
        bStage=s.id;
        assert.equal(s.ownerId,ownerB);assert.equal(s.stageSource,bRoot);
        const n=++counts.bExpert;
        // Deliberately reuse the same provider call ID in both owners' independent sessions.
        if(n===1)return {role:"assistant",model:model.selection,calls:[call(original,"browser_tabs",{action:"open",url:urlB,view:true})]};
        assert.equal(n,2);
        const result=rows.find(r=>r.role==="tool"&&r.callId===original);
        assert(result&&!result.error&&result.text?.includes(browserMarkerB),result?.text);
        assert(!rows.some(r=>r.text?.includes(markerA)||r.text?.includes(urlA)));
        return {role:"assistant",model:model.selection,text:"已读取独立浏览器页面的文字："+browserMarkerB+"。"};
      }
      if(s.taskId===taskB&&!s.phaseRole){
        bRoot=s.id;assert.equal(s.ownerId,ownerB);
        const n=++counts.bMain;
        assert(!rows.some(r=>r.text?.includes(markerA)||r.text?.includes(urlA)),"independent owner must not inherit A's context");
        if(scenario==="both"){
          if(n===1)return {role:"assistant",model:model.selection,calls:[call("delegate-original","delegate",{scene:"computer",task:"打开指定测试页面并读取文字："+urlB,scope:"b-page",target:"cloud"})]};
          assert.equal(n,2);
          const r=(await db.messages(bStage)).find(row=>row.role==="tool"&&row.callId===original);
          assert(r&&!r.error&&r.text?.includes(browserMarkerB));
          assert(rows.some(row=>row.phaseWork?.stage===bStage&&row.text?.includes(browserMarkerB)));
          return {role:"assistant",model:model.selection,calls:[call("done-B","task_complete",{summary:"独立页面显示 "+browserMarkerB+"。",evidence:"依据本次浏览器原始记录。",deliverableRefs:[],coverage:[{id:"page-visible",claim:"独立页面显示 "+browserMarkerB+"。",ref:bStage+"#"+r.seq,evidence:browserMarkerB}]})]};
        }
        if(n===1)return {role:"assistant",model:model.selection,calls:[call("read-B","read",{path:localFile})]};
        assert.equal(n,2);
        const r=rows.find(r=>r.role==="tool"&&r.callId==="read-B");
        assert(r&&!r.error&&r.text?.includes(markerB));
        bInFinal.fire();await finishB.wait;
        return {role:"assistant",model:model.selection,calls:[call("done-B","task_complete",{summary:"独立文件记录 "+markerB+"。",evidence:"依据 main#"+r.seq+" 当前文件回执。",deliverableRefs:[]})]};
      }
      throw Error("unexpected provider context "+JSON.stringify([s.taskId,s.phaseRole,scene]));
    }catch(e){providerFailures.push(String(e));throw e;}
  };
  const until=async(p:()=>Promise<boolean>,description:string)=>{
    const limit=Date.now()+10000;
    while(Date.now()<limit){if(await p())return;await next();}
    const a=await empA.findTask(taskA),b=taskB&&await empB.findTask(taskB);
    assert.fail(description+"; "+JSON.stringify({counts,providerFailures,a:[a?.status,a?.result,a?.waiting],b:b&&[b.status,b.result,b.waiting],
      busyA:empA.busy.get(taskA)?.session,tabParked:!!empA.busy.get(taskA)?.tabParked,occupied:engine.employee.occupiedTotal()}));
  };
  try{
    await engine.employee.start();
    await until(async()=>!!aStage&&(await db.get<any>(pool.storageKey,{requests:[]})).requests.some((r:any)=>r.state==="queued")&&!!empA.busy.get(taskA)?.tabParked,
      "actual task and stage must lend their runnable seat while the physical create is still unsent");
    assert.equal(engine.employee.occupiedTotal(),0);assert.equal(engine.employee.busyTotal(),1);
    assert.deepEqual(counts,{aMain:1,aExpert:1,bMain:0,bExpert:0});assert.equal(aOpens,0);assert.equal((await pages(aCdp)).length,0);assert.equal((await pages(bCdp)).length,2);
    assert.equal((await db.messages(aStage)).filter(r=>r.role==="tool"&&r.callId===original).length,0,"waiting is not a tool or evidence receipt");
    assert.equal((await empA.findTask(taskA))?.hostAcceptance,undefined);
    const originalRoot=aRoot,originalStage=aStage,originalEntry=empA.busy.get(taskA);
    taskB=await add(empB,ownerB,scenario==="both"?"请使用云端浏览器读取本地测试页的当前可见文字："+urlB:"读取这份本地记录并说明内容："+localFile,cwdB);
    if(scenario==="both"){
      await until(async()=>!!bStage&&!!empB.busy.get(taskB)?.tabParked&&
        (await db.get<any>(pool.storageKey,{requests:[]})).requests.filter((r:any)=>r.state==="queued").length===2,
        "both isolated owners must keep their own unsent original call and both lend their browser-blocked task seats");
      assert.equal(engine.employee.occupiedTotal(),0);assert.equal(engine.employee.busyTotal(),2);
      assert.deepEqual(counts,{aMain:1,aExpert:1,bMain:1,bExpert:1});
      assert.equal(aOpens+bOpens,0);
      for(const stage of [originalStage,bStage])assert(!(await db.messages(stage)).some(r=>r.role==="tool"&&r.callId===original));
      assert.equal((await empB.findTask(taskB))?.hostAcceptance,undefined);
      await bCdp("Target.closeTarget",{targetId:secondB});pool.changed(profileB);
      await until(async()=>(await empA.findTask(taskA))?.status==="done"&&(await empB.findTask(taskB))?.status==="done",
        "both original owners' browser work must resume and finish without re-dispatch");
      assert.deepEqual(counts,{aMain:2,aExpert:2,bMain:2,bExpert:2});
      assert.equal(aOpens,1);assert.equal(bOpens,1);
      for(const [emp,id,root,stage,marker,owner,outsider] of [
        [empA,taskA,originalRoot,originalStage,markerA,ownerA,ownerB],
        [empB,taskB,bRoot,bStage,browserMarkerB,ownerB,ownerA],
      ] as const){
        const rows=await db.messages(stage),receipt=rows.filter(r=>r.role==="tool"&&r.callId===original);
        assert.equal(receipt.length,1);assert(!receipt[0]!.error&&receipt[0]!.text?.includes(marker));
        assert.equal(rows.filter(r=>r.role==="assistant"&&r.calls?.some(c=>c.id===original)).length,1);
        assert.equal((await db.sessionsByStageSource(root)).length,1);
        assert.equal((await db.messages(root)).filter(r=>r.role==="user"&&r.phaseWork?.stage===stage).length,1);
        const task=(await emp.findTask(id))!,v=task.deliveryVersions!.at(-1)!;
        const proof=await readHostProofSummary(db,emp.employeeId,task,v.id,owner);
        assert(proof);const sources=proof.sources.filter(s=>s.session===stage&&s.seq===receipt[0]!.seq);
        assert.equal(sources.length,1);
        const detail=await readDeliveryVersion(db,emp.employeeId,task,v.id);
        assert(detail&&"text" in detail);
        const c=detail.hostReportCitations?.find(x=>x.proofRef===sources[0]!.proofRef);assert(c);
        const page=await deliveryProofSlice(db,emp.employeeId,task,v.id,c.proofRef,0,owner,async()=>true);
        assert(page&&"result" in page&&page.reportCitationExcerpts?.some(x=>x.claimId===c.claimId&&x.text===marker));
        assert.equal(await deliveryProofSlice(db,emp.employeeId,task,v.id,sources[0]!.proofRef,0,outsider,async()=>true),undefined);
      }
      await until(async()=>(await pages(aCdp)).length===0&&(await pages(bCdp)).length===1,"physical per-task tabs must be cleaned up");
      assert.equal(aCloses,1);assert.equal(bCloses,1);
      assert.equal((await pages(bCdp))[0]?.targetId,firstB);
      assert(await engine.employee.waitIdle(5000));assert.equal(engine.employee.occupiedTotal(),0);
      assert.deepEqual(providerFailures,[]);
      return;
    }
    await until(async()=>counts.bMain===2&&!!bRoot,"independent owner must be scheduled while A is parked");
    await bInFinal.wait;
    assert.equal(engine.employee.occupiedTotal(),1);assert.equal(engine.employee.busyTotal(),2);
    assert.equal(empA.busy.get(taskA),originalEntry);
    if(scenario==="stop"){
      await empA.control({action:"stop",id:taskA},undefined,true,undefined,{source:"ui_control",actorId:ownerA,actorName:"A fixture"});
      await until(async()=>!empA.busy.has(taskA)&&(await empA.findTask(taskA))?.status==="stopped","stop must revoke the parked task");
    }
    await bCdp("Target.closeTarget",{targetId:secondB});pool.changed(profileB);
    await until(async()=>(await pages(bCdp)).length===1,"a real physical close must be confirmed");
    // Wait for the actual reacquisition request, not a lucky fixed delay:
    // physical space exists now, but B still owns the sole runnable seat.
    if(scenario==="release")
      await until(async()=>((empA as any).tabResumeQueue as Map<symbol,unknown>).size===1,
        "A must have actually requested its original runnable seat again");
    else
      await until(async()=>!(await db.get<any>(pool.storageKey,{requests:[]})).requests.some((r:any)=>r.state==="queued"||r.state==="sending"),
        "cancelled unsent call must not remain runnable after physical release");
    assert.equal(engine.employee.occupiedTotal(),1);
    assert.equal(aOpens,0);assert.deepEqual(counts,{aMain:1,aExpert:1,bMain:2,bExpert:0});
    finishB.fire();
    await until(async()=>(await empB.findTask(taskB))?.status==="done","B's actual file result must be delivered");
    if(scenario==="release"){
      await until(async()=>(await empA.findTask(taskA))?.status==="done","the same original A task must reacquire and finish");
      assert.equal(aOpens,1);assert.deepEqual(counts,{aMain:2,aExpert:2,bMain:2,bExpert:0});
      const stageRows=await db.messages(originalStage);
      const receipts=stageRows.filter(r=>r.role==="tool"&&r.callId===original);
      assert.equal(receipts.length,1);assert(!receipts[0]!.error);assert(receipts[0]!.text?.includes(markerA));
      assert.equal(stageRows.filter(r=>r.role==="assistant"&&r.calls?.some(c=>c.id===original)).length,1);
      assert.equal((await db.sessionsByStageSource(originalRoot)).length,1);
      assert.equal((await db.messages(originalRoot)).filter(r=>r.role==="user"&&r.phaseWork?.stage===originalStage).length,1);
      const task=(await empA.findTask(taskA))!,v=task.deliveryVersions!.at(-1)!;
      const p=await readHostProofSummary(db,empA.employeeId,task,v.id,ownerA);
      assert(p);assert.equal(p.sources.filter(s=>s.session===originalStage&&s.seq===receipts[0]!.seq).length,1,"only actual original evidence may enter publication");
      const d=await readDeliveryVersion(db,empA.employeeId,task,v.id);
      assert(d&&"text" in d&&d.text.includes(markerA)&&!d.text.includes(markerB));
      const source=p.sources.find(s=>s.session===originalStage&&s.seq===receipts[0]!.seq);
      assert(source);
      const c=d.hostReportCitations?.find(c=>c.proofRef===source.proofRef);
      assert(c,"the final report has the actual native source citation");
      const page=await deliveryProofSlice(db,empA.employeeId,task,v.id,source.proofRef,0,ownerA,async()=>true);
      assert(page&&"result" in page&&page.reportCitationExcerpts?.some(x=>x.claimId===c.claimId&&x.text===markerA));
      assert.equal(await deliveryProofSlice(db,empA.employeeId,task,v.id,source.proofRef,0,ownerB,async()=>true),undefined);
      await until(async()=>(await pages(aCdp)).length===0,"normal task/phase cleanup must physically release owned A tab");
      assert.equal(aCloses,1);
    }else{
      assert.equal(aOpens,0,"cancelled original never creates after release");
      const stageRows=await db.messages(originalStage);
      assert(!stageRows.some(r=>r.role==="tool"&&r.callId===original&&!r.error),"cancelled/unsent is not evidence");
      const stopped=await empA.findTask(taskA);
      assert.equal(stopped?.status,"stopped");assert.equal(stopped?.hostAcceptance,undefined);
      assert.equal(stopped?.deliveryVersions?.length||0,0);
    }
    assert(await engine.employee.waitIdle(5000));
    assert.equal(engine.employee.occupiedTotal(),0);assert.equal(engine.employee.busyTotal(),0);
    assert.equal(bOpens,0);assert.equal(bCloses,0);assert.equal((await pages(bCdp)).length,1);
    assert.equal((await pages(bCdp))[0]?.targetId,firstB,"other owner's existing page must not be closed or replaced");
    assert.deepEqual(providerFailures,[]);
  }finally{await cleanup();}
});

test("default-off Engine has no managed tab admission or native profile startup reservation",async()=>{
  const keys=["VEGA_SERVER_PREVIEW_TAB_LIMIT","VEGA_RUNTIME_TAB_ADMISSION"] as const,old=keys.map(k=>[k,process.env[k]] as const);
  for(const k of keys)delete process.env[k];
  const store=await Store.open(":memory:");
  let engine:Engine|undefined;
  try{
    engine=await Engine.create(store,new Catalog(store,new Subscriptions(store,"")),new Chrome(store,new ChromeBridge(true),""));
    engine.employee.closed=true;
    assert.equal(engine.browsers.tabPool,undefined);
    const s=await store.newSession({ownerId:"default-off-fixture",taskId:"unstarted",employeeId:"default",cwd:process.cwd()});
    assert.equal(engine.managedOwnerBrowser(s),false);
    assert.equal(engine.browsers.entries.size,0);
  }finally{
    try{await engine?.close();}finally{await store.close();for(const [k,v] of old)v===undefined?delete process.env[k]:process.env[k]=v;}
  }
});

test("scheduler wake created while A lends its tab stage cannot resume A from B's root batch", {timeout:10000}, async t=>{
  const {Employee}=await import("../server/core/employee");
  const release=latch(),done=latch();
  let borrowed=0,entered=0,settled=false,inherited:TabStageLease|undefined,output:any;
  const signal=new AbortController().signal;
  const bTools:any={session:{id:"root-B",taskId:"task-B",employeeId:"owner-B",cwd:process.cwd(),asyncCoordinator:true},signal,
    execute:async()=>{entered++;return{value:{accepted:true}};}};
  const root:any={
    employeeId:"owner-A",busy:new Map([["task-A",{session:"root-A",computer:false}]]),writers:new Map(),
    closed:false,starting:false,deployDraining:false,wakeAt:Infinity,priority:new Set(),
    allowsRuntimeBrowserWork:()=>true,isDraining:()=>false,
    schedule:Employee.prototype.schedule,wake:Employee.prototype.wake,
    retryScheduler:(error:unknown)=>{output=error;done.fire();},
    drain:async()=>{
      // Scheduler has given B the only runnable task seat. Its first
      // delegated tool must not reacquire A's surrendered browser lease.
      inherited=TabStageLease.active();
      output=await Engine.prototype.batch.call({emit(){}},bTools,[{id:"b-first",name:"delegate",arguments:{scene:"computer",task:"fixture"}}] as any,
        {} as any,new Set(["delegate"]));
      settled=true;done.fire();
    },
  };
  t.after(()=>{clearTimeout(root.timer);release.fire();});
  const seat=Employee.prototype.tabTaskSeat.call(root,"task-A","root-A",()=>true)!;
  const a=new TabStageLease(async()=>{borrowed++;await release.wait;},()=>{assert.equal(seat.park(),true);});
  await a.run(async()=>{
    const batch=a.batch(1);await batch.start(0,signal);
    await batch.wait(0).park(); // production seat.park → schedule → wake → real Node timer
  });
  assert(root.busy.get("task-A").tabParked);
  const earlierWake=root.timer;
  // A real scheduler enqueue of independent B keeps the already earlier
  // wake rather than creating another timer in B's clean context.
  root.wake(root.wakeAt);assert.equal(root.timer,earlierWake);
  await waitFor(()=>borrowed>0||entered>0);
  const before={borrowed,entered,inherited:inherited===a};
  // Only dissolve the synthetic seat latch after observing the actual
  // blocked or runnable B batch, so the old red can terminate normally.
  release.fire();await done.wait;
  assert(settled,JSON.stringify(output));
  assert.equal(output[0].error,undefined,JSON.stringify(output));
  assert.deepEqual(before,{borrowed:0,entered:1,inherited:false},"B must never wait for A to get back a seat that B owns");
  assert.equal(entered,1);
});

test("Engine batch consumes only an explicitly bound exact browser phase permit, not an inherited or mismatched lease",async()=>{
  const signal=new AbortController().signal;
  let parks=0,takes=0,clock=0;
  const stage:any={id:"stage-A",taskId:"task-A",employeeId:"owner-A",cwd:process.cwd(),phaseRole:"browser_agent",asyncCoordinator:true};
  const permit=new TabStageLease(async()=>{takes++;},()=>{parks++;}).bindStage(stage);
  const stageClock=permit.executionClock(()=>clock);
  assert.throws(()=>permit.bindStage({...stage,id:"stage-B"}),/binding/);
  assert.throws(()=>permit.bindStage({...stage,phaseRole:undefined}),/binding/);
  assert.equal(permit.forSession({...stage,localBrowser:true}),undefined);
  const engine:any={emit(){}};
  const call={id:"managed-probe",name:"browser_tabs",arguments:{action:"open"}};
  const model:any={};
  const invoke=async(session:any,expected:boolean,explicit?:TabStageLease)=>{
    let entered=0;
    const tools:any={session,signal,...(explicit&&{tabStageLease:explicit}),execute:async(_c:any,_m:any,lifecycle:any)=>{
      entered++;assert.equal(!!lifecycle,expected);
      if(lifecycle){
        clock=10;await lifecycle.park();clock=5010;
        assert.equal(stageClock(),10,"actual parked stage watchdog excludes waiting time");
        await lifecycle.resume(signal);clock=5017;assert.equal(stageClock(),17);
      }
      return{value:{ok:true}};
    }};
    const out=await Engine.prototype.batch.call(engine,tools,[call],model,new Set([call.name]));
    assert.equal(out[0].error,undefined,JSON.stringify(out));assert.equal(entered,1);
  };
  // Even browser B, or a root/tool using A's ID with a different phase,
  // must not acquire A's old ambient or erroneously attached lease.
  await permit.run(async()=>{
    await invoke({...stage,id:"stage-B"},false,permit);
    await invoke({...stage,id:"root-B",phaseRole:undefined},false);
    await invoke({...stage,phaseRole:"ui_polish_agent"},false,permit);
    await invoke({...stage,localBrowser:true},false,permit);
    await invoke(stage,false); // ambient only is never sufficient, even same ID
  });
  assert.equal(parks,0);assert.equal(takes,0);
  // The actual named stage keeps lending/resuming after ambient removal.
  assert.equal(TabStageLease.active(),undefined);
  await invoke(stage,true,permit);
  assert.equal(parks,1);assert.equal(takes,1);
});

import {createApp,toNodeListener} from "h3";
import {createHash} from "node:crypto";
import {readFile,realpath} from "node:fs/promises";
import authGate from "../server/middleware/auth";
import apiRoute from "../server/routes/api/[...path]";
import {initialize,createShutdownLifecycle} from "../server/core/application";
import {HeadlessBrowser} from "../server/core/headless";

test("actual dual park preserves both owning tasks' original native pages and workspace bytes through H3",{
  skip:!process.env.VEGA_POOL_TEST_CHROME,timeout:90000,
},async t=>{
  const dir=await mkdtemp(join(tmpdir(),"vega-dual-preserve-")),workspace=join(dir,"workspace");
  await mkdir(workspace);
  const api=toNodeListener(createApp().use(authGate).use("/api",apiRoute));
  const server=createServer((req,res)=>{
    if(req.url?.startsWith("/api/"))return api(req,res);
    const label=req.url==="/a"?"original-A-visible":req.url==="/b"?"original-B-visible":"pressure-only";
    res.setHeader("content-type","text/html; charset=utf-8");
    res.end("<!doctype html><title>"+label+"</title><main>"+label+"</main>");
  });
  await new Promise<void>((ok,no)=>server.once("error",no).listen(0,"127.0.0.1",ok));
  const origin="http://127.0.0.1:"+(server.address() as {port:number}).port;
  const setupToken="preserve-fixture-setup-token",password="synthetic-preserve-fixture-password";
  const env={VEGA_DB:join(dir,"state.db"),DB_TYPE:"sqlite",VEGA_WORKSPACE_ROOT:workspace,VEGA_PUBLIC_URL:origin,
    VEGA_TOKEN:setupToken,VEGA_CLOUD_ISOLATION:"0",VEGA_RUNTIME_TAB_ADMISSION:"1",VEGA_SERVER_PREVIEW_TAB_LIMIT:"3"};
  const prior=new Map(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
  let shutdown:(()=>Promise<void>)|undefined;
  t.after(async()=>{
    server.closeAllConnections();await new Promise<void>(ok=>server.close(()=>ok()));
    await shutdown?.();
    for(const[k,v]of prior)v===undefined?delete process.env[k]:process.env[k]=v;
    await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:50});
  });
  // Only the unrelated application-managed browser startup is disabled: the
  // two task profiles below use actual separate Chrome processes + CDP.
  t.mock.method(Catalog.prototype,"modelMetadata",async()=>({data:{},at:Date.now()}));
  t.mock.method(ChromeBridge.prototype,"start",async()=>{});
  t.mock.method(HeadlessBrowser.prototype,"start",async()=>{});
  const instance=await initialize("",""),{store:db,engine}=instance;
  shutdown=createShutdownLifecycle(instance,{disabled:true}).closeAll;engine.employee.closed=true;
  await db.put("config",{model:"p/test",scheduler:{globalSlots:1,perEmployeeSlots:1},scenes:{lightweight:["p/test"],computer:["p/test"]},
    provider:{p:{api:"openai-completions",baseURL:"https://unused.invalid",models:{test:{modalities:{input:["text","image"]},limit:{context:128000,output:8192}}}}}});
  const pool=engine.browsers.tabPool!;assert(pool);
  type Headers=Record<string,string>;
  const base:Headers={Origin:origin,"Content-Type":"application/json"};
  const request=async(path:string,headers:Headers,body?:object)=>fetch(origin+path,{method:body?"POST":"GET",headers,body:body?JSON.stringify(body):undefined});
  const json=async(path:string,headers:Headers,body?:object)=>{
    const r=await request("/api"+path,headers,body),data=await r.json() as any;
    assert.equal(r.status,200,path+" "+JSON.stringify(data));return data;
  };
  const login=async(path:string,body:object)=>{
    const r=await request("/api/auth/"+path,base,body),data=await r.json() as any;
    assert.equal(r.status,200,JSON.stringify(data));return {user:data.user,headers:{...base,Cookie:r.headers.get("set-cookie")!.split(";")[0]!,"X-CSRF-Token":data.csrfToken}};
  };
  const userA=await login("setup",{setupToken,username:"preserve-a",password});
  await instance.auth.add({username:"preserve-b",role:"operator",password});
  const userB=await login("login",{username:"preserve-b",password});
  const cdps=[await chromium(t,join(dir,"native-a"),{withoutWindow:true}),await chromium(t,join(dir,"native-b"),{withoutWindow:true})];
  const pages=async(cdp:typeof cdps[number])=>(await cdp("Target.getTargets")).targetInfos.filter((r:any)=>r.type==="page");
  assert.deepEqual(await Promise.all(cdps.map(async c=>(await pages(c)).length)),[0,0]);
  const pressure=(await cdps[1]("Target.createTarget",{url:origin+"/pressure"})).targetId as string;
  const hash=(value:Uint8Array)=>createHash("sha256").update(value).digest("hex");
  const profiles=new Map<string,Chrome>();
  t.mock.method(engine.browsers,"peek",(key:string)=>profiles.get(key));
  t.mock.method(engine.browsers,"get",async(key:string)=>{const found=profiles.get(key);assert(found,"unknown profile");return found;});
  const nativeCounts=[{open:0,close:0},{open:0,close:0}];
  const entries=await Promise.all([userA,userB].map(async(user,i)=>{
    const name=i?"B":"A",owner=user.user.id as string,cwd=join(workspace,name),url=origin+"/"+name.toLowerCase(),marker="original-"+name+"-visible";
    const path=join(cwd,"record.txt"),fileMarker="file-"+name+"-private-record";
    await mkdir(cwd);const bytes=Buffer.from(fileMarker+"\r\n保留原件\r\n");await writeFile(path,bytes);
    const bot=await json("/employees",user.headers,{name:"Synthetic "+name,cwd}),emp=await engine.employee.for(bot.id);
    const task=(await json("/employees/"+bot.id,user.headers,{action:"add",kind:"todo",text:"核对本次页面内容和已有记录并交付原文件。",cwd,workKind:"general"})).id as string;
    assert(task);const endpoint="/employees/"+bot.id+"/tasks/"+task;
    const cdp=cdps[i],profile=engine.browserProfileKey(owner),bridge=new ChromeBridge(true),browser=new Chrome(db,bridge,"");
    const tags=new Map<string,string>();
    const tabs=async():Promise<{tag:string;url:string;title:string;active:boolean;controllable:boolean}[]>=> (await pages(cdp)).map((row:any)=>{
      if(!tags.has(row.targetId))tags.set(row.targetId,name+"-"+(tags.size+1));
      return {tag:tags.get(row.targetId)!,url:row.url,title:row.title,active:true,controllable:true};
    });
    pool.attach(profile,{active:()=>true,inventory:async()=>(await tabs()).map(r=>r.tag)});
    const originalStatus=bridge.status.bind(bridge);t.mock.method(bridge,"status",()=>({...originalStatus(),connected:true}));
    const evaluate=async(targetId:string,expression:string)=>{
      const {sessionId}=await cdp("Target.attachToTarget",{targetId,flatten:true});
      try{return (await cdp("Runtime.evaluate",{expression,returnByValue:true},sessionId)).result?.value;}
      finally{await cdp("Target.detachFromTarget",{sessionId}).catch(()=>{});}
    };
    const observation=async(targetId:string)=>{
      for(let n=0;n<150;n++){
        const result=await evaluate(targetId,"({url:location.href,title:document.title,text:document.body?.innerText||'',ready:document.readyState,sentinel:window.__originalSentinel||null,dom:document.body?.dataset.originalSentinel||null})");
        if(result?.ready==="complete"&&result.url===url&&result.text===marker)return result;
        await next();
      }
      assert.fail("actual original target not ready: "+name);
    };
    bridge.request=async(op,args:any,_sig,_client,opts)=>{
      if(op==="status")return {connected:true};
      if(op==="tabs")return {tabs:await tabs()};
      if(op==="host_capacity_inventory")return {tags:(await tabs()).map(r=>r.tag)};
      if(op==="open"){
        assert.equal(opts?.managedTabAdmission,true);nativeCounts[i].open++;
        const {targetId}=await cdp("Target.createTarget",{url:args.url});
        const view=args.viewOpts?{...await observation(targetId),viewport:[800,600],items:[]}:undefined;
        const list=await tabs();
        assert((await pages(cdps[0])).length+(await pages(cdps[1])).length<=3,"actual physical cap");
        return {tabTag:tags.get(targetId),tabs:list,...(view&&{view})};
      }
      if(op==="close_tab"){
        const targetId=[...tags].find(([,tag])=>tag===args.tabTag)?.[0];assert(targetId,"no cross-owner close");
        nativeCounts[i].close++;await cdp("Target.closeTarget",{targetId});pool.changed(profile);return {tabs:await tabs()};
      }
      throw Error("unexpected actual native op: "+op);
    };
    profiles.set(profile,browser);
    return {name,owner,cwd,url,marker,path,fileMarker,bytes,digest:hash(bytes),headers:user.headers,emp,task,endpoint,cdp,tags,tabs,evaluate,observation,
      originalTag:"",targetId:"",sentinel:"memory-only-"+name+"-session",root:"",stage:"",main:0,expert:0,woke:false};
  }));
  type Entry=typeof entries[number];
  // Real authenticated UI creation binds each pre-existing page to its own
  // task; the pressure page consumes the third independent physical slot.
  for(const e of entries){
    const opened=await json(e.endpoint+"/chrome/open",e.headers,{url:e.url,requestId:"preserve_original_"+e.name+"_001"});
    e.originalTag=opened.tabTag;
    e.targetId=[...e.tags].find(([,tag])=>tag===e.originalTag)![0];assert(e.targetId);
    await e.observation(e.targetId);
    const value=JSON.stringify(e.sentinel);
    await e.evaluate(e.targetId,"(() => {window.__originalSentinel="+value+";document.body.dataset.originalSentinel="+value+";return true})()");
  }
  assert.deepEqual(nativeCounts,[{open:1,close:0},{open:1,close:0}]);
  const physical=async()=>(await pages(cdps[0])).length+(await pages(cdps[1])).length;
  assert.equal(await physical(),3);
  const checkpoint=async(e:Entry,phase:string)=>{
    const task=await e.emp.findTask(e.task);assert(task);
    assert.equal(task.id,e.task);assert.equal(task.cwd,e.cwd);assert.equal(task.execution?.ownerId,e.owner);assert(!task.execution?.localAgent&&!task.execution?.localBrowser);
    if(e.root){assert.equal(task.workSession,e.root);const s=await db.session(e.root);assert.equal(s.taskId,e.task);assert.equal(s.ownerId,e.owner);assert.equal(s.cwd,e.cwd);assert(!s.localAgent&&!s.localBrowser);}
    const detail=await json(e.endpoint,e.headers);assert.equal(detail.id,e.task);assert.equal(detail.cwd,e.cwd);
    const list=await json(e.endpoint+"/chrome/tabs",e.headers);
    assert(list.tabs.some((row:any)=>row.tag===e.originalTag),phase+": owner sees original task tag");
    assert(!(list.tabs as any[]).some(row=>entries.some(other=>other!==e&&row.tag===other.originalTag)),phase+": no foreign tag");
    assert((await engine.taskTabs.tagsFor(e.task)).includes(e.originalTag),phase+": original association");
    const binding=await db.object<any>("task-browser-tab",e.originalTag);assert.equal(binding.taskId,e.task);assert.equal(binding.session.ownerId,e.owner);assert.equal(binding.session.employeeId,e.emp.employeeId);
    assert((await pages(e.cdp)).some((row:any)=>row.targetId===e.targetId),phase+": actual original CDP identity");
    assert.equal(e.tags.get(e.targetId),e.originalTag);
    const d=await e.observation(e.targetId);assert.equal(d.sentinel,e.sentinel,phase+": JS heap was never replaced");assert.equal(d.dom,e.sentinel,phase+": DOM was never replaced");
    assert.equal(await realpath(e.path),e.path);assert.equal(hash(await readFile(e.path)),e.digest);
    const download=await request("/api/me/workspace/download?path="+encodeURIComponent(e.name+"/record.txt"),e.headers);
    assert.equal(download.status,200);assert.equal(hash(new Uint8Array(await download.arrayBuffer())),e.digest,phase+": genuine workspace HTTP bytes");
  };
  for(const e of entries)await checkpoint(e,"before park");
  // Never reopen a target during checks. Existing marker + per-page JS/DOM
  // state must survive pressure, and both same-named original files are
  // actually read by their original task rather than a reconstructed context.
  const call=(id:string,name:string,args:Record<string,unknown>)=>({id,name,arguments:args});
  const originalCall="same-provider-open",failures:string[]=[];
  engine.providers.chat=async(model,_sys,rows,_defs,_signal,_emit,thread,_key,_defer,_scope,scene)=>{
    try{
      const s=await db.session(thread!),e=entries.find(x=>x.task===s.taskId)!;assert(e);
      assert.equal(s.ownerId,e.owner);assert.equal(s.cwd,e.cwd);
      assert(!/audit:|delivery-(?:review|preview)/.test(scene||""));
      if(s.phaseRole==="browser_agent"){
        e.stage ||= s.id;assert.equal(s.id,e.stage);assert.equal(s.stageSource,e.root);
        const n=++e.expert;
        if(n===1)return {role:"assistant",model:model.selection,calls:[call(originalCall,"browser_tabs",{action:"open",url:e.url,view:true})]};
        assert.equal(n,2);const r=rows.find(row=>row.role==="tool"&&row.callId===originalCall);assert(r&&!r.error&&r.text?.includes(e.marker));
        await checkpoint(e,"awake before phase completion");e.woke=true;
        return {role:"assistant",model:model.selection,text:"本次页面显示 "+e.marker+"。"};
      }
      e.root ||= s.id;assert.equal(s.id,e.root);const n=++e.main;
      if(n===1)return {role:"assistant",model:model.selection,calls:[call("original-file-read","read",{path:e.path}),call("original-workspace-probe","workspace_probe",{paths:[e.path]})]};
      const before=rows.find(row=>row.role==="tool"&&row.callId==="original-file-read");assert(before&&!before.error&&before.text?.includes(e.fileMarker));
      const probe=rows.find(row=>row.role==="tool"&&row.callId==="original-workspace-probe");assert(probe&&!probe.error);
      const value=JSON.parse(probe.text!.slice(probe.text!.indexOf("{")));
      assert.equal(value.execution,"server");assert.equal(value.directories[0].path,e.path);
      if(n===2){
        await checkpoint(e,"original worker before park");
        return {role:"assistant",model:model.selection,calls:[call("delegate-once","delegate",{scene:"computer",task:"读取本次测试页面："+e.url,scope:"visible-page",target:"cloud"})]};
      }
      assert(rows.some(row=>row.phaseWork?.stage===e.stage&&row.text?.includes(e.marker)));
      if(n===3)return {role:"assistant",model:model.selection,calls:[call("file-read-after-resume","read",{path:e.path})]};
      assert.equal(n,4);const after=rows.find(row=>row.role==="tool"&&row.callId==="file-read-after-resume");assert(after&&!after.error&&after.text?.includes(e.fileMarker));
      assert(e.woke);await checkpoint(e,"same root before delivery");
      const stageReceipt=(await db.messages(e.stage)).find(row=>row.role==="tool"&&row.callId===originalCall)!;assert(stageReceipt&&!stageReceipt.error);
      return {role:"assistant",model:model.selection,calls:[call("finish","task_complete",{summary:"页面显示 "+e.marker+"。原记录为 "+e.fileMarker+"。",evidence:"原页面和原文件已读回。",files:[e.path],deliverableRefs:[],coverage:[{id:"page-visible",claim:"本次页面显示 "+e.marker+"。",ref:e.stage+"#"+stageReceipt.seq,evidence:e.marker},{id:"file-observed",claim:"本次原记录为 "+e.fileMarker+"。",ref:"main#"+after.seq,evidence:e.fileMarker}]})]};
    }catch(err){failures.push(String(err));throw err;}
  };
  const until=async(p:()=>Promise<boolean>,reason:string)=>{
    const deadline=Date.now()+20000;while(Date.now()<deadline){if(await p())return;await next();}
    assert.fail(reason+" "+JSON.stringify({failures,counts:entries.map(e=>[e.main,e.expert]),status:await Promise.all(entries.map(async e=>(await e.emp.findTask(e.task))?.status))}));
  };
  await engine.employee.start();
  await until(async()=>entries.every(e=>e.stage&&e.emp.busy.get(e.task)?.tabParked)&&
    (await db.get<any>(pool.storageKey,{requests:[]})).requests.filter((r:any)=>r.state==="queued").length===2,"both actual tasks parked under physical cap");
  assert.equal(engine.employee.occupiedTotal(),0);assert.equal(engine.employee.busyTotal(),2);
  assert.deepEqual(entries.map(e=>[e.main,e.expert]),[[2,1],[2,1]]);
  for(const e of entries){await checkpoint(e,"both parked");assert(!(await db.messages(e.stage)).some(row=>row.role==="tool"&&row.callId===originalCall));}
  assert.deepEqual(entries.map(e=>[e.main,e.expert]),[[2,1],[2,1]],"read-only probes trigger no model");
  assert.deepEqual(nativeCounts,[{open:1,close:0},{open:1,close:0}]);assert.equal(await physical(),3);
  await cdps[1]("Target.closeTarget",{targetId:pressure});pool.changed(engine.browserProfileKey(entries[1].owner));
  await until(async()=>(await Promise.all(entries.map(async e=>(await e.emp.findTask(e.task))?.status==="done"))).every(Boolean),"both original tasks complete");
  assert.deepEqual(entries.map(e=>[e.main,e.expert]),[[4,2],[4,2]],"only planned file checks + browser request; no parked model polling/retry");
  for(const e of entries){
    const stage=await db.messages(e.stage),root=await db.messages(e.root);
    assert.equal(stage.filter(r=>r.role==="assistant"&&r.calls?.some(c=>c.id===originalCall)).length,1);
    assert.equal(stage.filter(r=>r.role==="tool"&&r.callId===originalCall&&!r.error).length,1);
    for(const id of ["original-file-read","file-read-after-resume","original-workspace-probe"])assert.equal(root.filter(r=>r.role==="tool"&&r.callId===id&&!r.error).length,1);
    assert.equal((await db.sessionsByStageSource(e.root)).length,1);
    const task=(await e.emp.findTask(e.task))!,version=task.deliveryVersions!.at(-1)!;
    const filePath="/api"+e.endpoint+"/delivery-versions/"+version.id+"/files/0";
    const r=await request(filePath,e.headers);assert.equal(r.status,200);assert.equal(hash(new Uint8Array(await r.arrayBuffer())),e.digest);
    const outsider=entries.find(x=>x!==e)!;const denied=await request(filePath,outsider.headers);assert(denied.status===403||denied.status===404);
    assert.equal(hash(await readFile(e.path)),e.digest);
  }
  await until(async()=>await physical()===2,"each task cleans only its one newly created physical tab");
  assert.deepEqual(nativeCounts,[{open:2,close:1},{open:2,close:1}]);
  for(const e of entries){
    assert.deepEqual((await pages(e.cdp)).map((row:any)=>row.targetId),[e.targetId]);
    const d=await e.observation(e.targetId);assert.equal(d.sentinel,e.sentinel);assert.equal(d.dom,e.sentinel);
  }
  assert(await engine.employee.waitIdle(5000));assert.equal(engine.employee.occupiedTotal(),0);assert.equal(engine.employee.busyTotal(),0);
  assert.equal(engine.employee.writers.size,0);assert.deepEqual(failures,[]);
  console.info("PRESERVE_BOTH_NATIVE_H3",JSON.stringify({physicalCap:3,originalTargets:2,parkedOriginalCalls:2,providerTurns:entries.map(e=>[e.main,e.expert]),physicalOpens:nativeCounts.map(x=>x.open),ownCleanup:nativeCounts.map(x=>x.close),sameWorkspaceBytes:2}));
});
