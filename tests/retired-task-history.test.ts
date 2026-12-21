import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Catalog } from "../server/core/catalog";
import { Context } from "../server/core/context";
import { upsertTaskBriefNote } from "../server/core/phase-context";
import { Engine } from "../server/core/engine";
import { TASK_BRIEF_KIND, Store } from "../server/core/store";
import { Subscriptions } from "../server/core/subscriptions";
import { Tools } from "../server/core/tools";
import { GROUP_INTENT_SYSTEM } from "../server/core/group-dispatch";
import { modelHistoryRows, retiredContext } from "../server/core/retired-task-history";

const no = "RETIRED_TASK_SENTINEL", yes = "SURVIVING_TASK_SENTINEL", chat = "ORDINARY_CHAT_SENTINEL";
const config = { model: "p/main", scenes: { lightweight: ["p/main"] }, provider: { p: {
  api: "openai-completions", baseURL: "https://unused.test", models: { main: { limit: { context: 128000, output: 8192 } } },
} } };
async function start(db: string) {
  const store = await Store.open(db);
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  return { store, engine, async stop() { await engine.close(); await store.close(); } };
}

test("new scheduler deletes only task-owned model history across DM, checkpoint, ACP caches and restart", async t => {
  const root = await mkdtemp(join(tmpdir(), "vega-retired-history-"));
  const db = join(root, "vega.db");
  const workspaceFile = join(root, "work.txt");
  await writeFile(workspaceFile, "workspace fixture unchanged");
  let f = await start(db);
  t.after(async () => { await f?.stop(); await rm(root, { recursive: true, force: true }); });
  const { store, engine } = f;
  await store.put("config", config);
  const employeeId = (await engine.employee.create({ name: "Retirement", cwd: root }, "owner")).id;
  const employee = await engine.employee.for(employeeId), dm = await employee.chat("owner");
  const A = "t-first", B = "t-deleted", C = "t-after", D = "t-descendant", legacy = "t-old";
  const openWork = (taskId: string, asyncCoordinator = true) => store.newSession({
    cwd: root, taskId, scene: "lightweight", model: "p/main", employeeId, ownerId: "owner", asyncCoordinator,
  });
  const first = await openWork(A), removed = await openWork(B), remaining = await openWork(C), descendant = await openWork(D), old = await openWork(legacy, false);
  await store.append(first.id, { role: "user", text: yes + " before" });
  await store.append(first.id, { role: "assistant", text: "first result" });
  await Context.continueFrom(store, removed, first, 2);
  await store.append(removed.id, { role: "user", text: no + " work" }, 2);
  await store.append(removed.id, { role: "assistant", text: no + " historical result" }, 2);
  await Context.continueFrom(store, remaining, removed, 4);
  await store.append(remaining.id, { role: "user", text: `[热心市民任务 ${C}]\n${yes}\n[前置任务链上下文] ${no}`, taskInput: { answer: "" } }, 4);
  await store.append(remaining.id, { role: "assistant", text: no + " contaminated final at frozen checkpoint" }, 4);
  await Context.continueFrom(store, descendant, remaining, 6);
  await store.append(descendant.id, { role: "user", text: yes + " descendant own" }, 6);
  const retiredPhase = await store.newSession({ cwd: root, employeeId, ownerId: "owner", taskId: B, phaseRole: "code_agent", phaseParent: removed.id, stageSource: removed.id });
  await store.append(retiredPhase.id, { role: "tool", text: no + " phase" });
  const legacyRow = await store.append(old.id, { role: "user", text: "LEGACY_RETAINED" });
  const ordinary = await store.append(dm.id, { role: "user", text: chat });
  const user = await store.append(dm.id, { role: "user", text: no + " dispatch" });
  const request = await store.append(dm.id, { role: "assistant", replyToSeq: user.seq,
    calls: [{ id: "create-b", name: "employee_task_create", arguments: { text: no } }] });
  const result = await store.append(dm.id, { role: "tool", name: "employee_task_create", callId: "create-b", text: JSON.stringify({ id: B, text: no }) });
  await store.append(dm.id, { role: "assistant", replyToSeq: user.seq, text: no + " ack", topicTaskId: B });
  const keepUser = await store.append(dm.id, { role: "user", text: chat + " later", quote: { seq: user.seq!, role: "user", text: no } });
  const keepDelivery = await store.append(dm.id, { role: "assistant", topicTaskId: A, tasks: [{ id: A, status: "done", title: yes }], text: yes + " DM result" });
  await employee.update(s => {
    const base = { status: "done", cwd: root, profile: "lightweight", owner: { token: "owner", name: "owner" }, createdAt: 1, finishedAt: 2, employeeId, text: yes };
    s.tasks.push(
      { ...base, id: A, chainId: "delivery", workSession: first.id, continuousDelivery: true, deliveredThroughSeq: 2 },
      { ...base, id: B, chainId: "delivery", parentId: A, edgeKind: "follow_up", workSession: removed.id,
        continuousDelivery: true, deliveredThroughSeq: 4, chatSource: { session: dm.id, seq: user.seq! }, chatSourceSeqs: [user.seq!] },
      { ...base, id: C, chainId: "delivery", parentId: B, edgeKind: "follow_up", workSession: remaining.id,
        continuousDelivery: true, deliveredThroughSeq: 6 },
      { ...base, id: D, chainId: "delivery", parentId: C, edgeKind: "follow_up", workSession: descendant.id,
        continuousDelivery: true, deliveredThroughSeq: 7 },
      { ...base, id: legacy, workSession: old.id },
    );
  });
  const retiredNote = { key: "retired", content: no, updatedAt: 1 };
  const earlierNote = { key: "surviving ancestor", content: yes + " A original note", updatedAt: 1 };
  const inheritedEarlier = { ...earlierNote, inheritedFromTask: A };
  const unstampedEarlier = { key: "old surviving note", content: yes + " A original legacy note", updatedAt: 1 };
  await store.save(TASK_BRIEF_KIND, first.id, { notes: [earlierNote, unstampedEarlier], phases: [] });
  await store.save(TASK_BRIEF_KIND, removed.id, { notes: [retiredNote, inheritedEarlier, unstampedEarlier], phases: [] });
  await store.save(TASK_BRIEF_KIND, remaining.id, { notes: [retiredNote, inheritedEarlier, unstampedEarlier, { key: "keep", content: yes, updatedAt: 2 }], phases: [] });
  const edited = await upsertTaskBriefNote(store, remaining.id, { key: "retired", content: no + " edited imported note" });
  assert.equal(edited.note.inheritedFromTask, B, "even a pre-upgrade copied note keeps its origin on edit");
  await store.run("INSERT INTO folds VALUES(?,?,?)", remaining.id, "b1", JSON.stringify({ id: "b1", start: 1, end: 4, summary: no + " mixed fold", active: true, children: [] }));
  await store.saveDynamicPrompts(remaining.id, { latest: no + " dynamic", snapshots: {} });
  const before = await Context.open(store, remaining.id), beforeDm = await Context.open(store, dm.id);
  assert.match(JSON.stringify(await before.messages()), new RegExp(no));
  assert.match(JSON.stringify(await beforeDm.messages()), new RegExp(no));
  await employee.control({ action: "remove", id: B });
  assert.equal(await employee.findTask(B), undefined);
  assert.equal((await employee.findTask(A))?.id, A);
  assert.equal((await employee.findTask(C))?.id, C);
  assert.equal(await readFile(workspaceFile, "utf8"), "workspace fixture unchanged");
  assert.deepEqual((await before.messages()).map(row => row.seq), [1, 2, 5]);
  assert.deepEqual((await (await Context.open(store, descendant.id)).messages()).map(row => row.seq), [1, 2, 5, 7],
    "filtering C's frozen final row must not discard earlier independent A or sanitized C from D");
  assert.deepEqual((await modelHistoryRows(store, dm.id)).rows.map(row => row.seq), [ordinary.seq, keepUser.seq, keepDelivery.seq]);
  assert.match(JSON.stringify(await store.message(dm.id, request.seq!)), new RegExp(no), "raw human history is not rewritten");
  assert.match(JSON.stringify(await store.message(dm.id, result.seq!)), new RegExp(no));
  assert.deepEqual((await store.object<any>(TASK_BRIEF_KIND, remaining.id))?.notes, [
    inheritedEarlier, unstampedEarlier, { key: "keep", content: yes, updatedAt: 2 },
  ], "retiring a middle frame keeps notes explicitly sourced from its surviving ancestor");
  assert.equal(await store.dynamicPrompts(remaining.id), undefined);
  assert.deepEqual(await before.folds(), []);
  assert.equal(await before.nextID(await before.state()), "b2", "a cleared summary reference is not reassigned");
  assert.deepEqual((await before.recall({ positions: [3, 4] })).messages, []);
  assert.deepEqual((await before.search({ query: no })).hits, []);
  assert.deepEqual((await modelHistoryRows(store, retiredPhase.id)).rows, []);
  const tools = await Tools.create(engine, dm, await engine.config(dm), new AbortController().signal, () => {});
  const archived = await tools.read({ path: "sqlite:message/" + result.seq });
  assert.doesNotMatch(JSON.stringify(archived), new RegExp(no));
  await employee.control({ action: "remove", id: legacy });
  assert.equal(await retiredContext(store, old.id), undefined);
  assert.equal((await modelHistoryRows(store, old.id)).rows[0].seq, legacyRow.seq);

  await f.stop(); f = await start(db);
  assert.deepEqual((await (await Context.open(f.store, remaining.id)).messages()).map(row => row.seq), [1, 2, 5]);
  assert.deepEqual((await (await Context.open(f.store, descendant.id)).messages()).map(row => row.seq), [1, 2, 5, 7]);
  const seen: any[] = [];
  f.engine.providers.chat = async (_model, system, rows) => { seen.push([system, rows]); return { role: "assistant", text: "fixture reply" }; };
  await f.engine.run(dm.id, { role: "user", text: "这是今天的独立普通对话" });
  assert.ok(seen.length, "a model request actually ran after reopen");
  assert.doesNotMatch(JSON.stringify(seen), new RegExp(no));
  assert.match(JSON.stringify(seen), new RegExp(chat));
  assert.match(JSON.stringify(seen), new RegExp(yes));
});

