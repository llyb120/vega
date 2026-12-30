import test from "node:test";
import assert from "node:assert/strict";
import { Store } from "../server/core/store";
import { Vault } from "../server/core/vault";
import { Tools, detectPureLongSleepCommand } from "../server/core/tools";
import {
  ArgumentError, TASK_SUMMARY_RULE, BROWSER_TOOLS, CHROME_TOOL_DEFINITIONS, STANDALONE_TOOLS, checkArgs, completionInputError, employeeTools, toInternal, vaultTools, type ToolContext,
} from "../server/core/public-tools";
import { EMPLOYEE_DECISION_RULES, EMPLOYEE_TASK_RULES } from "../server/core/prompt";
import { MEMORY_CLAIM_MAX } from "../server/core/memory";
import { normalizeCompletionCoverage } from "../server/core/coverage-submission";

const all = (ctx: ToolContext) => [...employeeTools(ctx), ...vaultTools(ctx), ...CHROME_TOOL_DEFINITIONS];
const schemaOf = (name: string, ctx: ToolContext) => {
  const tool = all(ctx).find((t) => t.name === name);
  assert(tool, `${name} visible in ${JSON.stringify(ctx)}`);
  return tool.parameters;
};
const map = (name: string, args: any, ctx: ToolContext = { kind: "normal" }) => toInternal(name, checkArgs(schemaOf(name, ctx), args), ctx);
const task: ToolContext = { kind: "task" };
const chat: ToolContext = { kind: "chat" };

