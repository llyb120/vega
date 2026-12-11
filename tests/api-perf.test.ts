import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../server/core/store";
import { Auth } from "../server/core/auth";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { EventsSocket } from "../server/core/events-socket";
import { employeeMoodWeather, employeeMoodWeathers } from "../server/core/soul";
import { EventEmitter } from "node:events";

test("idle Employee.tick skips write transactions and run history loads", async () => {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  try {
    const created = await engine.employee.create({ name: "空闲员工" }, "owner");
    const employee = await engine.employee.for(created.id);
    // Add one completed task and one run row to ensure historical data exists.
    await store.putEmployeeTask(employee.employeeId, "t-done", false, Date.now() - 1000, JSON.stringify({
      id: "t-done",
      text: "已完成的历史任务",
      status: "done",
      createdAt: Date.now() - 1000,
    }));
    await store.insertEmployeeRun(employee.employeeId, "t-done", JSON.stringify({ taskId: "t-done", ok: true }));

    let txCalls = 0, runReads = 0, fullTaskReads = 0;
    const origTx = store.transaction.bind(store);
    const origRuns = store.employeeRuns.bind(store);
    const origTasks = store.employeeTasks.bind(store);
    store.transaction = ((fn: any) => { txCalls++; return origTx(fn); }) as any;
    store.employeeRuns = ((emp: string) => { runReads++; return origRuns(emp); }) as any;
    store.employeeTasks = ((emp: string) => { fullTaskReads++; return origTasks(emp); }) as any;

    engine.employee.closed = false;
    await employee.tick();

    assert.equal(txCalls, 0, "idle tick must not acquire the DB writer transaction lock");
    assert.equal(runReads, 0, "idle tick must not load employee_runs");
    assert.equal(fullTaskReads, 0, "idle tick must not load ended historical tasks");
  } finally {
    engine.employee.closed = true;
    await engine.close();
    await store.close();
  }
});

test("Groups.taskStatus, taskMeta and tasks avoid loading employee_runs or scanning unrelated tasks", async () => {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  try {
    const now = Date.now();
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "u1", "alice", "x", "operator", 0, now, 0);
    const u1 = { id: "u1", role: "operator" };
    const emp = await engine.employee.for((await engine.employee.create({ name: "小甲" }, "u1")).id);
    const group = await engine.groups.create(u1, { name: "优化组", employees: [emp.employeeId] });
    const liveGroup = (await engine.groups.get(group.id))!;

    await store.putEmployeeTask(emp.employeeId, "t1", true, now, JSON.stringify({
      id: "t1",
      text: "群任务一",
      status: "running",
      createdAt: now,
      chainId: "ch1",
      chainSeq: 1,
      group: { groupId: group.id, name: group.name, seq: 1 },
    }));
    await store.insertEmployeeRun(emp.employeeId, "t1", JSON.stringify({ taskId: "t1", startedAt: now }));

    let runReads = 0, fullTaskReads = 0;
    const origRuns = store.employeeRuns.bind(store);
    const origTasks = store.employeeTasks.bind(store);
    store.employeeRuns = ((id: string) => { runReads++; return origRuns(id); }) as any;
    store.employeeTasks = ((id: string) => { fullTaskReads++; return origTasks(id); }) as any;

    const msg = {
      seq: 1,
      role: "assistant",
      text: "已派单",
      author: { kind: "employee", id: emp.employeeId, name: "小甲" },
      topicTaskId: "t1",
      tasks: [{ id: "t1", title: "旧标题", status: "queued" }],
    } as any;

    const [status, meta] = await Promise.all([
      engine.groups.taskStatus([msg]),
      engine.groups.taskMeta(liveGroup, [msg]),
    ]);
    assert.deepEqual(status, { t1: "running" });
    assert.equal(meta.t1.status, "running");
    assert.equal(meta.t1.title, "群任务一");
    assert.equal(meta.t1.chainId, "ch1");
    assert.equal(runReads, 0, "taskStatus/taskMeta must never load employee_runs");
    assert.equal(fullTaskReads, 0, "taskStatus/taskMeta must use indexed batch id lookup");

    const board = await engine.groups.tasks(u1, group.id);
    assert.equal(board.members.length, 1);
    assert.equal(board.members[0].tasks.length, 1);
    assert.equal(runReads, 0, "groups.tasks must not load employee_runs");
  } finally {
    await engine.close();
    await store.close();
  }
});

