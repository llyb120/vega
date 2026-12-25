import { fixturePacket, fixtureReview } from "./model-text-fixture";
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
import { addUnderstanding, alignmentContext, alignmentMessage, currentUnderstanding, requirementView, supportsAlignment } from "../server/core/requirement-alignment";
import { codingAdviserScope } from "../server/core/coding-adviser-gate";
import { buildPhaseContextBrief } from "../server/core/phase-context";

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
  const emp = await engine.employee.for((await engine.employee.create({name:"示例",experimentalAlignment:true},"owner")).id);
  if (review) await emp.updateProfile(p => { p.deliveryReviewEnabled = true; });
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

test("per-BOT experiment requires an active manager, normalizes off and cannot be smuggled into creation", async t => {
  const {settings,emp,enable,store} = await fixture(t);
  assert(!((await emp.profile()).experimentalAlignment));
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
  assert(!(await emp.profile()).experimentalAlignment);
  await store.run("UPDATE web_users SET role='viewer' WHERE id='owner'");
  await assert.rejects(settings({experimentalAlignment:true}), /管理权限/);
});

test("delivery review setting defaults off, requires the active Bot owner and is per-Bot", async t => {
  const {settings,emp,engine,store} = await fixture(t, undefined, undefined, false);
  const second = await engine.employee.for((await engine.employee.create({name:"另一个示例"},"owner")).id);
  assert.equal((await emp.profile()).deliveryReviewEnabled, false);
  assert.equal((await second.profile()).deliveryReviewEnabled, false);
  await assert.rejects(settings({deliveryReviewEnabled:"false"}), /布尔值/);
  await assert.rejects(settings({deliveryReviewEnabled:true},{...actor,actorId:"outsider"}), /管理权限/);
  await assert.rejects(emp.control({action:"settings",deliveryReviewEnabled:true}), /管理权限/);
  await settings({deliveryReviewEnabled:false});
  assert.equal((await emp.profile()).deliveryReviewEnabled, false);
  assert.equal((await second.profile()).deliveryReviewEnabled, false);
  await settings({experimentalAlignment:true});
  assert.equal((await emp.profile()).deliveryReviewEnabled, false);
  await settings({deliveryReviewEnabled:true});
  assert.equal((await emp.profile()).deliveryReviewEnabled, true);
  await store.run("UPDATE web_users SET role='viewer' WHERE id='owner'");
  await assert.rejects(settings({deliveryReviewEnabled:false}), /管理权限/);
});

for (const mode of ["default","old-client","trial"]) test("simple work stays single-turn and gated: " + mode,async t => {
  const {engine,enable,settings,run,store,notices} = await fixture(t);
  if (mode === "trial") await enable();
  if (mode === "old-client") await settings({useNewScheduler:false});
  let turns = 0, offered = false, guided = false;
  engine.providers.chat = async (_model,_system,rows,defs,_signal,_emit,_key,_cache,_defer,_scope,scene) => {
    if(scene === "delivery-review") return {role:"assistant",text:fixtureReview(rows.at(-1)!.text!, {passed:true,basis:"answer",refs:[],missing:[]})};
    offered = !!defs.find(d => d.name === "task_progress")?.parameters.properties.alignment;
    guided = rows.some(m => m.text?.includes("渐进式需求对齐"));
    if (++turns > 2) throw Error("unexpected retry");
    return done();
  };
  const task = await run();
  assert.equal(task.status,"done");
  assert.equal(turns,1);
  assert.equal(offered,mode==="trial");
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
  assert.equal(alignmentMessage(decision, first), "");
  assert.equal(addUnderstanding(task, decision), undefined);
  const amended = addUnderstanding(task, update)!;
  assert.equal(alignmentMessage(amended, first), "**需求理解 · V4**\n\n" + update.change + "\n\n" + update.acceptance);
  const question = addUnderstanding(task, interpretation, "是否包含历史？")!;
  assert.equal(alignmentMessage(question, decision), "");
  const echo = addUnderstanding(task, {...interpretation, finding: interpretation.goal})!;
  assert.equal(alignmentMessage(echo), "");
});

