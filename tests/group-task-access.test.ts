import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Tools } from "../server/core/tools";
import { Auth } from "../server/core/auth";
import type { Task } from "../server/core/employee";

import { makeInterim } from "../server/core/interim-delivery";
import { GROUP_INTENT_SYSTEM } from "../server/core/group-dispatch";

const owner = { id: "u1", role: "operator" }, requester = { id: "u2", role: "operator" }, member = { id: "u3", role: "operator" }, viewer = { id: "u4", role: "viewer" };
async function fixture() {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  for (const user of [owner, requester, member, viewer])
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", user.id, "user-" + user.id, "unused", user.role, 0, Date.now(), 0);
  await store.put("config", { scenes: { lightweight: ["fixture/model"] }, provider: { fixture: { api: "openai-completions", baseURL: "https://unused.test", models: { model: { limit: { context: 128000, output: 8192 } } } } } });
  const employee = await engine.employee.for((await engine.employee.create({ name: "热心市民小周" }, owner.id)).id);
  const group = await engine.groups.create(member, { name: "协作", users: [owner.id, requester.id, viewer.id] });
  await engine.groups.addEmployee(owner, group.id, employee.employeeId);
  const shared: Task = { id: "task-shared", text: "群内请求", status: "waiting", createdAt: 1, profile: "lightweight", cwd: process.cwd(), owner: { token: "", name: "owner" }, waiting: "请补充", workSession: "private-session", memorySuggestions: [{ claim: "private" }],
    group: { groupId: group.id, name: group.name, hop: 0, requester: { kind: "user", id: requester.id, name: "requester" }, byOwner: false } };
  await employee.update((state) => { state.tasks.push(shared, { ...shared, id: "task-private", text: "私聊任务", group: undefined }); });
  const reset = async (status: string) => employee.update((state) => { Object.assign(employee.task(state, shared.id), { status, waiting: "请补充", approval: "批准操作", partialDelivery: undefined }); });
  const close = async () => { await engine.close(); await store.close(); };
  return { store, engine, employee, group, shared, reset, close };
}

test("group task access: writable members share controls, private fields remain owner-only", async () => {
  const { engine, employee, group, shared, close } = await fixture();
  try {
    for (const [user, canControl, canApprove] of [[owner, true, true], [requester, true, true], [member, true, true], [viewer, false, false]] as const) {
      const detail = await engine.groups.task(user, group.id, employee.employeeId, shared.id);
      assert.equal(detail.canControl, canControl);
      assert.equal(detail.canApprove, canApprove);
      assert.equal(detail.canDecideFinalOffer, user === owner || user === requester);
      assert.equal(detail.waiting, "请补充");
      const board = await engine.groups.tasks(user, group.id);
      assert.equal(board.members[0].tasks[0].canDecideFinalOffer, detail.canDecideFinalOffer);
      assert.equal(board.members[0].tasks[0].canControl, canControl, "board and direct detail use the same policy");
      assert.equal(board.members[0].tasks[0].canApprove, canApprove, "board and direct detail expose the same approval policy");
      if (user !== owner) for (const field of ["owner", "cwd", "workSession", "execution", "memorySuggestions"])
        assert.equal(detail[field], undefined, "private field: " + field);
    }
    assert.equal((await engine.groups.task(owner, group.id, employee.employeeId, shared.id)).workSession, "private-session");
    await assert.rejects(engine.groups.controlTask(viewer, group.id, employee.employeeId, shared.id, { action: "stop" }), { statusCode: 403 });
    await assert.rejects(engine.groups.task({ id: "outsider", role: "admin" }, group.id, employee.employeeId, shared.id), /群聊不存在/);
    await assert.rejects(engine.groups.task(requester, group.id, employee.employeeId, "task-private"), { statusCode: 404 });
    await assert.rejects(engine.groups.task(requester, group.id, "another-employee", shared.id), { statusCode: 404 });
    const other = await engine.groups.create(member, { name: "另一个群", users: [owner.id, requester.id] });
    await engine.groups.addEmployee(owner, other.id, employee.employeeId);
    await assert.rejects(engine.groups.task(requester, other.id, employee.employeeId, shared.id), { statusCode: 404 });
    await assert.rejects(engine.groups.controlTask(requester, group.id, employee.employeeId, shared.id, { action: "settings", name: "hijack" }), { statusCode: 400 });
    assert.equal((await employee.findTask(shared.id))!.status, "waiting");
  } finally { await close(); }
});

test("older task links resolve directly even after they leave the recent work panel", async () => {
  const { engine, employee, group, shared, close } = await fixture();
  try {
    await employee.update((state) => {
      employee.task(state, shared.id).status = "done";
      for (let i = 0; i < 21; i++) state.tasks.push({ ...shared, id: "recent-" + i, status: "done", createdAt: 100 + i });
    });
    const board = await engine.groups.tasks(requester, group.id);
    assert(!board.members[0].tasks.some((task) => task.id === shared.id));
    assert.equal((await engine.groups.task(requester, group.id, employee.employeeId, shared.id)).id, shared.id);
  } finally { await close(); }
});

