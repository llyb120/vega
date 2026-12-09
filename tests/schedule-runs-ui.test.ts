import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import vm from "node:vm";
import { ref } from "vue";
import {
  formatScheduleStatsSummary,
  isScheduleRun,
  isScheduleTemplate,
  isSilentScheduleRun,
  scheduleRunStatusLabel,
  scheduleRunStatusTone,
  scheduleTemplateStatusLabel,
  scheduleTemplateStatusTone,
} from "../web/src/task-status.js";
import {
  SCHEDULE_DAY_FILTERS,
  SCHEDULE_DAY_SORTS,
  buildScheduleAwareGroups,
  countScheduleDayFilters,
  filterScheduleDayItems,
  foldSilentRuns,
  formatRunDuration,
  partitionScheduleDayItems,
  sortScheduleDayItems,
} from "../web/src/schedule-runs.js";
import { buildProvinces, computeGroupRealmLayout } from "../web/src/group-map-engine.js";

test("task-status helpers accurately distinguish recurring templates, one-shot schedules, and silent/delivered child runs", () => {
  const tpl = {
    id: "tpl-1",
    status: "deferred",
    schedule: { dueAt: 1000, repeat: { kind: "interval", everyMinutes: 60 }, request: "每小时巡检" },
    scheduleStats: { totalRuns: 10, deliveredRuns: 2, silentRuns: 7, failedRuns: 1 },
  };
  const oneshot = {
    id: "once-1",
    status: "deferred",
    schedule: { dueAt: 2000, request: "明天9点汇报" },
  };
  const silentChild = {
    id: "run-1",
    status: "done",
    scheduleTemplateId: "tpl-1",
    runSeq: 1,
    silent: true,
  };
  const deliveredChild = {
    id: "run-2",
    status: "done",
    scheduleTemplateId: "tpl-1",
    runSeq: 2,
    delivered: true,
    silent: false,
  };
  const runningChild = {
    id: "run-3",
    status: "running",
    scheduleTemplateId: "tpl-1",
    runSeq: 3,
  };

  assert.equal(isScheduleTemplate(tpl), true);
  assert.equal(isScheduleTemplate(oneshot), false);
  assert.equal(isScheduleTemplate(silentChild), false);
  assert.equal(isScheduleRun(silentChild), true);
  assert.equal(isScheduleRun(tpl), false);
  assert.equal(isSilentScheduleRun(silentChild), true);
  assert.equal(isSilentScheduleRun(deliveredChild), false);

  assert.equal(scheduleTemplateStatusLabel(tpl, null), "待触发");
  assert.equal(scheduleTemplateStatusTone(tpl, null), "info");
  assert.equal(scheduleTemplateStatusLabel(tpl, runningChild), "执行中");
  assert.equal(scheduleTemplateStatusLabel(tpl, { ...runningChild, status: "deferred" }), "本轮等待外部结果");
  assert.equal(scheduleTemplateStatusLabel({ ...tpl, status: "stopped" }, null), "已暂停");
  assert.equal(scheduleTemplateStatusTone({ ...tpl, status: "stopped" }, null), "neutral");

  assert.equal(scheduleRunStatusLabel(silentChild), "静默完成");
  assert.equal(scheduleRunStatusTone(silentChild), "neutral");
  assert.equal(scheduleRunStatusLabel(deliveredChild), "已交付");
  assert.equal(scheduleRunStatusTone(deliveredChild), "ok");

  assert.equal(formatScheduleStatsSummary(null), "尚未执行");
  assert.equal(formatScheduleStatsSummary({ totalRuns: 5, deliveredRuns: 0, silentRuns: 5, failedRuns: 0 }), "共 5 次 · 均无异常");
  assert.equal(formatScheduleStatsSummary(tpl.scheduleStats), "共 10 次 · 2 次交付 · 1 次失败 · 7 次静默");
});

