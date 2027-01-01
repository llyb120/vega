import test from "node:test";
import assert from "node:assert/strict";
import { CodingAdviserGate, currentCodingDesign } from "../server/core/coding-adviser-gate";
import { Store, type Call, type Message } from "../server/core/store";
import { designEvidence, implementationContext, missingRequestedChecks, plannerAdvice, reviewDesign, type DesignEvidence } from "../server/core/coding-design";
import { Redactor } from "../server/core/util";
import { plannerContext } from "../server/core/planner-context";
import type { Task } from "../server/core/employee";

const signal = new AbortController().signal;
const read = (path = "src/jobs.ts"): Call => ({id:path, name:"read", arguments:{path}});
const edit: Call = {id:"e", name:"edit", arguments:{path:"src/jobs.ts"}};
const shell = (command: string): Call => ({id:"b",name:"bash",arguments:{command}});
const consult: Call = {id:"p",name:"consult",arguments:{role:"planner",question:"核对当前入口及验收条件"}};
const done: Call = {id:"d",name:"task_complete",arguments:{summary:"入口位于 src/jobs.ts 第 9 行",evidence:"见本轮原文",reportBody:"src/jobs.ts:9"}};
const study = "## 调研方案：入口核对\n检查 runJob 的调用者。\n## 验收标准\n给出文件和行号。";
const design = "实现方案\n保留调研方案确认的入口，修改返回值。\n## 验收标准\n返回 42。";
const entry = "9|export function runJob(){return 7}";

async function fixture(text: string, kind: "coding"|"general" = "general") {
  const db = await Store.open(":memory:");
  const root = await db.newSession({taskId:"t", employeeId:"dev", asyncCoordinator:true, codingDesignV2:true});
  const task: Task = {id:"t",workSession:root.id,workKind:kind,status:"running",text,
    createdAt:1,profile:"lightweight",cwd:"/repo",owner:{name:"fixture",token:""}};
  db.employeeTask = async()=>({task} as any);
  const requests: string[] = [];
  const make = (answer = design) => new CodingAdviserGate(db,root,async(role,question)=>{
    assert.equal(role,"planner");
    requests.push(question);
    return answer;
  },new Redactor(),path=>path.endsWith(".ts"));
  async function record(c: Call, text = entry, extra: Partial<Message> = {}) {
    await db.append(root.id,{role:"assistant",calls:[c]});
    await db.append(root.id,{role:"tool",name:c.name,callId:c.id,text,...extra});
  }
  return {db,root,task,requests,make,record};
}

for (const probe of [read(),shell("rg -n runJob src/jobs.ts"),{id:"sym",name:"polaris",arguments:{task:"定位 runJob 定义"}}]) {
  test("single fact can close without an adviser after "+probe.name,async t=>{
    const f=await fixture("只查 runJob 定义位置");
    t.after(()=>f.db.close());
    assert.equal(await f.make().before(f.task,[probe],signal),undefined);
    await f.record(probe);
    assert.equal(await f.make().before(f.task,[done],signal),undefined);
    assert.deepEqual(f.requests,[]);
  });
}

test("a grounded implementation plan is required after read-only advice even across reload",async t=>{
  const f=await fixture("分析调用链");
  t.after(()=>f.db.close());
  assert.equal(await f.make().before(f.task,[read()],signal),undefined);
  await f.record(read());
  assert.equal((await f.make(study).consult(f.task,consult,signal)).value.designRevision,1);
  assert.equal(await f.make().before(f.task,[done],signal),undefined);
  assert.equal(await currentCodingDesign(f.db,f.root,f.task,{implementationOnly:true,hasSourceMutation:true}),undefined);
  const plan=await f.make().before(f.task,[edit],signal);
  assert.equal(plan?.value.code,"coding_plan_ready");
  assert.equal(plan?.value.executed,false);
  assert.match(String(plan?.value.reason),/执行指定检查.*回读改动处/);
  assert.match(f.requests[1],/runJob/);
  assert.equal((await currentCodingDesign(f.db,f.root,f.task))?.revision,2);
  assert.equal(await f.make().before(f.task,[edit],signal),undefined);
  assert.equal(f.requests.length,2);
});

