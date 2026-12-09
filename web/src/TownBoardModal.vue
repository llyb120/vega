<script setup vapor>
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import Icon from "./Icon.vue";
import EmployeeAvatar from "./EmployeeAvatar.vue";
import { theme } from "./theme.js";
import {
  TOWN_EMOTE_GLYPHS,
  formatRelativeAge,
} from "./town-ui.js";
import { taskDisplayTitle } from "./conversation.js";
import { taskLabel, taskTone, needsAttention, isEnded, shortTime } from "./task-status";
import { chainEdgeLabel, groupTasksByChain } from "../../shared/task-chain";

const props = defineProps({
  api: Function,
  groupId: String,
  employees: { type: Array, default: () => [] },
  workMembers: { type: Array, default: () => [] },
  trophies: { type: Array, default: () => [] },
  latestBoardReactions: Object,
  initialAssigneeIds: { type: Array, default: () => [] },
  initialPrompt: { type: String, default: "" },
  readonly: Boolean,
});

const emit = defineEmits([
  "close",
  "open-task",
  "posted",
  "trophy-claimed",
  "notice",
]);

const boardText = ref(props.initialPrompt || "");
const selectedAssignees = ref([...(props.initialAssigneeIds || [])]);
const posting = ref(false);
const error = ref("");
const claimingTaskIds = ref(new Set());
const showAllEnded = ref(false);
const toggledDoneChains = ref(new Map());

watch(() => props.initialPrompt, (val) => {
  if (val) boardText.value = val;
});
watch(() => props.initialAssigneeIds, (ids) => {
  if (ids?.length) selectedAssignees.value = [...ids];
});

const empMap = computed(() => new Map((props.employees || []).map((e) => [e.id, e])));
const awakeEmployees = computed(() => (props.employees || []).filter((e) => !e.sleeping));
const claimedTaskIds = computed(() => new Set((props.trophies || []).map((t) => t.taskId).filter(Boolean)));

const allGroupTasks = computed(() => {
  const out = [];
  for (const member of props.workMembers || []) {
    for (const task of member.tasks || []) {
      out.push({
        ...task,
        employeeId: member.id,
        employeeName: member.name || empMap.value.get(member.id)?.name || "成员",
        employeeAvatar: member.avatar || empMap.value.get(member.id)?.avatar || "",
        displayTitle: taskDisplayTitle(task),
      });
    }
  }
  const rank = (t) => (needsAttention(t.status) ? 0 : !isEnded(t.status) ? 1 : 2);
  return out.sort((a, b) => rank(a) - rank(b) || (b.finishedAt || b.createdAt || 0) - (a.finishedAt || a.createdAt || 0));
});

const activeRealTasks = computed(() => allGroupTasks.value.filter((t) => !isEnded(t.status)));
const endedRealTasks = computed(() => allGroupTasks.value.filter((t) => isEnded(t.status)));
const endedGroupedTasks = computed(() => {
  // Group ended tasks by (employeeId + chainId) so follow-ups/retries of the same requirement collapse cleanly.
  const byMember = new Map();
  for (const task of endedRealTasks.value) {
    let list = byMember.get(task.employeeId);
    if (!list) byMember.set(task.employeeId, list = []);
    list.push(task);
  }
  const allByMember = new Map();
  for (const task of allGroupTasks.value) {
    let list = allByMember.get(task.employeeId);
    if (!list) allByMember.set(task.employeeId, list = []);
    list.push(task);
  }
  const groups = [];
  for (const [memberId, list] of byMember.entries()) {
    for (const group of groupTasksByChain(list, allByMember.get(memberId) || list)) {
      const head = group.kind === "single" ? group.task : group.headTask;
      groups.push({
        ...group,
        key: group.kind === "single" ? `done-${memberId}:${group.task.id}` : `done-chain-${memberId}:${group.chainId}`,
        employeeId: memberId,
        employeeName: head.employeeName,
        employeeAvatar: head.employeeAvatar,
        sortAt: head.finishedAt || head.createdAt || 0,
      });
    }
  }
  return groups.sort((a, b) => b.sortAt - a.sortAt);
});
const visibleEndedGroups = computed(() =>
  showAllEnded.value ? endedGroupedTasks.value : endedGroupedTasks.value.slice(0, 12),
);
const urgentTaskCount = computed(() => activeRealTasks.value.filter((t) => needsAttention(t.status)).length);

function isDoneChainExpanded(key) {
  return Boolean(toggledDoneChains.value.get(key));
}
function toggleDoneChain(key) {
  const next = new Map(toggledDoneChains.value);
  next.set(key, !next.get(key));
  toggledDoneChains.value = next;
}
function doneEdgeText(node) {
  const label = chainEdgeLabel(node.edgeKind);
  if (!label) return "";
  return node.retryOfSeq ? `${label} #${node.retryOfSeq}` : label;
}

