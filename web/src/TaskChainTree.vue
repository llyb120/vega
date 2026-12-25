<script setup vapor>
import { computed, nextTick, ref } from "vue";
import { chainEdgeLabel, flattenChainTree, isBranchedChain, resolveChainTitle } from "../../shared/task-chain";
import { taskDisplayTitle } from "./conversation.js";
import { shortTime, taskLabel, taskTone } from "./task-status.js";
const props = defineProps({ tasks: { type: Array, default: () => [] }, currentId: String, canRename: Boolean });
const emit = defineEmits(["select", "rename"]);
const nodes = computed(() => flattenChainTree(props.tasks || []));
const branched = computed(() => isBranchedChain(nodes.value));
const unifiedTitle = computed(() => resolveChainTitle(props.tasks || [], taskDisplayTitle));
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
function cancelRename() {
  editing.value = false;
}
function submitRename() {
  const next = String(draft.value || "").replace(/\s+/g, " ").trim();
  if (!next || [...next].length > 80) return;
  editing.value = false;
  if (next !== unifiedTitle.value) emit("rename", next);
}
const edgeText = (node) => {
  const label = chainEdgeLabel(node.edgeKind);
  if (!label) return "";
  return node.retryOfSeq ? `${label} #${node.retryOfSeq}` : label;
};
</script>
<template>
  <section v-if="tasks.length > 1" class="chain-panel" aria-label="任务链">
    <div class="chain-head">
      <div class="chain-head-title">
        <strong>任务链</strong>
        <span v-if="unifiedTitle && !editing" class="chain-unified-name" :title="unifiedTitle">· {{ unifiedTitle }}</span>
        <button v-if="canRename && !editing" type="button" class="chain-rename-link" @click="startRename">改名</button>
      </div>
      <span>{{ tasks.length }} 个节点{{ branched ? ' · 含分支' : '' }}</span>
    </div>
    <form v-if="editing" class="chain-rename-form" @submit.prevent="submitRename">
      <input ref="renameInput" v-model="draft" type="text" maxlength="80" placeholder="输入整条任务链统一需求名称" @keydown.esc.prevent="cancelRename" />
      <button type="submit" class="sm primary">保存</button>
      <button type="button" class="sm" @click="cancelRename">取消</button>
    </form>
    <ol v-if="!branched" class="chain-linear">
      <li v-for="(node, index) in nodes" :key="node.id" class="chain-step-wrap">
        <span v-if="index > 0" class="chain-arrow" aria-hidden="true">→</span>
        <button v-if="!node.missing" type="button" class="chain-pill" :class="{ active: node.id === currentId, cancelled: node.task?.status === 'cancelled' }" :title="node.task?.text" @click="emit('select', node.id)">
          <span :class="['dot', taskTone(node.task?.status)]" aria-hidden="true"></span>
          <span v-if="node.task?.chainSeq" class="seq">#{{ node.task.chainSeq }}</span>
          <span class="title">{{ taskDisplayTitle(node.task) || node.id }}</span>
          <span class="state">{{ taskLabel(node.task?.status) }}</span>
        </button>
        <span v-else class="chain-pill missing">已删除的前置任务</span>
      </li>
    </ol>
    <ul v-else class="chain-tree">
      <li v-for="node in nodes" :key="node.id" class="chain-row" :class="{ active: node.id === currentId, cancelled: node.task?.status === 'cancelled', missing: node.missing }">
        <span v-if="node.depth > 0" class="chain-indent" aria-hidden="true">
          <span v-for="(open, gi) in node.guides" :key="gi" class="guide" :class="{ open }"></span>
          <span class="branch-join" :class="{ last: node.isLast }"></span>
        </span>
        <button v-if="!node.missing" type="button" class="chain-node-btn" :aria-current="node.id === currentId ? 'true' : undefined" :title="node.task?.text" @click="emit('select', node.id)">
          <span :class="['dot', taskTone(node.task?.status)]" aria-hidden="true"></span>
          <span class="title">{{ taskDisplayTitle(node.task) || node.id }}</span>
          <span class="chain-node-meta">
            <span v-if="node.task?.chainSeq" class="seq">#{{ node.task.chainSeq }}</span>
            <span v-if="edgeText(node)" class="edge-badge" :class="node.edgeKind">{{ edgeText(node) }}</span>
            <span v-if="node.task?.branchLabel" class="branch-label">{{ node.task.branchLabel }}</span>
            <span class="state">{{ taskLabel(node.task?.status) }}</span>
            <time v-if="node.task?.createdAt">{{ shortTime(node.task.createdAt) }}</time>
          </span>
        </button>
        <span v-else class="chain-node-missing">已删除的前置任务</span>
      </li>
    </ul>
  </section>
