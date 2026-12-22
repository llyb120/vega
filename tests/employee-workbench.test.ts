import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { ProviderError } from "../server/core/provider";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { Tools } from "../server/core/tools";
import { Employee, TaskNotRunningError, type EmployeeRuntime, type Task } from "../server/core/employee";
import { EmployeeBrowsers } from "../server/core/employee-browsers";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { privateWorker } from "../server/core/headless";
import { Vault, vaultKind } from "../server/core/vault";
import { sleep } from "../server/core/util";
import { chromeCall, employeeCall } from "./public-call";

async function fixture(run: EmployeeRuntime["run"] = async () => {}) {
  const store = await Store.open(":memory:"), vault = new Vault(store);
  const runtime: EmployeeRuntime = { run, cancel() {}, isRunning: () => false, emit() {}, config: () => ({ scenes: { lightweight: ["fixture/model"], coding: ["fixture/model"], computer: ["fixture/model"] } }), isolated: true };
  const employee = new Employee(store, vault, runtime);
  employee.closed = true;
  return { store, employee, vault, runtime };
}
async function task(employee: Employee, text = "work", extra = {}) {
  const result = await employee.execute("", { action: "add", kind: "todo", text, ...extra });
  return employee.task(await employee.state(), result.value.id);
}
async function segment(employee: Employee, job: Task) {
  await employee.update((s) => { s.tasks.find((t) => t.id === job.id)!.status = "running"; });
  employee.busy.set(job.id, { computer: job.side === "computer", session: "" });
  await employee.run(employee.task(await employee.state(), job.id));
  return employee.task(await employee.state(), job.id);
}

test("employee_status lists task summaries, filters by dedupeKey and status, and returns one full task by id", async () => {
  const { store, employee } = await fixture();
  try {
    const long = "调查接口超时 " + "细节".repeat(3000);
    const a = await task(employee, long, { key: "inv:1" });
    const b = await task(employee, "已完成的事", { key: "inv:2" });
    await employee.update((s) => { Object.assign(s.tasks.find((t) => t.id === b.id)!, { status: "done", summary: "结论：已修复", finishedAt: Date.now() }); });
    const all = (await employee.execute("", { action: "list" })).value;
    assert.equal(all.taskCount, 2);
    assert.equal(all.inbox, undefined);
    const first = all.tasks.find((t: any) => t.id === a.id);
    assert.deepEqual(Object.keys(first).sort(), ["createdAt", "dedupeKey", "excerpt", "id", "status"]);
    assert(first.excerpt.length <= 121 && first.excerpt.endsWith("…"));
    assert(JSON.stringify(all).length < 5000, "the overview no longer carries full task texts");
    assert.equal(all.tasks.find((t: any) => t.id === b.id).result, "结论：已修复");
    assert.deepEqual((await employee.execute("", { action: "list", key: "inv:2" })).value.tasks.map((t: any) => t.id), [b.id]);
    assert.deepEqual((await employee.execute("", { action: "list", status: "active" })).value.tasks.map((t: any) => t.id), [a.id]);
    assert.deepEqual((await employee.execute("", { action: "list", status: "ended" })).value.tasks.map((t: any) => t.id), [b.id]);
    const one = (await employee.execute("", { action: "list", id: a.id })).value;
    assert.equal(one.task.text, long);
    assert.equal(one.tasks, undefined);
    await assert.rejects(employee.execute("", { action: "list", id: "missing" }), /not found/);
  } finally { await store.close(); }
});

test("employees isolate state, business keys, conversations, owner access and credentials; legacy state stays default", async () => {
  const { store, employee, vault } = await fixture();
  try {
    await employee.update((s) => s.memories.push({ id: "old", claim: "legacy", kind: "convention", scope: "global", scene: "any", confidence: 0.5, usefulness: 0.4, status: "active", links: {}, createdAt: Date.now(), updatedAt: Date.now(), text: "legacy" }));
    const a = await employee.for((await employee.create({ name: "A" }, "alice")).id);
    const b = await employee.for((await employee.create({ name: "B" }, "bob")).id);
    assert(await a.accessible({ id: "alice", role: "operator" }));
    assert(!await a.accessible({ id: "bob", role: "operator" }));
    assert(await a.accessible({ id: "alice", role: "viewer" }));
    assert(!await a.manageable({ id: "alice", role: "viewer" }));
    assert(!await a.accessible({ id: "root", role: "admin" }));
    assert.equal((await employee.state()).memories[0].claim || (await employee.state()).memories[0].text, "legacy");
    await a.execute("", { action: "memory_propose", claim: "A-only durable convention", source: "ui" });
    assert.equal((await b.state()).memories.length, 0);
    const first = await task(a, "A work", { key: "same-business-key" });
    const second = await task(b, "B work", { key: "same-business-key" });
    assert.notEqual(first.id, second.id);
    await assert.rejects(b.execute("", { action: "done", id: first.id }), /not found/);
    assert.notEqual((await a.chat("alice")).id, (await b.chat("bob")).id);
    let changes = 0;
    employee.runtime.emit = () => { changes++; };
    await a.chat("alice"); await a.chat("alice");
    assert.equal(changes, 0, "reading a chat must not emit changes and create a frontend refresh loop");
    assert.equal((await store.session((await a.state()).chatSession!)).employeeId, a.employeeId);
    await assert.rejects(async () => await store.fork((await a.state()).chatSession!), /workspace/);
    await assert.rejects(async () => await store.stage((await a.state()).chatSession!), /workspace/);
    // Each employee reads only its own book; the same id in another book is simply not there.
    const secret = await a.vault.save({ name: "secret", condition: "test", content: "hidden" });
    const entries = (await a.execute("", { action: "vault_list" })).value.entries;
    assert.deepEqual(entries.map((entry: any) => entry.id), [secret.id]);
    assert.equal(entries[0].condition, "test");
    assert(!JSON.stringify(entries).includes("hidden"));
    await assert.rejects(a.execute("", { action: "vault_get", id: secret.id, text: " " }), /purpose required/);
    const result = await a.execute("", { action: "vault_get", id: secret.id, text: "test" });
    assert.equal(JSON.parse(result.secret!).content, "hidden");
    assert(!JSON.stringify(result.value).includes("hidden"));
    for (const other of [employee, b]) {
      assert.deepEqual((await other.execute("", { action: "vault_list" })).value.entries, []);
      await assert.rejects(other.execute("", { action: "vault_get", id: secret.id, text: "test" }), /Vault entry not found/);
    }
    assert.equal((await store.object<any>(vaultKind("alice"), secret.id)).usedFor, "test");
    assert.deepEqual(await store.objects("vault"), [], "nothing is written to the former global book");
    const reopened = new Employee(store, vault, employee.runtime);
    assert.equal((await (await reopened.for(a.employeeId)).vault.list())[0].id, secret.id);
    assert.deepEqual(await (await reopened.for(b.employeeId)).vault.list(), []);
    assert.match((await (await reopened.for(a.employeeId)).state()).memories[0].claim, /A-only/);
  } finally { employee.close(); await store.close(); }
});



test("employee conversation delegates through the existing engine without leaking its identity or executing work in the conversation", async () => {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  await store.put("config", { scenes: { lightweight: ["fixture/model"], coding: ["fixture/model"], computer: ["fixture/model"] }, provider: { fixture: { api: "openai-completions", baseURL: "https://fixture.test/v1", models: { model: { modalities: { input: ["text", "image"] }, limit: { context: 128000, output: 8192 } } } } } });
  try {
    const a = await engine.employee.for((await engine.employee.create({ name: "Alice worker", instruction: "Keep work isolated" }, "alice")).id);
    const b = await engine.employee.for((await engine.employee.create({ name: "Bob worker" }, "bob")).id);
    const session = await a.chat("alice");
    let calls = 0;
    engine.providers.chat = async (_model, system, _messages, definitions) => {
      assert(system.includes("Alice worker") && system.includes("Keep work isolated"));
      assert(system.includes("图片和截图用 Markdown 内嵌") && system.includes("只引用实际返回的图片"), "employee chat shares the image-output rules with execution sessions");
      assert(!system.includes("Bob worker"));
      assert(!definitions.some((tool) => ["bash", "write", "chrome", "vault", "mcp"].includes(tool.name)));
      return calls++ === 0
        ? { role: "assistant", calls: [{ id: "delegate", ...employeeCall({ action: "add", kind: "todo", text: "finish authorized work", key: "work" }) }] }
        : { role: "assistant", text: "已安排工作" };
    };
    await engine.run(session.id, { role: "user", text: "请完成这项工作" });
    assert.equal((await a.state()).tasks.length, 1);
    assert.equal((await b.state()).tasks.length, 0);
    assert.equal((await engine.employee.state()).tasks.length, 0);
    assert.equal((await store.messages(session.id)).at(-1)?.text, "已安排工作");
    const computer = await store.newSession({ employeeId: a.employeeId, taskId: (await a.state()).tasks[0].id, scene: "computer" });
    const tools = await Tools.create(engine, computer, await engine.config(), new AbortController().signal, () => {});
    const definitions = await tools.definitions(await engine.catalog.resolve(await engine.config(), "fixture/model"));
    assert(definitions.some((tool) => tool.name === "bash"));
    assert(!definitions.some((tool) => ["write", "edit", "mcp"].includes(tool.name)));
    assert(!definitions.some((tool) => tool.name === "switch_scene"), "retired scene tool is never exposed");
    const close = Tools.prototype.close;
    try {
      Tools.prototype.close = async () => { throw Error("cleanup failed"); };
      await assert.rejects(engine.run(session.id, { role: "user", text: "explain status" }), /cleanup failed/);
      assert.equal(engine.active.size, 0, "cleanup failures must not leave a permanently running executor");
      assert.equal(engine.redactors.size, 0);
    } finally { Tools.prototype.close = close; }
  } finally { await engine.close(); await store.close(); }
});

