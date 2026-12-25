import { conversationArtifacts } from "../server/core/conversation-artifacts";
import { checkpointFor, conversationHint, conversationIndex, conversationTip } from "../server/core/delivery-checkpoint";
import { DeliveryReview } from "../server/core/delivery-review";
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

async function fixture(t: TestContext) {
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
  const toggle = (useNewScheduler: boolean) => employee.control({ action: "settings", useNewScheduler },
    undefined, true, undefined, { source: "ui_control", actorId: "owner" });
  const queue = async (text: string, parentTaskId?: string, relation = "follow_up") => {
    const job = await employee.execute("", { action: "add", kind: "todo", text,
      ...(parentTaskId ? { parentTaskId, relation } : {}) });
    return job.value.id as string;
  };
  const drain = async () => {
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
      const raw = rows[0].text!;
      const payload = fixturePacket(raw);
      audits.push(payload);
      const refs = payload.receipts.filter((r: any) => r.ok).map((r: any) => r.ref);
      return { role: "assistant", text: fixtureReview(raw, { passed: true, basis: refs.length ? "receipts" : "answer", refs, missing: [] }) };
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
  const { store, run, calls, audits } = await fixture(t);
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
  assert.match(b.rows.at(-1)!.text!, /继续对话/);
  assert.doesNotMatch(b.rows.at(-1)!.text!, /直接前置交付任务/);
  assert.equal(audits.length, 3);
  assert.ok(audits[0].receipts.length);
  assert.equal(audits[1].receipts.length, 0);
  assert.equal(audits[2].receipts.length, 0);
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
  assert.equal(snapshot.text, first.summary);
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
  let inspected = false;
  const review = new DeliveryReview(store, session, new AbortController().signal, async input => {
    inspected = true;
    assert.ok(!input.trimStart().startsWith("{"), "new child uses the compact audit packet");
    assert.deepEqual(fixturePacket(input).receipts, []);
    return fixtureReview(input, { passed: true, basis: "receipts", refs: ["main#" + read.seq], missing: [] });
  }, new Redactor());
  const result = await review.check({ ...child, text: "重新读取并验证", status: "running" },
    await (await Context.open(store, session.id)).messages(), { evidence: "已经重新读取", summary: "成功", body: "", files: [], waived: [] });
  assert.ok(inspected);
  assert.ok(!result.passed);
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
  assert.equal(audits.length, 3);
  const request = (id: string) => calls.find(c => c.id === id)!;
  assert.equal(request(next.workSession!).defs, request(first.workSession!).defs);
  assert.equal(request(next.workSession!).system, request(first.workSession!).system);
});

test("operator owners can run continuous deliveries with checkpoints", async t => {
  const { store, run, calls } = await fixture(t);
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
