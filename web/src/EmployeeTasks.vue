<script setup vapor>
import TaskTagEditor from "./TaskTagEditor.vue";
import { tagGroups, sortedTaskTags } from "./task-tags.js";
import { conversationGroups } from "./conversation.js";
import { computed, onBeforeUnmount, onMounted, ref, watch, nextTick, useId } from "vue";
import Icon from "./Icon.vue";
import TabCount from "./TabCount.vue";
import TaskDetail from "./TaskDetail.vue";
import TaskSearchModal from "./TaskSearchModal.vue";
import { formatRepeatLabel } from "../../shared/schedule-calendar";
import {
  formatScheduleStatsSummary,
  isEnded,
  isPartialDelivery,
  isRunningTask,
  isScheduleRun,
  isScheduleTemplate,
  needsAttention,
  planProgress,
  scheduleRunStatusLabel,
  scheduleRunStatusTone,
  scheduleTemplateStatusLabel,
  scheduleTemplateStatusTone,
  shortTime,
  taskLabel,
  taskTone,
} from "./task-status";
import { buildScheduleAwareGroups } from "./schedule-runs";
import { reconcileOptimisticStatus } from "./stop-task-state.js";
import { chainEdgeLabel, chainTasks } from "../../shared/task-chain";
import { taskDisplayTitle } from "./conversation.js";
const props = defineProps({ continuous: Boolean, running: Array, attention: Array, waiting: Array, history: Array, focusedTask: Object, hasMoreHistory: Boolean, totalHistory: Number, loadingMoreHistory: Boolean, filter: String, focus: String, readonly: Boolean, canEditTags: Boolean, activeTag: String, canManageSchedule: Boolean, act: Function, saveMemory: Function, employeeId: String, api: Function, csrf: String, clients: Array, handoff: Function, canOpenBrowser: Boolean, canSubmitCredential: Boolean });
const emit = defineEmits(["filter", "select", "inspect", "chat", "quote-task", "open-browser", "open-settings", "edit-schedule", "schedule-changed", "changed", "credential-submitted", "load-more-history"]);
const list = ref(null);
const detailPane = ref(null);
const media = window.matchMedia("(min-width: 1024px)"), twoPane = ref(media.matches);
const sync = () => { twoPane.value = media.matches; };
media.addEventListener("change", sync);

const searchOpen = ref(false);
const batchMode = ref(false);
const selectedIds = ref([]);
const bulkBusy = ref(false);
const bulkConfirm = ref(""); // "" | "seal" | "remove"
const bulkFeedback = ref("");
const bulkFeedbackError = ref(false);
let bulkFeedbackTimer = 0;

// Optimistic UI overrides & double-click guard
const optimisticStatus = ref(new Map());
const optimisticRemoved = ref(new Set());
const busyTaskIds = ref(new Set());

function applyOptimistic(tasks) {
  const removed = optimisticRemoved.value;
  const overrides = optimisticStatus.value;
  if (!removed.size && !overrides.size) return tasks || [];
  const out = [];
  for (const task of tasks || []) {
    if (removed.has(task.id)) continue;
    const status = overrides.get(task.id);
    out.push(status ? { ...task, status } : task);
  }
  return out;
}

const rawAll = computed(() => [...(props.running || []), ...(props.attention || []), ...(props.waiting || []), ...(props.history || [])]);
const serverTasksForReconcile = computed(() => props.focusedTask?.id ? [...rawAll.value, props.focusedTask] : rawAll.value);
const preservedFocusedTask = ref(null);
watch(serverTasksForReconcile, () => {
  if (optimisticStatus.value.size) {
    const next = reconcileOptimisticStatus(optimisticStatus.value, serverTasksForReconcile.value, busyTaskIds.value);
    if (next !== optimisticStatus.value) optimisticStatus.value = next;
  }
  if (optimisticRemoved.value.size) {
    const existingIds = new Set(rawAll.value.map((t) => t.id));
    const stillRemoved = new Set([...optimisticRemoved.value].filter((id) => existingIds.has(id)));
    if (stillRemoved.size !== optimisticRemoved.value.size) optimisticRemoved.value = stillRemoved;
  }
  const historyIds = new Set((props.history || []).map((t) => t.id));
  if (selectedIds.value.length) {
    selectedIds.value = selectedIds.value.filter((id) => historyIds.has(id) && !optimisticRemoved.value.has(id));
  }
});

const runningList = computed(() => applyOptimistic(props.running));
const attentionList = computed(() => applyOptimistic(props.attention));
const waitingList = computed(() => applyOptimistic(props.waiting));
const historyList = computed(() => applyOptimistic(props.history));

const filters = computed(() => [
  ["active", "进行中", runningList.value.length],
  ["attention", "待我处理", attentionList.value.length],
  ["waiting", "等待中", waitingList.value.length],
  ["history", "已结束", props.totalHistory && props.totalHistory > historyList.value.length ? props.totalHistory : historyList.value.length],
]);
const inStatus = computed(() =>
  props.filter === "history" ? historyList.value
    : props.filter === "attention" ? attentionList.value
    : props.filter === "waiting" ? waitingList.value
    : runningList.value,
);
const all = computed(() => [...runningList.value, ...attentionList.value, ...waitingList.value, ...historyList.value]);
const tagFilter = ref(null), creatorFilter = ref("");
const filtersOpen = ref(false), filterPanelId = useId();
const tags = computed(() => sortedTaskTags(all.value));
const creators = computed(() => [...new Map(all.value.filter(t => t.creatorId).map(t => [t.creatorId, t.creatorName || t.creatorId])).entries()]);
const hasFilters = computed(() => tags.value.some(Boolean) || creators.value.length > 1);
const activeFilterCount = computed(() => Number(tagFilter.value !== null) + Number(Boolean(creatorFilter.value)));
const visible = computed(() => inStatus.value.filter(t => (tagFilter.value === null || (t.tag || "") === tagFilter.value) &&
  (!creatorFilter.value || t.creatorId === creatorFilter.value)));
