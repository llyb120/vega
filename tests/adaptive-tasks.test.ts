import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { taskSummary } from "../server/core/employee";
import { canSkipPlan, compactTaskReply } from "../server/core/task-execution";

async function fixture(t: TestContext) {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  await store.put("config", {
    scenes: { lightweight: ["p/light"], coding: ["p/light"], computer: ["p/light"] },
    provider: { p: { api: "openai-completions", baseURL: "https://unused.test", models: {
      light: { modalities: { input: ["text"] }, limit: { context: 128000, output: 8192 } },
    } } },
  });
  const employee = await engine.employee.for((await engine.employee.create({ name: "Guide" }, "owner")).id);
  const chat = await employee.chat("owner");
  t.after(async () => {
    // Direct execute() fixtures simulate a running worker without a backing run().
    employee.busy.clear();
    await engine.close();
    await store.close();
  });
  const current = async () => {
    const tasks = (await employee.state()).tasks;
    assert.equal(tasks.length, 1);
    return tasks[0];
  };
  const start = async () => {
    const task = await current();
    await employee.updateTask(task.id, (row) => { row.status = "running"; });
    employee.busy.set(task.id, { computer: false, session: "" });
    return await current();
  };
  const run = async () => {
    const task = await start();
    await employee.run(task);
    assert.equal(employee.busy.has(task.id), false);
    return await current();
  };
  const add = async (executionDepth = "light", autonomy = "auto") => {
    await employee.execute("", { action: "add", kind: "todo", text: "核对订单", executionDepth, autonomy });
    return (await start()).id;
  };
  const latest = async () => (await store.messages(chat.id)).findLast(m => m.delivery)!;
  return { store, engine, employee, chat, current, start, run, add, latest };
}

let seq = 0;
const call = (name: string, args: object) => ({ role: "assistant", calls: [{ id: "c" + ++seq, name, arguments: args }] });
const complete = { action: "complete", text: "订单查询回执共 12 条", summary: "共 12 条订单。", deliverableRef: [] };

test("单一私聊入口：静默派单、逐步交还、无引用的下一句、原会话收尾", async t => {
  const { engine, store, employee, chat, current, run, latest } = await fixture(t);
  const responses = [
    call("employee_task_create", { instructions: "先打开订单列表，等我指示", executionDepth: "light", autonomy: "guided" }),
    call("task_ask_user", { question: "订单列表已打开，标题是订单管理。", waitReason: "next_instruction" }),
    call("employee_task_manage", { taskId: "replace", request: { command: "answer", answer: "只看第一页", replyKind: "step" } }),
    { role: "assistant", text: "第一页有 12 条订单。" },
    call("employee_task_manage", { taskId: "replace", request: { command: "answer", answer: "就到这，核对后结束", replyKind: "step", autonomy: "auto" } }),
    call("task_complete", { evidence: complete.text, summary: complete.summary, deliverableRefs: [] }),
  ];
  const prompts: string[] = [];
  engine.providers.chat = async (_model, system, rows) => {
    prompts.push(system + JSON.stringify(rows));
    const response = responses.shift();
    if (!response) throw Error("unexpected extra round");
    if ("calls" in response && response.calls[0].name === "employee_task_manage") Object.assign(response.calls[0].arguments, { taskId: (await current()).id });
    return response as any;
  };
  await engine.run(chat.id, { role: "user", text: "先打开订单列表，等我指示" });
  assert.equal(prompts.length, 1);
  const first = await run();
  assert.equal(first.status, "waiting");
  assert.equal(first.waitReason, "next_instruction");
  assert.equal(first.nextCheckAt, 0);
  assert.equal(first.recovery, undefined);
  assert.equal(taskSummary(first).autonomy, "guided");
  assert.equal((await latest()).text, first.waiting);
  assert.equal((await latest()).compactReply, true);
  assert.match(prompts[1], /用户正在逐步指导/);
  await engine.run(chat.id, { role: "user", text: "只看第一页" });
  assert.match(prompts[2], /最近等待你的回复/);
  const next = await run();
  assert.equal(next.workSession, first.workSession);
  assert.equal(next.waitReason, "next_instruction");
  assert.equal(next.waiting, "第一页有 12 条订单。");
  assert.equal(next.revision, 1);
  assert.equal(next.recovery, undefined);
  assert.equal(next.completion, "");
  await engine.run(chat.id, { role: "user", text: "就到这，核对后结束" });
  const done = await run();
  assert.equal(done.workSession, first.workSession);
  assert.equal(done.status, "done");
  assert.equal(done.revision, 2);
  assert.equal(done.completion, complete.text);
  assert.deepEqual(done.plan, []);
  const bubble = await latest();
  assert.equal(bubble.text, complete.summary);
  assert.equal(bubble.compactReply, true);
  assert.equal(bubble.tasks?.[0].id, done.id);
  assert.equal(bubble.conclusion, "success");
  assert.equal((await store.messages(done.workSession)).filter(row => row.name === "task_complete").length, 1);
  assert.equal(prompts.length, 6);
  assert.equal(employee.busy.size, 0);
});

