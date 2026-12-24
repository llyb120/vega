import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { ref, reactive, computed, watch, nextTick } from "vue";
import { mergeChatSnapshot } from "../web/src/unread.js";
import { formatRoute } from "../web/src/router.js";
const source = readFileSync("web/src/App.vue", "utf8");
const between = (start: string, end: string) => source.slice(source.indexOf(start), source.indexOf(end));

function employeeWorkspace(requested = "", list = [{ id: "ea", activeTasks: 0 }, { id: "eb", activeTasks: 0 }]) {
  const calls: string[] = [], notices: string[] = [];
  const context: any = {
    mergeChatSnapshot,
    user: ref({ id: "alice" }), selectedEmployee: ref(requested), employees: ref([]), activeTaskCount: ref(0), employee: ref({}),
    employeeSessionVersion: ref(0), pruneChatCache: async () => {},
    employeeSession: ref(""), employeeEvent: ref(null), employeeTab: ref("chat"), employeeExecutionOpen: ref(false),
    employeeTaskFilter: ref("active"), employeeTaskFocus: ref(""), dutyOpen: ref(false), memoryID: ref(""), taskText: ref(""), employeeError: ref(""),
    employeeComposers: ref({}), creatingEmployee: ref(false), view: ref("employee"), closeNavigation() {},
    ended: (status: string) => ["done", "failed", "stopped", "cancelled", "sealed"].includes(status), toast: (text: string) => notices.push(text),
    api: async (path: string) => { calls.push(path); return path === "/employees" ? list : { id: path.split("?")[0].split("/").at(-1) }; },
  };
  const methods = vm.runInNewContext(between("let employeeLoadVersion =", "function employeeApi(") + between("async function chooseEmployee(", "async function createEmployee(") + between("async function openEmployeeTask(", "async function employeeTabChanged(") + "\n({ loadEmployee, chooseEmployee, openEmployeeTaskOf })", context);
  context.refreshEmployee = methods.loadEmployee;
  return { ...context, ...methods, calls, notices, setApi: (api: any) => { context.api = api; }, setPrune: (prune: any) => { context.pruneChatCache = prune; } };
}

test("a requested employee (from the address bar) is loaded directly on refresh", async () => {
  const refreshed = employeeWorkspace("eb");
  await refreshed.loadEmployee();
  assert.equal(refreshed.selectedEmployee.value, "eb");
  assert.equal(refreshed.employee.value.id, "eb");
  assert.deepEqual(refreshed.calls, ["/employees", "/employees/eb?stepSummaries=1&chatSummaries=1"]);
  refreshed.calls.length = 0;
  await refreshed.loadEmployee(true);
  assert.deepEqual(refreshed.calls, ["/employees", "/employees/eb?stepSummaries=1&chatSummaries=1"]);
  const first = employeeWorkspace();
  await first.loadEmployee();
  assert.equal(first.selectedEmployee.value, "ea", "no request: the first visible employee");
});

test("switching to a known bot mounts its cached chat before workspace requests finish", async () => {
  const state = employeeWorkspace();
  await state.loadEmployee();
  let release!: (value: any) => void;
  state.setApi((path: string) => path === "/employees" ? new Promise((resolve) => release = resolve) : Promise.resolve({ id: "eb" }));
  const choosing = state.chooseEmployee("eb");
  assert.equal(state.employee.value.id, "eb");
  assert.equal(state.employeeComposers.value.eb.text, "");
  assert.equal(state.employee.value.canManage, false, "management waits for fresh authorized details");
  release([{ id: "ea", activeTasks: 0 }, { id: "eb", activeTasks: 0 }]);
  await choosing;
});

