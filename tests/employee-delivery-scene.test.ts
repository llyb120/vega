import { fixturePacket } from "./model-text-fixture";
import { workerOwner, withReviewer } from "./worker-fixture";
// Regressions from a real task export: a design task whose full body was written (twice) but delivered as a
// summary only (task_complete deliverableRefs=[]), and a computer phase whose caller work was lost after a 429.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { ProviderError } from "../server/core/provider";
import { resolveDeliverable, type Task } from "../server/core/employee";
import { CHROME_TOOL_DEFINITIONS } from "../server/core/public-tools";
import { chromeCall, employeeCall } from "./public-call";

async function fixture(scenes = { lightweight: ["p/light"], coding: ["p/code"], computer: ["p/vision"] }) {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  await store.put("config", { model: "p/code", scenes, provider: { p: { api: "openai-completions", baseURL: "https://unused.test", models: Object.fromEntries(["light", "code", "vision"].map(id => [id, { modalities: { input: id === "vision" ? ["text", "image"] : ["text"] }, limit: { context: 128000, output: 8192 } }])) } } });
  await workerOwner(store);
  const employee = await engine.employee.for((await engine.employee.create({ name: "Delivery employee" }, "owner")).id);
  const chat = await employee.chat("owner");
  const driver: string[] = [];
  (engine as any).chromeFor = async () => ({
    execute: async (_owner: string, _cwd: string, a: any) => {
      driver.push(a.operation || "op");
      return {
        connected: true,
        url: "https://example.test/page",
        title: "Example Page",
        tabs: [{ tag: "T1", url: "https://example.test/page", title: "Example Page", active: true }],
      };
    },
  });
  const add = async (text: string) => {
    const created = await employee.execute("", { action: "add", kind: "todo", text });
    return employee.task(await employee.state(), created.value.id);
  };
  const segment = async (job: Task) => {
    await employee.update(state => { employee.task(state, job.id).status = "running"; });
    const current = employee.task(await employee.state(), job.id);
    employee.busy.set(job.id, { computer: false, session: "" });
    await employee.run(current);
    return employee.task(await employee.state(), job.id);
  };
  const deliveries = async () => (await store.messages(chat.id)).filter(m => m.delivery);
  return { store, engine, employee, chat, driver, add, segment, deliveries };
}
const legacy = (name: string, args: any) => name === "employee" ? employeeCall(args) : name === "chrome" ? chromeCall(args) : { name, arguments: args };
const call = (id: string, name: string, args: any, text = "") => ({ role: "assistant", text, calls: [{ id, ...legacy(name, args) }] });
const plan = (...status: string[]) => call("plan-" + status.join("-"), "employee", { action: "progress", text: "交付类型：产出物（测试方案设计）", plan: status.map((s, i) => ({ content: `步骤${i + 1}`, status: s })) });
const shots = Array.from({ length: 7 }, (_, i) => `![S${i + 1} 页面截图](/api/files/employees/e/t/shot-${i + 1}.webp)`);
const BODY = "# 重做版测试用例方案\n\n" + Array.from({ length: 46 }, (_, i) => `| TC${String(i + 1).padStart(2, "0")} | P0 | 前置：已登录 | 步骤：打开页面并悬停指标 | 预期：显示配置文案 |`).join("\n") + "\n\n## 截图\n" + shots.join("\n") + "\n\n## 待确认\nB01–B09。";
/** Real providers stamp the serving model on each reply; deliverable citation relies on it. */
const withModel = (engine: Engine) => {
  const inner = engine.providers.chat;
  engine.providers.chat = (async (model: any, ...rest: any[]) => ({ model: model.selection, ...(await (inner as any)(model, ...rest)) })) as any;
};
const count = (text: string, part: string) => text.split(part).length - 1;
const expertReceipt = (messages: { role: string; text?: string }[]) => {
  const event = messages.findLast(m => m.role === "user" && m.text?.includes("[专家回执"))!.text!;
  return fixturePacket(event.slice(event.indexOf("\n") + 1));
};
const lastTool = (messages: any[], name: string) => messages.findLast(m => m.role === "tool" && m.name === name);

