import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import vm from "node:vm";
import { computed, reactive, ref } from "vue";

const groupWorkSource = readFileSync("web/src/GroupWork.vue", "utf8");
const workPanelSource = readFileSync("web/src/WorkPanel.vue", "utf8");
const taskDetailSource = readFileSync("web/src/TaskDetail.vue", "utf8");
const employeeTasksSource = readFileSync("web/src/EmployeeTasks.vue", "utf8");

function sliceBetween(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  assert(from >= 0, `missing start marker: ${start}`);
  const to = source.indexOf(end, from);
  assert(to > from, `missing end marker: ${end}`);
  return source.slice(from, to);
}

function makeKeyEvent(overrides: Record<string, any> = {}) {
  let prevented = false;
  return {
    key: "Escape",
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    keyCode: 27,
    target: { tagName: "DIV", isContentEditable: false },
    get defaultPrevented() {
      return prevented;
    },
    preventDefault() {
      prevented = true;
    },
    ...overrides,
  };
}

function mountGroupWorkNav(initial: { focus?: any; fullscreen?: boolean; mapKind?: string } = {}) {
  const props = reactive({
    focus: initial.focus ?? null,
    fullscreen: initial.fullscreen ?? false,
    mapKind: initial.mapKind ?? "territory",
  });
  const events: Array<{ name: string; args: any[] }> = [];
  let modalMatch = false;
  let rootMatch = false;
  const context: Record<string, any> = {
    ref,
    computed,
    props,
    emit: (name: string, ...args: any[]) => events.push({ name, args }),
    selectedKey: computed(() => props.focus || null),
    workEl: ref({ querySelector: () => (rootMatch ? {} : null) }),
    searchOpen: ref(false),
    document: {
      activeElement: null,
      querySelector: () => (modalMatch ? {} : null),
    },
  };
  const code =
    sliceBetween(groupWorkSource, "function handleHeaderClose()", "watch(") +
    "\n({ handleHeaderClose, hasBlockingOverlayOrInput, onGlobalKeydown })";
  const api = vm.runInNewContext(code, context);
  return {
    ...api,
    props,
    events,
    searchOpen: context.searchOpen,
    setModalMatch(v: boolean) {
      modalMatch = v;
    },
    setRootMatch(v: boolean) {
      rootMatch = v;
    },
  };
}

function mountWorkPanelNav(initial: { overlay?: boolean; tasks?: any[] } = {}) {
  const tasks = initial.tasks ?? [
    { id: "t-run", text: "运行中的任务", status: "running" },
    { id: "t-done", text: "已完成的任务", status: "done" },
  ];
  const props = reactive({
    attention: [] as any[],
    running: tasks.filter((t) => t.status === "running"),
    waiting: [] as any[],
    history: tasks.filter((t) => t.status !== "running"),
    overlay: initial.overlay ?? false,
  });
  const events: Array<{ name: string; args: any[] }> = [];
  let modalMatch = false;
  let rootMatch = false;
  const openTasks = computed(() => [...props.attention, ...props.running, ...props.waiting]);
  const fullAllTasks = computed(() => [...openTasks.value, ...props.history]);
  const selectedId = ref("");
  const initialTaskView = ref("detail");
  const filter = ref("active");
  const toggledChains = ref(new Map<string, boolean>([["chain-1", true]]));
  const selected = computed(() => (selectedId.value ? fullAllTasks.value.find((task) => task.id === selectedId.value) || null : null));
  const context: Record<string, any> = {
    ref,
    computed,
    props,
    emit: (name: string, ...args: any[]) => events.push({ name, args }),
    panelEl: ref({ querySelector: () => (rootMatch ? {} : null) }),
    selectedId,
    initialTaskView,
    filter,
    toggledChains,
    details: { cancel() {} },
    selected,
    searchOpen: ref(false),
    document: {
      activeElement: null,
      querySelector: () => (modalMatch ? {} : null),
    },
  };
  const code = [
    sliceBetween(workPanelSource, "function selectTask(", "function showAllTasks()"),
    sliceBetween(workPanelSource, "function hasBlockingOverlayOrInput(", "watch(selected,"),
    "({ selectTask, exitDetail, handleHeaderClose, hasBlockingOverlayOrInput, onGlobalKeydown })",
  ].join("\n");
  const api = vm.runInNewContext(code, context);
  return {
    ...api,
    props,
    events,
    selected,
    selectedId,
    initialTaskView,
    filter,
    toggledChains,
    searchOpen: context.searchOpen,
    setModalMatch(v: boolean) {
      modalMatch = v;
    },
    setRootMatch(v: boolean) {
      rootMatch = v;
    },
  };
}