const hasFilterPanel = computed(() => hasFilters.value || activeFilterCount.value || props.activeTag || (!props.readonly && props.canEditTags && visible.value.length));
function clearFilters() {
  tagFilter.value = null;
  creatorFilter.value = "";
}
watch([tagFilter, creatorFilter], () => {
  exitBatchMode();
  if (props.focus && !visible.value.some(t => t.id === props.focus)) emit("select", "");
});
watch(tags, list => { if (!list.includes(tagFilter.value)) tagFilter.value = null; });
const searchEntries = computed(() => all.value.map((task) => ({ task })));
const searchInitialFilter = computed(() => (props.filter === "history" ? "ended" : props.filter || "all"));
const filteredSource = computed(() => !creatorFilter.value ? all.value : all.value.filter(t => t.creatorId === creatorFilter.value));
const grouped = computed(() => tagGroups(visible.value, filteredSource.value, (items, source) =>
  buildScheduleAwareGroups(items, source, { keepAttentionChildSingle: props.filter === "attention" })));
const resolvedFocusedTask = computed(() => {
  const base = props.focusedTask?.id === props.focus
    ? props.focusedTask
    : (preservedFocusedTask.value?.id === props.focus ? preservedFocusedTask.value : undefined);
  if (!base || optimisticRemoved.value.has(base.id)) return undefined;
  const override = optimisticStatus.value.get(base.id);
  return override ? { ...base, status: override } : base;
});
const selected = computed(() => props.focus ? (all.value.find((task) => task.id === props.focus) || (typeof resolvedFocusedTask !== "undefined" ? resolvedFocusedTask.value : (props.focusedTask?.id === props.focus ? props.focusedTask : undefined))) : (twoPane.value ? visible.value[0] : null));
watch([() => props.focus, rawAll, () => props.focusedTask], ([focusId, list, focused]) => {
  if (!focusId || optimisticRemoved.value.has(focusId)) {
    preservedFocusedTask.value = null;
    return;
  }
  const match = list.find((task) => task.id === focusId) || (focused?.id === focusId ? focused : null);
  if (match) {
    preservedFocusedTask.value = match;
  } else if (preservedFocusedTask.value?.id !== focusId) {
    preservedFocusedTask.value = null;
  }
}, { immediate: true });
const selectedActiveScheduleRun = computed(() => {
  if (!selected.value || !isScheduleTemplate(selected.value)) return null;
  return all.value.find((t) => isScheduleRun(t) && t.scheduleTemplateId === selected.value.id && !isEnded(t.status)) || null;
});
const selectedChainTasks = computed(() => selected.value?.chainId ? chainTasks(all.value, selected.value.chainId) : []);
const toggledChains = ref(new Map());
const canBatchHistory = computed(() => props.filter === "history" && !props.readonly && visible.value.length > 0);
const selectedSet = computed(() => new Set(selectedIds.value));
const allHistorySelected = computed(() => visible.value.length > 0 && visible.value.every(t => selectedSet.value.has(t.id)));
const sealableSelectedIds = computed(() => {
  const byId = new Map(visible.value.map((t) => [t.id, t]));
  return selectedIds.value.filter((id) => {
    const t = byId.get(id);
    return t && t.status !== "sealed" && t.status !== "running";
  });
});

function isExpanded(group) {
  if (toggledChains.value.has(group.chainId)) return toggledChains.value.get(group.chainId);
  return group.hasActive || group.hasAttention || selected.value?.chainId === group.chainId;
}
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

function exitBatchMode() {
  batchMode.value = false;
  selectedIds.value = [];
  bulkConfirm.value = "";
}
function toggleBatchMode() {
  if (batchMode.value) exitBatchMode();
  else {
    batchMode.value = true;
    selectedIds.value = [];
    bulkConfirm.value = "";
  }
}
function toggleSelectTask(taskId) {
  if (bulkBusy.value) return;
  bulkConfirm.value = "";
  selectedIds.value = selectedIds.value.includes(taskId)
    ? selectedIds.value.filter((id) => id !== taskId)
    : [...selectedIds.value, taskId];
}
function toggleSelectAllHistory() {
  if (bulkBusy.value) return;
  bulkConfirm.value = "";
  selectedIds.value = allHistorySelected.value ? [] : visible.value.map((t) => t.id);
}
function setBulkFeedback(msg, isError = false) {
  bulkFeedback.value = msg;
  bulkFeedbackError.value = isError;
  clearTimeout(bulkFeedbackTimer);
  if (msg) bulkFeedbackTimer = setTimeout(() => { bulkFeedback.value = ""; }, 4500);
}
async function runBulk(action) {
  if (bulkBusy.value || props.readonly) return;
  const ids = action === "seal" ? [...sealableSelectedIds.value]
    : visible.value.filter(t => selectedSet.value.has(t.id)).map(t => t.id);
  if (!ids.length) {
    bulkConfirm.value = "";
    return;
  }
  bulkBusy.value = true;
  bulkConfirm.value = "";
  const prevRemoved = new Set(optimisticRemoved.value);
  const prevStatus = new Map(optimisticStatus.value);
  if (action === "remove") {
    const nextRemoved = new Set(optimisticRemoved.value);
    for (const id of ids) nextRemoved.add(id);
    optimisticRemoved.value = nextRemoved;
    if (props.focus && ids.includes(props.focus)) emit("select", "");
  } else if (action === "seal") {
    const nextStatus = new Map(optimisticStatus.value);
    for (const id of ids) nextStatus.set(id, "sealed");
    optimisticStatus.value = nextStatus;
  }
  const failedIds = [];
  try {
    const CHUNK = 6;
    const endpoint = props.employeeId ? `/employees/${encodeURIComponent(props.employeeId)}/control` : "";
    for (let i = 0; i < ids.length; i += CHUNK) {
      const slice = ids.slice(i, i + CHUNK);
      const settled = await Promise.allSettled(
        slice.map(async (id) => {
          if (props.api && endpoint) {
            await props.api(endpoint, "POST", { id, action, ...(action === "seal" ? { manual: true } : {}) });
          } else {
            const task = historyList.value.find((t) => t.id === id) || { id };
            const ok = await props.act?.(task, action);
            if (ok === false) throw Error("操作失败");
          }
          return id;
        }),
      );
      settled.forEach((res, idx) => {
        if (res.status === "rejected") failedIds.push(slice[idx]);
      });
    }
    const okCount = ids.length - failedIds.length;
    if (failedIds.length) {
      // Roll back only failed items
      if (action === "remove") {
        const nextRemoved = new Set(optimisticRemoved.value);
        for (const id of failedIds) {
          if (!prevRemoved.has(id)) nextRemoved.delete(id);
        }
        optimisticRemoved.value = nextRemoved;
      } else if (action === "seal") {
        const nextStatus = new Map(optimisticStatus.value);
        for (const id of failedIds) {
          if (prevStatus.has(id)) nextStatus.set(id, prevStatus.get(id));
          else nextStatus.delete(id);
        }
        optimisticStatus.value = nextStatus;
      }
      selectedIds.value = failedIds;
      setBulkFeedback(
        okCount > 0
          ? `已${action === "seal" ? "封存" : "删除"} ${okCount} 项，${failedIds.length} 项失败`
          : `批量${action === "seal" ? "封存" : "删除"}失败，请重试`,
        true,
      );
    } else {
      selectedIds.value = [];
      if (action === "remove" && historyList.value.length === 0) batchMode.value = false;
      setBulkFeedback(`已${action === "seal" ? "封存" : "删除"} ${okCount} 项历史任务`);
    }
    if (okCount > 0) emit("changed");
  } finally {
    bulkBusy.value = false;
  }
}

