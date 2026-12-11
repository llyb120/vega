import { test } from "node:test";
import assert from "node:assert/strict";
import { Db, Sqlite, type Conn, type Op } from "../server/core/db";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import type { Group } from "../server/core/groups";
import type { Task, TaskGroup } from "../server/core/employee";
import {
  DEFAULT_ORPHAN_GROUP_REPAIR_WINDOW_MS,
  repairOrphanedGroupTasks,
} from "../server/core/group-task-repair";

const NOW = 1_760_000_000_000;
const DAY_MS = 24 * 60 * 60 * 1000;

function makeTask(overrides: Partial<Task> & { id: string }): Task {
  return {
    text: "测试任务",
    status: "queued",
    createdAt: NOW - 60_000,
    profile: "lightweight",
    cwd: process.cwd(),
    owner: { token: "", name: "owner" },
    ...overrides,
  };
}

async function insertTaskRow(
  store: Store,
  employeeId: string,
  task: Task,
  opts?: { active?: boolean; created?: number; forceNullGroupId?: boolean },
) {
  const active = opts?.active ?? !["done", "failed", "cancelled", "stopped", "sealed"].includes(task.status);
  const created = opts?.created ?? task.createdAt;
  await store.putEmployeeTask(employeeId, task.id, active, created, JSON.stringify(task));
  if (opts?.forceNullGroupId) {
    await store.run("UPDATE employee_tasks SET group_id=NULL WHERE id=?", task.id);
  }
}

async function readTaskRow(store: Store, taskId: string): Promise<{ group_id: string | null; task: Task } | undefined> {
  const row = (await store.one("SELECT group_id, data FROM employee_tasks WHERE id=?", taskId)) as
    | { group_id: string | null; data: string }
    | undefined;
  if (!row) return undefined;
  return { group_id: row.group_id, task: JSON.parse(row.data) as Task };
}

async function seedGroupEnv(store: Store) {
  const owner = { id: "u-owner", role: "operator" };
  const guest = { id: "u-guest", role: "operator" };
  for (const u of [owner, guest]) {
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", u.id, "name-" + u.id, "unused", u.role, 0, NOW - 10 * DAY_MS, 0);
  }

  const empId = "emp-1";
  const otherEmpId = "emp-2";
  const groupSession = await store.newSession({ title: "群聊会话", groupId: "g-1", ownerId: owner.id });
  const memberSession = await store.newSession({
    title: "成员群会话",
    employeeId: empId,
    groupId: "g-1",
    ownerId: owner.id,
  });
  const dmSession = await store.newSession({
    title: "私聊会话",
    employeeId: empId,
    ownerId: owner.id,
  });

  const group: Group = {
    id: "g-1",
    name: "Tapd研发协作群",
    bulletin: "",
    creatorId: owner.id,
    users: [owner.id, guest.id],
    employees: [{ id: empId, ownerId: owner.id }],
    session: groupSession.id,
    memberSessions: { [empId]: memberSession.id },
    createdAt: NOW - 30 * DAY_MS,
  };
  await store.save("group", group.id, group);

  const memberUserMsg = await store.append(memberSession.id, {
    role: "user",
    text: "请批量排查这 11 个缺陷",
    hop: 1,
    actorId: guest.id,
    group: {
      groupId: group.id,
      name: "旧群名称",
      seq: 101,
      from: { kind: "user", id: guest.id, name: "小李" },
      byOwner: false,
    },
    at: NOW - 10 * 60_000,
  });

  const dmUserMsg = await store.append(dmSession.id, {
    role: "user",
    text: "私聊操作",
    actorId: owner.id,
    at: NOW - 5 * 60_000,
  });

  const parentGroup: TaskGroup = {
    groupId: group.id,
    name: "旧群名称",
    hop: 1,
    requester: { kind: "user", id: guest.id, name: "小李" },
    byOwner: false,
    sourceSeqs: [101],
  };

  return {
    owner,
    guest,
    empId,
    otherEmpId,
    group,
    groupSession,
    memberSession,
    dmSession,
    memberUserMsg,
    dmUserMsg,
    parentGroup,
  };
}

/**
 * MySQL-dialect Db wrapper backed by in-memory SQLite:
 * - Advertises `dialect = "mysql"` so Store executes MySQL dialect paths (including `START TRANSACTION`).
 * - Captures every SQL statement verbatim so tests can assert zero SQLite-only syntax.
 * - Converts numeric columns to strings (matching mysql2 `supportBigNumbers: true`).
 */
