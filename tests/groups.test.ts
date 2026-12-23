import { test } from "node:test";
import assert from "node:assert/strict";
import { Store, type Message } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Tools } from "../server/core/tools";
import { Auth } from "../server/core/auth";
import { groupOptions } from "../server/core/group-choice";
import { GROUP_HOPS_MAX } from "../server/core/groups";
import { narrate, NARRATOR, NARRATOR_SYSTEM } from "../server/core/narrator";
import { GROUP_INTENT_SYSTEM, hasActionableBody, requestText } from "../server/core/group-dispatch";
import { NEW_TASK_NOTICE, newCommand } from "../server/core/new-session";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseMentions } from "../server/core/names";
import { sleep } from "../server/core/util";
import { chatHistory } from "../server/core/chat-page";

const u1 = { id: "u1", role: "operator" }, u2 = { id: "u2", role: "operator" }, u3 = { id: "u3", role: "operator" };
async function fixture(path = ":memory:") {
  const store = await Store.open(path);
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  await store.put("config", { scenes: { lightweight: ["fixture/model"], coding: ["fixture/model"] }, provider: { fixture: { api: "openai-completions", baseURL: "https://unused.test", models: { model: { limit: { context: 128000, output: 8192 } } } } } });
  for (const [id, name] of [["u1", "alice"], ["u2", "bob"], ["u3", "carol"]]) await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", id, name, "x", "operator", 0, Date.now(), 0);
  const make = async (name: string, owner: string) => (await engine.employee.create({ name }, owner)).id as string;
  const close = async () => { await engine.close(); await store.close(); };
  return { store, engine, make, close };
}
const until = async (ready: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 600 && !await ready(); i++) await sleep(5);
  assert(await ready());
};
/** Scripted model replies, by employee id (each group member has its own hidden session). */
const narrated: any[] = [];
const intentJudged: any[] = [];
function script(engine: Engine, replies: Record<string, any[]>) {
  const seen: { employeeId: string; system: string; messages: any[] }[] = [];
  narrated.length = 0;
  intentJudged.length = 0;
  engine.providers.chat = (async (_model: any, system: string, messages: any[], _tools: any, _signal: any, _emit: any, key: string) => {
    // The 旁白 (its own hidden session): scripted under "narrator"; by default it routes to nobody.
    if (system === NARRATOR_SYSTEM) {
      const last = String(messages.at(-1).text), setup = /^\[本群设定\]\n(.*)$/m.exec(last)?.[1];
      narrated.push({ session: key, messages: JSON.parse(JSON.stringify(messages)), last, setup: setup && JSON.parse(setup) });
      const next = replies.narrator?.shift();
      if (next instanceof Error) throw next;
      if (next?.text) return { role: "assistant", text: next.text };
      return { role: "assistant", calls: [{ id: "n", name: "route_message", arguments: next ?? { targets: [], intent: "chat", reason: "闲聊" } }] };
    }
    if (system === GROUP_INTENT_SYSTEM) {
      const payload = JSON.parse(String(messages.at(-1).text));
      intentJudged.push({ payload, messages: JSON.parse(JSON.stringify(messages)) });
      const next = replies.intent?.shift();
      if (next instanceof Error) throw next;
      if (next?.rawText !== undefined) return { role: "assistant", text: next.rawText };
      return {
        role: "assistant",
        calls: [{ id: "gi", name: "judge_intent", arguments: next ?? { intent: "work", teamwork: false, reason: "默认工作请求" } }],
      };
    }
    const employeeId = (await engine.store.session(key)).employeeId!;
    seen.push({ employeeId, system, messages });
    const next = replies[employeeId]?.shift();
    assert(next !== undefined, "unexpected model request for " + employeeId);
    return { role: "assistant", model: "fixture/model", ...(typeof next === "string" ? { text: next } : next) };
  }) as any;
  return seen;
}
const groupMessages = async (engine: Engine, groupId: string) => (await engine.store.messages((await engine.groups.get(groupId))!.session));
const settle = async (engine: Engine) => { await sleep(20); await until(() => engine.active.size === 0); await sleep(20); await until(() => engine.active.size === 0); };
/** Dispatch runs after commit: wait until a turn actually starts before waiting for it to finish. */
const settleRuns = async (engine: Engine) => { await until(() => engine.active.size > 0); await settle(engine); };
const waitReply = async (engine: Engine, groupId: string, text: string) => {
  await until(async () => (await groupMessages(engine, groupId)).some(m => m.text === text));
  await settle(engine);
};

test("mentions match the longest member name and ignore e-mail-like @", () => {
  const people = [{ kind: "employee", id: "a", name: "小A" }, { kind: "employee", id: "ab", name: "小AB" }, { kind: "user", id: "u", name: "bob" }] as any;
  assert.deepEqual(parseMentions("@小AB 看下，抄送 @bob，邮件 x@小A", people).map((m) => m.id), ["ab", "u"]);
});

test("membership: users join by invitation, bring only their own employees, and take them along when they leave", async () => {
  const { engine, make, close } = await fixture();
  try {
    const a = await make("小A", "u1"), b = await make("小B", "u2"), a2 = await make("小A2", "u1");
    const group = await engine.groups.create(u1, { name: "发布群", bulletin: "小A 写代码，小B 测试", employees: [a] });
    assert.equal(group.isCreator, true);
    await assert.rejects(engine.groups.addEmployee(u1, group.id, b), /只能邀请你名下的热心市民/);
    await assert.rejects(engine.groups.mine(u2, group.id), /群聊不存在|不在/);
    await assert.rejects(engine.groups.addEmployee(u2, group.id, b), /群聊不存在|不在/, "a non-member cannot add anything");
    await engine.groups.addUsers(u1, group.id, ["u2"]);
    await engine.groups.addEmployee(u2, group.id, b);
    let view = await engine.groups.view((await engine.groups.get(group.id))!, u2);
    assert.deepEqual(view.users.map((u) => u.name), ["alice", "bob"], "creator first: the avatar grid starts with the 群主");
    assert.deepEqual(view.employees.map((e) => [e.name, e.mine]), [["小A", false], ["小B", true]]);
    await assert.rejects(engine.groups.update(u2, group.id, { bulletin: "x" }), /只有群主/);
    await assert.rejects(engine.groups.removeEmployee(u2, group.id, a), /归属用户、群主或群管理员可以将其移出群聊/);
    // Names must stay unique in the group, also on rename.
    await assert.rejects((await engine.employee.for(a2)).control({ action: "settings", name: "小B" }).then(() => engine.groups.addEmployee(u1, group.id, a2)), /同名/);
    // bob leaves: his employee leaves with him.
    await engine.groups.removeUser(u2, group.id, "u2");
    view = await engine.groups.view((await engine.groups.get(group.id))!, u1);
    assert.deepEqual(view.employees.map((e) => e.name), ["小A"]);
    // Deleting an employee takes it out of every group.
    await engine.groups.addUsers(u1, group.id, ["u3"]);
    await engine.removeEmployee(a);
    assert.deepEqual((await engine.groups.get(group.id))!.employees, []);
    // The creator leaves: the next user becomes 群主; the last user leaving dissolves the group.
    await engine.groups.removeUser(u1, group.id, "u1");
    assert.equal((await engine.groups.get(group.id))!.creatorId, "u3");
    const session = (await engine.groups.get(group.id))!.session;
    await engine.groups.removeUser(u3, group.id, "u3");
    assert.equal(await engine.groups.get(group.id), undefined);
    assert.equal(await engine.store.hasSession(session), false);
    const texts = (await engine.groups.list(u1)).length;
    assert.equal(texts, 0);
  } finally { await close(); }
});

test("group admins share full creator permissions, can appoint/revoke admins, and inherit 群主 when creator leaves", async () => {
  const { engine, make, close } = await fixture();
  try {
    const a = await make("小A", "u1"), b = await make("小B", "u2");
    const group = await engine.groups.create(u1, { name: "管理群", bulletin: "初始公告", users: ["u2", "u3"], employees: [a] });
    await engine.groups.addEmployee(u2, group.id, b);

    // Initially only u1 can manage; u2 and u3 cannot.
    assert.equal(group.canManage, true);
    assert.equal(group.isAdmin, false);
    assert.deepEqual(group.adminIds, []);
    await assert.rejects(engine.groups.setAdmin(u2, group.id, u3.id, true), /只有群主或群管理员/);
    await assert.rejects(engine.groups.setAdmin(u1, group.id, u1.id, true), /群主默认拥有全部管理权限/);

    // Creator grants admin to u2.
    const afterGrant = await engine.groups.setAdmin(u1, group.id, u2.id, true);
    assert.deepEqual(afterGrant.adminIds, [u2.id]);
    const viewU2 = await engine.groups.view((await engine.groups.get(group.id))!, u2);
    assert.equal(viewU2.isCreator, false);
    assert.equal(viewU2.isAdmin, true);
    assert.equal(viewU2.canManage, true);

    // Admin u2 has full management permissions: edit name/bulletin, appoint another admin, remove other's employee, stop reply, remove user.
    const updated = await engine.groups.update(u2, group.id, { name: "新管理群", bulletin: "管理员更新公告" });
    assert.equal(updated.name, "新管理群");
    assert.equal(updated.bulletin, "管理员更新公告");

    await engine.groups.setAdmin(u2, group.id, u3.id, true);
    assert.deepEqual((await engine.groups.view((await engine.groups.get(group.id))!, u3)).adminIds, [u2.id, u3.id]);
    await engine.groups.setAdmin(u3, group.id, u2.id, false);
    assert.deepEqual((await engine.groups.view((await engine.groups.get(group.id))!, u1)).adminIds, [u3.id]);

    // Admin u3 can remove u1's employee and cancel u2's employee reply.
    await engine.groups.cancel(u3, group.id, b);
    await engine.groups.removeEmployee(u3, group.id, a);
    assert.deepEqual((await engine.groups.get(group.id))!.employees.map((e) => e.id), [b]);

    // When creator u1 leaves, remaining admin u3 inherits creatorId (not non-admin u2) and is stripped from adminIds.
    await engine.groups.removeUser(u1, group.id, u1.id);
    const afterLeave = (await engine.groups.get(group.id))!;
    assert.equal(afterLeave.creatorId, u3.id);
    assert.deepEqual(afterLeave.admins, []);

    // Re-appoint u2 as admin; u2 can kick u3 or dissolve the group.
    await engine.groups.setAdmin(u3, group.id, u2.id, true);
    const dissolved = await engine.groups.remove(u2, group.id);
    assert.equal(dissolved.dissolved, true);
    assert.equal(await engine.groups.get(group.id), undefined);
  } finally { await close(); }
});

test("an @ starts that member's turn with the group context; members @ each other; no @ means no reply", async () => {
  const { engine, make, close } = await fixture();
  try {
    const a = await make("小A", "u1"), b = await make("小B", "u2");
    const group = await engine.groups.create(u1, { name: "发布群", bulletin: "小A 写代码，小B 测试", users: ["u2"], employees: [a] });
    await engine.groups.addEmployee(u2, group.id, b);
    const seen = script(engine, { [a]: ["写好了 @小B 请测一下"], [b]: ["测试通过"] });
    await engine.groups.send(u1, group.id, { text: "@bob 大家好" });
    await settle(engine);
    assert.equal(seen.length, 0, "only a user was @mentioned: no employee answers");
    await engine.groups.send(u1, group.id, { text: "@小A 实现登录页" });
    await waitReply(engine, group.id, "测试通过");
    const messages = await groupMessages(engine, group.id);
    const said = messages.filter((m) => !m.notice).map((m) => [m.author?.name, m.text, m.hop]);
    assert.deepEqual(said.slice(-3), [["alice", "@小A 实现登录页", 0], ["小A", "写好了 @小B 请测一下", 1], ["小B", "测试通过", 2]]);
    // A's turn saw the group context (both messages it had not seen), the bulletin and who its owner is.
    const turnA = seen.find((s) => s.employeeId === a)!;
    assert.match(turnA.system, /群公告[\s\S]*小A 写代码，小B 测试/);
    assert.match(turnA.system, /你的归属用户：alice/);
    const input = JSON.stringify(turnA.messages);
    assert.match(input, /大家好/);
    assert.match(input, /来自用户「alice」（你的归属用户）/);
    // B was triggered by A: a guest request.
    assert.match(JSON.stringify(seen.find((s) => s.employeeId === b)!.messages), /来自热心市民「小A」（不是你的归属用户/);
    // Private chats are untouched; group sessions are not regular sessions.
    const privateChat = (await (await engine.employee.for(a)).state()).chatSession;
    assert(!privateChat || (await engine.store.messages(privateChat)).length === 0, "the private chat is separate");
    const hidden = (await engine.store.sessions()).filter((s: any) => s.groupId);
    assert.equal(hidden.length, 3, "the group conversation plus one session per member");
  } finally { await close(); }
});

test("group replies surface a selected source once, and a user reply to an employee does not need an @", async () => {
  const { store, engine, make, close } = await fixture();
  try {
    const a = await make("小A", "u1"), b = await make("小B", "u1");
    const group = await engine.groups.create(u1, { name: "回复群", users: [u2.id], employees: [a, b] });
    const session = (await engine.groups.get(group.id))!.session;
    // A referenced bot message must not replay an @mention from the quoted text.
    const source = await store.append(session, { role: "assistant", text: "@小B 以灰度批次三为准。" + "甲".repeat(180) + "末尾信息", author: { kind: "employee", id: a, name: "小A" } });
    for (let i = 0; i < 22; i++) await store.append(session, { role: "user", text: "其他话题", author: { kind: "user", id: u1.id, name: "alice" } });
    const seen = script(engine, { [a]: [`[[reply:${source.seq}]]\n这次核对的是批次三。`], [b]: ["不需要引用。", "[[reply:999999]]\n无效编号不会变成引用。"] });
    await engine.groups.send(u2, group.id, { text: "具体是哪个批次？", quote: await store.quote(session, source.seq!) });
    await until(async () => (await groupMessages(engine, group.id)).some((m) => m.text === "这次核对的是批次三。"));
    const rows = await groupMessages(engine, group.id);
    const reply = rows.at(-1)!;
    assert.equal(reply.quote?.seq, source.seq);
    assert.deepEqual(reply.quote?.author, source.author);
    assert.deepEqual(seen.map((r) => r.employeeId), [a]);
    assert.equal(narrated.length, 0);
    const ask = seen[0].messages.findLast((m) => m.role === "user" && !m.runtime).text;
    assert.match(ask, new RegExp(`回复 #${source.seq}`));
    assert.match(ask, /末尾信息/, "the cited source remains readable outside the recent window");
    assert.match(seen[0].system, /默认直接回复，不加引用/);
    await engine.groups.send(u2, group.id, { text: "@小B 看看这条", quote: await store.quote(session, source.seq!) });
    await until(async () => (await groupMessages(engine, group.id)).some((m) => m.text === "不需要引用。"));
    assert.equal((await groupMessages(engine, group.id)).at(-1)?.quote, undefined);
    await engine.groups.send(u2, group.id, { text: "@小B 再确认一下" });
    await until(async () => (await groupMessages(engine, group.id)).some((m) => m.text === "无效编号不会变成引用。"));
    assert.equal((await groupMessages(engine, group.id)).at(-1)?.quote, undefined);
    assert.deepEqual(seen.map((r) => r.employeeId), [a, b, b], "explicit mentions override quote routing");
  } finally { await close(); }
});

test("group reply marker strips and quotes even without a newline or with loose spacing/punctuation", async () => {
  const { store, engine, make, close } = await fixture();
  try {
    const a = await make("小A", "u1");
    const group = await engine.groups.create(u1, { name: "引用容错群", users: [u2.id], employees: [a] });
    const session = (await engine.groups.get(group.id))!.session;
    const source = await store.append(session, { role: "user", text: "按单 id 拼台账", author: { kind: "user", id: u2.id, name: "bob" } });
    script(engine, {
      [a]: [
        `[[reply:${source.seq}]] 分工我认。`,
        `[[Reply：#${source.seq}]]继续跟进。`,
        `[[reply:0]] 无效零号不泄漏。`,
      ],
    });
    await engine.groups.send(u2, group.id, { text: "@小A 确认分工" });
    await until(async () => (await groupMessages(engine, group.id)).some((m) => m.text === "分工我认。"));
    const first = (await groupMessages(engine, group.id)).at(-1)!;
    assert.equal(first.text, "分工我认。");
    assert.equal(first.quote?.seq, source.seq);

    await engine.groups.send(u2, group.id, { text: "@小A 再确认" });
    await until(async () => (await groupMessages(engine, group.id)).some((m) => m.text === "继续跟进。"));
    const second = (await groupMessages(engine, group.id)).at(-1)!;
    assert.equal(second.text, "继续跟进。");
    assert.equal(second.quote?.seq, source.seq);

    await engine.groups.send(u2, group.id, { text: "@小A 零号测试" });
    await until(async () => (await groupMessages(engine, group.id)).some((m) => m.text === "无效零号不泄漏。"));
    const third = (await groupMessages(engine, group.id)).at(-1)!;
    assert.equal(third.text, "无效零号不泄漏。");
    assert.equal(third.quote, undefined);
  } finally { await close(); }
});