</template>
<style scoped>
.chain-panel { display: grid; grid-template-columns: minmax(0, 1fr); min-width: 0; max-width: 100%; container: task-chain / inline-size; gap: 8px; padding: 10px 12px; border: 1px solid var(--border); border-radius: var(--r-md); background: var(--surface-2); }
.chain-head { display: flex; min-width: 0; align-items: center; justify-content: space-between; gap: 8px; font-size: 12px; color: var(--muted); }
.chain-head-title { display: flex; align-items: center; gap: 6px; min-width: 0; flex: 1; }
.chain-head strong { flex: none; color: var(--text-2); font-weight: 600; }
.chain-unified-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text); font-weight: 500; }
.chain-rename-link { flex: none; height: auto; min-height: 0; padding: 1px 6px; border: 1px solid var(--border); border-radius: 5px; background: var(--surface); color: var(--text-2); font-size: 11px; font-weight: 500; }
.chain-rename-link:hover { border-color: var(--accent); color: var(--accent-text); }
.chain-rename-form { display: flex; align-items: center; gap: 6px; }
.chain-rename-form input { flex: 1; min-width: 0; height: 28px; padding: 0 8px; border: 1px solid var(--border-strong); border-radius: 6px; background: var(--surface); color: var(--text); font-size: 12px; }
.chain-linear { display: flex; flex-wrap: wrap; min-width: 0; align-items: center; gap: 6px; margin: 0; padding: 0; list-style: none; }
.chain-step-wrap { display: inline-flex; align-items: center; gap: 6px; min-width: 0; max-width: 100%; }
.chain-arrow { color: var(--faint); font-size: 12px; }
.chain-pill { display: inline-flex; align-items: center; gap: 5px; min-width: 0; max-width: min(240px, 100%); height: auto; min-height: 26px; padding: 2px 8px; border: 1px solid var(--border); border-radius: 999px; background: var(--surface); color: var(--text-2); font-size: 12px; font-weight: 400; }
.chain-pill:hover:not(:disabled) { border-color: var(--accent); color: var(--text); }
.chain-pill.active { border-color: var(--accent); background: var(--accent-soft); color: var(--accent-text); font-weight: 500; }
.chain-pill.cancelled { opacity: .68; }
.chain-pill.missing { color: var(--muted); border-style: dashed; }
.chain-pill .title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chain-pill .state { flex: none; color: var(--muted); font-size: 11px; }
.seq { flex: none; font-size: 11px; font-weight: 600; color: var(--muted); font-variant-numeric: tabular-nums; }
/* Above, the card has a bounded track; the nested tree must also
 * have one. An implicit auto track otherwise sizes to its longest node. */
.chain-tree { display: grid; grid-template-columns: minmax(0, 1fr); min-width: 0; gap: 2px; margin: 0; padding: 0; list-style: none; }
.chain-row { display: flex; align-items: stretch; min-width: 0; min-height: 28px; }
/* Deep chains compress their decorative ancestor guides rather than
 * consuming the available title or forcing the entire task page to scroll. */
