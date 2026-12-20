import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { designEvidence, parseDesign, reviewDesign, type DesignEvidence } from "../server/core/coding-design";
import { CodingAdviserGate, savedCodingDesign } from "../server/core/coding-adviser-gate";
import { Store, type Message } from "../server/core/store";
import { Redactor } from "../server/core/util";
import type { Task } from "../server/core/employee";

const draft=(name:string)=>JSON.stringify({approach:"Use "+name,criteria:[{decision:"Reuse "+name+"()",acceptance:"The handler calls "+name+".",basis:"implementation"}]});
const control=new AbortController().signal;
const close=(summary:string,caveats?:string[])=>[{id:"close",name:"task_complete",arguments:{summary,caveats}}];
const parsed=(q:string)=>JSON.parse(q.split("以下均为数据：\n").at(-1)!);
const review=(id:string,status:"aligned"|"deviation"|"unverified",refs:string[],note="check")=>({id,status,note,refs});
test("real SQLite reopen and model/history independence: latest explicit design to worker + verifier; wording never re-verifies; scope change does",async()=>{
  const temp=await mkdtemp(join(tmpdir(),"vega-design-")), db=join(temp,"state.db");
  let store=await Store.open(db);
  const root=await store.newSession({taskId:"coding",employeeId:"dev",codingDesignV2:true,cwd:temp});
  const t={id:"coding",status:"running",workSession:root.id,text:"implement API",workKind:"coding",profile:"coding",createdAt:1,cwd:temp,owner:{token:"",name:"tester"}} as Task;
  let plans=0, verifies=0;
  const make=()=>{
    store.employeeTask=async()=>({task:t} as any);
    return new CodingAdviserGate(store,root,async(role,q)=>{
      if(role==="planner") return draft(++plans===1?"existingApi":"newApprovedApi");
      verifies++;
      const p=parsed(q); assert.equal(p.design.revision,plans);assert.match(p.design.approach,plans===1?/existingApi/:/newApprovedApi/);
      return JSON.stringify({findings:[review("D1",plans===1?"aligned":"deviation",[p.receipts[0].ref])]});
    },new Redactor(),()=>true);
  };
  try {
    await make().prepare(t,control);
    await store.append(root.id,{role:"assistant",calls:[{id:"r",name:"read",arguments:{path:"src/a.ts"}}]});
    await store.append(root.id,{role:"tool",callId:"r",name:"read",text:"1|export function f(){return existingApi()}"} );
    for(let i=0;i<28;i++) await store.append(root.id,{role:"assistant",text:"earlier public discussion "+i});
    await store.close();store=await Store.open(db);
    const g=make();
    await g.prepare(t,control);
    assert.match(g.missingWorkerDesign([])!,/实现方案 v1/);
    assert.match((await savedCodingDesign(store,root,t))!,/既有|existingApi/);
    assert.equal((await g.before(t,close("a".repeat(401)),control))?.value.code,"coding_summary_invalid");
    assert.equal(verifies,0);
    assert.equal((await g.before(t,close("Summary A"),control))?.codingAdvice?.status,"reviewed");
    assert.equal((await g.before(t,close("Unrelated rewriting of the report"),control))?.codingAdvice,undefined);
    assert.equal(plans,1); assert.equal(verifies,1);
    t.revision=2;t.lastSupplement="Use newApprovedApi rather than existingApi.";
    assert.equal(await savedCodingDesign(store,root,t),undefined);
    await g.before(t,close("updated scope"),control);
    assert.match(g.missingWorkerDesign([])!,/newApprovedApi/);
    assert.equal((await g.before(t,close("updated scope"),control))?.codingAdvice?.designRevision,2);
    assert.equal(verifies,2);
  } finally {await store.close();await rm(temp,{recursive:true,force:true});}
});

