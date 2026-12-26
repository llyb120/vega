<script setup vapor>
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import Icon from "./Icon.vue";
import { taskLabel, taskTone, shortTime } from "./task-status";
import { highlightParts, searchTasks } from "../../shared/task-search";

const STATUS_TABS = [
  { id: "all", label: "全部" },
  { id: "active", label: "进行中" },
  { id: "attention", label: "待我处理" },
  { id: "waiting", label: "等待中" },
  { id: "ended", label: "已结束" },
];

const props = defineProps({
  open: Boolean,
  entries: { type: Array, default: () => [] },
  members: { type: Array, default: () => [] },
  searchRemote: Function,
  initialFilter: { type: String, default: "all" },
});

const emit = defineEmits(["close", "select"]);

const inputEl = ref(null);
const listEl = ref(null);
const query = ref("");
const statusFilter = ref("all");
const memberFilter = ref("");
const includeSilent = ref(false);
const activeIndex = ref(0);
const remoteHits = ref(null);
const remoteTotal = ref(0);
const searching = ref(false);

let searchSeq = 0;
let searchController;
let debounceTimer = null;

const localHits = computed(() =>
  searchTasks(props.entries || [], query.value, {
    status: statusFilter.value,
    memberId: memberFilter.value || undefined,
    includeSilent: includeSilent.value,
    limit: 60,
  }),
);

const results = computed(() => {
  const local = localHits.value;
  if (!remoteHits.value) return local;
  const byKey = new Map();
  for (const hit of remoteHits.value) {
    byKey.set(`${hit.memberId || ""}:${hit.id}`, hit);
  }
  for (const hit of local) {
    const key = `${hit.memberId || ""}:${hit.id}`;
    if (!byKey.has(key)) byKey.set(key, hit);
  }
  const merged = [...byKey.values()];
  if (query.value.trim()) {
    merged.sort((a, b) => (b.score || 0) - (a.score || 0) || ((b.finishedAt || b.createdAt || 0) - (a.finishedAt || a.createdAt || 0)));
  }
  return merged.slice(0, 60);
});

const hasQuery = computed(() => !!query.value.trim());
const totalHint = computed(() => {
  if (searching.value) return "正在检索全部任务内容…";
  if (hasQuery.value) {
    const suffix = props.searchRemote ? "（含历史与步骤产出）" : "";
    return `找到 ${results.value.length} 个匹配任务${suffix}`;
  }
  const count = remoteTotal.value || props.entries.length;
  return `近期任务 · 共 ${count} 个`;
});

function scheduleRemoteSearch() {
  clearTimeout(debounceTimer);
  searchController?.abort();
  if (!props.open || !props.searchRemote) {
    remoteHits.value = null;
    searching.value = false;
    return;
  }
  const q = query.value.trim();
  const status = statusFilter.value;
  const memberId = memberFilter.value;
  const wantSilent = includeSilent.value;
  const seq = ++searchSeq;
  if (!q) {
    remoteHits.value = null;
    searching.value = false;
    // Fetch total count / archive when switching status on empty query only if needed
    return;
  }
  searching.value = true;
  debounceTimer = setTimeout(async () => {
    try {
      searchController = new AbortController();
      const res = await props.searchRemote(q, status, memberId, wantSilent, searchController.signal);
      if (seq !== searchSeq || !props.open) return;
      remoteHits.value = Array.isArray(res?.hits) ? res.hits : [];
      remoteTotal.value = Number(res?.total) || 0;
    } catch {
      if (seq !== searchSeq) return;
      remoteHits.value = null;
    } finally {
      if (seq === searchSeq) searching.value = false;
    }
  }, 150);
}

function choose(hit) {
  if (!hit) return;
  emit("select", {
    taskId: hit.id,
    memberId: hit.memberId || "",
    title: hit.title,
    task: hit.task || null,
  });
  emit("close");
}

function scrollActiveIntoView() {
  nextTick(() => {
    const row = listEl.value?.querySelector(`[data-search-index="${activeIndex.value}"]`);
    row?.scrollIntoView?.({ block: "nearest" });
  });
}

function onKeydown(event) {
  if (!props.open) return;
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    emit("close");
    return;
  }
  const list = results.value;
  if (event.key === "ArrowDown") {
    event.preventDefault();
    if (list.length) {
      activeIndex.value = (activeIndex.value + 1) % list.length;
      scrollActiveIntoView();
    }
    return;
  }
  if (event.key === "ArrowUp") {
    event.preventDefault();
    if (list.length) {
      activeIndex.value = (activeIndex.value - 1 + list.length) % list.length;
      scrollActiveIntoView();
    }
    return;
  }
  if (event.key === "Enter" && !event.isComposing) {
    if (list.length && activeIndex.value >= 0 && activeIndex.value < list.length) {
      event.preventDefault();
      choose(list[activeIndex.value]);
    }
  }
}

