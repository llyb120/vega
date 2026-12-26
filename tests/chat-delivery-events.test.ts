import { HostDeliveryGate } from "../server/core/host-delivery-gate";
import { Redactor } from "../server/core/util";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, type Message } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { chatHistory } from "../server/core/chat-page";
import { taskNoticeId } from "../server/core/employee";
import { GROUP_INTENT_SYSTEM } from "../server/core/group-dispatch";
import { employeeChatMessages } from "../web/src/conversation.js";
import { sleep } from "../server/core/util";

const owner = { id: "u1", role: "operator" };
async function fixture() {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  await store.put("config", { scenes: { lightweight: ["fixture/model"], coding: ["fixture/model"] },
    provider: { fixture: { api: "openai-completions", baseURL: "https://unused.test", models: { model: { limit: { context: 128000, output: 8192 } } } } } });
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", owner.id, "demo", "unused", "operator", 0, Date.now(), 0);
  const a = (await engine.employee.create({ name: "松子" }, owner.id)).id;
  const b = (await engine.employee.create({ name: "核桃" }, owner.id)).id;
  const employee = await engine.employee.for(a), chat = await employee.chat(owner.id);
  const group = await engine.groups.create(owner, { name: "样例", employees: [a, b] });
  // Simulated runtime bypasses Engine's tool dispatcher, but never its host gate.
  const execute=employee.execute.bind(employee);
  employee.execute=async (...args:Parameters<typeof execute>)=>{
    if(args[0] && args[1].action==="complete" && !args[6]?.hostDeliveryGate){
      const task=await employee.findTask(args[0]);
      if(task?.workSession){
        const session=await store.session(task.workSession);
        if(session.asyncCoordinator) args[6]={...args[6],hostDeliveryGate:new HostDeliveryGate(store,session,new AbortController().signal,new Redactor())};
      }
    }
    return execute(...args);
  };
  async function settle(ready: () => boolean) {
    for (let i = 0; i < 500 && (!ready() || engine.active.size); i++) await sleep(10);
    await sleep(40);
    assert(ready() && !engine.active.size);
  }
  return { store, engine, a, b, employee, chat, group, settle, close: async () => { await engine.close(); await store.close(); } };
}
const proposal: Message = { role: "assistant", text: "我去核对开放时间。",
  calls: [{ id: "create", name: "employee_task_create", arguments: { instructions: "核对开放时间" } }] };

for (const grouped of [false, true]) test((grouped ? "group" : "DM") + " publishes one acknowledgement and one result across retries", async () => {
  const { store, engine, employee, chat, group, b, settle, close } = await fixture();
  try {
    const session = grouped ? (await engine.groups.get(group.id))!.session : chat.id;
    let calls = 0, echoes = 0;
    engine.providers.chat = async (_m, system, _r, _d, _sig, _emit, key) => {
      if (system === GROUP_INTENT_SYSTEM) {
        return { role: "assistant", calls: [{ id: "gi", name: "judge_intent", arguments: { intent: "work", teamwork: false, reason: "核对开放时间" } }] };
      }
      if ((await store.session(key!)).employeeId === b) { echoes++; return { role: "assistant", text: "收到。" }; }
      return !calls++ ? proposal : { role: "assistant", text: "我会把公告和日历对一下。" };
    };
    const visible = async () => employeeChatMessages(await store.messages(session))
      .filter((m: Message) => m.role === "assistant" && !m.notice).map((m: Message) => m.text);
    const send = () => grouped
      ? engine.groups.send(owner, group.id, { text: "@松子 请核对开放时间", clientMessageId: "group-request-123456789" })
      : engine.submitChat(chat.id, { role: "user", text: "请核对开放时间", actorId: owner.id, clientMessageId: "private-123456789", clientMessageHash: "one" });
    await send();
    await settle(() => calls >= 2);
    await send();
    assert.deepEqual(await visible(), ["我会把公告和日历对一下。"]);
    const tasks = (await employee.state()).tasks;
    assert.equal(tasks.length, 1);
    const task = tasks[0], answer = "周一闭馆。" + (grouped ? "公告联系人是 @核桃 。" : "");
    employee.runtime.run = async () => {
      for (const text of ["正在核对。", "正在核对。", "正在重试。"])
        await employee.execute(task.id, { action: "progress", tellUser: true, text });
      await employee.execute(task.id, { action: "complete", summary: answer, text: "核对了公告和日历。" });
    };
    await employee.update(s => { employee.task(s, task.id).status = "running"; });
    employee.busy.set(task.id, { computer: false, session: "" });
    await employee.run(employee.task(await employee.state(), task.id));
    const [delivery] = (await chatHistory(store, session, new URLSearchParams("limit=1"))).messages;
    assert(delivery.delivery && delivery.taskNoticeId);
    assert.equal(delivery.topicTaskId, task.id);
    if (!grouped) assert.equal(delivery.quote?.seq, 1);
    await Promise.all(["换一种措辞", answer].map(text => employee.toChat(chat.id, task.group, { ...delivery, text }, true)));
    await settle(() => true);
    assert.deepEqual(await visible(), ["我会把公告和日历对一下。", answer + "\n\n**已交付 · 未进行语义复核**"]);
    assert.deepEqual((await chatHistory(store, session, new URLSearchParams("after=" + delivery.seq))).messages, []);
    assert.equal(calls, 2);
    assert.equal(echoes, 0);
  } finally { await close(); }
});

