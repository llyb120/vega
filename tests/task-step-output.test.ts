import { workerOwner, withReviewer } from "./worker-fixture";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, readdir, readFile, rm, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import ts from "typescript";
import { redactMessageForViewer } from "../server/core/user-config";
import { check, Auth } from "../server/core/auth";
import { BOT_ARCHIVE } from "../server/core/bot-sharing";
import { chatHistory, withoutStepOutputs } from "../server/core/chat-page";
import { resolveStepOutputIndex } from "../shared/step-output.js";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Tools } from "../server/core/tools";
import type { TaskGroup } from "../server/core/employee";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { checkArgs, employeeTools, toInternal } from "../server/core/public-tools";

async function fixture() {
  const store = await Store.open(":memory:");
  await store.put("models.dev",{at:Date.now(),data:{}});
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  await store.put("config", { scenes: { lightweight: ["fixture/model"], coding: ["fixture/model"] }, provider: { fixture: { api: "openai-completions", baseURL: "https://unused.test", models: { model: { limit: { context: 128000, output: 8192 } } } } } });
  const employee = await engine.employee.for((await engine.employee.create({ name: "热心市民小周" }, "u1")).id);
  const chat = await employee.chat("u1");
  return { store, engine, employee, chat };
}

const plan = [
  { content: "设计测试场景用例", status: "completed" },
  { content: "执行测试并交付结果", status: "in_progress" },
];
const scenarios = "# 测试场景与用例\n\n" + "- 登录：验证正常、异常和边界条件；这是设计，尚未执行。\n".repeat(20);

test("步骤产物可在任务运行中完整交给用户，之后继续任务并独立完成最终交付", { timeout: 10000 }, async () => {
  const { store, engine, employee, chat } = await fixture();
  await workerOwner(store, "u1");
  let release!: () => void, announce!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const published = new Promise<void>((resolve) => { announce = resolve; });
  let phase = 0;
  const verification = "# 登录验证报告\n\n正常账号返回 HTTP 200，错误密码返回 HTTP 401，空密码由表单拦截。三项均符合预期。";
  const reply = (name: string, args: any, text = "") => ({ role: "assistant", model: "fixture/model", text, calls: [{ id: "call-" + phase, name, arguments: args }] });
  engine.providers.chat = withReviewer(async (_model, _system, messages, definitions, _signal, _emit, sessionId) => {
    assert(definitions.some((tool) => tool.name === "task_progress"));
    const promptPayload = _system + "\n" + JSON.stringify(messages);
    assert.match(promptPayload, /用户明确要求单独导出/);
    assert.match(promptPayload, /具体结论和可核对的证据/);
    assert.match(promptPayload, /task_progress 不结束本轮/);
    phase++;
    if (phase === 1) return reply("task_progress", { message: "先设计用例", plan: [{ ...plan[0], status: "in_progress" }, { ...plan[1], status: "pending" }] });
    if (phase === 2) {
      engine.redactors.get(sessionId!)!.add("private-test-token");
      return reply("task_progress", { message: "测试用例已设计，接着执行", plan, stepOutput: { step: 1, text: scenarios } });
    }
    if (phase === 3) {
      const receipt = messages.findLast((message) => message.role === "tool" && message.name === "task_progress");
      assert.match(receipt?.text || "", /stepOutput/);
      announce();
      await gate;
      return reply("task_progress", { message: "再次提交同一份用例", stepOutput: { step: 1, text: scenarios } });
    }
    if (phase === 4) {
      const receipts = messages.filter((message) => message.role === "tool" && message.name === "task_progress");
      const first = JSON.parse(receipts.at(-2)!.text!.replace(/^\[m\d+\]\s*/, "")).stepOutput;
      const repeated = JSON.parse(receipts.at(-1)!.text!.replace(/^\[m\d+\]\s*/, "")).stepOutput;
      assert.deepEqual(repeated, { step: 1, ref: first.ref, duplicate: true }, "新消息序号也应沿用原产物回执");
      return reply("task_progress", { message: "执行完成", plan: [plan[0], { ...plan[1], status: "completed" }], stepOutput: { step: 2, text: verification } });
    }
    assert.equal(phase, 5);
    return reply("task_complete", { evidence: "已执行并核对测试结果。", summary: "测试完成。" });
  });
  try {
    const created = await employee.execute("", { action: "add", kind: "todo", text: "设计用例、执行测试并交付结果" });
    await employee.update((state) => { state.tasks[0].status = "running"; });
    employee.busy.set(created.value.id, { computer: false, session: "" });
    const running = employee.run(employee.task(await employee.state(), created.value.id));
    await Promise.race([published, new Promise<never>((_, reject) => setTimeout(() => reject(Error("步骤产物未送达")), 5000))]);
    const interim = employee.task(await employee.state(), created.value.id);
    assert.equal(interim.status, "running", "输出步骤产物不结束任务");
    assert.deepEqual(interim.plan, plan);
    assert.equal(interim.stepOutputs.length, 1);
    assert.equal(interim.stepOutputs[0].label, plan[0].content);
    assert.equal(interim.stepOutputs[0].text, scenarios, "产物完整保存在独立字段");
    const message = (await store.messages(chat.id)).find((item) => item.stepOutput)!;
    assert.equal(message.text, "测试用例已设计，接着执行", "对话正文只保留简短进度");
    assert.equal(typeof message.stepOutput === "object" && message.stepOutput.text, scenarios, "产物以独立数据交给用户");
    assert(!message.text?.includes(scenarios));
    assert.equal(message.delivery, undefined, "步骤产物不是最终交付");
    assert.equal(message.tasks?.[0].id, created.value.id);
    release();
    await running;
    const finished = employee.task(await employee.state(), created.value.id);
    assert.equal(finished.status, "done");
    assert.equal(finished.stepOutputs[0].text, scenarios, "后续计划更新和最终交付不会抹掉阶段产物");
    assert.equal(finished.stepOutputs[1].text, verification, "同一任务可以有多个独立成果");
    assert.equal((await employee.findTask(created.value.id))!.stepOutputs.length, 2, "产物已保存在任务记录中");
    assert.equal(finished.deliverable, "", "已发出的步骤产物不会被误判为最终正文");
    assert.equal(finished.completion, "已执行并核对测试结果。");
    assert.equal(finished.result, "测试完成。\n\n---\n\n**验证证据**\n\n已执行并核对测试结果。");
    assert.equal((await store.messages(chat.id)).filter((item) => item.stepOutput).length, 2);
  } finally { release(); await engine.close(); await store.close(); }
});