test("employee chat delegates evidence-dependent questions, follows an existing investigation and answers known facts without a task", async () => {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  await store.put("config", { scenes: { lightweight: ["fixture/model"], coding: ["fixture/model"], computer: ["fixture/model"] }, provider: { fixture: { api: "openai-completions", baseURL: "https://unused.test/v1", models: { model: { modalities: { input: ["text", "image"] }, limit: { context: 128000, output: 8192 } } } } } });
  const employee = await engine.employee.for((await engine.employee.create({ name: "Investigator" }, "owner")).id), chat = await employee.chat("owner");
  const question = "刚才任务调用 API 的地址是啥？";
  const investigation = "只读调查刚才任务的 HTTP response headers timed out：核对实际模型、网关、请求 URL 和日志证据。只返回脱敏后的 origin/path，不输出 API Key、Token 或带凭据的查询参数；不得修改配置、修复代码或重试原请求。";
  const source = await task(employee, "Original coding work");
  await employee.update((state) => { Object.assign(state.tasks[0], { status: "failed", result: "HTTP response headers timed out" }); });
  const follow = (id: string, arguments_: any) => ({ role: "assistant", calls: [{ id, ...employeeCall(arguments_) }] });
  engine.providers.chat = async (_model, system, messages, definitions) => {
    assert(system.includes("需要现场证据的问题") && system.includes("自动安排只读调查"));
    assert(system.includes("不能以沟通会话没有 shell") && system.includes("不是实际发起的请求地址"));
    assert(system.includes("用户明确要求只讨论、不执行时遵守") && system.includes("不得擅自重启用户停止的任务或绕过审批"));
    assert(system.includes("自动安排只读调查") && system.includes("不要重复派单"));
    assert(!definitions.some((tool) => ["bash", "write", "edit", "switch_scene"].includes(tool.name) || (tool.name.startsWith("browser_") && tool.name !== "browser_agent") || tool.name.startsWith("chrome_")));
    const last = messages.filter(m => m.runtime !== "dynamic").at(-1)!;
    if (last.role === "user" && last.text?.includes("1+1")) return { role: "assistant", text: "2" };
    if (last.role === "user") return follow("inspect", { action: "list" });
    const result = JSON.parse(last.text!.replace(/^\[m\d+\]\s*/, ""));
    if (result.tasks) {
      assert(result.tasks.some((task: any) => task.id === source.id && task.result.includes("timed out")));
      const current = result.tasks.find((task: any) => task.dedupeKey === "endpoint-investigation");
      return current
        ? follow("follow-up", { action: "resume", id: current.id, text: "优先核对实际请求 origin/path，保留只读范围。" })
        : follow("investigate", { action: "add", kind: "todo", profile: "lightweight", key: "endpoint-investigation", text: investigation });
    }
    if (result.id) {
      assert(JSON.stringify(messages).includes(result.id), "the next model request sees tasks created in this turn, not a stale task index");
      return { role: "assistant", text: `已安排只读调查（任务 ${result.id}），查到实际请求地址和证据后会回到这里。` };
    }
    return { role: "assistant", text: "已跟进原调查，不重复派单。" };
  };
  try {
    await engine.run(chat.id, { role: "user", text: question });
    const job = (await employee.state()).tasks.find((task) => task.key === "endpoint-investigation")!;
    assert(job && job.profile === "lightweight" && job.text === investigation);
    assert.equal((await employee.state()).tasks.length, 2);
    await engine.run(chat.id, { role: "user", text: question });
    assert.equal((await employee.state()).tasks.length, 2, "a follow-up does not create a second investigation");
    assert.match(employee.task(await employee.state(), job.id).answer, /保留只读范围/);
    await engine.run(chat.id, { role: "user", text: "1+1 等于多少？" });
    assert.equal((await store.messages(chat.id)).at(-1)?.text, "2");
    assert.equal((await employee.state()).tasks.length, 2, "ordinary answers remain ordinary answers");
    employee.runtime.run = async (_session, prompt) => {
      assert(prompt.includes(investigation) && prompt.includes("不得修改配置"));
      await employee.execute(job.id, { action: "progress", text: "checked sanitized request evidence", plan: [{ content: "read-only investigation", status: "completed" }] });
      await employee.execute(job.id, { action: "complete", deliverableRef: [], text: "实际请求地址：https://gateway.example/v1/responses；已核对脱敏日志，未修改配置或重试请求。" });
    };
    assert.equal((await segment(employee, job)).status, "done");
    assert.match((await store.messages(chat.id)).at(-1)!.text!, /实际请求地址：https:\/\/gateway.example\/v1\/responses/);
  } finally { await engine.close(); await store.close(); }
});

test("generic recovery diagnoses in the original task/session, requires verified completion and stops at its durable budget", async () => {
  const { store, employee, runtime } = await fixture();
  try {
    const job = await task(employee);
    await employee.update((s) => { s.tasks[0].checkpoint = "external job-123 was already submitted"; });
    runtime.run = async () => { throw Error("unknown environment failure"); };
    let current = await segment(employee, job);
    assert.equal(current.status, "recovering");
    assert.equal(current.recovery.attempts, 1);
    assert.equal(current.checkpoint, "external job-123 was already submitted");
    const failure = (await store.messages(current.workSession)).at(-1)!;
    assert.equal(failure.role, "assistant");
    assert.equal(failure.error, true);
    assert.match(failure.text!, /本轮未完成[\s\S]*unknown environment failure/);
    const originalSession = current.workSession;
    let recoveryPrompt = "";
    runtime.run = async (_session, prompt) => { recoveryPrompt = prompt; };
    current = await segment(employee, current);
    assert.match(recoveryPrompt, /通用恢复模式/);
    assert.match(recoveryPrompt, /不得重放/);
    assert.equal(current.workSession, originalSession);
    assert.equal(current.recovery.attempts, 2);
    current = await segment(employee, current);
    assert.equal(current.status, "recovering", "three faults do not add an extra early-stop policy");
    current = await segment(employee, current);
    assert.equal(current.status, "waiting");
    assert.equal(current.recovery.attempts, 4);
    assert.match((await store.messages(current.workSession)).at(-1)!.text!, /自动恢复已达上限/);
    const reopened = new Employee(store, employee.vault, runtime);
    assert.equal((await reopened.state()).tasks[0].recovery.attempts, 4);
    assert.match(current.waiting, /请选择/);
    await employee.control({ action: "answer", id: job.id, text: "environment fixed, continue" });
    assert.equal((await employee.state()).tasks[0].recovery?.attempts, 4, "answer keeps recovery budget");
    runtime.run = async () => {
      await assert.rejects(employee.execute(job.id, { action: "complete", deliverableRef: [], text: "trust me" }), /settled plan|verified plan|尚未交付/);
      await employee.execute(job.id, { action: "progress", text: "checked", plan: [{ content: "verify target", status: "completed" }] });
      await employee.execute(job.id, { action: "complete", deliverableRef: [], text: "verified target state with original external job receipt" });
    };
    current = await segment(employee, current);
    assert.equal(current.status, "done");
    assert.equal(current.workSession, originalSession);
    assert.equal((await store.sessions()).length, 1);
    await assert.rejects(employee.control({ action: "resume", id: job.id, text: "在已交付结果上补充新要求" }), /不可重新启动/);
    const followUp = await employee.execute("", { action: "add", kind: "todo", text: "在已交付结果上补充新要求", parentTaskId: job.id, relation: "follow_up" });
    assert.equal(employee.task(await employee.state(), followUp.value.id).recovery, undefined, "a follow-up chain task starts with a fresh recovery budget");
  } finally { employee.close(); await store.close(); }
});