test("task resolves screenshot references before storing the report and delivering its evidence", async () => {
  const { store, engine, employee, add, segment } = await fixture();
  let phase = 0, url = "";
  try {
    const job = await add("截图并交付验证报告");
    engine.providers.chat = withReviewer(async () => {
      if (++phase === 1) {
        const session = await store.session(employee.task(await employee.state(), job.id).workSession);
        const name = "a".repeat(32) + "-0.webp";
        url = store.files.url(await store.files.write(session, name, "archived screenshot"));
        return plan("completed");
      }
      assert.equal(phase, 2);
      const wrong = url.replace(`/${job.id}/`, "/t-wrong/");
      return call("complete-image", "task_complete", {
        summary: "已验证页面",
        evidence: `已确认：![截图](<${url.split("/").at(-1)}>)`,
      }, `${"已验证页面正常。".repeat(20)}\n\n![页面截图](<${wrong}>)`);
    });
    withModel(engine);
    const done = await segment(job);
    const history = await store.messages(done.workSession);
    assert.equal(done.status, "done");
    assert(history.some(message => message.model && message.text?.includes(`![页面截图](<${url}>)`)), "model report in debug history uses the real screenshot URL");
    assert(done.result.includes(`![页面截图](<${url}>)`));
    assert(done.result.includes(`![截图](<${url}>)`));
    assert(!done.result.includes("/t-wrong/"));
  } finally { await engine.close(); await store.close(); }
});

test("replanned task checks the original outline, waits for clarification, then completes", async () => {
  const { store, engine, employee, add, segment } = await fixture();
  let phase = 0;
  const steps = [
    { content: "阅读需求", status: "completed" },
    { content: "在需求单 @创建人澄清并等待回复", status: "pending" },
    { content: "开发并验证", status: "pending" },
  ];
  try {
    await employee.control({ action: "settings", instruction: "需求有疑问先在对应单中联系创建人" });
    const job = await add("澄清需求后开发并验证");
    engine.providers.chat = withReviewer(async (_model, _system, messages) => {
      phase++;
      if (phase === 1) return call("plan-1", "task_progress", { message: "阅读需求", plan: steps });
      if (phase === 2) return call("plan-2", "task_progress", { message: "调整计划", plan: [steps[0], { content: "建议用户澄清", status: "completed" }] });
      if (phase === 3) return call("complete-1", "task_complete", { evidence: "只读完需求", summary: "尚未开发", deliverableRefs: [] });
      if (phase === 4) {
        assert.match(lastTool(messages, "task_complete").text, /outline_review_required/);
        assert.match(lastTool(messages, "task_complete").text, /@创建人/);
        return call("complete-2", "task_complete", { evidence: "只读完需求", summary: "尚未开发", deliverableRefs: [], outlineReview: steps.slice(1).map(step => ({ requirement: step.content, status: "unmet", evidence: "尚未执行" })) });
      }
      if (phase === 5) {
        assert.match(lastTool(messages, "task_complete").text, /outline_unmet/);
        return call("wait", "task_wait", { checkpoint: "需求单已 @创建人，回执 #7；只检查回复，不重复发送", delayMinutes: 5 });
      }
      if (phase === 6) {
        assert(messages.some(message => message.text?.includes("回执 #7")));
        return call("plan-3", "task_progress", { message: "澄清回复已收到", plan: steps.map(step => ({ ...step, status: "completed" })) });
      }
      if (phase === 7) return call("complete-3", "task_complete", { evidence: "回复、提交和测试回执已核对", summary: "澄清、开发和验证已完成", deliverableRefs: [], outlineReview: [...steps.slice(1).map(step => ({ requirement: step.content, status: "met", evidence: "回复、提交和测试回执" })), { requirement: "建议用户澄清", status: "not_applicable", evidence: "已在需求单联系并收到回复" }] });
      throw Error("unexpected phase " + phase);
    });
    withModel(engine);
    const waiting = await segment(job);
    assert.equal(waiting.status, "deferred");
    assert(!waiting.completion);
    const done = await segment(waiting);
    assert.equal(done.status, "done");
    assert.equal(done.completion, "回复、提交和测试回执已核对");
    assert.equal(phase, 7);
  } finally { await engine.close(); await store.close(); }
});