test("产物占位和同条续做日志只保存进度；用户明确要导出的记录仍可显式提交", async () => {
  const { store, engine, employee, chat } = await fixture();
  try {
    const { value: { id } } = await employee.execute("", { action: "add", kind: "todo", text: "核对后端，最终请将续做记录单独导出" });
    const session = await store.newSession({ employeeId: employee.employeeId, taskId: id, ownerId: "u1" });
    await employee.update((state) => { Object.assign(state.tasks[0], { status: "running", workSession: session.id }); });
    employee.busy.set(id, { computer: false, session: session.id });
    const tools = await Tools.create(engine, session, await engine.config(), new AbortController().signal, () => {});
    let n = 0;
    const submit = async (stepOutput: object, text = "") => {
      const call = { id: `progress-${++n}`, name: "task_progress", arguments: { plan, message: `进度 ${n}`, tellUser: true, stepOutput } };
      await store.append(session.id, { role: "assistant", model: "fixture/model", text, calls: [call] });
      return (await tools.execute(call, {} as any)).value;
    };
    const empty = { step: 0, text: "", ref: 0, paths: [] };
    const resumeNote = "续做记录：已核对后端分支，正在定位问题。";
    const placeholders = [
      empty,
      { ...empty, step: 1 },
      { ...empty, step: 1, text: " \n " },
      { ...empty, step: 1, preview: { dir: "", entry: "", title: "" } },
      { step: 1 },
    ];
    for (const stepOutput of placeholders) {
      const result = await submit(stepOutput, stepOutput === empty ? "" : resumeNote);
      assert.equal(result.toldUser, false);
      assert.equal(result.stepOutput, undefined);
    }
    const saved = (await employee.findTask(id))!;
    assert.deepEqual(saved.plan, plan);
    assert.equal(saved.progress.length, placeholders.length);
    assert.equal(saved.stepOutputs, undefined);
    assert.equal((await store.messages(chat.id)).filter((m) => m.progress && !m.stepOutput).length, 0);
    await assert.rejects(submit({ ...empty, text: "实际产物" }), /step/);
    await assert.rejects(submit({ ...empty, step: 1, ref: 999 }), /非空正文/);
    await assert.rejects(submit({ ...empty, step: 1, ref: 999, text: "实际产物" }), /只能选一个/);
    await assert.rejects(submit({ ...empty, step: 1, typo: true }), /不接受字段/);
    await assert.rejects(submit({ step: 1, preview: { dir: "", title: "缺少目录" } }), /dir/);
    const withEmptyPreview = await submit({ step: 1, text: resumeNote, preview: { dir: "", entry: "", title: "" } });
    assert.equal(withEmptyPreview.stepOutput.step, 1);
    assert.equal(withEmptyPreview.stepOutput.preview, undefined);
    assert.equal((await employee.findTask(id))!.stepOutputs[0].text, resumeNote);
    assert.equal((await employee.findTask(id))!.stepOutputs[0].preview, undefined);
    const artifact = await submit({ step: 1, text: resumeNote + "（第二次）" });
    assert.equal(artifact.stepOutput.step, 1);
    assert.equal((await employee.findTask(id))!.stepOutputs[1].text, resumeNote + "（第二次）");
  } finally { await engine.close(); await store.close(); }
});

test("步骤产物引用原任务正文，拒绝无效引用，重复引用不重复发消息，计划重排后保留原步骤说明", async () => {
  const { store, engine, employee, chat } = await fixture();
  try {
    const created = await employee.execute("", { action: "add", kind: "todo", text: "设计并测试" });
    const session = await store.newSession({ employeeId: employee.employeeId, taskId: created.value.id, ownerId: "u1", cwd: process.cwd() });
    const body = await store.append(session.id, { role: "assistant", model: "fixture/model", text: scenarios });
    const receipt = await store.append(session.id, { role: "tool", text: JSON.stringify({ textRef: body.seq }) });
    await store.append(session.id, { role: "user", text: "不能作为产物引用" });
    await employee.update((state) => { Object.assign(state.tasks[0], { status: "running", workSession: session.id, plan }); });
    employee.busy.set(created.value.id, { computer: false, session: session.id });
    const submit = (stepOutput: any, extra: any = {}) => employee.execute(created.value.id, { action: "progress", text: "设计结果", stepOutput, ...extra });
    await assert.rejects(submit({ step: 3, ref: body.seq }), /有效步骤/);
    await assert.rejects(submit({ step: 1, ref: receipt.seq + 1 }), /模型写出的非空正文/);
    await assert.rejects(submit({ step: 1 }), /同一条回复/);
    assert.equal((await employee.state()).tasks[0].stepOutputs, undefined);
    const saved = await submit({ step: 1, ref: receipt.seq }, { tellUser: true });
    assert.equal(saved.value.stepOutput.ref, body.seq, "工具回执的 textRef 指向正文");
    assert.equal(saved.value.stepOutput.duplicate, false);
    const duplicate = await submit({ step: 1, ref: body.seq });
    assert.equal(duplicate.value.stepOutput.duplicate, true);
    assert.equal((await store.messages(chat.id)).filter((item) => item.stepOutput).length, 1);
    await employee.execute(created.value.id, { action: "progress", text: "调整计划", plan: [plan[1], plan[0]] });
    const output = (await employee.state()).tasks[0].stepOutputs[0];
    assert.deepEqual([output.step, output.label, output.text], [1, plan[0].content, scenarios]);
    const tooLong = await store.append(session.id, { role: "assistant", model: "fixture/model", text: "长".repeat(64001) });
    await assert.rejects(submit({ step: 1, ref: tooLong.seq }), /最多 64000/);
    assert.equal((await employee.state()).tasks[0].stepOutputs.length, 1);
    const revision = await store.append(session.id, { role: "assistant", model: "fixture/model", text: "新增一项设计用例" });
    const distinct = await submit({ step: 1, ref: revision.seq }, { plan });
    assert.equal(distinct.value.stepOutput.duplicate, false, "相同步骤和标题的不同正文不应合并");
    assert.equal((await employee.state()).tasks[0].stepOutputs.length, 2);
  } finally { await engine.close(); await store.close(); }
});

