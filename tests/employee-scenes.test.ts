import { fixturePacket, fixtureReview } from "./model-text-fixture";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Store, TASK_BRIEF_KIND } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { AbortableSlotQueue } from "../server/core/slot-queue";
import { AsyncCoordinator } from "../server/core/async-coordinator";
import { isSuccessfulObservation } from "../server/core/agent-phase";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Tools } from "../server/core/tools";
import { resolveModel, requireSceneModel } from "../server/core/config";
import { redactMessageForViewer } from "../server/core/user-config";
import { ProviderError } from "../server/core/provider";
import type { Task } from "../server/core/employee";
import { EMPLOYEE_DECISION_RULES } from "../server/core/prompt";
import { CHROME_TOOL_DEFINITIONS } from "../server/core/public-tools";
import { phaseIndex } from '../web/src/agent-phases.js';
import { chromeCall, employeeCall } from "./public-call";

const parseToolJson = (text: string) => JSON.parse(text.replace(/^\[m\d+\]\s*/, ""));
// Wait for a real readiness event; cancellation fails an interrupted test,
// instead of manufacturing successful execution order on a timer.
function waitForFixtureSignal(event: Promise<void>, ...signals: AbortSignal[]) {
  const abort = AbortSignal.any(signals);
  return new Promise<void>((resolve, reject) => {
    const stop = () => reject(abort.reason);
    if (abort.aborted) return stop();
    abort.addEventListener("abort", stop, { once: true });
    event.then(() => { abort.removeEventListener("abort", stop); resolve(); });
  });
}


async function fixture(activeOwner = true, mainPool: string[] = []) {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  if (activeOwner) await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "owner", "owner", "unused", "admin", 0, Date.now(), 0);
  await store.put("config", { model: "p/code", scenes: { lightweight: ["p/light"], coding: ["p/archived"], ...(mainPool.length && {scheduler_main: mainPool}), planner: ["p/light"], verifier: ["p/light"], computer: ["p/vision"] }, provider: { p: { api: "openai-completions", baseURL: "https://unused.test", models: Object.fromEntries(["light", "code", "vision", "failed"].map(id => [id, { modalities: { input: id === "vision" ? ["text", "image"] : ["text"] }, limit: { context: 128000, output: 8192 } }])) } } });
  const employee = await engine.employee.for((await engine.employee.create({ name: "Scene employee" }, "owner")).id);
  await employee.updateProfile(p => { p.deliveryReviewEnabled = true; });
  const add = async (text: string, profile = "lightweight", workKind: "general" | "coding" = profile === "coding" ? "coding" : "general") => {
    const created = await employee.execute("", { action: "add", kind: "todo", text, profile, workKind });
    return employee.task(await employee.state(), created.value.id);
  };
  const segment = async (job: Task, realAdvisorFixture = false) => {
    await employee.update(state => { employee.task(state, job.id).status = "running"; });
    const current = employee.task(await employee.state(), job.id);
    employee.busy.set(job.id, { computer: current.side === "computer", session: "" });
    const provider = engine.providers.chat;
    // These legacy coordination fixtures assert phase routing against the frozen V1
    // adviser protocol. Native V2 source conformance is covered in coding-adviser-gate.
    const newSession = store.newSession;
    if (!realAdvisorFixture) store.newSession = (input = {}) => newSession.call(store, { ...input, codingDesignV2: undefined });
    if (!realAdvisorFixture) engine.providers.chat = (...args) => {
      const role = args[10];
      if (role === "planner") return Promise.resolve({role:"assistant", text:"Plan the requested implementation and check its result."});
      if (role === "verifier") return Promise.resolve({role:"assistant", text:'{"ready":true,"note":"Compared the fixture work and evidence."}'});
      return provider.apply(engine.providers, args);
    };
    try { await employee.run(current); } finally { engine.providers.chat = provider; store.newSession = newSession; }
    return employee.task(await employee.state(), job.id);
  };
  // Synchronous phase tools are still supported by standalone lightweight sessions.
  const manual = async (text: string) => {
    const cfg = await engine.config();
    const session = await store.newSession({ cwd: process.cwd(), scene: "lightweight", model: requireSceneModel(cfg, "lightweight") });
    await engine.run(session.id, { role: "user", text });
    assert.equal((await store.messages(session.id)).at(-1)?.text, "manual phase complete");
    return session.id;
  };
  return { store, engine, employee, add, segment, manual };
}
const legacy = (name: string, args: any) => name === "employee" ? employeeCall(args) : name === "chrome" ? chromeCall(args) : { name, arguments: args };
const call = (id: string, name: string, args: any) => ({ role: "assistant", calls: [{ id, ...legacy(name, args) }] });
const budget = () => call("budget", "context_budget", {});
const finish = () => ({ role: "assistant", text: "manual phase complete" });
const verified = () => call("verify", "employee", { action: "progress", text: "verified authorized goal", plan: [{ content: "verify goal", status: "completed" }] });
const completed = (rows?: any[]) => {
  const prev = rows?.findLast((r: any) => r.role === "tool" && r.name === "task_complete");
  if (prev && !prev.error && prev.text?.includes("outline_review_required")) {
    const parsed = parseToolJson(prev.text);
    if (Array.isArray(parsed.changedSteps) && parsed.changedSteps.length) {
      return call("complete-reviewed", "employee", {
        action: "complete",
        deliverableRef: [],
        text: "goal verified",
        summary: "已验证完成。",
        outlineReview: parsed.changedSteps.map((requirement: string) => ({
          requirement,
          status: "not_applicable",
          evidence: "已在主控确认该阶段状态与边界并如实汇总。",
        })),
      });
    }
  }
  return call("complete", "employee", { action: "complete", deliverableRef: [], text: "goal verified", summary: "已验证完成。" });
};

test("employee chat receives low-risk defaults without losing explicit device constraints or approval boundaries", async () => {
  const { store, engine, employee } = await fixture();
  let requests = 0;
  engine.providers.chat = async (_model, system) => {
    requests++;
    assert(system.includes(EMPLOYEE_DECISION_RULES));
    assert.match(system, /派单和交接保留用户原话与明确约束/);
    assert.match(system, /历史记忆、旧计划、参考命令与验证方法不是本次必须照搬的硬条件/);
    assert.match(system, /当前可用的是服务端浏览器，就由主控通过 delegate\(scene=computer\) 打开并核实/);
    assert.match(system, /不先问是否接受服务端，也不冒称已在用户电脑打开/);
    assert.match(system, /用户明确要求“在我的电脑上”.*不能用另一端结果代替/);
    assert.match(system, /不得擅自切换任务绑定、迁移文件或凭据/);
    assert.match(system, /task_request_approval用于用户要求先审核或尚未授权的不可逆操作/);
    assert.match(system, /简单打开网页以最终URL、标题和可用页面元素核实即可/);
    return { role: "assistant", text: "按当前授权环境处理。" };
  };
  try {
    await engine.run((await employee.chat("owner")).id, { role: "user", text: "打开百度" });
    assert.equal(requests, 1);
  } finally { await engine.close(); await store.close(); }
});

test("CLI coding handoff needs no coding model and returns to the coordinator", async () => {
  const { store, engine, employee, add, segment } = await fixture();
  const { Tools } = await import("../server/core/tools");
  const original = Tools.prototype.runCodingCLI;
  const runs: string[] = [];
  try {
    const cfg = await engine.config();
    cfg.scenes!.coding = [];
    await engine.saveConfig({ ...cfg, codingExecutor: "antigravity" });
    Tools.prototype.runCodingCLI = async function (cli, handoff) {
      runs.push(`${cli}:${handoff}`);
      return { value: { status: "completed", executor: cli, result: "fixture CLI result", evidence: { filesChanged: [], commands: [], failedCommands: 0 } } };
    };
    let phase = 0;
    engine.providers.chat = async (model, _sys, rows, defs, _signal, _emit, _id, _key, _defer, _scope, role) => {
      if (role === "delivery-review") return approveTestReceipts(rows);
      assert.equal(model.selection, "p/light");
      if (!phase++) {
        assert(defs.some(d => d.name === "code_agent"));
        assert(!defs.some(d => d.name === "switch_scene"), "coordinator hides overlapping switch_scene when phase tools exist");
        return call("cli", "code_agent", { task: "edit and test" });
      }
      assert(rows.some(row => row.role === "tool" && row.text?.includes("fixture CLI result")));
      if (phase === 2) return call("inspect", "read", {path: process.cwd() + "/package.json"});
      return phase === 3 ? verified() : completed(rows);
    };
    const job = await segment(await add("code phase", "lightweight", "coding"));
    assert.equal(job.status, "done", JSON.stringify((await store.messages(job.workSession!)).slice(-4)).slice(-1800));
    assert.deepEqual(runs, ["antigravity:edit and test"]);
  } finally { Tools.prototype.runCodingCLI = original; await engine.close(); await store.close(); }
});

for (const cli of [false, true]) test(`coding returns to lightweight before browser verification (${cli ? "CLI" : "model"})`, async () => {
  const { store, engine, manual } = await fixture(true, ["p/code"]);
  const { Tools } = await import("../server/core/tools");
  const original = Tools.prototype.runCodingCLI;
  const requests: string[] = [];
  try {
    if (cli) {
      await engine.saveConfig({ ...await engine.config(), codingExecutor: "codex" });
      Tools.prototype.runCodingCLI = async () => ({ value: { result: "edit tested\nVEGA_READY_FOR_BROWSER" } });
    }
    engine.providers.chat = async (model, _sys, rows, defs) => {
      requests.push(model.selection);
      if (requests.length === 1) {
        assert(!Object.hasOwn(defs.find(d => d.name === "code_agent")!.parameters.properties, "browserTask"));
        return call("old", "code_agent", { task: "fix hover", browserTask: "verify hover" });
      }
      if (requests.length === 2) {
        assert.equal(model.selection, "p/light");
        assert(rows.some(r => r.callId === "old" && r.error));
        return call("code", "code_agent", { task: "fix hover" });
      }
      if (model.selection === "p/code") {
        assert(!defs.some(d => ["browser_agent", "switch_scene"].includes(d.name)));
        return { role: "assistant", text: "edit tested" };
      }
      if (model.selection === "p/light" && requests.length === (cli ? 3 : 4)) {
        assert(rows.some(r => r.text?.includes("edit tested")));
        return call("browser", "browser_agent", { task: "verify hover on updated build" });
      }
      if (model.selection === "p/vision") {
        const isExitCheck = rows.at(-1)?.runtime === "dynamic" && rows.at(-1)?.text?.includes("[宿主收口自检]");
        if (!isExitCheck) assert(rows.some(r => r.text?.includes("verify hover")));
        return { role: "assistant", text: isExitCheck ? "hover verification result (confirmed)" : "hover verification result" };
      }
      return requests.at(-2) === "p/vision" ? budget() : finish();
    };
    await manual("fix and verify");
    assert.deepEqual(requests, ["p/light", "p/light", ...cli ? [] : ["p/code"], "p/light", "p/vision", "p/vision", "p/light", "p/light"]);
  } finally { Tools.prototype.runCodingCLI = original; await engine.close(); await store.close(); }
});

for (const cli of [false, true]) test(`lightweight coordinates browser findings, authorized fixes and rechecks (${cli ? 'CLI' : 'model'})`, async () => {
  const { store, engine, manual } = await fixture(true, ["p/code"]);
  const { Tools } = await import('../server/core/tools');
  const original = Tools.prototype.runCodingCLI;
  const route: string[] = [];
  try {
    if (cli) {
      await engine.saveConfig({ ...await engine.config(), codingExecutor: 'antigravity' });
      Tools.prototype.runCodingCLI = async () => { route.push('cli'); return { value: { result: 'fixed\nVEGA_READY_FOR_BROWSER' } }; };
    }
    engine.providers.chat = async (model, _sys, rows, defs) => {
      route.push(model.selection);
      if (route.length === 1) return call('inspect', 'browser_agent', { task: 'verify hover and repair if missing' });
      if (route.length === 2) {
        assert(!defs.some(d => d.name === 'code_agent'));
        return call('forbidden', 'code_agent', { task: 'fix missing hover' });
      }
      if (route.length === 3) {
        assert(rows.some(r => r.callId === 'forbidden' && r.error));
        return { role: 'assistant', text: 'missing hover confirmed' };
      }
      if (route.length === 4) return call('fix', 'code_agent', { task: 'fix missing hover' });
      if (model.selection === 'p/code') return { role: 'assistant', text: 'fixed' };
      if (route.length === 6) return call('recheck', 'browser_agent', { task: 'recheck hover' });
      if (model.selection === 'p/vision') {
        assert(rows.some(r => r.role === 'tool' && !r.error && r.text?.includes('recheck hover')));
        return { role: 'assistant', text: 'hover verified' };
      }
      return route.at(-2) === 'p/vision' ? budget() : finish();
    };
    await manual('verify and repair hover');
    assert.deepEqual(route, ['p/light', 'p/vision', 'p/vision', 'p/light', cli ? 'cli' : 'p/code', 'p/light', 'p/vision', 'p/light', 'p/light']);
  } finally { Tools.prototype.runCodingCLI = original; await engine.close(); await store.close(); }
});

test("isolated browser and code phases return structured evidence without polluting coordinator history or leaking bash/task tools", async () => {
  const { store, engine, manual } = await fixture(true, ["p/code"]);
  (engine as any).chromeFor = async () => ({
    execute: async () => ({
      tabTag: "C1-1",
      tabs: [{ tag: "C1-1", url: "https://cursor.com/pricing", title: "Pricing", active: true }],
      images: [{ url: "/api/files/employees/e/t/shot.webp", path: "/data/shot.webp" }],
      documentPath: "/data/doc.json",
    }),
  });
  let phase = 0;
  try {
    engine.providers.chat = async (model, system, rows, defs) => {
      const names = defs.map(d => d.name);
      switch (++phase) {
        case 1:
          assert.equal(model.selection, "p/light");
          assert(!names.includes("switch_scene"), "coordinator exposes code_agent/browser_agent instead of switch_scene");
          return call("browser", "browser_agent", { task: "inspect existing evidence" });
        case 2:
          assert.equal(model.selection, "p/vision");
          assert(!names.some(n => ["bash", "bash_poll", "write", "edit", "code_agent", "browser_agent", "switch_scene", "task_progress", "task_complete", "employee_task_create"].includes(n)), "browser_agent strictly drops bash and task lifecycle tools");
          assert(names.includes("browser_tabs") && names.includes("read"));
          assert(!system.includes("首次执行先用task_progress"), "specialist does not inherit coordinator boilerplate");
          return call("nav", "browser_tabs", { action: "open", url: "https://cursor.com/pricing" });
        case 3:
          assert.equal(model.selection, "p/vision");
          return { role: "assistant", text: "browser finding" };
        case 4: {
          assert.equal(model.selection, "p/light");
          const receiptRow = rows.findLast(r => r.role === "tool" && r.name === "browser_agent")!;
          const receipt = parseToolJson(receiptRow.text!);
          assert.equal(receipt.status, "completed");
          assert.equal(receipt.executor, "model/p/vision");
          assert.equal(receipt.result, "browser finding");
          assert.equal(receipt.evidence.visitedUrls[0].url, "https://cursor.com/pricing");
          assert.equal(receipt.evidence.screenshots[0].url, "/api/files/employees/e/t/shot.webp");
          assert.equal(receipt.evidence.tabs[0].tabTag, "C1-1");
          assert(receipt.phaseSession);
          assert(!rows.some(r => r.name === "browser_tabs" || r.name === "chrome_navigate"), "coordinator history is never polluted with inner specialist tool calls");
          return call("code", "code_agent", { task: "check the browser finding" });
        }
        case 5:
          assert.equal(model.selection, "p/code");
          assert(!names.some(n => ["browser_tabs", "chrome_navigate", "code_agent", "browser_agent", "switch_scene", "task_progress", "task_complete", "employee_task_create"].includes(n)));
          assert(names.includes("read") && names.includes("edit") && names.includes("bash"));
          return { role: "assistant", text: "coding finding" };
        case 6: {
          assert.equal(model.selection, "p/light");
          const receipt = parseToolJson(rows.findLast(r => r.role === "tool" && r.name === "code_agent")!.text!);
          assert.equal(receipt.status, "completed");
          assert.equal(receipt.result, "coding finding");
          assert(receipt.phaseSession);
          return budget();
        }
        default: return finish();
      }
    };
    const sessionId = await manual("inspect then verify");
    const rows = await store.messages(sessionId);
    const phases = phaseIndex(rows);
    assert.deepEqual(phases.map(p => [p.name, p.status]), [["browser_agent", "returned"], ["code_agent", "returned"]]);
    for (const p of phases) {
      assert.equal(p.messageSeqs.length, 2, "isolated phase keeps only delegation + structured receipt in coordinator transcript");
      assert(p.phaseSession);
      const childRows = await store.messages(p.phaseSession);
      assert(childRows.some(r => r.role === "assistant" && r.text?.endsWith("finding")));
    }
    assert.equal(phase, 7);
  } finally { await engine.close(); await store.close(); }
});

test("browser_agent fail-fast reports blocked status and error evidence when site is unreachable", async () => {
  const { store, engine, manual } = await fixture();
  (engine as any).chromeFor = async () => ({
    execute: async () => ({
      tabTag: "C1-err",
      tabs: [{ tag: "C1-err", url: "https://cursor.com/pricing", title: "cursor.com", active: true }],
      pages: [{ headings: [{ level: "H1", text: "This site can’t be reached" }], stamp: '["chrome-error://chromewebdata/"]' }],
    }),
  });
  let step = 0;
  try {
    engine.providers.chat = async (model, _sys, rows) => {
      step++;
      if (step === 1) return call("b", "browser_agent", { task: "打开 cursor.com/pricing" });
      if (step === 2) return call("n", "browser_tabs", { action: "open", url: "https://cursor.com/pricing" });
      if (step === 3) return { role: "assistant", text: "[BLOCKED] Chrome 代理故障无法打开 cursor.com/pricing" };
      if (step === 4) {
        assert.equal(model.selection, "p/light");
        const receipt = parseToolJson(rows.findLast(r => r.role === "tool" && r.name === "browser_agent")!.text!);
        assert.equal(receipt.status, "blocked");
        assert(receipt.evidence.errors.some((e: string) => /This site can/.test(e)));
        assert.match(receipt.next, /受阻交回/);
        return budget();
      }
      return finish();
    };
    const sessionId = await manual("核查官网定价");
    const [phase] = phaseIndex(await store.messages(sessionId));
    assert.equal(phase.status, "blocked");
  } finally { await engine.close(); await store.close(); }
});