class MysqlMockDb extends Db {
  readonly dialect = "mysql" as const;
  readonly executedSql: string[] = [];
  constructor(private readonly backing: Sqlite) {
    super();
  }
  private stringifyNumbers(rows: any[]): any[] {
    return rows.map((row) => {
      if (!row || typeof row !== "object") return row;
      const out: Record<string, any> = {};
      for (const [k, v] of Object.entries(row)) {
        out[k] = typeof v === "number" ? String(v) : v;
      }
      return out;
    });
  }
  private async execAgainstBacking(conn: Conn | null, op: Op, sql: string, params: unknown[]) {
    this.executedSql.push(sql);
    const backingSql = op === "exec" && sql === "START TRANSACTION" ? "BEGIN IMMEDIATE" : sql;
    const result = conn
      ? await conn.query(op, backingSql, params)
      : await (this.backing as any).direct(op, backingSql, params);
    return op === "all" && Array.isArray(result) ? this.stringifyNumbers(result) : result;
  }
  protected direct(op: Op, sql: string, params: unknown[]) {
    return this.execAgainstBacking(null, op, sql, params);
  }
  protected async acquire(): Promise<Conn> {
    const conn = await (this.backing as any).acquire();
    return {
      query: (op: Op, sql: string, params: unknown[]) => this.execAgainstBacking(conn, op, sql, params),
    };
  }
  async close() {
    // Lifecycle managed by the backing Store.
  }
}

test("R1: repairs 11 batch-spawned orphaned group tasks (even after DM overwrote chatSource) and multi-hop P -> C1 -> C2", async () => {
  const store = await Store.open(":memory:");
  try {
    const { empId, otherEmpId, group, memberSession, dmSession, memberUserMsg, dmUserMsg, parentGroup } =
      await seedGroupEnv(store);

    const parent = makeTask({
      id: "t-parent",
      status: "running",
      createdAt: NOW - 10 * 60_000,
      group: parentGroup,
      chatSource: { session: memberSession.id, seq: memberUserMsg.seq! },
    });
    await insertTaskRow(store, empId, parent);

    // 11 batch tasks spawned by parent (exact Tapd bug: origin = P.id, no chainId, group omitted).
    // Give half of them DM-overwritten chatSource to verify R1 still recovers them safely.
    const batchIds: string[] = [];
    for (let i = 1; i <= 11; i++) {
      const id = `t-batch-${i}`;
      batchIds.push(id);
      const task = makeTask({
        id,
        status: i <= 3 ? "queued" : "done",
        createdAt: NOW - 9 * 60_000 + i * 1000,
        origin: parent.id,
        chatSource:
          i % 2 === 0
            ? { session: dmSession.id, seq: dmUserMsg.seq! }
            : { session: memberSession.id, seq: memberUserMsg.seq! },
      });
      await insertTaskRow(store, empId, task);
    }

    // Multi-hop: P -> C1 -> C2 -> C3 (all ungrouped orphans, no chatSource on C2/C3).
    const c1 = makeTask({ id: "t-hop-1", status: "done", createdAt: NOW - 8 * 60_000, origin: parent.id });
    const c2 = makeTask({ id: "t-hop-2", status: "done", createdAt: NOW - 7 * 60_000, origin: c1.id });
    const c3 = makeTask({ id: "t-hop-3", status: "queued", createdAt: NOW - 6 * 60_000, origin: c2.id });
    await insertTaskRow(store, empId, c1);
    await insertTaskRow(store, empId, c2);
    await insertTaskRow(store, empId, c3);

    // Negative controls for R1:
    // (a) cross-employee parent should never repair empId's task
    const otherParent = makeTask({
      id: "t-other-emp-parent",
      status: "done",
      createdAt: NOW - 10 * 60_000,
      group: parentGroup,
    });
    await insertTaskRow(store, otherEmpId, otherParent);
    const crossEmpChild = makeTask({
      id: "t-cross-emp-child",
      status: "done",
      createdAt: NOW - 5 * 60_000,
      origin: otherParent.id,
    });
    await insertTaskRow(store, empId, crossEmpChild);

    // (b) future parent beyond +60s clock skew should not repair
    const futureParent = makeTask({
      id: "t-future-parent",
      status: "done",
      createdAt: NOW - 1000,
      group: parentGroup,
    });
    await insertTaskRow(store, empId, futureParent);
    const olderThanParentChild = makeTask({
      id: "t-older-than-parent",
      status: "done",
      createdAt: NOW - 5 * 60_000,
      origin: futureParent.id,
    });
    await insertTaskRow(store, empId, olderThanParentChild);

    const logs: string[] = [];
    const result = await repairOrphanedGroupTasks(store, { now: NOW, log: (msg) => logs.push(msg) });

    assert.equal(result.repaired, 14);
    assert.deepEqual(result.groupsTouched, [group.id]);
    assert.equal(logs.length, 1);
    assert.equal(
      logs[0],
      `[Vega] [repair] backfilled group attribution for 14 task(s) across 1 group(s)`,
    );

    for (const id of [...batchIds, c1.id, c2.id, c3.id]) {
      const row = await readTaskRow(store, id);
      assert.equal(row?.group_id, group.id, `group_id synced for ${id}`);
      assert.deepEqual(row?.task.group, {
        groupId: group.id,
        name: group.name, // refreshed to current group name
        hop: 1,
        requester: { kind: "user", id: "u-guest", name: "小李" },
        byOwner: false,
        sourceSeqs: [101],
      });
    }

    assert.equal((await readTaskRow(store, crossEmpChild.id))?.group_id, null);
    assert.equal((await readTaskRow(store, crossEmpChild.id))?.task.group, undefined);
    assert.equal((await readTaskRow(store, olderThanParentChild.id))?.group_id, null);
    assert.equal((await readTaskRow(store, olderThanParentChild.id))?.task.group, undefined);

    // Idempotency: second run repairs 0 and logs nothing.
    const secondLogs: string[] = [];
    const second = await repairOrphanedGroupTasks(store, { now: NOW, log: (msg) => secondLogs.push(msg) });
    assert.equal(second.repaired, 0);
    assert.deepEqual(second.repairedTaskIds, []);
    assert.deepEqual(second.groupsTouched, []);
    assert.equal(secondLogs.length, 0);
  } finally {
    await store.close();
  }
});

