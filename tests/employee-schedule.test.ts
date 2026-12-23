import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Store } from "../server/core/store";
import { Vault } from "../server/core/vault";
import { Employee } from "../server/core/employee";
import { inspectTaskContext } from "../server/core/phase-context";
import { scheduleTemplateStatusLabel } from "../web/src/task-status.js";
import { beijingTimestamp } from "../shared/time";
import {
  buildMonthGrid,
  formatRepeatLabel,
  nextRepeatDue,
  parseDateKey,
  parseMonthKey,
  parseTimeKey,
  projectScheduleDay,
  summarizeScheduleRange,
} from "../shared/schedule-calendar";
import { EMPLOYEE_TABS, formatRoute, parseRoute } from "../web/src/router.js";

async function makeEmployee() {
  const store = await Store.open(":memory:");
  const employee = new Employee(store, new Vault(store), {
    run: async () => {},
    cancel: () => {},
    isRunning: () => false,
    config: async () => ({ scenes: { lightweight: ["p/m"], coding: ["p/m"], computer: ["p/m"] }, model: "p/m" }),
    emit: () => {},
  });
  employee.wake = () => {};
  return { store, employee };
}

test("schedule calendar helpers validate dates, build 6x7 Monday-first grids, and format repeat labels", () => {
  assert.deepEqual(parseDateKey("2026-11-30"), { year: 2026, month: 11, day: 30 });
  assert.equal(parseDateKey("2026-02-30"), null);
  assert.equal(parseDateKey("bad"), null);
  assert.deepEqual(parseMonthKey("2026-11"), { year: 2026, month: 11 });
  assert.equal(parseMonthKey("2026-13"), null);
  assert.deepEqual(parseTimeKey("9:05"), { hour: 9, minute: 5, normalized: "09:05" });
  assert.equal(parseTimeKey("24:00"), null);

  const nov = buildMonthGrid(2026, 11);
  assert.equal(nov.length, 42);
  // 2026-11-01 is Sunday, so Monday-first grid starts on 2026-10-26 (Monday)
  assert.equal(nov[0].dateKey, "2026-10-26");
  assert.equal(nov[0].weekday, 1);
  assert.equal(nov[0].inMonth, false);
  assert.equal(nov[6].dateKey, "2026-11-01");
  assert.equal(nov[6].inMonth, true);

  assert.equal(formatRepeatLabel(null), "仅一次");
  assert.equal(formatRepeatLabel({ kind: "daily", time: "09:00" }), "每天 09:00");
  assert.equal(formatRepeatLabel({ kind: "daily", time: "09:00", weekdays: [1, 2, 3, 4, 5] }), "工作日 09:00");
  assert.equal(formatRepeatLabel({ kind: "weekly", weekday: 3, time: "18:30" }), "每周三 18:30");
  assert.equal(formatRepeatLabel({ kind: "weekly", weekday: 1, weekdays: [1, 3, 5], time: "09:00" }), "每周一、三、五 09:00");
  assert.equal(formatRepeatLabel({ kind: "interval", everyMinutes: 15 }), "每天 · 每 15 分钟");
  assert.equal(formatRepeatLabel({ kind: "interval", everyMinutes: 120 }), "每天 · 每 2 小时");
  assert.equal(
    formatRepeatLabel({ kind: "interval", everyMinutes: 30, weekdays: [1, 2, 3, 4, 5], windowStart: "09:00", windowEnd: "18:00" }),
    "工作日 09:00–18:00 · 每 30 分钟",
  );
  assert.equal(
    formatRepeatLabel({ kind: "interval", everyMinutes: 30, startDate: "2026-12-01", endDate: "2026-12-01", windowStart: "09:00", windowEnd: "12:00" }),
    "2026-12-01 当日 09:00–12:00 · 每 30 分钟",
  );
});