function toggleAssignee(id) {
  selectedAssignees.value = selectedAssignees.value.includes(id)
    ? selectedAssignees.value.filter((x) => x !== id)
    : [...selectedAssignees.value, id];
}

async function submitTaskOrder() {
  if (props.readonly || posting.value || !boardText.value.trim()) return;
  posting.value = true;
  error.value = "";
  try {
    const payload = {
      text: boardText.value.trim(),
      ...(selectedAssignees.value.length ? { targetEmployeeIds: selectedAssignees.value } : {}),
    };
    const res = await props.api(`/groups/${encodeURIComponent(props.groupId)}/town/board-post`, "POST", payload);
    boardText.value = "";
    selectedAssignees.value = [];
    emit("posted", res);
    emit("notice", payload.targetEmployeeIds?.length ? "任务已直派给指定同事" : "任务已发布至看板，团队正自动认领");
  } catch (e) {
    error.value = e?.message || "发布任务失败";
  } finally {
    posting.value = false;
  }
}

async function claimTaskTrophy(task) {
  if (props.readonly || claimedTaskIds.value.has(task.id) || claimingTaskIds.value.has(task.id)) return;
  const next = new Set(claimingTaskIds.value);
  next.add(task.id);
  claimingTaskIds.value = next;
  error.value = "";
  try {
    const trophy = await props.api(`/groups/${encodeURIComponent(props.groupId)}/town/trophies`, "POST", {
      taskId: task.id,
    });
    emit("trophy-claimed", trophy);
    emit("notice", `🏆 「${trophy.title}」已陈列进工作室荣誉架`);
  } catch (e) {
    error.value = e?.message || "留念保存失败";
  } finally {
    const after = new Set(claimingTaskIds.value);
    after.delete(task.id);
    claimingTaskIds.value = after;
  }
}

const isCoarsePointer =
  typeof window !== "undefined"
  && typeof window.matchMedia === "function"
  && window.matchMedia("(pointer: coarse)").matches;
const boardPlaceholder = isCoarsePointer
  ? "描述真实任务需求… 不选人将自动匹配最合适的同事；选中下方成员或 @名字 可零延迟直派"
  : "描述真实任务需求… 不选人将自动匹配最合适的同事；选中下方成员或 @名字 可零延迟直派（Ctrl+Enter 发布）";

function onBoardKeydown(e) {
  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
    e.preventDefault();
    void submitTaskOrder();
  }
}

function onGlobalKeydown(e) {
  if (e.key === "Escape") {
    if (typeof document !== "undefined" && document.querySelector(".town-task-backdrop, .vega-lightbox")) return;
    e.preventDefault();
    e.stopPropagation();
    emit("close");
  }
}

onMounted(() => window.addEventListener("keydown", onGlobalKeydown, true));
onBeforeUnmount(() => window.removeEventListener("keydown", onGlobalKeydown, true));
</script>