const OPTIMISTIC_ACTION_STATUS = {
  approve: "running",
  reject: "cancelled",
  stop: "stopped",
  resume: "running",
};
async function handleTaskAction(task, action, answer) {
  if (!props.act || !task?.id) return false;
  if (busyTaskIds.value.has(task.id)) return false;
  const nextBusy = new Set(busyTaskIds.value);
  nextBusy.add(task.id);
  busyTaskIds.value = nextBusy;
  const optimisticNext = OPTIMISTIC_ACTION_STATUS[action];
  const hadPrev = optimisticStatus.value.has(task.id);
  const prevStatus = optimisticStatus.value.get(task.id);
  if (optimisticNext) {
    const nextMap = new Map(optimisticStatus.value);
    nextMap.set(task.id, optimisticNext);
    optimisticStatus.value = nextMap;
  }
  try {
    const ok = await props.act(task, action, answer);
    if (ok === false && optimisticNext) {
      const revert = new Map(optimisticStatus.value);
      if (hadPrev) revert.set(task.id, prevStatus);
      else revert.delete(task.id);
      optimisticStatus.value = revert;
    } else if (action === "remove" && ok !== false && preservedFocusedTask.value?.id === task.id) {
      preservedFocusedTask.value = null;
    }
    return ok;
  } catch (e) {
    if (optimisticNext) {
      const revert = new Map(optimisticStatus.value);
      if (hadPrev) revert.set(task.id, prevStatus);
      else revert.delete(task.id);
      optimisticStatus.value = revert;
    }
    throw e;
  } finally {
    const doneBusy = new Set(busyTaskIds.value);
    doneBusy.delete(task.id);
    busyTaskIds.value = doneBusy;
    if (optimisticStatus.value.size) {
      const reconciled = reconcileOptimisticStatus(optimisticStatus.value, serverTasksForReconcile.value, doneBusy);
      if (reconciled !== optimisticStatus.value) optimisticStatus.value = reconciled;
    }
  }
}

async function searchRemote(q, status, _memberId, includeSilent, signal) {
  if (!props.api || !props.employeeId) return null;
  const params = new URLSearchParams({ q, status: status || "all" });
  if (includeSilent) params.set("includeSilent", "1");
  return await props.api(`/employees/${encodeURIComponent(props.employeeId)}/tasks/search?${params.toString()}`, "GET", undefined, { signal });
}
function selectFromSearch(hit) {
  if (!hit?.taskId) return;
  const target = all.value.find((t) => t.id === hit.taskId);
  if (target) {
    const nextFilter = isEnded(target.status)
      ? "history"
      : needsAttention(target.status)
        ? "attention"
        : ["running", "recovering"].includes(target.status)
          ? "active"
          : "waiting";
    if (nextFilter !== props.filter) emit("filter", nextFilter);
  }
  emit("select", hit.taskId);
}
function onDetailScheduleChanged(payload) {
  if (payload?.action === "delete" && props.focus === payload.taskId) {
    emit("select", "");
  }
  emit("schedule-changed", payload);
  emit("changed");
}
function scheduleNextText(template) {
  if (!template?.schedule) return "";
  if (template.status === "stopped") return "已暂停";
  if (template.status === "deferred" && template.schedule.dueAt) return `下次 ${shortTime(template.schedule.dueAt)}`;
  return taskLabel(template.status);
}
function onGlobalKeydown(event) {
  if (event.defaultPrevented) return;
  if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "k") {
    event.preventDefault();
    searchOpen.value = !searchOpen.value;
    return;
  }
  if (event.key === "Escape" && !searchOpen.value) {
    if (document.querySelector(".vega-lightbox")) return;
    if (bulkConfirm.value) {
      event.preventDefault();
      bulkConfirm.value = "";
    } else if (batchMode.value) {
      event.preventDefault();
      exitBatchMode();
    } else if (!twoPane.value && selected.value) {
      const tag = event.target?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || event.target?.isContentEditable) return;
      event.preventDefault();
      emit("select", "");
    }
  }
}

