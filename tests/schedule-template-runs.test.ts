import { test } from "node:test";
import { HostDeliveryGate } from "../server/core/host-delivery-gate";
import { Redactor } from "../server/core/util";
import assert from "node:assert/strict";
import { Store } from "../server/core/store";
import { Vault } from "../server/core/vault";
import {
  Employee,
  isScheduleTemplate,
  RECURRING_CHILD_MAX_BG_PARKS,
  RECURRING_CHILD_MAX_SPAWNS,
  RECURRING_MAX_CONSECUTIVE_HANDOFFS,
  SCHEDULE_SILENT_RUN_RETENTION,
} from "../server/core/employee";
import { TASK_BRIEF_KIND, loadTaskBrief, templateBriefKey, upsertTaskBriefNote } from "../server/core/phase-context";
import { projectScheduleDay } from "../shared/schedule-calendar";
import { beijingTimestamp } from "../shared/time";

function parseHandoffPayload(prompt: string): any {
  const marker = "[定时任务上轮交接]";
  const idx = prompt.indexOf(marker);
  assert.ok(idx >= 0, "prompt should contain [定时任务上轮交接]");
  const afterHeader = prompt.indexOf("\n", idx);
  assert.ok(afterHeader >= 0, "handoff header should end with newline");
  const jsonStart = afterHeader + 1;
  const jsonEnd = prompt.indexOf("\n", jsonStart);
  const raw = (jsonEnd >= 0 ? prompt.slice(jsonStart, jsonEnd) : prompt.slice(jsonStart)).trim();
  return JSON.parse(raw);
}

const MINUTE = 60_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(pred: () => boolean) {
  for (let i = 0; i < 120 && !pred(); i++) await sleep(10);
  assert.equal(pred(), true);
}

function gate() {
  let release = () => {};
  const promise = new Promise<void>((r) => { release = r; });
  return { promise, release };
}

async function makeHarness() {
  const store = await Store.open(":memory:");
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "owner", "owner", "unused", "operator", 0, Date.now(), 0);
  const prompts: string[] = [];
  const cancelled: string[] = [];
  const sessions: string[] = [];
  const taskIds: string[] = [];
  const employee = new Employee(store, new Vault(store), {
    run: async (session, prompt) => {
      sessions.push(session);
      prompts.push(prompt);
      const s = await store.session(session);
      if (s.taskId) taskIds.push(s.taskId);
    },
    cancel: (session) => { cancelled.push(session); },
    isRunning: () => false,
    emit: () => {},
    config: () => ({
      scenes: { lightweight: ["p/m"], coding: ["p/m"], computer: ["p/m"] },
      model: "p/m",
      scheduler: { globalSlots: 4, perEmployeeSlots: 4 },
    }),
  });
  employee.wake = () => {};
  // The fixture supplies a simulated runtime rather than Engine.run.
  // Route completion through the actual production host gate boundary.
  await employee.update(state=>{state.ownerId="owner";});
  const execute=employee.execute.bind(employee);
  employee.execute=async (...args:Parameters<typeof execute>)=>{
    if(args[0] && args[1].action==="complete" && !args[6]?.hostDeliveryGate){
      const task=await employee.findTask(args[0]);
      if(task?.workSession){
        const session=await store.session(task.workSession);
        args[6]={...args[6],hostDeliveryGate:new HostDeliveryGate(store,session,new AbortController().signal,new Redactor())};
      }
    }
    return execute(...args);
  };
  return {
    store,
    employee,
    prompts,
    cancelled,
    sessions,
    taskIds,
    async finish() {
      for (let i = 0; i < 80 && employee.busy.size; i++) await sleep(10);
      employee.close();
      await store.close();
    },
  };
}

test("each scheduled delivery uses host checks regardless of historical Bot review flags", async () => {
  const box = await makeHarness();
  try {
    const chat = await box.employee.chat("owner");
    await box.employee.update(s => { s.ownerId = "owner"; s.deliveryReviewEnabled = false; });
    const tpl = await box.employee.createSchedule({ title:"Synthetic check", text:"Report the fixture status",
      repeat:{ kind:"interval",everyMinutes:60 } }, {name:"owner"}, beijingTimestamp(2026,11,8,9,0));
    let asks = 0;
    const submissions: any[] = [];
    box.employee.runtime.run = async sid => {
      const session = await box.store.session(sid);
      box.taskIds.push(session.taskId!);
      const review = new HostDeliveryGate(box.store, session, new AbortController().signal, new Redactor());
      const answer = `Fixture report ${box.taskIds.length}`;
      const result = await box.employee.execute(session.taskId!, { action:"complete",text:answer,
        summary:answer,deliverableRef:[] },undefined,undefined,[],undefined,{hostDeliveryGate:review});
      submissions.push(result.value);
    };
    for (const [i,enabled] of [false,true].entries()) {
      await box.employee.updateProfile(p=>{p.deliveryReviewEnabled=enabled;});
      const due = (await box.employee.findTask(tpl.id))!.schedule!.dueAt;
      await box.employee.tick(due);
      await until(() => box.taskIds.length===i+1 && !box.employee.busy.size);
      const child = (await box.employee.findTask(box.taskIds[i]))!;
      assert.equal(submissions[i]?.ok,true, JSON.stringify(submissions[i]) || child.result || child.error);
      assert.equal(child.status,"done",child.result || child.error);
      assert.equal(child.hostAcceptance?.semantic,"not_performed");
      assert.equal(child.deliveryVersions?.at(-1)?.hostAcceptance?.semantic,"not_performed");
      assert.equal(asks,0);
    }
    const notices = async () => (await box.store.messages(chat.id)).filter(m => m.delivery && m.tasks?.some(t => box.taskIds.includes(t.id)));
    let entries = await notices();
    for (let i = 0; entries.length < 2 && i < 100; i++) { await sleep(10); entries = await notices(); }
    assert.equal(entries.length,2);
    assert(entries[0].delivery);
    assert(entries[1].delivery);
  } finally { await box.finish(); }
});

