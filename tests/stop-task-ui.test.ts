import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { liveRead } from "../web/src/live-read.js";
import { computed, nextTick, reactive, ref, shallowRef, watch } from "vue";
import { reconcileOptimisticStatus, stopTaskFeedbackMessage } from "../web/src/stop-task-state.js";

const appSource = readFileSync("web/src/App.vue", "utf8");
const taskDetailSource = readFileSync("web/src/TaskDetail.vue", "utf8");
const employeeTasksSource = readFileSync("web/src/EmployeeTasks.vue", "utf8");
const workPanelSource = readFileSync("web/src/WorkPanel.vue", "utf8");
const groupChatSource = readFileSync("web/src/GroupChat.vue", "utf8");
const groupWorkSource = readFileSync("web/src/GroupWork.vue", "utf8");
const townDrawerSource = readFileSync("web/src/TownNpcDrawer.vue", "utf8");
const styleSource = readFileSync("web/src/style.css", "utf8");

function between(src: string, start: string, end: string) {
  const s = src.indexOf(start);
  const e = src.indexOf(end, s + start.length);
  assert(s >= 0 && e > s, `could not slice between ${JSON.stringify(start)} and ${JSON.stringify(end)}`);
  return src.slice(s, e);
}

test("reconcileOptimisticStatus preserves busy overrides and only clears once server matches target status", () => {
  const initial = new Map([["t1", "stopped"], ["t2", "running"]]);

  // While t1 is busy, stale server status "running" must NOT wipe the optimistic "stopped" override.
  const whileBusy = reconcileOptimisticStatus(
    initial,
    [{ id: "t1", status: "running" }, { id: "t2", status: "waiting" }],
    new Set(["t1"]),
  );
  assert.equal(whileBusy.get("t1"), "stopped");
  assert.equal(whileBusy.get("t2"), "running");

  // Even after busy clears, a stale "running" snapshot still must NOT wipe "stopped".
  const staleAfterBusy = reconcileOptimisticStatus(
    whileBusy,
    [{ id: "t1", status: "running" }, { id: "t2", status: "waiting" }],
    new Set(),
  );
  assert.equal(staleAfterBusy.get("t1"), "stopped");

  // Once server reflects "stopped" (or any ended status like "done"), override clears cleanly.
  const confirmed = reconcileOptimisticStatus(
    staleAfterBusy,
    [{ id: "t1", status: "stopped" }, { id: "t2", status: "running" }],
    new Set(),
  );
  assert.equal(confirmed.size, 0);

  const endedAsDone = reconcileOptimisticStatus(
    new Map([["t3", "stopped"]]),
    [{ id: "t3", status: "done" }],
    new Set(),
  );
  assert.equal(endedAsDone.size, 0, "task finishing as done also clears optimistic stopped");
});

test("stopTaskFeedbackMessage distinguishes confirmed stop vs background termination in progress", () => {
  assert.equal(stopTaskFeedbackMessage({ status: "stopped", executionStopped: true }), "任务已停止");
  assert.equal(stopTaskFeedbackMessage({ status: "stopped" }), "任务已停止");
  assert.equal(stopTaskFeedbackMessage(undefined), "任务已停止");
  assert.equal(
    stopTaskFeedbackMessage({ status: "stopping", executionStopped: false }),
    "停止请求已发送，正在终止后台执行…",
  );
});

test("App.vue httpApi enforces a 60s timeout on /control, /cancel and group task control POSTs instead of hanging forever", async () => {
  const code = between(appSource, "function isChatSend(", "const inspectedSession =");
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let nextTimer = 1;
  const seenSignals: AbortSignal[] = [];

  const context = {
    csrfToken: { value: "csrf-1" },
    authenticated: { value: true },
    resetLogin: () => {},
    AbortController,
    setTimeout: (fn: () => void, ms: number) => {
      const id = nextTimer++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id: number) => {
      timers.delete(id);
    },
    fetch: (_url: string, init: { signal?: AbortSignal }) =>
      new Promise((_resolve, reject) => {
        if (init.signal) {
          seenSignals.push(init.signal);
          init.signal.addEventListener("abort", () => reject(Object.assign(Error("aborted"), { name: "AbortError" })), { once: true });
        }
      }),
  };

  const httpApi = vm.runInNewContext(code + "\nhttpApi", context) as (
    path: string,
    method?: string,
    data?: unknown,
  ) => Promise<any>;

  for (const path of [
    "/employees/e1/control",
    "/employees/e1/cancel",
    "/groups/g1/cancel",
    "/sessions/s1/cancel",
    "/groups/g1/tasks/e1/t1",
  ]) {
    timers.clear();
    const pending = httpApi(path, "POST", { action: "stop" });
    assert.equal(timers.size, 1, `${path} must arm a finite timeout`);
    const [timerEntry] = [...timers.values()];
    assert.equal(timerEntry.ms, 60000, `${path} should use 60000ms timeout`);
    timerEntry.fn();
    await assert.rejects(
      () => pending,
      (err: any) => err?.timeout === true && err?.network === true && /超时/.test(err?.message || ""),
      `${path} timeout must reject with a clear timeout error instead of silent abort`,
    );
  }
  assert.equal(seenSignals.length, 5);
  assert(seenSignals.every((sig) => sig.aborted));
});

