import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { access, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { createApp, toNodeListener } from "h3";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { TASK_BRIEF_KIND, upsertTaskBriefNote } from "../server/core/phase-context";
import { externalMcpApi } from "../server/core/external-mcp";
import { baseRecord } from "../server/core/employee-rows";
import { copyEmployeeToUser } from "../server/core/employee-copy";
import { MemoryAuditor } from "../server/core/memory-audit";
import { initialize } from "../server/core/application";
import authMiddleware from "../server/middleware/auth";
import apiHandler from "../server/routes/api/[...path]";
import { beijingParts } from "../shared/time";
import {
  DEFAULT_SLEEP_SCHEDULE,
  evaluateSleepWindow,
  formatSleepScheduleRange,
  isValidClockHHMM,
  normalizeSleepSchedule,
  validateSleepSchedule,
} from "../shared/sleep-schedule";

async function createFixture() {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(
    store,
    new Catalog(store, new Subscriptions(store, "")),
    new Chrome(store, new ChromeBridge(), ""),
  );
  engine.employee.closed = true;
  await store.put("config", {
    scenes: {
      lightweight: ["fixture/light"],
      coding: ["fixture/light"],
      computer: ["fixture/light"],
    },
    provider: {
      fixture: {
        api: "openai-completions",
        baseURL: "https://unused.test",
        models: {
          light: {
            modalities: { input: ["text", "image"] },
            limit: { context: 128000, output: 8192 },
          },
        },
      },
    },
  });
  return { store, engine };
}

async function seedUser(store: Store, id: string, username: string, role = "operator") {
  await store.run(
    "INSERT INTO web_users(id,username,password,role,disabled,createdAt,lastLogin) VALUES(?,?,?,?,0,?,0)",
    id,
    username,
    "hash",
    role,
    Date.now(),
  );
}

test("sleep mode blocks private chat replies, group chat replies/narrator, and schedules/tasks", async () => {
  const { store, engine } = await createFixture();
  try {
    await seedUser(store, "u1", "alice");
    const botA = await engine.employee.for((await engine.employee.create({ name: "早睡猫", instruction: "整理待办" }, "u1")).id);
    const botB = await engine.employee.for((await engine.employee.create({ name: "值班狗", instruction: "处理值班" }, "u1")).id);

    let clock = Date.parse("2026-12-01T10:00:00+08:00");
    let modelCalls = 0;
    (engine.providers as any).chat = async () => {
      modelCalls++;
      return {
        role: "assistant",
        text: "收到回复",
      };
    };

    // 1. 确认默认非睡眠
    assert.equal((await botA.profile()).sleeping, false);

    // 创建一个重复定时任务 + 一个普通排队任务
    const sched = await botA.createSchedule(
      { title: "每日巡检", text: "巡检状态", date: "2026-12-01", time: "10:15", repeat: { kind: "daily", time: "10:15" } },
      { name: "alice" },
      clock,
    );
    const todo = await botA.execute("", { action: "add", kind: "todo", text: "普通待办任务" });

    // 2. 打开睡眠模式
    const res = await botA.control({ action: "settings", sleeping: true });
    assert.equal(res.sleeping, true);
    assert.equal((await botA.profile()).sleeping, true);

    // 2a. 定时任务 & 待办任务：tick 不启动任何任务，立即执行和本地任务创建被拒绝，acceptUserSchedule 忽略
    clock += 45 * 60_000; // 10:45，已超过 10:15 定时任务时间
    engine.employee.closed = false;
    await botA.tick(clock);
    const stateWhileSleeping = await botA.state();
    assert.equal(botA.busy.size, 0);
    assert.equal(stateWhileSleeping.runs.length, 0);
    assert.equal(botA.task(stateWhileSleeping, sched.id).status, "deferred");
    assert.equal(botA.task(stateWhileSleeping, todo.value.id).status, "queued");
    await assert.rejects(() => botA.runScheduleNow(sched.id, clock), /睡眠中/);
    await assert.rejects(() => botA.createLocalTask("本机事", "c".repeat(32), { token: "u1", name: "alice" }), /睡眠中/);
    await botA.acceptUserSchedule("每天早上9点提醒我喝水", clock);
    assert.equal((await botA.state()).tasks.length, 2);
    assert.equal(modelCalls, 0);

    // 2b. 私聊发消息：消息保存但完全不触发回复，不调模型
    const chat = await botA.chat("u1");
    await engine.submitChat(chat.id, {
      role: "user",
      text: "睡了吗？每天早上8点帮我查一下",
      actorId: "u1",
      clientMessageId: "sleep_msg_0000000001",
      clientMessageHash: "h1",
    });
    // 幂等重发同一 clientMessageId 不会重复写入
    await engine.submitChat(chat.id, {
      role: "user",
      text: "睡了吗？每天早上8点帮我查一下",
      actorId: "u1",
      clientMessageId: "sleep_msg_0000000001",
      clientMessageHash: "h1",
    });
    const chatMsgs = await store.messages(chat.id);
    assert.equal(chatMsgs.length, 1);
    assert.equal(chatMsgs[0].role, "user");
    assert.equal(engine.active.has(chat.id), false);
    assert.equal((await botA.state()).tasks.length, 2, "睡眠时私聊里的定时表达不会创建定时任务");
    assert.equal(modelCalls, 0);

    // 2c. 群聊：@ 睡眠中的 bot 不回复；仅含睡眠中 bot 的群聊不触发旁白
    const groupOnlySleep = await engine.groups.create(
      { id: "u1", role: "operator" },
      { name: "静音群", employees: [botA.employeeId] },
    );
    assert.equal(groupOnlySleep.employees[0].sleeping, true);
    await engine.groups.send({ id: "u1", role: "operator" }, groupOnlySleep.id, { text: "@早睡猫 在吗？" });
    await engine.groups.send({ id: "u1", role: "operator" }, groupOnlySleep.id, { text: "有人能看下吗？" });
    await new Promise((r) => setTimeout(r, 30));
    const groupMsgs = await store.messages((await engine.groups.get(groupOnlySleep.id))!.session);
    // 只有入群通知 + 2 条用户消息，没有任何 bot 回复或旁白报错
    assert.equal(groupMsgs.filter((m) => m.author?.kind === "employee").length, 0);
    assert.equal(modelCalls, 0);

    // 3. 关闭睡眠模式（唤醒）
    // 模拟已过 10:15，且先关闭自动 drain 避免后台并发
    engine.employee.closed = true;
    await botA.control({ action: "settings", sleeping: false });
    assert.equal((await botA.profile()).sleeping, false);
    // 重复定时任务在睡眠期间错过的拍次应自动跳到下一次未来时间，不会补跑
    const wokenSched = botA.task(await botA.state(), sched.id);
    assert.equal(wokenSched.status, "deferred");
    assert.ok(wokenSched.nextCheckAt > Date.now(), "唤醒后重复定时任务应排到未来的下一次触发时间");

    // 确认 botB 从未受影响
    assert.equal((await botB.profile()).sleeping, false);
  } finally {
    engine.employee.closed = true;
    await engine.close();
    await store.close();
  }
});

test("deleting a bot cleans up tasks, schedules, legacy thoughts rows, sessions, briefs, read markers, handoffs, tabs, triggers, external MCP, avatar blob, while preserving token_usage", async () => {
  const { store, engine } = await createFixture();
  try {
    await seedUser(store, "u1", "alice");
    const user = { id: "u1", username: "alice", role: "operator" as const, disabled: false, createdAt: Date.now(), lastLogin: 0 };
    const victim = await engine.employee.for((await engine.employee.create({ name: "待删市民", instruction: "负责巡检" }, "u1")).id);
    const keeper = await engine.employee.for((await engine.employee.create({ name: "留任市民", instruction: "负责研发" }, "u1")).id);

    // 1. 准备任务、定时任务、运行记录、工作区锁
    const todoRes = await victim.execute("", { action: "add", kind: "todo", text: "普通任务 A" });
    const todoId = todoRes.value.id as string;
    const futureAt = Date.now() + 2 * 3600_000;
    const schedRes = await victim.createSchedule(
      { title: "定时巡检", text: "每天巡检", dueAt: futureAt, repeat: { kind: "daily", time: "09:00" } },
      { name: "alice" },
    );
    const schedId = schedRes.id as string;
    await victim.update((s) => {
      s.runs.push({ taskId: todoId, status: "done", started: Date.now() - 1000, ended: Date.now() });
    });
    engine.employee.writers.set("server\0/tmp/demo", { taskId: todoId, hold: true });

    // 2. 准备私聊会话、任务会话、子阶段会话、task_brief、context-state、已读游标、存档文件
    const chat = await victim.chat("u1");
    await store.append(chat.id, { role: "user", text: "你好" });
    await store.markRead("u1", chat.id);
    await store.save("context-state", chat.id, { model: "fixture/light" });

    const workSession = await store.newSession({ title: "工作会话", employeeId: victim.employeeId, taskId: todoId, ownerId: "u1" });
    const phaseSession = await store.phaseStage(workSession, "code_agent", "coding", "fixture/light", 1);
    await upsertTaskBriefNote(store, workSession.id, { key: "plan", content: "阶段简报", taskId: todoId });
    await store.save("context-state", workSession.id, { model: "fixture/light" });
    const savedFile = await store.files.write(workSession, "note.txt", "temp artifact");

    // 3. 准备历史遗留 employee-thoughts 持久化记录（确认删除 bot 仍会清理旧行）
    await store.save("employee-thoughts", victim.employeeId, {
      version: 1,
      employeeId: victim.employeeId,
      thoughts: [],
    });
    assert.ok(await store.object("employee-thoughts", victim.employeeId));

    // 4. 准备预览、任务接力记录、任务浏览器标签、自定义头像 blob
    await store.save("preview", "pv_victim_1", { id: "pv_victim_1", employeeId: victim.employeeId, taskId: todoId, ownerId: "u1" });
    await store.save("task-handoff", todoId, { taskId: todoId, employeeId: victim.employeeId, ownerId: "u1", where: "cloud", phase: "ready", epoch: 1, source: "manual", at: Date.now(), base: [] });
    await engine.taskTabs.opened(workSession, "tab-victim-1");
    const avatarBlob = await store.blob("image/webp", Buffer.from("fake-webp"));
    await victim.updateProfile((s) => { s.avatar = avatarBlob; });

    // 5. 准备技能、经验、能力、密码本、群聊、触发器、对外 MCP
    await store.save("skill:" + victim.employeeId, "sk1", { id: "sk1", name: "demo" });
    await store.save("experience:" + victim.employeeId, "ex1", { id: "ex1", text: "exp" });
    await store.save("employee-capabilities", victim.employeeId, { mcp: { demo: {} } });
    const victimVault = await victim.vault.save({ name: "victim-only", condition: "ok", content: "sec1" });
    const sharedVault = await engine.vault.book("u1").save({ name: "shared", condition: "ok", content: "sec2", employees: [victim.employeeId, keeper.employeeId] });
    const group = await engine.groups.create({ id: "u1", role: "operator" }, { name: "协作群", employees: [victim.employeeId, keeper.employeeId] });
    const onlyTrigger = await engine.triggers.save("u1", {
      name: "仅待删市民",
      enabled: true,
      condition: "employee_message",
      action: "http",
      scope: { employees: [victim.employeeId], groups: [] },
      url: "https://example.com/hook-1",
      body: '{"msg":"{{message}}"}',
    });
    const sharedTrigger = await engine.triggers.save("u1", {
      name: "两位市民",
      enabled: true,
      condition: "employee_message",
      action: "http",
      scope: { employees: [victim.employeeId, keeper.employeeId], groups: [] },
      url: "https://example.com/hook-2",
      body: '{"msg":"{{message}}"}',
    });
    const mcpCreated = await externalMcpApi(engine, user, "POST", [], {
      name: "对外通道",
      employees: [victim.employeeId, keeper.employeeId],
      groups: [],
    }, "https://vega.test");

    // 6. 记录该 bot 产生的多笔 Token 统计（私聊、普通任务、定时任务、历史遗留 __thoughts__）
    await store.recordTokenUsage({ userId: "u1", employee: victim.employeeId, session: chat.id, model: "fixture/light", input: 100, output: 50, total: 150, at: 1000 });
    await store.recordTokenUsage({ userId: "u1", employee: victim.employeeId, task: todoId, session: workSession.id, model: "fixture/light", input: 200, output: 80, total: 280, at: 2000 });
    await store.recordTokenUsage({ userId: "u1", employee: victim.employeeId, task: schedId, model: "fixture/light", input: 300, output: 90, total: 390, at: 3000 });
    await store.recordTokenUsage({ userId: "u1", employee: victim.employeeId, task: "__thoughts__", model: "fixture/light", input: 40, output: 20, total: 60, at: 4000 });

    // 执行删除
    await engine.removeEmployee(victim.employeeId);
    // 等待异步的 taskTabs.dropEmployee cleanup 完成
    await new Promise((r) => setTimeout(r, 30));

    // === 验证相关资源全部清理 ===
    await assert.rejects(() => engine.employee.for(victim.employeeId), /not found/);
    assert.deepEqual(await store.employeeTasks(victim.employeeId), [], "任务与定时任务必须全部清理");
    assert.deepEqual(await store.employeeRuns(victim.employeeId), [], "任务运行记录必须全部清理");
    assert.equal(await store.object("employee-thoughts", victim.employeeId), undefined, "遗留 employee-thoughts 存储行必须清理");

    for (const sid of [chat.id, workSession.id, phaseSession.id]) {
      assert.equal(await store.hasSession(sid), false, `会话 ${sid} 必须删除`);
      assert.equal(await store.object("context-state", sid), undefined);
      assert.equal(await store.object(TASK_BRIEF_KIND, sid), undefined);
      assert.equal((await store.all("SELECT id FROM objects WHERE kind='read' AND id LIKE ?", "%/" + sid)).length, 0, "已读游标必须清理");
    }
    await assert.rejects(() => access(savedFile), /ENOENT/, "热心市民存档文件必须删除");

    assert.equal(await store.object("preview", "pv_victim_1"), undefined, "预览记录必须清理");
    assert.equal(await store.object("task-handoff", todoId), undefined, "任务接力记录必须清理");
    assert.equal(await store.object("task-browser-tabs", todoId), undefined, "任务浏览器标签索引必须清理");
    assert.equal(await store.object("task-browser-tab", "tab-victim-1"), undefined, "任务浏览器标签记录必须清理");
    assert.equal(await store.blobData(avatarBlob), undefined, "孤立的自定义头像 blob 必须清理");
    assert.equal(engine.employee.writers.size, 0, "内存工作区锁必须释放");

    assert.equal((await store.objects("skill:" + victim.employeeId)).length, 0);
    assert.equal((await store.objects("experience:" + victim.employeeId)).length, 0);
    assert.equal(await store.object("employee-capabilities", victim.employeeId), undefined);
    assert.equal(await store.object("employee-soul", victim.employeeId), undefined);

    const remainingVault = await engine.vault.book("u1").list();
    assert.equal(remainingVault.some((v: any) => v.id === victimVault.id), false);
    assert.deepEqual(remainingVault.find((v: any) => v.id === sharedVault.id)?.employees, [keeper.employeeId]);

    const updatedGroup = (await engine.groups.get(group.id))!;
    assert.deepEqual(updatedGroup.employees.map((e) => e.id), [keeper.employeeId]);

    const triggersAfter = await engine.triggers.list("u1");
    const onlyAfter = triggersAfter.find((t) => t.id === onlyTrigger.id)!;
    assert.equal(onlyAfter.enabled, false, "仅关联已删市民的触发器应自动停用");
    assert.deepEqual(onlyAfter.scope, { employees: [], groups: [] }, "不能退化为全员范围");
    const sharedAfter = triggersAfter.find((t) => t.id === sharedTrigger.id)!;
    assert.equal(sharedAfter.enabled, true);
    assert.deepEqual(sharedAfter.scope, { employees: [keeper.employeeId], groups: [] });

    const mcpAfter = (await externalMcpApi(engine, user, "GET", [], {}, "https://vega.test")).configs!;
    assert.deepEqual(mcpAfter.find((c) => c.id === mcpCreated.config!.id)?.employees, [keeper.employeeId]);

    // === 验证 Token 统计完整保留 ===
    const summary = await store.tokenUsageSummary({ userId: "u1" });
    assert.equal(summary.n, 4, "4 笔 Token 请求记录必须完整保留");
    assert.equal(summary.input, 640);
    assert.equal(summary.output, 240);
    assert.equal(summary.total, 880);

    const taskUsage = await store.tokenUsageTasks({ userId: "u1", pageSize: 20 });
    assert.equal(taskUsage.total, 4);
    assert.deepEqual(
      taskUsage.tasks.map((row) => ({ employee: row.employee, task: row.task, total: row.total })),
      [
        { employee: victim.employeeId, task: "__thoughts__", total: 60 },
        { employee: victim.employeeId, task: schedId, total: 390 },
        { employee: victim.employeeId, task: todoId, total: 280 },
        { employee: victim.employeeId, task: "", total: 150 },
      ],
    );
  } finally {
    await engine.close();
    await store.close();
  }
});

test("UI wiring includes sleep switch, sleep indicators, and deleted-bot token stats label", () => {
  const settingsVue = readFileSync(new URL("../web/src/EmployeeSettings.vue", import.meta.url), "utf8");
  const appVue = readFileSync(new URL("../web/src/App.vue", import.meta.url), "utf8");
  const sidebarVue = readFileSync(new URL("../web/src/AppSidebar.vue", import.meta.url), "utf8");
  const chatVue = readFileSync(new URL("../web/src/EmployeeChat.vue", import.meta.url), "utf8");
  const scheduleVue = readFileSync(new URL("../web/src/EmployeeSchedule.vue", import.meta.url), "utf8");
  const tokenVue = readFileSync(new URL("../web/src/TokenStatsView.vue", import.meta.url), "utf8");

  assert.match(settingsVue, /睡眠模式/);
  assert.match(settingsVue, /role="switch"/);
  assert.match(settingsVue, /toggle-sleep/);
  assert.match(settingsVue, /保留 Token 统计记录/);

  assert.match(appVue, /toggleEmployeeSleep/);
  assert.match(appVue, /employee\.value\.sleeping \? "睡眠中"/);
  assert.match(sidebarVue, /if \(entry\.sleeping\) return "睡眠中"/);
  assert.match(chatVue, /当前处于睡眠模式/);
  assert.match(scheduleVue, /所有定时任务在睡眠期间不会启动/);
  assert.match(tokenVue, /热心市民已删除/);
});

test("shared/sleep-schedule validates formats, rejects start===end, formats ranges, and evaluates overnight & same-day Beijing windows", () => {
  assert.deepEqual(DEFAULT_SLEEP_SCHEDULE, { enabled: false, start: "23:00", end: "08:00" });

  // Strict HH:MM validation
  assert.equal(isValidClockHHMM("00:00"), true);
  assert.equal(isValidClockHHMM("23:59"), true);
  assert.equal(isValidClockHHMM("08:05"), true);
  assert.equal(isValidClockHHMM("8:05"), false);
  assert.equal(isValidClockHHMM("24:00"), false);
  assert.equal(isValidClockHHMM("12:60"), false);
  assert.equal(isValidClockHHMM("23:00:00"), false);
  assert.equal(isValidClockHHMM(2300), false);

  // validateSleepSchedule
  const eqRejected = validateSleepSchedule({ enabled: true, start: "23:00", end: "23:00" });
  assert.equal(eqRejected.ok, false);
  if (!eqRejected.ok) assert.equal(eqRejected.error, "睡眠开始时间和结束时间不能相同");

  assert.equal(validateSleepSchedule({ enabled: true, start: "25:00", end: "08:00" }).ok, false);
  assert.equal(validateSleepSchedule({ enabled: true, start: "23:00", end: "8:00" }).ok, false);
  assert.equal(validateSleepSchedule({ enabled: "yes", start: "23:00", end: "08:00" }).ok, false);
  assert.equal(validateSleepSchedule(null).ok, false);

  const validOvernight = validateSleepSchedule({ enabled: true, start: "23:00", end: "08:00" });
  assert.deepEqual(validOvernight, { ok: true, value: { enabled: true, start: "23:00", end: "08:00" } });

  const validDisabled = validateSleepSchedule({ enabled: false, start: "23:00", end: "23:00" });
  assert.deepEqual(validDisabled, { ok: true, value: { enabled: false, start: "23:00", end: "23:00" } });

  // normalizeSleepSchedule
  assert.deepEqual(normalizeSleepSchedule({ enabled: true, start: "23:00", end: "08:00" }), {
    enabled: true,
    start: "23:00",
    end: "08:00",
  });
  assert.equal(normalizeSleepSchedule({ enabled: true, start: "23:00", end: "23:00" }), undefined);
  assert.equal(normalizeSleepSchedule({ enabled: true, start: "bad", end: "08:00" }), undefined);
  assert.equal(normalizeSleepSchedule(undefined), undefined);

  // formatSleepScheduleRange
  assert.equal(formatSleepScheduleRange({ enabled: true, start: "23:00", end: "08:00" }), "23:00–次日 08:00");
  assert.equal(formatSleepScheduleRange({ enabled: false, start: "23:00", end: "00:00" }), "23:00–次日 00:00");
  assert.equal(formatSleepScheduleRange({ enabled: true, start: "13:00", end: "15:00" }), "13:00–15:00");
  assert.equal(formatSleepScheduleRange(null), "");

  // Overnight window: 23:00 – 08:00 Beijing time (UTC+8), including year boundary
  const overnight = { enabled: true, start: "23:00", end: "08:00" };
  const beforeStart = Date.parse("2026-12-31T22:59:59+08:00");
  const atStart = Date.parse("2026-12-31T23:00:00+08:00");
  const beforeMidnight = Date.parse("2026-12-31T23:45:00+08:00");
  const afterMidnight = Date.parse("2027-01-01T02:15:00+08:00");
  const atEnd = Date.parse("2027-01-01T08:00:00+08:00");
  const nextNightStart = Date.parse("2027-01-01T23:00:00+08:00");

  assert.deepEqual(evaluateSleepWindow(overnight, beforeStart), {
    enabled: true,
    inWindow: false,
    windowStartAt: null,
    windowEndAt: null,
    nextTransitionAt: atStart,
  });
  assert.deepEqual(evaluateSleepWindow(overnight, atStart), {
    enabled: true,
    inWindow: true,
    windowStartAt: atStart,
    windowEndAt: atEnd,
    nextTransitionAt: atEnd,
  });
  assert.deepEqual(evaluateSleepWindow(overnight, beforeMidnight), {
    enabled: true,
    inWindow: true,
    windowStartAt: atStart,
    windowEndAt: atEnd,
    nextTransitionAt: atEnd,
  });
  assert.deepEqual(evaluateSleepWindow(overnight, afterMidnight), {
    enabled: true,
    inWindow: true,
    windowStartAt: atStart,
    windowEndAt: atEnd,
    nextTransitionAt: atEnd,
  });
  assert.deepEqual(evaluateSleepWindow(overnight, atEnd), {
    enabled: true,
    inWindow: false,
    windowStartAt: null,
    windowEndAt: null,
    nextTransitionAt: nextNightStart,
  });

  // Same-day window: 13:00 – 15:00 Beijing time
  const sameDay = { enabled: true, start: "13:00", end: "15:00" };
  const s12 = Date.parse("2026-12-01T12:30:00+08:00");
  const s13 = Date.parse("2026-12-01T13:00:00+08:00");
  const s14 = Date.parse("2026-12-01T14:20:00+08:00");
  const s15 = Date.parse("2026-12-01T15:00:00+08:00");
  const sNext13 = Date.parse("2026-12-02T13:00:00+08:00");

  assert.deepEqual(evaluateSleepWindow(sameDay, s12), {
    enabled: true,
    inWindow: false,
    windowStartAt: null,
    windowEndAt: null,
    nextTransitionAt: s13,
  });
  assert.deepEqual(evaluateSleepWindow(sameDay, s14), {
    enabled: true,
    inWindow: true,
    windowStartAt: s13,
    windowEndAt: s15,
    nextTransitionAt: s15,
  });
  assert.deepEqual(evaluateSleepWindow(sameDay, s15), {
    enabled: true,
    inWindow: false,
    windowStartAt: null,
    windowEndAt: null,
    nextTransitionAt: sNext13,
  });

  // Disabled schedule
  assert.deepEqual(evaluateSleepWindow({ enabled: false, start: "23:00", end: "08:00" }, beforeMidnight), {
    enabled: false,
    inWindow: false,
    windowStartAt: null,
    windowEndAt: null,
    nextTransitionAt: null,
  });
});

test("scheduled auto-sleep cancels active tasks, auto-wake skips missed recurring ticks, and one-click manual wake overrides only the current window", async () => {
  const { store, engine } = await createFixture();
  try {
    await seedUser(store, "u1", "alice");
    const bot = await engine.employee.for(
      (await engine.employee.create({ name: "规律市民", instruction: "按时作息" }, "u1")).id,
    );

    const cancelledSessions: string[] = [];
    const sleepCallbacks: Array<{ employeeId: string; sleeping: boolean }> = [];
    const emittedChanges: any[] = [];

    const origCancel = engine.employee.runtime.cancel;
    const origOnSleep = engine.employee.runtime.onSleepChanged;
    const origEmit = engine.employee.runtime.emit;
    engine.employee.runtime.cancel = (sid: string) => {
      cancelledSessions.push(sid);
      origCancel(sid);
    };
    engine.employee.runtime.onSleepChanged = (employeeId: string, sleeping: boolean) => {
      sleepCallbacks.push({ employeeId, sleeping });
      origOnSleep?.(employeeId, sleeping);
    };
    engine.employee.runtime.emit = (type: string, data?: any, session?: string) => {
      if (type === "employee_changed" && data?.employeeId === bot.employeeId) emittedChanges.push(data);
      origEmit(type, data, session);
    };

    const tDay1_2200 = Date.parse("2026-12-01T22:00:00+08:00");
    const tDay1_2300 = Date.parse("2026-12-01T23:00:00+08:00");
    const tDay1_2330 = Date.parse("2026-12-01T23:30:00+08:00");
    const tDay2_0200 = Date.parse("2026-12-02T02:00:00+08:00");
    const tDay2_0800 = Date.parse("2026-12-02T08:00:00+08:00");
    const tDay2_2300 = Date.parse("2026-12-02T23:00:00+08:00");
    const tDay3_0800 = Date.parse("2026-12-03T08:00:00+08:00");

    // 1. Configure overnight schedule (23:00–08:00) outside window (22:00)
    const setRes = await bot.control(
      { action: "settings", sleepSchedule: { enabled: true, start: "23:00", end: "08:00" } },
      undefined,
      true,
      undefined,
      undefined,
      tDay1_2200,
    );
    assert.equal(setRes.sleeping, false);
    assert.deepEqual(setRes.sleepSchedule, { enabled: true, start: "23:00", end: "08:00" });
    assert.equal(setRes.sleepSource, null);

    // Prepare an active running task + a daily 03:00 schedule that will be missed overnight
    const activeTodo = await bot.execute("", { action: "add", kind: "todo", text: "夜间构建任务" });
    const workSess = await store.newSession({ title: "工作", employeeId: bot.employeeId, taskId: activeTodo.value.id, ownerId: "u1" });
    await bot.update((s) => {
      const task = s.tasks.find((item) => item.id === activeTodo.value.id)!;
      task.status = "running";
      task.workSession = workSess.id;
    });
    bot.busy.set(activeTodo.value.id, { computer: false, session: workSess.id });
    engine.employee.writers.set("server\0/tmp/sleep-auto", { taskId: activeTodo.value.id, hold: true });

    const dailySched = await bot.createSchedule(
      { title: "凌晨巡检", text: "凌晨三点巡检", date: "2026-12-02", time: "03:00", repeat: { kind: "daily", time: "03:00" } },
      { name: "alice" },
      tDay1_2200,
    );

    // 2. Reconcile at 23:00 -> auto-enters scheduled sleep, cancels active session, releases workspace
    const recEnter = await engine.employee.reconcileSleepSchedules(tDay1_2300);
    assert.equal(recEnter.transitioned.length, 1);
    assert.deepEqual(recEnter.transitioned[0], { employeeId: bot.employeeId, sleeping: true, sleepSource: "schedule" });
    assert.equal(recEnter.nextTransitionAt, tDay2_0800);

    const sleepingProf = await bot.profile();
    assert.equal(sleepingProf.sleeping, true);
    assert.equal(sleepingProf.sleepSource, "schedule");
    assert.equal(sleepingProf.sleepWakeUntil, undefined);
    assert.ok(cancelledSessions.includes(workSess.id), "进入定时睡眠时必须取消活跃任务会话");
    assert.equal(engine.employee.writers.size, 0, "进入定时睡眠时必须释放工作区写锁");
    assert.ok(sleepCallbacks.some((c) => c.employeeId === bot.employeeId && c.sleeping === true));
    bot.busy.delete(activeTodo.value.id);

    // Let async emitChanged settle
    await new Promise((r) => setTimeout(r, 20));
    const latestChange = emittedChanges.at(-1);
    assert.equal(latestChange?.sleeping, true);
    assert.equal(latestChange?.sleepSource, "schedule");
    assert.deepEqual(latestChange?.sleepSchedule, { enabled: true, start: "23:00", end: "08:00" });

    // 3. Reconcile at 08:00 -> auto-wakes & wake_skip advances missed 03:00 recurring schedule to next day
    const recWake = await engine.employee.reconcileSleepSchedules(tDay2_0800);
    assert.equal(recWake.transitioned.length, 1);
    assert.deepEqual(recWake.transitioned[0], { employeeId: bot.employeeId, sleeping: false });
    assert.equal(recWake.nextTransitionAt, tDay2_2300);

    const wokenProf = await bot.profile();
    assert.equal(wokenProf.sleeping, false);
    assert.equal(wokenProf.sleepSource, undefined);
    const schedAfterAutoWake = bot.task(await bot.state(), dailySched.id);
    assert.equal(schedAfterAutoWake.status, "deferred");
    assert.equal(schedAfterAutoWake.schedule?.dueAt, Date.parse("2026-12-03T03:00:00+08:00"));
    assert.ok(
      schedAfterAutoWake.scheduleAudit?.some((a) => a.action === "wake_skip"),
      "自动唤醒后错过的重复定时任务应记录 wake_skip",
    );

    // 4. Next night: enter sleep at 23:00 (Day 1 -> retest Day 1 23:00 -> 23:30 manual wake -> Day 2 02:00 -> Day 2 08:00 -> Day 2 23:00)
    await engine.employee.reconcileSleepSchedules(tDay1_2300);
    assert.equal((await bot.profile()).sleeping, true);

    // One-click manual wake ("一键叫醒") at 23:30 inside the active window
    const manualWakeRes = await bot.control(
      { action: "settings", sleeping: false },
      undefined,
      true,
      undefined,
      undefined,
      tDay1_2330,
    );
    assert.equal(manualWakeRes.sleeping, false);
    assert.equal(manualWakeRes.sleepSource, null);
    assert.equal(manualWakeRes.sleepWakeUntil, tDay2_0800);

    const overrideProf = await bot.profile();
    assert.equal(overrideProf.sleeping, false);
    assert.equal(overrideProf.sleepWakeUntil, tDay2_0800);

    // Repeated reconciles through the rest of the window (before & after midnight) MUST keep bot awake!
    const recMid1 = await engine.employee.reconcileSleepSchedules(tDay1_2330 + 15 * 60_000);
    assert.equal(recMid1.transitioned.length, 0);
    assert.equal((await bot.profile()).sleeping, false);

    const recMid2 = await engine.employee.reconcileSleepSchedules(tDay2_0200);
    assert.equal(recMid2.transitioned.length, 0);
    assert.equal((await bot.profile()).sleeping, false);
    assert.equal((await bot.profile()).sleepWakeUntil, tDay2_0800);

    // At 08:00 (window end): sleepWakeUntil expires and is cleared
    const recEnd = await engine.employee.reconcileSleepSchedules(tDay2_0800);
    assert.equal(recEnd.transitioned.length, 0);
    assert.equal((await bot.profile()).sleeping, false);
    assert.equal((await bot.profile()).sleepWakeUntil, undefined);

    // At NEXT night's 23:00: bot automatically sleeps again!
    const recNextNight = await engine.employee.reconcileSleepSchedules(tDay2_2300);
    assert.equal(recNextNight.transitioned.length, 1);
    assert.equal((await bot.profile()).sleeping, true);
    assert.equal((await bot.profile()).sleepSource, "schedule");
    assert.equal(recNextNight.nextTransitionAt, tDay3_0800);
  } finally {
    engine.employee.closed = true;
    await engine.close();
    await store.close();
  }
});

test("manual sleep is never auto-woken by schedule end, saving schedule inside window immediately sleeps, disabling schedule wakes scheduled sleep only, and copy clones sleepSchedule cleanly", async () => {
  const { store, engine } = await createFixture();
  try {
    await seedUser(store, "u1", "alice");
    await seedUser(store, "u2", "bob");
    const bot = await engine.employee.for(
      (await engine.employee.create({ name: "夜猫子", instruction: "测试作息" }, "u1")).id,
    );

    const tInside = Date.parse("2026-12-01T23:30:00+08:00");
    const tAfterEnd = Date.parse("2026-12-02T09:00:00+08:00");

    // 1. Saving enabled schedule while currently INSIDE window immediately puts bot into scheduled sleep
    const saveInside = await bot.control(
      { action: "settings", sleepSchedule: { enabled: true, start: "23:00", end: "08:00" } },
      undefined,
      true,
      undefined,
      undefined,
      tInside,
    );
    assert.equal(saveInside.sleeping, true);
    assert.equal(saveInside.sleepSource, "schedule");
    assert.equal((await bot.profile()).sleeping, true);
    assert.equal((await bot.profile()).sleepSource, "schedule");

    // 2. Disabling schedule while sleepSource === "schedule" immediately wakes bot
    const disableSched = await bot.control(
      { action: "settings", sleepSchedule: { enabled: false, start: "23:00", end: "08:00" } },
      undefined,
      true,
      undefined,
      undefined,
      tInside,
    );
    assert.equal(disableSched.sleeping, false);
    assert.equal(disableSched.sleepSource, null);
    assert.equal((await bot.profile()).sleeping, false);

    // 3. Turn on schedule again (auto-sleeps), then manually turn sleep ON -> converts to sleepSource: "manual"
    await bot.control(
      { action: "settings", sleepSchedule: { enabled: true, start: "23:00", end: "08:00" } },
      undefined,
      true,
      undefined,
      undefined,
      tInside,
    );
    const manualOn = await bot.control(
      { action: "settings", sleeping: true },
      undefined,
      true,
      undefined,
      undefined,
      tInside,
    );
    assert.equal(manualOn.sleeping, true);
    assert.equal(manualOn.sleepSource, "manual");

    // Passing schedule end (09:00) MUST NOT auto-wake manual sleep!
    const recAfterEnd = await engine.employee.reconcileSleepSchedules(tAfterEnd);
    assert.equal(recAfterEnd.transitioned.length, 0);
    const stillManual = await bot.profile();
    assert.equal(stillManual.sleeping, true);
    assert.equal(stillManual.sleepSource, "manual");

    // Disabling schedule while manually sleeping MUST also keep it manually sleeping!
    await bot.control(
      { action: "settings", sleepSchedule: { enabled: false, start: "23:00", end: "08:00" } },
      undefined,
      true,
      undefined,
      undefined,
      tAfterEnd,
    );
    assert.equal((await bot.profile()).sleeping, true);
    assert.equal((await bot.profile()).sleepSource, "manual");

    // 4. Verify copyEmployeeToUser clones sleepSchedule deterministically (outside-window -> awake; inside-window -> immediately sleeping)
    const pad2Copy = (n: number) => String(n).padStart(2, "0");
    const copyNow = Date.now();
    const outStart = beijingParts(copyNow + 2 * 60 * 60_000);
    const outEnd = beijingParts(copyNow + 4 * 60 * 60_000);
    const outsideSchedule = {
      enabled: true,
      start: `${pad2Copy(outStart.hour)}:${pad2Copy(outStart.minute)}`,
      end: `${pad2Copy(outEnd.hour)}:${pad2Copy(outEnd.minute)}`,
    };
    await bot.control(
      { action: "settings", sleeping: false, sleepSchedule: outsideSchedule },
      undefined,
      true,
      undefined,
      undefined,
      copyNow,
    );
    const copiedOutside = await copyEmployeeToUser(
      { store, root: engine.employee },
      { id: "u1", role: "operator", username: "alice" },
      bot,
      { targetUserId: "u2" },
    );
    const copiedBotOutside = await engine.employee.for(copiedOutside.employee.id);
    const copiedProfileOutside = await copiedBotOutside.profile();
    assert.equal(copiedProfileOutside.sleeping, false);
    assert.equal(copiedProfileOutside.sleepSource, undefined);
    assert.equal(copiedProfileOutside.sleepWakeUntil, undefined);
    assert.deepEqual(copiedProfileOutside.sleepSchedule, outsideSchedule);

    const inStart = beijingParts(copyNow - 30 * 60_000);
    const inEnd = beijingParts(copyNow + 30 * 60_000);
    const insideSchedule = {
      enabled: true,
      start: `${pad2Copy(inStart.hour)}:${pad2Copy(inStart.minute)}`,
      end: `${pad2Copy(inEnd.hour)}:${pad2Copy(inEnd.minute)}`,
    };
    await bot.control(
      { action: "settings", sleepSchedule: insideSchedule },
      undefined,
      true,
      undefined,
      undefined,
      copyNow,
    );
    const copiedInside = await copyEmployeeToUser(
      { store, root: engine.employee },
      { id: "u1", role: "operator", username: "alice" },
      bot,
      { targetUserId: "u2" },
    );
    const copiedBotInside = await engine.employee.for(copiedInside.employee.id);
    const copiedProfileInside = await copiedBotInside.profile();
    assert.equal(copiedProfileInside.sleeping, true, "在激活睡眠时段内复制出的 bot 应立即进入定时睡眠");
    assert.equal(copiedProfileInside.sleepSource, "schedule");
    assert.equal(copiedProfileInside.sleepWakeUntil, undefined);
    assert.deepEqual(copiedProfileInside.sleepSchedule, insideSchedule);

    // Restore schedule on `bot` for step 5 raw JSON verification
    await bot.control(
      { action: "settings", sleepSchedule: { enabled: true, start: "23:00", end: "08:00" } },
      undefined,
      true,
      undefined,
      undefined,
      tInside,
    );

    // 5. Verify Store persistence JSON record (identical structure for SQLite & MySQL text columns, zero DDL migration)
    const rawRow = (await store.one("SELECT data FROM objects WHERE kind='employee' AND id=?", bot.employeeId)) as { data: string };
    assert.ok(rawRow?.data);
    const parsedJson = JSON.parse(rawRow.data);
    assert.deepEqual(parsedJson.sleepSchedule, { enabled: true, start: "23:00", end: "08:00" });
    assert.equal(parsedJson.sleepSource, "schedule");
    assert.equal("tasks" in parsedJson, false);
    assert.equal("runs" in parsedJson, false);
    assert.equal("sleepWakeUntil" in parsedJson, false);

    // Verify baseRecord strips tasks/runs and undefined fields cleanly
    const base = baseRecord({ id: "e1", sleeping: false, sleepSource: undefined, sleepSchedule: { enabled: true, start: "23:00", end: "08:00" }, tasks: [], runs: [] });
    assert.deepEqual(base, { id: "e1", sleeping: false, sleepSchedule: { enabled: true, start: "23:00", end: "08:00" } });

    // 6. Verify Employee.start() reconciles an offline sleep window immediately on boot and close() clears sleepTimer cleanly
    const bootBot = await engine.employee.for(
      (await engine.employee.create({ name: "重启恢复市民", instruction: "测试启动对账" }, "u1")).id,
    );
    const pad2 = (n: number) => String(n).padStart(2, "0");
    const nowTs = Date.now();
    const sParts = beijingParts(nowTs - 30 * 60_000);
    const eParts = beijingParts(nowTs + 30 * 60_000);
    await bootBot.updateProfile((p) => {
      p.sleeping = false;
      p.sleepSchedule = {
        enabled: true,
        start: `${pad2(sParts.hour)}:${pad2(sParts.minute)}`,
        end: `${pad2(eParts.hour)}:${pad2(eParts.minute)}`,
      };
    });
    assert.equal((await bootBot.profile()).sleeping, false);
    await engine.employee.start();
    const afterBootProf = await bootBot.profile();
    assert.equal(afterBootProf.sleeping, true, "Employee.start() 启动时应立即对账已进入的睡眠时段");
    assert.equal(afterBootProf.sleepSource, "schedule");
    engine.employee.close();
  } finally {
    engine.employee.closed = true;
    await engine.close();
    await store.close();
  }
});

test("HTTP POST /api/employees/:id/control & GET /api/employees/:id persist sleepSchedule, handle immediate window entry, one-click wake, and validation errors", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "vega-sleep-http-"));
  const dbPath = join(dir, "sleep.db");
  const token = randomBytes(24).toString("base64url");

  // Seed fresh cached models.dev metadata so initialize() never makes outbound requests.
  const seed = await Store.open(dbPath);
  await seed.put("models.dev", { at: Date.now(), data: {} });
  await seed.close();

  const savedEnv = {
    VEGA_DB: process.env.VEGA_DB,
    VEGA_TOKEN: process.env.VEGA_TOKEN,
    VEGA_CHROMIUM_EXTERNAL: process.env.VEGA_CHROMIUM_EXTERNAL,
    VEGA_PUBLIC_URL: process.env.VEGA_PUBLIC_URL,
  };
  process.env.VEGA_DB = dbPath;
  process.env.VEGA_TOKEN = token;
  process.env.VEGA_CHROMIUM_EXTERNAL = "1";
  delete process.env.VEGA_PUBLIC_URL;

  const application = await initialize("", "");
  const h3App = createApp();
  h3App.use(authMiddleware);
  h3App.use("/api", apiHandler);
  const server = createServer(toNodeListener(h3App));
  await new Promise<void>((yes) => server.listen(0, "127.0.0.1", yes));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;

  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((yes) => server.close(() => yes()));
    application.eventsSocket.closeAll();
    application.clientSockets.closeAll();
    await application.browserLive.close();
    await application.headless.close();
    await application.engine.close();
    await application.store.close();
    await rm(dir, { recursive: true, force: true });
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  // Setup admin user & create an employee
  const setupRes = await fetch(`${base}/api/auth/setup`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: base },
    body: JSON.stringify({ setupToken: token, username: "admin", password: "sleep-http-password-123" }),
  });
  assert.equal(setupRes.status, 200);
  const cookie = setupRes.headers.get("set-cookie")!.split(";")[0];
  const csrf = ((await setupRes.json()) as any).csrfToken;
  const headers = { "Content-Type": "application/json", Cookie: cookie, "X-CSRF-Token": csrf, Origin: base };

  const createdRes = await fetch(`${base}/api/employees`, {
    method: "POST",
    headers,
    body: JSON.stringify({ name: "定时睡眠市民", instruction: "测试定时睡眠接口" }),
  });
  assert.equal(createdRes.status, 200);
  const created = (await createdRes.json()) as any;
  const empId = created.id as string;

  // 1. Validation error when start === end
  const badRes = await fetch(`${base}/api/employees/${empId}/control`, {
    method: "POST",
    headers,
    body: JSON.stringify({ action: "settings", sleepSchedule: { enabled: true, start: "22:00", end: "22:00" } }),
  });
  assert.equal(badRes.status, 400);
  const badBody = (await badRes.json()) as any;
  assert.match(String(badBody.statusMessage || badBody.data?.error || badBody.message || ""), /睡眠开始时间和结束时间不能相同/);

  // 2. Construct a sleep window guaranteed to cover right now in Beijing time ([now - 60m, now + 60m])
  const pad2 = (n: number) => String(n).padStart(2, "0");
  const nowTs = Date.now();
  const startParts = beijingParts(nowTs - 60 * 60_000);
  const endParts = beijingParts(nowTs + 60 * 60_000);
  const activeSchedule = {
    enabled: true,
    start: `${pad2(startParts.hour)}:${pad2(startParts.minute)}`,
    end: `${pad2(endParts.hour)}:${pad2(endParts.minute)}`,
  };

  // Saving active window immediately enters scheduled sleep
  const saveRes = await fetch(`${base}/api/employees/${empId}/control`, {
    method: "POST",
    headers,
    body: JSON.stringify({ action: "settings", sleepSchedule: activeSchedule }),
  });
  assert.equal(saveRes.status, 200);
  const saveBody = (await saveRes.json()) as any;
  assert.equal(saveBody.ok, true);
  assert.equal(saveBody.sleeping, true);
  assert.equal(saveBody.sleepSource, "schedule");
  assert.deepEqual(saveBody.sleepSchedule, activeSchedule);

  // GET /api/employees/:id & GET /api/employees expose sleepSchedule & sleepSource
  const getRes = await fetch(`${base}/api/employees/${empId}`, { headers });
  assert.equal(getRes.status, 200);
  const empDetail = (await getRes.json()) as any;
  assert.equal(empDetail.sleeping, true);
  assert.equal(empDetail.sleepSource, "schedule");
  assert.deepEqual(empDetail.sleepSchedule, activeSchedule);

  const listRes = await fetch(`${base}/api/employees`, { headers });
  assert.equal(listRes.status, 200);
  const listBody = (await listRes.json()) as any[];
  const listed = listBody.find((e) => e.id === empId);
  assert.ok(listed);
  assert.equal(listed.sleeping, true);
  assert.equal(listed.sleepSource, "schedule");
  assert.deepEqual(listed.sleepSchedule, activeSchedule);

  // 3. One-click manual wake ("一键叫醒") sets sleepWakeUntil > now and keeps schedule enabled
  const wakeRes = await fetch(`${base}/api/employees/${empId}/control`, {
    method: "POST",
    headers,
    body: JSON.stringify({ action: "settings", sleeping: false }),
  });
  assert.equal(wakeRes.status, 200);
  const wakeBody = (await wakeRes.json()) as any;
  assert.equal(wakeBody.sleeping, false);
  assert.equal(wakeBody.sleepSource, null);
  assert.ok(typeof wakeBody.sleepWakeUntil === "number" && wakeBody.sleepWakeUntil > Date.now());

  const afterWakeDetail = (await (await fetch(`${base}/api/employees/${empId}`, { headers })).json()) as any;
  assert.equal(afterWakeDetail.sleeping, false);
  assert.equal(afterWakeDetail.sleepSource, undefined);
  assert.equal(afterWakeDetail.sleepWakeUntil, wakeBody.sleepWakeUntil);
  assert.deepEqual(afterWakeDetail.sleepSchedule, activeSchedule);

  // 4. Clearing schedule with null works cleanly
  const clearRes = await fetch(`${base}/api/employees/${empId}/control`, {
    method: "POST",
    headers,
    body: JSON.stringify({ action: "settings", sleepSchedule: null }),
  });
  assert.equal(clearRes.status, 200);
  const clearBody = (await clearRes.json()) as any;
  assert.equal(clearBody.sleepSchedule, null);
  assert.equal(clearBody.sleepWakeUntil, null);

  const afterClearDetail = (await (await fetch(`${base}/api/employees/${empId}`, { headers })).json()) as any;
  assert.equal(afterClearDetail.sleepSchedule, undefined);
  assert.equal(afterClearDetail.sleepWakeUntil, undefined);
});