<template>
  <div class="town-modal-backdrop" :data-town-theme="theme === 'ink-dark' ? 'dark' : 'light'" role="presentation" @click.self="emit('close')">
    <section class="board-modal" role="dialog" aria-modal="true" aria-label="真实任务看板">
      <header class="board-header">
        <div class="board-title">
          <span class="board-emblem" aria-hidden="true">📋</span>
          <div>
            <div class="title-line">
              <h2>真实任务看板</h2>
              <span v-if="urgentTaskCount" class="head-badge alert">{{ urgentTaskCount }} 待处理</span>
              <span v-else-if="activeRealTasks.length" class="head-badge">{{ activeRealTasks.length }} 进行中</span>
            </div>
            <p>发群任务走智能自动接单或 @ 直派，实时查看同事响应、急报/进行中/已完成交付，一键留念入荣誉架。</p>
          </div>
        </div>
        <button type="button" class="glass-close-btn" aria-label="关闭任务看板" title="关闭 (Esc)" @click="emit('close')">
          <Icon name="close" :size="15" />
        </button>
      </header>

      <p v-if="error" class="board-error" role="alert">{{ error }}</p>

      <div class="board-body">
        <!-- Live Board Reactions Strip -->
        <section v-if="latestBoardReactions?.items?.length" class="reactions-strip" aria-live="polite">
          <div class="reactions-head">
            <span>📌 看板认领实况</span>
            <small :title="latestBoardReactions.promptExcerpt">{{ latestBoardReactions.phase === "routed" ? "分单完成" : "团队正在评估…" }} · {{ latestBoardReactions.promptExcerpt }}</small>
          </div>
          <div class="reactions-list">
            <div
              v-for="item in latestBoardReactions.items"
              :key="item.employeeId + '-' + item.stateVersion"
              class="reaction-chip"
              :class="{ picked: item.picked }"
            >
              <span class="reaction-emote" aria-hidden="true">{{ TOWN_EMOTE_GLYPHS[item.emote] || "✨" }}</span>
              <strong>{{ item.employeeName }}</strong>
              <span v-if="item.picked" class="picked-tag">已认领</span>
              <span v-if="item.comment" class="reaction-quote">「{{ item.comment }}」</span>
            </div>
          </div>
        </section>

        <form v-if="!readonly" class="glass-composer" @submit.prevent="submitTaskOrder">
          <div class="composer-head">
            <h3>发布新任务</h3>
            <span class="route-hint">
              {{ selectedAssignees.length ? `直派模式：已指定 ${selectedAssignees.length} 位同事` : "默认：按群公告与智能路由自动接单" }}
            </span>
          </div>
          <textarea
            v-model="boardText"
            rows="3"
            maxlength="4000"
            :placeholder="boardPlaceholder"
            @keydown="onBoardKeydown"
          ></textarea>
          <div class="assignee-bar">
            <span class="assignee-label">指派成员：</span>
            <button
              type="button"
              class="chip-btn"
              :class="{ active: !selectedAssignees.length }"
              @click="selectedAssignees = []"
            >
              ✨ 自动分单
            </button>
            <button
              v-for="emp in awakeEmployees"
              :key="emp.id"
              type="button"
              class="chip-btn"
              :class="{ active: selectedAssignees.includes(emp.id) }"
              @click="toggleAssignee(emp.id)"
            >
              <span class="chip-ava"><EmployeeAvatar :employee-id="emp.id" :name="emp.name" :avatar="emp.avatar" /></span>
              <span class="chip-name">{{ emp.name }}</span>
            </button>
          </div>
          <div class="composer-foot">
            <small>同步写入群聊主时间线，所有认领与交付完整留存。</small>
            <button type="submit" class="primary-submit-btn" :disabled="posting || !boardText.trim()">
              {{ posting ? "正在发布…" : "发布任务" }}
            </button>
          </div>
        </form>

        <section class="quest-section">
          <h3 class="section-title">进行中与急报 ({{ activeRealTasks.length }})</h3>
          <p v-if="!activeRealTasks.length" class="board-empty">当前没有正在执行的任务，随时在上方发布新需求让团队接单。</p>
          <div v-else class="real-task-grid">
            <article
              v-for="task in activeRealTasks"
              :key="task.employeeId + ':' + task.id"
              class="task-slip"
              :class="{ urgent: needsAttention(task.status) }"
              @click="emit('open-task', { employeeId: task.employeeId, taskId: task.id, title: task.displayTitle })"
            >
              <div class="slip-top">
                <span class="slip-actor">
                  <span class="chip-ava"><EmployeeAvatar :employee-id="task.employeeId" :name="task.employeeName" :avatar="task.employeeAvatar" /></span>
                  <strong>{{ task.employeeName }}</strong>
                </span>
                <span class="slip-status" :class="'tone-' + taskTone(task.status)">
                  <template v-if="needsAttention(task.status)">[!] </template>{{ taskLabel(task.status) }}
                </span>
              </div>
              <p class="slip-title" :title="task.displayTitle">{{ task.displayTitle }}</p>
              <div class="slip-foot">
                <span>{{ formatRelativeAge(task.finishedAt || task.createdAt) }}</span>
                <span class="slip-action">{{ needsAttention(task.status) ? "立即处理 →" : "查看详情 →" }}</span>
              </div>
            </article>
          </div>
        </section>

        <section v-if="endedGroupedTasks.length" class="quest-section">
          <div class="section-head">
            <h3 class="section-title">近期已结束 ({{ endedRealTasks.length }}，已完成可一键留念入荣誉架)</h3>
            <button
              v-if="endedGroupedTasks.length > 12"
              type="button"
              class="done-more-btn"
              @click="showAllEnded = !showAllEnded"
            >
              {{ showAllEnded ? "收起" : `展开全部 (${endedGroupedTasks.length})` }}
            </button>
          </div>
          <div class="done-list">
            <template v-for="group in visibleEndedGroups" :key="group.key">
              <div v-if="group.kind === 'single'" class="done-row">
                <button
                  type="button"
                  class="done-main"
                  :title="group.task.employeeName + ' · ' + group.task.displayTitle"
                  @click="emit('open-task', { employeeId: group.task.employeeId, taskId: group.task.id, title: group.task.displayTitle })"
                >
                  <span class="chip-ava"><EmployeeAvatar :employee-id="group.task.employeeId" :name="group.task.employeeName" :avatar="group.task.employeeAvatar" /></span>
                  <span class="done-status" :class="'tone-' + taskTone(group.task.status)">{{ taskLabel(group.task.status) }}</span>
                  <span class="done-text truncate"><strong>{{ group.task.employeeName }}</strong> · {{ group.task.chainTitle || group.task.displayTitle }}</span>
                  <time class="done-time">{{ shortTime(group.task.finishedAt || group.task.createdAt) }}</time>
                </button>
                <button
                  v-if="(group.task.status === 'done' || group.task.status === 'sealed') && !readonly"
                  type="button"
                  class="trophy-claim-btn"
                  :class="{ claimed: claimedTaskIds.has(group.task.id) }"
                  :disabled="claimedTaskIds.has(group.task.id) || claimingTaskIds.has(group.task.id)"
                  @click="claimTaskTrophy(group.task)"
                >
                  {{ claimedTaskIds.has(group.task.id) ? "🏆 已入架" : claimingTaskIds.has(group.task.id) ? "镌刻中…" : "🏆 留念" }}
                </button>
              </div>
              <div v-else class="done-chain-card">
                <div class="done-row done-chain-row">
                  <button
                    type="button"
                    class="done-main"
                    :aria-expanded="isDoneChainExpanded(group.key)"
                    :title="group.employeeName + ' · ' + (group.chainTitle || group.headTask.displayTitle)"
                    @click="toggleDoneChain(group.key)"
                  >
                    <span class="chip-ava"><EmployeeAvatar :employee-id="group.employeeId" :name="group.employeeName" :avatar="group.employeeAvatar" /></span>
                    <span class="done-status" :class="'tone-' + taskTone(group.headTask.status)">{{ taskLabel(group.headTask.status) }}</span>
                    <span class="done-text truncate"><strong>{{ group.employeeName }}</strong> · {{ group.chainTitle || group.headTask.displayTitle }}</span>
                    <span class="done-chain-pill">任务链 · {{ group.count }} 节点</span>
                    <time class="done-time">{{ shortTime(group.headTask.finishedAt || group.headTask.createdAt) }}</time>
                    <Icon :name="isDoneChainExpanded(group.key) ? 'down' : 'right'" :size="13" />
                  </button>
                </div>
                <div v-if="isDoneChainExpanded(group.key)" class="done-chain-nodes">
                  <div v-for="node in group.nodes" :key="node.id" class="done-chain-node-row">
                    <template v-if="!node.missing && node.task">
                      <button
                        type="button"
                        class="done-chain-node-main"
                        :title="node.task.displayTitle"
                        @click="emit('open-task', { employeeId: node.task.employeeId, taskId: node.task.id, title: node.task.displayTitle })"
                      >
                        <span v-if="node.task.chainSeq" class="done-node-seq">#{{ node.task.chainSeq }}</span>
                        <span v-if="doneEdgeText(node)" class="done-node-edge">{{ doneEdgeText(node) }}</span>
                        <span class="done-node-title truncate">{{ node.task.displayTitle }}</span>
                        <span class="done-status" :class="'tone-' + taskTone(node.task.status)">{{ taskLabel(node.task.status) }}</span>
                        <time class="done-time">{{ shortTime(node.task.finishedAt || node.task.createdAt) }}</time>
                      </button>
                      <button
                        v-if="(node.task.status === 'done' || node.task.status === 'sealed') && !readonly"
                        type="button"
                        class="trophy-claim-btn"
                        :class="{ claimed: claimedTaskIds.has(node.task.id) }"
                        :disabled="claimedTaskIds.has(node.task.id) || claimingTaskIds.has(node.task.id)"
                        @click="claimTaskTrophy(node.task)"
                      >
                        {{ claimedTaskIds.has(node.task.id) ? "🏆 已入架" : claimingTaskIds.has(node.task.id) ? "镌刻中…" : "🏆 留念" }}
                      </button>
                    </template>
                    <span v-else class="done-chain-missing">已删除的前置任务</span>
                  </div>
                </div>
              </div>
            </template>
          </div>
        </section>
      </div>
    </section>
  </div>