test('a specialist cannot take over coordinator work when its return model disappears', async () => {
  const { store, engine, manual } = await fixture();
  try {
    let requests = 0;
    engine.providers.chat = async (model, _sys, rows) => {
      if (++requests === 1) return call('inspect', 'browser_agent', { task: 'inspect only' });
      if (requests === 2) {
        assert.equal(model.selection, 'p/vision');
        const cfg = await engine.config(); cfg.scenes!.lightweight = []; await store.put('config', cfg);
        return { role: 'assistant', text: 'saved browser finding' };
      }
      if (requests === 4) { assert.equal(model.selection, "p/light"); return finish(); }
      assert.equal(requests, 3);
      assert.equal(model.selection, 'p/vision');
      assert(rows.at(-1)?.text?.includes('[宿主收口自检]'));
      return { role: 'assistant', text: 'saved browser finding' };
    };
    await manual('inspect then coordinate');
    const sessionId = (await store.sessions()).find(s => !s.phaseRole)!.id;
    assert.equal(requests, 4);
    assert.equal((await store.session(sessionId)).scene, 'lightweight');
    assert((await store.messages(sessionId)).some(r => r.agentPhase?.name === 'browser_agent' && r.text?.includes('saved browser finding')));
  } finally { await engine.close(); await store.close(); }
});

test("legacy caller frames stay inert and undeclared switches cannot change models", async () => {
  const { store, engine, employee, add, segment } = await fixture();
  let requests = 0;
  engine.providers.chat = async (model, _system, messages, definitions, _signal, _emit, _id, _key, _defer, _scope, role) => {
    if (role === "delivery-review") return { role:"assistant", text:fixtureReview(messages.at(-1)!.text!, {passed:true,basis:"answer",refs:[],missing:[]}) };
    if (requests++ === 0) {
      assert.equal(model.selection, "p/light");
      assert(!definitions.some(tool => tool.name === "switch_scene"));
      return call("return", "switch_scene", { scene: "lightweight", message: "编码已完成，转为普通查询与协调" });
    }
    assert.equal(model.selection, "p/light");
    const outcome = messages.findLast(message => message.role === "tool" && message.name === "switch_scene")!;
    assert(outcome.error);
    assert.equal(requests, 2, "the old automatic continuation must not run");
    return call("hold", "task_ask_user", {question:"继续核查哪项？"});
  };
  try {
    const added = await add("编码并检查既有作业");
    const legacy = await store.newSession({ cwd: process.cwd(), employeeId: employee.employeeId, taskId: added.id, ownerId: "owner", scene: "coding", model: "p/code", sceneStack: [{ scene: "lightweight", model: "p/light", resume: "只查询原作业job-retained并协调反馈" }] });
    await employee.update(state => { employee.task(state, added.id).workSession = legacy.id; });
    const job = await segment(employee.task(await employee.state(), added.id));
    assert.equal(job.status, "waiting", job.result);
    assert.equal((await store.session(job.workSession)).scene, "lightweight");
    assert.equal((await store.session(legacy.id)).scene, "coding");
    assert.equal(job.legacyWorkSession, legacy.id);
    assert.equal((await store.sessions()).length, 2);
    assert.equal(requests, 2);
  } finally { await engine.close(); await store.close(); }
});

test("lightweight stays unavailable when its scene models are empty (no default-model fallback)", async () => {
  const { store, engine, employee, add, segment } = await fixture(true, ["p/code"]);
  const config = await engine.config(); config.scenes!.lightweight = []; await store.put("config", config);
  try {
    const job = await add("只读代码分析后查询状态");
    const session = await store.newSession({ employeeId: employee.employeeId, taskId: job.id, model: "p/code", scene: "coding", readOnly: true });
    await employee.update(state => { state.tasks[0].workSession = session.id; });
    let requests = 0;
    engine.providers.chat = async (model, _system, _messages, definitions) => {
      assert.equal(model.selection, "p/code");
      const sceneTool = definitions.find(tool => tool.name === "switch_scene");
      assert(!sceneTool?.parameters.properties.scene.enum.includes("lightweight"), "empty lightweight scene must not be offered");
      requests++;
      return { role: "assistant", text: "轻量场景未配置，保持只读编码模型。" };
    };
    const result = await segment(job);
    assert.equal((await store.session(session.id)).scene, "coding");
    assert.equal((await store.session(session.id)).model, "p/code");
    assert.equal(requests, 0);
    assert.notEqual(result.status, "done");
  } finally { await engine.close(); await store.close(); }
});

test("employee execution refuses to start when the target scene has no model", async () => {
  const { store, engine, employee } = await fixture();
  const config = await engine.config(); config.scenes!.computer = []; await store.put("config", config);
  try {
    let threw = false;
    try {
      // requireSceneModel is used when creating the computer execution session
      const { requireSceneModel } = await import("../server/core/config");
      requireSceneModel(config, "computer");
    } catch (e: any) {
      threw = /未配置模型/.test(e.message);
      assert.match(e.message, /未配置模型/);
    }
    assert(threw);
    assert.equal(config.scenes!.lightweight?.[0], "p/light");
  } finally { await engine.close(); await store.close(); }
});


test("mid-phase user steer interrupts an active browser_agent cleanly and hands control back to coordinator", async () => {
  const { store, engine, manual } = await fixture();
  let releaseSpecialist!: () => void;
  const specialistEntered = new Promise<void>((resolve) => { releaseSpecialist = resolve; });
  let phase = 0;
  engine.providers.chat = async (model, _system, messages, _definitions, signal) => {
    if (phase++ === 0) {
      assert.equal(model.selection, "p/light");
      return call("phase-browser", "browser_agent", { task: "慢速巡检页面" });
    }
    if (model.selection === "p/vision") {
      releaseSpecialist();
      await new Promise<void>((_res, rej) => {
        if (signal.aborted) rej(signal.reason || new Error("aborted"));
        else signal.addEventListener("abort", () => rej(signal.reason || new Error("aborted")), { once: true });
      });
      return { role: "assistant", text: "unreachable" };
    }
    if (phase === 3) {
      const receipt = parseToolJson(messages.findLast(m => m.role === "tool" && m.name === "browser_agent")!.text!);
      assert.equal(receipt.status, "interrupted_by_steer");
      assert(messages.some(m => m.role === "user" && m.text?.includes("改查另一个页面")));
      return budget();
    }
    return finish();
  };
  try {
    const running = manual("页面巡检");
    await specialistEntered;
    const workSession = (await store.sessions()).find(s => !s.phaseRole)!.id;
    engine.steer(workSession, { role: "user", text: "不用查这个了，改查另一个页面" });
    await running;
  } finally { await engine.close(); await store.close(); }
});

test("ordinary manual sessions and isolated computer task sessions cannot use the employee-only lightweight transition", async () => {
  const { store, engine, employee, add } = await fixture(true, ["p/code"]);
  try {
    for (const computer of [false, true]) {
      const task = computer ? await add("browser-only work") : undefined;
      const session = await store.newSession({ scene: computer ? "computer" : "coding", model: computer ? "p/vision" : "p/code", ...(task ? { taskId: task.id, employeeId: employee.employeeId, relayComputer: true } : {}) });
      let requests = 0;
      engine.providers.chat = async (model, _system, messages, definitions) => {
        assert.equal(model.selection, computer ? "p/vision" : "p/code");
        assert(!definitions.find(tool => tool.name === "switch_scene")?.parameters.properties.scene.enum.includes("lightweight"));
        if (requests++ === 0) return call("invalid-return", "switch_scene", { scene: "lightweight", message: "try disallowed transition" });
        assert(messages.findLast(message => message.role === "tool")!.error);
        return { role: "assistant", text: "transition rejected without side effects" };
      };
      await engine.run(session.id, { role: "user", text: "stay within this session's permissions" });
      assert.equal((await store.session(session.id)).scene, computer ? "computer" : "coding");
    }
  } finally { await engine.close(); await store.close(); }
});

test("employee communication reselects the configured lightweight model instead of keeping a stale coding selection", async () => {
  const { store, engine, employee } = await fixture(true, ["p/code"]);
  try {
    const chat = await employee.chat("owner");
    chat.model = "p/code"; chat.scene = "coding"; await store.saveSession(chat);
    engine.providers.chat = async (model, system, _messages, definitions) => {
      assert.equal(model.selection, "p/light");
      assert(!definitions.some(tool => tool.name === "switch_scene"));
      assert(!system.includes("日志分析优先profile=coding"));
      return { role: "assistant", text: "这是普通问答。" };
    };
    await engine.run(chat.id, { role: "user", text: "目前有哪些待处理事项？" });
    assert.equal((await store.session(chat.id)).model, "p/light");
    assert.equal((await store.session(chat.id)).scene, "lightweight");
    const ordinary = await store.newSession({ model: "p/code", scene: "coding" });
    engine.providers.chat = async model => { assert.equal(model.selection, "p/code"); return { role: "assistant", text: "用户手动选择保持不变。" }; };
    await engine.run(ordinary.id, { role: "user", text: "ordinary manual session" });
  } finally { await engine.close(); await store.close(); }
});

test("lightweight candidate failures stay within the lightweight list instead of borrowing a coding model", async () => {
  const { store, engine, add, segment } = await fixture();
  const config = await engine.config(); config.scenes!.lightweight = ["p/failed", "p/light"]; await store.put("config", config);
  const selected: string[] = []; let requests = 0;
  engine.providers.chat = async (model, _s, _rows, _d, _sig, _emit, _sid, _cache, _defer, _scope, scene) => {
    if (scene === "delivery-review") return { role:"assistant", text:fixtureReview(_rows.at(-1)!.text!, {passed:true,basis:"answer",refs:[],missing:[]}) };
    selected.push(model.selection);
    if (model.selection === "p/failed") throw new ProviderError("invalid lightweight candidate", 400);
    assert.equal(model.selection, "p/light");
    return requests++ === 0 ? verified() : completed();
  };
  try {
    const job = await segment(await add("只读取现有配置并总结"));
    assert.equal(job.status, "done");
    assert.deepEqual(selected, ["p/failed", "p/light", "p/light"]);
    assert.equal((await store.session(job.workSession)).scene, "lightweight");
  } finally { await engine.close(); await store.close(); }
});

const chromeNames = (definitions: { name: string }[]) => definitions.filter(tool => tool.name.startsWith("browser_") && tool.name !== "browser_agent").map(tool => tool.name);

test("a scene covered by the current preferred model stays reachable: code_agent is offered and executes an isolated coding phase", async () => {
  const { store, engine, manual } = await fixture();
  const config = await engine.config(); config.scenes!.scheduler_main = ["p/light", "p/code"]; await store.put("config", config);
  let phase = 0;
  engine.providers.chat = async (model, _system, messages, definitions) => {
    assert.equal(model.selection, "p/light");
    const names = definitions.map(tool => tool.name);
    if (phase++ === 0) {
      assert(names.includes("code_agent"), "preferred identical model must not hide code_agent");
      assert(!names.includes("switch_scene"), "lightweight coordinator hides legacy switch_scene");
      return call("code", "code_agent", { task: "需要改文件" });
    }
    if (phase === 2) {
      assert(names.includes("write") && names.includes("edit") && names.includes("bash"), "isolated code_agent receives coding tools");
      assert(!names.includes("task_complete") && !names.includes("switch_scene"));
      return { role: "assistant", text: "文件修改已完成。" };
    }
    if (phase === 3) {
      const outcome = messages.findLast(message => message.role === "tool" && message.name === "code_agent")!;
      assert(!outcome.error, outcome.text);
      const receipt = parseToolJson(outcome.text!);
      assert.equal(receipt.status, "completed");
      assert(receipt.phaseSession);
      return budget();
    }
    return finish();
  };
  try {
    const sessionId = await manual("按已覆盖场景完成工作");
    assert.equal((await store.session(sessionId)).scene, "lightweight");
    assert.equal((await store.session(sessionId)).model, "p/light");
    assert.equal((await store.sessions()).filter(s => s.phaseRole === "code_agent").length, 1);
  } finally { await engine.close(); await store.close(); }
});

test("attached log scenario: lightweight task whose model is shared with computer delegates to isolated browser_agent with chrome tools and no bash", async () => {
  const { store, engine, manual } = await fixture();
  // One image-capable model serves lightweight and computer, as in the reported deployment.
  const config = await engine.config(); config.scenes!.lightweight = ["p/vision"]; config.scenes!.computer = ["p/vision"]; await store.put("config", config);
  let driver = 0;
  (engine as any).chromeFor = async () => {
    driver++;
    return { execute: async () => ({ connected: true, tabs: [{ tag: "T1", url: "https://www.baidu.com/", title: "百度一下", active: true }] }) };
  };
  const selected: string[] = []; let phase = 0, work = "";
  engine.providers.chat = async (model, system, messages, definitions) => {
    selected.push(model.selection);
    assert.equal(model.selection, "p/vision");
    const names = definitions.map(tool => tool.name);
    assert(!names.includes("task_relay_computer"), "relay is never exposed");
    if (phase++ === 0) {
      assert.deepEqual(chromeNames(definitions), []);
      assert(JSON.stringify(messages).includes("[Chrome 场景]") && !JSON.stringify(messages).includes("[Chrome 规则]") && !system.includes("[Chrome 规则]") && !system.includes("[Chrome 场景]"), "only the short gate rule outside browser_agent, in the dynamic segment");
      assert(names.includes("browser_agent"), "shared model must not hide browser_agent");
      assert(!names.includes("switch_scene"));
      assert(!names.includes("task_progress") && !names.includes("task_complete"));
      return { role: "assistant", calls: [
        { id: "early-nav", name: "browser_tabs", arguments: { action: "open", url: "https://www.baidu.com/" } },
        { id: "early-status", name: "browser_debug", arguments: { kind: "downloads" } },
      ] };
    }
    if (phase === 2) {
      for (const id of ["early-nav", "early-status"]) {
        const rejected = messages.find(message => message.role === "tool" && message.callId === id)!;
        assert(rejected.error && /当前会话未授权工具：browser_/.test(rejected.text!), "out-of-scene batch call is rejected with guidance");
      }
      assert.equal(driver, 0, "rejected calls never reach the browser driver");
      work = (await store.sessions()).find(s => !s.phaseRole)!.id;
      return call("browser", "browser_agent", { task: "在服务端浏览器打开百度并核实" });
    }
    if (phase === 3) {
      // Inside isolated browser_agent child session
      assert.deepEqual(chromeNames(definitions), CHROME_TOOL_DEFINITIONS.map(tool => tool.name));
      assert(system.includes("[Chrome 规则]") && !JSON.stringify(messages).includes("[Chrome 场景]"), "specialist Chrome rules live in its stable system prefix");
      assert(!names.includes("bash") && !names.includes("write") && !names.includes("edit") && !names.includes("task_complete") && !names.includes("task_progress") && !names.includes("switch_scene"), "browser_agent has strict tool isolation");
      assert(!system.includes("[电脑场景未配置]"));
      return call("status", "browser_debug", { kind: "downloads" });
    }
    if (phase === 4) {
      const status = messages.findLast(message => message.role === "tool" && message.callId === "status")!;
      assert(!status.error, status.text);
      assert.equal(driver, 1, "browser_agent reaches the browser driver");
      return { role: "assistant", text: "百度首页已打开并核实。" };
    }
    if (phase === 5) {
      // Back in coordinator
      const outcome = messages.findLast(message => message.role === "tool" && message.name === "browser_agent")!;
      assert(!outcome.error, outcome.text);
      const receipt = parseToolJson(outcome.text!);
      assert.equal(receipt.status, "completed");
      assert(receipt.evidence && Array.isArray(receipt.evidence.visitedUrls));
      assert(messages.some(message => message.role === "user" && message.text?.includes("在服务端浏览器打开百度首页")), "task text stays in coordinator history");
      assert(!messages.some(message => message.role === "tool" && message.callId === "status"), "browser tool noise stays isolated inside child phase session");
      return budget();
    }
    return finish();
  };
  try {
    const sessionId = await manual("在服务端浏览器打开百度首页");
    assert.equal(sessionId, work, "task keeps its original work session");
    const sessions = await store.sessions();
    assert.equal(sessions.filter(s => !s.phaseRole).length, 1, "one coordinator session");
    assert.equal(sessions.filter(s => s.phaseRole === "browser_agent").length, 1, "one isolated browser_agent session");
    const session = await store.session(sessionId);
    assert.equal(session.scene, "lightweight");
    assert.equal(session.model, "p/vision");
    assert.equal(session.sceneStack, undefined);
    assert.equal(session.taskId, undefined);
    assert.equal(session.relayComputer, undefined);
    assert.deepEqual(selected, ["p/vision", "p/vision", "p/vision", "p/vision", "p/vision", "p/vision"]);
  } finally { await engine.close(); await store.close(); }
});

test("lightweight and computer on different models: browser_agent uses vision model in isolated session without polluting coordinator", async () => {
  const { store, engine, manual } = await fixture();
  let phase = 0;
  engine.providers.chat = async (model, _system, messages, definitions) => {
    if (phase++ === 0) {
      assert.equal(model.selection, "p/light");
      assert.deepEqual(chromeNames(definitions), []);
      assert(definitions.some(tool => tool.name === "browser_agent"));
      return call("browser", "browser_agent", { task: "打开网页核实" });
    }
    if (phase === 2) {
      assert.equal(model.selection, "p/vision");
      assert(chromeNames(definitions).includes("browser_tabs"));
      assert(!definitions.some(tool => tool.name === "bash" || tool.name === "task_complete"));
      return { role: "assistant", text: "网页核实通过。" };
    }
    if (phase === 3) {
      assert.equal(model.selection, "p/vision");
      assert(messages.at(-1)?.text?.includes("[宿主收口自检]"));
      return { role: "assistant", text: "网页核实通过（已确认边界）。" };
    }
    assert.equal(model.selection, "p/light");
    assert(!definitions.some(tool => tool.name === "task_complete"));
    const receipt = parseToolJson(messages.findLast(m => m.role === "tool" && m.name === "browser_agent")!.text!);
    assert.equal(receipt.status, "completed");
    return phase === 4 ? budget() : finish();
  };
  try {
    const sessionId = await manual("打开网页核实");
    assert.equal((await store.sessions()).filter(s => !s.phaseRole).length, 1);
    assert.equal((await store.sessions()).filter(s => s.phaseRole === "browser_agent").length, 1);
    assert.equal((await store.session(sessionId)).scene, "lightweight");
    assert.equal((await store.session(sessionId)).model, "p/light");
  } finally { await engine.close(); await store.close(); }
});

test("computer scene without a model: not offered, accurate setup diagnosis instead of an extension-reconnect request, direct call fails clearly", async () => {
  const { store, engine, manual } = await fixture();
  const config = await engine.config(); config.scenes!.computer = []; await store.put("config", config);
  let phase = 0;
  engine.providers.chat = async (model, _system, messages, definitions) => {
    assert.equal(model.selection, "p/light");
    assert(!definitions.some(tool => tool.name === "browser_agent"));
    assert(!definitions.some(tool => tool.name === "switch_scene"));
    assert.deepEqual(chromeNames(definitions), []);
    assert.match(JSON.stringify(messages), /\[电脑场景未配置\].*computer 场景未配置模型.*不是浏览器扩展连接问题/s, "unconfigured-computer diagnosis is in the dynamic segment");
    if (phase++ === 0) return call("browser", "browser_agent", { task: "强行调用" });
    const outcome = messages.findLast(message => message.role === "tool" && message.name === "browser_agent")!;
    assert(outcome.error);
    assert.match(outcome.text!, /场景「computer」未配置模型/);
    assert.doesNotMatch(outcome.text!, /请重连|重新连接扩展/);
    return phase === 2 ? budget() : finish();
  };
  try {
    const sessionId = await manual("打开网页核实");
    assert.equal((await store.session(sessionId)).scene, "lightweight", "failed call changes nothing");
    assert.equal((await store.sessions()).length, 1);
  } finally { await engine.close(); await store.close(); }
});