test("new supplements cannot reset a failing task's durable recovery budget", async () => {
  const { store, employee, runtime } = await fixture();
  try {
    const job = await task(employee);
    runtime.run = async () => { throw Error("persistent service failure"); };
    let current = await segment(employee, job);
    const startedAt = current.recovery.startedAt, session = current.workSession;
    const expired = structuredClone(current);
    employee.recover(expired, "HTTP response headers timed out after 180s", startedAt + 30 * 60000 + 1);
    assert.equal(expired.status, "waiting");
    assert.equal(expired.recovery.attempts, 2);
    assert.match(expired.waiting, /距首次中断已超过 30 分钟/);
    for (let attempt = 1; attempt <= 3; attempt++) {
      await employee.control({ action: "resume", id: job.id, text: "补充要求 " + attempt });
      const supplemented = employee.task(await employee.state(), job.id);
      assert.equal(supplemented.recovery?.attempts, attempt);
      assert.equal(supplemented.recovery?.startedAt, startedAt);
      current = await segment(employee, supplemented);
    }
    assert.equal(current.status, "waiting");
    assert.equal(current.recovery.attempts, 4);
    assert.equal(current.workSession, session);
    assert.match(current.waiting, /自动恢复已达上限（恢复次数用尽）/);
    const reopened = new Employee(store, employee.vault, runtime);
    assert.equal((await reopened.state()).tasks[0].recovery.attempts, 4);
  } finally { employee.close(); await store.close(); }
});

test("computer execution keeps a real final answer once and never treats tool narration as its result", async () => {
  for (const toolOnly of [false, true]) {
    const { store, employee, runtime } = await fixture();
    try {
      const job = await task(employee);
      await employee.update(state => { state.tasks[0].side = "computer"; });
      runtime.run = async (session, prompt, _signal, input) => {
        await store.append(session, { role: "user", text: prompt, taskInput: input });
        await store.append(session, toolOnly
                    ? { role: "assistant", text: "正在检查网页。", calls: [{ id: "inspect", ...chromeCall({ operation: "inspect" }) }] }
                    : { role: "assistant", text: "已核实网页结果，没有再次提交。" });
        if (toolOnly) await store.append(session, { role: "tool", name: "browser_view", callId: "inspect", text: "inspection failed", error: true });
      };
      const current = await segment(employee, employee.task(await employee.state(), job.id));
      const messages = await store.messages(current.computerSession), conclusion = messages.at(-1)!;
      assert.equal(conclusion.role, "assistant");
      assert(!conclusion.calls?.length);
      if (toolOnly) {
        assert.equal(current.status, "recovering");
        assert.match(conclusion.text!, /本轮未完成[\s\S]*未验证交付/);
        assert(!current.answer);
      } else {
        assert.equal(current.status, "queued");
        assert.equal(current.side, "work");
        assert.equal(conclusion.text, "已核实网页结果，没有再次提交。");
        assert.equal(messages.filter(message => message.role === "assistant").length, 1);
      }
    } finally { employee.close(); await store.close(); }
  }
});

test("consecutive interruptions resume with only new supplements and the current checkpoint, durably in the same session", async () => {
  const { store, employee, runtime } = await fixture();
  const firstText = "Unique original task: inspect the submitted external job without resubmitting";
  const job = await task(employee, firstText);
  await employee.update((state) => { state.tasks[0].checkpoint = "external job-123 submitted; only inspect"; });
  const prompts: string[] = [], sessions: string[] = [];
  runtime.run = async (session, prompt, _signal, input) => {
    sessions.push(session); prompts.push(prompt);
    await store.append(session, { role: "user", text: prompt, taskInput: input });
    throw Error("connection interrupted");
  };
  try {
    let current = await segment(employee, job);
    assert.equal(prompts[0].split(firstText).length - 1, 1, "the original task is sent once, not duplicated inside its first prompt");
    await employee.control({ action: "resume", id: job.id, text: "preserve login" });
    current = await segment(employee, current);
    assert.match(prompts[1], /preserve login/);
    assert(prompts[1].includes(firstText) && prompts[1].includes("续做，不是新派单"), "recovery retains the original task as context without creating a new task");
    assert.match(prompts[1], /external job-123/);
    assert.match(prompts[1], /不重复.*确认|不要.*确认/);
    const reopened = new Employee(store, employee.vault, runtime);
    reopened.closed = true;
    current = await segment(reopened, current);
    assert(!prompts[2].includes("preserve login"), "a previously delivered supplement is not repeatedly acknowledged after restart");
    assert(sessions.every((session) => session === sessions[0]));
    assert.equal((await store.sessions()).length, 1);
  } finally { employee.close(); await store.close(); }
});

test("a crash before the runtime appends input cannot consume a supplement, and a replacement session gets the full recovery context", async () => {
  const { store, employee, runtime } = await fixture();
  const job = await task(employee, "Original authorized task");
  await employee.control({ action: "resume", id: job.id, text: "must preserve login" });
  const prompts: string[] = [];
  runtime.run = async (_session, prompt) => { prompts.push(prompt); throw Error("failed before input was persisted"); };
  try {
    let current = await segment(employee, job);
    runtime.run = async (session, prompt, _signal, input) => {
      prompts.push(prompt);
      await store.append(session, { role: "user", text: prompt, taskInput: input });
      throw Error("interrupted after input was persisted");
    };
    current = await segment(employee, current);
    assert.match(prompts[1], /must preserve login/, "unpersisted supplements must be sent again");
    await store.deleteSession(current.workSession);
    await employee.control({ action: "resume", id: job.id, text: "also keep the original settings" });
    current = await segment(employee, current);
    assert.match(prompts[2], /Original authorized task/);
    assert.match(prompts[2], /must preserve login/);
    assert.match(prompts[2], /also keep the original settings/);
    assert.equal(current.previousSessions.length, 1);
  } finally { employee.close(); await store.close(); }
});

test("the same supplement across interrupted runs is saved once without repeated delivery, version changes or recovery-budget resets", async () => {
  const { store, employee, runtime } = await fixture();
  const job = await task(employee), text = "Preserve login\nand keep inline code unchanged";
  const prompts: string[] = [];
  runtime.run = async (session, prompt, _signal, input) => {
    prompts.push(prompt);
    await store.append(session, { role: "user", text: prompt, taskInput: input });
    throw Error("connection interrupted");
  };
  try {
    await employee.control({ action: "resume", id: job.id, text });
    let current = await segment(employee, job);
    const originalAnswer = current.answer, checkAt = current.nextCheckAt;
    const repeated = await employee.control({ action: "resume", id: job.id, text: "  " + text.replace(/\n/g, "\r\n") + "\n" });
    assert.equal(repeated.duplicate, true);
    current = employee.task(await employee.state(), job.id);
    assert.equal(current.answer, originalAnswer);
    assert.equal(current.revision, 1);
    assert.equal(current.supplementPending, false, "a consumed supplement is not pending again");
    assert.equal(current.status, "recovering");
    assert.equal(current.nextCheckAt, checkAt, "a duplicate does not bypass the existing recovery backoff");
    const reopened = new Employee(store, employee.vault, runtime);
    reopened.closed = true;
    assert.equal((await reopened.control({ action: "resume", id: job.id, text })).duplicate, true);
    current = await segment(reopened, current);
    assert(!prompts[1].includes(text), "the same content is not delivered again after restart");
    assert.equal(current.recovery.attempts, 2);
    await reopened.control({ action: "stop", id: job.id });
    await assert.rejects(reopened.control({ action: "resume", id: job.id, text }), /已停止的任务不可原地恢复/);
    assert.equal(reopened.task(await reopened.state(), job.id).status, "stopped");
    await reopened.updateTask(job.id, (t) => { t.status = "failed"; });
    assert.equal((await reopened.control({ action: "resume", id: job.id, text })).duplicate, true);
    current = reopened.task(await reopened.state(), job.id);
    assert.equal(current.status, "queued", "identical content can still explicitly resume failed work");
    assert.equal(current.revision, 1);
    assert.equal(current.answer, originalAnswer);
    assert.equal(current.recovery.attempts, 2);
  } finally { employee.close(); await store.close(); }
});