test("projectScheduleDay projects one-time, repeating, interval, paused, and historical runs per single date", () => {
  const onceDue = beijingTimestamp(2026, 11, 2, 14, 30); // 2026-12-02 14:30
  const dailyDue = beijingTimestamp(2026, 11, 1, 9, 0); // 2026-12-01 09:00
  const weeklyDue = beijingTimestamp(2026, 11, 2, 18, 0); // 2026-12-02 (Wed) 18:00
  const intervalDue = beijingTimestamp(2026, 11, 1, 10, 0); // 2026-12-01 10:00
  const pausedDue = beijingTimestamp(2026, 11, 1, 15, 0); // 2026-12-01 15:00
  const pastRunAt = beijingTimestamp(2026, 10, 30, 9, 0); // 2026-11-30 09:00

  const tasks = [
    {
      id: "t-once",
      title: "发布前检查",
      text: "检查版本与构建产物",
      status: "deferred",
      schedule: { dueAt: onceDue, request: "2026-12-02 14:30 检查版本与构建产物" },
    },
    {
      id: "t-daily",
      text: "每日晨报",
      status: "deferred",
      schedule: { dueAt: dailyDue, repeat: { kind: "daily" as const, time: "09:00" }, request: "每天 09:00 每日晨报" },
    },
    {
      id: "t-weekly",
      text: "周三周报汇总",
      status: "deferred",
      schedule: { dueAt: weeklyDue, repeat: { kind: "weekly" as const, weekday: 3, time: "18:00" }, request: "每周三 18:00 周三周报汇总" },
    },
    {
      id: "t-interval",
      text: "服务心跳巡检",
      status: "deferred",
      schedule: { dueAt: intervalDue, repeat: { kind: "interval" as const, everyMinutes: 30 }, request: "每 30 分钟 服务心跳巡检" },
    },
    {
      id: "t-paused",
      text: "已暂停的日报",
      status: "stopped",
      schedule: { dueAt: pausedDue, repeat: { kind: "daily" as const, time: "15:00" }, request: "每天 15:00 已暂停的日报" },
    },
  ];
  const runs = [
    {
      taskId: "t-daily",
      session: "s-run-1",
      scene: "lightweight",
      at: pastRunAt,
      ended: pastRunAt + 30_000,
      status: "deferred",
      result: "一切正常",
      wake: { kind: "schedule", text: "每日晨报", at: pastRunAt },
    },
  ];

  // 2026-11-30: only the historical run for t-daily (no future projection before dueAt); completed deferred run normalizes to done
  const nov30 = projectScheduleDay(tasks, runs, "2026-11-30");
  assert.equal(nov30.length, 1);
  assert.equal(nov30[0].kind, "run");
  assert.equal(nov30[0].status, "done");
  assert.equal(nov30[0].sessionId, "s-run-1");
  assert.equal(nov30[0].time, "09:00");

  // 2026-12-01: daily (scheduled), interval (scheduled with 28 occurrences 10:00..23:30), paused (paused)
  const dec01 = projectScheduleDay(tasks, runs, "2026-12-01");
  assert.deepEqual(dec01.map((i) => [i.taskId, i.kind, i.time]), [
    ["t-daily", "scheduled", "09:00"],
    ["t-interval", "scheduled", "10:00"],
    ["t-paused", "scheduled", "15:00"],
  ]);
  assert.equal(dec01[1].occurrenceCount, 28);
  assert.equal(dec01[1].sampleTimes?.[0], "10:00");
  assert.equal(dec01[1].sampleTimes?.at(-1), "23:30");
  assert.equal(dec01[2].paused, true);

  // 2026-12-02 (Wednesday): interval projected (48 times from 00:00), daily projected (09:00), once scheduled (14:30), weekly scheduled (18:00), paused NOT projected!
  const dec02 = projectScheduleDay(tasks, runs, "2026-12-02");
  assert.deepEqual(dec02.map((i) => [i.taskId, i.kind, i.time]), [
    ["t-interval", "projected", "00:00"],
    ["t-daily", "projected", "09:00"],
    ["t-once", "scheduled", "14:30"],
    ["t-weekly", "scheduled", "18:00"],
  ]);
  assert.equal(dec02[0].occurrenceCount, 48);

  // 2026-12-09 (next Wednesday): weekly is projected too
  const dec09 = projectScheduleDay(tasks, runs, "2026-12-09");
  assert.equal(dec09.some((i) => i.taskId === "t-weekly" && i.kind === "projected" && i.time === "18:00"), true);

  // Summary across range
  const summary = summarizeScheduleRange(tasks, runs, "2026-11-30", "2026-12-03");
  assert.equal(summary.days["2026-11-30"].executed, 1);
  assert.equal(summary.days["2026-12-01"].total, 3);
  assert.equal(summary.days["2026-12-01"].paused, 1);
  assert.equal(summary.days["2026-12-02"].total, 4);
  assert.equal(summary.stats.active, 4);
  assert.equal(summary.stats.paused, 1);
  assert.equal(summary.stats.repeating, 3);
});

