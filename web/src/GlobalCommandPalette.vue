<script setup vapor>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import Icon from "./Icon.vue";
import { isScheduleRun, isScheduleTemplate, scheduleRunStatusLabel, scheduleRunStatusTone, scheduleTemplateStatusLabel, scheduleTemplateStatusTone, shortTime, taskLabel, taskTone } from "./task-status";
import { taskDisplayTitle } from "./conversation";
import { highlightParts } from "../../shared/task-search";
import { isImeEvent } from "./mention.js";

const CATEGORY_TABS = [
  { id: "all", label: "全部" },
  { id: "employee", label: "热心市民" },
  { id: "group", label: "群聊" },
  { id: "task", label: "任务" },
  { id: "page", label: "页面" },
];

const KIND_LABELS = {
  employee: "热心市民",
  group: "群聊",
  task: "任务",
  page: "快捷跳转",
};

const props = defineProps({
  open: Boolean,
  employees: { type: Array, default: () => [] },
  groups: { type: Array, default: () => [] },
  tasks: { type: Array, default: () => [] },
  searchTasksRemote: Function,
  pages: { type: Array, default: () => [] },
  isAdmin: Boolean,
  canExecute: { type: Boolean, default: true },
  canCreateBot: { type: Boolean, default: undefined },
  selectedEmployeeId: String,
  selectedGroupId: String,
  currentView: String,
  bindGlobalShortcut: { type: Boolean, default: false },
});

const emit = defineEmits([
  "close",
  "update:open",
  "select",
  "select-employee",
  "select-group",
  "select-task",
  "navigate",
]);

const inputEl = ref(null);
const listEl = ref(null);
const query = ref("");
const category = ref("all");
const activeIndex = ref(0);
let previousFocus = null;
let composing = false;
let compositionGuardUntil = 0;

const norm = (value) => String(value || "").normalize("NFKC").toLowerCase().trim();

const defaultPages = computed(() => {
  const list = [
    { id: "workspace", label: "文件管理", subtitle: "查看与管理工作区文件", icon: "folder", keywords: "files workspace wenjian" },
    { id: "experiences", label: "经验图谱", subtitle: "浏览复用过的经验与知识", icon: "graph", keywords: "experience jingyan" },
    { id: "resources", label: "资源", subtitle: "查看可用资源与环境", icon: "layers", keywords: "resources ziyuan" },
    { id: "usage", label: "Token 统计", subtitle: "用量与成本趋势分析", icon: "clock", keywords: "token usage stats tongji" },
    { id: "chat", label: "普通对话", subtitle: "打开独立对话会话", icon: "chat", keywords: "chat session duihua" },
    { id: "settings", label: "设置", subtitle: "偏好、凭据、MCP 与触发器设置", icon: "settings", keywords: "settings config shezhi" },
  ];
  const allowCreateBot = props.canCreateBot !== undefined ? props.canCreateBot : props.canExecute;
  if (allowCreateBot) {
    list.push(
      { id: "create-employee", label: "新建热心市民", subtitle: "召唤一位新的热心市民", icon: "plus", keywords: "new create employee summon xinjian" },
    );
  }
  if (props.canExecute) {
    list.push(
      { id: "create-group", label: "发起群聊", subtitle: "拉起多成员与热心市民协作群", icon: "users", keywords: "new group chat qunliao" },
    );
  }
  if (props.isAdmin) {
    list.push(
      { id: "debug", label: "调试会话", subtitle: "管理员会话与执行追踪", icon: "code", keywords: "debug sessions tiaoshi" },
      { id: "account", label: "账号与权限", subtitle: "管理成员账号与角色", icon: "user", keywords: "accounts users zhanghao" },
    );
  }
  return list;
});

const effectivePages = computed(() => (props.pages?.length ? props.pages : defaultPages.value).filter((p) => p && !p.disabled));

// Support optional quick prefix filters: `@` employees, `#` tasks, `>` pages.
const parsedQuery = computed(() => {
  const raw = query.value.trim();
  if (raw.startsWith("@")) return { prefixKind: "employee", term: raw.slice(1).trim() };
  if (raw.startsWith("#")) return { prefixKind: "task", term: raw.slice(1).trim() };
  if (raw.startsWith(">")) return { prefixKind: "page", term: raw.slice(1).trim() };
  return { prefixKind: "", term: raw };
});

