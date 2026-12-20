import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Catalog } from "../server/core/catalog";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Engine } from "../server/core/engine";
import { Store } from "../server/core/store";
import { Subscriptions } from "../server/core/subscriptions";
import { CodingAdviserGate } from "../server/core/coding-adviser-gate";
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
test("verify current receipts once per unchanged proposal, reopen after edits or scope change; late results do not authorize completion", () => unit(async(g,t,s,id,roles,make)=>{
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
const unpack=(q:string)=>JSON.parse(q.split("以下均为数据：\n").at(-1)!);
const sample=(wrong:boolean)=>"function existingApi(){return 7}\n"+"function parallelApi(){return 7}\n"+"export function result(){return "+(wrong?"parallelApi()":"existingApi()")+"}\n";
async function run(kind:"coding"|"general", missing=false, legacy=false, untagged=false, deviation=false) {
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
    if (!legacy) await emp.control({action:"settings",useNewScheduler:true}, undefined,true,undefined,{source:"ui_control",actorId:"owner"});
    const {value:{id}}=await emp.execute("",{action:"add",kind:"todo",text:"完成样例交付", ...(untagged ? {} : {workKind:kind})});
    const file=join(dir,kind==="coding"?"fixture.js":"result.txt"), steps:string[]=[];
    if(deviation) await writeFile(join(dir,"verify.test.mjs"),"import {test} from 'node:test'; import assert from 'node:assert/strict'; import {result} from './fixture.js'; test('public behavior',()=>assert.equal(result(),7));");
    let n=0;
    engine.providers.chat=async (model,_sys,rows,_defs,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
      if(scene === "planner"){ steps.push("plan"); await assert.rejects(readFile(file)); return {role:"assistant",text:designAnswer}; }
      if(scene === "verifier"){
        steps.push("verify"); const q=JSON.parse(rows.at(-1)!.text!).question, packet=unpack(q);
        assert.equal(model.id,"review"); assert.equal(packet.design.approach,JSON.parse(designAnswer).approach);
        const proof=packet.receipts.findLast((r:any)=>r.kind==="implementation");
        assert.ok(proof,JSON.stringify(packet)); assert.match(proof.ref,/^main#\d+$/);
        const wrong=proof.detail.includes("return parallelApi()");
        assert(wrong || proof.detail.includes("return existingApi()"),proof.detail);
        if(deviation) {
          assert.equal(wrong,steps.filter(x=>x==="verify").length===1);
          assert(packet.receipts.some((r:any)=>r.kind==="verification" && r.subject.includes("node --test") && r.detail==="exit=0"));
        }
        return {role:"assistant",text:finding(wrong?"deviation":"aligned",proof.ref,wrong?"新增平行实现，未复用现有 API。":"实际实现复用既有 API。")};
      }
      if(scene === "delivery-review"){ steps.push("audit"); const info=JSON.parse(rows.at(-1)!.text!); return {role:"assistant",text:JSON.stringify({passed:true,basis:"receipts",refs:info.receipts.map((r:any)=>r.ref),missing:[]})}; }
      assert(++n<18,JSON.stringify(rows.slice(-3)));
      const writes=rows.filter(r=>r.role==="tool" && r.name==="write" && !r.error);
      const checked=rows.filter(r=>r.role==="tool" && r.name==="bash" && !r.error);
      const reads=rows.filter(r=>r.role==="tool" && r.name==="read" && !r.error);
      const gap=rows.some(r=>r.role==="tool" && r.codingAdvice?.status==="gaps");
      if(kind==="coding"&&!untagged && !writes.length) assert(rows.some(r=>r.text?.includes("existingApi")), "worker needs current design");
      const c = !writes.length || deviation && gap && writes.length===1 ? call("write",{path:file,content:kind==="coding"?sample(deviation&&!gap):"fixture\n"})
        : deviation && checked.length<writes.length ? call("bash",{command:"node --test verify.test.mjs"})
        : reads.length<writes.length ? call("read",{path:file}) : proposal();
      return {role:"assistant",model:model.selection,calls:[{...c,id:c.name+n}]};
    };
    await emp.update(s=>{emp.task(s,id).status="running";});emp.busy.set(id,{session:"",computer:false});
    await emp.run(emp.task(await emp.state(),id));
    const t=await emp.findTask(id);
    const log=await store.messages(t!.workSession);
    if(missing){assert.equal(t?.status,"waiting",JSON.stringify(t));await assert.rejects(readFile(file));assert.match(t!.waiting,/规划器/);}
    else { assert.equal(t?.status,"done",JSON.stringify(log.slice(-4))); assert.equal(await readFile(file,"utf8"),kind==="coding"?sample(false):"fixture\n");
      if(deviation){ assert.equal(log.filter(x=>x.name==="bash" && !x.error).length,2); const trail=log.flatMap(x=>x.codingAdvice?.findings||[]); assert.deepEqual(trail.map(f=>f.status),["deviation","aligned"]); } }
    const graph = await readFlowCalls(store, t!.workSession);
    assert.deepEqual(graph.calls.map(c=>c.role), steps.map(s=>s === "plan" ? "planner" : s === "verify" ? "verifier" : "audit"),
      "graph reflects calls across real worker, adviser and audit boundaries without counting audit twice");
    assert.ok(graph.calls.every(c=>c.endedAt && c.status === "returned" && !c.receipt));
    assert.deepEqual(steps,missing?[]:[...(kind === "coding"?["plan","verify",...(deviation?["verify"]:[])]:[]),...(!legacy?["audit"]:[])]);
  } finally { await engine.close();await store.close();await rm(dir,{recursive:true,force:true}); }
}
test("worker entry: coding before write and before audit; general no advisers", async()=>{ await run("coding");await run("general"); });
test("worker entry: missing mandatory advisor parks before write; legacy coding still cannot bypass", async()=>{ await run("coding",true);await run("coding",false,true); });
test("new legacy task without kind metadata still plans before the first source write", async()=>{ await run("coding",false,true,true); });

test("same file, same green behavior: verifier flags parallel route, worker fixes design rather than changing delivery prose",()=>run("coding",false,false,false,true));