watch(() => props.filter, (next) => {
  if (next !== "history" && batchMode.value) exitBatchMode();
});
watch(() => props.employeeId, () => {
  exitBatchMode();
  filtersOpen.value = false;
  clearFilters();
  searchOpen.value = false;
  optimisticStatus.value = new Map();
  optimisticRemoved.value = new Set();
  preservedFocusedTask.value = null;
});
watch(() => props.focus, async (id, previous) => {
  await nextTick();
  if (twoPane.value) {
    if (id) list.value?.querySelector(`[data-row="${CSS.escape(id)}"]`)?.scrollIntoView({ block: "nearest" });
  } else if (id && detailPane.value) {
    detailPane.value.scrollTop = 0;
    detailPane.value.querySelector(".detail-back")?.focus({ preventScroll: true });
  } else if (previous) {
    const row = list.value?.querySelector(`[data-row="${CSS.escape(previous)}"]`);
    row?.scrollIntoView({ block: "nearest", inline: "nearest" });
    row?.focus({ preventScroll: true });
  }
}, { immediate: true });
function location(task) { return task.execution?.localAgent ? task.execution.clientName || "客户端" : "服务端"; }
onMounted(() => window.addEventListener("keydown", onGlobalKeydown));
onBeforeUnmount(() => {
  clearTimeout(bulkFeedbackTimer);
  media.removeEventListener("change", sync);
  window.removeEventListener("keydown", onGlobalKeydown);
});
</script>
<template>
  <div class="tasks-layout" :class="{ 'show-detail': !!selected && !twoPane }">
    <section class="task-list-pane" aria-label="任务列表">
      <div class="task-toolbar">
        <div class="task-toolbar-top">
          <button type="button" class="task-search-trigger" title="搜索任务与内容 (Ctrl+K)" aria-label="搜索任务" @click="searchOpen = true">
            <Icon name="search" :size="14" />
            <span>搜索任务标题、内容或 ID…</span>
            <kbd class="shortcut-kbd">Ctrl K</kbd>
          </button>
          <button v-if="hasFilterPanel" type="button" class="task-filter-toggle" :class="{ applied: activeFilterCount }" :aria-controls="filterPanelId" :aria-expanded="filtersOpen" @click="filtersOpen = !filtersOpen">
            {{ hasFilters || activeFilterCount ? "筛选" : "标签" }}<span v-if="activeFilterCount" class="count">{{ activeFilterCount }}</span><Icon name="down" :size="13" />
          </button>
          <button
            v-if="canBatchHistory"
            type="button"
            class="sm"
            :class="batchMode ? 'primary' : 'ghost'"
            :disabled="bulkBusy"
            @click="toggleBatchMode"
          >
            {{ batchMode ? "完成" : "批量管理" }}
          </button>
        </div>
        <div class="segmented" role="group" aria-label="筛选任务">
          <button v-for="[id, label, count] in filters" :key="id" type="button" :class="{ selected: filter === id }" :aria-pressed="filter === id" @click="emit('filter', id)">{{ label }}<TabCount :value="count" :class="['count', id === 'attention' && count ? 'warn' : '']" /></button>
        </div>
        <div v-if="hasFilterPanel" :id="filterPanelId" class="task-filter-panel" :class="{ open: filtersOpen }">
          <p v-if="activeTag" class="active-task-tag">新任务共享标签 <strong># {{ activeTag }}</strong></p>
          <div v-if="all.length || activeFilterCount" class="tag-filter">
            <select v-if="tags.some(Boolean)" v-model="tagFilter" aria-label="按标签筛选">
              <option :value="null">全部标签</option>
              <option v-for="tag in tags" :key="tag" :value="tag">{{ tag || '未标记' }}</option>
            </select>
            <select v-if="creators.length > 1" v-model="creatorFilter" aria-label="按创建人筛选">
              <option value="">全部创建人</option>
              <option v-for="[id, name] in creators" :key="id" :value="id">{{ name }}</option>
            </select>
            <TaskTagEditor v-if="!readonly && canEditTags && visible.length" :key="selected?.id || filter" :api="api" :employee-id="employeeId" :tasks="visible" :selected="selected" @changed="emit('changed')" />
            <button v-if="activeFilterCount && visible.length" type="button" class="sm ghost clear-filters" @click="clearFilters">清除筛选</button>
          </div>
        </div>
        <div v-if="batchMode && canBatchHistory" class="batch-bar">
          <label class="batch-check-all">
            <input type="checkbox" :checked="allHistorySelected" :disabled="bulkBusy" @change="toggleSelectAllHistory" />
            <span>{{ selectedIds.length ? `已选 ${selectedIds.length} 项` : `全选 (${visible.length})` }}</span>
          </label>
          <div v-if="bulkConfirm" class="batch-confirm" role="alert">
            <span>{{ bulkConfirm === 'remove' ? `永久删除所选 ${selectedIds.length} 项？` : `封存所选 ${sealableSelectedIds.length} 项？` }}</span>
            <button type="button" class="sm" :class="bulkConfirm === 'remove' ? 'danger' : 'primary'" :disabled="bulkBusy" @click="runBulk(bulkConfirm)">{{ bulkBusy ? "处理中…" : "确认" }}</button>
            <button type="button" class="sm ghost" :disabled="bulkBusy" @click="bulkConfirm = ''">取消</button>
          </div>
          <div v-else class="batch-actions">
            <button type="button" class="sm" :disabled="bulkBusy || !sealableSelectedIds.length" title="封存后不可恢复、续做或重派" @click="bulkConfirm = 'seal'"><Icon name="lock" :size="13" />封存 ({{ sealableSelectedIds.length }})</button>
            <button type="button" class="sm danger-text" :disabled="bulkBusy || !selectedIds.length" @click="bulkConfirm = 'remove'"><Icon name="trash" :size="13" />删除 ({{ selectedIds.length }})</button>
          </div>
        </div>
        <p v-if="bulkFeedback" class="batch-feedback" :class="{ err: bulkFeedbackError }" role="status">{{ bulkFeedback }}</p>
      </div>
      <div ref="list" class="task-list" role="list">
        <template v-for="(group, index) in grouped" :key="JSON.stringify([group.tag, group.kind, group.kind === 'single' ? group.task.id : group.kind === 'schedule' ? group.templateId : group.chainId])">
          <div v-if="group.tag !== undefined && (!index || group.tag !== grouped[index - 1].tag)" class="tag-heading">
            <strong>{{ group.tag ? '# ' + group.tag : '未标记' }}</strong><span>{{ group.tagCount }}</span>
          </div>
          <div v-if="group.kind === 'single'" class="task-row-wrap" role="listitem">
            <label v-if="batchMode && canBatchHistory" class="task-batch-check" @click.stop>
              <input type="checkbox" :checked="selectedSet.has(group.task.id)" :disabled="bulkBusy" :aria-label="'选择任务 ' + taskDisplayTitle(group.task)" @change="toggleSelectTask(group.task.id)" />
            </label>
            <button type="button" class="task-item" :data-row="group.task.id" :class="{ selected: selected?.id === group.task.id, attention: needsAttention(group.task), checked: batchMode && selectedSet.has(group.task.id) }" :aria-current="selected?.id === group.task.id ? 'true' : undefined" @click="batchMode && canBatchHistory ? toggleSelectTask(group.task.id) : emit('select', group.task.id)">
              <span :class="['dot', isScheduleRun(group.task) ? scheduleRunStatusTone(group.task) : taskTone(group.task), { pulse: isRunningTask(group.task) }]" aria-hidden="true"></span>
              <span class="task-main">
                <span v-if="isScheduleRun(group.task)" class="schedule-run-pill"><Icon name="repeat" :size="11" />定时 #{{ group.task.runSeq || '?' }}<template v-if="group.task.templateTitle"> · {{ group.task.templateTitle }}</template></span>
                <strong>{{ taskDisplayTitle(group.task) }}</strong>
                <span class="task-meta"><span :class="['status-text', isScheduleRun(group.task) ? scheduleRunStatusTone(group.task) : taskTone(group.task)]">{{ isScheduleRun(group.task) ? scheduleRunStatusLabel(group.task) : taskLabel(group.task) }}</span><span v-if="isPartialDelivery(group.task)" class="partial-delivery-pill">部分交付</span><span>{{ location(group.task) }}</span><time>{{ shortTime(group.task.scheduleFiredAt || group.task.createdAt) }}</time></span>
                <span v-if="needsAttention(group.task)" class="task-ask"><span class="clamp">{{ group.task.status === 'approval' ? group.task.approval : group.task.waiting }}</span></span>
                <span v-else-if="group.task.progress?.length" class="task-note">{{ group.task.progress.at(-1).text }}</span>
              </span>
              <span v-if="planProgress(group.task.plan)" class="task-plan" :title="`计划 ${planProgress(group.task.plan).done}/${planProgress(group.task.plan).total}`"><span class="ring" :style="{ '--p': planProgress(group.task.plan).percent }"></span>{{ planProgress(group.task.plan).done }}/{{ planProgress(group.task.plan).total }}</span>
            </button>
          </div>
          <div v-else-if="group.kind === 'schedule'" class="schedule-group-card" role="listitem" :class="{ selected: selected?.id === group.template.id || selected?.scheduleTemplateId === group.template.id, attention: group.hasAttention, paused: group.template.status === 'stopped' }">
            <div class="schedule-group-head-row">
              <label v-if="batchMode && canBatchHistory && isEnded(group.template.status)" class="task-batch-check chain-check" @click.stop>
                <input type="checkbox" :checked="selectedSet.has(group.template.id)" :disabled="bulkBusy" :aria-label="'选择定时规则 ' + taskDisplayTitle(group.template)" @change="toggleSelectTask(group.template.id)" />
              </label>
              <button
                type="button"
                class="task-item schedule-template-btn"
                :data-row="group.template.id"
                :class="{ selected: selected?.id === group.template.id, checked: batchMode && selectedSet.has(group.template.id) }"
                :aria-current="selected?.id === group.template.id ? 'true' : undefined"
                @click="batchMode && canBatchHistory && isEnded(group.template.status) ? toggleSelectTask(group.template.id) : emit('select', group.template.id)"
              >
                <span :class="['dot', scheduleTemplateStatusTone(group.template, group.activeRun), { pulse: Boolean(group.activeRun && isRunningTask(group.activeRun)) }]" aria-hidden="true"></span>
                <span class="task-main">
                  <span class="schedule-tag-line">
                    <span class="schedule-repeat-badge"><Icon name="repeat" :size="11" />{{ formatRepeatLabel(group.template.schedule?.repeat) }}</span>
                    <span v-if="group.stats?.latestRunStatus === 'failed'" class="schedule-fail-pill">最近失败</span>
                  </span>
                  <strong>{{ taskDisplayTitle(group.template) }}</strong>
                  <span class="task-meta">
                    <span :class="['status-text', scheduleTemplateStatusTone(group.template, group.activeRun)]">{{ scheduleTemplateStatusLabel(group.template, group.activeRun) }}</span>
                    <span>{{ scheduleNextText(group.template) }}</span>
                    <span>{{ formatScheduleStatsSummary(group.stats) }}</span>
                  </span>
                  <span v-if="group.stats?.latestDeliveredSummary && !group.activeRun" class="task-note">{{ group.stats.latestDeliveredSummary }}</span>
                </span>
              </button>
            </div>
            <button
              v-if="group.activeRun"
              type="button"
              class="schedule-active-child"
              :data-row="group.activeRun.id"
              :class="{ selected: selected?.id === group.activeRun.id, attention: needsAttention(group.activeRun) }"
              :aria-current="selected?.id === group.activeRun.id ? 'true' : undefined"
              @click="emit('select', group.activeRun.id)"
            >
              <span :class="['dot', taskTone(group.activeRun), { pulse: isRunningTask(group.activeRun) }]" aria-hidden="true"></span>
              <span class="active-child-seq">#{{ group.activeRun.runSeq || '?' }}</span>
              <span class="active-child-label">{{ taskLabel(group.activeRun) }}</span>
              <span class="active-child-note truncate">{{ needsAttention(group.activeRun) ? (group.activeRun.approval || group.activeRun.waiting) : (group.activeRun.progress?.at(-1)?.text || '正在执行本轮定时任务…') }}</span>
              <Icon name="right" :size="12" />
            </button>
          </div>
          <div v-else class="task-chain-group" role="listitem" :class="{ attention: group.hasAttention, expanded: isExpanded(group) }">
            <button type="button" class="chain-group-head" :aria-expanded="isExpanded(group)" @click="toggleChain(group.chainId, isExpanded(group))">
              <span :class="['dot', taskTone(group.headTask), { pulse: isRunningTask(group.headTask) }]" aria-hidden="true"></span>
              <span class="chain-group-main">
                <strong>{{ group.chainTitle || taskDisplayTitle(group.headTask) || group.headTask.text }}</strong>
                <span class="chain-group-meta">
                  <span class="chain-badge"><template v-if="asConversation(group)">对话 · {{ group.count }} 条记录</template><template v-else>任务链 · {{ group.count }} 节点<template v-if="group.branched"> · {{ group.branchCount }} 分支</template></template></span>
                  <span :class="['status-text', taskTone(group.headTask)]">{{ taskLabel(group.headTask) }}</span>
                </span>
              </span>
              <Icon :name="isExpanded(group) ? 'down' : 'right'" :size="14" />
            </button>
            <div v-if="isExpanded(group)" class="chain-group-nodes">
              <div v-for="node in group.nodes" :key="node.id" class="chain-node-row" :class="{ cancelled: node.task?.status === 'cancelled', missing: node.missing }">
                <span v-if="!asConversation(group) && node.depth > 0" class="chain-indent" aria-hidden="true">
                  <span v-for="(open, gi) in node.guides" :key="gi" class="guide" :class="{ open }"></span>
                  <span class="branch-join" :class="{ last: node.isLast }"></span>
                </span>
                <label v-if="!node.missing && batchMode && canBatchHistory && isEnded(node.task.status)" class="task-batch-check chain-check" @click.stop>
                  <input type="checkbox" :checked="selectedSet.has(node.id)" :disabled="bulkBusy" :aria-label="'选择任务 ' + (taskDisplayTitle(node.task) || node.task.text)" @change="toggleSelectTask(node.id)" />
                </label>
                <button v-if="!node.missing" type="button" class="task-item chain-node" :data-row="node.id" :class="{ selected: selected?.id === node.id, attention: needsAttention(node.task), checked: batchMode && selectedSet.has(node.id) }" :aria-current="selected?.id === node.id ? 'true' : undefined" @click="batchMode && canBatchHistory && isEnded(node.task.status) ? toggleSelectTask(node.id) : emit('select', node.id)">
                  <span :class="['dot', taskTone(node.task), { pulse: isRunningTask(node.task) }]" aria-hidden="true"></span>
                  <span class="task-main">
                    <span class="chain-node-line">
                      <span v-if="!asConversation(group) && node.task.chainSeq" class="chain-seq">#{{ node.task.chainSeq }}</span>
                      <span v-if="!asConversation(group) && edgeText(node)" class="chain-edge" :class="node.edgeKind">{{ edgeText(node) }}</span>
                      <strong>{{ taskDisplayTitle(node.task) || node.task.text }}</strong>
                    </span>
                    <span class="task-meta"><span :class="['status-text', taskTone(node.task)]">{{ taskLabel(node.task) }}</span><span v-if="isPartialDelivery(node.task)" class="partial-delivery-pill">部分交付</span><span>{{ location(node.task) }}</span><time>{{ shortTime(node.task.createdAt) }}</time></span>
                  </span>
                </button>
                <span v-else class="chain-missing-node">已删除的前置任务</span>
              </div>
            </div>
          </div>
        </template>
        <div v-if="filter === 'history' && hasMoreHistory" class="history-load-more">
          <button type="button" class="sm" :disabled="loadingMoreHistory" @click="emit('load-more-history')">
            {{ loadingMoreHistory ? "正在加载…" : `加载更多历史任务（已显示 ${historyList.length}${totalHistory ? ' / ' + totalHistory : ''}）` }}
          </button>
        </div>
        <div v-if="!visible.length" class="empty-state">
          <Icon name="inbox" :size="28" />
          <template v-if="activeFilterCount">
            <strong>当前筛选下没有任务</strong>
            <button type="button" class="sm" @click="clearFilters">清除筛选</button>
          </template>
          <template v-else>
            <strong>{{ filter === 'attention' ? '没有需要你处理的事项' : filter === 'waiting' ? '没有等待中的任务' : filter === 'history' ? '还没有结束的任务' : '暂时没有进行中的任务' }}</strong>
            <span v-if="!readonly && canEditTags">在对话中发送 /tag 标签名，可为本 Bot 所有后续新任务设置标签。</span>
            <span v-else-if="!readonly">新任务标签由 Bot 原主人统一设置。</span>
            <button v-if="!readonly && filter !== 'history'" type="button" class="sm" @click="emit('chat')">去对话交代</button>
          </template>
        </div>
      </div>
      <p class="task-tip"><Icon name="zap" :size="13" />新任务先由轻量模型起步，涉及编码再在原会话升级。</p>
    </section>
    <section ref="detailPane" class="task-detail-pane" aria-label="任务详情">
      <TaskDetail v-if="selected" :key="selected.id" :task="selected" :active-schedule-run="selectedActiveScheduleRun" :chain-tasks="selectedChainTasks" :stage-history="selectedContinuous" :continuous="selectedContinuous && (!selected.chainId || asConversation(selected))" :employee-id="employeeId" :api="api" :csrf="csrf" :readonly="readonly" :can-manage-schedule="canManageSchedule" :back="!twoPane" :act="(action, answer) => handleTaskAction(selected, action, answer)" :clients="clients" :handoff="handoff ? (clientId) => handoff(selected, clientId) : undefined" :save-memory="saveMemory" :can-open-browser="canOpenBrowser" :can-submit-credential="canSubmitCredential" @inspect="emit('inspect', $event)" @back="emit('select', '')" @select-task="emit('select', $event)" @quote-task="emit('quote-task', $event)" @open-browser="emit('open-browser', $event)" @open-settings="emit('open-settings', $event)" @edit-schedule="emit('edit-schedule', $event)" @schedule-changed="onDetailScheduleChanged" @credential-submitted="(res) => { emit('credential-submitted', res); emit('changed'); }" />
      <div v-else class="detail-empty"><Icon name="tasks" :size="32" /><p>选择左侧任务查看进度、计划与结果</p></div>
    </section>
    <TaskSearchModal
      :open="searchOpen"
      :entries="searchEntries"
      :search-remote="api && employeeId ? searchRemote : undefined"
      :initial-filter="searchInitialFilter"
      @close="searchOpen = false"
      @select="selectFromSearch"
    />
  </div>