const activeCategory = computed(() => parsedQuery.value.prefixKind || category.value);
const searchTerm = computed(() => parsedQuery.value.term);

function scoreText(term, primary, secondary = "", extra = "") {
  if (!term) return 10;
  const q = norm(term);
  const p = norm(primary);
  const s = norm(secondary);
  const e = norm(extra);
  if (p === q) return 100;
  if (p.startsWith(q)) return 80;
  if (p.includes(q)) return 60;
  if (s.startsWith(q)) return 45;
  if (s.includes(q)) return 35;
  if (e.includes(q)) return 20;
  return -1;
}

const employeeItems = computed(() => {
  const term = searchTerm.value;
  const out = [];
  for (let i = 0; i < (props.employees || []).length; i++) {
    const emp = props.employees[i];
    if (!emp?.id) continue;
    const isCurrent = emp.id === props.selectedEmployeeId && props.currentView === "employee";
    const hints = [];
    if (emp.attentionTasks) hints.push(`${emp.attentionTasks} 项待处理`);
    if (emp.runningTasks) hints.push(`${emp.runningTasks} 项进行中`);
    if (emp.sleeping) hints.push("睡眠中");
    if (emp.hint) hints.push(emp.hint);
    const subtitle = hints.join(" · ") || (isCurrent ? "当前会话" : "热心市民");
    const score = scoreText(term, emp.name || emp.id, subtitle, emp.id);
    if (score < 0) continue;
    const boost = (emp.attentionTasks ? 6 : 0) + (emp.unread ? 4 : 0) + (isCurrent ? 2 : 0);
    out.push({
      key: `employee:${emp.id}`,
      kind: "employee",
      id: emp.id,
      title: emp.name || emp.id,
      subtitle,
      badge: emp.attentionTasks ? `待处理 ${emp.attentionTasks}` : emp.unread ? `${emp.unread > 99 ? "99+" : emp.unread} 未读` : isCurrent ? "当前" : "",
      badgeTone: emp.attentionTasks ? "warn" : emp.unread ? "info" : "neutral",
      icon: "user",
      score: score + boost,
      order: i,
      raw: emp,
    });
  }
  out.sort((a, b) => b.score - a.score || a.order - b.order);
  return out.slice(0, term ? 12 : 8);
});

const groupItems = computed(() => {
  const term = searchTerm.value;
  const out = [];
  for (let i = 0; i < (props.groups || []).length; i++) {
    const grp = props.groups[i];
    if (!grp?.id) continue;
    const isCurrent = grp.id === props.selectedGroupId && props.currentView === "group";
    const memberSummary = grp.employees?.length || grp.users?.length
      ? `${grp.users?.length || 0} 位用户 · ${grp.employees?.length || 0} 位热心市民`
      : (grp.lastText || "群聊协作");
    const score = scoreText(term, grp.name || grp.id, memberSummary, `${grp.id} ${grp.lastText || ""}`);
    if (score < 0) continue;
    const boost = (grp.unread ? 5 : 0) + (isCurrent ? 2 : 0);
    out.push({
      key: `group:${grp.id}`,
      kind: "group",
      id: grp.id,
      title: grp.name || "群聊",
      subtitle: memberSummary,
      badge: grp.unread ? `${grp.unread > 99 ? "99+" : grp.unread} 未读` : isCurrent ? "当前" : "",
      badgeTone: grp.unread ? "info" : "neutral",
      icon: "users",
      score: score + boost,
      order: i,
      raw: grp,
    });
  }
  out.sort((a, b) => b.score - a.score || a.order - b.order);
  return out.slice(0, term ? 10 : 6);
});

