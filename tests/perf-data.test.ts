import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { unzipSync, strFromU8, strToU8 } from "fflate";
import { createApp, toNodeListener } from "h3";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Auth } from "../server/core/auth";
import { Vault } from "../server/core/vault";
import { Employee } from "../server/core/employee";
import { PreviewTokens, handlePreviewRequest, materializePreview, zipUserPreview } from "../server/core/previews";
import { createWorkspaceZip, resolveWorkspace } from "../server/core/workspace-files";
import { clientPackage } from "../server/core/client-package";
import { localJSONAsync, workspaceFile, zipAsync } from "../server/core/util";
import { beijingTimestamp } from "../shared/time";
import { initialize } from "../server/core/application";
import authMiddleware from "../server/middleware/auth";
import apiHandler from "../server/routes/api/[...path]";
import previewHandler from "../server/routes/preview/[...path]";

function makeFakeMp4(size = 4096): Buffer {
  const buf = Buffer.alloc(size);
  // ISO BMFF ftyp header ("....ftypisom")
  buf.writeUInt32BE(24, 0);
  buf.write("ftypisom", 4, "ascii");
  for (let i = 16; i < size; i++) buf[i] = i & 0xff;
  return buf;
}

test("SQLite WAL reader connection serves reads concurrently without blocking behind an active write transaction", { skip: process.env.DB_TYPE === "mysql" && "SQLite only" }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "vega-wal-read-"));
  const store = await Store.open(join(dir, "wal.db"));
  t.after(async () => {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  });

  await store.put("seed", "before");
  assert.equal(await store.get("seed", ""), "before");

  let txEntered!: () => void;
  let releaseTx!: () => void;
  const entered = new Promise<void>((r) => { txEntered = r; });
  const gate = new Promise<void>((r) => { releaseTx = r; });

  const txPromise = store.transaction(async () => {
    await store.put("seed", "after");
    // Inside the transaction, reads use the writer connection and see the uncommitted write.
    assert.equal(await store.get("seed", ""), "after");
    txEntered();
    await gate;
  });

  await entered;
  const started = Date.now();
  // Outside the transaction, reads use the dedicated WAL reader and must NOT wait for releaseTx().
  const duringTx = await store.get("seed", "");
  const elapsed = Date.now() - started;

  assert.equal(duringTx, "before", "WAL reader sees the last committed snapshot without blocking");
  assert(elapsed < 500, `read should complete immediately while writer holds transaction (took ${elapsed}ms)`);

  releaseTx();
  await txPromise;
  // Once committed, the reader immediately observes the new WAL frame.
  assert.equal(await store.get("seed", ""), "after");

  // Schema changes invalidate reader prepared statement caches cleanly.
  await store.db.exec("CREATE TABLE wal_schema_probe(id INTEGER PRIMARY KEY, a TEXT)");
  await store.run("INSERT INTO wal_schema_probe VALUES(1, 'v1')");
  assert.deepEqual(await store.all("SELECT * FROM wal_schema_probe"), [{ id: 1, a: "v1" }]);
  await store.db.exec("ALTER TABLE wal_schema_probe ADD COLUMN b TEXT DEFAULT 'v2'");
  assert.deepEqual(await store.all("SELECT * FROM wal_schema_probe"), [{ id: 1, a: "v1", b: "v2" }]);
});