test("successful bot-list refresh prunes deleted bots; stale lists cannot undo a newer selection", async () => {
  const state = employeeWorkspace();
  await state.loadEmployee();
  const pruned: any[] = [];
  state.setPrune(async (...args: any[]) => pruned.push(args));
  let release!: (value: any) => void, lists = 0;
  state.setApi((path: string) => {
    if (path !== "/employees") return Promise.resolve({ id: "eb" });
    if (++lists === 1) return new Promise((resolve) => release = resolve);
    return Promise.resolve([{ id: "eb", activeTasks: 0 }]);
  });
  const stale = state.loadEmployee();
  await state.chooseEmployee("eb");
  release([{ id: "ea", activeTasks: 0 }]);
  await stale;
  assert.equal(state.selectedEmployee.value, "eb");
  assert.deepEqual(pruned.map(([user, ids]) => [user, Array.from(ids)]), [["alice", ["eb"]]]);
});

test("an inaccessible or deleted employee URL falls back only after checking the visible list", async () => {
  const state = employeeWorkspace("hidden", [{ id: "ea", activeTasks: 0 }]);
  await state.loadEmployee();
  assert.equal(state.selectedEmployee.value, "ea");
  assert(!state.calls.includes("/employees/hidden"), "URL IDs are not authorization to read another employee");
  const empty = employeeWorkspace("hidden", []);
  await empty.loadEmployee();
  assert.equal(empty.selectedEmployee.value, "");
  assert.deepEqual(empty.calls, ["/employees"]);
});

test("an employee link remains intact through login and is resolved after authentication", async () => {
  const state = employeeWorkspace("eb");
  state.user.value = null;
  await state.loadEmployee();
  assert.equal(state.calls.length, 0);
  assert.equal(state.selectedEmployee.value, "eb");
  state.user.value = { id: "bob" };
  await state.loadEmployee();
  assert.equal(state.employee.value.id, "eb");
});

test("employee deletion requires confirmation, removes only its own draft and chooses a remaining employee", async () => {
  const calls: any[] = [], cleared: any[] = [], context: any = {
    employee: ref({ id: "ea", name: "Delete" }), selectedEmployee: ref("ea"), employeeDeleting: ref(false),
    user: ref({ id: "alice" }), employeeLoadVersion: 0, clearChatCache: async (...args: any[]) => cleared.push(args),
    employeeComposers: ref({ ea: { text: "delete draft" }, eb: { text: "keep draft" } }), employeeSession: ref(""), employeeTab: ref("settings"), employeeError: ref(""),
    botCreation: ref(null),
    confirm: () => false, api: async (...args: any[]) => calls.push(args), toast() {},
  };
  context.loadEmployee = async () => { context.selectedEmployee.value = "eb"; context.employee.value = { id: "eb", name: "Keep" }; };
  const remove = vm.runInNewContext(between("async function deleteEmployee()", "async function employeeTaskAction") + "\ndeleteEmployee", context);
  await remove(); assert.equal(calls.length, 0);
  context.confirm = () => true;
  await remove();
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0])), ["/employees/ea/delete?confirmed=true", "POST", {}]);
  assert.equal(context.employeeComposers.value.ea, undefined);
  assert.equal(context.employeeComposers.value.eb.text, "keep draft");
  assert.equal(context.selectedEmployee.value, "eb");
  assert.equal(context.employeeDeleting.value, false);
  assert.deepEqual(cleared, [["alice", "ea"]]);
});

test("chat task links reveal the matching task and refresh stale lists without jumping across employees", async () => {
  const card = { dataset: { taskId: "task" }, scrollIntoView() {}, focus() {} };
  const context: any = { view: ref("employee"), selectedEmployee: ref("ea"), employee: ref({ tasks: [] }), employeeTaskFilter: ref("active"), employeeTaskFocus: ref(""), employeeTab: ref("chat"), ended: (status: string) => status === "done", nextTick: async () => {}, document: { querySelectorAll: () => [card] }, toast() {} };
  context.refreshEmployee = async () => { context.employee.value = { tasks: [{ id: "task", status: "done" }] }; };
  const open = vm.runInNewContext(between("async function openEmployeeTask(", "async function employeeTabChanged(") + "\nopenEmployeeTask", context);
  await open("task");
  assert.equal(context.employeeTab.value, "tasks");
  assert.equal(context.employeeTaskFilter.value, "history");
  assert.equal(context.employeeTaskFocus.value, "task");
  context.employee.value = { tasks: [] }; context.employeeTab.value = "chat";
  context.refreshEmployee = async () => { context.selectedEmployee.value = "eb"; };
  await open("task");
  assert.equal(context.employeeTab.value, "chat");
});