test("a research plan cannot approve a change-plan publication",async t=>{
  const f=await fixture("分析调用链");
  t.after(()=>f.db.close());
  await f.make(study).consult(f.task,consult,signal);
  const publish: Call={id:"s",name:"task_progress",arguments:{stepOutput:{step:1,label:"代码改动方案",
    text:"# 代码改动方案\n修改 src/jobs.ts 中的 runJob()，保留现有路由，更新返回值并补充边界测试。"}}};
  assert.equal((await f.make().before(f.task,[publish],signal))?.value.code,"coding_plan_needed");
});

test("a research-only answer cannot release a real edit or start a formatting loop",async t=>{
  const f=await fixture("修改入口","coding");
  t.after(()=>f.db.close());
  const stop=await f.make(study).before(f.task,[edit],signal);
  assert.equal(stop?.value.code,"coding_adviser_unavailable");
  assert.equal(stop?.value.executed,false);
  assert.equal(f.requests.length,1);
  assert.equal(await currentCodingDesign(f.db,f.root,f.task),undefined);
});

test("a general label cannot skip the write gate through a source redirect",async t=>{
  const f=await fixture("只查入口");
  t.after(()=>f.db.close());
  const first=await f.make().before(f.task,[shell("rg -n runJob src > src/result.ts")],signal);
  assert.equal(first?.value.code,"coding_plan_ready");
  assert.equal(first?.value.executed,false);
});

test("a mixed read and edit allows only dispatcher-selected independent reads",async t=>{
  const f=await fixture("修改入口","coding");
  t.after(()=>f.db.close());
  const split=await f.make().before(f.task,[read(),edit],signal,false,undefined,()=>true);
  assert.equal(split?.value.code,"coding_recon_first");
  assert.deepEqual(f.requests,[]);
  await f.record(read());
  assert.equal((await f.make().before(f.task,[edit],signal))?.value.code,"coding_plan_ready");
  assert.match(f.requests[0],/function runJob/);
});

test("failed, historical and private probes cannot trigger an ungrounded expansion",async t=>{
  const f=await fixture("分析调用链");
  t.after(()=>f.db.close());
  for(const flag of [{error:true},{historicalRead:true as const},{privateResultRef:"private"}]){
    assert.equal(await f.make().before(f.task,[read()],signal),undefined);
    await f.record(read(),"stale-sentinel",flag);
  }
  assert.equal(await f.make().before(f.task,[read()],signal),undefined);
  assert.deepEqual(f.requests,[]);
  await f.record(read());
  assert.equal((await f.make(study).before(f.task,[read("src/caller.ts")],signal))?.value.code,"coding_plan_ready");
  assert.doesNotMatch(f.requests[0],/stale-sentinel/);
  assert.match(f.requests[0],/function runJob/);
});

test("parallel probes and repeated observations do not consume separate discovery batches",async t=>{
  const f=await fixture("查一下这个入口");
  t.after(()=>f.db.close());
  const calls=[read(),read("src/b.ts"),read("src/c.ts")];
  assert.equal(await f.make().before(f.task,calls,signal),undefined);
  await f.db.append(f.root.id,{role:"assistant",calls});
  for(const c of calls)await f.db.append(f.root.id,{role:"tool",callId:c.id,name:c.name,text:entry});
  await f.record(read());
  for (const path of ["src/d.ts","src/e.ts"]) {
    assert.equal(await f.make().before(f.task,[read(path)],signal),undefined);
    await f.record(read(path));
  }
  assert.deepEqual(f.requests,[]);
  assert.equal((await f.make(study).before(f.task,[read("src/f.ts")],signal))?.value.code,"coding_plan_ready");
});

test("a new scope gets its own discovery and cannot use a prior plan for publication",async t=>{
  const f=await fixture("分析调用链");
  t.after(()=>f.db.close());
  await f.make().before(f.task,[read()],signal);
  await f.record(read());
  await f.make(study).consult(f.task,consult,signal);
  f.task.revision=2;
  f.task.cycleBoundarySeq=2;
  assert.equal(await f.make().before(f.task,[read()],signal),undefined);
  assert.equal((await f.make().before(f.task,[done],signal))?.value.code,"coding_plan_needed");
  assert.equal(f.requests.length,1);
});