test("R0 & R2: repairs column drift, recurring schedule templates, child runs, and recurring-spawned orphans", async () => {
  const store = await Store.open(":memory:");
  try {
    const { empId, group, memberSession, memberUserMsg, parentGroup } = await seedGroupEnv(store);

    // R0: JSON already has task.group while SQL group_id IS NULL.
    const drifted = makeTask({
      id: "t-r0-drift",
      status: "done",
      createdAt: NOW - 30 * 60_000,
      group: parentGroup,
    });
    await insertTaskRow(store, empId, drifted, { forceNullGroupId: true });

    // R0 negative: JSON has deleted group -> must remain untouched.
    const driftedDeleted = makeTask({
      id: "t-r0-deleted-group",
      status: "done",
      createdAt: NOW - 30 * 60_000,
      group: { ...parentGroup, groupId: "g-deleted" },
    });
    await insertTaskRow(store, empId, driftedDeleted, { forceNullGroupId: true });

    // R2 case A: Active recurring schedule template (>14 days old!) that is ITSELF an orphan with group chatSource,
    // plus its recent child run (scheduleTemplateId) and an ordinary task spawned from it (spawnedFromScheduleTemplateId).
    const orphanTemplate = makeTask({
      id: "t-sched-tpl-orphan",
      status: "deferred",
      createdAt: NOW - 25 * DAY_MS,
      schedule: { kind: "at", dueAt: NOW + 60_000, repeat: { kind: "daily", time: "09:00" } } as any,
      chatSource: { session: memberSession.id, seq: memberUserMsg.seq! },
    });
    await insertTaskRow(store, empId, orphanTemplate, { active: true, created: orphanTemplate.createdAt });

    const childRun = makeTask({
      id: "t-sched-run-1",
      status: "done",
      createdAt: NOW - 2 * 60_000,
      origin: orphanTemplate.id,
      scheduleTemplateId: orphanTemplate.id,
      runSeq: 1,
    });
    await insertTaskRow(store, empId, childRun);

    const spawnedFromRecurring = makeTask({
      id: "t-sched-spawned",
      status: "queued",
      createdAt: NOW - 60_000,
      spawnedFromScheduleTemplateId: orphanTemplate.id,
      spawnDepth: 1,
    });
    await insertTaskRow(store, empId, spawnedFromRecurring);

    // R2 case B: Already-grouped recurring template (>14d old) -> recent child run orphan repaired.
    const groupedTemplate = makeTask({
      id: "t-sched-tpl-grouped",
      status: "deferred",
      createdAt: NOW - 40 * DAY_MS,
      group: parentGroup,
      schedule: { kind: "at", dueAt: NOW + 60_000, repeat: { kind: "daily", time: "10:00" } } as any,
    });
    await insertTaskRow(store, empId, groupedTemplate, { active: true, created: groupedTemplate.createdAt });

    const childRunB = makeTask({
      id: "t-sched-run-b",
      status: "done",
      createdAt: NOW - 30_000,
      scheduleTemplateId: groupedTemplate.id,
      runSeq: 12,
    });
    await insertTaskRow(store, empId, childRunB);

    const res = await repairOrphanedGroupTasks(store, { now: NOW, log: () => {} });
    assert.deepEqual(
      new Set(res.repairedTaskIds),
      new Set([drifted.id, orphanTemplate.id, childRun.id, spawnedFromRecurring.id, childRunB.id]),
    );

    for (const id of [drifted.id, orphanTemplate.id, childRun.id, spawnedFromRecurring.id, childRunB.id]) {
      const row = await readTaskRow(store, id);
      assert.equal(row?.group_id, group.id);
      assert.equal(row?.task.group?.groupId, group.id);
      assert.equal(row?.task.group?.name, group.name);
      assert.equal(row?.task.group?.byOwner, false);
      assert.equal(row?.task.group?.requester.id, "u-guest");
    }

    assert.equal((await readTaskRow(store, driftedDeleted.id))?.group_id, null);
    assert.equal((await readTaskRow(store, driftedDeleted.id))?.task.group?.groupId, "g-deleted");
  } finally {
    await store.close();
  }
});