test("source discovery can register a plan first, silent alignment still reaches the audit", async t => {
  const {engine,enable,run,notices,log} = await fixture(t);
  await enable();
  const plan = [{content:"查看来源",status:"in_progress"},{content:"整理",status:"pending"}];
  let turn = 0, audited = false;
  engine.providers.chat = async (_m,_s,_r,_d,_a,_e,_k,_c,_defer,_scope,scene) => {
    if (scene === "delivery-review") {
      const packet = fixturePacket(_r[0].text!);
      audited = packet.alignment.understanding.counterexample === interpretation.counterexample;
      return {role:"assistant",text:fixtureReview(_r[0].text!, {passed:true,basis:"receipts",refs:[packet.receipts[0].ref],missing:[]})};
    }
    switch (++turn) {
      case 1: return call("prepare","task_progress",{message:"先看来源",plan});
      case 2: return call("source","read",{path:join(process.cwd(),"web/src/task-status.js")});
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
  assert.equal((await notices()).length,0);
  assert.equal(audited,true);
});

test("alignment persists once, sends a draft without stopping, steers the original task and audits the new interpretation",async t => {
  // A head/tail-only projection would drop these restrictions from the final audit.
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
  const audits:any[] = [], views:string[] = [];
  const plan = [{content:"生成文案示例",status:"completed"},{content:"定稿",status:"in_progress"}];
  engine.providers.chat = async (_model,_system,rows,_defs,_signal,_emit,_key,_cache,_defer,_scope,scene) => {
    if (scene==="delivery-review") {
      audits.push(fixturePacket(rows[0].text!));
      return {role:"assistant",text:fixtureReview(rows.at(-1)!.text!, {passed:true,basis:"answer",refs:[],missing:[]})};
    }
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
  assert.equal(audits.length,1);
  assert.equal(audits[0].alignment.understanding.version,2);
  assert.match(audits[0].alignment.original,/例子不能当作全部范围/);
  assert.equal(audits[0].user,goal);
  assert.equal(audits[0].alignment.original,sourceText);
  for (const chunk of chunks) assert.ok(audits[0].supplement.includes(chunk));
  assert.match(audits[0].supplement,/包括历史任务/);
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
  const originals: string[] = [];
  engine.providers.chat = async (_m, _s, rows, _defs, _signal, _emit, _key, _cache, _defer, _scope, scene) => {
    if (scene === "delivery-review") {
      originals.push(fixturePacket(rows[0].text!).alignment.original);
      return {role:"assistant",text:fixtureReview(rows.at(-1)!.text!, { passed: true, basis: "answer", refs: [], missing: [] })};
    }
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
  assert.deepEqual(originals, [source.text]);
  const progress = async (session: string) => (await store.messages(session)).filter(m => m.progress).map(m => m.text);
  assert.deepEqual(await progress(chat.id), []);
  const messages = await progress(dialog.id);
  assert.equal(messages.length, 2);
  assert.match(messages[0]!, /需求理解 · V2/);
  assert.equal(messages[1], "正在整理阶段报告");
});

test("combined preview and updated understanding post a single message and retry cleanly", async t => {
  const {engine,enable,run,notices,store,chat}=await fixture(t);
  await enable();
  let turn=0;
  engine.providers.chat=async (_m,_s,_r,_d,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
    if(scene==="delivery-review") return {role:"assistant",text:fixtureReview(_r.at(-1)!.text!, {passed:true,basis:"answer",refs:[],missing:[]})};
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
  assert((await notices())[0].stepOutput);
  assert.equal((await store.messages(chat.id)).filter(m=>m.stepOutput).length,1);
});

test("a genuine choice waits once, answer supersedes the proposal and only the current version reaches specialists",async t=>{
  const {engine,enable,run,emp,id,notices,log,store}=await fixture(t);
  await enable();
  await emp.control({action:"resume",id,text:"必须保留导出功能"},undefined,true,undefined,actor);
  let turns=0;
  engine.providers.chat=async (_m,_s,_r,_d,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
    if(scene==="delivery-review") return {role:"assistant",text:fixtureReview(_r.at(-1)!.text!, {passed:true,basis:"answer",refs:[],missing:[]})};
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
  let main=0, packet:any;
  const prefixes=new Set<string>();
  engine.providers.chat=async (_m,system,rows,defs,_signal,_emit,_key,_cache,_defer,_scope,scene)=>{
    if(scene==="delivery-review") {packet=fixturePacket(rows[0].text!); return {role:"assistant",text:fixtureReview(rows.at(-1)!.text!, {passed:true,basis:"answer",refs:[],missing:[]})};}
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
  assert(!packet.alignment);
  assert.equal((await emp.findTask(id))?.requirementHistory?.length,1);
  assert.equal(await alignmentContext(store,(await store.session(job.workSession))!,job),undefined);
  assert.doesNotMatch(await buildPhaseContextBrief(store,job.workSession,{role:"browser_agent",task:job}),/## 当前需求理解/);
});

test("coding consult checks goal and counterexample first; planner and auditor see requirements, verifier only receives the current design",async t=>{
  const {run,enable,engine,log}=await fixture(t,"coding","检查任务调度代码");
  await enable();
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
      return reply({findings:check.requested.map((id:string)=>({id,status:"aligned",note:"确认入口",refs:[check.sources[0].ref]}))});
    }
    if(scene==="delivery-review") {
      const packet=fixturePacket(rows[0].text!);
      seen.push("audit:"+packet.alignment.understanding.counterexample);
      return {role:"assistant",text:fixtureReview(rows.at(-1)!.text!, {passed:true,basis:"receipts",refs:[packet.receipts[0].ref],missing:[]})};
    }
    switch(++n){
      case 1: return call("early","consult",{role:"planner",question:"开始规划"});
      case 2: return call("read","read",{path:join(process.cwd(),"web/src/task-status.js")});
      case 3: return call("scope","task_progress",{message:"明确目的",alignment:interpretation});
      case 4: return call("planner","consult",{role:"planner",question:"按当前需求规划"});
      case 5: return done();
      default: throw Error("extra turn");
    }
  };
  const task=await run(), rows=await log();
  assert.match(rows.find(m=>m.name==="consult")?.text || "",/alignment_needed/);
  assert.equal(task.status,"done",JSON.stringify(rows.slice(-6).map(m=>[m.name,m.text?.slice(-340)])));
  assert.deepEqual(seen,["planner:"+interpretation.counterexample,"verifier:design-only","audit:"+interpretation.counterexample]);
  const oldKey=codingAdviserScope(task);
  addUnderstanding(task,update);
  assert.notEqual(oldKey,codingAdviserScope(task));
});
