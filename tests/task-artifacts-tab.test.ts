import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import vm from "node:vm";
import { computed, nextTick, reactive, ref, watch } from "vue";
import { compileScript, compileStyle, compileTemplate, parse } from "@vue/compiler-sfc";

test("artifact tab and step-output click navigation SFCs compile cleanly and EmployeeChat forwards artifact targets on the active topic", async () => {
  const files = [
    "web/src/TaskDetail.vue",
    "web/src/RequirementHistory.vue",
    "web/src/ConversationArtifacts.vue",
    "web/src/ArtifactStage.vue",
    "web/src/WorkPanel.vue",
    "web/src/ChatMessage.vue",
    "web/src/EmployeeChat.vue",
    "web/src/GroupChat.vue",
    "web/src/GroupWork.vue",
    "web/src/TownNpcDrawer.vue",
    "web/src/TownTavernModal.vue",
    "web/src/App.vue",
  ];
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    const { descriptor, errors } = parse(source, { filename: file });
    assert.deepEqual(errors, [], `${file} parses cleanly`);
    const script = compileScript(descriptor, { id: "artifact-tab-test" });
    assert.ok(script.content.length > 0, `${file} script compiles`);
    if (descriptor.template) {
      const tpl = compileTemplate({
        source: descriptor.template.content,
        filename: file,
        id: "artifact-tab-test",
        compilerOptions: { bindingMetadata: script.bindings },
      });
      assert.deepEqual(tpl.errors, [], `${file} template compiles`);
    }
    for (const style of descriptor.styles) {
      const css = compileStyle({ source: style.content, filename: file, id: "data-v-art", scoped: Boolean(style.scoped) });
      assert.deepEqual(css.errors, [], `${file} CSS compiles`);
    }
  }

  // Verify EmployeeChat.openMessageTask emits artifact targets even when already on that same topic,
  // while keeping normal clicks on the already-selected task free of redundant emits.
  const src = readFileSync("web/src/EmployeeChat.vue", "utf8").replaceAll("\r\n", "\n");
  const start = src.indexOf("function openMessageTask(");
  const end = src.indexOf("\nfunction exitTopic()", start);
  assert.ok(start >= 0 && end > start, "found openMessageTask in EmployeeChat.vue");

  const emitted: Array<{ name: string; args: any[] }> = [];
  const chosen: string[] = [];
  const viewMode = ref("topic");
  const selectedTopic = computed(() => ({ taskId: "t1", title: "Console 优化" }));
  const { openMessageTask } = vm.runInNewContext(
    `${src.slice(start, end)}\n({ openMessageTask })`,
    {
      selectedTopic,
      viewMode,
      chooseView: (mode: string) => {
        chosen.push(mode);
        viewMode.value = mode;
      },
      emit: (name: string, ...args: any[]) => emitted.push({ name, args }),
    },
  );

  // Normal task click from main view for already-selected task switches to topic with no redundant emit.
  viewMode.value = "main";
  openMessageTask("t1");
  assert.deepEqual(chosen, ["topic"]);
  assert.equal(emitted.length, 0);

  // Artifact click while ALREADY inside topic t1 MUST emit task + artifact target.
  openMessageTask("t1", { view: "artifacts", step: 3, label: "产出详版调研报告" });
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].name, "task");
  assert.deepEqual(emitted[0].args, ["t1", { view: "artifacts", step: 3, label: "产出详版调研报告" }]);
});

test("chat navigation passes the selected version through the private mobile rail and the town task drawer", () => {
  function handler(file: string, name: string, context: Record<string, unknown>) {
    const source = readFileSync("web/src/" + file, "utf8").replaceAll("\r\n", "\n");
    const start = source.indexOf(`function ${name}(`);
    assert.notEqual(start, -1);
    return vm.runInNewContext(source.slice(start, source.indexOf("\n}", start) + 2) + "\n" + name, context);
  }
  const target = { view: "artifacts", versionId: "draft-one" };
  const privateFocus = ref(), rail = ref(false);
  const openPrivate = handler("App.vue", "openChatTaskTopic", {
    wide: ref(false), workRailOpen: rail, employeeTab: ref("chat"), selectedChatTaskId: ref("t"), selectedChatTopicTick: ref(1),
    selectedChatArtifactFocus: privateFocus, chatArtifactFocusSeq: 0,
  });
  openPrivate("t", target);
  openPrivate("t", target);
  assert.equal(rail.value, true);
  assert.deepEqual({ ...privateFocus.value }, { ...target, taskId: "t", tick: 2 });

  const drawer = ref();
  const openTown = handler("GroupChat.vue", "openTownTask", {
    townTaskKey: drawer, groupArtifactFocusSeq: 0, loadTownTaskDetail: () => {},
  });
  openTown({ taskId: "t", employeeId: "e", target });
  assert.deepEqual({ ...drawer.value.artifactTarget }, { ...target, taskId: "t", tick: 1 });
});