test("R3: group chatSource survives parent deletion, preserves byOwner:false & requester, and fails closed if msg & parent both missing", async () => {
  const store = await Store.open(":memory:");
  try {
    const { empId, group, memberSession, memberUserMsg } = await seedGroupEnv(store);

    // Parent task was deleted, but chatSource points to memberSession + guest user message.
    const orphanAfterParentDelete = makeTask({
      id: "t-r3-parent-deleted",
      status: "done",
      createdAt: NOW - 5 * 60_000,
      origin: "t-deleted-parent",
      chatSource: { session: memberSession.id, seq: memberUserMsg.seq! },
    });
    await insertTaskRow(store, empId, orphanAfterParentDelete);

    // Fail-closed: chatSource points to non-existent message seq AND parent is missing -> never fabricate requester/byOwner.
    const orphanMissingMsg = makeTask({
      id: "t-r3-missing-msg",
      status: "done",
      createdAt: NOW - 4 * 60_000,
      origin: "t-also-deleted",
      chatSource: { session: memberSession.id, seq: 9999 },
    });
    await insertTaskRow(store, empId, orphanMissingMsg);

    const res = await repairOrphanedGroupTasks(store, { now: NOW, log: () => {} });
    assert.deepEqual(res.repairedTaskIds, [orphanAfterParentDelete.id]);

    const repaired = await readTaskRow(store, orphanAfterParentDelete.id);
    assert.equal(repaired?.group_id, group.id);
    assert.deepEqual(repaired?.task.group, {
      groupId: group.id,
      name: group.name,
      hop: 1,
      requester: { kind: "user", id: "u-guest", name: "小李" },
      byOwner: false,
      sourceSeqs: [101],
    });

    const untouched = await readTaskRow(store, orphanMissingMsg.id);
    assert.equal(untouched?.group_id, null);
    assert.equal(untouched?.task.group, undefined);
  } finally {
    await store.close();
  }
});

