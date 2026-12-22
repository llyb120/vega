import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { highlightParts, searchTasks } from "../shared/task-search";

test("searchTasks matches titles, full result content, stepOutputs, deliverables, and supports multi-term + status filters", () => {
  const now = Date.now();
  const entries = [
    {
      memberId: "emp-1",
      memberName: "情报开发测试",
      task: {
        id: "t-following",
        title: "【PC情报】Following 指标支持管理端配置",
        text: "需求：支持下载表头按 metric_display_titles 导出",
        status: "done",
        createdAt: now - 5000,
        finishedAt: now - 1000,
        summary: "前端与后端均已合入 develop",
        result: "导出 xlsx 表头已改为管理端配置文案，留存项无管理端记录仍回退。",
        stepOutputs: [
          { step: 1, label: "后端接口改造", text: "在 services/v3 新增 metric_display_titles 字段映射" },
        ],
        deliverableFiles: [{ name: "Following_pc_2026-10-29.xlsx" }],
        requester: { kind: "user", id: "u1", name: "admin" },
      },
    },
    {
      memberId: "emp-1",
      memberName: "情报开发测试",
      task: {
        id: "t-tooltip",
        title: "修复 TAPD 缺陷 1020427644167005582",
        text: "中文态即将发布游戏发布时间 tooltip 文案缺失",
        status: "running",
        createdAt: now - 2000,
        progress: [{ text: "正在核对 Learn More 跳转链接" }],
        requester: { kind: "user", id: "u2", name: "chen.lv" },
      },
    },
    {
      memberId: "emp-2",
      memberName: "设计助手",
      task: {
        id: "t-icon",
        title: "替换五角星图标为 home 仓 SvgIcon",
        text: "按设计稿还原搜索框并替换图标",
        status: "waiting",
        waiting: "请确认 Confirm/Cancel 按钮是否全部移除",
        createdAt: now - 1000,
        requester: { kind: "user", id: "u1", name: "admin" },
      },
    },
  ];

  // 1. Content match inside result
  const resHits = searchTasks(entries, "xlsx 留存项");
  assert.equal(resHits.length, 1);
  assert.equal(resHits[0].id, "t-following");
  assert.equal(resHits[0].hitField, "交付结果");
  assert.match(resHits[0].snippet, /xlsx/);

  // 2. Content match inside stepOutputs
  const stepHits = searchTasks(entries, "services/v3");
  assert.equal(stepHits.length, 1);
  assert.equal(stepHits[0].id, "t-following");
  assert.equal(stepHits[0].hitField, "步骤产出");

  // 3. Content match inside progress
  const progHits = searchTasks(entries, "Learn More");
  assert.equal(progHits.length, 1);
  assert.equal(progHits[0].id, "t-tooltip");
  assert.equal(progHits[0].hitField, "进度动态");

  // 4. Content match inside waiting prompt + status filter
  const waitHits = searchTasks(entries, "Confirm/Cancel", { status: "attention" });
  assert.equal(waitHits.length, 1);
  assert.equal(waitHits[0].id, "t-icon");
  assert.equal(waitHits[0].hitField, "待处理");
  assert.equal(searchTasks(entries, "Confirm/Cancel", { status: "ended" }).length, 0);

  // 5. Member filter
  assert.equal(searchTasks(entries, "", { memberId: "emp-2" }).length, 1);
});

test("highlightParts splits case-insensitive query tokens safely", () => {
  const parts = highlightParts("导出 XLSX 表头支持 metric_display_titles", "xlsx display");
  assert.deepEqual(
    parts.filter((p) => p.match).map((p) => p.text),
    ["XLSX", "display"],
  );
  assert.equal(parts.map((p) => p.text).join(""), "导出 XLSX 表头支持 metric_display_titles");
});