test("buildScheduleAwareGroups deduplicates template+active child, surfaces attention children, suppresses ended child spam, and preserves ad-hoc chains", () => {
  const tpl = {
    id: "tpl-1",
    title: "线上告警巡检",
    text: "每小时检查告警",
    status: "deferred",
    schedule: { dueAt: 5000, repeat: { kind: "interval", everyMinutes: 60 }, request: "每小时巡检" },
    scheduleStats: { totalRuns: 12, deliveredRuns: 2, silentRuns: 10, failedRuns: 0, activeRunId: "run-12", activeRunStatus: "running" },
  };
  const runningChild = { id: "run-12", status: "running", scheduleTemplateId: "tpl-1", runSeq: 12, text: "巡检" };
  const endedSilentChild = { id: "run-11", status: "done", scheduleTemplateId: "tpl-1", runSeq: 11, silent: true, text: "巡检" };
  const attentionChild = { id: "run-att", status: "approval", scheduleTemplateId: "tpl-2", runSeq: 4, approval: "需要确认重启" };
  const tpl2 = {
    id: "tpl-2",
    title: "服务健康巡检",
    text: "巡检",
    status: "deferred",
    schedule: { dueAt: 6000, repeat: { kind: "daily", time: "09:00" }, request: "每天9点" },
  };
  const chain1 = { id: "c1", chainId: "ch-1", chainSeq: 1, status: "done", text: "阶段一", createdAt: 10 };
  const chain2 = { id: "c2", chainId: "ch-1", chainSeq: 2, parentId: "c1", edgeKind: "follow_up", status: "running", text: "阶段二", createdAt: 20 };
  const oneshot = { id: "once-1", status: "deferred", schedule: { dueAt: 9000, request: "一次性" }, text: "一次性提醒" };

  const all = [tpl, runningChild, endedSilentChild, tpl2, attentionChild, chain1, chain2, oneshot];

  // WorkPanel "all" view: tpl + runningChild merge into ONE schedule card; endedSilentChild suppressed; attentionChild stays single for 1-click approval; chain & oneshot preserved.
  const workPanelGroups = buildScheduleAwareGroups(all, all, { keepAttentionChildSingle: true });
  const kinds = workPanelGroups.map((g) => (g.kind === "schedule" ? `schedule:${g.templateId}` : g.kind === "chain" ? `chain:${g.chainId}` : `single:${g.task.id}`));
  assert.deepEqual(kinds, [
    "schedule:tpl-1",
    "schedule:tpl-2",
    "single:run-att",
    "chain:ch-1",
    "single:once-1",
  ]);
  const tpl1Group = workPanelGroups[0] as any;
  assert.equal(tpl1Group.activeRun?.id, "run-12");
  assert.equal(tpl1Group.hasActive, true);

  // Active tab in EmployeeTasks: runningChild renders as template group with activeRun attached
  const activeGroups = buildScheduleAwareGroups([runningChild, chain2], all);
  assert.equal(activeGroups.length, 2);
  assert.equal(activeGroups[0].kind, "schedule");
  assert.equal((activeGroups[0] as any).template.id, "tpl-1");
  assert.equal((activeGroups[0] as any).activeRun.id, "run-12");
  assert.equal(activeGroups[1].kind, "chain");

  // Orphaned ended child (template deleted) still renders cleanly as single
  const orphanGroups = buildScheduleAwareGroups([endedSilentChild], [endedSilentChild]);
  assert.equal(orphanGroups.length, 1);
  assert.equal(orphanGroups[0].kind, "single");
});

test("foldSilentRuns collapses consecutive silent runs while keeping delivered/failed/active runs visible", () => {
  const runs = [
    { id: "r6", runSeq: 6, status: "running", scheduleFiredAt: 6000 },
    { id: "r5", runSeq: 5, status: "done", silent: true, scheduleFiredAt: 5000 },
    { id: "r4", runSeq: 4, status: "done", silent: true, scheduleFiredAt: 4000 },
    { id: "r3", runSeq: 3, status: "done", delivered: true, silent: false, scheduleFiredAt: 3000 },
    { id: "r2", runSeq: 2, status: "failed", silent: false, scheduleFiredAt: 2000 },
    { id: "r1", runSeq: 1, status: "done", silent: true, scheduleFiredAt: 1000 },
  ];
  const folded = foldSilentRuns(runs);
  assert.deepEqual(
    folded.map((e: any) => (e.kind === "run" ? `run:${e.run.id}` : `silent:${e.count}:${e.firstSeq}-${e.lastSeq}`)),
    ["run:r6", "silent:2:4-5", "run:r3", "run:r2", "silent:1:1-1"],
  );
  assert.equal(formatRunDuration(1000, 1400), "<1s");
  assert.equal(formatRunDuration(1000, 16000), "15s");
  assert.equal(formatRunDuration(1000, 126000), "2m 5s");
  assert.equal(formatRunDuration(1000, 1000 + 3660000), "1h 1m");
  assert.equal(formatRunDuration(0, 3660000), "");
});

test("partitionScheduleDayItems separates silent calendar runs cleanly without hiding scheduled rules or deliveries", () => {
  const items = [
    { id: "run:1", kind: "run", taskId: "c1", templateTaskId: "t1", status: "done", silent: true, time: "09:00" },
    { id: "run:2", kind: "run", taskId: "c2", templateTaskId: "t1", status: "done", delivered: true, silent: false, time: "10:00" },
    { id: "run:3", kind: "run", taskId: "c3", templateTaskId: "t1", status: "done", silent: true, time: "11:00" },
    { id: "run:4", kind: "run", taskId: "c4", templateTaskId: "t1", status: "failed", silent: false, time: "12:00" },
    { id: "sch:1", kind: "scheduled", taskId: "t1", status: "deferred", time: "13:00" },
  ];
  const part = partitionScheduleDayItems(items);
  assert.equal(part.silentCount, 2);
  assert.equal(part.silentTimeSpan, "09:00–11:00");
  assert.deepEqual(part.primary.map((i: any) => i.id), ["run:2", "run:4", "sch:1"]);
});