watch(() => props.open, (isOpen) => {
  if (isOpen) {
    statusFilter.value = STATUS_TABS.some((t) => t.id === props.initialFilter) ? props.initialFilter : "all";
    memberFilter.value = "";
    includeSilent.value = false;
    activeIndex.value = 0;
    remoteHits.value = null;
    if (query.value.trim()) scheduleRemoteSearch();
    nextTick(() => {
      inputEl.value?.focus();
      inputEl.value?.select?.();
    });
  } else {
    clearTimeout(debounceTimer);
    searchController?.abort();
    searchSeq++;
    searching.value = false;
  }
});

watch([query, statusFilter, memberFilter, includeSilent], () => {
  activeIndex.value = 0;
  scheduleRemoteSearch();
});

watch(results, (list) => {
  if (activeIndex.value >= list.length) activeIndex.value = Math.max(0, list.length - 1);
});

onBeforeUnmount(() => {
  clearTimeout(debounceTimer);
  searchController?.abort();
  searchSeq++;
});
</script>

<template>
  <div
    v-if="open"
    class="task-search-backdrop"
    role="dialog"
    aria-modal="true"
    aria-label="搜索任务"
    @click.self="emit('close')"
    @keydown="onKeydown"
  >
    <div class="task-search-modal">
      <div class="search-input-row">
        <Icon name="search" :size="16" class="search-lead-icon" />
        <input
          ref="inputEl"
          v-model="query"
          type="text"
          class="search-field"
          placeholder="搜索任务、交付或 ID…" title="搜索任务标题、需求内容、交付结果、步骤产出或任务 ID"
          aria-label="搜索任务关键词"
        />
        <span v-if="searching" class="spinner" aria-hidden="true"></span>
        <button
          v-if="query"
          type="button"
          class="ghost sm search-clear-btn"
          aria-label="清空搜索"
          @click="query = ''; inputEl?.focus()"
        >
          清空
        </button>
        <span v-if="query" class="search-sep" aria-hidden="true"></span>
        <button type="button" class="icon sm" aria-label="关闭搜索面板" @click="emit('close')">
          <Icon name="close" :size="15" />
        </button>
      </div>

      <div class="search-filters">
        <div class="filter-chips" role="tablist" aria-label="按状态筛选">
          <button
            v-for="tab in STATUS_TABS"
            :key="tab.id"
            type="button"
            role="tab"
            class="chip"
            :aria-selected="statusFilter === tab.id"
            @click="statusFilter = tab.id"
          >
            {{ tab.label }}
          </button>
        </div>
        <button
          type="button"
          class="chip silent-toggle-chip"
          :aria-pressed="includeSilent"
          title="默认过滤无异常的静默定时巡检，点击可纳入检索"
          @click="includeSilent = !includeSilent"
        >
          <Icon :name="includeSilent ? 'eye' : 'eye-off'" :size="11" />
          <span>含静默巡检</span>
        </button>
        <div v-if="members.length > 1" class="filter-chips member-chips" aria-label="按热心市民筛选">
          <button
            type="button"
            class="chip"
            :aria-pressed="memberFilter === ''"
            @click="memberFilter = ''"
          >
            全部成员
          </button>
          <button
            v-for="m in members"
            :key="m.id"
            type="button"
            class="chip"
            :aria-pressed="memberFilter === m.id"
            @click="memberFilter = m.id"
          >
            {{ m.name }}
          </button>
        </div>
      </div>

      <div ref="listEl" class="search-results" role="listbox" aria-label="任务搜索结果">
        <div v-if="!results.length" class="search-empty">
          <Icon name="search" :size="20" />
          <p v-if="hasQuery">没有找到包含「{{ query.trim() }}」的任务</p>
          <p v-else>当前筛选下暂无任务</p>
          <span v-if="hasQuery" class="hint">试试换一个关键词，或切换上方状态筛选查看全部任务。</span>
        </div>

        <button
          v-for="(hit, idx) in results"
          :key="(hit.memberId || '') + ':' + hit.id"
          type="button"
          role="option"
          class="search-item"
          :class="{ active: idx === activeIndex }"
          :aria-selected="idx === activeIndex"
          :data-search-index="idx"
          :data-task-id="hit.id"
          @mouseenter="activeIndex = idx"
          @click="choose(hit)"
        >
          <div class="search-item-top">
            <span class="search-status" :class="taskTone(hit.status)">
              <i class="dot" aria-hidden="true"></i>
              {{ hit.silent && hit.status === 'done' ? '静默完成' : taskLabel(hit.status) }}
            </span>
            <span v-if="hit.isScheduleTemplate || (hit.task?.schedule?.repeat && !hit.task?.scheduleTemplateId)" class="search-sched-tag"><Icon name="repeat" :size="10" />定时规则</span>
            <span v-else-if="hit.scheduleTemplateId || hit.runSeq || hit.task?.scheduleTemplateId" class="search-sched-tag"><Icon name="repeat" :size="10" />定时 #{{ hit.runSeq || hit.task?.runSeq || '?' }}</span>
            <span v-if="hit.silent || hit.task?.silent" class="search-silent-tag">静默</span>
            <span v-if="hit.chainSeq" class="search-seq">#{{ hit.chainSeq }}</span>
            <span v-if="hit.memberName" class="search-member">{{ hit.memberName }}</span>
            <span v-if="hit.requesterName" class="search-requester">{{ hit.requesterName }} 发起</span>
            <time class="search-time">{{ shortTime(hit.finishedAt || hit.createdAt) }}</time>
          </div>

          <div class="search-item-title">
            <template v-for="(part, pi) in highlightParts(hit.title, query)" :key="pi">
              <mark v-if="part.match">{{ part.text }}</mark>
              <template v-else>{{ part.text }}</template>
            </template>
          </div>

          <div v-if="hit.snippet && (hit.snippet !== hit.title || (hit.hitField && hit.hitField !== '标题'))" class="search-item-snippet">
            <span v-if="hit.hitField && hit.hitField !== '标题'" class="hit-badge">{{ hit.hitField }}</span>
            <span class="snippet-text">
              <template v-for="(part, si) in highlightParts(hit.snippet, query)" :key="si">
                <mark v-if="part.match">{{ part.text }}</mark>
                <template v-else>{{ part.text }}</template>
              </template>
            </span>
          </div>
        </button>
      </div>

      <footer class="search-foot">
        <span class="search-count">{{ totalHint }}</span>
        <span class="search-keys">
          <kbd>↑</kbd><kbd>↓</kbd> 选择
          <kbd>Enter</kbd> 打开
          <kbd>Esc</kbd> 关闭
        </span>
      </footer>
    </div>
  </div>