test("every public tool maps onto the unchanged internal executor arguments", () => {
  const cases: [string, any, any, ToolContext?][] = [
    ["browser_tabs", { action: "list", query: "jira" }, { operation: "browser_tabs", action: "list", query: "jira" }],
    ["browser_tabs", { action: "list", incognito: false }, { operation: "browser_tabs", action: "list", incognito: false }],
    ["browser_tabs", { action: "open", url: "https://a.test" }, { operation: "browser_tabs", action: "open", url: "https://a.test" }],
    ["browser_tabs", { action: "open", url: "https://a.test", incognito: true }, { operation: "browser_tabs", action: "open", url: "https://a.test", incognito: true }],
    ["browser_tabs", { action: "goto", tab: "C1", url: "https://a.test" }, { operation: "browser_tabs", action: "goto", tab: "C1", url: "https://a.test" }],
    ["browser_tabs", { action: "switch", tab: "C1" }, { operation: "browser_tabs", action: "switch", tab: "C1" }],
    ["browser_tabs", { action: "close", tab: "C1" }, { operation: "browser_tabs", action: "close", tab: "C1" }],
    ["browser_tabs", { action: "reload", tab: "C1" }, { operation: "browser_tabs", action: "reload", tab: "C1" }],
    ["browser_tabs", { action: "back", tab: "C1", view: false }, { operation: "browser_tabs", action: "back", tab: "C1", view: false }],
    ["browser_view", { tab: "C1", scope: "viewport", screenshot: false, maxItems: 3, maxTextChars: 60 },
      { operation: "browser_view", tab: "C1", scope: "viewport", screenshot: false, maxItems: 3, maxTextChars: 60 }],
    ["browser_view", { tab: "C1", zoom: { id: 2 } }, { operation: "browser_view", tab: "C1", zoom: { id: 2 } }],
    ["browser_view", { tab: "C1", zoom: { x: 0, y: 0, width: 100, height: 80 } }, { operation: "browser_view", tab: "C1", zoom: { x: 0, y: 0, width: 100, height: 80 } }],
    ["browser_act", { tab: "C1", screenshot: false, notes: "test", steps: [
      { op: "click", id: 1, clicks: 2 },
      { op: "type", id: 2, text: "hi", clear: true, submit: true },
      { op: "hover", x: 10, y: 20 },
      { op: "drag", x1: 1, y1: 2, x2: 30, y2: 40, durationMs: 240 },
      { op: "scroll", dy: 300, dx: 0 },
      { op: "press", key: "Enter" },
      { op: "dismiss" },
      { op: "wait", ms: 0 },
      { op: "upload", selector: "#f", files: ["a.png"] },
    ] }, {
      operation: "browser_act", tab: "C1", screenshot: false, notes: "test", steps: [
        { op: "click", id: 1, clicks: 2 },
        { op: "type", id: 2, text: "hi", clear: true, submit: true },
        { op: "hover", x: 10, y: 20 },
        { op: "drag", x1: 1, y1: 2, x2: 30, y2: 40, durationMs: 240 },
        { op: "scroll", dy: 300, dx: 0 },
        { op: "press", key: "Enter" },
        { op: "dismiss" },
        { op: "wait", ms: 0 },
        { op: "upload", selector: "#f", files: ["a.png"] },
      ],
    }],
    ["browser_act", { record: true, steps: [{ op: "click", id: 1 }] }, { operation: "browser_act", record: true, steps: [{ op: "click", id: 1 }] }],
    ["browser_video", { clips: ["clip-fa9120bc"] }, { operation: "browser_video", clips: ["clip-fa9120bc"] }],
    ["browser_eval", { tab: "C1", code: "1", view: false }, { operation: "browser_eval", tab: "C1", code: "1", view: false }],
    ["browser_eval", { tab: "C1", code: "document.title" }, { operation: "browser_eval", tab: "C1", code: "document.title" }],
    ["browser_download", { url: "https://a.test/proto.jpg", filename: "proto.jpg", waitMs: 5000 }, { operation: "browser_download", url: "https://a.test/proto.jpg", filename: "proto.jpg", waitMs: 5000 }],
    ["browser_debug", { kind: "console", tab: "C1", level: "error", limit: 50 }, { operation: "browser_debug", kind: "console", tab: "C1", level: "error", limit: 50 }],
    ["browser_debug", { kind: "network", tab: "C1", requestId: "r1" }, { operation: "browser_debug", kind: "network", tab: "C1", requestId: "r1" }],
    ["browser_debug", { kind: "downloads", since: 0 }, { operation: "browser_debug", kind: "downloads", since: 0 }],
    ["browser_experience", { action: "search", scope: "https://example.com", task: "*" }, { operation: "browser_experience", action: "search", scope: "https://example.com", task: "*" }],
    ["employee_status", {}, { action: "list" }],
    ["employee_status", { memoryQuery: "部署" }, { action: "list", query: "部署" }],
    ["employee_status", { taskId: "t1" }, { action: "list", id: "t1" }],
    ["employee_status", { dedupeKey: "tapd:1", status: "active" }, { action: "list", key: "tapd:1", status: "active" }],
    ["employee_status", { status: "all" }, { action: "list" }],
    ["employee_task_inspect", { taskId: "t1" }, { action: "inspect", id: "t1" }, chat],
    ["employee_task_inspect", { taskId: "t1", section: "search", query: "timeout" }, { action: "inspect", id: "t1", section: "search", query: "timeout" }, chat],
    ["employee_task_inspect", { taskId: "t1", section: "phases", phaseSession: "ps-1", phaseView: "evidence", offset: 0, limit: 2000 }, { action: "inspect", id: "t1", section: "phases", phaseSession: "ps-1", phaseView: "evidence", offset: 0, limit: 2000 }, task],
    ["employee_task_create", { instructions: "x", title: "明确标题", profile: "编码" }, { action: "add", kind: "todo", text: "x", title: "明确标题", profile: "编码" }],
    ["employee_task_create", { instructions: "x", chainTitle: "统一需求名" }, { action: "add", kind: "todo", text: "x", chainTitle: "统一需求名" }],
    ["employee_task_manage", { taskId: "t1", request: { command: "update", instructions: "new", title: "更新标题", profile: "轻量化", delayMinutes: 5 } }, { action: "update", id: "t1", text: "new", title: "更新标题", profile: "轻量化", nextCheckInMinutes: 5 }],
    ["employee_task_manage", { taskId: "t1", request: { command: "update", title: "仅改标题" } }, { action: "update", id: "t1", title: "仅改标题" }],
    ["employee_task_manage", { taskId: "t1", request: { command: "update", chainTitle: "新需求名" } }, { action: "update", id: "t1", chainTitle: "新需求名" }],
    ["employee_task_manage", { taskId: "t1", request: { command: "update", profile: "coding", runAt: null } }, { action: "update", id: "t1", profile: "coding" }],
    ["employee_task_create", { instructions: "do it", dedupeKey: "k", runAt: "2030-01-01 09:00" }, { action: "add", kind: "todo", text: "do it", key: "k", nextAt: "2030-01-01 09:00" }],
    ["employee_task_create", { instructions: "later", delayMinutes: 30, profile: "coding" }, { action: "add", kind: "todo", text: "later", nextCheckInMinutes: 30, profile: "coding" }],
    ["employee_task_create", { instructions: "now" }, { action: "add", kind: "todo", text: "now" }],
    ["employee_task_manage", { taskId: "t1", request: { command: "reschedule", runAt: "2030-01-01 09:00" } }, { action: "update", id: "t1", nextAt: "2030-01-01 09:00" }],
    ["employee_task_manage", { taskId: "t1", request: { command: "reschedule", delayMinutes: 60 } }, { action: "update", id: "t1", nextCheckInMinutes: 60 }],
    ["employee_task_manage", { taskId: "t1", request: { command: "set_profile", profile: "lightweight" } }, { action: "update", id: "t1", profile: "lightweight" }],
    ["task_reschedule", { delayMinutes: 120 }, { action: "update", id: "self", nextCheckInMinutes: 120 }, { ...task, taskId: "self" }],
    ["task_reschedule", { runAt: "2030-01-01 09:00" }, { action: "update", id: "self", nextAt: "2030-01-01 09:00" }, { ...task, taskId: "self" }],
    ["employee_task_manage", { taskId: "t1", request: { command: "cancel" } }, { action: "done", id: "t1" }],
    ["employee_task_manage", { taskId: "t1", request: { command: "resume" } }, { action: "resume", id: "t1" }, chat],
    ["employee_task_manage", { taskId: "t1", request: { command: "answer", answer: "yes" } }, { action: "answer", id: "t1", text: "yes" }, chat],
    ["employee_task_manage", { taskId: "t1", request: { command: "stop" } }, { action: "stop", id: "t1" }, chat],
    ["task_progress", { message: "m", title: "阶段确认标题", chainTitle: "统一需求名", plan: [{ content: "a", status: "completed" }] }, { action: "progress", text: "m", title: "阶段确认标题", chainTitle: "统一需求名", plan: [{ content: "a", status: "completed" }] }, task],
    ["task_request_approval", { request: "pay" }, { action: "ask", text: "pay" }, task],
    ["task_ask_user", { question: "code?" }, { action: "help", text: "code?" }, task],
    ["task_wait", { checkpoint: "job 1" }, { action: "defer", text: "job 1" }, task],
    ["task_wait", { checkpoint: "job 1", resumeAt: "2030-01-01 09:00" }, { action: "defer", text: "job 1", nextAt: "2030-01-01 09:00" }, task],
    ["task_wait", { checkpoint: "job 1", delayMinutes: 5 }, { action: "defer", text: "job 1", nextCheckInMinutes: 5 }, task],
    ["task_complete", { evidence: "ok", chainTitle: "收尾需求名", deliverableRefs: [] }, { action: "complete", text: "ok", chainTitle: "收尾需求名", deliverableRef: [] }, task],
    ["task_complete", { evidence: "ok", outlineReview: [{ requirement: "test", status: "met", evidence: "receipt" }] }, { action: "complete", text: "ok", outlineReview: [{ requirement: "test", status: "met", evidence: "receipt" }] }, task],
    ["task_complete", { outlineReviewRetry: "r1", outlineReview: [{ requirement: "later", status: "met", evidence: "receipt" }] }, { action: "complete", outlineReviewRetry: "r1", outlineReview: [{ requirement: "later", status: "met", evidence: "receipt" }] }, task],
    ["task_complete", { outlineReviewRetry: "r1", outlineReview: [{ changedStep: 1, status: "met", evidence: "receipt" }] }, { action: "complete", outlineReviewRetry: "r1", outlineReview: [{ changedStep: 1, status: "met", evidence: "receipt" }] }, task],
    ["memory_propose", { claim: "c", memoryKind: "convention" }, { action: "memory_propose", claim: "c", memoryKind: "convention" }, chat],
    ["memory_propose", { claim: "c", pinned: true, memoryKind: null }, { action: "memory_propose", claim: "c", pinned: true }, chat],
    ["memory_manage", { request: { command: "feedback", memoryId: "a", signal: "correction", claim: "new" } }, { action: "memory_resolve", resolveAction: "feedback", id: "a", signal: "correction", claim: "new" }, chat],
    ["memory_manage", { request: { command: "merge", memoryIds: ["a", "b"] } }, { action: "memory_resolve", resolveAction: "merge", ids: ["a", "b"] }, chat],
    ["memory_manage", { request: { command: "forget", memoryId: "a" } }, { action: "memory_resolve", resolveAction: "drop", id: "a" }, chat],
    ["memory_manage", { request: { command: "unpin", memoryId: "a" } }, { action: "memory_pin", id: "a", pinned: false }, chat],
    ["vault_get", { credentialId: "v1", purpose: "login" }, { action: "vault_get", id: "v1", text: "login" }, task],
  ];
  for (const [name, args, internal, ctx] of cases)
    assert.deepEqual(map(name, args, ctx).args, internal, name + " " + JSON.stringify(args));
  assert.throws(() => map("task_complete", { summary: "no evidence" }, task), /缺少必填字段 evidence/);
  assert.deepEqual(map("vault_get", { credentialId: "v1", purpose: "login" }, chat), { tool: "employee", args: { action: "vault_get", id: "v1", text: "login" } }, "an employee chat reads its own vault through the employee executor");
  assert.equal(map("employee_task_manage", { taskId: "t1", request: { command: "cancel" } }).target, "task");
});