test("group task links open the requested task directly without mounting chat or adding an intermediate route", async () => {
  const state = employeeWorkspace("ea");
  await state.loadEmployee();
  state.view.value = "group";
  let release!: (value: any) => void;
  state.setApi((path: string) => path === "/employees" ? new Promise((resolve) => release = resolve) : Promise.resolve({ id: "eb", tasks: [{ id: "t1", status: "done" }] }));
  const path = computed(() => formatRoute({ view: state.view.value, group: "g1", employee: state.selectedEmployee.value, tab: state.employeeTab.value, task: state.employeeTaskFocus.value }));
  const routes: string[] = [], stop = watch(path, (value) => routes.push(value));
  const opening = state.openEmployeeTaskOf({ employeeId: "eb", taskId: "t1" });
  assert.deepEqual([state.view.value, state.selectedEmployee.value, state.employeeTab.value, state.employeeTaskFocus.value], ["employee", "eb", "tasks", "t1"]);
  await nextTick();
  assert.deepEqual(routes, ["/employees/eb/tasks/t1"]);
  release([{ id: "ea", activeTasks: 0 }, { id: "eb", activeTasks: 0 }]);
  await opening; await nextTick();
  assert.deepEqual([state.employeeTab.value, state.employeeTaskFocus.value, state.employeeTaskFilter.value], ["tasks", "t1", "history"]);
  assert.deepEqual(routes, ["/employees/eb/tasks/t1"]);
  stop();
});

test("group task navigation respects later user navigation and still reports missing or forbidden tasks", async () => {
  const state = employeeWorkspace("ea");
  await state.loadEmployee();
  state.view.value = "group";
  let release!: (value: any) => void;
  state.setApi((path: string) => path === "/employees" ? new Promise((resolve) => release = resolve) : Promise.resolve({ id: "eb", tasks: [{ id: "t1", status: "done" }] }));
  const opening = state.openEmployeeTaskOf({ employeeId: "eb", taskId: "t1" });
  state.employeeTab.value = "chat";
  release([{ id: "ea", activeTasks: 0 }, { id: "eb", activeTasks: 0 }]);
  await opening;
  assert.equal(state.employeeTab.value, "chat", "a delayed response must not undo the user's navigation");

  state.view.value = "group";
  state.setApi(async (path: string) => path === "/employees" ? [{ id: "eb", activeTasks: 0 }] : { id: "eb", tasks: [] });
  await state.openEmployeeTaskOf({ employeeId: "eb", taskId: "gone" });
  assert.equal(state.notices.at(-1), "这条任务记录已不存在");
  assert.equal(state.employeeTaskFocus.value, "");
  state.view.value = "group";
  await state.openEmployeeTaskOf({ employeeId: "unknown", taskId: "t1" });
  assert.equal(state.notices.at(-1), "你没有权限查看这位热心市民");
  assert.equal(state.view.value, "group");
});

test("a delayed missing-task refresh cannot reopen a task after leaving the page", async () => {
  const state = employeeWorkspace("ea");
  await state.loadEmployee();
  state.view.value = "group";
  let lists = 0, release!: (value: any) => void, started!: () => void;
  const waiting = new Promise<void>((resolve) => started = resolve);
  state.setApi((path: string) => {
    if (path !== "/employees") return Promise.resolve({ id: "eb", tasks: [] });
    if (++lists === 2) return new Promise((resolve) => { release = resolve; started(); });
    return Promise.resolve([{ id: "ea", activeTasks: 0 }, { id: "eb", activeTasks: 0 }]);
  });
  const opening = state.openEmployeeTaskOf({ employeeId: "eb", taskId: "t1" });
  await waiting;
  state.view.value = "group"; state.employeeTab.value = "chat";
  release([{ id: "ea", activeTasks: 0 }, { id: "eb", activeTasks: 0 }]);
  await opening;
  assert.equal(state.view.value, "group");
  assert.equal(state.employeeTab.value, "chat");
  assert.deepEqual(state.notices, []);
});

