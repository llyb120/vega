import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../server/core/store";
import { Vault } from "../server/core/vault";
import {
  Employee,
  RECURRING_CHILD_MAX_WAITS,
  TASK_WAIT_BACKOFF_MINUTES,
  nextTaskWaitMinutes,
  type EmployeeRuntime,
} from "../server/core/employee";
import { beijingDateTime } from "../shared/time";

async function fixture() {
  const store = await Store.open(":memory:");
  const runtime: EmployeeRuntime = {
    run: async () => {},
    cancel() {},
    isRunning: () => false,
    emit() {},
    config: () => ({ scenes: { lightweight: ["fixture/model"], coding: ["fixture/model"], computer: ["fixture/model"] } }),
    isolated: true,
  };
  const employee = new Employee(store, new Vault(store), runtime);
  employee.closed = true;
  const created = await employee.execute("", { action: "add", kind: "todo", text: "等待外部结果" });
  return { store, employee, id: created.value.id };
}

async function markRunning(employee: Employee, id: string) {
  await employee.update((state) => {
    employee.task(state, id).status = "running";
  });
  employee.busy.set(id, { computer: false, session: "" });
}

test("task_wait backoff ladder follows 1 -> 3 -> 4 -> 10 -> 15 -> 30 -> 60 minutes and caps at 60", () => {
  assert.deepEqual([...TASK_WAIT_BACKOFF_MINUTES], [1, 3, 4, 10, 15, 30, 60]);
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 7].map((streak) => nextTaskWaitMinutes(streak)), [1, 3, 4, 10, 15, 30, 60, 60]);
  assert.equal(nextTaskWaitMinutes(-3), 1);
});

test("consecutive deferrals apply progressive backoff and ignore requested delayMinutes", async () => {
  const { store, employee, id } = await fixture();
  try {
    const expected = [1, 3, 4, 10, 15, 30, 60, 60];
    for (let i = 0; i < expected.length; i++) {
      await markRunning(employee, id);
      const before = Date.now();
      const args = i === 0
        ? { action: "defer", text: `wait-${i + 1}`, nextCheckInMinutes: 60 }
        : { action: "defer", text: `wait-${i + 1}` };
      const receipt = await employee.execute(id, args);
      const after = Date.now();
      const task = employee.task(await employee.state(), id);
      const minutes = expected[i];
      assert.equal(task.status, "deferred");
      assert.equal(task.waitStreak, i + 1);
      assert.equal(receipt.value.delayMinutes, minutes);
      assert.equal(receipt.value.waitStreak, i + 1);
      assert.equal(receipt.value.nextCheckAt, beijingDateTime(task.nextCheckAt));
      assert(task.nextCheckAt >= before + minutes * 60_000 - 1000 && task.nextCheckAt <= after + minutes * 60_000 + 1000, `step ${i + 1} expected ${minutes}m`);
    }
  } finally {
    employee.close();
    await store.close();
  }
});

test("no-op progress preserves waitStreak while plan advancement resets backoff to 1 minute", async () => {
  const { store, employee, id } = await fixture();
  const initialPlan = [
    { content: "等待外部接口", status: "in_progress" },
    { content: "继续处理", status: "pending" },
  ];
  try {
    await markRunning(employee, id);
    await employee.execute(id, { action: "progress", text: "登记计划", plan: initialPlan });
    assert.equal((await employee.execute(id, { action: "defer", text: "第1次等待" })).value.delayMinutes, 1);

    // Repeating the same plan with no stepOutput must NOT reset waitStreak.
    await markRunning(employee, id);
    await employee.execute(id, { action: "progress", text: "仍在等待", plan: initialPlan });
    assert.equal((await employee.execute(id, { action: "defer", text: "第2次等待" })).value.delayMinutes, 3);

    // Advancing the plan resets waitStreak so a later wait starts from 1 minute again.
    await markRunning(employee, id);
    await employee.execute(id, {
      action: "progress",
      text: "接口已完成，进入下一步",
      plan: [
        { content: "等待外部接口", status: "completed" },
        { content: "继续处理", status: "in_progress" },
      ],
    });
    const resetTask = employee.task(await employee.state(), id);
    assert.equal(resetTask.waitStreak, undefined);
    const nextWait = await employee.execute(id, { action: "defer", text: "新一阶段等待" });
    assert.equal(nextWait.value.delayMinutes, 1);
    assert.equal(nextWait.value.waitStreak, 1);
  } finally {
    employee.close();
    await store.close();
  }
});