</template>

<style scoped>
.task-search-backdrop {
  position: fixed;
  inset: 0;
  z-index: 80;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: min(10vh, 84px) 16px 24px;
  background: rgb(15 20 30 / 42%);
  backdrop-filter: blur(2px);
  animation: fade-in .12s ease;
}
.task-search-modal {
  display: flex;
  flex-direction: column;
  width: min(680px, 100%);
  max-height: min(74vh, 640px);
  border: 1px solid var(--border);
  border-radius: 14px;
  background: var(--surface);
  box-shadow: 0 20px 48px rgb(15 23 42 / 22%), 0 2px 8px rgb(15 23 42 / 8%);
  overflow: hidden;
  animation: rise-in .14s ease;
}
.search-input-row {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px 10px 16px;
  border-bottom: 1px solid var(--border);
  background: var(--surface);
}
.search-lead-icon {
  color: var(--muted);
  flex: none;
}
.search-field {
  flex: 1;
  min-width: 0;
  min-height: 30px;
  padding: 2px 4px;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: var(--text);
  font-size: 14px;
  box-shadow: none;
}
.search-field:focus {
  border: 0;
  box-shadow: none;
  outline: none;
}
.search-clear-btn {
  color: var(--muted);
  font-size: 12px;
  padding: 0 7px;
}
.search-sep {
  width: 1px;
  height: 16px;
  background: var(--border);
  flex: none;
}
.search-filters {
  flex: none;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  padding: 8px 16px;
  border-bottom: 1px solid var(--border);
  background: var(--bg);
}
.filter-chips {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}
.member-chips {
  padding-left: 10px;
  border-left: 1px solid var(--border);
}
.chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 24px;
  padding: 0 9px;
  border: 1px solid transparent;
  border-radius: 999px;
  background: transparent;
  color: var(--text-2);
  font-size: 12px;
  font-weight: 500;
}
.silent-toggle-chip {
  margin-left: auto;
  font-size: 11.5px;
  color: var(--muted);
}
.chip:hover:not(:disabled) {
  background: var(--surface-3);
  color: var(--text);
}
.chip[aria-selected="true"],
.chip[aria-pressed="true"] {
  border-color: color-mix(in srgb, var(--accent) 26%, transparent);
  background: var(--accent-soft);
  color: var(--accent-text);
}
.search-results {
  flex: 1;
  min-height: 160px;
  overflow-y: auto;
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  scrollbar-width: thin;
}
.search-empty {
  display: grid;
  justify-items: center;
  gap: 6px;
  padding: 40px 16px;
  color: var(--muted);
  text-align: center;
  font-size: 13px;
}
.search-empty .icon-svg {
  color: var(--faint);
}
.search-item {
  flex: none;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  justify-content: flex-start;
  gap: 4px;
  width: 100%;
  height: auto;
  min-height: auto;
  padding: 10px 12px;
  border: 1px solid transparent;
  border-radius: 10px;
  background: transparent;
  font-weight: 400;
  text-align: left;
  white-space: normal;
  overflow-wrap: anywhere;
  transition: background .1s, border-color .1s;
}
.search-item.active,
.search-item:hover:not(:disabled) {
  border-color: color-mix(in srgb, var(--accent) 28%, var(--border));
  background: var(--accent-softer);
}
.search-item-top {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
  font-size: 11.5px;
  color: var(--muted);
}
.search-status {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-weight: 600;
  color: var(--text-2);
}
.search-status .dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--muted);
}
.search-status.info { color: var(--accent-text); }
.search-status.info .dot { background: var(--accent); }
.search-status.warn { color: var(--warn); }
.search-status.warn .dot { background: var(--warn); }
.search-status.ok { color: var(--ok); font-weight: 500; }
.search-status.ok .dot { background: var(--ok); }
.search-status.danger { color: var(--danger); }
.search-status.danger .dot { background: var(--danger); }
.search-seq {
  font-weight: 600;
  color: var(--text-2);
  font-variant-numeric: tabular-nums;
}
.search-sched-tag {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 0 6px;
  border-radius: 999px;
  background: var(--accent-soft);
  color: var(--accent-text);
  font-size: 10.5px;
  font-weight: 500;
}
.search-silent-tag {
  padding: 0 5px;
  border-radius: 4px;
  background: var(--surface-3);
  color: var(--muted);
  font-size: 10.5px;
}
.search-member {
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--surface-3);
  color: var(--text-2);
  font-size: 11px;
}
.search-requester {
  color: var(--muted);
}
.search-time {
  margin-left: auto;
  font-size: 11px;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}