test("employee_tasks and token_usage indexed columns migrate & backfill idempotently on legacy SCHEMA 6 DB and eliminate LIKE/full scans", { skip: process.env.DB_TYPE === "mysql" && "SQLite only" }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "vega-migrate-cols-"));
  const dbPath = join(dir, "legacy.db");

  // Create a genuine legacy SCHEMA 6 database without the new indexed columns.
  const raw = new DatabaseSync(dbPath);
  raw.exec(`
    CREATE TABLE settings(name TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE sessions(id TEXT PRIMARY KEY, data TEXT NOT NULL, updated INTEGER NOT NULL, employee TEXT, task TEXT, owner TEXT, source TEXT);
    CREATE TABLE employee_tasks(seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, employee TEXT NOT NULL, active INTEGER NOT NULL, created INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE TABLE employee_runs(id INTEGER PRIMARY KEY, employee TEXT NOT NULL, task TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE messages(session TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, seq INTEGER NOT NULL, data TEXT NOT NULL, actor TEXT, client TEXT, PRIMARY KEY(session,seq));
    CREATE TABLE folds(session TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(session,id));
    CREATE TABLE objects(kind TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(kind,id));
    CREATE TABLE blobs(id TEXT PRIMARY KEY, mime TEXT NOT NULL, data BLOB NOT NULL, created INTEGER NOT NULL);
    CREATE TABLE web_users(id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE, password TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('admin','operator','viewer')), disabled INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL, lastLogin INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE web_sessions(hash TEXT PRIMARY KEY, userId TEXT NOT NULL REFERENCES web_users(id) ON DELETE CASCADE, csrf TEXT NOT NULL, createdAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL);
    CREATE TABLE blob_access(blob_id TEXT NOT NULL REFERENCES blobs(id) ON DELETE CASCADE, session TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, PRIMARY KEY(blob_id,session));
    CREATE TABLE blob_user_access(blob_id TEXT NOT NULL REFERENCES blobs(id) ON DELETE CASCADE, user TEXT NOT NULL REFERENCES web_users(id) ON DELETE CASCADE, PRIMARY KEY(blob_id,user));
    CREATE TABLE token_usage(id INTEGER PRIMARY KEY, user TEXT NOT NULL, at INTEGER NOT NULL, data TEXT NOT NULL);
    INSERT INTO settings VALUES('schema', '6');
  `);
  raw.prepare("INSERT INTO employee_tasks(id,employee,active,created,data) VALUES(?,?,?,?,?)").run(
    "t-run", "e1", 1, 100, JSON.stringify({ id: "t-run", status: "running", chainId: "ch-1", group: { groupId: "g-1" } }),
  );
  raw.prepare("INSERT INTO employee_tasks(id,employee,active,created,data) VALUES(?,?,?,?,?)").run(
    "t-sched-stopped", "e1", 0, 200, JSON.stringify({ id: "t-sched-stopped", status: "stopped", schedule: { dueAt: 9999999, request: "daily" } }),
  );
  raw.prepare("INSERT INTO employee_tasks(id,employee,active,created,data) VALUES(?,?,?,?,?)").run(
    "t-done", "e1", 0, 300, JSON.stringify({ id: "t-done", status: "done", chainId: "ch-1" }),
  );
  raw.prepare("INSERT INTO token_usage(user,at,data) VALUES(?,?,?)").run(
    "u1", 5000, JSON.stringify({ userId: "u1", at: 5000, task: "t-run", employee: "e1", input: 100, output: 20, total: 120 }),
  );
  raw.close();

  await assert.rejects(Store.open(dbPath), /Incomplete schema 6/);
  const store = await Store.open(dbPath, "upgrade-schema");
  t.after(async () => {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  });

  // Verify backfill populated all 4 indexed columns accurately.
  const rows = await store.all("SELECT id,status,group_id,chain_id,has_schedule FROM employee_tasks ORDER BY created");
  assert.deepEqual(rows, [
    { id: "t-run", status: "running", group_id: "g-1", chain_id: "ch-1", has_schedule: 0 },
    { id: "t-sched-stopped", status: "stopped", group_id: null, chain_id: null, has_schedule: 1 },
    { id: "t-done", status: "done", group_id: null, chain_id: "ch-1", has_schedule: 0 },
  ]);

  // Verify indexed query methods return exact results.
  const ticks = await store.employeeTickTasks("e1");
  assert.deepEqual(ticks.map((r) => r.id), ["t-run", "t-sched-stopped"]);
  const chain = await store.employeeTasksByChain("e1", "ch-1");
  assert.deepEqual(chain.map((task) => task.id), ["t-run", "t-done"]);
  const groupTasks = await store.employeeGroupTasks("g-1");
  assert.deepEqual(groupTasks.map((r) => r.id), ["t-run"]);
  assert.equal(await store.runningTaskCount("e1"), 1);
  assert.deepEqual(await store.employeeTaskCounts("e1"), {
    activeTasks: 1, runningTasks: 1, inProgressTasks: 1, attentionTasks: 0, waitingTasks: 0,
  });

  // Verify token_usage backfill & indexed grouping.
  const usageRow = await store.one("SELECT task,employee FROM token_usage LIMIT 1");
  assert.deepEqual(usageRow, { task: "t-run", employee: "e1" });
  const usageTasks = await store.tokenUsageTasks({ userId: "u1" });
  assert.equal(usageTasks.total, 1);
  assert.equal(usageTasks.tasks[0]?.task, "t-run");
  assert.equal(usageTasks.tasks[0]?.employee, "e1");

  // Verify EXPLAIN QUERY PLAN hits the new indexes with zero table scans.
  const planText = async (sql: string, ...params: unknown[]) =>
    ((await store.all("EXPLAIN QUERY PLAN " + sql, ...params)) as any[]).map((r) => String(r.detail)).join(" | ");
  assert.match(await planText("SELECT status,COUNT(*) n FROM employee_tasks WHERE employee=? AND active=1 GROUP BY status", "e1"), /employee_tasks_employee_active_status/);
  assert.match(await planText("SELECT data FROM employee_tasks WHERE employee=? AND chain_id=? ORDER BY created,seq", "e1", "ch-1"), /employee_tasks_employee_chain/);
  assert.match(await planText("SELECT id,employee,data FROM employee_tasks WHERE group_id=? AND employee=? ORDER BY created,seq", "g-1", "e1"), /employee_tasks_group_employee/);
  assert.match(await planText("SELECT id,data FROM employee_tasks WHERE employee=? AND has_schedule=1 ORDER BY created,seq", "e1"), /employee_tasks_employee_schedule/);
});