// 面板本地只有当前 Bot 的近期任务，输入关键词时再对自有 Bot 做全文检索补全。
const remoteTasks = ref([]);
const searchingTasks = ref(false);
let remoteSeq = 0, remoteTimer = null, remoteController;
const remoteTerm = computed(() =>
  (activeCategory.value === "all" || activeCategory.value === "task") && searchTerm.value ? searchTerm.value : "",
);
watch(remoteTerm, (term) => {
  clearTimeout(remoteTimer);
  remoteController?.abort();
  const seq = ++remoteSeq;
  remoteTasks.value = [];
  searchingTasks.value = false;
  if (!term || !props.searchTasksRemote) return;
  searchingTasks.value = true;
  remoteTimer = setTimeout(async () => {
    remoteController = new AbortController();
    try {
      const list = await props.searchTasksRemote(term, remoteController.signal);
      if (seq === remoteSeq) remoteTasks.value = Array.isArray(list) ? list : [];
    } catch {
      if (seq === remoteSeq) remoteTasks.value = [];
    } finally {
      if (seq === remoteSeq) searchingTasks.value = false;
    }
  }, 200);
});

const taskItems = computed(() => {
  const term = searchTerm.value;
  const seqTerm = norm(term).replace(/^#/, "");
  const out = [];
  for (let i = 0; i < (props.tasks || []).length; i++) {
    const task = props.tasks[i];
    if (!task?.id) continue;
    if (!term && task.scheduleTemplateId && task.silent && task.status === "done") continue;
    const isTpl = isScheduleTemplate(task);
    const isRun = isScheduleRun(task);
    const title = taskDisplayTitle(task) || task.text || task.title || task.id;
    const empName = task.employeeName || task.memberName || "";
    const statusText = isTpl ? scheduleTemplateStatusLabel(task) : isRun ? scheduleRunStatusLabel(task) : taskLabel(task.status);
    const statusTone = isTpl ? scheduleTemplateStatusTone(task) : isRun ? scheduleRunStatusTone(task) : taskTone(task.status);
    const seqStr = task.chainSeq != null ? String(task.chainSeq) : (task.runSeq != null ? String(task.runSeq) : "");
    const schedLabel = isTpl ? "定时规则" : isRun ? `定时 #${task.runSeq || "?"}` : "";
    let score = scoreText(term, title, `${empName} ${statusText} ${schedLabel} ${task.branchLabel || ""}`, `${task.id} ${task.key || ""} ${task.text || ""}`);
    if (term && seqStr && seqStr === seqTerm) score = Math.max(score, 95);
    if (score < 0) continue;
    const activeBoost = ["waiting", "approval"].includes(task.status) ? 8 : ["running", "recovering"].includes(task.status) ? 5 : 0;
    const stamp = task.finishedAt || task.scheduleFiredAt || task.createdAt || 0;
    out.push({
      key: `task:${task.employeeId || task.memberId || ""}:${task.id}`,
      kind: "task",
      id: task.id,
      title,
      subtitle: [empName, schedLabel, task.chainSeq ? `#${task.chainSeq}` : "", stamp ? shortTime(stamp) : ""].filter(Boolean).join(" · "),
      status: task.status,
      statusLabel: statusText,
      statusTone,
      icon: isTpl || isRun ? "repeat" : "tasks",
      score: score + activeBoost,
      stamp,
      order: i,
      raw: task,
    });
  }
  const seen = new Set(out.map((row) => row.key));
  remoteTasks.value.forEach((hit, index) => {
    const key = `task:${hit?.employeeId || ""}:${hit?.id || ""}`;
    if (!hit?.id || seen.has(key)) return;
    seen.add(key);
    const stamp = hit.finishedAt || hit.createdAt || 0;
    const sched = hit.scheduleTemplateId ? `定时 #${hit.runSeq || "?"}` : hit.isScheduleTemplate ? "定时规则" : "";
    out.push({
      key,
      kind: "task",
      id: hit.id,
      title: hit.title || hit.id,
      subtitle: [hit.employeeName, hit.hitField && hit.hitField !== "标题" ? hit.hitField : "", sched, stamp ? shortTime(stamp) : ""].filter(Boolean).join(" · "),
      status: hit.status,
      statusLabel: taskLabel(hit.status),
      statusTone: taskTone(hit.status),
      icon: hit.scheduleTemplateId || hit.isScheduleTemplate ? "repeat" : "tasks",
      // 远端只分两档，以免正文命中抢在本地精确匹配之前。
      score: hit.hitField === "标题" ? 60 : 45,
      stamp,
      rank: index,
      order: 1000 + index,
      raw: hit,
    });
  });
  // 同档时远端按服务端相关性排，避免较新的低相关任务挤掉早期高相关任务。
  out.sort((a, b) => b.score - a.score || (a.rank ?? -1) - (b.rank ?? -1) || b.stamp - a.stamp || a.order - b.order);
  return out.slice(0, term ? (activeCategory.value === "task" ? 40 : 16) : 8);
});

const pageItems = computed(() => {
  const term = searchTerm.value;
  const out = [];
  for (let i = 0; i < effectivePages.value.length; i++) {
    const page = effectivePages.value[i];
    const isCurrent = page.id === props.currentView;
    const score = scoreText(term, page.label || page.id, page.subtitle || "", `${page.id} ${page.keywords || ""}`);
    if (score < 0) continue;
    out.push({
      key: `page:${page.id}`,
      kind: "page",
      id: page.id,
      title: page.label || page.id,
      subtitle: page.subtitle || "",
      badge: page.badge || (isCurrent ? "当前" : ""),
      badgeTone: "neutral",
      icon: page.icon || "right",
      score,
      order: i,
      raw: page,
    });
  }
  out.sort((a, b) => b.score - a.score || a.order - b.order);
  return out.slice(0, 12);
});

const flatResults = computed(() => {
  const cat = activeCategory.value;
  if (cat === "employee") return employeeItems.value;
  if (cat === "group") return groupItems.value;
  if (cat === "task") return taskItems.value;
  if (cat === "page") return pageItems.value;
  const combined = [
    ...employeeItems.value,
    ...groupItems.value,
    ...taskItems.value,
    ...pageItems.value,
  ];
  if (searchTerm.value) {
    combined.sort((a, b) => b.score - a.score);
    return combined.slice(0, 32);
  }
  return combined;
});

// Pre-compute section headers for the "all" view without a query (grouped cleanly by kind).
const rows = computed(() => {
  const list = flatResults.value;
  const grouped = activeCategory.value === "all" && !searchTerm.value;
  let lastKind = "";
  return list.map((item, index) => {
    const sectionHeader = grouped && item.kind !== lastKind ? KIND_LABELS[item.kind] : "";
    lastKind = item.kind;
    return { ...item, index, sectionHeader };
  });
});

function close(restoreFocus = true) {
  emit("update:open", false);
  emit("close");
  if (restoreFocus && previousFocus && typeof previousFocus.focus === "function") {
    const target = previousFocus;
    previousFocus = null;
    void nextTick(() => {
      try { if (target.isConnected) target.focus({ preventScroll: true }); } catch {}
    });
  } else {
    previousFocus = null;
  }
}

function choose(row) {
  if (!row) return;
  if (row.kind === "employee") {
    emit("select", { kind: "employee", id: row.id, item: row.raw });
    emit("select-employee", row.id, row.raw);
  } else if (row.kind === "group") {
    emit("select", { kind: "group", id: row.id, item: row.raw });
    emit("select-group", row.id, row.raw);
  } else if (row.kind === "task") {
    const employeeId = row.raw?.employeeId || row.raw?.memberId || "";
    const groupId = row.raw?.groupId || row.raw?.group?.groupId || "";
    emit("select", { kind: "task", id: row.id, employeeId, groupId, item: row.raw });
    emit("select-task", { taskId: row.id, employeeId, groupId, task: row.raw });
  } else {
    emit("select", { kind: "page", id: row.id, item: row.raw });
    emit("navigate", row.id, row.raw);
  }
  close(false);
}

function scrollActiveIntoView() {
  void nextTick(() => {
    const el = listEl.value?.querySelector(`[data-palette-index="${activeIndex.value}"]`);
    el?.scrollIntoView?.({ block: "nearest" });
  });
}

function onCompositionStart() {
  composing = true;
}
function onCompositionEnd() {
  composing = false;
  compositionGuardUntil = Date.now() + 50;
}

function onKeydown(event) {
  if (!props.open) return;
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    close(true);
    return;
  }
  if (composing || isImeEvent(event, compositionGuardUntil)) return;
  const count = flatResults.value.length;
  if (event.key === "ArrowDown") {
    event.preventDefault();
    if (count) {
      activeIndex.value = (activeIndex.value + 1) % count;
      scrollActiveIntoView();
    }
    return;
  }
  if (event.key === "ArrowUp") {
    event.preventDefault();
    if (count) {
      activeIndex.value = (activeIndex.value - 1 + count) % count;
      scrollActiveIntoView();
    }
    return;
  }
  if (event.key === "Home" && count) {
    event.preventDefault();
    activeIndex.value = 0;
    scrollActiveIntoView();
    return;
  }
  if (event.key === "End" && count) {
    event.preventDefault();
    activeIndex.value = count - 1;
    scrollActiveIntoView();
    return;
  }
  if (event.key === "Tab" && !parsedQuery.value.prefixKind) {
    event.preventDefault();
    const idx = CATEGORY_TABS.findIndex((t) => t.id === category.value);
    const step = event.shiftKey ? -1 : 1;
    category.value = CATEGORY_TABS[(idx + step + CATEGORY_TABS.length) % CATEGORY_TABS.length].id;
    activeIndex.value = 0;
    return;
  }
  if (event.key === "Enter" && !event.ctrlKey && !event.metaKey && !event.altKey) {
    if (count && activeIndex.value >= 0 && activeIndex.value < count) {
      event.preventDefault();
      choose(flatResults.value[activeIndex.value]);
    }
  }
}