.search-item-title {
  color: var(--text);
  font-size: 13px;
  font-weight: 600;
  line-height: 1.45;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.search-item-snippet {
  display: flex;
  align-items: baseline;
  gap: 6px;
  color: var(--text-2);
  font-size: 12px;
  line-height: 1.5;
}
.hit-badge {
  flex: none;
  padding: 0 5px;
  border-radius: 4px;
  background: var(--surface-3);
  color: var(--text-2);
  font-size: 10.5px;
  font-weight: 500;
  line-height: 1.6;
}
.snippet-text {
  min-width: 0;
  flex: 1;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.task-search-modal mark {
  padding: 0 2px;
  border-radius: 3px;
  background: color-mix(in srgb, var(--accent) 18%, transparent);
  color: var(--accent-text);
  font-weight: 600;
}
.search-foot {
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
.search-keys {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.search-keys kbd {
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
@media (max-width: 767px) {
  .task-search-backdrop {
    top: var(--app-top, 0px);
    bottom: auto;
    height: var(--app-height, 100dvh);
    padding: max(8px, env(safe-area-inset-top, 0px)) 8px max(8px, env(safe-area-inset-bottom, 0px));
  }
  .task-search-modal { position: relative; height: 100%; max-height: 100%; }
  .search-input-row { padding: 2px 4px 2px 12px; gap: 4px; }
  .search-input-row button { min-height: 44px; min-width: 44px; }
  .search-field { font-size: 16px; }
  .search-filters { padding: 4px; gap: 4px; }
  .filter-chips { display: grid; width: 100%; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 1px; }
  .chip { padding: 0; min-height: var(--mobile-segment); min-width: 0; white-space: nowrap; border-radius: 8px; }
  .member-chips { display: flex; flex-wrap: nowrap; overflow-x: auto; padding-left: 0; border-left: 0; }
  .member-chips .chip { flex: none; padding: 0 8px; }
  .search-results { min-height: 0; overscroll-behavior: contain; padding: 4px; }
  .search-item { padding: 8px; }
  .search-item-title { font-size: 14px; }
  .search-foot { padding: 2px 108px 2px var(--mobile-gutter); min-height: 42px; }
  .silent-toggle-chip { position: absolute; bottom: 4px; right: 6px; padding: 0 6px; }
  .search-keys { display: none; }
}
</style>
