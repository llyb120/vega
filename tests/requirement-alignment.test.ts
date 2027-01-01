import { reviewAnswer } from "../server/core/review-input";
import { readAdvisorPacket, readVerifierPacket } from "./advisor-packet-fixture";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { Store, type Message } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { botDialog, changeShare } from "../server/core/bot-sharing";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { ALIGNMENT_GUIDE, addUnderstanding, alignmentEnabled, alignmentContext, alignmentMessage, currentUnderstanding, requirementView, supportsAlignment } from "../server/core/requirement-alignment";
import { codingAdviserScope } from "../server/core/coding-adviser-gate";
import { buildPhaseContextBrief } from "../server/core/phase-context";
import { attachDynamic, type DynamicPromptMeta } from "../server/core/prompt";

const actor = { source: "ui_control" as const, actorId: "owner" };
const interpretation = { goal: "按需求聚合任务", finding: "报告散落在不同阶段，用户需要一个入口查看全部报告。", assumptions: "暂按同一群处理", constraints: "保留执行记录",
  counterexample: "列表折叠后仍需逐条找报告", acceptance: "从同一入口找到所有阶段的报告" };
const update = { ...interpretation, constraints: "保留执行记录和历史任务", change: "补上历史任务，不重做已核验部分",
  acceptance: "在同一入口能找到当前和历史任务的各阶段报告" };
const call = (id: string, name: string, args: Record<string, unknown>): Message =>
  ({ role: "assistant", calls: [{ id, name, arguments: args }] });
const done = () => call("done", "task_complete", { summary: "按需求聚合，集中查看各阶段报告。", evidence: "给出示例文案。", deliverableRefs: [] });
const ask = () => call("question", "task_ask_user", { question: "如何呈现同一需求下的任务？", alignment: interpretation,
  options: [{label:"同一任务卡内分阶段", recommended:true}, {label:"多张卡折叠为一组"}], allowCustom:true });
const reply = (o: unknown) => ({ role: "assistant", text: JSON.stringify(o) });

async function fixture(t: TestContext, workKind = "general", text = "请写一份任务聚合的简短说明。", review = true) {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  t.after(async () => { await engine.close(); await store.close(); });
  await store.put("config", { model:"p/m", scenes:{lightweight:["p/m"],coding:["p/m"],planner:["p/m"],verifier:["p/m"],audit:["p/m"]},
    provider:{p:{api:"openai-completions",baseURL:"https://unused.test",models:{m:{modalities:{input:["text"]},limit:{context:128000,output:8192}}}}} });
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)","owner","owner","unused","operator",0,Date.now(),0);
  const emp = await engine.employee.for((await engine.employee.create({name:"示例",experimentalAlignment:false},"owner")).id);
  // Deliberately seed an obsolete preference: it must not restore an
  // independent reviewer in this release, even for old persisted clients.
  if (review) await emp.updateProfile(p => { (p as any).deliveryReviewEnabled = true; (p as any).deliveryReviewMode = "strict"; });
  const chat = await emp.chat("owner");
  const id: string = (await emp.execute("", {action:"add",kind:"todo",text,workKind})).value.id;
  const settings = (flags: Record<string,unknown>, who = actor) => emp.control({action:"settings", ...flags}, undefined, true, undefined, who);
  const enable = () => settings({experimentalAlignment:true});
  const run = async () => {
    await emp.update(s => { emp.task(s,id).status = "running"; });
    emp.busy.set(id, {computer:false,session:""});
    await emp.run((await emp.findTask(id))!);
    emp.busy.delete(id);
    return (await emp.findTask(id))!;
  };
  const log = async () => store.messages((await emp.findTask(id))!.workSession!);
  const notices = async () => (await store.messages(chat.id)).filter(m => m.progress && m.text?.includes("需求理解 · V"));
  return {store, engine, emp, chat, id, settings, enable, run, log, notices};
}