test("repeated supplements do not invalidate a verified plan or bypass the first supplement's completion guard", async () => {
  const { store, employee, runtime } = await fixture();
  const job = await task(employee);
  runtime.run = async () => {
    await employee.control({ action: "resume", id: job.id, text: "preserve login" });
    assert.equal((await employee.control({ action: "resume", id: job.id, text: "preserve login" })).duplicate, true);
    assert.equal((await employee.state()).tasks[0].revision, 1);
    assert.equal((await employee.execute(job.id, { action: "complete", deliverableRef: [], text: "old result" })).value.ok, false, "the first new supplement must still be consumed");
    await employee.execute(job.id, { action: "progress", text: "latest requirements verified", plan: [{ content: "preserve login", status: "completed" }] });
    await employee.control({ action: "resume", id: job.id, text: "preserve login" });
    assert.equal((await employee.execute(job.id, { action: "complete", deliverableRef: [], text: "verified login preserved" })).value.ok, true);
  };
  try { assert.equal((await segment(employee, job)).status, "done"); }
  finally { employee.close(); await store.close(); }
});

test("supplement dedup is exact and consecutive, preserves real corrections, and supports existing tasks", async () => {
  const { store, employee } = await fixture();
  const job = await task(employee);
  await employee.update((state) => { Object.assign(state.tasks[0], { answer: "\n用户补充：keep A", revision: 1, planRevision: 1 }); });
  try {
    assert.equal((await employee.control({ action: "resume", id: job.id, text: "keep A" })).duplicate, true, "existing saved supplements do not require a new task");
    for (const text of ["keep A and B", "keep A"]) await employee.control({ action: "resume", id: job.id, text });
    let current = employee.task(await employee.state(), job.id);
    assert.equal(current.revision, 3, "A -> B -> A is an intentional new requirement, not a duplicate");
    assert.equal(current.answer, "\n用户补充：keep A\n用户补充：keep A and B\n用户补充：keep A");
    await employee.control({ action: "stop", id: job.id });
    await assert.rejects(employee.control({ action: "resume", id: job.id, text: "keep A" }), /已停止的任务不可原地恢复/);
    assert.equal((await employee.state()).tasks[0].status, "stopped");
    assert.equal((await employee.state()).tasks[0].revision, 3);
    await employee.update((state) => { state.tasks[0].status = "failed"; });
    await employee.control({ action: "resume", id: job.id, text: "keep A" });
    assert.equal((await employee.state()).tasks[0].revision, 3);
    await employee.update((state) => { state.tasks[0].status = "approval"; state.tasks[0].approval = "delete original data"; });
    await assert.rejects(employee.control({ action: "resume", id: job.id, text: "keep A" }), /explicit approval/);
    current = employee.task(await employee.state(), job.id);
    assert.equal(current.status, "approval");
    assert.equal(current.revision, 3);
    const other = await task(employee, "other authorized work");
    const code = "  preserve login\n  keep code indentation\n";
    await employee.control({ action: "resume", id: other.id, text: code });
    const otherState = employee.task(await employee.state(), other.id);
    assert.equal(otherState.revision, 1);
    assert(otherState.answer.endsWith(code), "dedup comparison must not rewrite the newly supplied content");
    await employee.control({ action: "resume", id: other.id, text: "keep A" });
    assert.equal(employee.task(await employee.state(), other.id).revision, 2, "identical text on a different task is not a duplicate");
  } finally { employee.close(); await store.close(); }
});

test("real executor recovery preserves committed tool outcomes and consumes each supplement once before final verification", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vega-interrupted-task-")), store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  await store.put("config", { scenes: { lightweight: ["fixture/model"], coding: ["fixture/model"], computer: ["fixture/model"] }, provider: { fixture: { api: "openai-completions", baseURL: "https://unused.test/v1", models: { model: { modalities: { input: ["text", "image"] }, limit: { context: 128000, output: 8192 } } } } } });
  const employee = engine.employee, job = await task(employee, "Keep this original task", { cwd: dir });
  let phase = 0, writes = 0;
  const inputs: string[] = [];
  engine.events.on("event", (event) => { if (event.type === "tool_start" && event.data.name === "write") writes++; });
  engine.providers.chat = async (_model, _system, messages) => {
    const input = messages.findLast((message) => message.role === "user" && message.runtime !== "dynamic" && message.runtime !== "turn_aborted")!;
    if (inputs.at(-1) !== input.text) inputs.push(input.text!);
    if (phase++ === 0) return { role: "assistant", calls: [{ id: "write-once", name: "write", arguments: { path: join(dir, "proof.txt"), content: "do not repeat" } }] };
    if (phase === 2) throw new ProviderError("connection interrupted after write", 400);
    if (phase === 3) {
      assert.match(input.text!, /preserve login/);
      return { role: "assistant", text: "已收到补充，准备继续。" };
    }
    assert(!input.text!.includes("preserve login"), "the continuation must not re-acknowledge a supplement already in history");
    assert(messages.some((message) => message.role === "tool" && message.callId === "write-once"));
    if (phase === 4) return { role: "assistant", calls: [{ id: "verify", ...employeeCall({ action: "progress", text: "verified retained file and requirements", plan: [{ content: "preserve file and login", status: "completed" }] }) }] };
    return { role: "assistant", calls: [{ id: "finish", ...employeeCall({ action: "complete", deliverableRef: [], text: "verified original write and latest supplement; no repeated write" }) }] };
  };
  try {
    let current = await segment(employee, job);
    assert.equal(current.status, "recovering");
    await employee.control({ action: "resume", id: job.id, text: "preserve login" });
    current = await segment(employee, current);
    assert.equal(current.status, "recovering");
    assert.equal((await employee.control({ action: "resume", id: job.id, text: "preserve login" })).duplicate, true);
    assert.equal((await employee.state()).tasks[0].revision, 1);
    current = await segment(employee, current);
    assert.equal(current.status, "done");
    assert.equal(inputs.length, 3);
    assert.equal(writes, 1);
    assert.equal(await readFile(join(dir, "proof.txt"), "utf8"), "do not repeat");
    assert.equal((await store.sessions()).length, 1);
    assert.equal((await store.messages(current.workSession)).filter((message) => message.taskInput).length, 3);
    assert.equal((await store.messages(current.workSession)).filter((message) => message.role === "tool" && message.callId === "write-once").length, 1);
  } finally { await engine.close(); await store.close(); await rm(dir, { recursive: true, force: true }); }
});

test("a supplement delivered by a completion guard is not re-injected after another interruption", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vega-pending-supplement-")), store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  await store.put("config", { scenes: { lightweight: ["fixture/model"], coding: ["fixture/model"], computer: ["fixture/model"] }, provider: { fixture: { api: "openai-completions", baseURL: "https://unused.test/v1", models: { model: { modalities: { input: ["text", "image"] }, limit: { context: 128000, output: 8192 } } } } } });
  const employee = engine.employee, job = await task(employee, "Original work", { cwd: dir });
  let requests = 0;
  engine.providers.chat = async (_model, _system, messages) => {
    requests++;
    if (requests === 1) {
      await employee.execute(job.id, { action: "progress", text: "old goal verified", plan: [{ content: "old goal", status: "completed" }] });
      await employee.control({ action: "resume", id: job.id, text: "latest requirement" });
      return { role: "assistant", calls: [{ id: "guard", ...employeeCall({ action: "complete", deliverableRef: [], text: "old goal done" }) }] };
    }
    if (requests === 2) throw new ProviderError("interrupted after receiving supplement", 400);
    assert(!messages.findLast((message) => message.role === "user" && message.runtime !== "dynamic")!.text!.includes("latest requirement"));
    assert(messages.some((message) => message.role === "tool" && message.taskInput?.answer?.includes("latest requirement")));
    await employee.execute(job.id, { action: "progress", text: "latest goal verified", plan: [{ content: "latest requirement", status: "completed" }] });
    return { role: "assistant", calls: [{ id: "finish", ...employeeCall({ action: "complete", deliverableRef: [], text: "latest goal verified", outlineReview: [{ requirement: "old goal", status: "met", evidence: "old goal verified" }] }) }] };
  };
  try {
    let current = await segment(employee, job);
    assert.equal(current.status, "recovering");
    current = await segment(employee, current);
    assert.equal(current.status, "done");
    assert.equal(requests, 3);
  } finally { await engine.close(); await store.close(); await rm(dir, { recursive: true, force: true }); }
});

