<script setup vapor>
import { liveRead } from "./live-read.js";
import { computed, defineVaporAsyncComponent, onBeforeUnmount, onMounted, ref, watch } from "vue";
import Icon from "./Icon.vue";
import TaskDetail from "./TaskDetail.vue";
import TaskSearchModal from "./TaskSearchModal.vue";
import GroupTaskListPanel from "./GroupTaskListPanel.vue";
import { taskDisplayTitle } from "./conversation.js";
import { stopTaskFeedbackMessage } from "./stop-task-state.js";
import { chainTasks } from "../../shared/task-chain";
const GroupTerritoryMap = defineVaporAsyncComponent(() => import("./GroupTerritoryMap.vue"));
const GroupStarMap = defineVaporAsyncComponent(() => import("./GroupStarMap.vue"));
// The group's 工作面板: Voronoi territory map, Stellaris star map, and traditional task list panel.
// Clicking any city/star opens its existing TaskDetail beside the topic chat; clicking a bot's 治所/母星系 filters chat to that bot.
const props = defineProps({
  group: Object,
  members: Array,
  loading: Boolean,
  api: Function,
  csrf: String,
  groupId: String,
  focus: Object,
  artifactFocus: { type: Object, default: null },
  focusedBotId: { type: String, default: "" },
  fullscreen: Boolean,
  mapKind: { type: String, default: "territory" },
  active: { type: Boolean, default: true },
});
const emit = defineEmits([
  "select",
  "select-bot",
  "toggle-fullscreen",
  "exit",
  "title",
  "open",
  "inspect",
  "close",
  "changed",
  "notice",
  "quote-task",
  "open-browser",
  "open-settings",
]);
const selectedKey = computed(() => props.focus || null);
const activeArtifactTarget = computed(() => {
  const target = props.artifactFocus;
  const key = selectedKey.value;
  if (!target || !key) return null;
  if (target.taskId && target.taskId !== key.task) return null;
  if (target.employeeId && target.employeeId !== key.member) return null;
  return target;
});
const workEl = ref(null);
const territoryMounted = ref(!props.focus && props.mapKind === "territory");
const starMounted = ref(!props.focus && props.mapKind === "star");
const selected = ref(null);
const detailLoading = ref(false);
const error = ref("");
const searchOpen = ref(false);
const searchFilter = ref("all");
function openSearch(initial = "all") {
  searchFilter.value = initial || "all";
  searchOpen.value = true;
}
const owned = () => props.members?.some((member) => member.mine && member.id === selectedKey.value?.member);
const searchEntries = computed(() => (props.members || []).flatMap((member) => (member.tasks || []).map((task) => ({ task, memberId: member.id, memberName: member.name }))));
const searchMembers = computed(() => (props.members || []).map((member) => ({ id: member.id, name: member.name })));
const selectedChainTasks = computed(() => {
  if (!selected.value?.chainId) return [];
  const memberTasks = (props.members || []).find((m) => m.id === selectedKey.value?.member)?.tasks || [];
  const merged = new Map(memberTasks.map((t) => [t.id, t]));
  merged.set(selected.value.id, selected.value);
  return chainTasks([...merged.values()], selected.value.chainId);
});
function selectChainTask(taskId) {
  const member = (props.members || []).find((m) => (m.tasks || []).some((t) => t.id === taskId));
  const target = member?.tasks?.find((t) => t.id === taskId);
  open({ id: member?.id || selectedKey.value?.member }, { id: taskId, title: taskDisplayTitle(target || selected.value), text: target?.text || selected.value?.text });
}
let version = 0;
const taskPath = (key) => `/groups/${encodeURIComponent(props.groupId)}/tasks/${encodeURIComponent(key.member)}/${encodeURIComponent(key.task)}`;
const details = liveRead(fetchDetail);
function loadDetail() {
  const key = selectedKey.value;
  return details(key ? taskPath(key) : "");
}
async function fetchDetail(signal) {
  const request = ++version, key = selectedKey.value;
  const current = () => !signal.aborted && version === request && selectedKey.value === key;
  if (!key) { selected.value = null; error.value = ""; detailLoading.value = false; return; }
  detailLoading.value = true; error.value = "";
  try {
    const task = await props.api(taskPath(key), "GET", undefined, { signal, priority: "high" });
    if (current()) { selected.value = task; emit("title", taskDisplayTitle(task)); }
  } catch (e) {
    if (current()) {
      selected.value = null; error.value = e.message;
      if ([403, 404].includes(e.status)) emit("exit", true);
    }
  }
  finally { if (current()) detailLoading.value = false; }
}
function open(member, task) {
  emit("select", { employeeId: member.id, taskId: task.id, title: taskDisplayTitle(task) });
}
async function control(action, text) {
  const key = selectedKey.value;
  const isAttentionAction = action === "approve" || action === "reject" || action === "answer";
  if (!key || !(selected.value?.canControl || (isAttentionAction && selected.value?.canApprove))) return false;
  if (action === "remove" && !confirm("永久删除此任务记录？")) return false;
  if (action === "redispatch" && !confirm("重新派发为新任务？此前外部操作不会回滚。")) return false;
  if (action === "seal" && !confirm("封存此任务？封存后不能再恢复、续做或重新派发，只能查看或删除。")) return false;
  error.value = "";
  try {
    const result = await props.api(taskPath(key), "POST", { action: action === "reject" ? "approve" : action, ...(action === "approve" || action === "reject" ? { approved: action === "approve" } : {}), ...(action === "answer" && text?.assistChoice ? { text: text.text, assistChoice: text.assistChoice } : action === "annotate" ? { review: text } : action === "rename_chain" ? { chainTitle: text } : text ? { text } : {}), ...(action === "redispatch" ? { confirmed: true } : {}), ...(action === "seal" ? { manual: true } : {}) });
    if (action === "stop") {
      emit("notice", stopTaskFeedbackMessage(result));
    }
    if (selectedKey.value === key) {
      if (action === "remove") emit("exit", true);
      else if (action === "redispatch" && result?.id) open({ id: key.member }, { id: result.id, text: selected.value?.text });
      else await loadDetail();
    }
    emit("changed");
    return action === "annotate" ? result : true;
  } catch (e) {
    if (action === "annotate") throw e;
    if (selectedKey.value === key && !e?.aborted) error.value = e?.message || (action === "stop" ? "停止任务失败，请稍后重试" : "操作失败");
    return false;
  }
}
async function onCredentialSubmitted(res) {
  emit(
    "notice",
    res?.mode === "existing"
      ? `已选用密码本凭据「${res.name || ""}」，正在继续任务`
      : `凭据「${res?.name || ""}」已加密存入你的密码本，正在继续任务`,
  );
  await loadDetail();
  emit("changed");
}
async function renameChain({ employeeId, taskId, chainTitle }) {
  if (!props.api || !props.groupId || !employeeId || !taskId) return false;
  await props.api(taskPath({ member: employeeId, task: taskId }), "POST", { action: "rename_chain", chainTitle });
  emit("changed");
  return true;
}
function findLoadedTask(key) {
  if (!key) return null;
  const member = (props.members || []).find((m) => m.id === key.member);
  return member?.tasks?.find((t) => t.id === key.task) || null;
}
async function searchRemote(q, status, memberId, _includeSilent, signal) {
  if (!props.api || !props.groupId) return null;
  const params = new URLSearchParams({ q, status: status || "all" });
  if (memberId) params.set("memberId", memberId);
  return await props.api(`/groups/${encodeURIComponent(props.groupId)}/tasks/search?${params.toString()}`, "GET", undefined, { signal });
}
function selectFromSearch(hit) {
  const memberId = hit.memberId || (props.members || []).find((m) => (m.tasks || []).some((t) => t.id === hit.taskId))?.id || props.members?.[0]?.id;
  if (!memberId) return;
  open({ id: memberId }, { id: hit.taskId, title: hit.title, text: hit.task?.text || hit.title });
}
function handleHeaderClose() {
  if (selectedKey.value) {
    emit("exit");
    return;
  }
  emit("close");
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
  const root = workEl.value;
  if (root?.querySelector?.('[role="menu"], .task-detail.browser-mode, .rename-chain-card')) return true;
  return false;
}
function onGlobalKeydown(event) {
  if (props.active === false || event.defaultPrevented) return;
  if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "k") {
    event.preventDefault();
    searchOpen.value = !searchOpen.value;
  } else if (event.key === "Escape" && !searchOpen.value) {
    if (hasBlockingOverlayOrInput(event)) return;
    if (selectedKey.value) {
      event.preventDefault();
      emit("exit");
    } else if (props.fullscreen) {
      event.preventDefault();
      emit("toggle-fullscreen");
    }
  }
}
watch(
  [selectedKey, () => props.mapKind],
  ([key, kind]) => {
    if (!key) {
      if (kind === "star") starMounted.value = true;
      else if (kind === "territory") territoryMounted.value = true;
    }
  },
  { immediate: true },
);
watch(selectedKey, (key, previous) => {
  if (key?.task !== previous?.task || key?.member !== previous?.member) {
    selected.value = findLoadedTask(key);
  }
  void loadDetail();
}, { immediate: true });
watch(() => props.members, (next, previous) => {
  const key = selectedKey.value;
  if (!key) return;
  const summary = (members) => members?.find(m => m.id === key.member)?.tasks?.find(t => t.id === key.task);
  if (JSON.stringify(summary(next)) !== JSON.stringify(summary(previous))) void loadDetail();
});
watch(() => props.artifactFocus, (next) => {
  const key = selectedKey.value;
  if (!next || !key || (next.taskId && next.taskId !== key.task) || (next.employeeId && next.employeeId !== key.member)) return;
  const outputs = selected.value?.id === key.task ? selected.value.stepOutputs : null;
  const hasTarget = Array.isArray(outputs) && (
    (next.step == null && !next.label)
      ? outputs.length > 0
      : outputs.some((o) => (next.step == null || o?.step === next.step) && (!next.label || o?.label === next.label))
  );
  if (!hasTarget) void loadDetail();
});
onMounted(() => { window.addEventListener("keydown", onGlobalKeydown); });
onBeforeUnmount(() => { details.cancel(); version++; window.removeEventListener("keydown", onGlobalKeydown); });
</script>
<template>
  <aside ref="workEl" class="group-work" :class="{ 'map-main': !selectedKey && mapKind !== 'list', fullscreen: fullscreen && !selectedKey && mapKind !== 'list' }" aria-label="工作面板">
    <template v-if="selectedKey">
      <header class="panel-head">
        <button type="button" class="icon sm" aria-label="返回任务列表" :title="mapKind === 'star' ? '返回星空图' : mapKind === 'list' ? '返回任务面板' : '返回疆域图'" @click="emit('exit')"><Icon name="back" :size="16" /></button>
        <h3>任务详情</h3>
        <button type="button" class="panel-search-btn" title="搜索任务与内容 (Ctrl+K)" aria-label="搜索任务" @click="openSearch()">
          <Icon name="search" :size="13" />
          <span>搜索任务</span>
          <kbd class="shortcut-kbd">Ctrl K</kbd>
        </button>
        <button type="button" class="icon sm" aria-label="关闭任务详情" :title="mapKind === 'star' ? '关闭任务详情，返回星空图' : mapKind === 'list' ? '关闭任务详情，返回任务面板' : '关闭任务详情，返回疆域图'" @click="handleHeaderClose"><Icon name="close" :size="16" /></button>
      </header>
      <div v-if="error" class="banner error" role="alert">
        <span>{{ error }}</span>
        <button type="button" class="sm" :disabled="detailLoading" @click="loadDetail">重试</button>
      </div>
      <div class="panel-scroll detail" :aria-busy="detailLoading">
        <p v-if="detailLoading && !selected" class="panel-empty">正在读取任务…</p>
        <template v-if="selected">
          <p class="panel-empty access-note"><Icon name="lock" :size="12" />{{ selected.canControl ? '你可以操作此任务' : selected.canApprove ? '群成员可审批或回复待处理 · 仅发起人或归属用户可管理任务' : '只读 · 仅任务发起人或热心市民的归属用户可操作' }}<button v-if="owned()" type="button" class="link" @click="emit('open', { employeeId: selectedKey.member, taskId: selectedKey.task })">打开任务会话</button></p>
          <TaskDetail :key="selected.id" :task="selected" :chain-tasks="selectedChainTasks" :employee-id="selectedKey.member" :group-id="groupId" :api="api" :csrf="csrf" :readonly="!selected.canControl" :can-approve="!!selected.canApprove" :act="control" :can-open-browser="true" :can-operate-browser="!!selected.canOperateBrowser" :can-open-all-tabs="owned()" :can-submit-credential="owned() && !!selected.canSubmitCredential" :artifact-target="activeArtifactTarget" :loading-artifacts="detailLoading" @inspect="emit('inspect', { employeeId: selectedKey.member, taskId: selectedKey.task, session: $event })" @select-task="selectChainTask" @quote-task="emit('quote-task', { ...$event, memberId: selectedKey.member })" @open-browser="emit('open-browser', { ...$event, employeeId: selectedKey.member })" @open-settings="emit('open-settings', $event)" @credential-submitted="onCredentialSubmitted" />
        </template>
      </div>
    </template>
    <template v-if="territoryMounted">
      <div v-show="!selectedKey && mapKind === 'territory'" class="map-pane">
        <GroupTerritoryMap
          :group="group"
          :members="members"
          :loading="loading"
          :focused-bot-id="focusedBotId"
          :fullscreen="fullscreen"
          :active="active && !selectedKey && mapKind === 'territory'"
          :rename-chain="renameChain"
          @select-task="emit('select', $event)"
          @select-bot="emit('select-bot', $event)"
          @toggle-fullscreen="emit('toggle-fullscreen')"
          @open-search="searchOpen = true"
          @close="emit('close')"
        />
      </div>
    </template>
    <template v-if="starMounted">
      <div v-show="!selectedKey && mapKind === 'star'" class="map-pane">
        <GroupStarMap
          :group="group"
          :members="members"
          :loading="loading"
          :focused-bot-id="focusedBotId"
          :fullscreen="fullscreen"
          :active="active && !selectedKey && mapKind === 'star'"
          :rename-chain="renameChain"
          @select-task="emit('select', $event)"
          @select-bot="emit('select-bot', $event)"
          @toggle-fullscreen="emit('toggle-fullscreen')"
          @open-search="openSearch()"
          @close="emit('close')"
        />
      </div>
    </template>
    <GroupTaskListPanel
      v-if="!selectedKey && mapKind === 'list'"
      :members="members"
      :loading="loading"
      @select-task="emit('select', $event)"
      @open-search="openSearch($event)"
      @close="emit('close')"
    />
    <TaskSearchModal
      :open="searchOpen"
      :entries="searchEntries"
      :members="searchMembers"
      :search-remote="api && groupId ? searchRemote : undefined"
      :initial-filter="searchFilter"
      @close="searchOpen = false"
      @select="selectFromSearch"
    />
  </aside>