test("task chat asks for a decision first and keeps evidence in the report", () => {
  const question = schemaOf("task_ask_user", task).properties.question.description;
  const summary = schemaOf("task_complete", task).properties.summary.description;
  assert.match(question, /第一句直接问.*options.*fields.*任务记录/);
  assert.match(summary, /第一句直接回答.*限制.*正文或 evidence/);
  assert.ok(summary.startsWith(TASK_SUMMARY_RULE));
  for (const rule of [question, TASK_SUMMARY_RULE]) {
    assert.match(rule, /单独成段.*空一行.*短列表.*每项一行/);
    assert.match(rule, /\n\n- [^\n]+\n- [^\n]+/);
    assert.ok(EMPLOYEE_TASK_RULES.includes(rule));
  }
  const complete = employeeTools(task).find(tool => tool.name === "task_complete")!;
  assert.match(complete.description, /尚未收到答复.*task_ask_user.*不能.*nextAction/);
  assert.match(EMPLOYEE_TASK_RULES, /等其选择后继续.*task_ask_user 挂起/);
  assert.match(EMPLOYEE_TASK_RULES, /首段写能独立读懂的结论/);
  assert.match(schemaOf("task_request_approval", task).properties.request.description, /对象.*范围.*风险/);
});

test("nextAction is optional, canonical, validated before coding verification, and not available to isolated Nova checks", () => {
  const summary = "已确认两处日期差异，付款未验证。";
  const nextAction = "建议财务按结算日复核两笔订单；先核实付款记录。";
  const expected = summary + "\n\n**下一步**：" + nextAction;
  const args = { evidence: "原始记录", summary, nextAction, deliverableRefs: [] };
  assert.deepEqual(map("task_complete", args, task).args,
    { action: "complete", text: args.evidence, summary: expected, deliverableRef: [] });
  assert.equal(completionInputError(args), undefined);
  assert.equal(map("task_complete", { ...args, summary: expected }, task).args.summary, expected);
  const statusWithIdenticalTail = { ...args, summary: "已完成。\n\n**下一步**：" + nextAction };
  assert.throws(() => map("task_complete", statusWithIdenticalTail, task), /先直接回答问题/);
  assert.match(completionInputError(statusWithIdenticalTail) || "", /先直接回答问题/);
  for (const label of ["**下一步**：", "**下一步：**", "下一步：", "## 下一步\n", "- 下一步：", "**下一步怎么做**："]) {
    const conflict = { ...args, summary: summary + "\n\n" + label + "先处理页眉。" };
    assert.throws(() => map("task_complete", conflict, task), /唯一的后续行动/);
    assert.match(completionInputError(conflict) || "", /唯一的后续行动/);
  }
  const plain = "核对下一步计划显示两处错位。";
  assert.equal(map("task_complete", { ...args, summary: plain }, task).args.summary, plain + "\n\n**下一步**：" + nextAction);
  for (const omitted of [undefined, null, "", "无", "无需后续。"]) {
    assert.equal(map("task_complete", { ...args, nextAction: omitted }, task).args.summary, summary);
  }
  const maxLead = "结论" + "文".repeat(268);
  const maxAction = "🌟".repeat(120);
  const maxArgs = { evidence: "原始记录", summary: maxLead, nextAction: maxAction };
  assert.equal([...map("task_complete", maxArgs, task).args.summary].length, 400);
  for (const length of [403,416,450,900]) {
    const full = "实际结论：" + "文".repeat(length - 5);
    assert.equal(map("task_complete", { evidence:"已核对", summary: full, deliverableRefs: [] }, task).args.summary, full);
    assert.equal(completionInputError({ evidence:"已核对", summary: full, deliverableRefs: [] }), undefined);
  }
  const longNext = {...maxArgs, summary:maxLead + "字", nextAction:maxAction+"!"};
  assert.equal(map("task_complete", longNext, task).args.summary, longNext.summary + "\n\n**下一步**：" + longNext.nextAction);
  assert.equal(completionInputError(longNext), undefined);
  for (const invalid of [
    { ...args, summary: undefined },
    { ...args, summary: "已完成。" },
    { ...args, summary: "| A | B |\n| --- | --- |" },
    { ...args, nextAction: " " },
    { ...args, nextAction: "确认后执行。\n第二行。" },
    { ...maxArgs, nextAction: "字".repeat(1001) },
    { ...maxArgs, summary: "字".repeat(8001) },
    { ...maxArgs, summary: "字".repeat(8000) },
    { outlineReviewRetry: "r1", outlineReview: [{ changedStep: 1, status: "met", evidence: "ok" }], nextAction },
  ]) {
    assert.throws(() => map("task_complete", invalid, task), ArgumentError);
    assert(completionInputError(invalid), JSON.stringify(invalid));
  }
  const nova = { ...task, novaVerification: true };
  assert.equal(schemaOf("task_complete", nova).properties.nextAction, undefined);
  assert.throws(() => map("task_complete", args, nova), /不接受字段 nextAction/);
  assert.equal(map("task_complete", { evidence: "验收回执", summary }, nova).args.summary, summary);
  assert.match(EMPLOYEE_TASK_RULES, /需要用户决策才能完成本任务的先 task_ask_user/);
  assert.match(EMPLOYEE_TASK_RULES, /没有后续行动就省略/);
});