test("requesters can answer, approve, stop, resume and explicitly redispatch their own group task", async () => {
  const { engine, employee, group, shared, reset, close } = await fixture();
  const control = (input: Record<string, unknown>, user = requester) => engine.groups.controlTask(user, group.id, employee.employeeId, shared.id, input);
  try {
    await control({ action: "answer", text: "使用测试环境" });
    assert.equal((await employee.findTask(shared.id))!.status, "queued");
    assert.match((await employee.findTask(shared.id))!.answer, /使用测试环境/);
    await reset("approval");
    await control({ action: "approve", approved: true });
    assert.equal((await employee.findTask(shared.id))!.status, "queued");
    await reset("approval");
    await control({ action: "approve", approved: false });
    assert.equal((await employee.findTask(shared.id))!.status, "cancelled");
    await assert.rejects(control({ action: "resume" }), /Only stopped\/failed tasks may continue/);
    await reset("stopped");
    await assert.rejects(control({ action: "resume" }), /已停止的任务不可原地恢复/);
    await assert.rejects(control({ action: "resume", text: "补充要求" }), /已停止的任务不可原地恢复/);
    assert.equal((await employee.findTask(shared.id))!.status, "stopped");
    await reset("failed");
    await control({ action: "resume" });
    assert.equal((await employee.findTask(shared.id))!.status, "queued");
    await control({ action: "stop", id: "task-private" }, owner);
    assert.equal((await employee.findTask(shared.id))!.status, "stopped");
    assert.equal((await employee.findTask("task-private"))!.status, "waiting", "body cannot override the authorized task id");
    await assert.rejects(control({ action: "redispatch" }), /Explicit confirmation/);
    const copy = await control({ action: "redispatch", confirmed: true });
    const copied = (await employee.findTask(copy.id))!;
    assert.equal(copied.group?.requester.id, requester.id);
    assert.equal(copied.group?.groupId, group.id, "redispatched work keeps its reporting and access scope");
    assert.equal((await engine.groups.task(requester, group.id, employee.employeeId, copy.id)).canControl, true);
    await control({ action: "seal", manual: true });
    await assert.rejects(control({ action: "resume" }), /已封存/);
    await control({ action: "remove" });
    assert.equal(await employee.findTask(shared.id), undefined);
  } finally { await close(); }
});

test("any non-viewer group member can approve/reject and answer pending bot tasks, and share lifecycle controls", async () => {
  const { engine, employee, group, shared, reset, close } = await fixture();
  const control = (user: typeof owner, input: Record<string, unknown>) =>
    engine.groups.controlTask(user, group.id, employee.employeeId, shared.id, input);
  try {
    // Non-owner, non-requester member can answer a waiting task.
    await reset("waiting");
    await control(member, { action: "answer", text: "由群成员补充说明" });
    assert.equal((await employee.findTask(shared.id))!.status, "queued");
    assert.match((await employee.findTask(shared.id))!.answer, /由群成员补充说明/);

    // Non-owner, non-requester member can approve and reject an approval task.
    await reset("approval");
    await control(member, { action: "approve", approved: true });
    assert.equal((await employee.findTask(shared.id))!.status, "queued");

    await reset("approval");
    await control(member, { action: "approve", approved: false });
    assert.equal((await employee.findTask(shared.id))!.status, "cancelled");

    await reset("stopped");
    await assert.rejects(control(member, { action: "resume", text: "补齐验收" }), /已停止的任务不可原地恢复/);
    assert.equal((await employee.findTask(shared.id))!.status, "stopped");
    await reset("failed");
    await control(member, { action: "resume", text: "补齐验收" });
    assert.equal((await employee.findTask(shared.id))!.status, "queued");
    await control(member, { action: "stop" });
    assert.equal((await employee.findTask(shared.id))!.status, "stopped");
    for (const action of ["stop", "resume", "redispatch", "seal", "remove", "rename_chain"]) {
      await assert.rejects(control(viewer, { action }), { statusCode: 403 });
    }

    // Read-only viewer and outsiders cannot approve or answer.
    await reset("approval");
    await assert.rejects(control(viewer, { action: "approve", approved: true }), { statusCode: 403 });
    await reset("waiting");
    await assert.rejects(control(viewer, { action: "answer", text: "只读尝试" }), { statusCode: 403 });
    await assert.rejects(control({ id: "outsider", role: "admin" }, { action: "approve", approved: true }), /群聊不存在/);

    // Credential vault remains strictly bot-owner-only; group task browser allows viewing for all members and operating for owner/requester/creator/admins (non-viewer).
    await assert.rejects(engine.groups.taskCredentialAccess(member, group.id, employee.employeeId, shared.id), { statusCode: 403 });
    const creatorBrowser = await engine.groups.taskBrowserAccess(member, group.id, employee.employeeId, shared.id);
    assert.equal(creatorBrowser.canView, true);
    assert.equal(creatorBrowser.canOperate, true);
    const viewerBrowser = await engine.groups.taskBrowserAccess(viewer, group.id, employee.employeeId, shared.id);
    assert.equal(viewerBrowser.canView, true);
    assert.equal(viewerBrowser.canOperate, false);
    await assert.rejects(engine.groups.taskBrowserAccess({ id: "outsider", role: "admin" }, group.id, employee.employeeId, shared.id), /群聊不存在/);
  } finally { await close(); }
});