test("filterScheduleDayItems, countScheduleDayFilters, and sortScheduleDayItems support right-pane search, filtering, and sorting", () => {
  const items = [
    {
      id: "run:silent",
      kind: "run",
      taskId: "c1",
      templateTaskId: "tpl-alert",
      runSeq: 2,
      status: "done",
      silent: true,
      paused: false,
      title: "告警巡检",
      text: "检查线上 CLS 错误",
      time: "08:00",
      at: 800,
      repeat: { kind: "interval", everyMinutes: 30 },
    },
    {
      id: "run:failed",
      kind: "run",
      taskId: "c2",
      templateTaskId: "tpl-alert",
      runSeq: 3,
      status: "failed",
      silent: false,
      paused: false,
      title: "告警巡检",
      text: "检查线上 CLS 错误",
      result: "上游接口 502 超时",
      time: "09:00",
      at: 900,
      repeat: { kind: "interval", everyMinutes: 30 },
    },
    {
      id: "sch:paused",
      kind: "scheduled",
      taskId: "tpl-report",
      status: "stopped",
      paused: true,
      title: "周报汇总",
      text: "整理本周研发进展",
      time: "10:00",
      at: 1000,
      repeat: { kind: "weekly", weekday: 5, time: "10:00" },
    },
    {
      id: "sch:active",
      kind: "scheduled",
      taskId: "tpl-alert",
      status: "deferred",
      paused: false,
      title: "告警巡检",
      text: "检查线上 CLS 错误",
      time: "11:00",
      at: 1100,
      sampleTimes: ["11:00", "11:30", "14:30"],
      repeat: { kind: "interval", everyMinutes: 30 },
    },
    {
      id: "proj:daily",
      kind: "projected",
      taskId: "tpl-morning",
      status: "projected",
      paused: false,
      title: "A 每日构建检查",
      text: "核对主干 CI 状态",
      time: "18:00",
      at: 1800,
      repeat: { kind: "daily", time: "18:00" },
    },
    {
      id: "run:approval",
      kind: "run",
      taskId: "c3",
      templateTaskId: "tpl-deploy",
      runSeq: 1,
      status: "approval",
      paused: false,
      title: "发布确认",
      text: "执行预发回归",
      attentionText: "等待人工批准发布",
      time: "12:00",
      at: 1200,
      repeat: null,
    },
  ];
  const helpers = {
    repeatLabel: (rep: any) => (rep?.kind === "daily" ? "每天 18:00" : rep?.kind === "weekly" ? "每周五 10:00" : rep ? "每 30 分钟" : "仅一次"),
    statusLabel: (it: any) => (it.paused ? "已暂停" : it.status === "deferred" ? "待触发" : it.status === "approval" ? "待审批" : it.status === "failed" ? "失败" : it.silent ? "静默完成" : "计划触发"),
    kindLabel: (it: any) => (it.kind === "run" ? `第 #${it.runSeq} 次` : it.kind === "projected" ? "周期计划" : "已设定"),
  };

  assert.equal(SCHEDULE_DAY_FILTERS.length, 6);
  assert.equal(SCHEDULE_DAY_SORTS.length, 5);

  // Full-day category counts
  assert.deepEqual(countScheduleDayFilters(items, "", helpers), {
    all: 6,
    rules: 3,
    active: 3,
    paused: 1,
    runs: 3,
    attention: 2,
  });

  // Search-scoped counts narrow every category tab accurately
  assert.deepEqual(countScheduleDayFilters(items, "告警", helpers), {
    all: 3,
    rules: 1,
    active: 1,
    paused: 0,
    runs: 2,
    attention: 1,
  });

  // Multi-term search across title/result/sampleTimes/status/repeat labels
  assert.deepEqual(
    filterScheduleDayItems(items, { query: "告警 502", ...helpers }).map((i: any) => i.id),
    ["run:failed"],
  );
  assert.deepEqual(
    filterScheduleDayItems(items, { query: "14:30 每 30 分钟", ...helpers }).map((i: any) => i.id),
    ["sch:active"],
  );
  assert.deepEqual(
    filterScheduleDayItems(items, { query: "每周五 已暂停", ...helpers }).map((i: any) => i.id),
    ["sch:paused"],
  );
  assert.deepEqual(
    filterScheduleDayItems(items, { query: "#3", ...helpers }).map((i: any) => i.id),
    ["run:failed"],
  );

  // Category filters
  assert.deepEqual(
    filterScheduleDayItems(items, { filter: "rules", ...helpers }).map((i: any) => i.id),
    ["sch:paused", "sch:active", "proj:daily"],
  );
  assert.deepEqual(
    filterScheduleDayItems(items, { filter: "attention", ...helpers }).map((i: any) => i.id),
    ["run:failed", "run:approval"],
  );
  assert.deepEqual(
    filterScheduleDayItems(items, { filter: "paused", ...helpers }).map((i: any) => i.id),
    ["sch:paused"],
  );

  // Sorting modes (and ensure input array is not mutated)
  const origOrder = items.map((i) => i.id);
  assert.deepEqual(
    sortScheduleDayItems(items, "time_asc").map((i: any) => i.id),
    ["run:silent", "run:failed", "sch:paused", "sch:active", "run:approval", "proj:daily"],
  );
  assert.deepEqual(
    sortScheduleDayItems(items, "time_desc").map((i: any) => i.id),
    ["proj:daily", "run:approval", "sch:active", "sch:paused", "run:failed", "run:silent"],
  );
  assert.deepEqual(
    sortScheduleDayItems(items, "rules_first").map((i: any) => i.id),
    ["sch:active", "sch:paused", "proj:daily", "run:silent", "run:failed", "run:approval"],
  );
  assert.deepEqual(
    sortScheduleDayItems(items, "status_priority").map((i: any) => i.id),
    ["run:approval", "run:failed", "sch:active", "proj:daily", "sch:paused", "run:silent"],
  );
  assert.deepEqual(
    sortScheduleDayItems(items, "title_asc").map((i: any) => i.id),
    ["run:approval", "run:silent", "run:failed", "sch:active", "sch:paused", "proj:daily"],
  );
  assert.deepEqual(
    sortScheduleDayItems(
      [
        { id: "b", title: "巡检 10", at: 1 },
        { id: "a", title: "巡检 2", at: 2 },
      ],
      "title_asc",
    ).map((i: any) => i.id),
    ["a", "b"],
  );
  assert.deepEqual(items.map((i) => i.id), origOrder);
});