test("per-BOT alignment defaults on, persists an explicit off and requires an active manager", async t => {
  const {settings,emp,enable,store} = await fixture(t);
  assert.equal((await emp.profile()).experimentalAlignment, undefined, "creation cannot smuggle a settings change");
  assert(alignmentEnabled(await emp.profile()));
  assert(!alignmentEnabled(undefined));
  assert(!alignmentEnabled({experimentalAlignment:false}));
  assert(!alignmentEnabled({experimentalAlignment:"false" as any}));
  await emp.updateProfile(profile => { profile.useNewScheduler = false; });
  await assert.rejects(settings({useNewScheduler:true,experimentalAlignment:"yes"}), /布尔值/);
  assert(!(await emp.profile()).useNewScheduler);
  await assert.rejects(settings({experimentalAlignment:false},{...actor,actorId:"outsider"}), /管理权限/);
  await assert.rejects(emp.control({action:"settings",experimentalAlignment:false}), /管理权限/);
  await enable();
  assert((await emp.profile()).experimentalAlignment);
  await settings({useNewScheduler:false});
  assert((await emp.profile()).experimentalAlignment);
  await settings({experimentalAlignment:false});
  assert.equal((await emp.profile()).experimentalAlignment, false);
  assert(!alignmentEnabled(await emp.profile()));
  await settings({useNewScheduler:false});
  assert.equal((await emp.profile()).experimentalAlignment, false, "unrelated setting must preserve explicit off");
  assert.equal((await store.object<any>("employee",emp.employeeId)).experimentalAlignment, false);
  await store.run("UPDATE web_users SET role='viewer' WHERE id='owner'");
  await assert.rejects(settings({experimentalAlignment:true}), /管理权限/);
});

test("obsolete persisted review settings cannot start a delivery reviewer",async t=>{
  const {engine,run,emp}=await fixture(t);
  let turns=0;
  engine.providers.chat=async (_m,_s,_r,_d,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
    assert.notEqual(scene,"delivery-review");
    if(++turns>1)throw Error("unexpected model turn");
    return done();
  };
  assert.equal((await run()).status,"done");
  assert.equal(turns,1);
});

for (const mode of ["default","old-client","trial","off"]) test("simple work stays single-turn and gated: " + mode,async t => {
  const {engine,enable,settings,run,store,notices} = await fixture(t);
  if (mode === "trial") await enable();
  if (mode === "off") await settings({experimentalAlignment:false});
  if (mode === "old-client") await settings({useNewScheduler:false});
  let turns = 0, offered = false, guided = false;
  engine.providers.chat = async (_model,_system,rows,defs,_signal,_emit,_key,_cache,_defer,_scope,scene) => {
    assert.notEqual(scene,"delivery-review");
    offered = !!defs.find(d => d.name === "task_progress")?.parameters.properties.alignment;
    guided = rows.some(m => m.text?.includes("渐进式需求对齐"));
    if (++turns > 2) throw Error("unexpected retry");
    return done();
  };
  const task = await run();
  assert.equal(task.status,"done");
  assert.equal(turns,1);
  assert.equal(offered,mode!=="off");
  assert.equal(guided,offered);
  assert.equal(supportsAlignment(await store.session(task.workSession!)),offered);
  assert(!task.requirementHistory);
  assert.equal((await notices()).length,0);
});

test("understanding notices distinguish a decision from a restatement and show the counterexample", async t => {
  const {emp,id} = await fixture(t);
  const task = (await emp.findTask(id))!;
  const first = addUnderstanding(task, {...interpretation,preview:"测试后截图"})!;
  const message = alignmentMessage(first);
  assert.ok(message.includes(interpretation.finding) && message.includes(interpretation.counterexample));
  assert.ok(message.includes(interpretation.acceptance));
  assert.doesNotMatch(message,/测试后截图|保留执行记录|暂按同一群/);
  const reworded = addUnderstanding(task, {...interpretation,goal:"按需求整理任务"})!;
  assert.equal(alignmentMessage(reworded, first), "");
  task.revision = (task.revision || 0) + 1;
  const decision = addUnderstanding(task, {...reworded,change:"归档的阶段也能找到，已删除的仍不可见。"})!;
  assert.equal(currentUnderstanding(task)?.change, decision.change);
  assert.equal(alignmentMessage(decision, reworded), "", "a change blurb on its own is not an amended goal");
  assert.equal(addUnderstanding(task, decision), undefined);
  const amended = addUnderstanding(task, update)!;
  for(const value of [update.change,update.constraints,update.acceptance])assert.ok(alignmentMessage(amended,first).includes(value));
  const question = addUnderstanding(task, interpretation, "是否包含历史？")!;
  assert.equal(alignmentMessage(question, decision), "");
  const echo = addUnderstanding(task, {...interpretation, finding: interpretation.goal})!;
  assert.ok(alignmentMessage(echo).includes(interpretation.goal),"a complete first intent does not need an independent finding");
  for(const key of ["goal","constraints","assumptions","acceptance","counterexample"] as const) {
    const next={...first,[key]:"这一项的实质要求已经改变",version:first.version+1,revision:first.revision+1};
    assert.ok(alignmentMessage(next,first).includes("这一项的实质要求已经改变"));
  }
  assert.match(alignmentMessage({...first,constraints:undefined,version:2},first),/移除/);
});