test("App.vue loadEmployee mutation epoch prevents stale pre-stop dedup/overwrite and catches GET /employees abort cleanly", async () => {
  const loadCode =
    between(appSource, "let employeeLoadVersion =", "function employeeApi(") +
    "\n" +
    between(appSource, "async function control(", "async function saveMemory(");

  const notices: string[] = [];
  const abortedSignals: AbortSignal[] = [];
  let getDetailCount = 0;
  let releaseStaleDetail!: (val: any) => void;
  let releaseFreshDetail!: (val: any) => void;
  let controlResponse: any = { status: "stopped", executionStopped: true };
  let controlShouldFail: Error | null = null;
  let getEmployeesAborts = false;

  const context: any = {
    AbortController,
    user: ref({ id: "u1" }),
    selectedEmployee: ref("e1"),
    employees: ref([{ id: "e1", activeTasks: 1 }]),
    activeTaskCount: ref(1),
    employee: ref({ id: "e1", tasks: [{ id: "t1", status: "running" }] }),
    employeeTab: ref("tasks"),
    employeeSession: ref(""),
    employeeComposers: ref({}),
    employeeTaskFocus: ref("t1"),
    employeeFocusedTask: ref(null),
    error: ref(""),
    pruneChatCache: async () => {},
    stopTaskFeedbackMessage,
    toast: (msg: string) => notices.push(msg),
    employeeApi: async (_path: string, _method: string, _data: any) => {
      if (controlShouldFail) throw controlShouldFail;
      return controlResponse;
    },
    api: (path: string, _method = "GET", _data?: any, opts?: { signal?: AbortSignal }) => {
      if (opts?.signal) {
        opts.signal.addEventListener("abort", () => abortedSignals.push(opts.signal!), { once: true });
      }
      if (path === "/employees") {
        if (getEmployeesAborts) {
          return Promise.reject(Object.assign(Error("请求已取消"), { aborted: true, name: "AbortError" }));
        }
        return Promise.resolve([{ id: "e1", activeTasks: 0 }]);
      }
      if (path === "/employees/e1") {
        getDetailCount++;
        if (getDetailCount === 1) {
          return new Promise((resolve) => { releaseStaleDetail = resolve; });
        }
        return new Promise((resolve) => { releaseFreshDetail = resolve; });
      }
      if (path === "/employees/e1/tasks/run-child") {
        return Promise.resolve({ id: "run-child", status: "stopped", scheduleTemplateId: "tpl-1" });
      }
      return Promise.resolve({ id: "e1", tasks: [] });
    },
  };

  const { loadEmployee, control } = vm.runInNewContext(loadCode + "\n({ loadEmployee, control })", context);

  // 1. Start a passive SSE loadEmployee BEFORE stop (would return stale status: "running").
  const preStopFetch = loadEmployee(true, false, { skipList: true });
  assert.equal(getDetailCount, 1);

  // 2. Click Stop -> control() runs POST /control and calls loadEmployee({ skipList: true, fresh: true }).
  controlResponse = { status: "stopping", executionStopped: false };
  const stopping = control({ id: "t1", action: "stop" });
  await new Promise<void>((resolve) => setImmediate(resolve));

  // Must NOT have deduped onto preStopFetch; must have fired a 2nd fresh fetch and aborted the 1st.
  assert.equal(getDetailCount, 2, "fresh post-stop refresh must never reuse pre-stop in-flight promise");
  assert.equal(abortedSignals.length, 1, "superseded pre-stop fetch should be aborted");

  // 3. Fresh fetch resolves first with "stopped"; stale pre-stop resolves LATE with "running".
  releaseFreshDetail({ id: "e1", tasks: [{ id: "t1", status: "stopped" }] });
  const stopResult = await stopping;
  assert.notEqual(stopResult, false);
  assert.equal(context.employee.value.tasks[0].status, "stopped");
  assert.equal(notices.at(-1), "停止请求已发送，正在终止后台执行…");

  // Late arrival of stale pre-stop response MUST be discarded and never revert to "running".
  releaseStaleDetail({ id: "e1", tasks: [{ id: "t1", status: "running" }] });
  await preStopFetch;
  assert.equal(context.employee.value.tasks[0].status, "stopped", "stale pre-stop response must never revert stopped state");

  // 4. Aborted GET /api/employees returns cleanly without throwing.
  getEmployeesAborts = true;
  await assert.doesNotReject(() => loadEmployee(false, false, { skipList: false, fresh: true }));
  getEmployeesAborts = false;

  // 5. Failed/timed-out POST /control sets error and returns strictly false (not undefined).
  controlShouldFail = Object.assign(Error("请求超时，请稍后重试"), { timeout: true });
  const failedRes = await control({ id: "t1", action: "stop" });
  assert.equal(failedRes, false);
  assert.equal(context.error.value, "请求超时，请稍后重试");
  controlShouldFail = null;

  // 6. Focused schedule child run disappearing from data.tasks after stop is preserved via single-task GET.
  context.employeeTaskFocus.value = "run-child";
  context.employeeFocusedTask.value = null;
  context.api = async (path: string) => {
    if (path === "/employees/e1") return { id: "e1", tasks: [] };
    if (path === "/employees/e1/tasks/run-child") return { id: "run-child", status: "stopped", scheduleTemplateId: "tpl-1" };
    return [];
  };
  await loadEmployee(false, false, { skipList: true, fresh: true });
  await nextTick();
  await Promise.resolve();
  assert.equal(context.employeeFocusedTask.value?.id, "run-child");
  assert.equal(context.employeeFocusedTask.value?.status, "stopped");
});