test("聊天创建任务未显式标注时默认采用轻量自主执行", async t => {
  const { employee } = await fixture(t);
  const created = await employee.execute("", {
    action: "add", kind: "todo", text: "核对一个值",
  }, undefined, undefined, [], undefined, { origin: "model_chat" });
  const task = await employee.findTask(created.value.id);
  assert.equal(task?.executionDepth, "light");
  assert.equal(task?.autonomy, "auto");
});

test("补齐所问参数仍可免计划，缺少证据不能完成", async t => {
  const { employee, current, start, add } = await fixture(t);
  const id = await add();
  await employee.execute(id, { action: "help", text: "要查哪个订单号？", waitReason: "missing_info" });
  employee.busy.delete(id);
  await employee.control({ action: "answer", id, text: "123", replyKind: "input" });
  const resumed = await start();
  assert.equal(resumed.revision, 1);
  assert.equal(canSkipPlan(resumed), true);
  await assert.rejects(employee.execute(id, { ...complete, text: "" }), /evidence/);
  assert.equal((await employee.execute(id, complete)).stop, true);
  assert.equal((await current()).completion, complete.text);
});

test("实际读操作可直接留下回执并简短交付", async t => {
  const { engine, store, chat, run, latest } = await fixture(t);
  const replies = [
    call("employee_task_create", { instructions: "查看 package.json 的项目名称", executionDepth: "light" }),
    call("read", { path: resolve("package.json") }),
    call("task_complete", { summary: "项目名称是 vega。", evidence: "package.json 中 name 为 vega", deliverableRefs: [] }),
  ];
  engine.providers.chat = async () => {
    const reply = replies.shift();
    if (!reply) throw Error("unexpected extra round");
    return reply as any;
  };
  await engine.run(chat.id, { role: "user", text: "查看 package.json 的项目名称" });
  const task = await run();
  assert.equal(task.status, "done");
  const read = (await store.messages(task.workSession)).find(m => m.name === "read");
  assert.ok(read && !read.error, read?.text);
  assert.match(read.text!, /vega/);
  assert.equal((await latest()).text, "项目名称是 vega。");
  assert.equal((await latest()).compactReply, true);
  assert.deepEqual(task.plan, []);
  assert.equal(compactTaskReply({ ...task, caveats: ["未确认"] }), false);
});

test("不在补参数等待中时，即使误标 input 也升级并保留版本", async t => {
  const { employee, current, add } = await fixture(t);
  const id = await add();
  await employee.control({ action: "resume", id, text: "增加报告", replyKind: "input" });
  const task = await current();
  assert.equal(task.revision, 1);
  assert.equal(task.executionDepth, "full");
  assert.equal(canSkipPlan(task), false);
});

test("轻量任务实际进入编码阶段时自动升级，保留原会话和执行证据", async t => {
  const { engine, employee, store, chat, run, current } = await fixture(t);
  const replies = [
    call("employee_task_create", { instructions: "核对项目名称", executionDepth: "light" }),
    call("read", { path: resolve("package.json") }),
    call("code_agent", { task: "分析名称引用", readOnly: true }),
    { role: "assistant", text: "只读分析完成。" },
    call("task_ask_user", { waitReason: "decision", question: "需要统一显示名称吗？" }),
  ];
  engine.providers.chat = async () => {
    const reply = replies.shift();
    if (!reply) throw Error("unexpected extra round");
    return reply as any;
  };
  await engine.run(chat.id, { role: "user", text: "核对项目名称" });
  const before = await current();
  assert.equal(before.executionDepth, "light");
  const task = await run();
  assert.equal(task.id, before.id);
  assert.equal(task.status, "waiting");
  assert.equal(task.executionDepth, "full");
  assert.equal(canSkipPlan(task), false);
  const tools = (await store.messages(task.workSession)).filter(row => row.role === "tool");
  assert.deepEqual(tools.map(row => row.name), ["read", "code_agent", "task_ask_user"]);
  assert.ok(!tools[1].error, tools[1].text);
  assert.equal(employee.busy.size, 0);
});

