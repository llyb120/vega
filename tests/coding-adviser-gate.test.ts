import { fixturePacket, fixtureReview } from "./model-text-fixture";
import { readAdvisorPacket, readVerifierPacket } from "./advisor-packet-fixture";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ProviderError } from "../server/core/provider";
import { Catalog } from "../server/core/catalog";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { MCP } from "../server/core/mcp";
import { checkArgs, employeeTools } from "../server/core/public-tools";
import { Engine, independentRecon } from "../server/core/engine";
import { CODING_ADVISER_GATE_KIND, Store } from "../server/core/store";
import { Subscriptions } from "../server/core/subscriptions";
import { CodingAdviserGate, codingAdviserScope, isDirectoryProbe, currentCodingDesign, resumeInterruptedVerification } from "../server/core/coding-adviser-gate";
import { upgradeStoredAdvice } from "../server/core/coding-adviser-history";
import { designEvidence, parsePlannerOutput } from "../server/core/coding-design";
import { recordPhaseInBrief } from "../server/core/phase-context";
import { reviewAnswer } from "../server/core/delivery-review";
import { readFlowCalls } from "../server/core/flow-calls";
import { Redactor } from "../server/core/util";
import type { Task } from "../server/core/employee";
import type { Call } from "../server/core/store";

const call = (name: string, args: Record<string, any> = {}): Call => ({ id: name, name, arguments: args });
const proposal = () => call("task_complete", { summary:"已修改样例并回读确认。", evidence:"以当前文件内容为准。" });
async function unit(f: (gate: CodingAdviserGate, task: Task, store: Store, id:string, calls:string[], make:()=>CodingAdviserGate) => Promise<void>,
  decide: (role:string) => string = (role:string) => role === "planner" ? "先修改再回读。" : "通过\n核实了当前范围。") {
  const store = await Store.open(":memory:");
  try {
    const root = await store.newSession({ taskId:"t", employeeId:"e" });
    const t = { id:"t", workSession:root.id, status:"running", profile:"lightweight", text:"fixture", createdAt:1, cwd:"/tmp", owner:{token:"",name:"fixture"} } as Task;
    store.employeeTask = async () => ({task:t} as any);
    const calls:string[] = [];
    const make = () => new CodingAdviserGate(store,root,async role => { calls.push(role); return decide(role); },
      new Redactor(), p => p.endsWith(".ts"));
    await f(make(), t, store, root.id, calls, make);
  } finally { await store.close(); }
}
const signal = new AbortController().signal;

test("explicit work kind is semantic, not the tool or lightweight model", () => unit(async(g,t,_s,_id,roles)=>{
  t.workKind = "general";
  assert.equal(await g.before(t,[call("write",{path:"temporary-helper.ts"})],signal), undefined);
  assert.equal(await g.before(t,[proposal()],signal), undefined);
  assert.equal((await g.before(t,[call("consult",{role:"planner"})],signal))?.value.code,"adviser_host_managed");
  assert.deepEqual(roles, []);
}));
test("only coding actions require planning after work classification", async()=>{
  await unit(async(g,t,_s,_id,roles)=>{
    assert.equal((await g.before(t,[call("bash",{command:"python3 task.py"})],signal))?.value.code,"task_kind_needed");
    assert.equal(await g.before(t,[call("bash",{command:"python3 task.py",_workKind:"coding"})],signal),undefined);
    assert.equal(await g.before(t,[call("bash",{command:"npm run build"})],signal),undefined);
    assert.equal(await g.before(t,[proposal()],signal),undefined);
    assert.deepEqual(roles,[]);
  });
  for (const action of [call("delegate",{scene:"coding"}),call("edit",{path:"x.ts"})])
    await unit(async(g,t,_s,_id,roles)=>{
      assert.equal((await g.before(t,[action],signal))?.value.code,"coding_plan_ready");
      assert.deepEqual(roles,["planner"]);
    });
});
test("verify the current implementation once per unchanged plan, reopen after edits or scope change; late results do not authorize completion", () => unit(async(g,t,s,id,roles,make)=>{
  t.workKind = "coding";
  assert.equal(await g.before(t,[call("read")],signal),undefined);
  assert.equal((await g.before(t,[call("edit",{path:"src/a.ts"})],signal))?.value.code, "coding_plan_ready");
  assert.equal(await g.before(t,[call("write")],signal),undefined);
  await s.append(id,{role:"tool",name:"write",text:"ok"});
  assert.equal((await g.before(t,[call("bash"),proposal()],signal))?.value.code,"coding_verify_after_work");
  assert.equal((await g.before(t,[proposal()],signal,true))?.value.code,"coding_verify_pending");
  assert.equal((await g.before(t,[proposal()],signal))?.value.code,"coding_review_ready");
  assert.equal((await make().before(t,[proposal()],signal))?.value.code,"coding_review_ready");
  await s.append(id,{role:"tool",name:"edit",text:"ok"});
  assert.equal((await g.before(t,[proposal()],signal))?.value.code,"coding_review_ready");
  t.revision = 2;
  assert.equal(await g.before(t,[call("read")],signal),undefined);
  assert.equal((await g.before(t,[call("edit",{path:"src/a.ts"})],signal))?.value.code,"coding_plan_ready");
  const ctl = new AbortController(); ctl.abort();
  await assert.rejects(g.before(t,[proposal()],ctl.signal));
  assert.deepEqual(roles,["planner","verifier","verifier","planner"]);
}));
test("general label cannot skip repository source edits; UI polish closes its own loop without advisers", async()=>{
  for (const action of [call("edit",{path:"src/main.ts"}), call("write",{path:"lib/main.ts"})])
    await unit(async(g,t,_s,_id,roles)=>{
      t.workKind="general";
      assert.equal((await g.before(t,[action],signal))?.value.code,"coding_plan_ready");
      assert.deepEqual(roles,["planner"]);
    });
  for (const uiAction of [call("ui_polish_agent"), call("delegate",{scene:"ui_polish",task:"调整页面样式"})])
    await unit(async(g,t,_s,_id,roles)=>{
      assert.equal(await g.before(t,[uiAction],signal), undefined);
      t.workKind="coding";
      assert.equal(await g.before(t,[uiAction],signal), undefined);
      assert.deepEqual(roles,[]);
    });
});
test("changed scope or cancellation while the adviser is running never authorizes a stale write or delivery", async () => {
  await unit(async(_g,t,store,id) => {
    t.workKind="coding";
    const session=await store.session(id); let mode="plan"; const ctl=new AbortController();
    const gate=new CodingAdviserGate(store,session,async role=>{
      if (mode==="mutate") t.revision=(t.revision||0)+1;
      if (mode==="cancel") ctl.abort();
      return role==="planner"?"先核实范围。":"通过\n基于原范围。";
    },new Redactor(),()=>true);
    const edit = call("edit",{path:"src/main.ts"});
    await gate.before(t,[edit],signal); mode="mutate";
    assert.equal((await gate.before(t,[proposal()],signal))?.value.code,"coding_scope_changed");
    mode="cancel"; await assert.rejects(gate.before(t,[edit],ctl.signal));
  });
});
test("explicit verifier gaps do not grant completion or spend on an identical retry", () => unit(async(g,t,_s,_id,roles)=>{
  t.profile = "coding"; await g.before(t,[call("edit",{path:"a.ts"})],signal);
  for (let i=0;i<2;i++) assert.equal((await g.before(t,[proposal()],signal))?.value.code, "coding_verifier_gaps");
  assert.deepEqual(roles,["planner","verifier"]);
},role=>role === "planner" ? "先改后测" : "未通过\n缺当前提交的测试回执"));

const historicDesign=({approach:"复用工作区已有 API，不维护第二套路由。",criteria:[{decision:"实现 result() 时调用现有 existingApi()，不另走平行实现。",acceptance:"实现结构展示调用 existingApi，结果为 7。"}]});
const designAnswer = historicDesign.approach+"\n"+historicDesign.criteria[0].decision+"："+historicDesign.criteria[0].acceptance;
const finding=(status:string,_ref:string,note:string)=>(status==="aligned"?"通过":status==="deviation"?"未通过":"无明确结论")+"\n"+note;
const unpack=(q:string)=>readVerifierPacket(q);
const sample=(wrong:boolean)=>"function existingApi(){return 7}\n"+"function parallelApi(){return 7}\n"+"export function result(){return "+(wrong?"parallelApi()":"existingApi()")+"}\n";
test("legacy advice retains complete decisions and a malformed revision cannot replace it", async () => {
  const criterion = {decision:"a".repeat(512)+"尾", acceptance:"b".repeat(320)+"末", basis:"implementation"};
  const large = JSON.stringify({approach:"示例".repeat(360), criteria:[criterion]});
  const saved = upgradeStoredAdvice({legacyPlan:large} as {legacyPlan?:string;design?:import("../server/core/coding-design").Design});
  assert.ok(saved.design?.approach.includes(criterion.decision+"："+criterion.acceptance));
  const more = {approach:"large ".repeat(3000)+"end",criteria:Array(12).fill(criterion)};
  const full = upgradeStoredAdvice({legacyPlan:JSON.stringify(more)} as typeof saved);
  assert.ok(full.design?.approach.startsWith(more.approach));
  assert.equal(full.design?.approach.split(criterion.decision).length,13);
  assert.throws(()=>parsePlannerOutput(JSON.stringify(more),2));
  const store = await Store.open(":memory:");
  try {
    const root = await store.newSession({taskId:"a",employeeId:"b",asyncCoordinator:true,codingDesignV2:true});
    const task: Task = {id:"a",workSession:root.id,workKind:"coding",status:"running",text:"test",
      createdAt:1,profile:"lightweight",cwd:"/tmp",owner:{token:"",name:"fixture"}};
    store.employeeTask=async()=>({task} as any);
    const calls:boolean[]=[];
    let answer=saved.design!.approach;
    const g = new CodingAdviserGate(store, root, async(role,q,_signal,repair)=>{
      assert.equal(role,"planner");
      calls.push(!!repair);
      assert.equal(repair,false);
      return answer;
    },new Redactor(),()=>true);
    const plan=()=>g.consult(task,call("consult",{role:"planner",question:"给出方案"}),signal);
    assert.equal((await plan()).value.designRevision,1);
    assert.deepEqual(calls,[false]);
    const accepted=await currentCodingDesign(store,root,task);
    assert(accepted);
    assert.equal(accepted.revision,1);
    assert.ok(accepted.approach.includes(criterion.decision));
    assert.ok(accepted.approach.includes(criterion.acceptance));
    answer=JSON.stringify({approach:"private-sentinel",criteria:[{decision:"one"}]});
    const invalid=await plan();
    assert(invalid.error && invalid.stop);
    assert.match(invalid.value.reason,/自然语言/);
    assert.doesNotMatch(invalid.value.reason,/private-sentinel/);
    assert.deepEqual(calls,[false,false]);
    assert.deepEqual(await currentCodingDesign(store,root,task),accepted);
  } finally { await store.close(); }
});

test("plain advice needs no confirmation and verifier retries use only the user goal", async () => {
  const store=await Store.open(":memory:");
  try {
    const root=await store.newSession({taskId:"a",employeeId:"b",asyncCoordinator:true,codingDesignV2:true});
    const task:Task={id:"a",workSession:root.id,workKind:"coding",status:"running",text:"实现路由",
      createdAt:1,profile:"lightweight",cwd:"/tmp",owner:{token:"",name:"fixture"}};
    store.employeeTask=async()=>({task} as any);
    const raw="复用现有路由，空输入返回空数组。\n- 命令验收：npm test -- *.test.ts\n浏览器验收：检查空态";
    const calls:string[]=[];
    const gate=new CodingAdviserGate(store,root,async(role,question,_signal,repair)=>{
      calls.push(role+(repair?"-clarify":""));
      if(role==="planner") {
        assert.equal(repair,false);
        return {text:raw,phaseSession:"origin"};
      }
      assert.doesNotMatch(question,/npm test|检查空态|空输入返回空数组/);
      assert.equal(JSON.parse(unpack(question).goal).request,task.text);
      return repair?"结论：未通过。路由返回了空对象。":"尚未明确给出结论。";
    },new Redactor(),()=>true);
    const action=call("consult",{role:"planner",question:"规划路由"});
    const accepted=await gate.consult(task,action,signal);
    assert.equal(accepted.value.designRevision,1);
    assert.match(accepted.value.plan,/npm test -- \*\.test\.ts/);
    assert.deepEqual((await currentCodingDesign(store,root,task))!.criteria.map(c=>c.basis),
      ["implementation","verification","browser"]);
    const result=await gate.before(task,[proposal()],signal);
    assert.equal(result?.value.code,"coding_verifier_gaps");
    assert.match(result?.value.reason,/空对象/);
    assert.equal((await gate.before(task,[proposal()],signal))?.value.code,"coding_verifier_gaps");
    assert.deepEqual(calls,["planner","verifier","verifier-clarify"]);
  } finally {await store.close();}
});

test("legacy resume after failed verifier and failed planner restores the saved design, not the failed proposal", async () => {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store,new Catalog(store,new Subscriptions(store,"")),new Chrome(store,new ChromeBridge(),""));
  engine.employee.closed=true;
  try {
    const employee=(await engine.employee.create({name:"fixture"},"owner")).id;
    const emp=await engine.employee.for(employee);
    await emp.updateProfile(p => { p.deliveryReviewEnabled = true; });
    const {value:{id}}=await emp.execute("",{action:"add",kind:"todo",text:"实现示例",workKind:"coding"});
    const root=await store.newSession({taskId:id,ownerId:"owner",employeeId:employee,asyncCoordinator:true,codingAdvisersV1:true,codingDesignV2:true});
    const user="保留原始输入，用户原文也可能提到上次结果。";
    await emp.update(s=>{ Object.assign(emp.task(s,id),{workSession:root.id,status:"failed",revision:2,answer:user}); });
    const task=(await emp.findTask(id))!;
    const scope=codingAdviserScope(task);
    const design={...historicDesign,revision:3};
    await store.save(CODING_ADVISER_GATE_KIND,root.id,{kind:"coding",framePlan:true,plan:scope,design});
    let answer=user;
    const input=async()=>store.append(root.id,{role:"user",taskInput:{answer},text:"test resume"});
    await input();
    const fail=async(role:"planner"|"verifier",n:number,oldResume:boolean)=>{
      const request=call("consult",{role,question:"检查"});
      request.id="call"+n;
      await store.append(root.id,{role:"assistant",calls:[request]});
      await store.append(root.id,{role:"tool",name:"consult",callId:request.id,codingGate:true,
        codingAdvice:{role,status:"unavailable",scope},error:true,text:"not available"});
      const text="internal-failure-"+n;
      await store.append(root.id,{role:"assistant",adviserFailure:true,text});
      if (oldResume) {
        answer+="\n同一任务续做，保留原计划与会话；核对已发生的操作，不重做。上次结果：\n"+text;
        await input();
      }
    };
    await fail("verifier",1,true);
    await fail("verifier",2,true);
    await fail("planner",3,false);
    await emp.update(s=>{Object.assign(emp.task(s,id),{answer,result:"internal-failure-3"});});
    assert.equal(await resumeInterruptedVerification(store,employee,{...task,revision:3,answer}),undefined);
    assert.equal(await resumeInterruptedVerification(store,employee,{...task,answer:answer+"真实新要求"}),undefined);
    await emp.control({action:"resume",id},undefined,true,undefined,{source:"ui_control",actorId:"owner"});
    const queued=(await emp.findTask(id))!;
    assert.equal(queued.status,"queued");
    assert.equal(queued.workSession,root.id);
    assert.equal(queued.revision,2);
    assert.equal(reviewAnswer(queued),user);
    assert.match(queued.answer!,/沿用已保存的实现方案 v3/);
    assert.doesNotMatch(queued.answer!,/internal-failure-/);
    assert(!queued.result && !queued.approvedPartial && !queued.deliverable);
    answer=queued.answer!;
    await input();
    await fail("verifier",4,false);
    await emp.update(s=>{Object.assign(emp.task(s,id),{status:"failed",result:"internal-failure-4"});});
    await emp.control({action:"resume",id},undefined,true,undefined,{source:"ui_control",actorId:"owner"});
    assert.equal((await emp.findTask(id))!.answer,answer,"retry reminders must not accumulate");
    await emp.update(s=>{emp.task(s,id).status="running";});
    const live=(await emp.findTask(id))!, roles:string[]=[];
    const make=()=>new CodingAdviserGate(store,root,async(role,q)=>{
      roles.push(role);
      if (role==="planner") return designAnswer;
      assert.equal(unpack(q).design,undefined);
      assert.equal(JSON.parse(unpack(q).goal).answer,user);
      return finding("deviation","","实现使用了另一条路径");
    },new Redactor(),()=>true);
    assert.equal(await make().before(live,[call("read")],signal),undefined);
    const request=call("consult",{role:"planner",question:"请按已有实现修改验收条件"});
    const reuse=await make().consult(live,request,signal);
    assert(reuse.value.reused && reuse.value.designRevision===3 && !reuse.codingAdvice);
    assert.deepEqual(roles,[]);
    const checked=await make().consult(live,call("consult",{role:"verifier",question:"核对原方案"}),signal);
    assert.equal(checked.value.status,"gaps");
    assert.equal(checked.value.findings[0].status,"deviation");
    assert.equal((await make().consult(live,request,signal)).value.designRevision,4);
    assert.deepEqual(roles,["verifier","planner"]);
  } finally { await engine.close(); await store.close(); }
});