test("source discovery stays silent until a concrete intent is recorded, even without a finding", async t => {
  const {engine,enable,run,notices,log,store} = await fixture(t);
  await enable();
  const plan = [{content:"查看来源",status:"in_progress"},{content:"整理",status:"pending"}];
  let turn = 0;
  engine.providers.chat = async (_m,_s,_r,_d,_a,_e,_k,_c,_defer,_scope,scene) => {
    assert.notEqual(scene,"delivery-review");
    switch (++turn) {
      case 1: return call("prepare","task_progress",{message:"先看来源",plan});
      case 2: return call("source","read",{path:join(process.cwd(),"README.md")});
      case 3: return call("premature","task_progress",{message:"初稿",stepOutput:{step:1,text:"还未对齐"}});
      case 4: return call("snapshot","task_progress",{message:"记录范围",alignment:{...interpretation,finding:undefined},
        plan:plan.map(p=>({...p,status:"completed"}))});
      case 5: return done();
      default: throw Error("unexpected retry");
    }
  };
  const task = await run(), rows = await log();
  const replies = rows.filter(m=>m.name === "task_progress");
  assert.doesNotMatch(replies[0].text!,/alignment_needed/);
  assert.match(replies[1].text!,/alignment_needed/);
  assert.equal(task.status,"done",JSON.stringify(rows.slice(-4).map(m=>m.text?.slice(-190))));
  assert.equal(task.stepOutputs?.length || 0,0);
  assert.deepEqual((await notices()).map(m=>m.requirementNoticeVersion?.number),[1]);
  const context=await alignmentContext(store,(await store.session(task.workSession!))!,task,{completeSource:true});
  assert.equal(context?.understanding?.counterexample,interpretation.counterexample);
});

test("alignment persists once, sends a draft without stopping and preserves complete new authoritative input",async t => {
  // The retired audit transport must not imply losing the complete host input.
  const long = (marker: string) => "甲".repeat(9000) + marker + "乙".repeat(11000);
  const goal = long("原任务中段约束"), sourceText = long("派单原话中段约束") + "例子不能当作全部范围";
  const chunks = ["前".repeat(7000), "中".repeat(2000) + "补充中段约束" + "中".repeat(4900), "后".repeat(6300) + "包括历史任务"];
  const {engine,enable,run,emp,chat,store,id,notices,log} = await fixture(t,"general","请处理此需求");
  // Exercise a persisted/imported long goal; one chat dispatch is limited to 8,000 characters.
  await emp.updateTask(id,t=>{ t.text=goal; });
  for (const text of chunks.slice(0,2)) await emp.control({action:"resume",id,text},undefined,true,undefined,actor);
  await enable();
  const source = await store.append(chat.id,{role:"user",actorId:"owner",text:sourceText});
  await emp.updateTask(id,job=>{job.chatSource={session:chat.id,seq:source.seq};job.chatSourceSeqs=[source.seq!];});
  let main=0;
  const views:string[] = [];
  const plan = [{content:"生成文案示例",status:"completed"},{content:"定稿",status:"in_progress"}];
  engine.providers.chat = async (_model,_system,rows,_defs,_signal,_emit,_key,_cache,_defer,_scope,scene) => {
    assert.notEqual(scene,"delivery-review");
    views.push(rows.map(r=>r.text).join("\n"));
    switch (++main) {
      case 1: return call("scope","task_progress",{message:"确定目标",alignment:{...interpretation,preview:"示例文案"},plan});
      case 2: return call("retry","task_progress",{message:"同一版重试",alignment:{...interpretation,preview:"示例文案"}});
      case 3: return call("draft","task_progress",{message:"初稿，请查看",stepOutput:{step:1,text:"初稿：在同一个入口查看各阶段报告。"}});
      case 4:
        await emp.control({action:"resume",id,text:chunks[2]},undefined,true,undefined,actor);
        return call("interrupted","task_progress",{message:"过期结果",alignment:{...interpretation,goal:"过期目标"}});
      default:
        if (main > 9) throw Error("extra turn " + main);
        // User steer can interrupt a provider turn before its calls are admitted.
        // Submit the revised interpretation until its receipt is actually committed.
        if (!currentUnderstanding((await emp.findTask(id))!))
          return call("new"+main,"task_progress",{message:"补充历史任务",alignment:update,plan:plan.map(p=>({...p,status:"completed"}))});
        return done();
    }
  };
  const task=await run();
  assert.equal(task.status,"done",JSON.stringify((await log()).slice(-8).map(m=>[m.name,m.text?.slice(-320)])));
  assert.match(views[0],/例子不能当作全部范围/);
  assert.deepEqual(task.requirementHistory?.map(v=>[v.version,v.goal]),[[1,interpretation.goal],[2,update.goal]]);
  assert.deepEqual((await notices()).map(m=>m.tasks?.[0].id),[id,id]);
  assert.equal((await store.messages(chat.id)).filter(m=>m.stepOutput).length,1);
  const actualContext=await alignmentContext(store,(await store.session(task.workSession!))!,task,{completeSource:true});
  assert.equal(actualContext?.understanding?.version,2);
  assert.match(actualContext?.original||"",/例子不能当作全部范围/);
  assert.equal(task.text,goal);
  assert.equal(actualContext?.original,sourceText);
  for (const chunk of chunks) assert.ok(reviewAnswer(task).includes(chunk));
  assert.match(reviewAnswer(task),/包括历史任务/);
  assert.equal(requirementView(task,true,true).requirementHistory?.length,1);
  assert.equal(requirementView(task,false).requirementHistory,undefined);
  assert.equal((await emp.taskDetail(id))?.requirementHistory?.length,2);
});