test("GroupChat.vue loadWork ignores out-of-order pre-stop responses and stop(e) keeps stoppingIds until runningMembers clears", async () => {
  // Exercise actual loadWork() with monotonic ++workReq guard.
  const loadWorkCode = between(groupChatSource, "let workReq = 0;", "function toggleWork()");
  let resolveFirst!: (val: any) => void;
  let resolveSecond!: (val: any) => void;
  let callIndex = 0;

  const workCtx: any = {
    liveRead,
    props: reactive({
      groupId: "g1",
      api: () => {
        callIndex++;
        return new Promise((resolve) => {
          if (callIndex === 1) resolveFirst = resolve;
          else resolveSecond = resolve;
        });
      },
    }),
    work: ref(true),
    stageMode: ref("classic"),
    workLoading: ref(false),
    workMembers: shallowRef([]),
  };
  const { loadWork } = vm.runInNewContext(loadWorkCode + "\n({ loadWork })", workCtx);

  const staleReq = loadWork();
  await Promise.resolve();
  workCtx.props.groupId = "g2";
  const freshReq = loadWork();
  await Promise.resolve();
  resolveSecond({ members: [{ id: "e1", tasks: [{ id: "t1", status: "stopped" }] }] });
  await freshReq;
  assert.equal(workCtx.workMembers.value[0].tasks[0].status, "stopped");

  resolveFirst({ members: [{ id: "e1", tasks: [{ id: "t1", status: "running" }] }] });
  await staleReq;
  assert.equal(workCtx.workMembers.value[0].tasks[0].status, "stopped", "out-of-order stale GET /groups/:id/tasks must not revert workMembers");

  // Exercise actual stop(e) + runningMembers watcher + 10s safety fallback timer.
  const stopHelpersCode =
    between(groupChatSource, "const stoppingIds = ref(new Set());", "let errorTimer;") +
    "\n" +
    between(groupChatSource, "const runningMembers = computed(", "const stoppableRunningMembers =") +
    "\n" +
    between(groupChatSource, "async function stop(e) {", "async function stopAllRunning()");

  const timers = new Map<number, { fn: () => void; ms: number }>();
  let tid = 1;
  let cancelFail: Error | null = null;
  const stopCtx: any = {
    ref,
    computed,
    watch,
    props: reactive({
      groupId: "g1",
      api: async () => {
        if (cancelFail) throw cancelFail;
        return { ok: true };
      },
    }),
    group: ref({
      employees: [{ id: "e1", name: "小星" }, { id: "e2", name: "小织" }],
      running: ["e1", "e2"],
    }),
    activeTopic: ref(null),
    activeBotId: ref(""),
    error: ref(""),
    setTimeout: (fn: () => void, ms: number) => {
      const id = tid++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id: number) => timers.delete(id),
  };

  const { stop, stoppingIds } = vm.runInNewContext(stopHelpersCode + "\n({ stop, stoppingIds })", stopCtx);

  // Clicking stop resolves POST /cancel immediately, but stoppingIds stays active while e1 is still running.
  await stop({ id: "e1" });
  assert.equal(stoppingIds.value.has("e1"), true, "stoppingIds must persist after POST /cancel until runningMembers drops e1");
  assert.equal(timers.size, 1);
  assert.equal([...timers.values()][0].ms, 10000);

  // When SSE removes e1 from running, watcher clears e1 immediately and cancels its fallback timer.
  stopCtx.group.value = { ...stopCtx.group.value, running: ["e2"] };
  await nextTick();
  assert.equal(stoppingIds.value.has("e1"), false);
  assert.equal(timers.size, 0);

  // Safety fallback clears stoppingIds if SSE never drops the member.
  await stop({ id: "e2" });
  assert.equal(stoppingIds.value.has("e2"), true);
  const [fallback] = [...timers.values()];
  fallback.fn();
  assert.equal(stoppingIds.value.has("e2"), false);

  // Error on POST /cancel clears stoppingIds immediately and surfaces error message.
  cancelFail = Error("网络超时");
  await stop({ id: "e2" });
  assert.equal(stoppingIds.value.has("e2"), false);
  assert.equal(stopCtx.error.value, "网络超时");
});