test("task launch copies cannot resurrect a retired historical report or quoted message", async t => {
  const root = await mkdtemp(join(tmpdir(), "vega-retired-launch-"));
  const db = join(root, "vega.db");
  let f = await start(db); t.after(async () => { await f.stop(); await rm(root, { recursive: true, force: true }); });
  const { store, engine } = f;
  await store.put("config", config);
  const employeeId = (await engine.employee.create({ name: "launch", cwd: root }, "owner")).id;
  const employee = await engine.employee.for(employeeId), dm = await employee.chat("owner");
  const B = "retired-parent", C = "surviving-follow-up";
  const work = (taskId: string) => store.newSession({
    cwd: root, taskId, scene: "lightweight", model: "p/main", employeeId, ownerId: "owner", asyncCoordinator: true,
  });
  const removed = await work(B), remaining = await work(C);
  const quoted = await store.append(dm.id, { role: "assistant", text: no, topicTaskId: B });
  const request = await store.append(dm.id, { role: "user", text: yes, quote: { seq: quoted.seq!, role: "assistant", text: no } });
  await employee.update(s => {
    const base = { status: "done", cwd: root, profile: "lightweight", owner: { token: "owner", name: "owner" }, createdAt: 1, finishedAt: 2,
      employeeId, continuousDelivery: true as const, chainId: "launch-chain" };
    s.tasks.push(
      { ...base, id: B, text: no, workSession: removed.id },
      { ...base, id: C, text: yes, workSession: remaining.id, parentId: B, edgeKind: "follow_up", chatSource: { session: dm.id, seq: request.seq! } },
    );
  });
  const own = `[热心市民任务 ${C}]\n原始任务：${yes}`, historical = "\n[前置任务链上下文] " + no, quote = "\n[用户引用的原消息] " + no;
  const newer = { role: "user" as const, text: own + historical + quote + "\n本次自有补充", taskInput: { projections: [
    { start: own.length, end: own.length + historical.length, taskIds: [B] },
    { start: own.length + historical.length, end: own.length + historical.length + quote.length,
      quote: { session: dm.id, seq: quoted.seq!, generation: "" } },
  ] } };
  const older = await store.append(remaining.id, { role: "user", text: own + historical, taskInput: { quoteSeq: quoted.seq!, answer: "用户后补" } });
  await store.append(remaining.id, { role: "assistant", text: no + " launch derivative" });
  const latest = await store.append(remaining.id, newer);
  await store.append(remaining.id, { role: "assistant", calls: [{ id: "old-read", name: "bash", arguments: { command: no } }] });
  const oldTool = await store.append(remaining.id, { role: "tool", callId: "old-read", name: "bash", text: no + " newer derivative",
    commandReceipt: { job: 19, identity: "fixture-boot:19", running: true } });
  const background = await store.append(remaining.id, { role: "user", backgroundReceipt: true, text: "[后台命令交付] " + no });
  await store.append(remaining.id, { role: "user", text: chat });
  const cleanReply = await store.append(remaining.id, { role: "assistant", text: "clean reply before unrelated late result" });
  await store.append(remaining.id, { role: "user", backgroundReceipt: true, text: "independent host receipt",
    backgroundJobs: [{ id: 19, identity: "a-different-boot:19", exit: 0 }] });
  assert.match(JSON.stringify((await modelHistoryRows(store, remaining.id)).rows), new RegExp(no));
  await employee.control({ action: "remove", id: B });
  await store.append(remaining.id, { role: "assistant", calls: [
    { id: "late-poll", name: "bash_poll", arguments: { job: 19, marker: no } },
    { id: "independent-poll", name: "bash_poll", arguments: { job: 20 } },
  ] });
  const retiredPoll = await store.append(remaining.id, { role: "tool", callId: "late-poll", name: "bash_poll", text: no,
    commandReceipt: { job: 19, identity: "fixture-boot:19", running: true } });
  const cleanPoll = await store.append(remaining.id, { role: "tool", callId: "independent-poll", name: "bash_poll", text: "known independent poll",
    commandReceipt: { job: 20, identity: "fixture-boot:20", exit: 0 } });
  const legacyBatch = await store.append(remaining.id, { role: "user", backgroundReceipt: true, text: "[后台命令交付] " + no });
  const late = await store.append(remaining.id, { role: "user", backgroundReceipt: true, text: "[后台结果] " + no,
    backgroundJobs: [{ id: 19, identity: "fixture-boot:19", exit: 0 }] });
  await store.append(remaining.id, { role: "assistant", calls: [{ id: "dependent-read", name: "read", arguments: { path: no } }] });
  const dependentRead = await store.append(remaining.id, { role: "tool", callId: "dependent-read", name: "read", text: no + " downstream of observed result" });
  await store.append(remaining.id, { role: "assistant", calls: [{ id: "dependent-bash", name: "bash", arguments: { command: no } }] });
  await store.append(remaining.id, { role: "tool", callId: "dependent-bash", name: "bash", text: no,
    commandReceipt: { job: 21, identity: "fixture-boot:21", running: true } });
  const secondCleanUser = await store.append(remaining.id, { role: "user", text: "next independent human input" });
  const chainedReceipt = await store.append(remaining.id, { role: "user", backgroundReceipt: true, text: "[后台结果] " + no,
    backgroundJobs: [{ id: 21, identity: "fixture-boot:21", exit: 0 }] });
  const history = (await modelHistoryRows(store, remaining.id)).rows;
  assert.equal(history.find(row => row.seq === older.seq)?.text, yes + "\n用户后补");
  assert.equal(history.find(row => row.seq === latest.seq)?.text, own + "\n本次自有补充");
  assert.doesNotMatch(JSON.stringify(history), new RegExp(no));
  assert.match(JSON.stringify(await store.message(remaining.id, latest.seq!)), new RegExp(no), "canonical rows stay intact");
  assert.match(JSON.stringify(await store.message(remaining.id, oldTool.seq!)), new RegExp(no), "a suppressed turn's original receipts remain for audit");
  assert.match(JSON.stringify(await store.message(remaining.id, background.seq!)), new RegExp(no));
  assert.match(JSON.stringify(await store.message(remaining.id, legacyBatch.seq!)), new RegExp(no));
  assert.match(JSON.stringify(await store.message(remaining.id, late.seq!)), new RegExp(no));
  assert.match(JSON.stringify(await store.message(remaining.id, retiredPoll.seq!)), new RegExp(no));
  assert.match(JSON.stringify(await store.message(remaining.id, dependentRead.seq!)), new RegExp(no));
  assert.match(JSON.stringify(await store.message(remaining.id, chainedReceipt.seq!)), new RegExp(no));
  assert.equal(history.find(row => row.seq === secondCleanUser.seq)?.text, secondCleanUser.text);
  assert.equal(history.find(row => row.seq === cleanPoll.seq)?.text, cleanPoll.text);
  assert.match(JSON.stringify(history), /independent host receipt/);
  assert.equal(history.find(row => row.seq === cleanReply.seq)?.text, cleanReply.text);
  assert.match(JSON.stringify(history), new RegExp(chat));

  await f.stop(); f = await start(db);
  const seen: any[] = [];
  f.engine.providers.chat = async (_model, system, rows) => { seen.push([system, rows]); return { role: "assistant", text: "fixture reply" }; };
  await f.engine.run(remaining.id, newer);
  assert.ok(seen.length);
  assert.doesNotMatch(JSON.stringify(seen), new RegExp(no));
  assert.match(JSON.stringify(seen), new RegExp(yes));
  assert.match(JSON.stringify(seen), new RegExp(chat));
  const stamped = (await f.store.sharedMessages(remaining.id)).rows.findLast(row => row.role === "user");
  assert.equal(stamped?.text, own + "\n本次自有补充", "the writer also strips a prepared old projection after deletion");
});

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(check: () => Promise<boolean>) {
  for (let i = 0; i < 150; i++) { if (await check()) return; await sleep(20); }
  assert.fail("timed out waiting for real group dispatch");
}