test("task topics collect linked group messages and address replies to the right employee without a new conversation", async () => {
  const { store, engine, make, close } = await fixture();
  try {
    const a = await make("小A", "u1"), b = await make("小B", "u1");
    const room = await engine.groups.create(u1, { name: "话题群", users: [u2.id], employees: [a, b] });
    const group = (await engine.groups.get(room.id))!;
    const title = "核对第三批灰度";
    const seen = script(engine, { [a]: [{ text: "", calls: [{ id: "create", name: "employee_task_create", arguments: { instructions: title } }] }, "我来核对灰度。", "主聊天的状态回复。", "我按第三批核对。"] });
    const brief = await store.append(group.session, { role: "user", text: "本轮只核对灰度，不发布。", author: { kind: "user", id: u2.id, name: "bob" } });
    const source = await engine.groups.send(u2, group.id, { text: `@小A ${title}`, quote: await store.quote(group.session, brief.seq!) });
    const waitFor = (text: string) => until(async () => (await groupMessages(engine, group.id)).some((m) => m.text === text));
    await waitFor("我来核对灰度。");
    await settle(engine);
    const employee = await engine.employee.for(a), task = (await employee.state()).tasks.find((t) => t.text === title)!;
    assert.deepEqual(task.group?.sourceSeqs, [source.seq]);
    await engine.groups.send(u2, group.id, { text: `@小A ${task.id} 现在进度怎样？` });
    await waitFor("主聊天的状态回复。");
    await settle(engine);
    const progressText = "第四项核对中";
    await engine.groups.post(task.group!, a, { role: "assistant", text: progressText, progress: true, topicTaskId: task.id }, false);
    for (let i = 0; i < 202; i++) await store.append(group.session, { role: "user", text: "无关聊天", author: { kind: "user", id: u1.id, name: "alice" } });
    const quote = await store.quote(group.session, source.seq!);
    const followup = await engine.groups.send(u2, group.id, { text: "再补一项，请一并核对。", quote, topicTaskId: task.id });
    await waitFor("我按第三批核对。");
    const scoped = await engine.groups.topicMessages((await engine.groups.get(group.id))!, task.id);
    assert.deepEqual(scoped.map((m) => m.text), [brief.text, `@小A ${title}`, "我来核对灰度。", `@小A ${task.id} 现在进度怎样？`, "主聊天的状态回复。", progressText, "再补一项，请一并核对。", "我按第三批核对。"]);
    assert.equal(scoped.at(-2)?.quote?.seq, source.seq);
    assert.equal(scoped.at(-1)?.replyToSeq, followup.seq);
    assert((await groupMessages(engine, group.id)).some((m) => m.seq === followup.seq), "topic and main chat share the same transcript");
    const page = await chatHistory(store, group.session, new URLSearchParams("limit=1"), scoped);
    assert.equal(page.messages[0].text, "我按第三批核对。");
    assert.equal(page.hasMore, true);
    const request = seen.at(-1)!.messages.findLast((m) => m.role === "user" && !m.runtime);
    assert.match(request.text, /当前任务话题/);
    assert.doesNotMatch(request.text, /无关聊天/);
    assert.match(seen.at(-1)!.messages.at(-1).text, /本次话题关联群任务/);
    assert(seen.every((turn) => turn.employeeId === a) && narrated.length === 0);
    const armed = await engine.groups.send(u2, group.id, { text: "/new", topicTaskId: task.id });
    assert((await engine.groups.topicMessages((await engine.groups.get(group.id))!, task.id)).some((m) => m.seq === armed.seq && m.notice && m.newTask && m.text === NEW_TASK_NOTICE));
    const other = await engine.groups.create(u1, { name: "其他群", employees: [a] });
    await assert.rejects(engine.groups.topicMessages((await engine.groups.get(other.id))!, task.id), { statusCode: 404 });
    await assert.rejects(engine.groups.send(u1, other.id, { text: "错误的话题", topicTaskId: task.id }), { statusCode: 404 });
  } finally { await close(); }
});

test("topic restores an older kickoff after the chat source moves; reset only allows a unique verbatim recovery", async () => {
  const { store, engine, make, close } = await fixture();
  try {
    const a = await make("小A", u1.id);
    const room = await engine.groups.create(u1, { name: "旧话题", users: [u2.id], employees: [a] });
    const group = (await engine.groups.get(room.id))!, title = "统一指标口径";
    const original = "请检查看板里的全部指标，修复两种语言提示口径不一致的问题。";
    script(engine, { [a]: [{ calls: [{ id: "create", name: "employee_task_create", arguments: { instructions: title } }] }, "我来检查。"] });
    const first = await engine.groups.send(u2, group.id, { text: `@小A ${original}` });
    await until(async () => (await groupMessages(engine, group.id)).some((m) => m.text === "我来检查。"));
    await settle(engine);
    const employee = await engine.employee.for(a), task = (await employee.state()).tasks.find((t) => t.text === title)!;
    const current = (await engine.groups.get(group.id))!, member = current.memberSessions[a];
    const requester = task.group!.requester;
    const unrelated = await store.append(group.session, { role: "user", text: "检查另一个看板的提示文案", author: requester });
    const later = await store.append(group.session, { role: "user", text: "补充：沿用现有分支", author: requester });
    const latest = await store.append(member, { role: "user", text: later.text, group: { groupId: group.id, name: group.name, from: requester, seq: later.seq!, byOwner: false } });
    await employee.update((state) => {
      const record = employee.task(state, task.id);
      record.group!.sourceSeqs = [later.seq!];
      record.chatSource = { session: member, seq: latest.seq! };
    });
    const seqs = async () => (await engine.groups.topicMessages((await engine.groups.get(group.id))!, task.id)).map((m) => m.seq);
    let linked = await seqs();
    assert.equal(linked[0], first.seq, "the actual creation receipt restores the kickoff before the later supplement");
    assert(!linked.includes(unrelated.seq));
    await store.deleteSession(member);
    assert.equal(await store.hasSession(member), false);
    assert(!(await seqs()).includes(first.seq), "do not guess when the original and receipts are lost");
    const outsider = await store.append(group.session, { role: "user", text: original, at: task.createdAt - 1, author: { kind: "user", id: u1.id, name: "alice" } });
    await employee.update((state) => { employee.task(state, task.id).text = `目标：${title}\n用户原话：「${original}」`; });
    linked = await seqs();
    assert.equal(linked[0], first.seq, "legacy tasks with a copied original request can still be recovered after member session reset");
    assert(!linked.includes(outsider.seq), "only the original requester's text qualifies");
    await store.append(group.session, { role: "user", text: original, at: task.createdAt - 1, author: requester });
    assert(!(await seqs()).includes(first.seq), "identical repeated messages do not identify a unique kickoff");
  } finally { await close(); }
});

test("group task identifier matches are scoped to the same group and the current message", async () => {
  const { engine, make, close } = await fixture();
  try {
    const employeeId = await make("小A", "u1"), employee = await engine.employee.for(employeeId);
    const group = await engine.groups.create(u1, { name: "关联任务", employees: [employeeId] });
    const url = "https://example.test/stories/1120427644139799025";
    const grouped = (await employee.execute("", { action: "add", kind: "todo", text: `群内开发 ${url}` })).value.id;
    const privateTask = (await employee.execute("", { action: "add", kind: "todo", text: `私聊任务 ${url}` })).value.id;
    await employee.update(state => {
      employee.task(state, grouped).group = { groupId: group.id, name: group.name, hop: 0, requester: { kind: "user", id: "u1", name: "alice" }, byOwner: true };
    });
    const groupSession = (await engine.groups.get(group.id))!.session;
    await engine.store.append(groupSession, { role: "user", text: `上次讨论了 ${url}`, author: { kind: "user", id: "u1", name: "alice" } });
    const seen = script(engine, { [employeeId]: ["收到", "收到"] });
    await engine.groups.send(u1, group.id, { text: "@小A 你好" });
    await until(() => seen.length > 0);
    await settle(engine);
    assert(!seen[0].messages.findLast((message: any) => message.role === "user").text.includes("[按标识匹配的任务候选]"), "an older group message is not the current task request");
    await engine.groups.send(u1, group.id, { text: `@小A ${url}?from_iteration_id=1 请继续` });
    await until(() => seen.length > 1);
    await settle(engine);
    const input = seen[1].messages.findLast((message: any) => message.role === "user").text;
    const candidates = JSON.parse(input.split("[按标识匹配的任务候选] ")[1].split("\n")[0]);
    assert.equal(candidates.total, 1);
    assert.equal(candidates.tasks[0].id, grouped);
    assert(!candidates.tasks.some((task: any) => task.id === privateTask));
  } finally { await close(); }
});

test("the relay between employees stops after the hop cap with a notice", async () => {
  const { engine, make, close } = await fixture();
  try {
    const a = await make("小A", "u1"), b = await make("小B", "u1");
    const group = await engine.groups.create(u1, { name: "乒乓", employees: [a, b] });
    const ping = Array.from({ length: 10 }, () => "@小B 你来"), pong = Array.from({ length: 10 }, () => "@小A 你来");
    const seen = script(engine, { [a]: ping, [b]: pong });
    await engine.groups.send(u1, group.id, { text: "@小A 开始" });
    // 接力逐跳串行：等每一跳都真的跑过再等尾部通知，跳与跳之间的空档不算结束。
    await until(() => seen.length >= GROUP_HOPS_MAX);
    await settle(engine);
    assert.equal(seen.length, GROUP_HOPS_MAX);
    const last = (await groupMessages(engine, group.id)).at(-1)!;
    assert(last.notice && /自动接力已暂停/.test(String(last.text)));
  } finally { await close(); }
});

test("tasks started from a group report there; a result goes back to the employee that asked; guests get tasks only, the employee always uses its own vault", async () => {
  const { store, engine, make, close } = await fixture();
  try {
    const a = await make("小A", "u1"), b = await make("小B", "u2");
    const group = await engine.groups.create(u1, { name: "协作", users: ["u2"], employees: [a] });
    await engine.groups.addEmployee(u2, group.id, b);
    // bob asks alice's employee for work: the reply schedules a task.
    script(engine, { [a]: [{ text: "", calls: [{ id: "c1", name: "employee_task_create", arguments: { instructions: "整理周报" } }] }, "已安排"] });
    await engine.groups.send(u2, group.id, { text: "@小A 帮我整理周报" });
    await waitReply(engine, group.id, "已安排");
    const employeeA = await engine.employee.for(a);
    const task = (await employeeA.state()).tasks.find((t) => t.text === "整理周报")!;
    assert.deepEqual([task.group?.groupId, task.group?.byOwner, task.group?.requester.name], [group.id, false, "bob"]);
    // Scheduling no longer writes a card into the group; only the delivery message carries one.
    assert.equal((await groupMessages(engine, group.id)).find((m) => m.tasks?.length), undefined, "scheduling must not write a task card into the group");
    // The guest's turn: tasks only, no duties; the employee's own vault stays available.
    const memberSession = (await engine.groups.get(group.id))!.memberSessions[a];
    const tools = await Tools.create(engine, await store.session(memberSession), await engine.config(), new AbortController().signal, () => {});
    const names = (await tools.definitions({} as any)).map((t) => t.name);
    const guestSchema = JSON.stringify(await tools.definitions());
    assert(names.includes("employee_task_create") && names.includes("vault_get") && names.includes("memory_propose"));
    await assert.rejects(tools.execute({ id: "denied", name: "memory_search", arguments: {} }, {} as any), /仅归属用户/);
    await assert.rejects(tools.execute({ id: "denied", name: "employee_task_manage", arguments: { taskId: task.id, request: { command: "cancel" } } }, {} as any), /非归属用户/);
    const lastGuest = (await store.lastMessage(memberSession, "user"))!;
    await store.append(memberSession, { role: "user", text: "owner", group: { ...lastGuest.group!, byOwner: true } });
    assert.equal(JSON.stringify(await tools.definitions()), guestSchema);
    // The guest-started task uses its own vault too (tools shown, the runtime allows it, the prompt does not forbid it).
    const work = await store.newSession({ employeeId: a, taskId: task.id, cwd: task.cwd, ownerId: "u1" });
    await employeeA.update((state) => { const t = employeeA.task(state, task.id); t.status = "running"; t.workSession = work.id; });
    employeeA.busy.set(task.id, { session: work.id, computer: false });
    for (const scene of ["lightweight", "computer"]) {
      const taskTools = await Tools.create(engine, { ...work, scene } as any, await engine.config(), new AbortController().signal, () => {});
      const taskNames = (await taskTools.definitions({} as any)).map((t) => t.name);
      assert(taskNames.includes("vault_list") && taskNames.includes("vault_get"), scene);
    }
    assert(Array.isArray((await employeeA.execute(task.id, { action: "vault_list" })).value.entries));
    assert.doesNotMatch(await (employeeA as any).groupTaskNote(task.group), /不使用密码本/);
    employeeA.busy.delete(task.id);
    await employeeA.update((state) => { employeeA.task(state, task.id).status = "queued"; });
    // A question from that task posts to the group without waking anyone; a result wakes the asking employee.
    await employeeA.toChat(undefined, task.group, { role: "assistant", text: "**需要处理**\n\n周报发给谁？" }, false);
    let last = (await groupMessages(engine, group.id)).at(-1)!;
    assert.equal(last.author?.name, "小A");
    const asked = await make("小C", "u1");
    await engine.groups.addEmployee(u1, group.id, asked);
    const seen = script(engine, { [asked]: ["收到周报，谢谢"] });
    await employeeA.toChat(undefined, { ...task.group!, requester: { kind: "employee", id: asked, name: "小C" } }, { role: "assistant", text: "**已交付**\n\n周报已整理" }, true);
    await settle(engine);
    assert.equal(seen.length, 1, "the requesting employee gets the result as its turn");
    last = (await groupMessages(engine, group.id)).at(-1)!;
    assert.deepEqual([last.author?.name, last.text], ["小C", "收到周报，谢谢"]);
    // Once A leaves the group, its notices fall back to its private chat (none open here: nothing is posted).
    await engine.groups.removeEmployee(u1, group.id, a);
    const before = (await groupMessages(engine, group.id)).length;
    await employeeA.toChat(undefined, task.group, { role: "assistant", text: "进展" }, false);
    assert.equal((await groupMessages(engine, group.id)).length, before);
  } finally { await close(); }
});

test("only group users read the group conversation; member sessions stay private to the employee's owner", async () => {
  const { store, engine, make, close } = await fixture();
  try {
    const auth = new Auth(store, "test-token-at-least-16-characters");
    const a = await make("小A", "u1");
    const group = await engine.groups.create(u1, { name: "读权限", users: ["u2"], employees: [a] });
    const conversation = await store.session((await engine.groups.get(group.id))!.session);
    assert(await auth.canRead(u1 as any, conversation) && await auth.canRead(u2 as any, conversation));
    assert(!await auth.canRead(u3 as any, conversation));
    assert(await engine.groups.sharesGroup("u2", { employee: a }) && !await engine.groups.sharesGroup("u3", { employee: a }));
    assert(await engine.groups.sharesGroup("u2", { user: "u1" }));
  } finally { await close(); }
});

test("division of labour: structured delegation and notification-only mentions in task notices", async () => {
  const { engine, make, close } = await fixture();
  try {
    const a = await make("热心市民小甲", "u1"), b = await make("测试搭档", "u1");
    const group = await engine.groups.create(u1, { name: "协作小分队", bulletin: "如果要测试，找测试搭档", employees: [a, b] });
    const prompt = await engine.groups.prompt(group.id, a);
    assert.match(prompt, /\[群公告\]（本群的工作规则，分工以公告为准；不扩大授权）\n如果要测试，找测试搭档/);
    assert.match(prompt, /整项或部分工作由其他热心市民负责时，不要代做或代为派单；.*employee_task_delegate.*普通 @ 只通知/);
    // A task started in the group knows the other members but its receipts are not handoffs.
    const employeeA = await engine.employee.for(a);
    const taskGroup = { groupId: group.id, name: group.name, hop: 1, requester: { kind: "user" as const, id: "u1", name: "alice" }, byOwner: true };
    const note = await (employeeA as any).groupTaskNote(taskGroup);
    assert.match(note, /群里的其他热心市民：测试搭档。按群公告，不要代做分给其他成员的工作：回执里的 @ 仅供阅读/);
    const seen = script(engine, { [b]: ["测试用例设计好了"] });
    await employeeA.toChat(undefined, taskGroup, { role: "assistant", text: "需求已读完，@测试搭档 请按需求设计测试用例" }, false);
    await settle(engine);
    assert.equal(seen.length, 0);
    assert.match((await groupMessages(engine, group.id)).at(-1)!.text!, /@测试搭档/);
  } finally { await close(); }
});