test("export replay: 429 inside isolated browser_agent returns error to lightweight coordinator, retries cleanly, writes body once and delivers once with every screenshot", async () => {
  const { store, engine, employee, driver, add, segment, deliveries } = await fixture();
  await employee.updateProfile(p => { p.deliveryReviewEnabled = false; });
  const selected: string[] = [];
  let phase = 0, bodySeq = 0;
  engine.providers.chat = withReviewer(async (model, _system, messages, definitions) => {
    selected.push(model.selection);
    phase++;
    if (phase === 1) return plan("in_progress", "pending");
    if (phase === 2) return call("enter", "delegate", { scene: "computer", task: "只读勘察 TAPD 与 DataBrain 并截图" });
    // First browser_agent attempt hits a non-retryable quota error; coordinator gets structured error receipt without losing lightweight state.
    if (phase === 3) { assert.equal(model.selection, "p/vision"); throw new ProviderError("rate_limit_reached HTTP 429", 400); }
    if (phase === 4) {
      assert.equal(model.selection, "p/light", "coordinator remains in lightweight after specialist error");
      const failed = expertReceipt(messages);
      assert.equal(failed.status, "error");
      assert.match(failed.result, /管理员配置的模型服务调用失败/);
      assert.doesNotMatch(failed.result, /rate_limit_reached/);
      return call("retry-browser", "send_message", { target: failed.workId, message: "重新只读勘察 TAPD 与 DataBrain 并截图" });
    }
    if (phase === 5) {
      assert.equal(model.selection, "p/vision");
      assert.deepEqual(definitions.filter((t: any) => t.name.startsWith("browser_")).map((t: any) => t.name), CHROME_TOOL_DEFINITIONS.map(t => t.name), "chrome schemas stay stable");
      assert(!definitions.some((t: any) => ["bash", "task_progress", "task_complete", "switch_scene"].includes(t.name)), "browser_agent has strict scoped tools");
      return call("status", "chrome", { operation: "tabs" });
    }
    if (phase === 6) return { role: "assistant", text: "浏览器勘察完成：7 张截图已保存。" };
    if (phase === 7) {
      assert.equal(model.selection, "p/light", "coordinator receives structured browser receipt");
      const receipt = expertReceipt(messages);
      assert.equal(receipt.status, "completed");
      assert(receipt.result.includes("7 张截图已保存"));
      assert(receipt.phaseSession);
      return { role: "assistant", text: BODY };
    }
    if (phase === 8) {
      bodySeq = (await store.messages((await employee.state()).tasks[0].workSession!)).findLast(m => m.text === BODY)!.seq!;
      const prompt = messages.findLast(m => m.role === "user" && m.runtime !== "dynamic")!.text!;
      assert(prompt.includes(`#${bodySeq}`) && prompt.includes("不要重写"), "the nudge points at the saved body instead of pasting it back");
      assert(!prompt.includes("TC46"), "the body is not echoed into the resume prompt");
      return plan("completed", "completed");
    }
    // Ordinary over-target summary reaches the actual existing body guard.
    if (phase === 9) return call("c1", "employee", { action: "complete", deliverableRef: [], text: "证据：TAPD 与 DataBrain 只读核对。", summary: "长".repeat(467) });
    if (phase === 10) {
      const refused = lastTool(messages, "task_complete");
      assert(refused.error && refused.text.includes(`deliverableRefs:[${bodySeq}]`) && refused.text.includes("不要重写"), refused.text);
      return call("c2", "employee", { action: "complete", deliverableRef: [bodySeq], text: "证据：TAPD 与 DataBrain 只读核对。", summary: "方案已交付。" });
    }
    throw Error("unexpected extra model turn " + phase);
  });
  withModel(engine);
  try {
    let job = await segment(await add("根据需求单重新设计测试用例，交付完整方案与截图，不仅给摘要"));
    assert.equal(job.status, "queued", "body without task_complete is nudged, not recovered with a pasted copy");
    assert.equal(job.settleNudges, 1);
    const work = job.workSession!;
    job = await segment(job);
    assert.equal(job.status, "done");
    assert.equal(phase, 10);
    assert.deepEqual(driver.length, 1, "one browser operation, nothing replayed");
    assert.deepEqual(selected, ["p/light", "p/light", "p/vision", "p/light", "p/vision", "p/vision", "p/light", "p/light", "p/light", "p/light"]);

    assert.equal(job.deliverable, BODY);
    assert.deepEqual(job.deliverableRefs, [bodySeq]);
    for (const text of [job.result!, (await store.messages(work)).at(-1)!.text!]) {
      assert.equal(count(text, BODY), 1, "full body delivered exactly once");
      for (const shot of shots) assert.equal(count(text, shot), 1);
    }
    const rows = await store.messages(work);
    assert.equal(rows.filter(m => m.role === "assistant" && m.model && m.text === BODY).length, 1, "the long body was generated once");
    assert(!rows.some(m => m.role === "assistant" && !m.model && m.text?.includes("TC46") && m.text !== rows.at(-1)!.text), "no recovery message repeats the body");
    const sent = await deliveries();
    assert.equal(sent.length, 1, "one delivery to the chat");
    assert.equal(job.deliveryReviewStatus, "skipped_by_setting");
    assert.equal(sent[0].text, job.completion + "\n\n**已交付·未复核**");
    assert.equal(sent[0].tasks?.[0]?.id, job.id);

    const session = await store.session(work);
    assert.equal(session.scene, "lightweight");
    assert.equal(session.model, "p/light");
    assert.equal(session.sceneStack, undefined);
    assert.equal((await store.sessions()).filter(s => s.taskId && !s.phaseRole).length, 1, "same coordinator task session throughout");
  } finally { await engine.close(); await store.close(); }
});

