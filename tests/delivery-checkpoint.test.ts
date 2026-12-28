import { saveDeliveryVersion, VersionFiles } from "../server/core/delivery-versions";
import { botDialog, changeShare, sharedTask } from "../server/core/bot-sharing";
import { ambiguousRequest, correctAssignment, dmDestination, resourceContinuation, updateBusinessLink } from "../server/core/task-routing";
import { matterPage } from "../server/core/matters";
import { conversationArtifacts } from "../server/core/conversation-artifacts";
import { checkpointFor, conversationHint, conversationIndex, conversationTip } from "../server/core/delivery-checkpoint";
import { HostDeliveryGate } from "../server/core/host-delivery-gate";
import { Redactor } from "../server/core/util";
import { groupTasksByChain } from "../shared/task-chain";
import { conversationGroups } from "../web/src/conversation.js";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Store, type Message } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Tools } from "../server/core/tools";
import { resolveModel } from "../server/core/config";
import { Context } from "../server/core/context";
import { inspectTaskContext, loadTaskBrief, mainCoverage, TASK_BRIEF_KIND } from "../server/core/phase-context";
import { employeeCall } from "./public-call";
import { fixturePacket, fixtureReview } from "./model-text-fixture";
import { BOND_KIND, SOUL_KIND, bondStorageId, ensureBond, ensureSoul, flushSoulUpdates } from "../server/core/soul";

async function fixture(t: TestContext, stableTone = false) {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  t.after(async () => { await engine.close(); await store.close(); });
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "owner", "owner", "unused", "admin", 0, 1, 0);
  await store.put("config", {
    model: "p/main", scenes: { lightweight: ["p/main"], coding: ["p/code"], audit: ["p/review"] },
    provider: { p: { api: "openai-completions", baseURL: "https://unused.test",
      models: Object.fromEntries(["main", "code", "review"].map(id => [id, { limit: { context: 128000, output: 8192 } }])) } },
  });
  const employee = await engine.employee.for((await engine.employee.create({ name: "Checkpoint", cwd: process.cwd() }, "owner")).id);
  await employee.updateProfile(p => { p.deliveryReviewEnabled = true; });
  // Cache-boundary assertions isolate genuine task context from independent
  // randomized Bot mood changes. Keep the test Bot’s real initial tone and
  // owner bond stable between synthetic deliveries; do not disable alignment.
  const initialSoul = stableTone ? await ensureSoul(store, employee.employeeId) : undefined;
  const initialBond = stableTone ? await ensureBond(store, employee.employeeId, "owner", true) : undefined;
  const toggle = (useNewScheduler: boolean) => employee.control({ action: "settings", useNewScheduler },
    undefined, true, undefined, { source: "ui_control", actorId: "owner" });
  const queue = async (text: string, parentTaskId?: string, relation = "follow_up") => {
    const job = await employee.execute("", { action: "add", kind: "todo", text,
      ...(parentTaskId ? { parentTaskId, relation } : {}) });
    return job.value.id as string;
  };
  const drain = async () => {
    if (initialSoul && initialBond) {
      await flushSoulUpdates(store);
      await store.save(SOUL_KIND, employee.employeeId, initialSoul);
      await store.save(BOND_KIND, bondStorageId(employee.employeeId,initialBond.peerKey), initialBond);
    }
    engine.employee.closed = false;
    try { await engine.employee.drain(); } finally { engine.employee.closed = true; }
    assert.ok(await engine.employee.waitIdle());
  };
  const run = async (...args: Parameters<typeof queue>) => {
    const id = await queue(...args);
    await drain();
    const task = (await employee.findTask(id))!;
    assert.equal(task.status, "done", task.result);
    return task;
  };
  const calls: { id: string; system: string; defs: string; rows: Message[]; key?: string }[] = [];
  const audits: any[] = [];
  let turn = 0;
  engine.providers.chat = async (model, system, rows, defs, _signal, _emit, id, key) => {
    if (model.selection === "p/review") {
      audits.push(model.selection);
      throw Error("retired independent audit invoked");
    }
    calls.push({ id: id!, system, defs: JSON.stringify(defs), rows, key });
    if (++turn > 18) throw Error("unexpected loop");
    if (turn === 1) return { role: "assistant", calls: [{ id: "pkg", name: "read", arguments: { path: process.cwd() + "/package.json" } }] };
    return { role: "assistant", calls: [{ id: "finish" + turn, ...employeeCall({
      action: "complete", text: "已整理结果 " + turn, summary: "本次说明 " + turn, deliverableRef: [],
    }) }] };
  };
  return { engine, store, employee, toggle, queue, drain, run, calls, audits };
}

test("linear deliveries keep the model prefix, isolated receipts and an immutable history", async t => {
  const { store, run, calls, audits } = await fixture(t, true);
  const first = await run("检查项目版本");
  const before = await store.messages(first.workSession!);
  const second = await run("再写一段迁移建议", first.id);
  const third = await run("换成英文", second.id);
  const request = (id: string) => calls.find(c => c.id === id)!;
  const a = request(first.workSession!), b = request(second.workSession!), c = request(third.workSession!);
  assert.notEqual(first.workSession, second.workSession);
  assert.equal(b.key, a.key);
  assert.equal(c.key, a.key);
  assert.equal(b.system, a.system);
  assert.equal(b.defs, a.defs);
  assert.deepEqual(b.rows.slice(0, a.rows.length), a.rows);
  assert.deepEqual(c.rows.slice(0, b.rows.length), b.rows);
  assert.equal((await store.session(first.workSession!)).alignmentV1,true);
  assert.equal((await store.session(second.workSession!)).alignmentV1,true);
  assert.equal(c.rows.filter(m=>m.runtime==="dynamic" && m.name==="requirement_alignment").length,1);
  assert(c.rows.findLast(m=>m.runtime==="dynamic"&&m.name==="requirement_alignment")?.text?.includes("渐进式需求对齐"));
  // The third legitimate turn may append a changed dynamic tone/availability
  // prompt. Its newest actual user task must still be the English continuation,
  // and an already-applied generic alignment rule must not appear after it.
  const thirdInput = c.rows.findLast(m=>m.role==="user"&&!m.runtime)!;
  assert.match(thirdInput.text!,/换成英文/);
  assert.match(thirdInput.text!,/继续对话/);
  assert(!c.rows.slice(c.rows.indexOf(thirdInput)+1).some(m=>m.runtime==="dynamic"&&m.name==="requirement_alignment"));
  assert.match(c.rows.at(-1)!.text!,/继续对话/);
  assert.match(b.rows.at(-1)!.text!, /继续对话/);
  assert.doesNotMatch(b.rows.at(-1)!.text!, /直接前置交付任务/);
  assert.equal(audits.length, 0);
  assert(first.hostAcceptance?.facts.some(f=>f.proofRef));
  assert(!second.hostAcceptance?.facts.some(f=>f.proofRef));
  assert(!third.hostAcceptance?.facts.some(f=>f.proofRef));
  assert.deepEqual(await store.messages(first.workSession!), before);
  assert.doesNotMatch((await inspectTaskContext(store, first, { section: "transcript" })).text, /迁移建议/);
  const own = await store.messages(second.workSession!);
  assert.equal(own[0].seq, before.at(-1)!.seq! + 1);
  assert.equal(own.some(m => m.name === "read"), false);
  await assert.rejects(mainCoverage(store, await store.session(second.workSession!), second,
    { items: [{ id: "old", status: "verified", evidence: "build:client-web" }] }), /缺少本阶段成功工具回执/);
  const reopened = await Context.open(store, third.workSession!);
  assert.equal((await reopened.messages()).some(m => m.name === "read"), true);
});

test("inheriting an old coordinator checkpoint keeps its report-tool schema across restart", async t => {
  const { store, run, calls } = await fixture(t);
  const parent = await run("读取项目版本");
  const old = await store.session(parent.workSession!);
  assert.equal(old.explicitReportBodyV1, true, "new roots opt in");
  delete old.explicitReportBodyV1; // exact persisted shape of a pre-upgrade session
  await store.saveSession(old);
  const child = await run("延续之前的说明", parent.id);
  const follow = await store.session(child.workSession!);
  assert.ok(follow.checkpointSeq);
  assert.equal(follow.explicitReportBodyV1, undefined);
  assert.ok(!JSON.parse(calls.find(c => c.id === follow.id)!.defs)
    .some((d:any) => d.name === "task_complete" && d.parameters.properties.reportBody));
});

test("a continued task opens recalled historical content, never a raw parent record or fresh receipt", async t => {
  const { store, engine, run } = await fixture(t);
  const first = await run("检查项目版本"), next = await run("继续之前的说明", first.id);
  const old = (await store.messages(first.workSession!)).find(m => m.role === "user")!;
  const seq = old.seq!, session = await store.session(next.workSession!);
  assert.equal(await store.message(session.id, seq), undefined);
  const cfg = await engine.config(), model = resolveModel(cfg, "p/main");
  const tools = await Tools.create(engine, session, cfg, new AbortController().signal, () => {});
  t.after(() => tools.close());
  const call = (name:string, args:Record<string, any>) => tools.execute({id:"check-"+name, name, arguments:args}, model);
  const recall = await call("recall", {positions:[seq]});
  const path = recall.value.archivePaths.find((p:any) => p.seq === seq).path;
  assert.equal(path, "sqlite:message/view/"+session.id+"/"+seq);
  const search = await call("employee_task_inspect", {taskId:first.id, section:"search", query:"检查项目版本"});
  const hit = search.value.hits.find((h:any) => h.source === "workSession" && h.open?.positions?.includes(seq));
  assert.equal(hit.open.taskId,first.id); assert.ok(search.text?.includes("employee_task_inspect("));
  assert.match((await call("employee_task_inspect",hit.open)).text!, /检查项目版本/);
  const legacy = await call("read",{path:"sqlite:message/"+seq});
  assert.equal(legacy.value.status,"archive_unavailable"); assert.ok(legacy.text?.includes(path));
  assert.match((await call("read",{path})).value.text, /检查项目版本/);
  assert.equal((await call("read",{path:"sqlite:message/session/"+first.workSession+"/"+seq})).value.status,"archive_unavailable");
  // Changing the grant invalidates even a path emitted before the change.
  await store.saveSession({...session, readOnly:true});
  assert.equal((await call("read",{path})).value.status,"archive_unavailable");
});

