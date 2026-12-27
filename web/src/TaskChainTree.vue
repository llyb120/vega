<script setup vapor>
import { computed, nextTick, ref, watch } from "vue";
import { resolveChainTitle } from "../../shared/task-chain";
import { recentTaskActivity } from "./task-activity.js";
import Icon from "./Icon.vue";
import TaskChainItem from "./TaskChainItem.vue";
import { taskDisplayTitle } from "./conversation.js";
import { isEnded, isRunningTask, needsAttention } from "./task-status.js";

const props = defineProps({ tasks: { type: Array, default: () => [] }, currentId: String, canRename: Boolean });
const emit = defineEmits(["select", "rename"]);
// This legacy grouping is only a list of related execution records. It is
// not an authoritative matter identity. Do not expose execution lineage as a
// user-facing branch tree or infer a matter from this collection.
const byId = computed(() => new Map((props.tasks || []).map(task => [task.id,task])));
const ordered = computed(() => [...byId.value.values()].sort(recentTaskActivity));
const current = computed(() => byId.value.get(props.currentId));
const finishedCount = computed(() => ordered.value.filter(task => isEnded(task)).length);
const unifiedTitle = computed(() => resolveChainTitle(props.tasks || [], taskDisplayTitle));
const showAll = ref(false);
const preview = computed(() => {
  const candidates = ordered.value.filter(task => task.id !== props.currentId);
  const open = candidates.filter(task => !isEnded(task));
  const rank = task => needsAttention(task) ? 0 : isRunningTask(task) ? 1 : 2;
  open.sort((a,b) => rank(a) - rank(b));
  const live = open.findIndex(task => isRunningTask(task));
  if (!isRunningTask(current.value) && live > 0) open.unshift(...open.splice(live,1));
  const chosen = new Set([current.value?.id, ...open.slice(0,2).map(task=>task.id)].filter(Boolean));
  for (const task of candidates) { if (chosen.size >= 3) break; chosen.add(task.id); }
  return ordered.value.filter(task => chosen.has(task.id));
});
const visible = computed(() => showAll.value ? ordered.value : preview.value);
const omitted = computed(() => ordered.value.filter(task => !preview.value.some(item=>item.id===task.id)));
const omittedOpen = computed(() => omitted.value.filter(task => !isEnded(task)).length);
const omittedAttention = computed(() => omitted.value.filter(task => needsAttention(task)).length);
const select = id => { if (byId.value.has(id)) emit("select", id); };
const editing = ref(false);
const draft = ref("");
const renameInput = ref(null);
async function startRename() {
  draft.value = unifiedTitle.value || "";
  editing.value = true;
  await nextTick();
  renameInput.value?.focus();
  renameInput.value?.select();
}
function cancelRename() { editing.value = false; }
watch(() => props.canRename, canRename => { if (!canRename) cancelRename(); });
function submitRename() {
  const next = String(draft.value || "").replace(/\s+/g, " ").trim();
  if (!props.canRename || !next || [...next].length > 80) return;
  editing.value = false;
  if (next !== unifiedTitle.value) emit("rename", next);
}
</script>