const multiSectionPlan = [
  "## 现状核对（已读源码，作为方案依据；含行号）",
  "entry.ts 的 existingApi() 返回 7；现有检查尚未确认基线。",
  "## 实现方案",
  "1. 复用 existingApi()，不新增平行实现。",
  "2. 在测试中覆盖空输入与正常输出；保留旧接口。",
  "## 验收标准（可观察）",
  "- 回读实现，确认 result() 调用 existingApi()。",
  "- 执行测试并记录实际输出，不能把假设当结论。",
].join("\n");

test("a complete outer multi-section planner answer needs no confirmation round", async()=>{
  const result=parsePlannerOutput(multiSectionPlan,1);
  assert.equal(result.kind,"design");
  assert(result.kind==="design");
  assert.equal(result.design.approach,multiSectionPlan);
  const store=await Store.open(":memory:");
  try {
    const root=await store.newSession({taskId:"multi",employeeId:"bot",asyncCoordinator:true,codingDesignV2:true});
    const task:Task={id:"multi",workSession:root.id,workKind:"coding",status:"running",text:"实现路由",
      createdAt:1,profile:"lightweight",cwd:"/tmp",owner:{token:"",name:"fixture"}};
    store.employeeTask=async()=>({task} as any);
    const rounds:boolean[]=[];
    const gate=new CodingAdviserGate(store,root,async(role,_q,_signal,repair)=>{
      assert.equal(role,"planner"); rounds.push(!!repair);
      return {text:multiSectionPlan,phaseSession:"one"};
    },new Redactor(),()=>true);
    const accepted=await gate.consult(task,call("consult",{role:"planner",question:"给出方案"}),signal);
    assert.equal(accepted.value.designRevision,1);
    assert.deepEqual(rounds,[false]);
    assert.equal((await currentCodingDesign(store,root,task))?.approach,multiSectionPlan);
  } finally {await store.close();}
});

// Both forms mirror the reported ordinary new-work plan and its format repair,
// with synthetic requirements. Neither should need a formatting retry.
const submissionNotApplicablePlan=multiSectionPlan+"\n- **提交验收：** 不适用（用户未指定需核验的历史提交对象；本帧产生的 SHA 只作为交付正文记录，不作为对历史对象的核验项）。";
const submissionNotApplicableRepair="实现方案\n复用 existingApi()，不新增平行实现。\n## 验收标准\n- 空输入与正常输出通过真实测试。\n- **提交验收**：不适用（本帧用户未指定需要核验的历史提交对象；本帧自身产生的 master / 功能分支 / `rsi` 合并提交只作为交付正文里记录的完整 40 位 SHA，由上面 `git rev-parse`、`rev-list --parents` 等 ref 等式与格式校验判真伪，不引入任何字面历史 SHA 常量作为通过条件）。";

test("ordinary new-work submission not applicable: two real gate inputs accepted in one planner turn",async()=>{
  for(const text of [submissionNotApplicablePlan,submissionNotApplicableRepair]){
    const store=await Store.open(":memory:");
    try {
      const root=await store.newSession({taskId:"new-work",employeeId:"bot",asyncCoordinator:true,codingDesignV2:true});
      const task:Task={id:"new-work",workSession:root.id,workKind:"coding",status:"running",text:"新增工作流并验证",
        createdAt:1,profile:"lightweight",cwd:"/tmp",owner:{token:"",name:"fixture"}};
      store.employeeTask=async()=>({task} as any);
      const rounds:boolean[]=[];
      const gate=new CodingAdviserGate(store,root,async(role,_q,_signal,repair)=>{
        assert.equal(role,"planner");rounds.push(!!repair);
        return {text,phaseSession:"same-planner"};
      },new Redactor(),()=>true);
      const accepted=await gate.consult(task,call("consult",{role:"planner",question:"制定实现方案"}),signal);
      assert.equal(accepted.value.designRevision,1,JSON.stringify(accepted.value));
      assert.deepEqual(rounds,[false]);
      const design=await currentCodingDesign(store,root,task);
      assert.equal(design?.approach,text);
      assert.deepEqual(design?.criteria.map(c=>c.basis),["implementation"]);
      assert.equal(await gate.before(task,[call("edit",{path:"src/workflow.ts"})],signal),undefined);
      assert.deepEqual(rounds,[false]);
    }finally{await store.close();}
  }
});

test("ordinary submission not applicable: clear absence of historical objects in four common wordings",async()=>{
  for(const note of ["不适用（没有历史提交）","不适用（无历史对象）","不适用（本次不涉及历史提交）","N/A (No historical commit to verify)"]){
    const text="实现方案\n复用 existingApi()。\n## 验收标准\n入口返回 7。\n提交验收："+note;
    const store=await Store.open(":memory:");
    try {
      const root=await store.newSession({taskId:"no-history",employeeId:"bot",asyncCoordinator:true,codingDesignV2:true});
      const task:Task={id:"no-history",workSession:root.id,workKind:"coding",status:"running",text:"新增工作流并验证",
        createdAt:1,profile:"lightweight",cwd:"/tmp",owner:{token:"",name:"fixture"}};
      store.employeeTask=async()=>({task} as any);
      const rounds:boolean[]=[];
      const gate=new CodingAdviserGate(store,root,async(role,_q,_signal,repair)=>{
        assert.equal(role,"planner");rounds.push(!!repair);return {text,phaseSession:"same-planner"};
      },new Redactor(),()=>true);
      const result=await gate.consult(task,call("consult",{role:"planner",question:"制定实现方案"}),signal);
      assert.equal(result.value.designRevision,1,note+JSON.stringify(result.value));
      assert.deepEqual(rounds,[false]);
      assert.deepEqual((await currentCodingDesign(store,root,task))?.criteria.map(c=>c.basis),["implementation"]);
      assert.equal(await gate.before(task,[call("edit",{path:"src/workflow.ts"})],signal),undefined);
    }finally{await store.close();}
  }
});

test("submission not applicable: mixed historical checks never authorize a real worker edit",async()=>{
  const plan="实现方案\n复用 existingApi()。\n## 验收标准";
  for(const text of [
    plan+"\n入口返回 7。\n提交验收：不适用（但需要对历史提交 abc1234 做验收）",
    plan+"\n入口返回 7。\n提交验收：不适用（但需对历史提交 "+"ab".repeat(20)+" 进行核验）",
    plan+"\n1. 提交验收：不适用（仍须核验历史提交 abc1234）",
    plan+"\n1. 提交验收：不适用（仅新增工作流）",
  ]){
    const store=await Store.open(":memory:");
    try {
      const root=await store.newSession({taskId:"mixed",employeeId:"bot",asyncCoordinator:true,codingDesignV2:true});
      const task:Task={id:"mixed",workSession:root.id,workKind:"coding",status:"running",text:"新增工作流并验证",
        createdAt:1,profile:"lightweight",cwd:"/tmp",owner:{token:"",name:"fixture"}};
      store.employeeTask=async()=>({task} as any);
      const rounds:boolean[]=[];
      const gate=new CodingAdviserGate(store,root,async(role,_q,_signal,repair)=>{
        assert.equal(role,"planner");rounds.push(!!repair);
        return {text,phaseSession:"same-planner"};
      },new Redactor(),()=>true);
      const blocked=await gate.before(task,[call("edit",{path:"src/workflow.ts"})],signal);
      assert.equal(blocked?.value.code,"coding_adviser_unavailable");
      assert.equal(blocked?.value.executed,false);
      assert.equal(await currentCodingDesign(store,root,task),undefined);
      assert.deepEqual(rounds,[false]);
    }finally{await store.close();}
  }
});

