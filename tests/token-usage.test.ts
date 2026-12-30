import { test } from "node:test";
import assert from "node:assert/strict";
import { Db, type Conn, type Op } from "../server/core/db";
import { Store } from "../server/core/store";
import { isSystemUsageTask, systemUsageTaskLabel, usageSceneLabel } from "../shared/usage-tasks";

test("token usage is recorded per user and totalled over the whole range in SQL", async () => {
  const store = await Store.open(":memory:");
  try {
    await store.recordTokenUsage({ userId: "alice", at: 1000, model: "p/m", input: 10, output: 4, cacheRead: 2, cacheWrite: 1, session: "s1" });
    await store.recordTokenUsage({ userId: "bob", at: 2000, model: "p/n", input: 3, output: 1, session: "s2" });
    assert.deepEqual(await store.tokenUsageSummary({ userId: "alice" }), { n: 1, input: 10, output: 4, cacheRead: 2, cacheWrite: 1, total: 17, cacheHitInput: 13, cacheHitRead: 2, cost: { reportedUsd: null, estimatedUsd: null, unknown: 1, missingPrice: 1, missingUsage: 0 }, users: ["alice", "bob"] });
    const all = await store.tokenUsageSummary();
    assert.deepEqual([all.n, all.input, all.output, all.cacheRead, all.cacheWrite, all.total], [2, 13, 5, 2, 1, 21]);
    assert.deepEqual(all.users, ["alice", "bob"]);
    // A range totals every row inside it, not one page; its user list follows the same range.
    const recent = await store.tokenUsageSummary({ from: 1500 });
    assert.deepEqual([recent.n, recent.input, recent.output, recent.cacheRead, recent.cacheWrite, recent.total], [1, 3, 1, 0, 0, 4]);
    assert.deepEqual(recent.users, ["bob"]);
    assert.equal((await store.tokenUsageSummary({ to: 500 })).n, 0);
  } finally {
    await store.close();
  }
});

test("token usage per task is paged by task creation time, with missing tasks last", async () => {
  const store = await Store.open(":memory:");
  try {
    await store.putEmployeeTask("e1", "t1", false, 100, JSON.stringify({ id: "t1", createdAt: 100 }));
    await store.putEmployeeTask("e1", "t2", false, 200, JSON.stringify({ id: "t2", createdAt: 200 }));
    await store.putEmployeeTask("e1", "deleted", false, 300, JSON.stringify({ id: "deleted", createdAt: 300 }));
    await store.recordTokenUsage({ userId: "alice", at: 2000, task: "t1", employee: "e1", session: "s1", input: 10, output: 5, total: 15 });
    await store.recordTokenUsage({ userId: "alice", at: 5000, task: "t1", employee: "e1", session: "s1", input: 1, output: 1, cacheRead: 3, total: 5 });
    await store.recordTokenUsage({ userId: "alice", at: 1000, task: "t2", employee: "e1", session: "s2", input: 7, total: 7 });
    await store.recordTokenUsage({ userId: "alice", at: 8000, task: "deleted", employee: "e1", input: 100, total: 100 });
    await store.deleteEmployeeTask("deleted");
    await store.recordTokenUsage({ userId: "bob", at: 9000, session: "s3", input: 2, total: 2 });
    // The newer task comes first despite the older task having more tokens and later first and last requests.
    const first = await store.tokenUsageTasks({ userId: "alice", pageSize: 1 });
    assert.deepEqual(first.tasks, [{ user: "alice", task: "t2", employee: "e1", n: 1, input: 7, output: 0, cacheRead: 0, cacheWrite: 0, total: 7, cacheHitInput: 7, cacheHitRead: 0, cost: { reportedUsd: null, estimatedUsd: null, unknown: 1, missingPrice: 1, missingUsage: 0 }, first: 1000, last: 1000 }]);
    assert.deepEqual([first.total, first.page, first.pageSize], [3, 1, 1]);
    const rest = await store.tokenUsageTasks({ userId: "alice", page: 2, pageSize: 1 });
    assert.deepEqual(rest.tasks, [{ user: "alice", task: "t1", employee: "e1", n: 2, input: 11, output: 6, cacheRead: 3, cacheWrite: 0, total: 20, cacheHitInput: 14, cacheHitRead: 3, cost: { reportedUsd: null, estimatedUsd: null, unknown: 2, missingPrice: 2, missingUsage: 0 }, first: 2000, last: 5000 }]);
    assert.equal((await store.tokenUsageTasks({ userId: "alice", page: 3, pageSize: 1 })).tasks[0].task, "deleted");
    assert.equal((await store.tokenUsageTasks({ userId: "alice", page: 4, pageSize: 1 })).tasks.length, 0);
    // Missing task records and ordinary chats are retained after all known tasks, newest usage first.
    const all = await store.tokenUsageTasks({ pageSize: 20 });
    assert.equal(all.total, 4);
    assert.deepEqual(all.tasks.map((row) => row.task || "plain"), ["t2", "t1", "plain", "deleted"]);
    assert.deepEqual((await store.tokenUsageTasks({ userId: "alice", from: 4000 })).tasks.map((row) => row.task), ["t1", "deleted"]);
  } finally {
    await store.close();
  }
});