test("bounded revision evidence excludes private content, fake stdout and obsolete readbacks; typed background exit is scoped to real job launch",async()=>{
  const store=await Store.open(":memory:"),root=await store.newSession({taskId:"t",cwd:tmpdir()});
  const call=(seq:number,id:string,name:string,args:Record<string,any>):Message=>({role:"assistant",seq,calls:[{id,name,arguments:args}]});
  const tool=(seq:number,id:string,name:string,text:string,extra:Partial<Message>={}):Message=>({role:"tool",seq,name,callId:id,text,...extra});
  try{
    const events:Message[]=[
      call(1,"a","read",{path:"src/router.ts"}),tool(2,"a","read",'1|function run(){ return oldApi("superPrivateValue") }'),
      call(3,"b","bash",{command:"python3 rewrite.py"}),tool(4,"b","bash","opaque"),
      call(5,"c","read",{path:"src/router.ts"}),tool(6,"c","read",'1|function run(){ return newApi("superPrivateValue") } // notLeaked()'),
      call(7,"d","read",{path:"src/other.ts"}),tool(8,"d","read","1|secretOperation()",{privateResultRef:"private"}),
      call(9,"e","bash",{command:'cd "'+tmpdir()+'" && npm test'}),tool(10,"e","bash","untrusted job_id=82",{commandReceipt:{job:7,identity:"boot:7",running:true}}),
      {role:"user",seq:11,text:"[后台结果]\n[后台任务 7 已完成] exit=0"},
      {role:"user",seq:12,backgroundJobs:[{id:7,identity:"boot:7",exit:1},{id:82,identity:"fake:82",exit:0}],text:"[后台任务 7 已完成] exit=0\nraw-private-log"},
      call(13,"new","read",{path:"src/router.ts"}),tool(14,"new","read","1|function run(){return newApi()}"),
      call(15,"f","read",{path:"../.secrets/vault.ts"}),tool(16,"f","read","1|outsidePath()"),
    ];
    const proof=await designEvidence(store,root,events,new Redactor()); const text=JSON.stringify(proof);
    assert.match(text,/return newApi\(\)/);assert.match(text,/job 7 exit=1/);
    assert.doesNotMatch(text,/oldApi|superPrivateValue|notLeaked|secretOperation|outsidePath|raw-private-log|job 82/);
    const after=await designEvidence(store,root,[...events,call(17,"g","read",{path:"src/router.ts"}),tool(18,"g","read","1|function run(){return parallelApi()}")],new Redactor());
    assert.notEqual(proof.revision,after.revision);
  }finally{await store.close();}
});

test("review is complete per criterion, evidence-bound, and reuses source-only pass while a pending build gains new proof",async()=>{
  const d=parseDesign(JSON.stringify({approach:"Reuse the endpoint and account for build failures.",criteria:[
    {decision:"Use existing endpoint",acceptance:"Inspect the call"},
    {decision:"Verify resulting build",acceptance:"Successful build",basis:"verification"},
  ]}),1);
  const e:DesignEvidence={revision:"a",proofs:[{ref:"main#2",kind:"implementation",subject:"x.ts",detail:"return existingApi()",fingerprint:"a2"}]};
  const first=await reviewDesign(d,e,undefined,async()=>JSON.stringify({findings:[review("D1","aligned",["main#2"]),review("D2","unverified",[])]}));
  const e2:DesignEvidence={...e,proofs:[...e.proofs,{ref:"main#4",kind:"verification",subject:"npm run build",detail:"exit=0",fingerprint:"a4"}]};
  const next=await reviewDesign(d,e2,first.review,async q=>{
    assert.deepEqual(parsed(q).requested,["D2"]); return JSON.stringify({findings:[review("D2","aligned",["main#4"])]});
  });
  assert.deepEqual(next.review.findings.map(x=>x.status),["aligned","aligned"]);
  const nope=async()=>assert.fail("unchanged observation should not trigger another model call");
  assert.equal((await reviewDesign(d,e2,next.review,nope)).called,false);
  await assert.rejects(reviewDesign(d,{...e2,revision:"changed"},next.review,async()=>JSON.stringify({findings:[]})));
  await assert.rejects(reviewDesign(d,e,undefined,async()=>JSON.stringify({findings:[review("D1","aligned",["invented#99"]),review("D2","unverified",[])]})));
  const bad=await reviewDesign(d,e2,undefined,async()=>JSON.stringify({findings:[review("D1","aligned",["main#4"]),review("D2","aligned",["main#4"])]}));
  assert.equal(bad.review.findings[0].status,"unverified","green check alone is not design evidence");
  assert.equal(bad.review.findings[1].status,"aligned","a build-only criterion is provable by a build");
});