test("Option B lifecycle: fresh workSession per run, shared workspace, O(1) handoff, templateBrief seeding, silent vs delivered, and memory corroboration dedupe", async () => {
  const box = await makeHarness();
  try {
    const chat = await box.employee.chat("owner");
    const now = beijingTimestamp(2026, 11, 8, 9, 0);

    // Seed an unverified model-authored memory that will be recalled on recurring runs
    await box.employee.update((s) => {
      s.ownerId = "owner";
      s.memories = [
        {
          id: "mem-patrol",
          kind: "procedure",
          claim: "巡检脚本输出 alert-state.json 字典格式",
          scope: "global",
          scene: "any",
          status: "active",
          byUser: false,
          source: "model",
          createdAt: now - 1000,
          updatedAt: now - 1000,
          usefulness: 1,
          usedCount: 0,
        },
      ];
    });

    const created = await box.employee.createSchedule(
      {
        title: "每小时告警巡检",
        text: "检查 alert-state.json 与线上服务告警状态",
        repeat: { kind: "interval", everyMinutes: 60 },
      },
      { name: "owner" },
      now,
    );
    const tplId = created.id;

    // Seed template rolling task_brief notes (should copy notes ONLY, never phases)
    await upsertTaskBriefNote(box.store, templateBriefKey(tplId), {
      key: "state-schema",
      title: "状态文件结构",
      content: "alert-state.json 为 { alertId: { lastSentAt } } 字典对象",
    });

    let runNum = 0;
    box.employee.runtime.run = async (session, prompt) => {
      runNum++;
      box.sessions.push(session);
      box.prompts.push(prompt);
      const s = await box.store.session(session);
      const childId = s.taskId!;
      box.taskIds.push(childId);
      await box.employee.execute(childId, { action: "memory_resolve", resolveAction: "feedback", signal: "helpful", id: "mem-patrol" });
      // Deliver on runs 1, 3, 4; stay silent on run 2
      if (runNum !== 2) {
        await box.employee.execute(childId, {
          action: "complete",
          deliverableRef: [],
          text: `第 ${runNum} 次巡检发现异常并处理完毕`,
          summary: `第 ${runNum} 次巡检异常已处理`,
        });
      }
    };

    let due = created.schedule!.dueAt;
    for (let i = 1; i <= 4; i++) {
      await box.employee.tick(due);
      await until(() => box.sessions.length === i && box.employee.busy.size === 0);
      const tpl = (await box.employee.findTask(tplId))!;
      due = tpl.schedule!.dueAt;
    }

    // 1. Distinct fresh workSession per run, zero shared chainId, identical workspace cwd
    assert.equal(new Set(box.sessions).size, 4);
    assert.equal(new Set(box.taskIds).size, 4);
    const tpl = (await box.employee.findTask(tplId))!;
    assert.equal(isScheduleTemplate(tpl), true);
    assert.equal(tpl.status, "deferred");
    assert.equal(tpl.scheduleStats?.totalRuns, 4);
    assert.equal(tpl.scheduleStats?.deliveredRuns, 3);
    assert.equal(tpl.scheduleStats?.silentRuns, 1);
    assert.equal(tpl.scheduleStats?.failedRuns, 0);
    assert.equal(tpl.scheduleStats?.activeRunId, undefined);
    assert.equal(tpl.scheduleStats?.latestDeliveredRunId, box.taskIds[3]);

    // 2. Child #2 was silent -> NO chat delivery bubble for run #2 (only 3 deliveries total)
    const child2 = (await box.employee.findTask(box.taskIds[1]))!;
    assert.equal(child2.status, "done");
    assert.equal(child2.silent, true);
    assert.equal(child2.delivered, false);
    assert.equal(child2.cwd, tpl.cwd);
    assert.equal(child2.chainId, undefined);
    const deliveries = (await box.store.messages(chat.id)).filter((m) => m.delivery);
    assert.equal(deliveries.length, 3);
    assert.deepEqual(
      deliveries.map((m) => m.tasks?.[0]?.id),
      [box.taskIds[0], box.taskIds[2], box.taskIds[3]],
    );

    // 3. O(1) handoff prompt on child #2 & #3 carries accurate lastRun and lastDeliveredRun
    const handoff2 = parseHandoffPayload(box.prompts[1]);
    assert.equal(handoff2.runSeq, 2);
    assert.equal(handoff2.lastRun?.id, box.taskIds[0]);
    assert.equal(handoff2.lastRun?.runSeq, 1);
    assert.equal(handoff2.lastRun?.silent, false);
    assert.match(handoff2.lastRun?.summary || "", /第 1 次巡检异常已处理/);
    assert.match(handoff2.lastRun?.inspectHint || "", new RegExp(box.taskIds[0]));
    assert.equal(handoff2.lastDeliveredRun, undefined, "do not duplicate identical delivered run when it is already lastRun");

    const handoff3 = parseHandoffPayload(box.prompts[2]);
    assert.equal(handoff3.runSeq, 3);
    assert.equal(handoff3.lastRun?.id, box.taskIds[1]);
    assert.equal(handoff3.lastRun?.runSeq, 2);
    assert.equal(handoff3.lastRun?.silent, true);
    assert.ok(handoff3.lastRun?.summary, "silent run #2 summary must be present in run #3 lastRun");
    assert.equal(handoff3.lastDeliveredRun?.id, box.taskIds[0]);
    assert.match(handoff3.lastDeliveredRun?.summary || "", /第 1 次巡检异常已处理/);
    assert.match(handoff3.lastDeliveredRun?.inspectHint || "", new RegExp(box.taskIds[0]));

    // 4. Child session task_brief was seeded with template notes and empty phases
    const brief1 = await loadTaskBrief(box.store, box.sessions[0]);
    assert.equal(brief1.notes.length, 1);
    assert.equal(brief1.notes[0].key, "state-schema");
    assert.equal(brief1.phases.length, 0);

    // 5. Memory corroboration deduped under templateId (never self-corroborated across 3 delivered runs)
    const state = await box.employee.state();
    const mem = (state.memories as any[]).find((m) => m.id === "mem-patrol");
    assert.ok(mem);
    assert.deepEqual(mem.stats?.corroboratedTaskIds || [], [], "host validation alone must not promote semantic memory corroboration");
    assert.equal(mem.stats?.recalledCount || 0, 0);
    assert.notEqual(mem.provenance?.verifiedBy, "corroborated");

    // 6. Store pagination & top-level list exclusion
    const pageDefault = await box.employee.statePage({ finishedLimit: 50 });
    assert.equal(pageDefault.state.tasks.length, 1, "ended child runs excluded from default top-level page");
    assert.equal(pageDefault.state.tasks[0].id, tplId);
    assert.equal(pageDefault.totalFinishedTasks, 0);

    const pageAll = await box.employee.statePage({ finishedLimit: 50, excludeScheduleChildren: false });
    assert.equal(pageAll.state.tasks.length, 5);
    assert.equal(pageAll.totalFinishedTasks, 4);

    // 7. Employee.scheduleRuns filters & beforeSeq cursor pagination
    const notable = await box.employee.scheduleRuns(tplId, { filter: "notable", limit: 2 });
    assert.equal(notable.runs.length, 2);
    assert.deepEqual(notable.runs.map((r) => r.runSeq), [4, 3]);
    assert.equal(notable.hasMore, true);
    assert.equal(notable.nextBeforeSeq, 3);
    const notablePage2 = await box.employee.scheduleRuns(tplId, { filter: "notable", limit: 2, beforeSeq: notable.nextBeforeSeq });
    assert.deepEqual(notablePage2.runs.map((r) => r.runSeq), [1]);
    assert.equal(notablePage2.hasMore, false);

    const silentOnly = await box.employee.scheduleRuns(tplId, { filter: "silent", limit: 10 });
    assert.deepEqual(silentOnly.runs.map((r) => r.runSeq), [2]);

    // 8. taskDetail & taskStatusMap
    const detail = await box.employee.taskDetail(box.taskIds[0]);
    assert.equal(detail?.id, box.taskIds[0]);
    assert.equal(detail?.templateTitle, "每小时告警巡检");
    const statusMap = await box.employee.taskStatusMap([tplId, box.taskIds[0], box.taskIds[1], "missing-id"]);
    assert.deepEqual(statusMap, {
      [tplId]: "deferred",
      [box.taskIds[0]]: "done",
      [box.taskIds[1]]: "done",
    });
  } finally {
    await box.finish();
  }
});

test("Option B counts avoid double-counting armed template + active child, and child failure keeps template armed", async () => {
  const box = await makeHarness();
  const hold = gate();
  try {
    const now = beijingTimestamp(2026, 11, 8, 10, 0);
    const created = await box.employee.createSchedule(
      { title: "定时检查", text: "巡检服务", repeat: { kind: "interval", everyMinutes: 10 } },
      { name: "owner" },
      now,
    );
    const tplId = created.id;

    // Idle template: waitingTasks=1, runningTasks=0, activeTasks=1
    let counts = await box.store.employeeTaskCounts(box.employee.employeeId);
    assert.equal(counts.activeTasks, 1);
    assert.equal(counts.waitingTasks, 1);
    assert.equal(counts.runningTasks, 0);

    let call = 0;
    box.employee.runtime.run = async (session) => {
      call++;
      const s = await box.store.session(session);
      if (call === 1) {
        await hold.promise;
        // Force failure on run #1 via non-recoverable exception after raising attempts
        await box.employee.updateTask(s.taskId!, (t) => { t.recovery = { attempts: 10, reason: "test" }; });
        throw new Error("simulated permanent error");
      }
      await box.employee.execute(s.taskId!, {
        action: "complete",
        deliverableRef: [],
        text: "第 2 次恢复正常",
        summary: "第 2 次恢复正常",
      });
    };

    const due1 = created.schedule!.dueAt;
    await box.employee.tick(due1);
    await until(() => call === 1);

    // While child #1 is running: template has has_active_child=1 so waitingTasks=0, runningTasks=1, activeTasks=1!
    counts = await box.store.employeeTaskCounts(box.employee.employeeId);
    const batchCounts = (await box.store.employeeTaskCountsByEmployees([box.employee.employeeId])).get(box.employee.employeeId)!;
    assert.equal(counts.activeTasks, 1, "must not double-count template + active child");
    assert.equal(counts.runningTasks, 1);
    assert.equal(counts.waitingTasks, 0);
    assert.deepEqual(batchCounts, counts);

    // Trigger a missed tick while child #1 runs to verify failure clears queuedFire (no failure retry storm)
    const due2 = (await box.employee.findTask(tplId))!.schedule!.dueAt;
    await box.employee.tick(due2);
    assert.ok((await box.employee.findTask(tplId))?.schedule?.queuedFire);

    hold.release();
    await until(() => box.employee.busy.size === 0);

    const tplAfterFail = (await box.employee.findTask(tplId))!;
    assert.equal(tplAfterFail.status, "deferred", "child failure must NOT stop the recurring template");
    assert.equal(tplAfterFail.schedule?.queuedFire, undefined, "entering waiting/failure clears queuedFire to avoid retry storm");
    // Child #1 reached recovery cap (waiting); stopping it clears activeRunId and increments failedRuns while template stays armed
    const child1 = (await box.employee.state()).tasks.find((t) => t.scheduleTemplateId === tplId && t.runSeq === 1)!;
    if (child1.status === "waiting") {
      assert.equal(tplAfterFail.scheduleStats?.activeRunStatus, "waiting");
      await box.employee.control({ action: "stop", id: child1.id });
    }
    const tplReady = (await box.employee.findTask(tplId))!;
    assert.equal(tplReady.scheduleStats?.activeRunId, undefined);
    assert.equal(tplReady.scheduleStats?.failedRuns, 1);
    assert.equal(tplReady.status, "deferred");

    // Next scheduled tick succeeds cleanly in a fresh session
    await box.employee.tick(tplReady.schedule!.dueAt);
    await until(() => call === 2 && box.employee.busy.size === 0);
    const tplFinal = (await box.employee.findTask(tplId))!;
    assert.equal(tplFinal.scheduleStats?.deliveredRuns, 1);
    assert.equal(tplFinal.scheduleStats?.failedRuns, 1);
    counts = await box.store.employeeTaskCounts(box.employee.employeeId);
    assert.equal(counts.activeTasks, 1);
    assert.equal(counts.waitingTasks, 1);
    assert.equal(counts.runningTasks, 0);
  } finally {
    hold.release();
    await box.finish();
  }
});