test("R4: repairs chained orphan corroborated by parent execution tool receipt while NEVER repairing legitimate DM parentTaskId task", async () => {
  const store = await Store.open(":memory:");
  try {
    const { owner, empId, group, dmSession, dmUserMsg, parentGroup } = await seedGroupEnv(store);

    const workSession = await store.newSession({ title: "工作会话", employeeId: empId, taskId: "t-grp-root", ownerId: owner.id });
    const computerSession = await store.newSession({ title: "桌面会话", employeeId: empId, taskId: "t-grp-root", ownerId: owner.id });
    const previousSession = await store.newSession({ title: "旧工作会话", employeeId: empId, taskId: "t-grp-root", ownerId: owner.id });

    const groupParent = makeTask({
      id: "t-grp-root",
      status: "running",
      createdAt: NOW - 20 * 60_000,
      chainId: "chain-1",
      group: parentGroup,
      workSession: workSession.id,
      computerSession: computerSession.id,
      previousSessions: [previousSession.id],
    });
    await insertTaskRow(store, empId, groupParent);

    // (1) Chained orphan spawned inside workSession via employee_task_create (no chatSource, e.g. from redispatch/schedule).
    const orphanWork = makeTask({
      id: "t-chain-orphan-work",
      status: "queued",
      createdAt: NOW - 15 * 60_000,
      chainId: "chain-1",
      parentId: groupParent.id,
      origin: groupParent.id,
    });
    await insertTaskRow(store, empId, orphanWork);
    await store.append(workSession.id, {
      role: "tool",
      callId: "c-1",
      name: "employee_task_create",
      text: JSON.stringify({ id: orphanWork.id, chainId: "chain-1" }),
      at: NOW - 15 * 60_000,
    });

    // (2) Chained orphan spawned inside previousSessions via legacy "employee" tool (DM later overwrote chatSource).
    const orphanPrev = makeTask({
      id: "t-chain-orphan-prev",
      status: "done",
      createdAt: NOW - 14 * 60_000,
      chainId: "chain-1",
      retryOf: groupParent.id,
      origin: groupParent.id,
      chatSource: { session: dmSession.id, seq: dmUserMsg.seq! },
    });
    await insertTaskRow(store, empId, orphanPrev);
    await store.append(previousSession.id, {
      role: "assistant",
      calls: [{ id: "c-2", name: "employee", arguments: { action: "add", kind: "todo", parentTaskId: groupParent.id } }],
      at: NOW - 14 * 60_000,
    });
    await store.append(previousSession.id, {
      role: "tool",
      callId: "c-2",
      name: "employee",
      text: JSON.stringify({ id: orphanPrev.id }),
      at: NOW - 14 * 60_000,
    });

    // (3) Chained orphan corroborated in computerSession.
    const orphanComputer = makeTask({
      id: "t-chain-orphan-comp",
      status: "done",
      createdAt: NOW - 13 * 60_000,
      chainId: "chain-1",
      parentId: groupParent.id,
      origin: groupParent.id,
    });
    await insertTaskRow(store, empId, orphanComputer);
    await store.append(computerSession.id, {
      role: "tool",
      callId: "c-3",
      name: "employee_task_create",
      text: JSON.stringify({ id: orphanComputer.id }),
      at: NOW - 13 * 60_000,
    });

    // (4) Negative: receipt with error:true or exists:true MUST NOT trigger repair!
    const orphanErrorReceipt = makeTask({
      id: "t-chain-error-receipt",
      status: "done",
      createdAt: NOW - 12 * 60_000,
      chainId: "chain-1",
      parentId: groupParent.id,
      origin: groupParent.id,
    });
    await insertTaskRow(store, empId, orphanErrorReceipt);
    await store.append(workSession.id, {
      role: "tool",
      callId: "c-err",
      name: "employee_task_create",
      error: true,
      text: JSON.stringify({ id: orphanErrorReceipt.id }),
      at: NOW - 12 * 60_000,
    });

    const orphanExistsReceipt = makeTask({
      id: "t-chain-exists-receipt",
      status: "done",
      createdAt: NOW - 11 * 60_000,
      chainId: "chain-1",
      parentId: groupParent.id,
      origin: groupParent.id,
    });
    await insertTaskRow(store, empId, orphanExistsReceipt);
    await store.append(workSession.id, {
      role: "tool",
      callId: "c-exists",
      name: "employee_task_create",
      text: JSON.stringify({ id: orphanExistsReceipt.id, exists: true }),
      at: NOW - 11 * 60_000,
    });

    // (5) CRITICAL ZERO-FP: Legitimate private DM task created with parentTaskId = <groupTaskId>!
    // Has chainId, parentId = groupParent.id, origin = groupParent.id, DM chatSource, and receipt in dmSession (NOT in groupParent's workSession).
    const legitDmChainedTask = makeTask({
      id: "t-dm-legit-chained",
      status: "queued",
      createdAt: NOW - 5 * 60_000,
      chainId: "chain-1",
      parentId: groupParent.id,
      origin: groupParent.id,
      chatSource: { session: dmSession.id, seq: dmUserMsg.seq! },
    });
    await insertTaskRow(store, empId, legitDmChainedTask);
    await store.append(dmSession.id, {
      role: "tool",
      callId: "c-dm",
      name: "employee_task_create",
      text: JSON.stringify({ id: legitDmChainedTask.id, chainId: "chain-1" }),
      at: NOW - 5 * 60_000,
    });

    const res = await repairOrphanedGroupTasks(store, { now: NOW, log: () => {} });
    assert.deepEqual(
      new Set(res.repairedTaskIds),
      new Set([orphanWork.id, orphanPrev.id, orphanComputer.id]),
    );

    for (const id of [orphanWork.id, orphanPrev.id, orphanComputer.id]) {
      const row = await readTaskRow(store, id);
      assert.equal(row?.group_id, group.id);
      assert.equal(row?.task.group?.groupId, group.id);
      assert.equal(row?.task.group?.name, group.name);
      assert.equal(row?.task.group?.byOwner, false);
    }

    // Legitimate DM task and non-corroborated tasks MUST remain 100% untouched!
    for (const untouchedId of [legitDmChainedTask.id, orphanErrorReceipt.id, orphanExistsReceipt.id]) {
      const row = await readTaskRow(store, untouchedId);
      assert.equal(row?.group_id, null, `${untouchedId} must stay ungrouped`);
      assert.equal(row?.task.group, undefined, `${untouchedId} JSON group must stay undefined`);
    }
  } finally {
    await store.close();
  }
});