test("memory source is decided by the server and memory_manage requires an explicit command", () => {
  assert.throws(() => map("memory_propose", { claim: "c", memoryKind: "convention", source: "ui" }, chat), /不接受字段 source/);
  assert.throws(() => map("memory_propose", { claim: "c", memoryKind: "guess" }, chat), /memoryKind/);
  assert.throws(() => map("memory_manage", { request: { memoryId: "a" } }, chat), ArgumentError);
});

test("schema errors catch invalid browser arguments before any browser work", () => {
  assert.throws(() => map("browser_tabs", { action: "elsewhere" }), /参数\.action 只能是/);
  assert.throws(() => map("browser_act", { tab: "C1", steps: [{ op: "click", x: -1, y: 0 }] }), /x/);
  assert.throws(() => map("browser_view", { tab: "C1", zoom: { x: 0, y: 0, width: 0, height: 10 } }), /width 必须大于 0/);
  assert.throws(() => map("browser_view", { tab: "C1", scope: "invalid" }), /参数\.scope 只能是/);
  assert.throws(() => map("browser_view", { tab: "C1", unknown: true }), /不接受字段 unknown/);
  assert.throws(() => map("task_wait", { checkpoint: "x", delayMinutes: 5, resumeAt: "2030-01-01 09:00" }, task), /最多填一个/);
  assert.throws(() => map("employee_task_create", { instructions: "x", runAt: "tomorrow 9am" }), /runAt 至少 16 个字符|runAt 格式不对/);
  const self = { ...task, taskId: "self" };
  assert.throws(() => map("task_reschedule", {}, self), /runAt 和 参数\.delayMinutes 必须恰好填一个/);
  assert.throws(() => map("task_reschedule", { runAt: "2030-01-01 09:00", delayMinutes: 5 }, self), /恰好填一个/);
  assert.throws(() => map("task_reschedule", { delayMinutes: 5, taskId: "other" }, self), /不接受字段 taskId/, "a task can only reschedule itself");
  assert.throws(() => map("employee_task_create", { instructions: "x", runAt: "2030-01-01 09:00", delayMinutes: 5 }), /最多填一个/);
  assert.throws(() => map("employee_task_manage", { taskId: "t1", request: { command: "reschedule" } }), /request\.runAt 和 参数\.request\.delayMinutes 必须恰好填一个/);
  assert.throws(() => map("employee_task_create", { instructions: "x", profile: "computer" }), /profile/);
  assert.throws(() => map("employee_task_create", { instructions: "x", profile: "电脑" }), /profile/, "computer work uses switch_scene, not a task profile");
  assert.throws(() => map("employee_task_manage", { taskId: "t1", request: { command: "update" } }), /至少要改一项/);
  assert.throws(() => map("employee_task_manage", { taskId: "t1", request: { command: "update", runAt: "2030-01-01 09:00", delayMinutes: 5 } }), /恰好填一个/);
});

test("narrow fallback: only null or an empty value its own bound rejects counts as omitted; legal '' and 0 are kept", () => {
  assert.deepEqual(map("browser_debug", { kind: "downloads", downloadId: "", since: 0 }).args, { operation: "browser_debug", kind: "downloads", since: 0 });
  assert.deepEqual(map("browser_debug", { kind: "console", query: "" }).args, { operation: "browser_debug", kind: "console", query: "" });
  assert.deepEqual(map("browser_view", { tab: "C1", query: null, maxItems: 0 }).args, { operation: "browser_view", tab: "C1" });
  assert.deepEqual(map("memory_propose", { claim: "c", evidence: "" }, chat).args.evidence, "");
  const act = map("browser_act", { tab: "C1", steps: [{ op: "scroll", x: 0, y: 0, dy: 0 }] }).args;
  assert.deepEqual(act.steps, [{ op: "scroll", x: 0, y: 0, dy: 0 }]);
  assert.deepEqual(map("browser_tabs", { action: "list", incognito: false }).args, { operation: "browser_tabs", action: "list", incognito: false }, "false is a real filter, never dropped");
  assert.throws(() => map("browser_eval", { code: "" }), /code/, "an empty required minLength string is rejected");
});

test("a whole-schema default fill is rejected before any browser or employee side effect", async (t) => {
  const store = await Store.open(":memory:");
  t.after(async () => await store.close());
  let browser = 0, employee = 0;
  const session = await store.newSession({ scene: "computer" });
  const engine = {
    store, vault: new Vault(store), mcpFor: () => ({}),
    chromeFor: async () => { browser++; throw Error("must not reach Chrome"); },
    employeeFor: () => { employee++; throw Error("must not reach the employee"); },
  } as any;
  const tools = await Tools.create(engine, session, { model: "", provider: {} } as any, new AbortController().signal, () => {});
  const filled = { tab: "C1", steps: [{ op: "click", id: 1, button: "", unexpected: 1 }] };
  await assert.rejects(tools.execute({ id: "a", name: "browser_act", arguments: filled }, {} as any), ArgumentError);
  await assert.rejects(tools.execute({ id: "b", name: "browser_tabs", arguments: { action: "open", url: "https://a.test", extra: true } }, {} as any), /不接受字段 extra/);
  await assert.rejects(tools.execute({ id: "c", name: "employee_task_manage", arguments: { taskId: "t1", request: { command: "reschedule", runAt: "", instructions: "" } } }, {} as any), ArgumentError);
  assert.equal(browser, 0);
  assert.equal(employee, 0);
});

