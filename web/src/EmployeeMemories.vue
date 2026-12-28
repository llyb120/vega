<script setup vapor>
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import Icon from "./Icon.vue";
import { memoryRecallMode } from "../../shared/memory-recall";
const props = defineProps({
  memories: { type: Array, default: () => [] },
  canManage: Boolean,
  save: Function,
  forget: Function,
  resolve: Function,
  pin: Function,
  search: Function,
});
const UNDO_MS = 5000;
const formEl = ref(null);
const claimInput = ref(null);
const claim = ref(""), id = ref(""), kind = ref("convention"), scene = ref("any"), scope = ref("global"), saving = ref(false), query = ref(""), tab = ref("active"), selected = ref([]);
const busyIds = ref(new Set());
const bulkBusy = ref(false);
const optimisticPatches = ref(new Map());
const optimisticHidden = ref(new Set());
const undoToast = ref(null); // { memory, label, remainingMs }
let undoTimer = 0;
let undoStartedAt = 0;
let undoRemaining = UNDO_MS;
let undoHovering = false;

const kinds = [
  ["preference", "偏好"],
  ["convention", "约定"],
  ["procedure", "流程"],
  ["environment", "环境"],
  ["person_org", "人事"],
  ["correction", "纠错"],
];
const kindLabel = Object.fromEntries(kinds);
const recallLabel = { pinned: "已钉选", relevant: "相关时提示", search: "仅供检索", off: "暂停提示" };
const statusLabel = { active: "活跃", draft: "待确认", conflict: "冲突", archived: "归档" };

function setItemBusy(itemId, isBusy) {
  const next = new Set(busyIds.value);
  if (isBusy) next.add(itemId);
  else next.delete(itemId);
  busyIds.value = next;
}
function isItemBusy(itemId) {
  return bulkBusy.value || busyIds.value.has(itemId);
}
function setPatch(itemId, patch) {
  const next = new Map(optimisticPatches.value);
  if (patch === null) next.delete(itemId);
  else next.set(itemId, { ...(next.get(itemId) || {}), ...patch });
  optimisticPatches.value = next;
}
function setHidden(itemId, hide) {
  const next = new Set(optimisticHidden.value);
  if (hide) next.add(itemId);
  else next.delete(itemId);
  optimisticHidden.value = next;
}

watch(() => props.memories, (rows) => {
  if (optimisticPatches.value.size) optimisticPatches.value = new Map();
  const pendingUndoId = undoToast.value?.memory?.id || "";
  if (optimisticHidden.value.size) {
    const present = new Set((rows || []).map((m) => m.id));
    const next = new Set();
    for (const hid of optimisticHidden.value) {
      if (hid === pendingUndoId && present.has(hid)) next.add(hid);
    }
    optimisticHidden.value = next;
  }
  const visibleIds = new Set((rows || []).map((m) => m.id));
  if (selected.value.length) {
    selected.value = selected.value.filter((sid) => visibleIds.has(sid) && !optimisticHidden.value.has(sid));
  }
});

watch(tab, () => {
  selected.value = [];
});

const effectiveMemories = computed(() => {
  const hidden = optimisticHidden.value;
  const patches = optimisticPatches.value;
  const src = props.memories || [];
  if (!hidden.size && !patches.size) return src;
  const out = [];
  for (const m of src) {
    if (hidden.has(m.id)) continue;
    const patch = patches.get(m.id);
    out.push(patch ? { ...m, ...patch } : m);
  }
  return out;
});

function edit(m) {
  id.value = m.id;
  claim.value = m.claim || m.text || "";
  kind.value = m.kind || "convention";
  scene.value = m.scene || "any";
  scope.value = m.scope || "global";
  tab.value = m.status === "archived" ? "archived" : m.status === "draft" || m.status === "conflict" ? "pending" : "active";
  void nextTick(() => {
    formEl.value?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
    claimInput.value?.focus?.({ preventScroll: true });
  });
}
function cancel() {
  id.value = "";
  claim.value = "";
  kind.value = "convention";
  scene.value = "any";
  scope.value = "global";
}
async function submit() {
  if (saving.value) return;
  saving.value = true;
  try {
    if (await props.save({
      id: id.value || undefined,
      claim: claim.value,
      memoryKind: kind.value,
      memoryScene: scene.value,
      scope: scope.value,
      source: "ui",
    }) === true) cancel();
  } finally { saving.value = false; }
}