test("one model for every scene: lightweight coordinator delegates code_agent then browser_agent with matching isolated tool sets", async () => {
  const { store, engine, manual } = await fixture();
  const config = await engine.config(); config.scenes = { lightweight: ["p/vision"], coding: ["p/vision"], computer: ["p/vision"], planner: ["p/vision"], verifier: ["p/vision"] }; await store.put("config", config);
  let phase = 0;
  engine.providers.chat = async (model, _system, messages, definitions) => {
    assert.equal(model.selection, "p/vision");
    const names = definitions.map(tool => tool.name);
    if (phase++ === 0) {
      assert(names.includes("code_agent") && names.includes("browser_agent"));
      assert(!names.includes("switch_scene") && chromeNames(definitions).length === 0);
      return call("code", "code_agent", { task: "改代码" });
    }
    if (phase === 2) {
      assert(names.includes("write") && names.includes("bash") && chromeNames(definitions).length === 0 && !names.includes("task_complete"));
      return { role: "assistant", text: "代码修改完成。" };
    }
    if (phase === 3) {
      assert(names.includes("browser_agent") && chromeNames(definitions).length === 0);
      return call("browser", "browser_agent", { task: "浏览器验证" });
    }
    if (phase === 4) {
      assert(!names.includes("write") && !names.includes("bash") && chromeNames(definitions).length > 0 && !names.includes("task_complete"));
      return { role: "assistant", text: "浏览器验收通过。" };
    }
    if (phase === 5) return { role: "assistant", text: "浏览器验收通过（已确认边界）。" };
    if (phase === 6) return budget();
    return finish();
  };
  try {
    const sessionId = await manual("改代码并在浏览器验证");
    const sessions = await store.sessions();
    assert.equal(sessions.filter(s => !s.phaseRole).length, 1);
    assert.equal(sessions.filter(s => s.phaseRole === "code_agent").length, 1);
    assert.equal(sessions.filter(s => s.phaseRole === "browser_agent").length, 1);
    assert.equal((await store.session(sessionId)).scene, "lightweight", "coordinator stays lightweight throughout");
  } finally { await engine.close(); await store.close(); }
});

test("Fork-Join phase barrier: mixed coordinator + concurrent code_agent/browser_agent run together while standalone tools still cannot mix with phases", async () => {
  const { store, engine, manual } = await fixture(true, ["p/code"]);
  const config = await engine.config();
  config.scheduler = { globalSlots: 4, perEmployeeSlots: 4 };
  await store.put("config", config);
  let activeSpecialists = 0, peakSpecialists = 0;
  let releaseBoth!: () => void;
  let arrived = 0;
  const barrier = new Promise<void>((resolve) => { releaseBoth = resolve; });
  (engine as any).chromeFor = async () => ({
    execute: async () => ({ tabs: [{ tag: "T1", url: "https://example.test/pricing", title: "Pricing", active: true }] }),
  });
  let coordTurn = 0;
  engine.providers.chat = async (model, _system, messages) => {
    if (model.selection === "p/light") {
      coordTurn++;
      if (coordTurn === 1) {
        return { role: "assistant", calls: [
          { id: "par-code", name: "code_agent", arguments: { task: "检查服务端配置" } },
          { id: "par-browser", name: "browser_agent", arguments: { task: "抓取定价页面" } },
          { id: "mix-budget", name: "context_budget", arguments: {} },
        ] };
      }
      if (coordTurn === 2) {
        // Coordinator only resumes after ALL coordinator tools and BOTH specialists finished, in original call order
        const codeReceipt = parseToolJson(messages.findLast(m => m.role === "tool" && m.callId === "par-code")!.text!);
        const browserReceipt = parseToolJson(messages.findLast(m => m.role === "tool" && m.callId === "par-browser")!.text!);
        const budgetReceipt = messages.findLast(m => m.role === "tool" && m.callId === "mix-budget")!;
        assert(!budgetReceipt.error);
        assert.equal(codeReceipt.status, "completed");
        assert.equal(browserReceipt.status, "completed");
        assert.match(codeReceipt.result, /服务端配置已核对/);
        assert.match(browserReceipt.result, /定价页面已核对/);
        return finish();
      }
      throw Error("unexpected extra coordinator turn " + coordTurn);
    }
    if (model.selection === "p/vision" && messages.some(m => m.role === "tool" && m.name === "browser_tabs")) {
      return { role: "assistant", text: "定价页面已核对。" };
    }
    activeSpecialists++;
    peakSpecialists = Math.max(peakSpecialists, activeSpecialists);
    if (++arrived === 2) releaseBoth();
    await barrier;
    activeSpecialists--;
    if (model.selection === "p/vision") {
      return { role: "assistant", calls: [{ id: "fj-tabs", name: "browser_tabs", arguments: { action: "list" } }] };
    }
    return { role: "assistant", text: "服务端配置已核对。" };
  };
  try {
    const sessionId = await manual("并发检查代码与网页");
    assert.equal(peakSpecialists, 2, "code_agent and browser_agent must execute concurrently");
    assert.equal(coordTurn, 2, "all phase tools finish before the next model turn");
    const sessions = await store.sessions();
    assert.equal(sessions.filter(s => s.phaseRole === "code_agent").length, 1);
    assert.equal(sessions.filter(s => s.phaseRole === "browser_agent").length, 1);
    const phases = phaseIndex(await store.messages(sessionId));
    assert.deepEqual(
      phases.map(p => [p.name, p.status]),
      [["code_agent", "returned"], ["browser_agent", "returned"]],
      "mixed-batch phases both index cleanly in UI timeline",
    );
  } finally { await engine.close(); await store.close(); }
});

test("browser_agent host circuit breaker halts after 2 consecutive ERR_SOCKS errors and forces a clean wrap-up turn", async () => {
  const { store, engine, manual } = await fixture();
  let navCalls = 0;
  (engine as any).chromeFor = async () => ({
    execute: async () => {
      navCalls++;
      return {
        tabTag: "C3-net",
        tabs: [{ tag: "C3-net", url: "chrome-error://chromewebdata/", title: "docs.cursor.com", active: true }],
        pages: [{ url: "chrome-error://chromewebdata/", headings: [{ level: "H1", text: "This site can’t be reached" }], visibleText: "ERR_SOCKS_CONNECTION_FAILED" }],
      };
    },
  });
  let coordTurn = 0, browserTurn = 0;
  engine.providers.chat = async (model, _system, messages, definitions) => {
    if (model.selection === "p/light") {
      coordTurn++;
      if (coordTurn === 1) return call("b-net", "browser_agent", { task: "依次打开 6 个 docs 链接" });
      if (coordTurn === 2) {
        const receipt = parseToolJson(messages.findLast(m => m.role === "tool" && m.callId === "b-net")!.text!);
        assert.equal(receipt.status, "blocked");
        assert.equal(receipt.circuitBroken, true);
        assert.match(receipt.result, /\[BLOCKED\]/);
        return budget();
      }
      return finish();
    }
    browserTurn++;
    if (browserTurn <= 2) {
      assert(definitions.some(d => d.name === "browser_tabs"));
      return { role: "assistant", text: "尝试打开第 " + browserTurn + " 个链接", calls: [{ id: "nav-" + browserTurn, name: "browser_tabs", arguments: { action: "open", url: `https://docs.cursor.com/p${browserTurn}` } }] };
    }
    assert(definitions.some(d => d.name === "browser_tabs"), "wrap-up retains its cached schema; no further tool call may execute");
    assert(JSON.stringify(messages).includes("[宿主熔断]"));
    return { role: "assistant", text: "[BLOCKED] docs.cursor.com 连续 2 次 ERR_SOCKS_CONNECTION_FAILED，已停止重试。" };
  };
  try {
    await manual("打开 docs 核实");
    assert.equal(navCalls, 2, "circuit breaker must stop after 2 consecutive network errors instead of trying 6 URLs");
    assert.equal(browserTurn, 3);
  } finally { await engine.close(); await store.close(); }
});

test("queued same-batch browser_agent short-circuits after an earlier phase trips the host circuit breaker", async () => {
  const { store, engine, manual } = await fixture();
  engine.maxBrowserConcurrentOverride = 3;
  const cfg = await store.get<any>("config", {});
  await store.put("config", { ...cfg, scheduler: { globalSlots: 1, perEmployeeSlots: 1 } });
  let navCalls = 0;
  (engine as any).chromeFor = async () => ({
    execute: async () => {
      navCalls++;
      return {
        tabTag: "C9-net",
        tabs: [{ tag: "C9-net", url: "chrome-error://chromewebdata/", title: "docs.cursor.com", active: true }],
        pages: [{ url: "chrome-error://chromewebdata/", headings: [{ level: "H1", text: "This site can’t be reached" }], visibleText: "ERR_CONNECTION_TIMED_OUT" }],
      };
    },
  });
  let coordTurn = 0;
  const turns = new Map<string, number>();
  let releaseSecond!: () => void;
  const secondHold = new Promise<void>((r) => { releaseSecond = r; });
  engine.providers.chat = async (model, _system, messages, definitions, _sig, _emit, sessionId) => {
    if (model.selection === "p/light") {
      coordTurn++;
      if (coordTurn === 1) {
        return { role: "assistant", calls: [
          { id: "b-1", name: "browser_agent", arguments: { task: "打开站点 A" } },
          { id: "b-2", name: "browser_agent", arguments: { task: "打开站点 B" } },
          { id: "b-3", name: "browser_agent", arguments: { task: "打开站点 C" } },
        ] };
      }
      if (coordTurn === 2) {
        const r1 = parseToolJson(messages.findLast(m => m.role === "tool" && m.callId === "b-1")!.text!);
        const r3 = parseToolJson(messages.findLast(m => m.role === "tool" && m.callId === "b-3")!.text!);
        assert.equal(r1.status, "blocked");
        assert.equal(r1.circuitBroken, true);
        assert.equal(r3.status, "blocked");
        assert.equal(r3.circuitBroken, true);
        assert.equal(r3.executor, "host/circuit_breaker");
        assert.match(r3.result, /短路跳过/);
        return budget();
      }
      return finish();
    }
    const text = String(messages.find((m) => m.role === "user")?.text || "");
    const t = (turns.get(sessionId!) || 0) + 1;
    turns.set(sessionId!, t);
    if (text.includes("站点 B")) {
      await secondHold;
      return { role: "assistant", text: "站点 B 已完成。" };
    }
    if (t <= 2) {
      return { role: "assistant", calls: [{ id: "nav-" + t, name: "browser_tabs", arguments: { action: "open", url: `https://docs.cursor.com/x${t}` } }] };
    }
    assert(definitions.some(d => d.name === "browser_tabs"));
    setTimeout(releaseSecond, 20);
    return { role: "assistant", text: "[BLOCKED] 网络连接连续失败，已停止。" };
  };
  try {
    await manual("核实多个页面");
    assert.equal(navCalls, 2, "queued third browser_agent must short-circuit with zero extra Chrome calls");
    assert.equal((await store.sessions()).filter(s => s.phaseRole === "browser_agent").length, 2, "queued third browser_agent must not launch a child LLM session");
  } finally { releaseSecond(); await engine.close(); await store.close(); }
});

test("concurrent browser_agent phases run in parallel with runtime per-session tab ownership and clean release", async () => {
  const { store, engine, manual } = await fixture();
  engine.maxBrowserConcurrentOverride = 3;
  let serial = 0;
  const fakeTabs: any[] = [{ tag: "C0-existing", url: "about:blank", title: "blank", active: true, controllable: true }];
  const bridge = new ChromeBridge();
  (bridge as any).request = async (op: string, args: any) => {
    if (op === "tabs") return { tabs: fakeTabs.map((t) => ({ ...t })) };
    if (op === "open" || op === "new_tab") {
      const tab = { tag: "C" + ++serial, url: args.url, title: args.url, active: true, controllable: true };
      for (const t of fakeTabs) t.active = false;
      fakeTabs.push(tab);
      return { tabTag: tab.tag, tabs: fakeTabs.map((t) => ({ ...t })) };
    }
    if (op === "goto") {
      const tab = fakeTabs.find((t) => t.tag === args.tabTag)!;
      tab.url = args.url;
      tab.title = args.url;
      return { tabTag: tab.tag, tabs: fakeTabs.map((t) => ({ ...t })) };
    }
    throw Error("unexpected bridge op " + op);
  };
  const chrome = new Chrome(store, bridge, "");
  (chrome as any).settleNavigation = async () => fakeTabs.map((t) => ({ ...t }));
  (chrome as any).feedback = async (_owner: string, tag: string) => {
    const tab = fakeTabs.find((t) => t.tag === tag)!;
    return { tabTag: tag, pages: [{ url: tab.url, title: tab.title, visibleText: "content of " + tab.url }], images: [] };
  };
  (engine as any).chromeFor = async () => chrome;

  let coordTurn = 0, activeBrowsers = 0, peakBrowsers = 0;
  let releaseBoth!: () => void, zaiOpened!: () => void, bigmodelCheckedConflict!: () => void;
  const bothEntered = new Promise<void>((r) => { releaseBoth = r; });
  const waitZaiOpen = new Promise<void>((r) => { zaiOpened = r; });
  const waitBigmodelConflict = new Promise<void>((r) => { bigmodelCheckedConflict = r; });
  let enteredCount = 0;
  let zaiTabTag = "";
  const phaseTurns = new Map<string, number>();

  engine.providers.chat = async (model, _system, messages, _definitions, _sig, _emit, sessionId) => {
    if (model.selection === "p/light") {
      coordTurn++;
      if (coordTurn === 1) {
        return { role: "assistant", calls: [
          { id: "b-zai", name: "browser_agent", arguments: { task: "核实国际站 z.ai 定价" } },
          { id: "b-cn", name: "browser_agent", arguments: { task: "核实国内站 bigmodel.cn 定价" } },
        ] };
      }
      if (coordTurn === 2) {
        const rZai = parseToolJson(messages.findLast(m => m.role === "tool" && m.callId === "b-zai")!.text!);
        const rCn = parseToolJson(messages.findLast(m => m.role === "tool" && m.callId === "b-cn")!.text!);
        assert.equal(rZai.status, "completed");
        assert.equal(rCn.status, "completed");
        // Strict per-phase evidence isolation: z.ai never leaks bigmodel.cn and vice versa!
        assert(rZai.evidence.visitedUrls.every((u: any) => u.url.includes("z.ai")), JSON.stringify(rZai.evidence.visitedUrls));
        assert(rCn.evidence.visitedUrls.every((u: any) => u.url.includes("bigmodel.cn")), JSON.stringify(rCn.evidence.visitedUrls));
        assert.equal(chrome.tabOwners.size, 0, "all runtime tab leases must be released once phases end");
        // Follow-up phase must be able to reuse zaiTabTag after lease release!
        return call("b-reuse", "browser_agent", { task: `复用 ${zaiTabTag} 复查` });
      }
      if (coordTurn === 3) {
        const rReuse = parseToolJson(messages.findLast(m => m.role === "tool" && m.callId === "b-reuse")!.text!);
        assert.equal(rReuse.status, "completed");
        assert(rReuse.evidence.visitedUrls.some((u: any) => u.url === "https://z.ai/docs"));
        assert.equal(chrome.tabOwners.size, 0);
        return budget();
      }
      return finish();
    }

    const promptText = String(messages.find((m) => m.role === "user")?.text || "");
    const turn = (phaseTurns.get(sessionId!) || 0) + 1;
    phaseTurns.set(sessionId!, turn);

    if (promptText.includes("复查")) {
      if (turn === 1) {
        return { role: "assistant", calls: [{ id: "reuse-goto", name: "browser_tabs", arguments: { action: "goto", url: "https://z.ai/docs", tab: zaiTabTag } }] };
      }
      return { role: "assistant", text: "复查完成。" };
    }

    // Both concurrent phases must receive the runtime tab-isolation notice
    assert(JSON.stringify(messages).includes("[并发标签隔离]"), "concurrent browser_agent phases must get tab isolation notice");

    if (turn === 1) {
      activeBrowsers++;
      peakBrowsers = Math.max(peakBrowsers, activeBrowsers);
      if (++enteredCount === 2) releaseBoth();
      await bothEntered;
    }

    if (promptText.includes("z.ai")) {
      if (turn === 1) {
        return { role: "assistant", calls: [{ id: "open-zai", name: "browser_tabs", arguments: { action: "open", url: "https://z.ai/pricing" } }] };
      }
      if (turn === 2) {
        const opened = parseToolJson(messages.findLast((m) => m.role === "tool" && m.callId === "open-zai")!.text!);
        zaiTabTag = opened.tab || opened.tabTag;
        assert.equal(chrome.tabOwners.get(zaiTabTag), sessionId, "opened tab must be owned by z.ai phase");
        zaiOpened();
        // Stay alive until bigmodel.cn attempts to inspect/steal zaiTabTag
        await waitBigmodelConflict;
        activeBrowsers--;
        return { role: "assistant", text: "z.ai 定价核实完成。" };
      }
    }

    if (promptText.includes("bigmodel.cn")) {
      if (turn === 1) {
        await waitZaiOpen;
        // 1. browser_tabs(list) must hide z.ai's owned tab
        return { role: "assistant", calls: [{ id: "cn-tabs", name: "browser_tabs", arguments: { action: "list" } }] };
      }
      if (turn === 2) {
        const listed = parseToolJson(messages.findLast((m) => m.role === "tool" && m.callId === "cn-tabs")!.text!);
        assert(!listed.tabs.some((t: any) => t.tag === zaiTabTag), "other concurrent phase's tab must be hidden from browser_tabs");
        // 2. Trying to directly hijack zaiTabTag must be rejected at runtime
        return { role: "assistant", calls: [{ id: "cn-hijack", name: "browser_tabs", arguments: { action: "goto", url: "https://bigmodel.cn/hijack", tab: zaiTabTag } }] };
      }
      if (turn === 3) {
        const rejected = messages.findLast((m) => m.role === "tool" && m.callId === "cn-hijack")!;
        assert(rejected.error && /正由另一个并行会话占用/.test(rejected.text!), "hijacking another phase's tab must be rejected: " + rejected.text);
        assert.equal(fakeTabs.find((t) => t.tag === zaiTabTag)!.url, "https://z.ai/pricing", "z.ai tab URL must remain untouched");
        bigmodelCheckedConflict();
        return { role: "assistant", calls: [{ id: "open-cn", name: "browser_tabs", arguments: { action: "open", url: "https://bigmodel.cn/pricing" } }] };
      }
      activeBrowsers--;
      return { role: "assistant", text: "bigmodel.cn 定价核实完成。" };
    }
    throw Error("unexpected phase prompt: " + promptText);
  };

  try {
    await manual("同时从零查 z.ai 与 bigmodel.cn 套餐");
    assert.equal(peakBrowsers, 2, "two browser_agent phases in the same batch must execute concurrently");
    assert.equal(chrome.tabOwners.size, 0);
  } finally {
    releaseBoth(); zaiOpened(); bigmodelCheckedConflict();
    await engine.close(); await store.close();
  }
});

