import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { access } from "node:fs/promises";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { TASK_BRIEF_KIND, upsertTaskBriefNote } from "../server/core/phase-context";
import { externalMcpApi } from "../server/core/external-mcp";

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
