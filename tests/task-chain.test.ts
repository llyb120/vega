import { workerOwner } from "./worker-fixture";
import { test } from "node:test";
import assert from "node:assert/strict";
import { chainAncestors, chainTasks, flattenChainTree, groupTasksByChain, isBranchedChain, resolveChainTitle } from "../shared/task-chain";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { GROUP_INTENT_SYSTEM } from "../server/core/group-dispatch";

test("flattenChainTree, chainAncestors and groupTasksByChain handle linear, branched and deleted nodes", () => {
  const tasks = [
    { id: "t1", chainId: "ch1", chainSeq: 1, text: "初版方案", status: "done", createdAt: 10 },
    { id: "t2", chainId: "ch1", chainSeq: 2, parentId: "t1", edgeKind: "follow_up" as const, text: "方向A", status: "cancelled", createdAt: 20 },
    { id: "t3", chainId: "ch1", chainSeq: 3, parentId: "t1", retryOf: "t2", edgeKind: "retry" as const, text: "方向B重做", status: "done", createdAt: 30 },
    { id: "t4", chainId: "ch1", chainSeq: 4, parentId: "t3", edgeKind: "follow_up" as const, text: "导出演示", status: "running", createdAt: 40 },
    { id: "solo", text: "独立任务", status: "done", createdAt: 50 },
  ];
  assert.deepEqual(chainTasks(tasks, "ch1").map((t) => t.id), ["t1", "t2", "t3", "t4"]);
  assert.deepEqual(chainAncestors(tasks, "t4").map((t) => t.id), ["t1", "t3"]);
  const nodes = flattenChainTree(chainTasks(tasks, "ch1"));
  assert.equal(isBranchedChain(nodes), true);
  assert.deepEqual(nodes.map((n) => [n.id, n.depth, n.retryOfSeq]), [
    ["t1", 0, undefined],
    ["t2", 1, undefined],
    ["t3", 1, 2],
    ["t4", 2, undefined],
  ]);

  const activeGroups = groupTasksByChain([tasks[3]], tasks);
  assert.equal(activeGroups.length, 1);
  assert.equal(activeGroups[0].kind, "chain");
  if (activeGroups[0].kind === "chain") {
    assert.equal(activeGroups[0].headTask.id, "t4");
    assert.equal(activeGroups[0].count, 4);
    assert.equal(activeGroups[0].branchCount, 2);
    assert.equal(activeGroups[0].hasActive, true);
  }

  const reviewChain = [tasks[0], { ...tasks[3], status: "review_paused" }];
  const paused = groupTasksByChain(reviewChain, reviewChain)[0];
  assert(paused.kind === "chain" && paused.hasActive && !paused.hasAttention);
  assert.equal(paused.headTask.id, "t4");

  // Missing intermediate parent renders placeholder without breaking sibling hierarchy
  const missingParent = flattenChainTree([tasks[0], tasks[3]]);
  assert.equal(missingParent.some((n) => n.id === "t3" && n.missing), true);
  const childOfMissing = missingParent.find((n) => n.id === "t4");
  assert.equal(childOfMissing?.depth, 1);
});