test("stopped legacy computer task resumes without reviving retired caller work", async () => {
  const { store, engine, employee, driver, add, segment, deliveries } = await fixture();
  let phase = 0, work = "", stopping: Promise<unknown> | undefined;
  engine.providers.chat = withReviewer(async (model, _system, messages) => {
    phase++;
    if (phase === 1) {
      work = (await employee.state()).tasks[0].workSession!;
      stopping = employee.control({ action: "stop", id: (await employee.state()).tasks[0].id });
      while ((await employee.state()).tasks[0].status !== "stopped") await new Promise(resolve => setTimeout(resolve, 5));
      throw Object.assign(new Error("aborted"), { name: "AbortError" });
    }
    if (phase === 2) { assert.equal(model.selection, "p/light"); return call("inspect", "read", { path: process.cwd() + "/package.json", _workKind: "general" }); }
    if (phase === 3) return plan("completed");
    if (phase === 4) {
      assert.equal(model.selection, "p/light");
      assert(!messages.some(m => m.text?.includes("task_complete was not executed")));
      return { role: "assistant", text: BODY, calls: [{ id: "done", ...employeeCall({ action: "complete", text: "清单已写出。", summary: "清单已交付。" }) }] };
    }
    throw Error("unexpected extra model turn " + phase);
  });
  withModel(engine);
  try {
    const added = await add("根据已有截图写出完整测试清单");
    await employee.update(state => { employee.task(state, added.id).cwd = process.cwd(); });
    const legacy = await store.newSession({ cwd: process.cwd(), employeeId: employee.employeeId, taskId: added.id, ownerId: "owner", scene: "computer", model: "p/vision", sceneStack: [{ scene: "lightweight", model: "p/light", resume: "回到原场景写出完整清单正文" }] });
    await employee.update(state => { employee.task(state, added.id).workSession = legacy.id; });
    let job = await segment(employee.task(await employee.state(), added.id));
    await stopping;
    assert.equal(job.status, "stopped");
    assert.equal(job.legacyWorkSession, legacy.id);
    assert.notEqual(work, legacy.id);
    assert.equal((await store.session(work)).sceneStack, undefined);
    assert.equal((await store.session(legacy.id)).sceneStack?.[0]?.resume, "回到原场景写出完整清单正文");
    await assert.rejects(
      employee.control({ action: "resume", id: job.id, text: "请继续" }),
      /已停止的任务不可原地恢复/,
      "stopped non-template tasks cannot be resumed in place",
    );
    await assert.rejects(
      employee.control({ action: "resume", id: job.id }),
      /已停止的任务不可原地恢复/,
    );
    await employee.update(state => { employee.task(state, job.id).status = "failed"; });
    await employee.control({ action: "resume", id: job.id, text: "请继续" });
    job = await segment(employee.task(await employee.state(), job.id));
    assert.equal(job.status, "done");
    assert.equal(phase, 4);
    assert.equal(driver.length, 0, "no historical browser command was replayed");
    assert.equal(job.workSession, work);
    assert.equal(job.deliverable, BODY, "text written in the same message as task_complete is the delivered body");
    assert.equal((await store.messages(work)).filter(m => m.name === "task_complete" && !m.error).length, 1);
    assert.equal((await deliveries()).length, 1);
    assert.equal((await store.session(work)).scene, "lightweight");
  } finally { await engine.close(); await store.close(); }
});