test("complex browser_agent phase has no artificial turn limit and finishes multi-step collection with host-verified evidence", async () => {
  const { store, engine, manual } = await fixture();
  let viewCalls = 0;
  (engine as any).chromeFor = async () => ({
    execute: async () => {
      const idx = ++viewCalls;
      const url = idx === 1 ? "https://cursor.com/pricing" : `https://cursor.com/pricing/panel-${idx}`;
      return {
        tabTag: "C2-ok",
        url,
        tabs: [{ tag: "C2-ok", url, title: `Cursor · Pricing #${idx}`, active: true }],
        pages: [{ url, headings: [{ level: "H1", text: `Pricing #${idx}` }], visibleText: `Teams $30/$100/$200 panel=${idx}` }],
      };
    },
  });
  let coordTurn = 0, browserTurn = 0;
  engine.providers.chat = async (model, _system, messages, definitions) => {
    if (model.selection === "p/light") {
      coordTurn++;
      if (coordTurn === 1) return call("b-long", "browser_agent", { task: "完整采集多站点与多面板定价" });
      if (coordTurn === 2) {
        const receipt = parseToolJson(messages.findLast(m => m.role === "tool" && m.callId === "b-long")!.text!);
        assert.equal(receipt.status, "completed");
        assert.equal(receipt.truncatedByTurnLimit, undefined);
        assert.equal(receipt.evidence.visitedUrls[0].url, "https://cursor.com/pricing");
        assert.match(receipt.result, /全部面板采集完成/);
        assert.doesNotMatch(receipt.result, /我先查找标签/);
        return budget();
      }
      return finish();
    }
    browserTurn++;
    const payload = JSON.stringify(messages);
    assert(!payload.includes("[阶段即将到达轮次上限]") && !payload.includes("[阶段强制收尾]"), "no artificial turn-limit warning or cutoff");
    assert(definitions.some(d => d.name === "browser_view"), "tools remain available past 18 turns");
    if (browserTurn <= 22) {
      return {
        role: "assistant",
        text: browserTurn === 1 ? "我先查找标签。" : "",
        calls: [{ id: "t-" + browserTurn, name: "browser_view", arguments: { tab: "C2-ok", screenshot: false } }],
      };
    }
    return { role: "assistant", text: "全部面板采集完成：Teams $30 / $100 / $200。" };
  };
  try {
    await manual("完整采集多站点定价");
    assert.equal(browserTurn, 23, "browser_agent finishes all 22 tool turns plus concluding summary without forced truncation");
  } finally { await engine.close(); await store.close(); }
});

test("browser_agent loop guard trips after repeated stale navigation without short-circuiting unrelated sibling phases", async () => {
  const { store, engine, manual } = await fixture();
  let siblingExecuted = false;
  (engine as any).chromeFor = async () => ({
    execute: async (_owner: string, _cwd: string, args: any) => ({
      tabTag: args.tab || "C4-loop",
      tabs: [{ tag: args.tab || "C4-loop", url: args.url || "https://example.test/1", title: "img", active: true }],
      url: args.url || "https://example.test/1",
    }),
  });
  let coordTurn = 0;
  const phaseTurns = new Map<string, number>();
  const urls = ["https://example.test/img1.png", "https://example.test/img2.png", "https://example.test/img3.png"];

  engine.providers.chat = async (model, _system, messages, definitions, _sig, _emit, sessionId) => {
    if (model.selection === "p/light") {
      coordTurn++;
      if (coordTurn === 1) {
        return {
          role: "assistant",
          calls: [
            { id: "b-loop", name: "browser_agent", arguments: { task: "打开三张图片链接" } },
            { id: "b-sibling", name: "browser_agent", arguments: { task: "检查另一个正常站点" } },
          ],
        };
      }
      if (coordTurn === 2) {
        const loopReceipt = parseToolJson(messages.findLast(m => m.role === "tool" && m.callId === "b-loop")!.text!);
        const sibReceipt = parseToolJson(messages.findLast(m => m.role === "tool" && m.callId === "b-sibling")!.text!);
        assert.equal(loopReceipt.status, "blocked");
        assert.equal(loopReceipt.circuitBroken, true);
        assert.match(loopReceipt.result, /\[BLOCKED\]/);
        assert.equal(sibReceipt.status, "completed", "single-phase loop circuit break must not short-circuit sibling browser_agent");
        assert.equal(sibReceipt.circuitBroken, undefined);
        return budget();
      }
      return finish();
    }

    const promptText = String(messages.find(m => m.role === "user")?.text || "");
    const t = (phaseTurns.get(sessionId!) || 0) + 1;
    phaseTurns.set(sessionId!, t);

    if (promptText.includes("正常站点")) {
      if (t === 1) {
        return { role: "assistant", calls: [{ id: "sib-open", name: "browser_tabs", arguments: { action: "open", url: "https://example.test/ok" } }] };
      }
      siblingExecuted = true;
      return { role: "assistant", text: "正常站点已核实。" };
    }

    if (t <= 10) {
      const url = urls[(t - 1) % urls.length];
      return { role: "assistant", calls: [{ id: "loop-" + t, name: "browser_tabs", arguments: { action: t === 1 ? "open" : "goto", url, tab: t === 1 ? "" : "C4-loop" } }] };
    }
    assert(definitions.some(d => d.name === "browser_tabs"));
    assert(JSON.stringify(messages).includes("[宿主熔断]"));
    return { role: "assistant", text: "[BLOCKED] 重复导航未取得新进展，建议主控改用 bash 下载原图后 read。" };
  };
  try {
    await manual("核实图片与站点");
    assert.equal(siblingExecuted, true);
    const loopTurns = [...phaseTurns.values()].find(v => v > 2);
    assert.equal(loopTurns, 11, "loop guard must trip on the 10th nav turn (4th visit to img1) and force wrap-up on turn 11");
  } finally { await engine.close(); await store.close(); }
});

test("code_agent loop guard trips on repeated identical failing tool calls and forces [BLOCKED] wrap-up", async () => {
  const { store, engine, manual } = await fixture(true, ["p/code"]);
  let coordTurn = 0, codeTurn = 0;
  engine.providers.chat = async (model, _system, messages, definitions) => {
    if (model.selection === "p/light") {
      coordTurn++;
      if (coordTurn === 1) return call("c-loop", "code_agent", { task: "排查并修复代码" });
      if (coordTurn === 2) {
        const receipt = parseToolJson(messages.findLast((m) => m.role === "tool" && m.callId === "c-loop")!.text!);
        assert.equal(receipt.status, "blocked");
        assert.equal(receipt.circuitBroken, true);
        assert.match(receipt.result, /\[BLOCKED\]/);
        return budget();
      }
      return finish();
    }
    codeTurn++;
    if (codeTurn <= 4) {
      return { role: "assistant", calls: [{ id: "cd-" + codeTurn, name: "bash", arguments: { command: "git status" } }] };
    }
    assert(definitions.some(d => d.name === "read"));
    assert(JSON.stringify(messages).includes("[宿主熔断]"));
    return { role: "assistant", text: "[BLOCKED] bash 连续重复触发相同错误，交回主控。" };
  };
  try {
    await manual("排查代码");
    assert.equal(codeTurn, 5);
  } finally { await engine.close(); await store.close(); }
});

test("coordinator loop guard nudges first and forces wrap-up if loop persists", async () => {
  const { store, engine, add, segment } = await fixture();
  let turn = 0, sawNudge = false;
  engine.providers.chat = async (_model, _system, messages, definitions) => {
    turn++;
    const payload = JSON.stringify(messages);
    if (payload.includes("[宿主循环提醒]")) sawNudge = true;
    if (turn <= 10) {
      return { role: "assistant", calls: [{ id: "b-" + turn, name: "bash", arguments: { command: "pwd" } }] };
    }
    assert(definitions.some(d => d.name === "delegate"));
    assert(payload.includes("[宿主熔断]"));
    return { role: "assistant", text: "检测到循环重复，已停止并汇报当前状态。" };
  };
  try {
    const job = await segment(await add("执行命令"));
    assert.equal(sawNudge, true, "1st coordinator trip must inject soft loop reminder before hard fuse");
    assert.equal(turn, 11);
    assert.equal(job.status, "recovering");
    assert.match(job.result || "", /检测到循环重复/);
  } finally { await engine.close(); await store.close(); }
});

test("queued task after task_wait writes queueReason instead of stale checkpoint and task_progress clears stale checkpoint", async () => {
  const { store, engine, employee, add, segment } = await fixture();
  const blocker = await add("占用工作区的任务");
  await employee.update((s) => { employee.task(s, blocker.id).status = "running"; });
  const blockerSession = await store.newSession({ cwd: blocker.cwd, scene: "coding", employeeId: employee.employeeId, taskId: blocker.id });
  assert.equal(await employee.claimWorkspace(blockerSession, true, blocker.cwd), true);

  const job = await add("等待外部回复后修改工作区");
  await employee.update((s) => {
    const t = employee.task(s, job.id);
    t.checkpoint = "旧等待检查点：TAPD 评论仍无回复";
  });

  let turn = 0;
  engine.providers.chat = async () => {
    turn++;
    if (turn === 1) {
      return { role: "assistant", calls: [{ id: "prog-1", name: "task_progress", arguments: { message: "已收到产品回复，准备修改代码" } }] };
    }
    return { role: "assistant", calls: [{ id: "mut-1", name: "bash", arguments: { command: "git fetch origin" } }] };
  };

  try {
    const queued = await segment(job);
    assert.equal(queued.status, "queued");
    assert.equal(queued.checkpoint, undefined, "task_progress on running task must clear stale checkpoint");
    const lastMsg = (await store.messages(queued.workSession!)).at(-1)!;
    assert.equal(lastMsg.role, "assistant");
    assert.doesNotMatch(lastMsg.text || "", /旧等待检查点/);
    assert.match(lastMsg.text || "", /工作区正由另一任务写入/);
  } finally { await engine.close(); await store.close(); }
});

test("code_agent applies 3-tier OOM stop-loss (remind -> ban retries -> circuit break) and emits restorePoint ledger", async () => {
  const { store, engine, manual } = await fixture();
  const config = await engine.config();
  config.scenes!.scheduler_main = ["p/code"];
  await store.put("config", config);

  const oomCmd = `node -e "console.log('services/datamap: compile: signal: killed'); process.exit(1)"`;
  let coordTurn = 0;
  let codeTurn = 0;
  const codeNotices: string[] = [];

  engine.providers.chat = async (model, _system, messages) => {
    if (model.selection === "p/light") {
      coordTurn++;
      if (coordTurn === 1) return call("code-oom", "code_agent", { task: "修改文件并运行测试" });
      const receiptMsg = messages.findLast((m) => m.role === "tool" && m.name === "code_agent")!;
      const receipt = parseToolJson(receiptMsg.text!);
      assert.equal(receipt.status, "blocked");
      assert.match(receipt.result, /^\[BLOCKED\]/);
      assert(Array.isArray(receipt.oomBlocked) && receipt.oomBlocked.length >= 1);
      assert(typeof receipt.restorePoint === "string" && receipt.restorePoint.includes("OOM禁区"));
      return coordTurn === 2 ? budget() : finish();
    }

    codeTurn++;
    const dynText = messages.filter((m) => m.runtime === "dynamic").map((m) => m.text || "").join("\n");
    codeNotices.push(dynText);
    if (codeTurn === 1) return call("oom-1", "bash", { command: oomCmd });
    if (codeTurn === 2) return call("oom-2", "bash", { command: oomCmd + " # retry 1" });
    if (codeTurn === 3) return call("oom-3", "bash", { command: oomCmd + " # retry 2" });
    return { role: "assistant", text: "[BLOCKED] 编译持续触发 signal: killed / OOM，已按宿主熔断交回。" };
  };

  try {
    await manual("修复后端接口并验证");
    assert.equal(codeTurn, 4, "3 OOM kills must trigger circuit break and wrap up on turn 4");
    assert(codeNotices[1].includes("[宿主 OOM 提醒]"), "1st OOM emits gentle reminder");
    assert(codeNotices[2].includes("[宿主 OOM 止损]"), "2nd OOM bans parameter/package retries");
    assert(codeNotices[3].includes("[宿主熔断]"), "3rd OOM triggers host circuit break");
  } finally {
    await engine.close();
    await store.close();
  }
});

test("recoverPending preserves child phaseSession, evidence, and code restorePoint when phases are interrupted", async () => {
  const { store, engine } = await fixture();
  try {
    const parent = await store.newSession({ cwd: process.cwd(), scene: "lightweight", model: "p/light", title: "父会话" });
    await store.append(parent.id, { role: "user", text: "开发并调研" });
    const callMsg = await store.append(parent.id, {
      role: "assistant",
      toolScene: "lightweight",
      calls: [
        { id: "call-code-1", name: "code_agent", arguments: { task: "实现后端改动" } },
        { id: "call-browser-1", name: "browser_agent", arguments: { task: "调研页面" } },
      ],
    });

    const codeStage = await store.phaseStage(parent, "code_agent", "coding", "p/code", callMsg.seq!, "call-code-1");
    await store.append(codeStage.id, { role: "user", text: "实现后端改动" });
    await store.append(codeStage.id, {
      role: "assistant",
      model: "p/code",
      calls: [
        { id: "ed-1", name: "edit", arguments: { path: "/repo/be/service.go" } },
        { id: "sh-1", name: "bash", arguments: { command: "cd /repo/be && go test ./..." } },
      ],
    });
    await store.append(codeStage.id, { role: "tool", callId: "ed-1", name: "edit", text: JSON.stringify({ path: "/repo/be/service.go", changes: 1 }) });
    await store.append(codeStage.id, { role: "tool", callId: "sh-1", name: "bash", text: JSON.stringify({ exitCode: 0, output: "ok" }) });

    const browserStage = await store.phaseStage(parent, "browser_agent", "computer", "p/vision", callMsg.seq!, "call-browser-1");
    await store.append(browserStage.id, { role: "user", text: "调研页面" });
    await store.append(browserStage.id, {
      role: "assistant",
      model: "p/vision",
      calls: [{ id: "nav-1", name: "browser_tabs", arguments: { action: "open", url: "https://example.test/chart" } }],
    });
    await store.append(browserStage.id, {
      role: "tool",
      callId: "nav-1",
      name: "browser_tabs",
      text: JSON.stringify({
        tab: "C1-abc",
        tabs: [{ tag: "C1-abc", url: "https://example.test/chart", title: "Chart", active: true }],
        images: [{ url: "/api/files/employees/e/t/shot-interrupted.jpg", path: "/data/shot-interrupted.jpg" }],
      }),
    });

    await engine.recoverPending(parent.id, "stopped");

    const rows = await store.messages(parent.id);
    const codeTool = rows.find((m) => m.role === "tool" && m.callId === "call-code-1")!;
    const browserTool = rows.find((m) => m.role === "tool" && m.callId === "call-browser-1")!;
    assert.equal(codeTool.error, true);
    assert.equal(browserTool.error, true);

    const codeReceipt = JSON.parse(codeTool.text!);
    assert.equal(codeReceipt.interrupted, true);
    assert.equal(codeReceipt.phaseSession, codeStage.id);
    assert.equal(codeReceipt.executor, "model/p/code");
    assert.deepEqual(codeReceipt.evidence.filesChanged, ["/repo/be/service.go"]);
    assert(typeof codeReceipt.restorePoint === "string" && codeReceipt.restorePoint.includes("be/service.go"));
    assert.match(codeReceipt.next, /不要为此另开纯只读恢复阶段/);

    const browserReceipt = JSON.parse(browserTool.text!);
    assert.equal(browserReceipt.interrupted, true);
    assert.equal(browserReceipt.phaseSession, browserStage.id);
    assert.equal(browserReceipt.evidence.screenshots[0].url, "/api/files/employees/e/t/shot-interrupted.jpg");
    assert.equal(browserReceipt.evidence.tabs[0].tabTag, "C1-abc");

    const indexed = phaseIndex(rows);
    assert.deepEqual(indexed.map((p) => [p.name, p.status, p.phaseSession]), [
      ["code_agent", "error", codeStage.id],
      ["browser_agent", "error", browserStage.id],
    ]);
  } finally {
    await engine.close();
    await store.close();
  }
});

test("parallel browser delegates respect the per-task limit of two even with a higher override", async t => {
  const { store, engine, add, segment } = await fixture();
  engine.maxBrowserConcurrentOverride = 3;
  // This fixture checks the per-task coordinator limit, not profile-wide
  // resource pressure. Real BrowserCapacity can intentionally allow only one
  // cloud browser (one CPU, busy host or low memory). Provide *three* available
  // shared slots so concurrent work is possible but the fixture cannot mask
  // an erroneous coordinator limit of three. Pressure/abort/idle cleanup are
  // tested separately with real BrowserCapacity.
  t.mock.method(Chrome, "configuredMaxHeadlessTabs", () => 3);
  const availableProfileSlots = new AbortableSlotQueue(3);
  let admissions = 0;
  t.mock.method(engine as any, "admitBrowser", async (_session: unknown, _slots: number, _call: unknown, signal: AbortSignal) => {
    await availableProfileSlots.acquire(signal);
    admissions++;
    return () => availableProfileSlots.release();
  });
  let activeBrowsers = 0, peakBrowsers = 0, completedBrowsers = 0;
  let releaseWave!: () => void;
  const waveReady = new Promise<void>((resolve) => { releaseWave = resolve; });
  const noticesSeen: boolean[] = [];

  try {
    let coordinatorTurn = 0;
    engine.providers.chat = async (model, _sys, rows, defs) => {
      if (model.selection === "p/light") {
        coordinatorTurn++;
        if (coordinatorTurn === 1) {
          assert(defs.some(d => d.name === "delegate"));
          assert(!defs.some(d => d.name === "browser_agent"));
          return {
            role: "assistant",
            calls: [1, 2, 3, 4, 5].map((n) => ({
              id: "b-" + n,
              name: "delegate",
              arguments: { scene: "computer", scope: "page-" + n, task: "检查独立页面 #" + n },
            })),
          };
        }
        assert(coordinatorTurn < 9, "worker must not poll indefinitely");
        if (completedBrowsers < 5) return {role: "assistant", text: "等待其余页面"};
        return call("more", "task_ask_user", {question: "需要查看哪一页？"});
      }
      assert.equal(model.selection, "p/vision");
      if (rows.some((r) => r.runtime === "dynamic" && r.text?.includes("[宿主收口自检]"))) {
        return { role: "assistant", text: "confirmed unverified exit" };
      }
      noticesSeen.push(rows.some((r) => r.runtime === "dynamic" && r.text?.includes("[并发标签隔离]")));
      activeBrowsers++;
      peakBrowsers = Math.max(peakBrowsers, activeBrowsers);
      if (peakBrowsers >= 2) releaseWave();
      // The first expert must actually overlap the second one. A slow
      // machine may take >80 ms to start the second session; advancing
      // the first expert on a sleep timeout tests startup speed, not the
      // concurrency limit. Fail explicitly if overlap never happens.
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([waveReady, new Promise<never>((_, reject) => {
          deadline = setTimeout(() => reject(new Error("Second browser expert never started concurrently")), 5000);
        })]);
        await new Promise((r) => setTimeout(r, 25));
        completedBrowsers++;
        return { role: "assistant", text: `done #${completedBrowsers}` };
      } finally {
        if (deadline) clearTimeout(deadline);
        activeBrowsers--;
      }
    };

    const job = await segment(await add("parallel multi-page browser checks"));
    assert.equal(job.status, "waiting", JSON.stringify((await store.messages(job.workSession!)).slice(-3)).slice(-1400));
    assert.equal(completedBrowsers, 5);
    assert.equal(admissions, 5, "all delegates used the available shared profile");
    assert.equal(availableProfileSlots.activeCount, 0);
    assert.equal(availableProfileSlots.queuedCount, 0);
    assert.equal(peakBrowsers, 2, "a task must not exceed two simultaneous browser experts even with a higher override");
    assert.deepEqual(noticesSeen, [true, true, true, true, true]);
  } finally {
    await engine.close();
    await store.close();
  }
});