test("all TaskDetail hosts are audited and align top-right close with back navigation", () => {
  const hosts = readdirSync("web/src")
    .filter((file) => file.endsWith(".vue") && file !== "TaskDetail.vue")
    .filter((file) => readFileSync(join("web/src", file), "utf8").includes("TaskDetail.vue"))
    .sort();
  assert.deepEqual(hosts, ["EmployeeTasks.vue", "GroupChat.vue", "GroupWork.vue", "WorkPanel.vue"]);

  // GroupChat town TaskDetail overlay aligns left back button and top-right close with closeTownTask (returning to underlying Town modal).
  const groupChatSource = readFileSync("web/src/GroupChat.vue", "utf8");
  const townTaskHeader = sliceBetween(groupChatSource, '<header class="town-task-head">', "</header>");
  assert(townTaskHeader.includes('class="sm ghost town-task-back-btn"'), "GroupChat town TaskDetail renders explicit back button when opened from a Town modal");
  assert(townTaskHeader.includes('@click="closeTownTask"'), "GroupChat town TaskDetail routes both back and top-right close through closeTownTask");

  // TaskDetail itself has no close button; EmployeeTasks only uses TaskDetail's mobile back button.
  assert(!taskDetailSource.includes('name="close"'), "TaskDetail.vue should not render a conflicting close button");
  assert(!employeeTasksSource.includes('name="close"'), "EmployeeTasks.vue has no top-right close button");
  assert(employeeTasksSource.includes(':back="!twoPane"') && employeeTasksSource.includes("@back=\"emit('select', '')\""));

  // GroupWork: header in detail view routes top-right close to handleHeaderClose (exit), while map views keep @close -> emit('close').
  const groupDetailHeader = sliceBetween(groupWorkSource, '<header class="panel-head">', "</header>");
  assert(groupDetailHeader.includes('aria-label="返回任务列表"'), "GroupWork preserves left back button");
  assert(groupDetailHeader.includes('aria-label="关闭任务详情"'), "GroupWork labels top-right close for task detail");
  assert(
    groupDetailHeader.includes(":title=\"mapKind === 'star' ? '关闭任务详情，返回星空图' : mapKind === 'list' ? '关闭任务详情，返回任务面板' : '关闭任务详情，返回疆域图'\""),
    "GroupWork tooltip indicates returning to the active panel",
  );
  assert(groupDetailHeader.includes('@click="handleHeaderClose"'), "GroupWork routes top-right close through handleHeaderClose");
  assert(!groupDetailHeader.includes("emit('close')"), "GroupWork detail header must not close the entire panel directly");
  assert(groupWorkSource.includes('<GroupTerritoryMap') && groupWorkSource.includes('@close="emit(\'close\')"'));
  assert(groupWorkSource.includes('<GroupStarMap') && groupWorkSource.includes('v-show="!selectedKey && mapKind === \'star\'"'));

  // WorkPanel: shared header switches top-right close label/title & action based on whether detail is open.
  const workPanelHeader = sliceBetween(workPanelSource, '<header class="panel-head">', "</header>");
  assert(workPanelHeader.includes('aria-label="返回任务列表"'), "WorkPanel preserves left back button");
  assert(
    workPanelHeader.includes(":aria-label=\"selected ? '关闭任务详情' : '收起工作面板'\""),
    "WorkPanel updates top-right close aria-label in detail vs list mode",
  );
  assert(
    workPanelHeader.includes(":title=\"selected ? '关闭任务详情，返回任务列表' : '收起工作面板'\""),
    "WorkPanel updates top-right close tooltip in detail vs list mode",
  );
  assert(workPanelHeader.includes('@click="handleHeaderClose"'), "WorkPanel routes top-right close through handleHeaderClose");
  assert(!workPanelHeader.includes("emit('close')"), "WorkPanel header must not bypass handleHeaderClose");
});