test("shared BOT sends meaningful updates only to the creator, without echoing silent or repeated alignment", async t => {
  const { engine, enable, run, emp, id, store, chat } = await fixture(t);
  await enable();
  const viewer = { id: "member", role: "operator" };
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", viewer.id, viewer.id, "unused", viewer.role, 0, Date.now(), 0);
  await changeShare(emp, { id: "owner", role: "operator" }, { userId: viewer.id, access: "use" });
  const dialog = await botDialog(emp, viewer);
  const source = await store.append(dialog.id, { role: "user", actorId: viewer.id, text: "同一需求的阶段报告要能一起查阅" });
  await emp.updateTask(id, task => {
    task.creatorId = viewer.id;
    task.chatSource = { session: dialog.id, seq: source.seq };
  });
  let turn = 0;
  engine.providers.chat = async (_m, _s, rows, _defs, _signal, _emit, _key, _cache, _defer, _scope, scene) => {
    assert.notEqual(scene,"delivery-review");
    switch (++turn) {
      case 1: return call("quiet", "task_progress", { message: "仅登记范围", alignment: { ...interpretation, finding: undefined } });
      case 2: return call("notice", "task_progress", { message: "有了判断", alignment: interpretation });
      case 3: return call("retry", "task_progress", { message: "同一版重试", alignment: interpretation });
      case 4: return call("progress", "task_progress", { message: "正在整理阶段报告" });
      case 5: return done();
      default: throw Error("unexpected retry");
    }
  };
  const result = await run();
  assert.equal(result.status, "done");
  const actualContext=await alignmentContext(store,(await store.session(result.workSession!))!,result,{completeSource:true});
  assert.equal(actualContext?.original,source.text);
  const progress = async (session: string) => (await store.messages(session)).filter(m => m.progress).map(m => m.text);
  assert.deepEqual(await progress(chat.id), []);
  const messages = await progress(dialog.id);
  assert.equal(messages.length, 3);
  assert.match(messages[0]!, /需求理解 · V1/);
  assert.match(messages[1]!, /需求理解 · V2/);
  assert.equal(messages[2], "正在整理阶段报告");
});

test("one progress call sends distinct versioned intent and artifact, duplicate calls post neither", async t => {
  const {engine,enable,run,notices,store,chat}=await fixture(t);
  await enable();
  let turn=0;
  engine.providers.chat=async (_m,_s,_r,_d,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
    assert.notEqual(scene,"delivery-review");
    if(++turn<=2) return call("draft"+turn,"task_progress",{
      message:"初稿供查看",alignment:interpretation,plan:[{content:"示例",status:"completed"}],
      stepOutput:{step:1,text:"把相关任务放在一个入口。"},
    });
    if(turn===3) return done();
    throw Error("unexpected retry");
  };
  const result=await run();
  assert.equal(result.status,"done");
  assert.equal((await notices()).length,1);
  const n=(await notices())[0];
  assert.equal(n.stepOutput,undefined);
  assert.equal(n.requirementNoticeVersion?.number,1);
  assert.equal(turn,3,"no new model turn");
  const artifact=(await store.messages(chat.id)).find(m=>m.stepOutput);
  assert.equal(artifact?.text,"初稿供查看");
  assert.equal(artifact?.requirementNoticeVersion,undefined);
  assert.equal((await store.messages(chat.id)).filter(m=>m.stepOutput).length,1);
});