test("single-file rg preserves path without forwarding the search term or ambiguous paths",async t=>{
  const f=await fixture("分析仓库代码调用链");
  t.after(()=>f.db.close());
  const context=(cmd:string)=>plannerContext(f.task,[
    {seq:1,role:"assistant",calls:[shell(cmd)]},
    {seq:2,role:"tool",name:"bash",callId:"b",text:"9:function runJob() {}",commandReceipt:{exit:0}}
  ],new Redactor());
  const ctx=context("rg -n querySentinel src/jobs.ts");
  assert.equal(ctx.sourceBatches,1);
  assert.equal(ctx.materials[0].source,"bash src/jobs.ts");
  assert.doesNotMatch(JSON.stringify(ctx),/querySentinel/);
  for(const cmd of ["rg -n foo src/a.ts src/b.ts","rg -n foo ../src/jobs.ts","rg -n foo .env/jobs.ts","rg -n foo src/jobs.ts | head"])
    assert.equal(context(cmd).sourceBatches,0,cmd);
});

test("a failed lookup, README and package metadata cannot substantiate a source claim",async t=>{
  const f=await fixture("查 runJob 的定义位置");
  t.after(()=>f.db.close());
  assert.equal(await f.make().before(f.task,[read()],signal),undefined);
  await f.record(read(),"failure",{error:true});
  await f.record(read("README.md"),"the documentation mentions jobs.ts");
  await f.record(read("package.json"),'{"main":"src/jobs.ts"}');
  await f.record(read("src/jobs.ts.notes"),"stale notes");
  assert.equal((await f.make().before(f.task,[done],signal))?.value.code,"coding_source_needed");
  assert.equal(await f.make().before(f.task,[{...done,arguments:{...done.arguments,summary:"未能读取源码",caveats:["无法确认定义位置"]}}],signal),undefined);
  assert.deepEqual(f.requests,[]);
});

test("a coding review may inspect first, but cannot finish without the implementation check",async t=>{
  const f=await fixture("核查当前实现","coding");
  t.after(()=>f.db.close());
  assert.equal(await f.make().before(f.task,[read()],signal),undefined);
  await f.record(read());
  assert.equal((await f.make().before(f.task,[done],signal))?.value.code,"coding_plan_needed");
  assert.deepEqual(f.requests,[]);
});

test("explicit research advice cannot authorize a root source write before any probe",async t=>{
  for (const write of [{id:"w",name:"write",arguments:{path:"index.ts",content:"export const n=2"}},shell("echo 2 > index.ts")]) {
    const f=await fixture("分析调用链");
    t.after(()=>f.db.close());
    await f.make(study).consult(f.task,consult,signal);
    const next=await f.make().before(f.task,[write],signal);
    assert.equal(next?.value.code,"coding_plan_ready");
    assert.equal(next?.value.executed,false);
    assert.equal(f.requests.length,2);
  }
});

test("a requested test cannot be replaced by another successful command or an earlier pass",()=>{
  const task="只改函数。执行 node --test 并报告结果。";
  const pass={subject:"node --test",detail:"exit=0"};
  const fail={subject:"node --test",detail:"exit=1"};
  for(const rows of [[],[fail],[pass,fail],[{subject:"npm run check",detail:"exit=0"}]])
    assert.deepEqual(missingRequestedChecks(task,rows),["node --test"]);
  for(const rows of [[pass],[fail,pass],[{subject:"npm run check && node --test",detail:"job 7 exit=0"}]])
    assert.deepEqual(missingRequestedChecks(task,rows),[]);
});

test("a comma introducing a report request preserves the required command",()=>{
  const unrelated=[{subject:"npm run check",detail:"exit=0"}];
  for(const text of ["跑 node --test，报告结果及改动位置。","跑 node --test，报告通过数、失败和改动行。","请执行 `node --test`, 汇报测试结果。"]){
    assert.deepEqual(missingRequestedChecks(text, unrelated), ["node --test"]);
    assert.deepEqual(missingRequestedChecks(text, [{subject:"node --test",detail:"exit=0"}]), []);
    assert.deepEqual(missingRequestedChecks(text, [{subject:"node --test",detail:"exit=1"}]), ["node --test"]);
  }
  for(const text of ["假如方便，跑 node --test，报告结果。","不要跑 node --test，报告结果。","跑 node --test，或者换用 npm test。","跑 node --test，报告结果即可吗？","执行 `node --test，报告结果`。","运行 npm test，报告结果仅供参考。"])
    assert.deepEqual(missingRequestedChecks(text, []), []);
});