<template>
  <section v-if="tasks.length > 1" class="chain-panel" aria-label="相关执行记录">
    <div class="chain-head">
      <span class="chain-head-title"><Icon name="tasks" :size="15" /><strong>相关执行</strong></span>
      <span class="chain-count">{{ ordered.length }} 项<span v-if="finishedCount"> · {{ finishedCount }} 已结束</span></span>
      <button v-if="canRename && !editing" type="button" class="chain-rename-link" @click="startRename"><Icon name="edit" :size="12" />改名</button>
    </div>
    <div v-if="unifiedTitle && !editing" class="chain-unified-name" :title="unifiedTitle">{{ unifiedTitle }}</div>
    <form v-if="editing && canRename" class="chain-rename-form" @submit.prevent="submitRename">
      <input ref="renameInput" v-model="draft" type="text" maxlength="80" aria-label="相关任务名称" placeholder="输入统一需求名称" @keydown.esc.prevent="cancelRename" />
      <button type="submit" class="sm primary">保存</button>
      <button type="button" class="sm" @click="cancelRename">取消</button>
    </form>
    <ol class="chain-activity-list" aria-label="相关执行时间线（最新在前）">
      <li v-for="task in visible" :key="task.id"><TaskChainItem :task="task" :current="task.id === currentId" @select="select" /></li>
    </ol>
    <button v-if="omitted.length" type="button" class="chain-disclosure timeline-toggle" :aria-expanded="showAll" @click="showAll = !showAll">
      <span>{{ showAll ? '收起其他记录' : '展开其他记录' }}（{{ omitted.length }}）<span v-if="!showAll && omittedOpen"> · {{ omittedOpen }} 项未结束<span v-if="omittedAttention">，{{ omittedAttention }} 项待处理</span></span></span><Icon :name="showAll ? 'down' : 'right'" :size="13" />
    </button>
  </section>
</template>

<style scoped>
.chain-panel { display: grid; grid-template-columns: minmax(0, 1fr); min-width: 0; max-width: 100%; container: task-chain / inline-size; gap: 5px; padding: 10px 11px; border: 1px solid var(--border); border-radius: var(--r-md); background: var(--surface); }
.chain-head { display: flex; min-width: 0; flex-wrap: wrap; align-items: center; gap: 5px 8px; color: var(--muted); font-size: 12px; }
.chain-head-title { display: flex; align-items: center; gap: 5px; color: var(--text-2); flex: 0 0 auto; }
.chain-head strong { color: var(--text); font-size: 13px; font-weight: 600; }
.chain-count { flex: 1; min-width: 0; overflow-wrap: anywhere; font-size: 11px; }
.chain-rename-link { display: inline-flex; gap: 4px; align-items: center; flex: none; height: auto; min-height: 26px; padding: 2px 5px; border: 0; border-radius: 5px; background: transparent; color: var(--muted); font-size: 11px; font-weight: 400; }
.chain-rename-link:hover { background: var(--surface-2); color: var(--accent-text); }
.chain-unified-name { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; color: var(--text-2); font-size: 12px; line-height: 1.4; min-width: 0; overflow-wrap: anywhere; }
.chain-rename-form { display: flex; align-items: center; gap: 6px; }
.chain-rename-form input { flex: 1; min-width: 0; height: 30px; padding: 0 8px; border: 1px solid var(--border-strong); border-radius: 6px; background: var(--surface); color: var(--text); font-size: 12px; }
.chain-activity-list { display: grid; grid-template-columns: minmax(0, 1fr); min-width: 0; gap: 2px; list-style: none; margin: 0; padding: 0; }
.chain-activity-list > li { min-width: 0; position: relative; }
.chain-activity-list > li:not(:last-child)::after { content: ""; position: absolute; top: 28px; bottom: -4px; left: 16px; width: 1px; background: var(--border); pointer-events: none; }
.chain-activity-list > li + li { border-top: 1px solid color-mix(in srgb, var(--border) 62%, transparent); }
.timeline-toggle { border-top: 1px solid var(--border); border-radius: 0; }
.chain-disclosure { display: flex; gap: 8px; align-items: center; justify-content: space-between; min-width: 0; min-height: 30px; height: auto; padding: 4px 7px; border: 0; border-radius: 6px; background: transparent; color: var(--muted); text-align: left; font-size: 12px; font-weight: 400; white-space: normal; }
.chain-disclosure > span { min-width: 0; overflow-wrap: anywhere; }
.chain-disclosure:hover:not(:disabled) { background: var(--surface-2); color: var(--accent-text); }
@container task-chain (max-width: 460px) {
  .chain-disclosure { min-height: 34px; }
  .chain-activity-list > li:not(:last-child)::after { left: 14.5px; }
}
</style>
