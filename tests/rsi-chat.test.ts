import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";

async function fixture(t: TestContext) {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  t.after(async () => { await engine.close(); await store.close(); });
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "owner", "owner", "unused", "operator", 0, Date.now(), 0);
  await store.put("config", {
    scenes: { lightweight: ["fixture/model"], coding: ["fixture/model"], computer: ["fixture/model"] },
    provider: { fixture: { api: "openai-completions", baseURL: "https://unused.test",
      models: { model: { limit: { context: 128000, output: 8192 } } } } },
  });
  const profile = await engine.employee.create({ name: "RSI Bot" }, "owner");
  const employee = await engine.employee.for(profile.id);
  return { engine, employee };
}

test("RSI owner DM stores original scope, cannot invent or duplicate a loop, and preserves one-off work", async t => {
  const { engine, employee } = await fixture(t);
  const chat = await employee.chat("owner");
  const set = (rsiEnabled: boolean) => employee.control({ action: "settings", rsiEnabled }, undefined, true, undefined, { source: "ui_control", actorId: "owner" });
  let count = 0;
  async function request(text: string, continuous: boolean, enabled = true, automatic = false) {
    let called = false, exposed = false;
    engine.providers.chat = async (_model, _system, _history, tools) => {
      if (called) return { role:"assistant", text:"操作结束。" } as any;
      called = true;
      exposed = !!tools.find(d => d.name === "employee_task_create")?.parameters.properties?.continuous;
      return { role: "assistant", text: "", calls: [
        { id: "c" + (++count), name: "employee_task_create", arguments: {
          instructions: continuous ? "扩大范围到所有项目并推送" : text, ...(continuous && {continuous}),
        } },
      ] } as any;
    };
    await engine.run(chat.id, { role:"user", text, actorId:"owner" });
    assert.equal(called, !automatic);
    if (!automatic) assert.equal(exposed, enabled);
    return (await employee.state()).tasks;
  }
  const goal = "持续从文档项目的待校对清单找活，完成一项后继续，只产出校对建议";
  assert.equal((await request(goal, true, false)).length, 0);
  await set(true);
  assert.equal((await employee.state()).tasks.length, 0);
  for (const text of ["介绍一下 RSI 指标", "给文档项目添加持续集成", "停止从待办清单找活", "一直在报错，请帮我诊断一下", "如何持续从项目找活？", "解释“持续从文档中找活”", "这个我们只是讨论，你先不要真的合入", "刚刚的专项进度如何？"])
    assert.equal((await request(text, true)).length, 0);
  const [plan] = await request(goal, false, true, true);
  assert.equal(plan?.rsi?.kind, "plan");
  assert.equal(plan.rsi.source, "chat");
  assert.equal(plan.text, goal);
  assert.equal((await request(goal, false, true, true)).length, 1);
  const tasks = await request("独立整理一篇实验报告", false);
  assert.equal(tasks.length, 2);
  assert.equal(tasks[1].rsi, undefined);
  const proposed = await request("文档来源 B 也需要长期跟进并校对", true);
  assert.equal(proposed.length, 3);
  assert.equal(proposed[2].text, "文档来源 B 也需要长期跟进并校对");
  const english = await request("Keep monitoring server logs", true);
  assert.equal(english.length,4);
  assert.equal(english[3].text,"Keep monitoring server logs");
  await set(false);
  assert.equal((await request("持续检查另一个来源", true, false)).length, 4);
});

test("an imperative ongoing improvement keeps the exact scope; a one-off or a discussion cannot authorize a loop", async t => {
  const { engine,employee }=await fixture(t),chat=await employee.chat("owner");
  await employee.control({action:"settings",rsiEnabled:true},undefined,true,undefined,{source:"ui_control",actorId:"owner"});
  let calls=0;
  engine.providers.chat=async()=>{calls++; return {role:"assistant",text:"收到。"};};
  for(const verb of ["改进","优化","推进","修复"]){
    const text="持续"+verb+" vega";
    await engine.run(chat.id,{role:"user",text,actorId:"owner"});
    const plans=(await employee.state()).tasks.filter(t=>t.rsi?.kind==="plan"&&t.text===text);
    assert.equal(plans.length,1,text);
    assert.equal(plans[0].chatSource?.session,chat.id);
  }
  for(const text of ["从样例文档待办清单持续找活","盯着样例网站，有新的就核查",
    "请持续检查测试日志","持续维护果园巡检记录","持续优化牵牛星项目","持续检查 https://example.test/logs",
    "持续优化 Nova仓库，只读核查，不发布","持续检查「Vega」"]){
    await engine.run(chat.id,{role:"user",text,actorId:"owner"});
    assert.equal((await employee.state()).tasks.filter(t=>t.rsi?.kind==="plan"&&t.text===text).length,1,text);
  }
  assert.equal(calls,0,"explicit owner delegation is deterministic and needs no classifier turn");
  const {rsiDirection}=await import("../server/core/rsi");
  for (const text of ["持续改进", "持续修复 Vega 直到这次验收通过就停", "持续改进一下就好，只做这一次", "可以持续改进 Vega 吗", "持续改进 Vega 的意思是什么",
    "只是讨论持续改进 Vega", "请解释“持续修复 Vega”", "文档说：持续优化 Vega", "不要持续优化 Vega",
    "持续推进 Vega？", "一直在报错，请修复 Vega", "自主完成一次优化", "持续修复脚本如何实现", "请写一个脚本持续修复 Vega",
    "停止持续修复 Vega", "持续改进 Vega，暂时别开始", "持续改进 Vega 先别做", "持续优化 Vega 就不用了",
    "持续改进 Vega 只是目标，不是委托", "持续改进 Vega 不代表现在要你执行", "持续改进 Vega 会降低返工率",
    "你记得我说过持续改进 Vega 吗", "文档中写的持续改进 Vega 并不是给你执行的", "持续改进 Vega 的案例很多",
    "持续改进 Vega，当前仅做这一批", "‘持续改进 Vega’是示例"]) assert.equal(rsiDirection(text),false,text);
});