test("two siblings in the same drain share only the committed prefix", async t => {
  const { store, run, calls, employee, drain, queue } = await fixture(t);
  const root = await run("版本核对");
  const left = await queue("左侧独有内容", root.id);
  const right = await queue("右侧独有内容", root.id);
  await drain();
  const a = (await employee.findTask(left))!, b = (await employee.findTask(right))!;
  assert.deepEqual([a.status, b.status], ["done","done"]);
  assert.equal(new Set([root.workSession, a.workSession, b.workSession]).size, 3);
  for (const [task, other] of [[a,b],[b,a]]) {
    const session = await store.session(task.workSession!);
    assert.equal(session.taskId, task.id);
    assert.ok(session.checkpointSeq);
    const view = calls.find(c => c.id === session.id)!.rows;
    assert.ok(view.some(m => m.text?.includes(root.text)));
    assert.ok(!view.some(m => m.text?.includes(other.text)));
  }
});

test("explicit forks are independent and stale settings cannot interrupt a follow-up", async t => {
  const { store, run, toggle } = await fixture(t);
  const root = await run("读配置");
  const fork = await run("独立方案", root.id, "fork");
  assert.equal((await store.session(fork.workSession!)).checkpointSeq, undefined);
  await toggle(false);
  const next = await run("追加检查", root.id);
  const session = await store.session(next.workSession!);
  assert.ok(session.asyncCoordinator && session.checkpointSeq);
  assert.equal((await (await Context.open(store, session.id)).messages()).some(m => m.name === "read"), true);
});

test("late host messages cannot move the checkpoint; only working notes carry over", async t => {
  const { store, run, calls, employee } = await fixture(t);
  const first = await run("检查项目状态");
  const id = first.workSession!;
  const snapshot = (await store.messages(id)).at(-1)!;
  assert.equal(first.deliveredThroughSeq, snapshot.seq);
  assert(snapshot.text?.startsWith(first.summary));
  const late = await store.append(id, { role: "user", backgroundReceipt: true, text: "late-receipt" });
  await store.save(TASK_BRIEF_KIND, id, {
    parentSession: id, taskId: first.id, updatedAt: first.finishedAt,
    phases: [{ status: "completed", seq: 3 }], coverage: { items: [{ status: "verified" }] },
    notes: [{ key: "choice", content: "工作笔记", updatedAt: first.finishedAt },
      { key: "late", content: "迟到笔记", updatedAt: first.finishedAt! + 1 }],
  });
  const next = await run("在此基础上整理说明", first.id);
  const session = await store.session(next.workSession!);
  const prompt = calls.find(c => c.id === session.id)!.rows;
  assert.ok(prompt.some(m => m.text === snapshot.text));
  assert.ok(!prompt.some(m => m.text === late.text));
  assert.equal((await store.messages(session.id))[0].seq, snapshot.seq! + 1);
  const brief = await loadTaskBrief(store, session.id);
  assert.deepEqual(brief.notes.map(n => n.key), ["choice"]);
  assert.deepEqual(brief.phases, []);
  assert.equal(brief.coverage, undefined);
  const parent = (await employee.findTask(first.id))!;
  assert.ok(await checkpointFor(store, session, next, parent));
  for (const change of [{ ownerId: "other" }, { employeeId: "other" }, { clientId: "remote" },
    { model: "p/other" }, { taskGroupId: "group" }, { cwd: "/other" }, { asyncCoordinator: false }]) {
    assert.equal(await checkpointFor(store, { ...session, ...change }, next, parent), undefined);
  }
  assert.equal(await checkpointFor(store, session, next, { ...parent, deliveredThroughSeq: undefined }), undefined);
  await store.append(id, { role: "tool", name: "read", text: "after-restart" });
  const restored = await Context.open(store, session.id);
  assert.ok(!(await restored.messages()).some(m => m.text === "after-restart" || m.text === late.text));
});

test("a positive audit naming the previous delivery's real receipt cannot pass as a fresh check", async t => {
  const { store, run } = await fixture(t);
  const root = await run("读取项目");
  const child = await run("整理已有说明", root.id);
  const read = (await store.messages(root.workSession!)).find(m => m.name === "read")!;
  const session = await store.session(child.workSession!);
  const gate = new HostDeliveryGate(store, session, new AbortController().signal, new Redactor());
  const result = await gate.check({ ...child, text: "重新读取并验证", status: "running" },
    await (await Context.open(store, session.id)).messages(), { evidence: "main#" + read.seq, summary: "成功", body: "", files: [], waived: [] });
  assert("missing" in result);
  assert(result.missing.some(s=>s.includes("回执")));
});

test("DM follows a unique conversation, respects explicit references and preserves branches", async t => {
  const { engine, employee, run, toggle } = await fixture(t);
  const chat = await employee.chat("owner");
  const first = await run("整理说明");
  const second = await run("翻译成英文", first.id);
  const root = (await employee.findTask(first.id))!;
  const line = [root, second];
  assert.equal(conversationTip(root, line).id, second.id);
  assert.deepEqual(conversationIndex(line).map(t => t.id), [second.id]);
  assert.equal(conversationIndex([{ ...root, deliveryQuality: "partial" }, second]).length, 2);
  assert.ok(conversationGroups(groupTasksByChain(line, line)).has(root.chainId));
  const fork = { ...second, id: "parallel" };
  const split = [...line, fork];
  assert.equal(conversationTip(root, split).id, root.id);
  assert.deepEqual(conversationIndex(split), split);
  assert.ok(!conversationGroups(groupTasksByChain(split, split)).size);
  let last = "";
  engine.providers.chat = async (_model, _system, rows) => {
    last = rows.map(r => r.text || "").join("\n");
    return { role: "assistant", text: "解释完成。" };
  };
  const ask = async (fields: Partial<Message>) => {
    await engine.run(chat.id, { role: "user", text: "再讲讲", actorId: "owner", ...fields });
    return last;
  };
  assert.match(await ask({}), new RegExp("连续对话\\] 上次工作 " + second.id));
  assert.match((await ask({ topicTaskId: first.id })).split("[本次话题关联任务] ").at(-1)!.slice(0, 100), new RegExp(second.id));
  const independent = (await ask({ newTask: true })).split("[本轮指令：/new 新任务]").length;
  assert.ok(independent > 1);
  assert.match((await ask({ taskRefs: [{ id: first.id, title: first.text }] })).split("[本次 # 显式引用任务] ").at(-1)!.slice(0, 100), new RegExp(first.id));
  await toggle(false);
  assert.match((await ask({ topicTaskId: first.id })).split("[本次话题关联任务] ").at(-1)!.slice(0, 100), new RegExp(second.id));
});

test("follow-ups leave old deliveries immutable and keep mixed task chains accessible", async t => {
  const { employee, store, run, toggle, queue, calls, audits } = await fixture(t);
  await employee.updateProfile(p => { p.useNewScheduler = false; });
  const id = await queue("核对旧版项目");
  const archived = await store.newSession({taskId:id, employeeId:employee.employeeId, ownerId:"owner",scene:"lightweight",model:"p/main"});
  await store.append(archived.id,{role:"user",text:"核对旧版项目"});
  await employee.updateTask(id,t=>{Object.assign(t,{status:"done",workSession:archived.id,finishedAt:Date.now(),summary:"已核对"});});
  const old = (await employee.findTask(id))!;
  const before = await store.messages(old.workSession!);
  const first = await run("补充迁移建议", old.id);
  const second = await run("继续修改建议", first.id);
  const legacy = (await employee.findTask(old.id))!;
  assert.equal(legacy.continuousDelivery, undefined);
  assert.equal(legacy.deliveredThroughSeq, undefined);
  assert.equal((await store.session(legacy.workSession!)).asyncCoordinator, undefined);
  assert.deepEqual(await store.messages(old.workSession!), before);
  assert.equal(first.continuousDelivery, true);
  assert.equal((await store.session(first.workSession!)).checkpointSeq, undefined);
  assert.equal((await store.session(second.workSession!)).checkpointSeq, first.deliveredThroughSeq);
  assert.equal(await conversationArtifacts(store, employee.employeeId, legacy.id), undefined);
  const stages = (await conversationArtifacts(store, employee.employeeId, second.id))!;
  assert.deepEqual(stages.stages.map(s => s.id), [first.id, second.id]);
  assert.ok(stages.incomplete);
  const tasks = [legacy, first, second];
  assert.equal(conversationTip(legacy, tasks).id, legacy.id);
  assert.equal(conversationHint([{ role: "assistant", seq: 1, topicTaskId: legacy.id }], tasks,
    { role: "user", seq: 2, text: "继续" }), "");
  assert.equal(conversationGroups(groupTasksByChain(tasks, tasks)).size, 0);
  await toggle(false);
  const next = await run("关闭后继续检查", second.id);
  const session = await store.session(next.workSession!);
  assert.ok(next.continuousDelivery && session.asyncCoordinator && session.checkpointSeq);
  assert.equal(conversationTip(second, [...tasks, next]).id, next.id);
  assert.equal(audits.length, 0);
  const request = (id: string) => calls.find(c => c.id === id)!;
  assert.equal(request(next.workSession!).defs, request(first.workSession!).defs);
  assert.equal(request(next.workSession!).system, request(first.workSession!).system);
});

test("operator owners can run continuous deliveries with checkpoints", async t => {
  const { store, run, calls } = await fixture(t, true);
  await store.run("UPDATE web_users SET role='operator' WHERE id=?", "owner");
  const first = await run("检查项目版本");
  const second = await run("继续补充说明", first.id);
  assert.equal(first.continuousDelivery, true);
  assert.equal(second.continuousDelivery, true);
  assert.equal((await store.session(second.workSession!)).checkpointSeq, first.deliveredThroughSeq);
  const request = (id: string) => calls.find(c => c.id === id)!;
  assert.equal(request(second.workSession!).key, request(first.workSession!).key);
  assert.match(request(second.workSession!).rows.at(-1)!.text!, /继续对话/);
});

