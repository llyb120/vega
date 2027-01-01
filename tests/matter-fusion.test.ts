import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AsyncCoordinator } from "../server/core/async-coordinator";
import { Engine } from "../server/core/engine";
import { Store, type Call, type Session } from "../server/core/store";
import { FusionWaves, gatherReads, WakeGroup } from "../server/core/matter-fusion";
import { MatterSlots, matterExperiment, fusedMatter } from "../server/core/matter-turns";

function enableC(t:import("node:test").TestContext) {
  const key="VEGA_MATTER_COROUTINES", prev=process.env[key];
  t.after(()=>{ if(prev===undefined) delete process.env[key]; else process.env[key]=prev; });
  process.env[key]="C";
}

test("experimental switches leave default and unknown values on the stock path",t=>{
  enableC(t);
  for (const [arm,active,fused] of [["D",true,true],["C",true,true],["B",true,false],["1",true,false],["A",false,false],
      ["true",false,false],["",false,false]] as const) {
    process.env.VEGA_MATTER_COROUTINES=arm;
    assert.equal(matterExperiment(),active);
    assert.equal(fusedMatter(),fused);
  }
});

test("a wake counts distinct watched IDs, never duplicate notifications",async()=>{
  for(const mode of ["all","any","quorum"] as const){
    const w=new WakeGroup(["x","y","z"],{mode,count:2},500);
    w.offer("foreign",true);
    assert(!w.closed);
    w.offer("y");
    w.offer("y",true);
    assert.equal(w.closed,mode==="any");
    w.offer("z");
    assert.equal(w.closed,mode!=="all");
    w.offer("x");
    assert.equal(await w.ready,"ready");
    w.close("failure");
    assert.equal(await w.ready,"ready");
  }
  assert.throws(()=>new WakeGroup(["repeat","repeat"],{mode:"all"},30));
  assert.throws(()=>new WakeGroup(["a"],{mode:"quorum",count:2},30));
});

test("the first notification bounds the burst, timer-only waits ignore normal signals",async t=>{
  t.mock.timers.enable({apis:["setTimeout","Date"],now:500});
  const w=new WakeGroup(["a","b","c"],{mode:"all"},100);
  w.offer("a");
  t.mock.timers.tick(95);
  w.offer("b");
  assert(!w.closed);
  t.mock.timers.tick(5);
  assert.equal(await w.ready,"timeout");
  const later=new WakeGroup(["q"],{mode:"until",at:670},200);
  later.offer("q");
  t.mock.timers.tick(69);
  assert(!later.closed);
  t.mock.timers.tick(1);
  assert.equal(await later.ready,"timeout");
});

test("urgent, cancelled and replaced siblings release the waiting peer without an extra model turn",async()=>{
  for(const reason of ["urgent","abort","new revision","wrong session","success"]) {
    const a=new AbortController(), b=new AbortController();
    const waves=new FusionWaves();
    waves.watch([{signal:a.signal,session:"a",revision:"r"},{signal:b.signal,session:"b",revision:"r"}]);
    const x=waves.arrive(a.signal,"a","r",false)!;
    assert(!x.closed);
    assert.equal(waves.arrive(a.signal,"a","r",true),undefined);
    if (reason==="abort") b.abort();
    else waves.arrive(b.signal,reason==="wrong session"?"c":"b",reason==="new revision"?"r2":"r",reason==="urgent");
    assert.equal(await x.ready,reason==="urgent"?"failure":reason==="success"?"ready":"interrupt");
  }
});

test("parallel reads wake on the first failure, a real quorum or cancellation",async()=>{
  const ok=Promise.resolve(), pending=new Promise<void>(()=>{});
  const c=new AbortController();
  assert.equal(await gatherReads([ok,pending],i=>i===0,c.signal),"failure");
  assert.equal(await gatherReads([ok,pending,ok],()=>false,c.signal),"ready");
  const held=gatherReads([pending,pending],()=>false,c.signal);
  c.abort();
  assert.equal(await held,"interrupt");
});