test("Option B control semantics: template stop cascades, child stop preserves template, resume(text) persists supplements & steers active child, answer auto-forwards", async () => {
  const box = await makeHarness();
  let hold = gate();
  try {
    const now = beijingTimestamp(2026, 11, 8, 11, 0);
    const created = await box.employee.createSchedule(
      { title: "告警值守", text: "巡检集群", repeat: { kind: "interval", everyMinutes: 30 } },
      { name: "owner" },
      now,
    );
    const tplId = created.id;

    let started = 0;
    box.employee.runtime.run = async (session, prompt) => {
      started++;
      box.prompts.push(prompt);
      const s = await box.store.session(session);
      box.taskIds.push(s.taskId!);
      await hold.promise;
    };

    // 1. Start child #1 and stop ONLY child #1 -> template remains deferred!
    await box.employee.tick(created.schedule!.dueAt);
    await until(() => started === 1 && box.taskIds.length === 1);
    const child1Id = box.taskIds[0];
    const stopChild = await box.employee.control({ action: "stop", id: child1Id });
    assert.match(stopChild.next || "", /周期定时模板/);
    hold.release();
    await until(() => box.employee.busy.size === 0);
    assert.equal((await box.employee.findTask(child1Id))?.status, "stopped");
    assert.equal((await box.employee.findTask(tplId))?.status, "deferred");

    // 2. Start child #2, supplement template via resume(text) -> persisted on template AND forwarded to child #2!
    hold = gate();
    const due2 = (await box.employee.findTask(tplId))!.schedule!.dueAt;
    await box.employee.tick(due2);
    await until(() => started === 2 && box.taskIds.length === 2);
    const child2Id = box.taskIds[1];
    const supRes = await box.employee.control({ action: "resume", id: tplId, text: "同时检查 Redis 内存占用" });
    assert.equal(supRes.ok, true);
    assert.equal(supRes.templateId, tplId);
    assert.equal(supRes.activeRunId, child2Id);
    assert.deepEqual((await box.employee.findTask(tplId))?.scheduleSupplements, ["同时检查 Redis 内存占用"]);
    assert.match((await box.employee.findTask(child2Id))?.answer || "", /同时检查 Redis 内存占用/);

    // 3. Stop TEMPLATE -> cascades stop to active child #2 AND pauses template!
    await box.employee.control({ action: "stop", id: tplId });
    hold.release();
    await until(() => box.employee.busy.size === 0);
    assert.equal((await box.employee.findTask(tplId))?.status, "stopped");
    assert.equal((await box.employee.findTask(child2Id))?.status, "stopped");

    // 4. Resume stopped template (no text) -> re-arms to deferred (never queued)
    await box.employee.control({ action: "resume", id: tplId });
    const rearmed = (await box.employee.findTask(tplId))!;
    assert.equal(rearmed.status, "deferred");
    assert.ok((rearmed.nextCheckAt || 0) > Date.now());

    // 5. Child #3 enters waiting -> answering template auto-forwards to waiting child #3!
    box.employee.runtime.run = async (session, prompt) => {
      started++;
      box.prompts.push(prompt);
      const s = await box.store.session(session);
      box.taskIds.push(s.taskId!);
      if (started === 3) {
        await box.employee.execute(s.taskId!, { action: "help", text: "请确认是否重启节点 A？" });
      } else {
        await box.employee.execute(s.taskId!, { action: "complete", deliverableRef: [], text: "已按答复完成", summary: "已按答复完成" });
      }
    };
    await box.employee.tick(rearmed.schedule!.dueAt);
    await until(() => started === 3 && box.employee.busy.size === 0);
    const child3Id = box.taskIds[2];
    assert.equal((await box.employee.findTask(child3Id))?.status, "waiting");
    assert.match(box.prompts[2], /同时检查 Redis 内存占用/, "child #3 inherits template standing supplement");

    await box.employee.control({ action: "answer", id: tplId, text: "确认重启" });
    const child3Queued = (await box.employee.findTask(child3Id))!;
    assert.equal(child3Queued.status, "queued");
    assert.match(child3Queued.answer || "", /确认重启/);
    assert.match(child3Queued.answer || "", /同时检查 Redis 内存占用/);
  } finally {
    hold.release();
    await box.finish();
  }
});

test("Option B silent-run retention prunes pure-silent children past 50 while preserving delivered runs & monotonic stats", async () => {
  const box = await makeHarness();
  try {
    const now = beijingTimestamp(2026, 11, 8, 8, 0);
    const created = await box.employee.createSchedule(
      { title: "高频心跳", text: "检查心跳", repeat: { kind: "interval", everyMinutes: 10 } },
      { name: "owner" },
      now,
    );
    const tplId = created.id;

    let seq = 0;
    const deliveredIds: string[] = [];
    box.employee.runtime.run = async (session) => {
      seq++;
      const s = await box.store.session(session);
      if (seq === 1 || seq === 25) {
        deliveredIds.push(s.taskId!);
        await box.employee.execute(s.taskId!, {
          action: "complete",
          deliverableRef: [],
          text: `第 ${seq} 拍重要交付`,
          summary: `第 ${seq} 拍重要交付`,
        });
      }
    };

    const totalTicks = SCHEDULE_SILENT_RUN_RETENTION + 7; // 55 silent + 2 delivered = 57 runs
    let due = created.schedule!.dueAt;
    for (let i = 0; i < totalTicks; i++) {
      await box.employee.tick(due);
      await until(() => seq === i + 1 && box.employee.busy.size === 0);
      due = (await box.employee.findTask(tplId))!.schedule!.dueAt;
    }

    const state = await box.employee.state();
    const tpl = state.tasks.find((t) => t.id === tplId)!;
    const silentChildren = state.tasks.filter((t) => t.scheduleTemplateId === tplId && t.silent === true);
    const deliveredChildren = state.tasks.filter((t) => t.scheduleTemplateId === tplId && t.delivered === true);

    assert.equal(silentChildren.length, SCHEDULE_SILENT_RUN_RETENTION, "pure-silent rows capped at 50");
    assert.equal(deliveredChildren.length, 2, "delivered runs are NEVER auto-pruned");
    assert.deepEqual(deliveredChildren.map((c) => c.id), deliveredIds);
    assert.equal(tpl.scheduleStats?.totalRuns, totalTicks);
    assert.equal(tpl.scheduleStats?.silentRuns, totalTicks - 2);
    assert.equal(tpl.scheduleStats?.deliveredRuns, 2);
  } finally {
    await box.finish();
  }
});

test("Option B legacy recurring task migration & finite endDate exhaustion work without data loss", async () => {
  const box = await makeHarness();
  try {
    const now = beijingTimestamp(2026, 11, 8, 10, 0);
    // 1. Legacy recurring task with existing workSession & pre-migration result
    const legacySession = await box.store.newSession({ title: "legacy", cwd: process.cwd(), scene: "lightweight", model: "p/m", taskId: "t-legacy", employeeId: box.employee.employeeId });
    await box.store.append(legacySession.id, { role: "user", text: "legacy turn 1" });
    await box.store.append(legacySession.id, { role: "assistant", text: "legacy report" });

    const due1 = now + 30 * MINUTE;
    await box.employee.update((s) => {
      s.tasks.push({
        id: "t-legacy",
        title: "旧版定时巡检",
        text: "每 30 分钟检查旧任务",
        status: "deferred",
        createdAt: now - 86_400_000,
        profile: "lightweight",
        cwd: process.cwd(),
        owner: { token: "", name: "owner" },
        employeeId: box.employee.employeeId,
        workSession: legacySession.id,
        result: "昨天 23:00 的旧版交付结论",
        summary: "旧版巡检正常",
        nextCheckAt: due1,
        schedule: {
          dueAt: due1,
          repeat: { kind: "interval", everyMinutes: 30, startDate: "2026-12-08", endDate: "2026-12-08", windowStart: "10:00", windowEnd: "10:30" },
          request: "2026-12-08 10:00-10:30 每 30 分钟检查旧任务",
        },
        plan: [],
        progress: [],
      });
    });

    // Fire at 10:30 (last slot before windowEnd -> nextRepeatDue returns null!)
    await box.employee.tick(due1);
    await until(() => box.sessions.length === 1 && box.employee.busy.size === 0);

    const migratedTpl = (await box.employee.findTask("t-legacy"))!;
    const child = (await box.employee.state()).tasks.find((t) => t.scheduleTemplateId === "t-legacy")!;
    assert.ok(child, "legacy recurring task transitioned cleanly to Option B child run");
    assert.equal(child.runSeq, 1);
    assert.notEqual(child.workSession, legacySession.id, "new child uses fresh isolated session");
    assert.equal(child.cwd, migratedTpl.cwd);
    assert.match(box.prompts[0], /旧版巡检正常/, "seeded handoff summary from legacy template");
    assert.equal(migratedTpl.status, "done", "finite schedule marks template done once last occurrence fires");
    assert.equal(migratedTpl.workSession, legacySession.id, "legacy workSession preserved intact");
    assert.equal((await box.store.messages(legacySession.id)).length, 2, "legacy messages untouched");
  } finally {
    await box.finish();
  }
});