test("visible tools and branches follow session, scene and permission like the old definitions", () => {
  const names = (ctx: ToolContext) => [...employeeTools(ctx), ...vaultTools(ctx)].map((t) => t.name).sort();
  const commands = (ctx: ToolContext, tool: string) => JSON.stringify(employeeTools(ctx).find((t) => t.name === tool)?.parameters).match(/"enum":\["[^\]]+"\]/g)?.join(",") || "";
  assert.deepEqual(names({ kind: "normal" }), ["employee_status", "employee_task_create", "employee_task_manage", "memory_manage", "memory_propose", "memory_search"], "a plain session belongs to no employee and has no vault");
  assert.deepEqual(names(chat).filter((name) => name.startsWith("vault_")), ["vault_get", "vault_list"]);
  assert(!commands({ kind: "normal" }, "employee_task_manage").includes("resume"), "resume/answer/stop are chat-only");
  assert(commands(chat, "employee_task_manage").includes("stop"));
  assert(names(chat).includes("memory_propose"), "owner chat exposes memory_propose");
  const groupTools = employeeTools({ kind: "chat", member: true, group: true });
  assert.deepEqual(groupTools, employeeTools({ kind: "chat", group: true }));
  assert(groupTools.some(tool => tool.name === "employee_task_delegate"));
  const dmTools = employeeTools(chat);
  const create = dmTools.find(tool => tool.name === "employee_task_create")!;
  const item = { instructions: "核查甲入口", requestItem: "甲入口" };
  assert.equal(map("employee_task_create", item, chat).args.requestItem, "甲入口");
  for (const ctx of [{...chat, group: true}, task, {kind:"normal"} as const])
    assert.throws(() => map("employee_task_create", item, ctx), /不接受字段 requestItem/);
  // Reply shortcuts are private to the dialog and never become worker inputs.
  for (const name of ["employee_task_create","employee_task_manage"]) {
    const schema=dmTools.find(tool=>tool.name===name)!.parameters.properties;
    assert.equal(schema.replyOnSuccess.type,"string");
    assert.ok(!groupTools.find(tool=>tool.name===name)!.parameters.properties.replyOnSuccess);
    delete schema.replyOnSuccess;
  }
  assert.deepEqual(map("employee_task_create",{...item,replyOnSuccess:"我会核对入口。"},chat).args,
    map("employee_task_create",item,chat).args);
  // Apart from DM dispatch, replies and group delegation, the tools must stay identical.
  delete create.parameters.properties.requestItem;
  assert.deepEqual(groupTools.filter(tool => tool.name !== "employee_task_delegate"), dmTools);
  assert.throws(() => toInternal("memory_search", {}, { kind: "chat", member: true }), ArgumentError);
  const main = names({ kind: "task" });
  assert.deepEqual(main, ["employee_status", "employee_task_create", "employee_task_inspect", "memory_manage", "memory_propose", "memory_search", "task_ask_user", "task_complete", "task_progress", "task_request_approval", "task_reschedule", "task_wait", "vault_get", "vault_list"]);
  const computer = names({ kind: "task", computer: true });
  assert(!computer.includes("task_relay_computer") && !computer.includes("task_complete") && !main.includes("task_relay_computer"));
  assert(!main.includes("employee_duty_create") && !main.includes("employee_duty_manage"));
  for (const name of ["task_request_approval", "task_ask_user", "task_wait", "task_relay_computer", "task_complete"]) assert(STANDALONE_TOOLS.has(name));
});

test("browser definitions are a leading block of 8 tools only in eligible computer scenes; ineligible sessions get none", async (t) => {
  const store = await Store.open(":memory:");
  t.after(async () => await store.close());
  const engine = { store, vault: new Vault(store), mcpFor: () => ({}), employeeFor: async () => { throw new Error("no employee"); } } as any;
  const config = { model: "", provider: {}, scenes: { lightweight: ["p/l"], coding: ["p/c"], computer: ["p/x"] } } as any;
  const defs = async (session: any) => (await Tools.create(engine, session, config, new AbortController().signal, () => {})).definitions();
  const chrome = (list: any[]) => list.filter((d) => BROWSER_TOOLS.has(d.name));
  const expected = JSON.stringify(chrome(await defs(await store.newSession({ scene: "computer" }))));
  assert.equal(JSON.parse(expected).length, 8);
  assert.deepEqual(JSON.parse(expected).map((d: any) => d.name), CHROME_TOOL_DEFINITIONS.map((d) => d.name));
  for (const extra of [{}, { employeeId: "e", taskId: "task" }])
    for (const scene of ["lightweight", "coding", "computer"]) {
      const list = await defs(await store.newSession({ scene, ...extra }));
      if (scene !== "computer") { assert.deepEqual(chrome(list), []); continue; }
      assert.equal(JSON.stringify(chrome(list)), expected);
      assert.equal(JSON.stringify(list.slice(0, CHROME_TOOL_DEFINITIONS.length)), expected, "browser block leads the list");
    }
  const parent=await store.newSession({scene:"lightweight",employeeId:"e",taskId:"task",asyncCoordinator:true});
  const phase=await store.phaseStage(parent,"browser_agent","computer","p/x",1);
  const queryDoc=async(session:typeof phase)=>(await defs(session)).find(d=>d.name==="browser_tabs")!.parameters.properties.query.description;
  assert.match(await queryDoc(phase),/open\/goto.*与 url 并列/);
  assert.equal(await queryDoc(await store.session(phase.id)),await queryDoc(phase));
  const old=await store.newSession({scene:"computer",phaseRole:"browser_agent",employeeId:"e",taskId:"task",asyncCoordinator:true});
  assert.equal(await queryDoc(old),JSON.parse(expected)[0].parameters.properties.query.description);
  assert.equal(chrome(await defs(await store.newSession({ scene: "computer", readOnly: true }))).length, 0, "read-only sessions stay without browser tools");
  assert.equal(chrome(await defs(await store.newSession({ scene: "lightweight", employeeId: "e" }))).length, 0, "employee chat stays without browser tools");
});