function onGlobalKeydown(event) {
  if (!props.bindGlobalShortcut) return;
  if ((event.ctrlKey || event.metaKey) && !event.altKey && String(event.key).toLowerCase() === "k") {
    event.preventDefault();
    if (props.open) close(true);
    else emit("update:open", true);
  }
}

watch(() => props.open, (isOpen) => {
  if (isOpen) {
    previousFocus = typeof document !== "undefined" ? document.activeElement : null;
    query.value = "";
    category.value = "all";
    activeIndex.value = 0;
    void nextTick(() => {
      inputEl.value?.focus();
      inputEl.value?.select?.();
    });
  } else {
    clearTimeout(remoteTimer);
    remoteController?.abort();
    remoteSeq++;
    remoteTasks.value = [];
    searchingTasks.value = false;
  }
});

watch([query, category], () => {
  activeIndex.value = 0;
});

let listScope = "";
watch(flatResults, (list, previous) => {
  // 只有同一次查询的远端结果插入才按 key 跟住选中行；换词/换分类或原行消失都回到首条。
  const scope = activeCategory.value + "\n" + searchTerm.value;
  const sameScope = scope === listScope;
  listScope = scope;
  const keep = sameScope ? previous?.[activeIndex.value]?.key : "";
  const moved = keep ? list.findIndex((row) => row.key === keep) : -1;
  if (moved >= 0) activeIndex.value = moved;
  else if (!list.length) activeIndex.value = -1;
  else activeIndex.value = 0;
});