test("group chat task commands enforce the same authority and never replace the original requester", async () => {
  const { store, engine, employee, group, shared, reset, close } = await fixture();
  try {
    const config = await engine.config(), model = await engine.catalog.resolve(config, "fixture/model");
    // Keep the real group dispatch and source grants, replacing only the model loop.
    const intentQueue = [
      { intent: "manage", teamwork: false, reason: "继续原任务" },
      { intent: "manage", teamwork: false, reason: "继续原任务" },
      { intent: "work", teamwork: false, reason: "核验样本" },
      { intent: "notice", teamwork: false, reason: "仅通知" },
      { intent: "answer", teamwork: false, reason: "回答等待中任务" },
      { intent: "answer", teamwork: false, reason: "回答等待中任务" },
      { intent: "manage", teamwork: false, reason: "继续原任务" },
      { intent: "answer", teamwork: false, reason: "回答等待中任务" },
      { intent: "manage", teamwork: false, reason: "继续原任务" },
    ];
    engine.providers.chat = async (_model, system) => {
      if (system === GROUP_INTENT_SYSTEM) {
        return { role: "assistant", calls: [{ id: "gi", name: "judge_intent", arguments: intentQueue.shift() ?? { intent: "work", teamwork: false, reason: "work" } }] };
      }
      return { role: "assistant", text: "ok" };
    };
    let delivered: (() => void) | undefined;
    engine.submitChat = async (session, message) => { await store.append(session, message); delivered?.(); };
    const source = async (user: typeof owner, text = "继续这个任务", topicTaskId: string | undefined = shared.id) => {
      const sent = new Promise<void>(resolve => { delivered = resolve; });
      await engine.groups.send(user, group.id, { text: "@热心市民小周 " + text, ...(topicTaskId ? { topicTaskId } : {}) });
      await sent;
    };
    await reset("failed");
    await source(owner);
    const session = await store.session((await engine.groups.get(group.id))!.memberSessions[employee.employeeId]);
    const tools = await Tools.create(engine, session, config, new AbortController().signal, () => {});
    await tools.execute({ id: "owner-followup", name: "employee_task_manage", arguments: { taskId: shared.id, request: { command: "resume", supplement: "补充验收要求" } } }, model);
    assert.equal((await employee.findTask(shared.id))!.group?.requester.id, requester.id, "owner follow-up is not a new task assignment");
    await source(member);
    await tools.execute({ id: "other-resume", name: "employee_task_manage", arguments: { taskId: shared.id, request: { command: "resume", supplement: "补上后端接口" } } }, model);
    const updated = (await employee.findTask(shared.id))!;
    assert.match(updated.answer, /补上后端接口/);
    assert.equal(updated.group?.requester.id, requester.id);
    await source(member, "请核验样本", "");
    await assert.rejects(tools.execute({ id: "other-parent", name: "employee_task_create", arguments: { instructions: "核验样本", parentTaskId: shared.id, relation: "follow_up" } }, model), /进行中的群任务请原地补充/);
    await assert.rejects(tools.execute({ id: "omit-parent", name: "employee_task_create", arguments: { instructions: "核验样本" } }, model), /不能另建任务/);
    await reset("waiting");
    await source(member, "仅通知，请知悉");
    await assert.rejects(tools.execute({ id: "notification", name: "employee_task_manage", arguments: { taskId: shared.id, request: { command: "answer", answer: "不该回答" } } }, model), /仅供回应/);
    await source(member, "选第二项");
    await tools.execute({ id: "other-answer", name: "employee_task_manage", arguments: { taskId: shared.id, request: { command: "answer", answer: "群成员在群里回复" } } }, model);
    assert.equal((await employee.findTask(shared.id))!.status, "queued");
    await reset("waiting");
    await employee.update(state => {
      const task = employee.task(state, shared.id);
      task.reviewHold = { session: task.workSession!, revision: task.revision || 0, refs: [1] };
    });
    const closeHeld = () => tools.execute({ id: "close-held", name: "employee_task_manage",
      arguments: { taskId: shared.id, request: { command: "answer", answer: "关闭任务吧" } } }, model);
    await source(member, "这一步的结果呢");
    await assert.rejects(closeHeld(), /控制权限/);
    await source(requester, "继续这个任务");
    await assert.rejects(closeHeld(), /控制权限/);
    await source(member, "关闭任务吧");
    await closeHeld();
    const stopped = await engine.groups.task(requester, group.id, employee.employeeId, shared.id);
    assert.equal(stopped.status, "stopped");
    assert.equal(stopped.hasReviewDraft, true);
    assert.equal(stopped.reviewHold, undefined);
    assert.equal((await engine.groups.task(viewer, group.id, employee.employeeId, shared.id)).hasReviewDraft, undefined);
    await reset("queued");
    await source(requester);
    await tools.execute({ id: "requester-stop", name: "employee_task_manage", arguments: { taskId: shared.id, request: { command: "stop" } } }, model);
    assert.equal((await employee.findTask(shared.id))!.status, "stopped");
    await employee.update((state) => { employee.task(state, "task-private").key = "private-key"; });
    await source(requester, "请创建新请求", "");
    const scoped = await tools.execute({ id: "private-dedupe", name: "employee_task_create", arguments: { instructions: "新请求", dedupeKey: "private-key" } }, model);
    assert.notEqual(scoped.value.id, "task-private", "group dedupeKey must be isolated from private tasks");
    assert.equal(scoped.value.exists, undefined);
    const createdInGroup = (await employee.findTask(scoped.value.id))!;
    assert.equal(createdInGroup.group?.groupId, group.id);
    assert.equal(createdInGroup.group?.byOwner, false);
    assert.equal(createdInGroup.group?.requester.id, requester.id);
    assert.equal((await employee.findTask("task-private"))!.group, undefined);
    await assert.rejects(tools.execute({ id: "private-stop", name: "employee_task_manage", arguments: { taskId: "task-private", request: { command: "stop" } } }, model), /群任务不存在/);
  } finally { await close(); }
});