test("App.vue openEmployeeTask loads historical child runs via single-task GET without triggering includeAllTasks=1", async () => {
  const source = readFileSync("web/src/App.vue", "utf8");
  const start = source.indexOf("async function openEmployeeTask(");
  const end = source.indexOf("async function employeeTabChanged(");
  assert(start >= 0 && end > start);
  const calls: string[] = [];
  let refreshed = 0;
  const context: any = {
    view: ref("employee"),
    selectedEmployee: ref("emp-1"),
    employee: ref({ id: "emp-1", tasks: [{ id: "tpl-1", status: "deferred" }], hasMoreFinishedTasks: true }),
    employeeTaskFilter: ref("active"),
    employeeTaskFocus: ref(""),
    employeeFocusedTask: ref(null),
    employeeIncludeAllTasks: ref(false),
    employeeTab: ref("chat"),
    ended: (s: string) => ["done", "failed", "stopped", "cancelled", "sealed"].includes(s),
    api: async (path: string) => {
      calls.push(path);
      if (path === "/employees/emp-1/tasks/run-99") {
        return { id: "run-99", status: "done", scheduleTemplateId: "tpl-1", runSeq: 99, delivered: true, result: "完整告警报告" };
      }
      throw Object.assign(Error("Not found"), { status: 404 });
    },
    refreshEmployee: async () => { refreshed++; },
    toast() {},
  };
  const open = vm.runInNewContext(source.slice(start, end) + "\nopenEmployeeTask", context);
  await open("run-99");

  assert.deepEqual(calls, ["/employees/emp-1/tasks/run-99"]);
  assert.equal(refreshed, 0, "must not reload whole employee when single-task GET succeeds");
  assert.equal(context.employeeIncludeAllTasks.value, false, "must never force includeAllTasks=1 for historical child runs");
  assert.equal(context.employeeFocusedTask.value?.id, "run-99");
  assert.equal(context.employeeTaskFocus.value, "run-99");
  assert.equal(context.employeeTaskFilter.value, "history");
  assert.equal(context.employeeTab.value, "tasks");
});