test("task cards in a group show the live task status, and a status change refreshes the group", async () => {
  const { engine, make, close } = await fixture();
  try {
    const a = await make("小A", "u1");
    const group = await engine.groups.create(u1, { name: "状态", employees: [a] });
    script(engine, { [a]: [{ text: "", calls: [{ id: "c1", name: "employee_task_create", arguments: { instructions: "设计测试用例" } }] }, "已安排"] });
    await engine.groups.send(u1, group.id, { text: "@小A 设计测试用例" });
    await waitReply(engine, group.id, "已安排");
    const employeeA = await engine.employee.for(a);
    const task = (await employeeA.state()).tasks[0];
    const messages = await groupMessages(engine, group.id);
    // Scheduling no longer writes a card; a delivery message carries one, and the board hydrates its live status.
    assert.equal(messages.find((m) => m.tasks?.length), undefined, "scheduling must not write a task card into the group");
    const events: any[] = [];
    const emit = engine.emit.bind(engine);
    engine.emit = ((event: any) => { events.push(event); return emit(event); }) as any;
    await employeeA.update((state) => { employeeA.task(state, task.id).status = "running"; });
    await sleep(10);
    assert(events.some((e) => e.type === "group_changed" && e.data?.groupId === group.id), "the group view reloads on a task status change");
    const count = events.length;
    await employeeA.update((state) => { employeeA.task(state, task.id).queueReason = "x"; });
    await sleep(10);
    assert(!events.slice(count).some((e) => e.type === "group_changed"), "no reload when no group task changed status");
    const card = { ...messages[0], author: { kind: "employee", id: a, name: "小A" }, tasks: [{ id: task.id, title: task.text, status: "queued" }] } as any;
    assert.deepEqual(await engine.groups.taskStatus([card]), { [task.id]: "running" }, "the stored card is a snapshot; the board shows the live status");
    const liveGroup = (await engine.groups.get(group.id))!;
    const progressMsg = { seq: 99, role: "assistant", text: "进展中", progress: true, topicTaskId: task.id, author: { kind: "employee", id: a, name: "小A" } } as any;
    const userTopicMsg = { seq: 100, role: "user", text: "补充条件", topicTaskId: task.id, author: { kind: "user", id: u1.id, name: "alice" } } as any;
    const meta = await engine.groups.taskMeta(liveGroup, [progressMsg, userTopicMsg]);
    assert.deepEqual(meta[task.id], { id: task.id, title: task.text, status: "running", employeeId: a }, "taskMeta resolves live title, status and owner for topicTaskId-only messages");
    await employeeA.update((state) => { employeeA.task(state, task.id).status = "done"; });
    await sleep(10);
    const beforeRemove = events.length;
    await employeeA.control({ action: "remove", id: task.id });
    await until(() => events.slice(beforeRemove).some((e) => e.type === "group_changed" && e.data?.groupId === group.id));
    assert.deepEqual(await engine.groups.taskStatus([card]), { [task.id]: "deleted" }, "deleted cards do not retain a stale status");
    const deletedMeta = await engine.groups.taskMeta(liveGroup, [card, progressMsg]);
    assert.equal(deletedMeta[task.id].status, "deleted");
    assert.equal(deletedMeta[task.id].title, task.text, "deleted task retains snapshot title from linked card");
  } finally { await close(); }
});

test("group panel: invite and bring rows always show, with a reason when empty; cards get the live status", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile("web/src/GroupChat.vue", "utf8");
  assert.match(source, /<div v-if="!readonly" class="invite-box">[\s\S]*?<legend>邀请用户（可多选）<\/legend>[\s\S]*?v-model="inviteSelected"/);
  assert.match(source, /<div v-if="!readonly" class="invite-box">[\s\S]*?<legend>邀请我的热心市民（可多选）<\/legend>[\s\S]*?v-model="bringSelected"/);
  assert.match(source, /在左下角「账号与安全」→ 成员里新建账号/);
  assert.match(source, /你名下的热心市民都已在群里/);
  assert.match(source, /其他群成员也可以在这里邀请各自名下的热心市民/);
  assert.match(source, /<fieldset><legend>邀请用户<\/legend>/);
  assert.match(source, /:task-status="taskStatus"/);
});

test("工作面板: the group's tasks by member, open ones first; guests see a projection; members only", async () => {
  const { engine, make, close } = await fixture();
  try {
    const a = await make("小A", "u1"), b = await make("小B", "u2");
    const group = await engine.groups.create(u1, { name: "面板", users: ["u2"], employees: [a] });
    await engine.groups.addEmployee(u2, group.id, b);
    const employeeA = await engine.employee.for(a);
    const from = (name: string, status: string, at: number) => ({ id: "t-" + name, text: name, status, createdAt: at, cwd: "/tmp", profile: "lightweight", owner: { token: "", name: "" }, workSession: "secret-session",
      group: { groupId: group.id, name: "面板", hop: 0, requester: { kind: "user", id: "u2", name: "bob" }, byOwner: false } });
    await employeeA.update((state) => {
      (state.tasks as any[]).push(from("done-old", "done", 1), from("queued", "queued", 2), from("waiting", "waiting", 3), from("running", "running", 4), from("done-new", "done", 5));
      state.tasks.push({ ...from("elsewhere", "queued", 6), group: undefined });
    });
    const owner = await engine.groups.tasks(u1, group.id), guest = await engine.groups.tasks(u2, group.id);
    assert.deepEqual(owner.members.map((m) => [m.name, m.mine]), [["小A", true], ["小B", false]]);
    assert.deepEqual(owner.members[0].tasks.map((t: any) => t.text), ["waiting", "running", "queued", "done-new", "done-old"], "needs-attention, running, queued, then newest ended; other tasks excluded");
    assert.equal((owner.members[0].tasks[0] as any).workSession, "secret-session", "the owner gets the full task");
    const seen = guest.members[0].tasks[0] as any;
    assert.deepEqual([seen.text, seen.status, seen.requester.name, seen.workSession, seen.cwd], ["waiting", "waiting", "bob", undefined, undefined], "other members see no sessions or location");
    await assert.rejects(engine.groups.tasks(u3, group.id), /群聊不存在|不在/);
  } finally { await close(); }
});

