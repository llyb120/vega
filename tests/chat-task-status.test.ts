import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { computed, ref } from "vue";
import { filesArchiveBase, renderMarkdown } from "../web/src/markdown.js";
import { deliveryQualityLabel, isPartialDelivery, planStepGateLabel, taskLabel } from "../web/src/task-status.js";

const source = readFileSync("web/src/ChatMessage.vue", "utf8");

test("task cards use current status, only use deleted for an explicit deletion, never a partial or unloaded list", () => {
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
  assert.equal(statusOf(task), "unavailable", "a loaded employee list is still filtered and paginated");
  props.tasks = undefined;
  props.taskStatus = { t1: "deleted" };
  assert.equal(statusOf(task), "deleted", "group status is supplied by the server");
  assert.equal(taskLabel("deleted"), "已删除");
  assert.match(source, /:disabled="taskLinkUnavailable\(statusOf\(task\)\)"/);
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

test("ChatMessage archiveBase resolves bare screenshots for topic replies, cross-employee group topics, and active topic fallbacks", () => {
  const start = source.indexOf("const taskInfoOf =");
  const end = source.indexOf("const canExport =");
  assert(start >= 0 && end > start, "ChatMessage archiveBase block should exist");
  const slice = source.slice(start, end);
  const setup = [
    source.match(/const taskInfoOf = [\s\S]*?\n\};/)![0],
    source.match(/const loadedLinkedTask = [\s\S]*?const linkedTaskId = .*?;/)![0],
    source.match(/const archiveTaskId = [\s\S]*?const archiveBase = .*?;/)![0],
    "({ archiveTaskId, archiveEmployeeId, archiveBase })",
  ].join("\n");
  assert(slice.includes("archiveTaskId"));

  const evalArchive = (props: any) =>
    vm.runInNewContext(setup, { props, computed, ref, archiveRow: computed(() => props.message.archiveRow), filesArchiveBase, taskExportMarkdown: () => "" });

  const shot = "180bb1935d6e412294c774758e5463ca.jpg";

  // 1. Historical topic reply (has topicTaskId, no message.tasks): renders bare screenshot filename as <img>.
  const topicReply = evalArchive({
    employeeId: "emp-1",
    message: { role: "assistant", topicTaskId: "task-fm27", author: { kind: "employee", id: "emp-1", name: "走查助手" } },
    taskById: new Map(),
  });
  assert.equal(topicReply.archiveBase.value, "/api/files/employees/emp-1/task-fm27");
  assert.match(
    renderMarkdown(`![FM27商店排行乱码](${shot})`, { archiveBase: topicReply.archiveBase.value }).html,
    new RegExp(`<img src="/api/files/employees/emp-1/task-fm27/${shot}" alt="FM27商店排行乱码"`),
  );

  // 2. Group topic reply by a different employee resolves to the task owner's employeeId.
  const crossMember = evalArchive({
    employeeId: "emp-other",
    message: { role: "assistant", topicTaskId: "task-fm27", author: { kind: "employee", id: "emp-other", name: "热心市民B" } },
    taskById: new Map([["task-fm27", { id: "task-fm27", employeeId: "emp-owner" }]]),
  });
  assert.equal(crossMember.archiveBase.value, "/api/files/employees/emp-owner/task-fm27");

  // 3. Topic message without topicTaskId/tasks falls back to active archiveTask.
  const topicFallback = evalArchive({
    employeeId: "emp-other",
    archiveTask: { id: "task-fm27", employeeId: "emp-owner" },
    message: { role: "assistant", author: { kind: "employee", id: "emp-other", name: "热心市民B" } },
  });
  assert.equal(topicFallback.archiveBase.value, "/api/files/employees/emp-owner/task-fm27");

  // 4. Plain non-task message leaves archiveBase undefined; user-authored message never uses userId as employeeId.
  assert.equal(evalArchive({ employeeId: "emp-1", message: { role: "assistant" } }).archiveBase.value, undefined);
  assert.equal(
    evalArchive({ employeeId: "user-1", message: { role: "user", topicTaskId: "task-fm27", author: { kind: "user", id: "user-1", name: "我" } } }).archiveBase.value,
    undefined,
  );

  // 5. GroupChat and EmployeeChat wire activeTopicArchive into ChatMessage; GroupChat merges taskMeta into chatTaskLookup.
  const groupSrc = readFileSync("web/src/GroupChat.vue", "utf8");
  const empSrc = readFileSync("web/src/EmployeeChat.vue", "utf8");
  assert.match(groupSrc, /:archive-task="activeTopicArchive"/);
  assert.match(groupSrc, /:task-by-id="chatTaskLookup"/);
  assert.match(empSrc, /:archive-task="activeTopicArchive"/);
});