test("shared DM turn, mixed cards, status and paired tools keep the other task", async t => {
  const f = await start(":memory:"); t.after(() => f.stop());
  const { store, engine } = f;
  const eid = (await engine.employee.create({ name: "Mixed" }, "owner")).id;
  const emp = await engine.employee.for(eid), dm = await emp.chat("owner");
  const input = await store.append(dm.id, { role: "user", text: "SHARED_USER_REQUEST" });
  const A = "t-mixed-retired", B = "t-mixed-living";
  await emp.update(s => {
    for (const task of [A, B]) s.tasks.push({ id: task, text: task === A ? no : yes, owner: { token: "owner", name: "owner" },
      status: "done", cwd: process.cwd(), profile: "lightweight", createdAt: 1, chatSource: { session: dm.id, seq: input.seq! },
      chatSourceSeqs: [input.seq!], ...(task === A ? { continuousDelivery: true } : {}) });
  });
  const calls = await store.append(dm.id, { role: "assistant", replyToSeq: input.seq, text: no, calls: [
    { id: "drop", name: "employee_task_inspect", arguments: { taskId: A } },
    { id: "keep", name: "employee_task_inspect", arguments: { taskId: B } },
  ] });
  await store.append(dm.id, { role: "tool", name: "employee_task_inspect", callId: "drop", text: JSON.stringify({ taskId: A, result: no }) });
  await store.append(dm.id, { role: "tool", name: "employee_task_inspect", callId: "keep", text: JSON.stringify({ taskId: B, result: yes }) });
  await store.append(dm.id, { role: "assistant", replyToSeq: input.seq, text: "MIXED_INSPECT_SUMMARY_" + no });
  const statusUser = await store.append(dm.id, { role: "user", text: "STATUS_ORDINARY_USER" });
  await store.append(dm.id, { role: "assistant", replyToSeq: statusUser.seq, calls: [{ id: "status", name: "employee_status", arguments: {} }] });
  await store.append(dm.id, { role: "tool", name: "employee_status", callId: "status", text: JSON.stringify({ tasks: [{ id: A, excerpt: no }, { id: B, excerpt: yes }] }) });
  await store.append(dm.id, { role: "assistant", replyToSeq: statusUser.seq, text: "MIXED_NATURAL_SUMMARY_" + no });
  await store.append(dm.id, { role: "assistant", text: "MIXED_CARD_" + no, delivery: true, tasks: [{ id: A, title: no, status: "done" }, { id: B, title: yes, status: "done" }] });
  await emp.control({ action: "remove", id: A });
  const model = (await modelHistoryRows(store, dm.id)).rows;
  assert.equal(model.find(r => r.seq === input.seq)?.text, "SHARED_USER_REQUEST");
  assert.deepEqual(model.find(r => r.seq === calls.seq)?.calls?.map(c => c.id), ["keep"]);
  assert.ok(model.some(r => r.callId === "keep"));
  assert.ok(model.some(r => r.tasks?.length === 1 && r.tasks[0].id === B));
  assert.match(JSON.stringify(model), /STATUS_ORDINARY_USER/);
  assert.match(JSON.stringify(model), new RegExp(yes));
  assert.doesNotMatch(JSON.stringify(model), new RegExp(no));
  assert.match(JSON.stringify(await store.messages(dm.id)), new RegExp(no), "original conversation is unchanged");
});