onMounted(() => {
  if (typeof window !== "undefined") window.addEventListener("keydown", onGlobalKeydown);
});
onBeforeUnmount(() => {
  clearTimeout(remoteTimer);
  remoteController?.abort();
  remoteSeq++;
  if (typeof window !== "undefined") window.removeEventListener("keydown", onGlobalKeydown);
});
</script>

<template>
  <div
    v-if="open"
    class="palette-backdrop"
    role="dialog"
    aria-modal="true"
    aria-label="全局快速切换与搜索"
    @pointerdown.self="close(true)"
    @keydown="onKeydown"
  >
    <div class="palette-dialog">
      <div class="palette-input-row">
        <Icon name="search" :size="16" class="palette-lead-icon" />
        <input
          ref="inputEl"
          v-model="query"
          type="text"
          class="palette-field"
          placeholder="搜索热心市民、群聊、任务或跳转页面…（支持 @ / # / > 前缀）"
          aria-label="全局搜索关键词"
          autocomplete="off"
          spellcheck="false"
          @compositionstart="onCompositionStart"
          @compositionend="onCompositionEnd"
        />
        <button
          v-if="query"
          type="button"
          class="ghost sm palette-clear"
          aria-label="清空搜索"
          @click="query = ''; inputEl?.focus()"
        >
          清空
        </button>
        <button type="button" class="icon sm" aria-label="关闭命令面板" @click="close(true)">
          <Icon name="close" :size="15" />
        </button>
      </div>

      <div class="palette-tabs" role="tablist" aria-label="按类型筛选">
        <button
          v-for="tab in CATEGORY_TABS"
          :key="tab.id"
          type="button"
          role="tab"
          class="palette-chip"
          :aria-selected="activeCategory === tab.id"
          @click="category = tab.id; if (parsedQuery.prefixKind) query = searchTerm; inputEl?.focus()"
        >
          {{ tab.label }}
        </button>
      </div>

      <div ref="listEl" class="palette-list" role="listbox" aria-label="匹配项">
        <div v-if="!rows.length" class="palette-empty">
          <Icon name="search" :size="20" />
          <p v-if="searchingTasks">正在检索历史任务…</p>
          <p v-else-if="searchTerm">没有找到与「{{ searchTerm }}」相关的结果</p>
          <p v-else>当前分类暂无可跳转项</p>
          <span class="hint">按 Tab 切换分类，或尝试输入不同关键词</span>
        </div>

        <template v-for="row in rows" :key="row.key">
          <div v-if="row.sectionHeader" class="palette-section">{{ row.sectionHeader }}</div>
          <button
            type="button"
            role="option"
            class="palette-item"
            :class="{ active: row.index === activeIndex }"
            :aria-selected="row.index === activeIndex"
            :data-palette-index="row.index"
            @mouseenter="activeIndex = row.index"
            @click="choose(row)"
          >
            <span class="palette-item-icon" :class="'kind-' + row.kind">
              <Icon :name="row.icon" :size="15" />
            </span>
            <span class="palette-item-main">
              <span class="palette-item-title truncate">
                <template v-for="(part, pi) in highlightParts(row.title, searchTerm)" :key="pi">
                  <mark v-if="part.match">{{ part.text }}</mark>
                  <template v-else>{{ part.text }}</template>
                </template>
              </span>
              <span v-if="row.subtitle" class="palette-item-sub truncate">{{ row.subtitle }}</span>
            </span>
            <span v-if="row.kind === 'task' && row.statusLabel" :class="['badge', row.statusTone]">{{ row.statusLabel }}</span>
            <span v-else-if="row.badge" :class="['badge', row.badgeTone === 'warn' ? 'warn' : row.badgeTone === 'info' ? 'info' : '']">{{ row.badge }}</span>
            <span v-else class="palette-kind-tag">{{ KIND_LABELS[row.kind] }}</span>
          </button>
        </template>
      </div>

      <footer class="palette-foot">
        <span>共 {{ rows.length }} 项{{ searchingTasks ? " · 正在检索历史任务…" : "" }}</span>
        <span class="palette-keys">
          <kbd>↑</kbd><kbd>↓</kbd> 选择
          <kbd>Tab</kbd> 分类
          <kbd>Enter</kbd> 跳转
          <kbd>Esc</kbd> 关闭
        </span>
      </footer>
    </div>
  </div>