test("R5 & safety guards: missed taskLink recovery, untouched personal DM, deleted/non-member group, window cutoff, and malformed JSON resilience", async () => {
  const store = await Store.open(":memory:");
  try {
    const { owner, empId, otherEmpId, group, memberSession, dmSession, memberUserMsg, dmUserMsg, parentGroup } =
      await seedGroupEnv(store);

    // R5 candidate: !chatSource && !origin && !schedule, with memberSession receipt under memberUserMsg.
    const r5Orphan = makeTask({
      id: "t-r5-missed-link",
      status: "queued",
      createdAt: NOW - 9 * 60_000,
    });
    await insertTaskRow(store, empId, r5Orphan);
    await store.append(memberSession.id, {
      role: "tool",
      callId: "c-r5",
      name: "employee_task_create",
      text: JSON.stringify({ id: r5Orphan.id }),
      at: NOW - 9 * 60_000,
    });

    // Pure personal DM tasks (with DM chatSource and without chatSource) -> strictly untouched.
    const personalDm1 = makeTask({
      id: "t-dm-pure-1",
      status: "queued",
      createdAt: NOW - 4 * 60_000,
      chatSource: { session: dmSession.id, seq: dmUserMsg.seq! },
    });
    const personalDm2 = makeTask({
      id: "t-dm-pure-2",
      status: "done",
      createdAt: NOW - 3 * 60_000,
    });
    await insertTaskRow(store, empId, personalDm1);
    await insertTaskRow(store, empId, personalDm2);

    // Deleted group: session has groupId pointing to deleted group -> strictly untouched.
    const deletedGroupSession = await store.newSession({
      title: "已删群会话",
      employeeId: empId,
      groupId: "g-gone",
      ownerId: owner.id,
    });
    const deletedGroupMsg = await store.append(deletedGroupSession.id, {
      role: "user",
      text: "已删群消息",
      group: { groupId: "g-gone", name: "已删群", seq: 1, from: { kind: "user", id: owner.id, name: "owner" }, byOwner: true },
    });
    const deletedGroupOrphan = makeTask({
      id: "t-deleted-group-orphan",
      status: "queued",
      createdAt: NOW - 4 * 60_000,
      chatSource: { session: deletedGroupSession.id, seq: deletedGroupMsg.seq! },
    });
    await insertTaskRow(store, empId, deletedGroupOrphan);

    // Non-member employee: otherEmpId is NOT in group.employees -> strictly untouched even with group chatSource.
    const nonMemberOrphan = makeTask({
      id: "t-non-member-orphan",
      status: "queued",
      createdAt: NOW - 4 * 60_000,
      chatSource: { session: memberSession.id, seq: memberUserMsg.seq! },
    });
    await insertTaskRow(store, otherEmpId, nonMemberOrphan);

    // Window cutoff: older than 14 days & INACTIVE -> skipped; older than 14 days & ACTIVE -> repaired!
    const oldParent = makeTask({
      id: "t-old-parent",
      status: "done",
      createdAt: NOW - 30 * DAY_MS,
      group: parentGroup,
    });
    await insertTaskRow(store, empId, oldParent, { active: false, created: oldParent.createdAt });

    const oldInactiveOrphan = makeTask({
      id: "t-old-inactive-orphan",
      status: "done",
      createdAt: NOW - (DEFAULT_ORPHAN_GROUP_REPAIR_WINDOW_MS + DAY_MS),
      origin: oldParent.id,
    });
    await insertTaskRow(store, empId, oldInactiveOrphan, { active: false, created: oldInactiveOrphan.createdAt });

    const oldActiveOrphan = makeTask({
      id: "t-old-active-orphan",
      status: "waiting",
      createdAt: NOW - (DEFAULT_ORPHAN_GROUP_REPAIR_WINDOW_MS + 5 * DAY_MS),
      origin: oldParent.id,
    });
    await insertTaskRow(store, empId, oldActiveOrphan, { active: true, created: oldActiveOrphan.createdAt });

    // Malformed individual JSON row in employee_tasks -> must NOT crash startup!
    await store.run(
      "INSERT INTO employee_tasks(id,employee,active,created,data,status,group_id) VALUES(?,?,?,?,?,?,NULL)",
      "t-malformed-json",
      empId,
      0,
      NOW - 2 * 60_000,
      "{not valid json!!!",
      "done",
    );

    const res = await repairOrphanedGroupTasks(store, { now: NOW, log: () => {} });
    assert.deepEqual(new Set(res.repairedTaskIds), new Set([r5Orphan.id, oldActiveOrphan.id]));

    const r5Row = await readTaskRow(store, r5Orphan.id);
    assert.equal(r5Row?.group_id, group.id);
    assert.deepEqual(r5Row?.task.group, {
      groupId: group.id,
      name: group.name,
      hop: 1,
      requester: { kind: "user", id: "u-guest", name: "小李" },
      byOwner: false,
      sourceSeqs: [101],
    });
    assert.deepEqual(r5Row?.task.chatSource, { session: memberSession.id, seq: memberUserMsg.seq! });

    const oldActiveRow = await readTaskRow(store, oldActiveOrphan.id);
    assert.equal(oldActiveRow?.group_id, group.id);
    assert.equal(oldActiveRow?.task.group?.groupId, group.id);

    for (const untouchedId of [
      personalDm1.id,
      personalDm2.id,
      deletedGroupOrphan.id,
      nonMemberOrphan.id,
      oldInactiveOrphan.id,
    ]) {
      const row = await readTaskRow(store, untouchedId);
      assert.equal(row?.group_id, null, `${untouchedId} must stay ungrouped`);
      assert.equal(row?.task.group, undefined, `${untouchedId} must stay without task.group`);
    }
  } finally {
    await store.close();
  }
});