test("groups route single-employee #taskRefs directly without narrator and aggregate chain messages in topicRows", async () => {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  try {
    const owner = { id: "u1", role: "operator" };
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", owner.id, "alice", "unused", owner.role, 0, Date.now(), 0);
    await store.put("config", { scenes: { lightweight: ["p/m"] }, provider: { p: { api: "openai-completions", baseURL: "https://unused.test", models: { m: { limit: { context: 128000, output: 8192 } } } } } });
    const emp = await engine.employee.for((await engine.employee.create({ name: "小A" }, owner.id)).id);
    const other = await engine.employee.for((await engine.employee.create({ name: "小B" }, owner.id)).id);
    const group = await engine.groups.create(owner, { name: "链群", employees: [emp.employeeId, other.employeeId] });

    const created1 = await emp.execute("", { action: "add", kind: "todo", text: "第一版" });
    await emp.update((s) => {
      const t = emp.task(s, created1.value.id);
      t.status = "done";
      t.group = { groupId: group.id, name: group.name, hop: 0, requester: { kind: "user", id: owner.id, name: "alice" }, byOwner: true };
    });
    const created2 = await emp.execute("", { action: "add", kind: "todo", text: "第二版", parentTaskId: created1.value.id, relation: "follow_up" });
    await emp.update((s) => {
      emp.task(s, created2.value.id).group = { groupId: group.id, name: group.name, hop: 0, requester: { kind: "user", id: owner.id, name: "alice" }, byOwner: true };
    });

    const liveGroup = (await engine.groups.get(group.id))!;
    await store.append(liveGroup.session, { role: "assistant", text: "第一版交付", delivery: true, topicTaskId: created1.value.id, tasks: [{ id: created1.value.id, title: "第一版", status: "done" }] });
    await store.append(liveGroup.session, { role: "assistant", text: "第二版进度", progress: true, topicTaskId: created2.value.id, tasks: [{ id: created2.value.id, title: "第二版", status: "queued" }] });

    const topicMsgs = await engine.groups.topicMessages(liveGroup, created1.value.id);
    assert.equal(topicMsgs.length, 2, "topic collects messages across the entire task chain");
    const detail = await engine.groups.task(owner, group.id, emp.employeeId, created2.value.id);
    assert.equal(detail.chainId, created2.value.chainId);
    assert.equal(detail.parentId, created1.value.id);
    assert.equal(detail.chainSeq, 2);

    let routedTo = "";
    engine.providers.chat = async (_model, system, msgs) => {
      if (system === GROUP_INTENT_SYSTEM) {
        return { role: "assistant", calls: [{ id: "gi", name: "judge_intent", arguments: { intent: "work", teamwork: false, reason: "follow_up" } }] };
      }
      routedTo = msgs.findLast((m) => m.role === "user")?.text || "";
      return { role: "assistant", text: "收到引用" };
    };
    const sent = await engine.groups.send(owner, group.id, {
      text: "请帮我改一下这个交付",
      taskRefs: [{ id: created1.value.id, intent: "follow_up" }, { id: "non-existent" }],
    });
    for (let i = 0; i < 40 && !routedTo; i++) await new Promise((r) => setTimeout(r, 15));
    const saved = await store.message(liveGroup.session, sent.seq!);
    assert.equal(saved?.taskRefs?.length, 1);
    assert.equal(saved?.taskRefs?.[0].id, created1.value.id);
    assert.equal(saved?.taskRefs?.[0].intent, "follow_up");
    assert.match(routedTo, /本次 # 显式引用任务/);
  } finally {
    await engine.close();
    await store.close();
  }
});

test("task chain continues as a retry branch when a cancelled task in the chain was sealed, without reviving the sealed node", async () => {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  try {
    await store.put("config", {
      scenes: { lightweight: ["p/m"], coding: ["p/m"], computer: ["p/m"] },
      model: "p/m",
      provider: { p: { api: "openai-completions", baseURL: "https://unused.test", models: { m: { limit: { context: 128000, output: 8192 } } } } },
    });
    await workerOwner(store, "admin");
    const emp = await engine.employee.for((await engine.employee.create({ name: "校准助手" }, "admin")).id);

    // 1. Chain: t1(done) -> t2(cancelled -> sealed)
    const t1 = await emp.execute("", { action: "add", kind: "todo", text: "第一轮按设计稿校准" });
    await emp.update((s) => { emp.task(s, t1.value.id).status = "done"; });
    const t2 = await emp.execute("", { action: "add", kind: "todo", text: "第二轮校准", parentTaskId: t1.value.id, relation: "follow_up" });
    await emp.update((s) => { emp.task(s, t2.value.id).status = "cancelled"; });
    await emp.control({ action: "seal", id: t2.value.id, manual: true });
    assert.equal(emp.task(await emp.state(), t2.value.id).status, "sealed");
    assert.equal(emp.task(await emp.state(), t2.value.id).sealedFrom, "cancelled");

    // Sealed node itself still cannot be resumed or redispatched
    await assert.rejects(emp.control({ action: "resume", id: t2.value.id }), /封存/);
    await assert.rejects(emp.control({ action: "redispatch", id: t2.value.id, confirmed: true }), /封存/);

    // Continuing via parentTaskId=t2 (retry or default) attaches t3 under non-sealed ancestor t1 in the SAME chain
    const t3 = await emp.execute("", { action: "add", kind: "todo", text: "重新按设计稿校准", parentTaskId: t2.value.id, relation: "retry" });
    assert.equal(t3.value.chainId, t2.value.chainId);
    assert.equal(t3.value.parentId, t1.value.id);
    assert.equal(t3.value.edgeKind, "retry");
    assert.equal(t3.value.retryOf, t2.value.id);
    assert.equal(t3.value.chainSeq, 3);
    assert.equal(emp.task(await emp.state(), t2.value.id).status, "sealed", "sealed node remains untouched and sealed");

    // 2. Root task cancelled -> sealed: retrying creates a sibling root inside the same chain
    const rootCancelled = await emp.execute("", { action: "add", kind: "todo", text: "单节点校准任务" });
    await emp.update((s) => { emp.task(s, rootCancelled.value.id).status = "cancelled"; });
    await emp.control({ action: "seal", id: rootCancelled.value.id, manual: true });
    const retriedRoot = await emp.execute("", { action: "add", kind: "todo", text: "重开校准任务", parentTaskId: rootCancelled.value.id, relation: "retry" });
    const stateAfterRoot = await emp.state();
    assert.ok(retriedRoot.value.chainId);
    assert.equal(retriedRoot.value.chainId, emp.task(stateAfterRoot, rootCancelled.value.id).chainId);
    assert.equal(retriedRoot.value.parentId, undefined);
    assert.equal(retriedRoot.value.edgeKind, "retry");
    assert.equal(retriedRoot.value.retryOf, rootCancelled.value.id);
    assert.equal(retriedRoot.value.chainSeq, 2);
    assert.equal(emp.task(stateAfterRoot, rootCancelled.value.id).status, "sealed");

    // 3. Standalone done -> sealed task still rejects follow_up
    const doneSealed = await emp.execute("", { action: "add", kind: "todo", text: "已封存的完成任务" });
    await emp.update((s) => { emp.task(s, doneSealed.value.id).status = "done"; });
    await emp.control({ action: "seal", id: doneSealed.value.id, manual: true });
    await assert.rejects(
      emp.execute("", { action: "add", kind: "todo", text: "试图 follow_up", parentTaskId: doneSealed.value.id, relation: "follow_up" }),
      /封存/,
    );

    // 4. Chat focusedGuidance for a sealed node in a chain guides continuing via retry inside the chain (never "尚未完结")
    const chat = await emp.chat("admin");
    let promptSeen = "";
    engine.providers.chat = async (_model, _sys, msgs) => {
      promptSeen = msgs.map((m) => String(m.text || "")).join("\n");
      return { role: "assistant", text: "好的" };
    };
    await engine.run(chat.id, {
      role: "user",
      text: "请继续，重新根据设计稿进行校准",
      taskRefs: [{ id: t2.value.id, title: "第二轮校准" }],
    });
    assert(!promptSeen.includes("该任务尚未完结"), "sealed task must never be guided as unfinished");
    assert(promptSeen.includes(`parentTaskId="${t2.value.id}", relation="retry"`), `expected chain retry guidance, got: ${promptSeen}`);
    assert(promptSeen.includes(t1.value.id), "guidance should mention the non-sealed ancestor in the chain");
    assert(promptSeen.includes(`"sealedFrom":"cancelled"`), "chain context should expose sealedFrom");

    // 5. The current frame owns the branch decision. History alone cannot authorize reusing an archived branch.
    let launchedPrompt = "";
    engine.providers.chat = async (_model, _sys, msgs) => {
      launchedPrompt = msgs.map((m) => String(m.text || "")).join("\n");
      return { role: "assistant", text: "done" };
    };
    await emp.update((s) => { emp.task(s, t3.value.id).status = "running"; });
    const t3Task = emp.task(await emp.state(), t3.value.id);
    emp.busy.set(t3Task.id, { computer: false, session: "" });
    await emp.run(t3Task);
    assert.match(launchedPrompt, /历史 Git 分支只作参考.*不检查或复活历史帧的已归档分支/s);
    assert.match(launchedPrompt, /先用显式 refspec fetch.*拉取失败不得沿用过期本地引用.*正常更新安全同步/);
    assert.match(launchedPrompt, /非快进重建.*task_ask_user.*确认以哪一侧为准/);
    assert.match(launchedPrompt, /严禁把多人共享的开发\/集成\/联调\/测试分支.*作为切出基线或反向合入功能分支/);
    assert.match(launchedPrompt, /最终交付报告（正文与 task_complete\.summary）须明确给出交付分支名/);
    const { specialistSystemPrompt } = await import("../server/core/agent-phase");
    assert.match(specialistSystemPrompt("code_agent"), /修改已有分支.*先用显式 refspec fetch 核对远端更新.*正常更新安全同步至最新再改/);
    assert.match(specialistSystemPrompt("code_agent"), /优先复用前置任务的原功能分支/);
    assert.match(specialistSystemPrompt("code_agent"), /严禁把多人共享的开发\/集成\/联调\/测试分支.*作为功能分支的切出基线/);
    assert.match(specialistSystemPrompt("code_agent"), /明确写明交付分支名/);
    assert.match(specialistSystemPrompt("ui_polish_agent"), /修改已有分支.*先用显式 refspec fetch 核对远端更新.*正常更新安全同步至最新再改/);
    assert.match(specialistSystemPrompt("ui_polish_agent"), /优先复用原功能分支/);
    assert.match(specialistSystemPrompt("ui_polish_agent"), /明确写明交付分支名/);
    const { CODING_RULES, EMPLOYEE_TASK_RULES } = await import("../server/core/prompt");
    assert.match(CODING_RULES, /最终报告须明确给出交付分支名/);
    assert.match(EMPLOYEE_TASK_RULES, /最终报告正文与 task_complete\.summary 均须明确给出交付分支名/);
    const { employeeTools } = await import("../server/core/public-tools");
    const completeTool = employeeTools({ kind: "task", computer: false, member: false }).find((t) => t.name === "task_complete");
    assert(completeTool, "task_complete tool should exist");
    assert.match(completeTool.description, /最终报告正文与 summary 均须明确写明交付分支名/);
    assert.match((completeTool.parameters as any).properties.summary.description, /有交付的代码分支须写明分支名/);
  } finally {
    await engine.close();
    await store.close();
  }
});

test("unified chainTitle propagates across chain creation, task_progress updates, update/rename_chain, and group views", async () => {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  try {
    const owner = { id: "u1", role: "operator" };
    const member = { id: "u2", role: "operator" };
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", owner.id, "alice", "unused", owner.role, 0, Date.now(), 0);
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", member.id, "bob", "unused", member.role, 0, Date.now(), 0);
    const emp = await engine.employee.for((await engine.employee.create({ name: "开发助手" }, owner.id)).id);
    const group = await engine.groups.create(owner, { name: "需求群", users: [member.id], employees: [emp.employeeId] });

    // 1. Root task created with chainTitle; follow-up inherits automatically
    const t1 = await emp.execute("", { action: "add", kind: "todo", text: "初版筛选器实现", title: "筛选器初版", chainTitle: "PC情报详情页筛选器" });
    await emp.update((s) => {
      const task = emp.task(s, t1.value.id);
      task.status = "done";
      task.group = { groupId: group.id, name: group.name, hop: 0, requester: { kind: "user", id: owner.id, name: "alice" }, byOwner: true };
    });
    const t2 = await emp.execute("", { action: "add", kind: "todo", text: "修复筛选器埋点", title: "埋点修复", parentTaskId: t1.value.id, relation: "follow_up" });
    assert.equal(t2.value.chainTitle, "PC情报详情页筛选器");
    await emp.update((s) => {
      const task = emp.task(s, t2.value.id);
      task.status = "running";
      task.group = { groupId: group.id, name: group.name, hop: 0, requester: { kind: "user", id: owner.id, name: "alice" }, byOwner: true };
    });

    // 2. While t2 executes, calling task_progress(chainTitle=...) unifies the whole chain (including already-done t1)
    emp.busy.set(t2.value.id, { computer: false, session: "s-run" });
    await emp.execute(t2.value.id, { action: "progress", text: "已定位埋点配置", chainTitle: "详情页筛选器与埋点改造" });
    emp.busy.delete(t2.value.id);
    const afterProgress = await emp.state();
    assert.equal(emp.task(afterProgress, t1.value.id).chainTitle, "详情页筛选器与埋点改造");
    assert.equal(emp.task(afterProgress, t2.value.id).chainTitle, "详情页筛选器与埋点改造");

    // 3. Creating t3 with a refined chainTitle updates t1, t2 and t3 together
    await emp.update((s) => { emp.task(s, t2.value.id).status = "done"; });
    const t3 = await emp.execute("", { action: "add", kind: "todo", text: "跨页验收", parentTaskId: t2.value.id, relation: "follow_up", chainTitle: "PC情报筛选器全量改造" });
    await emp.update((s) => {
      emp.task(s, t3.value.id).group = { groupId: group.id, name: group.name, hop: 0, requester: { kind: "user", id: owner.id, name: "alice" }, byOwner: true };
    });
    const afterT3 = await emp.state();
    for (const tid of [t1.value.id, t2.value.id, t3.value.id]) {
      assert.equal(emp.task(afterT3, tid).chainTitle, "PC情报筛选器全量改造");
    }

    // 4. Updating chainTitle-only on an ended task succeeds and syncs all chain nodes
    await emp.execute("", { action: "update", id: t1.value.id, chainTitle: "筛选器最终统一名" });
    const afterUpdate = await emp.state();
    for (const tid of [t1.value.id, t2.value.id, t3.value.id]) {
      assert.equal(emp.task(afterUpdate, tid).chainTitle, "筛选器最终统一名");
    }

    // 5. Group controlTask(rename_chain) works even while running, and non-owner members receive chainTitle & title
    await emp.update((s) => { emp.task(s, t3.value.id).status = "running"; });
    emp.busy.set(t3.value.id, { computer: false, session: "s-run-3" });
    const renamed = await engine.groups.controlTask(owner, group.id, emp.employeeId, t3.value.id, { action: "rename_chain", chainTitle: "手动统一需求名" });
    emp.busy.delete(t3.value.id);
    assert.equal(renamed.chainTitle, "手动统一需求名");
    const guestView = await engine.groups.tasks(member, group.id);
    const guestTasks = guestView.members[0].tasks;
    assert.equal(guestTasks.length, 3);
    assert.ok(guestTasks.every((task: any) => task.chainTitle === "手动统一需求名"), "non-owner group members see unified chainTitle");
    assert.equal(guestTasks.find((task: any) => task.id === t1.value.id)?.title, "筛选器初版", "non-owner group members see explicit title");
    assert.equal(resolveChainTitle(guestTasks as any), "手动统一需求名");
  } finally {
    await engine.close();
    await store.close();
  }
});