</template>
<style scoped>
.tasks-layout { display: grid; grid-template-columns: minmax(340px, 420px) minmax(0, 1fr); flex: 1; min-height: 0; }
.task-list-pane { display: flex; flex-direction: column; min-height: 0; border-right: 1px solid var(--border); background: var(--panel-veil, var(--surface)); }
.task-toolbar { display: grid; gap: 8px; flex: none; padding: 12px; border-bottom: 1px solid var(--border); }
.task-toolbar-top { display: flex; align-items: center; gap: 6px; }
.task-search-trigger { display: flex; align-items: center; gap: 7px; flex: 1; min-width: 0; min-height: 32px; padding: 0 10px; border: 1px solid var(--border); border-radius: var(--r-md); background: var(--bg); color: var(--muted); font-size: 12.5px; font-weight: 400; text-align: left; }
.task-search-trigger:hover:not(:disabled) { border-color: var(--border-strong); background: var(--surface-2); color: var(--text-2); }
.task-search-trigger > span { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.shortcut-kbd { flex: none; padding: 1px 4px; border: 1px solid var(--border); border-radius: 4px; background: var(--surface); color: var(--muted); font-size: 10px; line-height: 1.2; }
.batch-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; padding: 6px 8px; border: 1px solid var(--border); border-radius: var(--r-md); background: var(--surface-2); font-size: 12px; }
.batch-check-all { display: inline-flex; align-items: center; gap: 6px; color: var(--text-2); font-weight: 500; cursor: pointer; }
.batch-actions, .batch-confirm { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.batch-confirm > span { color: var(--warn); font-weight: 500; }
.batch-feedback { margin: 0; color: var(--ok); font-size: 12px; }
.batch-feedback.err { color: var(--danger); }
.task-row-wrap { display: flex; align-items: flex-start; gap: 4px; }
.task-row-wrap + .task-row-wrap { margin-top: 2px; }
.task-batch-check { display: inline-flex; align-items: center; justify-content: center; flex: none; padding: 11px 2px 0 4px; cursor: pointer; }
.task-batch-check.chain-check { padding: 9px 2px 0 2px; }
.task-item.checked { background: var(--accent-softer); }
.segmented { display: flex; }
.segmented > button { flex: 1; min-width: 0; padding: 0 6px; gap: 3px; white-space: nowrap; }
.task-list { flex: 1; min-height: 0; overflow-y: auto; padding: 6px; scrollbar-width: thin; }
.task-item { display: flex; align-items: flex-start; gap: 10px; width: 100%; height: auto; padding: 10px; border: 1px solid transparent; border-radius: var(--r-md); background: transparent; font-weight: 400; text-align: left; white-space: normal; }
.task-item + .task-item { margin-top: 2px; }
.task-item:hover:not(:disabled) { background: var(--surface-2); }
.task-item.selected { border-color: color-mix(in srgb, var(--accent) 32%, var(--border)); background: var(--accent-softer); }
.task-item > .dot { margin-top: 6px; }
.task-main { display: grid; flex: 1; gap: 3px; min-width: 0; }
.task-main strong { display: -webkit-box; overflow: hidden; color: var(--text); font-size: 13px; font-weight: 500; line-height: 1.45; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow-wrap: anywhere; }
.task-meta { display: flex; align-items: center; gap: 0; flex-wrap: wrap; color: var(--muted); font-size: 11.5px; }
.task-meta > * + *::before { content: "·"; margin: 0 6px; color: var(--faint); }
.status-text { font-weight: 600; color: var(--text-2); }
.status-text.info { color: var(--accent-text); }
.status-text.warn { color: var(--warn); }
.status-text.ok { color: var(--ok); }
.status-text.danger { color: var(--danger); }
.partial-delivery-pill { padding: 0 5px; border-radius: 999px; background: var(--warn-soft); color: var(--warn); font-size: 10.5px; font-weight: 600; }
.task-ask .clamp, .task-note { display: -webkit-box; overflow: hidden; font-size: 12px; line-height: 1.5; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow-wrap: anywhere; }
.task-ask { margin-top: 2px; padding: 4px 8px; border-radius: var(--r-sm); background: var(--warn-soft); color: var(--warn); }
.task-note { color: var(--text-2); }
.task-plan { display: inline-flex; align-items: center; gap: 6px; flex: none; margin-top: 2px; color: var(--muted); font-size: 11px; font-variant-numeric: tabular-nums; }
.ring { width: 14px; height: 14px; border-radius: 50%; background: conic-gradient(var(--accent) calc(var(--p) * 1%), var(--surface-3) 0); -webkit-mask: radial-gradient(circle, transparent 3.5px, #000 4px); mask: radial-gradient(circle, transparent 3.5px, #000 4px); }
.task-list .empty-state { margin: 12px 6px; }
.history-load-more { display: flex; justify-content: center; padding: 10px 6px 4px; }
.task-chain-group { margin: 4px 0; border: 1px solid var(--border); border-radius: var(--r-md); background: var(--surface); overflow: hidden; }
.task-chain-group.attention { border-color: var(--warn-border); }
.chain-group-head { display: flex; align-items: flex-start; gap: 10px; width: 100%; height: auto; padding: 9px 10px; border: 0; border-radius: 0; background: var(--surface-2); font-weight: 400; text-align: left; white-space: normal; }
.chain-group-head:hover:not(:disabled) { background: var(--surface-3); }
.chain-group-head > .dot { margin-top: 6px; }
.chain-group-head > .icon-svg { flex: none; margin-top: 4px; color: var(--muted); }
.chain-group-main { display: grid; flex: 1; gap: 3px; min-width: 0; }
.chain-group-main strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text); font-size: 13px; font-weight: 500; }
.chain-group-meta { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 11px; }
.chain-badge { padding: 0 6px; border-radius: 999px; background: var(--accent-soft); color: var(--accent-text); font-weight: 500; }
.chain-group-nodes { padding: 4px 6px 6px; border-top: 1px solid var(--border); background: var(--surface); }
.chain-node-row { display: flex; align-items: stretch; min-width: 0; }
.chain-node-row.cancelled .chain-node { opacity: .66; }
/* Deep branch guides are decorative; reserve room for the actual task. */
.chain-indent { display: flex; flex: 0 1 auto; min-width: 0; max-width: min(26%, 140px); }
.guide { position: relative; flex: 0 1 14px; width: 14px; min-width: 0; }
.guide.open::before { content: ""; position: absolute; top: 0; bottom: 0; left: 50%; border-left: 1.5px solid var(--border-strong); }
.branch-join { position: relative; flex: none; width: 14px; }
.branch-join::before { content: ""; position: absolute; top: 0; bottom: 0; left: 6px; border-left: 1.5px solid var(--border-strong); }
.branch-join.last::before { bottom: 50%; }
.branch-join::after { content: ""; position: absolute; top: 50%; left: 6px; right: 2px; border-top: 1.5px solid var(--border-strong); }
.task-item.chain-node { flex: 1; min-width: 0; padding: 7px 8px; }
.chain-node-line { display: flex; align-items: center; gap: 5px; min-width: 0; }
.chain-node-line strong { flex: 1; min-width: 0; -webkit-line-clamp: 1; }
.chain-seq { flex: none; color: var(--muted); font-size: 11px; font-weight: 600; font-variant-numeric: tabular-nums; }
.chain-edge { flex: none; padding: 0 4px; border-radius: 4px; background: var(--surface-3); color: var(--text-2); font-size: 10px; font-weight: 500; }
.chain-edge.follow_up { background: var(--accent-soft); color: var(--accent-text); }
.chain-edge.retry { background: var(--warn-soft); color: var(--warn); }
.chain-missing-node { padding: 6px 8px; color: var(--muted); font-size: 11.5px; font-style: italic; }
.schedule-group-card { margin: 4px 0; border: 1px solid var(--border); border-radius: var(--r-md); background: var(--surface); overflow: hidden; }
.schedule-group-card.selected { border-color: color-mix(in srgb, var(--accent) 36%, var(--border)); }
.schedule-group-card.attention { border-color: var(--warn-border); }
.schedule-group-card.paused { opacity: .84; }
.schedule-group-head-row { display: flex; align-items: flex-start; gap: 4px; }
.schedule-template-btn { border: 0; border-radius: 0; }
.schedule-tag-line { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
.schedule-repeat-badge { display: inline-flex; align-items: center; gap: 3px; padding: 1px 6px; border-radius: 999px; background: var(--accent-soft); color: var(--accent-text); font-size: 10.5px; font-weight: 500; }
.schedule-fail-pill { padding: 1px 6px; border-radius: 999px; background: var(--danger-soft); color: var(--danger); font-size: 10.5px; font-weight: 600; }
.schedule-run-pill { display: inline-flex; align-items: center; gap: 4px; width: fit-content; max-width: 100%; padding: 1px 6px; border-radius: 999px; background: var(--accent-soft); color: var(--accent-text); font-size: 10.5px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.schedule-active-child { display: flex; align-items: center; gap: 6px; width: 100%; height: auto; min-height: 30px; padding: 5px 10px 6px 14px; border: 0; border-top: 1px solid var(--border); border-radius: 0; background: var(--surface-2); color: var(--text-2); font-size: 11.5px; font-weight: 400; text-align: left; }
.schedule-active-child:hover:not(:disabled) { background: var(--surface-3); color: var(--text); }
.schedule-active-child.selected { background: var(--accent-softer); color: var(--accent-text); }
.schedule-active-child.attention { background: var(--warn-soft); color: var(--warn); }
.active-child-seq { flex: none; font-weight: 600; color: var(--text); font-variant-numeric: tabular-nums; }
.active-child-label { flex: none; font-weight: 600; }
.active-child-note { flex: 1; min-width: 0; color: var(--muted); }
.schedule-active-child > .icon-svg { flex: none; color: var(--faint); }
.task-tip { display: flex; align-items: center; gap: 6px; flex: none; padding: 8px 14px; border-top: 1px solid var(--border); color: var(--muted); font-size: 11px; }
.task-detail-pane { min-width: 0; min-height: 0; overflow-y: auto; background: var(--chat-surface, var(--surface)); scrollbar-width: thin; }
.task-detail-pane:has(.task-detail.browser-mode) { display: flex; flex-direction: column; overflow: hidden; }
.detail-empty { display: grid; place-content: center; justify-items: center; gap: 10px; height: 100%; color: var(--faint); font-size: 13px; }
@media (min-width: 1440px) { .tasks-layout { grid-template-columns: 440px minmax(0, 1fr); } }
@media (max-width: 1023px) {
  .tasks-layout { grid-template-columns: minmax(0, 1fr); }
  .task-list-pane { border-right: 0; }
  .task-detail-pane { display: none; }
  .tasks-layout.show-detail .task-list-pane { display: none; }
  .tasks-layout.show-detail .task-detail-pane { display: block; }
  .tasks-layout.show-detail .task-detail-pane:has(.task-detail.browser-mode) { display: flex; }
}
@media (max-width: 767px), (max-width: 1023px) and (max-height: 500px) {
  .task-toolbar { padding: 8px var(--mobile-gutter); gap: 6px; max-height: 60%; min-height: 0; overflow-y: auto; grid-template-columns: minmax(0, 1fr); }
  .shortcut-kbd { display: none; }
  .task-toolbar-top > button, .batch-bar button, .batch-check-all { min-height: var(--mobile-control); border-radius: var(--mobile-radius); font-size: 13px; }
  .task-batch-check, .chain-group-head, .schedule-active-child,
  .task-item, .history-load-more button, .empty-state button { min-height: 44px; }
  .segmented { gap: 2px; padding: 2px; border-radius: var(--mobile-radius); }
  .segmented > button { flex: 1 0 auto; min-height: var(--mobile-segment); gap: 4px; padding: 0; font-size: 13px; border-radius: 8px; }
  .segmented .count { min-width: 0; padding: 0; font-size: 11px; font-variant-numeric: tabular-nums; }
  .segmented .count.warn { color: var(--warn); }
  .task-list { padding: 4px var(--mobile-gutter); }
  .task-item > .dot { width: 6px; height: 6px; margin-top: 7px; }
  .task-batch-check, .task-batch-check.chain-check { min-width: 44px; padding: 0; }
  .task-item { gap: 8px; padding: 8px 4px; }
  .task-main strong, .chain-group-main strong { font-size: 14px; }
  .task-ask .clamp, .task-note { font-size: 13px; }
  .task-tip { display: none; }
}
</style>

<style scoped>
.tag-heading { display: flex; gap: 8px; align-items: baseline; font-size: 12px; margin: 10px 0 6px; padding: 4px 8px; overflow-wrap: anywhere; color: var(--accent); }
.tag-heading span { color: var(--muted); }
.tag-heading::after { content: ""; flex: 1; height: 1px; background: var(--border); }
.active-task-tag { margin: 0; font-size: 12px; color: var(--muted); overflow-wrap: anywhere; }
.active-task-tag strong { color: var(--accent); }
.task-filter-toggle, .clear-filters { display: none; }
.task-filter-panel { display: grid; gap: 8px; min-width: 0; }
.tag-filter { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
.tag-filter select { flex: 1; min-width: 88px; width: 0; font-size: 12px; }
@media (max-width: 767px), (max-width: 1023px) and (max-height: 500px) {
  .tag-heading { margin: 4px 0 0; padding: 4px; align-items: center; }
  .tag-heading strong { min-width: 0; }
  .tag-heading span { flex: none; }
  .task-filter-toggle, .clear-filters { display: inline-flex; }
  .task-filter-toggle { gap: 4px; padding: 0 8px; }
  .task-filter-toggle[aria-expanded="true"] .icon-svg { transform: rotate(180deg); }
  .task-filter-toggle.applied { color: var(--accent-text); background: var(--accent-soft); }
  .task-filter-panel:not(.open) { display: none; }
  .tag-filter :deep(button), .tag-filter :deep(input), .tag-filter :deep(select) { min-height: var(--mobile-control); border-radius: var(--mobile-radius); }
  .tag-filter :deep(form) { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; }
  .tag-filter :deep(input), .tag-filter :deep(select) { font-size: 16px; }
}
</style>