test("multi-section parser requires explicit outer plan and observable acceptance; rejects decoys",()=>{
  const missing=[
    "## 现状核对\n已读文件\n## 实现方案\n## 验收标准\n测试结果为7",
    "## 现状核对\n已读文件\n## 实现方案\n复用 API\n## 验收标准",
    "## 现状核对\n已读文件\n## 实现方案\n先等待源码\n## 验收标准\n待定",
    "## 现状核对\n已读文件\n> ## 实现方案\n> 改 API\n> 命令验收：npm test",
    "## 现状核对\n已读文件\n- ## 实现方案\n  改 API\n  命令验收：npm test",
    "## 现状核对\n已读文件\n\x60\x60\x60md\n## 实现方案\n改 API\n命令验收：npm test\n\x60\x60\x60",
    "## 现状核对\n<!--\n## 实现方案\n改 API\n命令验收：npm test\n-->",
    "## 现状核对\n已读文件\n## 示例\n### 实现方案\n改 API\n### 验收标准\n看结果",
    "## 现状核对\n已读文件\n    ## 实现方案\n    改 API\n    命令验收：npm test",
    "## 现状核对\n已读文件\n## 实现方案\n改 API\n\x60\x60\x60md\n命令验收：npm test\n\x60\x60\x60",
    "## 现状核对\n已读文件\n## 实现方案\n改 API\n## 验收标准\n> npm test passed",
    "## 现状核对\n已读文件\n## 实现方案\n改 API\n## 验收标准\n测试应通过\n## 待探查\n尚未获取源码",
    "## 现状核对\n已读文件\n## 实现方案\n改 API\n## 验收标准\n测试应通过\n## 拒绝执行\n不具备权限",
    "实现方案\n放行",
    "## 现状核对\n已读文件\n## 实现方案\n现在可以开始修改了\n## 验收标准\n测试应通过",
    "## 现状核对\n已读文件\n## 实现方案\n改 API\n## 验收标准\n测试应通过\n待探查：仍缺规格",
    "## 现状核对\n<div>\n## 实现方案\n改 API\n命令验收：npm test\n</div>",
    "## 现状核对\n<div>\n<div>内部</div>\n## 实现方案\n这是外层HTML引用\n命令验收：node --test fake\n</div>",
    "## 现状核对\n<template>\n## 实现方案\n此方案只在HTML模板中\n命令验收：node --test fake\n</template>",
    "## 现状核对\n<div><!-- 注释 -->\n## 实现方案\n示例\n命令验收：npm test\n</div>",
    "## 现状核对\n已克隆\n## 实现方案\n（还没有源码，等待探查）\n命令验收：node --test fake",
    "## 现状核对\n已克隆\n## 实现方案\n（前置条件缺失，等待探查）\n命令验收：node --test fake",
    "## 现状核对\n已读文件\n## 实现方案\n改 API\n不得实施，先补齐原始需求\n## 验收标准\n检查返回数据",


  ];
  for(const text of missing) {
    try { assert.notEqual(parsePlannerOutput(text,1).kind,"design",text); }
    catch(e){assert.equal((e as Error).name,"Error",text);}
    assert.throws(()=>parsePlannerOutput("采用上份方案。",1,text),text);
  }
  const explicit=parsePlannerOutput("## 背景\n已读原实现。\n## 实现方案\n复用 API 处理空输入。\n命令验收：npm test",2);
  assert(explicit.kind==="design");
  assert.equal(explicit.design.criteria[1].basis,"verification");
  const nested=parsePlannerOutput("## 现状核对\n### 工作区\n实际读到源码。\n## 实现方案\n复用已有 API；若还没有源码，需要先准备环境。\n命令验收：npm test",3);
  assert(nested.kind==="design");
  assert.match(nested.design.approach,/### 工作区/);

  assert.throws(()=>parsePlannerOutput("## 背景\n读取已完成。\n## 实现方案\n复用 API。\n提交验收：abc",2),/完整提交 SHA/);
});

test("same candidate confirmation may add non-decisive commentary, never a plan or a requirement",()=>{
  const raw=multiSectionPlan+"\n- 命令验收：运行路由测试";
  const note="采用上份方案。\n\n（本轮未取得与该方案冲突的新回执；上份方案已包含现状核对、改动和验收标准，无需重写。唯一提醒：方案中的“现有检查尚未确认基线”是推断，须实跑基线核实并如实记录，不得直接当结论。）";
  const ok=parsePlannerOutput(note,2,raw);
  assert(ok.kind==="design");
  assert.match(ok.design.approach,/复用 existingApi/);
  assert.doesNotMatch(ok.design.approach,/唯一提醒/);
  for(const ack of [
    "采用上份方案，但改为另一套 API",
    "\x60采用上份方案。\x60",
    "采用上份方案。\n（只是试探，不建议实施。）",
    "采用上份方案。\n（新增要求：禁止测试。）",
    "采用上份方案。\n（上份方案已包含删除数据库，无需重写。）",
    "采用上份方案。\n\n## 实现方案\n替换整个项目",
    "采用上份方案。\n（唯一提醒：方案中的“不存在的约束”是推断，须实跑基线核实并如实记录，不得直接当结论。）",
    "采用上份方案，即使用另一条路径。",
  ]) assert.throws(()=>parsePlannerOutput(ack,2,raw),ack);
  for(const invalid of [
    "放行。", "待探查\n命令验收：npm test", "复用现有 API。\n> 命令验收：npm test",
    "复用现有 API。\n\x60\x60\x60\n命令验收：npm test\n\x60\x60\x60",
    "复用现有 API。\n<!--\n命令验收：npm test\n-->", "命令验收：npm test",
    "示例：\n复用现有 API。\n命令验收：npm test",
  ]) assert.throws(()=>parsePlannerOutput("采用上份方案。",2,invalid),invalid);
});

type Scenario="normal"|"recon"|"correct"|"invalid"|"outage"|"denied"|"decision";
async function run(kind:"coding"|"general", missing=false, untagged=false, deviation=false, scenario:Scenario="normal", prose:boolean|"sections"|"preface"|"plain"|"submission-na"=false) {
  const store = await Store.open(":memory:");
  const dir = await mkdtemp(join(tmpdir(),"vega-coding-gate-"));
  const engine = await Engine.create(store,new Catalog(store,new Subscriptions(store,"")), new Chrome(store,new ChromeBridge(),""));
  engine.employee.closed=true;
  try {
    const roles = missing ? {} : { planner:["p/test"], verifier:["p/review"] };
    await store.put("config",{model:"p/test",scenes:{lightweight:["p/test"],coding:["p/test"],...roles},
      provider:{p:{api:"openai-completions",baseURL:"https://unused.test",models:Object.fromEntries(["test","review"].map(k=>[k,{modalities:{input:["text"]},limit:{context:128000,output:8192}}]))}}});
    const emp=await engine.employee.for((await engine.employee.create({name:"例",cwd:dir}, "owner")).id);
    // The historical scripted verifier scenarios deliberately isolate the independent alignment policy.
    await emp.updateProfile(p => { p.deliveryReviewEnabled = true; p.experimentalAlignment = false; });
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)","owner","owner","unused","admin",0,Date.now(),0);
    const chat=await emp.chat("owner");
    let firstPacket="", manuallyResumed=false;
    const {value:{id}}=await emp.execute("",{action:"add",kind:"todo",text:"完成样例交付", ...(untagged ? {} : {workKind:kind})});
    const file=join(dir,kind==="coding"?"fixture.js":"result.txt"), steps:string[]=[];
    if(deviation) await writeFile(join(dir,"verify.test.mjs"),"import {test} from 'node:test'; import assert from 'node:assert/strict'; import {result} from './fixture.js'; test('public behavior',()=>assert.equal(result(),7));");
    let reconRound=0;
    const fresh=join(dir,"fresh"), evidenceFile=join(fresh,"entry.ts");
    let origin="";
    if (scenario==="recon") {
      const seed=await mkdtemp(join(dir,"fixture-origin-"));
      const git=(...args:string[])=>execFileSync("git",args,{cwd:seed,stdio:"pipe"});
      git("init","-q");
      await writeFile(join(seed,"entry.ts"),"export function existingApi() { return 7; }");
      git("add","entry.ts");
      git("-c","user.name=fixture","-c","user.email=fixture@example.test","-c","commit.gpgsign=false","commit","-qm","fixture");
      origin=pathToFileURL(seed).href;
    }
    let n=0, outageAttempts=0, deniedAttempts=0;
    engine.providers.chat=async (model,_sys,rows,_defs,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
      if(scene === "planner"){
        steps.push("plan");
        assert(_defs.some((d:any)=>d.name==="read") && _defs.some((d:any)=>d.name==="phase_context"), "planner must receive real read-only tools");
        assert(!_defs.some((d:any)=>["write","edit","bash","vault_get","ask_parent"].includes(d.name)), "planner must stay strictly read-only");
        await assert.rejects(readFile(file));
        if (scenario==="recon" && ++reconRound===1)
          return {role:"assistant",text:"待探查（需要真实入口）\n读取入口后再制定实现方案。"};
        if (scenario==="recon") assert(rows.some(r=>r.text?.includes("export function existingApi()")), "planner must receive the actual read, not an oral assertion");
        if(prose==="plain")return {role:"assistant",text:"复用 existingApi()，不新增平行实现。\n命令验收：node --test verify.test.mjs"};
        if(prose==="submission-na")return {role:"assistant",text:submissionNotApplicablePlan};
        if(prose==="preface")return {role:"assistant",text:"已核对现有实现，本次不改接口。\n## 实现方案\n复用 existingApi()。\n验收标准：入口返回 7。"};
        return {role:"assistant",text:prose==="sections"?multiSectionPlan:prose?"实现方案\n复用 existingApi()，不新增平行实现。":designAnswer};
      }
      if(scene === "verifier"){
        if (scenario === "outage") {
          outageAttempts++;
          if (outageAttempts === 1) steps.push("verify");
        } else if (scenario === "denied") {
          deniedAttempts++;
          if (deniedAttempts === 1) steps.push("verify");
        } else {
          steps.push("verify");
        }
        assert(_defs.some((d:any)=>d.name==="read") && _defs.some((d:any)=>d.name==="phase_context"), "verifier must receive real read-only tools");
        assert(!_defs.some((d:any)=>["write","edit","bash","vault_get","ask_parent"].includes(d.name)), "verifier must stay strictly read-only");
        const q=readAdvisorPacket(rows.findLast((r:any)=>r.role==="user" && !r.runtime)!.text!).question, packet=unpack(q);
        assert.equal(model.id,missing ? "test" : "review");
        assert.ok(JSON.parse(packet.goal).request);
        assert.equal(packet.plan,undefined);
        assert.equal(packet.design,undefined);
        const proof=packet.sources.findLast((r:any)=>r.kind==="implementation");
        assert.ok(proof,JSON.stringify(packet)); assert.match(proof.ref,/^main#\d+$/);
        if (scenario==="correct" || scenario==="invalid") {
          if (!firstPacket) firstPacket=JSON.stringify(packet);
          else assert.equal(JSON.stringify(packet),firstPacket,"correction must use exactly the same design, evidence and requested items");
          if ((!manuallyResumed && scenario==="invalid") || steps.filter(s=>s==="verify").length===1)
            return {role:"assistant",text:prose?"没有明确结果 do-not-expose":finding("invalid-status","/private/hidden-response","do-not-expose")};
        }
        if(scenario==="outage" || scenario==="denied")
          throw new ProviderError("private upstream body /do-not-expose",scenario==="outage"?503:403);
        const wrong=proof.detail.includes("return parallelApi()");
        assert(wrong || proof.detail.includes("return existingApi()"),proof.detail);
        if(deviation) {
          assert.equal(wrong,steps.filter(x=>x==="verify").length===1);
          assert.equal(packet.receipts,undefined);
          assert(packet.sources.every((r:any)=>r.kind==="implementation"));
        }
        if (prose) return {role:"assistant",text:wrong?"结论：未通过\n新增平行实现，未复用现有 API。":"结论：通过\n实际实现复用既有 API。"};
        return {role:"assistant",text:finding(wrong?"deviation":"aligned",proof.ref,wrong?"新增平行实现，未复用现有 API。":"实际实现复用既有 API。")};
      }
      if(scene === "delivery-review"){ throw Error("retired independent model audit invoked"); }
      assert(++n<18,JSON.stringify(rows.slice(-3)));
      const writes=rows.filter(r=>r.role==="tool" && r.name==="write" && !r.error);
      const checked=rows.filter(r=>r.role==="tool" && r.name==="bash" && !r.error);
      const reads=rows.filter(r=>r.role==="tool" && r.name==="read" && !r.error && !r.callId?.startsWith("probe"));
      const gap=rows.some(r=>r.role==="tool" && r.codingAdvice?.status==="gaps");
      if (scenario==="recon" && reconRound < 2) {
        const issued = n===1 ? call("bash",{command:"timeout 600 git clone --depth 1 origin fresh > clone.log"}) :
          n===2 ? call("consult",{role:"planner",question:"制定实现方案"}) :
          n===3 ? call("consult",{role:"planner",question:"源码已确认，放行"}) :
          n===4 ? call("write",{path:file,content:"MUST NOT BE WRITTEN"}) :
          n===5 ? call("workspace_probe",{paths:[dir]}) :
          n===6 ? call("bash",{command:"git clone --depth 1 "+origin+" "+fresh,timeout:60}) :
          n===7 ? call("read",{path:evidenceFile}) : call("consult",{role:"planner",question:"根据入口继续"});
        return {role:"assistant",calls:[{...issued,id:"probe"+n}]};
      }
      if(kind==="coding"&&!untagged && !writes.length && steps.includes("plan")) assert(rows.some(r=>r.text?.includes("existingApi")), "worker needs current design before writing");
      if(scenario==="decision" && writes.length) return {role:"assistant",calls:[call("task_ask_user",{
        question:"扩大到归档数据，还是只验证当前记录？扩大范围会额外读取归档。",kind:"choice",
        options:[{label:"只验证当前记录",value:"current"},{label:"包含归档",value:"archive"}]})]};
      const c = !writes.length || deviation && gap && writes.length===1 ? call("write",{path:file,content:kind==="coding"?sample(deviation&&!gap):"fixture\n"})
        : deviation && checked.length<writes.length ? call("bash",{command:"node --test verify.test.mjs"})
        : reads.length<writes.length ? call("read",{path:file}) : proposal();
      return {role:"assistant",model:model.selection,calls:[{...c,id:c.name+n}]};
    };
    await emp.update(s=>{emp.task(s,id).status="running";});emp.busy.set(id,{session:"",computer:false});
    await emp.run(emp.task(await emp.state(),id));
    const t=await emp.findTask(id);
    const log=await store.messages(t!.workSession);
    const notices=(await store.messages(chat.id)).filter(m=>m.tasks?.some(x=>x.id===id) && m.taskNoticeId);
    if(scenario==="invalid" || scenario==="outage" || scenario==="denied"){
      assert.equal(t?.status,scenario==="invalid" ? "review_paused" : "failed",JSON.stringify(log.slice(-5)));assert(!t.completion);
      assert.equal(notices.length,1,JSON.stringify(notices));const notice=notices[0]!;
      assert.equal(notice.conclusion,scenario==="invalid" ? undefined : "failed");assert(!notice.delivery && !notice.hasDeliverable && !notice.preview);
      assert.match(notice.text!,/验收实现方案未完成/);assert.match(notice.text!,scenario==="invalid" ? /无需回复.*重新核查/ : /继续任务/);
      assert.doesNotMatch(notice.text!,/需要你处理|未执行、未交付|修复顾问配置|do-not-expose|hidden-response/);
      if(scenario==="invalid"){assert(t.reviewHold?.verifier && notice.progress && !t.waitingAssist);assert.match(notice.text!,/请明确给出一个总结论/);assert.doesNotMatch(notice.text!,/实际回执/);}
      else {
        assert(!t.waiting);assert.match(notice.text!,scenario==="outage"?/HTTP 503/:/访问权限/);
        if (scenario==="outage") assert.equal(outageAttempts, 3, "transient 503 retries twice before failing");
        if (scenario==="denied") assert.equal(deniedAttempts, 1, "403 permission error must not retry");
      }
      assert.equal(await readFile(file,"utf8"),sample(false));assert(!steps.includes("audit"),"cannot submit a broken verifier reply to the audit");
    } else if(scenario==="decision"){
      assert.equal(t?.status,"waiting",JSON.stringify(log.slice(-4)));assert.match(t.waiting,/扩大到归档数据/);
      assert.equal(t.waitingAssist?.options?.length,2);assert(notices.some(m=>m.text?.includes("扩大范围会额外读取归档")));
      assert(!t.completion);assert.deepEqual(steps,["plan"]);
    } else { assert.equal(t?.status,"done",JSON.stringify(log.slice(-4))); assert.equal(await readFile(file,"utf8"),kind==="coding"?sample(false):"fixture\n");
      if(deviation){ assert.equal(log.filter(x=>x.name==="bash" && !x.error).length,2); const trail=log.flatMap(x=>x.codingAdvice?.findings||[]); assert.deepEqual(trail.map(f=>f.status),["deviation","aligned"]); } }
    const graph = await readFlowCalls(store, t!.workSession);
    assert.deepEqual(graph.calls.map(c=>c.role), steps.map(s=>s === "plan" ? "planner" : s === "verify" ? "verifier" : "audit"),
      "graph reflects calls across real worker, adviser and audit boundaries without counting audit twice");
    assert.ok(graph.calls.every(c=>c.endedAt && c.status === ((scenario==="outage" || scenario==="denied") && c.role==="verifier"?"failed":"returned") && !c.receipt));
    if (kind === "coding") {
      const advisorStages = (await store.sessionsByStageSource(t!.workSession)).filter(s => s.phaseRole === "planner" || s.phaseRole === "verifier");
      if (missing) {
        assert.equal(advisorStages.length, 1);
        assert.equal(advisorStages[0].model, "p/test");
        assert.deepEqual(advisorStages[0].phaseRuns?.map(r => r.role), ["planner", "verifier"]);
      }
      assert.ok(advisorStages.length >= 1, "coding advisers must persist real child phase sessions");
      assert.ok(advisorStages.every(s => s.readOnly === true && Array.isArray(s.phaseRuns) && s.phaseRuns.length >= 1));
      assert.ok(graph.calls.filter(c => c.role === "planner" || c.role === "verifier").every(c => c.sessionId && advisorStages.some(s => s.id === c.sessionId)));
    }
    const v=graph.calls.filter(c=>c.role==="verifier"); if(scenario==="invalid" || scenario==="correct") assert.deepEqual(v.map(c=>!!c.retry),[false,true]);
    if(prose==="plain"){
      assert.deepEqual(steps,["plan","verify","verify"]);
      const plans=graph.calls.filter(c=>c.role==="planner");
      assert.equal(new Set(plans.map(c=>c.sessionId)).size,1);
      assert.deepEqual(plans.map(c=>!!c.retry),[false]);
      return;
    }
    if(scenario==="recon"){
      assert.deepEqual(steps,["plan","plan","verify"]);
      const setup=log.filter(r=>r.role==="tool" && r.callId?.startsWith("probe"));
      assert.deepEqual(setup.map(r=>[r.name,!!r.error]),[["bash",true],["consult",false],["consult",true],["write",true],["workspace_probe",false],["bash",false],["read",false],["consult",false]]);
      assert.equal(await readFile(file,"utf8"),sample(false));
      assert.equal(t?.status,"done");return;
    }
    if(scenario!=="normal"){
      assert.deepEqual(steps,scenario==="decision"?["plan"]:["plan","verify",...(["correct","invalid"].includes(scenario)?["verify"]:[]),]);
      if(scenario==="invalid") {
        manuallyResumed=true;
        await emp.control({action:"settings",useNewScheduler:false},undefined,true,undefined,{source:"ui_control",actorId:"owner"});
        await emp.control({action:"answer",id,text:"重新核查"},undefined,true,undefined,{source:"ui_control",actorId:"owner"});
        const queued=await emp.findTask(id);assert.equal(queued?.status,"queued");assert.equal(queued.workSession,t.workSession);
        await emp.update(s=>{emp.task(s,id).status="running";});emp.busy.set(id,{session:t.workSession,computer:false});
        await emp.run(emp.task(await emp.state(),id));
        const done=await emp.findTask(id);assert.equal(done?.status,"done");assert.equal(done.workSession,t.workSession);
        assert.equal((await store.messages(t.workSession)).filter(m=>m.name==="write" && !m.error).length,1);
        assert.deepEqual(steps,["plan","verify","verify","verify"]);
      }
      return;
    }
    assert.deepEqual(steps,[...(kind === "coding"?["plan","verify",...(deviation?["verify"]:[])]:[])]);
  } finally { await engine.close();await store.close();await rm(dir,{recursive:true,force:true}); }
}
test("worker entry: coding before write and before audit; general no advisers", async()=>{ await run("coding");await run("general"); });
test("worker entry: unchanged recon never re-plans or writes, read resumes original scope through final verification",()=>run("coding",false,false,false,"recon"));
test("worker entry: multi-section plan after real git clone and read permits write/readback/verifier without another format turn",()=>run("coding",false,false,false,"recon","sections"));
test("worker entry: submission not applicable keeps regular plan, native write/readback and real verifier without a retry",()=>run("coding",false,false,false,"normal","submission-na"));
test("worker accepts a prefaced plan in one round and still verifies the implementation",()=>run("coding",false,false,false,"normal","preface"));
test("worker uses free-form advice once before writes and still corrects an implementation deviation",()=>run("coding",false,false,true,"normal","plain"));
test("mandatory planning, verification and audit work without dedicated role models", ()=>run("coding",true));
test("new scheduler task without kind metadata still plans before the first source write", ()=>run("coding",false,true));

test("same file, same green behavior: verifier flags parallel route, worker fixes design rather than changing delivery prose",()=>run("coding",false,false,true));

test("worker entry: malformed verifier return corrected once against same snapshot, then independent audit",()=>run("coding",false,false,false,"correct"));
test("worker entry: invalid status after correction pauses without asking user for task information and resumes on its frozen scheduler",()=>run("coding",false,false,false,"invalid"));
test("worker entry: service or access failure does not request a design decision or retry invalid JSON",async()=>{
  await run("coding",false,false,false,"outage");await run("coding",false,false,false,"denied");
});
test("worker entry: genuine design boundary still awaits a decision with options",()=>run("coding",false,false,false,"decision"));
test("prose plans keep the same verifier, correction, pause and independent audit boundaries",async()=>{
  await run("coding",false,false,true,"normal",true);
  await run("coding",false,false,false,"correct",true);
  await run("coding",false,false,false,"invalid",true);
});

test("task_progress accepts multi-item acceptance criteria while retaining the other limits", () => {
  const schema = employeeTools({kind:"task",asyncCoordinator:true,alignmentV1:true}).find(t=>t.name==="task_progress")!.parameters;
  const submit = (n:number, message="已核对需求") => checkArgs(schema,{message,
    alignment:{goal:"修复显示",counterexample:"刷新后丢失",acceptance:"验".repeat(n)}});
  for (const n of [447,2000]) assert.equal(submit(n).alignment.acceptance.length,n);
  assert.throws(()=>submit(2001),/acceptance.*2000/);
  assert.throws(()=>submit(447,"进".repeat(401)),/message.*400/);
});

const tapd = (tool_name:string) => call("mcp",{op:"call",server:"tapd",tool:"proxy_execute_tool",arguments:{tool_name,tool_args:{}}});

test("pre-plan reads respect dependencies, workspace ordering, proxy operations and atomic batches", () => {
  const opts={mcpConfig:{tapd:{readOnlyTools:["proxy_execute_tool"]},other:{readOnlyTools:["lookup"]}}};
  const build=call("bash",{command:"npm run build"});
  const read=call("read",{path:"src/index.ts"});
  const query=tapd("stories_get");
  const other=call("mcp",{op:"call",server:"other",tool:"lookup"});
  const select=(...calls:Call[])=>[...independentRecon(calls,false,opts)];
  assert.deepEqual(select(read,build,query,other),[read,query,other]);
  assert.deepEqual(select(build,read,query),[query]);
  const pending=tapd("comments_get");
  pending.arguments._after=[1];
  assert.deepEqual(select(build,pending,query),[query]);
  for (const op of ["stories_update","comments_create","unknown"])
    assert.deepEqual(select(build,tapd(op),query,other),[other]);
  assert.deepEqual(select(build,query,call("task_complete")),[]);
  assert.deepEqual(select(build,query,call("consult")),[]);
  assert.deepEqual(select(build,query,call("mcp",{op:"list",_after:[4]})),[]);
  assert.deepEqual(select(build,call("read",{path:"a",_after:[1]}),
    call("mcp",{op:"list",_after:"[2]"}),other),[other]);
});

test("worker executes two independent MCP queries once before planning, retaining original mixed batch receipts", async ctx => {
  const store=await Store.open(":memory:");
  const dir=await mkdtemp(join(tmpdir(),"vega-recon-"));
  const engine=await Engine.create(store,new Catalog(store,new Subscriptions(store,"")),new Chrome(store,new ChromeBridge(),""));
  engine.employee.closed=true;
  try {
    await store.put("models.dev",{at:Date.now(),data:{}});
    await store.put("config",{model:"p/test",scenes:{lightweight:["p/test"],coding:["p/test"],planner:["p/test"]},
      provider:{p:{api:"openai-completions",baseURL:"https://unused.test",models:{test:{modalities:{input:["text"]},limit:{context:128000,output:8192}}}}}});
    const emp=await engine.employee.for((await engine.employee.create({name:"样例",cwd:dir},"owner")).id);
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)","owner","owner","unused","admin",0,Date.now(),0);
    const {value:{id}}=await emp.execute("",{action:"add",kind:"todo",text:"根据需求实现样例",workKind:"coding"});
    const ran:string[]=[], scenes:string[]=[];
    ctx.mock.method(MCP.prototype,"execute",async (args:any)=>{
      ran.push(args.arguments.tool_name);
      return {content:[{type:"text",text:"fixture response"}]};
    });
    const file=join(dir,"never.ts");
    const calls=[call("bash",{command:"npm run build"}),tapd("stories_get"),tapd("comments_get"),
      call("write",{path:file,content:"never"}),{...tapd("stories_get"),arguments:{...tapd("stories_get").arguments,_after:[4]}},
      tapd("comments_create")].map((c,i)=>({...c,id:"item"+i}));
    engine.providers.chat=async (_model,_sys,_rows,_defs,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
      scenes.push(String(scene));
      if(scenes.length===1) return {role:"assistant",calls};
      if(scenes.length>3) throw Error("unexpected retry");
      return {role:"assistant",calls:[call("task_ask_user",{question:"是否包含归档数据？",kind:"choice",
        options:[{label:"只看当前",value:"current"},{label:"包含归档",value:"archive"}]})]};
    };
    await emp.update(s=>{emp.task(s,id).status="running";});
    emp.busy.set(id,{session:"",computer:false});
    await emp.run(emp.task(await emp.state(),id));
    const rows=(await store.messages((await emp.findTask(id))!.workSession)).filter(r=>r.role==="tool" && r.callId?.startsWith("item"));
    assert.deepEqual(ran,["stories_get","comments_get"],JSON.stringify(rows).slice(0,1600));
    assert(!scenes.includes("planner"));
    assert.deepEqual(rows.map(r=>r.callId),calls.map(c=>c.id));
    assert.deepEqual(rows.map(r=>!!r.error),[true,false,false,true,true,true]);
    for(const row of rows) assert.match(row.text!,row.error ? /coding_recon_first/ : /fixture response/);
    await assert.rejects(readFile(file),{code:"ENOENT"});
  } finally { await engine.close();await store.close();await rm(dir,{recursive:true,force:true}); }
});