test("task screenshots are shared only within that task and current group membership; raw sessions remain private", async () => {
  const { store, engine, employee, group, shared, close } = await fixture();
  try {
    const auth = new Auth(store, "fixture-token-at-least-16-characters");
    const parts = ["employees", employee.employeeId, shared.id, "shot.webp"];
    for (const user of [owner, requester, member, viewer]) assert(await auth.canFile(user as any, parts));
    assert(!await auth.canFile({ id: "outside", role: "admin" } as any, parts));
    assert(!await auth.canFile(requester as any, ["employees", employee.employeeId, "task-private", "shot.webp"]));
    assert(!await auth.canFile(requester as any, ["employees", "another", shared.id, "shot.webp"]));
    assert(!await auth.canRead(requester as any, { employeeId: employee.employeeId, taskId: shared.id } as any));
    const stored = (await engine.groups.get(group.id))!;
    stored.users = stored.users.filter((id) => id !== requester.id);
    await store.save("group", group.id, stored);
    assert(!await auth.canFile(requester as any, parts), "leaving revokes shared screenshots");
    await assert.rejects(engine.groups.task(requester, group.id, employee.employeeId, shared.id), /群聊不存在/);
    stored.employees = [];
    await store.save("group", group.id, stored);
    assert(!await auth.canFile(member as any, parts), "removing the employee revokes access to its task files");
  } finally { await close(); }
});