test("Employee schedule CRUD integrates with calendar summary, day query, chat intake, pause/resume, runNow, and delete", async () => {
  const { employee, store } = await makeEmployee();
  try {
    const now = beijingTimestamp(2026, 10, 30, 10, 0); // 2026-11-30 10:00

    // Reject one-time schedule in the past
    await assert.rejects(
      () => employee.createSchedule({ text: "过去的定时", date: "2026-11-30", time: "09:00" }, { name: "alice" }, now),
      /晚于当前时间/,
    );

    // Create one-time schedule
    const created = await employee.createSchedule(
      { title: "午间巡检", text: "检查构建队列", date: "2026-12-02", time: "12:30" },
      { name: "alice" },
      now,
    );
    assert.equal(created.status, "deferred");
    assert.equal(created.dateKey, "2026-12-02");

    // Create daily schedule (with chat intake alongside it)
    const daily = await employee.createSchedule(
      { text: "汇总日报", date: "2026-11-30", time: "18:00", repeat: { kind: "daily", time: "18:00" } },
      { name: "alice" },
      now,
    );
    assert.equal(daily.dateKey, "2026-11-30");

    const fromChat = await employee.acceptUserSchedule("明天早上 9 点检查 CI", now);
    assert.ok(fromChat?.taskId);

    // Summary only reports lightweight counts for the month
    const summary = await employee.scheduleSummary({ month: "2026-12" }, now);
    assert.equal(summary.stats.active, 3);
    assert.equal(summary.days["2026-12-01"].total, 2); // chat schedule (09:00) + daily projected (18:00)
    assert.equal(summary.days["2026-12-02"].total, 2); // created once (12:30) + daily projected (18:00)

    // Day query returns only requested date's items
    const dec02 = await employee.scheduleDay("2026-12-02");
    assert.equal(dec02.date, "2026-12-02");
    assert.deepEqual(dec02.items.map((i) => [i.title, i.time]), [
      ["午间巡检", "12:30"],
      ["汇总日报", "18:00"],
    ]);

    // Pause one-time schedule
    const paused = await employee.updateSchedule(created.id, { enabled: false }, now);
    assert.equal(paused.status, "stopped");
    const dec02Paused = await employee.scheduleDay("2026-12-02");
    assert.equal(dec02Paused.items.find((i) => i.taskId === created.id)?.paused, true);

    // Edit title, time & re-enable
    const updated = await employee.updateSchedule(
      created.id,
      { title: "下午巡检", text: "检查发布与构建", date: "2026-12-03", time: "16:00", enabled: true },
      now,
    );
    assert.equal(updated.status, "deferred");
    assert.equal(updated.dateKey, "2026-12-03");

    const dec03 = await employee.scheduleDay("2026-12-03");
    assert.equal(dec03.items.some((i) => i.taskId === created.id && i.title === "下午巡检" && i.time === "16:00"), true);

    // Delete removes a deferred schedule cleanly (task + runs)
    const deletedDaily = await employee.deleteSchedule(daily.id);
    assert.equal(deletedDaily.ok, true);
    const dec03AfterDailyDelete = await employee.scheduleDay("2026-12-03");
    assert.equal(dec03AfterDailyDelete.items.some((i) => i.taskId === daily.id), false);

    // Run immediately queues the task for execution
    const triggered = await employee.runScheduleNow(created.id, now);
    assert.equal(triggered.status, "queued");
  } finally {
    employee.close();
    store.close();
  }
});