test("Engine.create leaves legacy rows untouched; explicit group repair restores orphaned tasks", async () => {
  const store = await Store.open(":memory:");
  let engine: Engine | undefined;
  try {
    // Bootstrap an employee and a group on a first engine, shut it down, then inject an orphan directly into DB
    // and verify that only explicit maintenance repairs it.
    const bootstrap = await Engine.create(
      store,
      new Catalog(store, new Subscriptions(store, "")),
      new Chrome(store, new ChromeBridge(), ""),
    );
    bootstrap.employee.closed = true;
    const owner = { id: "u-boot-owner", role: "operator" };
    const guest = { id: "u-boot-guest", role: "operator" };
    for (const u of [owner, guest]) {
      await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", u.id, "boot-" + u.id, "unused", u.role, 0, Date.now(), 0);
    }
    const createdEmp = await bootstrap.employee.create({ name: "重启修复测试员" }, owner.id);
    const group = await bootstrap.groups.create(owner, { name: "启动修复群", users: [guest.id] });
    await bootstrap.groups.addEmployee(owner, group.id, createdEmp.id);
    await bootstrap.close();

    const now = Date.now();
    const parent = makeTask({
      id: "t-boot-parent",
      status: "running",
      createdAt: now - 60_000,
      group: {
        groupId: group.id,
        name: group.name,
        hop: 0,
        requester: { kind: "user", id: guest.id, name: "boot-u-boot-guest" },
        byOwner: false,
      },
    });
    const orphan = makeTask({
      id: "t-boot-orphan",
      status: "queued",
      createdAt: now - 30_000,
      origin: parent.id,
    });
    await insertTaskRow(store, createdEmp.id, parent, { created: parent.createdAt });
    await insertTaskRow(store, createdEmp.id, orphan, { created: orphan.createdAt });

    assert.equal((await readTaskRow(store, orphan.id))?.group_id, null);

    await store.run("UPDATE web_users SET role='admin' WHERE id=?", owner.id);
    await store.put("config", { workPrinciples: "legacy" });
    await store.unset("vault:owners");
    await store.save("vault:legacy", "entry", { id: "entry" });
    engine = await Engine.create(
      store,
      new Catalog(store, new Subscriptions(store, "")),
      new Chrome(store, new ChromeBridge(), ""),
    );
    engine.employee.closed = true;
    assert.equal((await readTaskRow(store, orphan.id))?.group_id, null);
    assert.equal((await store.get("config", { workPrinciples: "" })).workPrinciples, "legacy");
    assert.ok(await store.object("vault:legacy", "entry"));
    await repairOrphanedGroupTasks(store);

    const repairedRow = await readTaskRow(store, orphan.id);
    assert.equal(repairedRow?.group_id, group.id);
    assert.equal(repairedRow?.task.group?.groupId, group.id);
    assert.equal(repairedRow?.task.group?.requester.id, guest.id);
    assert.equal(repairedRow?.task.group?.byOwner, false);

    // Repaired task is immediately visible and controllable by requester in Groups API.
    const board = await engine.groups.tasks(guest, group.id);
    const ids = board.members[0].tasks.map((t) => t.id);
    assert.ok(ids.includes(orphan.id), "repaired orphan appears in group task board");
    const detail = await engine.groups.task(guest, group.id, createdEmp.id, orphan.id);
    assert.equal(detail.canControl, true);
  } finally {
    if (engine) await engine.close();
    await store.close();
  }
});