test("sleep audit regressions: boot race (BUG-1), run/steer races (BUG-2/3), backoffYield preservation (BUG-4), rapid toggle (BUG-5), memory/town leaks (BUG-6), and edge cases", async () => {
  const { store, engine } = await createFixture();
  await seedUser(store, "u1", "alice");

  let llmCalls = 0;
  const origChat = engine.providers.chat.bind(engine.providers);
  engine.providers.chat = (async (...args: Parameters<typeof engine.providers.chat>) => {
    llmCalls += 1;
    return origChat(...args);
  }) as typeof engine.providers.chat;

  try {
    const pad2 = (n: number) => String(n).padStart(2, "0");
    const nowTs = Date.now();
    const activeStart = beijingParts(nowTs - 30 * 60_000);
    const activeEnd = beijingParts(nowTs + 30 * 60_000);
    const activeWindow = {
      enabled: true,
      start: `${pad2(activeStart.hour)}:${pad2(activeStart.minute)}`,
      end: `${pad2(activeEnd.hour)}:${pad2(activeEnd.minute)}`,
    };
    const pastStart = beijingParts(nowTs - 3 * 60 * 60_000);
    const pastEnd = beijingParts(nowTs - 1 * 60 * 60_000);
    const endedWindow = {
      enabled: true,
      start: `${pad2(pastStart.hour)}:${pad2(pastStart.minute)}`,
      end: `${pad2(pastEnd.hour)}:${pad2(pastEnd.minute)}`,
    };

    // --- BUG-1: Multi-employee Employee.start() must finish reconcileSleepSchedules() BEFORE root.starting clears ---
    const botA = await engine.employee.for(
      (await engine.employee.create({ name: "早醒市民A", instruction: "测试启动顺序" }, "u1")).id,
    );
    const botB = await engine.employee.for(
      (await engine.employee.create({ name: "睡眠市民B", instruction: "测试启动不抢跑" }, "u1")).id,
    );
    await botA.updateProfile((p) => {
      p.sleeping = true;
      p.sleepSource = "schedule";
      p.sleepSchedule = endedWindow;
    });
    await botB.updateProfile((p) => {
      p.sleeping = false;
      p.sleepSchedule = activeWindow;
    });
    const botBTask = (await botB.execute("", { action: "add", kind: "todo", text: "睡眠期重启不应被抢跑" })).value.id;
    let botBDispatched = 0;
    const origBotBRun = (botB as any).run.bind(botB);
    (botB as any).run = async (...args: any[]) => {
      botBDispatched += 1;
      return origBotBRun(...args);
    };
    await engine.employee.start();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal((await botA.profile()).sleeping, false, "botA 已过睡眠时段应自动醒来");
    assert.equal((await botB.profile()).sleeping, true, "botB 在睡眠时段内应先进入睡眠");
    assert.equal(botBDispatched, 0, "BUG-1: botB 在启动对账完成前绝不能被 drain 抢跑任务");
    assert.equal((await botB.findTask(botBTask))?.status, "queued");
    engine.employee.close();
    // Restore non-stopping state for subsequent isolated unit checks while keeping background drain paused.
    engine.employee.stopping = false;
    (botB as any).run = origBotBRun;

    // --- BUG-4 + Edge Cases: backoffYield preserved across sleep/wake_skip, backgroundWait.ready unpenalized, orphan running -> queued ---
    const botC = await engine.employee.for(
      (await engine.employee.create({ name: "定时退避市民C", instruction: "测试退避与边界" }, "u1")).id,
    );
    const tplId = (await botC.execute("", { action: "add", kind: "todo", text: "每小时巡检" })).value.id;
    const childId = (await botC.execute("", { action: "add", kind: "todo", text: "巡检子任务" })).value.id;
    const readyBgId = (await botC.execute("", { action: "add", kind: "todo", text: "后台已就绪任务" })).value.id;
    const orphanRunId = (await botC.execute("", { action: "add", kind: "todo", text: "孤儿运行任务" })).value.id;
    const t0 = Date.parse("2026-12-01T22:50:00+08:00");
    await botC.update((s) => {
      const tpl = s.tasks.find((t) => t.id === tplId)!;
      tpl.schedule = {
        request: "每小时巡检",
        repeat: { kind: "interval", everyMinutes: 60 },
        dueAt: t0 + 3_600_000,
      };
      tpl.status = "deferred";
      tpl.nextCheckAt = t0 + 3_600_000;
      tpl.activeChildId = childId;

      const child = s.tasks.find((t) => t.id === childId)!;
      child.scheduleTemplateId = tplId;
      child.runSeq = 1;
      child.status = "deferred";
      child.backoffYield = true;
      child.nextCheckAt = t0 + 10_000;

      const readyBg = s.tasks.find((t) => t.id === readyBgId)!;
      readyBg.status = "deferred";
      readyBg.backgroundWait = { token: "w-ready", session: "s-ready", ready: true };

      const orphan = s.tasks.find((t) => t.id === orphanRunId)!;
      orphan.status = "running";
    });
    // Enter sleep at 23:00
    await botC.control({ action: "settings", sleeping: true }, undefined, true, undefined, undefined, t0 + 10 * 60_000);
    const childWhileSleeping = (await botC.findTask(childId))!;
    assert.equal(childWhileSleeping.status, "deferred");
    assert.equal(childWhileSleeping.backoffYield, true, "BUG-4: 429/5xx 退避子任务进睡眠必须保留 backoffYield");

    const readyBgWhileSleeping = (await botC.findTask(readyBgId))!;
    assert.equal(readyBgWhileSleeping.status, "queued", "已就绪 backgroundWait 进睡眠应直接排队，不扣恢复次数");
    assert.equal(readyBgWhileSleeping.hadRecovery, undefined);
    assert.equal(readyBgWhileSleeping.recovery, undefined);

    const orphanWhileSleeping = (await botC.findTask(orphanRunId))!;
    assert.equal(orphanWhileSleeping.status, "queued", "无 busy 的孤儿 running 任务进睡眠应立即回退 queued");

    // Wake after crossing multiple missed schedule cycles
    await botC.control({ action: "settings", sleeping: false }, undefined, true, undefined, undefined, t0 + 4 * 3_600_000);
    const childAfterWake = (await botC.findTask(childId))!;
    assert.equal(childAfterWake.status, "deferred", "BUG-4: 唤醒后 429 退避子任务绝不能被 wake_skip 误杀成 done");
    assert.equal(childAfterWake.backoffYield, true);

    // --- BUG-2 & BUG-5: Engine.run Dekker guard + Employee.run rapid sleep->wake toggle (zero fault, zero LLM) ---
    const botD = await engine.employee.for(
      (await engine.employee.create({ name: "竞态市民D", instruction: "测试竞态与快切" }, "u1")).id,
    );
    const dmSession = (await store.newSession({ title: "DM", employeeId: botD.employeeId, ownerId: "u1", cwd: process.cwd() })).id;
    await botD.control({ action: "settings", sleeping: true }, undefined, true);
    const callsBeforeDekker = llmCalls;
    await engine.run(dmSession, { role: "user", text: "睡眠空窗消息" });
    assert.equal(llmCalls, callsBeforeDekker, "BUG-2: Engine.run 在睡眠态绝不能发 LLM 调用");
    const dmMsgs = (await store.sharedMessages(dmSession)).rows;
    assert.equal(dmMsgs.some((m) => m.role === "user" && m.text === "睡眠空窗消息"), true, "私聊消息仍应落库保存");

    // BUG-5: Task aborted by sleep, then immediately woken before Employee.run finally runs -> 0 failures, queued cleanly
    await botD.control({ action: "settings", sleeping: false }, undefined, true);
    const toggleTaskId = (await botD.execute("", { action: "add", kind: "todo", text: "快切睡眠再唤醒任务" })).value.id;
    let releaseAbort!: () => void;
    const waitAbort = new Promise<void>((r) => { releaseAbort = r; });
    let runEntered!: () => void;
    const waitEntered = new Promise<void>((r) => { runEntered = r; });
    const savedRuntimeRun = (botD as any).runtime.run;
    (botD as any).runtime.run = async () => {
      runEntered();
      await waitAbort;
      throw Object.assign(new Error("热心市民已进入睡眠模式"), { name: "AbortError" });
    };
    try {
      await botD.update((s) => { s.tasks.find((t) => t.id === toggleTaskId)!.status = "running"; });
      botD.busy.set(toggleTaskId, { computer: false, session: "" });
      const runJob = (await botD.findTask(toggleTaskId))!;
      const runPromise = (botD as any).run(runJob);
      await waitEntered;
      // Enter sleep (marks sleepCancelledTasks) then immediately wake BEFORE runPromise unwinds
      await botD.control({ action: "settings", sleeping: true }, undefined, true);
      await botD.control({ action: "settings", sleeping: false }, undefined, true);
      releaseAbort();
      await runPromise;
      const afterToggle = (await botD.findTask(toggleTaskId))!;
      assert.equal(afterToggle.status, "queued", "BUG-5: 快速睡眠再叫醒后应平滑排队而非失败");
      assert.equal(afterToggle.failures || 0, 0, "BUG-5: 不得误增 failures");
      assert.equal(afterToggle.recovery, undefined, "BUG-5: 不得消耗 faultAttempts");
    } finally {
      (botD as any).runtime.run = savedRuntimeRun;
    }

    // --- BUG-3: Active chat turn with queued state.steer aborted by sleep MUST NOT relaunch engine.run() ---
    const botE = await engine.employee.for(
      (await engine.employee.create({ name: "追问市民E", instruction: "测试 steer 泄漏" }, "u1")).id,
    );
    const steerSession = (await store.newSession({ title: "SteerDM", employeeId: botE.employeeId, ownerId: "u1", cwd: process.cwd() })).id;
    let chatTurnCount = 0;
    let firstChatStarted!: () => void;
    const waitFirstChat = new Promise<void>((r) => { firstChatStarted = r; });
    engine.providers.chat = (async (_model: any, _system: any, _msgs: any, _tools: any, signal: AbortSignal) => {
      chatTurnCount += 1;
      if (chatTurnCount === 1) {
        firstChatStarted();
        await new Promise<void>((_res, rej) => {
          signal.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
        });
      }
      return { text: "不应在睡眠态输出", calls: [] };
    }) as any;
    const firstTurn = engine.run(steerSession, { role: "user", text: "第一句" });
    await waitFirstChat;
    engine.steer(steerSession, { role: "user", text: "睡眠前追问" });
    await botE.control({ action: "settings", sleeping: true }, undefined, true);
    await firstTurn.catch(() => {});
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(chatTurnCount, 1, "BUG-3: 睡眠中止后，state.steer 落库绝不能在睡眠态重拉第二轮 LLM");
    const steerRows = (await store.sharedMessages(steerSession)).rows;
    assert.equal(steerRows.some((m) => m.text === "睡眠前追问"), true, "追问消息仍应持久化到历史记录");

    // --- BUG-6a: MemoryAuditor must NOT invoke LLM on sleeping bots (even on principlesChanged/force/correction) ---
    let auditLlmCalls = 0;
    const auditor = new MemoryAuditor(
      {
        getEmployeeSnapshot: async (eid) => {
          const emp = await engine.employee.for(eid);
          const p = await emp.profile();
          return {
            id: eid,
            ownerId: p.ownerId || "u1",
            instruction: p.instruction || "",
            sleeping: Boolean(p.sleeping),
            memories: [
              {
                id: "m-sleep-1",
                kind: "preference",
                scope: "global",
                scene: "any",
                claim: "测试未校验记忆",
                status: "active",
                confidence: 0.7,
                createdAt: nowTs,
                updatedAt: nowTs,
                usedCount: 0,
                usefulness: 0,
                links: {},
                source: "model" as const,
              },
            ],
          };
        },
        updateProfile: async () => true,
        getEffectivePrinciples: async () => "最新全局原则",
        listOwnerEmployeeIds: async () => [botE.employeeId],
        runModel: async () => {
          auditLlmCalls += 1;
          return { role: "assistant", text: "", calls: [] };
        },
      },
      { cooldownMs: 0, debounceMs: 0 },
    );
    try {
      const r1 = await auditor.auditEmployeeNow(botE.employeeId, { principlesChanged: true, force: true });
      const r2 = await auditor.auditAgainstCorrection(botE.employeeId, "你记错了", ["m-sleep-1"]);
      assert.equal(r1, undefined);
      assert.equal(r2, undefined);
      assert.equal(auditLlmCalls, 0, "BUG-6a: 睡眠中的 bot 不得触发 MemoryAuditor 规则或纠错 LLM 审计");
    } finally {
      await auditor.close();
    }

    // --- BUG-6b: TownSimulation.generateChronicleForGroup skips LLM when all group bots are sleeping ---
    const sleepGroupSummary = await engine.groups.create(
      { id: "u1", role: "operator" },
      { name: "全员睡眠群", employees: [botE.employeeId] },
    );
    const sleepGroup = (await engine.groups.get(sleepGroupSummary.id))!;
    const town = await engine.town.ensureTownState(sleepGroup.id, nowTs);
    let dramaChronicleCalls = 0;
    const origGenChronicle = (engine.town as any).drama.generateChronicle.bind((engine.town as any).drama);
    (engine.town as any).drama.generateChronicle = async (...args: any[]) => {
      dramaChronicleCalls += 1;
      return origGenChronicle(...args);
    };
    const skippedChronicle = await engine.town.generateChronicleForGroup(sleepGroup, town, 2, 4, nowTs);
    assert.equal(skippedChronicle, undefined, "BUG-6b: 全员睡眠群不应生成虚构活动编年史");
    assert.equal(dramaChronicleCalls, 0, "BUG-6b: 全员睡眠群不得触发编年史 LLM 调用");
  } finally {
    engine.providers.chat = origChat;
    engine.employee.closed = true;
    await engine.close();
    await store.close();
  }
});