test("running group task batch-spawning subtasks inherits group, preserves guest restrictions, and isolates scopes", async () => {
  const { store, engine, employee, group, shared, close } = await fixture();
  try {
    const otherGroup = await engine.groups.create(member, { name: "另一个群", users: [owner.id, requester.id] });
    await engine.groups.addEmployee(owner, otherGroup.id, employee.employeeId);
    const config = await engine.config(), model = await engine.catalog.resolve(config, "fixture/model");

    // Prepare a running non-owner group parent task with sourceSeqs
    const parentWork = await store.newSession({ employeeId: employee.employeeId, taskId: shared.id, ownerId: owner.id, cwd: process.cwd() });
    await employee.update((state) => {
      Object.assign(employee.task(state, shared.id), {
        status: "running",
        workSession: parentWork.id,
        group: { ...shared.group!, hop: 2, sourceSeqs: [7, 11] },
      });
      employee.task(state, "task-private").key = "shared-dedupe";
      state.tasks.push({
        ...shared,
        id: "task-other-group",
        text: "B群任务",
        key: "shared-dedupe",
        group: { groupId: otherGroup.id, name: otherGroup.name, hop: 0, requester: { kind: "user", id: requester.id, name: "requester" }, byOwner: false },
      });
    });
    employee.busy.set(shared.id, { computer: false, session: parentWork.id });

    const changedGroups: string[] = [];
    const origChanged = engine.groups.changed.bind(engine.groups);
    engine.groups.changed = (gid: string) => { changedGroups.push(gid); origChanged(gid); };

    const parentTools = await Tools.create(engine, parentWork, config, new AbortController().signal, () => {});
    const spawnedIds: string[] = [];
    for (let i = 1; i <= 3; i++) {
      const res = await parentTools.execute(
        {
          id: `batch-${i}`,
          name: "employee_task_create",
          arguments: {
            instructions: `需求 #${i} 开发`,
            dedupeKey: i === 1 ? "shared-dedupe" : `req-${i}`,
          },
        },
        model,
      );
      assert.equal(res.value.exists, undefined, `subtask ${i} should not collide across scopes`);
      spawnedIds.push(res.value.id);
    }
    // Model-supplied untrusted group/groupId args are rejected by public schema AND ignored by employee.execute()
    await assert.rejects(
      parentTools.execute({ id: "bad-group-arg", name: "employee_task_create", arguments: { instructions: "伪造群", group: { groupId: otherGroup.id }, groupId: otherGroup.id } }, model),
      /不接受字段/,
    );
    const directUntrusted = await employee.execute(shared.id, {
      action: "add",
      kind: "todo",
      text: "直接调用忽略伪造 group",
      group: { groupId: otherGroup.id, name: otherGroup.name, hop: 0, requester: { kind: "user", id: owner.id, name: "owner" }, byOwner: true },
      groupId: otherGroup.id,
    });
    assert.equal((await employee.findTask(directUntrusted.value.id))!.group?.groupId, group.id, "employee.execute ignores untrusted a.group/a.groupId");
    assert.equal((await employee.findTask(directUntrusted.value.id))!.group?.byOwner, false);

    assert.equal(changedGroups.filter((gid) => gid === group.id).length, 4, "group_changed fires for each spawned task (3 batch + 1 direct)");
    const dbGroupRows = await store.employeeGroupTasks(group.id);
    const board = await engine.groups.tasks(requester, group.id);
    const boardIds = new Set(board.members.flatMap((m) => m.tasks.map((t) => t.id)));
    const search = await engine.groups.searchTasks(requester, group.id, "需求");
    const searchIds = new Set(search.hits.map((item) => item.id));

    for (const sid of spawnedIds) {
      const child = (await employee.findTask(sid))!;
      assert.deepEqual(child.group, {
        groupId: group.id,
        name: group.name,
        hop: 2,
        requester: { kind: "user", id: requester.id, name: "requester" },
        byOwner: false,
        sourceSeqs: [7, 11],
      }, "spawned task inherits parent group metadata verbatim and ignores untrusted args");
      assert(dbGroupRows.some((r) => r.id === sid), "employee_tasks.group_id is populated");
      assert(boardIds.has(sid), "visible in groups.tasks");
      assert(searchIds.has(sid), "visible in groups.searchTasks");
      const detail = await engine.groups.task(requester, group.id, employee.employeeId, sid);
      assert.equal(detail.canControl, true, "non-owner requester retains control of spawned tasks");
      // Parent task can inspect spawned child
      const inspected = await parentTools.execute({ id: `inspect-${sid}`, name: "employee_task_inspect", arguments: { taskId: sid } }, model);
      assert.equal(inspected.value.taskId, sid);
    }

    // Non-owner privilege preservation in spawned subtask session: guestRequest() returns requester and memory_* is blocked
    const childWork = await store.newSession({ employeeId: employee.employeeId, taskId: spawnedIds[0], ownerId: owner.id, cwd: process.cwd() });
    const childTools = await Tools.create(engine, childWork, config, new AbortController().signal, () => {});
    assert.equal((await childTools.guestRequest())?.id, requester.id);
    // Keep the same cache prefix. Permission is enforced when executing each tool.
    const childMemory = (await childTools.definitions(model)).filter(t => t.name.startsWith("memory_"));
    assert.deepEqual(childMemory.map(t => t.name).sort(), ["memory_manage", "memory_propose", "memory_search"]);
    await assert.rejects(
      childTools.execute({ id: "mem-confirm", name: "memory_manage", arguments: { request: { command: "confirm", memoryId: "pending" } } }, model),
      /长期记忆仅归属用户可用/,
    );
    await assert.rejects(
      childTools.execute({ id: "mem-propose", name: "memory_propose", arguments: { claim: "escalate", memoryKind: "environment" } }, model),
      /Tool unavailable in this scene|长期记忆仅归属用户可用/,
    );
    await assert.rejects(
      childTools.execute({ id: "mem-search", name: "memory_search", arguments: { query: "test" } }, model),
      /Tool unavailable in this scene|长期记忆仅归属用户可用/,
    );

    // Cross-group / personal parentTaskId rejected from running group task and from group chat (even by owner)
    await assert.rejects(
      parentTools.execute({ id: "cross-priv", name: "employee_task_create", arguments: { instructions: "跨范围建链", parentTaskId: "task-private" } }, model),
      /前置任务不属于本群/,
    );
    await assert.rejects(
      parentTools.execute({ id: "cross-grp", name: "employee_task_create", arguments: { instructions: "跨群建链", parentTaskId: "task-other-group" } }, model),
      /前置任务不属于本群/,
    );
    let resolveSession!: (id: string) => void;
    const delivered = new Promise<string>(resolve => { resolveSession = resolve; });
    engine.providers.chat = async (_model, system) => {
      if (system === GROUP_INTENT_SYSTEM) {
        return { role: "assistant", calls: [{ id: "gi", name: "judge_intent", arguments: { intent: "work", teamwork: false, reason: "创建新请求" } }] };
      }
      return { role: "assistant", text: "ok" };
    };
    engine.submitChat = async (session, message) => { await store.append(session, message); resolveSession(session); };
    await engine.groups.send(owner, group.id, { text: "@热心市民小周 请创建新请求" });
    const groupChat = await store.session(await delivered);
    const ownerGroupTools = await Tools.create(engine, groupChat, config, new AbortController().signal, () => {});
    await assert.rejects(
      ownerGroupTools.execute({ id: "owner-cross", name: "employee_task_create", arguments: { instructions: "群主跨群建链", parentTaskId: "task-private" } }, model),
      /前置任务不属于本群/,
    );
    await assert.rejects(
      ownerGroupTools.execute({ id: "owner-fallback", name: "employee_task_create", arguments: { instructions: "再次尝试" } }, model),
      /不能另建任务/,
    );

    // employee_status (list) is scoped to current group in both group chat and running group task
    const listFromTask = await parentTools.execute({ id: "list-task", name: "employee_status", arguments: {} }, model);
    assert(listFromTask.value.tasks.every((item: any) => !["task-private", "task-other-group"].includes(item.id)));
    assert(spawnedIds.every((sid) => listFromTask.value.tasks.some((item: any) => item.id === sid)));
    await assert.rejects(
      parentTools.execute({ id: "list-priv", name: "employee_status", arguments: { taskId: "task-private" } }, model),
      /不属于当前群聊/,
    );
    const listFromChat = await ownerGroupTools.execute({ id: "list-chat", name: "employee_status", arguments: {} }, model);
    assert(listFromChat.value.tasks.every((item: any) => !["task-private", "task-other-group"].includes(item.id)));

    // Personal DM and running personal task keep group === undefined and ignore untrusted group/groupId args
    const dmSession = await employee.chat(owner.id);
    await store.append(dmSession.id, { role: "user", text: "私聊派单" });
    const dmTools = await Tools.create(engine, dmSession, config, new AbortController().signal, () => {});
    const dmCreated = await dmTools.execute(
      { id: "dm-add", name: "employee_task_create", arguments: { instructions: "私聊新任务", dedupeKey: "req-2" } },
      model,
    );
    const dmTask = (await employee.findTask(dmCreated.value.id))!;
    assert.equal(dmTask.group, undefined, "personal DM task never leaks into a group");
    assert.equal((await store.employeeGroupTasks(group.id)).some((r) => r.id === dmTask.id), false);
    const dmDirectUntrusted = await employee.execute("", {
      action: "add",
      kind: "todo",
      text: "私聊直接调用忽略伪造 group",
      group: { groupId: group.id, name: group.name, hop: 0, requester: { kind: "user", id: owner.id, name: "owner" }, byOwner: true },
      groupId: group.id,
    });
    assert.equal((await employee.findTask(dmDirectUntrusted.value.id))!.group, undefined);

    const personalWork = await store.newSession({ employeeId: employee.employeeId, taskId: "task-private", ownerId: owner.id, cwd: process.cwd() });
    await employee.update((state) => { Object.assign(employee.task(state, "task-private"), { status: "running", workSession: personalWork.id }); });
    employee.busy.set("task-private", { computer: false, session: personalWork.id });
    const personalTools = await Tools.create(engine, personalWork, config, new AbortController().signal, () => {});
    assert.deepEqual(childMemory, (await personalTools.definitions(model)).filter(t => t.name.startsWith("memory_")));
    const personalChild = await personalTools.execute(
      { id: "priv-spawn", name: "employee_task_create", arguments: { instructions: "私聊子任务" } },
      model,
    );
    assert.equal((await employee.findTask(personalChild.value.id))!.group, undefined, "running personal task spawns personal tasks only");
  } finally { employee.busy.clear(); await close(); }
});