test("employee:default-deleted memory cache skips repeated DB reads and stays rollback-safe", async (t) => {
  const store = await Store.open(":memory:");
  t.after(() => store.close());

  let settingReads = 0;
  const origOne = store.one.bind(store);
  store.one = ((sql: string, ...params: unknown[]) => {
    if (sql.includes("FROM settings WHERE name=?") && params[0] === "employee:default-deleted") settingReads++;
    return origOne(sql, ...params);
  }) as any;

  assert.equal(await store.get("employee:default-deleted", false), false);
  assert.equal(settingReads, 1);
  // Subsequent reads hit memory cache without querying settings table.
  assert.equal(await store.get("employee:default-deleted", false), false);
  assert.equal(await store.get("employee:default-deleted", false), false);
  assert.equal(settingReads, 1);

  // Rolled-back transaction must NOT poison the cache.
  await assert.rejects(store.transaction(async () => {
    await store.put("employee:default-deleted", true);
    throw new Error("rollback");
  }), /rollback/);
  assert.equal(await store.get("employee:default-deleted", false), false);

  // Committed write updates the cache directly.
  await store.transaction(async () => {
    await store.put("employee:default-deleted", true);
  });
  const readsAfterCommit = settingReads;
  assert.equal(await store.get("employee:default-deleted", false), true);
  assert.equal(settingReads, readsAfterCommit, "committed write populates memory cache");
});

test("scheduleSummary & scheduleDay load only scheduled tasks and in-range runs without calling employeeTasks/employeeRuns", async (t) => {
  const store = await Store.open(":memory:");
  t.after(() => store.close());
  const employee = new Employee(store, new Vault(store), {
    run: async () => {},
    cancel: () => {},
    isRunning: () => false,
    config: async () => ({}),
    emit: () => {},
  });
  employee.closed = true;

  const now = beijingTimestamp(2027, 5, 1, 10, 0); // 2027-06-01 10:00 Beijing
  const runAt = beijingTimestamp(2027, 5, 2, 9, 0); // 2027-06-02 09:00
  // Seed 40 unscheduled historical tasks & runs plus 2 scheduled tasks.
  for (let i = 0; i < 40; i++) {
    await store.putEmployeeTask("default", `t-hist-${i}`, false, now - 100000 + i, JSON.stringify({
      id: `t-hist-${i}`, text: `历史普通任务 ${i}`, status: "done", createdAt: now - 100000 + i,
    }));
    await store.insertEmployeeRun("default", `t-hist-${i}`, JSON.stringify({
      taskId: `t-hist-${i}`, at: runAt, status: "done",
    }));
  }
  const scheduled = await employee.createSchedule(
    { title: "每日巡检", text: "巡检状态", date: "2027-06-02", time: "09:00", repeat: { kind: "daily", time: "09:00" } },
    { name: "alice" },
    now,
  );
  await store.insertEmployeeRun("default", scheduled.id, JSON.stringify({
    taskId: scheduled.id, at: runAt, ended: runAt + 5000, status: "deferred", result: "正常",
    wake: { kind: "schedule", text: "巡检状态", at: runAt },
  }));

  let fullTaskReads = 0, fullRunReads = 0;
  const origTasks = store.employeeTasks.bind(store);
  const origRuns = store.employeeRuns.bind(store);
  store.employeeTasks = ((emp: string) => { fullTaskReads++; return origTasks(emp); }) as any;
  store.employeeRuns = ((emp: string) => { fullRunReads++; return origRuns(emp); }) as any;

  const summary = await employee.scheduleSummary({ month: "2027-06" }, now);
  const day = await employee.scheduleDay("2027-06-02");

  assert.equal(fullTaskReads, 0, "scheduleSummary/scheduleDay must never scan all employee_tasks");
  assert.equal(fullRunReads, 0, "scheduleSummary/scheduleDay must never load full employee_runs");
  assert.equal(summary.stats.active, 1);
  assert.equal(summary.stats.repeating, 1);
  assert.equal(summary.days["2027-06-02"]?.executed, 1);
  assert.equal(day.items.some((i) => i.taskId === scheduled.id && i.kind === "run" && i.status === "done"), true);
});