for (const inGroup of [false, true]) test(`步骤产物与来源${inGroup ? "群聊" : "私聊"}卡片一起回滚，失败重试只交付一次`, async () => {
  const { store, engine, employee, chat } = await fixture();
  try {
    let destination = chat.id, group: TaskGroup | undefined;
    if (inGroup) {
      for (const [id, name] of [["u1", "alice"], ["u2", "bob"]]) await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", id, name, "x", "operator", 0, Date.now(), 0);
      const created = await engine.groups.create({ id: "u1", role: "operator" }, { name: "产物事务测试群", users: ["u2"], employees: [employee.employeeId] });
      destination = (await engine.groups.get(created.id))!.session;
      group = { groupId: created.id, name: "产物事务测试群", hop: 0, requester: { kind: "user", id: "u2", name: "bob" }, byOwner: false };
    }
    const created = await employee.execute("", { action: "add", kind: "todo", text: "交付步骤报告" });
    const session = await store.newSession({ employeeId: employee.employeeId, taskId: created.value.id, ownerId: "u1", cwd: process.cwd() });
    const body = await store.append(session.id, { role: "assistant", model: "fixture/model", text: "步骤报告正文" });
    await employee.update((state) => { Object.assign(state.tasks[0], { status: "running", workSession: session.id, plan, group }); });
    employee.busy.set(created.value.id, { computer: false, session: session.id });
    const input = { action: "progress", text: "报告已准备", stepOutput: { step: 1, ref: body.seq, paths: ["report.txt"] } };
    const submit = () => employee.execute(created.value.id, input, undefined, undefined, [{ name: "report.txt", data: Buffer.from("report contents") }]);
    const blobCount = async () => Number((await store.one("SELECT count(*) AS n FROM blobs"))!.n);
    const deliverableCount = async () => {
      const dir = join(store.files.task(employee.employeeId, created.value.id), "deliverables");
      return await readdir(dir).then((entries) => entries.length, () => 0);
    };
    const notices: boolean[] = [];
    engine.events.on("event", (event) => {
      if (event.type === "message_end" && event.session === destination) notices.push(store.db.inTransaction);
    });
    let failAppend = true, failSave = false;
    const append = store.append.bind(store), save = employee.save.bind(employee), putTask = store.putEmployeeTask.bind(store);
    store.append = async (key, message) => {
      if (key === destination && message.stepOutput && failAppend) { failAppend = false; throw Error("step card append failed"); }
      return append(key, message);
    };
    employee.save = async (state) => {
      await save(state);
      if (failSave) { failSave = false; throw Error("step task save failed"); }
    };
    store.putEmployeeTask = async (emp, id, active, createdAt, data, meta) => {
      await putTask(emp, id, active, createdAt, data, meta);
      if (failSave && id === created.value.id) { failSave = false; throw Error("step task save failed"); }
    };
    for (const failure of ["append", "save"]) {
      failSave = failure === "save";
      await assert.rejects(submit(), failure === "append" ? /step card append failed/ : /step task save failed/);
      assert.equal((await employee.findTask(created.value.id))!.stepOutputs, undefined, "没有已落库但未交付的产物");
      assert.equal((await store.messages(destination)).filter((message) => message.stepOutput).length, 0, "失败事务不留下产物卡片");
      assert.equal(await deliverableCount(), 0, "文件快照也随事务回滚清理");
      assert.equal(await blobCount(), 0, "不再写入 DB blobs 表");
      assert.deepEqual(notices, [], "回滚时不提前通知来源对话");
    }
    const saved = await submit();
    assert.equal(saved.value.stepOutput.duplicate, false);
    assert.equal((await submit()).value.stepOutput.duplicate, true);
    const outputs = (await employee.findTask(created.value.id))!.stepOutputs;
    const cards = (await store.messages(destination)).filter((message) => message.stepOutput);
    assert.equal(outputs.length, 1);
    assert.equal(cards.length, 1);
    assert.equal(await deliverableCount(), 1);
    assert.equal(await blobCount(), 0);
    assert.equal(typeof cards[0].stepOutput === "object" && cards[0].stepOutput.files?.[0].url, outputs[0].files[0].url);
    if (!inGroup) assert.deepEqual(notices, [false], "仅在提交后通知一次");
  } finally { await engine.close(); await store.close(); }
});