async function doPin(m) {
  if (!props.pin || isItemBusy(m.id)) return;
  const nextPinned = !m.pinned;
  setItemBusy(m.id, true);
  setPatch(m.id, { pinned: nextPinned });
  try {
    const ok = await props.pin(m, nextPinned);
    if (ok === false) setPatch(m.id, null);
  } catch {
    setPatch(m.id, null);
  } finally {
    setItemBusy(m.id, false);
  }
}

async function doResolve(action, m) {
  if (!props.resolve || isItemBusy(m.id)) return;
  setItemBusy(m.id, true);
  if (action === "drop") {
    setHidden(m.id, true);
    selected.value = selected.value.filter((x) => x !== m.id);
    if (id.value === m.id) cancel();
  } else if (action === "archive") {
    setPatch(m.id, { status: "archived" });
    selected.value = selected.value.filter((x) => x !== m.id);
  } else if (action === "confirm" || action === "restore") {
    setPatch(m.id, { status: "active" });
    selected.value = selected.value.filter((x) => x !== m.id);
  }
  try {
    const ok = await props.resolve({ resolveAction: action, id: m.id });
    if (ok === false) {
      if (action === "drop") setHidden(m.id, false);
      else setPatch(m.id, null);
    }
  } catch {
    if (action === "drop") setHidden(m.id, false);
    else setPatch(m.id, null);
  } finally {
    setItemBusy(m.id, false);
  }
}

async function commitForget(memory) {
  if (!memory || !props.forget) return;
  setItemBusy(memory.id, true);
  try {
    const ok = await props.forget(memory);
    if (ok === false) setHidden(memory.id, false);
  } catch {
    setHidden(memory.id, false);
  } finally {
    setItemBusy(memory.id, false);
  }
}

function flushUndoForget() {
  clearTimeout(undoTimer);
  undoTimer = 0;
  const current = undoToast.value;
  undoToast.value = null;
  if (current?.memory) void commitForget(current.memory);
}

function startUndoTimer(ms = UNDO_MS) {
  clearTimeout(undoTimer);
  undoRemaining = ms;
  undoStartedAt = Date.now();
  undoTimer = setTimeout(() => {
    undoTimer = 0;
    const current = undoToast.value;
    undoToast.value = null;
    if (current?.memory) void commitForget(current.memory);
  }, ms);
}

function pauseUndoTimer() {
  undoHovering = true;
  if (undoTimer) {
    clearTimeout(undoTimer);
    undoTimer = 0;
    undoRemaining = Math.max(800, undoRemaining - (Date.now() - undoStartedAt));
  }
}

function resumeUndoTimer() {
  undoHovering = false;
  if (undoToast.value && !undoTimer) {
    startUndoTimer(undoRemaining);
  }
}

function doForget(m) {
  if (!props.forget || isItemBusy(m.id)) return;
  if (undoToast.value) flushUndoForget();
  setHidden(m.id, true);
  selected.value = selected.value.filter((x) => x !== m.id);
  if (id.value === m.id) cancel();
  const raw = String(m.claim || m.text || "").trim();
  const label = raw.length > 36 ? raw.slice(0, 35) + "…" : raw;
  undoToast.value = { memory: m, label };
  if (!undoHovering) startUndoTimer(UNDO_MS);
}

function undoForget() {
  clearTimeout(undoTimer);
  undoTimer = 0;
  const current = undoToast.value;
  undoToast.value = null;
  if (current?.memory) {
    setHidden(current.memory.id, false);
  }
}

