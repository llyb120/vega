<script setup vapor>
import { computed, ref } from "vue";
import Icon from "./Icon.vue";
import EmployeeAvatar from "./EmployeeAvatar.vue";
import {
  taskLabel,
  taskTone,
  planProgress,
  shortTime,
  isEnded,
  needsAttention,
  isRunningTask,
  isWaitingTask,
} from "./task-status";
import { taskDisplayTitle } from "./conversation.js";
import { chainEdgeLabel, groupTasksByChain } from "../../shared/task-chain";

// Traditional group 工作面板 (pre-territory-map list & task-chain tree view).
const props = defineProps({
  members: { type: Array, default: () => [] },
  loading: Boolean,
});

const emit = defineEmits(["select-task", "open-search", "close"]);

const filter = ref("all");
const toggledChains = ref(new Map());

const requester = (task) => (task.requester?.kind === "employee" ? `热心市民「${task.requester.name}」` : task.requester?.name || "");
const note = (task) =>
  task.status === "waiting"
    ? task.waiting
    : task.status === "approval"
      ? task.approval
      : task.summary || task.progress?.at(-1)?.text || task.queueReason || "";

const allTasks = computed(() => (props.members || []).flatMap((member) => member.tasks || []));
const runningCount = computed(() => allTasks.value.filter((task) => isRunningTask(task.status)).length);
const attentionCount = computed(() => allTasks.value.filter((task) => needsAttention(task.status)).length);
const waitingCount = computed(() => allTasks.value.filter((task) => isWaitingTask(task.status)).length);
const endedCount = computed(() => allTasks.value.filter((task) => isEnded(task.status)).length);

const filteredMembers = computed(() =>
  (props.members || []).map((member) => {
    const all = member.tasks || [];
    const visible = all.filter(
      (task) =>
        filter.value === "all" ||
        (filter.value === "active" && isRunningTask(task.status)) ||
        (filter.value === "attention" && needsAttention(task.status)) ||
        (filter.value === "waiting" && isWaitingTask(task.status)) ||
        (filter.value === "ended" && isEnded(task.status)),
    );
    return { ...member, tasks: visible, grouped: groupTasksByChain(visible, all) };
  }),
);

const isExpanded = (group) =>
  toggledChains.value.has(group.chainId)
    ? toggledChains.value.get(group.chainId)
    : group.hasActive || group.hasAttention;

function toggleChain(chainId, current) {
  const next = new Map(toggledChains.value);
  next.set(chainId, !current);
  toggledChains.value = next;
}

const edgeText = (node) => {
  const label = chainEdgeLabel(node.edgeKind);
  if (!label) return "";
  return node.retryOfSeq ? `${label} #${node.retryOfSeq}` : label;
};

function open(member, task) {
  emit("select-task", { employeeId: member.id, taskId: task.id, title: taskDisplayTitle(task) });
}
</script>