test("Option B frontend UI wiring covers TaskDetail, ScheduleRunHistory, EmployeeSchedule, EmployeeChat, ChatMessage, and group-map-engine", () => {
  const app = readFileSync("web/src/App.vue", "utf8");
  const detail = readFileSync("web/src/TaskDetail.vue", "utf8");
  const history = readFileSync("web/src/ScheduleRunHistory.vue", "utf8");
  const schedule = readFileSync("web/src/EmployeeSchedule.vue", "utf8");
  const chat = readFileSync("web/src/EmployeeChat.vue", "utf8");
  const msg = readFileSync("web/src/ChatMessage.vue", "utf8");

  assert(app.includes("!t.scheduleTemplateId"), "scheduledTaskCount excludes child runs");
  assert(app.includes(":focused-task=\"employeeFocusedTask\"") && app.includes("@edit-schedule=\"editEmployeeSchedule\""));

  assert(detail.includes("<ScheduleRunHistory") && detail.includes("schedule-template-panel") && detail.includes("schedule-run-crumb"));
  assert(detail.includes("下次周期触发（系统调度）") && detail.includes("本轮等待外部结果（不影响模板周期）") && detail.includes("定时规则变更记录"));
  assert(!detail.includes('name="close"'), "TaskDetail must never introduce a conflicting close icon");
  assert(history.includes("/schedules/") && history.includes("/runs?") && history.includes("beforeSeq") && history.includes("foldSilentRuns"));

  assert(schedule.includes("partitionScheduleDayItems") && schedule.includes("silent-day-bar"));
  assert(schedule.includes("agenda-active-wait") && schedule.includes("agenda-audit-hint"));
  assert(schedule.includes("filterScheduleDayItems") && schedule.includes("sortScheduleDayItems") && schedule.includes("day-toolbar"));
  assert(schedule.includes("(!item.repeat && item.taskStatus === 'running')"), "recurring templates stay editable while a child runs");
  assert(schedule.includes("item.templateTaskId") && schedule.includes("查看本次详情") && schedule.includes("管理规则"));

  assert(chat.includes("mergeServerTaskStatus") && chat.includes("res?.taskStatus") && chat.includes(":load-task=\"onLoadTask\""));
  assert(msg.includes("canLazyLoadExport") && msg.includes("resolveExportTask") && msg.includes("定时 #"));

  // Group map engine defensively excludes ended silent schedule children
  const provinces = buildProvinces([{ id: "e1", name: "巡检员", mine: true }], [{ id: "e1", name: "巡检员", mine: true }], []);
  const layout = computeGroupRealmLayout({
    provinces,
    tasks: [
      { id: "tpl-1", provinceId: "e1", status: "deferred", createdAt: 1 },
      { id: "run-silent", provinceId: "e1", status: "done", scheduleTemplateId: "tpl-1", silent: true, createdAt: 2 },
      { id: "run-deliv", provinceId: "e1", status: "done", scheduleTemplateId: "tpl-1", delivered: true, silent: false, createdAt: 3 },
    ],
  });
  const placedTaskIds = [...layout.occupied.values()].filter((n: any) => n.kind === "task").map((n: any) => n.id);
  assert.deepEqual(placedTaskIds.sort(), ["run-deliv", "tpl-1"]);
});