test("Option B handoff populates lastRun even after a silent run #1 and tracks both lastRun + lastDeliveredRun across cycles", async () => {
  const box = await makeHarness();
  try {
    const now = beijingTimestamp(2026, 11, 8, 9, 0);
    const created = await box.employee.createSchedule(
      {
        title: "静默优先巡检",
        text: "每小时巡检主机指标",
        repeat: { kind: "interval", everyMinutes: 60 },
      },
      { name: "owner" },
      now,
    );
    const tplId = created.id;

    let runNum = 0;
    box.employee.runtime.run = async (session, prompt) => {
      runNum++;
      box.sessions.push(session);
      box.prompts.push(prompt);
      const s = await box.store.session(session);
      const childId = s.taskId!;
      box.taskIds.push(childId);
      if (runNum === 1) {
        // Silent run #1 with explicit assistant inspection text
        await box.store.append(session, { role: "assistant", text: "第一轮静默巡检：CPU 12%，内存 41%，一切正常。" });
      } else if (runNum === 2) {
        await box.employee.execute(childId, {
          action: "complete",
          deliverableRef: [],
          text: "第二轮发现磁盘 91%，已自动清理日志。",
          summary: "第二轮发现磁盘 91% 已清理",
        });
      } else if (runNum === 3) {
        await box.store.append(session, { role: "assistant", text: "第三轮静默复查：磁盘回落至 45%，无需告警。" });
      }
    };

    let due = created.schedule!.dueAt;
    for (let i = 1; i <= 4; i++) {
      await box.employee.tick(due);
      await until(() => box.sessions.length === i && box.employee.busy.size === 0);
      due = (await box.employee.findTask(tplId))!.schedule!.dueAt;
    }

    // Run #1 has no prior run
    const h1 = parseHandoffPayload(box.prompts[0]);
    assert.equal(h1.runSeq, 1);
    assert.equal(h1.lastRun, undefined);
    assert.equal(h1.lastDeliveredRun, undefined);

    // Run #2 MUST see silent run #1's summary in lastRun
    const h2 = parseHandoffPayload(box.prompts[1]);
    assert.equal(h2.runSeq, 2);
    assert.equal(h2.lastRun?.id, box.taskIds[0]);
    assert.equal(h2.lastRun?.runSeq, 1);
    assert.equal(h2.lastRun?.status, "done");
    assert.equal(h2.lastRun?.silent, true);
    assert.match(h2.lastRun?.summary || "", /第一轮静默巡检：CPU 12%/);
    assert.equal(h2.lastDeliveredRun, undefined);

    // Run #3 sees delivered run #2 in lastRun (with inspectHint) and does not duplicate it in lastDeliveredRun
    const h3 = parseHandoffPayload(box.prompts[2]);
    assert.equal(h3.runSeq, 3);
    assert.equal(h3.lastRun?.id, box.taskIds[1]);
    assert.equal(h3.lastRun?.runSeq, 2);
    assert.equal(h3.lastRun?.silent, false);
    assert.match(h3.lastRun?.summary || "", /第二轮发现磁盘 91% 已清理/);
    assert.match(h3.lastRun?.inspectHint || "", new RegExp(box.taskIds[1]));
    assert.equal(h3.lastDeliveredRun, undefined);

    // Run #4 sees BOTH silent run #3 in lastRun AND delivered run #2 in lastDeliveredRun
    const h4 = parseHandoffPayload(box.prompts[3]);
    assert.equal(h4.runSeq, 4);
    assert.equal(h4.lastRun?.id, box.taskIds[2]);
    assert.equal(h4.lastRun?.runSeq, 3);
    assert.equal(h4.lastRun?.silent, true);
    assert.match(h4.lastRun?.summary || "", /第三轮静默复查：磁盘回落至 45%/);
    assert.equal(h4.lastDeliveredRun?.id, box.taskIds[1]);
    assert.match(h4.lastDeliveredRun?.summary || "", /第二轮发现磁盘 91% 已清理/);
    assert.match(h4.lastDeliveredRun?.inspectHint || "", new RegExp(box.taskIds[1]));
  } finally {
    await box.finish();
  }
});

test("Option B finite endDate exhaustion while activeChild runs avoids 1ms busy-loop and settles cleanly on catch-up, stop, or waiting", async () => {
  const box = await makeHarness();
  let hold = gate();
  try {
    const start = beijingTimestamp(2026, 11, 8, 9, 55);
    const slot1 = beijingTimestamp(2026, 11, 8, 10, 0);
    const slot2 = beijingTimestamp(2026, 11, 8, 10, 30);

    const wakes: number[] = [];
    box.employee.wake = (at?: number) => {
      if (typeof at === "number") wakes.push(at);
    };

    // Case A: Active running child crosses final finite slot -> dueAt=0, zero 1ms loop, then catch-up fires final run & marks template done
    const tplA = await box.employee.createSchedule(
      {
        title: "有限窗口巡检A",
        text: "10:00 与 10:30 各跑一次",
        repeat: { kind: "interval", everyMinutes: 30, startDate: "2026-12-08", endDate: "2026-12-08", windowStart: "10:00", windowEnd: "10:30" },
      },
      { name: "owner" },
      start,
    );
    assert.equal(tplA.schedule?.dueAt, slot1);

    let runsA = 0;
    box.employee.runtime.run = async (session) => {
      runsA++;
      const s = await box.store.session(session);
      box.taskIds.push(s.taskId!);
      if (runsA === 1) await hold.promise;
      await box.employee.execute(s.taskId!, {
        action: "complete",
        deliverableRef: [],
        text: `窗口A第 ${runsA} 次完成`,
        summary: `窗口A第 ${runsA} 次完成`,
      });
    };

    await box.employee.tick(slot1);
    await until(() => runsA === 1);
    assert.equal((await box.employee.findTask(tplA.id))?.schedule?.dueAt, slot2);

    // Final slot 10:30 arrives while child #1 is STILL running
    wakes.length = 0;
    const tExhaust = await box.employee.tick(slot2);
    assert.equal(tExhaust.claimed, 0);
    assert.equal(tExhaust.nextWakeAt, Infinity);
    const tplAExhausted = (await box.employee.findTask(tplA.id))!;
    assert.equal(tplAExhausted.schedule?.dueAt, 0, "exhausted finite template must set dueAt=0, never now+1");
    assert.equal(tplAExhausted.nextCheckAt, 0);
    assert.ok(tplAExhausted.schedule?.queuedFire, "final slot should be coalesced into queuedFire while child is runnable");
    assert.equal(tplAExhausted.status, "deferred");

    // Repeated ticks 1ms and 5ms later MUST be completely idle (zero 1ms busy-loop, zero spurious wake)
    const tPlus1 = await box.employee.tick(slot2 + 1);
    const tPlus5 = await box.employee.tick(slot2 + 5);
    assert.equal(tPlus1.claimed, 0);
    assert.equal(tPlus1.hasMoreRunnable, false);
    assert.equal(tPlus1.nextWakeAt, Infinity);
    assert.equal(tPlus5.claimed, 0);
    assert.equal(tPlus5.nextWakeAt, Infinity);
    assert.deepEqual(wakes, [], "must not schedule any 1ms wake timer while waiting on active child");

    // Calendar projection must NOT invent bogus projected occurrences when dueAt === 0
    const calDuringExhaust = projectScheduleDay((await box.employee.state()).tasks as any, [], "2026-12-08");
    assert.equal(
      calDuringExhaust.filter((i) => i.taskId === tplA.id && i.kind === "projected").length,
      0,
      "dueAt=0 must not project bogus occurrences",
    );

    // Release child #1 -> catch-up fires final child #2 and marks template done
    hold.release();
    await until(() => box.employee.busy.size === 0);
    const tCatchup = await box.employee.tick(slot2 + 2000);
    assert.equal(tCatchup.claimed, 1);
    await until(() => runsA === 2 && box.employee.busy.size === 0);

    const tplADone = (await box.employee.findTask(tplA.id))!;
    assert.equal(tplADone.status, "done");
    assert.ok((tplADone.finishedAt || 0) > 0);
    assert.equal(tplADone.schedule?.queuedFire, undefined);
    assert.equal(tplADone.scheduleStats?.totalRuns, 2);
    assert.equal(tplADone.scheduleStats?.deliveredRuns, 2);
    const childA2 = (await box.employee.findTask(box.taskIds[1]))!;
    assert.equal(childA2.scheduleTrigger, "queued_catchup");

    // Case B: Finite template exhausts while child #1 runs, then child #1 is stopped -> template marks done immediately (no stuck deferred zombie)
    hold = gate();
    const tplB = await box.employee.createSchedule(
      {
        title: "有限窗口巡检B",
        text: "测试停止子任务后收口",
        repeat: { kind: "interval", everyMinutes: 30, startDate: "2026-12-08", endDate: "2026-12-08", windowStart: "10:00", windowEnd: "10:30" },
      },
      { name: "owner" },
      start,
    );
    let childB1Id = "";
    box.employee.runtime.run = async (session) => {
      const s = await box.store.session(session);
      childB1Id = s.taskId!;
      await hold.promise;
    };
    await box.employee.tick(slot1);
    await until(() => !!childB1Id);
    await box.employee.tick(slot2);
    assert.equal((await box.employee.findTask(tplB.id))?.schedule?.dueAt, 0);
    await box.employee.control({ action: "stop", id: childB1Id });
    hold.release();
    await until(() => box.employee.busy.size === 0);

    const tplBDone = (await box.employee.findTask(tplB.id))!;
    assert.equal(tplBDone.status, "done", "stopping child after finite schedule exhaustion must mark template done");
    assert.equal(tplBDone.schedule?.queuedFire, undefined);
    assert.equal((await box.store.employeeTaskCounts(box.employee.employeeId)).activeTasks, 0);

    // Case C: Active child is in waiting when final slot arrives -> template marks done immediately (no queuedFire, no busy-loop), child stays waiting
    const tplC = await box.employee.createSchedule(
      {
        title: "有限窗口巡检C",
        text: "测试 waiting 子任务跨过结束窗口",
        repeat: { kind: "interval", everyMinutes: 30, startDate: "2026-12-08", endDate: "2026-12-08", windowStart: "10:00", windowEnd: "10:30" },
      },
      { name: "owner" },
      start,
    );
    let childC1Id = "";
    box.employee.runtime.run = async (session) => {
      const s = await box.store.session(session);
      childC1Id = s.taskId!;
      await box.employee.execute(childC1Id, { action: "help", text: "请提供凭证" });
    };
    await box.employee.tick(slot1);
    await until(() => !!childC1Id && box.employee.busy.size === 0);
    assert.equal((await box.employee.findTask(childC1Id))?.status, "waiting");

    const tCExhaust = await box.employee.tick(slot2);
    assert.equal(tCExhaust.claimed, 0);
    assert.equal(tCExhaust.nextWakeAt, Infinity);
    const tplCDone = (await box.employee.findTask(tplC.id))!;
    assert.equal(tplCDone.status, "done");
    assert.equal(tplCDone.schedule?.dueAt, 0);
    assert.equal(tplCDone.schedule?.queuedFire, undefined);
    assert.equal((await box.employee.findTask(childC1Id))?.status, "waiting", "waiting child remains independently answerable");
    const tCNext = await box.employee.tick(slot2 + 1);
    assert.equal(tCNext.nextWakeAt, Infinity);
  } finally {
    hold.release();
    await box.finish();
  }
});