test("DM focus follows the user's conversation, not an asynchronously arriving delivery", async t => {
  const { engine, employee, store, run } = await fixture(t);
  const a=await run("优化移动端UI"), b=await run("核实另一项费用"), dm=await employee.chat("owner");
  const card=(task:typeof a)=>({id:task.id,title:task.text,status:task.status});
  const ask=async (text:string, fields:Partial<Message>={})=>{
    let prompt="";
    engine.providers.chat=async(_m,_s,rows)=>{prompt=rows.filter(r=>r.runtime==="dynamic").at(-1)?.text || rows.at(-1)?.text || ""; if(!prompt.includes("[本"))prompt=rows.map(r=>r.text||"").join("\n"); return {role:"assistant",text:"收到。"};};
    await engine.run(dm.id,{role:"user",actorId:"owner",text,...fields}); return prompt;
  };
  const selected=await store.append(dm.id,{role:"user",actorId:"owner",text:"接下来讨论这项UI",topicTaskId:a.id});
  await store.append(dm.id,{role:"assistant",text:"可以",topicTaskId:a.id,replyToSeq:selected.seq});
  const unsolicited=await store.append(dm.id,{role:"assistant",text:"费用报告完成",delivery:true,topicTaskId:b.id,tasks:[card(b)]});
  let p=await ask("继续刚才的UI"); assert.match(p,new RegExp("连续对话\\] 上次工作 "+a.id)); assert(!p.includes("连续对话] 上次工作 "+b.id));
  const q={seq:unsolicited.seq!,role:"assistant" as const,text:"费用报告完成",taskId:b.id};
  p=await ask("解释引用的费用",{topicTaskId:a.id,quote:q}); assert.match(p,new RegExp("本次引用关联任务\\] [^\n]*"+b.id));
  p=await ask("解释显式选择的费用",{topicTaskId:a.id,taskRefs:[{id:b.id,title:b.text}]}); assert.match(p,new RegExp("本次 # 显式引用任务\\] [^\n]*"+b.id));
  p=await ask("继续执行",{topicTaskId:b.id,quote:q,taskRefs:[{id:a.id,title:a.text}]}); assert.match(p,/引用目标不唯一/);
  p=await ask("独立比较价格",{newTask:true,quote:q}); assert.match(p,/本轮指令：\/new 新任务/);
});

test("private checkpoint boundaries use participant and dialog, not only BOT execution owner", async t=>{
  const {run,store,employee}=await fixture(t), first=await run("整理说明"), child=await run("补充说明",first.id);
  const parent=(await employee.findTask(first.id))!;
  const target=await store.session(child.workSession!);
  assert.ok(await checkpointFor(store,target,child,parent));
  assert.equal(await checkpointFor(store,target,{...child,creatorId:"member"},parent),undefined);
  assert.equal(await checkpointFor(store,target,{...child,chatSource:{session:"different-dm",seq:2}},{...parent,chatSource:{session:"owner-dm",seq:1}}),undefined);
});

test("resource reuse is a hint, even with a casual continuation word; explicit independent and stale reference win",()=>{
  const prior={id:"A",text:"检查 https://site.test 的首页",continuousDelivery:true} as import("../server/core/employee").Task;
  assert.equal(resourceContinuation("继续刚才的任务 https://site.test",prior),true);
  assert.equal(resourceContinuation("继续刚才的任务 https://site.test，这次改查价格",prior),false);
  assert.equal(ambiguousRequest({role:"user",text:"再看下之前的首页 https://site.test ，这次核实套餐价格"}),true);
  assert.equal(dmDestination({role:"user",topicTaskId:"A",taskRefUnavailable:true}).conflict,true);
  assert.equal(dmDestination({role:"user",newTask:true,quote:{seq:1,role:"assistant",text:"A",taskId:"A"}}).independent,true);
});

test("shared history inspection is current published text, without raw records, and rechecks access changes",async t=>{
  const {store,engine,employee,run}=await fixture(t);
  const first=await run("整理公开说明"),owner={id:"owner",role:"admin"},member={id:"member",role:"operator"};
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)",member.id,member.id,"unused",member.role,0,1,0);
  await changeShare(employee,owner,{userId:member.id,access:"use"});
  const session=await botDialog(employee,member);
  await store.append(session.id,{role:"user",actorId:member.id,text:"解释该交付"});
  const cfg=await engine.config(session), model=resolveModel(cfg,"p/main");
  const tools=await Tools.create(engine,session,cfg,new AbortController().signal,()=>{});t.after(()=>tools.close());
  const inspect=()=>tools.execute({id:"authorized-history",name:"employee_task_inspect",arguments:{taskId:first.id,section:"transcript"}},model);
  const view=await inspect();
  assert.equal(view.historicalRead,true);
  assert.equal(view.value.published.version,first.deliveryVersions?.at(-1)?.id);
  assert.match(view.value.published.text,/说明|结果/);
  assert.deepEqual(Object.keys(view.value).sort(),["id","published","status"]);
  await store.run("UPDATE web_users SET role='viewer' WHERE id=?",member.id);
  await assert.rejects(inspect,/共享权限/);
  await store.run("UPDATE web_users SET role='operator' WHERE id=?",member.id);
  await changeShare(employee,owner,{userId:member.id,access:"revoked"});
  await assert.rejects(inspect,/共享权限/);
});


test("explicit DM task selection constrains create and all management writes, not unrelated reads", async t=>{
  const {store,engine,employee,queue}=await fixture(t);
  const a=(await employee.findTask(await queue("目录刷新")))!, b=(await employee.findTask(await queue("其他界面事项")))!;
  const dm=await employee.chat("owner");
  const ref=(task:typeof a)=>({id:task.id,title:task.text});
  const first={role:"user" as const,actorId:"owner",text:"继续这个任务，追加设置",taskRefs:[ref(a)]};
  await store.append(dm.id,first);
  const cfg=await engine.config(dm),model=resolveModel(cfg,"p/main");
  const tools=await Tools.create(engine,dm,cfg,new AbortController().signal,()=>{}); t.after(()=>tools.close());
  const create=(id:string,parentTaskId?:string)=>tools.execute({id,name:"employee_task_create",arguments:{instructions:"追加设置",...(parentTaskId&&{parentTaskId,relation:"follow_up"})}},model);
  const before=await employee.state({runs:false});
  await assert.rejects(create("wrong-existing",b.id),/已明确引用任务/);
  await assert.rejects(create("lost-parent"),/已明确引用任务/);
  for (const request of [{command:"update",title:"错改其他任务"},{command:"set_instructions",instructions:"错误新内容"},
    {command:"set_profile",profile:"coding"},{command:"reschedule",delayMinutes:30},{command:"resume",supplement:"错误的补充"},
    {command:"answer",answer:"错误回答"},{command:"stop"},{command:"cancel"}]) {
    await assert.rejects(tools.execute({id:"wrong-"+request.command,name:"employee_task_manage",arguments:{taskId:b.id,request}},model),/已明确引用任务/);
  }
  assert.deepEqual((await employee.state({runs:false})).tasks,before.tasks,"wrong model targets neither create nor mutate either existing task");
  const read=await tools.execute({id:"read-other",name:"employee_status",arguments:{taskId:b.id}},model);
  assert.equal(read.value.task.id,b.id,"other authorized status reads remain available");
  const added=await create("correct-parent",a.id);
  assert.equal((await employee.findTask(added.value.id))?.parentId,a.id);
  const rename=await tools.execute({id:"correct-write",name:"employee_task_manage",arguments:{taskId:a.id,request:{command:"update",title:"正确目标"}}},model);
  assert.ok(!rename.error);
  assert.equal((await employee.findTask(a.id))?.title,"正确目标");
  assert.equal((await employee.findTask(b.id))?.text,b.text);
});

test("explicit quoted task writes reject mismatches; material references and explicit independent or multiple jobs retain their meaning",async t=>{
  const {store,engine,employee,queue}=await fixture(t);
  const a=(await employee.findTask(await queue("历史交付 A")))!,b=(await employee.findTask(await queue("事项 B")))!,dm=await employee.chat("owner");
  const row=await store.append(dm.id,{role:"assistant",text:"A 的材料",delivery:true,tasks:[{id:a.id,title:a.text,status:a.status}]});
  const quote=await store.quote(dm.id,row.seq!);
  assert.equal(quote.taskId,a.id);
  const cfg=await engine.config(dm),model=resolveModel(cfg,"p/main");
  const tools=await Tools.create(engine,dm,cfg,new AbortController().signal,()=>{});t.after(()=>tools.close());
  const input=(text:string,fields:Partial<Message>={})=>store.append(dm.id,{role:"user",actorId:"owner",text,...fields});
  const create=(id:string,instructions:string,parentTaskId?:string)=>tools.execute({id,name:"employee_task_create",arguments:{instructions,...(parentTaskId&&{parentTaskId,relation:"follow_up"})}},model);
  const ref=(task:typeof a)=>({id:task.id,title:task.text});
  await input("继续这个任务",{quote,topicTaskId:b.id});
  await assert.rejects(create("quote-wrong","续做",b.id),/已明确引用任务/);
  await assert.rejects(create("quote-absent","续做"),/已明确引用任务/);
  assert.equal((await employee.findTask((await create("quote-right","续做",a.id)).value.id))?.parentId,a.id);
  await input("把这份材料用于编写一个邮件模板",{quote});
  assert.equal((await employee.findTask((await create("material-only","邮件模板")).value.id))?.parentId,undefined);
  await input("作为新任务，另外编写说明",{newTask:true,quote});
  await assert.rejects(create("new-wrong","独立说明",a.id),/不要传 parentTaskId/);
  const fresh=await create("fresh-first","独立说明"), replay=await create("fresh-retry","独立说明");
  assert.equal(fresh.value.id,replay.value.id);
  assert.equal((await employee.findTask(fresh.value.id))?.parentId,undefined);
  await input("A 与 B 分别补充已有任务",{taskRefs:[ref(a),ref(b)]});
  assert.equal((await employee.findTask((await create("multi-a","补充 A",a.id)).value.id))?.parentId,a.id);
  assert.equal((await employee.findTask((await create("multi-b","补充 B",b.id)).value.id))?.parentId,b.id);
  await input("继续任务",{quote,taskRefs:[ref(b)]});
  const n=(await employee.state({runs:false})).tasks.length;
  await assert.rejects(create("conflicting","继续任务",b.id),/旧任务目标不存在、冲突/);
  assert.equal((await employee.state({runs:false})).tasks.length,n);
  await input("继续之前已删除的任务",{taskRefs:[{id:"nonexistent",title:"已经删除"}],topicTaskId:b.id});
  await assert.rejects(create("stale","继续任务",b.id),/旧任务目标不存在、冲突/);
  assert.equal((await employee.state({runs:false})).tasks.length,n);
});

