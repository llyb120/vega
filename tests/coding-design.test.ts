import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { designEvidence, parseDesign, parsePlannerOutput, reviewDesign, type DesignEvidence } from "../server/core/coding-design";
import { CodingAdviserGate, savedCodingDesign } from "../server/core/coding-adviser-gate";
import { HostDeliveryGate } from "../server/core/host-delivery-gate";
import { Store, type Message } from "../server/core/store";
import { Redactor } from "../server/core/util";
import type { Task } from "../server/core/employee";

const draft=(name:string)=>JSON.stringify({approach:"Use "+name,criteria:[{decision:"Reuse "+name+"()",acceptance:"The handler calls "+name+".",basis:"implementation"}]});
const control=new AbortController().signal;
const edit = [{id:"change", name:"edit", arguments:{path:"src/a.ts"}}];
const close=(summary:string,caveats?:string[])=>[{id:"close",name:"task_complete",arguments:{summary,evidence:"Current implementation",...(caveats && {caveats})}}];
const parsed=(q:string)=>JSON.parse(q.split("以下均为数据：\n").at(-1)!);
const review=(id:string,status:"aligned"|"deviation"|"unverified",refs:string[],note="check")=>({id,status,note,refs});
test("real SQLite reopen and model/history independence: current advice to worker and effective goal to verifier; wording never re-verifies; scope change does",async()=>{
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
      const p=parsed(q);
      const goal=JSON.parse(p.goal);
      assert.equal(p.design,undefined);
      assert.equal(goal.request,t.text);
      assert.equal(goal.supplement,plans===1?undefined:"Use newApprovedApi rather than existingApi.");
      return JSON.stringify({findings:[review("D1",plans===1?"aligned":"deviation",[p.sources[0].ref])]});
    },new Redactor(),()=>true);
  };
  try {
    await make().before(t,edit,control);
    await store.append(root.id,{role:"assistant",calls:[{id:"r",name:"read",arguments:{path:"src/a.ts"}}]});
    await store.append(root.id,{role:"tool",callId:"r",name:"read",text:"1|export function f(){return existingApi()}"} );
    for(let i=0;i<28;i++) await store.append(root.id,{role:"assistant",text:"earlier public discussion "+i});
    await store.close();store=await Store.open(db);
    const g=make();
    await g.before(t,edit,control);
    assert.match(g.missingWorkerDesign([])!,/实现方案 v1/);
    assert.match((await savedCodingDesign(store,root,t))!,/既有|existingApi/);
    assert.equal((await g.before(t,close("a".repeat(8001)),control))?.value.code,"coding_summary_invalid");
    const invalid = close("Summary A");
    Object.assign(invalid[0].arguments, {outlineReview: [{requirement:"a",status:"met"},{requirement:"b",status:"met"}]});
    const rejected = await g.before(t,invalid,control);
    assert.equal(rejected?.value.code,"coding_delivery_invalid");
    assert.match(JSON.stringify(rejected?.value), /0、1/);
    assert.equal(verifies,0);
    assert.equal((await g.before(t,close("Summary A " + "字".repeat(440)),control))?.codingAdvice?.status,"reviewed");
    assert.equal((await g.before(t,close("Unrelated rewriting of the report"),control))?.codingAdvice,undefined);
    assert.equal(plans,1); assert.equal(verifies,1);
    t.revision=2;t.lastSupplement="Use newApprovedApi rather than existingApi.";
    assert.equal(await savedCodingDesign(store,root,t),undefined);
    await g.before(t,edit,control);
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

test("alignment uses only the implementation and plan, independent of receipt changes and optional refs",async()=>{
  const d=parseDesign(JSON.stringify({approach:"Reuse the endpoint.",criteria:[
    {decision:"Use existing endpoint",acceptance:"Inspect the call"},
    {decision:"Verify resulting build",acceptance:"Successful build",basis:"verification"},
  ]}),1);
  const e:DesignEvidence={revision:"a",proofs:[{ref:"main#2",kind:"implementation",subject:"x.ts",detail:"return existingApi()",fingerprint:"a2"}]};
  const first=await reviewDesign(d,e,undefined,async q=>{
    const packet=parsed(q);
    assert.deepEqual(packet.requested,["D1"]);
    assert.equal(packet.design.criteria.length,1);
    assert.equal(packet.receipts,undefined);
    return JSON.stringify({findings:[{id:"D1",status:"aligned",note:"The route calls existingApi."}]});
  });
  assert.equal(first.review.findings[0].status,"aligned");
  assert.deepEqual(first.review.findings[0].refs,[]);
  const e2:DesignEvidence={...e,proofs:[...e.proofs,{ref:"main#4",kind:"verification",subject:"npm run build",detail:"exit=1",fingerprint:"a4"}]};
  const nope=async()=>assert.fail("audit evidence alone should not trigger another verifier call");
  assert.equal((await reviewDesign(d,e2,first.review,nope)).called,false);
  await assert.rejects(reviewDesign(d,{...e2,revision:"changed"},first.review,async()=>JSON.stringify({findings:[]})));
  const different=await reviewDesign(d,e2,undefined,async q=>{
    assert.doesNotMatch(JSON.stringify(parsed(q)),/npm run build|exit=1|main#4|Successful build/);
    return JSON.stringify({findings:[review("D1","deviation",["main#4","invented#99"],"Route bypasses existingApi.")]});
  });
  assert.equal(different.review.findings[0].status,"deviation");
  assert.deepEqual(different.review.findings[0].refs,[]);
});

test("checks invalidate old code while preserving only safe edit locations for a fresh verifier read", async()=>{
  const store=await Store.open(":memory:");
  try {
    const root={...await store.newSession({taskId:"t"}),cwd:"/repo"};
    const rows:Message[]=[
      {seq:1,role:"assistant",calls:[
        {id:"e",name:"edit",arguments:{path:"/repo/src/router.ts"}},
        {id:"f",name:"edit",arguments:{path:"/repo/secret.ts"}},
        {id:"b",name:"bash",arguments:{command:"node --test"}}]},
      {seq:2,role:"tool",name:"edit",callId:"e",text:"+ 1 return oldApi()"},
      {seq:3,role:"tool",name:"edit",callId:"f",text:"+ 1 return privateApi()"},
      {seq:4,role:"tool",name:"bash",callId:"b",text:"log",commandReceipt:{exit:0}},
    ];
    const e=await designEvidence(store,root,rows,new Redactor());
    assert.deepEqual(e.changedPaths,["src/router.ts"]);
    assert.ok(!e.proofs.some(p=>p.kind==="implementation"));
    assert.ok(e.proofs.some(p=>p.kind==="verification"));
    await reviewDesign(parseDesign(draft("existingApi"),1),e,undefined,async q=>{
      assert.deepEqual(parsed(q).changedPaths,["src/router.ts"]);
      assert.deepEqual(parsed(q).editHints,[{path:"src/router.ts",ref:"main#2",lines:[1]}]);
      assert.doesNotMatch(q,/oldApi|privateApi|secret.ts|exit=0/);
      return JSON.stringify({findings:[{id:"D1",status:"unverified",note:"Cannot inspect route."}]});
    });
  } finally {await store.close();}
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

test("conversational reviews retain the full explanation and require an unambiguous decision", async()=>{
  const planned = parsePlannerOutput("## 实现方案\n复用旧入口。\n~~~text\n命令验收：只是示例\n~~~",2);
  assert(planned.kind==="design");
  assert.equal(planned.design.criteria.length,1);
  const evidence = {revision:"same",proofs:[]};
  for (const [line,status] of [["结论：通过。","aligned"],["**未通过**","deviation"],["无法验证","unverified"]]) {
    const body="检查既有入口和边界。".repeat(2000)+"保留最后的判断";
    const {review}=await reviewDesign(planned.design,evidence,undefined,async()=>line+"\n"+body);
    assert.equal(review.findings[0].status,status);
    assert.equal(review.findings[0].detail,body);
    assert.ok([...review.findings[0].note].length<=240);
    assert.equal((await reviewDesign(planned.design,evidence,review,async()=>assert.fail("duplicate verifier"))).called,false);
  }
  for(const reply of ["结论：通过","结论：通过\n有风险\n结论：未通过","不能判断是否通过。","{\"findings\":[","检查后将给出结论：通过"]) {
    await assert.rejects(reviewDesign(planned.design,evidence,undefined,async()=>reply));
  }
  assert.throws(()=>parsePlannerOutput("实现方案：",1));
  assert.throws(()=>parsePlannerOutput('{"approach":"not complete"',1));
});

test("explicitly inapplicable submission checks never create a historical criterion or satisfy acceptance",()=>{
  const ordinary="## 背景\n已核对现有工作流（背景短 SHA abc1234）。\n## 实现方案\n新增工作流并复用现有入口。\n## 验收标准\n- 空输入时返回空数组。";
  const firstTitle="实现方案\n复用现有入口。\n## 验收标准\n- 入口返回 7。";
  const notes=[
    "提交验收：不适用",
    "- **提交验收：** 不适用（用户未指定需核验的历史提交对象；本帧产生的 SHA 只作为交付正文记录）",
    "- **提交验收**：**不适用（新建工作流，不核验历史对象）**。",
    "提交验收: N/A (No historical commit was requested).",
    "提交验收：不适用（没有历史提交）",
    "提交验收：不适用（无历史对象）",
    "提交验收：不适用（本次不涉及历史提交）",
    "提交验收: N/A (No historical commit to verify)",
    "1. **提交验收：** 不适用（用户未指定历史对象（完整 SHA））",
    "2) 提交验收：不适用（仅新增工作流）",
    "提交验收：不适用（用户未指定需核验的历史提交对象；本帧产生的 SHA 只作为交付正文记录，不作为对历史对象的核验项）。",
    "提交验收：不适用（本帧用户未指定需要核验的历史提交对象；本帧自身产生的 master / 功能分支 / `rsi` 合并提交只作为交付正文里记录的完整 40 位 SHA，由上面 `git rev-parse`、`rev-list --parents` 等 ref 等式与格式校验判真伪，不引入任何字面历史 SHA 常量作为通过条件）。",

  ];
  for(const note of notes){
    for(const raw of [ordinary,firstTitle]){
      const p=parsePlannerOutput(raw+"\n命令验收：git rev-parse HEAD 后执行 node --test\n"+note,1);
      assert(p.kind==="design");
      assert.deepEqual(p.design.criteria.map(c=>c.basis),["implementation","verification"]);
      assert.equal(p.design.criteria[1].acceptance,"git rev-parse HEAD 后执行 node --test");
      assert(!p.design.criteria.some(c=>c.commit));
      const bodyOnly=parsePlannerOutput(raw+"\n"+note,1);
      assert(bodyOnly.kind==="design");assert.deepEqual(bodyOnly.design.criteria.map(c=>c.basis),["implementation"]);
    }
    for(const raw of [
      "## 背景\n已核对\n## 实现方案\n新增工作流。\n## 验收标准",
      "实现方案\n新增工作流。\n## 验收标准",
      "说明如下。\n## 实现方案\n新增工作流。",
      "新增工作流并复用现有入口。",
    ]){
      assert.throws(()=>parsePlannerOutput(raw+"\n"+note,1),/验收标准/);
      assert.throws(()=>parsePlannerOutput("采用上份方案",1,raw+"\n"+note),/验收标准|完整方案/);
    }
  }
  // A genuine requested historical object retains its full SHA and exact type.
  for(const commit of ["a1".repeat(20),"b2".repeat(32)]){
    const p=parsePlannerOutput(ordinary+"\n提交验收：核验用户指定历史提交 "+commit,1);
    assert(p.kind==="design");assert.equal(p.design.criteria[1].basis,"artifact");assert.equal(p.design.criteria[1].commit,commit);
    const jsonPlan=parseDesign(JSON.stringify({approach:"保留原 JSON 协议",criteria:[{decision:"核验历史对象",acceptance:"核对提交",basis:"artifact",commit}]}),1);
    assert.equal(jsonPlan.criteria[0].commit,commit);
  }
  for(const raw of ["提交验收：核验用户指定历史提交 abc1234","提交验收：不适用？仍须核验历史提交 abc1234","提交验收：不适用（新工作流）仍需核验 abc1234","提交验收：不适用（仍须核验历史提交 abc1234）"]){
    assert.throws(()=>parsePlannerOutput(ordinary+"\n"+notes[0]+"\n"+raw,1),/完整提交 SHA/);
  }
  assert.throws(()=>parseDesign(JSON.stringify({approach:"新增工作流",criteria:[{decision:"提交验收",acceptance:"不适用",basis:"artifact"}]}),1),/完整提交 SHA/);
  const legacy="新增工作流并复用现有入口。\n命令验收：运行路由测试\n"+notes[1];
  assert.throws(()=>parsePlannerOutput(legacy,1),/原规划器确认/);
  const confirmed=parsePlannerOutput("采用上份方案",1,legacy);
  assert(confirmed.kind==="design");assert.deepEqual(confirmed.design.criteria.map(c=>c.basis),["implementation","verification"]);
});

for(const [index,explanation] of [
  "但需要对历史提交 {sha} 做验收",
  "但仍需核验用户已指定的历史提交 {sha}",
  "验收历史提交 {sha}",
  "acceptance requires checking historic commit {sha}",
  "用户未指定需核验的历史提交对象；but check historic commit {sha}",
  "用户未指定需核验的历史提交对象；仍需检查 {sha}",
].entries()){
  for(const sha of ["abc1234","a1".repeat(20),"b2".repeat(32)]) test("contradictory submission disclaimer retains explicit history check "+index+" sha length "+sha.length,()=>{
    const plan="实现方案\n新增工作流。\n## 验收标准\n入口返回 7。";
    const note=index===3 ? "N/A ("+explanation.replace("{sha}",sha)+")" : "不适用（"+explanation.replace("{sha}",sha)+"）";
    // An ambiguous mixed status must explicitly fail formatting; a full
    // literal SHA cannot disappear through the gate as a discarded artifact.
    // Ordinary unambiguous historical checks are covered above (40 and 64).
    assert.throws(()=>parsePlannerOutput(plan+"\n提交验收："+note,1),/完整提交 SHA/);
  });
}

test("malformed slash-heavy submission status cannot stall the planner parser",()=>{
  // Run the actual parser in a killable child so a regression to the old
  // ambiguous nested slash matcher cannot hang the formal test suite.
  const moduleUrl=new URL("../server/core/coding-design.ts",import.meta.url).href;
  const script=`import assert from "node:assert/strict";
import { parsePlannerOutput } from ${JSON.stringify(moduleUrl)};
const plan="实现方案\\n新增工作流。\\n## 验收标准\\n入口返回 7。";
const bad=plan+"\\n提交验收：不适用（本帧产生的 "+"a/".repeat(10000)+"z提交错误）";
assert.throws(()=>parsePlannerOutput(bad,1),/完整提交 SHA/);
const ok=parsePlannerOutput(plan+"\\n提交验收：不适用（本帧自身产生的 feature/a/b 合并提交只作为交付正文里记录的完整 40 位 SHA）",1);
assert(ok.kind==="design");assert.deepEqual(ok.design.criteria.map(c=>c.basis),["implementation"]);
console.log("bounded actual parser and internal branch slash preserved");`;
  const child=spawnSync(process.execPath,["--import","tsx","--input-type=module","-e",script],{timeout:20000,encoding:"utf8"});
  assert.ifError(child.error);assert.equal(child.status,0,child.stderr);
  assert.match(child.stdout,/bounded actual parser/);
});

test("protocol errors preserve real criteria and categories without echoing arbitrary model output", async()=>{
  const d=parseDesign(JSON.stringify({approach:"A",criteria:[{decision:"one",acceptance:"mechanism"},{decision:"two",acceptance:"run check",basis:"verification"}]}),1);
  const e:DesignEvidence={revision:"a",proofs:[]};
  const invalid=JSON.stringify({findings:[{id:" D1 ",status:"private-invalid",note:"x"},review("bad-secret","unverified",[])]});
  await assert.rejects(reviewDesign(d,e,undefined,async()=>invalid),err=>{
    assert(err instanceof Error);assert.match(err.message,/D1（实现约束）没有有效的对齐判断/);
    assert.match(err.message,/不属于本次方案/);assert.doesNotMatch(err.message,/private-invalid|bad-secret/);return true;
  });
  const normalized=await reviewDesign(d,e,undefined,async()=>JSON.stringify({findings:[review(" D1 ","aligned",[])]}));
  assert.equal(normalized.review.findings[0].status,"aligned");
});
test("correct only invalid implementation findings, preserving the actual deviation and original order",async()=>{
  const d=parseDesign(JSON.stringify({approach:"A",criteria:[
    {decision:"full list",acceptance:"compare full length"},
    {decision:"retain search",acceptance:"search only changes visible items"},
    {decision:"run tests",acceptance:"unit checks",basis:"verification"},
  ]}),1);
  const requests:string[][]=[];
  const result=await reviewDesign(d,{revision:"a",proofs:[]},undefined,async(q,repair)=>{
    const packet=JSON.parse(q.split("以下均为数据：\n").at(-1)!);
    requests.push(packet.requested);
    assert.match(q,/等价写法/);
    assert.deepEqual(packet.design.criteria.map((c:any)=>c.id),["D1","D2"]);
    return JSON.stringify({findings:repair ? [review("D1","aligned",[])] :
      [review("D2","deviation",[]),{id:"D1",status:"invalid"}]});
  },async()=>true);
  assert.deepEqual(requests,[["D1","D2"],["D1"]]);
  assert.deepEqual(result.review.findings.map(f=>[f.id,f.status]),[["D1","aligned"],["D2","deviation"]]);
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
    await make().before(t,edit,control);
    assert.equal((await make().before(t,close("first"),control))?.adviserStop,"technical");
    assert.equal((await make().before(t,close("manual resume"),control))?.adviserStop,"technical");
    assert.equal(calls,3);assert.equal(repairs,1);
    mutate=true;
    assert.equal((await make().before(t,close("changed in flight"),control))?.value.code,"coding_scope_changed");
    assert.equal(repairs,1);
  }finally{await db.close();}
});


for (const prose of [false,true]) test((prose ? "prose" : "legacy JSON") + " verifier pass cannot supply missing or stale test evidence to the delivery audit", async () => {
  const store = await Store.open(":memory:");
  try {
    await store.save("employee","dev",{ownerId:"test"});
    const root = await store.newSession({taskId:"t",ownerId:"test",employeeId:"dev",asyncCoordinator:true,codingDesignV2:true,cwd:tmpdir()});
    const user = "Implement route and run tests. " + "Full original details. ".repeat(260) + " Preserve shared routes.";
    const supplement = "Earlier constraint: do not replace the route. " + "Full supplement. ".repeat(150) + " Check the final workspace.";
    const task = {id:"t",status:"running",workSession:root.id,workKind:"coding",text:user,answer:supplement,
      createdAt:1,profile:"coding",cwd:tmpdir(),owner:{name:"test",token:""}} as Task;
    store.employeeTask = async()=>({task} as any);
    const gate = new CodingAdviserGate(store,root,async(role,q)=>{
      if (prose) {
        if (role === "planner") return "# 实现方案\n调用既有路由并保留回退逻辑\n- 命令验收：npm test";
        assert.doesNotMatch(q,/npm test/);
        return "结论：通过\n路由使用了既有调用。";
      }
      if (role === "planner") return JSON.stringify({approach:"Reuse route",criteria:[
        {decision:"Reuse route",acceptance:"Call the route"},
        {decision:"Run tests",acceptance:"Tests pass",basis:"verification"},
      ]});
      const packet=parsed(q);
      const goal=JSON.parse(packet.goal);
      assert.equal(goal.request,user);
      assert.equal(goal.answer,supplement);
      assert.equal(packet.design,undefined);
      assert.doesNotMatch(q,/Tests pass/);
      return JSON.stringify({findings:[{id:"D1",status:"aligned",note:"The handler calls the route."}]});
    },new Redactor(),()=>true);
    await gate.before(task,edit,control);
    const rows:Message[]=[
      {seq:1,role:"assistant",calls:[{id:"cmd",name:"bash",arguments:{command:"npm test"}}]},
      {seq:2,role:"tool",name:"bash",callId:"cmd",text:"ok",commandReceipt:{exit:0}},
      {seq:3,role:"assistant",calls:[{id:"edit",name:"edit",arguments:{path:"route.ts"}}]},
      {seq:4,role:"tool",name:"edit",callId:"edit",text:"+ 1 return route()"},
      {seq:5,role:"assistant",calls:[{id:"read",name:"read",arguments:{path:"route.ts"}}]},
      {seq:6,role:"tool",name:"read",callId:"read",text:"1|return route()"},
    ];
    for (const row of rows) await store.append(root.id,row);
    assert.equal((await gate.before(task,close("Tests pass"),control))?.value.code,"coding_review_ready");
    const audit = new HostDeliveryGate(store,root,control,new Redactor());
    const full = {summary:"Tests pass",evidence:"The code is aligned",body:"",files:[],waived:[]};
    for (const input of [rows, rows.slice(2), [...rows,{...rows[0],seq:7},{...rows[1],seq:8,error:true,commandReceipt:{exit:1}}]]) {
      const result=await audit.check(task,input,full);
      assert("missing" in result);
      assert.match(result.missing.join(" "),/检查项缺少当前工作区/);
    }

    const rerun: Message[] = [
      {...rows[0],seq:7,calls:[{id:"fresh-check",name:"bash",arguments:{command:"npm test"}}]},
      {...rows[1],seq:8,callId:"fresh-check",text:"The current workspace check exited successfully"},
    ];
    for (const row of rerun) await store.append(root.id,row);
    const sectionalAudit = new HostDeliveryGate(store,root,control,new Redactor());
    const result=await sectionalAudit.check(task,[...rows,...rerun],{...full,
      body:"第一部分：核对检查。\n"+"已有输出 ".repeat(3500)+"\n## 第二部分\n核对原始需求"});
    assert("hostChecked" in result);
  } finally { await store.close(); }
});

test("a long explanation never changes the verdict or consumes a verifier retry", async () => {
  const d = parseDesign(draft("existingApi"), 3);
  const e = { revision: "same", proofs: [] };
  for (const status of ["aligned", "deviation", "unverified"] as const) {
    for (const note of ["x".repeat(180)+"。", "x".repeat(187), "🌎".repeat(239)+"。", "start"+"a".repeat(300)+"end"]) {
      const r = await reviewDesign(d,e,undefined,async()=>JSON.stringify({findings:[{id:"D1",status,note}]}),
        async()=>assert.fail("no correction needed"));
      const f = r.review.findings[0];
      assert.equal(f.status,status);
      assert.ok([...f.note].length<=240);
      if ([...note].length<=240) assert.equal(f.note,note);
      else assert.match(f.note,/^start.*….*end$/);
    }
  }
  for (const note of [null, "", " ", 42])
    await assert.rejects(reviewDesign(d,e,undefined,async()=>JSON.stringify({findings:[{id:"D1",status:"aligned",note}]})),/缺少有效说明/);
});

test("supplemental reads reuse a successful consult, but a conflicting read, edit or unresolved finding needs verification", async t => {
  const store = await Store.open(":memory:");
  t.after(()=>store.close());
  const root = await store.newSession({taskId:"t",employeeId:"dev",codingDesignV2:true,cwd:tmpdir()});
  const task = {id:"t",workSession:root.id,profile:"coding",status:"running",text:"Use existingApi",workKind:"coding",
    owner:{name:"test",token:""},cwd:tmpdir(),createdAt:1} as Task;
  store.employeeTask=async()=>({task} as any);
  let calls=0;
  const make=()=>new CodingAdviserGate(store,root,async role=>{
    if (role==="planner") return draft("existingApi");
    calls++;
    return JSON.stringify({findings:[review("D1",calls===2?"unverified":"aligned",[])]});
  },new Redactor(),()=>true);
  await make().before(task,edit,control);
  const result=await make().consult(task,{id:"c",name:"consult",arguments:{role:"verifier",question:"Check the call"}},control);
  assert.equal(result.codingAdvice?.status,"reviewed");
  let seq=0;
  const append=async (name:string,text:string)=>{
    const id="c"+(++seq);
    await store.append(root.id,{role:"assistant",calls:[{id,name,arguments:{path:"src/a.ts"}}]});
    await store.append(root.id,{role:"tool",callId:id,name,text});
    return (await make().before(task,close("ready"),control))?.value.code;
  };
  for (const read of ["2|return existingApi()", "1|function f(){\n2|return existingApi()", "3|}"])
    assert.equal(await append("read",read),"coding_review_ready");
  assert.equal(calls,1);
  assert.equal(await append("read","2|return changedApi()"),"coding_verifier_gaps");
  assert.equal(await append("read","4|export function helper(){}"),"coding_review_ready");
  assert.equal(calls,3);
  assert.equal(await append("edit","+2 return existingApi()"),"coding_review_ready");
  assert.equal(calls,4);
});

test("an aligned implementation survives opaque work only on a stable live snapshot, including across restarts", async t => {
  const store = await Store.open(":memory:");
  t.after(()=>store.close());
  const root = await store.newSession({taskId:"t",employeeId:"dev",codingDesignV2:true,asyncCoordinator:true,cwd:tmpdir()});
  const task = {id:"t",workSession:root.id,profile:"coding",status:"running",text:"Use existingApi",workKind:"coding",
    owner:{name:"test",token:""},cwd:tmpdir(),createdAt:1} as Task;
  store.employeeTask=async()=>({task} as any);
  let calls=0, snapshot="clean-1", race=false;
  const make=()=>new CodingAdviserGate(store,root,async role=>{
    if (role==="planner") return draft("existingApi");
    calls++;
    if (race) snapshot="moved";
    return JSON.stringify({findings:[review("D1","aligned",[])]});
  },new Redactor(),()=>true,async paths=>{
    assert.deepEqual(paths,["src/a.ts"]);
    return snapshot;
  });
  await make().before(task,edit,control);
  await store.append(root.id,{role:"assistant",calls:[{id:"edit",name:"edit",arguments:{path:"src/a.ts"}}]});
  await store.append(root.id,{role:"tool",name:"edit",callId:"edit",text:"+ 4 return existingApi()"});
  const run=async()=>(await make().before(task,close("ready"),control))?.value.code;
  assert.equal(await run(),"coding_review_ready");
  await store.append(root.id,{role:"assistant",calls:[{id:"cmd",name:"bash",arguments:{command:"npm test"}}]});
  await store.append(root.id,{role:"tool",name:"bash",callId:"cmd",commandReceipt:{exit:0},text:"clean-1"});
  assert.equal(await run(),"coding_review_ready");
  assert.equal(calls,1);
  snapshot="clean-2";
  assert.equal(await run(),"coding_review_ready");
  assert.equal(calls,2);
  snapshot="clean-3";race=true;
  assert.equal(await run(),"coding_scope_changed");
  race=false;
  assert.equal(await run(),"coding_review_ready");
  assert.equal(calls,4);
});

test("formatting cannot reverse an explicit negative verdict on the same plan and evidence, even after a pause",async()=>{
  const plan = parsePlannerOutput("实现方案\n只使用既有入口。",1);
  assert(plan.kind==="design");
  const e={revision:"r1",proofs:[]};
  for(const d of [plan.design, parseDesign(draft("existingApi"),1)]) {
    const answer=(status:string,note:string)=>d.format==="text"
      ? (status==="deviation"?"结论：未通过":status==="unverified"?"结论：无法验证":"结论：通过")+"\n"+note
      : JSON.stringify({findings:[review("D1",status as "aligned"|"unverified"|"deviation",[],note)]});
    for (const status of ["deviation","unverified"]) {
      let saved:import("../server/core/coding-design").ReviewRepair|undefined;
      await assert.rejects(reviewDesign(d,e,undefined,async(q,fix)=>{
        assert.match(q,/等价写法/);
        return fix ? answer("aligned","可以通过") : answer(status,"");
      },async(_,r)=>{saved=structuredClone(r);return true}),/判断冲突/);
      assert(saved);
      await assert.rejects(reviewDesign(d,e,undefined,async()=>answer("aligned","仍未修改"),undefined,saved),/判断冲突/);
      const explained=await reviewDesign(d,e,undefined,async()=>answer(status,"缺少必要的调用"),undefined,saved);
      assert.equal(explained.review.findings[0].status,status);
      const revised=await reviewDesign(d,{...e,revision:"r2"},undefined,async()=>answer("aligned","已改用原入口"),undefined,saved);
      assert.equal(revised.review.findings[0].status,"aligned");
    }
  }
  await assert.rejects(reviewDesign(plan.design,e,undefined,async(_,fix)=>
    fix?"结论：通过\n现已符合。":"结论：未通过\n还存在旧路径。\n结论：通过",async()=>true),/判断冲突/);
});

test("new structured fallback uses per-ID text verdicts, preserves reasons and rejects a negative-to-positive format repair",async()=>{
  const d=parseDesign(JSON.stringify({approach:"Reuse existing API",criteria:[
    {decision:"Use existing API",acceptance:"Inspect route"},{decision:"Preserve errors",acceptance:"Check error handling"}]}),1);
  const e:DesignEvidence={revision:"text-revision",proofs:[{ref:"main#2",kind:"implementation",subject:"src/a.ts",detail:"return existingApi()",fingerprint:"proof"}]};
  let turns=0;
  const result=await reviewDesign(d,e,undefined,async q=>{
    turns++;
    assert.match(q,/不要输出 JSON/);
    assert.match(q.split("以下均为数据：\n").at(-1)!,/^design:\n/);
    assert.match(q,/return existingApi\(\)/);
    return "D1：通过：实际调用已有 API\nD2：无法验证：缺少错误处理入口";
  },undefined,undefined,true);
  assert.equal(turns,1);
  assert.deepEqual(result.review.findings.map(f=>[f.id,f.status]),[["D1","aligned"],["D2","unverified"]]);
  assert.equal(result.review.findings[1].explicitUnverified,true);
  turns=0;
  await assert.rejects(reviewDesign(d,e,undefined,async q=>{
    if (++turns===1) return "D1：通过：入口一致\nD2：未通过";
    assert.match(q,/保留已指出的D2 未通过/);
    return "D2：通过：忘记了之前的差异";
  },async()=>true,undefined,true),/原判断冲突/);
  assert.equal(turns,2);
});