test("flexible repeat rules support always-on daily/workday/window intervals and single-day repeat bounds", async () => {
  const { employee, store } = await makeEmployee();
  try {
    // 2026-12-04 is Friday 17:45 Beijing time
    const fridayLate = beijingTimestamp(2026, 11, 4, 17, 45);

    // 1) Interval repeating every day (no date required!), with daily window 09:00-18:00
    const dailyWindow = await employee.createSchedule(
      {
        title: "工作时段巡检",
        text: "每 30 分钟检查告警",
        repeat: { kind: "interval", everyMinutes: 30, weekdays: [1, 2, 3, 4, 5], windowStart: "09:00", windowEnd: "18:00" },
      },
      { name: "alice" },
      fridayLate,
    );
    // Next slot after Fri 17:45 with window 09:00-18:00 (step 30m) is Mon 2026-12-07 09:00!
    assert.equal(dailyWindow.dateKey, "2026-12-07");
    assert.equal(dailyWindow.schedule?.dueAt, beijingTimestamp(2026, 11, 7, 9, 0));

    // Saturday & Sunday must NOT show workday rule; Monday shows 19 slots (09:00..18:00)
    const sat = await employee.scheduleDay("2026-12-05");
    assert.equal(sat.items.some((i) => i.taskId === dailyWindow.id), false);
    const mon = await employee.scheduleDay("2026-12-07");
    const monItem = mon.items.find((i) => i.taskId === dailyWindow.id);
    assert.ok(monItem);
    assert.equal(monItem.occurrenceCount, 19);
    assert.equal(monItem.sampleTimes?.[0], "09:00");
    assert.equal(monItem.sampleTimes?.at(-1), "18:00");

    // 2) Single-day interval repeat (only on 2026-12-06 between 10:00 and 12:00 every 30 minutes)
    const singleDay = await employee.createSchedule(
      {
        title: "周日压测巡检",
        text: "压测监控",
        repeat: { kind: "interval", everyMinutes: 30, startDate: "2026-12-06", endDate: "2026-12-06", windowStart: "10:00", windowEnd: "12:00" },
      },
      { name: "alice" },
      fridayLate,
    );
    assert.equal(singleDay.dateKey, "2026-12-06");
    assert.equal(singleDay.schedule?.dueAt, beijingTimestamp(2026, 11, 6, 10, 0));
    const sun = await employee.scheduleDay("2026-12-06");
    assert.equal(sun.items.find((i) => i.taskId === singleDay.id)?.occurrenceCount, 5); // 10:00, 10:30, 11:00, 11:30, 12:00
    // Must NOT project onto Monday 2026-12-07!
    const monAfter = await employee.scheduleDay("2026-12-07");
    assert.equal(monAfter.items.some((i) => i.taskId === singleDay.id), false);
    // Past endDate returns null from nextRepeatDue
    assert.equal(
      nextRepeatDue(singleDay.schedule!.repeat!, beijingTimestamp(2026, 11, 6, 12, 0)),
      null,
    );

    // 3) Multi-weekday weekly schedule (Mon/Wed/Fri at 09:30, no date required!)
    const multiWeek = await employee.createSchedule(
      {
        title: "一三五站会",
        text: "汇总进展",
        repeat: { kind: "weekly", weekday: 1, weekdays: [1, 3, 5], time: "09:30" },
      },
      { name: "alice" },
      fridayLate,
    );
    assert.equal(multiWeek.dateKey, "2026-12-07");
    const tue = await employee.scheduleDay("2026-12-08");
    const wed = await employee.scheduleDay("2026-12-09");
    assert.equal(tue.items.some((i) => i.taskId === multiWeek.id), false);
    assert.equal(wed.items.some((i) => i.taskId === multiWeek.id && i.time === "09:30"), true);
  } finally {
    employee.close();
    store.close();
  }
});