test("group phase delivery stays scoped: writable members can accept only the exact revision without private refs", async () => {
  const { store, engine, employee, group, shared, close } = await fixture();
  try {
    let version = "";
    const work = await store.newSession({employeeId:employee.employeeId,taskId:shared.id,asyncCoordinator:true});
    await employee.update(state => {
      const t = employee.task(state,shared.id);
      t.status = "running"; t.workSession = work.id;
      t.interimDelivery = makeInterim(t,{facts:[{text:"一项样本已确认",refs:["main#123"]}],limits:["另一项尚未核实"]},Date.now());
      version = t.interimDelivery.version;
    });
    const card = (await engine.groups.tasks(requester,group.id)).members[0].tasks.find(t => t.id === shared.id) as any;
    assert.equal(card.interimDelivery.version,version);
    assert.equal(card.interimDelivery.facts[0].refs,undefined);
    assert.equal(card.interimDelivery.session,undefined);
    const accept = (user: typeof owner, text: string) => engine.groups.controlTask(user,group.id,employee.employeeId,shared.id,{action:"accept_interim",text});
    await assert.rejects(accept(viewer,version),{statusCode:403});
    await assert.rejects(accept(requester,"stale"),/过期/);
    // A previously stored offer on an old, foreign or phase session is historical
    // only. The owner and group requester cannot see an actionable card or stop execution.
    for (const override of [{asyncCoordinator:false}, {taskId:"other"}, {employeeId:"other"}, {phaseRole:"code_agent" as const}, {relayComputer:true}]) {
      await store.saveSession({...work, ...override});
      for (const u of [owner,requester]) {
        assert.equal((await engine.groups.task(u,group.id,employee.employeeId,shared.id)).interimDelivery,undefined);
        assert.equal((await engine.groups.tasks(u,group.id)).members[0].tasks.find(t=>t.id===shared.id)?.interimDelivery,undefined);
      }
      assert.equal((await employee.taskDetail(shared.id))?.interimDelivery,undefined);
      await assert.rejects(accept(requester,version),/过期/);
      assert.equal((await employee.findTask(shared.id))!.status,"running");
    }
    await store.saveSession(work);
    await accept(member,version);
    await store.saveSession({...work,asyncCoordinator:false});
    assert.equal((await accept(requester,version)).duplicate,true, "previous acceptance remains an idempotent receipt");
    assert.equal((await employee.taskDetail(shared.id))?.acceptedInterim,version);
    assert.equal((await employee.findTask(shared.id))!.deliveryQuality,"partial");
    assert.equal((await employee.findTask("task-private"))!.status,"waiting");
  } finally { await close(); }
});