test("task usage pagination is stable when creation and usage times match", async () => {
  const store = await Store.open(":memory:");
  try {
    for (const task of ["t2", "t1"]) {
      await store.putEmployeeTask("e1", task, false, 100, JSON.stringify({ id: task, createdAt: 100 }));
      await store.recordTokenUsage({ userId: "alice", at: 1000, task, employee: "e1", total: 1 });
    }
    assert.equal((await store.tokenUsageTasks({ pageSize: 1 })).tasks[0].task, "t1");
    assert.equal((await store.tokenUsageTasks({ page: 2, pageSize: 1 })).tasks[0].task, "t2");
  } finally {
    await store.close();
  }
});

test("opening an existing SCHEMA 6 database still gains the token_usage table without a schema bump", async () => {
  const store = await Store.open(":memory:");
  try {
    const version = await store.one("SELECT value FROM settings WHERE name=?", "schema");
    assert.equal(String(version!.value), "6");
    const table = await store.one("SELECT name FROM sqlite_schema WHERE type='table' AND name='token_usage'");
    assert.equal(table!.name, "token_usage");
  } finally {
    await store.close();
  }
});

test("dailyTokenUsageTotals aggregates tokens, reported/estimated/totalCostNanos without double-counting, unknownCost and missingUsage in SQLite", async () => {
  const store = await Store.open(":memory:");
  try {
    const fromMs = 1_760_000_000_000;
    const toExclusiveMs = fromMs + 86_400_000;

    // Empty window
    assert.deepEqual(await store.dailyTokenUsageTotals(fromMs, toExclusiveMs), {
      total: 0,
      missingUsage: 0,
      reportedNanos: 0,
      estimatedNanos: 0,
      totalCostNanos: 0,
      unknownCost: 0,
    });

    // Out-of-window rows (before start and exactly at exclusive end)
    await store.recordTokenUsage({ userId: "alice", at: fromMs - 1, total: 999, reportedNanos: 999_000_000 });
    await store.recordTokenUsage({ userId: "alice", at: toExclusiveMs, total: 888, estimatedNanos: 888_000_000 });

    // Row 1: reportedNanos only
    await store.recordTokenUsage({ userId: "alice", at: fromMs, input: 100, output: 50, total: 150, reportedNanos: 500_000_000, usageComplete: true });
    // Row 2: estimatedNanos only
    await store.recordTokenUsage({ userId: "bob", at: fromMs + 1000, input: 60, output: 40, total: 100, estimatedNanos: 250_000_000, usageComplete: true });
    // Row 3: BOTH reportedNanos & estimatedNanos -> totalCostNanos uses COALESCE(reported, estimated, 0) = 300M (zero double-counting!)
    await store.recordTokenUsage({ userId: "alice", at: fromMs + 2000, input: 20, output: 30, total: 50, reportedNanos: 300_000_000, estimatedNanos: 200_000_000, usageComplete: true });
    // Row 4: free model with reportedNanos = 0 -> NOT unknownCost
    await store.recordTokenUsage({ userId: "alice", at: fromMs + 3000, input: 10, output: 10, total: 20, reportedNanos: 0, usageComplete: true });
    // Row 5: neither reported nor estimated, and usageComplete = false -> unknownCost + missingUsage
    await store.recordTokenUsage({ userId: "bob", at: fromMs + 4000, input: 5, total: 5, usageComplete: false });
    // Row 6: neither reported nor estimated, usageComplete = true -> unknownCost only
    await store.recordTokenUsage({ userId: "alice", at: fromMs + 5000, input: 15, output: 10, total: 25, usageComplete: true });

    const totals = await store.dailyTokenUsageTotals(fromMs, toExclusiveMs);
    assert.deepEqual(totals, {
      total: 350,
      missingUsage: 1,
      reportedNanos: 800_000_000,
      estimatedNanos: 450_000_000,
      totalCostNanos: 1_050_000_000,
      unknownCost: 2,
    });
  } finally {
    await store.close();
  }
});