test("TaskDetail exposes 意图 as the second tab for progressive requirement tasks and renders every requirement version", async () => {
  const detailSrc = readFileSync("web/src/TaskDetail.vue", "utf8").replaceAll("\r\n", "\n");
  const reqHistorySrc = readFileSync("web/src/RequirementHistory.vue", "utf8").replaceAll("\r\n", "\n");

  // Verify tab order in template: 详情 -> 意图 -> 产物 -> 浏览器
  const tabsStart = detailSrc.indexOf('<div v-if="canShowBrowser || showRequirementsTab || showArtifactsTab"');
  const tabsEnd = detailSrc.indexOf("</div>\n    </div>", tabsStart);
  assert.ok(tabsStart >= 0 && tabsEnd > tabsStart, "TaskDetail tab bar exists");
  const tabsTpl = detailSrc.slice(tabsStart, tabsEnd);
  const idxDetail = tabsTpl.indexOf("详情</button>");
  const idxReq = tabsTpl.indexOf("意图<span");
  const idxArt = tabsTpl.indexOf("产物<span");
  const idxBrowser = tabsTpl.indexOf("浏览器<span");
  assert.ok(idxDetail >= 0 && idxReq > idxDetail && idxArt > idxReq && idxBrowser > idxArt, "tab order must be 详情 -> 意图 -> 产物 -> 浏览器");

  // Verify RequirementHistory standalone mode renders newest-first timeline (like DeliveryVersions) while keeping <details> for inline detail view
  assert.ok(reqHistorySrc.includes('v-if="latest && standalone" class="requirements standalone"'));
  assert.ok(reqHistorySrc.includes('v-for="row in rows"'));
  assert.ok(reqHistorySrc.includes("diffDeliveryText("));
  assert.ok(reqHistorySrc.includes('<details v-else-if="latest" class="requirements">'));
  assert.ok(detailSrc.includes('<section class="task-requirements-pane" aria-label="任务意图">'));

  // Run TaskDetail view-state logic in VM: non-progressive vs progressive requirement tasks
  const logicStart = detailSrc.indexOf("const latestRequirement = computed(");
  const logicEnd = detailSrc.indexOf("const canShowStages = computed(", logicStart);
  const watchStart = detailSrc.indexOf("watch(canShowBrowser,");
  const watchEnd = detailSrc.indexOf("const hasAssistBrowser =", watchStart);
  assert.ok(logicStart >= 0 && logicEnd > logicStart && watchStart >= 0 && watchEnd > watchStart);

  const props: any = reactive({
    task: { id: "t1", status: "running" },
    initialView: "requirements",
    artifactTarget: null,
  });
  const canShowBrowser = ref(true);
  const vmState = vm.runInNewContext(
    `${detailSrc.slice(logicStart, logicEnd)}\n${detailSrc.slice(watchStart, watchEnd)}\n({ latestRequirement, showRequirementsTab, hasRequirementQuestion, activeView, resolveInitialView })`,
    { computed, ref, watch, props, canShowBrowser },
  );

  // Without requirementHistory, 需求 tab is hidden and initialView="requirements" falls back to detail
  assert.equal(vmState.showRequirementsTab.value, false);
  assert.equal(vmState.activeView.value, "detail");

  // Once requirementHistory arrives, 需求 tab becomes visible with version & waiting question indicator
  props.task.requirementHistory = [{ version: 1, revision: 1, at: 100, goal: "支持需求标签页", acceptance: "第二个标签显示需求", counterexample: "位置不对", question: "是否同步移动端？" }];
  props.task.status = "waiting";
  await nextTick();
  assert.equal(vmState.showRequirementsTab.value, true);
  assert.equal(vmState.latestRequirement.value?.version, 1);
  assert.equal(vmState.hasRequirementQuestion.value, true);
  assert.equal(vmState.resolveInitialView(), "requirements");

  // If user switches to 需求 tab and requirementHistory is later cleared (e.g. experimentalAlignment disabled), activeView resets to detail
  vmState.activeView.value = "requirements";
  delete props.task.requirementHistory;
  await nextTick();
  assert.equal(vmState.showRequirementsTab.value, false);
  assert.equal(vmState.activeView.value, "detail");
});

