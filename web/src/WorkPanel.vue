<script setup vapor>
import { tagGroups } from "./task-tags.js";
import { conversationGroups, hasChatArtifactTarget } from "./conversation.js";
import { liveRead } from "./live-read.js";
import { deliveryReviewLabel, isPendingDeliveryReview } from "../../shared/delivery-review-mode";
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import Icon from "./Icon.vue";
import TabCount from "./TabCount.vue";
import TaskDetail from "./TaskDetail.vue";
import TaskAssistCard from "./TaskAssistCard.vue";
import { filesArchiveBase } from "./markdown.js";
import TaskSearchModal from "./TaskSearchModal.vue";
import { formatRepeatLabel } from "../../shared/schedule-calendar";
import {
  formatScheduleStatsSummary,
  isEnded,
  isRunningTask,
  isScheduleRun,
  isScheduleTemplate,
  needsAttention,
  planProgress,
  scheduleTemplateStatusLabel,
  scheduleTemplateStatusTone,
  shortTime,
  taskLabel,
  taskTone,
} from "./task-status";
import { buildScheduleAwareGroups } from "./schedule-runs";
import { taskDisplayTitle } from "./conversation.js";
import { chainEdgeLabel, chainTasks, groupTasksByChain } from "../../shared/task-chain";
import { assistPromptKey, inlineTaskAssist, partialTaskAssist, defaultQuickActions, defaultSettingsLabel } from "../../shared/task-assist";
const PANEL_ENDED_LIMIT = 20;
const props = defineProps({ continuous: Boolean,
  attention: { type: Array, default: () => [] },
  running: { type: Array, default: () => [] },
  waiting: { type: Array, default: () => [] },
  history: { type: Array, default: () => [] },
  employeeId: String,
  api: Function,
  csrf: String,
  readonly: Boolean,
  canManageSchedule: Boolean,
  act: Function,
  clients: { type: Array, default: () => [] },
  handoff: Function,
  saveMemory: Function,
  overlay: Boolean,
  canOpenBrowser: Boolean,
  canSubmitCredential: Boolean,
  focus: { type: String, default: "" },
  artifactFocus: { type: Object, default: null },
  active: { type: Boolean, default: true },
});
const emit = defineEmits(["open", "all", "close", "inspect", "quote-task", "open-browser", "open-settings", "edit-schedule", "schedule-changed", "credential-submitted", "select"]);
const panelEl = ref(null);
const answers = ref({}), busy = ref(""), filter = ref("all"), scopeFilter = ref("all"), selectedId = ref(""), fetchedSelected = ref(null), loadingSelected = ref(false), initialTaskView = ref("detail"), toggledChains = ref(new Map()), searchOpen = ref(false);
let fetchSelectedSeq = 0, summaryAtDetailRead;
const answeredQuestions = ref(new Map());
function awaitingCard(task) {
  return inlineTaskAssist(task) && answeredQuestions.value.get(task.id) !== assistPromptKey(task);
}
async function answerCard(task, reply) {
  if (busy.value || !awaitingCard(task)) return;
  const question = assistPromptKey(task);
  busy.value = task.id;
  try {
    if (await props.act(task, "answer", reply) === true) {
      answeredQuestions.value = new Map(answeredQuestions.value).set(task.id, question);
    }
  } finally { busy.value = ""; }
}
const openTasks = computed(() => [...props.attention, ...props.running, ...props.waiting]);
const fullAllTasks = computed(() => [...openTasks.value, ...props.history]);
const searchEntries = computed(() => fullAllTasks.value.map((task) => ({ task })));
const selectedHistory = computed(() => {
  const keptDone = props.history.slice(0, PANEL_ENDED_LIMIT);
  const keptSet = new Set([...openTasks.value, ...keptDone]);
  const activeChains = new Set([...keptSet].map((task) => task.chainId).filter(Boolean));
  return props.history.filter((task) => keptSet.has(task) || (!!task.chainId && activeChains.has(task.chainId)));
});
const endedHidden = computed(() => Math.max(0, props.history.length - selectedHistory.value.length));
const visibleTasks = computed(() =>
  filter.value === "active" ? props.running
    : filter.value === "attention" ? props.attention
    : filter.value === "waiting" ? props.waiting
    : filter.value === "ended" ? selectedHistory.value
    : [...openTasks.value, ...selectedHistory.value],
);
const hasGroupTasks = computed(() => fullAllTasks.value.some((t) => Boolean(t.group?.name)));
const rawGrouped = computed(() => tagGroups(visibleTasks.value, fullAllTasks.value, (items, source) => {
  const hasSchedule = items.some((t) => isScheduleTemplate(t) || isScheduleRun(t));
  if (!hasSchedule) return groupTasksByChain(items, source);
  return buildScheduleAwareGroups(items, source, { keepAttentionChildSingle: true });
}));
const hasChainGroups = computed(() => rawGrouped.value.some((g) => g.kind === "chain"));
const grouped = computed(() => {
  if (scopeFilter.value === "group") {
    return rawGrouped.value.filter((g) => {
      if (g.kind === "single") return Boolean(g.task?.group?.name);
      if (g.kind === "schedule") return Boolean(g.template?.group?.name);
      return Boolean(g.headTask?.group?.name || g.nodes?.some((n) => n.task?.group?.name));
    });
  }
  if (scopeFilter.value === "chain") {
    return rawGrouped.value.filter((g) => g.kind === "chain");
  }
  return rawGrouped.value;
});
const selected = computed(() => {
  if (!selectedId.value) return null;
  const local = fullAllTasks.value.find((task) => task.id === selectedId.value);
  if (local) {
    const detail = fetchedSelected.value;
    if (detail?.id !== local.id) return local;
    const requirementHistory = local.requirementHistory?.length && detail.requirementHistory?.length
      ? [
          ...detail.requirementHistory.filter((v) => !local.requirementHistory.some((lv) => lv.version === v.version)),
          ...local.requirementHistory,
        ].sort((a, b) => a.version - b.version)
      : local.requirementHistory;
    // A chat receipt can arrive before the list refresh. Prefer the detail read from
    // that list snapshot until a newer list supplies the current (authorized) index.
    const deliveryVersions = local === summaryAtDetailRead ? detail.deliveryVersions : local.deliveryVersions;
    if (local.reportOmitted && detail.status === local.status)
      return { ...detail, ...local, deliveryVersions, requirementHistory, reportOmitted: false };
    return { ...local, deliveryVersions, requirementHistory, stepOutputs: local.stepOutputs || detail.stepOutputs, artifactReviews: local.artifactReviews || detail.artifactReviews };
  }
  return fetchedSelected.value?.id === selectedId.value ? fetchedSelected.value : null;
});
const selectedActiveScheduleRun = computed(() => {
  if (!selected.value || !isScheduleTemplate(selected.value)) return null;
  return fullAllTasks.value.find((t) => isScheduleRun(t) && t.scheduleTemplateId === selected.value.id && !isEnded(t.status)) || null;
});
const selectedChainTasks = computed(() => selected.value?.chainId ? chainTasks(fullAllTasks.value, selected.value.chainId) : []);
const activeArtifactTarget = computed(() => {
  const focus = props.artifactFocus;
  if (!focus || !selectedId.value) return null;
  if (focus.taskId && focus.taskId !== selectedId.value) return null;
  return focus;
});
const emptyText = computed(() =>
  filter.value === "active" ? "当前没有进行中的任务。"
    : filter.value === "attention" ? "当前没有需要你处理的任务。"
    : filter.value === "waiting" ? "当前没有等待中的任务。"
    : filter.value === "ended" ? "还没有已结束的任务。"
    : "手头很清爽。交代一个目标，进度会更新在这里。",
);
const isExpanded = (group) => toggledChains.value.has(group.chainId) ? toggledChains.value.get(group.chainId) : (group.hasActive || group.hasAttention);
function toggleChain(chainId, current) {
  const next = new Map(toggledChains.value);
  next.set(chainId, !current);
  toggledChains.value = next;
}
const conversations = computed(() => props.continuous ? conversationGroups(grouped.value) : new Set());
const asConversation = group => conversations.value.has(group.chainId);
const selectedContinuous = computed(() => props.continuous && selected.value?.continuousDelivery === true &&
  !selected.value.group && !selected.value.schedule && !selected.value.scheduleTemplateId);