test("user supplement, answer, and resume reset waitStreak back to 1 minute", async () => {
  const { store, employee, id } = await fixture();
  try {
    // Advance streak to 2 (1m -> 3m)
    await markRunning(employee, id);
    await employee.execute(id, { action: "defer", text: "wait 1" });
    employee.busy.delete(id);
    await markRunning(employee, id);
    assert.equal((await employee.execute(id, { action: "defer", text: "wait 2" })).value.delayMinutes, 3);
    employee.busy.delete(id);

    // Non-duplicate supplement resets waitStreak
    await employee.control({ action: "resume", id, text: "已补充上下文" });
    assert.equal(employee.task(await employee.state(), id).waitStreak, undefined);
    await markRunning(employee, id);
    assert.equal((await employee.execute(id, { action: "defer", text: "after supplement" })).value.delayMinutes, 1);
    employee.busy.delete(id);

    // task_ask_user (help) -> answer resets waitStreak
    await markRunning(employee, id);
    await employee.execute(id, { action: "help", text: "请确认环境" });
    employee.busy.delete(id);
    await employee.control({ action: "answer", id, text: "使用预发环境" });
    assert.equal(employee.task(await employee.state(), id).waitStreak, undefined);
    await markRunning(employee, id);
    assert.equal((await employee.execute(id, { action: "defer", text: "after answer" })).value.delayMinutes, 1);
    employee.busy.delete(id);

    // stop -> resume resets waitStreak
    await employee.control({ action: "stop", id });
    await employee.control({ action: "resume", id });
    assert.equal(employee.task(await employee.state(), id).waitStreak, undefined);
    await markRunning(employee, id);
    assert.equal((await employee.execute(id, { action: "defer", text: "after stop/resume" })).value.delayMinutes, 1);
    employee.busy.delete(id);
  } finally {
    employee.close();
    await store.close();
  }
});

test("explicit nextAt uses the exact Beijing timestamp rather than overriding with backoff", async () => {
  const { store, employee, id } = await fixture();
  try {
    await markRunning(employee, id);
    const receipt = await employee.execute(id, { action: "defer", text: "约定时间复查", nextAt: "2035-01-02 09:30" });
    const task = employee.task(await employee.state(), id);
    assert.equal(task.status, "deferred");
    assert.equal(receipt.value.nextCheckAt, "2035-01-02 09:30");
    assert.equal(receipt.value.delayMinutes, undefined);
    assert.equal(beijingDateTime(task.nextCheckAt), "2035-01-02 09:30");
  } finally {
    employee.close();
    await store.close();
  }
});

test("recurring task mid-cycle task_wait warns against silent-tick misuse and tick() preserves future schedule.dueAt", async () => {
  const { store, employee, id } = await fixture();
  try {
    const now = Date.now();
    const futureDue = now + 50 * 60_000;
    await employee.update((state) => {
      const t = employee.task(state, id);
      t.schedule = { dueAt: futureDue, repeat: { kind: "interval", everyMinutes: 60 }, request: "每小时巡检" };
    });

    await markRunning(employee, id);
    const receipt = await employee.execute(id, { action: "defer", text: "等待本拍构建结果" });
    assert.match(String(receipt.value.next), /重复定时任务.*勿调用 task_wait/);
    employee.busy.delete(id);

    // Simulate the 1-minute task_wait wakeup arriving BEFORE futureDue: tick() must NOT drift schedule.dueAt!
    const wakeAt = now + 2 * 60_000;
    await employee.update((state) => {
      employee.task(state, id).nextCheckAt = wakeAt;
    });
    employee.closed = false;
    try {
      const tickRes = await employee.tick(wakeAt);
      assert.equal(tickRes.claimed, 1);
      const after = employee.task(await employee.state(), id);
      assert.equal(after.schedule?.dueAt, futureDue, "mid-cycle task_wait wakeup must preserve future schedule.dueAt");
      assert.notEqual(after.wake?.kind, "schedule");
    } finally {
      employee.closed = true;
    }
  } finally {
    employee.close();
    await store.close();
  }
});