test("a genuine choice waits once, answer supersedes the proposal and only the current version reaches specialists",async t=>{
  const {engine,enable,run,emp,id,notices,log,store}=await fixture(t);
  await enable();
  await emp.control({action:"resume",id,text:"必须保留导出功能"},undefined,true,undefined,actor);
  let turns=0;
  engine.providers.chat=async (_m,_s,_r,_d,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
    assert.notEqual(scene,"delivery-review");
    switch (++turns) {
      case 1: return ask();
      case 2: return call("after","task_progress",{message:"按选择调整",alignment:update});
      case 3: return done();
      default: throw Error("unexpected retry");
    }
  };
  const waiting=await run();
  assert.equal(waiting.status,"waiting",JSON.stringify((await log()).slice(-3).map(m=>m.text?.slice(-300))));
  assert(waiting.waitingAssist?.options?.[0].recommended);
  assert.equal(currentUnderstanding(waiting),undefined);
  assert.equal((await notices()).length,0);
  await emp.control({action:"answer",id,text:"同一任务卡内分阶段"},undefined,true,undefined,actor);
  const result=await run();
  assert.equal(result.status,"done",JSON.stringify((await log()).slice(-4).map(m=>m.text?.slice(-180))));
  assert.equal(result.workSession,waiting.workSession);
  assert.equal(currentUnderstanding(result)?.version,2);
  const context=await alignmentContext(store,(await store.session(result.workSession!))!,result);
  assert.match(result.answer || "",/必须保留导出功能/);
  assert.match(result.answer || "",/同一任务卡内分阶段/);
  assert.doesNotMatch(context?.earlierInputs || "",/必须保留导出功能/,"a retained supplement is not duplicated in historical context");
  const brief=await buildPhaseContextBrief(store,result.workSession,{role:"browser_agent",task:result});
  assert.match(brief,/补上历史任务/);
  assert.equal((await notices()).length,1);
});