test("browser invocations outside the computer scene are rejected before any browser connection; computer scene runs", async (t) => {
  const store = await Store.open(":memory:");
  t.after(async () => await store.close());
  let driver = 0;
  const engine = { store, vault: new Vault(store), mcpFor: () => ({}), chromeFor: async () => { driver++; return { execute: async () => ({ connected: true }) }; } } as any;
  const config = { model: "", provider: {}, scenes: { lightweight: ["p/l"], coding: ["p/c"], computer: ["p/x"] } } as any;
  const tools = async (scene: string, cfg = config) => Tools.create(engine, await store.newSession({ scene }), cfg, new AbortController().signal, () => {});
  for (const scene of ["lightweight", "coding"]) {
    const outside = await tools(scene);
    for (const { name } of CHROME_TOOL_DEFINITIONS)
      await assert.rejects(outside.execute({ id: name, name, arguments: {} } as any, {} as any), /只能在 computer 场景执行.*browser_agent.*不是浏览器扩展故障/s, `${name} in ${scene}`);
    await assert.rejects((outside as any).chrome({ operation: "browser_debug", kind: "downloads" }), /只能在 computer 场景执行/, "internal driver entry is gated too");
  }
  assert.equal(driver, 0, "no browser was started, connected or driven");
  const unconfigured = await tools("coding", { ...config, scenes: { ...config.scenes, computer: [] } });
  await assert.rejects(unconfigured.execute({ id: "c", name: "browser_tabs", arguments: { action: "list" } } as any, {} as any), /computer 场景未配置模型/);
  assert.equal(driver, 0);
  const inside = await tools("computer");
  const result = await inside.execute({ id: "c", name: "browser_debug", arguments: { kind: "downloads" } } as any, {} as any);
  assert.deepEqual(result.value, { connected: true });
  assert.equal(driver, 1, "computer scene reaches the driver");
});

test("browser_view passes the actual tool boundary and returns JPEG/image results", async (t) => {
  const store = await Store.open(":memory:");
  t.after(async () => await store.close());
  let received: any;
  const engine = {
    store, vault: new Vault(store), mcpFor: () => ({}), taskTabs: { used() {}, opened() {} },
    chromeFor: async () => ({ execute: async (_owner: string, _cwd: string, args: any) => {
      received = args;
      return { tab: args.tab, snapshotId: "snap", images: [{ path: "fixture.jpg", mime: "image/jpeg", url: "/fixture.jpg" }] };
    } }),
  } as any;
  const session = await store.newSession({ scene: "computer" });
  const tools = await Tools.create(engine, session, { provider: {}, scenes: { computer: ["p/x"] } } as any, new AbortController().signal, () => {});
  const result = await tools.execute({ id: "shot", name: "browser_view", arguments: { tab: "C1", screenshot: true, maxItems: 3, maxTextChars: 60 } }, {} as any);
  assert.deepEqual(received, { operation: "browser_view", tab: "C1", screenshot: true, maxItems: 3, maxTextChars: 60 });
  assert.equal(result.images?.length, 1);
  assert.equal(result.images?.[0].mime, "image/jpeg");
});

test("dispatch and status descriptions steer away from copied tool names and redundant dedupe checks", () => {
  const byName = Object.fromEntries(employeeTools({ kind: "chat" }).map((t) => [t.name, t]));
  const create = byName.employee_task_create, status = byName.employee_status;
  assert.match(create.description, /不要照抄历史任务或旧记录里的工具名、动作名/);
  assert.match(create.description, /不必先查重/);
  assert.match((create.parameters as any).properties.dedupeKey.description, /重做已完成的事时用新 key/);
  assert.match(status.description, /自动去重/);
  assert.deepEqual(Object.keys((status.parameters as any).properties), ["taskId", "templateId", "includeSilent", "dedupeKey", "status", "memoryQuery"]);
});

test("memory prompt: runtime permission gate and owner remember-now rule", async () => {
  const { readFileSync } = await import("node:fs");
  const prompt = readFileSync("server/core/prompt.ts", "utf8");
  assert.match(prompt, /非归属用户不可读取或写入记忆，即使工具表中保留记忆工具/);
  assert.match(prompt, /归属用户要求记住的跨会话偏好或事实/);
  assert.match(prompt, /记忆工具仍按本轮权限使用/);
  assert(!/schema 无记忆写入权限/.test(prompt));
});

test("dispatch and task deliverable descriptions reinforce built-in preview/file hosting and auth boundaries", () => {
  const chatByName = Object.fromEntries(employeeTools({ kind: "chat" }).map((t) => [t.name, t]));
  const taskByName = Object.fromEntries(employeeTools({ kind: "task" }).map((t) => [t.name, t]));
  assert.match(chatByName.employee_task_create.description, /平台已内置/);
  assert.match(chatByName.employee_task_create.description, /不要把自起本地端口服务/);
  const completePreviewDesc = (taskByName.task_complete.parameters as any).properties.preview.description;
  assert.match(completePreviewDesc, /直接用此字段交付或发布静态网页/);
  assert.match(completePreviewDesc, /勿在执行环境自起常驻服务替代/);
  const stepPreviewDesc = (taskByName.task_progress.parameters as any).properties.stepOutput.properties.preview.description;
  assert.match(stepPreviewDesc, /task_complete\.preview/);
  assert.match(stepPreviewDesc, /勿用无登录态浏览器猜测域名访问/);
});

test("task_wait vs task_ask_user guidance stays generic and prefers scheduled sleep on valid receipts", () => {
  const taskByName = Object.fromEntries(employeeTools({ kind: "task" }).map((t) => [t.name, t]));
  const waitDesc = taskByName.task_wait.description;
  const askDesc = taskByName.task_ask_user.description;
  for (const text of [waitDesc, EMPLOYEE_DECISION_RULES, EMPLOYEE_TASK_RULES]) {
    assert.match(text, /回执或读回已落库/);
    assert.match(text, /下游通知送达|下游送达证明/);
    assert.match(text, /task_ask_user/);
    assert(!/未触达或不确定时如实告知/.test(text));
    assert(!/TAPD|notify=1/i.test(text));
  }
  assert.match(waitDesc, /1→3→4→10→15→30→60/);
  assert.match(waitDesc, /发送报错、提交结果不明或已有明确证据/);
  assert.match(waitDesc, /不要自行在 checkpoint 编造/);
  assert.match(waitDesc, /task_progress.*非阻塞告知/);
  assert.match(waitDesc, /普通任务不限自动退避复查次数/);
  assert(!/最大等待次数/.test(waitDesc), "normal tasks should not be shown recurring wait-count cap wording");
  assert(!/持续无回复时在后续唤醒中再按 checkpoint 升级/.test(waitDesc));
  const recWaitDesc = employeeTools({ kind: "task", taskId: "child-1", recurringRun: true }).find((t) => t.name === "task_wait")!.description;
  assert.equal(recWaitDesc, waitDesc, "the recurring limit is described dynamically and enforced at execution");
  assert.match(EMPLOYEE_TASK_RULES, /发送失败、提交结果不明或有明确证据/);
  assert.match(EMPLOYEE_TASK_RULES, /普通任务不限自动复查次数/);
  assert.match(EMPLOYEE_TASK_RULES, /切勿自行在 checkpoint 编造/);
  assert(!/持续无回复再在后续唤醒中升级/.test(EMPLOYEE_TASK_RULES));
  assert.match(EMPLOYEE_DECISION_RULES, /后续复查尚无回复\/作业仍在进行中/);
  assert.match(askDesc, /task_wait 自动休眠并定时复查/);
  assert.match(askDesc, /不要仅因接口回执不含下游通知送达或已读证明/);
  assert.match(askDesc, /复查数次尚无回复\/作业仍在进行中/);
  assert(!/TAPD|notify=1|Alinea/i.test(askDesc));
  assert(!/TAPD|notify=1|Alinea/i.test(waitDesc));
});