test("read-only probes can run while planning and writes wait for pending context", async () => {
  const store = await Store.open(":memory:");
  try {
    const root = await store.newSession({taskId:"a", employeeId:"b", asyncCoordinator:true, codingDesignV2:true});
    const t: Task = {id:"a", workSession:root.id, workKind:"coding", status:"running", text:"修复仓库",
      createdAt:1, profile:"coding", cwd:"/tmp", owner:{token:"",name:"fixture"}};
    store.employeeTask = async () => ({task:t} as any);
    const gate = new CodingAdviserGate(store,root,async () => assert.fail("unexpected planner"),new Redactor(),p=>p.startsWith("src/"));
    const bash = (command: string) => call("bash", {command});
    const env = bash("echo '=== env mirror/proxy vars:'; env | grep -iE 'mirror|ghproxy|kkgithub|fastgit|gh-proxy' || echo NONE");
    const dirs = bash("ls -la /workspace 2>&1 | head -20; echo '=== root-level config:'; ls -la / 2>/dev/null | head -25; echo '=== pip/npm mirrors:'; pip config list; npm config get registry");
    const build = bash("npm run build");
    const pending = (calls:Call[]) => gate.before(t,calls,signal,true,undefined,windows => {
      const selected = independentRecon(calls,windows,{});
      return selected.size > 0 && selected.size < calls.length;
    });
    assert.equal(await pending([env,dirs]),undefined);
    assert.equal(await pending([env,dirs,build]),undefined);
    assert.equal(await pending([call("read",{path:"src/records.json"}),bash("cat src/settings.yaml")]),undefined);
    assert.equal((await pending([call("edit",{path:"src/settings.yaml"})]))?.value.code,"coding_plan_pending");
    assert.equal(await pending([call("read",{path:"src/a.ts"})]),undefined);
    assert.equal((await pending([call("read",{path:"src/a.ts"}),call("edit",{path:"src/b.ts"})]))?.value.code,"coding_recon_first");
    assert.equal((await pending([env,dirs,call("edit",{path:"src/a.ts"})]))?.value.code,"coding_recon_first");
    assert.deepEqual([...independentRecon([env,dirs,build],false,{})],[env,dirs]);
    for (const command of ["npm config set registry example", "pip config set global.index-url example",
        "ls; npm run build", "ls; echo x > src/a", "npm config get registry && git commit -m x"]) {
      const mixed = bash(command);
      assert.equal((await pending([mixed]))?.value.code,command.includes("> src/a") ? "coding_plan_pending" : undefined,command);
      assert.equal(independentRecon([mixed,build],false,{}).size,0,command);
    }
    assert.equal(independentRecon([build,env],false,{}).size,0);
    assert.equal(independentRecon([bash("git clone origin repo"),dirs],false,{}).size,0);
    assert.equal((await pending([call("consult",{role:"verifier"})]))?.value.code,"coding_verify_pending");
  } finally { await store.close(); }
});

test("pending recon keeps terminal clone failure, duplicate consults and a gate restart in one frame", async () => {
  const dir = await mkdtemp(join(tmpdir(),"vega-recon-db-"));
  const db = join(dir,"fixture.db");
  let store = await Store.open(db);
  try {
    const root=await store.newSession({taskId:"recon",employeeId:"worker",asyncCoordinator:true,codingDesignV2:true});
    const task:Task={id:"recon",workSession:root.id,workKind:"coding",status:"running",text:"改进当前仓库",
      createdAt:1,profile:"coding",cwd:dir,owner:{token:"",name:"fixture"}};
    let rounds=0, ready=false;
    const gate=()=>{store.employeeTask=async()=>({task} as any);
      return new CodingAdviserGate(store,root,async(role,q)=>{
        assert.equal(role,"planner"); rounds++;
        if (rounds===2) assert.match(q,/克隆.*失败|clone.*失败/);
        return {phaseSession:"same",text:ready ? designAnswer : "待探查（缺少入口源码）\n先读取实现，再确定改动。"};
      },new Redactor(),p=>p.endsWith(".ts"))};
    const consult=(question="制定方案")=>gate().consult(task,call("consult",{role:"planner",question}),signal);
    const before=(c:Call)=>gate().before(task,[c],signal);
    const edit=call("write",{path:join(dir,"src.ts"),content:"unexpected"});
    const clone=call("bash",{command:"git clone --depth 1 https://example.test/sample.git fresh",timeout:600,background:true});
    assert.equal((await consult()).value.code,"coding_prepare_context");
    assert.equal((await consult()).value.code,"coding_plan_needs_recon");
    assert.equal(await before(clone),undefined);
    await store.append(root.id,{role:"assistant",calls:[clone]});
    await store.append(root.id,{role:"tool",name:"bash",callId:clone.id,text:"running",commandReceipt:{job:4,identity:"host:4",running:true}});
    await store.append(root.id,{role:"user",text:"foreign",backgroundReceipt:true,backgroundJobs:[{id:4,identity:"else:4",exit:124}]});
    assert.equal((await consult("源码已确认")).value.code,"coding_plan_needs_recon");
    assert.equal(rounds,1);
    await store.append(root.id,{role:"user",text:"fixture timeout",backgroundReceipt:true,backgroundJobs:[{id:4,identity:"host:4",exit:124}]});
    assert.equal((await consult()).value.code,"coding_plan_needs_recon");
    assert.equal(rounds,2);
    await store.close(); store=await Store.open(db);
    for(const command of ["timeout 600 git clone --depth 1 origin fresh > progress.log","rm -r partial && git clone origin fresh"]) {
      const res=await before(call("bash",{command}));
      assert.equal(res,undefined,command);
    }
    assert.equal((await before(edit))?.value.code,"coding_plan_needs_recon");
    await store.append(root.id,{role:"assistant",text:"源码已确认，准备好开工了"});
    await store.append(root.id,{role:"tool",name:"read",text:"fake source",error:true});
    assert.equal((await consult("放行")).value.code,"coding_plan_needs_recon");
    assert.equal(rounds,2); assert.equal(await currentCodingDesign(store,root,task),undefined);
    const r=call("read",{path:join(dir,"src.ts")});
    assert.equal(await before(r),undefined,"planner-requested reads must remain available");
    const receipt=async()=>{await store.append(root.id,{role:"assistant",calls:[r]});
      await store.append(root.id,{role:"tool",name:"read",callId:r.id,text:"1|export const entry = 1;"})};
    await receipt();
    assert.equal((await consult()).value.code,"coding_plan_needs_recon");
    await receipt(); assert.equal((await consult()).value.code,"coding_plan_needs_recon"); assert.equal(rounds,3);
    await store.append(root.id,{role:"assistant",calls:[r]});
    await store.append(root.id,{role:"tool",name:"read",callId:r.id,text:"1|export const entry = 2;"});
    ready=true;
    assert.equal((await consult()).value.designRevision,1);
    assert.equal(await before(edit),undefined); assert.equal(rounds,4);
  } finally {await store.close();await rm(dir,{recursive:true,force:true});}
});

test("a mirror URL followed by a Chinese parenthesis only requires repository context", async () => {
  const {plannerContext} = await import("../server/core/planner-context");
  const task = {text:"https://mirror.example/project.git（镜像地址）"} as Task;
  const context = plannerContext(task, [], new Redactor());
  assert.equal(context.needsRepo, true);
  assert.equal(context.missing.length, 1);
  assert.match(context.missing[0], /仓库/);
});

test("recon progress ignores elapsed time, duplicate probes, transfer meters and unavailable source",async()=>{
  const {plannerContext}=await import("../server/core/planner-context");
  const task={text:"改进仓库 https://example.test/spec",cwd:"/repo"} as Task;
  const rows:import("../server/core/store").Message[]=[];
  const observe=(name:string,args:Record<string,unknown>,text:string)=>{
    rows.push({seq:rows.length+1,role:"assistant",calls:[call(name,args)]},
      {seq:rows.length+2,role:"tool",name,callId:name,text});
  };
  const snapshot=(q="")=>plannerContext(task,rows,new Redactor(),q);
  observe("workspace_probe",{paths:["/repo/src.ts"]},JSON.stringify({directories:[{path:"/repo/src.ts",isDir:false}]}));
  observe("bash",{command:"git clone --depth 1 https://example.test/source.git fresh"},JSON.stringify({output:"Cloning into fresh…",exitCode:0}));
  observe("polaris",{},"Polaris 耗时：13ms（本地=8ms）\n检索根目录：/repo\nfunction entry() {}");
  const prior=snapshot().fingerprint;
  observe("polaris",{},"Polaris 耗时：45ms（本地=10ms）\n检索根目录：/repo\nfunction entry() {}");
  observe("workspace_probe",{paths:["/repo/src.ts"]},JSON.stringify({directories:[{path:"/repo/src.ts",isDir:false}]}));
  observe("bash",{command:"curl -o spec.txt https://example.test/spec"},JSON.stringify({output:"transfer 5489",exitCode:0}));
  assert.equal(snapshot("不同的顾问问题").fingerprint,prior);
  assert.equal(plannerContext(task,rows.slice(0,4),new Redactor()).missing.length,2,"probe and clone alone have no spec or source");
});

test("blocked planner titles cannot become a design through a confirmation", () => {
  for (const tag of ["待探查（缺材料）","待探查(缺材料)","[BLOCKED](missing)"])
    assert.equal(parsePlannerOutput(tag+"\n## 实现方案\n不能先动手",1).kind,"needs_recon");
  for(const prior of [undefined,"采用上份方案，即暂时放行","待探查（没有源码）","放行。"])
    assert.throws(()=>parsePlannerOutput("采用上份方案。",1,prior));
  assert.throws(()=>parsePlannerOutput("采用上份方案，即先在环境中动手修改",1,"放行"));
  assert.equal(parsePlannerOutput("采用上份方案，即复用当前路由。",1,"复用当前路由。\n命令验收：运行路由测试").kind,"design");
});