test("an explicit task focus never falls back to an unrelated task while loading", () => {
  const component = readFileSync("web/src/EmployeeTasks.vue", "utf8");
  const line = component.match(/const selected = computed\(.*\);/)![0];
  const context: any = { computed, props: reactive({ focus: "pending" }), all: ref([{ id: "other" }]), visible: ref([{ id: "other" }]), twoPane: ref(true) };
  const selected = vm.runInNewContext(line + "\nselected", context);
  assert.equal(selected.value, undefined);
  context.props.focus = "";
  assert.equal(selected.value.id, "other");
});

test("employee task lists direct new work to chat without a separate creation form", () => {
  const tasks = readFileSync("web/src/EmployeeTasks.vue", "utf8");
  assert(!tasks.includes("<form") && !tasks.includes('aria-label="新任务"'));
  assert(!tasks.includes("task-add") && !tasks.includes("上方直接创建任务"));
  assert(tasks.includes("在对话中交代工作。") && tasks.includes("emit('chat')"));
  assert(!source.includes(':add="addTask"') && !source.includes(":can-create="));
});

test("employee task creation never asks users to choose the initial model", () => {
  const workspace = source + ["EmployeeTasks", "TaskDetail", "WorkPanel"].map((file) => readFileSync(`web/src/${file}.vue`, "utf8")).join("\n");
  assert(!workspace.includes("taskProfile") && !workspace.includes('v-model="duty.profile"'));
  assert(readFileSync("web/src/EmployeeTasks.vue", "utf8").includes("新任务先由轻量模型起步"));
  const scenes = readFileSync("web/src/SceneSettings.vue", "utf8");
  assert(scenes.includes("沟通与任务起步") && scenes.includes("实际进入编码工作时才升级"));
});

test("task handoff uses the selected client's id and is only offered to managers", async () => {
  const calls: any[] = [], context: any = {
    selectedEmployee: ref("ea"), attempt: async (fn: any) => fn(),
    api: async (...args: any[]) => calls.push(args), loadEmployee: async () => {}, toast() {},
  };
  const handoff = vm.runInNewContext(between("async function handoffTask(", "async function openEmployeeTask(") + "\nhandoffTask", context);
  assert.equal(await handoff({ id: "t1" }, "c1"), true);
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [["/employees/ea/tasks/t1/handoff", "POST", { action: "to-local", clientId: "c1" }]]);
  const detail = readFileSync("web/src/TaskDetail.vue", "utf8");
  assert(detail.includes('aria-label="选择执行客户端"'));
  assert(detail.includes("!task.execution?.localAgent") && detail.includes("'running', 'done', 'sealed'"));
  assert(source.includes(":handoff=\"employee.canManage && canExecute ? handoffTask : undefined\""));
});

test("work panel attention cards summarize long briefs and leave full detail to the opened task", () => {
  const panel = readFileSync("web/src/WorkPanel.vue", "utf8");
  assert(panel.includes("function brief(") && /brief\(taskDisplayTitle\((?:group\.)?task\)\)/.test(panel), "titles must be summarized");
  assert(/brief\((?:group\.)?task\.status === 'approval' \? (?:group\.)?task\.approval : (?:group\.)?task\.waiting/.test(panel), "approval/waiting bodies must be summarized");
  assert(panel.includes('查看详情') && (panel.includes("selectTask(group.task.id)") || panel.includes("emit('open', task.id)")), "users open the task for the full brief");
  const choicesIdx = panel.indexOf('class="assist-panel-choices"');
  const answerIdx = panel.indexOf('class="answer"', choicesIdx);
  assert(
    choicesIdx > -1 &&
      answerIdx > choicesIdx &&
      panel.slice(choicesIdx, answerIdx).includes('class="sm"') &&
      panel.slice(choicesIdx, answerIdx).includes("人工审核并完成"),
    "manual draft review renders as a standard button alongside quick actions above the answer form",
  );
  assert(panel.includes("-webkit-line-clamp: 2") && panel.includes("-webkit-line-clamp: 3"), "CSS clamps keep cards scannable");
  assert(!panel.match(/attention-text[^}]*white-space:\s*pre-wrap/), "pre-wrap would expand the whole brief in the panel");
});