test("late-cycle Park-to-Handoff preserves in-cycle wait, auto-settles at cycle boundary with pendingCheckpoint prompt, and caps consecutiveHandoffs at 2", async () => {
  const box = await makeHarness();
  try {
    const realNow = Date.now();
    const due1 = realNow + 2 * MINUTE;
    const tpl = await box.employee.createSchedule(
      { title: "每小时报告构建", text: "巡检并构建周报", repeat: { kind: "interval", everyMinutes: 60 } },
      { name: "owner" },
      realNow - 60 * MINUTE,
    );
    // Align template dueAt to realNow + 2m (simulating minute 58 of a 60-minute cycle)
    await box.employee.update((s) => {
      const t = box.employee.task(s, tpl.id);
      t.schedule!.dueAt = due1;
      t.nextCheckAt = due1;
    });

    // Spawn Child #1 manually into the running state with firedAt = realNow - 58m
    let child1Id = "";
    let step = 0;
    box.employee.runtime.run = async (session, prompt) => {
      step++;
      box.sessions.push(session);
      box.prompts.push(prompt);
      const s = await box.store.session(session);
      const tid = s.taskId!;
      box.taskIds.push(tid);
      await box.store.append(session, { role: "tool", name: "bash", callId: `c-${step}`, text: '{"jobId":"rpt-99"}' });
      if (step === 1) {
        child1Id = tid;
        // Leave room for the 1m wait but not the next 3m wait.
        await box.employee.updateTask(tid, (t) => {
          t.scheduleFiredAt = realNow - 58 * MINUTE;
          t.createdAt = realNow - 58 * MINUTE;
        }, { schedule: false, notify: false });
        // Wait #1 (1m): realNow + 1m < due1 -> normal in-cycle wait!
        const w1 = await box.employee.execute(tid, { action: "defer", text: "已提交报告导出 job_id=rpt-99，等待结果" });
        assert.equal(w1.value.ok, true);
        assert.equal(w1.value.handedOffAtCycleBoundary, undefined);
      } else if (step === 2) {
        // Wait #2 (3m): realNow + 3m >= due1 -> Park-to-Handoff at cycleBoundaryAt!
        const w2 = await box.employee.execute(tid, { action: "defer", text: "导出 job_id=rpt-99 仍在生成，继续等待" });
        assert.equal(w2.value.ok, true);
        assert.equal(w2.value.handedOffAtCycleBoundary, true);
      } else if (step === 3) {
        // Child #2 spawned at due1 with pendingCheckpoint; simulate another Park-to-Handoff (consecutive #2)
        await box.employee.updateTask(tid, (t) => {
          t.scheduleFiredAt = realNow - 56 * MINUTE;
        }, { schedule: false, notify: false });
        await box.employee.update((st) => {
          const parent = box.employee.task(st, tpl.id);
          parent.schedule!.dueAt = Date.now() + 30_000;
          parent.nextCheckAt = parent.schedule!.dueAt;
        });
        const w3 = await box.employee.execute(tid, { action: "defer", text: "导出 job_id=rpt-99 第二轮继续等待" });
        assert.equal(w3.value.ok, true);
        assert.equal(w3.value.handedOffAtCycleBoundary, true);
      } else if (step === 4) {
        // Child #3 spawned after 2nd consecutive handoff -> still sees pendingCheckpoint; now simulate 3rd handoff (capped!)
        await box.employee.update((st) => {
          const parent = box.employee.task(st, tpl.id);
          parent.schedule!.dueAt = Date.now() + 30_000;
          parent.nextCheckAt = parent.schedule!.dueAt;
        });
        const w4 = await box.employee.execute(tid, { action: "defer", text: "导出 job_id=rpt-99 第三轮继续等待" });
        assert.equal(w4.value.ok, true);
        assert.equal(w4.value.handedOffAtCycleBoundary, true);
      }
      // step === 5 (Child #4): finishes silently (normal finish resets consecutiveHandoffs)
    };

    // Start Child #1 via manual runNow (does not disturb due1)
    await box.employee.runScheduleNow(tpl.id, realNow);
    await box.employee.tick(realNow);
    await until(() => step === 1 && box.employee.busy.size === 0);

    const c1AfterW1 = (await box.employee.findTask(child1Id))!;
    assert.equal(c1AfterW1.status, "deferred");
    assert.equal(c1AfterW1.waitCount, 1);
    const tplAfterW1 = (await box.employee.findTask(tpl.id))!;
    assert.equal(tplAfterW1.schedule?.dueAt, due1, "in-cycle task_wait must NOT alter template dueAt");
    assert.equal(tplAfterW1.scheduleStats?.activeRunStatus, "deferred");
    assert.equal(tplAfterW1.scheduleStats?.activeRunWaitCount, 1);
    assert.ok((tplAfterW1.scheduleStats?.activeRunNextCheckAt || 0) > 0);

    // Wake Child #1 at its Wait #1 nextCheckAt -> triggers Wait #2 Park-to-Handoff at due1
    await box.employee.tick(c1AfterW1.nextCheckAt);
    await until(() => step === 2 && box.employee.busy.size === 0);

    const c1Parked = (await box.employee.findTask(child1Id))!;
    assert.equal(c1Parked.status, "deferred");
    assert.equal(c1Parked.nextCheckAt, due1);
    assert.equal(c1Parked.waitYieldToNextCycle, true);
    assert.equal((await box.employee.findTask(tpl.id))?.scheduleStats?.activeRunHandoffPending, true);

    // At due1 sharp: tick() auto-settles Child #1 (cycleHandedOff=true) and spawns Child #2 with pendingCheckpoint!
    const tBoundary = await box.employee.tick(due1);
    assert.equal(tBoundary.claimed, 1);
    await until(() => step === 3 && box.employee.busy.size === 0);

    const c1Settled = (await box.employee.findTask(child1Id))!;
    assert.equal(c1Settled.status, "done");
    assert.equal(c1Settled.silent, true);
    assert.equal(c1Settled.cycleHandedOff, true);
    assert.equal(c1Settled.handoffCarried, true);
    assert.match(c1Settled.summary || "", /rpt-99/);

    const h2 = parseHandoffPayload(box.prompts[2]);
    assert.equal(h2.runSeq, 2);
    assert.equal(h2.lastRun?.cycleHandedOff, true);
    assert.match(h2.lastRun?.pendingCheckpoint || "", /rpt-99/);
    assert.ok(h2.lastRun?.handoffNote, "handoff prompt must include anti-loop handoffNote");

    // Cycle #3 (after 2nd consecutive handoff — still carried because prevConsecutive was 1 < 2)
    const due2 = (await box.employee.findTask(tpl.id))!.schedule!.dueAt;
    await box.employee.tick(due2);
    await until(() => step === 4 && box.employee.busy.size === 0);
    const h3 = parseHandoffPayload(box.prompts[3]);
    assert.equal(h3.runSeq, 3);
    assert.equal(h3.lastRun?.cycleHandedOff, true);
    assert.match(h3.lastRun?.pendingCheckpoint || "", /第二轮继续等待/);

    // Cycle #4 (after 3rd consecutive handoff — prevConsecutive === RECURRING_MAX_CONSECUTIVE_HANDOFFS (2), so handoffCarried=false!)
    const due3 = (await box.employee.findTask(tpl.id))!.schedule!.dueAt;
    await box.employee.tick(due3);
    await until(() => step === 5 && box.employee.busy.size === 0);
    assert.equal(RECURRING_MAX_CONSECUTIVE_HANDOFFS, 2);
    const h4 = parseHandoffPayload(box.prompts[4]);
    assert.equal(h4.runSeq, 4);
    assert.equal(h4.lastRun?.pendingCheckpoint, undefined, "3rd consecutive handoff must stop carrying stale pendingCheckpoint");
    // Normal finish on Child #4 resets consecutiveHandoffs
    assert.equal((await box.employee.findTask(tpl.id))?.scheduleStats?.consecutiveHandoffs, undefined);
  } finally {
    await box.finish();
  }
});