test("preparation commands and incomplete web/repo context do not spend planner turns or authorize writes", async () => {
  const store=await Store.open(":memory:");
  try {
    const root=await store.newSession({taskId:"a",employeeId:"b",asyncCoordinator:true,codingDesignV2:true,modelTextV1:true});
    const url="https://example.test/issues/1";
    const task:Task={id:"a",workSession:root.id,workKind:"coding",status:"running",text:"在仓库中修复 "+url,
      createdAt:1,profile:"lightweight",cwd:"/tmp",owner:{token:"",name:"fixture"}};
    store.employeeTask=async()=>({task} as any);
    const requests:string[]=[];
    const gate=()=>new CodingAdviserGate(store,root,async(role,q)=>{
      assert.equal(role,"planner");
      requests.push(q);
      return designAnswer;
    },new Redactor(),p=>!p.startsWith("/tmp/") && /\.(ts|html)$/.test(p));
    const bash=(command:string)=>gate().before(task,[call("bash",{command})],signal);
    const consult=()=>gate().consult(task,call("consult",{role:"planner",question:"结合上面的需求制定方案"}),signal);
    assert.equal(await bash('cd work && ls -la && for d in chains/*/; do echo "$d"; ls -la "$d"; done'),undefined);
    assert.equal(await bash('if [ -d "$B" ]; then ls -la "$B"; fi'),undefined);
    assert.equal(await bash('B=./src; for d in "$B"/*; do\n echo "$d"\n ls -la "$d"\ndone'),undefined);
    for(const op of ['rm -f x','echo x > file','npm run build','echo $(touch file)'])
      assert.equal(isDirectoryProbe('for d in chains/*/; do ls -la "$d"; '+op+'; done',false),false);
    assert.equal(await bash("cd /tmp && curl -sS -o fresh.html "+url),undefined);
    assert.equal(await gate().before(task,[call("employee_task_inspect",{taskId:"prior"})],signal),undefined);
    await store.append(root.id,{role:"tool",name:"read",text:"<html><title>分享链接已失效</title>HTTP 410 "+url+"</html>"});
    const first=await gate().before(task,[call("write",{path:"src/index.ts"})],signal);
    assert.equal(first?.value.code,"coding_prepare_context");
    assert.match(first?.value.reason,/网页.*仓库/);
    assert.deepEqual(requests,[]);
    assert.equal(await currentCodingDesign(store,root,task),undefined);
    // Even after a restart an inaccessible page can be discussed. The hint is shared
    // between the automatic gate and explicit consult, and is not a permanent veto.
    assert.equal((await consult()).value.designRevision,1);
    assert.equal(requests.length,1);
    assert.match(requests[0],/HTTP 410/);
    assert.match(requests[0],/^materials:/m);
    assert.match(requests[0],/^unconfirmed:/m);
    assert.doesNotMatch(requests[0],/\"materials\":/);
  } finally {await store.close();}
});

test("planner gets current browser and repository excerpts on the first call without previous frames or credentials",async()=>{
  const store=await Store.open(":memory:");
  try {
    const root=await store.newSession({taskId:"a",employeeId:"b",asyncCoordinator:true,codingDesignV2:true});
    const url="https://example.test/new";
    const previous=await store.append(root.id,{role:"tool",name:"read",text:"old-sentinel"});
    const task:Task={id:"a",workSession:root.id,workKind:"coding",status:"running",text:"在仓库修复 https://example.test/old",
      lastSupplement:"改用 "+url, cycleBoundarySeq:previous.seq,createdAt:1,profile:"lightweight",cwd:"/tmp",owner:{token:"",name:"fixture"}};
    store.employeeTask=async()=>({task} as any);
    await store.append(root.id,{role:"user",phaseObservation:7,phaseWork:{id:"job",phase:{name:"browser_agent",seq:3},
      stage:"browser",readOnly:true,scope:"example.test",coverage:false},
      text:"[专家回执]\n"+JSON.stringify({status:"completed",result:"实际页面 "+url+"，HTTP 200，未出现「分享链接已失效」。页面要求小屏可切换，图片中按钮被遮住。"+ "x".repeat(5600)})});
    for (const [path,text] of [["src/widget.ts","function renderWidget() {}"],[".env","credential-sentinel"],["readme.md","authorization: hidden-sentinel"]]) {
      await store.append(root.id,{role:"assistant",calls:[call("read",{path})]});
      await store.append(root.id,{role:"tool",name:"read",callId:"read",text});
    }
    await store.append(root.id,{role:"tool",name:"read",text:"history-sentinel",historicalRead:true});
    await store.append(root.id,{role:"tool",name:"read",text:"secret-sentinel",privateResultRef:"s"});
    await store.append(root.id,{role:"tool",name:"read",text:"error-sentinel",error:true});
    for(let i=0;i<15;i++) await store.append(root.id,{role:"tool",name:"read",text:"irrelevant".repeat(150)});
    const requests:string[]=[];
    const gate=new CodingAdviserGate(store,root,async(_role,q)=>{requests.push(q);return designAnswer;},new Redactor(),()=>true);
    assert.equal((await gate.consult(task,call("consult",{role:"planner",question:url}),signal)).value.designRevision,1);
    assert.equal(requests.length,1);
    assert.match(requests[0],/图片中按钮被遮住/);
    assert.match(requests[0],/src\/widget.ts.*renderWidget/);
    assert.doesNotMatch(requests[0],/sentinel/);
  } finally {await store.close();}
});

test("download statistics alone are not a page body, a subsequent read grounds the planner",async()=>{
  const {plannerContext}=await import("../server/core/planner-context");
  const url="https://example.test/spec";
  const root={text:"修复 "+url,cwd:"/repo"} as Task;
  const rows:import("../server/core/store").Message[]=[
    {seq:1,role:"assistant",calls:[call("bash",{command:"cd /tmp && curl -sS -o spec.html "+url})]},
    {seq:2,role:"tool",name:"bash",callId:"bash",text:JSON.stringify({exitCode:0,output:"HTTP 200 "+".".repeat(300)})},
  ];
  const context=()=>plannerContext(root,rows,new Redactor());
  assert.equal(context().missing.length,1);
  rows.push({seq:3,role:"assistant",calls:[call("read",{path:"/tmp/spec.html"})]},
    {seq:4,role:"tool",name:"read",callId:"read",text:"<html><title>登录页</title></html>"});
  assert.equal(context().missing.length,1);
  rows[3].text="<html><title>移动端需求</title>新增分享按钮</html>";
  assert.equal(context().missing.length,0);
  assert.match(context().materials.at(-1)!.text,/新增分享按钮/);
});

test("ui_polish decouples from planner/verifier, preserves coding main proofs, invalidates audit checks on real UI edits, and skips pre-completion phase anomalies", async () => {
  const store = await Store.open(":memory:");
  const dir = await mkdtemp(join(tmpdir(), "vega-ui-polish-gate-"));
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  try {
    await store.put("config", {
      model: "p/test",
      scenes: { lightweight: ["p/test"], coding: ["p/test"], ui_polish: ["p/test"], planner: ["p/test"], verifier: ["p/review"] },
      provider: {
        p: {
          api: "openai-completions",
          baseURL: "https://unused.test",
          models: Object.fromEntries(
            ["test", "review"].map((k) => [k, { modalities: { input: ["text", "image"] }, limit: { context: 128000, output: 8192 } }]),
          ),
        },
      },
    });
    const emp = await engine.employee.for((await engine.employee.create({ name: "UI精调测试", cwd: dir }, "owner")).id);
    await emp.updateProfile(p => { p.deliveryReviewEnabled = true; });
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "owner", "owner", "unused", "admin", 0, Date.now(), 0);

    // 1. In an already-coding task before planning, delegate(scene="ui_polish") does NOT trigger planner, whereas real code writes still require planner
    await unit(async (g, t, _s, _id, roles) => {
      t.workKind = "coding";
      assert.equal(await g.before(t, [call("delegate", { scene: "ui_polish", task: "检查卡片圆角" })], signal), undefined);
      assert.deepEqual(roles, [], "delegate(scene='ui_polish') must not trigger planner even on a coding task");
      assert.equal((await g.before(t, [call("write", { path: "src/app.ts" })], signal))?.value.code, "coding_plan_ready");
      assert.deepEqual(roles, ["planner"]);
    });

    // 2. End-to-end pure ui_polish task dispatched from chat via employee_task_create(workKind="general") -> delegate(scene="ui_polish") -> DeliveryReview:
    //    ZERO planner/verifier invocations, and collectTaskPhaseAudit does not block on ui_polish_agent internal status!
    const chatSession = await emp.chat("owner");
    const chatTools = (await import("../server/core/public-tools")).employeeTools({ kind: "chat" });
    const createToolDef = chatTools.find((d) => d.name === "employee_task_create");
    assert.match(String((createToolDef?.parameters as any)?.properties?.workKind?.description || ""), /UI 视觉精调.*general/);
    const { value: { id } } = await emp.execute("", {
      action: "add",
      kind: "todo",
      text: "微调卡片视觉样式",
      workKind: "general",
      chatSession: chatSession.id,
    });
    const scenesCalled: string[] = [];
    let mainTurn = 0;
    engine.providers.chat = async (model, _sys, rows, defs, _sig, _emit, _key, _cache, _defer, _scope, scene) => {
      scenesCalled.push(String(scene || "main"));
      assert.notEqual(scene, "planner", "pure ui_polish task must never invoke planner");
      assert.notEqual(scene, "verifier", "pure ui_polish task must never invoke verifier");
      if (scene === "delivery-review") { throw Error("retired independent model audit invoked"); }
      const names = (defs || []).map((d: any) => d.name);
      if (names.includes("ui_inspect_styles")) {
        // Specialist session finishes without running a live recheck -> internal verificationStatus will be "unverified",
        // proving neither collectTaskPhaseAudit nor DeliveryReview blocks whole-task completion on ui_polish_agent internal status!
        if (!rows.some((r: any) => r.role === "tool" && r.name === "read")) {
          const cssFile = join(dir, "card.css");
          await writeFile(cssFile, ".card { border-radius: 12px; }\n");
          return { role: "assistant", model: model.selection, calls: [{ id: "ui-r1", name: "read", arguments: { path: cssFile } }] };
        }
        return { role: "assistant", model: model.selection, text: "已读取并确认 .card 圆角为 12px。" };
      }
      mainTurn++;
      if (mainTurn === 1) {
        const delegator = names.includes("delegate")
          ? { id: "del-ui-1", name: "delegate", arguments: { scene: "ui_polish", task: "检查 card.css 圆角定义" } }
          : { id: "del-ui-1", name: "ui_polish_agent", arguments: { task: "检查 card.css 圆角定义" } };
        return { role: "assistant", model: model.selection, calls: [delegator] };
      }
      const hasUiResult = rows.some(
        (r: any) =>
          (r.role === "tool" && r.name === "ui_polish_agent") ||
          (r.role === "user" && r.phaseWork?.phase?.name === "ui_polish_agent" && r.phaseWork?.stage),
      );
      if (!hasUiResult) {
        return { role: "assistant", model: model.selection, text: "等待 UI 精调阶段返回检查结果。" };
      }
      return {
        role: "assistant",
        model: model.selection,
        calls: [{ id: "done-ui-1", name: "task_complete", arguments: { summary: "已核对 .card 圆角 12px。", evidence: "基于子阶段读取 card.css 回执。" } }],
      };
    };

    await emp.update((s) => { emp.task(s, id).status = "running"; });
    emp.busy.set(id, { session: "", computer: false });
    await emp.run(emp.task(await emp.state(), id));
    const finished = await emp.findTask(id);
    const finishedLog = await store.messages(finished!.workSession!);
    assert.equal(finished?.status, "done", JSON.stringify(finishedLog.slice(-6)));
    assert.notEqual(finished?.workKind, "coding", "delegate(scene='ui_polish') must not promote task workKind to coding");
    assert.ok(!scenesCalled.includes("planner") && !scenesCalled.includes("verifier"));
    assert.ok(!scenesCalled.includes("delivery-review"));

    // Verify Employee.collectTaskPhaseAudit explicitly skips even an error/unverified/checkpointed ui_polish_agent entry
    await recordPhaseInBrief(store, finished!.workSession!, {
      phaseSession: "ui-stage-unverified",
      role: "ui_polish_agent",
      seq: 99,
      status: "blocked",
      checkpointed: true,
      verificationStatus: "unverified",
      unmetChecks: ["ui_visual_recheck", "ui_patches_active"],
      task: "精调",
      result: "中断",
    });
    const phaseAudit = await (emp as any).collectTaskPhaseAudit(finished);
    assert.deepEqual(phaseAudit.anomalies, [], "collectTaskPhaseAudit must ignore ui_polish_agent internal phase anomalies");

    // 3. Coding task designEvidence: ui_polish_agent edits never enter verifier implementation comparison;
    //    pure-inspection ui_polish_agent preserves main's npm test proof; mutating ui_polish_agent invalidates checkResults under includeUiMutations
    const root = await store.newSession({ taskId: "t-code-ui", ownerId: "owner", employeeId: emp.employeeId, codingDesignV2: true, cwd: dir });
    const uiInspectStage = await store.newSession({
      phaseParent: root.id,
      phaseSeq: 1,
      phaseRole: "ui_polish_agent",
      stageSource: root.id,
      taskId: root.taskId,
      ownerId: "owner",
      employeeId: emp.employeeId,
      cwd: dir,
    });
    await store.append(uiInspectStage.id, {
      role: "tool",
      name: "ui_inspect_styles",
      text: JSON.stringify({ tabTag: "T1", selector: ".btn", found: true, computedStyles: { height: "36px" } }),
    });
    const baseMainRows: any[] = [
      { seq: 1, role: "assistant", calls: [{ id: "w1", name: "write", arguments: { path: "src/app.ts", content: "export const ok = 1;\n" } }] },
      { seq: 2, role: "tool", callId: "w1", name: "write", text: "written" },
      { seq: 3, role: "assistant", calls: [{ id: "r1", name: "read", arguments: { path: "src/app.ts" } }] },
      { seq: 4, role: "tool", callId: "r1", name: "read", text: "1|export const ok = 1;" },
      { seq: 5, role: "assistant", calls: [{ id: "b1", name: "bash", arguments: { command: "npm test" } }] },
      { seq: 6, role: "tool", callId: "b1", name: "bash", text: "PASS", commandReceipt: { exit: 0 } },
      {
        seq: 7,
        role: "user",
        phaseObservation: 1,
        phaseWork: { id: "ui-w1", phase: { name: "ui_polish_agent", seq: 1 }, stage: uiInspectStage.id, readOnly: false, coverage: false },
        text: "[专家回执]\n{\"status\":\"completed\"}",
      },
    ];

    const redact = new Redactor();
    const verifierEvAfterInspect = await designEvidence(store, root, baseMainRows, redact);
    const auditEvAfterInspect = await designEvidence(store, root, baseMainRows, redact, new Set(), { includeUiMutations: true });
    assert.ok(verifierEvAfterInspect.proofs.some((p) => p.ref === "main#6" && p.kind === "verification"), "pure-inspection ui_polish_agent must not wipe main's passed npm test");
    assert.ok(auditEvAfterInspect.proofs.some((p) => p.ref === "main#6" && p.kind === "verification"));

    // Now add a second ui_polish_agent stage that actually edits src/panel.css after main#6 npm test
    const uiMutateStage = await store.newSession({
      phaseParent: root.id,
      phaseSeq: 2,
      phaseRole: "ui_polish_agent",
      stageSource: root.id,
      taskId: root.taskId,
      ownerId: "owner",
      employeeId: emp.employeeId,
      cwd: dir,
    });
    uiMutateStage.phaseRuns = [{ seq: 2, startedAt: Date.now(), startMsgSeq: 1, status: "completed", taskSummary: "调整样式" }];
    await store.saveSession(uiMutateStage);
    await store.append(uiMutateStage.id, {
      role: "assistant",
      calls: [{ id: "ui-e1", name: "edit", arguments: { path: "src/panel.css" } }],
    });
    await store.append(uiMutateStage.id, {
      role: "tool",
      callId: "ui-e1",
      name: "edit",
      text: "+1 .panel { gap: 16px; }",
      at: Date.now() + 10,
    });
    const rowsAfterUiEdit = [
      ...baseMainRows,
      {
        seq: 8,
        at: Date.now() + 20,
        role: "user" as const,
        phaseObservation: 2,
        phaseWork: { id: "ui-w2", phase: { name: "ui_polish_agent" as const, seq: 2 }, stage: uiMutateStage.id, readOnly: false, coverage: false },
        text: "[专家回执]\n{\"status\":\"completed\"}",
      },
    ];

    const verifierEvAfterEdit = await designEvidence(store, root, rowsAfterUiEdit, redact);
    assert.ok(
      !verifierEvAfterEdit.proofs.some((p) => p.ref.startsWith(uiMutateStage.id)),
      "ui_polish_agent edits must never enter verifier designEvidence implementation proofs",
    );
    const auditEvAfterEdit = await designEvidence(store, root, rowsAfterUiEdit, redact, new Set(), { includeUiMutations: true });
    assert.ok(
      !auditEvAfterEdit.proofs.some((p) => p.ref === "main#6" && p.kind === "verification"),
      "workspace file mutation inside ui_polish_agent must invalidate stale pre-edit checkResults for DeliveryReview",
    );

    // 4. Five sequential UI delegations (UI#2 mutated, UI#3..UI#6 pure inspection + MCP read):
    //    (a) UI#2 is NOT dropped by .slice(-4), so main#6 stays invalidated across 4 subsequent pure-inspection runs;
    //    (b) A fresh main check after UI#2 survives 4 subsequent pure-inspection + MCP read UI runs!
    const pureStages: any[] = [];
    for (let idx = 0; idx < 4; idx++) {
      const seqNum = 10 + idx;
      const st = await store.newSession({
        phaseParent: root.id,
        phaseSeq: seqNum,
        phaseRole: "ui_polish_agent",
        stageSource: root.id,
        taskId: root.taskId,
        ownerId: "owner",
        employeeId: emp.employeeId,
        cwd: dir,
      });
      st.phaseRuns = [{ seq: seqNum, startedAt: Date.now() + 50 + idx, startMsgSeq: 1, status: "completed", taskSummary: "测量与设计稿读取" }];
      await store.saveSession(st);
      await store.append(st.id, {
        role: "assistant",
        calls: [{ id: `mcp-${idx}`, name: "mcp", arguments: { server: "figma", tool: "get_node" } }],
      });
      await store.append(st.id, {
        role: "tool",
        callId: `mcp-${idx}`,
        name: "mcp",
        text: "{\"cornerRadius\":12}",
      });
      await store.append(st.id, {
        role: "tool",
        name: "ui_inspect_styles",
        text: JSON.stringify({ tabTag: "T1", pageUrl: "https://app.example.test", selector: ".panel", found: true, computedStyles: { gap: "16px" } }),
      });
      pureStages.push({
        seq: 20 + idx,
        role: "user" as const,
        phaseObservation: idx + 3,
        phaseWork: { id: `ui-pure-${idx}`, phase: { name: "ui_polish_agent" as const, seq: seqNum }, stage: st.id, readOnly: false, coverage: false },
        text: "[专家回执]\n{\"status\":\"completed\"}",
      });
    }
    const afterFiveUiRuns = await designEvidence(store, root, [...rowsAfterUiEdit, ...pureStages], redact, new Set(), { includeUiMutations: true });
    assert.ok(
      !afterFiveUiRuns.proofs.some((p) => p.ref === "main#6" && p.kind === "verification"),
      "earlier mutating UI stage must not be evicted by 4 later read-only UI delegations",
    );

    const freshCheckRows = [
      ...rowsAfterUiEdit,
      { seq: 15, role: "assistant" as const, calls: [{ id: "b-fresh", name: "bash", arguments: { command: "npm test" } }] },
      { seq: 16, role: "tool" as const, callId: "b-fresh", name: "bash", text: "PASS", commandReceipt: { exit: 0 } },
      ...pureStages,
    ];
    const afterFreshPlusPureMcp = await designEvidence(store, root, freshCheckRows, redact, new Set(), { includeUiMutations: true });
    assert.ok(
      afterFreshPlusPureMcp.proofs.some((p) => p.ref === "main#16" && p.kind === "verification"),
      "pure forensic UI delegations (including read-only MCP) must not wipe out main's fresh passed check",
    );

    // 5. Interleaved async UI mutation: UI starts BEFORE main edits + passes npm test, then UI mutates CSS and finishes AFTER main's npm test
    const uiInterleaved = await store.newSession({
      phaseParent: root.id,
      phaseSeq: 30,
      phaseRole: "ui_polish_agent",
      stageSource: root.id,
      taskId: root.taskId,
      ownerId: "owner",
      employeeId: emp.employeeId,
      cwd: dir,
    });
    uiInterleaved.phaseRuns = [{ seq: 30, startedAt: 100, startMsgSeq: 1, status: "completed", taskSummary: "异步并行精调" }];
    await store.saveSession(uiInterleaved);
    await store.append(uiInterleaved.id, {
      role: "assistant",
      calls: [{ id: "ui-ie-1", name: "edit", arguments: { path: "src/panel.css" } }],
    });
    await store.append(uiInterleaved.id, {
      role: "tool",
      callId: "ui-ie-1",
      name: "edit",
      text: "+1 .panel { padding: 20px; }",
      at: 300,
    });
    const interleavedRows: any[] = [
      { seq: 31, at: 200, role: "assistant", calls: [{ id: "w-il", name: "write", arguments: { path: "src/app.ts", content: "export const ok = 2;\n" } }] },
      { seq: 32, at: 210, role: "tool", callId: "w-il", name: "write", text: "Successfully wrote" },
      { seq: 33, at: 240, role: "assistant", calls: [{ id: "b-il", name: "bash", arguments: { command: "npm test" } }] },
      { seq: 34, at: 250, role: "tool", callId: "b-il", name: "bash", text: "PASS", commandReceipt: { exit: 0 } },
      {
        seq: 35,
        at: 350,
        role: "user",
        phaseObservation: 9,
        phaseWork: { id: "ui-il", phase: { name: "ui_polish_agent", seq: 30 }, stage: uiInterleaved.id, readOnly: false, coverage: false },
        text: "[专家回执]\n{\"status\":\"completed\"}",
      },
    ];
    const interleavedAuditEv = await designEvidence(store, root, interleavedRows, redact, new Set(), { includeUiMutations: true });
    assert.ok(
      !interleavedAuditEv.proofs.some((p) => p.ref === "main#34" && p.kind === "verification"),
      "interleaved UI stage finishing after main's check with an internal edit must invalidate main#34",
    );

    // 6. Background check generation invalidation across mutating vs pure-inspection UI stages:
    //    (a) Background check started before mutating UI stage and completed after via backgroundJobs -> NOT verification;
    //    (b) Background check started before mutating UI stage and completed after via bash_poll -> NOT verification;
    //    (c) Background check started before pure-inspection UI stage -> stays verification; fresh check started after mutating UI stage -> verification!
    uiInspectStage.phaseRuns = [{ seq: 1, startedAt: 50, startMsgSeq: 1, status: "completed", taskSummary: "只读巡检" }];
    await store.saveSession(uiInspectStage);

    const bgAcrossUiRows: any[] = [
      // Job 71 & Job 72 start before mutating uiInterleaved finishes
      { seq: 40, role: "assistant", calls: [{ id: "bg-71", name: "bash", arguments: { command: "npm test", background: true } }] },
      { seq: 41, role: "tool", callId: "bg-71", name: "bash", text: "running", commandReceipt: { job: 71, identity: "bg:71", running: true } },
      { seq: 42, role: "assistant", calls: [{ id: "bg-72", name: "bash", arguments: { command: "npm run check", background: true } }] },
      { seq: 43, role: "tool", callId: "bg-72", name: "bash", text: "running", commandReceipt: { job: 72, identity: "bg:72", running: true } },
      // Mutating UI stage finishes at seq 44 -> must advance generation!
      {
        seq: 44,
        at: 400,
        role: "user",
        phaseObservation: 10,
        phaseWork: { id: "ui-mut-bg", phase: { name: "ui_polish_agent", seq: 30 }, stage: uiInterleaved.id, readOnly: false, coverage: false },
        text: "[专家回执]\n{\"status\":\"completed\"}",
      },
      // Job 71 settles via backgroundJobs AFTER UI mutation
      { seq: 45, role: "user", backgroundJobs: [{ id: 71, identity: "bg:71", exit: 0 }] },
      // Job 72 settles via bash_poll AFTER UI mutation
      { seq: 46, role: "assistant", calls: [{ id: "poll-72", name: "bash_poll", arguments: { job_id: 72 } }] },
      { seq: 47, role: "tool", callId: "poll-72", name: "bash_poll", text: "PASS", commandReceipt: { job: 72, identity: "bg:72", exit: 0 } },
      // Fresh Job 73 starts AFTER mutating UI stage, spans pure-inspection UI stage (seq 50), and settles at seq 51 -> MUST remain verification!
      { seq: 48, role: "assistant", calls: [{ id: "bg-73", name: "bash", arguments: { command: "npm test", background: true } }] },
      { seq: 49, role: "tool", callId: "bg-73", name: "bash", text: "running", commandReceipt: { job: 73, identity: "bg:73", running: true } },
      {
        seq: 50,
        at: 450,
        role: "user",
        phaseObservation: 11,
        phaseWork: { id: "ui-pure-bg", phase: { name: "ui_polish_agent", seq: 1 }, stage: uiInspectStage.id, readOnly: false, coverage: false },
        text: "[专家回执]\n{\"status\":\"completed\"}",
      },
      { seq: 51, role: "user", backgroundJobs: [{ id: 73, identity: "bg:73", exit: 0 }] },
    ];
    const bgAuditEv = await designEvidence(store, root, bgAcrossUiRows, redact, new Set(), { includeUiMutations: true });
    assert.equal(bgAuditEv.proofs.find((p) => p.ref === "main#45/job71")?.kind, "observation", "pre-UI-mutation backgroundJobs completion must not become verification");
    assert.equal(bgAuditEv.proofs.find((p) => p.ref === "main#47")?.kind, "observation", "pre-UI-mutation bash_poll completion must not become verification");
    assert.equal(bgAuditEv.proofs.find((p) => p.ref === "main#51/job73")?.kind, "verification", "post-mutation background check spanning pure UI inspection must stay verification");
  } finally {
    await engine.close();
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("research-phase code change plans require planner across stepOutput/ref/file/review/complete without blocking non-code research or business plans", async () => {
  const store = await Store.open(":memory:");
  const repoDir = tmpdir();
  try {
    const root = await store.newSession({ taskId: "t-plan-gate", employeeId: "e", asyncCoordinator: true, codingAdvisersV1: true, codingDesignV2: true, cwd: repoDir });
    const task: Task = {
      id: "t-plan-gate",
      workSession: root.id,
      workKind: "coding",
      status: "running",
      text: "调研 Roblox 页面并输出调研报告、测试用例、改动方案后开发",
      createdAt: 1,
      profile: "lightweight",
      cwd: repoDir,
      owner: { token: "", name: "fixture" },
      plan: [
        { content: "调研现状与需求澄清", status: "completed" },
        { content: "输出详版调研报告、详版测试用例、详版改动方案", status: "in_progress" },
      ],
    };
    store.employeeTask = async () => ({ task } as any);
    let plannerMode: "recon" | "ready" = "recon";
    const roles: string[] = [];
    const makeGate = () => new CodingAdviserGate(store, root, async (role) => {
      roles.push(role);
      if (role === "planner") {
        return plannerMode === "recon"
          ? "待探查\n请先确认 FilterBar/index.tsx 的日期边界实现。"
          : "## 实现方案\n复用 FilterBar/index.tsx 的 isDateValid，将下限放开到 2024-10-11 并保持跨度不超过 1 年。";
      }
      return "**结论：通过。**\n实际改动符合方案。";
    }, new Redactor(), (p) => /\.(?:ts|tsx)$/.test(p));

    const gate = makeGate();
    // Business research, test cases and progress are independent of code research.
    assert.equal(await gate.before(task, [call("task_progress", {
      message: "更正测试报告", stepOutput: { step: 2, label: "测试报告", revision: { text: "修正测试时间" } },
    })], signal), undefined);
    assert.equal(await gate.before(task, [call("read", { path: join(repoDir, "requirements.md") })], signal), undefined);
    assert.equal(await gate.before(task, [call("task_progress", {
      message: "登记计划，下一步输出改动方案。",
      plan: task.plan,
    })], signal), undefined);
    assert.equal(await gate.before(task, [call("task_progress", {
      message: "记录需求理解",
      alignment: { goal: "放开日期下限", counterexample: "跨度超 1 年未限制", acceptance: "- **下限** 2024-10-11 可选" },
    })], signal), undefined);
    assert.equal((await gate.before(task, [call("task_progress", {
      message: "交付调研报告",
      stepOutput: {
        step: 2,
        label: "详版调研报告",
        text: "# 详版调研报告\n\n## 一、现状实测\n页面日期下限为 1 年前。\n\n## 二、现有实现方案分析\n`src/FilterBar/index.tsx` 第 85 行 `isDateValid()` 通过 `subtract(1, 'year')` 限制下限。",
      },
    })], signal))?.value.code, "coding_plan_needed");
    assert.equal(await gate.before(task, [call("task_progress", {
      message: "交付测试用例",
      stepOutput: {
        step: 2,
        label: "详版测试用例",
        text: "# 详版测试用例（定稿）\n\n### TC-01 日粒度下限放开\n- 前置：进入 Roblox 大盘 CCU\n- 预期：2024-10-11 可选，2024-10-10 置灰",
      },
    })], signal), undefined);
    assert.equal(await gate.before(task, [call("task_ask_user", {
      question: "单次查询跨度选 A（不限跨度）还是 B（最多 1 年）？",
    })], signal), undefined);
    assert.equal(await gate.before(task, [call("task_ask_user", {
      question: "需要我在调研结束后额外提供一份改动方案吗？",
    })], signal), undefined);
    assert.equal(await gate.before(task, [call("task_wait", { checkpoint: "等待 TAPD 需求方回复澄清" })], signal), undefined);
    assert.deepEqual(roles, []);

    // 2. Unplanned code change plans are blocked across all publication & review entry points without spending planner turns.
    const changePlanText = "# 详版改动方案（定稿）\n\n1. 修改 `src/FilterBar/index.tsx` 的 `isDateValid()`，将 `minDate` 改为 `2024-10-11`。\n2. 在 `handleDateChange()` 中限制跨度不超过 1 年。";
    assert.equal((await gate.before(task, [call("task_progress", {
      message: "出详版改动方案",
      stepOutput: { step: 2, label: "详版改动方案", text: changePlanText },
    })], signal))?.value.code, "coding_plan_needed");

    const authoredMsg = await store.append(root.id, { role: "assistant", model: "p/test", text: changePlanText });
    const receiptWithTextRef = await store.append(root.id, { role: "tool", name: "task_progress", text: JSON.stringify({ ok: true, textRef: authoredMsg.seq }) });
    assert.equal((await gate.before(task, [call("task_progress", {
      message: "通过正文 ref 提交改动方案",
      stepOutput: { step: 2, ref: authoredMsg.seq },
    })], signal))?.value.code, "coding_plan_needed");
    assert.equal((await gate.before(task, [call("task_progress", {
      message: "通过回执 textRef 提交改动方案",
      stepOutput: { step: 2, ref: receiptWithTextRef.seq },
    })], signal))?.value.code, "coding_plan_needed");

    assert.equal((await gate.before(task, [call("task_progress", {
      message: "合并报告与改动方案",
      stepOutput: {
        step: 2,
        label: "调研报告",
        text: "# 调研报告\n\n## 一、现状与原因\n导出列为字符串。\n\n## 二、代码改动方案\n修改 `src/DownloadPage/index.tsx` 中的 `setDownloadDataPlus()`，对 Date 实例设置 `numFmt = 'yyyy-mm-dd'`。",
      },
    })], signal))?.value.code, "coding_plan_needed");

    assert.equal((await gate.before(task, [call("write", {
      path: join(repoDir, "docs/代码改动方案.md"),
      content: changePlanText,
    })], signal))?.value.code, "coding_plan_needed");

    assert.equal((await gate.before(task, [call("task_ask_user", {
      question: "三份产物已定稿（调研报告 v3、详版测试用例、详版改动方案），请求审核后进入编码。",
    })], signal))?.value.code, "coding_plan_needed");

    assert.equal((await gate.before(task, [call("task_request_approval", {
      request: "拟修改 `src/FilterBar/index.tsx` 的 `isDateValid()` 与跨度收敛逻辑，请确认是否按此方案实施。",
    })], signal))?.value.code, "coding_plan_needed");

    // Prose change plan without file extensions/backticks/parens AND plain approval request without file paths must ALSO be gated!
    const prosePlanNoPaths = "# 代码改动方案\n\n修改前端日期筛选组件，将日期下限调整为固定日期，同时在导出函数中将单日日期转换为日期类型后写入单元格。";
    assert.equal((await gate.before(task, [call("task_progress", {
      message: "输出无文件名代码改动方案",
      stepOutput: { step: 2, text: prosePlanNoPaths },
    })], signal))?.value.code, "coding_plan_needed");
    assert.equal((await gate.before(task, [call("task_request_approval", {
      request: "请审核代码改动方案，确认后进入编码。",
    })], signal))?.value.code, "coding_plan_needed");

    assert.equal((await gate.before(task, [call("task_complete", {
      summary: "已完成调研并输出改动方案。",
      evidence: "已读取 FilterBar/index.tsx。",
      deliverableRefs: [authoredMsg.seq],
    })], signal))?.value.code, "coding_plan_needed");
    assert.deepEqual(roles, [], "gate blocks unplanned change-plan publication without auto-accepting raw drafts");

    // Batched consult + stepOutput is still rejected.
    assert.equal((await gate.before(task, [
      call("consult", { role: "planner", question: "制定方案" }),
      call("task_progress", { message: "出方案", stepOutput: { step: 2, text: changePlanText } }),
    ], signal))?.value.code, "consult_must_be_alone");

    // 3. Planner returning needs_recon does NOT unlock change-plan publication.
    await store.append(root.id, { role: "tool", name: "read", text: "1|export function isDateValid() { return true; }" });
    const reconRes = await gate.consult(task, call("consult", { role: "planner", question: "制定改动方案" }), signal);
    assert.equal(reconRes.value.status, "needs_recon");
    assert.equal((await gate.before(task, [call("task_progress", {
      message: "再试输出改动方案",
      stepOutput: { step: 2, text: changePlanText },
    })], signal))?.value.code, "coding_plan_needed");

    // 4. Once planner returns a valid design, change-plan output, user review card, and same-scope code edits all reuse it.
    plannerMode = "ready";
    assert.equal((await gate.consult(task,call("consult",{role:"planner",question:"源码已确认，请放行"}),signal)).value.code,"coding_plan_needs_recon");
    assert.deepEqual(roles,["planner"]);
    await store.append(root.id,{role:"tool",name:"read",text:"1|export function isDateValid(d:Date) { return d >= minDate; }"});
    const plannedRes = await gate.consult(task, call("consult", { role: "planner", question: "源码已确认，请制定改动方案" }), signal);
    assert.equal(plannedRes.value.designRevision, 1);
    assert.equal(await gate.before(task, [call("task_progress", {
      message: "出详版改动方案",
      stepOutput: { step: 2, label: "详版改动方案", text: changePlanText },
    })], signal), undefined);
    assert.equal(await gate.before(task, [call("task_progress", {
      message: "输出无文件名代码改动方案",
      stepOutput: { step: 2, text: prosePlanNoPaths },
    })], signal), undefined);
    assert.equal(await gate.before(task, [call("task_request_approval", {
      request: "请审核代码改动方案，确认后进入编码。",
    })], signal), undefined);
    assert.equal(await gate.before(task, [call("task_ask_user", {
      question: "三份产物已定稿（调研报告 v3、详版测试用例、详版改动方案），请求审核后进入编码。",
    })], signal), undefined);
    assert.equal(await gate.before(task, [call("write", { path: join(repoDir, "src/FilterBar/index.tsx"), content: "export const ok = true;\n" })], signal), undefined);
    assert.deepEqual(roles, ["planner", "planner"], "same-scope plan output + coding implementation reuse the single valid design");

    // 5. Scope change invalidates the old design for new change-plan outputs.
    task.revision = 2;
    task.lastSupplement = "跨度超限改为直接置灰不可选";
    assert.equal((await gate.before(task, [call("task_progress", {
      message: "按新要求更新改动方案",
      stepOutput: { step: 2, label: "详版改动方案", text: changePlanText },
    })], signal))?.value.code, "coding_plan_needed");
  } finally {
    await store.close();
  }
});

test("plan-only research tasks (general or unclassified) require planner for code change plans without promoting to coding or running verifier", async () => {
  const repoDir = tmpdir();
  for (const initialKind of ["general", "mark-general", "unclassified"] as const) {
    const store = await Store.open(":memory:");
    try {
      const root = await store.newSession({ taskId: "t-" + initialKind, employeeId: "e", asyncCoordinator: true, codingAdvisersV1: true, codingDesignV2: true, cwd: repoDir });
      const task: Task = {
        id: "t-" + initialKind,
        workSession: root.id,
        ...(initialKind === "general" ? { workKind: "general" } : {}),
        status: "running",
        text: "调研导出模块并给出一份代码改动方案（不修改代码）",
        createdAt: 1,
        profile: "lightweight",
        cwd: repoDir,
        owner: { token: "", name: "fixture" },
        plan: [{ content: "调研并输出方案", status: "completed" }],
      };
      store.employeeTask = async () => ({ task } as any);
      const roles: Array<{ role: string; needsVerifier?: boolean }> = [];
      const gate = new CodingAdviserGate(store, root, async (role, _q, _sig, _corr, _sum, needsVerifier) => {
        roles.push({ role, needsVerifier });
        return role === "planner"
          ? "## 实现方案\n修改 `src/export.ts` 的 `writeExcel()` 为日期列设置 Date 类型。\n- 命令验收：npm test"
          : "**结论：通过。**\n已核实代码。";
      }, new Redactor(), (p) => p.endsWith(".ts"));

      // Non-code business plans and non-code plan filenames never trigger the code planner in general / unclassified tasks.
      assert.equal(await gate.before(task, [call("task_progress", {
        ...(initialKind === "mark-general" ? { _workKind: "general" } : {}),
        message: "输出运营活动方案",
        stepOutput: { step: 1, text: "# 双十一活动实施方案\n\n1. 调整首页活动排期与预算分配\n2. 投放渠道与复盘指标" },
      })], signal), undefined);
      assert.equal(await gate.before(task, [call("write", {
        path: join(repoDir, "门店改造方案.md"),
        content: "# 门店装修改造方案\n\n1. 更换门头灯箱\n2. 调整收银台动线布局",
      })], signal), undefined);
      assert.equal(await gate.before(task, [call("task_progress", {
        message: "上传业务附件",
        stepOutput: { step: 1, paths: [join(repoDir, "运营流程调整后的修改方案.docx"), join(repoDir, "仓库布局改造计划.pdf")] },
      })], signal), undefined);
      assert.equal(await gate.before(task, [call("task_complete", {
        summary: "已提交仓库布局与门店改造方案。",
        evidence: "现场勘查完成。",
        files: [join(repoDir, "门店改造方案.md"), join(repoDir, "仓库布局改造计划.pdf")],
      })], signal), undefined);
      assert.equal(await gate.before(task, [call("task_progress", {
        message: "记录延迟说明",
        stepOutput: { step: 1, text: "代码改动方案：待需求方回复跨度口径澄清后再制定。" },
      })], signal), undefined);
      assert.equal(await gate.before(task, [call("task_complete", {
        summary: "门店改造方案：更换门头灯箱并调整收银台动线布局，下周一开始施工。",
        evidence: "现场勘查完成。",
      })], signal), undefined);

      // Unplanned code change plan delivery (including single-line colon plans in stepOutput.text / task_complete.summary, prose without filenames & explicit code plan filenames) is blocked even in general / unclassified tasks.
      const singleLineCodePlan = "代码改动方案：修改前端日期筛选组件，将日期下限调整为固定日期，并在导出函数中将单日日期转换为日期类型。";
      assert.equal((await gate.before(task,[call("task_complete",{summary:"已整理结果。",evidence:"已读取前端记录。",reportBody:singleLineCodePlan})],signal))?.value.code,"coding_plan_needed");
      const mdSingleLineCodePlan = "## 代码改动方案：修改前端日期筛选组件，将日期下限调整为固定日期，并在导出函数中将单日日期转换为日期类型。";
      assert.equal((await gate.before(task, [call("task_progress", {
        message: "单行代码改动方案",
        stepOutput: { step: 1, text: singleLineCodePlan },
      })], signal))?.value.code, "coding_plan_needed");
      assert.equal((await gate.before(task, [call("task_progress", {
        message: "Markdown 单行代码改动方案",
        stepOutput: { step: 1, text: mdSingleLineCodePlan },
      })], signal))?.value.code, "coding_plan_needed");
      assert.equal((await gate.before(task, [call("task_complete", {
        summary: singleLineCodePlan,
        evidence: "已读取前端日期与导出源码。",
      })], signal))?.value.code, "coding_plan_needed");
      const proseCodePlanNoFile = "# 代码改动方案\n\n修改前端日期筛选组件，将日期下限调整为固定日期，同时在导出函数中将单日日期转换为日期类型后写入单元格。";
      assert.equal((await gate.before(task, [call("task_progress", {
        message: "无文件名代码改动方案",
        stepOutput: { step: 1, text: proseCodePlanNoFile },
      })], signal))?.value.code, "coding_plan_needed");
      assert.equal((await gate.before(task, [call("task_progress", {
        message: "上传代码改动方案附件",
        stepOutput: { step: 1, paths: [join(repoDir, "代码改动方案.md")] },
      })], signal))?.value.code, "coding_plan_needed");
      const codePlanDoc =
        "# 代码改动方案\n\n" +
        "1. 修改 `src/export.ts` 中的 `writeExcel()`，将单日日期字符串转为 UTC Date 并设置 `numFmt = 'yyyy-mm-dd'`。\n" +
        "2. 保持区间日期字符串与非日期列原样输出，不改动公共表格默认样式与非 Roblox 导出页。\n" +
        "补充实施边界与风险说明：".repeat(22);
      const savedPlanMsg = await store.append(root.id, { role: "assistant", model: "p/test", text: codePlanDoc });
      assert.equal((await gate.before(task, [call("write", { path: join(repoDir, "docs/export-change-plan.md"), content: codePlanDoc })], signal))?.value.code, "coding_plan_needed");
      assert.equal((await gate.before(task, [call("task_complete", { summary: "已输出导出模块代码改动方案。", evidence: "已读 src/export.ts。", deliverableRefs: [savedPlanMsg.seq] })], signal))?.value.code, "coding_plan_needed");
      assert.equal((await gate.before(task, [call("task_complete", { summary: "已输出导出模块代码改动方案。", evidence: "已读 src/export.ts。" })], signal))?.value.code, "coding_plan_needed");

      // Proactive consult(planner) is allowed and does NOT promote GateState.kind to coding; needsVerifier is false.
      await store.append(root.id, { role: "tool", name: "read", text: "1|export function writeExcel() {}" });
      const consultCall = call("consult", {
        role: "planner",
        question: "结合 src/export.ts 给出代码改动方案",
        ...(initialKind === "mark-general" ? { _workKind: "general" } : {}),
      });
      assert.equal(await gate.before(task, [consultCall], signal), undefined);
      const planned = await gate.consult(task, consultCall, signal);
      assert.equal(planned.value.ok, true);
      assert.equal(planned.value.designRevision, 1);
      assert.match(planned.text || "", /无需调用 verifier/);
      assert.deepEqual(roles, [{ role: "planner", needsVerifier: false }]);

      const savedState = await store.object<{ kind?: string }>(CODING_ADVISER_GATE_KIND, root.id);
      assert.notEqual(savedState?.kind, "coding", "consulting planner must not implicitly promote task to coding");
      assert.ok(await currentCodingDesign(store, root, task), "saved design remains readable for reuse");
      assert.equal(await currentCodingDesign(store, root, task, { implementationOnly: true }), undefined, "plan-only design must not enter implementation audit");

      // Explicit verifier remains disallowed while task is non-coding.
      assert.equal((await gate.before(task, [call("consult", { role: "verifier", question: "核验" })], signal))?.value.code, "adviser_host_managed");
      assert.equal((await gate.consult(task, call("consult", { role: "verifier", question: "核验" }), signal)).value.code, "adviser_host_managed");

      // Writing the plan markdown, publishing single-line stepOutput/summary, and completing the plan-only task now succeed WITHOUT running verifier!
      assert.equal(await gate.before(task, [call("task_progress", {
        message: "单行代码改动方案",
        stepOutput: { step: 1, text: singleLineCodePlan },
      })], signal), undefined);
      assert.equal(await gate.before(task, [call("task_progress", {
        message: "Markdown 单行代码改动方案",
        stepOutput: { step: 1, text: mdSingleLineCodePlan },
      })], signal), undefined);
      assert.equal(await gate.before(task, [call("write", { path: join(repoDir, "docs/export-change-plan.md"), content: codePlanDoc })], signal), undefined);
      assert.equal(await gate.before(task, [call("task_complete", { summary: singleLineCodePlan, evidence: "已结合规划器结论整理方案。" })], signal), undefined);
      assert.equal(roles.length, 1, "verifier must not run when completing a plan-only task");

      // If the task later performs an actual repository source edit, it promotes to coding and requires verifier on completion.
      assert.equal(await gate.before(task, [call("edit", { path: join(repoDir, "src/export.ts"), oldText: "{}", newText: "{ return 1; }" })], signal), undefined);
      await store.append(root.id, { role: "assistant", calls: [call("read", { path: "src/export.ts" })] });
      await store.append(root.id, { role: "tool", callId: "read", name: "read", text: "1|export function writeExcel() { return 1; }" });
      const closeAfterEdit = await gate.before(task, [call("task_complete", { summary: "已完成代码修改。", evidence: "已回读 src/export.ts。" })], signal);
      assert.equal(closeAfterEdit?.value.code, "coding_review_ready");
      assert.deepEqual(roles.map((r) => r.role), ["planner", "verifier"]);
    } finally {
      await store.close();
    }
  }
});

test("RSI holds an unverified candidate before external waiting and reuses the same verdict on retry",async()=>{
  const store=await Store.open(":memory:");
  try{
    const root=await store.newSession({taskId:"w",employeeId:"bot",asyncCoordinator:true,codingAdvisersV1:true,codingDesignV2:true});
    const task:Task={id:"w",workSession:root.id,workKind:"coding",status:"running",text:"实现示例",
      rsi:{kind:"work",source:"chat",planId:"p",objective:{reason:"回归",acceptance:"禁止平行实现"}},
      createdAt:1,profile:"lightweight",cwd:"/tmp",owner:{token:"o",name:"fixture"}};
    store.employeeTask=async()=>({task} as any);
    const roles:string[]=[];
    const g=new CodingAdviserGate(store,root,async(role,q)=>{
      roles.push(role);
      assert.match(q,/禁止平行实现/);
      if(role==="planner")return designAnswer;
      return finding("deviation","","实现使用了另一条路径");
    },new Redactor(),()=>true);
    await g.consult(task,call("consult",{role:"planner",question:"给出方案"}),signal);
    for(let n=0;n<2;n++){
      const result=await g.before(task,[call("rsi_watch",{phase:"checks"})],signal);
      assert.equal(result?.value.code,"coding_verifier_gaps");
      assert.match(result?.value.reason,/当前会话/);
    }
    assert.deepEqual(roles,["planner","verifier"]);
  }finally{await store.close();}
});

test("planner accepts a real plan after an introduction but never uses the introduction as implementation or proof",()=>{
  const intro="先说结论，准备好了。";
  for(const title of ["## 实现方案","**实施方案**","实现方案：","## 2. Implementation plan"]){
    const text=[intro,"",title,"复用现有路由，空输入返回空数组。","命令验收：运行路由测试","浏览器验收：核对空态"].join("\r\n");
    const result=parsePlannerOutput(text,2);
    assert(result.kind==="design");
    assert.equal(result.design.revision,2);
    assert.equal(result.design.approach,[intro,"",title,"复用现有路由，空输入返回空数组。"].join("\n"));
    assert.deepEqual(result.design.criteria.map(c=>c.basis),["implementation","verification","browser"]);
  }
  const md="我已核对入口，方案如下。\n\n## 实现方案\n使用现有路由。\n## 验收标准\n空输入返回空数组。";
  const plan=parsePlannerOutput(md,1);assert(plan.kind==="design");assert.equal(plan.design.approach,md);
  for(const prefix of ["以下仅为示例：","这是一份草案，暂不实施。","未取得源码，先探查。","还没有源码。","当前不能实施。","## 引用","Example only:","- 示例","命令验收：旧检查","<!-- 示例 -->","> 原回复"]){
    for(const title of ["## 实现方案","实现方案"]){
      const raw=prefix+"\n"+title+"\n修改入口。\n命令验收：npm test";
      assert.throws(()=>parsePlannerOutput(raw,1),raw);
      assert.throws(()=>parsePlannerOutput("采用上份方案",1,raw),raw);
    }
  }
  for(const suffix of ["命令验收：npm test","验收标准：返回 7。","- **验收标准**：返回 7。","修改入口。\n验收标准：待定","修改入口。","修改入口。\n## 验收标准\n待定","修改入口。\n命令验收：npm test\n## 待探查\n缺少源码","修改入口。\n提交验收：abc"]){
    assert.throws(()=>parsePlannerOutput(intro+"\n## 实现方案\n"+suffix,1),suffix);
  }
});

test("one natural-language recommendation suffices, and empty approvals cannot supersede it",async()=>{
 const store=await Store.open(":memory:");
 try {
  const root=await store.newSession({taskId:"preface",employeeId:"bot",asyncCoordinator:true,codingDesignV2:true});
  const task:Task={id:"preface",workSession:root.id,workKind:"coding",status:"running",text:"实现路由",
    createdAt:1,profile:"lightweight",cwd:"/tmp",owner:{token:"",name:"fixture"}};
  store.employeeTask=async()=>({task} as any);
  const run=async(text:string)=>{
    const rounds:boolean[]=[];
    const gate=new CodingAdviserGate(store,root,async(role,_q,_sig,repair)=>{
      assert.equal(role,"planner");rounds.push(!!repair);return {text,phaseSession:"one"};
    },new Redactor(),()=>true);
    const result=await gate.consult(task,call("consult",{role:"planner",question:"给出方案"}),signal);
    assert.deepEqual(rounds,[false]);
    return result;
  };
  assert.equal((await run("复用当前路由。\n命令验收：检查路由返回值")).value.designRevision,1);
  for (const invalid of ["## 总结\n准备好了。","采用上份方案","放行",""]){
    const stopped=await run(invalid);
    assert(stopped.error && stopped.stop);
    assert.equal((await currentCodingDesign(store,root,task))?.revision,1);
  }
  const saved=await currentCodingDesign(store,root,task);
  assert.match(saved!.approach,/复用当前路由/);
  assert.deepEqual(saved!.criteria.map(c=>c.basis),["implementation","verification"]);
 }finally{await store.close();}
});

test("V2 skips setup and first rg, then plans once when expanding a coding investigation",async()=>{
  const store=await Store.open(":memory:");
  try{
    const root=await store.newSession({taskId:"w",employeeId:"bot",asyncCoordinator:true,codingAdvisersV1:true,codingDesignV2:true});
    const task:Task={id:"w",workSession:root.id,workKind:"coding",status:"running",text:"实现功能",
      createdAt:1,profile:"lightweight",cwd:"/tmp",owner:{token:"o",name:"fixture"}};
    store.employeeTask=async()=>({task} as any);
    const roles:string[]=[];
    const make=()=>new CodingAdviserGate(store,root,async role=>{roles.push(role);return designAnswer;},new Redactor(),p=>p.endsWith(".ts"));
    const bash=(command:string)=>call("bash",{command});
    task.rsi={kind:"work",source:"principles",planId:"p"};
    const g=make();
    for(const commands of [
      ["pwd; ls -la 2>&1; env | grep -i proxy; git config --global --get-regexp 'http|proxy' 2>&1","find . -maxdepth 2 -name .git"],
      ["cd repo && ls -la; find . -name .git -type d | head","ss -ltnp 2>/dev/null | head; ps aux | grep -iE 'proxy|git' | head"],
      ["BASE=/tmp\ncd \"$BASE\" || exit 1\ngit --version; go version; node -v; npm -v; curl --version | head -1"],
      ["GIT_TERMINAL_PROMPT=0 timeout 120 git ls-remote --heads https://example.test/sample.git"],
      ["git clone https://example.test/sample.git fresh"],["git -C fresh fetch origin master"]
    ])assert.equal(await g.before(task,commands.map(bash),signal),undefined,commands.join(", "));
    assert.deepEqual(roles,[]);
    for (const command of [
      "rg --files src", "git pull --ff-only", "npm test", "npm run build", "git commit -m fix",
      "timeout 120 git ls-remote origin > out", "git clone origin repo 2>&1 | tail -15",
      "echo 'x > src/app.ts'", "custom-tool src/app.ts",
    ]) assert.equal(await g.before(task,[bash(command)],signal),undefined,command);
    assert.equal(await g.before(task,[call("write",{path:"notes.md",content:"排查记录"})],signal),undefined);
    assert.deepEqual(roles,[]);
    const queries = [
      `rg -n "deliveredRuns" -g '!node_modules' -g '!dist' . | head -40`,
      `rg -n '"done"' server/core/employee.ts | awk -F: '$1>6600 && $1<9400' | head -40`,
      `cd repo || exit 1\nrg -n "syncTemplateFromChild" server/core/employee.ts | awk -F: '$1>13400'`,
      `git log -1; git branch -a; git status --porcelain | head -5
echo "=== sync call sites >13400 ==="
rg -n "syncTemplateFromChild" server/core/employee.ts | awk -F: '$1>13400'`,
    ];
    const lookup = bash(queries[0]);
    assert.equal(await g.before(task,[lookup],signal),undefined);
    assert.deepEqual(roles,[]);
    await store.append(root.id,{role:"assistant",calls:[lookup]});
    await store.append(root.id,{role:"tool",callId:lookup.id,name:"bash",commandReceipt:{exit:0},text:"server/core/employee.ts:27:const deliveredRuns = []"});
    assert.equal((await g.before(task,[bash(queries[1])],signal))?.value.code,"coding_plan_ready");
    for (const command of queries) assert.equal(await g.before(task,[bash(command)],signal),undefined);
    assert.equal(await g.before(task,[bash("git --version"),bash("echo text > src.ts")],signal),undefined);
    assert.deepEqual(roles,["planner"]);
  }finally{await store.close();}
});

test("read-only code research collects source before planning call chains, architecture and root cause reports", async () => {
  const store = await Store.open(":memory:");
  try {
    for (const probe of [call("read", {path:"src/jobs.ts"}), call("polaris",{task:"查调用链"}), call("bash",{command:"rg -n runJob src"})]) {
      const root = await store.newSession({taskId:"a",employeeId:"e",asyncCoordinator:true,codingDesignV2:true});
      const task: Task = {id:"a",workSession:root.id,workKind:"general",status:"running",text:"阅读仓库源码，分析架构并排查 Bug 根因",
        createdAt:1,profile:"lightweight",cwd:"/repo",owner:{token:"",name:"fixture"}};
      store.employeeTask = async () => ({task} as any);
      const roles: string[] = [];
      const make = () => new CodingAdviserGate(store,root,async (role,q,_signal,_repair,_summary,verify) => {
        roles.push(role);
        assert.equal(verify,false);
        assert.match(q,/纯代码调研/);
        assert.match(q,/function runJob/);
        return "调研方案\n从 jobs.ts 的 runJob 追踪调用方，核实失败路径。\n## 验收标准\n给出调用链及触发问题的源码位置。";
      },new Redactor(),p=>p.endsWith(".ts"));
      const gate=make();
      const report = call("task_complete",{summary:"已分析现有实现",evidence:"src/jobs.ts 调用链"});
      assert.equal((await gate.before(task,[report],signal))?.value.code,"coding_plan_needed");
      assert.equal(await gate.before(task,[probe],signal),undefined);
      assert.deepEqual(roles,[]);
      await store.append(root.id,{role:"assistant",calls:[probe]});
      await store.append(root.id,{role:"tool",callId:probe.id,name:probe.name,text:"src/jobs.ts:9:function runJob() {}",
        ...(probe.name==="bash" && {commandReceipt:{exit:0}})});
      const plan = await make().before(task,[call("read",{path:"src/caller.ts"})],signal);
      assert.equal(plan?.value.code,"coding_plan_ready");
      assert.match(plan?.value.reason,/调研方案 v1/);
      assert.equal(await make().before(task,[probe],signal),undefined);
      assert.equal(await make().before(task,[report],signal),undefined);
      assert.deepEqual(roles,["planner"]);
    }
  } finally { await store.close(); }
});

// No V2 flag, design, or in-memory state is available to the new engine.
test("V1-only persisted plan resumes through the user control across two real SQLite restarts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vega-advice-v1-"));
  const open = async () => {
    const store = await Store.open(join(dir,"legacy.sqlite"));
    const engine = await Engine.create(store,new Catalog(store,new Subscriptions(store,"")),new Chrome(store,new ChromeBridge(),""));
    engine.employee.closed = true;
    return {store,engine};
  };
  let {store,engine} = await open();
  const restart = async () => {
    await engine.close();
    await store.close();
    ({store,engine} = await open());
  };
  try {
    const ownerId = "owner";
    const employeeId = (await engine.employee.create({name:"migration"},ownerId)).id;
    let emp = await engine.employee.for(employeeId);
    const goal = "实现分页，保留已有路由。", answer = "兼容原有参数。";
    const {value:{id}} = await emp.execute("",{action:"add",kind:"todo",text:goal,workKind:"coding"});
    const root = await store.newSession({taskId:id,ownerId,employeeId,asyncCoordinator:true,codingAdvisersV1:true,cwd:dir});
    await emp.update(s=>{ Object.assign(emp.task(s,id),{workSession:root.id,status:"failed",revision:2,answer,result:"old-outage"}); });
    const task = (await emp.findTask(id))!, scope = codingAdviserScope(task);
    const legacyPlan = "复用 listPage，将页码限制在有效范围，空结果返回 []。";
    await store.save(CODING_ADVISER_GATE_KIND,root.id,{kind:"coding",plan:scope,legacyPlan,verify:{key:"previous",ready:true,note:"stale"}});
    await store.append(root.id,{role:"user",taskInput:{answer},text:goal});
    await store.append(root.id,{role:"assistant",calls:[call("edit",{path:"src/list.ts"})]});
    await store.append(root.id,{role:"tool",name:"edit",callId:"edit",text:"1|export function listPage(){return []}"});
    await store.append(root.id,{role:"tool",name:"task_complete",callId:"review",codingGate:true,error:true,
      codingAdvice:{role:"verifier",status:"unavailable",scope},text:"old-outage"});
    await store.append(root.id,{role:"assistant",adviserFailure:true,text:"old-outage"});
    await restart();
    emp = await engine.employee.for(employeeId);
    await emp.control({action:"resume",id},undefined,true,undefined,{source:"ui_control",actorId:ownerId});
    const queued = (await emp.findTask(id))!;
    assert.equal(queued.status,"queued");
    assert.equal(queued.workSession,root.id);
    assert.equal(queued.text,goal);
    assert.equal(reviewAnswer(queued),answer);
    assert.doesNotMatch(queued.answer!,/old-outage/);
    const migrated = await store.object(CODING_ADVISER_GATE_KIND,root.id);
    assert.equal(migrated.legacyPlan,undefined);
    assert.equal(migrated.verify,undefined);
    assert.equal(migrated.design.approach,legacyPlan);
    assert.equal(migrated.design.format,"text");
    await restart();
    assert.deepEqual(await store.object(CODING_ADVISER_GATE_KIND,root.id),migrated);
    emp = await engine.employee.for(employeeId);
    await emp.update(s=>{ emp.task(s,id).status="running"; });
    const live = (await emp.findTask(id))!, roles:string[] = [];
    const restored = await store.session(root.id);
    const gate = new CodingAdviserGate(store,restored,async (role,q)=>{
      roles.push(role);
      assert.doesNotMatch(q,/只(?:输出|返回) JSON|旧结论|old-outage|stale/);
      if (role==="planner") return "继续沿用原路由，校验页码。";
      assert.ok(q.includes(goal) && q.includes(answer));
      assert.doesNotMatch(q,/listPage，将页码/);
      return "通过\n原路由与参数均保留。";
    },new Redactor(),()=>true);
    assert.ok((await gate.workerAdvice(live,[]))?.includes(legacyPlan));
    assert.equal(await gate.workerAdvice({...live,revision:3},[]),undefined);
    assert.equal(await gate.workerAdvice({...live,workSession:"different"},[]),undefined);
    assert.equal((await gate.before(live,[proposal()],signal))?.value.code,"coding_review_ready");
    assert.deepEqual(roles,["verifier"]);
    await emp.update(s=>{ emp.task(s,id).revision = 3; });
    const changed = (await emp.findTask(id))!;
    assert.equal(await currentCodingDesign(store,restored,changed),undefined);
    assert.equal((await gate.before(changed,[call("edit",{path:"src/list.ts"})],signal))?.value.code,"coding_plan_ready");
    assert.equal((await gate.before(changed,[proposal()],signal))?.value.code,"coding_review_ready");
    assert.deepEqual(roles,["verifier","planner","verifier"]);
  } finally {
    await engine.close();
    await store.close();
    await rm(dir,{recursive:true,force:true});
  }
});