test("no caller work: isolated browser_agent returns evidence and coordinator delivers directly (shared model config)", async () => {
  const { store, engine, add, segment, deliveries } = await fixture({ lightweight: ["p/vision"], coding: ["p/code"], computer: ["p/vision"] });
  let phase = 0;
  engine.providers.chat = withReviewer(async (_model, _system, _messages, definitions) => {
    phase++;
    if (phase === 1) return call("enter", "delegate", { scene: "computer", task: "打开页面核实" });
    if (phase === 2) {
      assert(!definitions.some((d: any) => d.name === "bash" || d.name === "task_complete"));
      return call("status", "chrome", { operation: "status" });
    }
    if (phase === 3) return { role: "assistant", text: "页面已打开并核实标题。" };
    if (phase === 4) return plan("completed");
    if (phase === 5) return call("done", "employee", { action: "complete", deliverableRef: [], text: "已打开并核实标题。", summary: "页面已打开。" });
    throw Error("unexpected extra model turn " + phase);
  });
  withModel(engine);
  try {
    const job = await segment(await add("打开页面核实标题"));
    assert.equal(job.status, "done");
    assert.equal(phase, 5);
    assert.equal(job.deliverable, "", "execution-only task with no body stays summary-only");
    const sent = await deliveries();
    assert.equal(sent.length, 1);
    assert(!sent[0].text!.includes("完整交付物见任务详情"));
    const session = await store.session(job.workSession!);
    assert.equal(session.scene, "lightweight");
    assert.equal(session.model, "p/vision");
  } finally { await engine.close(); await store.close(); }
});

test("legacy sceneStack: clarification stays in the new coordinator and leaves the historical browser frame intact", async () => {
  const { store, engine, employee, add, segment } = await fixture();
  let phase = 0;
  engine.providers.chat = withReviewer(async (model, _system, messages) => {
    phase++;
    if (phase === 1) return call("wait", "task_ask_user", { question: "打开哪一页？" });
    if (phase === 2) {
      assert.equal(model.selection, "p/light");
      assert.doesNotMatch(JSON.stringify(messages), /任务交付后会话自动恢复到「lightweight」/);
      return plan("completed");
    }
    if (phase === 3) return call("done", "employee", { action: "complete", text: "已打开。", summary: "已打开。" });
    throw Error("unexpected extra model turn " + phase);
  });
  withModel(engine);
  try {
    const added = await add("打开页面");
    const legacy = await store.newSession({ cwd: process.cwd(), employeeId: employee.employeeId, taskId: added.id, ownerId: "owner", scene: "computer", model: "p/vision", sceneStack: [{ scene: "lightweight", model: "p/light" }] });
    await employee.update(state => { employee.task(state, added.id).workSession = legacy.id; });
    let job = await segment(employee.task(await employee.state(), added.id));
    const current = job.workSession!;
    assert.equal(job.legacyWorkSession, legacy.id);
    assert.notEqual(current, legacy.id);
    assert.equal((await store.session(current)).scene, "lightweight");
    assert.equal((await store.session(current)).sceneStack, undefined);
    await employee.control({ action: "answer", id: job.id, text: "第一页" });
    job = await segment(employee.task(await employee.state(), job.id));
    assert.equal(job.status, "done");
    assert.equal(job.workSession, current);
    assert.equal((await store.session(legacy.id)).sceneStack?.[0]?.scene, "lightweight");
  } finally { await engine.close(); await store.close(); }
});

