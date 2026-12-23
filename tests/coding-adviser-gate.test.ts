import { fixturePacket, fixtureReview } from "./model-text-fixture";
import { readAdvisorPacket, readVerifierPacket } from "./advisor-packet-fixture";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ProviderError } from "../server/core/provider";
import { Catalog } from "../server/core/catalog";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Engine } from "../server/core/engine";
import { CODING_ADVISER_GATE_KIND, Store } from "../server/core/store";
import { Subscriptions } from "../server/core/subscriptions";
import { CodingAdviserGate, codingAdviserScope, currentCodingDesign, resumeInterruptedVerification } from "../server/core/coding-adviser-gate";
import { parseDesign, parsePlannerOutput } from "../server/core/coding-design";
import { reviewAnswer } from "../server/core/delivery-review";
import { readFlowCalls } from "../server/core/flow-calls";
import { Redactor } from "../server/core/util";
import type { Task } from "../server/core/employee";
import type { Call } from "../server/core/store";

const call = (name: string, args: Record<string, any> = {}): Call => ({ id: name, name, arguments: args });
const proposal = () => call("task_complete", { summary:"已修改样例并回读确认。", evidence:"以当前文件内容为准。" });
async function unit(f: (gate: CodingAdviserGate, task: Task, store: Store, id:string, calls:string[], make:()=>CodingAdviserGate) => Promise<void>,
  decide: (role:string) => string = (role:string) => role === "planner" ? "先修改再回读。" : '{"ready":true,"note":"核实了当前范围。"}') {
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
test("unclassified shell must state deliverable; explicit code or typed engineering work promotes before execution", async()=>{
  await unit(async(g,t,_s,_id,roles)=>{
    assert.equal((await g.before(t,[call("bash",{command:"python3 task.py"})],signal))?.value.code,"task_kind_needed");
    assert.equal((await g.before(t,[call("bash",{command:"python3 task.py",_workKind:"coding"})],signal))?.value.code,"coding_plan_ready");
    assert.deepEqual(roles,["planner"]);
  });
  for (const action of [call("delegate",{scene:"coding"}),call("edit",{path:"x.ts"}),call("bash",{command:"npm run build"})])
    await unit(async(g,t,_s,_id,roles)=>{
      assert.equal((await g.before(t,[action],signal))?.value.code,"coding_plan_ready");
      assert.deepEqual(roles,["planner"]);
    });
});
test("verify the current implementation once per unchanged plan, reopen after edits or scope change; late results do not authorize completion", () => unit(async(g,t,s,id,roles,make)=>{
  t.workKind = "coding";
  assert.equal((await g.before(t,[call("read")],signal))?.value.code, "coding_plan_ready");
  assert.equal(await g.before(t,[call("write")],signal),undefined);
  await s.append(id,{role:"tool",name:"write",text:"ok"});
  assert.equal((await g.before(t,[call("bash"),proposal()],signal))?.value.code,"coding_verify_after_work");
  assert.equal((await g.before(t,[proposal()],signal,true))?.value.code,"coding_verify_pending");
  assert.equal((await g.before(t,[proposal()],signal))?.value.code,"coding_review_ready");
  assert.equal(await make().before(t,[proposal()],signal),undefined);
  await s.append(id,{role:"tool",name:"edit",text:"ok"});
  assert.equal((await g.before(t,[proposal()],signal))?.value.code,"coding_review_ready");
  t.revision = 2;
  assert.equal((await g.before(t,[call("read")],signal))?.value.code,"coding_plan_ready");
  const ctl = new AbortController(); ctl.abort();
  await assert.rejects(g.before(t,[proposal()],ctl.signal));
  assert.deepEqual(roles,["planner","verifier","verifier","planner"]);
}));
test("general label cannot skip real project builds or repository source edits; issues and unknown scripts can declare intent", async()=>{
  for (const action of [call("edit",{path:"src/main.ts"}), call("bash",{command:"npm run build"}), call("ui_polish_agent")])
    await unit(async(g,t,_s,_id,roles)=>{
      t.workKind="general";
      assert.equal((await g.before(t,[action],signal))?.value.code,"coding_plan_ready");
      assert.deepEqual(roles,["planner"]);
    });
});
test("changed scope or cancellation while the adviser is running never authorizes a stale write or delivery", async () => {
  await unit(async(_g,t,store,id) => {
    t.workKind="coding";
    const session=await store.session(id); let mode="plan"; const ctl=new AbortController();
    const gate=new CodingAdviserGate(store,session,async role=>{
      if (mode==="mutate") t.revision=(t.revision||0)+1;
      if (mode==="cancel") ctl.abort();
      return role==="planner"?"先核实范围。":'{"ready":true,"note":"基于原范围。"}';
    },new Redactor(),()=>false);
    await gate.prepare(t,signal); mode="mutate";
    assert.equal((await gate.before(t,[proposal()],signal))?.value.code,"coding_scope_changed");
    mode="cancel"; await assert.rejects(gate.before(t,[call("write")],ctl.signal));
  });
});
test("explicit verifier gaps do not grant completion or spend on an identical retry", () => unit(async(g,t,_s,_id,roles)=>{
  t.profile = "coding"; await g.before(t,[call("read")],signal);
  for (let i=0;i<2;i++) assert.equal((await g.before(t,[proposal()],signal))?.value.code, "coding_verifier_gaps");
  assert.deepEqual(roles,["planner","verifier"]);
},role=>role === "planner" ? "先改后测" : '{"ready":false,"note":"缺当前提交的测试回执"}'));

const designAnswer=JSON.stringify({approach:"复用工作区已有 API，不维护第二套路由。",criteria:[{decision:"实现 result() 时调用现有 existingApi()，不另走平行实现。",acceptance:"实现结构展示调用 existingApi，结果为 7。"}]});
const finding=(status:string,ref:string, note:string)=>JSON.stringify({findings:[{id:"D1",status,note,refs:[ref]}]});
const unpack=(q:string)=>readVerifierPacket(q);
const sample=(wrong:boolean)=>"function existingApi(){return 7}\n"+"function parallelApi(){return 7}\n"+"export function result(){return "+(wrong?"parallelApi()":"existingApi()")+"}\n";
test("planner keeps complete constraints, repairs malformed fields once and preserves an accepted plan", async () => {
  const criterion = {decision:"a".repeat(512)+"尾", acceptance:"b".repeat(320)+"末", basis:"implementation"};
  const large = JSON.stringify({approach:"示例".repeat(360), criteria:[criterion]});
  const parsed = parseDesign(large, 1);
  assert.deepEqual(parsed.criteria[0], {id:"D1", ...criterion});
  const more = {approach:"large ".repeat(3000)+"end",criteria:Array(12).fill(criterion)};
  const full = parsePlannerOutput(JSON.stringify(more),2);
  assert(full.kind === "design");
  assert.equal(full.design.approach,more.approach);
  assert.equal(full.design.criteria.length,12);
  const store = await Store.open(":memory:");
  try {
    const root = await store.newSession({taskId:"a",employeeId:"b",asyncCoordinator:true,codingDesignV2:true});
    const task: Task = {id:"a",workSession:root.id,workKind:"coding",status:"running",text:"test",
      createdAt:1,profile:"lightweight",cwd:"/tmp",owner:{token:"",name:"fixture"}};
    store.employeeTask=async()=>({task} as any);
    const calls:boolean[]=[];
    let answer=large;
    const g = new CodingAdviserGate(store, root, async(role,q,_signal,repair)=>{
      assert.equal(role,"planner");
      calls.push(!!repair);
      if (repair) assert.match(q,/D1 验收依据缺少有效文本/);
      return answer;
    },new Redactor(),()=>true);
    const plan=()=>g.consult(task,call("consult",{role:"planner",question:"给出方案"}),signal);
    assert.equal((await plan()).value.designRevision,1);
    assert.deepEqual(calls,[false]);
    answer=JSON.stringify({approach:"private-sentinel",criteria:[{decision:"one"}]});
    const invalid=await plan();
    assert(invalid.error && invalid.stop);
    assert.match(invalid.value.reason,/D1 验收依据缺少有效文本/);
    assert.doesNotMatch(invalid.value.reason,/private-sentinel/);
    assert.deepEqual(calls,[false,false,true]);
    assert.deepEqual(await currentCodingDesign(store,root,task),parsed);
  } finally { await store.close(); }
});

test("only the originating conversation can confirm an unlabelled plan, and verifier retries cannot replan", async () => {
  const store=await Store.open(":memory:");
  try {
    const root=await store.newSession({taskId:"a",employeeId:"b",asyncCoordinator:true,codingDesignV2:true});
    const task:Task={id:"a",workSession:root.id,workKind:"coding",status:"running",text:"实现路由",
      createdAt:1,profile:"lightweight",cwd:"/tmp",owner:{token:"",name:"fixture"}};
    store.employeeTask=async()=>({task} as any);
    const raw="复用现有路由，空输入返回空数组。\n- 命令验收：npm test -- *.test.ts\n浏览器验收：检查空态";
    const calls:string[]=[];
    let fallback=true;
    const gate=new CodingAdviserGate(store,root,async(role,question,_signal,repair)=>{
      calls.push(role+(repair?"-clarify":""));
      if(role==="planner") {
        if(repair) assert.match(question,/采用上份方案/);
        return {text:repair?"采用上份方案。":raw,phaseSession:repair&&fallback?"other":"origin"};
      }
      assert.doesNotMatch(question,/npm test|检查空态/);
      assert.match(question,/空输入返回空数组/);
      return repair?"结论：未通过。路由返回了空对象。":"尚未明确给出结论。";
    },new Redactor(),()=>true);
    const action=call("consult",{role:"planner",question:"规划路由"});
    const refused=await gate.consult(task,action,signal);
    assert(refused.error && refused.stop);
    assert.equal(await currentCodingDesign(store,root,task),undefined);
    fallback=false;
    const accepted=await gate.consult(task,action,signal);
    assert.equal(accepted.value.designRevision,1);
    assert.match(accepted.value.plan,/npm test -- \*\.test\.ts/);
    assert.deepEqual((await currentCodingDesign(store,root,task))!.criteria.map(c=>c.basis),
      ["implementation","verification","browser"]);
    const result=await gate.before(task,[proposal()],signal);
    assert.equal(result?.value.code,"coding_verifier_gaps");
    assert.match(result?.value.reason,/空对象/);
    assert.equal((await gate.before(task,[proposal()],signal))?.value.code,"coding_verifier_gaps");
    assert.deepEqual(calls,["planner","planner-clarify","planner","planner-clarify","verifier","verifier-clarify"]);
  } finally {await store.close();}
});

test("legacy resume after failed verifier and failed planner restores the saved design, not the failed proposal", async () => {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store,new Catalog(store,new Subscriptions(store,"")),new Chrome(store,new ChromeBridge(),""));
  engine.employee.closed=true;
  try {
    const employee=(await engine.employee.create({name:"fixture"},"owner")).id;
    const emp=await engine.employee.for(employee);
    const {value:{id}}=await emp.execute("",{action:"add",kind:"todo",text:"实现示例",workKind:"coding"});
    const root=await store.newSession({taskId:id,ownerId:"owner",employeeId:employee,asyncCoordinator:true,codingAdvisersV1:true,codingDesignV2:true});
    const user="保留原始输入，用户原文也可能提到上次结果。";
    await emp.update(s=>{ Object.assign(emp.task(s,id),{workSession:root.id,status:"failed",revision:2,answer:user}); });
    const task=(await emp.findTask(id))!;
    const scope=codingAdviserScope(task);
    const design=parseDesign(designAnswer,3);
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
      assert.equal(unpack(q).design.revision,3);
      return finding("deviation","","实现使用了另一条路径");
    },new Redactor(),()=>true);
    assert.equal(await make().prepare(live,signal),undefined);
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

type Scenario="normal"|"correct"|"invalid"|"outage"|"denied"|"decision";
async function run(kind:"coding"|"general", missing=false, untagged=false, deviation=false, scenario:Scenario="normal", prose=false) {
  const store = await Store.open(":memory:");
  const dir = await mkdtemp(join(tmpdir(),"vega-coding-gate-"));
  const engine = await Engine.create(store,new Catalog(store,new Subscriptions(store,"")), new Chrome(store,new ChromeBridge(),""));
  engine.employee.closed=true;
  try {
    const roles = missing ? {} : { planner:["p/test"], verifier:["p/review"] };
    await store.put("config",{model:"p/test",scenes:{lightweight:["p/test"],coding:["p/test"],...roles},
      provider:{p:{api:"openai-completions",baseURL:"https://unused.test",models:Object.fromEntries(["test","review"].map(k=>[k,{modalities:{input:["text"]},limit:{context:128000,output:8192}}]))}}});
    const emp=await engine.employee.for((await engine.employee.create({name:"例",cwd:dir}, "owner")).id);
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)","owner","owner","unused","admin",0,Date.now(),0);
    await emp.control({action:"settings",useNewScheduler:true}, undefined,true,undefined,{source:"ui_control",actorId:"owner"});
    const chat=await emp.chat("owner");
    let firstPacket="", manuallyResumed=false;
    const {value:{id}}=await emp.execute("",{action:"add",kind:"todo",text:"完成样例交付", ...(untagged ? {} : {workKind:kind})});
    const file=join(dir,kind==="coding"?"fixture.js":"result.txt"), steps:string[]=[];
    if(deviation) await writeFile(join(dir,"verify.test.mjs"),"import {test} from 'node:test'; import assert from 'node:assert/strict'; import {result} from './fixture.js'; test('public behavior',()=>assert.equal(result(),7));");
    let n=0, outageAttempts=0, deniedAttempts=0;
    engine.providers.chat=async (model,_sys,rows,_defs,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
      if(scene === "planner"){
        steps.push("plan");
        assert(_defs.some((d:any)=>d.name==="read") && _defs.some((d:any)=>d.name==="phase_context"), "planner must receive real read-only tools");
        assert(!_defs.some((d:any)=>["write","edit","bash","vault_get","ask_parent"].includes(d.name)), "planner must stay strictly read-only");
        await assert.rejects(readFile(file));
        return {role:"assistant",text:prose?"实现方案\n复用 existingApi()，不新增平行实现。":designAnswer};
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
        assert.equal(model.id,"review");
        if(prose) assert.match(packet.plan,/existingApi/);
        else assert.equal(packet.design.approach,JSON.parse(designAnswer).approach);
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
      if(scene === "delivery-review"){ steps.push("audit"); const info=fixturePacket(rows.at(-1)!.text!); return {role:"assistant",text:fixtureReview(rows.at(-1)!.text!, { passed:true,basis:"receipts",refs:info.receipts.map((r:any)=>r.ref),missing:[]})}; }
      assert(++n<18,JSON.stringify(rows.slice(-3)));
      const writes=rows.filter(r=>r.role==="tool" && r.name==="write" && !r.error);
      const checked=rows.filter(r=>r.role==="tool" && r.name==="bash" && !r.error);
      const reads=rows.filter(r=>r.role==="tool" && r.name==="read" && !r.error);
      const gap=rows.some(r=>r.role==="tool" && r.codingAdvice?.status==="gaps");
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
      if(scenario==="invalid"){assert(t.reviewHold?.verifier && notice.progress && !t.waitingAssist);assert.match(notice.text!,prose ? /请明确给出一个总结论/ : /D1（实现约束）没有有效的对齐判断/);assert.doesNotMatch(notice.text!,/实际回执/);}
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
    } else if(missing){assert.equal(t?.status,"waiting",JSON.stringify(t));await assert.rejects(readFile(file));assert.match(t!.waiting,/规划器、验证器没有配置模型/);assert.match(notices.at(-1)?.text || "",/场景模型/);}
    else { assert.equal(t?.status,"done",JSON.stringify(log.slice(-4))); assert.equal(await readFile(file,"utf8"),kind==="coding"?sample(false):"fixture\n");
      if(deviation){ assert.equal(log.filter(x=>x.name==="bash" && !x.error).length,2); const trail=log.flatMap(x=>x.codingAdvice?.findings||[]); assert.deepEqual(trail.map(f=>f.status),["deviation","aligned"]); } }
    const graph = await readFlowCalls(store, t!.workSession);
    assert.deepEqual(graph.calls.map(c=>c.role), steps.map(s=>s === "plan" ? "planner" : s === "verify" ? "verifier" : "audit"),
      "graph reflects calls across real worker, adviser and audit boundaries without counting audit twice");
    assert.ok(graph.calls.every(c=>c.endedAt && c.status === ((scenario==="outage" || scenario==="denied") && c.role==="verifier"?"failed":"returned") && !c.receipt));
    if (kind === "coding" && !missing) {
      const advisorStages = (await store.sessionsByStageSource(t!.workSession)).filter(s => s.phaseRole === "planner" || s.phaseRole === "verifier");
      assert.ok(advisorStages.length >= 1, "coding advisers must persist real child phase sessions");
      assert.ok(advisorStages.every(s => s.readOnly === true && Array.isArray(s.phaseRuns) && s.phaseRuns.length >= 1));
      assert.ok(graph.calls.filter(c => c.role === "planner" || c.role === "verifier").every(c => c.sessionId && advisorStages.some(s => s.id === c.sessionId)));
    }
    const v=graph.calls.filter(c=>c.role==="verifier"); if(scenario==="invalid" || scenario==="correct") assert.deepEqual(v.map(c=>!!c.retry),[false,true]);
    if(scenario!=="normal"){
      assert.deepEqual(steps,scenario==="decision"?["plan"]:["plan","verify",...(["correct","invalid"].includes(scenario)?["verify"]:[]),...(scenario==="correct"?["audit"]:[])]);
      if(scenario==="invalid") {
        manuallyResumed=true;
        await emp.control({action:"settings",useNewScheduler:false},undefined,true,undefined,{source:"ui_control",actorId:"owner"});
        await emp.control({action:"answer",id,text:"重新核查"},undefined,true,undefined,{source:"ui_control",actorId:"owner"});
        const queued=await emp.findTask(id);assert.equal(queued?.status,"queued");assert.equal(queued.workSession,t.workSession);
        await emp.update(s=>{emp.task(s,id).status="running";});emp.busy.set(id,{session:t.workSession,computer:false});
        await emp.run(emp.task(await emp.state(),id));
        const done=await emp.findTask(id);assert.equal(done?.status,"done");assert.equal(done.workSession,t.workSession);
        assert.equal((await store.messages(t.workSession)).filter(m=>m.name==="write" && !m.error).length,1);
        assert.deepEqual(steps,["plan","verify","verify","verify","audit"]);
      }
      return;
    }
    assert.deepEqual(steps,missing?[]:[...(kind === "coding"?["plan","verify",...(deviation?["verify"]:[])]:[]),"audit"]);
  } finally { await engine.close();await store.close();await rm(dir,{recursive:true,force:true}); }
}
test("worker entry: coding before write and before audit; general no advisers", async()=>{ await run("coding");await run("general"); });
test("new scheduler worker parks before writing when mandatory advisers are missing", ()=>run("coding",true));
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
    },new Redactor(),()=>true);
    const bash=(command:string)=>gate().before(task,[call("bash",{command})],signal);
    const consult=()=>gate().consult(task,call("consult",{role:"planner",question:"结合上面的需求制定方案"}),signal);
    assert.equal((await bash('cd work && ls -la && for d in chains/*/; do echo "$d"; ls -la "$d"; done'))?.value.code,"coding_recon_command");
    assert.equal((await bash("cd /tmp && rm -f p.html && curl -sS -o p.html "+url))?.value.code,"coding_recon_command");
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