.chain-indent { display: flex; flex: 0 1 auto; min-width: 0; max-width: min(26%, 160px); }
.guide { position: relative; flex: 0 1 16px; width: 16px; min-width: 0; }
.guide.open::before { content: ""; position: absolute; top: 0; bottom: 0; left: 50%; border-left: 1.5px solid var(--border-strong); }
.branch-join { position: relative; flex: none; width: 16px; }
.branch-join::before { content: ""; position: absolute; top: 0; bottom: 0; left: 7px; border-left: 1.5px solid var(--border-strong); }
.branch-join.last::before { bottom: 50%; }
.branch-join::after { content: ""; position: absolute; top: 50%; left: 7px; right: 2px; border-top: 1.5px solid var(--border-strong); }
.chain-node-btn { display: flex; align-items: center; justify-content: flex-start; gap: 6px; flex: 1; min-width: 0; height: auto; min-height: 28px; padding: 3px 8px; border: 1px solid transparent; border-radius: 6px; background: transparent; color: var(--text-2); font-size: 12px; font-weight: 400; text-align: left; }
.chain-node-btn:hover:not(:disabled) { background: var(--surface); border-color: var(--border); }
.chain-row.active .chain-node-btn { border-color: color-mix(in srgb, var(--accent) 34%, var(--border)); background: var(--surface); color: var(--text); font-weight: 500; }
.chain-row.cancelled .chain-node-btn { opacity: .66; }
.chain-node-meta { display: contents; }
/* On wide cards keep the original compact inline appearance. */
.chain-node-btn .seq, .chain-node-btn .edge-badge, .chain-node-btn .branch-label { order: 1; }
.chain-node-btn .title { order: 2; flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chain-node-btn .state, .chain-node-btn time { order: 3; flex: none; color: var(--muted); font-size: 11px; }
.chain-node-missing { display: inline-flex; align-items: center; min-width: 0; overflow-wrap: anywhere; padding: 3px 8px; color: var(--muted); font-size: 12px; font-style: italic; }
.edge-badge { flex: none; padding: 0 5px; border-radius: 4px; background: var(--surface-3); color: var(--text-2); font-size: 10.5px; font-weight: 500; }
.edge-badge.follow_up { background: var(--accent-soft); color: var(--accent-text); }
.edge-badge.retry { background: var(--warn-soft); color: var(--warn); }
.branch-label { flex: 0 1 auto; min-width: 0; max-width: 100px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--muted); font-size: 11px; }

/* Card width, not just viewport width: the work panel can be narrow on a PC. */
@container task-chain (max-width: 460px) {
  .chain-head { align-items: flex-start; flex-wrap: wrap; gap: 5px; }
  .chain-head-title { flex: 1 1 100%; align-items: flex-start; }
  .chain-unified-name { flex: 1; white-space: normal; overflow: visible; overflow-wrap: anywhere; }
  .chain-head > span { overflow-wrap: anywhere; }
  .chain-step-wrap { width: 100%; align-items: stretch; }
  .chain-pill { flex: 1; justify-content: flex-start; max-width: 100%; border-radius: var(--r-md); padding-block: 5px; white-space: normal; }
  .chain-pill .title { flex: 1; white-space: normal; overflow: visible; overflow-wrap: anywhere; }
  .chain-indent { max-width: min(23%, 72px); }
  .chain-node-btn { display: grid; grid-template-columns: auto minmax(0, 1fr); align-content: center; align-items: start; justify-content: stretch; gap: 4px 6px; padding-block: 6px; white-space: normal; }
  .chain-node-btn > .dot { grid-row: 1; grid-column: 1; margin-top: 4px; }
  .chain-node-btn > .title { grid-row: 1; grid-column: 2; white-space: normal; overflow: visible; overflow-wrap: anywhere; line-height: 1.45; }
  .chain-node-meta { grid-row: 2; grid-column: 2; display: flex; align-items: center; gap: 3px 6px; flex-wrap: wrap; min-width: 0; }
  .chain-node-meta > * { min-width: 0; max-width: 100%; overflow-wrap: anywhere; }
  .chain-node-meta .seq, .chain-node-meta .edge-badge, .chain-node-meta .branch-label, .chain-node-meta .state, .chain-node-meta time { order: 0; }
  .chain-node-meta .branch-label { flex: 0 1 auto; max-width: 100%; white-space: normal; overflow: visible; }
  .chain-node-meta .state { margin-left: auto; }
}
</style>
