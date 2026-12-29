import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { checkArgs, employeeTools, toInternal } from "../server/core/public-tools";
import { employeeChatMessages } from "../web/src/conversation.js";
import { employeeCall } from "./public-call";

async function fixture() {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "owner", "owner", "unused", "admin", 0, 1, 0);
  await store.put("config", { scenes: { lightweight: ["fixture/model"], coding: ["fixture/model"], computer: ["fixture/model"] }, provider: { fixture: { api: "openai-completions", baseURL: "https://unused.test", models: { model: { modalities: { input: ["text", "image"] }, limit: { context: 128000, output: 8192 } } } } } });
  const employee = await engine.employee.for((await engine.employee.create({ name: "Chat employee" }, "owner")).id), chat = await employee.chat("owner");
  return { store, engine, employee, chat };
}

test("an old retry echo stays visible but only the next request reaches dispatch, even after stop", async () => {
  const { store, engine, employee, chat } = await fixture();
  try {
    const { value } = await employee.execute("", { action: "add", kind: "todo", text: "检查模拟目录" });
    const notice = await store.append(chat.id, { role: "assistant", delivery: true, text: "复核暂停，可重试复核。",
      tasks: [{ id: value.id, title: "模拟目录", status: "waiting" }] });
    const quote = await store.quote(chat.id, notice.seq!);
    const retry = { role: "user", text: "重试复核", quote, topicTaskId: value.id };
    const old = await store.append(chat.id, retry);
    await employee.control({ action: "stop", id: value.id });
    const inputs: string[][] = [];
    const request = "请检查另一份模拟清单";
    engine.providers.chat = async (_model, _system, rows) => {
      inputs.push(rows.filter(m => m.role === "user").map(m => m.text || ""));
      if (inputs.length === 1) {
        // A panel reply can arrive after the model request but before tool execution.
        await employee.appendChatReply(chat.id, notice, "仅调整原稿排版");
        return { role: "assistant", calls: [{ id: "assign", ...employeeCall({ action: "add", kind: "todo", text: request }) }] };
      }
      return { role: "assistant", text: "收到。" };
    };
    await engine.run(chat.id, { role: "user", actorId: "owner", text: request });
    const rows = await store.messages(chat.id);
    assert.equal(rows.find(m => m.seq === old.seq)?.text, retry.text);
    assert(rows.some(m => m.taskControlEcho && m.text === "仅调整原稿排版" && m.quote?.seq === notice.seq));
    const tasks = (await employee.state()).tasks;
    assert.equal(tasks.length, 2);
    assert.equal(tasks.find(t => t.id === value.id)?.status, "stopped");
    assert.equal(tasks.find(t => t.id !== value.id)?.chatSource?.seq, rows.find(m => m.text === request)?.seq);
    assert(inputs.length >= 2);
    for (const input of inputs) {
      assert(input.some(text => text.includes(request)));
      assert(!input.some(text => /重试复核|仅调整原稿排版/.test(text)));
    }
    // An actual user can still type the exact command and quote the same notice.
    await engine.run(chat.id, { ...retry, actorId: "owner" });
    assert(inputs.at(-1)!.some(text => text.endsWith("重试复核")));
  } finally { await engine.close(); await store.close(); }
});

test("a dispatch is ordinary chat: no announce line and no task card", async () => {
  const { store, engine, chat } = await fixture();
  const visibleAtEnd: string[][] = [];
  engine.events.on("event", async (event) => {
    if (event.session === chat.id && event.type === "message_end") visibleAtEnd.push(employeeChatMessages(await store.messages(chat.id)).map((m: any) => m.text));
  });
  const replies = [
    { role: "assistant", text: "我去查接口。", calls: [{ id: "assign", ...employeeCall({ action: "add", kind: "todo", text: "Investigate endpoint" }) }] },
    { role: "assistant", text: "查到了告诉你。" },
  ];
  let calls = 0;
  engine.providers.chat = async () => replies[calls++] as any;
  try {
    await engine.run(chat.id, { role: "user", text: "查一下接口地址" });
    assert.deepEqual(visibleAtEnd[0], ["查一下接口地址"], "a dispatch proposal is not an accepted request");
    const shown = employeeChatMessages(await store.messages(chat.id));
    assert.deepEqual(shown.map((m: any) => m.text), ["查一下接口地址", "查到了告诉你。"]);
    assert.ok(!shown.some((m: any) => /已安排|已派单/.test(m.text || "")), "no dispatch announce");
    assert.ok(shown.every((m: any) => !(m.tasks?.length)), "dispatch does not hang a task card");
  } finally { await engine.close(); await store.close(); }
});