test("TaskDetail artifacts tab and clicking step and version links inside active DM & group topics work in real Chrome DOM", { skip: process.env.VEGA_TEST_CHROME !== "1", timeout: 45000 }, async () => {
  const [{ createServer }, { default: vue }] = await Promise.all([import("vite"), import("@vitejs/plugin-vue")]);
  const dir = await mkdtemp(join(tmpdir(), "vega-artifacts-tab-"));
  const now = Date.now();
  const fullTask = {
    id: "t-opt",
    title: "Console 商店榜单下钻加载优化",
    text: "优化 Console 商店榜单点击下钻页面加载耗时",
    status: "done",
    result: "已完成链路优化，接口耗时下降 66%。",
    createdAt: now - 60000,
    finishedAt: now - 1000,
    preview: { title: "优化报告预览", url: "/preview/opt" },
    deliverableFiles: [{ name: "benchmark.csv", size: 128, mime: "text/csv", blobId: "blob-" + "a".repeat(32) }],
    stepOutputs: [
      { step: 3, label: "产出详版调研报告（含基线耗时量化证据）", text: "### 调研基线\n\n**STEP3_MARKER_CONTENT**" },
      { step: 4, label: "产出详版测试用例设计（每条含前置条件/操作步骤/预期结果）", text: "### 测试用例\n\n**STEP4_MARKER_CONTENT**" },
    ],
  };
  const summaryTask = { ...fullTask, stepOutputs: undefined };
  const emptyTask = {
    id: "t-empty",
    title: "纯文本结论任务",
    text: "快速核对配置",
    status: "done",
    result: "配置无误。",
    createdAt: now - 30000,
  };
  const groupTask = {
    id: "t-grp",
    title: "群聊调研任务",
    text: "核对多端口径",
    status: "done",
    canControl: true,
    createdAt: now - 50000,
    stepOutputs: [
      { step: 1, label: "初版口径核对", text: "**GRP_STEP1_BODY**" },
      { step: 2, label: "终版验收清单", text: "**GRP_STEP2_BODY**" },
    ],
  };

  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <style>html,body{margin:0;height:100%}.box{height:640px;width:960px;display:flex;min-width:0}</style>
    <div id="tabs-host" class="box"></div>
    <div id="stages-host" class="box" style="width:340px"></div>
    <div id="empty-host" class="box"></div>
    <div id="dm-host" class="box"></div>
    <div id="group-host" class="box"></div>
    <pre id="result">pending</pre>
    <script type="module">
      import { createApp, createVaporApp, h, nextTick, reactive, ref, vaporInteropPlugin } from 'vue';
      import TaskDetail from '/src/TaskDetail.vue';
      import EmployeeChat from '/src/EmployeeChat.vue';
      import WorkPanel from '/src/WorkPanel.vue';
      import GroupChat from '/src/GroupChat.vue';
      import '/src/style.css';

      // Force classic stage mode for the GroupChat fixture so topic chat + GroupWork render side-by-side.
      localStorage.setItem('vega:group-stage-mode:u1', 'classic');

      const waitFor = async (pred, tries = 80, stepMs = 35) => {
        for (let i = 0; i < tries; i++) {
          const v = pred();
          if (v) return v;
          await nextTick();
          await new Promise((r) => setTimeout(r, stepMs));
        }
        return pred();
      };

      const fullTask = ${JSON.stringify(fullTask)};
      const summaryTask = ${JSON.stringify(summaryTask)};
      const emptyTask = ${JSON.stringify(emptyTask)};
      const groupTask = ${JSON.stringify(groupTask)};
      const versions = [
        { id: "first", number: 1, status: "draft", chars: 10 },
        { id: "second", number: 2, status: "final", chars: 12 },
      ];
      const receipts = (task, offset) => versions.map((version, i) => ({
        role: "assistant", seq: offset + i, topicTaskId: task.id, tasks: [{ id: task.id, title: task.title, status: task.status }],
        text: "第 " + version.number + " 版" + (i === 0 ? "待核验。".repeat(210) : "已交付。"),
        progress: i === 0, delivery: i === 1, deliveryVersion: version,
      }));

      try {
        // 1. TaskDetail tab bar (详情 | 产物 4 | 浏览器) + switching to 产物 tab
        const tabsHost = document.querySelector('#tabs-host');
        createVaporApp(TaskDetail, {
          // Enabling the BOT cannot replace the old artifact tab on a historical task.
          task: { ...fullTask, chainId: "legacy", chainSeq: 2 },
          stageHistory: true,
          employeeId: 'emp-1',
          api: () => async () => { throw Error("legacy task requested a conversation index"); },
          canOpenBrowser: true,
          readonly: true,
        }).mount(tabsHost);
        await nextTick();
        const tabLabels = [...tabsHost.querySelectorAll('.task-view-tabs [role="tab"]')].map((el) => el.textContent.trim());
        const artifactsTabBtn = [...tabsHost.querySelectorAll('.task-view-tabs [role="tab"]')].find((el) => el.textContent.includes('产物'));
        artifactsTabBtn.click();
        await nextTick();
        const tabViewCheck = {
          tabLabels,
          artifactsSelected: artifactsTabBtn.getAttribute('aria-selected') === 'true',
          hasDeliverables: !!tabsHost.querySelector('.task-artifacts-pane .deliverable-artifacts'),
          stepCardCount: tabsHost.querySelectorAll('.task-artifacts-pane .step-outputs > .step-output').length,
        };

        const scheduleHost = document.createElement("div");
        document.body.appendChild(scheduleHost);
        const scheduleApp = createVaporApp(TaskDetail, {
          task: { id: "template", text: "核对目录", status: "deferred", createdAt: Date.now(),
            schedule: { repeat: { kind: "interval", everyMinutes: 30 }, dueAt: Date.now() + 60000 },
            scheduleSupplementHistory: ["已归档"], scheduleSupplements: ["旧目录", "替换全部长期补充：新目录", "按日期排序"] },
          readonly: true,
        });
        scheduleApp.mount(scheduleHost);
        await nextTick();
        const ruleGroups = [...scheduleHost.querySelectorAll(".schedule-supplements")].map(group =>
          [...group.querySelectorAll("li")].map(item => item.textContent.trim()));
        scheduleApp.unmount();
        scheduleHost.remove();

        // 1b. Progressive requirement TaskDetail exposes 意图 as 2nd tab (详情 | 意图 V2 | 产物 4 | 浏览器) showing every version card & correction
        const reqHost = document.createElement('div');
        reqHost.className = 'box';
        document.body.appendChild(reqHost);
        const reqActions = [];
        const reqTask = reactive({
          ...fullTask,
          id: 't-prog',
          status: 'running',
          revision: 2,
          requirementHistory: [
            { version: 1, revision: 1, at: Date.now() - 50000, goal: '初版需求目标', acceptance: '验证列表', counterexample: '漏掉空态' },
            { version: 2, revision: 2, at: Date.now() - 20000, goal: '二版渐进需求目标', change: '新增意图Tab', acceptance: '放在第二个标签', counterexample: '仍需展开折叠块' },
          ],
        });
        const reqApp = createVaporApp(TaskDetail, {
          task: reqTask,
          employeeId: 'emp-1',
          api: () => async () => ({}),
          canOpenBrowser: true,
          readonly: false,
          act: () => async (action, payload) => { reqActions.push([action, payload]); return true; },
        });
        reqApp.mount(reqHost);
        await nextTick();
        const progTabButtons = [...reqHost.querySelectorAll('.task-view-tabs [role="tab"]')];
        const progTabLabels = progTabButtons.map((el) => el.textContent.trim());
        progTabButtons[1].click();
        await nextTick();
        const standalonePane = reqHost.querySelector('.task-requirements-pane .requirements.standalone');
        const versionCards = [...(standalonePane?.querySelectorAll('.version-card') || [])];
        const renderedVersions = versionCards.map((el) => Number(el.getAttribute('data-version')));
        const latestExpandedOnTop = versionCards.length === 2
          && renderedVersions[0] === 2
          && versionCards[0].textContent.includes('二版渐进需求目标')
          && !versionCards[1].querySelector('.version-panel');
        // Expand older V1 body and open V1 -> V2 diff on V2, matching DeliveryVersions interaction
        versionCards[1].querySelector('.version-actions button').click();
        versionCards[0].querySelectorAll('.version-actions button')[1].click();
        await nextTick();
        const olderExpandedAndDiffShown = versionCards[1].textContent.includes('初版需求目标')
          && versionCards[0].textContent.includes('V1 → V2');
        standalonePane.querySelector('.correct').click();
        await nextTick();
        const corrTextarea = standalonePane.querySelector('textarea');
        corrTextarea.value = '支持直接补充需求';
        corrTextarea.dispatchEvent(new Event('input', { bubbles: true }));
        await nextTick();
        standalonePane.querySelector('form button.primary').click();
        await waitFor(() => reqActions.length === 1);
        const progTabCheck = {
          progTabLabels,
          secondTabSelected: progTabButtons[1].getAttribute('aria-selected') === 'true',
          renderedVersions,
          latestExpandedOnTop,
          olderExpandedAndDiffShown,
          reqActions,
        };
        reqApp.unmount();
        reqHost.remove();

        // 2. Empty TaskDetail still exposes 产物 tab and shows empty-state shortcut back to 详情
        const emptyHost = document.querySelector('#empty-host');
        createVaporApp(TaskDetail, { task: emptyTask, readonly: true }).mount(emptyHost);
        await nextTick();
        const emptyArtBtn = [...emptyHost.querySelectorAll('.task-view-tabs [role="tab"]')].find((el) => el.textContent.includes('产物'));
        emptyArtBtn.click();
        await nextTick();
        const emptyPaneVisible = !!emptyHost.querySelector('.artifacts-empty');
        emptyHost.querySelector('.artifacts-empty button')?.click();
        await nextTick();
        const emptyReturnedToDetail = !!emptyHost.querySelector('.delivery-panel');

        // 3. DM EmployeeChat + WorkPanel: already inside task topic t-opt, clicking step 3 & step 4 links
        // Scope, provenance, lazy report/step loading and navigation back to the original task.
        const stagesHost = document.querySelector('#stages-host');
        const requests = [];
        let source = "";
        const historyApp = createVaporApp(TaskDetail, {
          task: { ...fullTask, chainId: "abc", chainSeq: 2, continuousDelivery: true }, stageHistory: true, employeeId: "emp-1",
          onSelectTask: () => id => { source = id; },
          api: () => async path => {
            requests.push(path);
            if (path.endsWith("/branch/artifacts")) return { choices: [], stages: [
              { id: "branch", title: "另一版", number: 4, status: "running", steps: [], files: [], report: false }
            ] };
            if (path.endsWith("/artifacts")) return { choices: [{ id: "branch", title: "另一版", number: 4 }], stages: [
              { id: "old", title: "调研基线", number: 1, status: "done", partial: true, report: true,
                steps: [{ index: 0, step: 3, label: fullTask.stepOutputs[0].label, body: true, files: [] }],
                files: fullTask.deliverableFiles },
              { id: fullTask.id, title: "修订", number: 2, status: "running", steps: [], files: [], report: false }
            ] };
            return { ...fullTask, id: "old", status: "done", result: "原始报告内容" };
          },
        });
        historyApp.mount(stagesHost);
        await nextTick();
        const lazy = requests.length === 0;
        stagesHost.querySelectorAll('.task-view-tabs button')[1].click();
        const old = await waitFor(() => stagesHost.querySelector('.artifact-stage'));
        const hasLabels = old.textContent.includes("阶段 1") && old.textContent.includes("第 3 步") &&
          old.textContent.includes("部分交付") && old.textContent.includes("benchmark.csv");
        const narrow = old.scrollWidth <= old.clientWidth + 1 && old.clientWidth > 0 && old.clientWidth <= 340;
        const onlyIndex = requests.length === 1;
        old.querySelectorAll('summary')[0].click();
        old.querySelectorAll('summary')[1].click();
        const textOpened = !!await waitFor(() => old.textContent.includes("原始报告内容") && old.textContent.includes("STEP3_MARKER_CONTENT"));
        old.querySelector('header button').click();
        stagesHost.querySelector('.stage-history nav button').click();
        const branch = !!await waitFor(() => stagesHost.querySelector('.artifact-stage')?.textContent.includes("阶段 4"));
        stagesHost.querySelectorAll('.stage-filter button')[1].click();
        await nextTick();
        const current = stagesHost.querySelectorAll('.step-outputs > .step-output').length;
        const historyCheck = { lazy, onlyIndex, hasLabels, narrow, textOpened, source, current, requests, branch };
        historyApp.unmount();

        const dmHost = document.querySelector('#dm-host');
        const dmState = reactive({
          selectedTaskId: fullTask.id,
          taskTitle: fullTask.title,
          topicTick: 1,
          artifactFocus: null,
          panelHidden: false,
          hydratedCount: 0,
        });
        let artSeq = 0;
        const dmTopicMsgs = [
          {
            seq: 1,
            role: 'assistant',
            text: '已完成调研基线采样',
            topicTaskId: fullTask.id,
            tasks: [{ id: fullTask.id, title: fullTask.title, status: 'done' }],
            stepOutput: { step: 3, label: fullTask.stepOutputs[0].label, omitted: true },
          },
          {
            seq: 2,
            role: 'assistant',
            text: '详版测试用例已产出',
            topicTaskId: fullTask.id,
            tasks: [{ id: fullTask.id, title: fullTask.title, status: 'done' }],
            stepOutput: { step: 4, label: fullTask.stepOutputs[1].label, omitted: true },
          },
          ...receipts(fullTask, 3),
        ];
        const dmApi = async (path) => {
          if (path.includes('/chat')) {
            return {
              session: { id: 's-dm' },
              messages: dmTopicMsgs,
              hasMore: false,
              lastSeq: 4,
              running: false,
              taskStatus: { [fullTask.id]: 'done' },
              taskMeta: { [fullTask.id]: { id: fullTask.id, title: fullTask.title, status: 'done' } },
            };
          }
          if (path === '/employees/emp-1/tasks/' + fullTask.id) {
            dmState.hydratedCount++;
            return { ...fullTask };
          }
          if (path === '/employees/emp-1/tasks/' + fullTask.id + '/delivery-versions/first') return { id: 'first', text: '第一版正文' };
          return {};
        };
        const openChatTaskTopic = (taskId, meta) => {
          dmState.panelHidden = false;
          if (meta?.view === 'artifacts') {
            dmState.artifactFocus = { ...meta, taskId, tick: ++artSeq };
          }
          dmState.selectedTaskId = taskId;
          dmState.topicTick++;
        };
        const dmComposer = reactive({ text: '', attachments: [], quote: undefined, taskRefs: [] });
        const dmApp = createApp({
          render: () => h('div', { style: 'display:flex;width:100%;height:100%' }, [
            h(EmployeeChat, {
              api: dmApi,
              userId: 'u1',
              employeeId: 'emp-1',
              name: '情报开发测试',
              composer: dmComposer,
              tasks: [summaryTask],
              taskById: new Map([[fullTask.id, summaryTask]]),
              selectedTask: dmState.selectedTaskId ? { taskId: dmState.selectedTaskId, title: dmState.taskTitle, openTick: dmState.topicTick } : null,
              onTask: openChatTaskTopic,
              onExitTopic: () => { dmState.selectedTaskId = ''; dmState.artifactFocus = null; },
            }),
            dmState.panelHidden ? null : h(WorkPanel, {
              employeeId: 'emp-1',
              api: dmApi,
              focus: dmState.selectedTaskId,
              artifactFocus: dmState.artifactFocus,
              history: [summaryTask],
              readonly: true,
              onSelect: (id) => {
                dmState.selectedTaskId = id;
                if (!id || dmState.artifactFocus?.taskId !== id) dmState.artifactFocus = null;
              },
            }),
          ]),
        });
        dmApp.use(vaporInteropPlugin).mount(dmHost);

        // Wait until topic messages AND WorkPanel detail view finish mounting (initially in 详情 tab!)
        await waitFor(() => dmHost.querySelectorAll('.chat-step-output').length === 2 && dmHost.querySelector('.work-panel .task-detail'));
        const dmInitialTab = dmHost.querySelector('.work-panel .task-view-tabs [aria-selected="true"]')?.textContent.trim();

        // Click Step 3 link while ALREADY in topic t-opt
        dmHost.querySelectorAll('.chat-step-output')[0].click();
        await waitFor(() => !!dmHost.querySelector('.work-panel .task-artifacts-pane .step-output.targeted'));
        const dmAfterStep3 = {
          activeTab: dmHost.querySelector('.work-panel .task-view-tabs [aria-selected="true"]')?.textContent.trim(),
          targetedTitle: dmHost.querySelector('.work-panel .task-artifacts-pane .step-output.targeted .step-output-title')?.textContent.trim(),
        };

        // Hide WorkPanel, then click Step 4 link: WorkPanel must reopen on 产物 tab highlighting Step 4!
        dmState.panelHidden = true;
        await nextTick();
        dmHost.querySelectorAll('.chat-step-output')[1].click();
        await waitFor(() => {
          const el = dmHost.querySelector('.work-panel .task-artifacts-pane .step-output.targeted .step-output-title');
          return el && el.textContent.includes('测试用例');
        });
        const dmStep4Targeted = dmHost.querySelector('.work-panel .task-artifacts-pane .step-output.targeted .step-output-title')?.textContent.trim();
        dmHost.querySelector('.work-panel .task-artifacts-pane .step-output.targeted .step-output-content summary')?.click();
        await waitFor(() => dmHost.querySelector('.work-panel .task-artifacts-pane')?.textContent.includes('STEP4_MARKER_CONTENT'));
        const dmStep4BodyOpened = dmHost.querySelector('.work-panel .task-artifacts-pane')?.textContent.includes('STEP4_MARKER_CONTENT');
        // A newly published version may arrive before the task list or detail refresh. The older
        // consecutive receipt must keep its own link even when the generic task card is deduplicated.
        fullTask.deliveryVersions = versions;
        const dmLinks = [...dmHost.querySelectorAll('.chat-version-link')];
        const visibleReceipts = dmLinks.map(link => link.textContent.trim());
        const firstDraftExpanded = !dmLinks[0].closest('.chat-bubble').querySelector('.chat-report-toggle');
        dmLinks[0].click();
        const dmFirstVersion = !!await waitFor(() => dmHost.querySelector('.work-panel .draft-body')?.textContent === '第一版正文');

        // Manually switch EmployeeChat back to 全部对话 while WorkPanel stays open on fullTask.id,
        // then mutate task state (causing selectedTask prop to receive a new object with the same openTick)
        // and close/reopen WorkPanel: EmployeeChat MUST remain on 全部对话!
        const allChatBtn = [...dmHost.querySelectorAll('.chat-topic-tabs button')].find((b) => b.textContent.trim() === '全部对话');
        allChatBtn.click();
        await waitFor(() => allChatBtn.getAttribute('aria-pressed') === 'true');
        dmState.taskTitle = fullTask.title + '（已刷新）';
        await nextTick();
        dmState.panelHidden = true;
        await nextTick();
        dmState.panelHidden = false;
        await nextTick();
        await new Promise((r) => setTimeout(r, 40));
        const dmStayedInAllChat = allChatBtn.getAttribute('aria-pressed') === 'true';

        // 4. GroupChat + GroupWork: clicking step 2 while ALREADY inside topic t-grp must NOT toggle out of topic!
        const groupHost = document.querySelector('#group-host');
        const gState = reactive({ role: 'operator', selectedTask: { employeeId: 'e1', taskId: groupTask.id, title: groupTask.title } });
        const groupObj = { id: 'g-art', name: '产物群', bulletin: '', users: [{ id: 'u1', name: '用户' }], employees: [{ id: 'e1', name: '开发', mine: false }], running: [] };
        const gMsgs = [
          {
            seq: 1,
            role: 'assistant',
            text: '第 2 步完成',
            topicTaskId: groupTask.id,
            author: { kind: 'employee', id: 'e1', name: '开发' },
            tasks: [{ id: groupTask.id, title: groupTask.title, status: 'done' }],
            stepOutput: { step: 2, label: groupTask.stepOutputs[1].label, omitted: true },
          },
          ...receipts(groupTask, 2).map(m => ({ ...m, author: { kind: 'employee', id: 'e1', name: '开发' } })),
          { seq: 4, role: 'assistant', text: '版本回执', progress: true, topicTaskId: groupTask.id,
            author: { kind: 'employee', id: 'e1', name: '开发' }, tasks: [{ id: groupTask.id, title: groupTask.title, status: 'done' }] },
        ];
        const gApi = async (path) => {
          if (path.includes('/messages?')) {
            return { group: groupObj, messages: gMsgs, hasMore: false, lastSeq: 4, taskStatus: { [groupTask.id]: 'done' } };
          }
          if (path.endsWith('/read')) return {};
          if (path.startsWith('/groups/g-art/tasks?')) return { members: [{ id: 'e1', name: '开发', mine: false, tasks: [{ ...groupTask, stepOutputs: undefined }] }] };
          if (path === '/groups/g-art/tasks/e1/t-grp/delivery-versions/second') return { id: 'second', text: '群聊第二版正文' };
          if (path.startsWith('/groups/g-art/tasks/e1/')) return { ...groupTask };
          return {};
        };
        const groupApp = createApp({
          render: () => h(GroupChat, {
            api: gApi,
            user: { id: 'u1', role: gState.role },
            groupId: 'g-art',
            myEmployees: [],
            selectedTask: gState.selectedTask,
            onTaskChange: (next) => { gState.selectedTask = next; },
          }),
        });
        groupApp.use(vaporInteropPlugin).mount(groupHost);
        await waitFor(() => !!groupHost.querySelector('.chat-step-output') && !!groupHost.querySelector('.group-work .task-detail'));
        groupHost.querySelector('.chat-step-output').click();
        await waitFor(() => !!groupHost.querySelector('.group-work .task-artifacts-pane .step-output.targeted'));
        const groupCheck = {
          stillInTopic: gState.selectedTask?.taskId === groupTask.id && !!groupHost.querySelector('.group-chat-tabs .topic-tab[aria-pressed="true"]')?.textContent.includes(groupTask.title),
          activeTab: groupHost.querySelector('.group-work .task-view-tabs [aria-selected="true"]')?.textContent.trim(),
          targetedTitle: groupHost.querySelector('.group-work .task-artifacts-pane .step-output.targeted .step-output-title')?.textContent.trim(),
        };
        groupTask.deliveryVersions = versions;
        const groupLinks = [...groupHost.querySelectorAll('.chat-version-link')];
        groupLinks[1].click();
        const groupSecondVersion = !!await waitFor(() => groupHost.querySelector('.group-work .draft-body')?.textContent === '群聊第二版正文');
        gState.role = 'viewer';
        await nextTick();
        const versionCheck = { visibleReceipts, firstDraftExpanded, dmFirstVersion, groupLinks: groupLinks.length,
          groupSecondVersion, readOnlyLinks: groupHost.querySelectorAll('.chat-version-link').length };

        dmApp.unmount();
        groupApp.unmount();
        // Before a task exists, a selection must use the group message outbox
        // with a bound quote, preserving any unsent draft and the original order.
        const chatRows = [{seq:1,role:"user",author:{kind:"user",id:"u1",name:"用户"},text:"核对月报"},
          {seq:2,role:"assistant",groupEvent:"reply",text:"请选择范围？A、汇总；B、明细",
            author:{kind:"employee",id:"e1",name:"开发"},groupChoice:{requesterId:"u1",requestSeq:1,bodyEnd:6,
              options:[{key:"A",label:"汇总"},{key:"B",label:"明细"}]}}];
        const submissions = [];
        const chatApi = async (path, method, body) => {
          if (path.endsWith("/messages") && method==="POST") {
            submissions.push(body);
            chatRows.push({seq:3,role:"user",text:body.text,author:{kind:"user",id:"u1",name:"用户"},clientMessageId:body.clientMessageId});
            return {seq:3};
          }
          if (path.includes("/messages?")) return {group:groupObj,messages:chatRows.slice(),lastSeq:chatRows.length,hasMore:false,taskStatus:{}};
          return gApi(path);
        };
        const scopeApp=createApp({render:()=>h(GroupChat,{api:chatApi,user:{id:"u1",role:"operator"},groupId:"g-art",myEmployees:[]})});
        scopeApp.use(vaporInteropPlugin).mount(groupHost);
        await waitFor(()=>groupHost.querySelectorAll(".chat-decision").length===2);
        groupHost.querySelectorAll(".chat-decision")[1].click();
        await waitFor(()=>submissions.length && !groupHost.querySelector(".chat-decision"));
        const choiceCheck={count:submissions.length,text:submissions[0]?.text,quoteSeq:submissions[0]?.quoteSeq,
          clientId:!!submissions[0]?.clientMessageId,hidden:!groupHost.querySelector(".chat-decision")};
        scopeApp.unmount();

        document.querySelector('#result').textContent = JSON.stringify({
          tabViewCheck, ruleGroups,
          progTabCheck,
          historyCheck,
          emptyPaneVisible,
          emptyReturnedToDetail,
          dmInitialTab,
          dmAfterStep3,
          dmStep4Targeted,
          dmStep4BodyOpened,
          dmStayedInAllChat,
          groupCheck,
          choiceCheck,
          versionCheck,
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
        name: "artifacts-tab-fixture",
        configureServer(server) {
          server.middlewares.use(async (req, res, next) => {
            if (req.url !== "/artifacts-tab.html") {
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
    const { port } = vite.httpServer!.address() as { port: number };
    const { stdout } = await promisify(execFile)(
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
        `http://127.0.0.1:${port}/artifacts-tab.html`,
      ],
      { encoding: "utf8", timeout: 35000, maxBuffer: 4 << 20, windowsHide: true },
    );
    const body = stdout.match(/<pre id="result">([\s\S]*?)<\/pre>/)?.[1];
    assert(body && body !== "pending", "fixture must complete");
    const parsed = JSON.parse(body);
    assert.equal(parsed.error, undefined, parsed.error);
    assert.deepEqual(parsed.ruleGroups, [["替换全部长期补充：新目录", "按日期排序"], ["已归档", "旧目录"]]);
    assert.deepEqual(parsed.tabViewCheck, {
      tabLabels: ["详情", "产物4", "浏览器"],
      artifactsSelected: true,
      hasDeliverables: true,
      stepCardCount: 2,
    });
    assert.deepEqual(parsed.progTabCheck, {
      progTabLabels: ["详情", "意图V2", "产物4", "浏览器"],
      secondTabSelected: true,
      renderedVersions: [2, 1],
      latestExpandedOnTop: true,
      olderExpandedAndDiffShown: true,
      reqActions: [["resume", "支持直接补充需求"]],
    });
    assert.equal(parsed.dmStayedInAllChat, true, "manual switch to 全部对话 must not auto-revert when selectedTask refreshes");
    assert.deepEqual(parsed.historyCheck, {
      lazy: true, onlyIndex: true, hasLabels: true, narrow: true, textOpened: true, source: "old", current: 2,
      branch: true,
      requests: [`/employees/emp-1/tasks/${fullTask.id}/artifacts`, "/employees/emp-1/tasks/old", "/employees/emp-1/tasks/branch/artifacts"],
    });
    assert.equal(parsed.emptyPaneVisible, true);
    assert.equal(parsed.emptyReturnedToDetail, true);
    assert.equal(parsed.dmInitialTab, "详情");
    assert.deepEqual(parsed.dmAfterStep3, {
      activeTab: "产物4",
      targetedTitle: fullTask.stepOutputs[0].label,
    });
    assert.equal(parsed.dmStep4Targeted, fullTask.stepOutputs[1].label);
    assert.equal(parsed.dmStep4BodyOpened, true);
    assert.deepEqual(parsed.choiceCheck,{count:1,text:"B",quoteSeq:2,clientId:true,hidden:true});
    assert.deepEqual(parsed.groupCheck, {
      stillInTopic: true,
      activeTab: "产物2",
      targetedTitle: groupTask.stepOutputs[1].label,
    });
    assert.deepEqual(parsed.versionCheck, {
      visibleReceipts: ["查看第 1 版", "查看第 2 版"], firstDraftExpanded: true, dmFirstVersion: true,
      groupLinks: 2, groupSecondVersion: true, readOnlyLinks: 0,
    });
  } finally {
    await vite.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