test("legacy sceneStack: removing a caller model does not reactivate the old scene", async () => {
  const { store, engine, employee, add, segment } = await fixture();
  let phase = 0;
  engine.providers.chat = withReviewer(async (model, _system, messages) => {
    phase++;
    if (phase === 1) {
      const config = await engine.config(); config.scenes!.lightweight = []; await store.put("config", config);
      return plan("completed");
    }
    if (phase === 2) return call("done", "employee", { action: "complete", deliverableRef: [], text: "结论已整理。", summary: "完成。" });
    throw Error("unexpected extra model turn " + phase);
  });
  withModel(engine);
  try {
    const added = await add("截图并整理结论");
    const legacy = await store.newSession({ cwd: process.cwd(), employeeId: employee.employeeId, taskId: added.id, ownerId: "owner", scene: "computer", model: "p/vision", sceneStack: [{ scene: "lightweight", model: "p/light", resume: "整理结论" }] });
    await employee.update(state => { employee.task(state, added.id).workSession = legacy.id; });
    const job = await segment(employee.task(await employee.state(), added.id));
    assert.equal(job.status, "done");
    assert.equal(phase, 2);
    const session = await store.session(job.workSession!);
    assert.equal(session.scene, "lightweight", "retired caller frames cannot switch models");
    assert.equal(job.legacyWorkSession, legacy.id);
    assert.equal((await store.session(legacy.id)).scene, "computer");
  } finally { await engine.close(); await store.close(); }
});