test("startup upgrades dormant advice in bounded pages without rewriting messages or stale verdicts",async()=>{
  const dir=await mkdtemp(join(tmpdir(),"vega-advice-upgrade-"));
  const db=join(dir,"state.db");
  let store=await Store.open(db);
  const rows=async()=>store.all("SELECT id,data FROM objects WHERE kind=? ORDER BY id",CODING_ADVISER_GATE_KIND);
  try {
    const root=await store.newSession({asyncCoordinator:true,codingAdvisersV1:true,codingDesignV2:true,cwd:dir});
    const commit="a".repeat(40);
    const design={revision:7,approach:"复用旧入口",criteria:[
      {id:"D1",decision:"保留分页",acceptance:"空列表返回 []",basis:"implementation"},
      {id:"D2",decision:"运行检查",acceptance:"npm test",basis:"verification"},
      {id:"D3",decision:"核验历史",acceptance:"核对指定提交",basis:"artifact",commit},
      {id:"D4",decision:"窄屏检查",acceptance:"按钮可见",basis:"browser"},
    ]};
    const msg={role:"user" as const,text:"原始要求保留不变。"};
    await store.append(root.id,msg);
    const original=await store.messages(root.id);
    await store.transaction(async()=>{
      for (let i=0;i<105;i++)
        await store.save(CODING_ADVISER_GATE_KIND,"v1-"+i,{plan:"scope",kind:"coding",legacyPlan:"保留接口，修复第 "+i+" 项。"});
      await store.save(CODING_ADVISER_GATE_KIND,root.id,{kind:"coding",plan:"scope",framePlan:true,design,
        designReview:{key:"obsolete",findings:[{id:"D1",status:"aligned"}]},verify:{ready:true},
        legacyPlan:"stale plan",reviewRepair:{key:"old"},correctedReviewKey:"old"});
      await store.save(CODING_ADVISER_GATE_KIND,"malformed",{plan:"scope",kind:"coding",legacyPlan:'{"approach":',verify:{ready:true}});
    });
    const boot=async()=>{
      await store.close();
      store=await Store.open(db);
      const engine=await Engine.create(store,new Catalog(store,new Subscriptions(store,"")),new Chrome(store,new ChromeBridge(),""));
      await engine.close();
    };
    await boot();
    const first=await rows();
    assert.equal(first.length,107);
    assert.equal(first.filter(r=>JSON.parse(r.data).design?.format==="text").length,106);
    const saved=await store.object(CODING_ADVISER_GATE_KIND,root.id);
    assert.equal(saved.design.revision,7);
    assert.equal(saved.plan,"scope");
    assert.equal(saved.framePlan,true);
    assert.match(saved.design.approach,/保留分页：空列表返回 \[\]/);
    assert.doesNotMatch(saved.design.approach,/stale plan/);
    assert.deepEqual(saved.design.criteria.slice(1),design.criteria.slice(1));
    for (const key of ["legacyPlan","verify","designReview","reviewRepair","correctedReviewKey"]) assert.ok(!(key in saved));
    const bad=await store.object(CODING_ADVISER_GATE_KIND,"malformed");
    assert.equal(bad.unreadableAdvice,'{"approach":');
    assert.ok(!bad.plan && !bad.design && !bad.verify);
    await boot();
    assert.deepEqual(await rows(),first);
    assert.deepEqual(await store.session(root.id),root);
    assert.deepEqual(await store.messages(root.id),original);
  } finally { await store.close(); await rm(dir,{recursive:true,force:true}); }
});