test("queuedFire + finite endDate (dueAt=0) child calling task_wait after crossing dueAt settles immediately with zero 1ms spin", async () => {
  const box = await makeHarness();
  let hold = gate();
  try {
    const start = beijingTimestamp(2026, 11, 8, 9, 55);
    const slot1 = beijingTimestamp(2026, 11, 8, 10, 0);
    const slot2 = beijingTimestamp(2026, 11, 8, 10, 30);

    // Case A: Finite endDate final slot (dueAt=0 + queuedFire) -> Child #1 crosses slot2 while running, then calls task_wait
    const tplFinite = await box.employee.createSchedule(
      {
        title: "有限窗口防自旋",
        text: "检查构建",
        repeat: { kind: "interval", everyMinutes: 30, startDate: "2026-12-08", endDate: "2026-12-08", windowStart: "10:00", windowEnd: "10:30" },
      },
      { name: "owner" },
      start,
    );

    let runs = 0;
    let firstChildId = "";
    box.employee.runtime.run = async (session) => {
      runs++;
      const s = await box.store.session(session);
      const tid = s.taskId!;
      await box.store.append(session, { role: "tool", name: "bash", callId: `bf-${runs}`, text: '{"jobId":"j-1"}' });
      if (runs === 1) {
        firstChildId = tid;
        await hold.promise;
        // Now slot2 has already fired -> template has dueAt=0 & queuedFire! Calling task_wait must mark overdue handoff cleanly.
        const deferRes = await box.employee.execute(tid, { action: "defer", text: "等待 job_id=j-1 完成" });
        assert.equal(deferRes.value.ok, true);
        assert.equal(deferRes.value.handedOffAtCycleBoundary, true);
      } else {
        await box.employee.execute(tid, { action: "complete", deliverableRef: [], text: "末拍已完成", summary: "末拍已完成" });
      }
    };

    await box.employee.tick(slot1);
    await until(() => runs === 1 && !!firstChildId);
    // Cross final slot2 while Child #1 is still running -> dueAt=0, queuedFire set
    await box.employee.tick(slot2);
    const midTpl = (await box.employee.findTask(tplFinite.id))!;
    assert.equal(midTpl.schedule?.dueAt, 0);
    assert.ok(midTpl.schedule?.queuedFire);

    hold.release();
    await until(() => box.employee.busy.size === 0);
    assert.equal((await box.employee.findTask(firstChildId))?.waitYieldToNextCycle, true);

    // Next tick MUST auto-settle Child #1 via Loop 2 (even though dueAt === 0!) and spawn Child #2 catch-up, marking template done
    const settleTick = await box.employee.tick(slot2 + 1000);
    assert.equal(settleTick.claimed, 1);
    await until(() => runs === 2 && box.employee.busy.size === 0);

    const c1Final = (await box.employee.findTask(firstChildId))!;
    assert.equal(c1Final.status, "done");
    assert.equal(c1Final.cycleHandedOff, true);
    const tplFinal = (await box.employee.findTask(tplFinite.id))!;
    assert.equal(tplFinal.status, "done");
    assert.equal(tplFinal.schedule?.queuedFire, undefined);
    assert.equal(tplFinal.scheduleAudit?.at(-1)?.action, "exhausted");
    const idleTick = await box.employee.tick(slot2 + 2000);
    assert.equal(idleTick.claimed, 0);
    assert.equal(idleTick.nextWakeAt, Infinity);

    // Case B: Infinite interval (dueAt advanced to 12:00 > now + queuedFire) -> Child #1 calls task_wait -> Loop 2 settles & spawns Child #2 immediately (no 1ms spin on Child #1!)
    hold = gate();
    const tplInf = await box.employee.createSchedule(
      { title: "无限周期防自旋", text: "巡检", repeat: { kind: "interval", everyMinutes: 60 } },
      { name: "owner" },
      start,
    );
    let infRuns = 0;
    let infChild1 = "";
    let infChild2 = "";
    box.employee.runtime.run = async (session) => {
      infRuns++;
      const s = await box.store.session(session);
      const tid = s.taskId!;
      await box.store.append(session, { role: "tool", name: "bash", callId: `bi-${infRuns}`, text: '{"jobId":"j-2"}' });
      if (infRuns === 1) {
        infChild1 = tid;
        await hold.promise;
        const r = await box.employee.execute(tid, { action: "defer", text: "等待 job_id=j-2 完成" });
        assert.equal(r.value.ok, true);
        assert.equal(r.value.handedOffAtCycleBoundary, true);
      } else {
        infChild2 = tid;
      }
    };
    const d1 = tplInf.schedule!.dueAt;
    await box.employee.tick(d1);
    await until(() => infRuns === 1);
    const d2 = (await box.employee.findTask(tplInf.id))!.schedule!.dueAt;
    await box.employee.tick(d2); // advances dueAt to d3 > d2 and sets queuedFire!
    assert.ok((await box.employee.findTask(tplInf.id))?.schedule?.queuedFire);
    hold.release();
    await until(() => box.employee.busy.size === 0);

    const tInf = await box.employee.tick(d2 + 1000);
    assert.equal(tInf.claimed, 1);
    await until(() => infRuns === 2 && box.employee.busy.size === 0);
    assert.notEqual(infChild2, infChild1, "must settle Child #1 and spawn fresh Child #2, never re-claim Child #1");
    assert.equal((await box.employee.findTask(infChild1))?.cycleHandedOff, true);
    assert.equal((await box.employee.findTask(infChild2))?.scheduleTrigger, "queued_catchup");
  } finally {
    hold.release();
    await box.finish();
  }
});

test("windowEnd 1-interval cap, sleep/wake stale child auto-settle without catch-up storm, restart persistence, and stop cascade mid-wait", async () => {
  const box = await makeHarness();
  try {
    const now = Date.now();
    // 1. Windowed 09:00-18:00 60m interval: run fired 59.5m ago with next slot 15h away -> rejects wait past firedAt + 60m
    const winTpl = await box.employee.createSchedule(
      { title: "日间巡检", text: "工作时段巡检", repeat: { kind: "interval", everyMinutes: 60, windowStart: "09:00", windowEnd: "18:00" } },
      { name: "owner" },
      now,
    );
    const winChildId = "t-win-child";
    await box.employee.update((s) => {
      const parent = box.employee.task(s, winTpl.id);
      parent.schedule!.dueAt = now + 15 * 60 * MINUTE; // tomorrow 09:00
      parent.nextCheckAt = parent.schedule!.dueAt;
      s.tasks.push({
        id: winChildId,
        text: "工作时段巡检",
        status: "running",
        createdAt: now - 59.5 * MINUTE,
        scheduleFiredAt: now - 59.5 * MINUTE,
        scheduleTemplateId: winTpl.id,
        scheduleNextDueAt: now + 15 * 60 * MINUTE,
        runSeq: 1,
        profile: "lightweight",
        cwd: process.cwd(),
        owner: { token: "", name: "owner" },
        employeeId: box.employee.employeeId,
        plan: [],
        progress: [],
      });
    });
    box.employee.busy.set(winChildId, { computer: false, session: "" });
    const overnightWait = await box.employee.execute(winChildId, { action: "defer", text: "等待构建 job_id=eod-1 完成" });
    assert.equal(overnightWait.value.ok, false);
    assert.equal(overnightWait.value.code, "recurring_wait_deadline_exceeded");
    box.employee.busy.delete(winChildId);

    // 2. Sleep/Wake across missed dueAt: auto-settles stale model-deferred child WITHOUT spawning a missed run, advances dueAt > now
    await box.employee.update((s) => {
      const parent = box.employee.task(s, winTpl.id);
      parent.schedule!.dueAt = now - 30 * MINUTE;
      parent.nextCheckAt = now - 30 * MINUTE;
      parent.schedule!.queuedFire = { at: now - 30 * MINUTE, eventId: "schedule:missed" };
      const c = box.employee.task(s, winChildId);
      c.status = "deferred";
      c.nextCheckAt = now - 20 * MINUTE;
      c.checkpoint = "等待 job_id=eod-1";
      c.waitCount = 2;
      c.waitStreak = 2;
    });
    await box.employee.control({ action: "settings", sleeping: true });
    await box.employee.control({ action: "settings", sleeping: false });
    const wokenTpl = (await box.employee.findTask(winTpl.id))!;
    const wokenChild = (await box.employee.findTask(winChildId))!;
    assert.equal(wokenChild.status, "done");
    assert.equal(wokenChild.cycleHandedOff, true);
    assert.equal(wokenTpl.status, "deferred");
    assert.equal(wokenTpl.schedule?.queuedFire, undefined, "wake-skip must clear queuedFire before syncTemplateFromChild");
    assert.ok((wokenTpl.schedule?.dueAt || 0) > Date.now(), "wake-skip must advance template to a future slot");
    assert.ok(wokenTpl.scheduleAudit?.some((e) => e.action === "wake_skip"));

    // 3. Restart preserves waitCount/waitStreak on deferred child; stop/pause mid-wait cascades cleanly
    const tpl2 = await box.employee.createSchedule(
      { title: "重启与停止检查", text: "检查作业", repeat: { kind: "interval", everyMinutes: 60 } },
      { name: "owner" },
      now,
    );
    const c2Id = "t-restart-child";
    await box.employee.update((s) => {
      s.tasks.push({
        id: c2Id,
        text: "检查作业",
        status: "deferred",
        createdAt: now,
        scheduleFiredAt: now,
        scheduleTemplateId: tpl2.id,
        runSeq: 1,
        nextCheckAt: now + 10 * MINUTE,
        waitCount: 3,
        waitStreak: 3,
        waitYieldToNextCycle: true,
        profile: "lightweight",
        cwd: process.cwd(),
        owner: { token: "", name: "owner" },
        employeeId: box.employee.employeeId,
        plan: [],
        progress: [],
      });
    });
    await box.employee.start();
    clearTimeout(box.employee.timer);
    const afterBoot = (await box.employee.findTask(c2Id))!;
    assert.equal(afterBoot.waitCount, 3, "restart must preserve monotonic waitCount");
    assert.equal(afterBoot.waitStreak, 3, "restart must preserve waitStreak");

    await box.employee.updateSchedule(tpl2.id, { enabled: false }, now + 5000);
    assert.equal((await box.employee.findTask(tpl2.id))?.status, "stopped");
    assert.equal((await box.employee.findTask(c2Id))?.status, "stopped", "pausing template mid-wait cascades stop to deferred child");
    assert.equal((await box.employee.findTask(c2Id))?.waitYieldToNextCycle, undefined);
  } finally {
    await box.finish();
  }
});