test("SFC contracts cover TaskDetail stopping/evidence UI, WorkPanel refresh, GroupWork/TownNpcDrawer feedback, and CSS prose wrapping", () => {
  // TaskDetail.vue: activeAction + 停止中… spinner + parseTaskResultSections + collapsible 验证证据 + break-word prose.
  assert.match(taskDetailSource, /const .*activeAction = ref\(""\)/);
  assert.match(taskDetailSource, /activeAction\.value = action;/);
  assert.match(taskDetailSource, /activeAction === 'stop' \? '停止中…'/);
  assert.match(taskDetailSource, /parseTaskResultSections\(props\.task\)/);
  assert.match(taskDetailSource, /<details v-if="parsedResult\.evidenceContent" class="result-evidence" :open="!parsedResult\.mainContent">/);
  assert.match(taskDetailSource, /\.task-detail\s*\{[^}]*overflow-wrap:\s*break-word/);

  // style.css: break-word on .markdown prose, anywhere on code/a/mono, inline code pills for h1, h2, blockquote.
  assert.match(styleSource, /\.markdown\s*\{[^}]*overflow-wrap:\s*break-word/);
  assert.match(styleSource, /\.markdown-body a\s*\{[^}]*overflow-wrap:\s*anywhere/);
  assert.match(styleSource, /\.markdown-body code\s*\{[^}]*overflow-wrap:\s*anywhere/);
  assert.match(styleSource, /\.markdown-body :is\(p, li, h1, h2, h3, h4, h5, h6, td, th, blockquote\) code/);
  assert.match(styleSource, /:root\[data-theme="ink-dark"\] \.markdown-body :is\(p, li, h1, h2, h3, h4, h5, h6, td, th, blockquote\) code/);

  // EmployeeTasks.vue: reconciles optimistic status without wiping busy tasks & preserves focused schedule child.
  assert.match(employeeTasksSource, /reconcileOptimisticStatus\(optimisticStatus\.value/);
  assert.match(employeeTasksSource, /preservedFocusedTask/);
  assert.match(employeeTasksSource, /resolvedFocusedTask/);

  // WorkPanel.vue: refreshes fetchedSelected after act() when selected task is not in fullAllTasks.
  assert.match(workPanelSource, /function refreshSelectedTask\(/);
  assert.match(workPanelSource, /async function handleDetailAction\(/);
  assert.match(workPanelSource, /:act="handleDetailAction"/);

  // GroupWork.vue & GroupChat.vue: stop response inspected and surfaced via notice/toast.
  assert.match(groupWorkSource, /emit\("notice", stopTaskFeedbackMessage\(result\)\)/);
  assert.match(groupChatSource, /@notice="showNotice"/);
  assert.match(groupChatSource, /showNotice\(stopTaskFeedbackMessage\(result\)\)/);

  // TownNpcDrawer.vue: stoppingReply persists until isRunningInGroup clears (with 10s fallback).
  assert.match(townDrawerSource, /watch\(\[isRunningInGroup, employeeId\]/);
  assert.match(townDrawerSource, /stoppingReplyTimer = setTimeout/);
  assert.match(townDrawerSource, /if \(!isRunningInGroup\.value\) clearStoppingReply\(\)/);

  // App.vue: plain session stop button has stoppingSession disabled + 停止中… state.
  assert.match(appSource, /const stoppingSession = ref\(false\)/);
  assert.match(appSource, /:disabled="stoppingSession"[\s\S]{0,140}stoppingSession \? '停止中…' : '停止'/);
});