test("memory_propose uses MEMORY_CLAIM_MAX=300, vault_get exposes delivery='file', and task_wait/outlineReview schemas include clarified guidance", () => {
  assert.equal(MEMORY_CLAIM_MAX, 300);
  const claim236 = "后端解析 BigQuery 取数结果中的数字字段（如 revenue、appannie_revenue）时，空字符串/缺失应容错为 0 并记日志继续返回，禁止 ParseFloat 失败直接 return err 导致整页 500。intelligence-backend services/intelligence_market_detail_insights_service.go 已按此修复（version/261211/warningfix cc9568324）。";
  assert.equal(map("memory_propose", { claim: claim236 }, chat).args.claim, claim236);
  assert.equal(map("memory_propose", { claim: "x".repeat(MEMORY_CLAIM_MAX) }, chat).args.claim.length, MEMORY_CLAIM_MAX);
  assert.throws(
    () => map("memory_propose", { claim: "x".repeat(MEMORY_CLAIM_MAX + 1) }, chat),
    new RegExp(`最多 ${MEMORY_CLAIM_MAX} 个字符，收到 ${MEMORY_CLAIM_MAX + 1}`),
  );

  assert.deepEqual(
    map("vault_get", { credentialId: "v1", purpose: "run cli", delivery: "file" }, task).args,
    { action: "vault_get", id: "v1", text: "run cli", delivery: "file" },
  );
  assert.throws(() => map("vault_get", { credentialId: "v1", purpose: "run cli", delivery: "raw" }, task), /delivery/);

  const taskByName = Object.fromEntries(employeeTools(task).map((t) => [t.name, t]));
  assert.match(taskByName.task_wait.description, /定时重复任务.*直接结束本轮/);
  const reviewDesc = (taskByName.task_complete.parameters as any).properties.outlineReview.description;
  assert.match(reviewDesc, /二选一填写 changedStep 或 requirement/);

  // Option B: recurring template vs child run schemas
  assert.deepEqual(
    map("employee_status", { templateId: "tpl-1", includeSilent: true }, chat).args,
    { action: "list", templateId: "tpl-1", includeSilent: true },
  );
  const chatByName = Object.fromEntries(employeeTools(chat).map((t) => [t.name, t]));
  assert.match(chatByName.employee_status.description, /templateId/);
  assert.match(chatByName.employee_task_inspect.description, /定时模板/);
  assert.match(chatByName.employee_task_create.description, /定时模板/);
  assert.match(chatByName.employee_task_manage.description, /对定时模板调用/);
  assert.match(taskByName.task_reschedule.description, /不改动模板周期/);
});

test("recurringRun & recurringSpawn share tool schemas but forbid rescheduling & delayed fan-out; pure long bash sleep is blocked", async (t) => {
  const names = (ctx: ToolContext) => employeeTools(ctx).map((d) => d.name);

  // Wire schema is shared; toInternal must still reject every restricted operation.
  const recCtx: ToolContext = { kind: "task", taskId: "child-1", recurringRun: true };
  assert.deepEqual(employeeTools(recCtx), employeeTools({ kind: "task" }));
  assert.throws(() => toInternal("employee_task_create", { instructions: "loop" }, recCtx), ArgumentError);
  assert.throws(() => toInternal("task_reschedule", { delayMinutes: 1 }, recCtx), ArgumentError);
  assert.throws(() => toInternal("employee_task_create", { instructions: "loop", dedupeKey: "k1", delayMinutes: 1 }, recCtx), ArgumentError);

  // Recurring spawn cannot dispatch further tasks.
  const spawnCtx: ToolContext = { kind: "task", taskId: "spawn-1", recurringSpawn: true };
  assert.deepEqual(employeeTools(spawnCtx), employeeTools({ kind: "task", member: true }));
  assert.equal(names(spawnCtx).includes("task_wait"), true);
  assert.throws(() => toInternal("task_reschedule", { delayMinutes: 1 }, spawnCtx), ArgumentError);
  assert.throws(() => toInternal("employee_task_create", { instructions: "2hop", dedupeKey: "k2" }, spawnCtx), ArgumentError);

  // 3. detectPureLongSleepCommand blocks pure >=30s sleep / infinite sleep loops while allowing short pauses & real commands
  assert.ok(detectPureLongSleepCommand("sleep 60"));
  assert.ok(detectPureLongSleepCommand("Start-Sleep -Seconds 45"));
  assert.ok(detectPureLongSleepCommand("while true; do sleep 10; done"));
  assert.equal(detectPureLongSleepCommand("sleep 5"), undefined);
  assert.equal(detectPureLongSleepCommand("npm start & sleep 5 && curl http://localhost:3000/health"), undefined);

  // 4. Runtime Tools.execute guard: task-session pure long sleep rejection
  const store = await Store.open(":memory:");
  t.after(() => store.close());
  const fakeEmployee = {
    employeeId: "e1",
    async findTask() { return { id: "t1", status: "running" }; },
    async execute(_caller: string, a: any) {
      return { value: { ok: true, action: a.action } };
    },
    async control() {
      return { ok: true };
    },
  };
  const fakeEngine = {
    store,
    vault: new Vault(store),
    mcpFor: () => ({}),
    localAgents: { list: () => [], active: () => undefined },
    runStates: new Map(),
    redactors: new Map(),
    employeeFor: async () => fakeEmployee,
  } as any;
  const cfg = { model: "", provider: {}, scenes: { lightweight: ["p/l"], coding: ["p/c"], computer: [] } } as any;

  const taskSession = await store.newSession({ cwd: process.cwd(), employeeId: "e1", taskId: "t1", scene: "coding" });
  const taskTools = await Tools.create(fakeEngine, taskSession, cfg, new AbortController().signal, () => {});
  await assert.rejects(taskTools.execute({ id: "b1", name: "bash", arguments: { command: "sleep 60" } }, {} as any), /sleep|休眠|定时|轮询/i);
});