test("2-hop T_spawn closure, template manage guards, one-shot supplement preservation, and bgParkCount>=12 silent termination", async () => {
  const box = await makeHarness();
  try {
    const now = Date.now();
    const tpl = await box.employee.createSchedule(
      { title: "工单巡检", text: "扫描新工单", repeat: { kind: "interval", everyMinutes: 60 } },
      { name: "owner" },
      now,
    );

    // 1. employee_task_manage (execute update / done) hard-rejected on recurring templates
    await assert.rejects(
      box.employee.execute("", { action: "update", id: tpl.id, nextCheckInMinutes: 1 }),
      /周期定时模板.*不能用 reschedule 改期/,
    );
    await assert.rejects(
      box.employee.execute("", { action: "update", id: tpl.id, text: "偷偷改写指令" }),
      /周期定时模板不能通过 update 改写/,
    );
    await assert.rejects(
      box.employee.execute("", { action: "done", id: tpl.id }),
      /周期定时模板不能直接取消/,
    );

    // 2. Future unstarted one-shot scheduled task preserves deferred+dueAt on supplement; started one-shot in task_wait wakes to queued
    const oneShotFuture = await box.employee.createSchedule(
      { title: "明日提醒", text: "发送周报", dueAt: now + 24 * 60 * MINUTE },
      { name: "owner" },
      now,
    );
    await box.employee.control({ action: "resume", id: oneShotFuture.id, text: "顺便附上本周图表" });
    const osAfterSup = (await box.employee.findTask(oneShotFuture.id))!;
    assert.equal(osAfterSup.status, "deferred", "unstarted future one-shot must stay deferred on supplement");
    assert.equal(osAfterSup.nextCheckAt, oneShotFuture.schedule!.dueAt);

    const startedSession = await box.store.newSession({ cwd: process.cwd(), employeeId: box.employee.employeeId, taskId: oneShotFuture.id });
    await box.employee.updateTask(oneShotFuture.id, (t) => { t.workSession = startedSession.id; }, { schedule: false });
    await box.employee.control({ action: "resume", id: oneShotFuture.id, text: "现在立即补充处理" });
    assert.equal((await box.employee.findTask(oneShotFuture.id))?.status, "queued", "started one-shot in wait wakes immediately on supplement");

    // 3. Recurring child employee_task_create rules & 2-hop T_spawn guards
    const childId = "t-fanout-child";
    await box.employee.update((s) => {
      s.tasks.push({
        id: childId,
        text: "扫描新工单",
        status: "running",
        createdAt: now,
        scheduleFiredAt: now,
        scheduleTemplateId: tpl.id,
        runSeq: 1,
        profile: "lightweight",
        cwd: process.cwd(),
        owner: { token: "", name: "owner" },
        employeeId: box.employee.employeeId,
        plan: [],
        progress: [],
      });
    });
    box.employee.busy.set(childId, { computer: false, session: "" });

    // Reject missing dedupeKey, delayed add, and parentTaskId pointing to template
    await assert.rejects(
      box.employee.execute(childId, { action: "add", kind: "todo", text: "无去重键工单" }),
      /dedupeKey/,
    );
    await assert.rejects(
      box.employee.execute(childId, { action: "add", kind: "todo", text: "延时自循环", key: "k-delay", nextCheckInMinutes: 1 }),
      /延时|runAt|delayMinutes/,
    );
    await assert.rejects(
      box.employee.execute(childId, { action: "add", kind: "todo", text: "挂模板链", key: "k-parent", parentTaskId: tpl.id }),
      /周期定时模板|父节点/,
    );

    // Legitimate fan-out up to RECURRING_CHILD_MAX_SPAWNS (5) succeeds and stamps provenance
    const spawnedIds: string[] = [];
    for (let i = 1; i <= RECURRING_CHILD_MAX_SPAWNS; i++) {
      const res = await box.employee.execute(childId, { action: "add", kind: "todo", text: `处理工单 #${i}`, key: `tapd:${i}` });
      spawnedIds.push(res.value.id);
    }
    await assert.rejects(
      box.employee.execute(childId, { action: "add", kind: "todo", text: "第6个工单超限", key: "tapd:6" }),
      new RegExp(`${RECURRING_CHILD_MAX_SPAWNS}`),
    );
    const tSpawn = (await box.employee.findTask(spawnedIds[0]))!;
    assert.equal(tSpawn.spawnedFromScheduleTemplateId, tpl.id);
    assert.equal(tSpawn.spawnDepth, 1);

    // T_spawn blocks self task_reschedule and 2-hop employee_task_create, while keeping bounded task_wait
    await box.employee.updateTask(tSpawn.id, (t) => { t.status = "running"; }, { schedule: false });
    box.employee.busy.set(tSpawn.id, { computer: false, session: "" });
    await assert.rejects(
      box.employee.execute(tSpawn.id, { action: "update", id: tSpawn.id, nextCheckInMinutes: 1 }),
      /派生|自我改期|轮询/,
    );
    await assert.rejects(
      box.employee.execute(tSpawn.id, { action: "add", kind: "todo", text: "二跳派生", key: "tapd:nested" }),
      /二跳|再次创建|派生/,
    );
    const spawnWaitOk = await box.employee.execute(tSpawn.id, { action: "defer", text: "等待 TAPD 工单 #1 回复" });
    assert.equal(spawnWaitOk.value.ok, true);
    assert.equal(spawnWaitOk.value.waitCount, 1);
    box.employee.busy.delete(tSpawn.id);
    box.employee.busy.delete(childId);

    // 4. bgParkCount >= RECURRING_CHILD_MAX_BG_PARKS (12) settles recurring child silently with bgParkCapped=true (excluded from cleanOwnerDone corroboration)
    await box.employee.update((s) => {
      s.memories = [
        {
          id: "mem-bg-cap",
          kind: "procedure",
          claim: "测试 bgParkCapped 不背书记忆",
          scope: "global",
          scene: "any",
          status: "active",
          byUser: false,
          source: "model",
          createdAt: now - 1000,
          updatedAt: now - 1000,
          usefulness: 1,
          usedCount: 0,
        },
      ];
    });
    const bgChildId = "t-bg-cap-child";
    let cancelledSuspension = false;
    await box.employee.update((s) => {
      s.tasks.push({
        id: bgChildId,
        text: "后台睡眠绕过测试",
        status: "running",
        createdAt: now,
        scheduleFiredAt: now,
        scheduleTemplateId: tpl.id,
        runSeq: 2,
        bgParkCount: RECURRING_CHILD_MAX_BG_PARKS,
        recalledMemoryIds: ["mem-bg-cap"],
        profile: "lightweight",
        cwd: process.cwd(),
        owner: { token: "", name: "owner" },
        employeeId: box.employee.employeeId,
        plan: [],
        progress: [],
      });
    });
    box.employee.runtime.run = async () => ({
      kind: "background",
      result: new Promise<string>(() => {}),
      cancel: () => { cancelledSuspension = true; },
    });
    box.employee.busy.set(bgChildId, { computer: false, session: "" });
    const bgJob = (await box.employee.findTask(bgChildId))!;
    await box.employee.run(bgJob);
    const bgSettled = (await box.employee.findTask(bgChildId))!;
    assert.equal(bgSettled.status, "done");
    assert.equal(bgSettled.silent, true);
    assert.equal(bgSettled.bgParkCapped, true);
    assert.equal(bgSettled.backgroundWait, undefined);
    assert.equal(cancelledSuspension, true);
    const mem = ((await box.employee.state()).memories as any[]).find((m) => m.id === "mem-bg-cap");
    assert.deepEqual(mem?.stats?.corroboratedTaskIds || [], [], "bgParkCapped child must not corroborate memories");
  } finally {
    await box.finish();
  }
});