for (const mode of ["consult", "automatic", "unmarked", "ready"] as const)
test("worker plans only over an independent in-flight file read: " + mode, {timeout:20000}, async ctx => {
  const { Tools } = await import("../server/core/tools");
  const dir=await mkdtemp(join(tmpdir(),"vega-plan-reads-")), store=await Store.open(":memory:");
  const engine=await Engine.create(store,new Catalog(store,new Subscriptions(store,"")),new Chrome(store,new ChromeBridge(),""));
  engine.employee.closed=true;
  const source=join(dir,"sample.ts"), contract=join(dir,"cases.json"), separate=join(dir,"other.ts");
  let finish!:()=>void, fallback: ReturnType<typeof setTimeout> | undefined;
  const pending=new Promise<void>(r=>{finish=r;}), order:string[]=[];
  let releaseInput!:()=>void, coordinator: (typeof Tools.prototype)["coordinator"];
  const inputPending=new Promise<void>(r=>{releaseInput=r;});
  const read=Tools.prototype.read;
  ctx.mock.method(Tools.prototype,"read",async function(this:typeof Tools.prototype, a:any, ...rest:any[]) {
    assert(!Object.hasOwn(a,"_planUse"));
    if (mode==="ready" && a.path===contract) { coordinator=this.coordinator; await inputPending; }
    if (a.path===separate) { order.push("waiting"); fallback=setTimeout(finish,8000); await pending; order.push("returned"); }
    return read.call(this,a,...rest);
  });
  const before=CodingAdviserGate.prototype.before;
  ctx.mock.method(CodingAdviserGate.prototype,"before",async function(this:CodingAdviserGate,...args:Parameters<typeof before>) {
    const result=await before.apply(this,args);
    if ((mode==="unmarked" && result?.value.code==="coding_plan_pending") ||
        result?.value.code==="coding_verify_pending" && args[1].some(c=>c.name==="task_complete")) finish();
    return result;
  });
  try {
    await Promise.all([writeFile(source,"export const value = 1;\n"),writeFile(contract,'{"expected":2}\n'),
      writeFile(separate,"export const quotation = 'separate';\n")]);
    await store.put("models.dev",{at:Date.now(),data:{}});
    await store.put("config",{model:"p/model",scenes:{coding:["p/model"],lightweight:["p/model"],planner:["p/model"],verifier:["p/model"]},
      provider:{p:{api:"openai-completions",baseURL:"https://unused.test",models:{model:{modalities:{input:["text"]},limit:{context:128000,output:8192}}}}}});
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)","owner","owner","unused","admin",0,Date.now(),0);
    const emp=await engine.employee.for((await engine.employee.create({name:"测试",cwd:dir},"owner")).id);
    await emp.updateProfile(p=>{p.experimentalAlignment=false;});
    await emp.control({action:"settings",useNewScheduler:true},undefined,true,undefined,{source:"ui_control",actorId:"owner"});
    const {value:{id}}=await emp.execute("",{action:"add",kind:"todo",text:"按用例修改 value。另一个独立交付项是引用 other.ts 的原文。",workKind:"coding",cwd:dir});
    let turn=0;
    const send=(...calls:Call[])=>({role:"assistant" as const,calls});
    const edit=()=>call("write",{path:source,content:"export const value = 2;\n"});
    const planner=()=>call("consult",{role:"planner",question:"根据真实的实现和用例规划本次修改。"});
    const final=()=>call("task_complete",{summary:"value 已更新为 2。",evidence:"依据已回读的源码和用例。"});
    engine.providers.chat=async (_m,_sys,rows,defs,_sig,_emit,_key,_cache,_defer,_scope,scene)=>{
      if(scene==="planner") {
        order.push("planner");
        if(mode==="ready") assert(rows.some(r=>r.text?.includes("expected")), "planner must see the returned contract input");
        assert(!defs.find(d=>d.name==="read")?.parameters.properties._planUse);
        return {role:"assistant",text:"将 sample.ts 的 value 改成用例要求的 2，随后回读源码核对。独立引文须取得原文才能交付。"};
      }
      if (mode==="unmarked" && turn>=2) {
        if (!rows.some(r=>r.asyncObservation)) return {role:"assistant",text:"等待实际查询回执。"};
        if (!rows.some(r=>r.codingAdvice?.status==="planned")) return send(planner());
        if (!rows.some(r=>r.role==="tool" && r.name==="write" && !r.error)) return send(edit());
        return send(call("task_ask_user",{question:"还需要扩展测试范围吗？",kind:"choice",options:[{label:"否",value:"no"}]}));
      }
      if (mode==="ready" && turn===2) {
        // A host read completed during inference, not before it. Only a
        // genuine late receipt on the next turn can satisfy the contract.
        assert(rows.some(r=>r.text?.includes('{"expected":2}')));
        order.push("input delivered");
        turn++; return send(planner());
      }
      ++turn;
      switch (mode==="ready" && turn>3 ? turn-1 : turn) {
        case 1:
          assert.deepEqual(defs.find(d=>d.name==="read")?.parameters.properties._planUse.enum,["separate_result"]);
          return send(...[source,contract,separate].map((path,i)=>({name:"read",id:"r"+i,arguments:{path,
            ...(i===2 && mode!=="unmarked" && {_planUse:"separate_result",target:"cloud",_after:[]})}})));
        case 2:
          if (mode==="ready") {
            assert(coordinator?.pendingReads.size===2);
            releaseInput();
            while ([...coordinator.pendingReads].some(c=>c.id==="r1")) await new Promise<void>(r=>setImmediate(r));
            assert.equal(coordinator.onlyRunningReads,undefined);
            order.push("input ready");
          }
          return send(mode==="automatic" ? edit() : planner());
        case 3: return send(mode==="unmarked" ? planner() : edit());
        case 4:
          if ((await readFile(source,"utf8")).includes("= 2")) order.push("wrote");
          return send(call("bash",{command:"printf broken > other.ts"}));
        case 5: return send(call("write",{path:separate,content:"broken"}));
        case 6: return send(call("consult",{role:"verifier",question:"核对实现"}));
        case 7: return send(final());
      }
      return send(call("task_ask_user",{question:"还需要扩展测试范围吗？",kind:"choice",options:[{label:"否",value:"no"}]}));
    };
    await emp.update(s=>{emp.task(s,id).status="running";});
    emp.busy.set(id,{session:"",computer:false});
    await emp.run(emp.task(await emp.state(),id));
    const rows=(await store.messages((await emp.findTask(id))!.workSession)).filter(r=>r.role==="tool");
    const codes=rows.map(r=>r.text||"").join(" ");
    assert.equal(rows.filter(r=>r.asyncObservation && r.name==="read" && r.text?.includes("quotation")).length,1,codes);
    const plans=rows.filter(r=>r.codingAdvice?.status==="planned");
    assert.equal(plans.length,1,codes);
    assert.equal(plans[0].text?.includes("独立 edit/write 先同批发"),mode!=="unmarked",codes);
    if (mode==="unmarked") {
      assert.match(codes,/coding_plan_pending/);
      assert(order.indexOf("returned")<order.indexOf("planner"),String(order));
    } else {
      assert.deepEqual(order,["waiting",...(mode==="ready" ? ["input ready","input delivered"] : []),"planner","wrote","returned"],codes);
      if(mode==="ready"){
        const before=rows.find(r=>r.name==="consult" && r.text?.includes("coding_plan_pending"));
        const receipts=rows.filter(r=>r.asyncObservation && r.callId==="r1");
        const after=rows.find(r=>r.codingAdvice?.status==="planned");
        assert.equal(receipts.length,1);
        assert(before && after && before.seq! < receipts[0].seq! && receipts[0].seq! < after.seq!,codes);
      }
      for (const name of ["bash","write"])
        assert(rows.some(r=>r.name===name && r.text?.includes("coding_plan_pending")),codes);
      for (const name of ["consult","task_complete"])
        assert(rows.some(r=>r.name===name && r.text?.includes("coding_verify_pending")),codes);
    }
    assert.equal(await readFile(source,"utf8"),"export const value = 2;\n");
    assert.equal(await readFile(separate,"utf8"),"export const quotation = 'separate';\n");
  } finally { clearTimeout(fallback); releaseInput(); finish(); await engine.close();await store.close();await rm(dir,{recursive:true,force:true}); }
});