test("schedule tab routing and incremental per-date UI wiring stay consistent", () => {
  assert.equal(EMPLOYEE_TABS.includes("schedule"), true);
  assert.deepEqual(parseRoute("/employees/e1/schedule"), { view: "employee", employee: "e1", tab: "schedule" });
  assert.equal(formatRoute({ view: "employee", employee: "e1", tab: "schedule" }), "/employees/e1/schedule");

  const header = readFileSync("web/src/EmployeeHeader.vue", "utf8");
  const app = readFileSync("web/src/App.vue", "utf8");
  const scheduleVue = readFileSync("web/src/EmployeeSchedule.vue", "utf8");
  const apiRoute = readFileSync("server/routes/api/[...path].ts", "utf8");

  assert(header.includes('schedule: "calendar"'));
  assert.match(app, /\[["']schedule["'],\s*["']日程表["']\]/);
  assert(app.includes("<EmployeeSchedule"));
  assert(scheduleVue.includes("/summary?from=") && scheduleVue.includes("/day?date="));
  assert(scheduleVue.includes("dayCache") && scheduleVue.includes("DAY_BATCH_SIZE"));
  assert(scheduleVue.includes(':key="selectedDate"'));
  assert(apiRoute.includes('path[2] === "schedules"') && apiRoute.includes('path[3] === "summary"') && apiRoute.includes('path[3] === "day"'));
});

test("Option B schedule calendar projects child runs with templateTaskId/silentExecuted, supports manual runNow & live template edits", async () => {
  const { employee, store } = await makeEmployee();
  try {
    const now = beijingTimestamp(2026, 11, 8, 9, 0); // 2026-12-08 09:00
    const tpl = await employee.createSchedule(
      {
        title: "每小时服务巡检",
        text: "检查线上接口健康状态",
        repeat: { kind: "interval", everyMinutes: 60 },
      },
      { name: "alice" },
      now,
    );
    const origDueAt = tpl.schedule!.dueAt;

    // runScheduleNow on repeating template spawns a child without disturbing dueAt
    const manual = await employee.runScheduleNow(tpl.id, now + 60_000);
    assert.equal(manual.id, tpl.id);
    assert.ok(manual.runTaskId && manual.runTaskId !== tpl.id);
    assert.equal(manual.status, "queued");
    const tplAfterManual = await employee.findTask(tpl.id);
    assert.equal(tplAfterManual?.schedule?.dueAt, origDueAt);

    // Editing a recurring template is ALLOWED while a child run is active (applies to future runs)
    const edited = await employee.updateSchedule(tpl.id, { title: "每小时巡检 v2", text: "检查接口与队列延迟" }, now + 61_000);
    assert.equal(edited.status, "deferred");
    const childWhileActive = await employee.findTask(manual.runTaskId!);
    assert.equal(childWhileActive?.text, "检查线上接口健康状态", "active child keeps its immutable snapshot");

    // Rejects updateSchedule/runScheduleNow/deleteSchedule directly on child run ID
    await assert.rejects(() => employee.updateSchedule(manual.runTaskId!, { title: "nope" }, now + 62_000), /所属定时模板/);
    await assert.rejects(() => employee.runScheduleNow(manual.runTaskId!, now + 62_000), /所属定时模板/);
    await assert.rejects(() => employee.deleteSchedule(manual.runTaskId!), /所属定时模板/);

    // Execute child #1 (silent) and child #2 (delivered)
    let callCount = 0;
    employee.runtime.run = async (session) => {
      callCount++;
      const s = await store.session(session);
      if (callCount === 2) {
        await employee.execute(s.taskId!, {
          action: "complete",
          deliverableRef: [],
          text: "发现 1 个超时告警已通知",
          summary: "超时告警已通知",
        });
      }
    };
    await employee.tick(now + 65_000);
    for (let i = 0; i < 100 && employee.busy.size; i++) await new Promise((r) => setTimeout(r, 10));

    await employee.tick(origDueAt);
    for (let i = 0; i < 100 && employee.busy.size; i++) await new Promise((r) => setTimeout(r, 10));

    const dec08 = await employee.scheduleDay("2026-12-08");
    const runItems = dec08.items.filter((i) => i.kind === "run" && i.templateTaskId === tpl.id);
    assert.equal(runItems.length, 2);
    assert.equal(runItems[0].runSeq, 1);
    assert.equal(runItems[0].silent, true);
    assert.equal(runItems[0].delivered, false);
    assert.equal(runItems[0].canEdit, false);
    assert.equal(runItems[0].taskId, manual.runTaskId);
    assert.equal(runItems[1].runSeq, 2);
    assert.equal(runItems[1].silent, false);
    assert.equal(runItems[1].delivered, true);
    assert.equal(runItems[1].canEdit, false);

    const summary = await employee.scheduleSummary({ from: "2026-12-08", to: "2026-12-08" }, now);
    assert.equal(summary.days["2026-12-08"].executed, 2);
    assert.equal(summary.days["2026-12-08"].silentExecuted, 1);

    // deleteSchedule removes template + all children
    await employee.deleteSchedule(tpl.id);
    const remaining = (await employee.state()).tasks;
    assert.equal(remaining.length, 0);
  } finally {
    employee.close();
    store.close();
  }
});

test("minute-based interval schedules enforce a 10-minute minimum across API, re-enable, intake, and UI", async () => {
  const { employee, store } = await makeEmployee();
  try {
    const now = beijingTimestamp(2026, 11, 8, 9, 0);

    // Reject < 10 minutes on createSchedule
    for (const bad of [0, 1, 5, 9]) {
      await assert.rejects(
        () => employee.createSchedule({ text: "高频检查", repeat: { kind: "interval", everyMinutes: bad } }, { name: "alice" }, now),
        /10–10080|最低不能低于 10 分钟/,
      );
    }

    // Accept exact boundary 10 minutes
    const ok = await employee.createSchedule(
      { text: "10 分钟巡检", repeat: { kind: "interval", everyMinutes: 10 } },
      { name: "alice" },
      now,
    );
    assert.equal(ok.schedule?.repeat?.kind, "interval");
    assert.equal(ok.schedule?.repeat?.kind === "interval" ? ok.schedule.repeat.everyMinutes : 0, 10);

    // Reject updating interval below 10 minutes
    await assert.rejects(
      () => employee.updateSchedule(ok.id, { repeat: { kind: "interval", everyMinutes: 9 } }, now),
      /10–10080|最低不能低于 10 分钟/,
    );

    // Legacy persisted <10m task can still be paused, cannot be re-enabled without raising interval to >=10m
    await employee.update((s) => {
      const t = employee.task(s, ok.id);
      if (t.schedule?.repeat?.kind === "interval") t.schedule.repeat.everyMinutes = 5;
    });
    const pausedLegacy = await employee.updateSchedule(ok.id, { enabled: false }, now);
    assert.equal(pausedLegacy.status, "stopped");
    await assert.rejects(
      () => employee.updateSchedule(ok.id, { enabled: true }, now),
      /最低不能低于 10 分钟/,
    );
    // Reject resuming legacy <10m stopped/failed template via task actions (both bare resume & supplement resume)
    await assert.rejects(
      () => employee.control({ action: "resume", id: ok.id }),
      /最低不能低于 10 分钟/,
    );
    await assert.rejects(
      () => employee.control({ action: "resume", id: ok.id, text: "补充说明" }),
      /最低不能低于 10 分钟/,
    );
    const fixed = await employee.updateSchedule(ok.id, { repeat: { kind: "interval", everyMinutes: 15 }, enabled: true }, now);
    assert.equal(fixed.status, "deferred");
    assert.equal(fixed.schedule?.repeat?.kind === "interval" ? fixed.schedule.repeat.everyMinutes : 0, 15);
    // Editing a schedule refreshes template.wake.text so stale old cadence text does not linger
    const refreshedTask = await employee.findTask(ok.id);
    assert.match(refreshedTask?.wake?.text || "", /每 15 分钟/);

    // Reject direct intake of <10m repeating interval
    await assert.rejects(
      () =>
        employee.intake(
          {
            id: "schedule:low:1",
            at: now,
            kind: "schedule",
            item: { kind: "schedule", id: "low" },
            text: "检查构建",
            userInitiated: true,
            directed: true,
            schedule: { dueAt: now + 5 * 60_000, repeat: { kind: "interval", everyMinutes: 5 }, request: "每 5 分钟检查构建" },
          },
          now,
        ),
      /最低不能低于 10 分钟/,
    );

    // Frontend UI form enforces min=MIN_SCHEDULE_INTERVAL_MINUTES for minutes unit & client validation
    const scheduleVue = readFileSync("web/src/EmployeeSchedule.vue", "utf8");
    assert.match(scheduleVue, /MIN_SCHEDULE_INTERVAL_MINUTES/);
    assert.match(scheduleVue, /:min="form\.intervalUnit === 'hours' \? 1 : MIN_SCHEDULE_INTERVAL_MINUTES"/);
    assert.match(scheduleVue, /function setIntervalUnit\(/);
    assert.match(scheduleVue, /最低不能低于 \$\{MIN_SCHEDULE_INTERVAL_MINUTES\} 分钟/);
  } finally {
    employee.close();
    store.close();
  }
});

test("nextRepeatDue prevents windowed slot skipping on timer jitter and midnight collapse to 1 minute", async () => {
  // 1) Windowed 1-hour interval (09:00-18:00): firing 15ms or 5s after 10:00 must advance to 11:00, NOT skip to 12:00
  const winRule = { kind: "interval" as const, everyMinutes: 60, windowStart: "09:00", windowEnd: "18:00" };
  const tenExact = beijingTimestamp(2026, 11, 9, 10, 0);
  const elevenExact = beijingTimestamp(2026, 11, 9, 11, 0);
  assert.equal(nextRepeatDue(winRule, tenExact), elevenExact);
  assert.equal(nextRepeatDue(winRule, tenExact + 15), elevenExact);
  assert.equal(nextRepeatDue(winRule, tenExact + 5_000), elevenExact);
  // With fromSlot: true (scheduler advancing a fired slot even after multi-minute contention delay), still hits 11:00
  assert.equal(nextRepeatDue(winRule, tenExact + 5 * 60_000, { fromSlot: true }), elevenExact);

  // End-to-end tick() with 15ms timer jitter must advance template.schedule.dueAt to 11:00, not 12:00
  const { employee, store } = await makeEmployee();
  try {
    const nineAM = beijingTimestamp(2026, 11, 9, 9, 0);
    const created = await employee.createSchedule(
      { title: "工作时段每小时巡检", text: "巡检", repeat: winRule },
      { name: "alice" },
      nineAM,
    );
    assert.equal(created.schedule?.dueAt, tenExact);
    await employee.tick(tenExact + 15);
    for (let i = 0; i < 100 && employee.busy.size; i++) await new Promise((r) => setTimeout(r, 10));
    const afterTick = await employee.findTask(created.id);
    assert.equal(afterTick?.schedule?.dueAt, elevenExact);
  } finally {
    employee.close();
    store.close();
  }

  // 2) Weekday/date-bounded interval without windowStart firing at Mon 23:59 must advance to Tue 00:59 (60m), NOT Tue 00:00 (1m)
  const weekdayRule = { kind: "interval" as const, everyMinutes: 60, weekdays: [1, 2, 3, 4, 5] };
  const monLate = beijingTimestamp(2026, 11, 7, 23, 59); // 2026-12-07 is Monday
  const tueExpected = beijingTimestamp(2026, 11, 8, 0, 59);
  assert.equal(nextRepeatDue(weekdayRule, monLate), tueExpected);

  // Friday 23:59 with workday-only rule skips weekend and lands on Monday 00:00
  const friLate = beijingTimestamp(2026, 11, 4, 23, 59); // 2026-12-04 is Friday
  assert.equal(nextRepeatDue(weekdayRule, friLate), beijingTimestamp(2026, 11, 7, 0, 0));
});

test("calendar & inspect distinguish template cadence from deferred Option B child run and record scheduleAudit history", async () => {
  const { employee, store } = await makeEmployee();
  try {
    const now = beijingTimestamp(2026, 11, 8, 9, 0);
    const created = await employee.createSchedule(
      { title: "外部作业巡检", text: "巡检构建状态", repeat: { kind: "interval", everyMinutes: 60 } },
      { name: "alice" },
      now,
    );
    await employee.updateSchedule(
      created.id,
      { repeat: { kind: "interval", everyMinutes: 30 } },
      now + 60_000,
      { source: "ui_schedule", actorId: "u-alice", actorName: "alice" },
    );
    await employee.control(
      { action: "stop", id: created.id },
      { token: "", name: "alice" },
      false,
      undefined,
      { source: "ui_control", actorId: "u-alice", actorName: "alice" },
    );
    await employee.control(
      { action: "resume", id: created.id },
      { token: "", name: "alice" },
      false,
      undefined,
      { source: "ui_control", actorId: "u-alice", actorName: "alice" },
    );

    // Seed an active Option B child run parked in task_wait (status='deferred') with an ended run row
    const firedAt = beijingTimestamp(2026, 11, 8, 10, 0);
    const nextCheckAt = beijingTimestamp(2026, 11, 8, 10, 5);
    const tplDueAt = beijingTimestamp(2026, 11, 8, 10, 30);
    const childId = "t-deferred-child";
    await employee.update((s) => {
      const tpl = employee.task(s, created.id);
      tpl.schedule!.dueAt = tplDueAt;
      tpl.nextCheckAt = tplDueAt;
      tpl.scheduleStats = {
        totalRuns: 1,
        deliveredRuns: 0,
        silentRuns: 0,
        failedRuns: 0,
        activeRunId: childId,
        activeRunStatus: "deferred",
        activeRunNextCheckAt: nextCheckAt,
        activeRunWaitCount: 2,
        activeRunCheckpoint: "等待构建 job-77 完成",
      };
      s.tasks.push({
        id: childId,
        title: "外部作业巡检",
        text: "巡检构建状态",
        status: "deferred",
        createdAt: firedAt,
        scheduleFiredAt: firedAt,
        scheduleTemplateId: created.id,
        runSeq: 1,
        nextCheckAt,
        waitCount: 2,
        checkpoint: "等待构建 job-77 完成",
        profile: "lightweight",
        cwd: process.cwd(),
        owner: { token: "", name: "alice" },
        employeeId: employee.employeeId,
        plan: [],
        progress: [],
      });
      s.runs.push({
        taskId: childId,
        session: "s-c1",
        scene: "lightweight",
        at: firedAt,
        ended: firedAt + 12_000,
        status: "deferred",
        result: "waiting",
        wake: { kind: "schedule", text: "巡检构建状态", at: firedAt },
      });
    });

    const state = await employee.state();
    const tplTask = employee.task(state, created.id);
    const childTask = employee.task(state, childId);

    // 1. Audit trail records create -> update_rule -> pause -> resume
    assert.deepEqual(
      (tplTask.scheduleAudit || []).map((e) => e.action),
      ["create", "update_rule", "pause", "resume"],
    );
    assert.equal(tplTask.scheduleAudit?.[1].actorName, "alice");

    // 2. Calendar projection keeps deferred Option B child as 'deferred' (NOT falsely 'done') and populates template observability
    const dayItems = projectScheduleDay(state.tasks as any, state.runs as any, "2026-12-08");
    const runItem = dayItems.find((i) => i.kind === "run" && i.taskId === childId)!;
    assert.ok(runItem);
    assert.equal(runItem.status, "deferred", "waiting Option B child must stay 'deferred' even when run.ended is set");
    const tplItem = dayItems.find((i) => i.kind === "scheduled" && i.taskId === created.id)!;
    assert.ok(tplItem);
    assert.equal(tplItem.activeRunStatus, "deferred");
    assert.equal(tplItem.activeRunNextCheckAt, nextCheckAt);
    assert.equal(tplItem.activeRunWaitCount, 2);
    assert.equal(tplItem.lastAudit?.action, "resume");

    // 3. Frontend status helper distinguishes waiting active child from idle template
    assert.equal(scheduleTemplateStatusLabel(tplTask, childTask), "本轮等待外部结果");
    assert.equal(scheduleTemplateStatusLabel(tplTask, null), "本轮等待外部结果");

    // 4. employee_task_inspect overview renders template cadence, child external-wait line, and scheduleAudit history
    const inspect = await inspectTaskContext(store, tplTask as any, { section: "overview" }, {
      scheduleRuns: { stats: tplTask.scheduleStats, runs: [childTask as any] },
    });
    assert.match(inspect.text, /模板下次周期触发（系统调度）/);
    assert.match(inspect.text, /当前进行中子执行（等待外部结果，不影响模板周期）/);
    assert.match(inspect.text, /定时规则变更记录/);
  } finally {
    employee.close();
    store.close();
  }
});