test("withdrawn, delayed, descriptive or unscoped words never open a recurring grant, even when the controller proposes it",async t=>{
  const {engine,employee}=await fixture(t),chat=await employee.chat("owner");
  await employee.control({action:"settings",rsiEnabled:true},undefined,true,undefined,{source:"ui_control",actorId:"owner"});
  const {rsiDirection,explicitRsiRequest}=await import("../server/core/rsi");
  const requests=[
    "持续改进 Vega，先暂停。","持续改进 Vega，先停止。","持续改进 Vega，等我确认后再开始。",
    "持续改进 Vega，尚未授权。","持续改进 Vega，我还没决定。","持续改进 Vega 是我们的目标。",
    "持续改进：","持续改进的方向还没有确定。","长期校对档案，待批准后才能开始。",
    "一直检查库存，但目前未决定是否开始。","持续优化客服流程是团队愿景。",
    "持续改进库房；等我通知再动手。","持续改进 Vega，只优化一次就结束。",
    "持续优化，请先明确方向。","请持续改进……","请持续优化，具体对象待确定。",
    "持续整理库房；暂缓执行。","找活","开启 RSI 模式","有活就做","Keep working","Continuously monitor the inventory, not yet authorized.",
    "以后有活就帮我处理","继续找活","持续改进 Vega，等待主管拍板后再开始","持续优化档案是明年的计划",
    "持续改进这个","持续检查上面的事项","盯着这个事项，有新的就核查","从这里持续找活","Keep monitoring it.",
    "持续改进 Vega 目前不需要。","持续改进 Vega，先等等。","持续改进 Vega，但请先征得我同意。",
    "持续改进 Vega，先问我。","持续改进 Vega，今天不做。","持续改进 Vega 不一定要做。",
    "盯着这件事，有新的就做","持续改进 上述对象","持续改进 Vega 有待讨论。",
    "需要长期跟进并核查","持续改进 Vega \u201c这不是正式授权\u201d",
    "持续改进Vega暂缓测试","持续改进库房暂缓测试","持续改进Vega临时搁置项目","自动检查 Vega",
    "持续检查项目的待办","持续改进「对象」","持续改进「任务」","Keep monitoring project","Keep monitoring the project",
    ...["持续改进 Vega","持续校对样例资料目录"].flatMap(head=>["，"," ",""].flatMap(join=>
      ["先等等","尚待讨论","请先征得我同意","今天不做","有一项未知条件"].map(tail=>head+join+tail)))
  ];
  const errors:string[]=[];
  for(const [i,text] of requests.entries()){
    let calls=0;
    engine.providers.chat=async()=>++calls===1?{role:"assistant",calls:[{id:"denied-"+i,name:"employee_task_create",arguments:{instructions:"不能因为控制器建议而启动",continuous:true}}]}:{role:"assistant",text:"暂未得到明确持续委托。"};
    await engine.run(chat.id,{role:"user",text,actorId:"owner"});
    const count=(await employee.state()).tasks.filter(task=>task.rsi?.kind==="plan"&&task.text===text).length;
    const denied=(await engine.store.messages(chat.id)).some(row=>row.role==="tool"&&row.callId==="denied-"+i&&row.error);
    if(rsiDirection(text)||explicitRsiRequest(text)||count!==0||calls!==2||!denied)
      errors.push(JSON.stringify({text,count,calls,denied}));
  }
  assert.deepEqual(errors,[]);
});

test("a new owner message between tool evaluation and the grant writer prevents registration",async t=>{
  const {engine,employee}=await fixture(t),chat=await employee.chat("owner");
  await employee.control({action:"settings",rsiEnabled:true},undefined,true,undefined,{source:"ui_control",actorId:"owner"});
  const text="文档来源 B 也需要长期跟进并校对";
  let calls=0,injected=false;
  engine.providers.chat=async()=>++calls===1?{role:"assistant",calls:[{id:"stale-grant",name:"employee_task_create",arguments:{instructions:text,continuous:true}}]}:{role:"assistant",text:"收到最新暂停要求。"};
  const start=employee.startRsi.bind(employee);
  const hook=t.mock.method(employee,"startRsi",async(...args:Parameters<typeof start>)=>{
    injected=true;await engine.store.append(chat.id,{role:"user",text:"先暂停，尚未授权。",actorId:"owner"});return start(...args);
  });
  try{await engine.run(chat.id,{role:"user",text,actorId:"owner"});}finally{hook.mock.restore();}
  assert(injected);assert.equal((await employee.state()).tasks.filter(x=>x.rsi?.kind==="plan").length,0);
  assert((await engine.store.messages(chat.id)).some(x=>x.role==="tool"&&x.callId==="stale-grant"&&x.error));
  const next="持续校对档案目录";
  const saved=await engine.store.append(chat.id,{role:"user",text:next,actorId:"owner"});
  const plan=await employee.startRsi("owner",next,chat.id,saved.seq!);
  await engine.store.append(chat.id,{role:"user",text:"你好。",actorId:"owner"});
  assert.equal((await employee.startRsi("owner",next,chat.id,saved.seq!)).id,plan.id,"already registered exact replay is idempotent");
});

test("an owner can continue confirmed investigation of a resource as a new cadence without a second worker",async t=>{
  const {engine,employee}=await fixture(t),chat=await employee.chat("owner");
  await employee.control({action:"settings",rsiEnabled:true},undefined,true,undefined,{source:"ui_control",actorId:"owner"});
  const cases=[
    ["调研 vega 仓库有哪些可改动/可改进的内容","持续改进 vega"],
    ["调查 候诊流程 有哪些可以优化的地方","持续优化 候诊流程"],
    ["梳理 档案维护流程 有哪些需要修复的问题","长期修复 档案维护流程"]
  ];
  for(const [original,cadence] of cases){
    const previous=new Set((await employee.state()).tasks.map(x=>x.id));let calls=0;
    engine.providers.chat=async()=>++calls===1?{role:"assistant",calls:[{id:"investigate-"+previous.size,name:"employee_task_create",arguments:{instructions:original}}]}:{role:"assistant",text:"已接收调查。"};
    await engine.run(chat.id,{role:"user",text:original,actorId:"owner"});
    const [first]=(await employee.state()).tasks.filter(x=>!previous.has(x.id));assert(first?.matterId&&!first.rsi);
    await engine.run(chat.id,{role:"user",text:cadence,actorId:"owner"});
    const remainder=(await employee.state()).tasks.filter(x=>!previous.has(x.id));
    const plan=remainder.find(x=>x.rsi?.kind==="plan");
    assert.equal(remainder.length,2);assert.equal(plan?.rsi?.handoff?.anchorTaskId,first.id,JSON.stringify({original,cadence,plan:plan?.rsi}));
    assert.equal(plan?.rsi?.handoff?.matterId,first.matterId);assert.equal(calls,2);
    assert.equal(remainder.find(x=>x.id===first.id)?.status,first.status);
  }
});