test("actual Engine receives no successful mutation for a model-proposed wrong existing target",async t=>{
  const {store,engine,employee,queue}=await fixture(t);
  const a=(await employee.findTask(await queue("目录刷新")))!,b=(await employee.findTask(await queue("其他界面事项")))!;
  const dm=await employee.chat("owner");
  let rounds=0;
  engine.providers.chat=async()=>++rounds===1?{role:"assistant",calls:[{id:"wrong-target-engine",name:"employee_task_create",arguments:{instructions:"追加设置",parentTaskId:b.id,relation:"follow_up"}}]}:{role:"assistant",text:"未派错任务。"};
  await engine.run(dm.id,{role:"user",actorId:"owner",text:"继续这个任务，追加设置",taskRefs:[{id:a.id,title:a.text}]});
  const receipt=(await store.messages(dm.id)).find(m=>m.role==="tool"&&m.callId==="wrong-target-engine");
  assert.ok(receipt?.error); assert.match(receipt.text||"",/已明确引用任务/);
  assert.equal((await employee.state({runs:false})).tasks.length,2);
  assert.equal(rounds,2,"existing model tool correction path; no extra classifier");
});


async function topicTurn(engine:Engine,store:Store,sessionId:string,text:string,fields:Partial<Message>,call:ReturnType<typeof employeeCall>) {
  let rounds=0,seen="";
  const callId="topic-write-"+Math.random().toString(36).slice(2);
  engine.providers.chat=async(_m,_s,rows)=>{
    if(++rounds===1){seen=rows.map(r=>r.text||"").join("\n");return {role:"assistant",calls:[{id:callId,...call}]};}
    return {role:"assistant",text:"已按工具回执处理。"};
  };
  await engine.run(sessionId,{role:"user",actorId:"owner",text,...fields});
  assert.equal(rounds,2,"use existing model and tool receipt path, no classifier or alternate model");
  return {seen,receipt:(await store.messages(sessionId)).find(m=>m.role==="tool"&&m.callId===callId)};
}

test("current human task topic with explicit continuation rejects unrelated writes but allows the selected frame and its lawful unique tip",async t=>{
  const {engine,store,employee,run,queue}=await fixture(t);
  const a=await run("模型目录刷新"),tip=await run("已更新的目录",a.id),b=(await employee.findTask(await queue("另一项 UI 工作")))!,dm=await employee.chat("owner");
  const fields={topicTaskId:a.id},text="继续这个任务，追加设置";
  const add=(parentTaskId?:string)=>employeeCall({action:"add",kind:"todo",text:"追加设置",...(parentTaskId&&{parentTaskId,relation:"follow_up"})});
  const wrong=await topicTurn(engine,store,dm.id,text,fields,add(b.id));
  assert.match(wrong.seen,new RegExp("本次话题关联任务\\] [^\n]*"+tip.id));
  assert.ok(wrong.receipt?.error,"wrong existing topic target must be rejected by the actual tool");
  assert(!((await employee.state({runs:false})).tasks.some(x=>x.parentId===b.id)));
  const noParent=await topicTurn(engine,store,dm.id,text,fields,add());
  assert.ok(noParent.receipt?.error,"an explicit continuation must not become an unbound independent task");
  const right=await topicTurn(engine,store,dm.id,text,fields,add(tip.id));
  assert.ok(right.receipt&&!right.receipt.error,right.receipt?.text);
  assert((await employee.state({runs:false})).tasks.some(x=>x.parentId===tip.id&&x.text==="追加设置"));
  const selected=await topicTurn(engine,store,dm.id,text,fields,add(a.id));
  assert.ok(selected.receipt&&!selected.receipt.error,selected.receipt?.text);
  // A sticky panel alone is never a global lock for reading another status or starting unrelated work.
  const other=await topicTurn(engine,store,dm.id,"查一下另一项的状态",fields,employeeCall({action:"list",id:b.id}));
  assert.ok(other.receipt&&!other.receipt.error,other.receipt?.text);
  const independent=await topicTurn(engine,store,dm.id,"调查全新的站点价格",fields,employeeCall({action:"add",kind:"todo",text:"调查全新的站点价格"}));
  assert.ok(independent.receipt&&!independent.receipt.error,independent.receipt?.text);
  const separate=(await employee.state({runs:false})).tasks.find(x=>x.text==="调查全新的站点价格");
  assert.ok(separate);assert.equal(separate.parentId,undefined);
  const newTask=await topicTurn(engine,store,dm.id,"用独立新任务检查套餐",{...fields,newTask:true},employeeCall({action:"add",kind:"todo",text:"用独立新任务检查套餐"}));
  assert.ok(newTask.receipt&&!newTask.receipt.error,newTask.receipt?.text);
});

test("automatic topic tip never traverses another participant's dialog while an explicit higher-priority reference remains usable",async t=>{
  const {engine,store,employee,run}=await fixture(t);
  const a=await run("本人的工作"),foreign=await run("另一个参与者的后续工作",a.id),dm=await employee.chat("owner");
  await employee.updateTask(foreign.id,task=>{task.creatorId="another-participant";task.chatSource={session:"another-dialog",seq:1};});
  const create=employeeCall({action:"add",kind:"todo",text:"补充工作",parentTaskId:foreign.id,relation:"follow_up"});
  const guessed=await topicTurn(engine,store,dm.id,"继续这个任务，补充工作",{topicTaskId:a.id},create);
  assert.match(guessed.seen,new RegExp("本次话题关联任务\\] [^\n]*"+a.id));
  assert.ok(guessed.receipt?.error);
  assert(!(await employee.state({runs:false})).tasks.some(x=>x.parentId===foreign.id));
  const explicit=await topicTurn(engine,store,dm.id,"按所引用的交付补充",{topicTaskId:a.id,taskRefs:[{id:foreign.id,title:foreign.text}]},create);
  assert.ok(explicit.receipt&&!explicit.receipt.error,explicit.receipt?.text);
  assert((await employee.state({runs:false})).tasks.some(x=>x.parentId===foreign.id));
});

test("the current user's unambiguous natural follow-up stays in the prior DM matter, not just its task chain",async t=>{
  const {engine,store,employee}=await fixture(t),dm=await employee.chat("owner");
  const first=await topicTurn(engine,store,dm.id,"调查 Vega 文档里可改进的内容",{},
    employeeCall({action:"add",kind:"todo",text:"调查 Vega 文档"}));
  assert.ok(first.receipt&&!first.receipt.error,first.receipt?.text);
  const [a]=(await employee.state({runs:false})).tasks;assert.ok(a?.matterId);
  await employee.updateTask(a.id,x=>{x.status="done";x.finishedAt=Date.now();});
  const second=await topicTurn(engine,store,dm.id,"继续刚才的任务，按清单改进文档",{},
    employeeCall({action:"add",kind:"todo",text:"改进文档第一批",parentTaskId:a.id,relation:"follow_up"}));
  assert.ok(second.receipt&&!second.receipt.error,second.receipt?.text);
  const child=(await employee.state({runs:false})).tasks.find(x=>x.parentId===a.id);
  assert.equal(child?.matterId,a.matterId);
});

test("multiple explicit references bound writes to the selected tasks, including when a third task is otherwise writable",async t=>{
  const {engine,store,employee,queue}=await fixture(t);
  const a=(await employee.findTask(await queue("任务 A")))!,b=(await employee.findTask(await queue("任务 B")))!,c=(await employee.findTask(await queue("未引用的可编辑任务 C")))!,dm=await employee.chat("owner");
  const fields={taskRefs:[{id:a.id,title:a.text},{id:b.id,title:b.text}]};
  const wrong=await topicTurn(engine,store,dm.id,"只给所引用的两项任务补充标题",fields,
    {name:"employee_task_manage",arguments:{taskId:c.id,request:{command:"update",title:"错误跨出指定范围"}}});
  assert.ok(wrong.receipt?.error);assert.notEqual((await employee.findTask(c.id))?.title,"错误跨出指定范围");
  const cfg=await engine.config(dm),model=resolveModel(cfg,"p/main"),tools=await Tools.create(engine,dm,cfg,new AbortController().signal,()=>{});t.after(()=>tools.close());
  await assert.rejects(tools.execute({id:"wrong-three",name:"employee_task_create",arguments:{instructions:"错误父任务",parentTaskId:c.id,relation:"follow_up"}},model),/仅引用了指定的多项任务/);
  const correctA=await tools.execute({id:"correct-a",name:"employee_task_manage",arguments:{taskId:a.id,request:{command:"update",title:"已更新 A"}}},model);
  assert.ok(!correctA.error);assert.equal((await employee.findTask(a.id))?.title,"已更新 A");
  const correctB=await tools.execute({id:"correct-b",name:"employee_task_create",arguments:{instructions:"补充 B",parentTaskId:b.id,relation:"follow_up"}},model);
  assert.equal((await employee.findTask(correctB.value.id))?.parentId,b.id);
});