test("phase and desktop tools survive config changes and cloud handoff", async () => {
  const { store, engine } = await fixture();
  try {
    const cfg = await store.get<any>("config", {});
    const model = resolveModel(cfg, "p/code");
    const mid = await store.newSession({
      title: "mid", cwd: process.cwd(),
      scene: "lightweight", localAgent: true, localPlatform: "windows",
      model: "p/code",
      sceneEnumFrozen: ["lightweight", "coding", "computer"],
    });
    const midTools = await Tools.create(engine, mid, cfg, new AbortController().signal, () => {});
    const before = await midTools.definitions(model);
    assert(before.some(t => t.name === "appuse_view") && before.some(t => t.name === "code_agent"));
    assert(!before.some(t => t.name === "switch_scene"));
    cfg.scenes = {}; mid.localAgent = false; mid.localPlatform = undefined;
    const after = await midTools.definitions(model);
    assert.deepEqual(after, before);
    assert.deepEqual((await store.session(mid.id)).phaseToolsFrozen, mid.phaseToolsFrozen);
    assert.equal((await store.session(mid.id)).appuseFrozen, true);
    assert.match(await midTools.rules(model), /阶段配置已变更/);
    await assert.rejects(midTools.execute({id:"desk",name:"appuse_windows",arguments:{}}, model), /Windows 客户端/);
  } finally {
    await engine.close();
    await store.close();
  }
});

test("a waiting legacy task hands off once, leaving its original tools, transcript and prefix untouched", async () => {
  const { engine, store, employee, add, segment } = await fixture();
  try {
    const task = await add("继续核实报告，保留已提交的作业");
    const old = await store.newSession({
      ownerId: "owner", employeeId: employee.employeeId, taskId: task.id, cwd: task.cwd,
      scene: "lightweight", model: "p/light", promptCacheKey: "legacy-cache", frozenSystem: "legacy-only-prefix",
      phaseToolsFrozen: ["code_agent"], codingDesignV2: true, codingAdvisersV1: true,
    });
    await store.append(old.id, { role: "user", text: "legacy-only-message" });
    await store.append(old.id, { role: "user", text: "[后台结果] 已提交任务 job-407" });
    await store.append(old.id, { role: "tool", name: "bash", callId: "private", text: "do-not-forward", privateResultRef: "private" });
    await store.save(TASK_BRIEF_KIND, old.id, { parentSession: old.id, taskId: task.id,
      notes: [{ key: "stage", content: "初稿已存到报告目录", updatedAt: Date.now() }], phases: [], updatedAt: Date.now() });
    await employee.updateTask(task.id, job => {
      job.workSession = old.id;
      job.status = "waiting";
      job.waiting = "核对哪个版本？";
      job.cycleBoundarySeq = 80;
      job.deliverableNeeded = { suggested: [2], emptyGuard: 2 };
      job.reviewHold = { session: old.id, revision: 0, refs: [2] };
    });
    const saved = await store.session(old.id), messages = await store.messages(old.id);
    await assert.rejects(engine.run(old.id, {role:"user", text:"restart"}), /仅供查阅/);
    await employee.control({ action: "answer", id: task.id, text: "核对第二版" });
    const turns: string[] = [];
    engine.providers.chat = async (_model, system, rows, defs) => {
      assert(defs.some(d => d.name === "delegate") && defs.some(d => d.name === "consult"));
      assert(!defs.some(d => ["code_agent", "browser_agent"].includes(d.name)));
      assert(!system.includes("legacy-only-prefix"));
      turns.push(rows.filter(r => r.role === "user" && !r.runtime).at(-1)!.text!);
      return call("ask" + turns.length, "task_ask_user", { question: "需要哪份附件？" });
    };
    const next = await segment(task, true);
    assert.equal(next.status, "waiting", next.result);
    assert.equal(next.legacyWorkSession, old.id);
    assert.notEqual(next.workSession, old.id);
    assert.equal(next.cycleBoundarySeq, 0);
    assert.equal(next.deliverableNeeded, undefined);
    assert.equal(next.reviewHold, undefined);
    const work = await store.session(next.workSession!);
    assert(work.asyncCoordinator && work.modelTextV1 && work.codingDesignV2 && work.codingAdvisersV1);
    assert.notEqual(work.promptCacheKey, saved.promptCacheKey);
    assert.match(turns[0], /旧版任务接手/);
    assert.match(turns[0], /job-407/);
    assert.match(turns[0], /初稿已存到报告目录/);
    assert.match(turns[0], /核对第二版/);
    assert.doesNotMatch(turns[0], /legacy-only-message|do-not-forward/);
    await employee.control({ action: "answer", id: task.id, text: "附件 A" });
    const again = await segment(next, true);
    assert.equal(again.workSession, work.id);
    assert.equal(again.legacyWorkSession, old.id);
    assert.equal(turns.length, 2);
    assert.doesNotMatch(turns[1], /旧版任务接手/);
    assert.deepEqual(await store.session(old.id), saved);
    assert.deepEqual(await store.messages(old.id), messages);
  } finally { await engine.close(); await store.close(); }
});

test("legacy handoff rolls back session allocation on startup failure and can retry without a stray execution", async () => {
  const { engine, store, employee, add, segment } = await fixture();
  try {
    const task = await add("恢复已提交的工作");
    // Early task records can have a task id but no employee id on the session.
    const old = await store.newSession({ ownerId: "owner", taskId: task.id, scene: "lightweight",
      model: "p/light", localBrowser: true, browserClientId: "original-browser" });
    await employee.updateTask(task.id, job => { job.workSession = old.id; delete job.execution; });
    await assert.rejects(engine.run(old.id, { role: "user", text: "direct resume" }), /仅供查阅/);
    assert.deepEqual(await store.messages(old.id), []);
    const allocate = store.newSession;
    let aborted = "", turns = 0;
    engine.providers.chat = async () => {
      turns++;
      return call("ask", "task_ask_user", { question: "核对哪个结果？" });
    };
    store.newSession = async input => {
      aborted = (await allocate.call(store, input)).id;
      throw new Error("injected startup failure");
    };
    try {
      const interrupted = await segment(task, true);
      assert(aborted);
      assert.equal(interrupted.workSession, old.id);
      assert.equal(interrupted.legacyWorkSession, undefined);
      assert.equal(turns, 0);
      await assert.rejects(store.session(aborted), /Session not found/);
    } finally { store.newSession = allocate; }

    const resumed = await segment(task, true);
    assert.equal(turns, 1);
    assert.equal(resumed.status, "waiting", resumed.result);
    assert.equal(resumed.legacyWorkSession, old.id);
    assert.notEqual(resumed.workSession, old.id);
    const active = await store.session(resumed.workSession!);
    assert(active.asyncCoordinator && active.localBrowser);
    assert.equal(active.browserClientId, "original-browser");
    assert.equal((await store.sessions()).filter(s => s.taskId === task.id).length, 2);
  } finally { await engine.close(); await store.close(); }
});

test("a legacy session outside the task scope cannot be read or adopted", async () => {
  const { engine, store, employee, add, segment } = await fixture();
  try {
    const task = await add("等待恢复");
    const other = await store.newSession({ ownerId: "other", employeeId: employee.employeeId, taskId: task.id });
    await employee.updateTask(task.id, job => { job.workSession = other.id; });
    let calls = 0;
    engine.providers.chat = async () => { calls++; throw Error("foreign session"); };
    const result = await segment(task, true);
    assert.equal(result.status, "stopped");
    assert.equal(result.workSession, other.id);
    assert.equal(result.legacyWorkSession, undefined);
    assert.equal(calls, 0);
    assert.equal((await store.sessions()).length, 1);
  } finally { await engine.close(); await store.close(); }
});

/** An already-running, pre-upgrade work session keeps the frozen optional-consult tool contract. */
async function restoredAdvisorSession(ready: Awaited<ReturnType<typeof fixture>>, text: string) {
  const job = await ready.add(text);
  const restored = await ready.store.newSession({ cwd:job.cwd, ...job.execution, ownerId:"owner",
    scene:"lightweight", taskId:job.id, employeeId:ready.employee.employeeId, asyncCoordinator:true });
  await ready.employee.update(s => { ready.employee.task(s,job.id).workSession=restored.id; });
  return ready.segment(job, true);
}

function approveTestReceipts(rows: readonly any[]) {
  const input = fixturePacket(rows[0].text!);
  return { role: "assistant", text: fixtureReview(rows[0].text!, { passed: true, basis: "receipts",
    refs: input.receipts.filter((r: any) => r.ok).map((r: any) => r.ref), missing: [] }) };
}

test("new scheduler performs source review in its main session, never as a coding child", async () => {
  const ready = await fixture();
  const { engine, store, add, segment } = ready;

  let turns = 0;
  try {
    engine.providers.chat = async (model, system, rows, defs, _signal, _emit, key, _cache, _defer, _scope, scene) => {
      if (scene === "delivery-review") return approveTestReceipts(rows);
      assert.equal(model.selection, "p/light");
      const schema = defs.find(d => d.name === "delegate")!.parameters.properties;
      assert.deepEqual(schema.scene.enum, ["computer", "ui_polish"]);
      assert(!schema.readOnly && !defs.some(d => d.name === "code_agent"));
      assert(!system.includes("需要隔离时才用 coding"));
      switch (++turns) {
        case 1: return call("stale", "delegate", { scene:"coding", task:"只读独立复核", readOnly:true });
        case 2: {
          const receipt = (await store.messages(key!)).findLast(m => m.callId === "stale" && m.role === "tool");
          assert(receipt?.error && !receipt.phaseWork);
          return call("read-in-main", "read", { path:process.cwd()+"/package.json" });
        }
        case 3: return verified();
        default: assert(turns < 9); return completed(rows);
      }
    };
    const job = await segment(await add("只读独立复核项目包定义", "lightweight", "coding"));
    assert.equal(job.status, "done", JSON.stringify((await store.messages(job.workSession)).slice(-3)));
    assert.equal((await store.session(job.workSession)).asyncCoordinator, true);
    assert((await store.messages(job.workSession)).some(m=>m.callId==="read-in-main" && m.role==="tool" && !m.error));
    const children = (await store.sessionsByStageSource(job.workSession)).filter(s=>s.phaseRole);
    assert.equal(children.length, 0);
    const { readFlowCalls } = await import("../server/core/flow-calls");
    const { flowCallStages, layoutStageFlow } = await import("../web/src/stage-flow.js");
    const nodes = layoutStageFlow([{id:job.workSession,kind:"main"},...flowCallStages(await readFlowCalls(store,job.workSession))],
      {width:390,height:844}).nodes.map((n:any)=>n.kind);
    for (const role of ["main","planner","verifier","audit"]) assert(nodes.includes(role), JSON.stringify(nodes));
    assert(!nodes.includes("code_agent"));
  } finally { await engine.close(); await store.close(); }
});