test("a held delivery fails only its own four-hour slot and never replays its actions", async () => {
  const box = await makeHarness();
  try {
    await box.employee.updateProfile(p => { p.deliveryReviewEnabled = true; });
    const start = beijingTimestamp(2026, 11, 24, 5, 59);
    const template = await box.employee.createSchedule({
      title: "巡检", text: "查询告警并推送，无命中静默。回复不超过 200 字，不要贴日志。",
      repeat: { kind: "interval", everyMinutes: 240, windowStart: "02:00", windowEnd: "23:59" },
    }, { name: "owner" }, start);
    const calls: string[] = [], results: any[] = [];
    let requests = 0;
    box.employee.runtime.run = async session => {
      const root = await box.store.session(session);
      calls.push(root.taskId!);
      if (calls.length !== 1) return; // no hits in subsequent windows
      await box.store.append(session, { role: "tool", name: "read", text: "模拟回执：命中 2，已推送，游标已更新" });
      const review = new HostDeliveryGate(box.store, root, new AbortController().signal, new Redactor());
      for (let i = 0; i < 3; i++) {
        const ref = (await box.store.append(session, { role: "assistant", model: "p/m", text: "详".repeat(339) + i })).seq!;
        const result = await box.employee.execute(root.taskId!, {
          action: "complete", text: "已推送", summary: "巡检", deliverableRef: [ref],
        }, undefined, undefined, [], undefined, { hostDeliveryGate: review });
        results.push(result.value);
      }
    };
    let due = template.schedule!.dueAt;
    for (let i = 1; i <= 3; i++) {
      assert.equal((await box.employee.tick(due)).claimed, 1);
      await until(() => calls.length === i && box.employee.busy.size === 0);
      const tpl = (await box.employee.findTask(template.id))!;
      assert.equal(tpl.schedule!.queuedFire, undefined);
      const held = (await box.employee.findTask(calls[0]))!;
      assert.deepEqual(results.map(r => r.code), Array(3).fill("delivery_reply_too_long"));
      assert.deepEqual(results[0].replyLength, { count: 344, limit: 200 });
      assert.equal(held.status, i === 1 ? "waiting" : "failed");
      assert(held.reviewHold?.refs.length);
      assert.equal(held.deliveryVersions?.length, 1);
      assert(held.replyRepair===undefined || held.replyRepair.attempts<=3);
      // Historical repair counters are not active review jobs and cannot restart a settled slot.
      assert.equal(held.pendingDeliveryReview,undefined);
      assert(held.reviewFailures===undefined || held.reviewFailures.count<=3);
      assert(!held.reviewFailures?.trackedGaps?.length,"reply length is not an evidence-gap verdict");
      assert(!held.delivered);
      assert.equal(tpl.scheduleStats!.failedRuns, i === 1 ? 0 : 1);
      assert.equal(tpl.scheduleStats!.silentRuns, i - 1);
      due = tpl.schedule!.dueAt;
      await box.employee.tick(due - 1);
      assert.equal(calls.length, i);
    }
    assert.equal(new Set(calls).size, 3);
    assert.equal(requests, 0);
  } finally { await box.finish(); }
});

test("a real decision or a stale review remains waiting across a schedule boundary", async () => {
  const box = await makeHarness();
  try {
    const template = await box.employee.createSchedule({
      title: "巡检", text: "检查后由用户决定是否继续", repeat: { kind: "interval", everyMinutes: 240 },
    }, { name: "owner" }, beijingTimestamp(2026, 11, 24, 5, 59));
    let child = "";
    box.employee.runtime.run = async session => {
      child = (await box.store.session(session)).taskId!;
      await box.employee.execute(child, { action:"help", text:"请确认范围" });
    };
    await box.employee.tick(template.schedule!.dueAt);
    await until(() => !!child && box.employee.busy.size === 0);
    for (const mode of ["decision", "form", "stale", "verifier"]) {
      await box.employee.updateTask(child, t => {
        t.reviewHold = { session:t.workSession!, revision:(t.revision || 0) + Number(mode === "stale"), refs:[],
          ...(mode === "decision" && { decision:true }), ...(mode === "verifier" && { verifier:true }) };
        t.waitingAssist = mode === "form" ? { kind:"form", fields:[{ key:"scope", label:"范围", type:"text" }] } : undefined;
      });
      const due = (await box.employee.findTask(template.id))!.schedule!.dueAt;
      assert.equal((await box.employee.tick(due)).claimed, 0);
      assert.equal((await box.employee.findTask(child))!.status, "waiting");
    }
  } finally { await box.finish(); }
});

test("only complete, explicit template replacements retire standing rules", async () => {
  const { scheduleRules } = await import("../shared/schedule-supplements");
  const original = ["保留来源", "说明示例\n替换全部长期补充：禁止显示编号", "不要覆盖之前所有补充",
    "长期补充（覆盖全部补充）：", "替换全部长期补充：禁止删除\n[truncated]", "只覆盖第二项：保留标题"];
  assert.deepEqual(scheduleRules(original), { active: original, archived: [] });
  const replacement = "长期补充（覆盖并汇总此前所有补充，每轮生效）：\n仅检查目录";
  const parallel = "长期补充（补充澄清，与之前各条并行生效）：保留排序";
  assert.deepEqual(scheduleRules([...original, replacement, parallel]),
    { active: [replacement, parallel], archived: original });
});

test("scheduled executions and reviews use one active snapshot and retain local instructions and history", async () => {
  const box = await makeHarness();
  const hold = gate();
  try {
    const template = await box.employee.createSchedule({
      title: "演示", text: "核查样例目录。", repeat: { kind: "interval", everyMinutes: 30 },
    }, { name: "owner" }, beijingTimestamp(2026, 10, 1, 10, 0));
    const old = ["旧范围甲", "长期补充（覆盖并汇总此前所有补充，每轮生效）：旧范围乙"];
    const active = ["长期补充（覆盖之前所有补充，以本条为准，每轮生效）：\n核查新版目录", "同时保留日期"];
    await box.employee.updateTask(template.id, t => { t.scheduleSupplements = [...old, ...active]; });
    assert.deepEqual((await box.employee.taskDetail(template.id))?.scheduleSupplements, active);
    box.employee.runtime.run = async (session, prompt) => {
      box.prompts.push(prompt);
      box.taskIds.push((await box.store.session(session)).taskId!);
      await hold.promise;
    };
    await box.employee.tick(template.schedule!.dueAt);
    await until(() => !!box.taskIds.length);
    const child = box.taskIds[0];
    const prompt = box.prompts[0];
    assert.doesNotMatch(prompt, /旧范围|standingSupplements/);
    for (const note of active) assert.equal(prompt.split(note).length, 2);
    const resume = (id: string, text: string) => box.employee.control({ id, action: "resume", text });
    const local = "本轮附带文件数";
    await resume(child, local);
    const newer = "替换全部长期补充：核对清单" + "样".repeat(850) + "必须附版本号";
    await resume(template.id, newer);
    const extra = "保留排序";
    await resume(template.id, extra);
    const run = (await box.employee.findTask(child))!;
    assert.equal((await resume(template.id, extra)).duplicate, true);
    assert.equal((await box.employee.findTask(child))!.revision, run.revision);
    assert.deepEqual((await box.employee.taskDetail(template.id))?.scheduleSupplementHistory, [...old, ...active]);
    assert.deepEqual((await box.employee.findTask(template.id))?.scheduleSupplements, [newer, extra]);
    assert.equal(run.scheduleSupplementHistory, undefined);
    assert.doesNotMatch(run.answer!, /旧范围|新版目录|同时保留日期/);
    const root = await box.store.session(run.workSession!);
    root.modelTextV1 = undefined;
    // Active user requirements and local supplements still feed the host
    // requirement gate; historical replaced rules stay in the read-only history.
    const {reviewAnswer}=await import("../server/core/review-input");
    const supplement=reviewAnswer(run);
    for (const item of [newer,extra,local]) assert.equal(supplement.split(item).length,2);
    assert.doesNotMatch(supplement,/旧范围|新版目录|同时保留日期/);
  } finally { hold.release(); await box.finish(); }
});

test("shortening a standing replacement is delivered once, without replaying a stale prefix", async () => {
  const { Engine } = await import("../server/core/engine");
  const { standingAnswer } = await import("../shared/schedule-supplements");
  const snapshot = standingAnswer(["替换全部长期补充：只读"]);
  const delivered = snapshot + "文档";
  const session = { id: "work", taskId: "run", employeeId: "bot", scheduleTemplateId: "template" };
  const task = { answer: snapshot, supplementPending: true, scheduleTemplateId: "template" };
  const engine = Object.assign(Object.create(Engine.prototype), {
    store: { sharedMessages: async () => ({ rows: [{ taskInput: { answer: delivered } }] }) },
    employeeFor: async () => ({ findTask: async () => task }),
  });
  const steer: any[] = [];
  await engine.queuePendingSupplement(session, steer);
  await engine.queuePendingSupplement(session, steer);
  assert.deepEqual(steer.map(m => m.text), [snapshot]);
  assert(await engine.admitWorkSteer(session, steer[0]));
  task.answer = delivered;
  assert.equal(await engine.admitWorkSteer(session, steer[0]), false);
});