test("a successful create with a silent follow-up preserves its only acknowledgement", async () => {
  const { store, engine, chat } = await fixture();
  let calls = 0;
  engine.providers.chat = async () => calls++ === 0
    ? { role: "assistant", text: "我去核对地址。", calls: [{ id: "assign", name: "employee_task_create", arguments: { instructions: "核对地址" } }] }
    : { role: "assistant", text: "" };
  try {
    await engine.run(chat.id, { role: "user", text: "请核对地址" });
    assert.deepEqual(employeeChatMessages(await store.messages(chat.id)).map((m: any) => m.text), ["请核对地址", "我去核对地址。"]);
  } finally { await engine.close(); await store.close(); }
});

test("a silent reply after dispatch invents neither 已安排 nor a task card", async () => {
  const { store, engine, chat } = await fixture();
  let calls = 0;
  engine.providers.chat = async () => (calls++ === 0
    ? { role: "assistant", calls: [{ id: "assign", ...employeeCall({ action: "add", kind: "todo", text: "Investigate endpoint" }) }] }
    : { role: "assistant", text: "" }) as any;
  try {
    await engine.run(chat.id, { role: "user", text: "查一下" });
    const shown = employeeChatMessages(await store.messages(chat.id));
    assert.ok(!shown.some((m: any) => /已安排|已派单/.test(m.text || "")));
    assert.ok(!shown.some((m: any) => m.tasks?.length));
  } finally { await engine.close(); await store.close(); }
});

test("task_progress accepts legacy tellUser but ordinary updates stay on the task card", async () => {
  const { store, engine, employee, chat } = await fixture();
  const ctx: any = { kind: "task", taskId: "x" };
  const schema = employeeTools(ctx).find((tool) => tool.name === "task_progress")!.parameters;
  const nulled = checkArgs(schema, { message: "进行中", plan: null, tellUser: null });
  assert.equal("tellUser" in nulled, false);
  assert.equal("tellUser" in toInternal("task_progress", nulled, ctx).args, false);
  assert.equal(toInternal("task_progress", checkArgs(schema, { message: "m", tellUser: true }), ctx).args.tellUser, true);
  try {
    await store.append(chat.id, { role: "user", text: "帮我核对报表" });
    const created = await employee.execute("", { action: "add", kind: "todo", text: "Verify report" });
    const id = created.value.id;
    employee.busy.set(id, { computer: false, session: "" });
    await employee.update((state) => {
            Object.assign(state.tasks[0], { status: "running", chatSource: { session: chat.id, seq: 1 } });
          });
    const chatCount = async () => (await store.messages(chat.id)).filter((m) => m.progress).length;
    assert.equal((await employee.execute(id, { action: "progress", text: "silent" })).value.toldUser, false);
    assert.equal(await chatCount(), 0);
    for (const text of ["开始核对第二季度数据", "正在核对", "正在重试"]) {
      const result = await employee.execute(id, { action: "progress", text, tellUser: true });
      assert.equal(result.value.toldUser, false);
      assert.match(result.value.tellUserSkipped, /stepOutput/);
      assert.equal(await chatCount(), 0);
      assert.equal((await employee.state()).tasks[0].progress.at(-1).text, text);
    }
  } finally { employee.busy.clear(); await engine.close(); await store.close(); }
});

