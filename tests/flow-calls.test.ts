import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../server/core/store";
import { readFlowCalls, tracedFlowCall } from "../server/core/flow-calls";
import { flowCallStages, layoutStageFlow, buildStageList, filterStages } from "../web/src/stage-flow.js";

test("typed historical receipts only: audit/precheck separate, no false gate/config/cache/retry, no private data",async()=>{
  const store = await Store.open(":memory:");
  try {
    const session = (await store.newSession({taskId:"t",employeeId:"e"})).id;
    const add = (m:any) => store.append(session,{text:"private-sentinel",...m});
    await add({role:"user",backgroundReceipt:true,codingAdvice:{role:"planner",status:"planned",scope:"s"}});
    await add({role:"tool", name:"task_complete", codingAdvice:{role:"verifier",status:"gaps",scope:"v"},
      diagnostics:{deliveryReview:[
        {outcome:"received", precheck:true, section:1}, {outcome:"received", section:2, retry:true},
        {outcome:"reused", section:3}, {outcome:"failed", section:4, model:"private-model"},
      ]}});
    await add({role:"tool",name:"task_complete",codingAdvice:{role:"planner",status:"unavailable"},diagnostics:{deliveryReview:[]}});
    await add({role:"assistant",text:"planner verifier audit"});
    const hist=await readFlowCalls(store,session);
    assert.deepEqual(hist.calls.map(c=>c.role),["planner","verifier","precheck","audit"]);
    assert.ok(hist.calls.every(c=>c.receipt && !c.endedAt));
    assert.ok(!JSON.stringify(hist).includes("private"));
    assert.deepEqual((await readFlowCalls(store,(await store.newSession({})).id)).calls,[]);
    // A newer gate result must not duplicate the already traced provider call.
    await tracedFlowCall(store,session,"verifier",new AbortController().signal,false,()=>{},async()=>"returned");
    await add({role:"tool",name:"task_complete",codingAdvice:{role:"verifier",status:"reviewed"}});
    assert.equal((await readFlowCalls(store,session)).calls.length,5);
  } finally { await store.close(); }
});

test("running, fallback, precheck, cancellation, incomplete receipts and deletion",async()=>{
  const store=await Store.open(":memory:");
  try{
    const id=(await store.newSession({taskId:"t",employeeId:"e"})).id;
    const ctrl=new AbortController(), signal=ctrl.signal;
    let release!:()=>void, notify!:()=>void;
    const wait=new Promise<void>(r=>{release=r}), saved=new Promise<void>(r=>{notify=r});
    const call=tracedFlowCall(store,id,"precheck",signal,false,notify,async()=>wait);
    await saved;assert.equal((await readFlowCalls(store,id)).calls[0].status,"running");
    release();await call;
    await assert.rejects(tracedFlowCall(store,id,"audit",signal,false,()=>{},async()=>{throw Error("private");}));
    await assert.rejects(tracedFlowCall(store,id,"audit",signal,true,()=>{},async()=>{ctrl.abort();throw Error("cancel");}));
    await store.save("flow-call:"+id,"orphan",{id:"orphan",role:"planner",status:"running",at:Date.now()+10,anchor:1});
    const traces=(await readFlowCalls(store,id)).calls;
    assert.deepEqual(traces.map(c=>c.status),["returned","failed","stopped","no_result"]);
    assert.equal(traces[2].retry,true);
    await store.clearSessionHistory(id);
    assert.deepEqual((await readFlowCalls(store,id)).calls,[]);
    await tracedFlowCall(store,id,"planner",new AbortController().signal,false,()=>{},async()=>{});
    await store.deleteSession(id);
    assert.deepEqual(await store.objects("flow-call:"+id),[]);
  }finally{await store.close()}
});

test("graph, list and search use one chronological set; calls never pretend to be parallel phases",()=>{
  const root={id:"root",kind:"main",current:true};
  const phase={id:"code",kind:"code_agent",phaseSeq:10,updated:50};
  const calls=flowCallStages({calls:[{id:"p",role:"planner",anchor:1,at:10,status:"returned",endedAt:15},
    {id:"v",role:"verifier",anchor:11,at:100,status:"reviewed",receipt:true},
    {id:"a",role:"audit",anchor:11,at:110,status:"returned",retry:true}]});
  const stages=[root,phase,...calls];
  assert.deepEqual(buildStageList(stages,{newestFirst:false}).waves.flatMap((w:any)=>w.items.map((c:any)=>c.kind)),
    ["planner","code_agent","verifier","audit"]);
  assert.deepEqual(layoutStageFlow(stages,{width:800,height:500}).nodes.map((n:any)=>n.kind),["main","planner","code_agent","verifier","audit"]);
  assert.match(calls[1].resultSummary,/回执.*无开始时间/);
  assert.match(calls[2].taskSummary,/重试/);
  assert.deepEqual(filterStages(stages,{kind:"audit"}).map((s:any)=>s.kind),["main","audit"]);
  assert.equal(filterStages(stages,{onlyParallel:true}).length,1);
});