test("a genuinely new browser handoff is delivered even when its wording matches an earlier handoff", async () => {
  const { store, employee, runtime } = await fixture();
  const job = await task(employee, "Original work");
  await employee.update((state) => { Object.assign(state.tasks[0], { side: "computer", handoff: "Inspect original job-123", handoffRevision: 1 }); });
  const prompts: string[] = [];
  let revision = 0;
  runtime.run = async (session, prompt, _signal, input) => {
    await store.append(session, { role: "user", text: prompt, taskInput: input });
    if ((await store.session(session)).scene === "computer") {
      prompts.push(prompt);
      await store.append(session, { role: "assistant", text: "original job is still running" });
      return;
    }
    // task_relay_computer 已停用：交接就是任务侧的 handoff 和递增修订号（旧 relay 写的就是这组字段）。
    revision++;
    await employee.update((state) => {
      Object.assign(employee.task(state, job.id), { side: "computer", handoff: "Inspect original job-123", handoffRevision: revision, status: "queued", nextCheckAt: 0 });
    });
  };
  try {
    let current = await segment(employee, job);
    current = await segment(employee, current);
    // 同一措辞的新交接：只递增修订号，也应再次送达电脑会话。
    await employee.update((state) => {
      Object.assign(employee.task(state, job.id), { side: "computer", handoff: "Inspect original job-123", handoffRevision: ++revision, status: "queued", nextCheckAt: 0 });
    });
    current = await segment(employee, current);
    assert.equal(prompts.length, 2, "each new handoff reaches the computer turn once");
    assert(prompts.every((prompt) => prompt.includes("本次电脑交接：Inspect original job-123")), prompts.map((prompt) => prompt.slice(0, 500)).join("\n---\n"));
    assert.equal((await store.sessions()).length, 2, "the browser session itself is still reused");
  } finally { employee.close(); await store.close(); }
});

test("restart recovery never restarts human stops, approvals or cancellations", async () => {
  const { store, employee } = await fixture();
  try {
    const jobs = [];
    for (const text of ["interrupted", "paused", "cancelled", "approval"]) jobs.push(await task(employee, text));
    await employee.update((s) => { ["running", "stopped", "cancelled", "approval"].forEach((status, index) => s.tasks[index].status = status); });
    await employee.start();
    clearTimeout(employee.timer);
    employee.closed = true;
    assert.deepEqual((await employee.state()).tasks.map((t) => t.status), ["recovering", "stopped", "cancelled", "approval"]);
    assert.equal(employee.task(await employee.state(), jobs[0].id).recovery.attempts, 1);
    await employee.control({ action: "settings", enabled: false });
    assert.equal((await employee.state()).enabled, true, "legacy disable flags cannot gate employees anymore");
    assert.equal((await employee.state()).workStart, (await employee.state()).workEnd);
  } finally { employee.close(); await store.close(); }
});

test("orphaned runs are healed without restarting the service; a missing execution context preserves the original task", async () => {
  const { store, employee, runtime } = await fixture();
  try {
    const job = await task(employee);
    await employee.update((s) => { s.enabled = true; s.workStart = s.workEnd = "00:00"; s.tasks[0].status = "running"; s.tasks[0].workSession = "missing-history"; });
    runtime.run = async (_session, prompt) => {
      assert.match(prompt, /原执行会话缺失/);
      await employee.execute(job.id, { action: "progress", text: "checked original receipt", plan: [{ content: "verify external state", status: "completed" }] });
      await employee.execute(job.id, { action: "complete", deliverableRef: [], text: "original external state verified; no resubmission" });
    };
    employee.closed = false;
    await employee.tick();
    // 孤儿修复后同轮就按首次恢复续做：等这轮跑完再断言。
    for (let i = 0; i < 400 && (await employee.state()).tasks[0].status !== "done"; i++) await sleep(5);
    employee.closed = true;
    clearTimeout(employee.timer);
    const current = employee.task(await employee.state(), job.id);
    assert.equal(current.id, job.id);
    assert.equal(current.status, "done");
    assert.notEqual(current.workSession, "missing-history");
    assert.deepEqual(current.previousSessions, ["missing-history"]);
  } finally { employee.close(); await store.close(); }
});

test("a user stop during a failing execution is never resurrected by recovery", async () => {
  const { store, employee, runtime } = await fixture();
  try {
    const job = await task(employee);
    runtime.run = async () => {
      await employee.control({ action: "stop", id: job.id });
      throw Error("late provider abort");
    };
    const stopped = await segment(employee, job);
    assert.equal(stopped.status, "stopped");
    assert.equal(stopped.recovery, undefined);
  } finally { employee.close(); await store.close(); }
});

test("new supplements cannot be silently lost by completing an in-flight task", async () => {
  const { store, employee, runtime } = await fixture();
  try {
    const job = await task(employee);
    runtime.run = async () => {
      await employee.execute(job.id, { action: "progress", text: "verified old goal", plan: [{ content: "goal", status: "completed" }] });
      await employee.control({ action: "resume", id: job.id, text: "also preserve existing login" });
      const result = await employee.execute(job.id, { action: "complete", deliverableRef: [], text: "old result" });
      assert.equal(result.value.ok, false);
      assert.match(result.value.supplement, /preserve existing login/);
      await assert.rejects(employee.execute(job.id, { action: "complete", deliverableRef: [], text: "old result again" }), /latest requirements/);
      await employee.execute(job.id, { action: "progress", text: "verified new goal", plan: [{ content: "goal and existing login", status: "completed" }] });
      await employee.execute(job.id, { action: "complete", deliverableRef: [], text: "verified new goal and retained login", outlineReview: [{ requirement: "goal", status: "met", evidence: "old and new goals verified" }] });
    };
    assert.equal((await segment(employee, job)).status, "done");
  } finally { employee.close(); await store.close(); }
});

test("browser handoff preserves user supplements instead of replacing them with the browser result", async () => {
  const { store, employee, runtime } = await fixture();
  try {
    const job = await task(employee);
    await employee.update((s) => { s.tasks[0].side = "computer"; });
    runtime.run = async (session) => {
      await employee.control({ action: "resume", id: job.id, text: "preserve login" });
      await store.append(session, { role: "assistant", text: "observed the original page" });
    };
    const current = await segment(employee, job);
    assert.equal(current.status, "queued");
    assert.equal(current.side, "work");
    assert.match(current.answer, /preserve login/);
    assert.match(current.answer, /observed the original page/);
  } finally { employee.close(); await store.close(); }
});

test("one scheduler runs different employee browsers concurrently while serializing each employee browser", async () => {
  const { store, employee, runtime } = await fixture();
  const release: (() => void)[] = [];
  runtime.run = async () => { await new Promise<void>((resolve) => release.push(resolve)); };
  try {
    const a = await employee.for((await employee.create({ name: "A" }, "alice")).id);
    const b = await employee.for((await employee.create({ name: "B" }, "bob")).id);
    for (const person of [a, b]) {
      const first = await task(person), second = await task(person);
      await person.update((s) => { for (const job of s.tasks) job.side = "computer"; });
      assert.notEqual(first.id, second.id);
    }
    employee.closed = false;
    await employee.drain();
    assert.equal(a.busy.size, 1);
    assert.equal(b.busy.size, 1);
    for (let i = 0; i < 100 && release.length < 2; i++) await sleep(5);
    assert.equal(release.length, 2);
    employee.close();
    release.forEach((resolve) => resolve());
    for (let i = 0; i < 20 && (a.busy.size || b.busy.size); i++) await sleep(5);
  } finally { employee.close(); await store.close(); }
});

test("one employee starts independent tasks in the same directory concurrently within the existing global capacity", async () => {
  const { store, employee, runtime } = await fixture();
  const release: (() => void)[] = [];
  runtime.run = async () => { await new Promise<void>(resolve => release.push(resolve)); };
  try {
    for (let index = 0; index < 4; index++) await task(employee, "independent task " + index);
    employee.closed = false;
    await employee.drain();
    assert.equal(employee.busy.size, 3);
    for (let i = 0; i < 100 && release.length < 3; i++) await sleep(5);
    assert.equal(release.length, 3);
    assert.equal((await employee.state()).tasks.filter(task => task.status === "queued").length, 1);
    assert.equal(new Set((await employee.state()).tasks.filter(task => task.workSession).map(task => task.workSession)).size, 3);
    employee.close(); release.forEach(resolve => resolve());
    for (let index = 0; index < 20 && employee.busy.size; index++) await sleep(5);
  } finally { employee.close(); await store.close(); }
});