test("real cross-member group turn rebuilds old copied context after one member retires a task", async t => {
  const root = await mkdtemp(join(tmpdir(), "vega-retired-group-")), db = join(root, "group.db");
  let f = await start(db);
  t.after(async () => { await f.stop(); await rm(root, { recursive: true, force: true }); });
  await f.store.put("config", config);
  const owner = { id: "owner", role: "operator" } as const;
  await f.store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", owner.id, "owner", "unused", owner.role, 0, 1, 0);
  const a = (await f.engine.employee.create({ name: "退役甲", cwd: root }, owner.id)).id;
  const b = (await f.engine.employee.create({ name: "幸存乙", cwd: root }, owner.id)).id;
  const createdGroup = await f.engine.groups.create(owner, { name: "两任务", employees: [a, b] });
  const group = (await f.engine.groups.get(createdGroup.id))!;
  const shared = await f.store.append(group.session, { role: "user", text: "SHARED_GROUP_USER", author: { kind: "user", id: owner.id, name: "owner" } });
  const gone = await f.store.append(group.session, { role: "assistant", text: no + " group receipt", topicTaskId: "t-group-bye", author: { kind: "employee", id: a, name: "退役甲" } });
  const by = { groupId: group.id, name: group.name, hop: 0, requester: { kind: "user" as const, id: owner.id, name: "owner" }, byOwner: true, sourceSeqs: [shared.seq!] };
  const meta = { text: yes, createdAt: 1, status: "done", cwd: root, profile: "lightweight", owner: { token: "owner", name: "owner" }, group: by };
  const ea = await f.engine.employee.for(a), eb = await f.engine.employee.for(b);
  const work = await f.store.newSession({ cwd: root, taskId: "t-group-bye", employeeId: a, ownerId: owner.id, taskGroupId: group.id, asyncCoordinator: true, scene: "lightweight" });
  await ea.update(s => { s.tasks.push({ ...meta, id: "t-group-bye", workSession: work.id }); });
  await eb.update(s => { s.tasks.push({ ...meta, id: "t-group-keep" }); });
  f.engine.providers.chat = async (_model, system) =>
    system === GROUP_INTENT_SYSTEM
      ? { role: "assistant", calls: [{ id: "gi", name: "judge_intent", arguments: { intent: "chat", teamwork: false, reason: "问候" } }] }
      : { role: "assistant", text: "初次回应" };
  await f.engine.groups.send(owner, group.id, { text: "@幸存乙 普通问候" });
  let member = "";
  await until(async () => {
    member = (await f.engine.groups.get(group.id))?.memberSessions[b] || "";
    return !!member && !f.engine.active.has(member) && (await f.store.messages(member)).some(row => row.role === "assistant");
  });
  const copied = (await f.store.messages(member)).find(row => row.group?.sourceSeqs?.includes(gone.seq!));
  assert.ok(copied && copied.text?.includes(no), "another group member really persisted the prior retired receipt");
  // Force the first persisted synthetic input to look like pre-upgrade data.
  await f.store.run("UPDATE messages SET data=? WHERE session=? AND seq=?", JSON.stringify({ ...copied, group: { ...copied.group, sourceSeqs: undefined } }), member, copied.seq);
  f.store.clearRowCache(member);
  await ea.control({ action: "remove", id: "t-group-bye" });
  assert.ok((await modelHistoryRows(f.store, group.session)).rows.some(row => row.seq === shared.seq));
  assert.doesNotMatch(JSON.stringify((await modelHistoryRows(f.store, member)).rows), new RegExp(no));
  assert.match(JSON.stringify(await f.store.messages(member)), new RegExp(no));
  await f.stop(); f = await start(db);
  const sent: unknown[] = [], intentSent: unknown[] = [], memberSent: unknown[] = [];
  f.engine.providers.chat = async (_model, system, rows) => {
    sent.push([system, rows]);
    if (system === GROUP_INTENT_SYSTEM) {
      intentSent.push([system, rows]);
      return { role: "assistant", calls: [{ id: "gi", name: "judge_intent", arguments: { intent: "chat", teamwork: false, reason: "问候" } }] };
    }
    memberSent.push([system, rows]);
    return { role: "assistant", text: "删除后回应" };
  };
  await f.engine.groups.send(owner, group.id, { text: "@幸存乙 删除后继续普通问候" });
  await until(async () => memberSent.length > 0 && !f.engine.active.has(member));
  assert.ok(intentSent.length > 0, "group intent classifier ran");
  assert.doesNotMatch(JSON.stringify(sent), new RegExp(no));
  assert.match(JSON.stringify(memberSent), /SHARED_GROUP_USER/);
  assert.ok(await (await f.engine.employee.for(b)).findTask("t-group-keep"));
});