test("waiting and approval chat deliveries keep the bound task card", async () => {
  for (const scenario of [
    { arguments: { action: "help", text: "请把短信验证码发我" }, status: "waiting" },
    { arguments: { action: "ask", text: "是否批准删除？" }, status: "approval" },
  ]) {
    const { store, engine, employee, chat } = await fixture();
    engine.providers.chat = async () => ({ role: "assistant", calls: [{ id: "stop", ...employeeCall(scenario.arguments) }] }) as any;
    try {
      const created = await employee.execute("", { action: "add", kind: "todo", text: "Login with code" });
      await employee.update((state) => {
              Object.assign(state.tasks[0], { status: "running", plan: [{ content: "login", status: "in_progress" }], chatSource: { session: chat.id, seq: 1 } });
            });
      employee.busy.set(created.value.id, { computer: false, session: "" });
      await employee.run((await employee.state()).tasks[0]);
      const job = (await employee.state()).tasks[0];
      assert.equal(job.status, scenario.status);
      const delivery = (await store.messages(chat.id)).filter((m) => m.delivery).at(-1)!;
      assert.equal(delivery.delivery, true);
      assert.deepEqual(delivery.tasks, [{ id: job.id, title: "Login with code", status: scenario.status }]);
      assert.equal(delivery.progress, undefined);
      assert(delivery.taskNoticeId && delivery.text?.includes(scenario.arguments.text));
      await employee.toChat(chat.id, undefined, delivery, true);
      assert.equal((await store.messages(chat.id)).filter(m => m.delivery).length, 1);
      await employee.update(s => { employee.task(s, job.id).status = "running"; });
      await employee.update(s => { employee.task(s, job.id).status = scenario.status; });
      assert.equal((await employee.findTask(job.id))!.attentionSeq, 2);
    } finally { await engine.close(); await store.close(); }
  }
});

test("a DM accepts background work and replies in one model turn, then takes a new question", async () => {
  const {store,engine,employee,chat} = await fixture();
  try {
    const replyOnSuccess = "我会把手机和桌面的耗时分开测。";
    let rounds = 0;
    engine.providers.chat = async (_model,system) => {
      assert.match(system,/私聊及时回应/);
      assert.doesNotMatch(system,/调用时不附进度话术/);
      if (++rounds === 1) return {role:"assistant",calls:[{id:"only",name:"employee_task_create",
        arguments:{instructions:"测量手机和桌面回复耗时",replyOnSuccess}}]};
      return {role:"assistant",text:"首字耗时从发送算到看到第一个字。"};
    };
    const input = {role:"user",actorId:"owner",text:"测量手机和桌面回复耗时"};
    await engine.run(chat.id,input);
    const [task] = (await employee.state()).tasks;
    const history = await store.messages(chat.id);
    const visible = employeeChatMessages(history);
    assert.equal(rounds,1,JSON.stringify(history.filter(m=>m.role==="tool")));
    assert.deepEqual(visible.map((m: any)=>m.text),[input.text,replyOnSuccess]);
    assert.equal(visible[1].replyToSeq,visible[0].seq);
    assert.equal(visible[1].topicTaskId,task.id);
    assert.equal(task.text,input.text);
    assert.equal(task.workSession,undefined);
    await engine.run(chat.id,{role:"user",actorId:"owner",text:"什么是首字耗时？"});
    assert.equal(rounds,2);
    assert.equal((await employee.state()).tasks.length,1);
    assert.match((await store.messages(chat.id)).at(-1)!.text!,/第一个字/);
  } finally {await engine.close(); await store.close();}
});

test("DM reads can explain the known part before lookup and failed dispatch cannot publish a success reply", async () => {
  const {store,engine,chat} = await fixture();
  try {
    const visible:string[] = [];
    engine.events.on("event", e => {
      if (e.session!==chat.id) return;
      if (e.type==="tool_start") visible.push(e.data.name);
      if (e.type==="message_end" && e.data.text) visible.push(e.data.text);
    });
    let rounds=0;
    engine.providers.chat = async () => {
      if (++rounds===1) return {role:"assistant",text:"按这段日志，只能确定还没执行。",calls:[{id:"query",name:"employee_status",arguments:{}}]};
      if (rounds===2) return {role:"assistant",text:"当前没有运行中的工作。"};
      if (rounds===3) return {role:"assistant",calls:[{id:"wrong",name:"employee_task_manage",
        arguments:{taskId:"missing",request:{command:"resume",supplement:"继续检查"},replyOnSuccess:"已接收补充。"}}]};
      return {role:"assistant",text:"没有找到原任务，未继续。"};
    };
    await engine.run(chat.id,{role:"user",actorId:"owner",text:"这段日志说明什么，后台还在做吗？"});
    assert.deepEqual(visible,["按这段日志，只能确定还没执行。","employee_status","当前没有运行中的工作。"]);
    await engine.run(chat.id,{role:"user",actorId:"owner",text:"继续检查原任务"});
    assert.equal(rounds,4);
    assert.ok(!visible.includes("已接收补充。"));
    assert.equal(visible.at(-1),"没有找到原任务，未继续。");
  } finally {await engine.close(); await store.close();}
});