test("searchTasks excludes silent recurring child runs by default, exposes schedule metadata, and supports includeSilent=true", () => {
  const now = Date.now();
  const entries = [
    {
      task: {
        id: "tpl-cls",
        title: "CLS 告警巡检",
        text: "每小时巡检 CLS 异常日志",
        status: "deferred",
        createdAt: now - 10_000,
        schedule: { dueAt: now + 3600_000, repeat: { kind: "interval", everyMinutes: 60 }, request: "每 1 小时巡检" },
      },
    },
    {
      task: {
        id: "run-1",
        title: "CLS 告警巡检 #1",
        templateTitle: "CLS 告警巡检",
        text: "每小时巡检 CLS 异常日志",
        status: "done",
        scheduleTemplateId: "tpl-cls",
        runSeq: 1,
        silent: true,
        summary: "本轮无新告警",
        createdAt: now - 8000,
        finishedAt: now - 7000,
      },
    },
    {
      task: {
        id: "run-2",
        title: "CLS 告警巡检 #2",
        templateTitle: "CLS 告警巡检",
        text: "每小时巡检 CLS 异常日志",
        status: "done",
        scheduleTemplateId: "tpl-cls",
        runSeq: 2,
        delivered: true,
        summary: "发现 gateway 502 异常并已推送测试群",
        createdAt: now - 4000,
        finishedAt: now - 3000,
      },
    },
  ];

  const defaultHits = searchTasks(entries, "CLS");
  assert.deepEqual(defaultHits.map((h) => h.id).sort(), ["run-2", "tpl-cls"]);
  const tplHit = defaultHits.find((h) => h.id === "tpl-cls")!;
  assert.equal(tplHit.isScheduleTemplate, true);
  const run2Hit = defaultHits.find((h) => h.id === "run-2")!;
  assert.equal(run2Hit.scheduleTemplateId, "tpl-cls");
  assert.equal(run2Hit.runSeq, 2);
  assert.equal(run2Hit.silent, undefined);

  const withSilent = searchTasks(entries, "CLS", { includeSilent: true });
  assert.equal(withSilent.length, 3);
  const run1Hit = withSilent.find((h) => h.id === "run-1")!;
  assert.equal(run1Hit.silent, true);
  assert.equal(run1Hit.runSeq, 1);

  const bySeq = searchTasks(entries, "#2");
  assert.equal(bySeq.length, 1);
  assert.equal(bySeq[0].id, "run-2");
});

test("Global command palette completes task search from the server for every own bot", () => {
  const palette = readFileSync("web/src/GlobalCommandPalette.vue", "utf8");
  assert(palette.includes("searchTasksRemote: Function"), "palette should accept a remote task search prop");
  assert(palette.includes("remoteController?.abort()"), "palette should cancel stale remote searches");
  assert(palette.includes('task:${hit?.employeeId || ""}:${hit?.id || ""}'), "remote hits are keyed per bot so same-id tasks stay apart");
  const app = readFileSync("web/src/App.vue", "utf8");
  assert(app.includes(':search-tasks-remote="searchPaletteTasks"'), "App should pass the remote task search into the palette");
  assert(app.includes("/tasks/search?"), "App should reuse the per-bot task search endpoint instead of a new API");
});

test("GroupWork and WorkPanel share a unified wide width without detail-switch flicker and wire TaskSearchModal", () => {
  for (const file of ["web/src/GroupWork.vue", "web/src/WorkPanel.vue"]) {
    const src = readFileSync(file, "utf8");
    assert(!src.includes(":has(.detail)"), `${file} should not change width when toggling detail view`);
    assert(src.includes("import TaskSearchModal from \"./TaskSearchModal.vue\""), `${file} should mount TaskSearchModal`);
    assert(src.includes("<TaskSearchModal"), `${file} should render TaskSearchModal`);
    assert(src.includes('aria-label="搜索任务"'), `${file} should offer a task search button`);
    assert(!src.includes("transform: translateY(-1px)"), `${file} should not float cards on hover`);
  }
});

test("an internal review pause is searchable without requiring attention", () => {
  const entries = [{ memberId: "emp", memberName: "alpha", task: {
    id: "review", createdAt: 10, status: "review_paused", waiting: "缺少页面快照", text: "核对显示",
  } }];
  assert.equal(searchTasks(entries, "页面快照", {status:"waiting"}).length, 1);
  for (const status of ["attention", "active", "ended"] as const)
    assert.equal(searchTasks(entries, "", {status}).length, 0);
});