test("work panel aligns with group work panel filters, card grid, chain tree and inline detail", () => {
  const panel = readFileSync("web/src/WorkPanel.vue", "utf8");
  assert(panel.includes('class="work-filters"') && panel.includes("全部") && panel.includes("进行中") && panel.includes("待我处理") && panel.includes("等待中") && panel.includes("已结束"));
  assert(panel.includes('class="task-grid"') && panel.includes("groupTasksByChain(") && panel.includes('class="group-chain-card"'));
  assert(panel.includes("<TaskDetail") && panel.includes('aria-label="返回任务列表"') && panel.includes("emit('open', selected.id)"));
  assert(source.includes('@toggle-work="toggleWorkPanel"') && source.includes(':history="historyTasks"'));
});

test("partial delivery approval requires the full task detail and clearly offers continue", () => {
  const panel = readFileSync("web/src/WorkPanel.vue", "utf8");
  const detail = readFileSync("web/src/TaskDetail.vue", "utf8");
  assert(/(?:group\.)?task\.status === 'approval' && !(?:group\.)?task\.partialDelivery/.test(panel), "truncated cards cannot approve partial delivery");
  assert(/(?:group\.)?task\.status === 'waiting'/.test(panel), "an approval must not show the answer form");
  assert(detail.includes("task.partialDelivery ? '接受部分交付' : '批准执行'"));
  assert(detail.includes("task.partialDelivery ? '继续原任务' : '驳回'"));
});

test("ordinary users have no history/session dispatch navigation and task approvals have explicit reject and approve actions", () => {
  const sidebar = readFileSync("web/src/AppSidebar.vue", "utf8");
  const nav = sidebar.slice(sidebar.indexOf('aria-label="主导航"'), sidebar.indexOf("</nav>"));
  const adminNav = sidebar.slice(sidebar.indexOf("const adminNav ="), sidebar.indexOf("\n", sidebar.indexOf("const adminNav =")));
  assert(!nav.includes("历史") && !nav.includes("新建会话") && !adminNav.includes("历史"));
  assert(nav.includes('v-if="isAdmin"') && adminNav.includes("调试会话"));
  const settings = readFileSync("web/src/EmployeeSettings.vue", "utf8");
  assert(!source.includes('v-model="employee.enabled"') && !settings.includes('v-model="employee.enabled"'));
  assert(!source.includes('v-model="employee.workStart"') && !settings.includes('v-model="employee.workStart"'));
  for (const file of ["TaskDetail", "WorkPanel"]) {
    const task = readFileSync(`web/src/${file}.vue`, "utf8");
    assert(task.includes("'approve')") && task.includes("'reject')"));
  }
  assert(readFileSync("web/src/TaskDetail.vue", "utf8").includes("task.execution?.localAgent"));
});