const meta={id:"s",title:"",createdAt:1,cwd:"/work",asyncCoordinator:true,taskId:"t",employeeId:"e",ownerId:"o"};
function scoped(session:Session) {
  const slots=new MatterSlots(2);
  slots.bind(session,{task:"t",session:session.id,dialog:"source",seq:1,owner:"o",employee:"e",matter:"m",goal:"q",revision:"1"});
  return slots;
}

test("C executes a ready dependency while its slow sibling is still in progress, then delivers it once",async t=>{
  enableC(t);
  const session={...meta};
  const completed:string[]=[];
  const coordinator=new AsyncCoordinator(session,2,async()=>assert.fail("unexpected phase"),assert.fail,x=>x);
  coordinator.seq=3;
  let release!:()=>void;
  const gate=new Promise<void>(resolve=>{release=resolve});
  const calls:Call[]=["x","slow","after"].map((id,i)=>({id,name:"read",arguments:{path:id,...(i===2?{_after:[1]}:{})}}));
  const tools={session,coordinator,signal:new AbortController().signal,execute:async(c:Call)=>{
    if (c.id==="slow") await gate;
    completed.push(c.id);
    return {value:{id:c.id}};
  }};
  const observed:number[]=[];
  const engine={emit(){},matterSlots:scoped(session)};
  try{
    const out=await Engine.prototype.batch.call(engine as any,tools as any,calls,{} as any,new Set(["read"]),
      undefined,undefined,undefined,undefined,undefined,undefined,async i=>{observed.push(i)});
    assert.deepEqual(completed,["x","after"]);
    assert.deepEqual(out[1].asyncPending,{batch:3,index:2});
    assert.equal(coordinator.pendingReads.size,1);
    release();
    await coordinator.wait({steer:[]},tools.signal);
    await coordinator.flush({} as Store,assert.fail);
    await coordinator.flush({} as Store,assert.fail);
    assert.deepEqual(observed,[1]);
    assert.deepEqual(completed,["x","after","slow"]);
  } finally {release();await coordinator.close()}
});

test("cold waiting hands off an existing background operation after 15s, with no replay",async t=>{
  enableC(t);
  t.mock.timers.enable({apis:["setTimeout","Date"],now:500});
  let calls=0,acks=0,release!:(value:string)=>void;
  const job=new Promise<string>(resolve=>{release=resolve});
  const session={...meta};
  const engine={matterSlots:scoped(session),employee:{onSlotContention:()=>()=>{},hasSlotContentionFor:()=>false}};
  const waiting=(Engine.prototype as any).waitForBackground.call(engine,session,{
    wait:()=>{calls++;return job},acknowledge:()=>{acks++}
  },assert.fail,{text:(s:string)=>s},new AbortController(),{steer:[]});
  t.mock.timers.tick(15_000);
  const suspension=await waiting;
  assert.equal(suspension.kind,"background");
  assert.equal(calls,1);assert.equal(acks,0);
  release("real");
  assert.equal(await suspension.result,"real");
  suspension.acknowledge();
  assert.equal(acks,1);assert.equal(calls,1);
});

test("on SQLite reopen, close only missing observations and never replay any tool",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"vega-restore-"));
  const filename=join(dir,"test.db");
  let store=await Store.open(filename);
  try {
    const session=await store.newSession({...meta,cwd:dir});
    for (const index of [1,2]) await store.append(session.id,{role:"tool",callId:"r"+index,
      name:"read",asyncPending:{batch:3,index},text:"pending"});
    await store.append(session.id,{role:"tool",callId:"r1",name:"read",asyncObservation:{batch:3,index:1},text:"saved"});
    await store.close();
    store=await Store.open(filename);
    for(let n=0;n<2;n++){
      const worker=new AsyncCoordinator(await store.session(session.id),2,async()=>assert.fail("replayed"),assert.fail,x=>x);
      await worker.restore(store);
      await worker.flush(store,assert.fail);
      await worker.close();
    }
    const rows=(await store.sharedMessages(session.id)).rows.filter(m=>m.asyncObservation);
    assert.deepEqual(rows.map(m=>m.callId),["r1","r2"]);
    assert.equal(rows[0].text,"saved");
    assert.equal(rows[1].error,true);
  } finally {await store.close();await rm(dir,{recursive:true,force:true})}
});