</template>

<style scoped>
.palette-backdrop {
  position: fixed;
  inset: 0;
  z-index: 90;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: min(11vh, 88px) 16px 24px;
  background: rgb(15 20 30 / 44%);
  backdrop-filter: blur(2px);
  animation: fade-in .12s ease;
}
.palette-dialog {
  display: flex;
  flex-direction: column;
  width: min(620px, 100%);
  max-height: min(72vh, 580px);
  border: 1px solid var(--border);
  border-radius: 14px;
  background: var(--surface);
  box-shadow: 0 22px 52px rgb(15 23 42 / 24%), 0 2px 8px rgb(15 23 42 / 8%);
  overflow: hidden;
  animation: rise-in .14s ease;
}
.palette-input-row {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px 10px 16px;
  border-bottom: 1px solid var(--border);
  background: var(--surface);
}
.palette-lead-icon {
  flex: none;
  color: var(--muted);
}
.palette-field {
  flex: 1;
  min-width: 0;
  min-height: 32px;
  padding: 2px 4px;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: var(--text);
  font-size: 14px;
  box-shadow: none;
}
.palette-field:focus {
  border: 0;
  box-shadow: none;
  outline: none;
}
.palette-clear {
  padding: 0 7px;
  color: var(--muted);
  font-size: 12px;
}
.palette-tabs {
  flex: none;
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
  padding: 7px 14px;
  border-bottom: 1px solid var(--border);
  background: var(--bg);
}
.palette-chip {
  min-height: 24px;
  padding: 0 10px;
  border: 1px solid transparent;
  border-radius: 999px;
  background: transparent;
  color: var(--text-2);
  font-size: 12px;
  font-weight: 500;
}
.palette-chip:hover:not(:disabled) {
  background: var(--surface-3);
  color: var(--text);
}
.palette-chip[aria-selected="true"] {
  border-color: color-mix(in srgb, var(--accent) 26%, transparent);
  background: var(--accent-soft);
  color: var(--accent-text);
}
.palette-list {
  flex: 1;
  min-height: 160px;
  overflow-y: auto;
  padding: 6px 8px 8px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  scrollbar-width: thin;
}
.palette-section {
  padding: 8px 10px 4px;
  color: var(--muted);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: .02em;
}
.palette-section:first-child {
  padding-top: 4px;
}
.palette-empty {
  display: grid;
  justify-items: center;
  gap: 6px;
  padding: 40px 16px;
  color: var(--muted);
  text-align: center;
  font-size: 13px;
}
.palette-empty .icon-svg {
  color: var(--faint);
}
.palette-item {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: 10px;
  width: 100%;
  min-height: 42px;
  padding: 7px 10px;
  border: 1px solid transparent;
  border-radius: 10px;
  background: transparent;
  color: var(--text);
  font-weight: 400;
  text-align: left;
  transition: background .1s, border-color .1s;
}
.palette-item.active,
.palette-item:hover:not(:disabled) {
  border-color: color-mix(in srgb, var(--accent) 28%, var(--border));
  background: var(--accent-softer);
}
.palette-item-icon {
  display: grid;
  place-items: center;
  flex: none;
  width: 28px;
  height: 28px;
  border-radius: 8px;
  background: var(--surface-2);
  color: var(--text-2);
}
.palette-item-icon.kind-employee {
  background: var(--accent-soft);
  color: var(--accent-text);
}
.palette-item-icon.kind-group {
  background: var(--ok-soft);
  color: var(--ok);
}
.palette-item-icon.kind-task {
  background: var(--warn-soft);
  color: var(--warn);
}
.palette-item-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.palette-item-title {
  color: var(--text);
  font-size: 13px;
  font-weight: 500;
  line-height: 1.35;
}
.palette-item-sub {
  color: var(--muted);
  font-size: 11.5px;
  line-height: 1.35;
}
.palette-kind-tag {
  flex: none;
  color: var(--faint);
  font-size: 11px;
}
.palette-dialog mark {
  padding: 0 2px;
  border-radius: 3px;
  background: color-mix(in srgb, var(--accent) 18%, transparent);
  color: var(--accent-text);
  font-weight: 600;
}
.palette-foot {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 14px;
  border-top: 1px solid var(--border);
  background: var(--bg);
  color: var(--muted);
  font-size: 11.5px;
}
.palette-keys {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.palette-keys kbd {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 18px;
  padding: 0 4px;
  border: 1px solid var(--border-strong);
  border-radius: 4px;
  background: var(--surface);
  color: var(--text-2);
  font-size: 10.5px;
  line-height: 1;
}
@media (max-width: 640px) {
  .palette-backdrop { padding: 12px 8px; }
  .palette-dialog { max-height: 86dvh; }
  .palette-keys { display: none; }
}
</style>