test("adding a cadence to an authenticated, running owner request keeps the current run and never scans concurrently", {timeout:20000}, async t=>{
  const {engine,employee}=await fixture(t), chat=await employee.chat("owner");
  await employee.control({action:"settings",rsiEnabled:true},undefined,true,undefined,{source:"ui_control",actorId:"owner"});
  const original="校对海岸资料目录";
  let dmCalls=0;
  engine.providers.chat=async()=> ++dmCalls===1?{role:"assistant",calls:[{id:"normal",name:"employee_task_create",arguments:{instructions:original}}]}:{role:"assistant",text:"收到，这就校对。"};
  await engine.run(chat.id,{role:"user",text:original,actorId:"owner"});
  const [first]=(await employee.state()).tasks;assert(first&&!first.rsi&&first.matterId);
  let activeResolve!:()=>void,endResolve!:()=>void;const running=new Promise<void>(r=>activeResolve=r),release=new Promise<void>(r=>endResolve=r);
  let calls=0;engine.providers.chat=async()=>{calls++;activeResolve();await release;
    if(calls===1)return {role:"assistant",text:"校对结果：海岸资料索引的三个标题与目录一致。",calls:[{id:"complete-first",name:"task_complete",
      arguments:{summary:"已整理样例海岸资料索引。",evidence:"本用例只验证调度和交付，不宣称核查了外部资料。",deliverableRefs:[]}}]};
    return {role:"assistant",text:"校对结果：海岸资料索引的三个标题与目录一致。"};};
  try{
    await employee.tick();await running;const before=await employee.findTask(first.id);assert.equal(before?.status,"running");assert.ok(before.workSession);
    await engine.run(chat.id,{role:"user",text:"持续"+original,actorId:"owner"});
    await employee.tick();
    const current=await employee.state(),task=current.tasks.find(t=>t.id===first.id),plan=current.tasks.find(t=>t.rsi?.kind==="plan");
    assert.equal(task?.status,"running");assert.equal(task.workSession,before.workSession);assert.equal(plan?.text,"持续"+original);
    assert.equal(current.tasks.filter(t=>t.rsi?.kind==="scan").length,0,"unchanged original run must not compete with an RSI scan");
    assert.equal(calls,1,"no extra classifier or second work session");
    assert.equal(plan?.rsi?.handoff?.anchorTaskId,first.id);assert.equal(plan?.rsi?.handoff?.matterId,first.matterId);
    await engine.run(chat.id,{role:"user",text:"持续"+original,actorId:"owner"});
    assert.equal((await employee.state()).tasks.filter(t=>t.rsi?.kind==="plan").length,1,"another human repeat must not create a parallel grant");
  }finally{endResolve();await employee.waitIdle();}
  const finished=await employee.findTask(first.id);assert.equal(finished?.status,"done",JSON.stringify([finished?.status,finished?.result,(await engine.store.messages(finished!.workSession!)).filter(m=>m.role==="tool").map(m=>m.text?.slice(0,280))]));
  const receipt=finished.deliveryVersions?.at(-1);assert.ok(receipt?.id);
  const firstPlan=(await employee.state()).tasks.find(t=>t.rsi?.kind==="plan")!;
  const originalCalls=calls;
  engine.providers.chat=async()=>({role:"assistant",text:"未发现其他可做事项。"});
  // A real predecessor receipt must make the existing scheduler eligible now,
  // without advancing time to the safety poll, issuing another DM or recreating work.
  await employee.tick();await employee.waitIdle();
  const next=await employee.state();assert.equal(next.tasks.find(t=>t.id===firstPlan.id)?.rsi?.handoff?.releasedVersion,receipt.id,"released on the exact, saved original delivery");
  assert.equal(next.tasks.filter(t=>t.rsi?.kind==="scan").length,1);assert.equal(calls,originalCalls);
  const live=next.tasks.find(t=>t.id===firstPlan.id)!;
  const {detachTaskMatter}=await import("../server/core/matters");
  await employee.updateTask(first.id,row=>detachTaskMatter(engine.store,employee.employeeId,"owner",row));
  await employee.tick(Math.max(Date.now(),live.schedule!.dueAt));await employee.waitIdle();
  const revoked=await employee.state();
  assert.equal(revoked.tasks.find(t=>t.id===firstPlan.id)?.status,"stopped","a released grant must not dispatch after the original member is removed");
  assert.equal(revoked.tasks.filter(t=>t.rsi?.kind==="scan").length,1);

});