test("deliverable citation contract: omitted, explicit [], confirmed [], valid and invalid refs, delivery window", () => {
  const body = "# 方案\n" + "TC 用例。\n".repeat(60);
  const rows: any[] = [
    { seq: 1, role: "user", text: "派单", at: 10 },
    { seq: 2, role: "assistant", model: "m", text: "旧交付正文。" + "旧".repeat(400), at: 20 },
    { seq: 3, role: "user", text: "后续补充", at: 40 },
    { seq: 4, role: "assistant", model: "m", text: "已核对。", at: 50 },
    { seq: 5, role: "assistant", model: "m", text: body, at: 60 },
    { seq: 6, role: "tool", text: "{\"ok\":true,\"textRef\":5}", at: 61 },
  ];
  assert.deepEqual(resolveDeliverable(rows, undefined, { since: 30 }).refs, [5], "omitted: latest body in this window");
  const empty = resolveDeliverable(rows, [], { since: 30 });
  assert.equal(empty.emptyGuard, 5);
  assert.match(empty.error!, /#5（\d+字）[\s\S]*deliverableRefs:\[5\][\s\S]*再次传 \[\] 确认/);
  assert.deepEqual(resolveDeliverable(rows, [], { since: 30, confirmEmpty: 5 }), { declared: true, refs: [], texts: [], later: [] }, "repeated [] confirms no body");
  assert.ok(resolveDeliverable(rows, [], { since: 30, confirmEmpty: 2 }).error, "a confirmation for another body does not count");
  assert.deepEqual(resolveDeliverable(rows, [6], { since: 30 }).refs, [5], "receipt textRef remaps");
  assert.ok(resolveDeliverable(rows, [3], { since: 30 }).error, "a user message is not a body");
  const followUp = rows.filter(m => m.seq <= 4);
  assert.deepEqual(resolveDeliverable(followUp, undefined, { since: 30 }).refs, [], "previous delivery's body is never re-sent implicitly");
  assert.equal(resolveDeliverable(followUp, [], { since: 30 }).error, undefined, "[] with only notes in the window is a legitimate no-body delivery");
  assert.deepEqual(resolveDeliverable(followUp, [2], { since: 30 }).refs, [2], "an explicit valid citation of an earlier body still works");
});

test("employee task_complete: [] with a written body is refused once naming it, repeated [] confirms; summary and citation errors come together", async () => {
  const { store, engine, employee, add } = await fixture();
  try {
    const job = await add("写清单");
    const session = await store.newSession({ cwd: process.cwd(), employeeId: employee.employeeId, taskId: job.id, scene: "lightweight", model: "p/light", ownerId: "owner" });
    const written = await store.append(session.id, { role: "assistant", model: "p/light", text: BODY });
    await employee.update(state => Object.assign(employee.task(state, job.id), { status: "running", workSession: session.id, plan: [{ content: "write", status: "completed" }], planRevision: 0, revision: 0 }));
    employee.busy.set(job.id, { computer: false, session: session.id });
    await assert.rejects(employee.execute(job.id, { action: "complete", deliverableRef: [], text: "e", summary: " " }), (e: any) => /summary/.test(e.message) && e.message.includes(`deliverableRefs:[${written.seq}]`));
    assert.equal(employee.task(await employee.state(), job.id).deliverableNeeded?.emptyGuard, written.seq, "the refusal record persists");
    const done = await employee.execute(job.id, { action: "complete", deliverableRef: [], text: "全部内容在证据里。", summary: "已完成。" });
    assert.equal(done.stop, true);
    const task = employee.task(await employee.state(), job.id);
    assert.equal(task.deliverable, "");
    assert.equal(task.deliverableNeeded, undefined);
  } finally { await engine.close(); await store.close(); }
});

for (const review of [false, true]) {
  test("ordinary over-target answer succeeds on first real Engine submission / review=" + review, async () => {
    const { store, engine, employee, add, segment, deliveries } = await fixture();
    const summary = ("合成故事：小狐狸在森林中发现一个小小的星星，并和朋友一起回家。".repeat(20)).slice(0, 440);
    const nextAction = "如果想继续这个创作，可以给小狐狸设计下一段冒险。";
    const expected = summary + "\n\n**下一步**：" + nextAction;
    let main = 0, audits = 0;
    try {
      await employee.updateProfile(p => { p.deliveryReviewEnabled = review; });
      const job = await add("写一则虚构故事");
      const scripted = withReviewer(async (_model, _system, _rows, defs) => {
        assert.equal(++main, 1, "never call the main model again to count or shorten");
        const summarySchema = defs.find(d => d.name === "task_complete")!.parameters.properties.summary;
        assert.equal(summarySchema.maxLength, 8000);
        return call("long-answer", "task_complete", { evidence:"本次为文本创作，无外部行动。", summary, nextAction, deliverableRefs:[] });
      });
      engine.providers.chat = async function(...args) {
        if (args[10] === "delivery-review") audits++;
        return scripted.apply(this,args);
      };
      withModel(engine);
      const done = await segment(job);
      assert.equal(done.status,"done",JSON.stringify({waiting:done.waiting,result:done.result}));
      assert.equal(main,1);
      assert.equal(audits,review?1:0);
      assert.equal(done.summary,expected);
      const rows = await store.messages(done.workSession!);
      const receipts = rows.filter(r=>r.role==="tool"&&r.name==="task_complete");
      assert.equal(receipts.length,1);
      assert.equal(JSON.parse(receipts[0].text!).ok,true);
      assert(!receipts[0].error);
      const sent = await deliveries();
      assert.equal(sent.length,1);
      assert(sent[0].text!.includes(expected),"complete accepted answer remains in visible chat");
    } finally {await engine.close(); await store.close();}
  });

  test("over-target answer does not bypass real invalid evidence gate / review=" + review, async () => {
    const { store, engine, employee, add, segment } = await fixture();
    const summary = "合成创作：" + "小狐狸继续寻找星星。".repeat(40);
    let main = 0, audits = 0;
    try {
      await employee.updateProfile(p => { p.deliveryReviewEnabled = review; });
      const job = await add("写一则虚构故事");
      const scripted = withReviewer(async (_model,_system,rows) => {
        if (++main===1) return call("bad-evidence","task_complete",{summary,evidence:"main#999999",deliverableRefs:[]});
        assert.equal(main,2);
        const refused = lastTool(rows,"task_complete");
        assert(refused?.error);
        assert.match(refused.text,/999999|无效/);
        return call("correct-evidence","task_complete",{summary,evidence:"本次为文本创作，无外部行动。",deliverableRefs:[]});
      });
      engine.providers.chat = async function(...args) {
        if(args[10]==="delivery-review") audits++;
        return scripted.apply(this,args);
      };
      withModel(engine);
      const done = await segment(job);
      assert.equal(done.status,"done",JSON.stringify({waiting:done.waiting,result:done.result}));
      assert.equal(done.summary,summary);
      assert.equal(main,2);
      assert.equal(audits,review?1:0,"invalid host reference must never invoke a model reviewer");
    } finally {await engine.close();await store.close();}
  });
}