test("逐步指导不能提前交付，目标变更在原任务升级且不能降级", async t => {
  const { employee, current, start, add } = await fixture(t);
  const id = await add("light", "guided");
  await assert.rejects(employee.execute(id, complete), /逐步指导/);
  await assert.rejects(employee.execute(id, { action: "defer", text: "等导出" }), /逐步指导/);
  await assert.rejects(employee.execute(id, { action: "add", kind: "todo", text: "继续做后面的事" }), /逐步指导/);
  await employee.execute(id, { action: "help", text: "已打开列表。", waitReason: "next_instruction" });
  employee.busy.delete(id);
  await employee.control({ action: "answer", id, text: "再逐项检查并生成报告，交给你完成", replyKind: "change", autonomy: "auto" });
  const changed = await start();
  assert.equal(changed.id, id);
  assert.equal(changed.executionDepth, "full");
  await assert.rejects(employee.execute(id, complete), /settled plan/);
  const plan = [{ content: "检查并生成报告", status: "completed" }];
  await employee.execute(id, { action: "progress", text: "已核验报告", plan });
  assert.equal((await employee.execute(id, complete)).stop, true);
  assert.equal(compactTaskReply({ ...await current(), status: "done" }), false);
});

test("已有计划切入逐步指导，下一步与切回自主执行均不能确认原计划门禁", async t => {
  const { employee, start, add, current } = await fixture(t);
  const id = await add();
  const gate = { content: "核对提交许可", status: "pending", gate: "user_confirm" };
  await employee.execute(id, { action: "progress", text: "登记计划", plan: [gate] });
  assert.equal((await current()).executionDepth, "full");
  employee.busy.delete(id);
  await employee.control({ action: "resume", id, text: "我来指导，先给我看", autonomy: "guided" });
  await start();
  await employee.updateTask(id, task => { task.supplementPending = false; });
  await employee.execute(id, { action: "help", text: "已经打开列表。", waitReason: "next_instruction" });
  employee.busy.delete(id);
  await employee.control({ action: "answer", id, text: "你继续检查，但是不提交", replyKind: "step", autonomy: "auto" });
  const resumed = await start();
  assert.equal(resumed.executionDepth, "full");
  assert.deepEqual(resumed.plan, [gate]);
  await assert.rejects(employee.execute(id, {
    action: "progress", text: "尝试自证", plan: [{ ...gate, status: "completed" }],
  }), /user_confirm/);
});

test("明确完整交付和操作审批无法用轻量参数绕过", async t => {
  const { employee, add, current } = await fixture(t);
  const id = await add("full");
  await assert.rejects(employee.execute(id, complete), /settled plan/);
  await assert.rejects(employee.execute(id, { action: "help", text: "完成", waitReason: "next_instruction" }), /逐步指导/);
  await employee.execute(id, { action: "ask", text: "请审批提交" });
  employee.busy.delete(id);
  for (const action of ["answer", "resume"]) {
    await assert.rejects(employee.control({ action, id, text: "同意", replyKind: "input", autonomy: "auto" }));
  }
  assert.equal((await current()).status, "approval");
});

test("指导中执行中断不自动重试或重复用户操作", async t => {
  const { employee, current, add } = await fixture(t);
  await add("light", "guided");
  const task = await current();
  assert.equal(employee.recover(task, "unknown result"), "waiting");
  assert.equal(task.waitReason, "decision");
  assert.equal(task.nextCheckAt, 0);
  assert.equal(canSkipPlan(task), false);
});

test("生成工具请求期间用户接手，本批过时操作不再派发", async t => {
  const { engine, store, chat, employee, run, current } = await fixture(t);
  let round = 0;
  engine.providers.chat = async () => {
    switch (++round) {
      case 1: return call("employee_task_create", { instructions: "查项目名称", executionDepth: "light" }) as any;
      case 2:
        await employee.control({ action: "resume", id: (await current()).id, text: "先停在这里，我来指导", autonomy: "guided" });
        return call("read", { path: resolve("package.json") }) as any;
      case 3: return { role: "assistant", text: "已停在读取文件之前。" };
      default: throw Error("unexpected extra round");
    }
  };
  await engine.run(chat.id, { role: "user", text: "查项目名称" });
  const task = await run();
  assert.equal(task.waitReason, "next_instruction");
  assert.equal(task.autonomy, "guided");
  const read = (await store.messages(task.workSession)).find(row => row.name === "read");
  assert.equal(read?.error, true);
  assert.match(read?.text || "", /尚未执行/);
  assert.equal(round, 3);
});