test("directory aliases cannot bypass the shared lock when actual workspace writes are requested", async () => {
  const { store, employee } = await fixture();
  try {
    const a = await employee.for((await employee.create({ name: "A", cwd: process.cwd() }, "alice")).id);
    const b = await employee.for((await employee.create({ name: "B", cwd: process.cwd() + "/." }, "bob")).id);
    const first = await task(a), second = await task(b);
    for (const person of [a, b]) await person.update(state => { state.tasks[0].status = "running"; });
    const sessionA = await store.newSession({ taskId: first.id, employeeId: a.employeeId, cwd: process.cwd() });
    const sessionB = await store.newSession({ taskId: second.id, employeeId: b.employeeId, cwd: process.cwd() + "/." });
    assert.equal(await a.claimWorkspace(sessionA, true), true);
    assert.equal(await b.claimWorkspace(sessionB, true), false);
    assert.equal(employee.writers.size, 1);
    assert.equal((await b.state()).tasks[0].status, "queued");
    assert.match((await b.state()).tasks[0].queueReason, /本步未执行/);
    assert.equal((await b.state()).tasks[0].recovery, undefined, "contention does not spend the recovery budget");
    a.releaseWorkspace(first.id);
    await b.update(state => { state.tasks[0].status = "running"; delete state.tasks[0].workspaceWait; });
    assert.equal(await b.claimWorkspace(sessionB, true), true);
    b.releaseWorkspace(second.id);
    assert.equal(employee.writers.size, 0);
  } finally { employee.close(); await store.close(); }
});

test("claimWorkspace throws TaskNotRunningError instead of falsely queuing non-running tasks", async () => {
  const { store, employee } = await fixture();
  try {
    const job = await task(employee, "interrupted job");
    const session = await store.newSession({ taskId: job.id, employeeId: employee.employeeId, cwd: process.cwd() });
    for (const status of ["recovering", "stopped"] as const) {
      await employee.update((state) => { state.tasks[0].status = status; });
      await assert.rejects(
        employee.claimWorkspace(session, true),
        (err: any) => err instanceof TaskNotRunningError && err.code === "TASK_NOT_RUNNING" && err.taskStatus === status,
      );
      const saved = (await employee.state()).tasks[0];
      assert.equal(saved.status, status);
      assert.equal(saved.workspaceWait, undefined);
      assert.equal(saved.queueReason, undefined);
      assert.equal(employee.writers.size, 0);
    }
  } finally { employee.close(); await store.close(); }
});

test("workspace leases distinguish execution devices and release transient commands without releasing a code-write phase", async () => {
  const { store, employee } = await fixture();
  try {
    const jobs = await Promise.all([task(employee, "client A"), task(employee, "client B"), task(employee, "client A other task")]);
    await employee.update(state => { for (const task of state.tasks) task.status = "running"; });
    const dirs = ["D:/Projects/Repo", "D:/Projects/Repo", "d:\\projects\\REPO\\src"];
    const sessions = await Promise.all(jobs.map(async (job, index) => await store.newSession({ taskId: job.id, employeeId: employee.employeeId, cwd: dirs[index], localAgent: true, clientId: index === 1 ? "b" : "a", localPlatform: "windows" })));
    assert.equal(await employee.claimWorkspace(sessions[0]), true);
    assert.equal(await employee.claimWorkspace(sessions[1], true), true);
    assert.equal(await employee.claimWorkspace(sessions[2]), false);
    assert.equal(employee.writers.size, 2);
    employee.releaseWorkspace(jobs[0].id, true);
    assert.equal(employee.writers.size, 1);
    employee.releaseWorkspace(jobs[1].id, true);
    assert.equal(employee.writers.size, 1, "coding/write leases outlive individual commands");
    employee.releaseWorkspace(jobs[1].id);
    assert.equal(employee.writers.size, 0);
  } finally { employee.close(); await store.close(); }
});

test("employee browser copies bind only their authenticated private bridge; profile path ids stay isolated at the store layer", async () => {
  const source = await readFile("local/extension/vega-chrome/worker.js", "utf8");
  const worker = privateWorker(source, { port: 54321, token: "private-token" });
  assert(worker.includes(`connect("http://127.0.0.1:54321", 0, 'POST')`));
  assert(!worker.includes("for (let port=47753"));
  assert.match(worker, /Bearer private-token/);
  assert.throws(() => privateWorker("changed protocol", { port: 1, token: "x" }), /protocol changed/);
  assert.throws(() => privateWorker(source.replace('probeHealth(origin, healthMethod)', 'probeHealth(origin)'), { port: 1, token: 'x' }), /版本不匹配/);
  const bridge = new ChromeBridge(true);
  await bridge.start();
  try {
    const req = (authorization?: string) => fetch(`http://127.0.0.1:${bridge.port}/pair`, { method: "POST", headers: { Origin: "chrome-extension://bhiemmbmefifaloapbcopihahhckolce", ...(authorization ? { Authorization: authorization } : {}) } });
    assert.equal((await req()).status, 400);
    assert.equal((await req("Bearer " + bridge.token)).status, 200);
  } finally { bridge.close(); }
  const store = await Store.open(":memory:"), browsers = new EmployeeBrowsers(store, "");
  assert.notEqual(browsers.profile("ea"), browsers.profile("eb"));
  assert.throws(() => browsers.profile("../escape"), /Invalid/);
  await browsers.close();
  await store.close();
});

test("real independent employee Chromium instances retain private cookies across restarts", { skip: process.env.VEGA_TEST_EMPLOYEE_BROWSER !== "1", timeout: 60000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "vega-employees-")), old = process.env.VEGA_DB;
  process.env.VEGA_DB = join(dir, "state.db");
  const store = await Store.open(":memory:"), browsers = new EmployeeBrowsers(store, await readFile("server/assets/browser/browser-page.js", "utf8"));
  const server = createServer((_req, res) => res.end("<!doctype html><title>employee isolation</title><p>ready</p>"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const url = `http://127.0.0.1:${(server.address() as any).port}`;
    const [a, b] = await Promise.all([browsers.get("ea"), browsers.get("eb")]);
    assert.notEqual(a.bridge.port, b.bridge.port);
    assert.notEqual(browsers.entries.get("ea")!.browser.child!.pid, browsers.entries.get("eb")!.browser.child!.pid);
    const resident = browsers.entries.get("ea")!.browser.child;
    const openedA = await a.execute("a", dir, { operation: "new_tab", url });
    const openedB = await b.execute("b", dir, { operation: "new_tab", url });
    await a.execute("a", dir, { operation: "evaluate", tabTag: openedA.tabTag, expression: "document.body.dataset.challenge='waiting-for-user-code'", feedback: "none" });
    for (let i = 0; i < 100 && !a.bridge.queued.listenerCount(a.bridge.primaryID); i++) await sleep(5);
    assert(a.bridge.queued.listenerCount(a.bridge.primaryID), "disconnect an actual outstanding poll");
    a.bridge.server!.closeAllConnections();
    assert.equal(await browsers.get("ea"), a);
    assert.equal(browsers.entries.get("ea")!.browser.child, resident, "a broken transport heals without restarting Chromium");
    const challenge = await a.execute("a", dir, { operation: "evaluate", tabTag: openedA.tabTag, expression: "document.body.dataset.challenge", feedback: "none" });
    assert(JSON.stringify(challenge).includes("waiting-for-user-code"), "recovery must retain the original verification page, not only cookies");
    await a.execute("a", dir, { operation: "evaluate", tabTag: openedA.tabTag, expression: "document.cookie='employee=A; max-age=3600; path=/'", feedback: "none" });
    const cookie = await b.execute("b", dir, { operation: "evaluate", tabTag: openedB.tabTag, expression: "document.cookie", feedback: "none" });
    assert(!JSON.stringify(cookie).includes("employee=A"));
    await browsers.stop("ea");
    const resumed = await browsers.get("ea");
    const tab = await resumed.execute("a", dir, { operation: "new_tab", url });
    const restored = await resumed.execute("a", dir, { operation: "evaluate", tabTag: tab.tabTag, expression: "document.cookie", feedback: "none" });
    assert(JSON.stringify(restored).includes("employee=A"));
    const crashed = browsers.entries.get("ea")!.browser.child!;
    const exited = new Promise<void>((resolve) => crashed.once("exit", () => resolve()));
    crashed.kill("SIGKILL");
    await exited;
    const healed = await browsers.get("ea");
    assert.notEqual(browsers.entries.get("ea")!.browser.child!.pid, crashed.pid);
    const healedTab = await healed.execute("a", dir, { operation: "new_tab", url });
    const healedCookie = await healed.execute("a", dir, { operation: "evaluate", tabTag: healedTab.tabTag, expression: "document.cookie", feedback: "none" });
    assert(JSON.stringify(healedCookie).includes("employee=A"), "process recovery reuses the persistent employee profile");
  } finally {
    await browsers.close();
    await store.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (old === undefined) delete process.env.VEGA_DB; else process.env.VEGA_DB = old;
    await rm(dir, { recursive: true, force: true });
  }
});