test("async coordinator handles a question and resumes that UI scope before its sibling finishes", { timeout: 60000 }, async t => {
  const ready = await fixture();
  const { store, engine, employee, segment } = ready;
  // Two independent, tiny workspaces avoid both accidental repository-wide
  // discovery and overlapping workspace ownership during the concurrency test.
  const cwd = await mkdtemp(join(tmpdir(), "vega-ui-scope-"));
  const front = join(cwd, "frontend"), back = join(cwd, "backend");
  await Promise.all([mkdir(front), mkdir(back)]);
  await Promise.all([writeFile(join(front, "orders.txt"), "front: cancelled orders"), writeFile(join(back, "orders.txt"), "back: cancelled orders")]);
  engine.maxBrowserConcurrentOverride = 2;
  (engine as any).chromeFor = async () => ({ execute: async () => ({
    tabTag:"T1", tabs:[{tag:"T1",url:"https://example.test/ui",title:"UI",active:true}],
    images:[{url:"/api/files/employees/e/t/fixture.webp",path:"/data/fixture.webp"}]
  }) });
  function barrier() {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
  }
  const sibling = barrier();
  const started = barrier();
  const order: string[] = [];
  const observed = new Set<string>();
  let turns = 0, frontId = "", questionId = "", workId = "";
  try {
    engine.providers.chat = async (model, _system, messages, defs, signal, _emit, key, _cache, _defer, _scope, scene) => {
      if (scene === "delivery-review") return approveTestReceipts(messages);
      const names = defs.map(d => d.name);
      if (model.selection === "p/vision") {
        assert(names.includes("ask_parent") && !names.includes("delegate") && !names.includes("task_complete"));
        const run = key + ":" + (await store.session(key!)).phaseRuns?.length;
        if (!observed.has(run)) { observed.add(run); return call("ui-observe"+run,"browser_tabs",{action:"open",url:"https://example.test/ui"}); }
        const phase = await store.session(key!);
        if (phase.phaseTask?.includes("检查后端")) {
          assert(messages.some(m => m.text?.includes("检查后端")));
          if (!messages.some(m => m.name === "read")) return call("back-read", "read", { path: join(back, "orders.txt") });
          order.push("backend started");
          started.resolve();
          await waitForFixtureSignal(sibling.promise, t.signal, signal);
          signal.throwIfAborted();
          order.push("backend finished");
          return { role: "assistant", text: "后端已核对" };
        }
        if (!frontId) {
          frontId = key!;
          await waitForFixtureSignal(started.promise, t.signal, signal);
          order.push("question");
          return call("ask", "ask_parent", { question: "取消的订单是否展示？", context: "前端存在两种筛选方式" });
        }
        assert.equal(key, frontId);
        assert(messages.some(m => m.text?.includes("展示已取消订单")));
        if (!messages.some(m => m.name === "read")) return call("front-read", "read", { path: join(front, "orders.txt") });
        order.push("resumed");
        sibling.resolve();
        return { role: "assistant", text: "前端已核对" };
      }
      assert.equal(model.selection, "p/light");
      assert(names.includes("delegate") && !names.includes("code_agent") && !names.includes("ask_parent"));
      assert(++turns <= 9, "unexpected coordinator polling");
      if (turns === 1) return { role: "assistant", calls: [
        { id: "plan", name: "task_progress", arguments: { message: "核查前后端", plan: [{ content: "检查订单筛选", status: "in_progress" }] } },
        { id: "frontend", name: "delegate", arguments: { scene: "ui_polish", scope: "front", cwd: front, task: "检查前端" } },
        { id: "backend", name: "delegate", arguments: { scene: "ui_polish", scope: "back", cwd: back, task: "检查后端" } },
      ] };
      const rows = await store.messages(key!);
      const q = rows.find(m => m.role === "user" && m.phaseWork?.questionId);
      if (turns === 2) {
        assert(q, JSON.stringify(rows.slice(-4)).slice(0, 1600));
        assert.match(q.text!, /取消的订单是否展示/);
        const promptReceipt = messages.findLast(m => m.role === "user" && m.phaseWork?.questionId);
        assert(promptReceipt?.text?.includes("取消的订单是否展示"));
        assert(promptReceipt?.text?.includes(q.phaseWork!.id));
        assert(promptReceipt?.text?.includes(q.phaseWork!.questionId!));
        assert(!promptReceipt?.text?.includes('"workId":'), "provider must receive model text, not host JSON");
        assert.equal(JSON.parse(q.text!.slice(q.text!.indexOf("\n") + 1)).workId, q.phaseWork!.id);
        order.push("main");
        workId = q.phaseWork!.id;
        questionId = q.phaseWork!.questionId!;
        return call("early", "task_complete", { summary: "过早交付", evidence: "无", deliverableRefs: [] });
      }
      if (turns === 3) {
        assert(rows.some(m => m.callId === "early" && m.error && m.text?.includes("coding_verify_pending")));
        return call("stale", "send_message", { target: workId, replyTo: "stale", message: "错误答复" });
      }
      if (turns === 4) {
        assert(rows.some(m => m.callId === "stale" && m.error));
        return call("answer", "send_message", { target: workId, replyTo: questionId, message: "展示已取消订单" });
      }
      if (rows.filter(m => m.role === "user" && m.phaseWork).length < 3) return { role: "assistant", text: "等候其余核查" };
      if (rows.some(m => m.callId === "close-done")) return completed(rows);
      return { role: "assistant", calls: [
        { id: "close-plan", name: "task_progress", arguments: { message: "核查完成", plan: [{ content: "检查订单筛选", status: "completed" }] } },
        { id: "close-done", name: "task_complete", arguments: { deliverableRefs: [], evidence: "已核对前端和后端", summary: "核查完成。" } },
      ] };
    };
    const created = await employee.execute("", { action: "add", kind: "todo", text: "检查订单的前后端筛选规则", profile: "lightweight", workKind: "coding", cwd });
    const job = await segment(employee.task(await employee.state(), created.value.id));
    const rows = await store.messages(job.workSession);
    assert.equal(job.status, "done", JSON.stringify({ order, turns, tail: rows.slice(-4).map(m => m.text?.slice(0, 400)), error: (job as any).error }));
    assert.deepEqual(order, ["backend started", "question", "main", "resumed", "backend finished"]);
    assert.equal((await store.sessions()).filter(s => s.phaseRole === "ui_polish_agent").length, 2);
    assert.equal((await store.session(frontId)).phaseRuns?.length, 2);
    assert.equal(rows.filter(m => m.role === "tool" && m.phaseWork).length, 3);
    assert.equal(rows.filter(m => m.role === "user" && m.phaseWork).length, 3);
    assert.deepEqual(phaseIndex(rows).map(p => p.status).sort(), ["blocked", "returned", "returned"]);
  } finally {
    await engine.close(); await store.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("async specialists reuse only compatible scopes and keep the browser transcript separate", async () => {
  const ready = await fixture();
  const { store, engine, add, segment } = ready;

  let main = 0, vision = 0;
  const sessions: string[] = [], systems: string[] = [];
  const observed = new Set<string>();
  (engine as any).chromeFor = async () => ({
    execute: async () => ({
      tabTag: "T1", tabs: [{ tag: "T1", url: "https://example.test/item", title: "Item", active: true }],
      images: [{ url: "/api/files/employees/e/t/shop.webp", path: "/data/shop.webp" }],
    }),
  });
  try {
    engine.providers.chat = async (model, system, rows, defs, _signal, _emit, id, _cache, _defer, _scope, scene) => {
      if (scene === "delivery-review") return approveTestReceipts(rows);
      if (model.selection === "p/vision" && !defs.some(d => d.name === "ui_spec_check")) {
        if (!vision++) return call("nav", "browser_tabs", { action: "open", url: "https://example.test/item" });
        assert(rows.some(m => m.name === "browser_tabs" && m.text?.includes("shop.webp")));
        return { role: "assistant", text: "发现按钮问题" };
      }
      if (model.selection === "p/vision") {
        const run = id + ":" + (await store.session(id!)).phaseRuns?.length;
        if (!observed.has(run)) { observed.add(run); return call("ui-observe"+run,"browser_tabs",{action:"open",url:"https://example.test/item"}); }
        if (!rows.some(m => m.name === "read")) return call("read-source", "read", { path: process.cwd() + "/package.json" });
        sessions.push(id!);
        assert(defs.some(d => d.name === "ui_spec_check"));
        return { role: "assistant", text: "检查完成" };
      }
      assert(!rows.some(m => m.images?.length || m.name === "browser_tabs"));
      systems.push(system);
      if (++main === 1) return call("shop", "delegate", { task: "打开商品页", scene: "computer", scope: "shop" });
      if (main < 5) return call("dev" + main, "delegate", {
        task: "检查按钮布局", scene: "ui_polish", scope: main === 4 ? "other-client" : "shop-client",
      });
      if (main === 5) return verified();
      assert(main <= 8);
      return completed(rows);
    };
    const task = await segment(await add("检查商品页面的按钮", "lightweight", "coding"));
    assert.equal(task.status, "done", JSON.stringify((await store.messages(task.workSession)).slice(-4).map(m=>m.text?.slice(-1000))));
    assert.equal(vision, 2);
    assert.equal(sessions.length, 3);
    assert.equal(sessions[0], sessions[1]);
    assert.notEqual(sessions[0], sessions[2]);
    assert.equal(new Set(systems).size, 1, "stable light model prefix");
  } finally {
    await engine.close(); await store.close();
  }
});

test("only delivery calls the lightweight reviewer, rejected work needs evidence, retry gets the delta", { timeout: 20000 }, async () => {
  const ready = await fixture();
  const { store, engine, add, segment } = ready;

  let main = 0, reviews = 0;
  const seen: any[] = [];
  try {
    engine.providers.chat = async (model, _system, rows, defs, _signal, _emit, key, _cache, _defer, scope, scene) => {
      if (scene === "delivery-review") {
        assert.equal(model.selection, "p/light");
        assert.equal(key, "");
        assert.equal(defs.length, 0);
        assert.equal(rows.length, 1);
        assert(scope?.task);
        const input = fixturePacket(rows[0].text!);
        seen.push(input);
        assert(input.receipts.every((p: any) => p.tool === "read"));
        assert.equal(input.receipts.length, 1);
        const refs = [input.receipts[0].ref];
        reviews++;
        if (reviews === 1) {
          assert(!input.phases.some((p: any) => p.role === "code_agent"));
          assert.match(refs[0], /#\d+$/);
          assert(refs[0].startsWith("main#"));
          return { role: "assistant", text: fixtureReview(rows[0].text!, { passed: false, basis: "receipts", refs, missing: ["还未核实 tsconfig"] }) };
        }
        assert.deepEqual(input.recheck, ["还未核实 tsconfig"]);
        assert(refs[0].startsWith("main#"));
        return { role: "assistant", text: fixtureReview(rows[0].text!, { passed: true, basis: "receipts", refs, missing: [] }) };
      }
      assert.equal(model.selection, "p/light");
      switch (++main) {
        case 1: return call("inspect", "read", { path: process.cwd() + "/package.json" });
        case 2:
          assert.equal(reviews, 0);
          return completed(rows);
        case 3:
          assert.equal(reviews, 1);
          const refusal = rows.findLast(m => m.name === "task_complete")!;
          const projected = refusal.text!.replace(/^\[m\d+\]\s*/, "");
          assert.match(projected, /code: delivery_evidence_missing/);
          assert(!projected.startsWith("{"));
          const raw = (await store.messages(key!)).find(m => m.callId === refusal.callId && m.role === "tool");
          assert(raw?.text?.startsWith("{"), "archive retains structured audit rejection");
          const persisted = JSON.parse(raw!.text!);
          assert.equal(fixturePacket(projected).code, persisted.code);
          assert.deepEqual(fixturePacket(projected).missing, persisted.missing);
          return completed(rows); // identical failed proposal must not be billed twice
        case 4:
          assert.equal(reviews, 1);
          return call("config", "read", { path: process.cwd() + "/tsconfig.json" });
        case 5: return completed(rows);
        default: throw Error("unexpected main turn " + main);
      }
    };
    const job = await segment(await add("核对 package.json 和 tsconfig 两份配置"));
    const log = await store.messages(job.workSession);
    assert.equal(job.status, "done", JSON.stringify(log.slice(-5).map(m => m.text?.slice(-220))));
    assert.equal(reviews, 2);
    assert.equal(log.filter(row => row.name === "task_complete" && row.error).length, 2);
    assert.equal(seen.length, 2);
    assert(!log.some(row => row.phaseWork));
    const final = log.findLast(row => row.name === "task_complete");
    assert.deepEqual(JSON.parse(final!.text!).review.refs, [seen[1].receipts[0].ref, seen[0].receipts[0].ref]);
  } finally {
    await engine.close(); await store.close();
  }
});

test("stale settings cannot switch schedulers or invalidate prefixes, and unauthorized starts stop", async () => {
  const ready = await fixture(false);
  const { engine, store, employee, add, segment } = ready;
  const settings = (actorId: string, flag: unknown) => employee.control({ action: "settings", useNewScheduler: flag },
    undefined, true, undefined, { source: "ui_control", actorId });
  try {
    await assert.rejects(settings("owner", true), /归属者|管理权限/);
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "owner", "owner", "x", "viewer", 0, 1, 0);
    await assert.rejects(settings("owner", true), /归属者|管理权限/);
    await store.run("UPDATE web_users SET role='operator', disabled=1 WHERE id=?", "owner");
    await assert.rejects(settings("owner", true), /归属者|管理权限/);
    await store.run("UPDATE web_users SET disabled=0 WHERE id=?", "owner");
    await assert.rejects(settings("stranger", true), /归属者|管理权限/);
    await assert.rejects(settings("owner", "true"), /布尔/);
    await assert.rejects(employee.control({ action: "settings", useNewScheduler: true }), /归属者|管理权限/);
    await settings("owner", true);
    await settings("owner", false);
    await store.run("UPDATE web_users SET role='admin' WHERE id=?", "owner");
    const other = await engine.employee.for((await engine.employee.create({ name: "Other", useNewScheduler: true }, "owner")).id);
    const routes: boolean[] = [];
    const seenBySession = new Map<string, { prefix: string; cacheKey?: string; asyncMode: boolean }[]>();
    let audit = 0;
    engine.providers.chat = async (_model, system, _messages, defs, _signal, _emit, sessionId, cacheKey, _defer, _scope, scene) => {
      if (scene === "delivery-review") {
        audit++;
        return { role: "assistant", text: fixtureReview(_messages[0].text!, { passed: true, basis: "answer", refs: [], missing: [] }) };
      }
      const asyncMode = defs.some(d => d.name === "delegate");
      const prefix = JSON.stringify([system, defs]);
      routes.push(asyncMode);
      if (sessionId) {
        const list = seenBySession.get(sessionId) ?? [];
        list.push({ prefix, cacheKey, asyncMode });
        seenBySession.set(sessionId, list);
      }
      if (routes.length > 10) throw Error("unexpected retry");
      return completed();
    };
    const first = await segment(await add("写一段说明"));
    await settings("owner", true);
    assert(!((await other.profile()).useNewScheduler));
    const trial = await segment(await add("写一段说明"));
    assert.equal(trial.status, "done");
    const resumed = await segment(first);
    assert.equal(resumed.status, "done");
    assert.equal(resumed.workSession, first.workSession);
    assert.equal((await store.session(resumed.workSession)).asyncCoordinator, true);
    await settings("owner", false);
    assert.equal((await store.session(trial.workSession)).asyncCoordinator, true);
    // Resuming an existing new-scheduler session while useNewScheduler is false stays pinned with identical prefix and cacheKey
    const trialResumed = await segment(trial);
    assert.equal(trialResumed.status, "done");
    assert.equal((await store.session(trialResumed.workSession)).asyncCoordinator, true);
    await segment(await add("写一段说明"));
    await settings("owner", true);
    await store.run("UPDATE web_users SET role='operator' WHERE id=?", "owner");
    const opTask = await segment(await add("operator 新任务"));
    assert.equal(opTask.status, "done");
    assert.equal((await store.session(opTask.workSession)).asyncCoordinator, true);
    // Existing admin-created asyncCoordinator session continues after demotion to operator
    const keptAsOperator = await segment(trial);
    assert.equal(keptAsOperator.status, "done");
    assert.equal((await store.session(keptAsOperator.workSession)).asyncCoordinator, true);
    // Existing asyncCoordinator session whose execution.ownerId changes must stop on resume
    await employee.update(state => {
      employee.task(state, opTask.id).execution = { ownerId: "other-user" };
    });
    const stoppedMismatch = await segment(opTask);
    assert.equal(stoppedMismatch.status, "stopped");
    assert.match(stoppedMismatch.result!, /账号权限/);
    await store.run("UPDATE web_users SET role='viewer' WHERE id=?", "owner");
    const stoppedViewer = await segment(trial);
    assert.equal(stoppedViewer.status, "stopped");
    assert.match(stoppedViewer.result!, /账号权限/);
    await store.run("UPDATE web_users SET role='operator', disabled=1 WHERE id=?", "owner");
    const stoppedDisabled = await segment(trial);
    assert.equal(stoppedDisabled.status, "stopped");
    assert.match(stoppedDisabled.result!, /账号权限/);
    await store.run("UPDATE web_users SET disabled=0 WHERE id=?", "owner");
    const foreignCfgTask = await add("归属不一致任务");
    await employee.update(state => {
      employee.task(state, foreignCfgTask.id).execution = { ownerId: "other-user" };
    });
    const mismatchTask = await segment(foreignCfgTask);
    assert.equal(mismatchTask.status, "stopped");
    assert(!mismatchTask.workSession);
    assert.deepEqual(routes, Array(7).fill(true));
    const firstCalls = seenBySession.get(first.workSession)!;
    assert.equal(firstCalls.length, 2);
    assert.deepEqual(firstCalls[0], firstCalls[1]);
    const trialCalls = seenBySession.get(trial.workSession)!;
    assert.equal(trialCalls.length, 3);
    assert.ok(trialCalls.every(c => c.prefix === trialCalls[0].prefix && c.cacheKey === trialCalls[0].cacheKey));
    assert.equal(audit, routes.length);
  } finally { await engine.close(); await store.close(); }
});

test("restored pre-upgrade session: main works directly, two advisors share one thread and a different audit model checks actual coverage", { timeout: 20000 }, async () => {
  const ready = await fixture();
  const { engine, store, add, segment } = ready;
  try {

    const cfg = await engine.systemConfig();
    Object.assign(cfg.scenes!, { scheduler_main: ["p/code"], planner: ["p/light"], verifier: ["p/light"], audit: ["p/failed"] });
    await engine.saveConfig(cfg);
    const persisted = await engine.systemConfig();
    assert.deepEqual(persisted.scenes, cfg.scenes);
    const prefixes = new Set<string>(), advisorKeys = new Set<string>();
    const roles: string[] = [];
    let turn = 0, audits = 0;
    let failure: unknown;
    engine.providers.chat = async (model, system, rows, defs, _signal, _emit, id, cache, _defer, _scope, scene) => {
      try {
        if (scene === "planner" || scene === "verifier") {
          assert.equal(model.selection, "p/light");
          assert.equal(defs.length, 0);
          assert(id && id === cache);
          assert.equal(rows.length, roles.length * 2 + 1);
          if (scene === "verifier") assert.equal(rows[1].text, "plan-result");
          advisorKeys.add(JSON.stringify([id, cache, system]));
          roles.push(scene);
          return { role: "assistant", text: scene === "planner" ? "plan-result" : "review-result" };
        }
        if (scene === "delivery-review") {
          audits++;
          const input = fixturePacket(rows[0].text!);
          assert.equal(model.selection, "p/failed");
          assert.equal(model.maxOutputTokens, 8192);
          assert.equal(input.mainCoverage.verified, 2);
          assert.deepEqual(input.receipts.map((r: any) => r.tool), ["read"]);
          assert.equal(input.receipts[0].covers.length, 2);
          return approveTestReceipts(rows);
        }
        assert.equal(model.selection, "p/code");
        assert(defs.some(d => d.name === "write") && defs.some(d => d.name === "consult"));
        prefixes.add(JSON.stringify([system, defs, id, cache]));
        switch (++turn) {
          case 1: return call("plan", "consult", { role: "planner", question: "验证名称和构建配置" });
          case 2:
            assert(rows.some(r => r.text?.includes("plan-result")));
            return call("proof", "read", { path: process.cwd() + "/package.json" });
          case 3: return call("coverage", "task_brief", { op: "coverage",
            items: [{ id: "项目名", status: "verified", evidence: "vega" }, { id: "构建脚本" }] });
          case 4: return completed();
          case 5:
            assert(rows.some(r => r.text?.includes("覆盖检查未闭合")));
            assert.equal(audits, 0);
            return call("coverage2", "task_brief", { op: "coverage",
              items: [{ id: "构建脚本", status: "verified", evidence: "nitro build" }] });
          case 6:
            assert.match(rows.findLast(r => r.name === "task_brief")?.text || "", /"nextAction".*反向查漏/);
            return call("coverage3", "task_brief", { op: "coverage", review: "对照两个配置要求查漏" });
          case 7: return call("verify", "consult", { role: "verifier", question: "复核读取结果" });
          case 8:
            assert(rows.some(r => r.text?.includes("review-result")));
            return { ...completed(), calls: [{ ...completed().calls[0], id: "final" }] };
          default: throw Error("unexpected turn " + turn);
        }
      } catch (e) { failure ??= e; throw e; }
    };
    const task = await restoredAdvisorSession(ready,"检查项目名和构建脚本");
    if (failure) throw failure;
    assert.equal(task.status, "done", JSON.stringify((await store.messages(task.workSession)).slice(-2)).slice(-1200));
    assert.equal(prefixes.size, 1);
    assert.equal(advisorKeys.size, 1);
    assert.deepEqual(roles, ["planner", "verifier"]);
    assert.equal(audits, 1);
    assert.equal((await store.sessionsByStageSource(task.workSession)).length, 0);
  } finally { await engine.close(); await store.close(); }
});

test("restored pre-upgrade session: independent planner, verifier and direct main work overlap and use separate model histories", { timeout: 15000 }, async () => {
  const ready = await fixture();
  const { engine, store, add, segment } = ready;
  try {

    const cfg = await engine.systemConfig();
    Object.assign(cfg.scenes!, { planner: ["p/code"], verifier: ["p/failed"] });
    await engine.saveConfig(cfg);
    let release!: () => void;
    const barrier = new Promise<void>(r => { release = r; });
    const actors = new Set<string>(), advisors = new Set<string>();
    let turns = 0;
    engine.providers.chat = async (_model, _system, rows, _defs, _signal, _emit, key, _cache, _defer, _scope, scene) => {
      if (scene === "delivery-review") return approveTestReceipts(rows);
      if (scene === "planner" || scene === "verifier") {
        actors.add(scene);
        advisors.add(key!);
        if (actors.size === 3) release();
        await barrier;
        return { role: "assistant", text: "advice-" + scene };
      }
      if (++turns === 1) return { role: "assistant", calls: ["planner", "verifier"].map(role =>
        ({ id: role, name: "consult", arguments: { role, question: "独立分析", continueWork: true } })) };
      if (turns === 2) return call("check", "read", { path: process.cwd() + "/package.json" });
      if (turns > 8) throw Error("busy polling");
      if (rows.some(r => r.name === "read" && r.text?.includes("vega"))) actors.add("main");
      if (actors.size === 3) release();
      if (rows.filter(r => r.text?.includes("advice-")).length < 2) return { role: "assistant", text: "等待建议" };
      return completed();
    };
    const task = await restoredAdvisorSession(ready,"并行检查配置");
    assert.equal(task.status, "done");
    assert.equal(actors.size, 3);
    assert.equal(advisors.size, 2);
  } finally { await engine.close(); await store.close(); }
});

test("old admin config clients preserve scheduler roles and explicit empty lists restore defaults", async () => {
  const { store, engine } = await fixture();
  const original = await engine.systemConfig();
  delete original.scenes!.planner; delete original.scenes!.verifier;
  await store.put("config", original);
  try {
    const cfg = await engine.systemConfig();
    const legacy = structuredClone(cfg);
    const extra = { scheduler_main: ["p/code"], planner: ["p/light", "p/code"], verifier: ["p/code"], audit: ["p/light"], audit_backup: ["p/code"] };
    Object.assign(cfg.scenes!, extra);
    await engine.saveConfig(cfg);
    await engine.saveConfig(legacy);
    const updated = await engine.systemConfig();
    for (const [key, models] of Object.entries(extra)) assert.deepEqual(updated.scenes![key], models);
    for (const key of Object.keys(extra)) updated.scenes![key] = [];
    await engine.saveConfig(updated);
    const reset = await engine.systemConfig();
    for (const key of Object.keys(extra)) assert.equal(reset.scenes![key], undefined);
    assert.deepEqual(reset.scenes!.lightweight, ["p/light"]);
  } finally { await engine.close(); await store.close(); }
});

test("audit outages pause once, preserve the exact draft and release only approved memory on manual retry", { timeout: 15000 }, async () => {
  const ready = await fixture();
  const { store, engine, employee, add, segment } = ready;

  const body = "项目配置核对结果\n" + "测试脚本使用 tsx，入口为 package.json。".repeat(20);
  const claim = "当前项目的测试入口使用 tsx 执行 TypeScript 测试。";
  const wrong = "库存页只有四个筛选器。";
  const requests: any[] = [];
  const judges: string[] = [];
  const config = await store.get<any>("config", {});
  await store.put("config", { ...config, scenes: { ...config.scenes, audit: ["p/light", "p/code"] } });
  let main = 0, available = false;
  try {
    engine.providers.chat = async (_model, _system, rows, _defs, _signal, _emit, _key, _cache, _defer, _scope, scene) => {
      if (scene === "delivery-review") {
        const input = fixturePacket(rows[0].text!);
        requests.push(input);
        judges.push(_model.selection);
        if (!available) throw new DOMException("deadline", "TimeoutError");
        return { role: "assistant", text: fixtureReview(rows[0].text!, { passed: true, basis: "receipts",
          refs: [input.receipts[0].ref], missing: [], approvedMemories: [input.memoryCandidates[0].id, "invented"] }) };
      }
      switch (++main) {
        case 1: return call("read", "read", { path: process.cwd() + "/package.json" });
        case 2: return call("memory", "memory_propose", { claim, memoryKind: "environment", evidence: "package.json scripts.test" });
        case 3: return call("wrong", "memory_propose", { claim: wrong });
        case 4: return { ...call("submit", "task_complete", { evidence: "已读取 package.json", summary: "已核对" }), model: "p/light", text: body };
        case 5: return call("retry", "task_complete", { evidence: "已读取 package.json", summary: "已核对" });
        default: throw Error("unbounded retry");
      }
    };
    const chat = await employee.chat("owner");
    const task = await segment(await add("核对项目测试命令，给出说明"));
    const rows = await store.messages(task.workSession);
    assert.equal(task.status, "waiting", JSON.stringify(rows.slice(-3).map(r => r.text?.slice(0, 240))));
    assert.equal(main, 4);
    assert.equal(requests.length, 2);
    assert.deepEqual(judges, ["p/light", "p/light"]);
    const auditRow = rows.find(r => r.name === "task_complete")!;
    assert.deepEqual(auditRow.diagnostics?.deliveryReview?.map(a => [a.model, a.retry, a.outcome]), [
      ["p/light", false, "upstream_timeout"], ["p/light", true, "upstream_timeout"],
    ]);
    assert(!auditRow.text?.includes("p/light"));
    assert.equal(redactMessageForViewer(auditRow, false).diagnostics, undefined);
    assert.equal(redactMessageForViewer(auditRow, true).diagnostics?.deliveryReview?.length, 2);
    assert(!JSON.stringify(auditRow.diagnostics).includes(claim));
    assert.equal(requests[0].memoryCandidates.length, 2);
    assert.equal(requests[0].proposal.body, body);
    assert(!rows.some(r => r.name === "task_wait"));
    assert.equal(rows.filter(r => r.name === "task_complete" && r.error).length, 1);
    assert.equal((await employee.taskDetail(task.id))?.partialReport?.text, body);
    assert.equal(task.waitingAssist?.reviewDraft, true);
    const [draft] = (await store.messages(chat.id)).filter(m => m.deliveryVersion);
    assert.equal(draft?.deliveryVersion?.status, "unavailable");
    assert.equal(draft?.deliveryVersion?.id, task.deliveryVersions?.[0].id);
    assert(!draft.text?.includes(body));
    assert.equal(task.waitingAssist?.quickActions?.[0].reply, "重试复核");
    assert.equal(task.nextCheckAt, 0);
    assert(!task.deliverable);
    assert(!(await employee.state()).memories.some(m => [claim, wrong].includes(m.claim)));
    available = true;
    await employee.control({ action: "answer", id: task.id, text: "重试复核" });
    const state = await employee.state();
    assert.equal(state.tasks.length, 1);
    assert.equal(state.tasks[0].id, task.id);
    assert.equal(state.tasks[0].status, "queued");
    assert.equal(state.tasks[0].workSession, task.workSession);
    const echo = (await store.messages(chat.id)).findLast(m => m.role === "user")!;
    assert.equal(echo.text, "重试复核");
    assert.equal(echo.taskControlEcho, true);
    assert.equal(echo.topicTaskId, task.id);
    assert.equal(echo.quote?.seq, draft.seq);
    const worker = engine.providers.chat;
    const inputs: string[] = [];
    engine.providers.chat = async (_model, _system, messages) => {
      inputs.push(...messages.filter(m => m.role === "user").map(m => m.text || ""));
      return { role: "assistant", text: "我在。" };
    };
    await engine.run(chat.id, { role: "user", actorId: "owner", text: "在吗？" });
    assert(inputs.some(text => text.includes("在吗？")));
    assert(!inputs.some(text => text.includes("重试复核")));
    engine.providers.chat = worker;
    const done = await segment(task);
    assert.equal(done.status, "done");
    assert.equal(done.revision, task.revision);
    assert.equal(done.deliverable, body);
    assert.equal(done.reviewHold, undefined);
    assert.equal(done.deliveryVersions?.length, 1);
    assert.equal(done.deliveryVersions?.[0].status, "final");
    assert.deepEqual((await store.messages(chat.id)).filter(m => m.deliveryVersion).map(m => m.deliveryVersion?.id),
      [draft.deliveryVersion?.id, draft.deliveryVersion?.id]);
    assert.equal(requests.length, 3);
    assert.equal(main, 5);
    const stored = (await employee.state()).memories;
    assert(stored.some(m => m.claim === claim && m.status === "active" && m.provenance?.validatedAt));
    assert(!stored.some(m => m.claim === wrong));
  } finally { await engine.close(); await store.close(); }
});

test("repeated evidence refusals pause with a draft, new work resets the streak and manual repair stays unapproved", { timeout: 15000 }, async () => {
  const ready = await fixture();
  const { store, engine, employee, add, segment } = ready;

  const body = "项目核查结果。".repeat(70);
  let main = 0, approved = false, reviews = 0;
  const gaps = ["缺少测试结果", "补充原文", "核对表头", "核对来源", "缺少抓取时间"];
  try {
    engine.providers.chat = async (_model, _system, rows, _defs, _signal, _emit, _key, _cache, _defer, _scope, scene) => {
      if (scene === "delivery-review") {
        reviews++;
        const input = fixturePacket(rows[0].text!);
        return { role: "assistant", text: fixtureReview(rows[0].text!, { passed: approved, basis: "receipts",
          refs: [input.receipts[0].ref], missing: approved ? [] : gaps }) };
      }
      main++;
      if (main === 1 || main === 4) return call("read" + main, "read", { path: process.cwd() + (main === 1 ? "/package.json" : "/tsconfig.json") });
      if (main === 7) return { role: "assistant", text: "待补证" }; // automatic recovery starts a new run
      if (main > 11) throw Error("unbounded repair");
      return { ...call("complete" + main, "task_complete", { evidence: "配置已读取", summary: "已核对" }),
        model: "p/light", text: main === 2 ? body : "" };
    };
    const chat = await employee.chat("owner");
    const recovered = await segment(await add("核查项目配置并给出报告"));
    assert.equal(recovered.reviewFailures?.count, 1);
    assert.equal(recovered.reviewFailures?.repeats, 1);
    assert.equal(reviews, 2);
    const task = await segment(recovered);
    assert.equal(task.status, "review_paused");
    assert.equal(main, 10);
    assert.equal(reviews, 3);
    assert.equal(task.reviewFailures?.count, 2);
    assert.equal(task.reviewFailures?.repeats, 2);
    assert.match(task.waiting!, /重复提交/);
    assert(!task.waitingAssist?.quickActions);
    const notices = (await store.messages(chat.id)).filter(m => m.tasks?.some(t => t.id === task.id) && m.taskNoticeId);
    assert.equal(notices.length, 1, JSON.stringify(notices));
    assert(notices[0].progress && !notices[0].delivery);
    assert.match(notices[0].text!, /核查已暂停.*无需回复/);
    assert.doesNotMatch(notices[0].text!, /需要你处理|继续补证/);
    assert(!task.attentionSeq && !task.nextCheckAt);
    assert.match(task.waiting!, /\*\*待核查项\*\*\n\n1\. 缺少测试结果/);
    assert.match(task.waiting!, /\n5\. 缺少抓取时间/);
    const old = await employee.partialReport({ ...task, waiting: "连续三次复核未通过，未收到新的有效回执。待核查项包括缺少测试结果" });
    assert.match(old?.reviewMessage || "", /\n5\. 缺少抓取时间/);
    assert.equal(old?.text, body);
    assert.equal((await employee.taskDetail(task.id))?.partialReport?.text, body);
    assert(!task.deliverable);
    await employee.control({ action: "answer", id: task.id, text: "继续补证" });
    const resumed = employee.task(await employee.state(), task.id);
    assert(!resumed.approvedPartial);
    assert(!resumed.reviewFailures);
    assert.equal(resumed.revision, task.revision);
    approved = true;
    const done = await segment(task);
    assert.equal(done.status, "done");
    assert.equal(done.deliverable, body);
    assert.equal(reviews, 4);
  } finally { await engine.close(); await store.close(); }
});

// Two independent originals, six verified fields and six awaiting inspection.
function inventoryTurn(turn: number) {
  if (turn === 1) return call("pkg", "read", { path: process.cwd() + "/package.json" });
  if (turn === 2) return call("ts", "read", { path: process.cwd() + "/tsconfig.json" });
  const values = ["vega", "private", "module", "ES2023", "Bundler", "DOM.Iterable",
    "strict", "skipLibCheck", "resolveJsonModule", "esModuleInterop", "allowJs", "noEmit"];
  const items = values.map((evidence, index) => index < 6 || turn === 5
    ? { id: evidence, status: "verified", evidence } : { id: evidence });
  if (turn === 3 || turn === 5) return call("items-" + turn, "task_brief", {
    op: "coverage", items, ...(turn === 5 && { review: "对照两份配置文件反向查漏" }),
  });
}

test("a half-finished broad inventory triggers no audit, final sees both original receipts", { timeout: 15000 }, async () => {
  const ready = await fixture();
  const { store, engine, add, segment } = ready;

  const routes: string[] = [];
  const limits: number[] = [];
  const config = await store.get<any>("config", {});
  config.provider.p.models.light.limit.output = 32000;
  await store.put("config", config);
  let main = 0, scanned = false;
  const prefixes = new Set<string>();
  try {
    engine.providers.chat = async (_model, system, rows, defs, _signal, _emit, _id, key, _defer, _scope, scene) => {
      if (scene === "delivery-precheck" || scene === "delivery-review") {
        const input = fixturePacket(rows[0].text!);
        limits.push(_model.maxOutputTokens);
        routes.push(String(scene) + "/" + String(key).split(":")[0]);
        assert.equal(defs.length, 0);
        scanned = main === 6 && !system.includes("verifiedRefs") && !("prechecked" in input) && !("finalCheck" in input) &&
          input.mainCoverage?.verified === 12 && ["vega", "strict"].every(id => input.receipts.some((r: any) => r.covers?.some((c: any) => c.id === id)));
        return approveTestReceipts(rows);
      }
      prefixes.add(JSON.stringify([system, key, defs]));
      const progress = inventoryTurn(++main);
      if (progress) return progress;
      if (main === 4) {
        await new Promise(resolve => setTimeout(resolve, 3300));
        assert.deepEqual(routes, []);
        return call("notes", "task_brief", { op: "read" });
      }
      if (main === 6) return completed(rows);
      throw Error("unexpected extra turn");
    };
    const task = await segment(await add("盘点两份配置文件中的十二项设置"));
    const messages = await store.messages(task.workSession);
    assert.equal(task.status, "done");
    assert(scanned);
    assert.deepEqual(routes, ["delivery-review/audit"]);
    assert.deepEqual(limits, [32000]);
    assert.equal(prefixes.size, 1);
    assert.equal(messages.filter(r => r.role === "user").length, 1);
    const diagnostics = messages.find(r => r.name === "task_complete")?.diagnostics;
    assert(diagnostics && !("asyncPrecheck" in diagnostics));
    const notes = messages.find(r => r.name === "task_brief" && r.callId === "notes");
    assert(notes && !notes.text?.includes("异步预审进度"));
    assert.equal(diagnostics.deliveryReview?.length, 1);
    assert.equal(diagnostics.deliveryReview[0].outcome, "received");
  } finally { await engine.close(); await store.close(); }
});

test("a long step report stays available without a model review until submission", {timeout: 15000}, async () => {
  const ready = await fixture();
  const { store, engine, add, segment } = ready;
  const calls: string[] = [];
  let turn = 0;
  try {
    engine.providers.chat = async (_model, _system, rows, _defs, _signal, _emit, _id, _key, _defer, _scope, scene) => {
      if (scene === "delivery-precheck" || scene === "delivery-review") {
        calls.push(scene);
        return approveTestReceipts(rows);
      }
      turn++;
      if (turn <= 2) return inventoryTurn(turn)!;
      if (turn === 3) {
        const refs = rows.filter(r => r.name === "read" && r.role === "tool").map(r => "main#" + r.seq);
        return call("report", "task_progress", {
          message: "两份配置已整理", plan: [{ content: "核实配置", status: "completed" }],
          stepOutput: { step: 1, text: refs.join(" ") + "\n" + "核对 package.json 的 vega 和 tsconfig.json 的 ES2023。".repeat(145) },
        });
      }
      if (turn === 4) {
        await new Promise(resolve => setTimeout(resolve, 3300));
        assert.deepEqual(calls, []);
        return completed(rows);
      }
      throw Error("unexpected extra turn");
    };
    const task = await segment(await add("核对两份配置并给出独立的步骤报告"));
    assert.equal(task.status, "done");
    assert(task.stepOutputs?.[0]?.text?.length > 6000);
    assert.deepEqual(calls, ["delivery-review"]);
  } finally { await engine.close(); await store.close(); }
});

test("a long browser phase report goes directly to the final audit with its coverage intact", { timeout: 20000 }, async () => {
  const ready = await fixture();
  const { store, engine, add, segment } = ready;

  const urls = ["https://example.test/a", "https://example.test/b"];
  const inputs: any[] = [], finals: any[] = [];
  let main = 0, turn = 0, delivered = false;
  (engine as any).chromeFor = async () => ({
    execute: async (_session: string, _cwd: string, a: any) => {
      const tab = a.tab || (a.url === urls[0] ? "A" : "B");
      return { tab, url: tab === "A" ? urls[0] : urls[1], text: tab + " active 1214" };
    },
  });
  try {
    engine.providers.chat = async (model, _system, rows, _defs, _signal, _emit, _id, _cache, _defer, _scope, scene) => {
      if (scene === "delivery-precheck") {
        inputs.push(fixturePacket(rows[0].text!));
        return approveTestReceipts(rows);
      }
      if (scene === "delivery-review") {
        finals.push(fixturePacket(rows[0].text!));
        return approveTestReceipts(rows);
      }
      if (model.selection === "p/vision") {
        if (++turn === 1) return call("openA", "browser_tabs", { action:"open", url:urls[0] });
        if (turn === 2) {
          assert.equal(inputs.length, 0);
          return call("coverA", "task_brief", { op:"coverage", items:[{ id:"A", status:"verified", evidence:"A active 1214" }] });
        }
        if (turn === 3) {
          return call("openB", "browser_tabs", { action:"open", url:urls[1] });
        }
        if (turn === 4) return call("coverB", "task_brief", { op:"coverage",
          items:[{ id:"B", status:"verified", evidence:"B active 1214" }], review:"独立核对两页" });
        return { role:"assistant", text:"records ".repeat(800) + "\n| A and B | 1214 |" };
      }
      if (++main === 1) return call("browse", "delegate", { task:"核对两页", scene:"computer", scope:"versions", coverage:true });
      delivered ||= rows.some(m => m.text?.includes("| A and B | 1214 |"));
      if (main === 2) {
        await new Promise(resolve => setTimeout(resolve, 3300));
        assert.equal(inputs.length + finals.length, 0);
        return verified();
      }
      if (main < 6) return completed(rows);
      throw Error("Unexpected turn");
    };
    const task = await segment(await add("核对两个页面的版本"));
    assert.equal(task.status, "done");
    assert.equal(inputs.length, 0);
    assert(delivered);
    assert.equal(finals.length, 1);
    assert.equal(finals[0].phases[0].coverage.verified, 2);
    assert.equal(finals[0].prechecked, undefined);
    for (const id of ["A", "B"])
      assert(finals[0].receipts.some((p: any) => p.covers?.some((c: any) => c.id === id)));
  } finally { await engine.close(); await store.close(); }
});

test("the worker can shorten a reply repeatedly without publishing interim versions or replaying work", { timeout: 15000 }, async () => {
  const { store, engine, employee, add, segment } = await fixture();
  const evidence = "模拟核查记录，配置中测试使用 tsx。".repeat(12);
  const replies = [165, 146, 126, 108].map(n => "测试命令使用 tsx。".padEnd(n, "详"));
  const packets: any[] = [];
  const feedback: string[] = [];
  let turn = 0;
  try {
    engine.providers.chat = async (_model, _sys, rows, _defs, _signal, _emit, _key, _cache, _defer, _scope, scene) => {
      if (scene === "delivery-review") {
        packets.push(fixturePacket(rows[0].text!));
        return approveTestReceipts(rows);
      }
      if (++turn === 1) return call("read", "read", { path: process.cwd() + "/package.json" });
      if (turn > replies.length + 1) throw Error("unexpected extra submission");
      if (turn > 2) feedback.push(rows.findLast(r => r.name === "task_complete")?.text || "");
      return call("submit" + turn, "task_complete", { evidence, summary: replies[turn - 2], deliverableRefs: [] });
    };
    const done = await segment(await add("读取配置并解释测试命令。回复不超过 120 字。"));
    assert.equal(done.status, "done");
    assert.equal(feedback.length, 3);
    for (const text of feedback) assert.match(text, /delivery_reply_too_long.*目标 108 字/s);
    assert.equal(packets.length, 1);
    assert.equal(packets[0].proposal.evidence, evidence);
    assert.match(packets[0].replyGuide, /120 字/);
    assert.equal(done.completion, evidence);
    assert.equal(done.replyRepair, undefined);
    assert.equal(done.reviewFailures, undefined);
    assert.equal(done.deliveryVersions?.length, 1);
    const version = await employee.deliveryVersion(done.id, done.deliveryVersions![0].id);
    assert(version && "text" in version);
    assert.equal(version.text, replies.at(-1));
    assert.equal((await store.messages(done.workSession!)).filter(m => m.name === "read").length, 1);
  } finally { await engine.close(); await store.close(); }
});

test("an empty thinking-only response gets one recovery with no change to the primary audit scene", { timeout: 15000 }, async () => {
  const ready = await fixture();
  const { store, engine, employee, add, segment } = ready;

  const config = await store.get<any>("config", {});
  config.provider.p.models.code.reasoning = true;
  config.provider.p.models.code.options = { reasoningEffort: "high" };
  config.scenes.audit = ["p/code"];
  await store.put("config", config);
  let main = 0;
  const efforts: string[] = [];
  const body = "复核测试命令\n" + "配置文件中测试使用 tsx。".repeat(30);
  try {
    engine.providers.chat = async (model, _sys, rows, _defs, _signal, emit, _key, _cache, _defer, _scope, scene) => {
      if (scene === "delivery-review") {
        assert.equal(model.selection, "p/code");
        efforts.push(model.options.reasoningEffort);
        if (efforts.length === 2) assert.match(rows[1].text!, /直接按规定格式输出结论/);
        if (efforts.length === 1) {
          emit?.("thinking_delta", "internal");
          throw new ProviderError("empty", 0, "empty", { emptyKind: "silent_thinking", outputTokens: 30000 });
        }
        return approveTestReceipts(rows);
      }
      if (++main === 1) return call("read", "read", { path: process.cwd() + "/package.json" });
      if (main === 2) return { ...call("submit", "task_complete", { evidence: "已读取配置", summary: "已核对" }), model: "p/light", text: body };
      throw Error("unexpected model retry");
    };
    const done = await segment(await add("读取配置并解释测试命令"));
    assert.equal(done.status, "done");
    assert.deepEqual(efforts, ["high", "high"]);
    const attempts = (await store.messages(done.workSession!)).find(r => r.name === "task_complete")?.diagnostics?.deliveryReview;
    assert.equal(attempts?.[0].failure, "silent_thinking");
    assert.equal(attempts?.[1].emptyRecovery, true);
    assert.equal(attempts?.[1].verdict, "passed");
    assert.equal((await store.get<any>("config", {})).provider.p.models.code.options.reasoningEffort, "high");
    assert.equal(main, 2);
  } finally { await engine.close(); await store.close(); }
});

test("a reasoning-only audit switches once, retains the packet and saves both outcomes on an outage", { timeout: 15000 }, async () => {
  const { store, engine, employee, add, segment } = await fixture();
  const config = await store.get<any>("config", {});
  Object.assign(config.scenes, { audit: ["p/failed"], audit_backup: ["p/code"] });
  Object.assign(config.provider.p.models.code, { reasoning: true, options: { reasoningEffort: "high" } });
  await store.put("config", config);
  const body = "配置核对报告\n" + "该项目的测试入口使用 tsx。".repeat(30);
  try {
    for (const available of [true, false]) {
      let main = 0, packet = "";
      const judges: string[] = [];
      engine.providers.chat = async (model, _sys, rows, _defs, _signal, emit, _key, _cache, _defer, _scope, scene) => {
        if (scene === "delivery-review") {
          judges.push(model.selection);
          if (model.selection === "p/failed") {
            assert.equal(rows.length, 1);
            packet = rows[0].text!;
            emit?.("thinking_delta", "private thought");
            emit?.("review_finish", "stop");
            throw new ProviderError("private message", 0, "empty", { emptyKind: "silent_thinking", outputTokens: 30000 });
          }
          assert.equal(rows[0].text, packet);
          assert.match(rows[1].text!, /直接按规定格式输出结论/);
          assert.equal(model.options.reasoningEffort, "high");
          if (available) return approveTestReceipts(rows);
          emit?.("review_usage", 0);
          return { role: "assistant", text: "" };
        }
        if (++main === 1) return call("read", "read", { path: process.cwd() + "/package.json" });
        if (main === 2) return { ...call("submit", "task_complete", { evidence: "已读取配置", summary: "已核对" }), model: "p/light", text: body };
        throw Error("unexpected model retry");
      };
      const task = await segment(await add("读取配置并解释测试命令 " + available));
      assert.deepEqual(judges, ["p/failed", "p/code"]);
      assert.equal(task.status, available ? "done" : "waiting");
      const attempt = (await store.messages(task.workSession!)).find(r => r.name === "task_complete")!.diagnostics!.deliveryReview!;
      assert.equal(attempt[0].outputTokens, 30000);
      assert.equal(attempt[0].finishReason, "stop");
      assert.equal(attempt[1].backup, true);
      assert.equal(attempt[1].emptyRecovery, true);
      if (available) assert.equal(attempt[1].verdict, "passed");
      else {
        assert.equal(attempt[1].outputTokens, 0);
        assert.match(task.waiting!, /主模型.*仅返回推理.*备用模型.*未返回正文/);
        assert.doesNotMatch(JSON.stringify([task.waiting, attempt]), /private/);
        assert.doesNotMatch(task.waiting!, /p\/failed|p\/code/);
        assert.equal((await employee.taskDetail(task.id))?.partialReport?.text, body);
      }
    }
  } finally { await engine.close(); await store.close(); }
});

test("only an explicit authorized close of a review hold stops it and keeps its draft undelivered", async () => {
  const ready = await fixture();
  const { store, engine, employee, add, segment } = ready;

  const body = "核对报告\n" + "测试入口包含 tsx。".repeat(40);
  try {
    let main = 0;
    engine.providers.chat = async (_model, _system, _rows, _defs, _signal, _emit, _key, _cache, _defer, _scope, scene) => {
      if (scene === "delivery-review") throw new ProviderError("empty", 0, "empty", { emptyKind: "silent_thinking" });
      if (++main % 2 === 1) return call("read", "read", { path: process.cwd() + "/package.json" });
      return { ...call("submit", "task_complete", { evidence: "已读取配置", summary: "已核对" }), model: "p/light", text: body };
    };
    for (const action of ["answer", "resume"]) {
      const held = await segment(await add("核对配置 " + action));
      assert.equal(held.status, "waiting");
      assert.equal((await employee.taskDetail(held.id))?.partialReport?.text, body, JSON.stringify(held.reviewHold));
      const stop = { action, id: held.id, text: "关闭任务吧" };
      await assert.rejects(employee.control(stop, undefined, false, undefined, { source: "model_chat" }), /控制权限/);
      await assert.rejects(employee.control(stop, undefined, false, undefined, { source: "ui_control", canStopReview: false }), /控制权限/);
      assert.equal((await employee.findTask(held.id))?.status, "waiting");
      const result = await employee.control(stop);
      assert.equal(result.status, "stopped");
      const stopped = (await employee.taskDetail(held.id))!;
      assert.equal(stopped.status, "stopped");
      assert.equal(stopped.partialReport?.text, body);
      assert(!stopped.deliverable);
      assert.equal(stopped.revision, held.revision);
      assert.equal(stopped.nextCheckAt, 0);
    }
    const other = await segment(await add("核对配置，保持任务"));
    await employee.control({ action: "answer", id: other.id, text: "不要关闭任务，继续检查" });
    assert.equal((await employee.findTask(other.id))?.status, "queued");
    assert.equal(main, 6);
  } finally { await engine.close(); await store.close(); }
});

test("the final audit keeps configured effort and never rotates to another judge", { timeout: 15000 }, async () => {
  const ready = await fixture();
  const { store, engine, add, segment } = ready;

  const config = await store.get<any>("config", {});
  config.provider.p.models.code.reasoning = true;
  config.provider.p.models.code.options = { reasoningEffort:"high" };
  config.scenes.audit = ["p/code", "p/failed"];
  await store.put("config", config);
  const attempts: unknown[] = [];
  let main = 0;
  try {
    engine.providers.chat = async (model, _system, rows, _defs, _signal, _emit, _key, _cache, _defer, _scope, scene) => {
      if (scene === "delivery-precheck" || scene === "delivery-review") {
        attempts.push([scene, model.selection, model.options.reasoningEffort, model.maxOutputTokens]);
        if (model.selection === "p/code") throw Error("unavailable");
        return approveTestReceipts(rows);
      }
      const progress = inventoryTurn(++main);
      if (progress) return progress;
      if (main === 4) {
        return call("notes", "task_brief", { op:"read" });
      }
      if (main === 6) return completed(rows);
      throw Error("unexpected extra turn");
    };
    const task = await segment(await add("盘点两份配置文件中的十二项设置"));
    assert.equal(task.status, "waiting");
    assert.deepEqual(attempts, [
      ["delivery-review", "p/code", "high", 8192],
    ]);
    assert.equal((await store.get<any>("config", {})).provider.p.models.code.options.reasoningEffort, "high");
  } finally { await engine.close(); await store.close(); }
});

test("busy specialist followup acknowledgement is text only in provider view", { timeout: 60000 }, async t => {
  const ready = await fixture();
  const { store, engine, employee, segment } = ready;
  const cwd = await mkdtemp(join(tmpdir(), "vega-busy-phase-"));
  await writeFile(join(cwd, "package.json"), '{"name":"fixture"}');
  let release!: () => void, started!: () => void;
  const barrier = new Promise<void>(r => release = r);
  const running = new Promise<void>(r => started = r);
  let main = 0;
  let captured = false;
  try {
    engine.providers.chat = async (model, _system, prompt, defs, signal, _emit, id, _cache, _defer, _scope, scene) => {
      if (scene === "delivery-review") return approveTestReceipts(prompt);
      if (model.selection === "p/vision") {
        started();
        await waitForFixtureSignal(barrier, t.signal, signal);
        if (!prompt.some(m => m.name === "read")) return call("read-busy", "read", { path: join(cwd, "package.json") });
        return { role: "assistant", text: "已检查包定义" };
      }
      const raw = await store.messages(id!);
      if (++main === 1) return call("busy", "delegate", { scene: "ui_polish", task: "检查包定义", continueWork: true });
      if (main === 2) {
        await waitForFixtureSignal(running, t.signal, signal);
        const work = raw.find(m => m.role === "tool" && m.callId === "busy")?.phaseWork;
        assert(work);
        return call("queued", "send_message", { target: work.id, message: "补充检查包名", continueWork: true });
      }
      if (main === 3) {
        const persisted = raw.find(m => m.role === "tool" && m.callId === "queued");
        assert.equal(JSON.parse(persisted!.text!).status, "queued_message");
        assert(!persisted!.phaseWork, "busy steer must not create a recovery work record");
        const shown = prompt.find(m => m.role === "tool" && m.callId === "queued");
        assert.match(shown!.text!, /status: queued_message/);
        assert.match(shown!.text!, /workId: w/);
        assert(!shown!.text!.includes('"status":'));
        captured = true;
        release();
      }
      if (!raw.some(m => m.role === "user" && m.phaseWork)) return { role: "assistant", text: "等待专家" };
      if (!raw.some(m => m.callId === "busy-done")) return call("busy-done", "task_complete", { summary: "已核对包定义", evidence: "已读取 package.json", deliverableRefs: [] });
      assert(main < 10);
      return completed(raw);
    };
    const created = await employee.execute("", { action: "add", kind: "todo", text: "检查包定义", profile: "lightweight", workKind: "coding", cwd });
    const job = await segment(employee.task(await employee.state(), created.value.id));
    assert(captured, JSON.stringify((await store.messages(job.workSession)).slice(-3)));
  } finally {
    await engine.close(); await store.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("long delivery uses a read-only multi-turn audit without exposing review commands to the coordinator", { timeout:15000 }, async () => {
  const { engine, store, add, segment } = await fixture();
  let main = 0;
  const packets: { system:string; roles:string[]; messages:string[]; cache?:string; tools:number }[] = [];
  const body = "配置文件使用 tsx。".repeat(1700) + "报告结尾";
  try {
    engine.providers.chat = async (_model, system, rows, defs, _signal, _emit, _key, cache, _defer, _scope, scene) => {
      if (scene === "delivery-review") {
        packets.push({system, roles:rows.map(m=>m.role), messages:rows.map(m=>m.text!), cache, tools:defs.length});
        const packet = fixturePacket(rows[0].text!);
        if (packet.section.index === 1 && rows.length === 1)
          return { role:"assistant", text:"READ P2 0" };
        return approveTestReceipts(rows);
      }
      if (++main === 1) return call("read", "read", { path:process.cwd()+"/package.json" });
      if (main === 2) return { ...call("submit", "task_complete", {evidence:"已读取配置", summary:"已核对"}), model:"p/light", text:body };
      throw Error("unexpected retry");
    };
    const task = await segment(await add("读取配置并解释测试命令"));
    assert.equal(task.status,"done");
    assert.equal(packets.length,3);
    const follow = packets.find(p => p.roles.length === 3)!;
    assert.deepEqual(follow.roles,["user","assistant","user"]);
    assert.equal(follow.messages[1],"READ P2 0");
    assert.match(follow.messages[2],/报告结尾/);
    assert(packets.every(p => p.system.includes("只读复核会话") && !p.tools && p.cache === follow.cache));
    assert(packets.some(p => p.roles.length === 1 && p.messages[0] === follow.messages[0]));
    assert(!(await store.messages(task.workSession!)).some(m => m.text?.includes("READ P2 0")));
  } finally { await engine.close(); await store.close(); }
});

test("real worker receives a ready expert result after a nonexecuted late message, without replay", {timeout:30000}, async t=>{
  const {engine,store,employee,add,segment}=await fixture();
  await employee.updateProfile(p=>{p.deliveryReviewEnabled=false;});
  let firstReady!:()=>void,start!:()=>void,release!:()=>void;
  const returned=new Promise<void>(r=>firstReady=r), started=new Promise<void>(r=>start=r), held=new Promise<void>(r=>release=r);
  // Observe the real queue append, not a delay or simulated tool result.
  const finish=(AsyncCoordinator.prototype as any).finish;
  t.mock.method(AsyncCoordinator.prototype as any,"finish",function(this:AsyncCoordinator,...args:any[]){
    finish.apply(this,args);firstReady();
  });
  let main=0,childRuns=0;
  try{
    engine.providers.chat=async(model,_system,_prompt,_defs,signal,_emit,id,_cache,_defer,_scope,scene)=>{
      assert.notEqual(scene,"delivery-review");
      if(model.selection==="p/vision"){
        childRuns++;start();
        await waitForFixtureSignal(held,t.signal,signal);
        return {role:"assistant",text:"[BLOCKED] 真实专家结束，此处未执行外部操作。"};
      }
      const rows=await store.messages(id!);
      switch(++main){
        case 1:return call("open-expert","delegate",{scene:"computer",scope:"one",task:"只读核对页面",continueWork:true});
        case 2:{
          await waitForFixtureSignal(started,t.signal,signal);
          release();
          await waitForFixtureSignal(returned,t.signal,signal);
          const work=rows.find(r=>r.callId==="open-expert"&&r.role==="tool")!.phaseWork!;
          assert(work);
          return call("late","send_message",{target:work.id,message:"再核对一下"});
        }
        case 3:{
          const deferred=rows.find(r=>r.callId==="late")!;
          const real=rows.find(r=>r.role==="user"&&r.phaseWork)!;
          assert(deferred&&!deferred.error&&!deferred.phaseWork&&!isSuccessfulObservation(deferred,true));
          assert.equal(JSON.parse(deferred.text!).status,"result_ready");
          assert.equal(JSON.parse(deferred.text!).executed,false);
          assert(real.seq!>deferred.seq!);
          assert.equal(rows.filter(r=>r.role==="user"&&r.phaseWork).length,1);
          assert.equal(childRuns,1);
          return call("wait","task_wait",{checkpoint:"已有结果，等人工决定",delayMinutes:5});
        }
        default:throw Error("unexpected extra turn "+main);
      }
    };
    const task=await segment(await add("检查指定页面"));
    assert.equal(task.status,"deferred",JSON.stringify((await store.messages(task.workSession!)).slice(-3)));
    assert.equal(main,3);assert.equal(childRuns,1);assert(!task.completion);
  }finally{release();await engine.close();await store.close();}
});

for(const mode of ["result","steer","cancel","coding"] as const) test("task completion waits on a real expert event and never replays: "+mode,{timeout:30000},async t=>{
  const {engine,store,employee,add,segment}=await fixture();
  await employee.updateProfile(p=>{p.deliveryReviewEnabled=false;});
  let start!:()=>void,release!:()=>void,waiting!:()=>void;
  const started=new Promise<void>(r=>start=r),held=new Promise<void>(r=>release=r),entered=new Promise<void>(r=>waiting=r);
  const originalWait=AsyncCoordinator.prototype.wait;
  // Signal when the production coordinator actually installed its wake callback.
  t.mock.method(AsyncCoordinator.prototype,"wait",function(this:AsyncCoordinator,state:any,signal:AbortSignal){
    const pending=originalWait.call(this,state,signal);
    if(this.busy&&state.wakeBackground)waiting();
    return pending;
  });
  let main=0,childRuns=0,rootId="";
  let running:Promise<Task>|undefined;
  const steer="新要求：先暂停当前任务，不要提交此前的结果";
  try{
    engine.providers.chat=async(model,_system,_prompt,_defs,signal,_emit,id,_cache,_defer,_scope,scene)=>{
      assert.notEqual(scene,"delivery-review");
      if(model.selection==="p/vision"){
        childRuns++;start();
        await waitForFixtureSignal(held,t.signal,signal);
        return {role:"assistant",text:"[BLOCKED] 专家已结束，未执行外部操作。"};
      }
      rootId=id!;
      switch(++main){
        case 1:return call("busy-delegate","delegate",{scene:"computer",scope:"page",task:"查询页面",continueWork:true});
        case 2:
          await waitForFixtureSignal(started,t.signal,signal);
          return call("premature","task_complete",{summary:"不应交付的旧总结",evidence:"尚无回执",deliverableRefs:[]});
        case 3:{
          assert.notEqual(mode,"cancel","cancelled wait must not run another model");
          const rows=await store.messages(rootId);
          const pending=rows.find(r=>r.callId==="premature")!;
          assert(pending);
          assert.equal(Boolean(pending.error),mode==="coding","the existing coding gate refusal is not reclassified");
          const receipt=JSON.parse(pending.text!);
          assert.equal(receipt.code,mode==="coding"?"coding_verify_pending":"experts_pending");
          assert.equal(receipt.ok,false);assert.equal(receipt.executed,false);
          assert(!isSuccessfulObservation(pending,true));
          if(mode==="result"||mode==="coding") assert(rows.some(r=>r.role==="user"&&r.phaseWork&&r.seq!>pending.seq!));
          else {
            assert(rows.some(r=>r.role==="user"&&r.runtime==="steer"&&r.text===steer));
            assert(!rows.some(r=>r.role==="user"&&r.phaseWork),"user steer may wake before the expert finishes");
          }
          return call("new-decision","task_wait",{checkpoint:"按当前要求暂停",delayMinutes:5});
        }
        default:throw Error("unexpected polling model turn "+main);
      }
    };
    const task=await add("检索页面并据实际情况交付","lightweight",mode==="coding"?"coding":"general");
    running=segment(task);
    await waitForFixtureSignal(entered,t.signal);
    const before=await store.messages(rootId);
    const pending=before.find(r=>r.role==="tool"&&r.callId==="premature")!;
    assert(pending&&Boolean(pending.error)===(mode==="coding")&&JSON.parse(pending.text!).executed===false);
    const current=await employee.findTask(task.id);
    assert.equal(current?.status,"running");assert(!current?.completion);assert(!current?.deliverable);
    assert.equal(main,2);assert.equal(childRuns,1);
    assert.equal(typeof engine.active.get(rootId)?.wakeBackground,"function");
    if(mode==="result"||mode==="coding")release();
    else if(mode==="steer")engine.steer(rootId,{role:"user",text:steer,actorId:"owner"});
    else engine.cancel(rootId);
    const result=await running;
    const after=await store.messages(rootId);
    assert.equal(main,mode==="cancel"?2:3);
    assert.equal(childRuns,1);
    assert.equal(after.filter(r=>r.role==="tool"&&r.name==="task_complete").length,1);
    assert(!result.completion&&!result.deliverable);
    assert.notEqual(result.status,"done");
    const chat=await employee.chat("owner");
    assert(!(await store.messages(chat.id)).some(r=>r.delivery),"no premature user-facing report");
  }finally{
    if(rootId&&engine.active.has(rootId))engine.cancel(rootId);
    release();await running?.catch(()=>{});await engine.close();await store.close();
  }
});