test("Auth.resolveHash uses a single JOIN query and respects expiration and logout", async () => {
  const store = await Store.open(":memory:");
  try {
    const auth = new Auth(store, "setup-token-123456");
    const created = await auth.setup({ setupToken: "setup-token-123456", username: "admin", password: "a-long-enough-password" });
    let queries = 0;
    const origOne = store.one.bind(store);
    store.one = ((sql: string, ...params: unknown[]) => { queries++; return origOne(sql, ...params); }) as any;

    const resolved = await auth.resolveHash(created.principal.hash);
    assert.equal(resolved?.user.id, created.principal.user.id);
    assert.equal(queries, 1, "resolveHash should execute a single JOIN query");

    await auth.logout(created.principal.hash);
    assert.equal(await auth.resolveHash(created.principal.hash), undefined);
  } finally {
    await store.close();
  }
});

test("EventsSocket caches employee permission checks across repeated employee_changed events", async () => {
  const store = await Store.open(":memory:");
  const auth = new Auth(store, "setup-token-123456");
  const events = new EventEmitter();
  let allowCalls = 0;
  const socketHub = new EventsSocket(
    { events } as any,
    auth,
    async () => { allowCalls++; return true; },
    { heartbeatMs: 60000 },
  );
  try {
    const created = await auth.setup({ setupToken: "setup-token-123456", username: "admin", password: "a-long-enough-password" });
    const sent: any[] = [];
    const fakeSocket: any = {
      id: "sock-1",
      request: { url: "http://localhost/api/events", headers: new Headers() },
      buffered: 0,
      send: (value: any) => sent.push(value),
      close: () => {},
    };
    await socketHub.open(fakeSocket, created.principal);
    events.emit("event", { type: "employee_changed", data: { employeeId: "emp-1" } });
    events.emit("event", { type: "employee_changed", data: { employeeId: "emp-1" } });
    events.emit("event", { type: "employee_changed", data: { employeeId: "emp-1" } });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(allowCalls, 1, "repeated employee_changed events should reuse the 5s permission cache");
    assert.equal(sent.filter((e) => e.type === "employee_changed").length, 3);
  } finally {
    socketHub.closeAll();
    await store.close();
  }
});