test("chat keeps small talk, simple questions and repeated explicit queries, and refuses speculative dispatch during discussion", async () => {
  const { store, engine, employee, chat, settle, close } = await fixture();
  try {
    const send = async (text: string, replies: Message[]) => {
      engine.providers.chat = async () => replies.shift()!;
      await engine.submitChat(chat.id, { role: "user", text, actorId: owner.id });
      await settle(() => !replies.length);
    };
    const reply = (text: string): Message => ({ role: "assistant", text });
    await send("周末好", [reply("周末好！")]);
    await send("一小时有多少分钟？", [reply("60 分钟。")]);
    await send("只讨论开放时间的查法，先不要开任务。", [proposal, reply("先看公告，再对照节假日日历。")]);
    await send("请给点建议。", [proposal, reply("先确认有没有临时闭馆公告。")]);
    assert.equal((await employee.state()).tasks.length, 0);
    await send("请核对开放时间。\n> 不要开任务", [proposal, reply("我会核对公告。")]);
    const [task] = (await employee.state()).tasks;
    await employee.update(s => Object.assign(employee.task(s, task.id), { status: "done", result: "周一闭馆。", summary: "周一闭馆。" }));
    for (let i = 0; i < 2; i++) await send("之前的结果是什么？", [
      { role: "assistant", calls: [{ id: "query" + i, name: "employee_task_inspect", arguments: { taskId: task.id } }] }, reply("周一闭馆。"),
    ]);
    const history = await store.messages(chat.id);
    assert(history.some(m => m.role === "tool" && m.text?.includes("周一闭馆。")));
    assert.equal((await employee.state()).tasks.length, 1);
    assert.deepEqual(employeeChatMessages(history).filter((m: Message) => m.role === "assistant").map((m: Message) => m.text),
      ["周末好！", "60 分钟。", "先看公告，再对照节假日日历。", "先确认有没有临时闭馆公告。", "我会核对公告。", "周一闭馆。", "周一闭馆。"]);
  } finally { await close(); }
});

test("a committed event survives SQLite reopen, rollback releases it and runs, approvals and members stay independent", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vega-events-"));
  const file = join(dir, "events.db");
  let store = await Store.open(file);
  try {
    const { id } = await store.newSession();
    const publish = (taskNoticeId: string) => {
      const message: Message = { role: "assistant", text: "同样的文字", taskNoticeId };
      return store.publishTaskNotice(id, message, () => store.append(id, message));
    };
    const task = { id: "shared", runSeq: 1, completedRevision: 1 };
    const event = taskNoticeId("a", task, "delivery");
    await assert.rejects(store.transaction(async () => { await publish(event); throw Error("rollback"); }), /rollback/);
    assert.equal(await store.lastSeq(id), 0);
    await Promise.all([publish(event), publish(event)]);
    await store.close();
    store = await Store.open(file);
    await publish(event);
    assert.equal(await store.lastSeq(id), 1);
    for (const key of [
      taskNoticeId("a", { ...task, runSeq: 2 }, "delivery"),
      taskNoticeId("a", { ...task, completedRevision: 2 }, "delivery"),
      taskNoticeId("b", task, "delivery"),
      taskNoticeId("a", { ...task, attentionSeq: 1 }, "approval"),
      taskNoticeId("a", { ...task, attentionSeq: 2 }, "approval"),
      taskNoticeId("a", task, "waiting"),
      taskNoticeId("a", task, "step", { step: 1, fingerprint: "v1" }),
      taskNoticeId("a", task, "step", { step: 1, fingerprint: "v2" }),
    ]) { await publish(key); await publish(key); }
    assert.equal(await store.lastSeq(id), 9);
  } finally { await store.close(); await rm(dir, { recursive: true, force: true }); }
});

test("a legacy repeat retains the accepted limits and sends identical findings once per cycle", async () => {
  const { employee, chat, store, close } = await fixture();
  try {
    const { id } = (await employee.execute("", { action: "add", kind: "todo", text: "每小时核对温室开放情况" })).value;
    await employee.update(state => {
      employee.task(state, id).schedule = { dueAt: Date.now() + 3600000, repeat: { kind: "interval", everyMinutes: 60 }, request: "每小时巡检" };
    });
    employee.runtime.run = async session => {
      await store.append(session, { role: "user", text: "核对开放情况" });
      await employee.execute(id, { action: "complete", summary: "南门开放。", text: "当班登记显示南门开放。", caveats: ["北门未确认。"] });
    };
    for (const cycle of [1, 2]) {
      await employee.update(s => { employee.task(s, id).status = "running"; });
      employee.busy.set(id, { computer: false, session: "" });
      await employee.run(employee.task(await employee.state(), id));
      const delivery = (await store.messages(chat.id)).at(-1)!;
      assert.equal(delivery.text, "南门开放。\n\n北门未确认。\n\n**部分交付 · 未进行语义复核**");
      assert.equal(delivery.deliveryQuality, "partial");
      assert.equal(delivery.tasks?.[0].status, "deferred");
      await employee.toChat(chat.id, undefined, delivery, true);
      assert.equal((await store.messages(chat.id)).filter(m => m.delivery).length, cycle);
    }
  } finally { await close(); }
});