test("unverified delivery with settlePreferred waits for user instead of looping recovery", async () => {
  const { store, employee, runtime } = await fixture();
  try {
    const job = await task(employee, "Design test cases only");
    await employee.update((s) => {
            Object.assign(s.tasks[0], {
              settlePreferred: true,
              plan: [
                { content: "read req", status: "completed" },
                { content: "more verify", status: "blocked" },
              ],
              planRevision: 0,
            });
          });
    runtime.run = async () => {};
    const current = await segment(employee, job);
    assert.equal(current.status, "waiting");
    assert.match(current.waiting, /接受当前已有结论/);
    assert.equal(current.recovery?.attempts || 0, 0);
  } finally { employee.close(); await store.close(); }
});

test("user can settle partial delivery with cancelled steps after recovery budget", async () => {
  const { store, employee, runtime } = await fixture();
  try {
    const job = await task(employee);
    await employee.update((state) => { Object.assign(state.tasks[0], {
      plan: [{ content: "attempted work", status: "completed" }, { content: "remaining", status: "blocked" }],
      planRevision: 0,
    }); });
    runtime.run = async () => { throw Error("boom"); };
    let current = await segment(employee, job);
    while (current.status === "recovering") current = await segment(employee, current);
    assert.equal(current.status, "waiting");
    assert.match(current.waiting, /请选择/);
    assert.match(current.waiting, /remaining/);
    await employee.control({ action: "answer", id: job.id, text: "1" });
    assert.equal((await employee.state()).tasks[0].settlePreferred, true);
    assert.equal((await employee.state()).tasks[0].recovery?.attempts, 4);
    runtime.run = async () => {
      await employee.execute(job.id, {
        action: "progress",
        text: "user accepted partial",
        plan: [
          { content: "attempted work", status: "completed" },
          { content: "remaining", status: "cancelled" },
        ],
      });
      await employee.execute(job.id, {
        action: "complete", deliverableRef: [],
        text: "Partial result with cancelled remainder.",
        summary: "部分交付，剩余已取消。",
        outlineReview: [{ requirement: "remaining", status: "unmet", evidence: "尚未完成" }],
      });
    };
    current = await segment(employee, employee.task(await employee.state(), job.id));
    assert.equal(current.status, "done");
  } finally { employee.close(); await store.close(); }
});



test("employee task turns no longer impose a 15-minute AbortSignal timeout", async () => {
  const { store, employee, runtime } = await fixture();
  try {
    const job = await task(employee);
    let signal: AbortSignal | undefined = AbortSignal.timeout(1);
    runtime.run = async (_session, _prompt, passed) => { signal = passed; };
    await segment(employee, job);
    assert.equal(signal, undefined);
  } finally { employee.close(); await store.close(); }
});

test("progress cannot mark verification-code blockers as completed without help", async () => {
  const { store, employee } = await fixture();
  try {
    const job = await task(employee, "login and verify");
    await employee.update((s) => { s.tasks.find((t) => t.id === job.id)!.status = "running"; });
    employee.busy.set(job.id, { computer: false, session: "work" });
    await assert.rejects(
      employee.execute(job.id, {
        action: "progress",
        text: "skipped login",
        plan: [{
          content: "Databrain 登录页已到邮箱访问码步骤，无法获取邮件验证码（受阻），按授权改为按需求截图取证",
          status: "completed",
        }],
      }),
      /验证码|访问码|help/,
    );
  } finally { employee.close(); await store.close(); }
});


test("engine preserves TimeoutError text when message is getter-only", () => {
  // Mirrors Engine.run catch: never assign into getter-only Error.message (DOMException TimeoutError).
  const timeout: any = new Error("The operation was aborted due to timeout");
  timeout.name = "TimeoutError";
  Object.defineProperty(timeout, "message", {
    get() { return "The operation was aborted due to timeout"; },
    set() { throw TypeError("Cannot set property message of which has only a getter"); },
    enumerable: true,
    configurable: true,
  });
  const redact = { value: (value: string) => value };
  const raw = timeout instanceof Error ? timeout : new Error(String(timeout));
  const safe = String(redact.value(raw.message || String(raw)));
  const error = raw.message === safe ? raw : Object.assign(new Error(safe), { name: raw.name, cause: raw });
  assert.equal(error, raw);
  assert.match(String(error.message), /timeout|aborted/i);
  assert.throws(() => { error.message = "x"; }, /Cannot set property message/);
});

test("every account owns one employee from its first entry; deleting the last one succeeds without automatic resurrection", async () => {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  await store.run("INSERT INTO web_users(id,username,password,role,createdAt) VALUES (?,?,?,?,?)", "alice", "alice", "unused", "operator", 1);
  const owned = async (ownerId: string) => {
    const found: Employee[] = [];
    for (const employee of await engine.employee.all())
      if ((await employee.profile()).ownerId === ownerId) found.push(employee);
    return found;
  };
  try {
    // Two overlapping page loads still create exactly one employee.
    await Promise.all([engine.employee.ensureOwned("alice", "alice"), engine.employee.ensureOwned("alice", "alice")]);
    const [only] = await owned("alice");
    assert.equal((await owned("alice")).length, 1);
    assert.equal((await only.profile()).name, "热心市民小alice");
    await engine.employee.ensureOwned("alice", "alice");
    assert.deepEqual((await owned("alice")).map((employee) => employee.employeeId), [only.employeeId], "an account that already has one keeps it");
    // Last-bot deletion is permitted and does not auto-resurrect on next ensureOwned.
    await engine.removeEmployee(only.employeeId);
    assert.equal((await owned("alice")).length, 0);
    await engine.employee.ensureOwned("alice", "alice");
    assert.equal((await owned("alice")).length, 0, "ensureOwned must not resurrect after default bot was already provisioned");
    const next = await engine.employee.for((await engine.employee.create({ name: "接班的热心市民" }, "alice")).id);
    assert.deepEqual((await owned("alice")).map((employee) => employee.employeeId), [next.employeeId]);
  } finally { await engine.close(); await store.close(); }
});

test("provisioning names the built-in employee; startup preserves existing employee names", async () => {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  try {
    const root = engine.employee;
    await root.start(); root.close(); // The built-in record exists before the first account is set up.
    await store.run("INSERT INTO web_users(id,username,password,role,createdAt) VALUES (?,?,?,?,?)", "admin-id", "first.admin", "unused", "admin", 1);
    await store.run("INSERT INTO web_users(id,username,password,role,createdAt) VALUES (?,?,?,?,?)", "member-id", "alice", "unused", "operator", 2);
    await root.ensureOwned("admin-id", "first.admin");
    assert.equal((await root.profile()).name, "热心市民小first.admin");
    assert.equal((await root.profile()).ownerId, "admin-id");
    assert.equal((await root.all()).length, 1);

    await root.updateProfile((profile) => { profile.name = "默认牛马"; });
    const legacy = await root.create({ name: "alice 的牛马" }, "member-id");
    const custom = await root.create({ name: "研发搭档" }, "member-id");
    await store.run("INSERT INTO web_users(id,username,password,role,createdAt) VALUES (?,?,?,?,?)", "other-id", "bob", "unused", "operator", 3);
    const conflicting = await root.create({ name: "bob 的牛马" }, "other-id");
    const reserved = await root.create({ name: "热心市民小bob" }, "other-id");
    await root.start(); root.close();
    assert.equal((await root.profile()).name, "默认牛马");
    assert.equal((await (await root.for(legacy.id)).profile()).name, "alice 的牛马");
    assert.equal((await (await root.for(custom.id)).profile()).name, "研发搭档");
    assert.equal((await (await root.for(conflicting.id)).profile()).name, "bob 的牛马");
    assert.equal((await (await root.for(reserved.id)).profile()).name, "热心市民小bob");
    assert.equal((await root.all()).length, 5);
  } finally { await engine.close(); await store.close(); }
});