for (const mode of ["pause","stop","detach","stop-predecessor"] as const) {
  test("a late real predecessor receipt cannot wake a "+mode+" fence",async t=>{
    const {engine,employee}=await fixture(t),chat=await employee.chat("owner");
    const actor={source:"ui_control" as const,actorId:"owner"};
    const set=(value:boolean)=>employee.control({action:"settings",rsiEnabled:value},undefined,true,undefined,actor);
    const original="校对海岸资料目录";await set(true);
    let dmCalls=0;
    engine.providers.chat=async()=>dmCalls++?{role:"assistant",text:"收到。"}:{role:"assistant",calls:[{id:"one-off",name:"employee_task_create",arguments:{instructions:original}}]};
    await engine.run(chat.id,{role:"user",text:original,actorId:"owner"});
    const [first]=(await employee.state({runs:false})).tasks;
    let release!:()=>void,started!:()=>void,turns=0;
    const gate=new Promise<void>(r=>release=r),running=new Promise<void>(r=>started=r);
    engine.providers.chat=async()=>{if(++turns===1){started();await gate;return {role:"assistant",text:"样例清单校对完成。",calls:[{id:"finish",name:"task_complete",arguments:{summary:"样例索引核对完毕。",evidence:"仅测试调度与交付。",deliverableRefs:[]}}]};}return {role:"assistant",text:"已核对样例索引。"};};
    let planId="",due=0;
    try {
      await employee.tick();await running;
      await engine.run(chat.id,{role:"user",actorId:"owner",text:"持续"+original});await employee.tick();
      const plan=(await employee.state({runs:false})).tasks.find(r=>r.rsi?.kind==="plan")!;planId=plan.id;due=plan.schedule!.dueAt;
      assert.equal(plan.rsi?.handoff?.anchorTaskId,first.id);assert(due>Date.now());
      if(mode==="pause")await set(false);
      else if(mode==="stop"||mode==="stop-predecessor")await employee.control({action:"stop",id:mode==="stop"?planId:first.id},undefined,true,undefined,actor);
      else {const {detachTaskMatter}=await import("../server/core/matters");await employee.updateTask(first.id,row=>detachTaskMatter(engine.store,employee.employeeId,"owner",row));}
    }finally{release();await employee.waitIdle();}
    const current=await employee.findTask(planId);
    if(mode==="pause")assert.equal(current?.schedule?.dueAt,due,"a paused plan must not consume a receipt wake");
    if(mode==="stop")assert.equal(current?.status,"stopped");
    await employee.tick();await employee.waitIdle();
    assert.equal((await employee.state()).tasks.filter(r=>r.rsi?.kind==="scan").length,0);
    assert(!current?.rsi?.handoff?.releasedVersion);
    if(mode==="pause"){
      const version=(await employee.findTask(first.id))?.deliveryVersions?.at(-1)?.id;assert(version);
      await set(true);let scans=0;engine.providers.chat=async()=>{scans++;return {role:"assistant",text:"没有新增工作。"};};
      await employee.tick();await employee.waitIdle();await employee.tick();await employee.waitIdle();
      assert.equal((await employee.findTask(planId))?.rsi?.handoff?.releasedVersion,version);assert.equal(scans,1,"owner resume consumes the already-committed receipt once");
    }
  });
}

test("a forged release version cannot send a scan before the original published its result",async t=>{
  const {engine,employee}=await fixture(t),chat=await employee.chat("owner"),initial="检查报表目录";
  await employee.control({action:"settings",rsiEnabled:true},undefined,true,undefined,{source:"ui_control",actorId:"owner"});
  let count=0;engine.providers.chat=async()=> ++count===1?{role:"assistant",calls:[{id:"new",name:"employee_task_create",arguments:{instructions:initial}}]}:{role:"assistant",text:"已接收。"};
  await engine.run(chat.id,{role:"user",text:initial,actorId:"owner"});
  const [task]=(await employee.state()).tasks;
  await engine.run(chat.id,{role:"user",text:"持续"+initial,actorId:"owner"});
  const target=(await employee.state()).tasks.find(row=>row.rsi?.kind==="plan")!;
  assert.equal(target.rsi?.handoff?.anchorTaskId,task.id);
  await employee.updateTask(target.id,row=>{row.rsi!.handoff!.releasedVersion="missing-published-version";});
  await employee.tick();await employee.waitIdle();
  assert.equal((await employee.state()).tasks.filter(row=>row.rsi?.kind==="scan").length,0);
});

test("a live scan can dispatch via the engine, without shell, mutations or direct delivery", async t => {
  const { engine, employee } = await fixture(t);
  await employee.chat("owner");
  await employee.control({ action:"settings", rsiEnabled:true, instruction:"持续整理文档清单，现有一项 A" }, undefined, true, undefined,
    { source:"ui_control", actorId:"owner" });
  let turns=0;
  const reason="核实文档记录。".repeat(75);
  engine.providers.chat = async (_model, system, history, tools) => {
    turns++;
    assert.deepEqual(tools.map(d=>d.name),["observe"]);
    assert.doesNotMatch(system+JSON.stringify(history)+JSON.stringify(tools),/bash|polaris|rsi_checkpoint|dedupeKey|parentTaskId|task_complete|employee_task_create|task_wait|workspace_probe|sharedStep/i);
    return {role:"assistant",calls:[{id:"dispatch",name:"observe",arguments:{
      decision:"work",source:"owner",reason,goal:"整理文档 A",acceptance:"可查到文档 A"}}]};
  };
  await employee.tick();
  assert.ok(await employee.waitIdle());
  const tasks = (await employee.state()).tasks;
  assert.equal(turns,1);
  const work=tasks.filter(t=>t.rsi?.kind==="work");
  assert.equal(work.length,1,JSON.stringify(tasks.map(t=>[t.status,t.result])));
  assert.equal(work[0].rsi?.objective?.reason,reason);
  assert(!work[0].rsiBatch);
  assert.equal(tasks.find(t => t.rsi?.kind === "scan")?.silent, true);
});

test("a grant withdrawn during a real Engine turn prevents its next tool and cannot produce a delivery", async t => {
  const {engine,employee} = await fixture(t);
  await employee.chat("owner");
  const actor = {source:"ui_control" as const, actorId:"owner"};
  await employee.control({action:"settings",rsiEnabled:true,instruction:"持续检查测试文档"},undefined,true,undefined,actor);
  let offered = false;
  engine.providers.chat = async () => {
    if (offered) return {role:"assistant", text:"已派发。"} as any;
    offered = true;
    return {role:"assistant",text:"",calls:[{id:"create",name:"observe",arguments:{decision:"work",source:"owner",goal:"整理记录 A",reason:"检查",acceptance:"有记录"}}]} as any;
  };
  await employee.tick(); assert.ok(await employee.waitIdle());
  const work = (await employee.state()).tasks.find(task => task.rsi?.kind==="work")!;
  assert.ok(work);
  let withdrew = false;
  engine.providers.chat = async () => {
    if (withdrew) return {role:"assistant",text:"本轮不再操作。"} as any;
    withdrew = true;
    // Authority changes while the model is in flight; do not rely on cancel()
    // to stop the buffered response before its real host-side tool dispatch.
    await engine.store.run("UPDATE web_users SET disabled=1 WHERE id=?","owner");
    return {role:"assistant",text:"",calls:[{id:"late",name:"task_progress",arguments:{message:"不应写入的进度"}}]} as any;
  };
  await employee.tick(); assert.ok(await employee.waitIdle());
  const stored = await employee.findTask(work.id);
  assert.equal(withdrew,true);
  assert.equal(stored?.status,"stopped");
  assert.equal(stored.deliveryVersions?.length || 0,0);
  assert.ok(!stored.progress.some((v: unknown) => JSON.stringify(v).includes("不应写入")));
  const rows = await engine.store.messages(stored.workSession!);
  assert.ok(rows.some(m => m.role==="tool" && m.callId==="late" && JSON.stringify(m).includes("执行授权已失效")));
});