test("only clear user instructions bind recognized check labels",()=>{
  assert.deepEqual(missingRequestedChecks("请运行 `npm test`。然后执行 cargo check。",[]),["npm test","cargo check"]);
  for(const s of ["如果时间允许，执行 node --test。","不要执行 node --test。","可以运行 npm test 吗？","例如：执行 npm test。","考虑运行 npm test。","执行 echo ok。","运行 npm test 或 cargo test。","Run npm test if feasible."])
    assert.deepEqual(missingRequestedChecks(s,[]),[]);
});

test("a misplaced verification request cannot rewrite an existing plan after an edit",async t=>{
  const f=await fixture("修复入口","coding");
  t.after(()=>f.db.close());
  const ask=(question:string)=>f.make().consult(f.task,{...consult,arguments:{role:"planner",question}},signal);
  await ask("先制定方案");
  await f.record(edit,"+ 9 return 42");
  assert.equal((await ask("请独立验证本帧实现是否符合要求")).value.code,"coding_verification_route");
  assert.equal(f.requests.length,1);
  assert.equal((await currentCodingDesign(f.db,f.root,f.task))?.revision,1);
  assert.equal((await ask("请独立验证当前约束并修订方案")).value.designRevision,2);
  assert.equal(f.requests.length,2);
});

test("late reads join the originating turn even across repeated call ids",async t=>{
  const f=await fixture("调研调用链");
  t.after(()=>f.db.close());
  const req=(path:string)=>({...read(path),id:"same"});
  const rows:Message[]=[
    {seq:1,role:"assistant",calls:[req("src/entry.ts"),read("src/next.ts")]},
    {seq:2,role:"tool",name:"read",callId:"same",asyncPending:{batch:1,index:1},text:"pending"},
    {seq:3,role:"assistant",calls:[req("src/other.ts")]},
    {seq:4,role:"tool",name:"read",callId:"same",asyncObservation:{batch:1,index:1},text:"1|entry()"},
    {seq:5,role:"tool",name:"read",callId:"src/next.ts",asyncObservation:{batch:1,index:2},text:"2|next()"},
    {seq:6,role:"tool",name:"read",callId:"same",asyncObservation:{batch:1,index:2},text:"mismatch"},
    {seq:7,role:"tool",name:"read",callId:"same",asyncObservation:{batch:9,index:1},text:"future"}
  ];
  const ctx=plannerContext(f.task,rows,new Redactor());
  assert.equal(ctx.sourceBatches,1);
  assert.deepEqual(ctx.materials.map(x=>x.source),["read src/entry.ts","read src/next.ts"]);
  assert.equal(plannerContext(f.task,rows.slice(2),new Redactor()).sourceBatches,0);
});

test("source selection reserves named files and tests and retains distinct ranges",async t=>{
  const f=await fixture("分析 src/main.ts 和 src/api.ts 的调用链");
  t.after(()=>f.db.close());
  const rows:Message[]=[];
  const add=(path:string,text:string,offset=1)=>{
    const c=read(path);c.arguments.offset=offset;
    rows.push({role:"assistant",seq:rows.length+1,calls:[c]},{role:"tool",seq:rows.length+2,name:"read",callId:c.id,text});
  };
  add("src/main.ts","1|obsolete");
  add("src/main.ts","50|otherRange",50);
  add("src/api.ts","1|contract");
  add("tests/main.test.ts","1|boundaryCase");
  add("src/main.ts","1|fresh");
  for(let i=0;i<18;i++)add("src/f"+i+".ts",String(i)+"x".repeat(4400));
  for(let i=0;i<15;i++)add("src/last.ts","repeated");
  const {materials}=plannerContext(f.task,rows,new Redactor());
  const text=materials.map(x=>x.text).join("");
  assert.ok(text.length<=12000 && materials.length<=10);
  assert.doesNotMatch(text,/obsolete/);
  for (const marker of ["fresh","otherRange","boundaryCase","contract","repeated"])
    assert.equal(text.split(marker).length,2);
});