const until = async (ready: () => boolean) => {
  for (let i = 0; i < 400 && !ready(); i++) await sleep(5);
  assert(ready());
};
const latestUser = (messages: { role: string; runtime?: string; text?: string }[]) =>
  [...messages].reverse().find((message) => message.role === "user" && message.runtime !== "dynamic")?.text || "";

async function openWorkEngine() {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  await store.put("config", { scenes: { lightweight: ["fixture/model"], coding: ["fixture/model"], computer: ["fixture/model"] }, provider: { fixture: { api: "openai-completions", baseURL: "https://unused.test/v1", models: { model: { modalities: { input: ["text", "image"] }, limit: { context: 128000, output: 8192 } } } } } });
  return { store, engine, employee: engine.employee };
}

test("a supplement during an in-flight tool stays on the same task and the next beat follows it", async () => {
  const { store, engine, employee } = await openWorkEngine();
  const job = await task(employee, "Original authorized task");
  let releaseTool!: () => void;
  const gate = new Promise<void>((resolve) => { releaseTool = resolve; });
  let entered = false;
  const original = Tools.prototype.execute;
  Tools.prototype.execute = async function (this: Tools, call: any, model: any) {
    if (call.id === "hold-tool" && !entered) {
      entered = true;
      await gate;
    }
    return original.call(this, call, model);
  };
  let calls = 0;
  engine.providers.chat = async (_model, _system, messages) => {
    calls++;
    const latest = latestUser(messages);
    if (calls === 1) {
      assert.doesNotMatch(latest, /READ-ONLY-TOKEN/);
      return { role: "assistant", calls: [{ id: "hold-tool", name: "task_progress", arguments: { message: "inspected the original file", plan: [{ content: "inspect the original file", status: "completed" }] } }] };
    }
    assert.equal(calls, 2);
    assert.equal(employee.busy.has(job.id), true, "the next beat is still this run");
    assert.match(latest, /READ-ONLY-TOKEN/);
    assert.match(latest, /轮中补充/);
    assert.equal((await employee.state()).tasks.length, 1);
    return { role: "assistant", text: "followed the supplement" };
  };
  const done = segment(employee, job);
  try {
    await until(() => entered);
    const running = employee.task(await employee.state(), job.id);
    const active = engine.active.get(running.workSession)!;
    assert.equal(active.control.signal.aborted, false, "the in-flight tool is not aborted");
    assert.equal(calls, 1, "the model output is left to finish");
    const saved = await employee.control({ action: "resume", id: job.id, text: "READ-ONLY-TOKEN" });
    assert.match(saved.next, /same run/);
    assert.doesNotMatch(String(saved.next), /safe execution boundary/);
    assert.equal((await employee.control({ action: "resume", id: job.id, text: "READ-ONLY-TOKEN" })).duplicate, true);
    assert.equal(active.steer.length, 1, "a duplicate supplement is not queued again");
    assert.equal(employee.task(await employee.state(), job.id).supplementPending, true);
    assert.equal((await employee.state()).tasks.length, 1, "a mid-run supplement does not start a second task");
    const refused = await employee.execute(job.id, { action: "complete", deliverableRef: [], text: "old result" });
    assert.equal(refused.value.ok, false, "task_complete is rejected while the supplement is still pending");
    assert.match(refused.value.supplement, /READ-ONLY-TOKEN/);
    assert.equal(engine.active.get(running.workSession)!.control.signal.aborted, false);
    releaseTool();
    const current = await done;
    assert.equal(calls, 2);
    assert.equal(current.plan[0].content, "inspect the original file", "the in-flight tool returned normally");
    assert.equal(current.plan[0].status, "completed");
    assert.equal(current.workSession, running.workSession);
    assert.equal((await employee.state()).tasks.length, 1);
    assert.equal((await store.sessions()).filter((session) => session.taskId).length, 1);
    const rows = await store.messages(current.workSession);
    const progress = rows.find((message) => message.role === "tool" && message.name === "task_progress");
    assert.ok(progress);
    assert.equal(progress.error, undefined);
    assert.equal(rows.filter((message) => message.runtime === "steer" && message.text?.includes("READ-ONLY-TOKEN")).length, 1, "the supplement is applied once");
  } finally {
    releaseTool();
    Tools.prototype.execute = original;
    await done.catch(() => {});
    await engine.close();
    await store.close();
  }
});

test("a supplement during model output waits for that output, then the next beat of the same run follows it", async () => {
  const { store, engine, employee } = await openWorkEngine();
  const job = await task(employee, "Original authorized task");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  engine.providers.chat = async (_model, _system, messages) => {
    calls++;
    const latest = latestUser(messages);
    if (calls === 1) {
      assert.doesNotMatch(latest, /MODEL-TOKEN/);
      await gate;
      return { role: "assistant", text: "first output finished" };
    }
    if (calls === 2) {
      assert.equal(employee.busy.has(job.id), true, "the steered beat is still the original run");
      assert.equal(employee.task(await employee.state(), job.id).supplementPending, false, "injection consumes the supplement");
      assert.match(latest, /MODEL-TOKEN/);
      assert.match(latest, /轮中补充/);
      assert.equal((await employee.state()).tasks.length, 1);
      return { role: "assistant", text: "followed the supplement" };
    }
    assert.equal(calls, 3);
    assert.doesNotMatch(latest, /MODEL-TOKEN/, "the next run does not inject a supplement already steered into history");
    return { role: "assistant", text: "continued" };
  };
  const done = segment(employee, job);
  try {
    await until(() => calls === 1);
    const running = employee.task(await employee.state(), job.id);
    assert.equal(engine.active.get(running.workSession)!.steer.length, 0);
    const saved = await employee.control({ action: "resume", id: job.id, text: "MODEL-TOKEN" });
    assert.match(saved.next, /same run/);
    assert.equal(calls, 1, "the in-flight model output is not aborted");
    assert.equal(engine.active.get(running.workSession)!.steer.length, 1);
    assert.equal(employee.task(await employee.state(), job.id).supplementPending, true);
    assert.equal((await employee.state()).tasks.length, 1, "a mid-run supplement does not start a second task");
    release();
    const current = await done;
    assert.equal(calls, 2);
    assert.equal(current.workSession, running.workSession);
    const continued = await segment(employee, current);
    assert.equal(calls, 3);
    assert.equal(continued.workSession, running.workSession);
    assert.equal((await employee.state()).tasks.length, 1);
    const rows = await store.messages(continued.workSession);
    assert.equal(rows.filter((message) => message.runtime === "steer" && message.text?.includes("MODEL-TOKEN")).length, 1);
    assert.equal(rows.filter((message) => message.role === "assistant" && message.text === "first output finished").length, 1, "the in-flight output is kept");
  } finally {
    release();
    await done.catch(() => {});
    await engine.close();
    await store.close();
  }
});

test("a task that is not running still queues a supplement and injects it on the next run", async () => {
  const { store, engine, employee } = await openWorkEngine();
  const job = await task(employee, "Original authorized task");
  try {
    const saved = await employee.control({ action: "resume", id: job.id, text: "QUEUE-TOKEN" });
    assert.equal(saved.next, undefined);
    const queued = employee.task(await employee.state(), job.id);
    assert.equal(queued.status, "queued");
    assert.equal(queued.supplementPending, true);
    assert.equal(engine.active.size, 0, "an idle task is not steered into a live run");
    assert.equal((await employee.state()).tasks.length, 1);
    let calls = 0;
    engine.providers.chat = async (_model, _system, messages) => {
      calls++;
      const latest = latestUser(messages);
      assert.match(latest, /新增补充/);
      assert.match(latest, /QUEUE-TOKEN/);
      assert.equal(messages.some((message) => message.runtime === "steer"), false);
      return { role: "assistant", text: "saw the queued supplement" };
    };
    const current = await segment(employee, queued);
    assert.equal(calls, 1, "the queued supplement arrives with the next run, not a second beat");
    assert.equal(engine.active.size, 0, "the queued run has finished and did not leave a steered session");
    assert.equal(current.supplementPending, false);
    assert.equal((await employee.state()).tasks.length, 1);
    const users = (await store.messages(current.workSession)).filter((message) => message.role === "user");
    assert.equal(users.length, 1);
    assert.notEqual(users[0].runtime, "steer");
    assert.match(users[0].text || "", /QUEUE-TOKEN/);
  } finally { await engine.close(); await store.close(); }
});