for(const boundary of ["same-dialog","other-dialog","other-creator"] as const){
  test("explicit natural continuation with same resource binds only actual human focus and lawful dialog tip: "+boundary,async t=>{
    const {store,engine,employee,run}=await fixture(t),url="https://example.invalid/catalog";
    const a=await run("核对本月目录 "+url),b=await run("核对同事项的目录补充",a.id),dm=await employee.chat("owner");
    const prior=await store.append(dm.id,{role:"user",actorId:"owner",text:"核对目录",taskRefs:[{id:a.id,title:a.text}]});
    await employee.updateTask(a.id,task=>{task.creatorId="owner";task.chatSource={session:dm.id,seq:prior.seq!};});
    const chosen=boundary==="other-dialog"?await store.newSession({employeeId:employee.employeeId,ownerId:"owner",title:"同人的另一个真实会话"}):dm;
    const receipt=await store.append(chosen.id,{role:"assistant",backgroundReceipt:true,text:"目录后续交付"});
    await employee.updateTask(b.id,task=>{task.creatorId=boundary==="other-creator"?"another-participant":"owner";task.chatSource={session:chosen.id,seq:receipt.seq!};});
    const action=employeeCall({action:"add",kind:"todo",text:"下一轮复查目录",parentTaskId:b.id,relation:"follow_up"});
    const result=await topicTurn(engine,store,dm.id,"继续刚才的任务，核对同一目录 "+url,{},action);
    assert.ok(result.receipt);
    const children=(await employee.state({runs:false})).tasks.filter(x=>x.parentId===b.id);
    if(boundary==="same-dialog"){
      assert(!result.receipt.error,result.receipt.text);assert.equal(children.length,1);
    }else{
      assert.ok(result.receipt.error,"another dialog/creator cannot receive this actual current user task");assert.equal(children.length,0);
      assert.equal((await employee.state({runs:false})).tasks.length,2,"rejected continuation must not silently dispatch independent work");
      // Restore the actual human selection; a later no-resource affirmative
      // continuation must be protected too, without creating extra classifiers.
      await store.append(dm.id,{role:"user",actorId:"owner",text:"我们继续谈目录",taskRefs:[{id:a.id,title:a.text}]});
      const unsolicited=await store.append(dm.id,{role:"assistant",delivery:true,text:"另一会话的交付",tasks:[{id:b.id,title:b.text,status:b.status}]});
      const other=await topicTurn(engine,store,dm.id,"继续刚才的任务，添加设置",{},action);
      assert.ok(other.receipt?.error);assert(!other.seen.includes("连续对话] 上次工作 "+b.id));
      assert(!(await employee.state({runs:false})).tasks.some(x=>x.parentId===b.id));
      assert(unsolicited.seq);
    }
  });
}


test("shared model status omits owner-only drafts, preserves exact published delivery and leaves owner's authorized raw status unchanged",async t=>{
  const {store,engine,employee,run,queue}=await fixture(t);
  const done=await run("整理可发布的说明"),draftId=await queue("待处理的说明");
  const owner={id:"owner",role:"admin"},member={id:"status-member",role:"operator"};
  const privateText="SYNTHETIC_OWNER_ONLY_DRAFT_TEXT",privateVersion="owner-only-status-fixture";
  await employee.updateTask(draftId,task=>{
    task.status="waiting";task.unverifiedDraftVersion=privateVersion;
    task.deliveryVersions=[{id:privateVersion,number:1,at:1,chars:privateText.length,status:"draft",ownerOnly:owner.id} as any];
    task.partialReport={kind:"draft",unverifiedVersion:privateVersion,text:privateText};
    task.reviewHold={session:"private-fixture-session",revision:0,refs:[]};
  });
  const target=(await employee.findTask(draftId))!;
  assert(!JSON.stringify(sharedTask(target,true)).includes(privateText));
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)",member.id,member.id,"unused",member.role,0,1,0);
  await changeShare(employee,owner,{userId:member.id,access:"use"});
  const ownerDm=await employee.chat(owner.id),memberDm=await botDialog(employee,member);
  const make=async (dm:typeof ownerDm,actor:string)=>{
    await store.append(dm.id,{role:"user",actorId:actor,text:"查看状态"});
    const cfg=await engine.config(dm),model=resolveModel(cfg,"p/main"),tools=await Tools.create(engine,dm,cfg,new AbortController().signal,()=>{});t.after(()=>tools.close());
    return (args:Record<string,unknown>)=>tools.execute({id:"status-"+actor,name:"employee_status",arguments:args},model);
  };
  const ownerStatus=await make(ownerDm,owner.id),memberStatus=await make(memberDm,member.id);
  const original=await ownerStatus({taskId:draftId});
  assert.equal(original.value.task.partialReport.text,privateText);
  assert.equal(original.value.task.deliveryVersions.at(-1).ownerOnly,owner.id);
  const safe=await memberStatus({taskId:draftId});
  assert.equal(safe.value.task.id,draftId);assert.equal(safe.value.task.status,"waiting");
  assert.equal(safe.value.task.published,undefined);
  for(const key of [privateText,privateVersion,"private-fixture-session","partialReport","reviewHold","workSession","execution"])
    assert(!JSON.stringify(safe.value).includes(key),`shared status must not contain ${key}`);
  assert.equal(safe.historicalRead,true);
  const published=await memberStatus({taskId:done.id});
  assert.equal(published.value.task.published.version,done.deliveryVersions?.at(-1)?.id);
  assert.match(published.value.task.published.text,/说明|结果/);
  // General lists must not relay a private, live draft summary, raw run history or personal memories.
  await employee.updateTask(draftId,task=>{task.summary=privateText;});
  const overview=await memberStatus({});
  assert(overview.value.tasks.some((x:any)=>x.id===draftId&&x.status==="waiting"));
  assert(!JSON.stringify(overview.value).includes(privateText));
  assert.equal(overview.value.recentRuns,undefined);assert.equal(overview.value.memories,undefined);
  // A private shared-created execution can query permitted status, not another creator's raw draft.
  const ownId=await queue("成员自己的执行"),request=await store.append(memberDm.id,{role:"user",actorId:member.id,text:"执行自己的工作"});
  await employee.updateTask(ownId,task=>{task.creatorId=member.id;task.chatSource={session:memberDm.id,seq:request.seq!};});
  const exec=await store.newSession({employeeId:employee.employeeId,taskId:ownId,ownerId:owner.id,scene:"lightweight",model:"p/main"});
  const cfg=await engine.config(exec),model=resolveModel(cfg,"p/main"),tools=await Tools.create(engine,exec,cfg,new AbortController().signal,()=>{});t.after(()=>tools.close());
  const cross=await tools.execute({id:"cross-status",name:"employee_status",arguments:{taskId:draftId}},model);
  assert.equal(cross.value.task.id,draftId);assert(!JSON.stringify(cross.value).includes(privateText));
});

test("shared status and task writes recheck current role, disabled and revoked grant at invocation",async t=>{
  const {store,engine,employee,queue}=await fixture(t),id=await queue("合法共享任务");
  const owner={id:"owner",role:"admin"},member={id:"demotion-member",role:"operator"};
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)",member.id,member.id,"unused",member.role,0,1,0);
  await changeShare(employee,owner,{userId:member.id,access:"use"});
  const dm=await botDialog(employee,member);
  const input=await store.append(dm.id,{role:"user",actorId:member.id,text:"继续这个任务",taskRefs:[{id,title:"合法共享任务"}]});
  const cfg=await engine.config(dm),model=resolveModel(cfg,"p/main"),tools=await Tools.create(engine,dm,cfg,new AbortController().signal,()=>{});t.after(()=>tools.close());
  const status=()=>tools.execute({id:"shared-status",name:"employee_status",arguments:{taskId:id}},model);
  const write=()=>tools.execute({id:"shared-write",name:"employee_task_create",arguments:{instructions:"合法共享续做",parentTaskId:id,relation:"follow_up"}},model);
  assert.equal((await status()).value.task.id,id);
  const allowed=await write();assert.equal((await employee.findTask(allowed.value.id))?.parentId,id);
  const n=(await employee.state({runs:false})).tasks.length;
  await store.run("UPDATE web_users SET role='viewer' WHERE id=?",member.id);
  await assert.rejects(write,/共享权限已变更/);await assert.rejects(status,/共享权限已变更/);
  // The host correction path can write without a model tool call. It must also
  // reject a participant whose permission changed before processing the correction.
  await assert.rejects(correctAssignment(employee,dm,{role:"user",actorId:member.id,newTask:true,
    independentRequestSeq:input.seq,seq:input.seq!+1,text:"新任务"}),/共享权限已变更/);
  await store.run("UPDATE web_users SET role='operator',disabled=1 WHERE id=?",member.id);
  await assert.rejects(status,/共享权限已变更/);await assert.rejects(write,/共享权限已变更/);
  await store.run("UPDATE web_users SET disabled=0 WHERE id=?",member.id);
  assert.equal((await status()).value.task.id,id);
  await changeShare(employee,owner,{userId:member.id,access:"revoked"});
  await assert.rejects(status,/共享权限已变更/);await assert.rejects(write,/共享权限已变更/);
  assert.equal((await employee.state({runs:false})).tasks.length,n);
});

test("shared scheduled status keeps run counters and IDs without raw draft summaries or checkpoints",async t=>{
  const {store,engine,employee,queue}=await fixture(t);
  const owner={id:"owner",role:"admin"},member={id:"schedule-status-member",role:"operator"};
  const templateId=await queue("每小时巡检"),runId=await queue("巡检的一次执行"),marker="SYNTHETIC_PRIVATE_RUN_SUMMARY";
  await employee.updateTask(templateId,task=>{
    task.schedule={dueAt:Date.now()+3600000,repeat:{kind:"interval",everyMinutes:60},request:"每小时巡检"};
    task.scheduleStats={totalRuns:1,deliveredRuns:0,silentRuns:0,failedRuns:0,latestRunId:runId,latestRunSeq:1,latestRunStatus:"waiting",latestRunSummary:marker,latestRunPendingCheckpoint:marker};
  });
  await employee.updateTask(runId,task=>{task.scheduleTemplateId=templateId;task.runSeq=1;task.status="waiting";task.summary=marker;task.error=marker;});
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)",member.id,member.id,"unused",member.role,0,1,0);
  await changeShare(employee,owner,{userId:member.id,access:"use"});
  const dm=await botDialog(employee,member);
  await store.append(dm.id,{role:"user",actorId:member.id,text:"查看巡检状态"});
  const cfg=await engine.config(dm),model=resolveModel(cfg,"p/main"),tools=await Tools.create(engine,dm,cfg,new AbortController().signal,()=>{});t.after(()=>tools.close());
  const out=await tools.execute({id:"shared-schedule-status",name:"employee_status",arguments:{templateId}},model);
  assert.equal(out.value.template.id,templateId);assert.equal(out.value.stats.totalRuns,1);
  assert(out.value.runs.some((r:any)=>r.id===runId));assert(!JSON.stringify(out.value).includes(marker));assert.equal(out.historicalRead,true);
});