test("GroupWork top-right close and Escape act as back in Task Detail and close/unfullscreen only outside detail", () => {
  const nav = mountGroupWorkNav({ focus: { member: "emp-1", task: "t-1" }, fullscreen: true, mapKind: "territory" });

  // Clicking top-right close while Task Detail is open acts as back (emit 'exit'), never closing the work panel.
  nav.handleHeaderClose();
  assert.deepEqual(nav.events, [{ name: "exit", args: [] }]);

  // Pressing Escape while Task Detail is open exits detail first without closing panel or toggling fullscreen.
  nav.events.length = 0;
  const escDetail = makeKeyEvent();
  nav.onGlobalKeydown(escDetail);
  assert.equal(escDetail.defaultPrevented, true);
  assert.deepEqual(nav.events, [{ name: "exit", args: [] }]);

  // Escape is blocked while typing in an input, viewing a lightbox/modal, or interacting with browser-mode.
  nav.events.length = 0;
  const escInput = makeKeyEvent({ target: { tagName: "TEXTAREA", isContentEditable: false } });
  nav.onGlobalKeydown(escInput);
  assert.equal(escInput.defaultPrevented, false);
  assert.equal(nav.events.length, 0);

  nav.setModalMatch(true);
  const escModal = makeKeyEvent();
  nav.onGlobalKeydown(escModal);
  assert.equal(escModal.defaultPrevented, false);
  assert.equal(nav.events.length, 0);
  nav.setModalMatch(false);

  nav.setRootMatch(true);
  const escBrowser = makeKeyEvent();
  nav.onGlobalKeydown(escBrowser);
  assert.equal(escBrowser.defaultPrevented, false);
  assert.equal(nav.events.length, 0);
  nav.setRootMatch(false);

  // Once back on the map (focus === null), handleHeaderClose emits 'close', and Escape exits fullscreen.
  nav.props.focus = null;
  nav.handleHeaderClose();
  assert.deepEqual(nav.events, [{ name: "close", args: [] }]);

  nav.events.length = 0;
  const escMap = makeKeyEvent();
  nav.onGlobalKeydown(escMap);
  assert.equal(escMap.defaultPrevented, true);
  assert.deepEqual(nav.events, [{ name: "toggle-fullscreen", args: [] }]);
});

test("WorkPanel top-right close and Escape act as back in Task Detail and close panel on list view", () => {
  const nav = mountWorkPanelNav({ overlay: true });

  // Open a task in browser view; top-right close returns to list, resets initialTaskView, preserves filter/chains, and does not emit 'close'.
  nav.selectTask("t-run", "browser");
  assert.equal(nav.selected.value?.id, "t-run");
  assert.equal(nav.initialTaskView.value, "browser");

  nav.handleHeaderClose();
  assert.equal(nav.selected.value, null);
  assert.equal(nav.selectedId.value, "");
  assert.equal(nav.initialTaskView.value, "detail");
  assert.equal(nav.filter.value, "active");
  assert.equal(nav.toggledChains.value.get("chain-1"), true);
  assert.deepEqual(nav.events, []);

  // Clicking top-right close again on the task list view closes the panel.
  nav.handleHeaderClose();
  assert.deepEqual(nav.events, [{ name: "close", args: [] }]);

  // Pressing Escape in detail mode goes back first (without closing overlay), then a second Escape closes overlay.
  nav.events.length = 0;
  nav.selectTask("t-done");
  assert.equal(nav.selected.value?.id, "t-done");

  // Guarded when modal/lightbox or browser-mode is open.
  nav.setModalMatch(true);
  const escBlocked = makeKeyEvent();
  nav.onGlobalKeydown(escBlocked);
  assert.equal(escBlocked.defaultPrevented, false);
  assert.equal(nav.selected.value?.id, "t-done");
  nav.setModalMatch(false);

  nav.setRootMatch(true);
  const escBrowserMode = makeKeyEvent();
  nav.onGlobalKeydown(escBrowserMode);
  assert.equal(escBrowserMode.defaultPrevented, false);
  assert.equal(nav.selected.value?.id, "t-done");
  nav.setRootMatch(false);

  const escFirst = makeKeyEvent();
  nav.onGlobalKeydown(escFirst);
  assert.equal(escFirst.defaultPrevented, true);
  assert.equal(nav.selected.value, null);
  assert.deepEqual(nav.events, []);

  const escSecond = makeKeyEvent();
  nav.onGlobalKeydown(escSecond);
  assert.equal(escSecond.defaultPrevented, true);
  assert.deepEqual(nav.events, [{ name: "close", args: [] }]);

  // When not in overlay mode, Escape on the task list does not close the docked panel.
  nav.events.length = 0;
  nav.props.overlay = false;
  const escDocked = makeKeyEvent();
  nav.onGlobalKeydown(escDocked);
  assert.equal(escDocked.defaultPrevented, false);
  assert.deepEqual(nav.events, []);
});