test("CLS incident replay: recurring child blocks task_reschedule, fake/no-work task_wait, resumeAt/plan-tweak backoff bypass, and caps waitCount at 6", async () => {
  const store = await Store.open(":memory:");
  const runtime: EmployeeRuntime = {
    run: async () => {},
    cancel() {},
    isRunning: () => false,
    emit() {},
    config: () => ({ scenes: { lightweight: ["fixture/model"], coding: ["fixture/model"], computer: ["fixture/model"] } }),
    isolated: true,
  };
  const employee = new Employee(store, new Vault(store), runtime);
  employee.closed = true;
  try {
    const now = Date.now();
    const tpl = await employee.createSchedule(
      { title: "CLS 告警巡检", text: "每小时检查 CLS 日志", repeat: { kind: "interval", everyMinutes: 60 } },
      { name: "owner" },
      now,
    );
    const childId = "t-cls-child-1";
    const childSession = await store.newSession({
      title: "cls-child",
      cwd: process.cwd(),
      employeeId: employee.employeeId,
      taskId: childId,
      scene: "lightweight",
      model: "fixture/model",
    });
    await store.append(childSession.id, { role: "user", text: "执行每小时 CLS 巡检" });
    await employee.update((s) => {
      s.tasks.push({
        id: childId,
        text: "每小时检查 CLS 日志",
        status: "running",
        createdAt: now,
        scheduleFiredAt: now,
        scheduleTemplateId: tpl.id,
        scheduleNextDueAt: now + 60 * 60_000,
        runSeq: 1,
        profile: "lightweight",
        cwd: process.cwd(),
        owner: { token: "", name: "owner" },
        employeeId: employee.employeeId,
        workSession: childSession.id,
        plan: [],
        progress: [],
      });
      const parent = employee.task(s, tpl.id);
      parent.schedule!.dueAt = now + 180 * 60_000;
      parent.nextCheckAt = parent.schedule!.dueAt;
      parent.scheduleStats = { totalRuns: 1, deliveredRuns: 0, silentRuns: 0, failedRuns: 0, activeRunId: childId, activeRunStatus: "running" };
    });
    employee.busy.set(childId, { computer: false, session: childSession.id });

    // 1. task_reschedule(delayMinutes=1) is hard-rejected on recurring child
    await assert.rejects(
      employee.execute(childId, { action: "update", id: childId, nextCheckInMinutes: 1 }),
      /周期定时|不能改期|reschedule/i,
    );

    // 2. Zero-work guard rejects task_wait before any substantive tool call in the child session
    const noWork = await employee.execute(childId, { action: "defer", text: "等待构建 job-42 完成" });
    assert.equal(noWork.value.ok, false);
    assert.equal(noWork.value.code, "recurring_wait_no_external_work");

    // Record a substantive tool call so legitimate external waits are allowed
    await store.append(childSession.id, { role: "tool", name: "bash", callId: "c1", text: '{"jobId":"build-42","status":"submitted"}' });

    // 3. Fake next-cycle checkpoint ("等待下次巡检") is rejected with recurring_wait_misuse
    for (const fake of ["等待下次巡检", "本轮巡检正常，等待下一周期再检查", "waiting for next cycle"]) {
      const bad = await employee.execute(childId, { action: "defer", text: fake });
      assert.equal(bad.value.ok, false, `fake checkpoint must be rejected: ${fake}`);
      assert.equal(bad.value.code, "recurring_wait_misuse");
    }

    // 4. Genuine external checkpoint succeeds (Wait #1 = 1m)
    const w1 = await employee.execute(childId, { action: "defer", text: "已提交构建任务 job_id=build-42，等待回调" });
    assert.equal(w1.value.ok, true);
    assert.equal(w1.value.delayMinutes, 1);
    assert.equal(w1.value.waitCount, 1);

    // 5. Cosmetic plan edit (no newly completed step) must NOT reset waitStreak
    await markRunning(employee, childId);
    await employee.execute(childId, {
      action: "progress",
      text: "初始化计划",
      plan: [
        { content: "提交构建", status: "in_progress" },
        { content: "验收结果", status: "pending" },
      ],
    });
    await employee.execute(childId, {
      action: "progress",
      text: "仅微调文案",
      plan: [
        { content: "提交构建（检查中）", status: "in_progress" },
        { content: "验收结果", status: "pending" },
      ],
    });
    // 6. resumeAt = now + 1m cannot bypass backoff floor (streak=1 -> floor is 3m!)
    const beforeW2 = Date.now();
    const soonBeijing = beijingDateTime(beforeW2 + 60_000);
    const w2 = await employee.execute(childId, {
      action: "defer",
      text: "构建 job_id=build-42 仍在运行，继续等待",
      nextAt: soonBeijing,
    });
    assert.equal(w2.value.ok, true);
    assert.equal(w2.value.waitCount, 2);
    assert.equal(w2.value.waitStreak, 2);
    const childAfterW2 = (await employee.findTask(childId))!;
    assert.ok(childAfterW2.nextCheckAt >= beforeW2 + 3 * 60_000 - 1500, "resumeAt must be clamped up to >= 3m backoff floor");

    // 7. Monotonic waitCount caps at RECURRING_CHILD_MAX_WAITS (6) even when plan steps keep completing
    for (let step = 3; step <= RECURRING_CHILD_MAX_WAITS; step++) {
      await markRunning(employee, childId);
      await employee.execute(childId, {
        action: "progress",
        text: `完成步骤 ${step}`,
        plan: Array.from({ length: step }, (_, idx) => ({ content: `步骤-${idx + 1}`, status: "completed" })),
      });
      const wk = await employee.execute(childId, {
        action: "defer",
        text: `等待异步导出任务 job_id=exp-${step} 完成`,
      });
      assert.equal(wk.value.ok, true);
      assert.equal(wk.value.waitCount, step);
    }

    await markRunning(employee, childId);
    const overCap = await employee.execute(childId, {
      action: "defer",
      text: "等待异步导出任务 job_id=exp-7 完成",
    });
    assert.equal(overCap.value.ok, false);
    assert.equal(overCap.value.code, "recurring_wait_budget_exhausted");
    assert.equal(overCap.value.waitCount, RECURRING_CHILD_MAX_WAITS);
  } finally {
    employee.close();
    await store.close();
  }
});