test("planning overlap is pinned to the live frame, complete sibling receipts, and distinct regular read paths", async ()=>{
  const {PlannerReadOverlap}=await import("../server/core/planner-read-overlap");
  const ready=new Map([["8:input",true]]);
  const planner=call("consult",{role:"planner"}), edit=(path:string)=>call("edit",{path});
  const run=(extra:Record<string,unknown>={}, fast:Record<string,unknown>={}, sideName="read", includeInput=true) => {
    const a={id:"input",name:"read",arguments:{path:"src/input.ts",...fast}};
    const side={id:"separate",name:sideName,arguments:{path:"src/info.ts",_planUse:"separate_result",...extra}};
    let live:Call[]|undefined=[side];
    const g=new PlannerReadOverlap({cwd:"/project",asyncCoordinator:true,codingDesignV2:true} as any,{running:()=>live,unreturned:r=>!!live?.includes(r)});
    const ok=g.capture(includeInput ? [a,side] : [side],"scope",8);
    assert(!Object.hasOwn(side.arguments,"_planUse"));
    return {g,ok,side,window:()=>g.window("scope",[planner],ready),change:(reads?:Call[])=>{live=reads;}};
  };
  const f=run(), w=f.window()!;
  assert(w); assert.deepEqual(w.files,["src/info.ts"]);
  assert(!f.g.window("changed",[planner],ready));
  for(const receipts of [new Map(),new Map([["7:input",true]]),new Map([["8:input",false]])])
    assert(!f.g.window("scope",[planner],receipts));
  for(const action of [edit("src/./info.ts"),call("bash",{command:"update"}),call("mcp"),call("consult",{role:"verifier"}),proposal()])
    assert(!f.g.window("scope",[action],ready));
  f.g.approve(planner,w);
  assert(f.g.canPass(planner,f.side));
  assert(!f.g.canPass({...planner},f.side)); // model cannot copy the host permit
  f.change([{...f.side}]); assert(!f.g.live(w));
  f.change(undefined); assert(!f.g.canPass(planner,f.side));
  for (const extra of [{path:"src/input.ts",offset:50},{path:"../foreign.ts"},{path:"sqlite:blob/id"},
    {path:"/api/blobs/secret"},{path:"AGENTS.md"},{target:"client"},{_after:[1]}])
    assert(!run(extra).window(),JSON.stringify(extra));
  assert(!run({}, {_after:[1]}).window());
  assert(!run({},{},"mcp").ok);
  assert(!run({},{},"read",false).window());
  assert(!run({_planUse:true}).ok);
});