test("group option clicks bind the current question and retain existing viewer restrictions", async () => {
  const {engine,employee,group,shared,close} = await fixture();
  try {
    await employee.update(state => {
      const task=employee.task(state,shared.id);
      task.waitingAssist={kind:"choice",capturedAt:123,options:[{label:"继续当前任务",value:"continue_on_base"}]};
    });
    const task=await engine.groups.task(member,group.id,employee.employeeId,shared.id);
    const {assistChoicePayload}=await import("../shared/task-assist");
    const assistChoice=assistChoicePayload({ ...task, id: task.id },{selectedOptions:[0]});
    const input={action:"answer",text:"ignored_label",assistChoice};
    await assert.rejects(engine.groups.controlTask(viewer,group.id,employee.employeeId,shared.id,input),{statusCode:403});
    await engine.groups.controlTask(member,group.id,employee.employeeId,shared.id,input);
    const result=(await employee.findTask(shared.id))!;
    assert.match(result.answer!,/答：继续当前任务$/);
    assert.equal(result.lastAssistChoice!.options[0].key,"continue_on_base");
    assert.equal(result.status,"queued");
  } finally { await close(); }
});

test("group draft access checks current membership, role, task and source retirement on every read", async () => {
  const { engine, store, employee, group, shared, close } = await fixture();
  try {
    const { saveDeliveryVersion } = await import("../server/core/delivery-versions");
    const saved = await employee.update(async state =>
      saveDeliveryVersion(store, employee.employeeId, employee.task(state, shared.id), "历史草稿正文", "gaps"));
    const id = saved!.version.id;
    const read = (user: typeof member, task = shared.id) =>
      engine.groups.deliveryVersion(user, group.id, employee.employeeId, task, id);
    assert.deepEqual(await read(member), { id, text: "历史草稿正文" });
    const detail = await engine.groups.task(member, group.id, employee.employeeId, shared.id);
    assert(!JSON.stringify(detail).includes("历史草稿正文"));
    assert.equal(detail.deliveryVersions[0].id, id);
    assert.equal((await engine.groups.task(viewer, group.id, employee.employeeId, shared.id)).deliveryVersions, undefined);
    await assert.rejects(read(viewer), { statusCode: 403 });
    await assert.rejects(read({ id: "not-a-member", role: "admin" }), /群聊不存在/);
    await assert.rejects(read(member, "task-private"), { statusCode: 404 });
    assert.equal(await employee.deliveryVersion("task-private", id), undefined);
    await store.save("retired-session-context", shared.workSession!, { generation: "new", ids: [], sources: [] });
    await assert.rejects(read(member), { statusCode: 404 });
  } finally { await close(); }
});