test("MySQL dialect compatibility: zero SQLite-only syntax and exact results with stringified BigInt numbers", async () => {
  const backing = await Store.open(":memory:");
  try {
    const { owner, empId, group, memberSession, dmSession, memberUserMsg, dmUserMsg, parentGroup } =
      await seedGroupEnv(backing);

    const workSession = await backing.newSession({
      title: "MySQL工作会话",
      employeeId: empId,
      taskId: "t-my-parent",
      ownerId: owner.id,
    });

    const parent = makeTask({
      id: "t-my-parent",
      status: "running",
      createdAt: NOW - 10 * 60_000,
      chainId: "chain-my",
      group: parentGroup,
      workSession: workSession.id,
      chatSource: { session: memberSession.id, seq: memberUserMsg.seq! },
    });
    await insertTaskRow(backing, empId, parent);

    // R0 drift
    const myR0 = makeTask({ id: "t-my-r0", status: "done", createdAt: NOW - 9 * 60_000, group: parentGroup });
    await insertTaskRow(backing, empId, myR0, { forceNullGroupId: true });

    // R1 direct + multi-hop
    const myR1a = makeTask({ id: "t-my-r1a", status: "queued", createdAt: NOW - 8 * 60_000, origin: parent.id });
    const myR1b = makeTask({ id: "t-my-r1b", status: "queued", createdAt: NOW - 7 * 60_000, origin: myR1a.id });
    await insertTaskRow(backing, empId, myR1a);
    await insertTaskRow(backing, empId, myR1b);

    // R2 schedule child
    const myTpl = makeTask({
      id: "t-my-tpl",
      status: "deferred",
      createdAt: NOW - 20 * DAY_MS,
      group: parentGroup,
      schedule: { kind: "at", dueAt: NOW + 60_000, repeat: { kind: "daily", time: "09:00" } } as any,
    });
    await insertTaskRow(backing, empId, myTpl, { active: true, created: myTpl.createdAt });
    const myR2 = makeTask({
      id: "t-my-r2",
      status: "done",
      createdAt: NOW - 6 * 60_000,
      scheduleTemplateId: myTpl.id,
      runSeq: 3,
    });
    await insertTaskRow(backing, empId, myR2);

    // R3 group chatSource (parent deleted)
    const myR3 = makeTask({
      id: "t-my-r3",
      status: "done",
      createdAt: NOW - 5 * 60_000,
      origin: "t-my-deleted",
      chatSource: { session: memberSession.id, seq: memberUserMsg.seq! },
    });
    await insertTaskRow(backing, empId, myR3);

    // R4 chained with tool receipt
    const myR4 = makeTask({
      id: "t-my-r4",
      status: "queued",
      createdAt: NOW - 4 * 60_000,
      chainId: "chain-my",
      parentId: parent.id,
      origin: parent.id,
    });
    await insertTaskRow(backing, empId, myR4);
    await backing.append(workSession.id, {
      role: "tool",
      callId: "c-my-r4",
      name: "employee_task_create",
      text: JSON.stringify({ id: myR4.id }),
      at: NOW - 4 * 60_000,
    });

    // R5 missed taskLink
    const myR5 = makeTask({ id: "t-my-r5", status: "queued", createdAt: NOW - 3 * 60_000 });
    await insertTaskRow(backing, empId, myR5);
    await backing.append(memberSession.id, {
      role: "tool",
      callId: "c-my-r5",
      name: "employee_task_create",
      text: JSON.stringify({ id: myR5.id }),
      at: NOW - 3 * 60_000,
    });

    // Untouched legitimate DM chained task
    const myDmLegit = makeTask({
      id: "t-my-dm-legit",
      status: "queued",
      createdAt: NOW - 2 * 60_000,
      chainId: "chain-my",
      parentId: parent.id,
      origin: parent.id,
      chatSource: { session: dmSession.id, seq: dmUserMsg.seq! },
    });
    await insertTaskRow(backing, empId, myDmLegit);

    // Construct a real Store backed by MysqlMockDb (dialect === "mysql" + stringified BigInt numbers).
    const mysqlDb = new MysqlMockDb(backing.db as Sqlite);
    const mysqlStore = new (Store as any)(mysqlDb, backing.files.root, false) as Store;

    const logs: string[] = [];
    const res = await repairOrphanedGroupTasks(mysqlStore, { now: NOW, log: (msg) => logs.push(msg) });

    assert.equal(mysqlDb.executedSql.length > 0, true, "captured SQL statements");
    assert.ok(
      mysqlDb.executedSql.includes("START TRANSACTION"),
      "MySQL transaction syntax (START TRANSACTION) was exercised",
    );

    const forbiddenPatterns: Array<[string, RegExp]> = [
      ["json_extract", /\bjson_extract\b/i],
      ["INSERT OR", /\bINSERT\s+OR\b/i],
      ["PRAGMA", /\bPRAGMA\b/i],
      ["GLOB", /\bGLOB\b/i],
      ["SQLite || concat", /\|\|/],
      ["ON CONFLICT", /\bON\s+CONFLICT\b/i],
    ];
    for (const sql of mysqlDb.executedSql) {
      for (const [label, re] of forbiddenPatterns) {
        assert.equal(re.test(sql), false, `Forbidden SQLite-only syntax (${label}) in SQL: ${sql}`);
      }
    }

    const expectedRepaired = [myR0.id, myR1a.id, myR1b.id, myR2.id, myR3.id, myR4.id, myR5.id];
    assert.equal(res.repaired, expectedRepaired.length);
    assert.deepEqual(new Set(res.repairedTaskIds), new Set(expectedRepaired));
    assert.deepEqual(res.groupsTouched, [group.id]);
    assert.equal(logs.length, 1);

    for (const id of expectedRepaired) {
      const row = await readTaskRow(backing, id);
      assert.equal(row?.group_id, group.id, `MySQL repaired group_id for ${id}`);
      assert.equal(row?.task.group?.groupId, group.id, `MySQL repaired task.group for ${id}`);
      assert.equal(row?.task.group?.name, group.name);
      assert.equal(row?.task.group?.byOwner, false);
    }

    const r5Row = await readTaskRow(backing, myR5.id);
    assert.deepEqual(r5Row?.task.chatSource, { session: memberSession.id, seq: memberUserMsg.seq! });

    const dmRow = await readTaskRow(backing, myDmLegit.id);
    assert.equal(dmRow?.group_id, null);
    assert.equal(dmRow?.task.group, undefined);

    // Second run on MySQL mock is idempotent.
    const second = await repairOrphanedGroupTasks(mysqlStore, { now: NOW, log: () => {} });
    assert.equal(second.repaired, 0);
  } finally {
    await backing.close();
  }
});