const edgeText = (node) => {
  const label = chainEdgeLabel(node.edgeKind);
  if (!label) return "";
  return node.retryOfSeq ? `${label} #${node.retryOfSeq}` : label;
};
const note = (task) => isPendingDeliveryReview(task) ? "历史复核已停用，原稿保留；可查看详情。" : task.status === "waiting" || task.status === "review_paused" ? task.waiting : task.status === "approval" ? task.approval : task.summary || task.progress?.at(-1)?.text || task.queueReason || task.checkpoint || "";
function taskMeta(task) {
  const local = task?.execution?.localAgent ? (task.execution.clientName || "本机") : "";
  if (task?.group?.name) return local ? `群聊「${task.group.name}」· ${local}` : `群聊「${task.group.name}」`;
  return local;
}
function taskSignals(task) {
  if (!task) return [];
  const tags = [];
  if (task.status === "done" && deliveryReviewLabel(task.deliveryReviewStatus)) tags.push({ icon:"alert", text:deliveryReviewLabel(task.deliveryReviewStatus) });
  if (task.preview?.url) tags.push({ icon: "globe", text: "预览" });
  const files = task.deliverableFiles?.length || 0;
  if (files > 0) tags.push({ icon: "file", text: `${files} 文件` });
  else if (!task.preview?.url && (task.stepOutputs?.length || 0) > 0) tags.push({ icon: "layers", text: `${task.stepOutputs.length} 产物` });
  if (isScheduleRun(task)) tags.push({ icon: "repeat", text: `定时 #${task.runSeq || "?"}` });
  return tags;
}
function taskTime(task) {
  return shortTime(task?.finishedAt || task?.updatedAt || task?.scheduleFiredAt || task?.createdAt);
}
const details = liveRead(fetchSelectedTask);
function refreshSelectedTask(taskId) {
  return details(JSON.stringify([props.employeeId, taskId]), taskId);
}
async function fetchSelectedTask(signal, taskId) {
  if (!taskId || !props.api || !props.employeeId) return;
  const seq = ++fetchSelectedSeq;
  const summary = fullAllTasks.value.find(row => row.id === taskId);
  loadingSelected.value = true;
  try {
    const task = await props.api(`/employees/${encodeURIComponent(props.employeeId)}/tasks/${encodeURIComponent(taskId)}`, "GET", undefined, { signal, priority: "high" });
    if (signal.aborted || seq !== fetchSelectedSeq || selectedId.value !== taskId) return;
    summaryAtDetailRead = summary;
    fetchedSelected.value = task || null;
    if (!task) selectedId.value = "";
  } catch (e) {
    if (signal.aborted || seq !== fetchSelectedSeq || selectedId.value !== taskId) return;
    if (fullAllTasks.value.some(task => task.id === taskId)) return;
    if (e?.status === 403 || e?.status === 404 || !fetchedSelected.value) {
      fetchedSelected.value = null;
      selectedId.value = "";
    }
  } finally {
    if (seq === fetchSelectedSeq) loadingSelected.value = false;
  }
}
function selectTask(taskId, view = "detail") {
  initialTaskView.value = view;
  selectedId.value = taskId || "";
  if (!taskId) {
    details.cancel();
    if (typeof fetchSelectedSeq === "number") fetchSelectedSeq++;
    if (typeof fetchedSelected !== "undefined") fetchedSelected.value = null;
    if (typeof loadingSelected !== "undefined") loadingSelected.value = false;
    return;
  }
  if (typeof fullAllTasks !== "undefined" && !fullAllTasks.value.some((t) => t.id === taskId) && props.api && props.employeeId) {
    void refreshSelectedTask(taskId);
  }
}
async function handleDetailAction(action, answer) {
  const target = selected.value;
  if (!target || !props.act) return false;
  const taskId = target.id;
  if (action !== "remove" && !fetchedSelected.value) {
    fetchedSelected.value = action === "stop" ? { ...target, status: "stopped" } : target;
  }
  const ok = await props.act(target, action, answer);
  if (action === "remove") {
    if (ok !== false && selectedId.value === taskId) exitDetail();
    return ok;
  }
  if (selectedId.value === taskId) {
    if (fullAllTasks.value.some((t) => t.id === taskId && t.stepOutputs)) {
      if (fetchedSelected.value?.id === taskId) fetchedSelected.value = null;
    } else {
      await refreshSelectedTask(taskId);
    }
  }
  return ok;
}
function exitDetail() {
  selectTask("");
}
function handleHeaderClose() {
  if (selected.value) {
    exitDetail();
    return;
  }
  emit("close");
}
function showAllTasks() {
  emit("all", filter.value === "ended" ? "history" : filter.value === "all" ? "" : filter.value);
}
function onDetailScheduleChanged(payload) {
  if (payload?.action === "delete" && selectedId.value === payload.taskId) exitDetail();
  emit("schedule-changed", payload);
}
function onCredentialSubmitted(res) {
  if (selectedId.value && !fullAllTasks.value.some((t) => t.id === selectedId.value)) {
    void refreshSelectedTask(selectedId.value);
  }
  emit("credential-submitted", res);
}
async function run(task, action, replyText) {
  if (busy.value) return;
  busy.value = task.id;
  try {
    const payload = replyText !== undefined ? replyText : answers.value[task.id];
    if (await props.act(task, action, payload) === true && replyText === undefined) answers.value[task.id] = "";
  }
  finally { busy.value = ""; }
}
function hasPartialDeliveryDecision(task) {
  return partialTaskAssist(task);
}
function canManualReviewDraft(task) {
  return Boolean(
    !props.readonly &&
    task?.status === "waiting" &&
    !hasPartialDeliveryDecision(task) &&
    task.unverifiedDraftVersion &&
    task.canDecideFinalOffer !== false &&
    task.canControl !== false,
  );
}
function openBrowser(task) {
  const browser = task?.waitingAssist?.browser;
  if (!browser) return;
  if (props.api && props.employeeId && props.canOpenBrowser) {
    selectTask(task.id, "browser");
    return;
  }
  emit("open-browser", {
    taskId: task.id,
    taskTitle: taskDisplayTitle(task),
    tabTag: browser.tabTag || "",
    url: browser.url || "",
    title: browser.title || "",
    kind: task.waitingAssist?.kind || "browser_action",
  });
}
/** Panel cards stay scannable; full brief lives in the task/session detail. */
function brief(text, max = 72) {
  const value = String(text || "").replace(/\s+/g, " ").trim();
  return value.length > max ? value.slice(0, max - 1) + "…" : value;
}
async function searchRemote(q, status, _memberId, includeSilent, signal) {
  if (!props.api || !props.employeeId) return null;
  const params = new URLSearchParams({ q, status: status || "all" });
  if (includeSilent) params.set("includeSilent", "1");
  return await props.api(`/employees/${encodeURIComponent(props.employeeId)}/tasks/search?${params.toString()}`, "GET", undefined, { signal });
}
function selectFromSearch(hit) {
  if (!hit?.taskId) return;
  const same = selectedId.value === hit.taskId;
  selectTask(hit.taskId);
  if (same) emit("select", hit.taskId);
}
function onAnswerKeydown(event, task) {
  if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key === "Enter" && !event.isComposing && event.keyCode !== 229) {
    if (!busy.value && answers.value[task.id]?.trim()) {
      event.preventDefault();
      void run(task, "answer");
    }
  }
}
function hasBlockingOverlayOrInput(event) {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return true;
  const target = typeof Element !== "undefined" && event.target instanceof Element ? event.target : (typeof document !== "undefined" ? document.activeElement : null);
  if (
    typeof Element !== "undefined" &&
    target instanceof Element &&
    target.closest(
      'input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="dialog"], [role="menu"], [role="listbox"], .browser-stage, .live-stage',
    )
  ) {
    return true;
  }
  const tag = event.target?.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || event.target?.isContentEditable) return true;
  if (typeof document !== "undefined" && document.querySelector('[role="dialog"][aria-modal="true"], dialog[open], .vega-lightbox')) return true;
  const root = panelEl.value;
  if (root?.querySelector?.('[role="menu"], .task-detail.browser-mode, .rename-chain-card')) return true;
  return false;
}
function onGlobalKeydown(event) {
  if (props.active === false || event.defaultPrevented) return;
  if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "k") {
    event.preventDefault();
    searchOpen.value = !searchOpen.value;
    return;
  }
  if (event.key === "Escape" && !searchOpen.value) {
    if (hasBlockingOverlayOrInput(event)) return;
    if (selected.value) {
      event.preventDefault();
      exitDetail();
    } else if (props.overlay) {
      event.preventDefault();
      emit("close");
    }
  }
}
watch(selected, (task) => { if (selectedId.value && !task && !loadingSelected.value) exitDetail(); });
// Chat lists omit full reports and step bodies. Hydrate just the selected task, keeping live status from the list.
watch(() => {
  const row = fullAllTasks.value.find(t => t.id === selectedId.value);
  const latestVersion = row?.deliveryVersions?.at(-1);
  const latestReqVersion = row?.requirementHistory?.at(-1)?.version || 0;
  const needsDetail = row && (!row.stepOutputs || (latestReqVersion > 1 && (row.requirementHistory?.length || 0) < latestReqVersion));
  return needsDetail ? [row.id, row.progress?.at(-1)?.at, row.progress?.length, row.status,
    row.artifactVersion, latestVersion?.id, latestVersion?.status, latestReqVersion].join(":") : "";
}, key => { if (key) void refreshSelectedTask(selectedId.value); }, { immediate: true });
watch(selectedId, (id) => {
  if (id !== (props.focus || "")) emit("select", id);
});
watch(() => props.focus, (next) => {
  const id = typeof next === "string" ? next : "";
  if (id === selectedId.value) return;
  selectTask(id, props.artifactFocus?.taskId === id ? "artifacts" : "detail");
}, { immediate: true });
watch(() => props.artifactFocus, (next) => {
  if (!next?.taskId) return;
  if (selectedId.value !== next.taskId) selectTask(next.taskId, "artifacts");
  else initialTaskView.value = "artifacts";
  if (!hasChatArtifactTarget(selected.value, next) && props.api && props.employeeId) {
    void refreshSelectedTask(next.taskId);
  }
}, { immediate: true });
watch(() => props.employeeId, () => { exitDetail(); filter.value = "all"; scopeFilter.value = "all"; toggledChains.value = new Map(); searchOpen.value = false; });
onMounted(() => { window.addEventListener("keydown", onGlobalKeydown); });
onBeforeUnmount(() => { details.cancel(); window.removeEventListener("keydown", onGlobalKeydown); });
</script>
<template>
  <aside ref="panelEl" class="work-panel" :class="{ overlay }" aria-label="工作面板">
    <header class="panel-head">
      <button v-if="selected" type="button" class="icon sm" aria-label="返回任务列表" title="返回任务列表" @click="exitDetail"><Icon name="back" :size="16" /></button>
      <h3>工作面板</h3>
      <button type="button" class="panel-search-btn" title="搜索任务与内容 (Ctrl+K)" aria-label="搜索任务" @click="searchOpen = true">
        <Icon name="search" :size="13" />
        <span>搜索</span>
        <kbd class="shortcut-kbd">Ctrl K</kbd>
      </button>
      <button v-if="selected" type="button" class="link" @click="emit('open', selected.id)">打开任务页</button>
      <button v-else type="button" class="link" @click="showAllTasks">全部任务</button>
      <button type="button" class="icon sm" :aria-label="selected ? '关闭任务详情' : '收起工作面板'" :title="selected ? '关闭任务详情，返回任务列表' : '收起工作面板'" @click="handleHeaderClose"><Icon name="close" :size="16" /></button>
    </header>
    <div v-if="selected" class="panel-scroll detail">
      <TaskDetail
        :key="selected.id"
        :task="selected"
        :active-schedule-run="selectedActiveScheduleRun"
        :chain-tasks="selectedChainTasks" :stage-history="selectedContinuous" :continuous="selectedContinuous && (!selected.chainId || asConversation(selected))"
        :employee-id="employeeId"
        :api="api"
        :csrf="csrf"
        :initial-view="initialTaskView"
        :artifact-target="activeArtifactTarget"
        :loading-artifacts="loadingSelected"
        :readonly="readonly"
        :can-manage-schedule="canManageSchedule"
        :act="handleDetailAction"
        :clients="clients"
        :handoff="handoff ? (clientId) => handoff(selected, clientId) : undefined"
        :save-memory="saveMemory"
        :can-open-browser="canOpenBrowser"
        :can-submit-credential="canSubmitCredential"
        @inspect="emit('inspect', $event)"
        @select-task="selectTask"
        @quote-task="emit('quote-task', $event)"
        @open-browser="emit('open-browser', $event)"
        @open-settings="emit('open-settings', $event)"
        @edit-schedule="emit('edit-schedule', $event)"
        @schedule-changed="onDetailScheduleChanged"
        @credential-submitted="onCredentialSubmitted"
      />
    </div>
    <div v-else class="panel-scroll">
      <div v-if="fullAllTasks.length" class="work-toolbar">
        <div class="work-filters" role="tablist" aria-label="任务筛选">
          <button type="button" role="tab" :aria-selected="filter === 'all'" @click="filter = 'all'">全部<TabCount :value="fullAllTasks.length" /></button>
          <button type="button" role="tab" :class="{ 'is-zero': !running.length }" :aria-selected="filter === 'active'" @click="filter = 'active'">进行中<TabCount :value="running.length" /></button>
          <button type="button" role="tab" :class="{ 'is-zero': !attention.length, 'has-warn': attention.length > 0 }" :aria-selected="filter === 'attention'" @click="filter = 'attention'">待我处理<TabCount :value="attention.length" /></button>
          <button type="button" role="tab" :class="{ 'is-zero': !waiting.length }" :aria-selected="filter === 'waiting'" @click="filter = 'waiting'">等待中<TabCount :value="waiting.length" /></button>
          <button type="button" role="tab" :class="{ 'is-zero': !history.length }" :aria-selected="filter === 'ended'" @click="filter = 'ended'">已结束<TabCount :value="history.length" /></button>
        </div>
        <div v-if="hasChainGroups || hasGroupTasks" class="work-scope-chips" aria-label="类型筛选">
          <button v-if="hasChainGroups" type="button" class="scope-chip" :class="{ active: scopeFilter === 'chain' }" @click="scopeFilter = scopeFilter === 'chain' ? 'all' : 'chain'">仅任务链</button>
          <button v-if="hasGroupTasks" type="button" class="scope-chip" :class="{ active: scopeFilter === 'group' }" @click="scopeFilter = scopeFilter === 'group' ? 'all' : 'group'">仅群聊</button>
        </div>
      </div>
      <p v-if="!grouped.length" class="panel-empty"><Icon v-if="filter === 'all'" name="check" :size="16" />{{ emptyText }}</p>
      <div v-else class="task-grid">
        <template v-for="(group, index) in grouped" :key="JSON.stringify([group.tag, group.kind, group.kind === 'single' ? group.task.id : group.kind === 'schedule' ? group.templateId : group.chainId])">
          <div v-if="group.tag !== undefined && (!index || group.tag !== grouped[index - 1].tag)" class="tag-heading">
            <strong>{{ group.tag ? '# ' + group.tag : '未标记' }}</strong><span>{{ group.tagCount }}</span>
          </div>
          <article v-if="group.kind === 'single' && needsAttention(group.task)" class="attention-card" :data-task-id="group.task.id" :aria-busy="busy === group.task.id">
            <span class="task-row-head">
              <span class="task-state warn"><i class="state-dot" aria-hidden="true"></i>{{ taskLabel(group.task) }}<template v-if="isScheduleRun(group.task)"> · 定时 #{{ group.task.runSeq || '?' }}</template></span>
              <time>{{ shortTime(group.task.scheduleFiredAt || group.task.createdAt) }}</time>
            </span>
            <button type="button" class="task-title" :title="group.task.text" @click="selectTask(group.task.id)">{{ brief(taskDisplayTitle(group.task)) }}</button>
            <p v-if="!inlineTaskAssist(group.task)" class="attention-text" :title="group.task.status === 'approval' ? group.task.approval : group.task.waiting"><strong>{{ group.task.status === 'approval' ? '需要确认' : '需要补充' }}：</strong>{{ brief(group.task.status === 'approval' ? group.task.approval : group.task.waiting, 96) }}</p>
            <button v-if="!canManualReviewDraft(group.task)" type="button" class="link detail" @click="selectTask(group.task.id)">{{ hasPartialDeliveryDecision(group.task) ? '查看详情并决定部分交付' : '查看详情' }}</button>
            <TaskAssistCard v-if="awaitingCard(group.task)" :task="group.task" compact bind-question :archive-base="filesArchiveBase(employeeId, group.task.id)"
              :readonly="readonly || group.task.canApprove === false || group.task.canControl === false" :busy="!!busy"
              :api="api" :employee-id="employeeId" :can-open-browser="canOpenBrowser" :can-submit-credential="canSubmitCredential"
              @submit="answerCard(group.task, $event)" @open-browser="openBrowser(group.task)"
              @open-settings="emit('open-settings', $event)" @credential-submitted="emit('credential-submitted', $event)" />
            <p v-else-if="inlineTaskAssist(group.task)" class="hint" role="status">已回复，等待任务状态更新。</p>
            <div v-if="!inlineTaskAssist(group.task) && group.task.status === 'waiting' && group.task.waitingAssist?.images?.length" class="assist-thumb-row">
              <button type="button" class="assist-thumb-btn" title="查看详情大图" @click="selectTask(group.task.id)">
                <img :src="group.task.waitingAssist.images[0].url" :alt="group.task.waitingAssist.images[0].caption || '协助截图'" loading="lazy" decoding="async" />
              </button>
              <span v-if="group.task.waitingAssist.kind === 'qr_login'" class="assist-thumb-note">因时效原因，如扫码失效可前往标签页操作</span>
            </div>
            <div v-if="!inlineTaskAssist(group.task) && group.task.status === 'waiting' && (group.task.waitingAssist?.browser || (group.task.waitingAssist?.settingsRoute && !readonly))" class="assist-panel-links">
              <button v-if="group.task.waitingAssist?.browser && !group.task.execution?.localBrowser && canOpenBrowser" type="button" class="sm" :disabled="!!busy" @click="openBrowser(group.task)"><Icon name="external" :size="13" />前往标签页</button>
              <button v-if="group.task.waitingAssist?.settingsRoute && !readonly" type="button" class="sm" :disabled="!!busy" @click="emit('open-settings', group.task.waitingAssist.settingsRoute)"><Icon name="settings" :size="13" />{{ group.task.waitingAssist.settingsLabel || defaultSettingsLabel(group.task.waitingAssist.settingsRoute) }}</button>
            </div>
            <div v-if="!readonly && group.task.status === 'waiting' && ((!inlineTaskAssist(group.task) && !partialTaskAssist(group.task) && defaultQuickActions(group.task.waitingAssist).length) || canManualReviewDraft(group.task))" class="assist-panel-choices">
              <button v-for="(actItem, idx) in inlineTaskAssist(group.task) ? [] : defaultQuickActions(group.task.waitingAssist).slice(0, 2)" :key="'act-' + idx" type="button" class="sm" :class="actItem.tone === 'primary' ? 'primary' : ''" :disabled="!!busy" @click="run(group.task, 'answer', actItem.reply || actItem.label)">{{ actItem.label }}</button>
              <button v-if="canManualReviewDraft(group.task)" type="button" class="sm" :disabled="!!busy" @click="selectTask(group.task.id)">查看原稿并重新校验</button>
            </div>
            <div v-if="!readonly && group.task.status === 'approval' && !group.task.partialDelivery" class="actions"><button type="button" class="primary sm" :disabled="!!busy" @click="run(group.task, 'approve')"><Icon name="check" :size="14" />批准执行</button><button type="button" class="sm" :disabled="!!busy" @click="run(group.task, 'reject')">驳回</button></div>
            <div v-else-if="group.task.status === 'waiting' && group.task.waitingAssist?.kind === 'credential'" class="assist-panel-links">
              <template v-if="canSubmitCredential && !readonly">
                <button type="button" class="primary sm" :disabled="!!busy" @click="selectTask(group.task.id)"><Icon name="lock" :size="13" />加密录入凭据并继续</button>
                <button type="button" class="sm" :disabled="!!busy" @click="run(group.task, 'answer', '暂不提供此凭据，请跳过该登录或改用其他无需该凭据的方式继续处理。')">跳过</button>
              </template>
              <span v-else class="hint">需由归属用户录入凭据</span>
            </div>
            <form v-else-if="!readonly && !inlineTaskAssist(group.task) && !partialTaskAssist(group.task) && group.task.status === 'waiting'" class="answer" @submit.prevent="run(group.task, 'answer')"><textarea v-model="answers[group.task.id]" rows="2" maxlength="8000" required :aria-label="'回复：' + group.task.text" placeholder="补充信息后，热心市民会继续处理原任务（Ctrl+Enter 提交）" @keydown="onAnswerKeydown($event, group.task)"></textarea><button class="primary sm" :disabled="!!busy || !answers[group.task.id]?.trim()">回复并继续</button></form>
          </article>
          <button v-else-if="group.kind === 'single'" type="button" class="task-row" :class="[taskTone(group.task), { ended: isEnded(group.task.status) }]" :data-task-id="group.task.id" :title="group.task.text" @click="selectTask(group.task.id)">
            <span class="task-row-head">
              <span class="task-state"><i class="state-dot" aria-hidden="true"></i>{{ taskLabel(group.task) }}</span>
              <time>{{ taskTime(group.task) }}</time>
            </span>
            <strong>{{ taskDisplayTitle(group.task) }}</strong>
            <span v-if="note(group.task)" class="task-row-note">{{ note(group.task) }}</span>
            <span v-if="taskMeta(group.task) || taskSignals(group.task).length || (!isEnded(group.task.status) && planProgress(group.task.plan))" class="task-row-foot">
              <span v-if="taskMeta(group.task)" class="task-row-meta">{{ taskMeta(group.task) }}</span>
              <span v-if="taskSignals(group.task).length" class="task-signals">
                <span v-for="(sig, si) in taskSignals(group.task)" :key="si" class="signal-chip"><Icon :name="sig.icon" :size="11" />{{ sig.text }}</span>
              </span>
              <span v-if="!isEnded(group.task.status) && planProgress(group.task.plan)" class="task-step-count">{{ planProgress(group.task.plan).done }}/{{ planProgress(group.task.plan).total }}</span>
            </span>
            <span v-if="!isEnded(group.task.status) && planProgress(group.task.plan)" class="mini-progress" :title="`计划 ${planProgress(group.task.plan).done}/${planProgress(group.task.plan).total}`"><span :style="{ width: planProgress(group.task.plan).percent + '%' }"></span></span>
          </button>
          <div v-else-if="group.kind === 'schedule'" class="panel-schedule-card" :class="[scheduleTemplateStatusTone(group.template, group.activeRun), { paused: group.template.status === 'stopped' }]" :data-task-id="group.template.id">
            <button type="button" class="panel-schedule-head" :title="group.template.text" @click="selectTask(group.template.id)">
              <span class="task-row-head">
                <span class="task-state"><i :class="['state-dot', scheduleTemplateStatusTone(group.template, group.activeRun)]" aria-hidden="true"></i>{{ scheduleTemplateStatusLabel(group.template, group.activeRun) }}</span>
                <span class="panel-repeat-tag"><Icon name="repeat" :size="10" />{{ formatRepeatLabel(group.template.schedule?.repeat) }}</span>
              </span>
              <strong>{{ taskDisplayTitle(group.template) }}</strong>
              <span class="task-row-foot">
                <span class="task-row-meta">{{ group.template.status === 'deferred' && group.template.schedule?.dueAt ? `下次 ${shortTime(group.template.schedule.dueAt)}` : formatScheduleStatsSummary(group.stats) }}</span>
                <span v-if="group.stats?.totalRuns" class="task-step-count">{{ group.stats.totalRuns }} 次</span>
              </span>
            </button>
            <button v-if="group.activeRun" type="button" class="panel-schedule-active" :data-task-id="group.activeRun.id" @click="selectTask(group.activeRun.id)">
              <span :class="['state-dot', taskTone(group.activeRun)]" aria-hidden="true"></span>
              <span>#{{ group.activeRun.runSeq || '?' }} {{ taskLabel(group.activeRun) }}</span>
              <span class="truncate">{{ isPendingDeliveryReview(group.activeRun) ? '历史稿未验收' : group.activeRun.progress?.at(-1)?.text || '查看本次运行' }}</span>
              <Icon name="right" :size="12" />
            </button>
          </div>
          <div v-else class="group-chain-card" :class="[taskTone(group.headTask), { attention: group.hasAttention, expanded: isExpanded(group), ended: isEnded(group.headTask.status) && !group.hasActive && !group.hasAttention }]">
            <button type="button" class="group-chain-head" :aria-expanded="isExpanded(group)" :title="group.headTask.text" @click="toggleChain(group.chainId, isExpanded(group))">
              <span class="task-row-head">
                <span class="task-state"><i :class="['state-dot', taskTone(group.headTask)]" aria-hidden="true"></i>{{ taskLabel(group.headTask) }}</span>
                <time>{{ taskTime(group.headTask) }}</time>
              </span>
              <strong class="chain-card-title">{{ taskDisplayTitle(group.headTask) }}</strong>
              <span v-if="!isExpanded(group) && note(group.headTask)" class="task-row-note">{{ note(group.headTask) }}</span>
              <span class="task-row-foot">
                <span v-if="taskMeta(group.headTask)" class="task-row-meta">{{ taskMeta(group.headTask) }}</span>
                <span class="chain-head-meta">
                  <span class="chain-pill-tag"><template v-if="asConversation(group)">对话 · {{ group.count }} 条</template><template v-else>任务链 · {{ group.count }} 节点<template v-if="group.branched"> · {{ group.branchCount }} 分支</template></template></span>
                  <Icon :name="isExpanded(group) ? 'down' : 'right'" :size="13" />
                </span>
              </span>
            </button>
            <div v-if="isExpanded(group)" class="group-chain-nodes">
              <div v-for="node in group.nodes" :key="node.id" class="chain-node-row" :class="{ cancelled: node.task?.status === 'cancelled', missing: node.missing }">
                <span v-if="!asConversation(group) && node.depth > 0" class="chain-indent" aria-hidden="true">
                  <span v-for="(open, gi) in node.guides" :key="gi" class="guide" :class="{ open }"></span>
                  <span class="branch-join" :class="{ last: node.isLast }"></span>
                </span>
                <button v-if="!node.missing" type="button" class="chain-node-item" :data-task-id="node.id" :title="node.task.text" @click="selectTask(node.id)">
                  <span :class="['state-dot', taskTone(node.task)]" aria-hidden="true"></span>
                  <span v-if="!asConversation(group) && node.task.chainSeq" class="chain-seq">#{{ node.task.chainSeq }}</span>
                  <span v-if="!asConversation(group) && edgeText(node)" class="chain-edge" :class="node.edgeKind">{{ edgeText(node) }}</span>
                  <span class="chain-node-title">{{ taskDisplayTitle(node.task) }}</span>
                  <span class="chain-node-status">{{ taskLabel(node.task) }}</span>
                </button>
                <span v-else class="chain-missing-node">已删除的前置任务</span>
              </div>
            </div>
          </div>
        </template>
      </div>
      <div v-if="(filter === 'all' || filter === 'ended') && endedHidden" class="panel-more-bar"><span>更早结束的 {{ endedHidden }} 个任务未显示</span><button type="button" class="link" @click="emit('all', 'history')">查看全部</button></div>
    </div>
    <TaskSearchModal
      :open="searchOpen"
      :entries="searchEntries"
      :search-remote="api && employeeId ? searchRemote : undefined"
      :initial-filter="filter"
      @close="searchOpen = false"
      @select="selectFromSearch"
    />
  </aside>