test("static checks for blob caching, non-overlapping presence, and lazy image loading", () => {
  const apiRoute = readFileSync("server/routes/api/[...path].ts", "utf8");
  assert.match(apiRoute, /path\[0\] === "blobs"[\s\S]{0,400}Cache-Control", "private, max-age=31536000, immutable"/);
  assert.match(apiRoute, /function slimSession\(/);
  assert.match(apiRoute, /function slimMessage\(/);

  const appVue = readFileSync("web/src/App.vue", "utf8");
  assert.match(appVue, /if \(user\.value\?\.cloudIsolated\) return;/);
  assert.match(appVue, /presenceInFlight/);
  assert.match(appVue, /path === "\/employee\/activity" \? 8000/);

  for (const file of [
    "web/src/ChatMessage.vue",
    "web/src/ConversationTimeline.vue",
    "web/src/EmployeeSessionView.vue",
    "web/src/ToolSteps.vue",
    "web/src/AgentPhaseDetails.vue",
  ]) {
    const content = readFileSync(file, "utf8");
    assert.match(content, /loading="lazy"/, `${file} should lazy-load message/tool images`);
    assert.match(content, /decoding="async"/, `${file} should decode message/tool images asynchronously`);
  }

  // Brotli API compression, immutable static assets, versioned avatars, and slim bootstrap/employee endpoints.
  const compressPlugin = readFileSync("server/plugins/compress.ts", "utf8");
  assert.match(compressPlugin, /brotliCompress/);
  assert.match(compressPlugin, /Content-Encoding", useBrotli \? "br" : "gzip"/);

  const nitroConfig = readFileSync("nitro.config.ts", "utf8");
  assert.match(nitroConfig, /compressPublicAssets:\s*\{\s*gzip:\s*true,\s*brotli:\s*true\s*\}/);
  assert.match(nitroConfig, /"\/assets\/\*\*":[\s\S]{0,160}immutable/);

  assert.match(apiRoute, /employee\.state\(\{\s*runs:\s*query\.get\("runs"\)\s*===\s*"1"\s*\}\)/);
  assert.match(apiRoute, /\.map\(\(s\)\s*=>\s*redactSessionForViewer\(slimSession\(s\),/);
  assert.match(apiRoute, /versioned \? "private, max-age=31536000, immutable"/);
});

test("Employee.accessible and manageable read profile only without loading tasks or runs", async () => {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  try {
    const created = await engine.employee.create({ name: "权限员工" }, "u1");
    const employee = await engine.employee.for(created.id);
    await store.putEmployeeTask(employee.employeeId, "t-perm", true, Date.now(), JSON.stringify({ id: "t-perm", text: "任务", status: "queued", createdAt: Date.now() }));
    await store.insertEmployeeRun(employee.employeeId, "t-perm", JSON.stringify({ taskId: "t-perm" }));

    let taskReads = 0, runReads = 0;
    const origTasks = store.employeeTasks.bind(store);
    const origRuns = store.employeeRuns.bind(store);
    store.employeeTasks = ((id: string) => { taskReads++; return origTasks(id); }) as any;
    store.employeeRuns = ((id: string) => { runReads++; return origRuns(id); }) as any;

    assert.equal(await employee.accessible({ id: "u1", role: "operator" }), true);
    assert.equal(await employee.accessible({ id: "u2", role: "admin" }), false);
    assert.equal(await employee.manageable({ id: "u1", role: "operator" }), true);
    assert.equal(await employee.manageable({ id: "u1", role: "viewer" }), false);
    assert.equal(taskReads, 0, "accessible/manageable must not load employee_tasks");
    assert.equal(runReads, 0, "accessible/manageable must not load employee_runs");
  } finally {
    await engine.close();
    await store.close();
  }
});

test("composite indexes cover hot queries; restoring missing SCHEMA 6 indexes requires explicit maintenance", { skip: process.env.DB_TYPE === "mysql" && "SQLite query plan test" }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "vega-idx-"));
  const dbPath = join(dir, "vega.db");
  try {
    let store = await Store.open(dbPath);
    try {
      const planText = async (sql: string, ...params: unknown[]) =>
        ((await store.all("EXPLAIN QUERY PLAN " + sql, ...params)) as any[]).map((r) => String(r.detail)).join(" | ");

      const empTasksPlan = await planText("SELECT id,data FROM employee_tasks WHERE employee=? ORDER BY created,seq", "e1");
      assert.match(empTasksPlan, /employee_tasks_employee_created/);
      assert.doesNotMatch(empTasksPlan, /USE TEMP B-TREE/i);

      const stagePlan = await planText("SELECT data FROM sessions WHERE source=? ORDER BY updated", "s1");
      assert.match(stagePlan, /sessions_source_updated/);
      assert.doesNotMatch(stagePlan, /USE TEMP B-TREE/i);

      const plainPlan = await planText("SELECT data FROM sessions WHERE employee IS NULL AND task IS NULL ORDER BY updated DESC");
      assert.match(plainPlan, /sessions_plain_updated/);

      const usagePlan = await planText("SELECT COUNT(*) FROM token_usage WHERE at>=? AND at<=?", 1, 2);
      assert.match(usagePlan, /token_usage_at/);

      const expirePlan = await planText("DELETE FROM web_sessions WHERE expiresAt<=?", 100);
      assert.match(expirePlan, /web_sessions_expires/);

      // Simulate an older SCHEMA 6 database missing the newly added indexes.
      await store.db.exec("DROP INDEX employee_tasks_employee_created");
      await store.db.exec("DROP INDEX token_usage_at");
    } finally {
      await store.close();
    }

    store = await Store.open(dbPath);
    try {
      assert.equal(await store.one("SELECT name FROM sqlite_schema WHERE name='token_usage_at'"), undefined);
    } finally {
      await store.close();
    }
    store = await Store.open(dbPath, "upgrade-schema");
    try {
      const idx = new Set(
        ((await store.all("SELECT name FROM sqlite_schema WHERE type='index'")) as any[]).map((r) => String(r.name)),
      );
      assert(idx.has("employee_tasks_employee_created"), "existing SCHEMA 6 DB should recreate missing employee_tasks index");
      assert(idx.has("token_usage_at"), "existing SCHEMA 6 DB should recreate missing token_usage_at index");
      assert(idx.has("sessions_source_updated"));
      assert(idx.has("web_sessions_user_created"));
    } finally {
      await store.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Groups.list skips message scans for read groups and employeeMoodWeathers batches lookups", async () => {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  try {
    const now = Date.now();
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "u1", "alice", "x", "operator", 0, now, 0);
    const u1 = { id: "u1", role: "operator" };
    const e1 = await engine.employee.create({ name: "甲" }, "u1");
    const e2 = await engine.employee.create({ name: "乙" }, "u1");
    const group = await engine.groups.create(u1, { name: "快群", employees: [e1.id, e2.id] });
    const liveGroup = (await engine.groups.get(group.id))!;
    await store.append(liveGroup.session, { role: "assistant", text: "你好", author: { kind: "employee", id: e1.id, name: "甲" } });
    await store.markRead("u1", liveGroup.session);

    // Pre-initialize souls so batch read does not write.
    const single1 = await employeeMoodWeather(store, e1.id, "u1", "u1", now);
    const single2 = await employeeMoodWeather(store, e2.id, "u1", "u1", now);

    let objectBatchQueries = 0;
    const origAll = store.all.bind(store);
    store.all = ((sql: string, ...params: unknown[]) => {
      if (sql.includes("FROM objects WHERE kind=? AND id IN")) objectBatchQueries++;
      return origAll(sql, ...params);
    }) as any;

    const batch = await employeeMoodWeathers(store, [{ id: e1.id, ownerId: "u1" }, { id: e2.id, ownerId: "u1" }], "u1", now);
    assert.equal(batch.get(e1.id), single1);
    assert.equal(batch.get(e2.id), single2);
    assert.equal(objectBatchQueries, 2, "employeeMoodWeathers should batch soul and bond lookups in 2 IN queries");

    // Verify Groups.list does not scan messages for unread counting once read, and skips soul/bond queries.
    let messageScans = 0, soulQueries = 0;
    store.all = ((sql: string, ...params: unknown[]) => {
      if (sql.includes("FROM messages WHERE session=? AND seq>?")) messageScans++;
      if (params[0] === "employee-soul" || params[0] === "employee-bond") soulQueries++;
      return origAll(sql, ...params);
    }) as any;

    const list = await engine.groups.list(u1);
    assert.equal(list.length, 1);
    assert.equal(list[0].unread, 0);
    assert.equal(messageScans, 0, "already-read group must skip unread message scan");
    assert.equal(soulQueries, 0, "sidebar group list must skip soul/bond queries");
  } finally {
    await engine.close();
    await store.close();
  }
});

test("Store.recordTokenUsage caches table readiness and skips repeated schema catalog lookups", async () => {
  const store = await Store.open(":memory:");
  try {
    let catalogQueries = 0;
    const origOne = store.one.bind(store);
    store.one = ((sql: string, ...params: unknown[]) => {
      if (/sqlite_schema|information_schema/i.test(sql)) catalogQueries++;
      return origOne(sql, ...params);
    }) as any;

    await store.recordTokenUsage({ userId: "u1", input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 });
    await store.recordTokenUsage({ userId: "u1", input: 20, output: 10, cacheRead: 0, cacheWrite: 0, total: 30 });
    assert.equal(catalogQueries, 0, "recordTokenUsage must not query schema catalog once initialized");
  } finally {
    await store.close();
  }
});