test("a batch hands implementation, caller and test to the planner without duplicate probes",async t=>{
  const f=await fixture("修复 src/jobs.ts","coding");
  t.after(()=>f.db.close());
  const calls=["src/jobs.ts","src/dispatch.ts","tests/jobs.spec.ts"].map(x=>read(x));
  assert.equal(await f.make().before(f.task,calls,signal),undefined);
  await f.db.append(f.root.id,{role:"assistant",calls});
  for (const [i,c] of calls.entries())
    await f.db.append(f.root.id,{role:"tool",callId:c.id,name:c.name,text:"1|evidence"+i});
  await f.make().consult(f.task,consult,signal);
  assert.equal(f.requests.length,1);
  for (let i=0;i<3;i++)assert.equal(f.requests[0].split("evidence"+i).length,2);
  assert.equal(await f.make().before(f.task,[edit],signal),undefined);
});

test("late requested symbols survive long observations with their lines and tail",async t=>{
  const f=await fixture("定位 calculateNetAmount 的分支");
  t.after(()=>f.db.close());
  await f.record(read(),"1|entry\n"+"2|const filler = 0;\n".repeat(420)+"423|function calculateNetAmount() {}\n"+"424|other\n".repeat(400)+"825|end");
  const rows=(await f.db.sharedMessages(f.root.id)).rows;
  const body=plannerContext(f.task,rows,new Redactor()).materials[0].text;
  for(const x of ["1|entry","423|function calculateNetAmount","825|end","[…节选…]"])assert.ok(body.includes(x),x);
  assert.ok(body.length<=3200);
});

function polarisPacket(blocks:string[],question="定位 checkThreshold",count=blocks.length) {
  const task={text:"调研调用链",cwd:"/repo"} as Task;
  const call={name:"polaris",id:"p",arguments:{root:"/repo",task:task.text}};
  const text="Polaris 检索完成（轮次=1，片段="+count+"）\n检索根目录：/repo\n\n## 检索结论\nnotSource\n\n"+blocks.join("\n\n");
  return plannerContext(task,[{seq:1,role:"assistant",calls:[call]},
    {seq:2,role:"tool",name:"polaris",callId:"p",text}],new Redactor(),question);
}

test("mixed Polaris files retain only numbered, eligible source and count once",()=>{
  const ctx=polarisPacket([
    "=== /repo/bad.ts (lines 1-1 / 5) ===\n1|sameFile",
    "=== /repo/src/a.ts (lines 3-3 / 4) ===\n3|checkThreshold()",
    "=== /repo/bad.ts (lines 4-4 / 5) ===\n4|password = 'sample'",
    "=== /repo/.env (lines 1-1 / 1) ===\n1|private",
    "=== /repo/../other.ts (lines 1-1 / 1) ===\n1|outside",
    "=== /repo/b.ts (lines 1-1 / 1) ===\n1|entry()"
  ]);
  assert.deepEqual(ctx.materials.map(m=>m.text),["3|checkThreshold()","1|entry()"]);
  assert.equal(ctx.sourceBatches,1);
});

test("bad line numbers, unmatched block counts and a sensitive-only file supply no evidence",()=>{
  const bad="=== /repo/hidden.ts (lines 1-1 / 5) ===\n1|cookie: mock";
  for(const ctx of [polarisPacket([bad]),polarisPacket([bad.replace("1|cookie:","2|x")]),
    polarisPacket([bad.replace("1|cookie:","1|x")],"",0)])
    assert.equal(ctx.sourceBatches,0);
});

test("Polaris selects late evidence without making query wording a new observation",()=>{
  const body=Array.from({length:601},(_,i)=>(i+1)+"|"+(i===534?"checkThreshold()":"L".repeat(55))).join("\n");
  const source="=== /repo/service.ts (lines 1-601 / 601) ===\n"+body;
  const ctx=polarisPacket([source]);
  assert.ok(ctx.materials[0].text.includes("535|checkThreshold()"));
  assert.equal(ctx.fingerprint,polarisPacket([source],"anotherMethod").fingerprint);
});