</template>
<style scoped>
.work-panel { display: flex; flex-direction: column; flex: none; min-height: 0; width: clamp(324px, 48%, 880px); max-width: 100%; border-left: 1px solid var(--border); background: var(--panel-veil, var(--bg)); }
.work-panel.overlay { position: absolute; top: 0; right: 0; bottom: 0; z-index: 20; width: min(468px, 100%); box-shadow: var(--sh-lg); animation: rise-in .15s ease; }
.panel-head { display: flex; align-items: center; gap: 8px; flex: none; height: 44px; padding: 0 8px 0 16px; border-bottom: 1px solid var(--border); }
.panel-head h3 { flex: 1; font-size: 13px; }
.panel-head .link { font-size: 12px; }
.panel-search-btn { display: inline-flex; align-items: center; gap: 5px; min-height: 28px; padding: 0 8px; border: 1px solid var(--border); border-radius: 8px; background: var(--surface); color: var(--text-2); font-size: 12px; font-weight: 500; }
.panel-search-btn:hover:not(:disabled) { border-color: var(--border-strong); background: var(--surface-2); color: var(--text); }
.shortcut-kbd { padding: 1px 4px; border: 1px solid var(--border); border-radius: 4px; background: var(--bg); color: var(--muted); font-size: 10px; line-height: 1.2; }
.panel-scroll { flex: 1; min-height: 0; overflow-y: auto; padding: 8px 12px 16px; scrollbar-width: thin; }
.panel-scroll.detail { display: flex; flex-direction: column; padding: 0; }
.work-toolbar { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 6px; margin: 0 0 10px; }
.work-filters { display: inline-flex; align-items: center; gap: 2px; max-width: 100%; padding: 3px; border-radius: var(--r-md); background: var(--surface-2); overflow-x: auto; scrollbar-width: none; }
.work-filters button { flex: 0 0 auto; justify-content: center; gap: 4px; min-height: 26px; padding: 0 9px; border: 0; border-radius: calc(var(--r-md) - 2px); background: transparent; color: var(--text-2); font-size: 12px; font-weight: 500; white-space: nowrap; transition: background .12s, color .12s, opacity .12s; }
.work-filters button.is-zero:not([aria-selected="true"]) { opacity: .52; }
.work-filters button.is-zero:not([aria-selected="true"]):hover { opacity: .88; }
.work-filters button.has-warn:not([aria-selected="true"]) { color: var(--warn); }
.work-filters button > span { font-size: 11px; opacity: .75; font-variant-numeric: tabular-nums; }
.work-filters button[aria-selected="true"] { background: var(--surface); color: var(--text); box-shadow: var(--sh-sm); }
.work-scope-chips { display: inline-flex; align-items: center; gap: 4px; margin-left: auto; }
.scope-chip { min-height: 24px; padding: 0 8px; border: 1px solid var(--border); border-radius: 999px; background: var(--surface); color: var(--muted); font-size: 11px; font-weight: 500; white-space: nowrap; transition: border-color .12s, color .12s, background .12s; }
.scope-chip:hover:not(:disabled) { border-color: var(--border-strong); color: var(--text); }
.scope-chip.active { border-color: color-mix(in srgb, var(--accent) 45%, var(--border)); background: var(--accent-soft); color: var(--accent-text); }
.task-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(232px, 100%), 1fr)); grid-auto-flow: dense; gap: 10px; align-items: stretch; }
.attention-card { grid-column: 1 / -1; display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; padding: 10px 11px; border: 1px solid var(--warn-border, var(--border)); border-left: 3px solid var(--warn); border-radius: var(--r-lg, 10px); background: color-mix(in srgb, var(--warn) 4%, var(--surface)); }
.attention-card time { color: var(--muted); font-size: 11px; font-variant-numeric: tabular-nums; }
.task-title { display: -webkit-box; height: auto; min-height: 0; padding: 0; overflow: hidden; border: 0; background: transparent; color: var(--text); font-weight: 600; line-height: 1.45; text-align: left; white-space: normal; overflow-wrap: anywhere; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
.task-title:hover:not(:disabled) { background: transparent; color: var(--accent-text); }
.attention-text { display: -webkit-box; overflow: hidden; color: var(--text-2); font-size: 12px; line-height: 1.55; white-space: normal; overflow-wrap: anywhere; -webkit-line-clamp: 3; -webkit-box-orient: vertical; }
.attention-text strong { color: var(--warn); font-weight: 600; }
.attention-card .detail { justify-self: start; margin: 0; padding: 0; font-size: 12px; }
.assist-thumb-row { display: flex; align-items: center; gap: 8px; }
.assist-thumb-btn { flex: none; height: auto; padding: 3px; border: 1px solid var(--border); border-radius: var(--r-sm); background: #fff; }
.assist-thumb-btn img { display: block; width: 64px; height: 64px; object-fit: contain; }
.assist-thumb-note { color: var(--muted); font-size: 11px; line-height: 1.45; }
.assist-panel-links, .assist-panel-choices { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.assist-panel-choices button { max-width: 100%; white-space: normal; overflow-wrap: anywhere; text-align: left; height: auto; padding-block: 4px; }
.answer { display: grid; gap: 6px; }
.answer textarea { width: 100%; font-size: 12px; }
.answer button { justify-self: end; }
.task-row { display: flex; flex-direction: column; align-items: stretch; justify-content: flex-start; gap: 6px; width: 100%; height: 100%; min-width: 0; padding: 11px 12px; border: 1px solid var(--border); border-radius: var(--r-lg, 10px); background: var(--surface); font-weight: 400; text-align: left; white-space: normal; overflow-wrap: anywhere; transition: border-color .14s, box-shadow .14s, transform .14s; }
.task-row:hover:not(:disabled) { border-color: var(--accent); background: var(--card-surface-hover, var(--surface)); box-shadow: var(--sh-sm); }
.task-row.info { border-left: 3px solid var(--accent); }
.task-row.danger { border-left: 3px solid var(--danger); }
.task-row.ended { background: color-mix(in srgb, var(--surface) 76%, var(--bg)); }
.task-row.ended:hover:not(:disabled) { background: var(--surface); }
.task-row-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
.task-state { display: inline-flex; align-items: center; gap: 5px; font-size: 11px; font-weight: 600; color: var(--text-2); }
.state-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--muted); flex: none; }
.state-dot.info { background: var(--accent); }
.state-dot.warn { background: var(--warn); }
.state-dot.ok { background: var(--ok); opacity: .75; }
.state-dot.danger { background: var(--danger); }
.task-state.warn { color: var(--warn); }
.task-state.warn .state-dot { background: var(--warn); }
.task-row.info .task-state { color: var(--accent-text); }
.task-row.info .state-dot { background: var(--accent); }
.task-row.warn .task-state { color: var(--warn); }
.task-row.warn .state-dot { background: var(--warn); }
.task-row.ok .task-state { color: var(--muted); font-weight: 500; }
.task-row.ok .state-dot { background: var(--ok); opacity: .75; }
.task-row.danger .task-state { color: var(--danger); }
.task-row.danger .state-dot { background: var(--danger); }
.task-row time, .task-row-meta { color: var(--muted); font-size: 11px; font-variant-numeric: tabular-nums; }
.task-row strong { display: -webkit-box; overflow: hidden; color: var(--text); font-size: 13px; font-weight: 550; line-height: 1.42; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
.task-row.ended strong { color: var(--text); }
.task-row-note { display: -webkit-box; overflow: hidden; color: var(--muted); font-size: 11.5px; line-height: 1.48; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
.task-row.ended .task-row-note { -webkit-line-clamp: 2; opacity: .88; }
.task-row-foot { display: flex; align-items: center; justify-content: space-between; gap: 6px; margin-top: auto; padding-top: 3px; min-height: 20px; }
.task-row-meta { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.task-signals { display: inline-flex; align-items: center; gap: 4px; flex-wrap: wrap; margin-left: auto; }
.signal-chip { display: inline-flex; align-items: center; gap: 3px; padding: 0 6px; min-height: 18px; border-radius: 999px; background: var(--surface-2); color: var(--text-2); font-size: 10.5px; font-weight: 500; white-space: nowrap; }
.task-step-count { flex: none; padding: 0 5px; border-radius: 999px; background: var(--surface-2); color: var(--muted); font-size: 10.5px; font-variant-numeric: tabular-nums; }
.mini-progress { display: block; height: 2px; overflow: hidden; border-radius: 2px; background: var(--surface-3); }
.mini-progress span { display: block; height: 100%; border-radius: 2px; background: var(--accent); }
.panel-empty { display: flex; align-items: center; gap: 8px; padding: 8px 4px; color: var(--muted); font-size: 12px; line-height: 1.55; }
.panel-empty .icon-svg { color: var(--ok); }
.panel-empty .link { font-size: 12px; }
.panel-schedule-card { display: flex; flex-direction: column; border: 1px solid var(--border); border-radius: var(--r-lg, 10px); background: var(--surface); overflow: hidden; transition: border-color .14s, box-shadow .14s; }
.panel-schedule-card:hover { border-color: var(--accent); box-shadow: var(--sh-sm); }
.panel-schedule-card.info { border-left: 3px solid var(--accent); }
.panel-schedule-card.warn { border-left: 3px solid var(--warn); }
.panel-schedule-card.paused { background: color-mix(in srgb, var(--surface) 76%, var(--bg)); }
.panel-schedule-head { display: flex; flex-direction: column; align-items: stretch; justify-content: flex-start; gap: 5px; width: 100%; height: auto; padding: 10px 11px; border: 0; border-radius: 0; background: transparent; font-weight: 400; text-align: left; white-space: normal; overflow-wrap: anywhere; }
.panel-schedule-head:hover:not(:disabled) { background: transparent; }
.panel-schedule-head strong { display: -webkit-box; overflow: hidden; color: var(--text); font-size: 12.5px; font-weight: 500; line-height: 1.45; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
.panel-repeat-tag { display: inline-flex; align-items: center; gap: 3px; max-width: 64%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 0 6px; border-radius: 999px; background: var(--accent-soft); color: var(--accent-text); font-size: 10.5px; font-weight: 500; }
.panel-schedule-active { display: flex; align-items: center; gap: 5px; width: 100%; height: auto; min-height: 28px; padding: 4px 10px; border: 0; border-top: 1px solid var(--border); border-radius: 0; background: var(--surface-2); color: var(--text-2); font-size: 11px; font-weight: 500; text-align: left; }
.panel-schedule-active:hover:not(:disabled) { background: var(--surface-3); color: var(--text); }
.panel-schedule-active > .icon-svg { margin-left: auto; flex: none; color: var(--faint); }
.group-chain-card { display: flex; flex-direction: column; min-width: 0; border: 1px solid var(--border); border-radius: var(--r-lg, 10px); background: var(--surface); overflow: hidden; box-shadow: 0 2px 0 -1px var(--bg), 0 3px 0 -1px var(--border); transition: border-color .14s, box-shadow .14s; }
.group-chain-card:hover { border-color: var(--accent); box-shadow: var(--sh-sm); }
.group-chain-card.info { border-left: 3px solid var(--accent); }
.group-chain-card.danger { border-left: 3px solid var(--danger); }
.group-chain-card.ended { background: color-mix(in srgb, var(--surface) 76%, var(--bg)); }
.group-chain-card.ended:hover { background: var(--surface); }
.group-chain-card.expanded { grid-column: 1 / -1; background: var(--surface); box-shadow: var(--sh-sm); }
.group-chain-card.attention { border-color: var(--warn-border, var(--border)); border-left: 3px solid var(--warn); }
.group-chain-head { display: flex; flex-direction: column; align-items: stretch; justify-content: flex-start; gap: 6px; width: 100%; height: 100%; min-width: 0; padding: 11px 12px; border: 0; border-radius: 0; background: transparent; font-weight: 400; text-align: left; white-space: normal; overflow-wrap: anywhere; }
.group-chain-card.expanded .group-chain-head { background: var(--surface-2); padding: 10px 12px; }
.group-chain-head:hover:not(:disabled) { background: transparent; }
.group-chain-card.expanded .group-chain-head:hover:not(:disabled) { background: var(--surface-3); }
.group-chain-head time { color: var(--muted); font-size: 11px; font-variant-numeric: tabular-nums; }
.chain-card-title { display: -webkit-box; overflow: hidden; color: var(--text); font-size: 13px; font-weight: 550; line-height: 1.42; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
.chain-head-meta { display: inline-flex; align-items: center; gap: 4px; flex: none; margin-left: auto; color: var(--muted); }
.chain-pill-tag { padding: 1px 7px; border-radius: 999px; background: var(--accent-soft); color: var(--accent-text); font-size: 10.5px; font-weight: 500; white-space: nowrap; }
.panel-more-bar { display: flex; align-items: center; justify-content: center; gap: 8px; margin-top: 12px; padding: 8px 12px; border: 1px dashed var(--border); border-radius: var(--r-md); color: var(--muted); font-size: 12px; }
.panel-more-bar .link { font-size: 12px; }
.group-chain-nodes { padding: 4px 6px 6px; border-top: 1px solid var(--border); }
.chain-node-row { display: flex; align-items: stretch; min-width: 0; }
.chain-node-row.cancelled .chain-node-item { opacity: .66; }
/* Deep branch guides are decorative; reserve room for the actual task. */
.chain-indent { display: flex; flex: 0 1 auto; min-width: 0; max-width: min(26%, 140px); }
.guide { position: relative; flex: 0 1 14px; width: 14px; min-width: 0; }
.guide.open::before { content: ""; position: absolute; top: 0; bottom: 0; left: 50%; border-left: 1.5px solid var(--border-strong); }
.branch-join { position: relative; flex: none; width: 14px; }
.branch-join::before { content: ""; position: absolute; top: 0; bottom: 0; left: 6px; border-left: 1.5px solid var(--border-strong); }
.branch-join.last::before { bottom: 50%; }
.branch-join::after { content: ""; position: absolute; top: 50%; left: 6px; right: 2px; border-top: 1.5px solid var(--border-strong); }
.chain-node-item { display: flex; align-items: center; gap: 5px; flex: 1; min-width: 0; height: auto; min-height: 26px; padding: 4px 6px; border: 0; border-radius: 6px; background: transparent; color: var(--text-2); font-size: 12px; font-weight: 400; text-align: left; }
.chain-node-item:hover:not(:disabled) { background: var(--surface-2); color: var(--text); }
.chain-seq { flex: none; color: var(--muted); font-size: 11px; font-weight: 600; font-variant-numeric: tabular-nums; }
.chain-edge { flex: none; padding: 0 4px; border-radius: 4px; background: var(--surface-3); color: var(--text-2); font-size: 10px; font-weight: 500; }
.chain-edge.follow_up { background: var(--accent-soft); color: var(--accent-text); }
.chain-edge.retry { background: var(--warn-soft); color: var(--warn); }
.chain-node-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chain-node-status { flex: none; color: var(--muted); font-size: 11px; }
.chain-missing-node { padding: 4px 6px; color: var(--muted); font-size: 11px; font-style: italic; }
.panel-scroll.detail :deep(.task-detail) { flex: 1 0 auto; padding: 12px 16px 0; min-height: 0; }
.panel-scroll.detail:has(.task-detail.browser-mode) { overflow: hidden; }
.panel-scroll.detail :deep(.task-detail.browser-mode) { flex: 1 1 0; padding: 0; overflow: hidden; }
.panel-scroll.detail :deep(.detail-foot) { margin-inline: -16px; padding: 10px 16px max(10px, env(safe-area-inset-bottom, 0px)); background: var(--bg); }
.panel-scroll.detail :deep(.detail-foot:not(:has(button, .hint))) { display: none; }
@media (max-width: 960px) { .shortcut-kbd { display: none; } }
@media (max-width: 767px) {
  .work-panel.overlay { width: 100%; border-left: 0; }
}
@media (max-width: 767px), (max-width: 1023px) and (max-height: 500px) {
  .panel-head { height: 42px; padding: 0 4px 0 var(--mobile-gutter); gap: 4px; }
  .panel-head:has(.icon:first-child) { padding-left: 4px; }
  .panel-head h3 { white-space: nowrap; }
  .panel-head .icon { width: var(--mobile-control); min-height: var(--mobile-control); }
  .panel-head .link { padding: 0 6px; min-height: var(--mobile-control); font-size: 13px; }
  .panel-search-btn { min-height: var(--mobile-control); background: transparent; border: 0; padding: 0 6px; font-size: 13px; }
  .panel-scroll.detail :deep(.task-detail:not(.browser-mode)) { padding: var(--mobile-gutter) var(--mobile-gutter) 0; }
  .panel-scroll.detail :deep(.detail-foot) { margin-inline: calc(-1 * var(--mobile-gutter)); padding: 8px var(--mobile-gutter) max(8px, env(safe-area-inset-bottom, 0px)); }
  .panel-scroll:not(.detail) { padding-bottom: max(16px, env(safe-area-inset-bottom, 0px)); }
  .work-toolbar { margin-bottom: 8px; }
  .work-filters { display: flex; width: 100%; padding: 2px; border-radius: var(--mobile-radius); background: var(--surface-3); }
  .work-filters button { flex: 1 0 auto; min-height: var(--mobile-segment); gap: 3px; padding: 0; border-radius: 8px; }
  .work-filters button.is-zero:not([aria-selected="true"]) { opacity: .8; }
  :root[data-theme="ink-dark"] .work-filters { background: var(--bg-input); box-shadow: inset 0 0 0 1px var(--border); }
  :root[data-theme="ink-dark"] .work-filters button[aria-selected="true"] { background: var(--surface-2); box-shadow: inset 0 0 0 1px rgb(158 184 255 / 22%); }
  .task-grid { gap: 6px; }
  .task-row { padding: 8px 10px; gap: 3px; border-radius: var(--mobile-radius); }
  .task-row strong { font-size: 14px; }
  .attention-card { padding: 8px 10px; gap: 5px; border-radius: var(--mobile-radius); }
}
@media (max-width: 359px) {
  .work-filters { gap: 1px; }
  .work-filters button { gap: 2px; }
  .work-filters button > span { font-size: 10px; }
}
</style>

<style scoped>
/* Keep later groups from filling empty cells above their headings. */
.task-grid:has(> .tag-heading) { grid-auto-flow: row; }
.task-grid > .tag-heading { grid-column: 1 / -1; display: flex; gap: 8px; align-items: baseline; font-size: 12px; margin: 10px 0 6px; padding: 4px 8px; overflow-wrap: anywhere; color: var(--accent); }
.tag-heading span { color: var(--muted); }
.tag-heading::after { content: ""; flex: 1; height: 1px; background: var(--border); }
.tag-filter { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
.tag-filter select { flex: 1; min-width: 88px; width: 0; font-size: 12px; }
@media (max-width: 767px), (max-width: 1023px) and (max-height: 500px) {
  .task-grid > .tag-heading { padding: 3px 4px; margin: 4px 0 0; align-items: center; }
  .task-grid > .tag-heading:first-child { margin-top: 0; }
  .tag-heading strong { min-width: 0; }
  .tag-heading span { flex: none; }
}
</style>