test("WorkPanel and GroupWork top-right close buttons navigate back in real Vue Vapor DOM", { skip: process.env.VEGA_TEST_CHROME !== "1", timeout: 45000 }, async () => {
  const [{ createServer }, { default: vue }] = await Promise.all([import("vite"), import("@vitejs/plugin-vue")]);
  const dir = await mkdtemp(join(tmpdir(), "vega-detail-nav-vapor-"));
  const now = Date.now();
  const fixture = {
    attention: [],
    running: [{ id: "t-run", text: "核对导出逻辑", status: "running", createdAt: now - 1000 }],
    waiting: [],
    history: [{ id: "t-done", text: "已交付报告", status: "done", createdAt: now - 5000, summary: "完成" }],
  };
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <div id="work-host" style="height:500px;display:flex"></div>
    <div id="group-host" style="height:500px;display:flex"></div>
    <pre id="result"></pre>
    <script type="module">
      import { createApp, h, nextTick, reactive, vaporInteropPlugin } from 'vue';
      import WorkPanel from '/src/WorkPanel.vue';
      import GroupWork from '/src/GroupWork.vue';
      import '/src/style.css';
      const flush = async () => { for (let i = 0; i < 6; i++) await nextTick(); };
      const data = ${JSON.stringify(fixture)};
      const wpCloses = [];
      const workHost = document.querySelector('#work-host');
      const wpApp = createApp({
        render: () => h(WorkPanel, { ...data, employeeId: 'emp-1', overlay: true, act: async () => true, onClose: () => wpCloses.push('close') }),
      });
      wpApp.use(vaporInteropPlugin).mount(workHost);

      try {
        await flush();
        // 1. WorkPanel: open detail -> top-right close returns to list without emitting close -> Escape in detail returns to list -> Escape in overlay list closes panel -> list close button closes panel.
        workHost.querySelector('.task-row[data-task-id="t-run"]').click();
        await flush();
        const wpDetailClose = workHost.querySelector('.panel-head [aria-label="关闭任务详情"]');
        const wpDetailTitle = wpDetailClose?.getAttribute('title') || '';
        wpDetailClose?.click();
        await flush();
        const wpBackToList = !workHost.querySelector('.task-detail') && !!workHost.querySelector('.work-filters');
        const wpClosesAfterBack = wpCloses.length;

        // Re-open detail and verify Escape returns to list first without closing overlay.
        workHost.querySelector('.task-row[data-task-id="t-run"]').click();
        await flush();
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await flush();
        const wpBackAfterEsc = !workHost.querySelector('.task-detail') && !!workHost.querySelector('.work-filters');
        const wpClosesAfterEscDetail = wpCloses.length;

        // Now on list view, top-right close emits close.
        const wpListClose = workHost.querySelector('.panel-head [aria-label="收起工作面板"]');
        const wpListTitle = wpListClose?.getAttribute('title') || '';
        wpListClose?.click();
        await flush();
        const wpClosesAfterListClose = wpCloses.length;

        // Unmount WorkPanel before mounting GroupWork so window keydown handlers are isolated.
        wpApp.unmount();
        await flush();

        const gwState = reactive({ focus: { member: 'emp-1', task: 't-run' }, mapKind: 'territory' });
        const gwEvents = [];
        const groupHost = document.querySelector('#group-host');
        const taskDetailPayload = { id: 't-run', text: '核对导出逻辑', status: 'running', createdAt: ${now - 1000}, canControl: true };
        const api = async () => taskDetailPayload;
        const gwApp = createApp({
          render: () => h(GroupWork, {
            group: { id: 'g-1', name: '测试群', employees: [{ id: 'emp-1', name: '开发', mine: true }] },
            members: [{ id: 'emp-1', name: '开发', mine: true, tasks: [taskDetailPayload] }],
            loading: false,
            api,
            groupId: 'g-1',
            focus: gwState.focus,
            mapKind: gwState.mapKind,
            onExit: () => { gwEvents.push('exit'); gwState.focus = null; },
            onClose: () => gwEvents.push('close'),
          }),
        });
        gwApp.use(vaporInteropPlugin).mount(groupHost);
        await flush();

        // 2. GroupWork: top-right close in territory detail emits exit (not close) with territory tooltip.
        const gwTerritoryClose = groupHost.querySelector('.panel-head [aria-label="关闭任务详情"]');
        const gwTerritoryTitle = gwTerritoryClose?.getAttribute('title') || '';
        gwTerritoryClose?.click();
        await flush();
        const gwAfterTerritoryClose = [...gwEvents];

        // 3. GroupWork: star map detail tooltip & top-right close also emits exit (not close), and Escape exits detail first.
        gwState.mapKind = 'star';
        gwState.focus = { member: 'emp-1', task: 't-run' };
        await flush();
        const gwStarClose = groupHost.querySelector('.panel-head [aria-label="关闭任务详情"]');
        const gwStarTitle = gwStarClose?.getAttribute('title') || '';
        gwStarClose?.click();
        await flush();
        const gwAfterStarClose = [...gwEvents];

        gwState.focus = { member: 'emp-1', task: 't-run' };
        await flush();
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        await flush();
        const gwAfterEsc = [...gwEvents];

        // 4. After returning to the map, clicking the map's top-right [aria-label="收起工作面板"] emits close.
        const waitFor = async (pred, tries = 40, stepMs = 40) => {
          for (let i = 0; i < tries; i++) {
            const v = pred();
            if (v) return v;
            await nextTick();
            await new Promise((r) => setTimeout(r, stepMs));
          }
          return pred();
        };
        const mapCloseBtn = await waitFor(() => groupHost.querySelector('[aria-label="收起工作面板"]'));
        mapCloseBtn?.click();
        await flush();
        const gwAfterMapClose = [...gwEvents];

        gwApp.unmount();

        document.querySelector('#result').textContent = JSON.stringify({
          wpDetailTitle,
          wpBackToList,
          wpClosesAfterBack,
          wpBackAfterEsc,
          wpClosesAfterEscDetail,
          wpListTitle,
          wpClosesAfterListClose,
          gwTerritoryTitle,
          gwAfterTerritoryClose,
          gwStarTitle,
          gwAfterStarClose,
          gwAfterEsc,
          gwAfterMapClose,
        });
      } catch (error) {
        document.querySelector('#result').textContent = JSON.stringify({ error: String(error?.stack || error) });
      }
    </script>`;
  const vite = await createServer({
    configFile: false,
    root: "web",
    plugins: [
      vue(),
      {
        name: "detail-nav-fixture",
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url !== "/detail-nav-fixture.html") {
              next();
              return;
            }
            res.setHeader("Content-Type", "text/html; charset=utf-8");
            res.end(await server.transformIndexHtml(req.url, html));
          });
        },
      },
    ],
    server: { port: 0, host: "127.0.0.1" },
    logLevel: "silent",
  });
  try {
    await vite.listen();
    const { port } = vite.httpServer!.address() as any;
    const { stdout: output } = await promisify(execFile)(
      process.env.VEGA_CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe",
      [
        "--headless=new",
        "--no-first-run",
        "--no-default-browser-check",
        "--no-sandbox",
        "--disable-gpu",
        "--user-data-dir=" + join(dir, "profile"),
        "--virtual-time-budget=5000",
        "--dump-dom",
        `http://127.0.0.1:${port}/detail-nav-fixture.html`,
      ],
      { encoding: "utf8", timeout: 30000, windowsHide: true },
    );
    const parsed = JSON.parse(output.match(/<pre id="result">([\s\S]*?)<\/pre>/)![1]);
    assert.equal(parsed.error, undefined, parsed.error);
    assert.equal(parsed.wpDetailTitle, "关闭任务详情，返回任务列表");
    assert.equal(parsed.wpBackToList, true);
    assert.equal(parsed.wpClosesAfterBack, 0);
    assert.equal(parsed.wpBackAfterEsc, true);
    assert.equal(parsed.wpClosesAfterEscDetail, 0);
    assert.equal(parsed.wpListTitle, "收起工作面板");
    assert.equal(parsed.wpClosesAfterListClose, 1);
    assert.equal(parsed.gwTerritoryTitle, "关闭任务详情，返回疆域图");
    assert.deepEqual(parsed.gwAfterTerritoryClose, ["exit"]);
    assert.equal(parsed.gwStarTitle, "关闭任务详情，返回星空图");
    assert.deepEqual(parsed.gwAfterStarClose, ["exit", "exit"]);
    assert.deepEqual(parsed.gwAfterEsc, ["exit", "exit", "exit"]);
    assert.deepEqual(parsed.gwAfterMapClose, ["exit", "exit", "exit", "close"]);
  } finally {
    await vite.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("GroupChat + GroupWork E2E: top-right close in Task Detail returns to map, then map close collapses panel", { skip: process.env.VEGA_TEST_CHROME !== "1", timeout: 45000 }, async () => {
  const [{ createServer }, { default: vue }] = await Promise.all([import("vite"), import("@vitejs/plugin-vue")]);
  const dir = await mkdtemp(join(tmpdir(), "vega-groupchat-detail-nav-"));
  const now = Date.now();
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <style>html,body{margin:0;height:100%}#app{display:flex;height:100vh;width:1280px;min-width:0}</style>
    <div id="app"></div><pre id="result"></pre>
    <script type="module">
      import { createApp, h, nextTick, reactive, vaporInteropPlugin } from 'vue';
      import GroupChat from '/src/GroupChat.vue';
      import '/src/style.css';
      const flush = async (n = 8) => { for (let i = 0; i < n; i++) await nextTick(); await new Promise(r => setTimeout(r, 40)); };
      const waitFor = async (pred, tries = 60, stepMs = 40) => {
        for (let i = 0; i < tries; i++) {
          const v = pred();
          if (v) return v;
          await nextTick();
          await new Promise(r => setTimeout(r, stepMs));
        }
        return pred();
      };
      const task = { id: 't-nav', text: '核对任务详情关闭回退行为', status: 'running', createdAt: ${now - 1000}, canControl: true };
      const group = { id: 'g-nav', name: '导航验证群', bulletin: '', users: [{ id: 'u1', name: '用户' }], employees: [{ id: 'e1', name: '开发', mine: true, avatar: 'bot:round:blue' }], running: [] };
      const messages = [
        { seq: 1, role: 'user', text: '主聊天消息', author: { kind: 'user', id: 'u1', name: '用户' } },
        { seq: 2, role: 'assistant', text: '任务相关讨论', topicTaskId: task.id, author: { kind: 'employee', id: 'e1', name: '开发' }, tasks: [{ id: task.id, title: task.text, status: task.status }] },
      ];
      const state = reactive({ selectedTask: null });
      const api = async (path) => {
        if (path.includes('/messages?')) {
          const query = new URLSearchParams(path.split('?')[1]);
          const topicId = query.get('topicTaskId');
          const scoped = messages.filter((m) => !topicId || m.topicTaskId === topicId);
          return { group, messages: scoped, hasMore: false, lastSeq: scoped.at(-1)?.seq ?? 0, taskStatus: { [task.id]: task.status } };
        }
        if (path.endsWith('/read')) return {};
        if (path.startsWith('/groups/g-nav/tasks?')) return { members: [{ id: 'e1', name: '开发', mine: true, tasks: [task] }] };
        if (path.startsWith('/groups/g-nav/tasks/e1/')) return task;
        return {};
      };
      const app = createApp({
        render: () => h(GroupChat, {
          api,
          user: { id: 'u1', role: 'operator' },
          groupId: 'g-nav',
          myEmployees: [],
          selectedTask: state.selectedTask,
          onTaskChange: (next) => { state.selectedTask = next; },
        }),
      });
      app.use(vaporInteropPlugin).mount('#app');
      try {
        const taskBtn = await waitFor(() => document.querySelector('[data-task-id="t-nav"]'));
        taskBtn.click();
        await waitFor(() => !!document.querySelector('.task-detail') && !!document.querySelector('[aria-label="关闭任务详情"]'));
        const detailOpened = !!document.querySelector('.task-detail') && state.selectedTask?.taskId === 't-nav' && document.querySelectorAll('.group-chat-tabs button').length === 2;

        // Step 1: clicking top-right close in Task Detail acts as back (clears topic & selectedTask, keeps .group-work open on the map).
        document.querySelector('[aria-label="关闭任务详情"]').click();
        await waitFor(() => !document.querySelector('.task-detail') && !!document.querySelector('[aria-label="收起工作面板"]'));
        const afterDetailClose = {
          tabsCount: document.querySelectorAll('.group-chat-tabs button').length,
          selectedTask: state.selectedTask,
          hasDetail: !!document.querySelector('.task-detail'),
          hasGroupWork: !!document.querySelector('.group-work'),
        };

        // Step 2: clicking the map's top-right [aria-label="收起工作面板"] closes .group-work.
        document.querySelector('[aria-label="收起工作面板"]').click();
        await waitFor(() => !document.querySelector('.group-work'));
        const afterMapClose = {
          tabsCount: document.querySelectorAll('.group-chat-tabs button').length,
          selectedTask: state.selectedTask,
          hasGroupWork: !!document.querySelector('.group-work'),
        };

        app.unmount();
        document.querySelector('#result').textContent = JSON.stringify({ detailOpened, afterDetailClose, afterMapClose });
      } catch (error) {
        document.querySelector('#result').textContent = JSON.stringify({ error: String(error?.stack || error) });
      }
    </script>`;
  const vite = await createServer({
    configFile: false,
    root: "web",
    plugins: [
      vue(),
      {
        name: "groupchat-detail-nav-fixture",
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url !== "/groupchat-detail-nav.html") {
              next();
              return;
            }
            res.setHeader("Content-Type", "text/html; charset=utf-8");
            res.end(await server.transformIndexHtml(req.url, html));
          });
        },
      },
    ],
    server: { port: 0, host: "127.0.0.1" },
    logLevel: "silent",
  });
  try {
    await vite.listen();
    const { port } = vite.httpServer!.address() as any;
    const { stdout: output } = await promisify(execFile)(
      process.env.VEGA_CHROME_PATH || "C:/Program Files/Google/Chrome/Application/chrome.exe",
      [
        "--headless=new",
        "--no-first-run",
        "--no-default-browser-check",
        "--no-sandbox",
        "--disable-gpu",
        "--window-size=1280,900",
        "--user-data-dir=" + join(dir, "profile"),
        "--virtual-time-budget=12000",
        "--dump-dom",
        `http://127.0.0.1:${port}/groupchat-detail-nav.html`,
      ],
      { encoding: "utf8", timeout: 30000, windowsHide: true },
    );
    const parsed = JSON.parse(output.match(/<pre id="result">([\s\S]*?)<\/pre>/)![1]);
    assert.equal(parsed.error, undefined, parsed.error);
    assert.equal(parsed.detailOpened, true);
    assert.deepEqual(parsed.afterDetailClose, { tabsCount: 0, selectedTask: null, hasDetail: false, hasGroupWork: true });
    assert.deepEqual(parsed.afterMapClose, { tabsCount: 0, selectedTask: null, hasGroupWork: false });
  } finally {
    await vite.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