test("工作面板 UI: territory map replaces work list and opening a task keeps the main chat beside its topic and task details", async () => {
  const { readFile } = await import("node:fs/promises");
  const chat = await readFile("web/src/GroupChat.vue", "utf8"), panel = await readFile("web/src/GroupWork.vue", "utf8"), map = await readFile("web/src/GroupTerritoryMap.vue", "utf8");
  assert.match(chat, /@click="toggleWork"><Icon name="globe" :size="15" \/><span class="hide-mobile">疆域图<\/span>/);
  assert.match(chat, /<GroupWork v-if="work && group"[^>]*:members="workMembers"/);
  assert.match(chat, /props\.api\(`\/groups\/\$\{id\}\/tasks(?:\?[^`]+)?`, "GET", undefined, \{ signal, priority: "low" \}\)/);
  assert.match(chat, /matchMedia\("\(min-width: 768px\)"\)/, "work panel defaults open when it sits beside the chat");
  assert(!/emit\(["']tab["']\)|:tab=|props\.tab/.test(chat) && !/GROUP_PANELS/.test(await readFile("web/src/router.js", "utf8")), "panels stay local; not in the route");
  assert.match(panel, /emit\("select", \{ employeeId: member\.id, taskId: task\.id, title: taskDisplayTitle\(task\) \}\)/);
  assert.match(panel, /<GroupTerritoryMap/);
  assert.match(map, /emit\("select-bot"/);
  assert.match(map, /emit\("toggle-fullscreen"\)/);
  assert.match(panel, /v-if="owned\(\)"[^>]+emit\('open'/, "only owners can explicitly leave the group for the task workspace");
  assert.match(panel, /watch\(\(\) => props\.members/, "open detail reloads with live task updates");
  assert.match(panel, /<TaskDetail[^>]*:readonly="!selected\.canControl"/);
  assert.match(chat, /:focus="taskFocus"[^>]*@select="selectTopic"[^>]*@exit="exitTask"/);
  assert.doesNotMatch(chat, /只有[^。\n]*归属用户[^。\n]*查看详情/, "group members can view task details");
  assert.match(panel, /props\.api\(taskPath\(key\), "POST"/);
  assert.match(panel, /action === "redispatch" && !confirm/);
});

test("group sends deduplicate by sender and message ID, not by the text", async () => {
  const { engine, close } = await fixture();
  try {
    const group = await engine.groups.create(u1, { name: "回显测试", users: ["u2"] });
    const notices: any[] = [];
    engine.events.on("event", event => {
      if (event.type === "group_changed" && event.data?.messageSeq) notices.push(event);
    });
    const message = { text: "相同内容", clientMessageId: "desktop-msg-group-1" };
    const [one, retry] = await Promise.all([engine.groups.send(u1, group.id, message), engine.groups.send(u1, group.id, message)]);
    const same = await engine.groups.send(u1, group.id, { ...message, clientMessageId: "desktop-msg-group-2" });
    const peer = await engine.groups.send(u2, group.id, message);
    assert.equal(one.seq, retry.seq);
    for (const user of [u1, u2]) {
      const updates = notices.filter(e => e.targetUser === user.id);
      assert.deepEqual(updates.map(e => e.data.messageSeq), [one.seq, same.seq, peer.seq]);
      assert.deepEqual(updates.map(e => e.data.unreadDelta), user === u1 ? [0, 0, 1] : [1, 1, 0]);
      assert(updates.every(e => e.data.row.seq === e.data.messageSeq && e.data.chatSession));
    }
    assert.equal(new Set([one.seq, same.seq, peer.seq]).size, 3);
    assert.equal((await groupMessages(engine, group.id)).filter(row => row.role === "user").length, 3);
  } finally { await close(); }
});

test("unread: one read marker per user and conversation; others' visible messages count, capped at 100", async () => {
  const { store, engine, make, close } = await fixture();
  try {
    const a = await make("小A", "u1");
    const group = await engine.groups.create(u1, { name: "未读", users: ["u2"], employees: [a] });
    const session = (await engine.groups.get(group.id))!.session;
    await store.append(session, { role: "user", text: "我自己说的", actorId: "u1", author: { kind: "user", id: "u1", name: "alice" } });
    const peer = await store.append(session, { role: "user", text: "bob 说的", actorId: "u2", author: { kind: "user", id: "u2", name: "bob" }, at: 1000 });
    await store.append(session, { role: "assistant", text: "热心市民回复", author: { kind: "employee", id: a, name: "小A" }, at: 2000 });
    await store.append(session, { role: "assistant", notice: true, text: "系统通知" });
    const unread = async (user: any) => (await engine.groups.list(user)).find((g) => g.id === group.id)!.unread;
    assert.deepEqual([await unread(u1), await unread(u2)], [2, 2], "own messages and notices never count");
    await store.markRead("u1", session, peer.seq);
    assert.equal(await unread(u1), 1, "desktop only marks what has been fetched");
    assert.equal((await engine.groups.list(u1)).find(g => g.id === group.id)?.lastViewedAt, 1000);
    await store.markRead("u1", session, peer.seq - 1);
    assert.equal(await store.readSeq("u1", session), peer.seq, "stale pages cannot roll back the shared marker");
    await store.markRead("u1", session);
    assert.equal(await unread(u1), 0);
    assert.equal(await unread(u2), 2, "markers are per user");
    assert.equal((await store.objects("read")).length, 1, "reading writes one marker row");
    // Employee chat: the employee's visible replies count; tool output, tool-call narration, and progress updates do not.
    const chat = await (await engine.employee.for(a)).chat("u1");
    await store.append(chat.id, { role: "user", text: "hi", actorId: "u1" });
    await store.append(chat.id, { role: "assistant", text: "", calls: [{ id: "c", name: "read", arguments: {} }] } as any);
    await store.append(chat.id, { role: "assistant", text: "我去查一下…", calls: [{ id: "c2", name: "read", arguments: {} }] } as any);
    await store.append(chat.id, { role: "tool", text: "x", callId: "c", name: "read" } as any);
    await store.append(chat.id, { role: "assistant", text: "中间进度汇报", progress: true } as any);
    await store.append(chat.id, { role: "assistant", text: "好的" });
    assert.equal(await store.unread("u1", chat.id), 1);
    await store.append(chat.id, { role: "assistant", text: "已交付结果", delivery: true } as any);
    assert.equal(await store.unread("u1", chat.id), 2);
    for (let i = 0; i < 250; i++) await store.append(chat.id, { role: "assistant", text: "刷屏 " + i });
    assert.equal(await store.unread("u1", chat.id), 100, "counting stops at 100 (shown as 99+)");
    await store.markRead("u1", chat.id);
    assert.equal(await store.unread("u1", chat.id), 0);

    // Inviting a user to an existing active group initializes their read cursor to current history tail (0 unread, not 99+)
    await engine.groups.addUsers(u1, group.id, ["u3"]);
    assert.equal(await unread(u3), 0, "newly invited member must not inherit old history as unread");
  } finally { await close(); }
});

test("group avatars open in-group @-chat for every group employee (not private DM); archived groups have no sidebar entry", async () => {
  const { readFile } = await import("node:fs/promises");
  const bubble = await readFile("web/src/ChatMessage.vue", "utf8"), chat = await readFile("web/src/GroupChat.vue", "utf8"), sidebar = await readFile("web/src/AppSidebar.vue", "utf8"), app = await readFile("web/src/App.vue", "utf8");
  assert.match(bubble, /<span v-else-if="!mine" class="chat-avatar-wrap">\s*<button v-if="openAuthor" type="button" class="chat-avatar author-link"[^>]*@click="emit\('author', sender\.id\)"/);
  assert.match(bubble, /<button v-if="!mine && !continued && openAuthor" type="button" class="author-name" @click="emit\('author', sender\.id\)">/);
  assert.match(chat, /const canOpen = \(author\) => author\?\.kind === "employee" && !!group\.value\?\.employees\.find\(\(e\) => e\.id === author\.id\)\?\.mine;/);
  assert.match(chat, /const canChatMember = \(author\) => author\?\.kind === "employee" && !!group\.value\?\.employees\.some\(\(e\) => e\.id === author\.id\);/);
  assert.match(chat, /:open-author="canChatMember\(message\.author\)"/);
  assert.match(chat, /@author="openGroupMemberChat\(\$event\)"/);
  assert.match(chat, /provide\("mentions", \{ people: mentionPeople, open: \(id\) => openGroupMemberChat\(id\) \}\);/);
  assert.match(chat, /@open-employee="openGroupMemberChat\(\$event\)"/);
  assert.match(chat, /@open-private-employee="emit\('open-employee', \$event\)"/);
  // Only the explicit 1v1 unread owned-bot shortcut from GroupPixelTown may emit open-employee.
  const openEmployeeEmits = chat.match(/emit\(["']open-employee["']/g) || [];
  assert.equal(openEmployeeEmits.length, 1, "GroupChat must route group member chat to in-group @-chat and only emit open-employee for explicit 1v1 private-chat shortcuts");
  assert.match(sidebar, /const unreadLabel = \(n\) => n > 99 \? "99\+" : String\(n\);/);
  assert.equal((sidebar.match(/class="unread"/g) || []).length, 2);
  assert.match(
    sidebar,
    /<span v-else-if="waitingOf\(entry\)" class="count nav-label">\{\{ waitingOf\(entry\) \}\}<\/span>\s*<span v-if="entry\.unread" class="unread"[^>]*>\{\{ unreadLabel\(entry\.unread\) \}\}<\/span>\s*<\/button>/,
    "employee unread badge must always sit at the far right after task count badges",
  );
  const restoredSidebar = sidebar.match(/<template v-if="legacyGroups">[\s\S]*?<\/template>/)?.[0];
  assert.ok(restoredSidebar?.includes('v-for="chat in orderedGroups"'));
  assert.doesNotMatch(sidebar.replace(restoredSidebar!, ""), /发起群聊|v-for="chat in orderedGroups"/);
  assert.match(app, /legacyGroups.value = b.legacyGroups === true/);
  assert.match(app, /key: "mine", entries: employees\.value\.filter\(e => e\.mine\)/);
  assert.match(app, /key: "shared", label: "我的朋友", entries: employees\.value\.filter\(e => !e\.mine\)/);
  assert.match(sidebar, /v-if="group\.label" class="sidebar-group nav-label">{{ group\.label }}/, "show the friends heading even if there are no owned BOTs");
  assert.match(chat, /props\.api\(`\/groups\/\$\{id\}\/read`, "POST", \{ through: last \}/);
  const unread = await readFile("web/src/unread.js", "utf8");
  assert.match(unread, /app\(\)\.api\(`\/employees\/\$\{id\}\/chat\/read`, "POST",\s+options.confirmRead \? \{ session: ack.session, through: ack.seq \}/);
  assert.match(app, /@read="unread\.groupRead"/);
});

test("unread UI: the employee chat on screen is marked read; a message elsewhere refreshes the counts", async () => {
  const { ref, nextTick } = await import("vue");
  const { useUnread } = await import("../web/src/unread.js");
  const calls: string[] = [];
  const state: any = {
    api: async (path: string, method = "GET") => { calls.push(method + " " + path); return method === "GET" ? [{ id: "a", unread: 3, chatSession: "chat-a" }, { id: "b", unread: 2, chatSession: "chat-b" }] : {}; },
    view: ref("employee"), creatingEmployee: ref(false), employeeSession: ref(""), employeeTab: ref("chat"), selectedEmployee: ref("a"),
    employees: ref([{ id: "a", unread: 1, chatSession: "chat-a" }, { id: "b", unread: 0, chatSession: "chat-b" }]), employee: ref({ chatSession: "chat-a" }),
    groups: ref([{ id: "g", unread: 4 }]), background: (p: Promise<unknown>) => p,
  };
  const warn = console.warn; console.warn = () => {};
  const unread = useUnread(() => state);
  console.warn = warn;
  state.selectedEmployee.value = "b"; await nextTick(); state.selectedEmployee.value = "a"; await nextTick(); await sleep(0);
  assert(calls.includes("POST /employees/a/chat/read"), "opening a chat with unread messages marks it read");
  assert.equal(state.employees.value[0].unread, 0);
  calls.length = 0;
  await unread.onEvent({ type: "message_end", session: "chat-b" });
  await sleep(0);
  assert.deepEqual(calls, ["GET /employees"]);
  assert.deepEqual(state.employees.value.map((e: any) => e.unread), [0, 2], "the open chat stays read; the other shows its count");
  state.employeeTab.value = "tasks"; await nextTick();
  calls.length = 0;
  await unread.onEvent({ type: "message_end", session: "chat-a" });
  await sleep(0);
  assert.deepEqual(calls, ["GET /employees"], "not on screen: counted, not marked read");
  unread.groupRead("g");
  assert.equal(state.groups.value[0].unread, 0);
});

test("an @mentioned member's assembled request: group rules after the general dispatch rules, the bulletin next to the request, a group note on employee_task_create", async () => {
  const { engine, make, close } = await fixture();
  try {
    const a = await make("热心市民小甲", "u1"), b = await make("测试搭档", "u1");
    const group = await engine.groups.create(u1, { name: "协作小分队", bulletin: "如果要测试或者设计测试用例，找测试搭档", employees: [a, b] });
    let seen: any;
    engine.providers.chat = (async (_model: any, system: string, messages: any[], tools: any[]) => {
      if (system === GROUP_INTENT_SYSTEM) {
        return { role: "assistant", calls: [{ id: "gi", name: "judge_intent", arguments: { intent: "work", teamwork: false, reason: "设计测试用例" } }] };
      }
      seen ||= { system, messages, tools };
      return { role: "assistant", model: "fixture/model", text: "@测试搭档 请设计测试用例" };
    }) as any;
    await engine.groups.send(u1, group.id, { text: "@热心市民小甲 https://tapd.cn/x/story/detail/1 给这个需求单设计测试用例" });
    await until(() => !!seen);
    const { system, messages, tools } = seen;
    const general = system.indexOf("用户直接交代工作时可用 employee_task_create 派单"), rules = system.indexOf("[群聊] 以下群聊规则优先于上文的派单说明");
    assert(general >= 0 && rules > general, "the group rules come after (and override) the general dispatch rules");
    assert(system.indexOf("[群公告]（本群的工作规则，分工以公告为准；不扩大授权）\n如果要测试或者设计测试用例，找测试搭档") > rules);
    assert.match(system, /\[分工\] 被 @ 只表示请你回应，不代表这件事归你。/);
    const request = String(messages.findLast((m: any) => m.role === "user" && m.runtime !== "dynamic").text);
    assert.match(request, /\[需要你回应的是 #\d+，来自用户「alice」（你的归属用户）\]\n\[先核对分工\] 被 @ 不代表这件事归你。按群公告判断：分给其他热心市民（测试搭档）的工作，不要代为派单或执行。普通 @ 只做通知/);
    assert.equal(messages.at(-1).runtime, "dynamic", "runtime hints are a separate tail, not an edit of the group request");
    assert.match(request, /按系统提示 \[群公告\]/);
    assert.ok(!request.includes("群公告：如果要测试或者设计测试用例，找测试搭档"), "do not paste unchanged bulletin text on each request");
    let updatedBulletins = 0;
    engine.providers.chat = (async (_m: any, system: string, rows: Message[]) => {
      if (system === GROUP_INTENT_SYSTEM) {
        return { role: "assistant", calls: [{ id: "gi", name: "judge_intent", arguments: { intent: "work", teamwork: false, reason: "work" } }] };
      }
      const latest = rows.findLast(row => row.role === "user" && row.runtime !== "dynamic");
      if (latest?.text?.includes("新分工文本")) updatedBulletins++;
      return { role: "assistant", text: "收到" };
    }) as any;
    await settle(engine);
    await engine.groups.update(u1, group.id, { bulletin: "新分工文本" });
    for (const text of ["@热心市民小甲 确认", "@热心市民小甲 继续"]) {
      await engine.groups.send(u1, group.id, { text }); await settle(engine);
    }
    assert.equal(updatedBulletins, 1);
    assert.doesNotMatch(tools.find((t: any) => t.name === "employee_task_create").description, /按群公告/, "group-specific rules belong in the prompt, not the shared tool schema");
  } finally { await close(); }
});

test("旁白: a user message without @ goes to the member it is for; @ bypasses it; employees never trigger it; nonmembers ignored", async () => {
  const { store, engine, make, close } = await fixture();
  try {
    const a = await make("热心市民小甲", "u1"), b = await make("测试搭档", "u1");
    await (await engine.employee.for(b)).control({ action: "settings", instruction: "负责测试与测试用例设计" });
    const group = await engine.groups.create(u1, { name: "小分队", bulletin: "如果要测试或者设计测试用例，找测试搭档", employees: [a, b] });
    const seen = script(engine, { narrator: [{ targets: ["测试搭档", "不存在的热心市民"], reason: "公告：测试用例找测试搭档" }], [b]: ["好的，我来设计测试用例"] });
    await engine.groups.send(u1, group.id, { text: "https://tapd.cn/x/story/detail/1 给这个需求单设计测试用例" });
    await settleRuns(engine);
    assert.equal(narrated.length, 1);
    const input = narrated[0].setup;
    assert.equal(narrated[0].session, undefined, "the first judgement opens the session afterwards");
    assert.equal(input.群公告, "如果要测试或者设计测试用例，找测试搭档");
    assert.deepEqual(input.热心市民.map((m: any) => [m.名称, m.守则]), [["热心市民小甲", "（无）"], ["测试搭档", "负责测试与测试用例设计"]]);
    assert.match(narrated[0].last, /\[新消息\] #\d+ 用户「alice」：https:\S+ 给这个需求单设计测试用例/);
    assert.deepEqual(seen.map((s) => s.employeeId), [b], "only the real member it named answers");
    assert.match(JSON.stringify(seen[0].messages), /\[旁白\] 这条消息没有 @ 谁，旁白判断交给你：公告：测试用例找测试搭档/);
    const messages = await groupMessages(engine, group.id);
    assert(!messages.some((m) => /旁白|交给/.test(String(m.text)) && m.author?.kind !== "user"), "the 旁白 only judges: nothing is posted to the group");
    assert.deepEqual(messages.filter((m) => !m.notice).map((m) => m.author?.name), ["alice", "测试搭档"]);
    assert(!JSON.stringify(seen[0].messages).includes("旁白：交给"), "the member's turn does not rely on a group post");
    assert.deepEqual(messages.at(-1)?.[ "author" as "author"]?.name, "测试搭档");
    assert.equal(messages.at(-1)?.hop, 1, "a routed turn is one hop from the user message, as a mention would be");
    // An @ goes straight to that member; the 旁白 is not asked. The reply (no @) does not reach the 旁白 either.
    narrated.length = 0;
    const direct = script(engine, { [a]: ["收到"] });
    await engine.groups.send(u1, group.id, { text: "@热心市民小甲 看下" });
    await settleRuns(engine);
    assert.deepEqual([narrated.length, direct.length], [0, 1]);
    // An @ of a user is explicit too. An empty selection does not wake the last speaker.
    script(engine, { narrator: [{ targets: [], reason: "闲聊" }], [a]: ["不客气"] });
    await engine.groups.send(u1, group.id, { text: "@alice 你看看" });
    await engine.groups.send(u1, group.id, { text: "大家辛苦了" });
    await until(() => narrated.length === 1);
    await settle(engine);
    assert.equal(narrated.length, 1, "only the message without any @ is judged");
    const thanked = (await groupMessages(engine, group.id)).at(-1)!;
    assert.deepEqual([thanked.author?.name, thanked.text], ["alice", "大家辛苦了"], "the last speaker is not a fallback");
    // A failing model leaves a short notice.
    script(engine, { narrator: [Error("model down")] });
    await engine.groups.send(u1, group.id, { text: "这个谁来看" });
    await settle(engine);
    assert.match(String((await groupMessages(engine, group.id)).at(-1)?.text), /旁白没能判断这条消息该交给谁（model down）/);
    void store;
  } finally { await close(); }
});

test("旁白 session: append-only per group (cache-friendly); setup change or too long history starts fresh; deleted with the group", async () => {
  const { engine, make, close } = await fixture();
  const limits = { ...NARRATOR };
  try {
    const a = await make("小A", "u1"), b = await make("小B", "u1");
    const group = await engine.groups.create(u1, { name: "旁白会话", bulletin: "小A 写代码，小B 测试", employees: [a, b] });
    script(engine, { narrator: [{ targets: ["小A"], reason: "写代码" }, { targets: [], reason: "闲聊" }, { targets: [], reason: "闲聊" }, { targets: [], reason: "闲聊" }, { targets: [], reason: "闲聊" }], [a]: ["写好了", "嗯", "嗯", "嗯", "嗯"] });
    await engine.groups.send(u1, group.id, { text: "写个登录页" });
    await settleRuns(engine);
    await engine.groups.send(u1, group.id, { text: "辛苦" });
    await until(() => narrated.length === 2);
    await settle(engine);
    const first = (await engine.groups.get(group.id))!.narrator!;
    assert.equal(narrated[1].session, first.session, "the second judgement continues the same session");
    const sent = (m: any) => ({ role: m.role, text: m.text, calls: m.calls, callId: m.callId });
    assert.deepEqual(narrated[1].messages.slice(0, narrated[0].messages.length).map(sent), narrated[0].messages.map(sent), "append-only: the earlier call is a prefix");
    assert.deepEqual(narrated[1].messages.slice(narrated[0].messages.length, -1).map((m: any) => m.role), ["assistant", "tool"], "its route_message call and result follow");
    assert.equal(narrated[1].setup, undefined, "the setup is not repeated");
    assert.match(narrated[1].last, /\[上次判断之后的群消息\]\n#\d+ 热心市民「小A」：写好了\n\[新消息\] #\d+ 用户「alice」：辛苦/, "it learns who has been talking since");
    assert((await engine.store.session(first.session)).groupId === group.id, "hidden, tied to the group");
    // A changed bulletin starts a fresh session (no stale routing precedent); the old one is deleted.
    await engine.groups.update(u1, group.id, { bulletin: "小B 也写代码" });
    await engine.groups.send(u1, group.id, { text: "在吗" });
    await until(() => narrated.length === 3);
    await settle(engine);
    const second = (await engine.groups.get(group.id))!.narrator!;
    assert.notEqual(second.session, first.session);
    assert(!await engine.store.hasSession(first.session), "the old session is gone");
    assert.equal(narrated[2].messages.length, 1, "a fresh session starts with one message");
    assert.equal(narrated[2].setup.群公告, "小B 也写代码");
    assert.match(narrated[2].last, /\[此前的群消息\][\s\S]*辛苦[\s\S]*\n\[新消息\]/, "it carries the last few messages");
    // Too long: the next judgement starts over with only the last NARRATOR.carry messages.
    NARRATOR.tokens = 1; NARRATOR.carry = 2;
    await engine.groups.send(u1, group.id, { text: "再问一下" });
    await until(() => narrated.length === 4);
    await settle(engine);
    const third = (await engine.groups.get(group.id))!.narrator!;
    assert.notEqual(third.session, second.session);
    assert.equal(narrated[3].messages.length, 1);
    assert.equal(narrated[3].last.match(/^#\d+ /gm)?.length, 2, "carried: the last 2 messages");
    await engine.groups.remove(u1, group.id);
    assert(!await engine.store.hasSession(third.session), "dissolving the group deletes the 旁白's session");
  } finally { Object.assign(NARRATOR, limits); await close(); }
});

test("/new parsing: alone or with text; anything else is an ordinary message", () => {
  assert.deepEqual(newCommand("/new"), { rest: "" });
  assert.deepEqual(newCommand("  /new  帮我看下\n第二行 "), { rest: "帮我看下\n第二行" });
  for (const text of ["/news", "说 /new", "/New", "", undefined]) assert.equal(newCommand(text), undefined, String(text));
  const route = readFileSync("server/routes/api/[...path].ts", "utf8");
  assert(route.includes("newCommand(a.text)") && route.includes("engine.markNewTask(session.id"), "the private chat route handles /new as new task");
});

test("/new in a private chat: keeps conversation context, forbids resume, and creates a fresh task even with a reused dedupeKey", async () => {
  const { engine, make, close } = await fixture();
  try {
    const a = await make("小A", "u1");
    const employee = await engine.employee.for(a);
    const session = await employee.chat("u1");
    const existing = await employee.execute("", { action: "add", kind: "todo", text: "旧单子查询 1020427644", key: "tapd-1020427644" });
    await employee.update((s) => { s.tasks[0].status = "done"; });
    const seen = script(engine, {
      [a]: [
        "已查过旧单子 1020427644。",
        { calls: [{ id: "try_resume", name: "employee_task_manage", arguments: { taskId: existing.value.id, request: { command: "resume", supplement: "重查" } } }] },
        { calls: [{ id: "create_new", name: "employee_task_create", arguments: { instructions: "重新查 1020427644", dedupeKey: "tapd-1020427644" } }] },
        "已用新任务重新查 1020427644。",
      ],
    });
    await engine.submitChat(session.id, { role: "user", text: "先记住单号 1020427644", actorId: "u1" });
    await settle(engine);
    await engine.markNewTask(session.id, { actorId: "u1" });
    await engine.submitChat(session.id, { role: "user", text: "重新查这个单子", newTask: true, actorId: "u1" });
    await settle(engine);
    const second = JSON.stringify(seen[1].messages);
    assert(second.includes("先记住单号 1020427644") && second.includes("重新查这个单子"), "prior conversation context is preserved");
    assert(!second.includes(NEW_TASK_NOTICE), "UI-only /new notice is excluded from model turns");
    assert(second.includes("[本轮指令：/new 新任务]"), "dynamic prompt carries /new new-task directive");
    const rows = await engine.store.messages(session.id);
    const refused = rows.find((m) => m.role === "tool" && m.callId === "try_resume");
    assert(refused?.error && /使用了 \/new.*employee_task_create/.test(String(refused.text)), String(refused?.text));
    const created = rows.find((m) => m.role === "tool" && m.callId === "create_new");
    assert(!created?.error && created?.text && !JSON.parse(created.text).exists, String(created?.text));
    assert.equal((await employee.state()).tasks.length, 2, "a genuinely new task was created");
    assert(rows.some((m) => m.notice && m.newTask && m.text === NEW_TASK_NOTICE));
  } finally { await close(); }
});

test("/new in a group: keeps 旁白 and member context, arms /new alone without waking anyone, and marks member turn as newTask", async () => {
  const { engine, make, close } = await fixture();
  try {
    const a = await make("小A", "u1");
    const group = await engine.groups.create(u1, { name: "新任务群", users: ["u2"], employees: [a] });
    const seen = script(engine, { narrator: [{ targets: [], reason: "闲聊" }, { targets: ["小A"], reason: "点名" }], [a]: ["旧", "新"] });
    await engine.groups.send(u1, group.id, { text: "旧话题 @小A" });
    await settle(engine);
    await engine.groups.send(u1, group.id, { text: "聊聊旧事" });
    await settle(engine);
    const before = (await engine.groups.get(group.id))!;
    const oldSessions = [before.memberSessions[a], before.narrator!.session];
    // Any member user may use /new alone; it does NOT wipe sessions or wake anyone.
    await engine.groups.send(u2 as any, group.id, { text: "/new" });
    await settle(engine);
    const after = (await engine.groups.get(group.id))!;
    assert.deepEqual([after.memberSessions[a], after.narrator?.session], oldSessions, "sessions are preserved");
    for (const id of oldSessions) assert(await engine.store.hasSession(id), "old sessions stay intact");
    assert.deepEqual([narrated.length, seen.length], [1, 1], "the /new notice is not judged and wakes nobody");
    const notice = (await groupMessages(engine, group.id)).at(-1)!;
    assert.deepEqual([notice.notice, notice.newTask, notice.text], [true, true, NEW_TASK_NOTICE]);
    // /new <text>: keeps prior context and delivers newTask directive to the member.
    await engine.groups.send(u1, group.id, { text: "/new 小A 重新查一下上面的单子" });
    // Narrator routing is queued after commit; an idle engine does not mean the member has seen this turn yet.
    await until(() => seen.length >= 2);
    await settle(engine);
    const turn = JSON.stringify(seen.at(-1)!.messages);
    assert(turn.includes("旧话题") && turn.includes("重新查一下上面的单子"), "member keeps earlier conversation context");
    assert(!turn.includes(NEW_TASK_NOTICE), "UI-only /new notice is excluded from member prompt");
    assert(turn.includes("[本轮指令：/new 新任务]"), "member receives /new new-task directive");
    assert.equal(seen.at(-1)!.messages.at(-1).runtime, "dynamic");
  } finally { await close(); }
});

test("旁白 without a lightweight model: a notice every time (a missed one would leave the group silent); nothing runs", async () => {
  const { store, engine, make, close } = await fixture();
  try {
    const a = await make("小A", "u1");
    const group = await engine.groups.create(u1, { name: "无模型", employees: [a] });
    await store.put("config", { ...(await store.get<any>("config", {})), scenes: { coding: ["fixture/model"] } });
    const seen = script(engine, {});
    await engine.groups.send(u1, group.id, { text: "帮我看看" });
    await engine.groups.send(u1, group.id, { text: "在吗" });
    await settle(engine);
    assert.deepEqual([narrated.length, seen.length], [0, 0]);
    const notices = (await groupMessages(engine, group.id)).filter((m) => m.notice && /未配置「沟通与任务起步」场景模型/.test(String(m.text)));
    assert.equal(notices.length, 2);
  } finally { await close(); }
});

test("旁白: greetings go to a member; every judgement is recorded; a reply without the call is a visible failure; admins see the session", async () => {
  const { engine, make, close } = await fixture();
  try {
    const a = await make("热心市民小甲", "u1"), b = await make("测试搭档", "u1");
    const group = await engine.groups.create(u1, { name: "协作小分队", employees: [a, b] });
    assert.match(NARRATOR_SYSTEM, /targets 返回空数组/);
    assert.doesNotMatch(NARRATOR_SYSTEM, /每条消息至少交给一位热心市民/);
    // The model follows the prompt for a greeting; a model answering in text instead of calling the tool is not silence.
    const seen = script(engine, { narrator: [{ targets: ["热心市民小甲"], reason: "打招呼，交给热心市民小甲" }, { text: "没有人需要回应" }], [a]: ["早！我在"] });
    await engine.groups.send(u1, group.id, { text: "各位热心市民，起床啦" });
    await settle(engine);
    assert.deepEqual(seen.map((s) => s.employeeId), [a]);
    await engine.groups.send(u1, group.id, { text: "没人在吗" });
    await settle(engine);
    const last = (await groupMessages(engine, group.id)).at(-1)!;
    assert(last.notice && /旁白没能判断这条消息该交给谁（模型没有调用 route_message：没有人需要回应）/.test(String(last.text)), String(last.text));
    // The narrator's own session holds the judged message; the failed one is shown to the next judgement.
    const state = (await engine.groups.get(group.id))!.narrator!;
    const rows = await engine.store.messages(state.session);
    assert.match(String(rows[0].text), /各位热心市民，起床啦/);
    assert.deepEqual(rows.map((m) => m.role), ["user", "assistant", "tool"]);
    const route = readFileSync("server/routes/api/[...path].ts", "utf8");
    assert(route.includes('kind: "narrator"') && readFileSync("web/src/DebugSessions.vue", "utf8").includes('narrator: "旁白"'), "调试会话 lists the 旁白 session");
  } finally { await close(); }
});

test("group members drawer scoped CSS never narrows .group-body when .group-panel opens", async () => {
  const { readFile } = await import("node:fs/promises");
  const { compileStyle } = await import("vue/compiler-sfc");
  for (const file of ["web/src/GroupWork.vue", "web/src/GroupChat.vue"]) {
    const sfc = await readFile(file, "utf8");
    const source = sfc.match(/<style scoped>([\s\S]*?)<\/style>/)?.[1] || "";
    const compiled = compileStyle({ source, filename: file, id: "data-v-grp", scoped: true });
    assert.deepEqual(compiled.errors, [], `${file} scoped CSS compiles cleanly`);
    assert.doesNotMatch(
      compiled.code,
      /\.group-body(?:\[[^\]]+\])?:has\(\.group-panel\)\s*\{[^}]*max-width/,
      `${file} must not apply max-width directly to .group-body when .group-panel is open`,
    );
  }
  const chatCompiled = compileStyle({
    source: (await readFile("web/src/GroupChat.vue", "utf8")).match(/<style scoped>([\s\S]*?)<\/style>/)![1],
    filename: "web/src/GroupChat.vue",
    id: "data-v-grp",
    scoped: true,
  }).code;
  assert.match(
    chatCompiled,
    /\.group-body\[data-v-grp\]:has\(\.group-panel\)\s*>\s*\.group-work:not\(\.fullscreen\)\s*\{\s*max-width:\s*calc\(100%\s*-\s*620px\)/,
    "width cap only targets .group-work child, never .group-body itself",
  );
});

test("private chat and group chat inject [定时规则保护] on recurring schedule conflicts without overwriting templates", async () => {
  const { engine, make, close } = await fixture();
  try {
    const a = await make("小A", "u1");
    const emp = await engine.employee.for(a);
    const chat = await emp.chat("u1");

    // Create owner's private recurring schedule (60m)
    const privTpl = await emp.createSchedule(
      { title: "构建巡检", text: "检查构建", repeat: { kind: "interval", everyMinutes: 60 } },
      { name: "owner" },
    );

    // 1. Private chat conflict injects [定时规则保护] into dynamic prompt and leaves template at 60m
    const seen = script(engine, { [a]: ["已了解，请到日程表编辑。", "群内已创建。", "群内规则受保护，请到日程表编辑。"] });
    await engine.submitChat(chat.id, { role: "user", text: "请每隔 30 分钟检查构建", actorId: "u1" });
    await settle(engine);
    const privTurn = JSON.stringify(seen[0].messages);
    assert.match(privTurn, /\[定时规则保护\]/);
    const afterPriv = (await emp.findTask(privTpl.id))!;
    assert.equal(afterPriv.schedule?.repeat?.kind === "interval" ? afterPriv.schedule.repeat.everyMinutes : 0, 60);
    assert.equal(afterPriv.scheduleAudit?.at(-1)?.action, "chat_overwrite_blocked");

    // 2. Group chat creates its own group-scoped schedule (isolated from private owner template) and blocks second group overwrite with [定时规则保护]
    const group = await engine.groups.create(u1, { name: "定时群", users: ["u2"], employees: [a] });
    await engine.groups.send(u2, group.id, { text: "@小A 每隔 20 分钟检查构建" });
    await waitReply(engine, group.id, "群内已创建。");
    const groupTpl = (await emp.state()).tasks.find((t) => t.group?.groupId === group.id && t.schedule?.repeat);
    assert.ok(groupTpl, "group schedule created in group scope");
    assert.equal(groupTpl!.schedule?.byOwner, false);
    assert.equal((await emp.findTask(privTpl.id))?.schedule?.byOwner, undefined, "guest group schedule must never downgrade private owner template");

    await engine.groups.send(u1, group.id, { text: "@小A 每隔 45 分钟检查构建" });
    await waitReply(engine, group.id, "群内规则受保护，请到日程表编辑。");
    const groupConflictTurn = JSON.stringify(seen.at(-1)!.messages);
    assert.match(groupConflictTurn, /\[定时规则保护\]/);
    const groupTplAfter = (await emp.findTask(groupTpl!.id))!;
    assert.equal(groupTplAfter.schedule?.repeat?.kind === "interval" ? groupTplAfter.schedule.repeat.everyMinutes : 0, 20);
    assert.equal(groupTplAfter.scheduleAudit?.at(-1)?.action, "chat_overwrite_blocked");
  } finally { await close(); }
});

test("group chat task creation sets group atomically and spawned subtasks route delivery to group, not personal DM", async () => {
  const { store, engine, make, close } = await fixture();
  try {
    const a = await make("小A", "u1");
    const emp = await engine.employee.for(a);
    const dmChat = await emp.chat("u1");
    const group = await engine.groups.create(u1, { name: "研发群", users: ["u2"], employees: [a] });

    const changed: string[] = [];
    const origChanged = engine.groups.changed.bind(engine.groups);
    engine.groups.changed = (gid: string) => { changed.push(gid); origChanged(gid); };

    // Group chat direct creation sets task.group atomically inside execute() before taskLink
    const seen = script(engine, {
      [a]: [
        { calls: [{ id: "g-add", name: "employee_task_create", arguments: { instructions: "拆分迭代需求", dedupeKey: "iter-w52" } }] },
        "已接收迭代拆分任务。",
      ],
    });
    await engine.groups.send(u2 as any, group.id, { text: "@小A 拆分迭代需求" });
    await settleRuns(engine);
    assert.equal(seen.length, 2);
    const parent = (await emp.state()).tasks.find((t) => t.key === "iter-w52")!;
    assert.equal(parent.group?.groupId, group.id);
    assert.equal(parent.group?.byOwner, false);
    assert(changed.includes(group.id), "group_changed emitted on group chat task creation");

    // Simulate recurring child run in group spawning a follow-up task -> inherits group + schedule spawn metadata
    const childRunId = "t-sched-child";
    const childRunSession = await store.newSession({ employeeId: a, taskId: childRunId, ownerId: "u1", cwd: process.cwd() });
    await emp.update((state) => {
      state.tasks.push({
        ...parent,
        id: childRunId,
        key: "",
        status: "running",
        workSession: childRunSession.id,
        scheduleTemplateId: "tpl-group-1",
      });
    });
    emp.busy.set(childRunId, { computer: false, session: childRunSession.id });
    const config = await engine.config(), model = await engine.catalog.resolve(config, "fixture/model");
    const childTools = await Tools.create(engine, childRunSession, config, new AbortController().signal, () => {});
    const spawned = await childTools.execute(
      { id: "spawn-from-sched", name: "employee_task_create", arguments: { instructions: "需求 112 开发", dedupeKey: "story-112" } },
      model,
    );
    emp.busy.delete(childRunId);
    const subTask = (await emp.findTask(spawned.value.id))!;
    assert.equal(subTask.group?.groupId, group.id);
    assert.equal(subTask.group?.byOwner, false);
    assert.equal(subTask.spawnedFromScheduleTemplateId, "tpl-group-1");
    assert.equal(subTask.spawnDepth, 1);

    // Run spawned subtask to completion: delivery must go to group chat, NOT employee personal DM
    emp.runtime.run = async () => {
      await emp.execute(subTask.id, {
        action: "complete",
        deliverableRef: [],
        text: "已在测试分支实现需求 112 并通过单测。",
        summary: "需求 112 已完成开发与验证。",
      });
    };
    await emp.update((state) => { emp.task(state, subTask.id).status = "running"; });
    emp.busy.set(subTask.id, { computer: false, session: "" });
    await emp.run(emp.task(await emp.state(), subTask.id));

    const dmMsgs = await store.messages(dmChat.id);
    assert.equal(dmMsgs.length, 0, "spawned group subtask delivery must NEVER leak to employee personal DM");
    const grpMsgs = await groupMessages(engine, group.id);
    const deliveredMsg = grpMsgs.find((m) => m.delivery && m.tasks?.some((t) => t.id === subTask.id));
    assert.ok(deliveredMsg, "spawned group subtask delivers directly to group chat");
    assert.match(deliveredMsg!.text || "", /需求 112 已完成开发与验证/);
  } finally { await close(); }
});

test("late group routing replies cannot append or open sessions after cancellation", async t => {
  const { engine, store, close } = await fixture();
  t.after(close);
  const controller = new AbortController();
  const session = await store.newSession({ title: "hidden narrator" });
  await store.append(session.id, { role: "user", text: "first" });
  engine.providers.chat = async () => {
    controller.abort(Error("route timeout"));
    return { role: "assistant", calls: [{ id: "n", name: "route_message", arguments: { targets: ["A"] } }] };
  };
  await assert.rejects(narrate(engine, {
    session: session.id, current: true, setup: "group", members: [{ id: "a", name: "A", instruction: "" }],
    notes: async () => ({ carry: [], since: [] }), message: "late",
    open: async () => assert.fail("unexpected open"),
  }, controller.signal), /route timeout/);
  assert.equal((await store.messages(session.id)).length, 1);
});

test("group turn preserves full trigger & quoted messages up to 20000 chars and marks omitted count on long background messages", async (t) => {
  const { engine, store, make, close } = await fixture();
  t.after(close);
  const emp = await make("情报开发测试", "u1");
  const seen = script(engine, { [emp]: ["收到第一条", "收到第二条"] });
  const group = await engine.groups.create(u1, { name: "长消息测试群", employees: [emp] });

  // 1. Long trigger message (> 4000 chars, way past old 1500-char limit) arrives completely intact.
  const triggerTail = "DataBrain Agent：Your game data AI expert.";
  const longTrigger = `@情报开发测试 请逐字替换以下文案：\n${"文案条目示例说明。".repeat(450)}\n${triggerTail}`;
  assert(longTrigger.length > 4000, `expected > 4000 chars, got ${longTrigger.length}`);
  await engine.groups.send(u1, group.id, { text: longTrigger });
  await until(() => seen.length >= 1);
  await settle(engine);
  const firstPrompt = String(seen[0].messages.filter((m) => m.role === "user" && !m.runtime).at(-1)?.text || "");
  assert.ok(firstPrompt.includes(triggerTail), "trigger message tail must not be truncated");
  assert.ok(!firstPrompt.includes("已省略"), "trigger message must not have omitted marker");

  // 2. Seed an unrelated long background message (> 4000 chars) and a long message to be quoted later (> 4000 chars).
  const g = (await engine.groups.get(group.id))!;
  const bgTail = "BACKGROUND_ONLY_TAIL_MARKER";
  const longBg = `${"背景长文本。".repeat(750)}${bgTail}`; // 4500 + 27 chars
  await store.append(g.session, { role: "user", text: longBg, author: { kind: "user", id: u1.id, name: "alice" }, hop: 0 });
  const quotedTail = "QUOTED_FULL_TAIL_MARKER";
  const longQuoted = `${"被引用长文案。".repeat(650)}${quotedTail}`; // 4550 + 23 chars
  const quotedRow = await store.append(g.session, { role: "user", text: longQuoted, author: { kind: "user", id: u1.id, name: "alice" }, hop: 0 });

  // Send a follow-up quoting the long message.
  await engine.groups.send(u1, group.id, {
    text: "@情报开发测试 按我引用的这条完整文案处理",
    quote: { seq: quotedRow.seq!, role: "user", author: { kind: "user", id: u1.id, name: "alice" }, text: longQuoted.slice(0, 80) },
  });
  await until(() => seen.length >= 2);
  await settle(engine);
  const secondPrompt = String(seen[1].messages.filter((m) => m.role === "user" && !m.runtime).at(-1)?.text || "");
  assert.ok(secondPrompt.includes(quotedTail), "explicitly quoted message must arrive completely intact");
  assert.ok(!secondPrompt.includes(bgTail), "unrelated long background message is still bounded at 4000 chars");
  const expectedOmitted = [...longBg].length - 4000;
  assert.ok(secondPrompt.includes(`…（已省略 ${expectedOmitted} 字）`), `background truncation must explicitly state omitted char count (${expectedOmitted})`);
});

const createWork = (instructions: string, dedupeKey?: string, extra = {}) => ({
  calls: [{ id: "create", name: "employee_task_create", arguments: { instructions, ...(dedupeKey ? { dedupeKey } : {}), ...extra } }],
});
const resumeWork = (taskId: string) => ({
  calls: [{ id: "resume", name: "employee_task_manage", arguments: { taskId, request: { command: "resume", supplement: "补充样本范围" } } }],
});

test("group dispatch: a task receipt stays readable without waking or authorizing another employee", async () => {
  const { engine, make, close, store } = await fixture();
  try {
    const a = await make("蓝鲸", u1.id), b = await make("雪松", u1.id);
    const group = await engine.groups.create(u1, { name: "样例一", employees: [a, b] });
    const seen = script(engine, {
      [a]: [createWork("只出方案，不执行"), "正在规划"],
      [b]: [createWork("制作补丁"), "看到回执"],
    });
    await engine.groups.send(u1, group.id, { text: "@蓝鲸 请只出开发方案，禁止修改环境" });
    await waitReply(engine, group.id, "正在规划");
    const [task] = (await (await engine.employee.for(a)).state()).tasks;
    await engine.groups.post(task.group!, a, { role: "assistant", delivery: true, text: "部分交付，@雪松 建议单独制作补丁", tasks: [{ id: task.id, title: "规划", status: "approval" }] }, true);
    await settle(engine);
    assert(!seen.some(s => s.employeeId === b));
    assert.match((await groupMessages(engine, group.id)).at(-1)!.text!, /@雪松/);
    assert.equal((await store.employeeGroupTasks(group.id, b)).length, 0);
  } finally { await close(); }
});

test("group dispatch: a rejected cross-bot resume or successful teammate supplement cannot be replaced by create", async () => {
  const { engine, make, close, store } = await fixture();
  try {
    const a = await make("蓝鲸", u1.id), b = await make("雪松", u1.id);
    const group = await engine.groups.create(u1, { name: "样例二", users: [u2.id, u3.id], employees: [a, b] });
    script(engine, { [a]: [createWork("核验样本", "sample"), "核验中"] });
    await engine.groups.send(u2, group.id, { text: "@蓝鲸 请核验样本" });
    await waitReply(engine, group.id, "核验中");
    const [task] = (await (await engine.employee.for(a)).state()).tasks;
    script(engine, {
      intent: [
        { intent: "manage", teamwork: false, reason: "补充已有任务" },
        { intent: "manage", teamwork: false, reason: "继续已有任务" },
      ],
      [b]: [resumeWork(task.id), createWork("另做核验", "sample"), "跨成员尝试结束"],
      [a]: [resumeWork(task.id), createWork("新建后续", "different", { parentTaskId: task.id, relation: "follow_up" }), createWork("重派核验"), "跨用户尝试结束"],
    });
    await engine.groups.send(u2, group.id, { text: "@雪松 请补充核验样本" });
    await waitReply(engine, group.id, "跨成员尝试结束");
    await engine.groups.send(u3, group.id, { text: "@蓝鲸 请继续核验样本" });
    await waitReply(engine, group.id, "跨用户尝试结束");
    const updated = await (await engine.employee.for(a)).findTask(task.id);
    assert.match(updated?.answer || "", /补充样本范围/);
    assert.equal(updated?.group?.requester.id, u2.id);
    assert.deepEqual((await store.employeeGroupTasks(group.id)).map(row => row.id), [task.id]);
  } finally { await close(); }
});

test("group dispatch: empty or invented narrator targets do not start member turns", async () => {
  const { engine, make, close, store } = await fixture();
  try {
    const a = await make("蓝鲸", u1.id);
    const group = await engine.groups.create(u1, { name: "样例三", employees: [a] });
    const seen = script(engine, { narrator: [{ targets: [], reason: "闲聊" }, { targets: ["蓝鲸B"], reason: "猜测" }], [a]: [createWork("无关工作"), "一", "二"] });
    for (const text of ["大家辛苦了", "天气不错"]) {
      const sent = await engine.groups.send(u1, group.id, { text });
      await until(async () => (await engine.groups.get(group.id))?.narrator?.seq === sent.seq);
      await settle(engine);
    }
    assert.equal(seen.length, 0);
    assert.equal((await store.employeeGroupTasks(group.id)).length, 0);
  } finally { await close(); }
});

test("group dispatch: status binds to the requester's actual work, only a supplement resumes it", async () => {
  const { engine, store, make, close } = await fixture();
  try {
    const a = await make("云雀", u1.id), b = await make("云雀二号", u1.id);
    const room = await engine.groups.create(u1, { name: "样例四", users: [u2.id], employees: [a, b] });
    script(engine, {
      narrator: [{ targets: [b], intent: "work", reason: "擅长制表" }],
      intent: [{ intent: "chat", teamwork: false, reason: "打招呼" }],
      [a]: ["你好"],
      [b]: [createWork("核验演示看板"), "已接收"],
    });
    const first = await engine.groups.send(u2, room.id, { text: "请只读验收演示看板，检查图表" });
    await waitReply(engine, room.id, "已接收");
    assert.equal(narrated[0].setup.热心市民[1].ID, b);
    const employee = await engine.employee.for(b);
    const [task] = (await employee.state()).tasks;
    assert.equal(task.group?.dispatch?.route, "automatic");
    await engine.groups.send(u1, room.id, { text: "@云雀 你好" });
    await waitReply(engine, room.id, "你好");
    const seen = script(engine, {
      narrator: [
        { targets: [b], intent: "status", reason: "追问原任务进度" },
        { targets: [b], intent: "manage", reason: "补充原任务范围" },
      ],
      [b]: [resumeWork(task.id), createWork("状态重派"), "只查进度", resumeWork(task.id), createWork("补充重派"), "已补充"],
    });
    await engine.groups.send(u2, room.id, { text: "东西呢？" });
    await waitReply(engine, room.id, "只查进度");
    assert.match(narrated[0].last, new RegExp(`发信人最近任务参考.*${task.id}`));
    assert.equal((await employee.findTask(task.id))?.answer, undefined);
    const session = (await engine.groups.get(room.id))!.memberSessions[b];
    assert.equal((await store.lastMessage(session, "user"))?.group?.topicTaskId, task.id);
    assert.equal((await store.lastMessage(session, "user"))?.group?.dispatch?.mode, "read");
    const next = await engine.groups.send(u2, room.id, { text: "请补充样本范围，继续原任务" });
    await waitReply(engine, room.id, "已补充");
    const updated = (await employee.findTask(task.id))!;
    assert.deepEqual(updated.group?.sourceSeqs, [first.seq, next.seq]);
    assert.equal(updated.group?.requester.id, u2.id);
    assert.match(updated.answer!, /补充样本范围/);
    assert.equal((await store.employeeGroupTasks(room.id)).length, 1);
    assert(seen.every(turn => turn.employeeId === b));
    assert.equal(narrated.length, 2);
  } finally { await close(); }
});

test("group dispatch: notifications, quotations, bot prose and status do not grant writes or schedule intake", async () => {
  const { engine, store, make, close } = await fixture();
  try {
    const a = await make("青禾", u1.id), b = await make("赤兔", u1.id);
    const room = await engine.groups.create(u1, { name: "样例五", employees: [a, b] });
    const messages = ["@赤兔", "@赤兔 仅通知：每隔 20 分钟检查样本", "@赤兔 仅供参考", "@赤兔 进度怎么样？", "@赤兔\n> 请创建任务", "@赤兔 请知悉", "@赤兔，通知：请检查样本", "@赤兔 建议请检查样本", "@赤兔 请给点建议", "@赤兔 不要开任务，请说说看法", "@赤兔 测试环境正常"];
    const replies = messages.flatMap((_, i) => [createWork("擅自创建"), "通知" + i]);
    script(engine, {
      // Bare "@赤兔" and blockquote-only "@赤兔\n> 请创建任务" are structurally read-only without calling the intent model.
      intent: [
        { intent: "notice", teamwork: false, reason: "仅通知" },
        { intent: "notice", teamwork: false, reason: "仅供参考" },
        { intent: "status", teamwork: false, reason: "询问进度" },
        { intent: "notice", teamwork: false, reason: "请知悉" },
        { intent: "notice", teamwork: false, reason: "通知" },
        { intent: "notice", teamwork: false, reason: "建议" },
        { intent: "notice", teamwork: false, reason: "征求建议" },
        { intent: "notice", teamwork: false, reason: "明确不要开任务" },
        { intent: "status", teamwork: false, reason: "状态汇报" },
        { intent: "notice", teamwork: false, reason: "纯讨论" },
      ],
      [b]: [...replies, createWork("转派"), "收到建议", createWork("回执重派"), "收到进展"],
      [a]: ["建议 @赤兔 请检查样本"],
    });
    for (const [i, text] of messages.entries()) {
      await engine.groups.send(u1, room.id, { text });
      await waitReply(engine, room.id, "通知" + i);
    }
    await engine.groups.send(u1, room.id, { text: "@青禾 讨论一下" });
    await waitReply(engine, room.id, "收到建议");
    assert.equal(intentJudged.length, 10, "bare mention and blockquote-only message bypass the intent model structurally");
    await engine.groups.post({ groupId: room.id, name: room.name, requester: { kind: "user", id: u1.id, name: "alice" }, byOwner: true, hop: 1 },
      a, { role: "assistant", text: "@赤兔 请执行后续检查", progress: true }, false);
    await settle(engine);
    assert.equal((await groupMessages(engine, room.id)).at(-1)?.text, "@赤兔 请执行后续检查");
    assert.deepEqual((await store.employeeGroupTasks(room.id)).map(row => JSON.parse(row.data).group.dispatch), []);
  } finally { await close(); }
});

test("group dispatch: exact names and IDs, policy applies to automatic dispatch and survives renaming", async () => {
  const { engine, store, make, close } = await fixture();
  try {
    const a = await make("蓝鲸", u1.id), b = await make("蓝鲸A", u1.id);
    const room = await engine.groups.create(u1, { name: "样例六", users: [u2.id], employees: [a, b], bulletin: "禁止自动派给 @蓝鲸A" });
    assert.deepEqual(room.bulletinManualIds, [b]);
    await assert.rejects(engine.groups.update(u2, room.id, { manualOnlyEmployeeIds: [a] }), /群主/);
    await assert.rejects(engine.groups.update(u1, room.id, { manualOnlyEmployeeIds: ["missing"] }), /群内/);
    await (await engine.employee.for(b)).control({ action: "settings", name: "新蓝鲸" });
    const seen = script(engine, { narrator: [{ targets: [b], reason: "擅长" }, { targets: [a], reason: "合适" }, { targets: [a], reason: "首选" }],
      [a]: [createWork("自动核验"), "可自动"], [b]: [createWork("人工核验"), "已点名"] });
    await engine.groups.send(u2, room.id, { text: "@蓝鲸AA 请核验" });
    await engine.groups.send(u2, room.id, { text: "请检查样本一" });
    await until(() => narrated.length === 1);
    await settle(engine);
    assert.equal(seen.length, 0);
    await engine.groups.send(u2, room.id, { text: "请检查样本二" });
    await waitReply(engine, room.id, "可自动");
    await engine.groups.update(u1, room.id, { manualOnlyEmployeeIds: [a] });
    await engine.groups.send(u2, room.id, { text: "请检查样本三" });
    await until(() => narrated.length === 3);
    await settle(engine);
    await engine.groups.send(u2, room.id, { text: "@{" + b + "} 请检查样本四" });
    await waitReply(engine, room.id, "已点名");
    assert.deepEqual((await store.employeeGroupTasks(room.id)).map(row => [row.employee, JSON.parse(row.data).group.dispatch.route]), [[a, "automatic"], [b, "mention"]]);
    assert.deepEqual(parseMentions("@蓝鲸A @蓝鲸AA @蓝鲸", [{ id: a, name: "蓝鲸" }, { id: b, name: "蓝鲸A" }]).map(m => m.id), [b, a]);
  } finally { await close(); }
});

test("group dispatch: structured teamwork is scoped to the human assignment and cannot fan out from a receipt", async () => {
  const { engine, store, make, close } = await fixture();
  try {
    const a = await make("主笔", u1.id), b = await make("副手", u1.id), c = await make("审稿", u1.id);
    const group = await engine.groups.create(u1, { name: "虚构编辑部", employees: [a, b, c], users: [u2.id], manualOnlyEmployeeIds: [c] });
    const delegate = (id: string, taskId?: string) => ({ calls: [{ id: "hand", name: "employee_task_delegate", arguments: { targetEmployeeId: id, ...(taskId ? { taskId } : {}), instructions: "请核对图例" } }] });
    script(engine, {
      intent: [{ intent: "work", teamwork: true, reason: "用户要求分工协作" }],
      [a]: [createWork("整理主文", "draft"), delegate(c), delegate(b), delegate(b), "整理主文中", delegate(b), createWork("另开任务"), "看到校对结果"],
      [b]: [createWork("核对图例", "draft"), "核对中"],
    });
    const root = await engine.groups.send(u2, group.id, { text: "@主笔 请分工协作整理稿件和核对图例" });
    await waitReply(engine, group.id, "整理主文中");
    await waitReply(engine, group.id, "核对中");
    const [task] = (await (await engine.employee.for(b)).state()).tasks;
    assert.equal(task.group?.requester.kind, "employee");
    assert.equal(task.group?.requester.id, a);
    assert.equal(task.group?.dispatch?.requestSeq, root.seq);
    assert.equal(task.group?.byOwner, false);
    assert.equal((await groupMessages(engine, group.id)).filter(m => m.groupEvent === "delegation").length, 1);
    await engine.groups.post(task.group!, b, { role: "assistant", delivery: true, text: "完成校对" }, true);
    await waitReply(engine, group.id, "看到校对结果");
    script(engine, {
      intent: [{ intent: "manage", teamwork: true, reason: "用户要求委派补充" }],
      [a]: [delegate(b, task.id), "已转达补充"],
      [b]: [resumeWork(task.id), createWork("不应重派"), "已收到补充"],
    });
    await engine.groups.send(u1, group.id, { text: "@主笔 请委派副手继续核对图例并补充样本范围" });
    await waitReply(engine, group.id, "已转达补充");
    await waitReply(engine, group.id, "已收到补充");
    const updated = await (await engine.employee.for(b)).findTask(task.id);
    assert.equal(updated?.group?.requester.id, a);
    assert.match(updated?.answer || "", /补充样本范围/);
    assert.deepEqual((await store.employeeGroupTasks(group.id)).map(row => row.employee).sort(), [a, b].sort());
  } finally { await close(); }
});

test("group dispatch: concurrent client and tool retries, edited payloads and restart keep a single durable assignment", async t => {
  const dir = await mkdtemp(join(tmpdir(), "vega-dispatch-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "dispatch.sqlite");
  const { engine, store, make, close } = await fixture(file);
  const a = await make("青禾", u1.id);
  const b = await make("雪松", u1.id);
  const room = await engine.groups.create(u1, { name: "重试", employees: [a, b] });
  const message = { text: "@青禾 请整理账目", clientMessageId: "request-0000000001" };
  let taskId = "";
  try {
    const seen = script(engine, { [a]: [createWork("整理账目", "ledger"), "整理中"], [b]: [resumeWork("unknown"), createWork("重试错误"), "已拒绝"] });
    const results = await Promise.all(Array.from({ length: 5 }, () => engine.groups.send(u1, room.id, message)));
    await waitReply(engine, room.id, "整理中");
    assert.equal(new Set(results.map(r => r.seq)).size, 1);
    assert.equal(seen.length, 2);
    const [row] = await store.employeeGroupTasks(room.id, a);
    taskId = row.id;
    const task = JSON.parse(row.data);
    assert.equal(task.group.dispatch.requestSeq, results[0].seq);
    assert.equal(task.chatSource.session, (await engine.groups.get(room.id))!.memberSessions[a]);
    await assert.rejects(engine.groups.send(u1, room.id, { ...message, text: "@青禾 请导出报表" }), { statusCode: 409 });
    await engine.groups.send(u1, room.id, { text: "@雪松 请核验数据" });
    await waitReply(engine, room.id, "已拒绝");
    assert.equal((await store.employeeGroupTasks(room.id)).length, 1);
  } finally { await close(); }

  const reopened = await Store.open(file);
  const next = await Engine.create(reopened, new Catalog(reopened, new Subscriptions(reopened, "")), new Chrome(reopened, new ChromeBridge(), ""));
  next.employee.closed = true;
  try {
    assert.equal((await next.groups.send(u1, room.id, message)).duplicate, true);
    const sessions = (await next.groups.get(room.id))!.memberSessions;
    const config = await next.config(), model = await next.catalog.resolve(config, "fixture/model");
    const invoke = async (id: string, key?: string) => {
      const tools = await Tools.create(next, await reopened.session(sessions[id]), config, new AbortController().signal, () => {});
      try { return await tools.execute(createWork("改写的工具指令", key).calls[0], model); }
      finally { await tools.close(); }
    };
    const results = await Promise.all([invoke(a, "other"), invoke(a), invoke(a, "ledger")]);
    assert(results.every(result => result.value.exists === true && result.value.id === taskId));
    assert.equal(results.filter(result => result.value.pendingAdded).length, 1);
    assert.equal(results.filter(result => result.value.duplicate).length, 2);
    const employee = await next.employee.for(a);
    assert.equal((await employee.findTask(taskId))!.revision, 1, "concurrent retries record only one pending input");
    await employee.updateTask(taskId, t => { t.status = "stopped"; });
    const retryTools = await Tools.create(next, await reopened.session(sessions[a]), config, new AbortController().signal, () => {});
    try {
      const late = await retryTools.execute(createWork("过期重试").calls[0], model);
      assert.equal(late.value.pendingAdded, false);
      assert.equal((await employee.findTask(taskId))!.revision, 1);
    } finally { await retryTools.close(); }
    await assert.rejects(invoke(b), /不能另建任务/);
    assert.deepEqual((await reopened.employeeGroupTasks(room.id)).map(row => row.id), [taskId]);
  } finally { await next.close(); await reopened.close(); }
});

test("group dispatch: concurrent explicit requests stay independent with either historical profile value", async () => {
  const { engine, store, make, close } = await fixture();
  try {
    const a = await make("青禾", u1.id);
    const employee = await engine.employee.for(a);
    const room = await engine.groups.create(u1, { name: "并发", employees: [a], users: [u2.id] });
    for (const enabled of [false, true]) {
      await employee.updateProfile(p => { p.useNewScheduler = enabled; });
      const key = "parallel-" + enabled;
      const replies = [1, 2].flatMap(i => [createWork("整理资料", key), "处理" + enabled + i]);
      script(engine, { [a]: replies });
      const [one, two] = await Promise.all([u1, u2].map((user, i) => engine.groups.send(user, room.id, { text: "@青禾 请整理资料" + i, clientMessageId: "parallel-sender-" + enabled })));
      await waitReply(engine, room.id, "处理" + enabled + 2);
      const tasks = (await employee.state()).tasks.filter(t => t.key === key);
      assert.deepEqual(tasks.map(t => [t.group!.requester.id, t.group!.dispatch?.requestSeq]).sort(), [[u1.id, one.seq], [u2.id, two.seq]]);
    }
    script(engine, { [a]: [createWork("独立请求", "parallel-true"), "独立处理"] });
    await engine.groups.send(u1, room.id, { text: "/new @青禾 请重新整理资料" });
    await waitReply(engine, room.id, "独立处理");
    assert.equal((await store.employeeGroupTasks(room.id)).length, 5);
  } finally { await close(); }
});

test("group dispatch: a single explicit source raced across tool instances commits only once, including chained retries", async () => {
  const { engine, store, make, close } = await fixture();
  try {
    const a = await make("青禾", u1.id);
    const room = await engine.groups.create(u1, { name: "工具并发", employees: [a] });
    const employee = await engine.employee.for(a);
    script(engine, { [a]: ["准备处理", "准备后续"] });
    await engine.groups.send(u1, room.id, { text: "@青禾 请检查草图" });
    await waitReply(engine, room.id, "准备处理");
    const session = await store.session((await engine.groups.get(room.id))!.memberSessions[a]);
    const config = await engine.config(), model = await engine.catalog.resolve(config, "fixture/model");
    const race = async (parentTaskId?: string) => {
      const results = await Promise.all(["sketch", undefined, "some-other-key"].map(async key => {
        const tools = await Tools.create(engine, session, config, new AbortController().signal, () => {});
        try { return await tools.execute(createWork("检查草图", key, parentTaskId ? { parentTaskId, relation: "follow_up" } : {}).calls[0], model); }
        finally { await tools.close(); }
      }));
      assert.equal(new Set(results.map(r => r.value.id)).size, 1);
      assert.equal(results.filter(r => !r.value.exists).length, 1);
      return results[0].value.id;
    };
    const parent = await race();
    await employee.updateTask(parent, task => { task.status = "done"; });
    await engine.groups.send(u1, room.id, { text: "请基于草图制作附录", taskRefs: [{ id: parent, intent: "follow_up" }] });
    await waitReply(engine, room.id, "准备后续");
    const child = await race(parent);
    assert.notEqual(child, parent);
    assert.equal((await employee.findTask(child))?.parentId, parent);
    assert.equal((await store.employeeGroupTasks(room.id)).length, 2);
  } finally { await close(); }
});

test("group dispatch: advice alone cannot answer a waiting task, a direct human answer still can", async () => {
  const { engine, make, close } = await fixture();
  try {
    const a = await make("青禾", u1.id);
    const room = await engine.groups.create(u1, { name: "温室", employees: [a] });
    script(engine, { [a]: [createWork("核对开放时间"), "我会核对值班表。"] });
    await engine.groups.send(u1, room.id, { text: "@青禾 请核对开放时间" });
    await waitReply(engine, room.id, "我会核对值班表。");
    const employee = await engine.employee.for(a);
    const [task] = (await employee.state()).tasks;
    await employee.update(s => { Object.assign(employee.task(s, task.id), { status: "waiting", waiting: "查哪个入口？" }); });
    const answer = { calls: [{ id: "answer", name: "employee_task_manage", arguments: {
      taskId: task.id, request: { command: "answer", answer: "南门" },
    } }] };
    script(engine, {
      intent: [
        { intent: "notice", teamwork: false, reason: "仅征求建议，不是回答问题" },
        { intent: "answer", teamwork: false, reason: "直接回答等待中的提问" },
      ],
      [a]: [answer, "建议查南门。", answer, "我会核对南门。"],
    });
    await engine.groups.send(u1, room.id, { text: "请给点建议", topicTaskId: task.id });
    await waitReply(engine, room.id, "建议查南门。");
    assert.equal((await employee.findTask(task.id))!.status, "waiting");
    await engine.groups.send(u1, room.id, { text: "南门", topicTaskId: task.id });
    await waitReply(engine, room.id, "我会核对南门。");
    assert.match((await employee.findTask(task.id))!.answer!, /南门/);
  } finally { await close(); }
});

test("group dispatch: URL followed by Chinese text is preserved, and model intent unlocks colloquial work requests without word lists", async () => {
  // 1. Regression for URL regex swallowing glued Chinese text.
  const glued = "https://databrain.intlgame.com/v2/intelligence/topCharts/pcConsoleGames/gamesDetails/ccde76b4ca6bd8984be8400330539bf61/overview。。。这个为啥正式环境跳转的是空页面，明明是有数据的";
  assert.equal(requestText(glued), "。。。这个为啥正式环境跳转的是空页面,明明是有数据的");
  assert.equal(requestText("https://example.com/@fake 请看下"), "请看下");
  assert.equal(requestText("https://example.com/overview，为啥没数据"), ",为啥没数据");
  assert.equal(hasActionableBody({ role: "user", text: "@赤兔" }), false);
  assert.equal(hasActionableBody({ role: "user", text: "@赤兔\n> 请创建任务" }), false);
  assert.equal(hasActionableBody({ role: "user", text: "@情报产品 https://databrain.intlgame.com/v2/test" }), true);
  assert.equal(hasActionableBody({ role: "user", text: "@情报产品 「新建任务去查」" }), true);

  // 2. End-to-end group flows that previously failed under hardcoded keyword whitelists.
  const { engine, store, make, close } = await fixture();
  try {
    const a = await make("情报产品", u1.id);
    const b = await make("协作者", u1.id);
    const group = await engine.groups.create(u1, { name: "产品调研群", users: [u2.id], employees: [a, b] });

    // (a) Non-@ glued URL + colloquial question -> narrator returns intent=work -> task created!
    script(engine, {
      narrator: [
        { targets: [a], intent: "work", teamwork: false, reason: "贴出链接咨询空页面原因，属调研需求" },
        { targets: [a], intent: "work", teamwork: false, reason: "用户下达新建任务去查" },
      ],
      [a]: [createWork("调研空页面原因"), "已开调研任务", createWork("新建任务排查小时级CCU"), "已建小时CCU任务"],
    });
    await engine.groups.send(u2, group.id, { text: glued });
    await waitReply(engine, group.id, "已开调研任务");
    await engine.groups.send(u1, group.id, { text: "新建任务去查" });
    await waitReply(engine, group.id, "已建小时CCU任务");
    assert.equal((await store.employeeGroupTasks(group.id, a)).length, 2);

    // (b) Explicit @mention: "定位清楚" / "go on" -> model intent=work; "能开任务吗？" -> model intent=status (read-only);
    // per-member override "@情报产品 排查问题 抄送 @协作者" -> a gets work, b gets notice (read-only).
    script(engine, {
      intent: [
        { intent: "work", teamwork: false, reason: "用户催促继续定位问题" },
        { intent: "status", teamwork: false, reason: "仅询问是否能开任务" },
        { intent: "work", members: [{ id: a, intent: "work" }, { id: b, intent: "notice" }], teamwork: false, reason: "主责排查，另一人仅抄送" },
        { rawText: '```json\n{"intent":"work","teamwork":false,"reason":"JSON文本兼容"}\n```' },
        new Error("transient classifier outage"),
      ],
      [a]: [
        createWork("继续定位小时级CCU"), "已继续定位",
        createWork("不应建单"), "可以开任务，你想查哪项？",
        createWork("主责排查登录异常"), "我来排查",
        createWork("JSON回退建单"), "兼容已建单",
        createWork("分类器异常兜底建单"), "兜底已建单",
      ],
      [b]: [createWork("抄送不应建单"), "收到抄送"],
    });
    await engine.groups.send(u1, group.id, { text: "@情报产品 go on" });
    await waitReply(engine, group.id, "已继续定位");
    assert.ok(intentJudged[0].payload.最近群消息.length > 0, "intent classifier receives recent conversation context");

    await engine.groups.send(u1, group.id, { text: "@情报产品 能开任务吗？" });
    await waitReply(engine, group.id, "可以开任务，你想查哪项？");

    await engine.groups.send(u1, group.id, { text: "@情报产品 定位登录异常 抄送 @协作者" });
    await waitReply(engine, group.id, "我来排查");
    await waitReply(engine, group.id, "收到抄送");
    assert.equal((await store.employeeGroupTasks(group.id, b)).length, 0, "CC member stays read-only");

    // Soft JSON parsing & transient classifier failure fallback never falsely lock explicit user requests read-only.
    await engine.groups.send(u1, group.id, { text: "@情报产品 把这个问题查透" });
    await waitReply(engine, group.id, "兼容已建单");
    await engine.groups.send(u1, group.id, { text: "@情报产品 定位一下为什么没数据" });
    await waitReply(engine, group.id, "兜底已建单");
    assert.equal((await store.employeeGroupTasks(group.id, a)).length, 6);
  } finally { await close(); }
});

for (const modern of [false, true]) test("group dispatch: coordinator processes split work with legacy flag " + modern, async () => {
  const { engine, store, make, close } = await fixture();
  try {
    await store.run("UPDATE web_users SET role='admin' WHERE id=?", u1.id);
    const bot = await make("青禾", u1.id), employee = await engine.employee.for(bot);
    await employee.control({ action: "settings", useNewScheduler: modern }, undefined, true, undefined,
      { source: "ui_control", actorId: u1.id });
    const group = await engine.groups.create(u1, { name: "交付", users: [u2.id, u3.id], employees: [bot] });
    const frontend = "从 web-base 改下载页面", backend = "从 api-base 实现明细接口";
    const part = (id: string, text: string) => ({ id, name: "employee_task_create",
      arguments: { instructions: text, workKind: "coding", title: id, dedupeKey: id } });
    script(engine, { [bot]: [
      { calls: [part("web", frontend), part("api", backend)] },
      { calls: [part("retry", backend)] }, "已记录",
    ] });
    const sent = await engine.groups.send(u2, group.id, { text: "@青禾 同一需求修改页面和明细接口，两仓一起验收" });
    await waitReply(engine, group.id, "已记录");
    const session = (await engine.groups.get(group.id))!.memberSessions[bot];
    const rows = await store.messages(session);
    assert.match(rows.find(m => m.role === "user")!.text!, /同一需求只建一张任务卡/);
    const receipts = rows.filter(m => m.role === "tool").map(m => m.text).join("\n");
    assert.match(receipts, /"pendingAdded":\s*true/);
    assert.match(receipts, /"duplicate":\s*true/);
    const tasks = (await employee.state()).tasks;
    assert.equal(tasks.length, 1);
    const [task] = tasks;
    assert.equal(task.supplementPending, true);
    assert.equal(task.revision, 1);
    assert.match(task.answer, /同一需求待办/);
    for (const item of [frontend, backend]) assert.equal((task.text + task.answer).split(item).length, 2);
    await employee.updateTask(task.id, t => { t.status = "deferred"; t.nextCheckAt = Date.now() + 30000; });
    script(engine, { narrator: [{ targets: [bot], intent: "manage", reason: "补充联调条件" }],
      [bot]: [resumeWork(task.id), "已追加"] });
    const follow = await engine.groups.send(u3, group.id, { text: "这次联调请补充样本范围" });
    await waitReply(engine, group.id, "已追加");
    assert.match(narrated[0].last, new RegExp("群内共享任务参考.*" + task.id));
    const latest = (await store.lastMessage(session, "user"))!;
    assert.equal(latest.group?.dispatch?.taskId, task.id);
    const current = (await employee.findTask(task.id))!;
    assert.equal(current.group?.requester.id, u2.id);
    assert.deepEqual(current.group?.sourceSeqs, [sent.seq, follow.seq]);
    assert.match(current.answer, /补充样本范围/);
    assert.equal(current.status, "queued");
    await employee.updateTask(task.id, t => { t.status = "running"; });
    employee.busy.set(task.id, { computer: false, session: "" });
    engine.providers.chat = async () => ({ role: "assistant", calls: [
      { id: "ask", name: "task_ask_user", arguments: { question: "请选择联调数据集" } },
    ] });
    try { await employee.run((await employee.findTask(task.id))!); } finally { employee.busy.clear(); }
    const ran = (await employee.findTask(task.id))!;
    assert.ok(ran.workSession, ran.error);
    assert.equal((await store.session(ran.workSession)).asyncCoordinator, true);
    const input = (await store.messages(ran.workSession)).find(m => m.role === "user")!;
    for (const item of [frontend, backend, "补充样本范围", "两仓一起验收"]) assert.ok(input.text!.includes(item), item);
    assert.match(input.text!, /多项范围用 task_brief/);
    assert.equal(ran.supplementPending, false);
    assert.equal((await store.employeeGroupTasks(group.id)).length, 1);
  } finally { await close(); }
});

test("an imperative work turn can supplement only the recent live task, never stop it or bypass /new", async () => {
  const { engine, make, close } = await fixture();
  try {
    const bot = await make("青禾", u1.id), employee = await engine.employee.for(bot);
    const room = await engine.groups.create(u1, { name: "接力", users: [u2.id, u3.id], employees: [bot] });
    script(engine, { [bot]: [createWork("核验导出"), "已派单"] });
    await engine.groups.send(u2, room.id, { text: "@青禾 核验导出" });
    await waitReply(engine, room.id, "已派单");
    const [task] = (await employee.state()).tasks;
    await employee.updateTask(task.id, t => { t.status = "deferred"; });
    const stop = { calls: [{ id: "stop", name: "employee_task_manage", arguments: { taskId: task.id, request: { command: "stop" } } }] };
    const grant = { intent: "work", reason: "执行开发指令" };
    const seen = script(engine, { intent: [grant, grant], [bot]: [stop, resumeWork(task.id), createWork("重复派发"), "已补充", resumeWork(task.id), "另起请求"] });
    await engine.groups.send(u3, room.id, { text: "@青禾 导出增加样本范围并联调" });
    await waitReply(engine, room.id, "已补充");
    assert.ok(seen.some(turn => turn.messages.some(m => m.role === "tool" && m.callId === "stop" && m.error)));
    const updated = (await employee.findTask(task.id))!;
    assert.equal(updated.status, "queued");
    assert.match(updated.answer, /补充样本范围/);
    assert.equal(updated.group?.requester.id, u2.id);
    assert.equal((await employee.state()).tasks.length, 1);
    await engine.groups.send(u3, room.id, { text: "/new @青禾 新建另一个项目" });
    await waitReply(engine, room.id, "另起请求");
    assert.equal((await employee.findTask(task.id))!.revision, updated.revision);
  } finally { await close(); }
});

test("group dispatch: deleting a task never deadlocks follow-up in manage mode or wrongly attaches to an unrelated completed chain", async () => {
  const { engine, store, make, close } = await fixture();
  try {
    const bot = await make("情报开发测试", u1.id), employee = await engine.employee.for(bot);
    const group = await engine.groups.create(u1, { name: "情报迭代", users: [u2.id], employees: [bot] });

    // 1. u1 completed an earlier task chain (#3 首页 Hover 浮窗 7 项 UI 调整) and also has an old stopped task.
    script(engine, {
      intent: [{ intent: "work", teamwork: false, reason: "UI调整" }],
      [bot]: [createWork("首页 Hover 浮窗 7 项 UI 调整"), "已开 Hover 调整任务"],
    });
    await engine.groups.send(u1, group.id, { text: "@情报开发测试 首页 Hover 浮窗 7 项 UI 调整" });
    await waitReply(engine, group.id, "已开 Hover 调整任务");
    const hoverTask = (await employee.state()).tasks[0]!;
    await employee.update((s) => {
      Object.assign(employee.task(s, hoverTask.id), {
        status: "done",
        title: "首页 Hover 浮窗 7 项 UI 调整",
        summary: "7 项调整已交付",
        deliverable: "Hover 浮窗 7 项 UI 调整完整交付报告",
        finishedAt: Date.now() - 60_000,
      });
      s.tasks.push({
        ...hoverTask,
        id: "t-old-stopped-unrelated",
        title: "PCConsole 公司榜单 Alinea 数据源",
        text: "PCConsole 公司榜单 Alinea 数据源",
        status: "stopped",
        createdAt: Date.now() - 86_400_000 * 11,
        finishedAt: Date.now() - 86_400_000 * 11,
      });
    });
    await engine.groups.post(
      hoverTask.group!,
      bot,
      { role: "assistant", delivery: true, text: "**已交付**\n\n7 项调整已交付", tasks: [{ id: hoverTask.id, title: hoverTask.title!, status: "done" }] },
      false,
    );

    // 2. u2 (chen.lv) creates a new bug-report plan task, then the task is deleted.
    script(engine, {
      intent: [{ intent: "work", teamwork: false, reason: "看bug报告" }],
      [bot]: [createWork("只读排查 bug 报告"), "报告我打开了，先按只读方式排查"],
    });
    await engine.groups.send(u2, group.id, { text: "@情报开发测试 看下这个 bug 报告 https://databrain-pre.intlgame.com/vega/preview/html/hp-bug1" });
    await waitReply(engine, group.id, "报告我打开了，先按只读方式排查");
    const deletedPlan = (await employee.state()).tasks.find((t) => t.id !== hoverTask.id && t.id !== "t-old-stopped-unrelated")!;
    await employee.updateTask(deletedPlan.id, (t) => { t.status = "stopped"; });
    await employee.control({ action: "remove", id: deletedPlan.id });
    assert.equal(await employee.findTask(deletedPlan.id), undefined);

    // 3. u1 sends "@情报开发测试 修复这个 <url>" — even if classifier still guesses intent="manage",
    // host must degrade manage -> independent work, NOT deadlock and NOT inherit hoverTask (#3).
    const seen = script(engine, {
      intent: [{ intent: "manage", teamwork: false, reason: "误判为继续原任务" }],
      [bot]: [createWork("修复预览页 bug"), "已开独立修复任务"],
    });
    await engine.groups.send(u1, group.id, { text: "@情报开发测试 修复这个 https://databrain-pre.intlgame.com/vega/preview/html/hp-bug1" });
    await waitReply(engine, group.id, "已开独立修复任务");

    assert.equal(intentJudged[0].payload.关联任务, undefined, "must not pass stale completed hoverTask after newer deleted task");
    assert.match(String(intentJudged[0].payload.原关联任务状态 || ""), /已删除/);
    const session = (await engine.groups.get(group.id))!.memberSessions[bot];
    const lastUser = (await store.lastMessage(session, "user"))!;
    assert.equal(lastUser.group?.dispatch?.mode, "work");
    assert.equal(lastUser.group?.dispatch?.degradedFrom, "deleted");
    assert.equal(lastUser.group?.dispatch?.taskId, undefined);
    assert.equal(lastUser.group?.topicTaskId, undefined);
    const latestUserTurn = String(seen[0].messages.at(-2)?.text || "");
    const latestDynamic = String(seen[0].messages.at(-1)?.text || "");
    assert.match(latestUserTurn, /\[原关联任务已删除\]/);
    assert.doesNotMatch(latestDynamic, new RegExp(`刚交付的已完成任务 ${hoverTask.id}`), "deleted intervening task suppresses stale hot delivery context");
    assert.doesNotMatch(latestUserTurn, new RegExp(`\\[当前任务话题\\] ${hoverTask.id}`));

    const createdFix = (await employee.state()).tasks.find((t) => t.text === "修复预览页 bug")!;
    assert.ok(createdFix, "independent fix task was created immediately without getting stuck");
    assert.equal(createdFix.parentId, undefined, "fix task must NOT be wrongly attached under hoverTask");
    assert.equal(createdFix.chainId, undefined, "fix task must NOT join hoverTask's chain");
  } finally { await close(); }
});

test("group dispatch: same-user deleted task (including retired history) degrades both @mention and narrator turns without resurrecting older tasks", async () => {
  const { engine, store, make, close } = await fixture();
  try {
    const bot = await make("青禾", u1.id), employee = await engine.employee.for(bot);
    const group = await engine.groups.create(u1, { name: "删除自恢复", employees: [bot] });

    // 1. Older completed task by u1.
    script(engine, {
      intent: [{ intent: "work", teamwork: false, reason: "旧任务" }],
      [bot]: [createWork("旧任务目标"), "旧任务已开"],
    });
    await engine.groups.send(u1, group.id, { text: "@青禾 做旧任务" });
    await waitReply(engine, group.id, "旧任务已开");
    const older = (await employee.state()).tasks[0]!;
    await employee.updateTask(older.id, (t) => { t.status = "done"; t.finishedAt = Date.now() - 10_000; });

    // 2. Newer task by u1 with asyncCoordinator workSession -> deleted -> triggers retireTaskHistory!
    script(engine, {
      intent: [{ intent: "work", teamwork: false, reason: "新排查" }],
      [bot]: [createWork("SENTINEL_RETIRED_WORK"), "新排查已开"],
    });
    await engine.groups.send(u1, group.id, { text: "@青禾 SENTINEL_RETIRED_WORK" });
    await waitReply(engine, group.id, "新排查已开");
    const newer = (await employee.state()).tasks.find((t) => t.id !== older.id)!;
    const workSession = await store.newSession({ cwd: process.cwd(), employeeId: bot, ownerId: u1.id, taskId: newer.id, taskGroupId: group.id, asyncCoordinator: true, scene: "lightweight" });
    await employee.updateTask(newer.id, (t) => { t.status = "stopped"; t.workSession = workSession.id; });
    await employee.control({ action: "remove", id: newer.id });

    // 3. Same user sends @mention follow-up (classifier returns manage) -> must NOT leapfrog back to `older`.
    const mentionSeen = script(engine, {
      intent: [{ intent: "manage", teamwork: false, reason: "继续修复" }],
      [bot]: [createWork("删除后独立重建"), "已重新开单"],
    });
    await engine.groups.send(u1, group.id, { text: "@青禾 继续修刚才那个" });
    await waitReply(engine, group.id, "已重新开单");
    assert.equal(intentJudged[0].payload.关联任务, undefined);
    assert.doesNotMatch(JSON.stringify(mentionSeen), /SENTINEL_RETIRED_WORK/, "retired prose never leaks");
    const rebuilt = (await employee.state()).tasks.find((t) => t.text === "删除后独立重建")!;
    assert.ok(rebuilt);
    assert.equal(rebuilt.parentId, undefined);

    // 4. Delete `rebuilt` too and send a non-@ message routed by narrator with intent="manage".
    await employee.updateTask(rebuilt.id, (t) => { t.status = "stopped"; });
    await employee.control({ action: "remove", id: rebuilt.id });
    script(engine, {
      narrator: [{ targets: [bot], intent: "manage", reason: "继续修" }],
      [bot]: [createWork("旁白路由独立重建"), "旁白已独立开单"],
    });
    await engine.groups.send(u1, group.id, { text: "修一下这个页面" });
    await waitReply(engine, group.id, "旁白已独立开单");
    assert.match(narrated[0].last, /最近的关联任务已被删除/);
    assert.doesNotMatch(narrated[0].last, new RegExp(older.id), "narrator must not be fed stale older task");
    const narratedTask = (await employee.state()).tasks.find((t) => t.text === "旁白路由独立重建")!;
    assert.ok(narratedTask);
    assert.equal(narratedTask.parentId, undefined);
  } finally { await close(); }
});

test("group dispatch: implicit terminal task degrades manage to independent work without forcing parentTaskId, and deleted mid-turn parent allows retry", async () => {
  const { engine, store, make, close } = await fixture();
  try {
    const bot = await make("青禾", u1.id), employee = await engine.employee.for(bot);
    const group = await engine.groups.create(u1, { name: "终结降级", employees: [bot] });

    // 1. Complete a task `doneTask`.
    script(engine, {
      intent: [{ intent: "work", teamwork: false, reason: "初版任务" }],
      [bot]: [createWork("初版任务"), "初版已开"],
    });
    await engine.groups.send(u1, group.id, { text: "@青禾 做初版任务" });
    await waitReply(engine, group.id, "初版已开");
    const doneTask = (await employee.state()).tasks[0]!;
    await employee.updateTask(doneTask.id, (t) => { t.status = "done"; t.finishedAt = Date.now(); });

    // 2. Unreferenced follow-up where classifier says manage -> must NOT bind dispatch.taskId to doneTask,
    // allowing independent task creation without parentTaskId.
    script(engine, {
      intent: [{ intent: "manage", teamwork: false, reason: "误归manage" }],
      [bot]: [createWork("完全独立的新页面修复"), "独立任务已开"],
    });
    await engine.groups.send(u1, group.id, { text: "@青禾 修一下另一个页面" });
    await waitReply(engine, group.id, "独立任务已开");
    const session = (await engine.groups.get(group.id))!.memberSessions[bot];
    const turnUser = (await store.lastMessage(session, "user"))!;
    assert.equal(turnUser.group?.dispatch?.mode, "work");
    assert.equal(turnUser.group?.dispatch?.degradedFrom, "terminal");
    assert.equal(turnUser.group?.dispatch?.taskId, undefined);
    const independent = (await employee.state()).tasks.find((t) => t.text === "完全独立的新页面修复")!;
    assert.ok(independent);
    assert.equal(independent.parentId, undefined);

    // 3. Mid-turn deletion race: explicit ref to doneTask, then doneTask is deleted before createOnce runs.
    // First attempt with deleted parentTaskId fails cleanly WITHOUT poisoning receipt.managed; retry without parent succeeds.
    script(engine, {
      intent: [{ intent: "work", teamwork: false, reason: "基于引用继续" }],
      [bot]: ["准备处理"],
    });
    await engine.groups.send(u1, group.id, { text: "@青禾 继续调整", taskRefs: [{ id: doneTask.id, intent: "follow_up" }] });
    await waitReply(engine, group.id, "准备处理");
    await employee.control({ action: "remove", id: doneTask.id });
    const config = await engine.config(), model = await engine.catalog.resolve(config, "fixture/model");
    const tools = await Tools.create(engine, await store.session(session), config, new AbortController().signal, () => {});
    try {
      await assert.rejects(
        tools.execute(createWork("尝试挂已删父节点", undefined, { parentTaskId: doneTask.id, relation: "follow_up" }).calls[0], model),
        /前置任务不存在或已删除/,
      );
      const retry = await tools.execute(createWork("删除后改开独立任务").calls[0], model);
      assert.ok(retry.value.id, "retry without deleted parent succeeds instead of being poisoned by receipt.managed");
      assert.equal((await employee.findTask(retry.value.id))?.parentId, undefined);
    } finally { await tools.close(); }
  } finally { await close(); }
});

test("group dispatch: constrained manage reply without task action offers one-click 新开任务 quickAction, while chat/status replies do not", async () => {
  const { engine, store, make, close } = await fixture();
  try {
    const a = await make("蓝鲸", u1.id), b = await make("雪松", u1.id);
    const group = await engine.groups.create(u1, { name: "快捷确认", users: [u2.id], employees: [a, b] });
    // Create a live task on `a` so cross-bot manage on `b` remains constrained to manage mode.
    script(engine, { [a]: [createWork("核验样本"), "核验中"] });
    await engine.groups.send(u2, group.id, { text: "@蓝鲸 请核验样本" });
    await waitReply(engine, group.id, "核验中");

    script(engine, {
      intent: [
        { intent: "manage", teamwork: false, reason: "补充已有任务" },
        { intent: "chat", teamwork: false, reason: "普通问候" },
        { intent: "work", teamwork: false, reason: "点击新开任务" },
      ],
      [b]: ["当前没有由我负责的在办任务，如需新开请点击下方按钮。", "你好！", createWork("独立核验样本"), "已新开独立任务"],
    });
    await engine.groups.send(u2, group.id, { text: "@雪松 请补充核验样本" });
    await waitReply(engine, group.id, "当前没有由我负责的在办任务，如需新开请点击下方按钮。");
    const msgs = await groupMessages(engine, group.id);
    const blockedReply = msgs.find((m) => m.text === "当前没有由我负责的在办任务，如需新开请点击下方按钮。")!;
    assert.deepEqual(blockedReply.quickActions, [{ label: "新开任务", command: "/new @雪松 请补充核验样本", tone: "primary" }]);

    // Ordinary chat reply never receives quickActions.
    await engine.groups.send(u2, group.id, { text: "@雪松 你好" });
    await waitReply(engine, group.id, "你好！");
    const chatReply = (await groupMessages(engine, group.id)).find((m) => m.text === "你好！")!;
    assert.equal(chatReply.quickActions, undefined);

    // Executing the one-click command creates an independent task on `b` cleanly.
    await engine.groups.send(u2, group.id, { text: blockedReply.quickActions![0].command });
    await waitReply(engine, group.id, "已新开独立任务");
    assert.equal((await store.employeeGroupTasks(group.id, b)).length, 1);
  } finally { await close(); }
});

test("group scope choice after a refused stopped resume uses the original order, not a new permission",async()=>{
  const {engine,store,make,close}=await fixture();
  try {
    const bot=await make("青禾",u1.id),emp=await engine.employee.for(bot);
    const room=await engine.groups.create(u1,{name:"选项",users:[u2.id],employees:[bot]});
    const question="我查过之前的记录。\n\n请确认要修哪个：A、月报内的字段；B、列表中的筛选。";
    script(engine,{[bot]:[createWork("调整列表"),"已接收"]});
    await engine.groups.send(u1,room.id,{text:"@青禾 调整列表"});
    await waitReply(engine,room.id,"已接收");
    const first=(await emp.state()).tasks[0]!;
    await emp.updateTask(first.id,t=>{t.status="stopped";t.finishedAt=Date.now();});
    const inspect={calls:[{id:"lookup",name:"employee_task_inspect",arguments:{taskId:first.id,section:"overview"}}]};
    const work={targets:[bot],intent:"work",reason:"用户提出了具体修复要求"};
    script(engine,{narrator:[work],[bot]:[resumeWork(first.id),inspect,question,"在。",createWork("只修复月报字段"),"按所选方向继续"]});
    const source=await engine.groups.send(u1,room.id,{text:"修复我刚才说的显示问题，保留筛选器"});
    await waitReply(engine,room.id,question);
    const q=(await groupMessages(engine,room.id)).find(m=>m.text===question)!;
    assert.equal(q.groupChoice?.requestSeq,source.seq);
    assert.equal(q.historicalRead,true);
    assert.equal(q.groupChoice?.mode,"work");
    assert.deepEqual(q.groupChoice?.options.map(o=>o.key),["A","B"]);
    assert.equal(q.topicTaskId,undefined);
    const quote=await store.quote((await engine.groups.get(room.id))!.session,q.seq!);
    await assert.rejects(engine.groups.send(u2,room.id,{text:"A",quote}),{statusCode:409});
    await engine.groups.send(u1,room.id,{text:"@青禾"});
    await waitReply(engine,room.id,"在。");
    const selection={text:"A",clientMessageId:"scope-choice-user-0001"};
    const sent=await Promise.all([engine.groups.send(u1,room.id,selection),engine.groups.send(u1,room.id,selection)]);
    assert.equal(sent[0].seq,sent[1].seq);
    await waitReply(engine,room.id,"按所选方向继续");
    await assert.rejects(engine.groups.send(u1,room.id,{text:"B",quote}),{statusCode:409});
    const tasks=(await emp.state()).tasks;
    assert.equal(tasks.length,2);
    const next=tasks.find(t=>t.id!==first.id)!;
    assert.equal(next.text,"只修复月报字段");
    assert.equal(next.parentId,undefined);
    assert.equal(next.group?.dispatch?.requestSeq,source.seq);
    assert.equal((await emp.findTask(first.id))?.status,"stopped");
    assert.equal(narrated.length,1,"answering a host-bound question does not need another classification");
    const log=await store.messages((await engine.groups.get(room.id))!.memberSessions[bot]);
    assert(log.some(m=>m.callId==="resume" && m.error && /不可原地/.test(m.text!)));
    assert(log.some(m=>m.callId==="lookup" && m.historicalRead && /历史任务记录/.test(m.text!)));
    const turn=log.findLast(m=>m.role==="user")!;
    assert.equal(turn.group?.dispatch?.mode,"work");
    assert.match(turn.text!,/保留筛选器/);
    assert.match(turn.text!,/本次选择】A · 月报内的字段/);
  }finally{await close();}
});

test("group inline answers remain read-only on a discussion, work on a real order, and expire on a new topic",async()=>{
  const {engine,store,make,close}=await fixture();
  try {
    const bot=await make("青禾",u1.id),emp=await engine.employee.for(bot);
    const room=await engine.groups.create(u1,{name:"范围",employees:[bot]});
    const q1="请选择要了解哪项？\nA、统计范围\nB、统计方法";
    const q2="请选择要核对的表？\nA、年报\nB、周报";
    const q3="请选择哪项？\n1. 内容\n2. 样式";
    script(engine,{intent:[{intent:"notice",reason:"仅讨论"},{intent:"work",reason:"明确核对"},{intent:"work",reason:"另一项工作"}],
      [bot]:[q1,createWork("不得派单"),"仅作解释",q2,createWork("核对周报"),"已选周报",q3]});
    const ask=async(text:string,question:string)=>{
      await engine.groups.send(u1,room.id,{text});
      await waitReply(engine,room.id,question);
      const row=(await groupMessages(engine,room.id)).find(m=>m.text===question)!;
      assert(row.groupChoice);
      return await store.quote((await engine.groups.get(room.id))!.session,row.seq!);
    };
    const first=await ask("@青禾 只讨论，解释范围",q1);
    await engine.groups.send(u1,room.id,{text:"A",quote:first});
    await waitReply(engine,room.id,"仅作解释");
    assert.equal((await emp.state()).tasks.length,0);
    const second=await ask("@青禾 核对报表",q2);
    await engine.groups.send(u1,room.id,{text:"B",quote:second});
    await waitReply(engine,room.id,"已选周报");
    assert.equal((await emp.state()).tasks[0].text,"核对周报");
    const third=await ask("@青禾 检查报表",q3);
    await engine.groups.send(u1,room.id,{text:"/new"});
    await assert.rejects(engine.groups.send(u1,room.id,{text:"1",quote:third}),{statusCode:409});
    assert.equal((await emp.state()).tasks.length,1);
  }finally{await close();}
});

test("known deleted and stopped resume attempts do not consume a fresh work order", async()=>{
  const {engine,make,close}=await fixture();
  try {
    const bot=await make("青禾",u1.id),emp=await engine.employee.for(bot);
    const room=await engine.groups.create(u1,{name:"已结束",employees:[bot]});
    script(engine,{[bot]:[createWork("原需求"),"已开始"]});
    await engine.groups.send(u1,room.id,{text:"@青禾 原需求"});
    await waitReply(engine,room.id,"已开始");
    for(const deleted of [false,true]) {
      const prior=(await emp.state()).tasks.find(t=>t.status!=="stopped")!;
      await emp.updateTask(prior.id,t=>{t.status="stopped"});
      if(deleted) await emp.control({action:"remove",id:prior.id});
      const title=deleted?"乙任务":"甲任务";
      script(engine,{[bot]:[resumeWork(prior.id),createWork(title),title+"已接收"]});
      await engine.groups.send(u1,room.id,{text:"@青禾 处理"+title});
      await waitReply(engine,room.id,title+"已接收");
      assert((await emp.state()).tasks.some(t=>t.text===title && !t.parentId));
    }
  }finally{await close();}
});


test("only an explicit closing scope question can become a group choice",()=>{
  const inline="过往分析：A、其他内容。\n\n请确认要修哪个：A、报表中的错误；B、列表另有问题。";
  const options=groupOptions(inline)!;
  assert.equal(inline.slice(0,options.bodyEnd),"过往分析：A、其他内容。\n\n请确认要修哪个：");
  assert.deepEqual(options.options.map(o=>o.label),["报表中的错误","列表另有问题。"]);
  for(const bad of ["比较如下：A、快；B、慢","请确认是否授权：A、同意；B、不同意",
    "请确认哪个：A、正常；C、错误","请确认范围：A、测试；B、推送并部署","请确认：A、一个",
    "> 请确认范围：A、详情；B、总览","请选择范围？\nA、报表\nB、列表\n我会默认第一项。"])
    assert.equal(groupOptions(bad),undefined);
});