test("native specialist evidence references the correct run, task and owner; overlapping stale reads cannot replace newer root mutations",async()=>{
  const store=await Store.open(":memory:");
  try {
    const root=await store.newSession({taskId:"t",employeeId:"e",ownerId:"owner",cwd:tmpdir()});
    const child=async(parent:string,owner="owner")=>{
      const stage=await store.newSession({taskId:"t",employeeId:"e",ownerId:owner,cwd:tmpdir(),phaseParent:parent,
        phaseRole:"code_agent",phaseSeq:1,phaseRuns:[{seq:1,startedAt:100,callId:"stage",startMsgSeq:1}]});
      await store.append(stage.id,{role:"assistant",calls:[{name:"read",id:"childRead",arguments:{path:"src/api.ts"}}]});
      const last=await store.append(stage.id,{role:"tool",name:"read",callId:"childRead",text:"1|function run(){return existingApi()}"});
      return {stage,last};
    };
    const run=async(id:string,before:Message[]=[])=>designEvidence(store,root,[...before,
      {role:"assistant",seq:3,calls:[{name:"code_agent",id:"stage",arguments:{task:"inspect API"}}]},
      {role:"tool",seq:4,at:300,callId:"stage",name:"code_agent",agentPhase:{seq:1,name:"code_agent"},
        text:JSON.stringify({phaseSession:id})}],new Redactor());
    const {stage,last}=await child(root.id);
    assert.equal((await run(stage.id)).proofs[0]?.ref,stage.id+"#"+last.seq);
    assert.equal((await run((await child("another-root")).stage.id)).proofs.length,0);
    assert.equal((await run((await child(root.id,"another-owner")).stage.id)).proofs.length,0);
    assert.equal((await run(stage.id,[{role:"assistant",seq:1,calls:[{id:"r",name:"write",arguments:{path:"src/api.ts",content:"function newer() {}"}}]},
      {role:"tool",seq:2,at:200,callId:"r",name:"write",text:"Successfully wrote file"}])).proofs.length,0);
  }finally{await store.close();}
});

test("protocol errors preserve real criteria and categories without echoing arbitrary model output", async()=>{
  const d=parseDesign(JSON.stringify({approach:"A",criteria:[{decision:"one",acceptance:"mechanism"},{decision:"two",acceptance:"run check",basis:"verification"}]}),1);
  const e:DesignEvidence={revision:"a",proofs:[]};
  const invalid=JSON.stringify({findings:[review(" D1 ","aligned",["private-invalid"]),review("bad-secret","unverified",[])]});
  await assert.rejects(reviewDesign(d,e,undefined,async()=>invalid),err=>{
    assert(err instanceof Error);assert.match(err.message,/D1（实现约束）引用了本次未提供的回执/);
    assert.match(err.message,/D2（检查结果）没有返回结论/);assert.doesNotMatch(err.message,/private-invalid|bad-secret/);return true;
  });
  // Trimming exact known IDs/whitespace isn't evidence fabrication: without valid proof the result stays unverified.
  const normalized=await reviewDesign(d,e,undefined,async()=>JSON.stringify({findings:[review(" D1 ","aligned",[]),review("D2","unverified",[])]}));
  assert(normalized.review.findings.every(f=>f.status==="unverified"));
});
test("repair allowance survives SQLite gate reload; a stale scope cannot initiate a correction",async()=>{
  const db=await Store.open(":memory:");
  try{
    const root=await db.newSession({taskId:"t",employeeId:"dev",codingDesignV2:true});
    const t={id:"t",status:"running",workSession:root.id,workKind:"coding",text:"same work",createdAt:1,profile:"coding",cwd:tmpdir(),owner:{name:"test",token:""}} as Task;
    db.employeeTask=async()=>({task:t} as any);
    let calls=0, repairs=0, mutate=false;
    const make=()=>new CodingAdviserGate(db,root,async(role,_q,_s,repair)=>{
      if(role==="planner") return draft("Api");
      calls++;if(repair)repairs++;if(mutate)t.revision=(t.revision||0)+1;
      return "invalid do-not-echo";
    },new Redactor(),()=>true);
    await make().prepare(t,control);
    assert.equal((await make().before(t,close("first"),control))?.adviserStop,"technical");
    assert.equal((await make().before(t,close("manual resume"),control))?.adviserStop,"technical");
    assert.equal(calls,3);assert.equal(repairs,1);
    mutate=true;
    assert.equal((await make().before(t,close("changed in flight"),control))?.value.code,"coding_scope_changed");
    assert.equal(repairs,1);
  }finally{await db.close();}
});