test("Groups.list batches user/avatar queries across groups, Groups.taskInfo deduplicates task lookups, and Groups.tasks/employeeMessages use indexed group_id", async (t) => {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  t.after(async () => { await engine.close(); await store.close(); });

  const now = Date.now();
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "u1", "alice", "x", "operator", 0, now, 0);
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "u2", "bob", "x", "operator", 0, now, 0);
  const u1 = { id: "u1", role: "operator" };
  const e1 = await engine.employee.create({ name: "研发一号" }, "u1");
  const g1 = await engine.groups.create(u1, { name: "群一", users: ["u2"], employees: [e1.id] });
  const g2 = await engine.groups.create(u1, { name: "群二", users: ["u2"], employees: [e1.id] });
  const g3 = await engine.groups.create(u1, { name: "群三", users: ["u2"], employees: [e1.id] });
  const liveG1 = (await engine.groups.get(g1.id))!;

  // Add private tasks (must not be scanned by groups.tasks / groups.employeeMessages) + 1 group task.
  await store.putEmployeeTask(e1.id, "t-priv", false, now - 5000, JSON.stringify({ id: "t-priv", text: "私聊任务", status: "done", createdAt: now - 5000 }));
  await store.putEmployeeTask(e1.id, "t-grp", true, now, JSON.stringify({
    id: "t-grp", text: "群内任务", status: "running", createdAt: now,
    group: { groupId: g1.id, name: g1.name, hop: 0, requester: { kind: "user", id: "u1", name: "alice" }, byOwner: true },
  }));
  await store.append(liveG1.session, { role: "user", text: "普通闲聊，没有提到任何人", author: { kind: "user", id: "u1", name: "alice" } });
  await store.append(liveG1.session, { role: "user", text: "@研发一号 帮我看看", author: { kind: "user", id: "u1", name: "alice" } });
  await store.append(liveG1.session, {
    role: "assistant", text: "已启动", author: { kind: "employee", id: e1.id, name: "研发一号" },
    topicTaskId: "t-grp", tasks: [{ id: "t-grp", title: "旧快照", status: "queued" }],
  });
  await store.markRead("u1", liveG1.session);

  let userTableQueries = 0, avatarQueries = 0, fullTaskQueries = 0, byIdsCalls = 0;
  const origAll = store.all.bind(store);
  const origTasks = store.employeeTasks.bind(store);
  const origByIds = store.employeeTasksByIds.bind(store);
  store.all = ((sql: string, ...params: unknown[]) => {
    if (sql.includes("FROM web_users WHERE id IN")) userTableQueries++;
    if (sql.includes("kind='user-avatar'")) avatarQueries++;
    return origAll(sql, ...params);
  }) as any;
  store.employeeTasks = ((emp: string) => { fullTaskQueries++; return origTasks(emp); }) as any;
  store.employeeTasksByIds = ((ids: readonly string[]) => { byIdsCalls++; return origByIds(ids); }) as any;

  // 1. Groups.list across 3 groups queries web_users & user-avatar only ONCE.
  const listed = await engine.groups.list(u1);
  assert.equal(listed.length, 3);
  assert.equal(userTableQueries, 1, "groups.list must batch web_users in 1 query across all groups");
  assert.equal(avatarQueries, 1, "groups.list must batch user-avatar in 1 query across all groups");

  // 2. Groups.taskInfo resolves both taskStatus and taskMeta in a SINGLE employeeTasksByIds call.
  const msgs = await store.messages(liveG1.session);
  const { taskStatus, taskMeta } = await engine.groups.taskInfo(liveG1, msgs);
  assert.equal(byIdsCalls, 1, "groups.taskInfo must fetch tasks once instead of twice");
  assert.equal(taskStatus["t-grp"], "running");
  assert.equal(taskMeta["t-grp"]?.title, "群内任务");

  // 3. Groups.tasks & employeeMessages use indexed group_id and never scan private tasks.
  const board = await engine.groups.tasks(u1, g1.id);
  assert.equal(board.members[0]?.tasks.length, 1);
  const empMsgs = await engine.groups.employeeMessages(liveG1, e1.id);
  assert.equal(empMsgs.some((m) => m.text?.includes("普通闲聊")), false, "unrelated group messages must be excluded");
  assert.equal(empMsgs.some((m) => m.text?.includes("@研发一号")), true, "@mention message must be included");
  assert.equal(empMsgs.some((m) => m.text === "已启动"), true, "bot reply must be included");
  assert.equal(fullTaskQueries, 0, "groups.tasks & employeeMessages must not call store.employeeTasks");
});

