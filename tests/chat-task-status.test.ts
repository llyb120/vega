import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { deliveryQualityLabel, isPartialDelivery, planStepGateLabel, taskLabel } from "../web/src/task-status.js";

const source = readFileSync("web/src/ChatMessage.vue", "utf8");

test("task cards use current status, mark confirmed missing tasks deleted, and do not mark unloaded lists", () => {
  const code = source.match(/const statusOf = .*;/)![0];
  const props: any = { taskStatus: {}, tasks: undefined };
  const statusOf = vm.runInNewContext(code + "\nstatusOf", { props });
  const task = { id: "t1", status: "waiting" };
  assert.equal(statusOf(task), "waiting", "the task list has not loaded yet");
  props.tasks = [{ id: "t1", status: "running" }];
  props.taskStatus = { t1: "running" };
  assert.equal(statusOf(task), "running");
  props.tasks = [];
  props.taskStatus = {};
  assert.equal(statusOf(task), "deleted");
  props.tasks = undefined;
  props.taskStatus = { t1: "deleted" };
  assert.equal(statusOf(task), "deleted", "group status is supplied by the server");
  assert.equal(taskLabel("deleted"), "已删除");
  assert.match(source, /:disabled="statusOf\(task\) === 'deleted'"/);
  assert.match(source, /任务已删除：/);
  assert.match(readFileSync("web/src/App.vue", "utf8"), /canManage: false, tasks: undefined/, "a placeholder is not a loaded empty list");
});

test("partial delivery badge and subtle PlanStep gate label helpers and UI bindings work cleanly", () => {
  assert.equal(isPartialDelivery({ deliveryQuality: "partial" }), true);
  assert.equal(isPartialDelivery({ deliveryQuality: "full" }), false);
  assert.equal(isPartialDelivery({}), false);
  assert.equal(deliveryQualityLabel("partial"), "部分交付");
  assert.equal(deliveryQualityLabel("full"), "");

  assert.equal(planStepGateLabel("clarify"), "需澄清");
  assert.equal(planStepGateLabel("approval"), "需审批");
  assert.equal(planStepGateLabel("verify"), "需核验");
  assert.equal(planStepGateLabel("external_wait"), "等外部回应");
  assert.equal(planStepGateLabel("user_confirm"), "需用户确认");
  assert.equal(planStepGateLabel({ kind: "confirm" }), "需确认");
  assert.equal(planStepGateLabel({ label: "上线前门禁" }), "上线前门禁");
  assert.equal(planStepGateLabel(true), "门禁");
  assert.equal(planStepGateLabel(undefined), "");

  const detailSrc = readFileSync("web/src/TaskDetail.vue", "utf8");
  assert.match(detailSrc, /isPartialDelivery\(task\)/);
  assert.match(detailSrc, /部分交付/);
  assert.match(detailSrc, /planStepGateLabel\(step\.gate\)/);
  assert.match(detailSrc, /class="step-gate"/);

  const listSrc = readFileSync("web/src/EmployeeTasks.vue", "utf8");
  assert.match(listSrc, /isPartialDelivery\(/);
  assert.match(listSrc, /部分交付/);
});