test("EmployeeTasks, TaskDetail, ScheduleRunHistory and EmployeeSchedule render Option B templates, child runs and silent folding in real Vue Vapor DOM", { skip: process.env.VEGA_TEST_CHROME !== "1", timeout: 45000 }, async () => {
  const [{ createServer }, { default: vue }] = await Promise.all([import("vite"), import("@vitejs/plugin-vue")]);
  const dir = await mkdtemp(join(tmpdir(), "vega-option-b-vapor-"));
  const now = Date.now();
  const tpl = {
    id: "tpl-1",
    title: "线上告警巡检",
    text: "每小时检查线上告警",
    status: "deferred",
    createdAt: now - 86400_000,
    schedule: { dueAt: now + 1800_000, repeat: { kind: "interval", everyMinutes: 60 }, request: "每 1 小时 检查线上告警" },
    scheduleStats: {
      totalRuns: 5,
      deliveredRuns: 1,
      silentRuns: 3,
      failedRuns: 1,
      activeRunId: "run-5",
      activeRunStatus: "running",
      latestRunId: "run-5",
      latestRunSeq: 5,
      latestRunStatus: "running",
    },
    scheduleSupplements: ["只汇报 P0/P1 级别异常"],
    scheduleAudit: [
      { at: now - 3600_000, source: "ui_schedule", action: "create", actorName: "alice", note: "创建每小时巡检" },
      { at: now - 1800_000, source: "chat_intake", action: "chat_overwrite_blocked", actorName: "alice", note: "拦截聊天覆盖" },
    ],
  };
  const activeChild = {
    id: "run-5",
    title: "线上告警巡检",
    text: "每小时检查线上告警",
    status: "running",
    scheduleTemplateId: "tpl-1",
    templateTitle: "线上告警巡检",
    runSeq: 5,
    scheduleFiredAt: now - 5000,
    createdAt: now - 5000,
    progress: [{ text: "正在查询告警接口" }],
  };
  const notableRuns = [
    { id: "run-4", title: "线上告警巡检", text: "巡检", status: "failed", scheduleTemplateId: "tpl-1", templateTitle: "线上告警巡检", runSeq: 4, scheduleFiredAt: now - 3600_000, createdAt: now - 3600_000, finishedAt: now - 3590_000, result: "接口超时", workSession: "s-run-4" },
    { id: "run-1", title: "线上告警巡检", text: "巡检", status: "done", delivered: true, silent: false, scheduleTemplateId: "tpl-1", templateTitle: "线上告警巡检", runSeq: 1, scheduleFiredAt: now - 14400_000, createdAt: now - 14400_000, finishedAt: now - 14380_000, summary: "发现 1 条 P0 告警", result: "完整告警详情", workSession: "s-run-1" },
  ];
  const allRuns = [
    notableRuns[0],
    { id: "run-3", title: "线上告警巡检", text: "巡检", status: "done", silent: true, scheduleTemplateId: "tpl-1", templateTitle: "线上告警巡检", runSeq: 3, scheduleFiredAt: now - 7200_000, createdAt: now - 7200_000, finishedAt: now - 7195_000, workSession: "s-run-3" },
    { id: "run-2", title: "线上告警巡检", text: "巡检", status: "done", silent: true, scheduleTemplateId: "tpl-1", templateTitle: "线上告警巡检", runSeq: 2, scheduleFiredAt: now - 10800_000, createdAt: now - 10800_000, finishedAt: now - 10795_000, workSession: "s-run-2" },
    notableRuns[1],
  ];
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <div id="tasks-host" style="width:1200px;height:700px;display:flex"></div>
    <div id="sched-host" style="width:1200px;height:700px;display:flex"></div>
    <pre id="result"></pre>
    <script type="module">
      import { createApp, h, ref, nextTick, vaporInteropPlugin } from 'vue';
      import EmployeeTasks from '/src/EmployeeTasks.vue';
      import EmployeeSchedule from '/src/EmployeeSchedule.vue';
      import '/src/style.css';
      const tpl = ${JSON.stringify(tpl)};
      const activeChild = ${JSON.stringify(activeChild)};
      const notableRuns = ${JSON.stringify(notableRuns)};
      const allRuns = ${JSON.stringify(allRuns)};
      const focus = ref('tpl-1');
      const focusedTask = ref(null);
      const mockApi = async (path) => {
        if (path.includes('/schedules/tpl-1/runs')) {
          const isAll = path.includes('filter=all');
          return { templateId: 'tpl-1', template: tpl, stats: tpl.scheduleStats, runs: isAll ? allRuns : notableRuns, hasMore: false };
        }
        if (path.includes('/tasks/run-1')) return notableRuns[1];
        if (path.includes('/schedules/summary')) {
          return { from: '2026-12-01', to: '2026-12-31', days: {}, stats: { active: 1, paused: 0, repeating: 1, total: 1 }, upcoming: [] };
        }
        if (path.includes('/schedules/day')) {
          return {
            date: '2026-12-08',
            items: [
              { id: 'r1', kind: 'run', taskId: 'run-2', templateTaskId: 'tpl-1', runSeq: 2, silent: true, status: 'done', taskStatus: 'done', title: '线上告警巡检', text: '巡检', request: '', at: 1, time: '09:00', dueAt: 1, repeat: tpl.schedule.repeat, canEdit: false, paused: false },
              { id: 'r2', kind: 'run', taskId: 'run-3', templateTaskId: 'tpl-1', runSeq: 3, silent: true, status: 'done', taskStatus: 'done', title: '线上告警巡检', text: '巡检', request: '', at: 2, time: '10:00', dueAt: 2, repeat: tpl.schedule.repeat, canEdit: false, paused: false },
              { id: 'r3', kind: 'run', taskId: 'run-1', templateTaskId: 'tpl-1', runSeq: 1, delivered: true, silent: false, status: 'done', taskStatus: 'done', title: '线上告警巡检', text: '巡检', request: '', at: 3, time: '11:00', dueAt: 3, repeat: tpl.schedule.repeat, result: '发现 P0', canEdit: false, paused: false },
              { id: 's1', kind: 'scheduled', taskId: 'tpl-1', status: 'deferred', taskStatus: 'running', title: '线上告警巡检', text: '巡检', request: '', at: 4, time: '12:00', dueAt: tpl.schedule.dueAt, repeat: tpl.schedule.repeat, activeRunId: 'run-5', activeRunStatus: 'deferred', activeRunNextCheckAt: ${now + 300_000}, activeRunWaitCount: 1, activeRunCheckpoint: '等待外部作业 job-5', lastAudit: tpl.scheduleAudit[1], canEdit: true, paused: false },
            ],
          };
        }
        return {};
      };
      const tasksHost = document.querySelector('#tasks-host');
      createApp({
        render: () => h(EmployeeTasks, {
          employeeId: 'emp-1',
          api: mockApi,
          running: [activeChild],
          attention: [],
          waiting: [tpl],
          history: [],
          filter: 'active',
          focus: focus.value,
          focusedTask: focusedTask.value,
          canManageSchedule: true,
          act: async () => true,
          onSelect: async (id) => {
            focus.value = id;
            if (id === 'run-1') focusedTask.value = await mockApi('/employees/emp-1/tasks/run-1');
          },
        }),
      }).use(vaporInteropPlugin).mount(tasksHost);

      const schedHost = document.querySelector('#sched-host');
      createApp({
        render: () => h(EmployeeSchedule, {
          employeeId: 'emp-1',
          api: mockApi,
          canManage: true,
          sleeping: false,
          revision: 1,
        }),
      }).use(vaporInteropPlugin).mount(schedHost);

      const flush = async () => { await new Promise((r) => setTimeout(r, 80)); await nextTick(); };
      try {
        await flush();
        const scheduleCards = tasksHost.querySelectorAll('.schedule-group-card').length;
        const activeChildRows = tasksHost.querySelectorAll('.schedule-active-child').length;
        const hasTemplatePanel = !!tasksHost.querySelector('.schedule-template-panel');
        const hasAuditDetails = !!tasksHost.querySelector('.schedule-audit');
        const auditItemCount = tasksHost.querySelectorAll('.schedule-audit-list .schedule-audit-item').length;
        const hasSilentHintBar = !!tasksHost.querySelector('.silent-hint-bar');
        const notableRowCount = tasksHost.querySelectorAll('.run-history .run-row').length;

        // Switch ScheduleRunHistory filter to "all" and verify silent folding + expand
        const allTab = [...tasksHost.querySelectorAll('.run-filter-chip')].find((b) => b.textContent.includes('全部'));
        allTab.click();
        await flush();
        const foldedSilentGroups = tasksHost.querySelectorAll('.silent-fold-btn').length;
        tasksHost.querySelector('.silent-fold-btn').click();
        await nextTick();
        const expandedSilentRows = tasksHost.querySelectorAll('.silent-group-items .run-row').length;

        // Click a delivered child run to verify child breadcrumb renders in TaskDetail
        const openRun1 = [...tasksHost.querySelectorAll('.run-history .run-row')].find((el) => el.textContent.includes('#1'))?.querySelector('.run-open-btn');
        openRun1.click();
        await flush();
        const hasChildCrumb = !!tasksHost.querySelector('.schedule-run-crumb');
        const crumbText = tasksHost.querySelector('.schedule-run-crumb')?.textContent || '';

        // Verify EmployeeSchedule day silent folding & editable recurring template while running
        const initialAgendaCards = schedHost.querySelectorAll('.agenda-card').length;
        const hasAgendaActiveWait = !!schedHost.querySelector('.agenda-active-wait');
        const hasAgendaAuditHint = !!schedHost.querySelector('.agenda-audit-hint');
        const hasDaySilentBar = !!schedHost.querySelector('.silent-day-bar');
        const editBtn = [...schedHost.querySelectorAll('.agenda-actions button')].find((b) => b.textContent.includes('编辑'));
        const editDisabledWhileChildRunning = editBtn ? editBtn.disabled : null;
        schedHost.querySelector('.silent-day-bar button').click();
        await nextTick();
        const expandedAgendaCards = schedHost.querySelectorAll('.agenda-card').length;

        // Verify EmployeeSchedule right-pane custom sort popover, keyboard/click-outside, filter chip, search, shortcut, form coexistence, and responsive layout
        const sortTrigger = schedHost.querySelector('.sort-trigger');
        sortTrigger.click();
        await nextTick();
        const sortMenuOpenCount = schedHost.querySelectorAll('.sort-menu .sort-option').length;

        // Keyboard ArrowDown + Escape returns focus to trigger
        sortTrigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
        await nextTick();
        const sortMenuEl = schedHost.querySelector('.sort-menu');
        sortMenuEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await nextTick();
        const closedByEscape = !schedHost.querySelector('.sort-menu');

        // Re-open and close by click-outside
        sortTrigger.click();
        await nextTick();
        document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
        await nextTick();
        const closedByOutside = !schedHost.querySelector('.sort-menu');

        // Re-open and choose time_desc, then verify order
        sortTrigger.click();
        await nextTick();
        schedHost.querySelector('.sort-option[data-sort="time_desc"]').click();
        await nextTick();
        const firstTimeDesc = schedHost.querySelector('.agenda-card .agenda-time time')?.textContent?.trim() || '';

        // Choose rules_first and verify scheduled card comes first
        sortTrigger.click();
        await nextTick();
        schedHost.querySelector('.sort-option[data-sort="rules_first"]').click();
        await nextTick();
        const firstRulesFirstKind = schedHost.querySelector('.agenda-card')?.classList.contains('scheduled') || false;

        // Filter chip "定时规则"
        const rulesChip = [...schedHost.querySelectorAll('.day-filter-chip')].find((b) => b.textContent.includes('定时规则'));
        rulesChip.click();
        await nextTick();
        const rulesOnlyCards = schedHost.querySelectorAll('.agenda-card').length;

        // '/' shortcut focuses search input
        document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '/', bubbles: true }));
        await nextTick();
        const searchInput = schedHost.querySelector('.day-search input');
        const slashFocusedSearch = document.activeElement === searchInput;

        // Unmatched search shows empty-filtered state
        searchInput.value = '不存在的关键词';
        searchInput.dispatchEvent(new Event('input', { bubbles: true }));
        await nextTick();
        const emptyFilteredText = schedHost.querySelector('.schedule-empty strong')?.textContent?.trim() || '';

        // Reset restores all expanded cards
        schedHost.querySelector('.day-reset-btn').click();
        await nextTick();
        const resetAgendaCards = schedHost.querySelectorAll('.agenda-card').length;

        // Create schedule form opens cleanly alongside toolbar and closes on Escape
        const createBtn = [...schedHost.querySelectorAll('.day-actions button')].find((b) => b.textContent.includes('设定定时会话'));
        createBtn.click();
        await nextTick();
        const formOpenedCleanly = !!schedHost.querySelector('.schedule-form');
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await nextTick();
        const formClosedByEscape = !schedHost.querySelector('.schedule-form');

        // Verify zero horizontal overflow on desktop & narrow mobile widths
        const toolbarDesktopOverflow = schedHost.querySelector('.day-toolbar').scrollWidth > schedHost.querySelector('.day-toolbar').clientWidth + 1;
        schedHost.style.width = '390px';
        await nextTick();
        const toolbarMobileOverflow = schedHost.querySelector('.day-toolbar').scrollWidth > schedHost.querySelector('.day-toolbar').clientWidth + 1;

        document.querySelector('#result').textContent = JSON.stringify({
          scheduleCards, activeChildRows, hasTemplatePanel, hasAuditDetails, auditItemCount, hasSilentHintBar, notableRowCount,
          foldedSilentGroups, expandedSilentRows, hasChildCrumb, crumbText,
          initialAgendaCards, hasAgendaActiveWait, hasAgendaAuditHint, hasDaySilentBar, editDisabledWhileChildRunning, expandedAgendaCards,
          sortMenuOpenCount, closedByEscape, closedByOutside, firstTimeDesc, firstRulesFirstKind,
          rulesOnlyCards, slashFocusedSearch, emptyFilteredText, resetAgendaCards,
          formOpenedCleanly, formClosedByEscape, toolbarDesktopOverflow, toolbarMobileOverflow,
        });
      } catch (error) {
        document.querySelector('#result').textContent = JSON.stringify({ error: String(error?.stack || error) });
      }
    </script>`;
  const vite = await createServer({
    configFile: false,
    root: "web",
    plugins: [vue(), {
      name: "option-b-vapor-fixture",
      configureServer(server) {
        server.middlewares.use(async (req, res, next) => {
          if (req.url !== "/option-b-vapor.html") { next(); return; }
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.end(await server.transformIndexHtml(req.url, html));
        });
      },
    }],
    server: { port: 0, host: "127.0.0.1" },
    logLevel: "silent",
  });
  try {
    await vite.listen();
    const { port } = vite.httpServer!.address() as any;
    const { stdout: output } = await promisify(execFile)(
      process.env.VEGA_CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe",
      ["--headless=new", "--no-first-run", "--no-default-browser-check", "--no-sandbox", "--disable-gpu", "--user-data-dir=" + join(dir, "profile"), "--virtual-time-budget=5000", "--dump-dom", `http://127.0.0.1:${port}/option-b-vapor.html`],
      { encoding: "utf8", timeout: 30000, windowsHide: true },
    );
    const parsed = JSON.parse(output.match(/<pre id="result">([\s\S]*?)<\/pre>/)![1]);
    assert.equal(parsed.error, undefined, parsed.error);
    assert.equal(parsed.scheduleCards, 1);
    assert.equal(parsed.activeChildRows, 1);
    assert.equal(parsed.hasTemplatePanel, true);
    assert.equal(parsed.hasAuditDetails, true);
    assert.equal(parsed.auditItemCount, 2);
    assert.equal(parsed.hasSilentHintBar, true);
    assert.equal(parsed.notableRowCount, 3); // activeChild (#5) + failed (#4) + delivered (#1)
    assert.equal(parsed.foldedSilentGroups, 1);
    assert.equal(parsed.expandedSilentRows, 2); // #3 and #2 folded together
    assert.equal(parsed.hasChildCrumb, true);
    assert(parsed.crumbText.includes("#1") && parsed.crumbText.includes("线上告警巡检"));
    assert.equal(parsed.initialAgendaCards, 2); // delivered run + scheduled template (2 silent folded!)
    assert.equal(parsed.hasAgendaActiveWait, true);
    assert.equal(parsed.hasAgendaAuditHint, true);
    assert.equal(parsed.hasDaySilentBar, true);
    assert.equal(parsed.editDisabledWhileChildRunning, false);
    assert.equal(parsed.expandedAgendaCards, 4);
    assert.equal(parsed.sortMenuOpenCount, 5);
    assert.equal(parsed.closedByEscape, true);
    assert.equal(parsed.closedByOutside, true);
    assert.equal(parsed.firstTimeDesc, "12:00");
    assert.equal(parsed.firstRulesFirstKind, true);
    assert.equal(parsed.rulesOnlyCards, 1);
    assert.equal(parsed.slashFocusedSearch, true);
    assert.equal(parsed.emptyFilteredText, "没有找到匹配的定时会话");
    assert.equal(parsed.resetAgendaCards, 4);
    assert.equal(parsed.formOpenedCleanly, true);
    assert.equal(parsed.formClosedByEscape, true);
    assert.equal(parsed.toolbarDesktopOverflow, false);
    assert.equal(parsed.toolbarMobileOverflow, false);
  } finally {
    await vite.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