test("async ZIP helpers compress valid archives without blocking the event loop, and localJSONAsync / workspaceFile work asynchronously", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "vega-zip-async-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. zipAsync + workspace/client/preview async ZIP
  const payload = new Uint8Array(1024 * 1024);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 13) & 0xff;
  const zipped = await zipAsync({ "big.bin": payload, "hello.txt": strToU8("async-ok") }, { level: 6 });
  const unpacked = unzipSync(new Uint8Array(zipped));
  assert.equal(strFromU8(unpacked["hello.txt"]!), "async-ok");
  assert.equal(unpacked["big.bin"]!.length, payload.length);

  await writeFile(join(dir, "doc.txt"), "workspace-zip");
  const ctx = await resolveWorkspace({ id: "u1", username: "a", role: "operator", disabled: false, createdAt: 0, lastLogin: 0 }, { root: dir });
  const wsZip = await createWorkspaceZip(ctx, ["doc.txt"]);
  assert.equal(strFromU8(unzipSync(new Uint8Array(wsZip.data))["doc.txt"]!), "workspace-zip");

  const binDir = join(dir, "clients");
  await mkdir(binDir, { recursive: true });
  await writeFile(join(binDir, "vega-local-linux-amd64"), "elf-bytes");
  const prevClientsDir = process.env.VEGA_CLIENTS_DIR;
  process.env.VEGA_CLIENTS_DIR = binDir;
  t.after(() => {
    if (prevClientsDir === undefined) delete process.env.VEGA_CLIENTS_DIR;
    else process.env.VEGA_CLIENTS_DIR = prevClientsDir;
  });
  const pkg = await clientPackage("vega-local-linux-amd64", "https://vega.test");
  assert.equal(strFromU8(unzipSync(new Uint8Array(pkg))["vega-local-linux-amd64"]!), "elf-bytes");

  const store = await Store.open(":memory:");
  t.after(() => store.close());
  const pv = await materializePreview(store, {
    employeeId: "e1", taskId: "t1", ownerId: "u1",
    collected: { title: "Demo", entry: "index.html", totalBytes: 9, files: [{ relPath: "index.html", data: Buffer.from("<h1>x</h1>") }] },
  });
  const pvZip = await zipUserPreview(store, "u1", pv.id);
  assert.equal(strFromU8(unzipSync(new Uint8Array(pvZip.data))["index.html"]!), "<h1>x</h1>");

  // 2. localJSONAsync & workspaceFile
  const jsonPath = join(dir, "cfg.json");
  await writeFile(jsonPath, JSON.stringify({ hello: "world" }));
  assert.deepEqual(await localJSONAsync(jsonPath), { hello: "world" });
  assert.deepEqual(await localJSONAsync(join(dir, "missing.json"), true), {});
  assert.equal(await workspaceFile(dir, jsonPath), await (await import("node:fs/promises")).realpath(jsonPath));
});