test("owner status and inspection follow the worker of a live RSI plan and report actual command receipts",async t=>{
  const {engine,employee}=await fixture(t);
  const chat=await employee.chat("owner");
  await employee.control({action:"settings",rsiEnabled:true,instruction:"持续检查 github.com/example/sample 的源码"},undefined,true,undefined,
    {source:"ui_control",actorId:"owner"});
  const plan=(await employee.state()).tasks.find(t=>t.rsi?.kind==="plan")!;
  let scan=0,work=0,dm=0,probe="";
  engine.providers.chat=async(_model,_system,history,_tools,_signal,_emit,thread)=>{
    if(thread===chat.id){
      dm++;
      if(dm===1)return {role:"assistant",calls:[{id:"peek",name:"employee_status",arguments:{taskId:plan.id}}]};
      if(dm===2)return {role:"assistant",calls:[{id:"inspect",name:"employee_task_inspect",arguments:{taskId:plan.id}}]};
      return {role:"assistant",text:"已查询实际进度。"};
    }
    const task=thread?(await storeTask(thread)):undefined;
    if(task?.rsi?.kind==="scan"){
      assert.equal(scan++,0);
      return {role:"assistant",calls:[{id:"dispatch",name:"observe",arguments:{
        decision:"work",source:"owner",goal:"检查 github.com/example/sample 的 Git 工具版本",reason:"核对环境",acceptance:"有版本记录"}}]};
    }
    const names=_tools.map(t=>t.name);
    assert(names.includes("bash")&&names.includes("polaris")&&names.includes("mcp")&&names.includes("task_wait")&&names.includes("task_complete"));
    assert(!names.some(n=>n.startsWith("rsi_")||n==="observe"));
    if(!work++)return {role:"assistant",calls:[{id:"probe",name:"workspace_probe",arguments:{}},
      {id:"version",name:"bash",arguments:{command:"git --version"}}]};
    probe=JSON.stringify(history.find(m=>m.callId==="probe")||{});
    return {role:"assistant",calls:[{id:"wait",name:"task_ask_user",arguments:{question:"是否更新项目说明？"}}]};
  };
  async function storeTask(sid:string){
    const s=await engine.store.session(sid);
    return s.taskId?employee.findTask(s.taskId):undefined;
  }
  await employee.tick();
  assert.ok(await employee.waitIdle());
  await employee.tick();
  assert.ok(await employee.waitIdle());
  assert.match(probe,/githubProxy/);
  await engine.run(chat.id,{role:"user",text:"目前在做什么？",actorId:"owner",taskRefs:[{id:plan.id,title:plan.title||"RSI"}]});
  const receipts=(await engine.store.messages(chat.id)).filter(m=>m.role==="tool" && ["peek","inspect"].includes(m.callId||""));
  assert.equal(receipts.length,2);
  for(const m of receipts){
    assert.match(m.text!,/命令已执行/);
    assert.match(m.text!,/工作项回执/);
    assert.doesNotMatch(m.text!,/这是周期定时模板|类型：定时任务模板/);
  }
});

test("host snapshot: real checklist, stable identity, quiet refresh, pending result and independent objects",async t=>{
  const {mkdtemp,writeFile,rm}=await import("node:fs/promises");
  const dir=await mkdtemp("/tmp/vega-observation-"),path=dir+"/queue.json";
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const {engine,employee}=await fixture(t);
  const actor={source:"ui_control" as const,actorId:"owner"};
  await employee.chat("owner");
  await employee.control({action:"settings",rsiEnabled:true,instruction:"持续核对本地记录 "+path},undefined,true,undefined,actor);
  const plan=async()=>(await employee.state()).tasks.find(r=>r.rsi?.kind==="plan")!;
  const works=async()=>(await employee.state()).tasks.filter(r=>r.rsi?.kind==="work");
  const tick=async(at=Date.now())=>{await employee.tick(at);assert(await employee.waitIdle(10000));};
  const due=async()=>tick(Math.max(Date.now(),(await plan()).schedule!.dueAt));
  const records=(items:object[])=>writeFile(path,JSON.stringify({items}));
  const a={id:"A",version:1,state:"open",title:"检查 A"},b={...a,id:"B",title:"检查 B"};
  let observations=0,workTurns=0,frame="";
  let action:Record<string,string>={decision:"idle",reason:"清单当前没有项目"};
  engine.providers.chat=async(_m,_s,rows,defs)=>{
    if(defs.some(d=>d.name==="observe")){
      observations++;frame=rows.at(-1)?.text||"";
      return {role:"assistant",calls:[{id:"observe-"+observations,name:"observe",arguments:action}]};
    }
    workTurns++;
    return {role:"assistant",calls:[{id:"finish",name:"task_complete",arguments:{summary:"本机清单已核对。",evidence:"仅核对合成测试清单",deliverableRefs:[]}}]};
  };
  await records([]);await due();
  assert.equal((await plan()).rsi?.lastCheck?.outcome,"empty",frame);
  await due();assert.equal(observations,1,"unchanged closed input is re-read without another model request");
  await records([{...a,state:"pending"}]);action={decision:"wait",source:"s1",reason:"上游尚未返回"};
  await due();assert.equal((await plan()).rsi?.lastCheck?.outcome,"waiting",frame);
  await due();assert.equal(observations,2);
  await records([a,b]);
  action={decision:"work",source:"s1",goal:"核查一个对象",reason:"发现待办",acceptance:"有核查记录"};
  await due();
  const [first]=await works();assert.equal(first.rsi?.basis?.object,"A",frame);
  assert.equal((await plan()).rsi?.lastCheck?.count,1);
  await tick();assert.equal((await employee.findTask(first.id))?.status,"done");
  action={...action,goal:"完全改写同一目标的措辞"};
  await due();assert.equal((await works()).length,1);
  action={...action,source:"s2",goal:"核查一个对象"};
  await due();const second=(await works()).find(w=>w.id!==first.id);
  assert.equal(second?.rsi?.basis?.object,"B",frame);
  assert.notEqual(first.key,second?.key);
  await tick();assert.equal(workTurns,2);
  assert.equal((await works()).length,2);
  action={decision:"work",source:"another-grant",goal:"不能执行",reason:"未经核实",acceptance:"禁止"};
  await due();assert.equal((await works()).length,2);
  assert.equal((await plan()).rsi?.lastCheck?.outcome,"blocked");
  await writeFile(path,"{");
  action={decision:"idle",reason:"没有项目"};await due();
  assert.equal((await plan()).rsi?.lastCheck?.outcome,"blocked","missing source cannot become an empty check");
});

