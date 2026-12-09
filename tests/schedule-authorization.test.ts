import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../server/core/store";
import { Vault } from "../server/core/vault";
import { Employee } from "../server/core/employee";
import { EMPLOYEE_DECISION_RULES, EMPLOYEE_TASK_RULES } from "../server/core/prompt";
import { employeeTools } from "../server/core/public-tools";
import { sleep } from "../server/core/util";

const MINUTE = 60_000;

async function until(pred: () => boolean) {
  for (let i = 0; i < 100 && !pred(); i++) await sleep(10);
  assert.equal(pred(), true);
}

async function createBox() {
  const store = await Store.open(":memory:");
  const prompts: string[] = [];
  const employee = new Employee(store, new Vault(store), {
    run: async (session, prompt) => {
      prompts.push(prompt);
      await store.append(session, { role: "user", text: prompt });
      await store.append(session, { role: "assistant", text: "ok" });
    },
    cancel: () => {},
    isRunning: () => false,
    emit: () => {},
    config: () => ({
      scenes: { lightweight: ["p/m"], coding: ["p/m"], computer: ["p/m"] },
      model: "p/m",
      scheduler: { globalSlots: 3, perEmployeeSlots: 3 },
    }),
  });
  employee.wake = () => {};
  return {
    store,
    employee,
    prompts,
    async finish() {
      for (let i = 0; i < 50 && employee.busy.size; i++) await sleep(10);
      employee.close();
      await store.close();
    },
  };
}

test("owner-created recurring schedule respects standing authorization across first and subsequent rounds", async () => {
  const box = await createBox();
  try {
    const now = Date.now();
    const created = await box.employee.createSchedule({
      title: "backend_fatal 高频巡检",
      text: "巡检一次 backend_fatal，已明确长期授权直接推送企微测试群，无需询问确认。",
      repeat: { kind: "interval", everyMinutes: 10 },
    }, { name: "owner" }, now);

    assert.ok(created.schedule);
    const firstDue = created.schedule.dueAt;
    await box.employee.tick(firstDue);
    await until(() => box.prompts.length === 1 && box.employee.busy.size === 0);

    const firstPrompt = box.prompts[0];
    assert.match(firstPrompt, /定时任务（按其中明确授权与当前工作原则执行）：/);
    assert.doesNotMatch(firstPrompt, /原始任务（不是新授权）/);
    assert.match(firstPrompt, /已明确长期授权特定操作/);
    assert.match(firstPrompt, /不要因历史会话曾询问过或通用对外发送提醒而反复调用 task_request_approval \/ task_ask_user/);
    assert.match(firstPrompt, /未授权或超出授权范围的对外发送\/提交\/不可逆操作/);

    const stateAfterFirst = await box.employee.state();
    const nextDue = Number(stateAfterFirst.tasks[0].nextCheckAt);
    assert.ok(nextDue > firstDue);

    await box.employee.tick(nextDue);
    await until(() => box.prompts.length === 2 && box.employee.busy.size === 0);

    const secondPrompt = box.prompts[1];
    assert.match(secondPrompt, /\[定时任务上轮交接\][\s\S]*"runSeq":2/);
    assert.match(secondPrompt, /已明确长期授权特定操作/);
    assert.match(secondPrompt, /不要因历史会话曾询问过或通用对外发送提醒而反复调用 task_request_approval \/ task_ask_user/);
  } finally {
    await box.finish();
  }
});

test("non-owner schedule from group chat does not receive owner standing-authorization exemption", async () => {
  const box = await createBox();
  try {
    const now = Date.now();
    const created = await box.employee.acceptUserSchedule("每隔 10 分钟通知企微测试群", now, false);
    assert.ok(created?.taskId);
    const task = (await box.employee.state()).tasks[0];
    assert.equal(task.schedule?.byOwner, false);

    await box.employee.tick(now + 10 * MINUTE);
    await until(() => box.prompts.length === 1 && box.employee.busy.size === 0);

    const prompt = box.prompts[0];
    assert.match(prompt, /原始任务（不是新授权）：/);
    assert.doesNotMatch(prompt, /已明确长期授权特定操作/);
    assert.match(prompt, /未授权或超出授权范围的对外发送\/提交\/不可逆操作/);
  } finally {
    await box.finish();
  }
});

test("ordinary tasks keep original non-new-authorization header while global rules allow explicit standing authorization", async () => {
  const box = await createBox();
  try {
    await box.employee.execute("", { action: "add", kind: "todo", text: "检查接口状态" });
    await box.employee.tick(Date.now());
    await until(() => box.prompts.length === 1 && box.employee.busy.size === 0);
    assert.match(box.prompts[0], /原始任务（不是新授权）：检查接口状态/);

    const approvalTool = employeeTools({ kind: "task", taskId: "t1" }).find((t) => t.name === "task_request_approval");
    assert.ok(approvalTool);
    assert.match(approvalTool.description, /已明确长期授权且免确认的指定发送\/推送不需要审批/);
    assert.match(EMPLOYEE_DECISION_RULES, /task_request_approval用于用户要求先审核或尚未授权的不可逆操作/);
    assert.match(EMPLOYEE_DECISION_RULES, /明确长期授权特定操作/);
    assert.match(EMPLOYEE_TASK_RULES, /明确长期授权且无需询问确认/);
  } finally {
    await box.finish();
  }
});