test("task_wait wakeup prompt reminds the model to stay on backoff instead of interrupting the user", async () => {
  const store = await Store.open(":memory:");
  let capturedPrompt = "";
  const runtime: EmployeeRuntime = {
    run: async (session, prompt) => {
      capturedPrompt = prompt;
      await store.append(session, { role: "user", text: prompt });
      await employee.execute(id, { action: "defer", text: "已提交澄清，继续退避等待" });
    },
    cancel() {},
    isRunning: () => false,
    emit() {},
    config: () => ({ scenes: { lightweight: ["fixture/model"], coding: ["fixture/model"], computer: ["fixture/model"] } }),
    isolated: true,
  };
  const employee = new Employee(store, new Vault(store), runtime);
  employee.closed = true;
  const id = (await employee.execute("", { action: "add", kind: "todo", text: "跟进外部澄清" })).value.id;
  try {
    // First run calls task_wait (waitStreak -> 1).
    let job = (await employee.findTask(id))!;
    await employee.update((s) => { employee.task(s, id).status = "running"; });
    employee.busy.set(id, { computer: false, session: "" });
    await (employee as any).run(job);

    // Second run wakes up from task_wait: prompt must carry single-line backoff continuation guidance.
    capturedPrompt = "";
    job = (await employee.findTask(id))!;
    await employee.update((s) => { employee.task(s, id).status = "running"; });
    employee.busy.set(id, { computer: false, session: "" });
    await (employee as any).run(job);

    assert.ok(!capturedPrompt.includes("跟进外部澄清") && !capturedPrompt.includes("当前计划和恢复点"));
    assert.match(capturedPrompt, /已提交澄清，继续退避等待/);
    assert.match(capturedPrompt, /\n提交过的作业和同一轮澄清只检查原结果、不重复发送；[^\n]*继续调用 task_wait 自动退避复查（已连续等待 1 次、下一档退避 3 分钟，普通任务不限自动复查次数）[^\n]*勿仅因暂未回复改调 task_ask_user/);

    // When a recurring task has exhausted its per-run wait cap, the wakeup prompt must NOT ask it to call task_wait again.
    capturedPrompt = "";
    await employee.update((s) => {
      const t = employee.task(s, id);
      t.scheduleTemplateId = "tpl-1";
      t.waitCount = RECURRING_CHILD_MAX_WAITS;
      t.status = "running";
    });
    job = (await employee.findTask(id))!;
    employee.busy.set(id, { computer: false, session: "" });
    await (employee as any).run(job);
    assert.doesNotMatch(capturedPrompt, /继续调用 task_wait 自动退避复查/);
  } finally {
    employee.close();
    await store.close();
  }
});