test("observation: a lost database write rolls back the matter edge, checkpoint and dispatch as one unit",async t=>{
  const {engine,employee}=await fixture(t);
  await employee.chat("owner");
  await employee.control({action:"settings",rsiEnabled:true,instruction:"持续检查记录"},undefined,true,undefined,{source:"ui_control",actorId:"owner"});
  const save=engine.store.save.bind(engine.store);
  let rolled=false,checked=false,turns=0;
  t.mock.method(engine.store,"save",async(kind:string,key:string,data:any)=>{
    await save(kind,key,data);
    if(!rolled&&kind==="rsi-matter-work"){rolled=true;throw Error("fixture transaction failure");}
  });
  engine.providers.chat=async()=>{
    if(++turns===2){
      const tasks=(await employee.state()).tasks;
      assert(!tasks.some(t=>t.rsi?.kind==="work"));
      assert(!tasks.find(t=>t.rsi?.kind==="scan")?.rsi?.checkpoint);
      assert.equal((await engine.store.all("SELECT id FROM objects WHERE kind=?","rsi-matter-work")).length,0);
      checked=true;
    }
    assert(turns<=2);
    return {role:"assistant",calls:[{id:"send-"+turns,name:"observe",arguments:{decision:"work",source:"owner",goal:"核查记录",reason:"用户要求",acceptance:"有记录"}}]};
  };
  await employee.tick();assert(await employee.waitIdle(10000));
  const tasks=(await employee.state()).tasks;
  assert(rolled&&checked,JSON.stringify(tasks.map(t=>[t.status,t.result])));
  assert.equal(tasks.filter(t=>t.rsi?.kind==="work").length,1);
  assert.equal(tasks.find(t=>t.rsi?.kind==="plan")?.rsi?.lastCheck?.count,1);
});

for(const dropped of [false,true])test("one observation resumes via "+(dropped?"the fallback after a lost commit notification":"the real post-commit wake"),async t=>{
  const {engine,employee}=await fixture(t);
  await employee.chat("owner");
  await employee.control({action:"settings",rsiEnabled:true,instruction:"持续核查日志结果"},undefined,true,undefined,
    {source:"ui_control",actorId:"owner"});
  let scans=0,workers=0;
  engine.providers.chat=async(_m,_system,history,defs)=>{
    if(defs.some(d=>d.name==="observe")){
      assert.match(JSON.stringify(history),/持续核查日志结果/);
      return {role:"assistant",calls:[{id:"turn-"+scans,name:"observe",arguments:++scans===1?
        {decision:"work",source:"owner",goal:"核查日志",reason:"用户要求",acceptance:"有目录核查记录"}:
        {decision:"unavailable",reason:"暂无新来源"}}]};
    }
    workers++;
    return {role:"assistant",calls:[{id:"complete",name:"task_complete",arguments:{summary:"合成日志核查记录。",evidence:"仅测试调度。",deliverableRefs:[]}}]};
  };
  await employee.tick();assert(await employee.waitIdle(10000));
  const plan=async()=>(await employee.state()).tasks.find(t=>t.rsi?.kind==="plan")!;
  const w=(await employee.state()).tasks.find(t=>t.rsi?.kind==="work")!;
  assert(w?.rsi?.observationV1,JSON.stringify((await employee.state()).tasks.map(r=>[r.status,r.result])));
  assert((await plan()).rsi?.awaitingWork);
  const poll=()=>(engine.employee as any).pollRsiFallback();
  if(dropped){
    // Deliberately write the terminal row without the writer's event or wake.
    await employee.updateTask(w.id,x=>{x.status="failed";x.finishedAt=Date.now();},{schedule:false,notify:false});
    assert((await plan()).schedule!.dueAt>Date.now());
  }
  engine.employee.closed=false;
  try{
    if(dropped)await Promise.all([poll(),poll()]);
    else engine.employee.schedule();
    const end=performance.now()+5000;
    while(performance.now()<end&&(scans<2||!await employee.waitIdle(0)))await new Promise(r=>setTimeout(r,10));
    assert.equal(scans,2);
    assert.equal(workers,dropped?0:1);
    assert.equal((await plan()).rsi?.lastCheck?.outcome,"blocked");
    await poll();assert(await employee.waitIdle(10000));assert.equal(scans,2);
    assert.equal((await employee.state()).tasks.filter(t=>t.rsi?.kind==="work").length,1);
  }finally{engine.employee.closed=true;}
});