test("dailyTokenUsageTotals generates MySQL-safe DECIMAL(30,0) / JSON_UNQUOTE(JSON_EXTRACT) SQL and parses stringified BigInt numbers", async () => {
  const captured: Array<{ op: Op; sql: string; params: unknown[] }> = [];

  class MockMysqlDb extends Db {
    readonly dialect = "mysql" as const;
    protected async direct(op: Op, sql: string, params: unknown[]) {
      captured.push({ op, sql, params });
      if (/FROM\s+information_schema\.tables/i.test(sql)) {
        return [{ table_name: "token_usage" }];
      }
      if (/FROM\s+information_schema\.columns/i.test(sql)) {
        return [
          { name: "id" },
          { name: "user" },
          { name: "at" },
          { name: "data" },
          { name: "task" },
          { name: "employee" },
          { name: "provider_scope" },
          { name: "scene" },
          { name: "provider" },
        ];
      }
      if (/FROM\s+token_usage\s+WHERE\s+at>=\?\s+AND\s+at<\?/i.test(sql)) {
        // Simulate mysql2 with supportBigNumbers: true returning stringified numbers/decimals
        return [
          {
            total: "123456",
            missingUsage: "2",
            reportedNanos: "500000000",
            estimatedNanos: "250000000",
            totalCostNanos: "750000000",
            unknownCost: "3",
          },
        ];
      }
      return [];
    }
    protected async acquire(): Promise<Conn> {
      return { query: (op, sql, params) => this.direct(op, sql, params) };
    }
    async close() {}
  }

  const db = new MockMysqlDb();
  const store = new (Store as any)(db, process.cwd(), false) as Store;
  const fromMs = 1_760_000_000_000;
  const toExclusiveMs = fromMs + 86_400_000;

  const totals = await store.dailyTokenUsageTotals(fromMs, toExclusiveMs);
  assert.deepEqual(totals, {
    total: 123456,
    missingUsage: 2,
    reportedNanos: 500_000_000,
    estimatedNanos: 250_000_000,
    totalCostNanos: 750_000_000,
    unknownCost: 3,
  });

  const queryEntry = captured.find((c) => /FROM\s+token_usage\s+WHERE\s+at>=\?\s+AND\s+at<\?/i.test(c.sql));
  assert.ok(queryEntry, "expected dailyTokenUsageTotals SELECT query");
  assert.deepEqual(queryEntry.params, [fromMs, toExclusiveMs]);
  assert.match(queryEntry.sql, /JSON_UNQUOTE\(JSON_EXTRACT\(data,'\$\.total'\)\)/);
  assert.match(queryEntry.sql, /JSON_UNQUOTE\(JSON_EXTRACT\(data,'\$\.usageComplete'\)\)\s*=\s*'false'/);
  assert.match(queryEntry.sql, /CAST\(JSON_UNQUOTE\(JSON_EXTRACT\(data,'\$\.reportedNanos'\)\) AS DECIMAL\(30,0\)\)/);
  assert.match(queryEntry.sql, /CAST\(JSON_UNQUOTE\(JSON_EXTRACT\(data,'\$\.estimatedNanos'\)\) AS DECIMAL\(30,0\)\)/);
  assert.match(
    queryEntry.sql,
    /COALESCE\(CAST\(JSON_UNQUOTE\(JSON_EXTRACT\(data,'\$\.reportedNanos'\)\) AS DECIMAL\(30,0\)\),CAST\(JSON_UNQUOTE\(JSON_EXTRACT\(data,'\$\.estimatedNanos'\)\) AS DECIMAL\(30,0\)\),0\)/,
  );
  assert.doesNotMatch(queryEntry.sql, /\bjson_extract\(/, "MySQL query must not contain SQLite json_extract");
  assert.doesNotMatch(queryEntry.sql, /\bAS\s+INTEGER\b/i, "MySQL query must use DECIMAL(30,0), not INTEGER");
});

test("Store listUngroupedEmployeeTasks & backfillEmployeeTaskGroup work atomically on SQLite and emit pure ANSI SQL on MySQL", async () => {
  const store = await Store.open(":memory:");
  try {
    const now = 1_760_000_000_000;
    const since = now - 10_000;

    // 1. Old inactive ungrouped task (outside window -> excluded)
    await store.putEmployeeTask("emp-1", "t-old-done", false, since - 5000, JSON.stringify({ id: "t-old-done", createdAt: since - 5000 }));
    // 2. Old ACTIVE ungrouped task (outside window, active=1 -> INCLUDED and ordered first!)
    await store.putEmployeeTask("emp-1", "t-old-active", true, since - 3000, JSON.stringify({ id: "t-old-active", createdAt: since - 3000 }));
    // 3. Recent ACTIVE ungrouped task (matches BOTH queries -> deduped once!)
    await store.putEmployeeTask("emp-1", "t-recent-active", true, now - 2000, JSON.stringify({ id: "t-recent-active", createdAt: now - 2000 }));
    // 4. Two recent inactive tasks with identical created timestamp -> preserve seq ASC
    await store.putEmployeeTask("emp-1", "t-same-a", false, now - 1000, JSON.stringify({ id: "t-same-a", createdAt: now - 1000 }));
    await store.putEmployeeTask("emp-1", "t-same-b", false, now - 1000, JSON.stringify({ id: "t-same-b", createdAt: now - 1000 }));
    // 5. Already grouped task -> excluded
    await store.putEmployeeTask("emp-1", "t-grouped", true, now - 500, JSON.stringify({ id: "t-grouped", createdAt: now - 500, group: { groupId: "g-1" } }));
    // 6. Other employee's ungrouped task -> excluded
    await store.putEmployeeTask("emp-2", "t-other-emp", true, now - 500, JSON.stringify({ id: "t-other-emp", createdAt: now - 500 }));

    const list = await store.listUngroupedEmployeeTasks("emp-1", since, 500);
    assert.deepEqual(
      list.map((r) => ({ id: r.id, employee: r.employee, created: r.created, active: r.active })),
      [
        { id: "t-old-active", employee: "emp-1", created: since - 3000, active: 1 },
        { id: "t-recent-active", employee: "emp-1", created: now - 2000, active: 1 },
        { id: "t-same-a", employee: "emp-1", created: now - 1000, active: 0 },
        { id: "t-same-b", employee: "emp-1", created: now - 1000, active: 0 },
      ],
    );

    // Atomic backfill succeeds once, then idempotently returns false
    const updated1 = await store.backfillEmployeeTaskGroup("t-recent-active", "emp-1", (task) => ({
      groupId: "g-1",
      data: JSON.stringify({ ...task, group: { groupId: "g-1", name: "测试群" } }),
    }));
    assert.equal(updated1, true);

    const updated2 = await store.backfillEmployeeTaskGroup("t-recent-active", "emp-1", (task) => ({
      groupId: "g-2",
      data: JSON.stringify({ ...task, group: { groupId: "g-2" } }),
    }));
    assert.equal(updated2, false, "already grouped row must not be overwritten");

    // Wrong employee or null mutate returns false
    assert.equal(
      await store.backfillEmployeeTaskGroup("t-same-a", "emp-2", (task) => ({ groupId: "g-1", data: JSON.stringify(task) })),
      false,
    );
    assert.equal(await store.backfillEmployeeTaskGroup("t-same-a", "emp-1", () => null), false);

    // Backfilled task now appears in employeeGroupTasks and disappears from listUngroupedEmployeeTasks
    const groupTasks = await store.employeeGroupTasks("g-1", "emp-1");
    assert.ok(groupTasks.some((r) => r.id === "t-recent-active"));
    const afterList = await store.listUngroupedEmployeeTasks("emp-1", since, 500);
    assert.equal(afterList.some((r) => r.id === "t-recent-active"), false);
  } finally {
    await store.close();
  }

  // MySQL mock verification for listUngroupedEmployeeTasks & backfillEmployeeTaskGroup
  const mysqlSql: string[] = [];
  class MockAnsiMysqlDb extends Db {
    readonly dialect = "mysql" as const;
    protected async direct(op: Op, sql: string, _params: unknown[]) {
      mysqlSql.push(sql);
      if (op === "all" && /FROM\s+employee_tasks\s+WHERE\s+group_id\s+IS\s+NULL/i.test(sql)) {
        return [
          {
            seq: "12",
            id: "t-my-1",
            employee: "emp-1",
            created: "1760000001000",
            active: "1",
            data: JSON.stringify({ id: "t-my-1" }),
          },
        ];
      }
      if (op === "all" && /SELECT\s+data,\s*group_id\s+FROM\s+employee_tasks/i.test(sql)) {
        return [{ data: JSON.stringify({ id: "t-my-1" }), group_id: null }];
      }
      if (op === "run" && /^UPDATE\s+employee_tasks\s+SET\s+data=\?,\s*group_id=\?/i.test(sql)) {
        return { changes: 1, lastId: 0 };
      }
      return [];
    }
    protected async acquire(): Promise<Conn> {
      return { query: (op, sql, params) => this.direct(op, sql, params) };
    }
    async close() {}
  }

  const mysqlStore = new (Store as any)(new MockAnsiMysqlDb(), process.cwd(), false) as Store;
  const mysqlList = await mysqlStore.listUngroupedEmployeeTasks("emp-1", 1_760_000_000_000, 100);
  assert.deepEqual(mysqlList, [
    {
      id: "t-my-1",
      employee: "emp-1",
      created: 1_760_000_001_000,
      active: 1,
      data: JSON.stringify({ id: "t-my-1" }),
    },
  ]);
  const mysqlUpdated = await mysqlStore.backfillEmployeeTaskGroup("t-my-1", "emp-1", (task) => ({
    groupId: "g-my",
    data: JSON.stringify({ ...task, group: { groupId: "g-my" } }),
  }));
  assert.equal(mysqlUpdated, true);
  assert.ok(mysqlSql.some((s) => /^UPDATE\s+employee_tasks\s+SET\s+data=\?,\s*group_id=\?\s+WHERE\s+id=\?\s+AND\s+employee=\?\s+AND\s+group_id\s+IS\s+NULL$/i.test(s)));
  for (const s of mysqlSql) {
    assert.doesNotMatch(s, /\b(?:json_extract|PRAGMA|GLOB|INSERT\s+OR|ON\s+CONFLICT)\b/i, `Non-ANSI SQL: ${s}`);
  }
});

test("tokenUsageTasks merges recurring schedule runs (live, legacy, and pruned) under their template ID with exact totals and pagination", async () => {
  const store = await Store.open(":memory:");
  try {
    // Recurring schedule template created earlier (t=100), plus one-shot schedule (t=150) and normal task (t=250)
    await store.putEmployeeTask(
      "e1",
      "tpl-1",
      true,
      100,
      JSON.stringify({ id: "tpl-1", title: "每小时服务巡检", text: "巡检详情", createdAt: 100, schedule: { repeat: { kind: "interval", minutes: 60 }, dueAt: 9999 } }),
      { hasSchedule: true, scheduleTemplateId: null },
    );
    await store.putEmployeeTask(
      "e1",
      "run-1",
      false,
      200,
      JSON.stringify({ id: "run-1", text: "巡检详情", createdAt: 200, scheduleTemplateId: "tpl-1", runSeq: 1 }),
      { hasSchedule: false, scheduleTemplateId: "tpl-1", scheduleRunSeq: 1 },
    );
    await store.putEmployeeTask(
      "e1",
      "run-2",
      false,
      400,
      JSON.stringify({ id: "run-2", text: "巡检详情", createdAt: 400, scheduleTemplateId: "tpl-1", runSeq: 2 }),
      { hasSchedule: false, scheduleTemplateId: "tpl-1", scheduleRunSeq: 2 },
    );
    await store.putEmployeeTask(
      "e1",
      "oneshot-1",
      false,
      150,
      JSON.stringify({ id: "oneshot-1", text: "明天发送周报", createdAt: 150, schedule: { dueAt: 500 } }),
      { hasSchedule: true, scheduleTemplateId: null },
    );
    await store.putEmployeeTask(
      "e1",
      "normal-1",
      false,
      250,
      JSON.stringify({ id: "normal-1", text: "普通任务", createdAt: 250 }),
    );

    // Usage on: legacy template-direct run, run-1 (user scope), run-2 (system scope), AND a pruned run-0 (not in employee_tasks, carries scheduleTemplateId in data)
    await store.recordTokenUsage({ userId: "alice", employee: "e1", task: "tpl-1", at: 1000, input: 10, output: 5, total: 15, estimatedNanos: 100_000, providerScope: "user", usageComplete: true });
    await store.recordTokenUsage({ userId: "alice", employee: "e1", task: "run-0-pruned", scheduleTemplateId: "tpl-1", at: 1500, input: 20, output: 10, total: 30, estimatedNanos: 200_000, providerScope: "user", usageComplete: true });
    await store.recordTokenUsage({ userId: "alice", employee: "e1", task: "run-1", at: 2000, input: 30, output: 15, total: 45, reportedNanos: 300_000, providerScope: "user", usageComplete: true });
    await store.recordTokenUsage({ userId: "alice", employee: "e1", task: "run-2", at: 4000, input: 40, output: 20, total: 60, estimatedNanos: 400_000, providerScope: "system", usageComplete: true });
    await store.recordTokenUsage({ userId: "alice", employee: "e1", task: "normal-1", at: 2500, input: 5, output: 5, total: 10, estimatedNanos: 50_000, providerScope: "user", usageComplete: true });
    await store.recordTokenUsage({ userId: "alice", employee: "e1", task: "oneshot-1", at: 1600, input: 8, output: 2, total: 10, estimatedNanos: 60_000, providerScope: "user", usageComplete: true });

    // Page size 2 verifies countSql matches merged groups (3 total: tpl-1, normal-1, oneshot-1)
    const p1 = await store.tokenUsageTasks({ userId: "alice", page: 1, pageSize: 2, includeProviderScopes: true });
    assert.equal(p1.total, 3, "all 4 recurring schedule records must collapse into 1 merged template entry");
    assert.deepEqual(p1.tasks.map((r) => r.task), ["tpl-1", "normal-1"], "merged schedule sorts by its latest run creation time (400 > 250)");
    const tplRow = p1.tasks[0] as any;
    assert.equal(tplRow.n, 4);
    assert.equal(tplRow.input, 100);
    assert.equal(tplRow.output, 50);
    assert.equal(tplRow.total, 150);
    assert.equal(tplRow.first, 1000);
    assert.equal(tplRow.last, 4000);
    assert.equal(tplRow.isSchedule, true);
    assert.equal(tplRow.scheduleRuns, 3, "counts 3 distinct child runs (run-0-pruned, run-1, run-2) without double-counting legacy template row");
    assert.equal(tplRow.hasSystemScope, true, "system scope from any merged run must propagate for non-admin cost masking");
    assert.equal(tplRow.hasUserScope, true);
    assert.deepEqual(tplRow.cost, {
      reportedUsd: 300_000 / 1e9,
      estimatedUsd: 700_000 / 1e9,
      unknown: 0,
      missingPrice: 0,
      missingUsage: 0,
    });

    // Normal task carries no schedule flags
    const normalRow = p1.tasks[1] as any;
    assert.equal("isSchedule" in normalRow, false);
    assert.equal("scheduleRuns" in normalRow, false);

    // Page 2 holds the one-shot scheduled task with isSchedule: true and no scheduleRuns
    const p2 = await store.tokenUsageTasks({ userId: "alice", page: 2, pageSize: 2 });
    assert.equal(p2.total, 3);
    assert.equal(p2.tasks.length, 1);
    assert.equal(p2.tasks[0].task, "oneshot-1");
    assert.equal((p2.tasks[0] as any).isSchedule, true);
    assert.equal("scheduleRuns" in (p2.tasks[0] as any), false);
  } finally {
    await store.close();
  }
});

test("tokenUsageTasks emits MySQL-safe JSON_UNQUOTE / DECIMAL SQL and shared/usage-tasks labels all synthetic jobs", async () => {
  assert.equal(isSystemUsageTask("__memory_audit__"), true);
  assert.equal(isSystemUsageTask("__town_drama__"), true);
  assert.equal(isSystemUsageTask("__narrator__"), true);
  assert.equal(isSystemUsageTask("__trigger_script__"), true);
  assert.equal(isSystemUsageTask("__thoughts__"), true);
  assert.equal(isSystemUsageTask("__future_job__"), true);
  assert.equal(isSystemUsageTask("real-task-id"), false);
  assert.equal(systemUsageTaskLabel("__memory_audit__"), "长期记忆审计");
  assert.equal(systemUsageTaskLabel("__town_drama__"), "工作室剧场（NPC 台词）");
  assert.equal(systemUsageTaskLabel("__narrator__"), "群聊旁白路由");
  assert.equal(systemUsageTaskLabel("__trigger_script__"), "触发器脚本生成");
  assert.equal(systemUsageTaskLabel("__thoughts__"), "思绪（历史）");
  assert.equal(systemUsageTaskLabel("__future_job__"), "系统后台作业");
  assert.equal(systemUsageTaskLabel("real-task-id"), "");

  const captured: string[] = [];
  class MockMysqlUsageDb extends Db {
    readonly dialect = "mysql" as const;
    protected async direct(_op: Op, sql: string) {
      captured.push(sql);
      if (/FROM\s+information_schema\.tables/i.test(sql)) return [{ table_name: "token_usage" }];
      if (/FROM\s+information_schema\.columns/i.test(sql)) {
        return ["id", "user", "at", "data", "task", "employee", "provider_scope", "scene", "provider"].map((name) => ({ name }));
      }
      if (/SELECT COUNT\(\*\) n/i.test(sql)) return [{ n: "1" }];
      if (/FROM \(SELECT user,task,employee/i.test(sql)) {
        return [{
          user: "alice", task: "tpl-1", employee: "e1",
          firstAt: "1000", lastAt: "2000", n: "2", input: "10", output: "5", cacheRead: "0", cacheWrite: "0", total: "15",
          reportedNanos: null, estimatedNanos: "100000", unknownCost: "0", missingUsage: "0",
          scheduleRuns: "2", isSchedule: "1",
        }];
      }
      return [];
    }
    protected async acquire(): Promise<Conn> { return { query: (op, sql) => this.direct(op, sql) }; }
    async close() {}
  }

  const mysqlStore = new (Store as any)(new MockMysqlUsageDb(), process.cwd(), false) as Store;
  const page = await mysqlStore.tokenUsageTasks({ userId: "alice", page: 1, pageSize: 1 });
  assert.equal(page.total, 1);
  assert.equal(page.tasks[0].task, "tpl-1");
  assert.equal((page.tasks[0] as any).isSchedule, true);
  assert.equal((page.tasks[0] as any).scheduleRuns, 2);
  const taskQueries = captured.filter((s) => /FROM token_usage[\s\S]*GROUP BY user,task,employee/i.test(s));
  assert.equal(taskQueries.length, 2, "expected both pageSql and countSql on full page");
  for (const sql of taskQueries) {
    assert.match(sql, /JSON_UNQUOTE\(JSON_EXTRACT\(data,'\$\.scheduleTemplateId'\)\)/);
    assert.doesNotMatch(sql, /\bjson_extract\(/);
    assert.doesNotMatch(sql, /\bAS\s+INTEGER\b/i);
  }
  const pageSql = taskQueries.find((s) => !/^SELECT COUNT\(\*\)/.test(s));
  assert(pageSql);
  assert.match(pageSql, /missingPrice/);
});

test("tokenUsageSummary and tokenUsageTasks separate missingPrice from missingUsage accurately", async () => {
  const store = await Store.open(":memory:");
  try {
    // 1. Complete row with price -> neither missingPrice nor missingUsage
    await store.recordTokenUsage({ userId: "alice", task: "t1", at: 1000, input: 100, output: 50, total: 150, estimatedNanos: 500_000, usageComplete: true });
    // 2. Complete row missing price -> unknown=1, missingPrice=1, missingUsage=0
    await store.recordTokenUsage({ userId: "alice", task: "t1", at: 2000, input: 200, output: 100, total: 300, usageComplete: true });
    // 3. Failed/429 row with usageComplete=false -> unknown=1, missingPrice=0, missingUsage=1
    await store.recordTokenUsage({ userId: "alice", task: "t1", at: 3000, input: 0, output: 0, total: 0, usageComplete: false });
    // 4. Legacy row without usageComplete and without price -> unknown=1, missingPrice=1, missingUsage=0
    await store.recordTokenUsage({ userId: "alice", task: "t1", at: 4000, input: 10, output: 5, total: 15 });

    const summary = await store.tokenUsageSummary({ userId: "alice" });
    assert.deepEqual(summary.cost, {
      reportedUsd: null,
      estimatedUsd: 500_000 / 1e9,
      unknown: 3,
      missingPrice: 2,
      missingUsage: 1,
    });
    const tasks = await store.tokenUsageTasks({ userId: "alice" });
    assert.deepEqual(tasks.tasks[0].cost, summary.cost);
  } finally {
    await store.close();
  }
});

test("tokenUsageBreakdown, tokenUsageTrend, tokenUsageFacets and cross-filters aggregate by employee, user, group, model, and scene", async () => {
  assert.equal(usageSceneLabel("coding"), "代码与工程");
  assert.equal(usageSceneLabel("memory-audit"), "长期记忆审计");
  assert.equal(usageSceneLabel(""), "未分类");

  const store = await Store.open(":memory:");
  try {
    // Prepare historical group task (no groupId inside token_usage.data) and historical group chat session.
    await store.putEmployeeTask("bot-a", "t-group-1", false, 1000, JSON.stringify({ id: "t-group-1", group: { groupId: "grp-1", name: "产品群" } }), { groupId: "grp-1" });
    const grpChatSession = await store.newSession({ title: "群聊", ownerId: "alice", employeeId: "bot-a", groupId: "grp-1" });

    // Beijing time 2026-12-14 10:15 (UTC 02:15) and 2026-12-14 11:30 (UTC 03:30) and 2026-12-15 09:00 (UTC 01:00)
    const tDay1H10 = Date.UTC(2026, 11, 14, 2, 15, 0);
    const tDay1H11 = Date.UTC(2026, 11, 14, 3, 30, 0);
    const tDay2H09 = Date.UTC(2026, 11, 15, 1, 0, 0);

    // 1. Historical group task via employee_tasks.group_id
    await store.recordTokenUsage({
      userId: "alice", employee: "bot-a", task: "t-group-1", at: tDay1H10,
      model: "provider-6/claude-sonnet-5-5", modelId: "claude-sonnet-5-5", provider: "provider-6", providerScope: "system", scene: "coding",
      input: 100, output: 50, cacheRead: 400, cacheWrite: 0, total: 550, estimatedNanos: 5_000_000, usageComplete: true,
    });
    // 2. Historical group chat via sessions.data.$.groupId
    await store.recordTokenUsage({
      userId: "alice", employee: "bot-a", session: grpChatSession.id, at: tDay1H11,
      model: "provider-6/deepseek-ai/DeepSeek-V4.1-Flash", modelId: "deepseek-ai/DeepSeek-V4.1-Flash", provider: "provider-6", providerScope: "system", scene: "lightweight",
      input: 200, output: 100, cacheRead: 0, cacheWrite: 0, total: 300, estimatedNanos: 1_000_000, usageComplete: true,
    });
    // 3. Direct data.groupId (e.g. narrator / town-drama / new group task)
    await store.recordTokenUsage({
      userId: "bob", employee: "bot-b", task: "__town_drama__", groupId: "grp-2", at: tDay2H09,
      model: "user:my-p/my-model", modelId: "my-model", provider: "my-p", providerScope: "user", scene: "town-drama",
      input: 50, output: 50, cacheRead: 950, cacheWrite: 0, total: 1050, reportedNanos: 2_000_000, usageComplete: true,
    });
    // 4. Non-group private task (no price)
    await store.recordTokenUsage({
      userId: "bob", employee: "bot-b", task: "t-private", at: tDay2H09 + 60_000,
      model: "provider-6/hy4-flash", modelId: "hy4-flash", provider: "provider-6", providerScope: "system", scene: "lightweight",
      input: 100, output: 20, cacheRead: 0, cacheWrite: 0, total: 120, usageComplete: true,
    });

    // By employee (bot)
    const byBot = await store.tokenUsageBreakdown("employee", { sort: "total" });
    assert.equal(byBot.total, 2);
    assert.deepEqual(byBot.rows.map((r) => [r.key, r.total, r.n]), [["bot-b", 1170, 2], ["bot-a", 850, 2]]);

    // By user
    const byUser = await store.tokenUsageBreakdown("user", { sort: "cost" });
    assert.deepEqual(byUser.rows.map((r) => [r.key, r.cost.estimatedUsd, r.cost.reportedUsd]), [
      ["alice", 0.006, null],
      ["bob", null, 0.002],
    ]);

    // By group (merges historical employee_tasks.group_id + sessions.data.groupId + direct data.groupId + non-group)
    const byGroup = await store.tokenUsageBreakdown("group", { sort: "total" });
    assert.deepEqual(byGroup.rows.map((r) => [r.key, r.total, r.n]), [
      ["grp-2", 1050, 1],
      ["grp-1", 850, 2],
      ["", 120, 1],
    ]);

    // By model (sorted by cacheRate: my-model 95% > claude 80% > others 0%)
    const byModel = await store.tokenUsageBreakdown("model", { sort: "cacheRate" });
    assert.equal(byModel.rows[0].key, "my-model");
    assert.equal(byModel.rows[0].providerScope, "user");
    assert.equal(byModel.rows[1].key, "claude-sonnet-5-5");

    // By scene
    const byScene = await store.tokenUsageBreakdown("scene", { sort: "n" });
    assert.equal(byScene.rows[0].key, "lightweight");
    assert.equal(byScene.rows[0].n, 2);

    // Cross-filtering: filter summary & breakdown by groupId=grp-1
    const grp1Summary = await store.tokenUsageSummary({ groupId: "grp-1" });
    assert.equal(grp1Summary.n, 2);
    assert.equal(grp1Summary.total, 850);
    const nonGroupSummary = await store.tokenUsageSummary({ groupId: "__none__" });
    assert.equal(nonGroupSummary.n, 1);
    assert.equal(nonGroupSummary.total, 120);

    // Trend: daily & hourly (Beijing UTC+8)
    const daily = await store.tokenUsageTrend({ granularity: "day" });
    assert.equal(daily.length, 2);
    assert.equal(daily[0].total, 850);
    assert.equal(daily[1].total, 1170);
    const hourly = await store.tokenUsageTrend({ granularity: "hour", from: Date.UTC(2026, 11, 13, 16, 0, 0), to: Date.UTC(2026, 11, 14, 15, 59, 59) });
    assert.equal(hourly.length, 2);
    assert.equal(hourly[0].total, 550);
    assert.equal(hourly[1].total, 300);

    // Facets
    const facets = await store.tokenUsageFacets();
    assert.deepEqual(facets.employees, ["bot-a", "bot-b"]);
    assert.deepEqual(facets.groups, ["", "grp-1", "grp-2"]);
    assert.equal(facets.models.length, 4);
    assert.deepEqual(facets.scenes, ["coding", "lightweight", "town-drama"]);
  } finally {
    await store.close();
  }
});

test("tokenUsageBreakdown and tokenUsageTrend emit MySQL-safe JSON_UNQUOTE / DECIMAL / DIV SQL", async () => {
  const captured: string[] = [];
  class MockMysqlReportDb extends Db {
    readonly dialect = "mysql" as const;
    protected async direct(_op: Op, sql: string) {
      captured.push(sql);
      if (/FROM\s+information_schema\.tables/i.test(sql)) return [{ table_name: "token_usage" }];
      if (/FROM\s+information_schema\.columns/i.test(sql)) {
        return ["id", "user", "at", "data", "task", "employee", "provider_scope", "scene", "provider"].map((name) => ({ name }));
      }
      return [];
    }
    protected async acquire(): Promise<Conn> { return { query: (op, sql) => this.direct(op, sql) }; }
    async close() {}
  }

  const mysqlStore = new (Store as any)(new MockMysqlReportDb(), process.cwd(), false) as Store;
  await mysqlStore.tokenUsageBreakdown("group", { sort: "cost" });
  await mysqlStore.tokenUsageBreakdown("model", { sort: "cacheRate" });
  await mysqlStore.tokenUsageTrend({ granularity: "day" });

  const queries = captured.filter((s) => /FROM token_usage[\s\S]*GROUP BY/i.test(s));
  assert.equal(queries.length, 3);
  for (const sql of queries) {
    assert.doesNotMatch(sql, /\bjson_extract\(/);
    assert.doesNotMatch(sql, /\bAS\s+INTEGER\b/i);
    assert.match(sql, /JSON_UNQUOTE\(JSON_EXTRACT\(/);
  }
  assert.match(queries[0], /LEFT JOIN employee_tasks _gt/);
  assert.match(queries[0], /LEFT JOIN sessions _gs/);
  assert.match(queries[2], /\bDIV\b/);
});