test("private employee chat and task-detail endpoints project artifacts only when requested", { skip: process.env.VEGA_TEST_DEPLOYED !== "1", timeout: 30000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "vega-step-http-")), db = join(dir, "test.db"), setup = randomBytes(32).toString("base64url");
  const seeded = await Store.open(db);
  const auth = new Auth(seeded, setup);
  const account = await auth.setup({ setupToken: setup, username: "step-owner", password: "only-for-fixture-password" });
  const engine = await Engine.create(seeded, new Catalog(seeded, new Subscriptions(seeded, "")), new Chrome(seeded, new ChromeBridge(), ""));
  engine.employee.closed = true;
  const employee = await engine.employee.for((await engine.employee.create({ name: "热心市民小林" }, account.principal.user.id)).id);
  const chat = await employee.chat(account.principal.user.id);
  const created = await employee.execute("", { action: "add", kind: "todo", text: "生成报告" });
  const body = "PRIVATE_STEP_RESULT_" + "detail".repeat(1000), output = { step: 1, label: "方案", text: body };
  await employee.update((state) => {
    state.sleeping = true;
    Object.assign(employee.task(state, created.value.id), { status: "done", result: "最终结论", stepOutputs: [output] });
  });
  await seeded.append(chat.id, { role: "assistant", text: "已生成", stepOutput: output, tasks: [{ id: created.value.id, title: "生成报告", status: "queued" }] });
  await engine.close(); await seeded.close();
  const reserve = createServer(); await new Promise<void>((resolve) => reserve.listen(0, "127.0.0.1", resolve));
  const port = (reserve.address() as any).port; await new Promise<void>((resolve) => reserve.close(() => resolve()));
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [resolve(".output/server/index.mjs")], { env: { ...process.env, VEGA_DB: db, VEGA_TOKEN: setup, NITRO_HOST: "127.0.0.1", NITRO_PORT: String(port), VEGA_PUBLIC_URL: base, VEGA_BASE_PATH: "" }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let logs = "";
  child.stdout!.on("data", (data) => { logs += data; });
  child.stderr!.on("data", (data) => { logs += data; });
  try {
    let ready = false;
    for (let i = 0; i < 200 && !ready && child.exitCode === null; i++) { try { ready = (await fetch(base + "/api/auth/me")).ok; } catch {} if (!ready) await new Promise((resolve) => setTimeout(resolve, 50)); }
    assert(ready, `fixture server did not start: ${logs}`);
    const login = await fetch(base + "/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json", Origin: base }, body: JSON.stringify({ username: "step-owner", password: "only-for-fixture-password" }) });
    assert(login.ok); const cookie = login.headers.get("set-cookie")!.split(";")[0];
    const get = async (path: string) => { const response = await fetch(base + "/api" + path, { headers: { Cookie: cookie } }); assert(response.ok, `${path}: ${response.status}`); return response.json() as Promise<any>; };
    const summary = await get(`/employees/${employee.employeeId}?stepSummaries=1`);
    assert.equal(summary.tasks[0].stepOutputs, undefined);
    const detailed = await get(`/employees/${employee.employeeId}`);
    assert.equal(detailed.tasks[0].stepOutputs[0].text, body);
    const page = await get(`/employees/${employee.employeeId}/chat?limit=60&stepSummaries=1`);
    const card = page.messages.find((message: any) => message.stepOutput);
    assert.deepEqual(card.stepOutput, { step: 1, label: "方案", omitted: true });
    assert(!JSON.stringify(page).includes(body));
    const original = await get(`/employees/${employee.employeeId}/chat?before=${card.seq + 1}&limit=1`);
    assert.equal(original.messages[0].stepOutput.text, body);
    const { csrfToken } = await login.json() as { csrfToken: string };
    const id = created.value.id, path = `/employees/${employee.employeeId}`;
    const annotate = async (mode: string, version: number) => {
      const response = await fetch(base + "/api" + path + "/control", {
        method: "POST", headers: { "Content-Type": "application/json", Origin: base, Cookie: cookie, "X-CSRF-Token": csrfToken },
        body: JSON.stringify({ id, action: "annotate", review: { target: -1, mode, version, notes: [{ start: 2, quote: "结论", comment: "补充依据" }] } }),
      });
      assert(response.ok, await response.clone().text());
      return response.json() as Promise<any>;
    };
    const saved = await annotate("save", 0);
    assert.equal(saved.id, undefined);
    assert.equal(saved.quoteTask, undefined);
    const list = await get(path + "?stepSummaries=1");
    assert.equal(list.tasks.length, 1);
    assert.equal(list.tasks[0].artifactReviews, undefined);
    assert.equal(list.tasks[0].artifactVersion, "1");
    const detail = await get(path + "/tasks/" + id);
    assert.equal(detail.artifactReviews[0].notes[0].comment, "补充依据");
    assert.equal(detail.result, "最终结论");
    const followUp = await annotate("follow_up", 1);
    assert.equal(followUp.parentId, id);
    assert.equal(followUp.edgeKind, "follow_up");
    assert.equal((await get(path + "/tasks/" + followUp.id)).chainId, (await get(path + "/tasks/" + id)).chainId);
  } finally {
    if (child.exitCode === null) { child.kill(); await new Promise<void>((resolve) => child.once("exit", () => resolve())); }
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("公开工具接收步骤产物参数，缺失步骤或非法引用不会进入执行器", () => {
  const context: any = { kind: "task", taskId: "t" };
  const schema = employeeTools(context).find((tool) => tool.name === "task_progress")!.parameters;
  assert.match(schema.properties.stepOutput.description, /可核对的证据/);
  assert.match(schema.properties.stepOutput.description, /用户明确要求单独导出/);
  assert.match(schema.properties.stepOutput.description, /stepOutput\.text/);
  assert.match(schema.properties.stepOutput.properties.paths.description, /stepOutput\.text/);
  const args = checkArgs(schema, { message: "已设计", stepOutput: { step: 1, label: "详版调研报告", text: "产物", paths: ["dist/app.zip"] } });
  assert.deepEqual(toInternal("task_progress", args, context).args, { action: "progress", text: "已设计", stepOutput: { step: 1, label: "详版调研报告", text: "产物", paths: ["dist/app.zip"] } });
  const emptyLabelArgs = checkArgs(schema, { message: "已设计", stepOutput: { step: 1, label: "", text: "产物" } });
  assert.deepEqual(toInternal("task_progress", emptyLabelArgs, context).args, { action: "progress", text: "已设计", stepOutput: { step: 1, text: "产物" } });
  assert.throws(() => checkArgs(schema, { message: "已设计", stepOutput: { step: 1, label: "长".repeat(121), text: "产物" } }), /120/);
  const complete = employeeTools(context).find((tool) => tool.name === "task_complete")!;
  assert.match(complete.description, /步骤产物不会自动算作最终正文/);
  assert.match(complete.parameters.properties.files.description, /stepOutput\.text/);
  assert.throws(() => checkArgs(schema, { message: "已设计", stepOutput: {} }), /step/);
  assert.throws(() => checkArgs(schema, { message: "已设计", stepOutput: { step: 1, ref: "bad" } }), /ref/);
});

test("群聊成员能看到步骤产物但不能取得私有会话引用，产物中的 @ 不触发额外任务", async () => {
  const { store, engine, employee, chat } = await fixture();
  try {
    for (const [id, name] of [["u1", "alice"], ["u2", "bob"]]) await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", id, name, "x", "operator", 0, Date.now(), 0);
    const owner = { id: "u1", role: "operator" }, guest = { id: "u2", role: "operator" };
    const group = await engine.groups.create(owner, { name: "测试群", users: ["u2"], employees: [employee.employeeId] });
    const created = await employee.execute("", { action: "add", kind: "todo", text: "设计场景" });
    const session = await store.newSession({ employeeId: employee.employeeId, taskId: created.value.id, ownerId: "u1", cwd: process.cwd() });
    const body = await store.append(session.id, { role: "assistant", model: "fixture/model", text: "用例：@热心市民小周 不应触发新的工作。" });
    await employee.update((state) => { Object.assign(state.tasks[0], { status: "running", workSession: session.id, plan, group: { groupId: group.id, name: "测试群", hop: 0, requester: { kind: "user", id: "u2", name: "bob" }, byOwner: false } }); });
    employee.busy.set(created.value.id, { computer: false, session: session.id });
    let dispatches = 0;
    engine.groups.dispatch = async () => { dispatches++; };
    await employee.execute(created.value.id, { action: "progress", text: "已设计", stepOutput: { step: 1, ref: body.seq } });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(dispatches, 0, "产物是数据，不按 @ 派单");
    const groupSession = (await engine.groups.get(group.id))!.session;
    const message = (await store.messages(groupSession)).find((item) => item.stepOutput)!;
    assert.equal(message?.text, "已设计");
    assert.equal(typeof message?.stepOutput === "object" && message.stepOutput.text, body.text, "群聊正文与产物分开");
    assert.equal((await store.messages(chat.id)).filter((item) => item.stepOutput).length, 0, "只发回来源群聊");
    const shared = (await engine.groups.tasks(guest, group.id)).members.find((member) => member.id === employee.employeeId)!.tasks[0] as any;
    assert.deepEqual(shared.stepOutputs.map((output: any) => [output.step, output.label, output.text]), [[1, plan[0].content, body.text]]);
    assert.equal(shared.stepOutputs[0].session, undefined);
    assert.equal(shared.stepOutputs[0].ref, undefined);
    assert.equal(shared.workSession, undefined);
    // Exercise the real group HTTP router with the same membership checks as the browser.
    const source = await readFile("server/routes/api/[...path].ts", "utf8");
    const fragment = source.slice(source.indexOf("function slimMessage("), source.indexOf("async function sessionRecord(")) +
      source.slice(source.indexOf("async function groupRoute("));
    const javascript = ts.transpileModule(fragment, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    const route = new Function("app", "check", "chatHistory", "withoutStepOutputs", "redactMessageForViewer", "BOT_ARCHIVE",
      javascript + "\nreturn groupRoute;")(() => ({ engine, store }), check, chatHistory, withoutStepOutputs, redactMessageForViewer, BOT_ARCHIVE);
    const call = (parts: string[], user: any, query = "") => route(["groups", group.id, ...parts], "GET", {}, { user }, new URLSearchParams(query));
    const page = await call(["messages"], guest, "limit=200&stepSummaries=1");
    const card = page.messages.find((row: any) => row.stepOutput);
    assert.deepEqual(card.stepOutput, { step: 1, label: plan[0].content, index: 0, at: shared.stepOutputs[0].at, omitted: true });
    assert(!JSON.stringify(page).includes(body.text!));
    const original = await call(["messages"], guest, `before=${card.seq + 1}&limit=1`);
    assert.equal(original.messages[0].stepOutput.text, body.text, "an authorized member can fetch the original on demand");
    const overview = await call(["tasks"], guest, "stepSummaries=1");
    assert.equal(overview.members[0].tasks[0].stepOutputs, undefined);
    const detail = await call(["tasks", employee.employeeId, created.value.id], guest);
    assert.equal(detail.stepOutputs[0].text, body.text);
    assert.equal((await call(["tasks"], guest)).members[0].tasks[0].stepOutputs[0].text, body.text, "the original API stays compatible");
    await assert.rejects(call(["messages"], { id: "outsider", role: "operator" }, "stepSummaries=1"));
  } finally { await engine.close(); await store.close(); }
});

test("含阶段报告/测试用例的步骤未交 stepOutput 即推进或完成时，task_progress 给出轻量提醒；已交或普通步骤不打扰", async () => {
  const { store, engine, employee } = await fixture();
  try {
    const created = await employee.execute("", { action: "add", kind: "todo", text: "需求全流程" });
    const session = await store.newSession({ employeeId: employee.employeeId, taskId: created.value.id, ownerId: "u1", cwd: process.cwd() });
    await employee.update((state) => { Object.assign(state.tasks[0], { status: "running", workSession: session.id }); });
    employee.busy.set(created.value.id, { computer: false, session: session.id });

    const basePlan = [
      { content: "读取需求并确认范围", status: "completed" },
      { content: "产出详版调研报告与测试用例设计", status: "pending" },
      { content: "开发并合并代码", status: "pending" },
      { content: "环境验收并交付", status: "pending" },
    ];
    const r0 = await employee.execute(created.value.id, { action: "progress", text: "已读完需求", plan: basePlan });
    assert.equal(r0.value.next, "Continue the current step", "非产物步骤完成不打扰");

    // 跳过第 2 步直接完成第 3 步：给出轻量提醒
    const skippedPlan = basePlan.map((s, idx) => idx === 1 ? { ...s, status: "in_progress" } : idx === 2 ? { ...s, status: "completed" } : s);
    const r1 = await employee.execute(created.value.id, { action: "progress", text: "已完成开发", plan: skippedPlan });
    assert.match(r1.value.next, /第 2 步尚未通过 stepOutput 输出阶段产物/);

    // 第 2 步直接标 completed 却没交 stepOutput：给出补交提醒
    const completedWithoutOutput = skippedPlan.map((s, idx) => idx === 1 ? { ...s, status: "completed" } : s);
    const r2 = await employee.execute(created.value.id, { action: "progress", text: "补标报告完成", plan: completedWithoutOutput });
    assert.match(r2.value.next, /第 2 步已标为 completed 但尚未提交 stepOutput/);

    // 补交第 2 步 stepOutput 后，再次推进不再重复提醒
    await store.append(session.id, {
      role: "assistant",
      model: "fixture/model",
      text: "",
      calls: [{ id: "step-2", name: "task_progress", arguments: { message: "补交调研报告", stepOutput: { step: 2, text: "# 调研报告" } } }],
    });
    await employee.execute(created.value.id, { action: "progress", text: "补交调研报告", stepOutput: { step: 2, text: "# 调研报告" } });
    const r3 = await employee.execute(created.value.id, {
      action: "progress",
      text: "进入验收",
      plan: completedWithoutOutput.map((s, idx) => idx === 3 ? { ...s, status: "in_progress" } : s),
    });
    assert.equal(r3.value.next, "Continue the current step");
  } finally { await engine.close(); await store.close(); }
});

test("同一步骤可分别提交多份显式命名独立产物并独立追加更新，不同标题相同正文不误去重，周期截断同步平移批注目标", async () => {
  const { store, engine, employee, chat } = await fixture();
  try {
    const created = await employee.execute("", { action: "add", kind: "todo", text: "输出三份独立产物并按需修订" });
    const id = created.value.id;
    const session = await store.newSession({ employeeId: employee.employeeId, taskId: id, ownerId: "u1", cwd: process.cwd() });
    const multiPlan = [
      { content: "输出详版调研报告、详版测试用例、详版改动方案三份独立产物", status: "in_progress" },
    ];
    await employee.update((state) => { Object.assign(state.tasks[0], { status: "running", workSession: session.id, plan: multiPlan }); });
    employee.busy.set(id, { computer: false, session: session.id });

    let callSeq = 0;
    const submitStep = async (stepOutput: any, msg = "提交产物") => {
      const callId = `multi-${++callSeq}`;
      await store.append(session.id, {
        role: "assistant",
        model: "fixture/model",
        text: "",
        calls: [{ id: callId, name: "task_progress", arguments: { message: msg, stepOutput } }],
      });
      return (await employee.execute(id, { action: "progress", text: msg, stepOutput })).value;
    };

    // Whitespace-only explicit label is rejected at input boundary.
    await assert.rejects(submitStep({ step: 1, label: "  \n ", text: "# 空标题" }), /stepOutput\.label/);

    // 5 independent submissions on step 1: 3 artifacts + 2 updates of 详版调研报告
    const r1 = await submitStep({ step: 1, label: "  详版调研报告  ", text: "# 详版调研报告\n初稿" }, "初版报告");
    assert.equal(r1.stepOutput.duplicate, false);
    // Exact retry is idempotent
    const r1Dup = await submitStep({ step: 1, label: "详版调研报告", text: "# 详版调研报告\n初稿" }, "重试初版报告");
    assert.equal(r1Dup.stepOutput.duplicate, true);

    await submitStep({ step: 1, label: "详版调研报告", text: "# 详版调研报告（修订版 v2）\n补充口径" }, "报告 v2");
    await submitStep({ step: 1, label: "详版测试用例", text: "共用模板正文" }, "测试用例");
    // Distinct artifact label with identical body text MUST save AND emit its own chat notice!
    await submitStep({ step: 1, label: "详版改动方案", text: "共用模板正文" }, "改动方案");
    await submitStep({ step: 1, label: "详版调研报告", text: "# 详版调研报告（定稿 v3）\n最终口径 B" }, "报告 v3");

    const savedTask = (await employee.findTask(id))!;
    assert.equal(savedTask.stepOutputs.length, 5);
    assert.deepEqual(
      savedTask.stepOutputs.map((o: any) => [o.step, o.label, o.explicitLabel]),
      [
        [1, "详版调研报告", true],
        [1, "详版调研报告", true],
        [1, "详版测试用例", true],
        [1, "详版改动方案", true],
        [1, "详版调研报告", true],
      ],
    );
    assert.equal(savedTask.stepOutputs[0].text, "# 详版调研报告\n初稿", "初版不被新版覆盖");
    assert.equal(savedTask.stepOutputs[4].text, "# 详版调研报告（定稿 v3）\n最终口径 B");

    const chatCards = (await store.messages(chat.id)).filter((m) => m.stepOutput);
    assert.equal(chatCards.length, 5, "每次独立产出与更新都生成各自的聊天入口（含同正文不同标题产物）");
    assert.deepEqual(
      chatCards.map((m: any) => [m.stepOutput.index, m.stepOutput.label, m.stepOutput.at]),
      savedTask.stepOutputs.map((o: any, idx: number) => [idx, o.label, o.at]),
    );

    const summaryPage = await chatHistory(store, chat.id, new URLSearchParams("limit=20&stepSummaries=1"));
    const summarySteps = summaryPage.messages.filter((m) => m.stepOutput).map((m) => m.stepOutput);
    assert.equal(summarySteps.length, 5);
    assert.deepEqual(summarySteps[0], {
      step: 1,
      label: "详版调研报告",
      revisionFamily:savedTask.stepOutputs[0].revisionFamily,
      index: 0,
      at: savedTask.stepOutputs[0].at,
      omitted: true,
    });
    assert(!JSON.stringify(summaryPage).includes("最终口径 B"));

    // Recurring task rolling truncation (>50) shifts surviving artifactReviews targets, keeps DELIVERY (-1),
    // and guarantees strictly monotonic `at` even when Date.now() returns the exact same millisecond.
    await employee.update((state) => {
      const t = employee.task(state, id);
      t.schedule = { dueAt: Date.now() + 3600_000, repeat: { kind: "interval", everyMinutes: 60 }, request: "巡检" };
      t.stepOutputs = Array.from({ length: 49 }, (_, i) => ({
        step: 1,
        label: `产物-${i}`,
        explicitLabel: true,
        text: `body-${i}`,
        session: session.id,
        ref: i + 1,
        fingerprint: `fp-${i}`,
        at: 1000 + i,
      }));
      delete t.lastStepOutputAt;
      t.artifactReviews = [
        { target: -1, version: 1, notes: [{ start: 0, quote: "总结", comment: "保留交付批注" }] },
        { target: 0, version: 1, notes: [{ start: 0, quote: "body-0", comment: "将被截断淘汰" }] },
        { target: 5, version: 2, notes: [{ start: 0, quote: "body-5", comment: "应平移到下标 4" }] },
      ];
    });
    const realDateNow = Date.now;
    const frozenMs = 2000;
    Date.now = () => frozenMs;
    try {
      // Append 50th (index 49) and 51st (triggers splice of index 0, shifting 50th -> 48 and 51st -> 49) in the same millisecond!
      await submitStep({ step: 1, label: "同名巡检报告", text: "同毫秒初稿" }, "第50条");
      await submitStep({ step: 1, label: "同名巡检报告", text: "同毫秒修订" }, "第51条");
      // Roll 49 more times so "同毫秒初稿" is evicted while "同毫秒修订" survives at index 0!
      for (let k = 0; k < 49; k++) {
        await submitStep({ step: 1, label: `后续-${k}`, text: `later-${k}` }, `后续 ${k}`);
      }
    } finally {
      Date.now = realDateNow;
    }
    const rolled = (await employee.findTask(id))!;
    assert.equal(rolled.stepOutputs.length, 50);
    assert.equal(rolled.stepOutputs[0].text, "同毫秒修订");
    const allChatSteps = (await chatHistory(store, chat.id, new URLSearchParams("limit=200&stepSummaries=1")))
      .messages.filter((m) => (m.stepOutput as any)?.label === "同名巡检报告")
      .map((m) => m.stepOutput as any);
    assert.equal(allChatSteps.length, 2);
    assert.notEqual(allChatSteps[0].at, allChatSteps[1].at, "same-millisecond writes receive distinct monotonic at");
    assert.equal(resolveStepOutputIndex(rolled.stepOutputs, allChatSteps[0]), -1, "evicted same-ms card does not mis-jump to surviving revision");
    assert.equal(resolveStepOutputIndex(rolled.stepOutputs, allChatSteps[1]), 0, "surviving same-ms card resolves to shifted index 0");
    assert.deepEqual(
      rolled.artifactReviews?.map((r: any) => [r.target, r.notes[0].comment]),
      [[-1, "保留交付批注"]],
    );
  } finally { await engine.close(); await store.close(); }
});

test("阶段产物按精确基线修订，完整保留已归档正文图片附件及网页资源", async()=>{
  const {store,engine,employee,chat}=await fixture();
  try{
    const created=await employee.execute("",{action:"add",kind:"todo",text:"修订图文方案"});
    const id=created.value.id;
    const session=await store.newSession({employeeId:employee.employeeId,taskId:id,ownerId:"u1",cwd:process.cwd()});
    await employee.update(state=>Object.assign(state.tasks[0],{status:"running",workSession:session.id,plan}));
    employee.busy.set(id,{computer:false,session:session.id});
    const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aA/0AAAAASUVORK5CYII=","base64");
    const shot=await store.files.write(session,"test.png",png), bytes=Buffer.from("immutable attachment");
    const html=Buffer.from('<link rel="stylesheet" href="style.css"><img src="assets/img.png"><h1>preview</h1>'),css=Buffer.from("h1{color:red}");
    const preview={title:"网页",entry:"index.html",files:[{relPath:"index.html",data:html},{relPath:"style.css",data:css},{relPath:"assets/img.png",data:png}],totalBytes:html.length+css.length+png.length};
    const initial="# 方案\n\n修改这一处\n\n"+"保留原始段落。📷".repeat(700)+"\n\n![结果]("+store.files.url(shot)+")";
    let n=0;
    const submit=async(output:object,files:{name:string;data:Buffer}[]=[],web?:typeof preview)=>{
      const call={id:"rev-"+ ++n,name:"task_progress",arguments:{message:"更新方案",stepOutput:output}};
      await store.append(session.id,{role:"assistant",model:"fixture/model",calls:[call]});
      return (await employee.execute(id,{action:"progress",text:"更新方案",stepOutput:output},undefined,undefined,files,web)).value;
    };
    const read=async(label="实施报告",offset?:number,base?:string)=>(await employee.execute(id,{action:"progress",readStepOutput:{step:1,label,offset,base}})).value;
    const first=await submit({step:1,label:"实施报告",text:initial,paths:["report.txt"],preview:{dir:"fixture"}},[{name:"report.txt",data:bytes}],preview);
    const origin=(await employee.findTask(id))!,page=await read();
    assert.equal(page.base,first.stepOutput.base);assert.deepEqual(page.fileNames,["report.txt"]);
    const tail=await read("实施报告",page.nextOffset,page.base);
    assert.equal(page.text+tail.text,origin.stepOutputs[0].text);
    await assert.rejects(read("实施报告",page.nextOffset),/绑定/);
    assert.equal((await employee.findTask(id))!.progress.length,origin.progress.length);
    await assert.rejects(submit({step:1,label:"实施报告",text:"短稿"}),/少了.*图片引用/);
    const revision={base:page.base,edits:[{old:"修改这一处",new:"已修订这一处"}]};
    const archived=store.files.preview(employee.employeeId,id,origin.stepOutputs[0].preview.id), image=join(archived,"assets","img.png"),style=join(archived,"style.css");
    await rm(image);
    assert.deepEqual(await readFile(join(archived,"index.html")),html);
    await assert.rejects(submit({step:1,label:"实施报告",revision}),/预览.*文件已缺失或改变/);
    await symlink(shot,image);
    await assert.rejects(submit({step:1,label:"实施报告",revision}),/预览.*文件已缺失或改变/);
    await rm(image);await writeFile(image,png);
    await writeFile(style,Buffer.from("h1{color:tan}"));
    await assert.rejects(submit({step:1,label:"实施报告",revision}),/预览.*文件已缺失或改变/);
    await writeFile(style,css);
    const manifest=origin.stepOutputs[0].previewManifest;
    await employee.update(state=>{delete state.tasks[0].stepOutputs[0].previewManifest});
    await assert.rejects(submit({step:1,label:"实施报告",revision:{...revision,base:(await read()).base}}),/无.*可验证|缺少完整可验证/);
    await employee.update(state=>{state.tasks[0].stepOutputs[0].previewManifest=manifest});
    assert.equal((await employee.findTask(id))!.stepOutputs.length,1);
    const next=await submit({step:1,label:"实施报告",revision});
    const saved=(await employee.findTask(id))!;
    assert.equal(saved.stepOutputs.length,2);
    assert.equal(saved.stepOutputs[1].text,origin.stepOutputs[0].text.replace("修改这一处","已修订这一处"));
    assert.equal(saved.stepOutputs[0].revisionFamily,saved.stepOutputs[1].revisionFamily);
    assert.deepEqual(saved.stepOutputs[1].files,origin.stepOutputs[0].files);
    assert.deepEqual(saved.stepOutputs[1].preview,origin.stepOutputs[0].preview);
    assert.deepEqual(await readFile(image),png);assert.deepEqual(await readFile(style),css);
    assert.deepEqual(await store.files.read(saved.stepOutputs[1].files[0].path,"u1"),bytes);
    const again=await submit({step:1,label:"实施报告",revision});
    assert.equal(again.stepOutput.duplicate,true);assert.equal(again.stepOutput.ref,next.stepOutput.ref);
    await assert.rejects(read("实施报告",page.nextOffset,page.base),/基线/);
    await assert.rejects(submit({step:1,label:"实施报告",revision:{base:page.base,edits:[{old:"修改这一处",new:"过期并发"}]}}),/基线/);
    const latest=await read();
    await assert.rejects(submit({step:1,label:"其它产物",revision:{base:latest.base,edits:[{old:"已修订",new:"越界"}]}}),/基线/);
    await assert.rejects(employee.execute(id,{action:"progress",readStepOutput:{step:1,label:"实施报告"}},undefined,undefined,undefined,undefined,{sessionId:"foreign"}),/当前任务会话/);
    await submit({step:1,label:"实施报告",text:"有意删除后的简版",revision:{base:latest.base,dropFiles:["report.txt"],dropPreview:true,reason:"用户只需简版，明确移除正文图片和旧附件预览"}});
    const outputs=(await employee.findTask(id))!.stepOutputs;
    assert.equal(outputs.length,3);assert.equal(outputs[2].files,undefined);assert.equal(outputs[2].preview,undefined);
    assert.deepEqual(await readFile(image),png);assert.deepEqual(await store.files.read(outputs[0].files[0].path,"u1"),bytes);
    await submit({step:1,label:"独立成果",text:"独立内容"});
    assert.equal((await read("独立成果")).text,"独立内容");
    assert.notEqual((await employee.findTask(id))!.stepOutputs[3].revisionFamily,outputs[2].revisionFamily);
    assert.equal((await store.messages(chat.id)).filter(m=>m.stepOutput).length,4);
  }finally{await engine.close();await store.close()}
});