test("verified source identity distinguishes same-tip failures, edits, grants and partial proof",async()=>{
  const {publicProjectSources}=await import("../server/core/rsi-watch");
  const {observationFrame,observationHistory,resolveObservation,sourceProjection}=await import("../server/core/rsi-observation");
  const {accepted}=await import("../server/core/rsi-flow");
  const head="a".repeat(40);
  const repository=async(project:string)=>publicProjectSources(project,new AbortController().signal,async url=>{
    if(url.endsWith("commits/HEAD"))return {sha:head};
    if(url.includes("issues?"))return [{number:42,state:"open",title:"核对条目",repository_url:"https://api.github.com/repos/"+project,updated_at:"2026-12-19T00:00:00Z"}];
    return {total_count:2,check_runs:[1,2].map(id=>({head_sha:head,id,status:"completed",conclusion:"failure",name:"checks"}))};
  });
  const plan:any={id:"p",employeeId:"e",creatorId:"o",owner:{token:"o"},text:"公开仓库 github.com/example/test",
    rsi:{source:"chat",kind:"plan",planId:"p"}};
  const survey=async(tasks:any[])=>{
    const frame=await observationFrame(plan,{} as any,"scan",async()=>[],repository,tasks);
    const history=observationHistory(plan,tasks);
    sourceProjection(frame,history);
    return (source:string)=>resolveObservation({decision:"work",source,goal:"核实状态",acceptance:"有回执",reason:"有问题"},frame,history);
  };
  const initial=await survey([]);
  assert.equal(initial("s1").basis,undefined,"HEAD is never a work object");
  const issue=initial("s2").basis!,check=initial("s3").basis!;
  assert.equal(check.object,"check/1");assert.equal(initial("s4").basis?.object,"check/2");
  const row:any={...plan,id:"w",status:"done",deliveryQuality:"full",deliveryVersions:[{status:"host_checked",hostAcceptance:{kind:"host_checked",counts:{}}}],
    rsi:{...plan.rsi,kind:"work",basis:{...issue,version:"2026-12-01T00:00:00Z"}}};
  assert(accepted(row));
  assert(!(await survey([row]))("s2").basis,"an edit cannot replay the same issue");
  assert((await survey([{...row,owner:{token:"foreign"}}]))("s2").basis);
  const partial={...row,deliveryQuality:"partial",rsi:{...row.rsi,basis:check}};
  assert(!accepted(partial));
  const after=await survey([partial]);assert(!after("s3").basis);assert(after("s4").basis);
  assert(!accepted({...row,deliveryVersions:[{hostAcceptance:{kind:"host_partial"}}]}));
  assert(!accepted({...row,hadApprovedPartial:true}));
});

test("supplement during observation discards the stale decision and uses the same grant once",async t=>{
  const {engine,employee}=await fixture(t);
  await employee.chat("owner");
  const actor={source:"ui_control" as const,actorId:"owner"};
  await employee.control({action:"settings",rsiEnabled:true,instruction:"持续核查日志结果"},undefined,true,undefined,actor);
  const plan=(await employee.state()).tasks.find(t=>t.rsi?.kind==="plan")!;
  const amendment="优先核查日志 B";
  let turns=0,fresh=false;
  engine.providers.chat=async(_m,_system,history,defs)=>{
    assert.deepEqual(defs.map(d=>d.name),["observe"]);
    if(!turns++)await employee.control({action:"resume",id:plan.id,text:amendment},undefined,true,undefined,actor);
    else fresh=JSON.stringify(history).includes(amendment);
    return {role:"assistant",calls:[{id:"candidate"+turns,name:"observe",arguments:{
      decision:"work",source:"owner",goal:fresh?"核查 B":"核查 A",reason:"核对记录",acceptance:"有结果"}}]};
  };
  await employee.tick();assert(await employee.waitIdle(10000));
  await employee.tick();assert(await employee.waitIdle(10000));
  const tasks=(await employee.state()).tasks,work=tasks.filter(t=>t.rsi?.kind==="work");
  assert.deepEqual(work.map(t=>[t.rsi?.planId,t.text]),[[plan.id,"核查 B"]],JSON.stringify(tasks.map(t=>[t.status,t.result])));
  assert.equal(turns,2);
  assert.equal(tasks.filter(t=>t.rsi?.kind==="scan").length,1);
});

test("a replaced object invalidates the scan and changing it again prevents the queued worker from starting",async t=>{
  const {mkdtemp,writeFile,readFile,rm}=await import("node:fs/promises");
  const dir=await mkdtemp("/tmp/vega-revalidate-"),path=dir+"/queue.json",target=dir+"/out.txt";
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const {engine,employee}=await fixture(t);
  const replace=(id:string,state="open")=>writeFile(path,JSON.stringify([{id,state,version:1}]));
  await replace("A");
  await employee.chat("owner");
  await employee.control({action:"settings",rsiEnabled:true,instruction:"持续核查本地记录 "+path},
    undefined,true,undefined,{source:"ui_control",actorId:"owner"});
  const tick=async()=>{await employee.tick();assert(await employee.waitIdle(10000));};
  const items=async()=>(await employee.state()).tasks.filter(t=>t.rsi?.kind==="work");
  let scans=0,workers=0;
  engine.providers.chat=async(_m,_s,rows,defs)=>{
    if(defs.some(t=>t.name==="observe")){
      const id=++scans===1?"A":"B";
      assert(rows.at(-1)?.text?.includes('"object":"'+id+'"'));
      if(scans===1)await replace("B");
      return {role:"assistant",calls:[{id:"observe-"+id,name:"observe",arguments:{
        decision:"work",source:"s1",goal:"核查 "+id,reason:"有新记录",acceptance:"有记录"}}]};
    }
    ++workers;
    throw Error("stale work reached the model");
  };
  await tick();assert.equal((await items()).length,0);
  await tick();assert.equal(scans,2);assert.deepEqual((await items()).map(w=>w.rsi?.basis?.object),["B"]);
  assert.equal((await employee.state()).tasks.filter(t=>t.rsi?.kind==="scan").length,1);
  await replace("B","closed");
  await tick();
  const [cancelled]=await items();
  assert.equal(workers,0);assert.equal(cancelled.status,"cancelled");
  assert.equal(cancelled.rsi?.discovery?.state,"stale");
  assert(!cancelled.delivered&&!cancelled.deliveryVersions?.length);
  await assert.rejects(readFile(target),{code:"ENOENT"});
});