test("turning off experimentalAlignment disables an opted-in worker without changing the cached prefix",async t=>{
  const {engine,enable,settings,run,store,emp,id,notices,log}=await fixture(t);
  await enable();
  let main=0;
  const prefixes=new Set<string>();
  engine.providers.chat=async (_m,system,rows,defs,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
    assert.notEqual(scene,"delivery-review");
    prefixes.add(JSON.stringify([system,defs]));
    switch(++main){
      case 1: return call("first","task_progress",{message:"初步理解",alignment:interpretation});
      case 2: {
        await settings({experimentalAlignment:false});
        return call("late","task_progress",{message:"过期回执",alignment:update});
      }
      case 3: return done();
      default: throw Error("extra turn");
    }
  };
  const job=await run();
  assert.equal(job.status,"done",JSON.stringify((await log()).slice(-3)));
  assert.equal((await notices()).length,1);
  assert.equal(prefixes.size,1);
  assert.equal((await emp.findTask(id))?.requirementHistory?.length,1);
  assert.equal(await alignmentContext(store,(await store.session(job.workSession))!,job),undefined);
  assert.doesNotMatch(await buildPhaseContextBrief(store,job.workSession,{role:"browser_agent",task:job}),/## 当前需求理解/);
});

test("default-on coding consult checks goal and counterexample first; planner sees requirements and verifier only current design",async t=>{
  const {run,emp,engine,log}=await fixture(t,"coding","检查任务调度代码");
  assert.equal((await emp.profile()).experimentalAlignment, undefined);
  assert(alignmentEnabled(await emp.profile()));
  let n=0;
  const seen:string[]=[];
  engine.providers.chat=async (_m,_s,rows,_d,_a,_e,_k,_c,_defer,_scope,scene)=>{
    if(scene==="planner" || scene==="verifier"){
      const packet=readAdvisorPacket(rows.findLast(r=>r.role==="user" && !r.runtime)!.text!);
      if(scene==="planner") seen.push(scene+":"+packet.alignment.understanding.counterexample);
      else {
        seen.push("verifier:design-only");
        for (const key of ["alignment","goal","supplement","scope","notes","stages","coverage"]) assert.equal(packet[key],undefined,key);
      }
      if(scene==="planner")return reply({approach:"核对代码",criteria:[{decision:"核对入口",acceptance:"定位入口"}]});
      const check=readVerifierPacket(packet.question);
      assert.ok(JSON.parse(check.goal).request);
      return reply({findings:[{id:"D1",status:"aligned",note:"确认入口",refs:[check.sources[0].ref]}]});
    }
    assert.notEqual(scene,"delivery-review");
    switch(++n){
      case 1: return call("early","consult",{role:"planner",question:"开始规划"});
      case 2: return call("read","read",{path:join(process.cwd(),"web/src/task-status.js")});
      case 3: return call("scope","task_progress",{message:"明确目的",alignment:interpretation});
      case 4: return call("planner","consult",{role:"planner",question:"按当前需求规划"});
      case 5: return call("aligned-read","read",{path:join(process.cwd(),"web/src/task-status.js")});
      case 6: return done();
      default: throw Error("extra turn");
    }
  };
  const task=await run(), rows=await log();
  assert.match(rows.find(m=>m.callId==="read")?.text || "",/alignment_needed/);
  assert.match(rows.find(m=>m.name==="consult")?.text || "",/alignment_needed/);
  assert.equal(task.status,"done",JSON.stringify(rows.slice(-6).map(m=>[m.name,m.text?.slice(-340)])));
  assert.deepEqual(seen,["planner:"+interpretation.counterexample,"verifier:design-only"]);
  const oldKey=codingAdviserScope(task);
  addUnderstanding(task,update);
  assert.notEqual(oldKey,codingAdviserScope(task));
});

test("alignment opening reuses only authenticated surviving generic guidance, never stale scopes or user text",()=>{
  const snapshots=new Map<string,Message[]>(),meta:DynamicPromptMeta={};
  const guide={text:ALIGNMENT_GUIDE,reusable:true}, off={text:"需求对齐实验已停用",reusable:false};
  const rows:Message[]=[{role:"user",seq:1,text:ALIGNMENT_GUIDE}];
  const attach=(input:Message[],guidance:typeof guide)=>attachDynamic(input,"same task context",snapshots,"",undefined,meta,undefined,undefined,undefined,"","",guidance);
  const alignmentRows=(input:Message[])=>input.filter(r=>r.runtime==="dynamic"&&r.name==="requirement_alignment");
  const first=attach(rows,guide);
  assert.equal(alignmentRows(first).length,1,"user text did not substitute for host guide");
  assert.deepEqual(attach(rows,guide),first);
  const fresh:Message[]=[...rows,{role:"assistant",seq:2,text:"old result"},{role:"user",seq:3,text:"current authoritative continuation"}];
  const continued=attach(fresh,guide);
  assert.deepEqual(continued.slice(0,first.length),first);
  assert.equal(continued.at(-1)?.text,"current authoritative continuation");
  assert.equal(alignmentRows(continued).length,1);
  const disabled=attach(fresh,off);assert.equal(alignmentRows(disabled).at(-1)?.text,off.text);
  assert.equal(alignmentRows(attach(fresh,guide)).at(-1)?.text,guide.text,"same boundary re-enable supersedes OFF");
  const scoped={text:ALIGNMENT_GUIDE+"\n当前任务的独立理解和范围",reusable:false};
  const scopedRow:Message[]=[...fresh,{role:"assistant",seq:4,text:"done"},{role:"user",seq:5,text:"new goal"}];
  const withScope=attach(scopedRow,scoped);
  assert.equal(alignmentRows(withScope).at(-1)?.text,scoped.text);
  const newRoot:Message[]=[...scopedRow,{role:"assistant",seq:6,text:"done"},{role:"user",seq:7,text:"another goal"}];
  assert.equal(alignmentRows(attach(newRoot,guide)).at(-1)?.text,guide.text);
  const folded:Message[]=[{role:"user",text:'<acp-block id="folded">older history</acp-block>'},{role:"assistant",seq:8,text:"last"},{role:"user",seq:9,text:"latest input"}];
  assert.equal(alignmentRows(attach(folded,guide)).length,1,"folded-away authenticated rule is repinned");
});