test("browser recording captions accept a short prospective expectation and retain opt-out without altering the action",()=>{
  const args={steps:[{op:"click",id:1}],record:true,notes:"展开筛选",expectation:"显示筛选选项"};
  assert.deepEqual(map("browser_act",args).args,{operation:"browser_act",...args});
  assert.deepEqual(map("browser_video",{clips:["clip-123"],captions:false}).args,{operation:"browser_video",clips:["clip-123"],captions:false});
  assert.throws(()=>map("browser_act",{...args,expectation:"x".repeat(121)}),/expectation/);
});


test("optional final coverage reuses precise links; malformed or long diagnostics never reject an ordinary valid submission",()=>{
  const ctx:ToolContext={kind:"task",asyncCoordinator:true};
  const valid={id:"R-fixture",ref:"main#12",evidence:"保留实际原文",outcome:"unconfirmed",requirementQuote:"核查样本"};
  const args={summary:"已核对实际样本",evidence:"读取了原始资料",deliverableRefs:[],coverage:[valid]};
  assert.deepEqual(map("task_complete",args,ctx).args.coverage,[valid]);
  assert.equal(completionInputError({ ...args,coverage:[valid,{...valid,evidence:"A".repeat(5000)},{...valid,ref:"../other"},{...valid,outcome:"condition_met"}]}),undefined);
  assert.deepEqual(normalizeCompletionCoverage([valid,{...valid,evidence:"A".repeat(5000)},{...valid,ref:"../other"},{...valid,outcome:"condition_met"}]),[valid]);
  assert.equal(normalizeCompletionCoverage([{...valid,evidence:"api_key: protected-fixture-value"}]),undefined);
  assert.equal(normalizeCompletionCoverage({claim:"verified"}),undefined);
  const claim={id:"R-fixture",claim:"本版报告称基础档每月8元。"};
  assert.deepEqual(normalizeCompletionCoverage([claim]),[claim]);
  assert.deepEqual(normalizeCompletionCoverage([{...claim,ref:"../foreign",evidence:"伪引用"}]),[claim]);
  assert.deepEqual(normalizeCompletionCoverage([{...valid,...claim}]),[{...valid,...claim}]);
  assert.equal(normalizeCompletionCoverage([{id:"R-fixture",claim:"X".repeat(321)}]),undefined);
  assert.deepEqual(map("task_complete",{...args,coverage:[claim]},ctx).args.coverage,[claim]);

  const two={...claim,basedOn:["月付价格为 8 元。","年付价格为 80 元。"]};
  assert.deepEqual(map("task_complete",{...args,coverage:[two]},ctx).args.coverage,[two]);
  for(const basedOn of [[],["X".repeat(321)],["a","b","c","d","e"],["a","a"],[false],["api_key: protected-fixture-value"]]){
    assert.deepEqual(normalizeCompletionCoverage([{...claim,basedOn}]),[claim]);
    assert.equal(completionInputError({...args,coverage:[{...claim,basedOn}]}),undefined);
  }
  assert.deepEqual(normalizeCompletionCoverage([two,{...two,basedOn:["不同前提。"]}]),[claim]);
  assert.deepEqual(normalizeCompletionCoverage([two],s=>s.replaceAll("年付","xxx")),[claim]);

  const premise={id:"rate",claim:two.basedOn[0],ref:"main#1",evidence:"public return"};
  const hiddenPair={...premise,ref:"main#2",evidence:"hidden return"};
  assert.deepEqual(normalizeCompletionCoverage([two,premise,hiddenPair],s=>s.replaceAll("hidden return","xxx")),[claim,premise]);
  const four={...claim,basedOn:["a","b","c","d"]};
  assert.deepEqual(normalizeCompletionCoverage([four]),[four]);
  const tooMany=[four,...Array.from({length:64},(_,i)=>({id:"r"+i,claim:"c"+i}))];
  const ordinary=tooMany.map(({id,claim})=>({id,claim}));
  assert.deepEqual(normalizeCompletionCoverage(tooMany),normalizeCompletionCoverage(ordinary));

  const nova:ToolContext={...ctx,novaVerification:true};
  assert.equal((schemaOf("task_complete",nova) as any).properties.coverage,undefined);
  assert.throws(()=>map("task_complete",args,nova),ArgumentError);
});

test("explicit report is opt-in, not enabled on isolated Nova, and never combines a body with another source",()=>{
  const ctx={kind:"task",asyncCoordinator:true,explicitReportBodyV1:true} as const,body="  这是正文。\r\n\n";
  const args={reportBody:body,evidence:"事实依据。",summary:"简要结论。"};
  assert.equal(map("task_complete",args,ctx).args.reportBody,body);
  assert.equal(completionInputError(args),undefined);
  assert.throws(()=>map("task_complete",args,{...ctx,novaVerification:true}),/不接受字段/);
  assert.throws(()=>map("task_complete",args,{kind:"task",asyncCoordinator:true}),/不接受字段/);
  assert.throws(()=>map("task_complete",args,task),/不接受字段/);
  for(const extra of [{deliverableRefs:[]},{deliverableRefs:[5]},{outlineReviewRetry:"r1"},{revision:{base:"v",edits:[{old:"a",new:"b"}]}}])
    assert.throws(()=>map("task_complete",{...args,...extra},ctx),ArgumentError);
  assert.throws(()=>map("task_complete",{...args,reportBodySeq:8},ctx),/不接受字段/);
});