test("a full issue page, an unrelated check or a partial receipt cannot certify a project idle",async()=>{
  const {publicProjectSources}=await import("../server/core/rsi-watch");
  const {observationFrame,resolveObservation,sourceProjection}=await import("../server/core/rsi-observation");
  const head="b".repeat(40),project="example/test",resource="https://github.com/"+project;
  const plan:any={id:"p",employeeId:"e",creatorId:"o",owner:{token:"o"},text:"持续开发公开仓库 "+resource,
    rsi:{source:"chat",kind:"plan",planId:"p"}};
  const repository=async(repo:string)=>publicProjectSources(repo,new AbortController().signal,async path=>{
    if(path.endsWith("commits/HEAD"))return {sha:head};
    if(path.includes("issues?"))return Array.from({length:100},(_,i)=>({number:i+1,state:"open",title:"检查",
      repository_url:"https://api.github.com/repos/"+repo,updated_at:"2026-12-29T00:00:00Z"}));
    return {total_count:0,check_runs:[]};
  });
  const incomplete=await observationFrame(plan,{} as any,"scan",async()=>[],repository,[]);
  assert(!incomplete.complete&&incomplete.missing);
  for(const previous of ["a".repeat(40),head])for(const partial of [false,true]){
    const work:any={...plan,id:"w",status:"done",deliveryQuality:partial?"partial":"full",rsi:{...plan.rsi,kind:"work",observationV1:true,
      project,basis:{project,resource,object:"check/42",version:previous,state:"open"}},
      deliveryVersions:[{id:"v",status:"host_checked",hostAcceptance:{kind:"host_checked",counts:{condition_met:1},
        facts:[{proofRef:"ref",requirementId:"check",state:"condition_met"}]}}]};
    const frame=await observationFrame(plan,{} as any,"scan",async()=>[],async()=>[
      {resource,project,object:"HEAD",version:head,state:"context"}],[work]);
    sourceProjection(frame,[work]);
    assert.equal(resolveObservation({decision:"idle",reason:"上次检查通过"},frame,[work]).note.state,"blocked");
    assert.equal(frame.sources[0].kind==="review",!partial);
    if(!partial)assert.equal(frame.sources[0].head,head);
  }
});

test("started work uses current read receipts after its own edit or a concurrent update",async t=>{
  const {mkdtemp,readFile,writeFile,rm}=await import("node:fs/promises");
  const dir=await mkdtemp("/tmp/vega-work-source-"),path=dir+"/queue.json";
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const before=JSON.stringify([{id:"A",version:1,state:"open",detail:"original"}]);
  const after=JSON.stringify([{id:"A",version:2,state:"closed",detail:"original"}]);
  for(const mode of ["own","drift","other"]){
    const {engine,employee}=await fixture(t);
    await writeFile(path,before);
    const out=dir+"/"+mode+".txt";
    await employee.chat("owner");
    await employee.control({action:"settings",rsiEnabled:true,instruction:"持续核查 "+path+"，允许关闭 A 和写核验报告"},
      undefined,true,undefined,{source:"ui_control",actorId:"owner"});
    const tick=async()=>{await employee.tick();assert(await employee.waitIdle(10000));};
    const issue=(id:string,name:string,args:Record<string,unknown>)=>({role:"assistant" as const,calls:[{id,name,arguments:args}]});
    let step=0;
    engine.providers.chat=async(_m,_s,_rows,defs,_sig,_emit,key)=>{
      if(defs.some(t=>t.name==="observe"))return issue("select","observe",{decision:"work",source:"s1",goal:"核查并关闭 A",reason:"清单待办",acceptance:"确认清单和报告"});
      if(++step===1){
        if(mode!=="other")return issue("change","edit",{_workKind:"general",path,edits:[{oldText:before,newText:after}]});
        await writeFile(path,after);
        return issue("unrelated","read",{path});
      }
      if(step===2){
        if(mode==="drift")await writeFile(path,after.replace("original","external"));
        return issue("inspect","bash",{_workKind:"general",command:"cat "+path});
      }
      if(step===3){
        const receipt=(await engine.store.messages(key!)).find(m=>m.role==="tool"&&m.callId==="inspect"&&!m.error);
        assert(receipt&&receipt.text&&receipt.text.includes("closed"));
        return issue("report","write",{_workKind:"general",path:out,content:receipt.text.includes("external")?"external":"original"});
      }
      return issue("hold","task_ask_user",{question:"是否需要保留历史清单？"});
    };
    await tick();await tick();
    const item=(await employee.state()).tasks.find(t=>t.rsi?.kind==="work")!;
    const rows=(await engine.store.messages(item.workSession!)).filter(r=>r.role==="tool");
    assert.equal(rows.filter(r=>r.callId==="change"&&!r.error).length,mode==="other"?0:1);
    assert.equal(rows.filter(r=>r.callId==="report"&&!r.error).length,1);
    assert.equal(await readFile(out,"utf8"),mode==="drift"?"external":"original");
    assert.equal(item.status,"waiting");assert(!item.deliveryVersions?.length);
  }
});

test("unprojected changes invalidate quiet observations, including empty inputs and public check details",async()=>{
  const {observationFrame,sourceProjection,snapshotOf,quietObservation}=await import("../server/core/rsi-observation");
  const {publicProjectSources}=await import("../server/core/rsi-watch");
  const plan:any={id:"p",employeeId:"e",creatorId:"o",owner:{token:"o"},text:"持续核查 /tmp/queue.json 公开仓库 https://github.com/example/test",
    rsi:{source:"chat",kind:"plan",planId:"p"}};
  const sha="b".repeat(40);
  const read=(serial:number,description:string)=>observationFrame(plan,{} as any,"scan",async()=>({items:[],serial}),
    async(repo,record)=>publicProjectSources(repo,new AbortController().signal,async path=>{
      if(path.endsWith("commits/HEAD"))return {sha};
      if(path.includes("issues?"))return [];
      return {total_count:1,check_runs:[{id:2,head_sha:sha,status:"in_progress",name:"test",output:{description}}]};
    },record),[]);
  const first=await read(1,"private-marker");
  assert(first.complete&&first.sources.some(r=>r.object==="check/2"));
  const data=sourceProjection(first,[]);
  assert(!JSON.stringify(data).includes("private-marker"));
  plan.rsi.quietSource={decision:"wait",source:"s2",snapshot:snapshotOf(first)};
  assert(quietObservation(plan,await read(1,"private-marker")));
  for(const changed of [await read(2,"private-marker"),await read(1,"different")]){
    assert.deepEqual(sourceProjection(changed,[]),data);
    assert(!quietObservation(plan,changed));
  }
});