test("delete racing after provider return is serialized before reply append and tool dispatch", async t => {
  const f = await start(":memory:"); t.after(() => f.stop());
  const { store, engine } = f; await store.put("config", config);
  const eid = (await engine.employee.create({ name: "Commit race" }, "owner")).id;
  const emp = await engine.employee.for(eid), dm = await emp.chat("owner");
  const source = await store.append(dm.id, { role: "user", text: no });
  await emp.update(s => s.tasks.push({ id: "t-race", text: no, createdAt: 1, status: "done", cwd: process.cwd(), profile: "lightweight",
    owner: { token: "owner", name: "owner" }, continuousDelivery: true, chatSource: { session: dm.id, seq: source.seq! } }));
  let hit!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { hit = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const original = Context.prototype.recordUsage;
  t.mock.method(Context.prototype, "recordUsage", async function (this: Context, ...args: Parameters<typeof original>) {
    if (this.session === dm.id) { hit(); await blocked; }
    return original.apply(this, args);
  });
  let tools = 0;
  t.mock.method(engine, "batch", async () => { tools++; return []; });
  engine.providers.chat = async () => ({ role: "assistant", text: "STALE_PROVIDER_RESPONSE", calls: [{ id: "never", name: "employee_status", arguments: {} }] });
  const running = engine.run(dm.id, { role: "user", text: "later independent request" });
  await Promise.race([started, sleep(5000).then(() => { throw Error("failed to reach reply preparation"); })]);
  try { await emp.control({ action: "remove", id: "t-race" }); } finally { release(); }
  await assert.rejects(running, /任务上下文已清理，本轮回复未提交/);
  assert.equal(tools, 0);
  assert.doesNotMatch(JSON.stringify(await store.messages(dm.id)), /STALE_PROVIDER_RESPONSE/);
  assert.match(JSON.stringify((await modelHistoryRows(store, dm.id)).rows), /later independent request/);
});

test("retired narration cannot commit or dispatch a stale response; later routing survives", async t => {
  const f = await start(":memory:"); t.after(() => f.stop());
  const { store, engine } = f; await store.put("config", config);
  const owner = { id: "owner", role: "operator" } as const;
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", owner.id, "owner", "unused", owner.role, 0, 1, 0);
  const a = (await engine.employee.create({ name: "活跃成员" }, owner.id)).id;
  const created = await engine.groups.create(owner, { name: "退役旁白", employees: [a] });
  const group = (await engine.groups.get(created.id))!;
  const work = await store.newSession({ cwd: process.cwd(), employeeId: a, taskId: "t-narrator", taskGroupId: group.id, ownerId: owner.id, asyncCoordinator: true });
  const emp = await engine.employee.for(a);
  await emp.update(s => { s.tasks.push({ id: "t-narrator", text: no, status: "done", createdAt: 1, profile: "lightweight", cwd: process.cwd(), owner: { token: owner.id, name: "owner" }, workSession: work.id,
    group: { groupId: group.id, name: group.name, hop: 0, requester: { kind: "user", id: owner.id, name: "owner" }, byOwner: true } }); });
  await store.append(group.session, { role: "assistant", topicTaskId: "t-narrator", text: no, author: { kind: "employee", id: a, name: "活跃成员" } });
  const initial = store.transaction.bind(store);
  let hit!: () => void, release!: () => void, armed = false, trapped = false, routed = 0;
  const ready = new Promise<void>(resolve => { hit = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  t.mock.method(store, "transaction", async function (callback: () => Promise<unknown>) {
    if (armed && !trapped && String(callback).includes("await turn.record")) {
      trapped = true; hit(); await resume;
    }
    return initial(callback);
  });
  engine.providers.chat = async (_model, _system, _rows, tools) => {
    if (tools.some(tool => tool.name === "route_message")) {
      armed = true;
      return { role: "assistant", calls: [{ id: "route", name: "route_message", arguments: { targets: [a], reason: trapped ? "FRESH_ROUTE" : "STALE_ROUTE" } }] };
    }
    routed++;
    return { role: "assistant", text: "正常响应" };
  };
  await engine.groups.send(owner, group.id, { text: "这条消息等待路由" });
  await Promise.race([ready, sleep(5000).then(() => { throw Error("narrator did not reach record barrier"); })]);
  try { await emp.control({ action: "remove", id: "t-narrator" }); } finally { release(); }
  await until(async () => !(engine.groups as any).narrating.has(group.id));
  assert.equal(routed, 0);
  assert.equal((await engine.groups.get(group.id))?.narrator, undefined, "stale recording transaction rolled back");
  await engine.groups.send(owner, group.id, { text: "下一条无关消息正常路由" });
  await until(async () => routed === 1 && !(engine.groups as any).narrating.has(group.id));
  const recorded = (await engine.groups.get(group.id))?.narrator;
  assert.ok(recorded);
  assert.doesNotMatch(JSON.stringify(await store.messages(recorded.session)), new RegExp(no + "|STALE_ROUTE"));
  assert.match(JSON.stringify(await store.messages(recorded.session)), /FRESH_ROUTE/);
});

test("group intent classifier excludes retired history and quotes, and aborts stale in-flight classification", async t => {
  const f = await start(":memory:"); t.after(() => f.stop());
  const { store, engine } = f; await store.put("config", config);
  const owner = { id: "owner", role: "operator" } as const;
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", owner.id, "owner", "unused", owner.role, 0, 1, 0);
  const a = (await engine.employee.create({ name: "退役甲" }, owner.id)).id;
  const b = (await engine.employee.create({ name: "幸存乙" }, owner.id)).id;
  const created = await engine.groups.create(owner, { name: "意图退役", employees: [a, b] });
  const group = (await engine.groups.get(created.id))!;
  const shared = await store.append(group.session, { role: "user", text: "SHARED_GROUP_USER", author: { kind: "user", id: owner.id, name: "owner" } });
  const gone = await store.append(group.session, { role: "assistant", topicTaskId: "t-intent-bye", text: no, author: { kind: "employee", id: a, name: "退役甲" } });
  const work = await store.newSession({ cwd: process.cwd(), employeeId: a, taskId: "t-intent-bye", taskGroupId: group.id, ownerId: owner.id, asyncCoordinator: true });
  const ea = await engine.employee.for(a);
  await ea.update(s => {
    s.tasks.push({
      id: "t-intent-bye", text: no, status: "done", createdAt: 1, profile: "lightweight", cwd: process.cwd(),
      owner: { token: owner.id, name: "owner" }, workSession: work.id,
      group: { groupId: group.id, name: group.name, hop: 0, requester: { kind: "user", id: owner.id, name: "owner" }, byOwner: true },
    });
  });

  // 1. Delete racing during in-flight judgeGroupIntent aborts saving stale decision and launching member turn.
  let hit!: () => void, release!: () => void, memberCalls = 0, intentCalls = 0;
  const inFlight = new Promise<void>(resolve => { hit = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  const seenAfterDelete: unknown[] = [];
  engine.providers.chat = async (_model, system, rows) => {
    if (system === GROUP_INTENT_SYSTEM) {
      intentCalls++;
      if (intentCalls === 1) {
        hit();
        await resume;
        return { role: "assistant", calls: [{ id: "gi1", name: "judge_intent", arguments: { intent: "work", teamwork: false, reason: "STALE_INTENT" } }] };
      }
      seenAfterDelete.push([system, rows]);
      return { role: "assistant", calls: [{ id: "gi2", name: "judge_intent", arguments: { intent: "chat", teamwork: false, reason: "FRESH_INTENT" } }] };
    }
    memberCalls++;
    seenAfterDelete.push([system, rows]);
    return { role: "assistant", text: "正常回复" };
  };
  const staleMsg = await engine.groups.send(owner, group.id, { text: "@幸存乙 竞态检查" });
  await Promise.race([inFlight, sleep(5000).then(() => { throw Error("group intent classifier did not start"); })]);
  try { await ea.control({ action: "remove", id: "t-intent-bye" }); } finally { release(); }
  await sleep(100);
  assert.equal(memberCalls, 0, "stale intent decision must not launch a member turn after retirement");
  assert.equal(await store.object("group-intent", `${group.id}:${staleMsg.seq}`), undefined, "stale intent decision must not be persisted");

  // 2. Subsequent @mention quoting the retired message must never leak retired history/quote to classifier or member.
  const freshMsg = await engine.groups.send(owner, group.id, {
    text: "@幸存乙 问个新问题",
    quote: { seq: gone.seq!, role: "assistant", text: no, taskId: "t-intent-bye" },
  });
  await until(async () => memberCalls === 1 && !engine.active.size);
  assert.ok(seenAfterDelete.length >= 2);
  assert.doesNotMatch(JSON.stringify(seenAfterDelete), new RegExp(no));
  assert.match(JSON.stringify(seenAfterDelete), /SHARED_GROUP_USER/);
  assert.ok(shared.seq);
  assert.ok(await store.object("group-intent", `${group.id}:${freshMsg.seq}`));
});