</template>

<style scoped>
.town-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 60;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  place-items: center;
  padding: 18px;
  background: rgba(15, 23, 42, 0.36);
  backdrop-filter: blur(10px);
}
.town-modal-backdrop[data-town-theme="dark"] {
  background: rgba(5, 8, 18, 0.64);
}
.board-modal {
  display: flex;
  flex-direction: column;
  width: min(880px, 100%);
  max-width: 100%;
  min-width: 0;
  max-height: min(88vh, 790px);
  overflow: hidden;
  border: 1px solid rgba(15, 23, 42, 0.1);
  border-radius: 18px;
  background: rgba(255, 255, 255, 0.95);
  color: #15181e;
  box-shadow: 0 24px 68px rgba(15, 23, 42, 0.2), 0 4px 16px rgba(15, 23, 42, 0.06);
  backdrop-filter: blur(14px) saturate(140%);
}
.board-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  flex: none;
  min-width: 0;
  padding: 16px 20px 14px;
  border-bottom: 1px solid rgba(15, 23, 42, 0.08);
  background: rgba(248, 250, 252, 0.88);
}
.board-title {
  display: flex;
  align-items: center;
  gap: 12px;
  flex: 1;
  min-width: 0;
}
.board-title > div {
  flex: 1;
  min-width: 0;
}
.title-line {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}
.head-badge {
  padding: 2px 8px;
  border-radius: 999px;
  background: rgba(40, 96, 225, 0.1);
  color: #1c4cbc;
  font-size: 11px;
  font-weight: 600;
}
.head-badge.alert {
  background: #dc2626;
  color: #ffffff;
}
.board-emblem {
  display: grid;
  place-items: center;
  width: 40px;
  height: 40px;
  border: 1px solid rgba(40, 96, 225, 0.2);
  border-radius: 12px;
  background: linear-gradient(135deg, rgba(235, 241, 255, 0.96) 0%, rgba(245, 248, 255, 0.98) 100%);
  font-size: 20px;
  flex: none;
}
.board-header h2 {
  margin: 0;
  font-size: 16.5px;
  font-weight: 700;
  letter-spacing: -0.01em;
  color: #15181e;
}
.board-header p {
  margin: 3px 0 0;
  font-size: 12px;
  color: #64748b;
  overflow-wrap: anywhere;
}
.glass-close-btn {
  display: inline-grid;
  place-items: center;
  flex: none;
  width: 30px;
  height: 30px;
  min-height: 30px;
  padding: 0;
  border: 1px solid rgba(15, 23, 42, 0.1);
  border-radius: 9px;
  background: rgba(255, 255, 255, 0.82);
  color: #475569;
}
.glass-close-btn:hover {
  background: #ffffff;
  color: #15181e;
}
.board-error {
  flex: none;
  margin: 10px 18px 0;
  padding: 8px 12px;
  border: 1px solid rgba(220, 38, 38, 0.3);
  border-radius: 10px;
  background: rgba(254, 242, 242, 0.92);
  color: #b91c1c;
  font-size: 12px;
  font-weight: 500;
  overflow-wrap: anywhere;
}
.board-body {
  flex: 1;
  min-height: 0;
  min-width: 0;
  overflow-y: auto;
  overflow-x: hidden;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  align-content: start;
  gap: 16px;
  padding: 16px 18px 20px;
}
.reactions-strip {
  min-width: 0;
  overflow: hidden;
  padding: 11px 14px;
  border: 1px solid rgba(40, 96, 225, 0.18);
  border-radius: 13px;
  background: rgba(235, 241, 255, 0.55);
}
.reactions-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
  margin-bottom: 7px;
  font-size: 12px;
  font-weight: 600;
  color: #1c4cbc;
}
.reactions-head > span {
  flex: none;
  white-space: nowrap;
}
.reactions-head small {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 500;
  color: #64748b;
}
.reactions-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}
.reaction-chip {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
  max-width: 100%;
  min-width: 0;
  overflow: hidden;
  padding: 4px 10px;
  border: 1px solid rgba(15, 23, 42, 0.1);
  border-radius: 14px;
  background: #ffffff;
  font-size: 12px;
  color: #15181e;
}
.reaction-chip .reaction-emote,
.reaction-chip .picked-tag {
  flex: none;
}
.reaction-chip strong {
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.reaction-chip.picked {
  border-color: rgba(40, 96, 225, 0.4);
  background: rgba(235, 241, 255, 0.92);
}
.picked-tag {
  padding: 1px 6px;
  border-radius: 999px;
  background: #2860e1;
  color: #ffffff;
  font-size: 10px;
  font-weight: 600;
}
.reaction-quote {
  min-width: 0;
  overflow-wrap: anywhere;
  color: #64748b;
}
.glass-composer {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 10px;
  min-width: 0;
  padding: 15px 16px;
  border: 1px solid rgba(15, 23, 42, 0.09);
  border-radius: 14px;
  background: rgba(248, 250, 252, 0.85);
}
.composer-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}
.composer-head h3 {
  margin: 0;
  font-size: 14px;
  font-weight: 700;
  color: #15181e;
}
.route-hint {
  min-width: 0;
  overflow-wrap: anywhere;
  font-size: 11.5px;
  font-weight: 500;
  color: #64748b;
}
.glass-composer textarea {
  width: 100%;
  max-width: 100%;
  min-width: 0;
  border: 1px solid rgba(15, 23, 42, 0.14);
  border-radius: 10px;
  background: #ffffff;
  color: #15181e;
  font-size: 13px;
}
.assignee-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
}
.assignee-label {
  flex: none;
  font-size: 11.5px;
  font-weight: 600;
  color: #64748b;
}
.chip-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 100%;
  min-width: 0;
  min-height: 28px;
  padding: 2px 10px;
  border: 1px solid rgba(15, 23, 42, 0.1);
  border-radius: 999px;
  background: #ffffff;
  color: #334155;
  font-size: 12px;
  font-weight: 500;
}
.chip-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.chip-btn.active {
  border-color: rgba(40, 96, 225, 0.42);
  background: rgba(235, 241, 255, 0.9);
  color: #1c4cbc;
  font-weight: 600;
}
.chip-ava {
  display: inline-grid;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  overflow: hidden;
  flex: none;
}
.composer-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  min-width: 0;
}
.composer-foot small {
  flex: 1 1 200px;
  min-width: 0;
  font-size: 11.5px;
  color: #64748b;
}
.primary-submit-btn {
  flex: none;
  margin-left: auto;
  white-space: nowrap;
  min-height: 34px;
  padding: 0 16px;
  border: 1px solid #2860e1;
  border-radius: 10px;
  background: #2860e1;
  color: #ffffff;
  font-weight: 600;
}
.primary-submit-btn:hover:not(:disabled) {
  background: #1f51c4;
  border-color: #1f51c4;
}
.quest-section {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 9px;
  min-width: 0;
}
.section-title {
  margin: 0;
  min-width: 0;
  overflow-wrap: anywhere;
  font-size: 12.5px;
  font-weight: 700;
  color: #475569;
  letter-spacing: 0.01em;
}
.board-empty {
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
  padding: 20px 16px;
  border: 1px dashed rgba(15, 23, 42, 0.16);
  border-radius: 12px;
  background: rgba(248, 250, 252, 0.68);
  color: #64748b;
  font-size: 12px;
  text-align: center;
}
.real-task-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(244px, 100%), 1fr));
  gap: 10px;
  min-width: 0;
}
.task-slip {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  padding: 12px 14px;
  border: 1px solid rgba(15, 23, 42, 0.09);
  border-radius: 13px;
  background: #ffffff;
  box-shadow: 0 2px 8px rgba(15, 23, 42, 0.04);
  cursor: pointer;
  transition: transform 0.14s ease, border-color 0.14s ease, box-shadow 0.14s ease;
}
.task-slip:hover {
  transform: translateY(-2px);
  border-color: rgba(40, 96, 225, 0.34);
  box-shadow: 0 10px 24px rgba(15, 23, 42, 0.08);
}
.task-slip.urgent {
  border-color: rgba(220, 38, 38, 0.34);
  background: rgba(254, 242, 242, 0.65);
}
.slip-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}
.slip-actor {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  overflow: hidden;
  font-size: 12px;
  color: #15181e;
}
.slip-actor strong {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.slip-status {
  flex: none;
  white-space: nowrap;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 600;
  background: rgba(15, 23, 42, 0.06);
  color: #475569;
}
.slip-status.tone-warn {
  background: #dc2626;
  color: #ffffff;
}
.slip-status.tone-info {
  background: rgba(40, 96, 225, 0.12);
  color: #1c4cbc;
}
.slip-status.tone-ok {
  background: rgba(22, 131, 74, 0.12);
  color: #15803d;
}
.slip-title {
  margin: 0;
  min-width: 0;
  font-size: 13px;
  font-weight: 600;
  color: #15181e;
  line-height: 1.45;
  overflow-wrap: anywhere;
  word-break: break-word;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.slip-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
  font-size: 11px;
  color: #64748b;
  margin-top: auto;
}
.slip-action {
  flex: none;
  white-space: nowrap;
  font-weight: 600;
  color: #2860e1;
}
.section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}
.done-more-btn {
  flex: none;
  min-height: 24px;
  padding: 0 9px;
  border: 1px solid rgba(15, 23, 42, 0.12);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.85);
  color: #475569;
  font-size: 11px;
  font-weight: 600;
}
.done-list {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 6px;
  min-width: 0;
}
.done-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  padding: 8px 12px;
  border: 1px solid rgba(15, 23, 42, 0.08);
  border-radius: 11px;
  background: #ffffff;
}
.done-main {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1 1 0%;
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  border: 0;
  background: transparent;
  padding: 0;
  min-height: 24px;
  justify-content: flex-start;
  color: #15181e;
  font-size: 12.5px;
}
.done-status {
  flex: none;
  white-space: nowrap;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 600;
  background: rgba(15, 23, 42, 0.06);
  color: #475569;
}
.done-status.tone-ok { background: rgba(22, 131, 74, 0.12); color: #15803d; }
.done-status.tone-warn { background: #dc2626; color: #ffffff; }
.done-status.tone-danger { background: rgba(220, 38, 38, 0.12); color: #b91c1c; }
.done-status.tone-info { background: rgba(40, 96, 225, 0.12); color: #1c4cbc; }
.done-text {
  flex: 1 1 0%;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: left;
}
.done-time {
  flex: none;
  white-space: nowrap;
  font-size: 11px;
  color: #64748b;
  font-variant-numeric: tabular-nums;
}
.done-chain-card {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  border: 1px solid rgba(15, 23, 42, 0.08);
  border-radius: 11px;
  background: #ffffff;
}
.done-chain-row {
  border: 0;
  border-radius: 0;
  background: transparent;
}
.done-chain-pill {
  flex: none;
  white-space: nowrap;
  padding: 1px 7px;
  border-radius: 999px;
  background: rgba(40, 96, 225, 0.1);
  color: #1c4cbc;
  font-size: 10.5px;
  font-weight: 600;
}
.done-chain-nodes {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 5px;
  min-width: 0;
  padding: 6px 10px 8px 18px;
  border-top: 1px solid rgba(15, 23, 42, 0.07);
  background: rgba(248, 250, 252, 0.65);
}
.done-chain-node-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.done-chain-node-main {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1 1 0%;
  min-width: 0;
  overflow: hidden;
  min-height: 24px;
  padding: 2px 6px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: #1e293b;
  font-size: 12px;
  justify-content: flex-start;
}
.done-chain-node-main:hover:not(:disabled) {
  background: rgba(40, 96, 225, 0.08);
}
.done-node-seq {
  flex: none;
  font-size: 10.5px;
  font-weight: 700;
  color: #64748b;
  font-variant-numeric: tabular-nums;
}
.done-node-edge {
  flex: none;
  padding: 0 5px;
  border-radius: 4px;
  background: rgba(15, 23, 42, 0.06);
  color: #475569;
  font-size: 10px;
  font-weight: 600;
}
.done-node-title {
  flex: 1 1 0%;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: left;
}
.done-chain-missing {
  font-size: 11px;
  color: #94a3b8;
  font-style: italic;
  padding: 2px 6px;
}
.trophy-claim-btn {
  flex: none;
  white-space: nowrap;
  min-height: 26px;
  padding: 0 10px;
  border: 1px solid rgba(217, 119, 6, 0.28);
  border-radius: 8px;
  background: rgba(254, 243, 199, 0.72);
  color: #92400e;
  font-size: 11.5px;
  font-weight: 600;
}
.trophy-claim-btn.claimed {
  background: rgba(15, 23, 42, 0.05);
  color: #64748b;
  border-color: rgba(15, 23, 42, 0.08);
}

/* Dark Glass Theme (ink-dark) */
[data-town-theme="dark"] .board-modal {
  background: rgba(18, 24, 41, 0.95);
  border-color: rgba(148, 174, 240, 0.18);
  color: #eef2ff;
  box-shadow: 0 28px 72px rgba(2, 5, 14, 0.68), inset 0 1px 0 rgba(255, 255, 255, 0.05);
}
[data-town-theme="dark"] .board-header {
  background: rgba(14, 19, 34, 0.9);
  border-bottom-color: rgba(148, 174, 240, 0.13);
}
[data-town-theme="dark"] .board-emblem {
  border-color: rgba(122, 162, 255, 0.3);
  background: rgba(122, 162, 255, 0.16);
}
[data-town-theme="dark"] .head-badge {
  background: rgba(122, 162, 255, 0.18);
  color: #a9c4ff;
}
[data-town-theme="dark"] .head-badge.alert {
  background: #dc2626;
  color: #ffffff;
}
[data-town-theme="dark"] .board-header h2,
[data-town-theme="dark"] .composer-head h3,
[data-town-theme="dark"] .slip-actor,
[data-town-theme="dark"] .slip-title,
[data-town-theme="dark"] .done-main {
  color: #eef2ff;
}
[data-town-theme="dark"] .board-header p,
[data-town-theme="dark"] .route-hint,
[data-town-theme="dark"] .assignee-label,
[data-town-theme="dark"] .composer-foot small,
[data-town-theme="dark"] .slip-foot,
[data-town-theme="dark"] .board-empty {
  color: #94a3c4;
}
[data-town-theme="dark"] .glass-close-btn {
  background: rgba(255, 255, 255, 0.05);
  border-color: rgba(148, 174, 240, 0.16);
  color: #cbd5f0;
}
[data-town-theme="dark"] .section-title {
  color: #b4c3e6;
}
[data-town-theme="dark"] .reactions-strip {
  background: rgba(40, 62, 114, 0.28);
  border-color: rgba(122, 162, 255, 0.24);
}
[data-town-theme="dark"] .reactions-head,
[data-town-theme="dark"] .slip-action {
  color: #7aa2ff;
}
[data-town-theme="dark"] .glass-composer,
[data-town-theme="dark"] .task-slip,
[data-town-theme="dark"] .done-row,
[data-town-theme="dark"] .done-chain-card,
[data-town-theme="dark"] .board-empty {
  background: rgba(26, 34, 56, 0.78);
  border-color: rgba(148, 174, 240, 0.14);
  color: #eef2ff;
}
[data-town-theme="dark"] .done-chain-row {
  background: transparent;
}
[data-town-theme="dark"] .done-chain-nodes {
  background: rgba(14, 19, 34, 0.65);
  border-top-color: rgba(148, 174, 240, 0.12);
}
[data-town-theme="dark"] .done-chain-node-main {
  color: #dce5fa;
}
[data-town-theme="dark"] .done-chain-node-main:hover:not(:disabled) {
  background: rgba(122, 162, 255, 0.16);
}
[data-town-theme="dark"] .done-chain-pill {
  background: rgba(122, 162, 255, 0.18);
  color: #a9c4ff;
}
[data-town-theme="dark"] .done-time,
[data-town-theme="dark"] .done-node-seq {
  color: #94a3c4;
}
[data-town-theme="dark"] .done-node-edge,
[data-town-theme="dark"] .done-status {
  background: rgba(148, 174, 240, 0.14);
  color: #cbd5f0;
}
[data-town-theme="dark"] .done-status.tone-ok {
  background: rgba(74, 222, 128, 0.16);
  color: #86efac;
}
[data-town-theme="dark"] .done-status.tone-danger {
  background: rgba(248, 113, 113, 0.16);
  color: #fca5a5;
}
[data-town-theme="dark"] .done-more-btn {
  background: rgba(26, 34, 56, 0.86);
  border-color: rgba(148, 174, 240, 0.2);
  color: #cbd5f0;
}
[data-town-theme="dark"] .task-slip.urgent {
  background: rgba(220, 38, 38, 0.14);
  border-color: rgba(248, 113, 113, 0.36);
}
[data-town-theme="dark"] .glass-composer textarea {
  background: rgba(14, 19, 34, 0.86);
  border-color: rgba(148, 174, 240, 0.18);
  color: #eef2ff;
}
[data-town-theme="dark"] .chip-btn,
[data-town-theme="dark"] .reaction-chip {
  background: rgba(14, 19, 34, 0.78);
  border-color: rgba(148, 174, 240, 0.16);
  color: #cbd5f0;
}
[data-town-theme="dark"] .chip-btn.active,
[data-town-theme="dark"] .reaction-chip.picked {
  background: rgba(122, 162, 255, 0.2);
  border-color: rgba(122, 162, 255, 0.45);
  color: #dce7ff;
}
[data-town-theme="dark"] .trophy-claim-btn {
  background: rgba(245, 196, 105, 0.16);
  border-color: rgba(245, 196, 105, 0.34);
  color: #fde68a;
}

@media (max-width: 767px) {
  .town-modal-backdrop {
    padding: 0;
  }
  .board-modal {
    width: 100%;
    max-height: var(--app-height, 100dvh);
    height: var(--app-height, 100dvh);
    border: 0;
    border-radius: 0;
  }
  .board-header {
    padding: max(12px, env(safe-area-inset-top, 0px)) max(14px, env(safe-area-inset-right, 0px)) 12px max(14px, env(safe-area-inset-left, 0px));
  }
  .board-body {
    padding: 14px max(14px, env(safe-area-inset-right, 0px)) max(18px, env(safe-area-inset-bottom, 0px)) max(14px, env(safe-area-inset-left, 0px));
  }
  .glass-composer textarea {
    font-size: 16px;
  }
  .glass-close-btn {
    width: 40px;
    height: 40px;
    min-height: 40px;
  }
}

@media (pointer: coarse) {
  .glass-close-btn {
    width: 40px;
    height: 40px;
    min-height: 40px;
  }
  .chip-btn {
    min-height: 40px;
    padding: 4px 12px;
    font-size: 13px;
  }
  .primary-submit-btn {
    min-height: 42px;
    padding: 0 18px;
    font-size: 14px;
  }
  .done-main {
    min-height: 40px;
  }
  .trophy-claim-btn {
    min-height: 40px;
    padding: 0 12px;
  }
  .glass-composer textarea {
    font-size: 16px;
  }
}
</style>