<template>
  <div class="classic-task-panel">
    <header class="panel-head">
      <h3>工作面板</h3>
      <button type="button" class="panel-search-btn" title="搜索任务与内容 (Ctrl+K)" aria-label="搜索任务" @click="emit('open-search', filter)">
        <Icon name="search" :size="13" />
        <span>搜索任务</span>
        <kbd class="shortcut-kbd">Ctrl K</kbd>
      </button>
      <button type="button" class="icon sm" aria-label="收起工作面板" title="收起工作面板" @click="emit('close')">
        <Icon name="close" :size="16" />
      </button>
    </header>
    <div class="panel-scroll">
      <div v-if="allTasks.length" class="work-filters" role="tablist" aria-label="任务筛选">
        <button type="button" role="tab" :aria-selected="filter === 'all'" @click="filter = 'all'">全部<span>{{ allTasks.length }}</span></button>
        <button type="button" role="tab" :aria-selected="filter === 'active'" @click="filter = 'active'">进行中<span>{{ runningCount }}</span></button>
        <button type="button" role="tab" :aria-selected="filter === 'attention'" @click="filter = 'attention'">待我处理<span>{{ attentionCount }}</span></button>
        <button type="button" role="tab" :aria-selected="filter === 'waiting'" @click="filter = 'waiting'">等待中<span>{{ waitingCount }}</span></button>
        <button type="button" role="tab" :aria-selected="filter === 'ended'" @click="filter = 'ended'">已结束<span>{{ endedCount }}</span></button>
      </div>
      <p v-if="loading && !members?.length" class="panel-empty"><span class="spinner" aria-hidden="true"></span>加载中…</p>
      <p v-else-if="!members?.length" class="panel-empty">群里还没有热心市民。</p>
      <section v-for="member in filteredMembers" :key="member.id" class="member-section">
        <h4>
          <span class="member-avatar"><EmployeeAvatar :employee-id="member.id" :name="member.name" :avatar="member.avatar" /></span>
          <span class="member-name truncate">{{ member.name }}</span>
          <small v-if="member.mine">我的</small>
          <span class="count">{{ member.tasks.length }}</span>
        </h4>
        <p v-if="!member.tasks.length" class="panel-empty">
          {{ filter === 'active' ? '当前没有进行中的任务。' : filter === 'attention' ? '当前没有需要你处理的任务。' : filter === 'waiting' ? '当前没有等待中的任务。' : filter === 'ended' ? '还没有已结束的任务。' : '还没有群里发起的任务。' }}
        </p>
        <div v-else class="task-grid">
          <template v-for="group in member.grouped" :key="group.kind === 'single' ? group.task.id : group.chainId">
            <button
              v-if="group.kind === 'single'"
              type="button"
              class="task-row"
              :class="[taskTone(group.task.status), { ended: isEnded(group.task.status), attention: needsAttention(group.task.status) }]"
              :data-task-id="group.task.id"
              :title="group.task.text"
              @click="open(member, group.task)"
            >
              <span class="task-row-head">
                <span class="task-state"><i class="state-dot" aria-hidden="true"></i>{{ taskLabel(group.task.status) }}</span>
                <time>{{ shortTime(group.task.finishedAt || group.task.createdAt) }}</time>
              </span>
              <strong>{{ group.task.chainTitle || taskDisplayTitle(group.task) }}</strong>
              <span v-if="note(group.task)" class="task-row-note">{{ note(group.task) }}</span>
              <span class="task-row-foot">
                <span class="task-row-meta">{{ requester(group.task) }} 发起</span>
                <span v-if="!isEnded(group.task.status) && planProgress(group.task.plan)" class="task-step-count">{{ planProgress(group.task.plan).done }}/{{ planProgress(group.task.plan).total }}</span>
              </span>
              <span
                v-if="!isEnded(group.task.status) && planProgress(group.task.plan)"
                class="mini-progress"
                :title="`计划 ${planProgress(group.task.plan).done}/${planProgress(group.task.plan).total}`"
              ><span :style="{ width: planProgress(group.task.plan).percent + '%' }"></span></span>
            </button>
            <div v-else class="group-chain-card" :class="{ attention: group.hasAttention }">
              <button type="button" class="group-chain-head" :aria-expanded="isExpanded(group)" @click="toggleChain(group.chainId, isExpanded(group))">
                <span class="chain-head-title">
                  <span :class="['state-dot', taskTone(group.headTask.status)]" aria-hidden="true"></span>
                  <strong>{{ group.chainTitle || taskDisplayTitle(group.headTask) }}</strong>
                </span>
                <span class="chain-head-meta">
                  <span class="chain-pill-tag">任务链 · {{ group.count }} 节点<template v-if="group.branched"> · {{ group.branchCount }} 分支</template></span>
                  <Icon :name="isExpanded(group) ? 'down' : 'right'" :size="13" />
                </span>
              </button>
              <div v-if="isExpanded(group)" class="group-chain-nodes">
                <div v-for="node in group.nodes" :key="node.id" class="chain-node-row" :class="{ cancelled: node.task?.status === 'cancelled', missing: node.missing }">
                  <span v-if="node.depth > 0" class="chain-indent" aria-hidden="true">
                    <span v-for="(openGuide, gi) in node.guides" :key="gi" class="guide" :class="{ open: openGuide }"></span>
                    <span class="branch-join" :class="{ last: node.isLast }"></span>
                  </span>
                  <button v-if="!node.missing" type="button" class="chain-node-item" :data-task-id="node.id" :title="node.task.text" @click="open(member, node.task)">
                    <span :class="['state-dot', taskTone(node.task.status)]" aria-hidden="true"></span>
                    <span v-if="node.task.chainSeq" class="chain-seq">#{{ node.task.chainSeq }}</span>
                    <span v-if="edgeText(node)" class="chain-edge" :class="node.edgeKind">{{ edgeText(node) }}</span>
                    <span class="chain-node-title">{{ taskDisplayTitle(node.task) }}</span>
                    <span class="chain-node-status">{{ taskLabel(node.task.status) }}</span>
                  </button>
                  <span v-else class="chain-missing-node">已删除的前置任务</span>
                </div>
              </div>
            </div>
          </template>
        </div>
        <p v-if="(filter === 'all' || filter === 'ended') && member.endedHidden" class="panel-empty">
          更早结束的 {{ member.endedHidden }} 个任务未显示。<button type="button" class="link" @click="emit('open-search', filter)">搜索全部任务</button>
        </p>
      </section>
    </div>
  </div>