test("stopped non-schedule group task is terminal: opens new retry frame without overwriting plan/answer, rejects in-place resume, while paused schedule template still stays manageable", async () => {
  const { store, engine, employee, group, shared, close } = await fixture();
  try {
    const config = await engine.config(), model = await engine.catalog.resolve(config, "fixture/model");
    const intentQueue = [
      { intent: "work", teamwork: false, reason: "已停止任务改方向重核并增新重点，需开新任务帧" },
      { intent: "manage", teamwork: false, reason: "即使分类器误判为 manage，对已停止非定时任务宿主也须放行 work 建新帧" },
      { intent: "manage", teamwork: false, reason: "非显式话题推断到已停止任务时，宿主流转为 terminal 降级 work" },
      { intent: "work", teamwork: false, reason: "周期定时模板即使传 work 也保持 manage 恢复与长期补充" },
    ];
    engine.providers.chat = async (_model, system) => {
      if (system === GROUP_INTENT_SYSTEM) {
        return { role: "assistant", calls: [{ id: "gi", name: "judge_intent", arguments: intentQueue.shift()! }] };
      }
      return { role: "assistant", text: "ok" };
    };
    let delivered: (() => void) | undefined;
    engine.submitChat = async (session, message) => { await store.append(session, message); delivered?.(); };
    const sendInGroup = async (user: typeof owner, text: string, topicTaskId?: string) => {
      const sent = new Promise<void>(resolve => { delivered = resolve; });
      await engine.groups.send(user, group.id, { text: "@热心市民小周 " + text, ...(topicTaskId ? { topicTaskId } : {}) });
      await sent;
    };

    const originalPlan = [
      { content: "FM27 全页签快扫", status: "completed" as const },
      { content: "NBA2K26 全页签快扫", status: "completed" as const },
    ];
    const originalBaseline = originalPlan.map((s) => s.content);
    await employee.update((state) => {
      Object.assign(employee.task(state, shared.id), {
        status: "stopped",
        plan: structuredClone(originalPlan),
        baselinePlan: [...originalBaseline],
        answer: "原任务结论与上下文",
        result: "用户停止：续做前核对外部操作，不要重放。",
      });
    });

    // 1. Explicit topic on stopped non-template task with intent="work" -> mode="work" -> spawns new retry frame.
    await sendInGroup(owner, "重要转折：上次 5 条重核，并新增 overview 页卡片全量走查", shared.id);
    const session = await store.session((await engine.groups.get(group.id))!.memberSessions[employee.employeeId]);
    const req1 = (await store.lastMessage(session.id, "user"))!;
    assert.equal(req1.group?.dispatch?.mode, "work", "stopped non-template task must enter mode=work");
    assert.equal(req1.group?.dispatch?.taskId, shared.id);

    const tools = await Tools.create(engine, session, config, new AbortController().signal, () => {});
    try {
      const created = await tools.execute({
        id: "new-frame",
        name: "employee_task_create",
        arguments: {
          instructions: "重核上次 5 条并逐张走查 overview 卡片",
          parentTaskId: shared.id,
          relation: "retry",
        },
      }, model);
      const childId = created.value.id as string;
      assert.ok(childId && childId !== shared.id, "must create a new task frame");
      const child = (await employee.findTask(childId))!;
      assert.equal(child.retryOf, shared.id);
      assert.equal(child.edgeKind, "retry");
      assert.equal(child.chainSeq, 2);
      assert.deepEqual(child.plan, []);

      const preserved = (await employee.findTask(shared.id))!;
      assert.equal(preserved.status, "stopped", "original stopped task remains untouched");
      assert.deepEqual(preserved.plan, originalPlan, "original stopped task plan is preserved");
      assert.deepEqual(preserved.baselinePlan, originalBaseline, "original stopped task baselinePlan is preserved");
      assert.equal(preserved.answer, "原任务结论与上下文", "original stopped task answer is preserved");

      // 2. Even if classifier returns intent="manage" on explicit stopped topic, host forces mode="work" and rejects resume.
      await sendInGroup(owner, "继续把刚才停掉的原任务跑完", shared.id);
      const req2 = (await store.lastMessage(session.id, "user"))!;
      assert.equal(req2.group?.dispatch?.mode, "work", "stopped non-template task never enters manage mode");
      assert.equal(req2.group?.dispatch?.taskId, shared.id);
      await assert.rejects(
        tools.execute({ id: "bad-resume-bare", name: "employee_task_manage", arguments: { taskId: shared.id, request: { command: "resume" } } }, model),
        /未授权修改已有任务/,
      );
      await assert.rejects(
        tools.execute({ id: "bad-resume-sup", name: "employee_task_manage", arguments: { taskId: shared.id, request: { command: "resume", supplement: "覆盖原任务" } } }, model),
        /未授权修改已有任务/,
      );

      // 3. Direct control API also rejects both bare resume and supplement resume on stopped non-template tasks.
      await assert.rejects(employee.control({ action: "resume", id: shared.id }), /已停止的任务不可原地恢复/);
      await assert.rejects(employee.control({ action: "resume", id: shared.id, text: "覆盖" }), /已停止的任务不可原地恢复/);

      // 4. Unbound recentWork pointing to a stopped task degrades intent="manage" to terminal work without deadlock.
      await employee.updateTask(childId, (t) => { t.status = "stopped"; });
      await sendInGroup(owner, "再按新口径做一轮");
      const req3 = (await store.lastMessage(session.id, "user"))!;
      assert.equal(req3.group?.dispatch?.mode, "work");
      assert.equal(req3.group?.dispatch?.degradedFrom, "terminal");
      assert.match(req3.text || "", /前序任务已结项\/停止\/取消\/封存/);

      // 5. Paused recurring schedule template (status=stopped) still stays mode="manage" and accepts resume + supplement.
      const tpl: Task = {
        id: "task-sched-tpl",
        text: "每日巡检",
        status: "stopped",
        createdAt: 2,
        profile: "lightweight",
        cwd: process.cwd(),
        owner: { token: "", name: "owner" },
        schedule: { dueAt: Date.now() + 3600_000, repeat: { kind: "daily", time: "09:00" }, request: "每天早上9点巡检" },
        group: { groupId: group.id, name: group.name, hop: 0, requester: { kind: "user", id: owner.id, name: "owner" }, byOwner: true },
      };
      await employee.update((state) => { state.tasks.push(tpl); });
      await sendInGroup(owner, "恢复这个定时并补充检查项", tpl.id);
      const tplReq = (await store.lastMessage(session.id, "user"))!;
      assert.equal(tplReq.group?.dispatch?.mode, "manage", "paused recurring schedule template must remain in manage mode");
      await tools.execute({ id: "tpl-resume", name: "employee_task_manage", arguments: { taskId: tpl.id, request: { command: "resume", supplement: "增加慢查询核对" } } }, model);
      const updatedTpl = (await employee.findTask(tpl.id))!;
      assert.equal(updatedTpl.status, "deferred");
      assert.ok(updatedTpl.scheduleSupplements?.some((s) => s.includes("增加慢查询核对")));
    } finally {
      await tools.close();
    }
  } finally { await close(); }
});