const filtered = computed(() => {
  const q = query.value.trim().toLowerCase();
  // A ranked server hit list wins over local substring matching; ids are mapped back to the full records.
  if (ranked.value) {
    const byId = new Map(effectiveMemories.value.map((m) => [m.id, m]));
    return ranked.value.map((rid) => byId.get(rid)).filter(m => m && (tab.value === "pending" ? ["draft", "conflict"].includes(m.status) : m.status === tab.value));
  }
  return effectiveMemories.value.filter((m) => {
    const status = m.status || "active";
    if (tab.value === "active" && status !== "active") return false;
    if (tab.value === "pending" && !["draft", "conflict"].includes(status)) return false;
    if (tab.value === "archived" && status !== "archived") return false;
    if (!q) return true;
    return [m.claim, m.text, m.kind, m.scope, m.scene, m.evidence, m.audit?.reason, m.audit?.matchedRule, ...(m.tags || [])].filter(Boolean).join(" ").toLowerCase().includes(q);
  });
});
const ranked = ref(null);
let timer;
watch([query, tab], () => {
  clearTimeout(timer);
  const text = query.value.trim();
  ranked.value = null;
  if (!props.search || text.length < 2) return;
  const activeTab = tab.value;
  timer = setTimeout(async () => {
    const result = await props.search({ query: text, status: activeTab, limit: 50 });
    if (query.value.trim() === text && tab.value === activeTab) ranked.value = (result?.memories || []).map((m) => m.id);
  }, 250);
});
onBeforeUnmount(() => {
  clearTimeout(timer);
  flushUndoForget();
});
const counts = computed(() => {
  const all = effectiveMemories.value;
  return {
    active: all.filter((m) => (m.status || "active") === "active").length,
    pending: all.filter((m) => m.status === "draft" || m.status === "conflict").length,
    archived: all.filter((m) => m.status === "archived").length,
  };
});
const allFilteredSelected = computed(() =>
  filtered.value.length > 0 && filtered.value.every((m) => selected.value.includes(m.id)),
);
function toggle(itemId) {
  if (bulkBusy.value) return;
  selected.value = selected.value.includes(itemId) ? selected.value.filter((x) => x !== itemId) : [...selected.value, itemId];
}
function toggleSelectAllFiltered() {
  if (bulkBusy.value) return;
  selected.value = allFilteredSelected.value ? [] : filtered.value.map((m) => m.id);
}
async function mergeSelected() {
  if (bulkBusy.value || selected.value.length < 2 || !props.resolve) return;
  bulkBusy.value = true;
  const ids = [...selected.value];
  try {
    const ok = await props.resolve({ resolveAction: "merge", ids });
    if (ok !== false) selected.value = [];
  } finally {
    bulkBusy.value = false;
  }
}
async function bulkResolvePending(action) {
  if (bulkBusy.value || !selected.value.length || !props.resolve) return;
  const ids = [...selected.value];
  bulkBusy.value = true;
  for (const itemId of ids) {
    if (action === "drop") setHidden(itemId, true);
    else setPatch(itemId, { status: "active" });
  }
  const failed = [];
  try {
    for (const itemId of ids) {
      try {
        const ok = await props.resolve({ resolveAction: action, id: itemId });
        if (ok === false) failed.push(itemId);
      } catch {
        failed.push(itemId);
      }
    }
    if (failed.length) {
      for (const itemId of failed) {
        if (action === "drop") setHidden(itemId, false);
        else setPatch(itemId, null);
      }
      selected.value = failed;
    } else {
      selected.value = [];
    }
  } finally {
    bulkBusy.value = false;
  }
}
function exportJson() {
  const blob = new Blob([JSON.stringify(props.memories || [], null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = "employee-memories.json"; a.click();
  URL.revokeObjectURL(url);
}
function exportMarkdown() {
  const lines = ["# 热心市民记忆", ""];
  for (const m of props.memories || []) {
    lines.push(`- **${kindLabel[m.kind] || m.kind || "记忆"}** (${m.status || "active"} · ${m.scene || "any"}/${m.scope || "global"}): ${m.claim || m.text || ""}${(m.tags || []).length ? "　" + m.tags.map((t) => "#" + t).join(" ") : ""}`);
  }
  const blob = new Blob([lines.join("\n")], { type: "text/markdown" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = "employee-memories.md"; a.click();
  URL.revokeObjectURL(url);
}
function pct(v) { return Math.round((Number(v) || 0) * 100); }
</script>
<template>
  <div class="page-scroll section-page">
    <div class="section-inner">
      <div class="section-heading">
        <div>
          <h3>记忆 <small>{{ counts.active }} 活跃 · {{ counts.pending }} 待确认</small></h3>
          <p class="hint">钉选的记忆在适用范围内常驻。未核实的经验仅供检索，确认后在相关任务中提示。可随时归档或恢复。</p>
        </div>
        <div class="heading-actions">
          <label v-if="memories.length > 3" class="search"><Icon name="search" :size="15" /><input v-model="query" type="search" placeholder="搜索记忆" aria-label="搜索记忆" /></label>
          <button type="button" class="ghost sm" @click="exportMarkdown">导出 MD</button>
          <button type="button" class="ghost sm" @click="exportJson">导出 JSON</button>
        </div>
      </div>

      <div class="tabs" role="tablist">
        <button type="button" role="tab" :aria-selected="tab === 'active'" :class="{ on: tab === 'active' }" @click="tab = 'active'">活跃 {{ counts.active }}</button>
        <button type="button" role="tab" :aria-selected="tab === 'pending'" :class="{ on: tab === 'pending' }" @click="tab = 'pending'">待确认 {{ counts.pending }}</button>
        <button type="button" role="tab" :aria-selected="tab === 'archived'" :class="{ on: tab === 'archived' }" @click="tab = 'archived'">归档 {{ counts.archived }}</button>
      </div>

      <form v-if="canManage" ref="formEl" class="memory-form" :class="{ editing: id }" @submit.prevent="submit" @keydown.escape="id && cancel()">
        <input ref="claimInput" v-model="claim" required maxlength="300" :placeholder="id ? '修改这条主张' : '一条稳定、可跨任务复用的主张（≤300字，可写 #标签）'" aria-label="记忆主张" />
        <select v-model="kind" aria-label="类型"><option v-for="[value, label] in kinds" :key="value" :value="value">{{ label }}</option></select>
        <select v-model="scene" aria-label="场景"><option value="any">任意场景</option><option value="chat">沟通</option><option value="coding">编码</option><option value="computer">电脑</option></select>
        <input v-model="scope" maxlength="200" placeholder="作用域 global / 路径 / 站点" aria-label="作用域" />
        <button class="primary" :disabled="saving">{{ id ? '更新' : '记住' }}</button>
        <button v-if="id" type="button" class="ghost" @click="cancel">取消</button>
      </form>

      <div v-if="canManage && tab === 'active' && selected.length >= 2" class="bulk-bar">
        <span>已选 {{ selected.length }} 条</span>
        <button type="button" class="primary sm" :disabled="bulkBusy" @click="mergeSelected">{{ bulkBusy ? '合并中…' : '合并所选' }}</button>
        <button type="button" class="ghost sm" :disabled="bulkBusy" @click="selected = []">清空</button>
      </div>

      <div v-if="canManage && tab === 'pending' && filtered.length" class="bulk-bar pending-bulk">
        <label class="bulk-select-all">
          <input type="checkbox" :checked="allFilteredSelected" :disabled="bulkBusy" @change="toggleSelectAllFiltered" />
          <span>{{ selected.length ? `已选 ${selected.length} / ${filtered.length} 条` : `全选待确认 (${filtered.length})` }}</span>
        </label>
        <button type="button" class="primary sm" :disabled="bulkBusy || !selected.length" @click="bulkResolvePending('confirm')">{{ bulkBusy ? '处理中…' : `批量确认 (${selected.length})` }}</button>
        <button type="button" class="sm danger-text" :disabled="bulkBusy || !selected.length" @click="bulkResolvePending('drop')">批量丢弃 ({{ selected.length }})</button>
        <button v-if="selected.length" type="button" class="ghost sm" :disabled="bulkBusy" @click="selected = []">清空</button>
      </div>

      <div v-if="!filtered.length" class="empty-state"><Icon name="memory" :size="28" /><strong>{{ tab === 'pending' ? '没有待确认记忆' : tab === 'archived' ? '归档为空' : '还没有记忆' }}</strong><span>{{ tab === 'active' ? '热心市民会在工作中积累记忆，你也可以在上方手动添加。' : '冲突与草稿会出现在这里。' }}</span></div>
      <ul v-else class="memory-list">
        <li v-for="m in filtered" :key="m.id" :class="{ editing: id === m.id, conflict: m.status === 'conflict', draft: m.status === 'draft' }">
          <label v-if="canManage && (tab === 'active' || tab === 'pending')" class="check"><input type="checkbox" :checked="selected.includes(m.id)" :disabled="bulkBusy" @change="toggle(m.id)" :aria-label="'选择 ' + (m.claim || m.text)" /></label>
          <span class="kind">{{ kindLabel[m.kind] || '记忆' }}</span>
          <div class="body">
            <p>{{ m.claim || m.text }}</p>
            <div class="meta">
              <span v-if="m.status === 'active'" class="tag">{{ recallLabel[memoryRecallMode(m)] }}</span>
              <span v-else>{{ statusLabel[m.status || 'active'] }}</span>
              <span v-if="m.status === 'archived' && m.audit?.autoCleaned" class="auto-cleaned-badge">自动清理</span>
              <span>{{ m.scene || 'any' }} · {{ m.scope || 'global' }}</span>
              <span v-for="t in (m.tags || [])" :key="t" class="tag">#{{ t }}</span>
              <span title="可信度">可信 {{ pct(m.confidence) }}%</span>
              <span title="有用度">有用 {{ pct(m.usefulness) }}%</span>
              <span v-if="m.source === 'model'">模型记录</span>
              <span v-else-if="m.source === 'extract'">交付提炼</span>
              <span v-if="m.lastUsedAt || m.usedAt">用过</span>
            </div>
            <div v-if="m.status === 'archived' && m.audit?.autoCleaned && (m.audit.reason || m.audit.matchedRule)" class="audit-note">
              <span v-if="m.audit.reason">清理原因：{{ m.audit.reason }}</span>
              <span v-if="m.audit.matchedRule" class="audit-rule">命中规则：{{ m.audit.matchedRule }}</span>
            </div>
          </div>
          <div v-if="canManage" class="row-actions">
            <button v-if="m.status === 'active' && memoryRecallMode(m) === 'search'" type="button" class="sm" title="确认后仅在相关任务中提示" :disabled="isItemBusy(m.id)" @click="doResolve('confirm', m)">确认</button>
            <button v-if="m.status === 'draft' || m.status === 'conflict'" type="button" class="sm" :disabled="isItemBusy(m.id)" @click="doResolve('confirm', m)">确认</button>
            <button v-if="m.status === 'conflict'" type="button" class="sm ghost" :disabled="isItemBusy(m.id)" @click="doResolve('drop', m)">丢弃</button>
            <button v-if="m.status === 'archived'" type="button" class="sm" :disabled="isItemBusy(m.id)" @click="doResolve('restore', m)">恢复</button>
            <button v-else-if="m.status === 'active'" type="button" class="sm ghost" :disabled="isItemBusy(m.id)" @click="doPin(m)">{{ m.pinned ? '取消钉选' : '钉选' }}</button>
            <button v-if="m.status === 'active'" type="button" class="sm icon" aria-label="归档记忆" title="归档，停止使用这条记忆" :disabled="isItemBusy(m.id)" @click="doResolve('archive', m)"><Icon name="archive" :size="14" /></button>
            <button type="button" class="sm icon" aria-label="编辑记忆" title="编辑" :disabled="isItemBusy(m.id)" @click="edit(m)"><Icon name="edit" :size="14" /></button>
            <button type="button" class="sm icon danger-text" aria-label="忘记这条记忆" title="忘记" :disabled="isItemBusy(m.id)" @click="doForget(m)"><Icon name="trash" :size="14" /></button>
          </div>
        </li>
      </ul>
    </div>
    <div
      v-if="undoToast"
      class="undo-toast"
      role="status"
      aria-live="polite"
      @mouseenter="pauseUndoTimer"
      @mouseleave="resumeUndoTimer"
    >
      <span class="undo-text">已忘记「{{ undoToast.label }}」</span>
      <button type="button" class="sm primary" @click="undoForget">撤销</button>
      <button type="button" class="icon sm" aria-label="立即确认删除" title="关闭" @click="flushUndoForget"><Icon name="close" :size="13" /></button>
    </div>
  </div>
</template>
<style scoped>
.section-inner { max-width: 1040px; }
.section-heading { align-items: flex-start; }
.heading-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.search { display: flex; align-items: center; gap: 6px; padding-left: 10px; border: 1px solid var(--border-strong); border-radius: var(--r-md); background: var(--surface); color: var(--muted); }
.search input { width: 180px; border: 0; box-shadow: none !important; padding-left: 0; }
.tabs { display: flex; gap: 6px; margin: 0 0 12px; }
.tabs button { border: 1px solid var(--border); background: var(--surface); border-radius: 999px; padding: 6px 12px; color: var(--text-2); }
.tabs button.on { background: var(--accent-softer); border-color: var(--accent); color: var(--accent-text); font-weight: 600; }
.memory-form { display: grid; grid-template-columns: minmax(0, 1fr) 110px 110px minmax(120px, 180px) auto auto; gap: 8px; margin-bottom: 12px; }
.memory-form.editing input:first-child { border-color: var(--accent); }
.bulk-bar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 10px; color: var(--text-2); font-size: 13px; }
.bulk-bar.pending-bulk { padding: 8px 12px; border: 1px solid var(--border); border-radius: var(--r-md); background: var(--surface-2); }
.bulk-select-all { display: inline-flex; align-items: center; gap: 6px; margin-right: auto; font-size: 12.5px; cursor: pointer; }
.undo-toast { position: fixed; left: 50%; bottom: 24px; z-index: 60; transform: translateX(-50%); display: flex; align-items: center; gap: 10px; max-width: min(460px, calc(100vw - 24px)); padding: 8px 10px 8px 14px; border: 1px solid var(--border-strong); border-radius: var(--r-lg); background: var(--bg-float, var(--surface)); box-shadow: var(--sh-lg); font-size: 13px; animation: rise-in .14s ease; }
.undo-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text); }
.memory-list { margin: 0; padding: 0; list-style: none; border: 1px solid var(--border); border-radius: var(--r-lg); background: var(--surface); }
.memory-list li { display: flex; align-items: flex-start; gap: 12px; min-height: 44px; padding: 10px 10px 10px 14px; }
.memory-list li + li { border-top: 1px solid var(--border); }
.memory-list li.editing { background: var(--accent-softer); }
.memory-list li.conflict { background: var(--warn-soft); }
.memory-list li.draft { background: var(--info-soft); }
.check { margin-top: 4px; }
.kind { flex: none; min-width: 44px; padding: 2px 8px; border-radius: 4px; background: var(--surface-3); color: var(--text-2); font-size: 11px; text-align: center; margin-top: 2px; }
.body { flex: 1; min-width: 0; }
.body p { margin: 0; line-height: 1.55; overflow-wrap: anywhere; }
.meta { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 4px; color: var(--muted); font-size: 11px; }
.meta .tag { padding: 0 6px; border-radius: 4px; background: var(--accent-softer); color: var(--accent-text); }
.meta .auto-cleaned-badge { padding: 0 6px; border-radius: 4px; border: 1px solid var(--warn-border); background: var(--warn-soft); color: var(--warn); font-weight: 500; }
.audit-note { display: flex; flex-wrap: wrap; gap: 4px 10px; margin-top: 4px; color: var(--text-2); font-size: 11.5px; line-height: 1.45; }
.audit-rule { color: var(--muted); }
.row-actions { display: flex; flex: none; flex-wrap: wrap; gap: 4px; justify-content: flex-end; }
@media (max-width: 900px) {
  .memory-form { grid-template-columns: 1fr 1fr; }
  .memory-form input:first-child { grid-column: 1 / -1; }
  .memory-list li { flex-wrap: wrap; }
  .row-actions { width: 100%; justify-content: flex-end; }
  .search input { width: 120px; }
}

/* The desktop tool may occupy a narrow, adjustable right pane. */
@container employee-auxiliary (max-width: 900px) {
  .memory-form { grid-template-columns: 1fr 1fr; }
  .memory-form input:first-child { grid-column: 1 / -1; }
  .memory-list li { flex-wrap: wrap; }
  .row-actions { width: 100%; justify-content: flex-end; }
  .search input { width: 120px; }
}
@container employee-auxiliary (max-width: 639px) {
  .section-heading { flex-wrap:wrap; }
  .section-heading > div:first-child { min-width:0; }
  .heading-actions { max-width:100%; }
  .memory-form { grid-template-columns:repeat(2,minmax(0,1fr)); }
  .memory-form :is(input,select) { min-width:0; max-width:100%; }
  .tabs { flex-wrap:wrap; }
  .search { min-width:0; }
  .search input { max-width:100%; }
}
</style>