</template>

<style scoped>
.classic-task-panel {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
  min-height: 0;
}
.panel-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
  height: 44px;
  padding: 0 8px 0 16px;
  border-bottom: 1px solid var(--border);
}
.panel-head h3 {
  flex: 1;
  min-width: 0;
  font-size: 13px;
}
.panel-search-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 28px;
  padding: 0 9px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--surface);
  color: var(--text-2);
  font-size: 12px;
  font-weight: 500;
}
.panel-search-btn:hover:not(:disabled) {
  border-color: var(--border-strong);
  background: var(--surface-2);
  color: var(--text);
}
.shortcut-kbd {
  padding: 1px 4px;
  border: 1px solid var(--border);
  border-radius: 4px;
  background: var(--bg);
  color: var(--muted);
  font-size: 10px;
  line-height: 1.2;
}
.panel-scroll {
  flex: 1;
  min-width: 0;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 8px 12px 16px;
  scrollbar-width: thin;
}
.work-filters {
  display: flex;
  align-items: center;
  gap: 2px;
  margin: 0 0 8px;
  padding: 3px;
  border-radius: var(--r-md);
  background: var(--surface-2);
  overflow-x: auto;
  scrollbar-width: none;
}
.work-filters button {
  flex: 1 0 auto;
  min-width: 0;
  justify-content: center;
  gap: 3px;
  min-height: 26px;
  padding: 0 5px;
  border: 0;
  border-radius: calc(var(--r-md) - 2px);
  background: transparent;
  color: var(--muted);
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
}
.work-filters button span {
  font-size: 11px;
  opacity: 0.75;
  font-variant-numeric: tabular-nums;
}
.work-filters button[aria-selected="true"] {
  background: var(--surface);
  color: var(--text);
  box-shadow: var(--sh-sm);
}
.member-section {
  min-width: 0;
}
.member-section h4 {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 10px 2px 8px;
  color: var(--text-2);
  font-size: 12px;
  min-width: 0;
}
.member-name {
  min-width: 0;
}
.member-section h4 small {
  flex: none;
  color: var(--muted);
  font-weight: 400;
}
.member-section h4 .count {
  flex: none;
  margin-left: auto;
}
.member-avatar {
  display: inline-grid;
  flex: none;
  width: 22px;
  height: 22px;
}
.task-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(220px, 100%), 1fr));
  gap: 8px;
  min-width: 0;
}
.task-row {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  justify-content: flex-start;
  gap: 6px;
  width: 100%;
  height: auto;
  min-width: 0;
  padding: 10px 11px;
  border: 1px solid var(--border);
  border-radius: var(--r-lg, 10px);
  background: var(--surface);
  font-weight: 400;
  text-align: left;
  white-space: normal;
  overflow-wrap: anywhere;
  transition: border-color 0.14s, box-shadow 0.14s;
}
.task-row:hover:not(:disabled) {
  border-color: var(--accent);
  background: var(--card-surface-hover, var(--surface));
  box-shadow: var(--sh-sm);
}
.task-row.attention {
  grid-column: 1 / -1;
  border-color: var(--warn-border, var(--border));
  border-left: 3px solid var(--warn);
  background: color-mix(in srgb, var(--warn) 4%, var(--surface));
}
.task-row.info {
  border-left: 3px solid var(--accent);
}
.task-row.danger {
  border-left: 3px solid var(--danger);
}
.task-row.ended {
  background: color-mix(in srgb, var(--surface) 76%, var(--bg));
}
.task-row.ended:hover:not(:disabled) {
  background: var(--surface);
}
.task-row-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}
.task-state {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  font-weight: 600;
  color: var(--text-2);
}
.state-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--muted);
  flex: none;
}
.task-row.info .task-state { color: var(--accent-text); }
.task-row.info .state-dot { background: var(--accent); }
.task-row.warn .task-state { color: var(--warn); }
.task-row.warn .state-dot { background: var(--warn); }
.task-row.ok .task-state { color: var(--muted); font-weight: 500; }
.task-row.ok .state-dot { background: var(--ok); opacity: 0.75; }
.task-row.danger .task-state { color: var(--danger); }
.task-row.danger .state-dot { background: var(--danger); }
.task-row time,
.task-row-meta {
  color: var(--muted);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
.task-row strong {
  display: -webkit-box;
  overflow: hidden;
  color: var(--text);
  font-size: 12.5px;
  font-weight: 500;
  line-height: 1.45;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow-wrap: anywhere;
  word-break: break-word;
}
.task-row.ended strong {
  color: var(--text-2);
}
.task-row-note {
  display: -webkit-box;
  overflow: hidden;
  color: var(--muted);
  font-size: 11.5px;
  line-height: 1.45;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow-wrap: anywhere;
  word-break: break-word;
}
.task-row.ended .task-row-note {
  -webkit-line-clamp: 1;
  opacity: 0.88;
}
.task-row-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  margin-top: auto;
  padding-top: 2px;
  min-width: 0;
}
.task-row-meta {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.task-step-count {
  flex: none;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--surface-2);
  color: var(--muted);
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
}
.mini-progress {
  display: block;
  height: 2px;
  overflow: hidden;
  border-radius: 2px;
  background: var(--surface-3);
}
.mini-progress span {
  display: block;
  height: 100%;
  border-radius: 2px;
  background: var(--accent);
}
.panel-empty {
  display: flex;
  gap: 8px;
  padding: 8px 4px;
  color: var(--muted);
  font-size: 12px;
  line-height: 1.55;
}
.group-chain-card {
  grid-column: 1 / -1;
  min-width: 0;
  border: 1px solid var(--border);
  border-radius: var(--r-lg, 10px);
  background: var(--surface);
  overflow: hidden;
}
.group-chain-card.attention {
  border-color: var(--warn-border, var(--border));
}
.group-chain-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  height: auto;
  padding: 8px 10px;
  border: 0;
  border-radius: 0;
  background: var(--surface-2);
  text-align: left;
  white-space: normal;
}
.group-chain-head:hover:not(:disabled) {
  background: var(--surface-3);
}
.chain-head-title {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1;
}
.chain-head-title strong {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12.5px;
  font-weight: 500;
  color: var(--text);
}
.chain-head-meta {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: none;
  color: var(--muted);
}
.chain-pill-tag {
  padding: 0 6px;
  border-radius: 999px;
  background: var(--accent-soft);
  color: var(--accent-text);
  font-size: 10.5px;
  font-weight: 500;
}
.group-chain-nodes {
  padding: 4px 6px 6px;
  border-top: 1px solid var(--border);
}
.chain-node-row {
  display: flex;
  align-items: stretch;
  min-width: 0;
}
.chain-node-row.cancelled .chain-node-item {
  opacity: 0.66;
}
/* Match the task tab and work panel: deep decorative guides can shrink. */
.chain-indent {
  display: flex;
  flex: 0 1 auto;
  min-width: 0;
  max-width: min(26%, 140px);
}
.guide {
  position: relative;
  flex: 0 1 14px;
  width: 14px;
  min-width: 0;
}
.guide.open::before {
  content: "";
  position: absolute;
  top: 0;
  bottom: 0;
  left: 50%;
  border-left: 1.5px solid var(--border-strong);
}
.branch-join {
  position: relative;
  flex: none;
  width: 14px;
}
.branch-join::before {
  content: "";
  position: absolute;
  top: 0;
  bottom: 0;
  left: 6px;
  border-left: 1.5px solid var(--border-strong);
}
.branch-join.last::before {
  bottom: 50%;
}
.branch-join::after {
  content: "";
  position: absolute;
  top: 50%;
  left: 6px;
  right: 2px;
  border-top: 1.5px solid var(--border-strong);
}
.chain-node-item {
  display: flex;
  align-items: center;
  gap: 5px;
  flex: 1;
  min-width: 0;
  height: auto;
  min-height: 26px;
  padding: 4px 6px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--text-2);
  font-size: 12px;
  font-weight: 400;
  text-align: left;
}
.chain-node-item:hover:not(:disabled) {
  background: var(--surface-2);
  color: var(--text);
}
.chain-seq {
  flex: none;
  color: var(--muted);
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.chain-edge {
  flex: none;
  padding: 0 4px;
  border-radius: 4px;
  background: var(--surface-3);
  color: var(--text-2);
  font-size: 10px;
  font-weight: 500;
}
.chain-edge.follow_up {
  background: var(--accent-soft);
  color: var(--accent-text);
}
.chain-edge.retry {
  background: var(--warn-soft);
  color: var(--warn);
}
.chain-node-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.chain-node-status {
  flex: none;
  color: var(--muted);
  font-size: 11px;
}
.chain-missing-node {
  padding: 4px 6px;
  color: var(--muted);
  font-size: 11px;
  font-style: italic;
}
.state-dot.info { background: var(--accent); }
.state-dot.warn { background: var(--warn); }
.state-dot.ok { background: var(--ok); }
.state-dot.danger { background: var(--danger); }
@media (max-width: 960px) {
  .shortcut-kbd {
    display: none;
  }
}
</style>