test("owner execution status overview applies the exact same per-row dialog boundary as detail, while direct owner DM and same-dialog execution stay readable",async t=>{
  const {store,engine,employee,run,queue,drain}=await fixture(t);
  const a=await run("公开的另一对话交付"),c=await run("同一实际执行对话的公开交付"),dm=await employee.chat("owner");
  const other=await store.newSession({employeeId:employee.employeeId,ownerId:"owner",title:"本人第二个真实DM"});
  const aInput=await store.append(dm.id,{role:"user",actorId:"owner",text:a.text});
  const cInput=await store.append(other.id,{role:"user",actorId:"owner",text:c.text});
  await employee.updateTask(a.id,x=>{x.creatorId="owner";x.chatSource={session:dm.id,seq:aInput.seq!};});
  await employee.updateTask(c.id,x=>{x.creatorId="owner";x.chatSource={session:other.id,seq:cInput.seq!};});
  // The direct authorized owner DM must not lose normal task summaries.
  const cfg=await engine.config(dm),model=resolveModel(cfg,"p/main"),chat=await Tools.create(engine,dm,cfg,new AbortController().signal,()=>{});t.after(()=>chat.close());
  const ownList=await chat.execute({id:"owner-list-control",name:"employee_status",arguments:{}},model);
  assert.ok(ownList.value.tasks.find((row:any)=>row.id===a.id)?.result);
  const b=await queue("执行中的同范围任务 B"),bInput=await store.append(other.id,{role:"user",actorId:"owner",text:"开始 B"});
  await employee.updateTask(b,x=>{x.creatorId="owner";x.chatSource={session:other.id,seq:bInput.seq!};});
  let turn=0;
  engine.providers.chat=async()=>{
    if(++turn===1)return {role:"assistant",calls:[{id:"owner-cross-list",name:"employee_status",arguments:{}},
      {id:"owner-cross-detail",name:"employee_status",arguments:{taskId:a.id}},
      {id:"owner-same-detail",name:"employee_status",arguments:{taskId:c.id}}]};
    if(turn>6)throw Error("unexpected loop");
    return {role:"assistant",calls:[{id:"end-owner-scope",...employeeCall({action:"complete",text:"检查结束",summary:"检查结束",deliverableRef:[]})}]};
  };
  await drain();
  const running=(await employee.findTask(b))!,rows=await store.messages(running.workSession!);
  const list=rows.find(x=>x.role==="tool"&&x.callId==="owner-cross-list")!,detail=rows.find(x=>x.role==="tool"&&x.callId==="owner-cross-detail")!,same=rows.find(x=>x.role==="tool"&&x.callId==="owner-same-detail")!;
  assert.ok(list&&!list.error);assert.ok(detail&&!detail.error);assert.ok(same&&!same.error);
  const lr=JSON.parse(list.text!),dr=JSON.parse(detail.text!),sr=JSON.parse(same.text!);
  const foreignRow=lr.tasks.find((x:any)=>x.id===a.id),sameRow=lr.tasks.find((x:any)=>x.id===c.id);
  assert.equal(detail.historicalRead,true);assert.equal(dr.task.published.version,a.deliveryVersions?.at(-1)?.id);
  assert.equal(foreignRow.result,undefined,"cross-dialog overview must not return its raw result");
  assert.equal(foreignRow.hostAcceptance,undefined,"cross-dialog overview must not return raw proof internals");
  assert.equal(list.historicalRead,true);
  assert.ok(sameRow.result,"same actual owner dialog must retain allowed summary");
  assert.ok(!same.historicalRead,"same confirmed dialog task detail should remain authorized");
  assert.equal(sr.task.workSession,c.workSession);
});

test("shared model dynamic prompt must not expose an owner-only draft proof hidden by the shared task projection",async t=>{
  const {store,engine,employee,queue}=await fixture(t),owner={id:"owner",role:"admin"},member={id:"dynamic-shared-member",role:"operator"};
  const taskId=await queue("待公开的任务"),marker="SYNTHETIC_OWNER_ONLY_DYNAMIC_PROOF";
  await employee.updateTask(taskId,task=>{task.status="waiting";task.deliveryVersions=[{id:"private-dynamic",number:1,status:"draft",at:1,chars:1,ownerOnly:owner.id} as any];task.hostAcceptance={kind:"host_checked",facts:[{text:marker}]} as any;});
  const target=(await employee.findTask(taskId))!;
  assert(!JSON.stringify(sharedTask(target,true)).includes(marker));
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)",member.id,member.id,"unused",member.role,0,1,0);
  await changeShare(employee,owner,{userId:member.id,access:"use"});const dm=await botDialog(employee,member);
  const seen:string[]=[];
  engine.providers.chat=async(_m,_s,rows)=>{seen.push(rows.map(row=>row.text||"").join("\n"));return {role:"assistant",text:"已查看状态。"};};
  await engine.run(dm.id,{role:"user",actorId:member.id,text:"查看所有任务的状态"});
  await engine.run(dm.id,{role:"user",actorId:member.id,text:"查看这个任务的状态",taskRefs:[{id:taskId,title:target.text}]});
  assert.equal(seen.length,2);
  assert(!seen.some(text=>text.includes(marker)),"shared dynamic prompt must use the same safe history projection as the status tool");
});


test("shared authorized history retains exact immutable published text and version-scoped artifact links",async t=>{
  const {store,engine,employee,run}=await fixture(t);
  const done=await run("共享可见的公开交付"),owner={id:"owner",role:"admin"},member={id:"published-file-member",role:"operator"};
  const publicText="SYNTHETIC_PUBLISHED_BODY",privateText="SYNTHETIC_UNPUBLISHED_LIVE_BODY",fileName="report.txt";
  const staged=new VersionFiles();t.after(()=>staged.cleanup(store));
  await staged.stage(store,employee.employeeId,done,[{name:fileName,data:Buffer.from("synthetic published artifact")}]);
  let version="";
  // A valid historical finalized unreviewed snapshot carries actual staged
  // bytes. It is immutable and does not borrow today's live task report.
  await employee.updateTask(done.id,async task=>{
    const saved=await saveDeliveryVersion(store,employee.employeeId,task,publicText,"skipped_by_setting",staged,publicText);
    assert.ok(saved?.created);version=saved.version.id;task.deliverable=privateText;
  });
  const blob=staged.files[0].blob,url="/api/employees/"+encodeURIComponent(employee.employeeId)+"/tasks/"+encodeURIComponent(done.id)+"/delivery-versions/"+encodeURIComponent(version)+"/files/0";
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)",member.id,member.id,"unused",member.role,0,1,0);
  await changeShare(employee,owner,{userId:member.id,access:"use"});const dm=await botDialog(employee,member);
  await store.append(dm.id,{role:"user",actorId:member.id,text:"查看公开报告"});
  const cfg=await engine.config(dm),model=resolveModel(cfg,"p/main"),tools=await Tools.create(engine,dm,cfg,new AbortController().signal,()=>{});t.after(()=>tools.close());
  const status=await tools.execute({id:"published-file-status",name:"employee_status",arguments:{taskId:done.id}},model);
  assert.deepEqual(status.value.task.published,{version,text:publicText,truncated:false,files:[{name:fileName,url}]});
  const raw=JSON.stringify(status.value);assert(!raw.includes(privateText));assert(!raw.includes(blob));
  const seen:string[]=[];
  engine.providers.chat=async(_m,_s,rows)=>{seen.push(rows.map(row=>row.text||"").join("\n"));return {role:"assistant",text:"已查看公开报告。"};};
  await engine.run(dm.id,{role:"user",actorId:member.id,text:"查看这份公开报告结果",taskRefs:[{id:done.id,title:done.text}]});
  assert.equal(seen.length,1);
  assert(seen[0].includes(publicText));assert(seen[0].includes(fileName));assert(seen[0].includes(url));
  assert(!seen[0].includes(privateText));assert(!seen[0].includes(blob));
});

async function matterCreate(store:Store,engine:Engine,session:Awaited<ReturnType<Store["session"]>>,actorId:string,text:string,args:Record<string,unknown>,fields:Partial<Message>={}) {
  await store.append(session.id,{role:"user",actorId,text,...fields});
  const cfg=await engine.config(session),model=resolveModel(cfg,"p/main"),tools=await Tools.create(engine,session,cfg,new AbortController().signal,()=>{});
  try{return await tools.execute({id:"matter-create-"+Math.random().toString(36).slice(2),name:"employee_task_create",arguments:{instructions:text,...args}},model);}
  finally{await tools.close();}
}

test("real task matter identity: same URL remains independent, explicit valid continuation shares scope, /new and replay do not merge",async t=>{
  const {store,engine,employee}=await fixture(t),dm=await employee.chat("owner");
  const create=(text:string,args:Record<string,unknown>={},fields:Partial<Message>={})=>matterCreate(store,engine,dm,"owner",text,args,fields);
  const first=await create("检查 https://example.test 首页布局"),second=await create("检查 https://example.test 的套餐价格");
  const a=(await employee.findTask(first.value.id))!,b=(await employee.findTask(second.value.id))!;
  assert.match(a.matterId||"",/^mt[0-9a-f]{32}$/);assert.match(b.matterId||"",/^mt[0-9a-f]{32}$/);
  assert.notEqual(a.matterId,b.matterId,"same URL is never a matter identity");
  const pa=await matterPage(store,employee.employeeId,"owner",a),pb=await matterPage(store,employee.employeeId,"owner",b);
  assert.equal(pa.record?.scope.dialogId,dm.id);assert.equal(pa.record?.scope.actorId,"owner");
  assert.deepEqual(pa.tasks.map(x=>x.id),[a.id]);assert.deepEqual(pb.tasks.map(x=>x.id),[b.id]);
  const follow=await create("继续这个任务，修正布局",{parentTaskId:a.id,relation:"follow_up"},{taskRefs:[{id:a.id,title:a.text,intent:"follow_up"}]});
  const child=(await employee.findTask(follow.value.id))!;
  assert.equal(child.parentId,a.id);assert.equal(child.matterId,a.matterId);
  assert.equal((await matterPage(store,employee.employeeId,"owner",child)).record?.rootTaskId,a.id);
  const material=await create("根据这个材料编写独立模板",{}, {taskRefs:[{id:a.id,title:a.text}]});
  assert.notEqual((await employee.findTask(material.value.id))?.matterId,a.matterId);
  await store.append(dm.id,{role:"user",actorId:"owner",text:"独立新任务：第三种布局",newTask:true,quote:{seq:1,role:"assistant",text:"旧报告"}});
  const cfg=await engine.config(dm),model=resolveModel(cfg,"p/main"),tools=await Tools.create(engine,dm,cfg,new AbortController().signal,()=>{});t.after(()=>tools.close());
  const kick=(callId:string)=>tools.execute({id:callId,name:"employee_task_create",arguments:{instructions:"第三种布局"}},model);
  const once=await kick("new-first"),replay=await kick("new-repeat");assert.equal(once.value.id,replay.value.id);
  const fresh=(await employee.findTask(once.value.id))!;assert.notEqual(fresh.matterId,a.matterId);assert.notEqual(fresh.matterId,b.matterId);
  const page=await matterPage(store,employee.employeeId,"owner",a);assert.deepEqual(new Set(page.tasks.map(x=>x.id)),new Set([a.id,child.id]));
  assert.equal((await matterPage(store,employee.employeeId,"owner",fresh)).tasks.length,1);
});