test("HTTP end-to-end: /api/auth/me?bootstrap=1, pagination, decoupled workspace, streaming upload & Range 206, presets ETag, and security-compliant /preview 304", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "vega-http-perf-"));
  const wsRoot = join(dir, "workspace");
  await mkdir(wsRoot, { recursive: true });
  const dbPath = join(dir, "vega.db");
  const token = "perf-data-setup-token-123456";

  const prevEnv = {
    VEGA_DB: process.env.VEGA_DB,
    VEGA_TOKEN: process.env.VEGA_TOKEN,
    VEGA_WORKSPACE_ROOT: process.env.VEGA_WORKSPACE_ROOT,
    VEGA_CHROMIUM_EXTERNAL: process.env.VEGA_CHROMIUM_EXTERNAL,
    VEGA_PUBLIC_URL: process.env.VEGA_PUBLIC_URL,
  };
  process.env.VEGA_DB = dbPath;
  process.env.VEGA_TOKEN = token;
  process.env.VEGA_WORKSPACE_ROOT = wsRoot;
  process.env.VEGA_CHROMIUM_EXTERNAL = "1";

  const h3App = createApp();
  h3App.use(authMiddleware);
  h3App.use("/api", apiHandler);
  h3App.use("/preview", previewHandler);
  const server = createServer(toNodeListener(h3App));
  await new Promise<void>((yes) => server.listen(0, "127.0.0.1", yes));
  const port = (server.address() as any).port;
  const origin = `http://127.0.0.1:${port}`;
  process.env.VEGA_PUBLIC_URL = origin;

  const instance = await initialize("", "");
  instance.engine.employee.closed = true;
  t.after(async () => {
    await new Promise<void>((yes) => server.close(() => yes()));
    instance.eventsSocket.closeAll();
    instance.clientSockets.closeAll();
    await instance.engine.close();
    await instance.store.close();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(dir, { recursive: true, force: true });
  });

  // 1. Unauthenticated GET /api/auth/me?bootstrap=1 returns setupRequired without error.
  const anonMe = await fetch(`${origin}/api/auth/me?bootstrap=1`);
  assert.equal(anonMe.status, 200);
  const anonJson = await anonMe.json() as any;
  assert.equal(anonJson.user, null);
  assert.equal(anonJson.setupRequired, true);
  assert.equal(anonJson.bootstrap, undefined);

  // Setup admin account
  const setupRes = await fetch(`${origin}/api/auth/setup`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ setupToken: token, username: "admin", password: "a-very-safe-password" }),
  });
  assert.equal(setupRes.status, 200, await setupRes.clone().text());
  const cookie = setupRes.headers.get("set-cookie")!.split(";")[0]!;
  const setupJson = await setupRes.json() as any;
  const csrf = setupJson.csrfToken as string;
  const authHeaders = { Cookie: cookie, "X-CSRF-Token": csrf, Origin: origin };

  // 2. Single-RTT GET /api/auth/me?bootstrap=1 returns user + bootstrap + employees + groups concurrently.
  const initRes = await fetch(`${origin}/api/auth/me?bootstrap=1`, { headers: { Cookie: cookie } });
  assert.equal(initRes.status, 200, await initRes.clone().text());
  const initJson = await initRes.json() as any;
  assert.equal(initJson.user?.username, "admin");
  assert.equal(initJson.csrfToken, csrf);
  assert.ok(initJson.bootstrap && Array.isArray(initJson.bootstrap.sessions));
  assert.ok(Array.isArray(initJson.employees) && initJson.employees.length >= 1, "ensureOwned auto-creates or returns owned employee");
  assert.ok(Array.isArray(initJson.groups));

  const empId = initJson.employees[0].id as string;

  // 3. GET /api/employees skips unread message scan when read.
  const empChatRes = await fetch(`${origin}/api/employees/${empId}/chat`, { headers: { Cookie: cookie } });
  const empChat = await empChatRes.json() as any;
  await instance.store.append(empChat.session.id, { role: "assistant", text: "你好" });
  await instance.store.markRead(initJson.user.id, empChat.session.id);

  let unreadMessageScans = 0;
  const origStoreAll = instance.store.all.bind(instance.store);
  instance.store.all = ((sql: string, ...params: unknown[]) => {
    if (sql.includes("FROM messages WHERE session=? AND seq>?")) unreadMessageScans++;
    return origStoreAll(sql, ...params);
  }) as any;
  const empListRes = await fetch(`${origin}/api/employees`, { headers: { Cookie: cookie } });
  assert.equal(empListRes.status, 200);
  const empList = await empListRes.json() as any[];
  assert.equal(empList[0]?.unread, 0);
  assert.equal(unreadMessageScans, 0, "GET /api/employees must skip message scan when unread === 0");
  instance.store.all = origStoreAll;

  // 4. GET /api/employees/:id paginates finished tasks (default 50, ?finishedLimit=N, ?includeAllTasks=1).
  const baseTs = Date.now() - 100000;
  await instance.store.putEmployeeTask(empId, "t-act-1", true, baseTs + 1, JSON.stringify({ id: "t-act-1", text: "活跃任务", status: "running", createdAt: baseTs + 1 }));
  for (let i = 0; i < 65; i++) {
    await instance.store.putEmployeeTask(empId, `t-fin-${i}`, false, baseTs + 100 + i, JSON.stringify({
      id: `t-fin-${i}`, text: `历史任务 ${i}`, status: "done", createdAt: baseTs + 100 + i,
    }));
  }
  const empDefault = await (await fetch(`${origin}/api/employees/${empId}`, { headers: { Cookie: cookie } })).json() as any;
  assert.equal(empDefault.tasks.length, 51, "1 active + 50 newest finished by default");
  assert.equal(empDefault.totalFinishedTasks, 65);
  assert.equal(empDefault.hasMoreFinishedTasks, true);
  assert.equal(empDefault.tasks[0].id, "t-act-1");
  assert.equal(empDefault.tasks.at(-1).id, "t-fin-64");

  const empSmall = await (await fetch(`${origin}/api/employees/${empId}?finishedLimit=5`, { headers: { Cookie: cookie } })).json() as any;
  assert.equal(empSmall.tasks.length, 6);
  assert.equal(empSmall.totalFinishedTasks, 65);
  assert.equal(empSmall.hasMoreFinishedTasks, true);

  const empAll = await (await fetch(`${origin}/api/employees/${empId}?includeAllTasks=1`, { headers: { Cookie: cookie } })).json() as any;
  assert.equal(empAll.tasks.length, 66);
  assert.equal(empAll.totalFinishedTasks, 65);
  assert.equal(empAll.hasMoreFinishedTasks, false);

  // 5. GET /api/debug/sessions pagination (?limit= & ?offset= vs legacy array mode).
  for (let i = 0; i < 4; i++) {
    await instance.store.newSession({ ownerId: initJson.user.id, employeeId: empId, taskId: `t-fin-${i}`, title: `Debug ${i}` });
  }
  const dbgLegacy = await (await fetch(`${origin}/api/debug/sessions`, { headers: { Cookie: cookie } })).json() as any;
  assert(Array.isArray(dbgLegacy), "bare /api/debug/sessions stays backward-compatible array");
  const dbgPage1 = await (await fetch(`${origin}/api/debug/sessions?limit=2&offset=0`, { headers: { Cookie: cookie } })).json() as any;
  assert.equal(dbgPage1.sessions.length, 2);
  assert(dbgPage1.total >= 5);
  assert.equal(dbgPage1.hasMore, true);
  const dbgPage2 = await (await fetch(`${origin}/api/debug/sessions?limit=2&offset=2`, { headers: { Cookie: cookie } })).json() as any;
  assert.equal(dbgPage2.sessions.length, 2);
  assert.notEqual(dbgPage1.sessions[0].id, dbgPage2.sessions[0].id);

  // 6. /api/me/workspace/* decouples non-list operations from employee/task scanning & streams Range downloads.
  await writeFile(join(wsRoot, "clip.mp4"), makeFakeMp4(2048));
  let employeeAllCalls = 0, employeeTaskCalls = 0;
  const origEmpAll = instance.engine.employee.all.bind(instance.engine.employee);
  const origEmpTasks = instance.store.employeeTasks.bind(instance.store);
  instance.engine.employee.all = (() => { employeeAllCalls++; return origEmpAll(); }) as any;
  instance.store.employeeTasks = ((emp: string) => { employeeTaskCalls++; return origEmpTasks(emp); }) as any;

  assert.equal((await fetch(`${origin}/api/me/workspace/file`, {
    method: "POST",
    headers: { ...authHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({ path: "", name: "note.txt", content: "hello workspace" }),
  })).status, 200);
  assert.equal((await fetch(`${origin}/api/me/workspace/content?path=note.txt`, { headers: { Cookie: cookie } })).status, 200);
  assert.equal((await fetch(`${origin}/api/me/workspace/search?q=note`, { headers: { Cookie: cookie } })).status, 200);
  const wsRangeRes = await fetch(`${origin}/api/me/workspace/download?path=clip.mp4&inline=1`, {
    headers: { Cookie: cookie, Range: "bytes=4-15" },
  });
  assert.equal(wsRangeRes.status, 206);
  assert.equal(wsRangeRes.headers.get("accept-ranges"), "bytes");
  assert.equal(wsRangeRes.headers.get("content-range"), "bytes 4-15/2048");
  assert.equal(Buffer.from(await wsRangeRes.arrayBuffer()).toString("ascii").slice(0, 8), "ftypisom");
  assert.equal((await fetch(`${origin}/api/me/workspace/rename`, {
    method: "POST",
    headers: { ...authHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({ path: "note.txt", newName: "note2.txt" }),
  })).status, 200);
  assert.equal((await fetch(`${origin}/api/me/workspace/zip`, {
    method: "POST",
    headers: { ...authHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({ paths: ["note2.txt"] }),
  })).status, 200);
  assert.equal((await fetch(`${origin}/api/me/workspace/delete`, {
    method: "POST",
    headers: { ...authHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({ paths: ["note2.txt"] }),
  })).status, 200);
  assert.equal(employeeAllCalls, 0, "workspace file operations must not scan all employees");
  assert.equal(employeeTaskCalls, 0, "workspace file operations must not load employee tasks");

  // Workspace root listing loads employee profiles for shortcuts, but still skips scanning all tasks.
  assert.equal((await fetch(`${origin}/api/me/workspace/list`, { headers: { Cookie: cookie } })).status, 200);
  assert.equal(employeeTaskCalls, 0, "workspace root list must not load all employee tasks");
  instance.engine.employee.all = origEmpAll;
  instance.store.employeeTasks = origEmpTasks;

  // 7. Streaming POST /api/uploads + streaming Range 206 on /api/files/... and /api/blobs/:id.
  const mp4 = makeFakeMp4(4096);
  const upRes = await fetch(`${origin}/api/uploads`, {
    method: "POST",
    headers: {
      ...authHeaders,
      "X-File-Name": encodeURIComponent("demo-noext"),
      "Content-Type": "application/octet-stream",
    },
    body: new Uint8Array(mp4),
  });
  assert.equal(upRes.status, 200, await upRes.clone().text());
  const upJson = await upRes.json() as any;
  assert.equal(upJson.mime, "video/mp4", "streaming upload sniffs video header from first 4KB");
  assert.equal(upJson.size, mp4.length);

  const fileRangeRes = await fetch(`${origin}${upJson.url}?inline=1`, {
    headers: { Cookie: cookie, Range: "bytes=0-31" },
  });
  assert.equal(fileRangeRes.status, 206);
  assert.equal(fileRangeRes.headers.get("content-type"), "video/mp4");
  assert.equal(fileRangeRes.headers.get("content-range"), `bytes 0-31/${mp4.length}`);
  assert.deepEqual(Buffer.from(await fileRangeRes.arrayBuffer()), mp4.subarray(0, 32));

  const blobId = await instance.store.blob("video/mp4", mp4);
  await instance.store.grantBlobUser(blobId, initJson.user.id);
  const blobRangeRes = await fetch(`${origin}/api/blobs/${blobId}?inline=1`, {
    headers: { Cookie: cookie, Range: "bytes=16-47" },
  });
  assert.equal(blobRangeRes.status, 206);
  assert.equal(blobRangeRes.headers.get("content-range"), `bytes 16-47/${mp4.length}`);
  assert.deepEqual(Buffer.from(await blobRangeRes.arrayBuffer()), mp4.subarray(16, 48));

  // 8. GET /api/providers/presets returns private max-age=3600 + ETag and 304 on If-None-Match.
  const presetsRes = await fetch(`${origin}/api/providers/presets`, { headers: { Cookie: cookie } });
  assert.equal(presetsRes.status, 200);
  assert.equal(presetsRes.headers.get("cache-control"), "private, max-age=3600");
  const presetsEtag = presetsRes.headers.get("etag")!;
  assert.ok(presetsEtag);
  const presets304 = await fetch(`${origin}/api/providers/presets`, {
    headers: { Cookie: cookie, "If-None-Match": presetsEtag },
  });
  assert.equal(presets304.status, 304);

  // 9. GET /api/usage runs summary & tasks concurrently and returns valid data.
  await instance.store.recordTokenUsage({ userId: initJson.user.id, task: "t-act-1", employee: empId, input: 10, output: 5, total: 15 });
  const usageRes = await fetch(`${origin}/api/usage`, { headers: { Cookie: cookie } });
  assert.equal(usageRes.status, 200);
  const usageJson = await usageRes.json() as any;
  assert.equal(usageJson.total, 15);
  assert.equal(usageJson.taskPage.tasks[0]?.task, "t-act-1");

  // 10. Security-compliant /preview/pv-<id>/_t/<token>/** caching (#9): private, no-cache + weak ETag + 304 + immediate revocation.
  const preview = await materializePreview(instance.store, {
    employeeId: empId,
    taskId: "t-act-1",
    ownerId: initJson.user.id,
    collected: {
      title: "安全缓存预览",
      entry: "index.html",
      totalBytes: 40,
      files: [
        { relPath: "index.html", data: Buffer.from("<!doctype html><h1>Safe</h1>") },
        { relPath: "app.js", data: Buffer.from("console.log(1);") },
      ],
    },
  });
  const pvEntry = await fetch(`${origin}${preview.url}`, { headers: { Cookie: cookie }, redirect: "manual" });
  assert.equal(pvEntry.status, 302);
  const tokenUrl = pvEntry.headers.get("location")!;

  const pvAsset1 = await fetch(`${origin}${tokenUrl}app.js`);
  assert.equal(pvAsset1.status, 200);
  const pvCacheControl = pvAsset1.headers.get("cache-control") || "";
  assert.equal(pvCacheControl, "private, no-cache", "preview must strictly use private, no-cache (never unvalidated max-age)");
  assert.doesNotMatch(pvCacheControl, /max-age/i);
  const pvEtag = pvAsset1.headers.get("etag")!;
  assert.match(pvEtag, /^W\/".+"$/);
  assert.equal(await pvAsset1.text(), "console.log(1);");

  // Revalidation hit returns 304 without body.
  const pvAsset304 = await fetch(`${origin}${tokenUrl}app.js`, { headers: { "If-None-Match": pvEtag } });
  assert.equal(pvAsset304.status, 304);
  assert.equal(pvAsset304.headers.get("cache-control"), "private, no-cache");
  assert.equal(pvAsset304.headers.get("etag"), pvEtag);
  assert.equal((await pvAsset304.text()).length, 0);

  // Security check: logout immediately invalidates token even when client sends a matching If-None-Match!
  const logoutRes = await fetch(`${origin}/api/auth/logout`, { method: "POST", headers: authHeaders });
  assert.equal(logoutRes.status, 200);
  const pvAfterLogout = await fetch(`${origin}${tokenUrl}app.js`, { headers: { "If-None-Match": pvEtag } });
  assert.equal(pvAfterLogout.status, 401, "logged-out preview request must return 401, never 304");
});