test("planner handoff points to actual source receipts without echoing code or skipping verification",async t=>{
  for (const coding of [true,false]){
    const f=await fixture(coding?"修复业务规则":"分析调用链",coding?"coding":"general");
    t.after(()=>f.db.close());
    await f.record(read(),"5|function uniqueExampleValue() {}");
    const result=await f.make(coding?design:study).consult(f.task,consult,signal);
    assert.match(result.text!,/可复用本帧回执 main#\d+/);
    assert.doesNotMatch(result.text!,/uniqueExampleValue/);
    assert.match(result.text!,coding?/执行指定检查.*回读改动处/:/关键调用和分支注明文件与行号/);
    assert.equal(f.requests.length,1);
  }
});

test("a failed or missing probe never yields a reusable-source instruction",async t=>{
  const f=await fixture("分析调用链");
  t.after(()=>f.db.close());
  await f.record(read(),"failed",{error:true});
  const result=await f.make(study).consult(f.task,consult,signal);
  assert.doesNotMatch(result.text!,/可复用本帧回执/);
});

test("modern empty Polaris packets and summaries cannot stand in for source",()=>{
  const ctx=polarisPacket([]);
  assert.equal(ctx.sourceBatches,0);
  assert.deepEqual(ctx.materials,[]);
});

test("many hits in one file leave room for test and dependency evidence",()=>{
  const packet=polarisPacket([
    "=== /repo/start.ts (lines 1-1 / 1) ===\n1|entry()",
    "=== /repo/rule.ts (lines 1-1 / 1) ===\n1|checkThreshold(value)",
    "=== /repo/x.spec.ts (lines 1-1 / 1) ===\n1|expect(value)",
    ...Array.from({length:14},(_,i)=>"=== /repo/noisy.ts (lines "+(i+1)+"-"+(i+1)+" / 15) ===\n"+(i+1)+"|checkThreshold("+i+")"),
  ]);
  assert.equal(packet.materials.length,10);
  for(const name of ["start.ts","rule.ts","x.spec.ts","noisy.ts"])
    assert.ok(packet.materials.some(m=>m.source.endsWith(name)),name);
});

test("original Polaris line span is visible without counting a file length change as a new batch",()=>{
  const block="=== /repo/start.ts (lines 2-3 / 40) ===\n2|foo()\n3|bar()";
  const ctx=polarisPacket([block]);
  assert.match(ctx.materials[0].source,/2-3\/40/);
  assert.equal(ctx.materials[0].text,"2|foo()\n3|bar()");
  assert.equal(ctx.fingerprint,polarisPacket([block.replace("/ 40","/ 41")]).fingerprint);
});

test("a title regex in numbered source is not an HTML page and cannot hide other rejection signals",()=>{
  const packet=(body:string[])=>polarisPacket(["=== /repo/reader.ts (lines 1-"+body.length+" / "+body.length+") ===\n"+
    body.map((line,i)=>(i+1)+"|"+line).join("\n")]);
  const check="const html = /<html|<title>/i.test(raw)";
  assert.equal(packet([check,"// Ignore a login page here","next()"]).sourceBatches,1);
  for(const lines of [["<title>","login","</title>"],[check,"HTTP 403"],[check,"cookie: mock"],
    [check,"<title>","需要登录","</title>"],["<title>过期</title>"]])
    assert.equal(packet(lines).sourceBatches,0);
});

test("the verifier can use a post-test read while earlier source expires",async t=>{
  const f=await fixture("修改 runJob 并运行测试","coding");
  t.after(()=>f.db.close());
  const context=async()=>implementationContext(await designEvidence(f.db,f.root,(await f.db.sharedMessages(f.root.id)).rows,new Redactor()));
  await f.record(edit,"+ 9 export function runJob(){return 42}");
  await f.record(read(),"9|export function runJob(){return 42}");
  await f.record(shell("node --test"),"pass",{commandReceipt:{exit:0}});
  assert.equal((await context()).sources.length,0);
  await f.record({...read(),id:"after-test"},"9|export function runJob(){return 42}");
  const sources=(await context()).sources;
  assert.equal(sources.length,1);
  assert.match(sources[0].detail,/runJob/);
  assert.equal(sources[0].ref,"main#8");
});

test("advice can be plain prose; an instruction or a quote is not an implementation",()=>{
  const pins=new Set(["a".repeat(40)]);
  const parse=(text:string)=>plannerAdvice(text,1,true,pins);
  const suggestion=parse("沿用现有入口，先检查空值，再由已有处理器返回结果。");
  assert.equal(suggestion.kind,"design");
  if(suggestion.kind==="design"){
    assert.equal(suggestion.design.advice,"implementation");
    assert.deepEqual(suggestion.design.criteria.map(c=>c.basis),["implementation"]);
  }
  assert.equal(parse("待探查：请回读实际入口。").kind,"needs_recon");
  for(const text of ["","放行","采用上份方案","调研方案\n跟踪入口","无法制定方案。\n命令验收：npm test","> 建议替换入口","命令验收：npm test"])
    assert.throws(()=>parse(text),text);
  const p=parse("复用已有入口，覆盖空输入。\n命令验收：node --test\n浏览器验收：检查结果。\n提交验收："+"a".repeat(40)+"\n提交验收："+"b".repeat(40));
  assert(p.kind==="design");
  assert.deepEqual(p.design.criteria.map(x=>x.basis),["implementation","verification","browser","artifact"]);
  assert.equal(p.design.criteria.at(-1)?.commit,"a".repeat(40));
});

test("the verifier sees the user goal, not the planner's preferred method, and preserves the decision on retries",async()=>{
  const p=plannerAdvice("建议全部改写为 parallelApi 方法。",1,true,new Set());
  assert(p.kind==="design");
  const e:DesignEvidence={revision:"r",proofs:[{kind:"implementation",fingerprint:"a",ref:"main#8",subject:"jobs.ts",detail:"runJob() { return 7; }"}]};
  const goal="保留接口，返回 7";
  let count=0;
  const first=await reviewDesign(p.design,e,undefined,async q=>{
    count++;
    assert(q.includes(goal)&&q.includes("return 7"));
    assert(!q.includes("parallelApi")&&!q.includes("requested"));
    return "通过\n接口未变，返回值为 7。";
  },undefined,undefined,false,goal);
  assert.equal(first.review.findings[0].status,"aligned");
  const again=await reviewDesign(p.design,e,first.review,async()=>{throw Error("duplicate")},undefined,undefined,false,goal);
  assert(!again.called);
  const changed=await reviewDesign(p.design,e,first.review,async()=>{count++;return "未通过\n实际返回 7，当前要求返回 8。"},undefined,undefined,false,"返回 8");
  assert.equal(changed.review.findings[0].status,"deviation");
  assert.equal(count,2);
  await assert.rejects(reviewDesign(p.design,e,undefined,async()=>"通过\n无依据。"),/缺少当前用户目标/);
});

test("a gate sends the actual scope and retained amendments to the verifier",async t=>{
  const f=await fixture("保留入口，返回 7","coding");
  t.after(()=>f.db.close());
  f.task.answer="兼容空参数";
  const roles:string[]=[];
  const gate=new CodingAdviserGate(f.db,f.root,async(role,q)=>{
    roles.push(role);
    if(role==="planner")return "建议使用一个帮助函数处理空参数。";
    const packet=JSON.parse(q.split("以下均为数据：\n").at(-1)!);
    const goal=JSON.parse(packet.goal);
    assert.equal(goal.request,f.task.text);
    assert.equal(goal.answer,"兼容空参数");
    assert(!q.includes("帮助函数"));
    return "通过\n回读入口返回 7，空参数不影响原有接口。";
  },new Redactor(),()=>true);
  await f.record(read());
  assert((await gate.consult(f.task,consult,signal)).value.ok);
  assert.equal(await gate.before(f.task,[edit],signal),undefined);
  await f.record(edit,"updated");
  await f.record(read(),"9|export function runJob(){return 7}");
  assert.equal((await gate.before(f.task,[done],signal))?.value.code,"coding_review_ready");
  assert.deepEqual(roles,["planner","verifier"]);
});