test("matter registration does not follow an authorized cross-participant task reference or an arbitrary execution chain",async t=>{
  const {store,engine,employee,queue}=await fixture(t),owner={id:"owner",role:"admin"},member={id:"matter-member",role:"operator"};
  const dm=await employee.chat(owner.id);
  const first=await matterCreate(store,engine,dm,owner.id,"本人的项目",{},{}),a=(await employee.findTask(first.value.id))!;
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)",member.id,member.id,"unused",member.role,0,1,0);
  await changeShare(employee,owner,{userId:member.id,access:"use"});
  const memberDm=await botDialog(employee,member);
  const result=await matterCreate(store,engine,memberDm,member.id,"继续这个任务，补充其他人的需求",{parentTaskId:a.id,relation:"follow_up"},
    {taskRefs:[{id:a.id,title:a.text,intent:"follow_up"}]});
  const child=(await employee.findTask(result.value.id))!;
  assert.equal(child.parentId,a.id,"existing authorized execution relation remains intact");
  assert.notEqual(child.matterId,a.matterId,"different actor/dialog must not share matter identity");
  const own=await matterPage(store,employee.employeeId,owner.id,child);
  assert.equal(own.record?.scope.actorId,member.id);assert.equal(own.record?.scope.dialogId,memberDm.id);
  assert.deepEqual((await matterPage(store,employee.employeeId,owner.id,a)).tasks.map(x=>x.id),[a.id]);
  const direct=(await employee.findTask(await queue("直接建单，同链接",a.id)))!;
  assert.equal(direct.parentId,a.id);assert.notEqual(direct.matterId,a.matterId,"execution parent alone is not explicit matter attachment");
});

test("legacy matter view is read-only; a genuine same-dialog user continuation materializes only the selected legacy identity",async t=>{
  const {store,engine,employee}=await fixture(t),dm=await employee.chat("owner");
  const row=await store.append(dm.id,{role:"user",actorId:"owner",text:"旧任务"});
  const legacy={id:"t-legacy-matter",employeeId:employee.employeeId,creatorId:"owner",chatSource:{session:dm.id,seq:row.seq},
    title:"旧任务",text:"旧任务同链接",status:"done",createdAt:1,profile:"lightweight",cwd:process.cwd(),owner:{token:"",name:""},execution:{ownerId:"owner"},plan:[],progress:[]};
  const separate={...legacy,id:"t-legacy-similar",createdAt:2,chainId:"same-old-chain",businessParentId:legacy.id};
  await store.putEmployeeTask(employee.employeeId,legacy.id,false,legacy.createdAt,JSON.stringify(legacy));
  await store.putEmployeeTask(employee.employeeId,separate.id,false,separate.createdAt,JSON.stringify(separate));
  const count=async()=>Number((await store.one("SELECT COUNT(*) n FROM objects WHERE kind=?","matter:"+employee.employeeId))?.n||0);
  const before=await count(),view=await matterPage(store,employee.employeeId,"owner",(await employee.findTask(legacy.id))!);
  assert.equal(view.record,undefined);assert.deepEqual(view.tasks.map(x=>x.id),[legacy.id]);assert.equal(await count(),before);
  assert.equal((await employee.findTask(legacy.id))?.matterId,undefined);
  const result=await matterCreate(store,engine,dm,"owner","继续这个任务，改历史说明",{parentTaskId:legacy.id,relation:"follow_up"},
    {taskRefs:[{id:legacy.id,title:legacy.title,intent:"follow_up"}]});
  const old=(await employee.findTask(legacy.id))!,child=(await employee.findTask(result.value.id))!;
  assert.ok(old.matterId);assert.equal(child.matterId,old.matterId);
  assert.notEqual((await employee.findTask(separate.id))?.matterId,old.matterId);
  assert.deepEqual(new Set((await matterPage(store,employee.employeeId,"owner",old)).tasks.map(x=>x.id)),new Set([legacy.id,child.id]));
});

test("matter membership uses bounded keyset pagination, skips stale index entries, and deletes membership atomically",async t=>{
  const {store,engine,employee}=await fixture(t),dm=await employee.chat("owner");
  const initial=await matterCreate(store,engine,dm,"owner","任务甲",{},{}),a=(await employee.findTask(initial.value.id))!;
  const childIds:string[]=[];
  for(let i=0;i<4;i++){
    const child=await matterCreate(store,engine,dm,"owner","继续这个任务，补充 "+i,{parentTaskId:a.id,relation:"follow_up"},{taskRefs:[{id:a.id,title:a.text,intent:"follow_up"}]});
    childIds.push(child.value.id);
  }
  const other=(await employee.findTask((await matterCreate(store,engine,dm,"owner","独立任务乙",{},{})).value.id))!;
  const record=(await matterPage(store,employee.employeeId,"owner",a)).record!;
  const kind="matter-members:"+employee.employeeId+":"+record.id;
  const actualIndex=await store.all("SELECT id,data FROM objects WHERE kind=? ORDER BY id DESC",kind);
  assert.equal(actualIndex.length,5);
  const seen:string[]=[];let before:string|undefined;
  do{const page=await matterPage(store,employee.employeeId,"owner",a,{limit:2,before});assert(page.tasks.length<=2);seen.push(...page.tasks.map(x=>x.id));before=page.nextBefore;}while(before);
  assert.deepEqual(new Set(seen),new Set([a.id,...childIds]));assert.equal(seen.length,5);
  const plan=await store.all("EXPLAIN QUERY PLAN SELECT id,data FROM objects WHERE kind=? AND id<? ORDER BY id DESC LIMIT ?",kind,"9999999999999999:z",3);
  assert.match(JSON.stringify(plan),/INDEX|PRIMARY KEY/i);assert(!/SCAN objects/i.test(JSON.stringify(plan)));
  // A stale row pointing to a live task belonging to another matter must never be returned.
  const staleMember=JSON.parse(actualIndex[0].data);await store.save(kind,"9999999999999999:"+other.id,{...staleMember,taskId:other.id});
  const stale=await matterPage(store,employee.employeeId,"owner",a,{limit:1});assert.equal(stale.tasks.length,0);assert.equal(stale.hasMore,true);assert.ok(stale.nextBefore);
  const next=await matterPage(store,employee.employeeId,"owner",a,{limit:1,before:stale.nextBefore});assert.equal(next.tasks.length,1);assert.notEqual(next.tasks[0].id,other.id);
  await employee.update(s=>{s.tasks=s.tasks.filter(x=>x.id!==childIds[0]);});
  const after=await matterPage(store,employee.employeeId,"owner",a);assert(!after.tasks.some(x=>x.id===childIds[0]||x.id===other.id));
  assert(!((await store.all("SELECT id,data FROM objects WHERE kind=?",kind)).some(x=>JSON.parse(x.data).taskId===childIds[0])));
});


test("confirmed current-frame business association and genuine user correction move only matter membership, not execution or proof state",async t=>{
  const {store,engine,employee}=await fixture(t),dm=await employee.chat("owner");
  const a=(await employee.findTask((await matterCreate(store,engine,dm,"owner","处理 https://site.test 工单 A",{},{})).value.id))!;
  const c=(await employee.findTask((await matterCreate(store,engine,dm,"owner","另核实 https://site.test 的工单",{},{})).value.id))!;
  assert.notEqual(a.matterId,c.matterId);assert.ok(c.routing&&!c.routing.locked);assert(!c.parentId);
  const work=await store.newSession({employeeId:employee.employeeId,taskId:c.id,ownerId:"owner",asyncCoordinator:true,scene:"lightweight",model:"p/main"});
  const boundary=await store.append(work.id,{role:"tool",name:"read",text:"边界旧材料"});
  const old=await store.append(work.id,{role:"tool",name:"read",text:"历史回执",historicalRead:true});
  const observed=await store.append(work.id,{role:"tool",name:"read",text:"当前帧实际核对工单 A"});
  await employee.updateTask(c.id,task=>{task.workSession=work.id;task.status="running";task.cycleBoundarySeq=boundary.seq;});
  const link=(seq:number,detach=false)=>employee.update(s=>updateBusinessLink(store,s.tasks,employee.task(s,c.id),
    { ...(detach?{detach:true}:{taskId:a.id}),observation:seq,reason:"当前真实回执核实同事项"},work.id));
  await assert.rejects(link(old.seq!),/历史/);
  assert.equal((await employee.findTask(c.id))?.matterId,c.matterId);
  await link(observed.seq!);
  const joined=(await employee.findTask(c.id))!;
  assert.equal(joined.matterId,a.matterId);assert.equal(joined.businessParentId,a.id);assert.equal(joined.parentId,undefined);
  assert.equal(joined.workSession,work.id);assert.equal(joined.cwd,c.cwd);assert.equal(joined.cycleBoundarySeq,boundary.seq);
  assert.equal((await matterPage(store,employee.employeeId,"owner",a)).tasks.length,2);
  await link(observed.seq!,true);
  const detached=(await employee.findTask(c.id))!;assert.notEqual(detached.matterId,a.matterId);assert.equal(detached.businessParentId,undefined);
  assert.equal(detached.workSession,work.id);assert.equal(detached.cwd,c.cwd);assert.equal(detached.cycleBoundarySeq,boundary.seq);
  assert.equal((await matterPage(store,employee.employeeId,"owner",a)).tasks.length,1);
  await link(observed.seq!);
  const sourceSeq=(await employee.findTask(c.id))!.chatSource.seq;
  await employee.updateTask(c.id,task=>{task.status="queued";});
  const correction=await store.append(dm.id,{role:"user",actorId:"owner",text:"这是一个独立的任务",newTask:true,independentRequestSeq:sourceSeq});
  await correctAssignment(employee,dm,correction);
  const independent=(await employee.findTask(c.id))!;assert.notEqual(independent.matterId,a.matterId);assert.equal(independent.routing?.locked,true);
  assert.equal(independent.workSession,work.id);assert.equal(independent.cwd,c.cwd);assert.equal(independent.cycleBoundarySeq,boundary.seq);
  assert.equal((await store.messages(work.id)).length,3,"matter grouping cannot append/import evidence history");
});