</template>
<style scoped>
.group-work { display: flex; flex-direction: column; flex: none; min-width: 0; min-height: 0; width: clamp(440px, 66%, 1280px); max-width: calc(100% - 340px); border-left: 1px solid var(--border); background: var(--panel-veil, var(--bg)); }
.group-work.map-main.fullscreen { flex: 1; width: 100%; max-width: none; border-left: 0; }
.map-pane { display: flex; flex-direction: column; flex: 1; min-width: 0; min-height: 0; }
.panel-head { display: flex; align-items: center; gap: 8px; flex: none; height: 44px; padding: 0 8px 0 16px; border-bottom: 1px solid var(--border); }
.panel-head h3 { flex: 1; font-size: 13px; }
.panel-search-btn { display: inline-flex; align-items: center; gap: 6px; min-height: 28px; padding: 0 9px; border: 1px solid var(--border); border-radius: 8px; background: var(--surface); color: var(--text-2); font-size: 12px; font-weight: 500; }
.panel-search-btn:hover:not(:disabled) { border-color: var(--border-strong); background: var(--surface-2); color: var(--text); }
.shortcut-kbd { padding: 1px 4px; border: 1px solid var(--border); border-radius: 4px; background: var(--bg); color: var(--muted); font-size: 10px; line-height: 1.2; }
.panel-scroll { flex: 1; min-height: 0; overflow-y: auto; padding: 8px 12px 16px; scrollbar-width: thin; }
.panel-scroll.detail { display: flex; flex-direction: column; padding: 0; }
.panel-empty { display: flex; gap: 8px; padding: 8px 4px; color: var(--muted); font-size: 12px; line-height: 1.55; }
.panel-scroll.detail :deep(.task-detail) { flex: 1 0 auto; padding: 12px 16px 0; min-height: 0; }
.panel-scroll.detail:has(.task-detail.browser-mode) { overflow: hidden; }
.panel-scroll.detail :deep(.task-detail.browser-mode) { flex: 1 1 0; padding: 0; overflow: hidden; }
.panel-scroll.detail :deep(.detail-foot) { position: sticky; bottom: 0; z-index: 1; margin-inline: -16px; padding: 10px 16px max(10px, env(safe-area-inset-bottom, 0px)); background: var(--bg); }
.panel-scroll.detail :deep(.detail-foot:not(:has(button, .hint))) { display: none; }
.access-note { flex: none; align-items: center; margin: 0; padding: 10px 16px 0; }
.panel-scroll.detail:has(.task-detail.browser-mode) .access-note { padding: 8px 16px; border-bottom: 1px solid var(--border); background: var(--surface); }
@media (max-width: 960px) { .shortcut-kbd { display: none; } }
@media (max-width: 767px) { .group-work, .group-work.map-main { position: absolute; z-index: 20; top: 52px; right: 0; bottom: 0; left: 0; width: 100%; max-width: none; border-left: 0; box-shadow: var(--sh-lg); } }
</style>