test("openEmployeeTask routes running, attention, waiting and ended tasks into mutually exclusive tabs", async () => {
  const tasks = [
    { id: "t-run", status: "running" },
    { id: "t-rec", status: "recovering" },
    { id: "t-wait", status: "waiting" },
    { id: "t-app", status: "approval" },
    { id: "t-q", status: "queued" },
    { id: "t-def", status: "deferred" },
    { id: "t-done", status: "done" },
  ];
  const context: any = {
    view: ref("employee"),
    selectedEmployee: ref("ea"),
    employee: ref({ tasks }),
    employeeTaskFilter: ref("active"),
    employeeTaskFocus: ref(""),
    employeeTab: ref("chat"),
    ended: (status: string) => ["done", "failed", "stopped", "cancelled", "sealed"].includes(status),
    refreshEmployee: async () => {},
    toast() {},
  };
  const open = vm.runInNewContext(between("async function openEmployeeTask(", "async function employeeTabChanged(") + "\nopenEmployeeTask", context);
  const expected = [
    ["t-run", "active"],
    ["t-rec", "active"],
    ["t-wait", "attention"],
    ["t-app", "attention"],
    ["t-q", "waiting"],
    ["t-def", "waiting"],
    ["t-done", "history"],
  ];
  for (const [id, filter] of expected) {
    await open(id);
    assert.equal(context.employeeTaskFilter.value, filter, `${id} should open ${filter}`);
    assert.equal(context.employeeTaskFocus.value, id);
    assert.equal(context.employeeTab.value, "tasks");
  }
});

test("transient employee and toast error banners auto-dismiss and clear on tab switches", async () => {
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let nextId = 1;
  const authenticated = ref(true),
    error = ref(""),
    notice = ref(""),
    employeeError = ref(""),
    employeeTab = ref("tasks"),
    selectedEmployee = ref("ea"),
    view = ref("employee"),
    creatingEmployee = ref(false),
    employeeSession = ref(""),
    pageSub = ref("providers");
  const context: any = {
    watch,
    authenticated,
    error,
    notice,
    employeeError,
    employeeTab,
    selectedEmployee,
    view,
    creatingEmployee,
    employeeSession,
    pageSub,
    user: ref({ id: "alice" }),
    workRailOpen: ref(false),
    copyModalOpen: ref(false),
    refreshEmployee: async () => {},
    setTimeout: (fn: () => void, ms: number) => {
      const id = nextId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id: number) => {
      timers.delete(id);
    },
  };
  const snippet =
    between("const ALERT_DISMISS_MS =", "const sessions = ref") +
    "\n" +
    between("watch(selectedEmployee, () => {", "let eventsSocket,") +
    "\n" +
    between("let routeReady = false, routing = 0;", "function syncRoute(") +
    "\n({ setReady: (v) => { routeReady = v; } })";
  const ctrl = vm.runInNewContext(snippet, context);
  ctrl.setReady(true);

  // Employee banner clears immediately when switching tabs (e.g. 任务 -> 浏览器).
  employeeError.value = "任务列表加载失败，请稍后重试…";
  await nextTick();
  assert.equal(timers.size, 1);
  employeeTab.value = "browser";
  await nextTick();
  assert.equal(employeeError.value, "");
  assert.equal(timers.size, 0);

  // Employee banner also auto-dismisses when staying on the same tab.
  employeeError.value = "临时错误";
  await nextTick();
  assert.equal(timers.size, 1);
  const [entry] = [...timers.values()];
  assert.equal(entry.ms, 6000);
  entry.fn();
  assert.equal(employeeError.value, "");

  // Authenticated global error toast clears on tab switch and auto-dismisses; unauthenticated login error stays.
  error.value = "全局错误";
  await nextTick();
  assert.equal(timers.size, 1);
  pageSub.value = "models";
  await nextTick();
  assert.equal(error.value, "");
  authenticated.value = false;
  error.value = "密码错误";
  await nextTick();
  assert.equal(timers.size, 0, "login form errors should not auto-dismiss while unauthenticated");

  // Chat components also auto-dismiss their local error banners.
  const empChat = readFileSync("web/src/EmployeeChat.vue", "utf8");
  const grpChat = readFileSync("web/src/GroupChat.vue", "utf8");
  assert(empChat.includes("let errorTimer;") && empChat.includes("watch(error,"));
  assert(grpChat.includes("let errorTimer;") && grpChat.includes("watch([viewMode, historyKey], () => { error.value = \"\"; });"));
});