test("unregistered existing active task gets its own record only at a genuine lifecycle mutation",async t=>{
  const {store,employee}=await fixture(t),legacy={id:"active-legacy-matter",employeeId:employee.employeeId,creatorId:"owner",title:"旧进行中任务",text:"旧目标",status:"queued",createdAt:1,profile:"lightweight",cwd:process.cwd(),owner:{token:"",name:""},plan:[],progress:[]};
  await store.putEmployeeTask(employee.employeeId,legacy.id,true,legacy.createdAt,JSON.stringify(legacy));
  assert.equal((await matterPage(store,employee.employeeId,"owner",(await employee.findTask(legacy.id))!)).record,undefined);
  await employee.updateTask(legacy.id,t=>{t.title="真实生命周期修改";});
  const current=(await employee.findTask(legacy.id))!,first=current.matterId;
  assert.match(first||"",/^mt[0-9a-f]{32}$/);
  await employee.updateTask(legacy.id,t=>{t.title="第二次修改";});
  const after=(await employee.findTask(legacy.id))!;
  assert.equal(after.matterId,first);assert.equal((await matterPage(store,employee.employeeId,"owner",after)).tasks.length,1);
});
test("ordinary published completion then plain user correction must not project its old matter publication into a new one",async t=>{
 const {store,engine,employee}=await fixture(t),dm=await employee.chat("owner");
 const eid=employee.employeeId;
 const {compactMatterLaunch}=await import("../server/core/matter-launch-context");
 const {prepareDmInput}=await import("../server/core/task-routing");
 const refs={workKind:"general",profile:"lightweight"};
 const a=(await employee.findTask((await matterCreate(store,engine,dm,"owner","处理 https://site.test 工单 A",refs,{})).value.id))!;
 const c=(await employee.findTask((await matterCreate(store,engine,dm,"owner","另核实 https://site.test 的工单",refs,{})).value.id))!;
 assert(c.routing&&!c.routing.locked&&!c.parentId);assert(a.matterId!==c.matterId);
 const session=await store.newSession({employeeId:eid,taskId:c.id,ownerId:"owner",asyncCoordinator:true,scene:"lightweight",model:"p/main"});
 await employee.updateTask(c.id,task=>{task.workSession=session.id;task.status="running";});
 const observation=await store.append(session.id,{role:"tool",name:"read",text:"当前核对工单 A"});
 await employee.update(s=>updateBusinessLink(store,s.tasks,employee.task(s,c.id),{taskId:a.id,observation:observation.seq!,reason:"当前核对事项"},session.id));
 assert.equal((await employee.findTask(c.id))!.matterId,a.matterId);
 let v="";
 await employee.updateTask(c.id,async task=>{
 task.status="done";task.finishedAt=Date.now();task.deliverable=task.summary="A 独有的结论。";
 const result=await saveDeliveryVersion(store,eid,task,task.summary,"final",undefined,task.deliverable);assert(result);v=result.version.id;
 await (employee as any).publishFinalDeliveryToChat(dm.id,task,{role:"assistant",delivery:true,conclusion:"success",text:task.summary,deliveryVersion:result.version,tasks:[{id:c.id,title:task.title,status:"done"}]},false);});
 assert.equal((await store.object<any>("matter-report-release",v)).matter,a.matterId);
 const correction=await prepareDmInput(store,dm,{role:"user",actorId:"owner",text:"这是一个独立的任务"});assert.equal(correction.independentRequestSeq,c.chatSource!.seq);
 const saved=await store.append(dm.id,correction);await correctAssignment(employee,dm,saved);
 const moved=(await employee.findTask(c.id))!;assert(moved.matterId!==a.matterId&&moved.routing!.locked);
 const originalMessage=(await store.messages(dm.id)).find(m=>m.tasks?.some(x=>x.id===c.id)&&m.delivery); assert(originalMessage&&originalMessage.seq&&typeof originalMessage.text==="string");
 const next=(await employee.findTask((await matterCreate(store,engine,dm,"owner","请继续这个事项，再确认一项",{...refs,parentTaskId:moved.id,relation:"follow_up"},{quote:{seq:originalMessage.seq!,role:"assistant",text:originalMessage.text,taskId:moved.id}})).value.id))!;
 assert.equal(next.matterId,moved.matterId);assert.equal(next.profile,"lightweight");assert.equal(next.workKind,"general");
 const result=await compactMatterLaunch(store,eid,"owner",next);
 console.log("NATURAL USER CORRECTION",JSON.stringify({oldMatter:a.matterId,newMatter:next.matterId,sourceVersion:v,projected:!!result,oldText:result?.text.includes("A 独有的结论"),sameMatterLabel:result?.text.includes("同一事项 · 前次正式交付")}));
 assert(result);assert(result.text.includes("没有可确认的当前事项发表归属"));
 assert(!result.text.includes("同一事项 · 前次正式交付")&&!result.text.includes("A 独有的结论"),"misattributes old frozen publication after ordinary user correction");
 // The new matter's compact launch omits A's old answer, but the explicitly
 // requested exact historical report is still readable with real authorization.
 const cfg=await engine.config(dm),model=resolveModel(cfg,"p/main"),tools=await Tools.create(engine,dm,cfg,new AbortController().signal,()=>{});
 try{
   const old=await tools.execute({id:"old-origin",name:"employee_task_inspect",arguments:{taskId:moved.id,section:"deliverable",publicationVersion:v}},model);
   assert(old.historicalRead&&old.text?.includes("A 独有的结论"));
 }finally{await tools.close();}
 const realRelease=await store.object<any>("matter-report-release",v);
 assert.equal(realRelease.matter,a.matterId);
 // A legacy record with no release cannot acquire a real publication identity
 // just from current membership. It retains the established historical path.
 await store.remove("matter-report-release",v);
 assert.equal(await compactMatterLaunch(store,eid,"owner",next),undefined);
 await store.save("matter-report-release",v,realRelease);
 // Complete B's actual new work through its own execution and publication, so
 // a subsequent quoted continuation can resume the verified B release.
 let prompt="",turn=0;
 engine.providers.chat=async(_model,_sys,rows)=>{
   if(turn++===0)prompt=rows.filter(m=>m.role==="user"&&m.runtime!=="dynamic").at(-1)?.text||"";
   return turn===1?{role:"assistant",calls:[{id:"prepare-b",...employeeCall({action:"progress",text:"确认 B",plan:[{content:"确认 B",status:"completed"}]})}]}:
     {role:"assistant",calls:[{id:"complete-b",...employeeCall({action:"complete",summary:"B 独有的新结论。",text:"B 独有的新结论。",deliverableRef:[]})}]};
 };
 await employee.updateTask(next.id,task=>{task.status="running";});
 employee.busy.set(next.id,{computer:false,session:""});
 await employee.run((await employee.findTask(next.id))!);
 const done=(await employee.findTask(next.id))!;
 assert.equal(done.status,"done",done.result);
 assert(prompt.includes("没有可确认的当前事项发表归属")&&!prompt.includes("同一事项 · 前次正式交付"));
 const bv=done.deliveryVersions!.at(-1)!;
 assert.notEqual(bv.id,v);
 const br=await store.object<any>("matter-report-release",bv.id);
 assert.equal(br.matter,next.matterId);
 // Explicit validated follow-up to the now genuinely published B matter.
 const request=await store.append(dm.id,{role:"user",actorId:"owner",text:"继续 B 的新结论"});
 const created=await employee.execute("",{action:"add",kind:"todo",text:"继续 B 的新结论",...refs,parentTaskId:done.id,relation:"follow_up"},
   undefined,undefined,[],undefined,{actorId:"owner",dmSource:{session:dm.id,seq:request.seq!},matterContext:{session:dm.id,seq:request.seq!,attachTaskId:done.id}});
 const follow=(await employee.findTask(created.value.id))!;
 assert.equal(follow.matterId,done.matterId);
 const good=await compactMatterLaunch(store,eid,"owner",follow);
 assert(good);assert(good.text.includes("同一事项 · 前次正式交付"));
 assert(good.text.includes("B 独有的新结论")&&!good.text.includes("A 独有的结论"));
 assert(good.text.includes(bv.id));
 assert.equal((await store.object<any>("matter-report-release",v)).matter,a.matterId);
 // Even when a task returns to the same matter ID, the membership incarnation
 // is new. It must not silently revive a publication from an invalidated one.
 const {attachMatter,taskMatterScope,memberKey}=await import("../server/core/matters");
 for(const target of [a,follow]){
   await employee.updateTask(done.id,async task=>{
     const scope=await taskMatterScope(store,eid,"owner",task);assert(scope);
     assert(await attachMatter(store,eid,"owner",task,target,scope));
   });
 }
 const returned=(await employee.findTask(done.id))!;
 assert.equal(returned.matterId,follow.matterId);
 const latestMember=await store.object<any>("matter-members:"+eid+":"+returned.matterId,memberKey(returned));
 assert.notEqual(latestMember.binding,br.binding);
 const stale=await compactMatterLaunch(store,eid,"owner",follow);
 assert(stale);assert(stale.text.includes("没有可确认的当前事项发表归属"));
 assert(!stale.text.includes("B 独有的新结论")&&!stale.text.includes("同一事项 · 前次正式交付"));
 console.log("ORIGIN VERIFIED NEW",JSON.stringify({oldRead:true,unknownNotSame:true,newRelease:br.matter,modelTurns:turn,newCompact:true,staleIncarnationRejected:true}));
});
