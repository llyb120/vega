<script setup vapor>
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from "vue";
import Icon from "./Icon.vue";
import EmployeeAvatar from "./EmployeeAvatar.vue";
import { theme } from "./theme.js";
import {
  CHRONICLE_KIND_META,
  formatChronicleWeather,
  formatShortTownDate,
  getZoneLabel,
} from "./town-ui.js";

const props = defineProps({
  api: Function,
  groupId: String,
  groupName: String,
  latestChronicle: Object,
  employees: { type: Array, default: () => [] },
});

const emit = defineEmits([
  "close",
  "focus-story",
  "open-task",
  "open-chat",
  "focus-npc",
  "marked-read",
]);

const TASK_MOMENT_KINDS = new Set([
  "task_done",
  "task_running",
  "task_attention",
  "task_failed",
  "task_created",
]);

const WEEKDAY_LABELS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

const LOOKBACK_OPTIONS = [
  { id: "today", label: "今天", days: 7, limit: 80 },
  { id: "7d", label: "近7天", days: 7, limit: 80 },
  { id: "14d", label: "近14天", days: 14, limit: 120 },
];

const activeView = ref("moments"); // "moments" | "archive"
const selectedEmployeeId = ref("");
const taskOnly = ref(false);
const lookbackWindow = ref("7d");
const glanceExpanded = ref(true);
const editorialExpanded = ref(false);

const issues = shallowRef(props.latestChronicle ? [props.latestChronicle] : []);
const activeIndex = ref(0);
const moments = shallowRef([]);
const memberSummaries = shallowRef([]);
const stats = shallowRef(null);

const loading = ref(false);
const loadedOnce = ref(false);
const error = ref("");

let fetchToken = 0;
let hasMarkedRead = false;
let loadedDays = 7;

const empMap = computed(() => {
  const map = new Map();
  for (const e of props.employees || []) {
    const id = e?.id || e?.employeeId;
    if (id) map.set(id, e);
  }
  return map;
});

const latestIssue = computed(() => issues.value[0] || props.latestChronicle || null);
const activeIssue = computed(() => issues.value[activeIndex.value] || latestIssue.value || null);

function formatBeijingDayKey(ms) {
  const d = new Date(ms + 8 * 3_600_000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function parseDayKeyUtc(dayKey) {
  if (typeof dayKey !== "string") return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dayKey.trim());
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return Number.isNaN(dt.getTime()) ? null : dt;
}

function shiftDayKey(dayKey, deltaDays) {
  const dt = parseDayKeyUtc(dayKey);
  if (!dt) return "";
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

const todayDayKey = computed(() => stats.value?.dayKey || formatBeijingDayKey(Date.now()));
const yesterdayDayKey = computed(() => shiftDayKey(todayDayKey.value, -1));

const headerDateText = computed(() => {
  const dt = parseDayKeyUtc(todayDayKey.value);
  if (!dt) return "";
  return `${dt.getUTCMonth() + 1}月${dt.getUTCDate()}日 · ${WEEKDAY_LABELS[dt.getUTCDay()]}`;
});

function formatDayGroupHeader(dayKey) {
  const dt = parseDayKeyUtc(dayKey);
  if (!dt) return { primary: dayKey || "近期", secondary: "" };
  const monthDay = `${dt.getUTCMonth() + 1}月${dt.getUTCDate()}日`;
  const weekday = WEEKDAY_LABELS[dt.getUTCDay()];
  if (dayKey === todayDayKey.value) {
    return { primary: "今天", secondary: `${monthDay} · ${weekday}` };
  }
  if (dayKey === yesterdayDayKey.value) {
    return { primary: "昨天", secondary: `${monthDay} · ${weekday}` };
  }
  const todayYear = todayDayKey.value.slice(0, 4);
  const keyYear = dayKey.slice(0, 4);
  return {
    primary: keyYear !== todayYear ? `${keyYear}年${monthDay}` : monthDay,
    secondary: weekday,
  };
}

function formatMomentTime(ts, dayKey) {
  const num = Number(ts);
  if (!Number.isFinite(num) || num <= 0) return "";
  const d = new Date(num + 8 * 3_600_000);
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  if (dayKey === todayDayKey.value) {
    const diff = Date.now() - num;
    if (diff >= 0 && diff < 60_000) return "刚刚";
    if (diff >= 60_000 && diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  }
  return `${hh}:${mm}`;
}

function restTagLabel(member) {
  if (!member) return "";
  if (member.sleeping) return "休眠";
  if (member.restState === "nap") return "午休";
  if (member.restState === "sleep") return "休息中";
  return "";
}

function resolveAuthorAvatar(moment) {
  if (moment?.authorAvatar) return moment.authorAvatar;
  return empMap.value.get(moment?.authorId)?.avatar || "";
}

function resolveMemberAvatar(member) {
  if (member?.avatar) return member.avatar;
  return empMap.value.get(member?.employeeId)?.avatar || "";
}

function normalizeCompare(text) {
  return String(text || "")
    .replace(/[\s「」『』【】()（）:：,，.。!！?？·—\-]/g, "")
    .toLowerCase();
}

function taskSummaryText(moment) {
  const summary = String(moment?.task?.summary || "").trim();
  if (!summary) return "";
  const normSummary = normalizeCompare(summary);
  if (!normSummary) return "";
  const normBody = normalizeCompare(moment?.text || "");
  const normTitle = normalizeCompare(moment?.task?.title || "");
  if (normBody && (normBody.includes(normSummary) || normSummary === normTitle)) {
    return "";
  }
  return summary;
}

function matchesEmployee(moment, empId) {
  if (!empId) return true;
  if (moment.authorId === empId) return true;
  if (moment.task?.employeeId === empId) return true;
  return Boolean((moment.participants || []).some((p) => p?.id === empId));
}

function otherParticipantsLabel(moment) {
  const list = (moment?.participants || []).filter((p) => p?.name && p.id !== moment.authorId);
  if (!list.length) return "";
  const names = list.slice(0, 3).map((p) => p.name);
  return list.length > 3 ? `与 ${names.join("、")} 等 ${list.length} 人` : `与 ${names.join("、")}`;
}

const headerStats = computed(() => ({
  completedToday: Math.max(0, Number(stats.value?.completedToday) || 0),
  runningCount: Math.max(0, Number(stats.value?.runningCount) || 0),
  attentionCount: Math.max(0, Number(stats.value?.attentionCount) || 0),
  totalTasks: Math.max(0, Number(stats.value?.totalTasks) || 0),
  totalMoments: Math.max(0, Number(stats.value?.totalMoments) || moments.value.length),
}));

const activeMember = computed(() => {
  if (!selectedEmployeeId.value) return null;
  return (
    memberSummaries.value.find((m) => m.employeeId === selectedEmployeeId.value) || null
  );
});

const hasActiveFilter = computed(
  () => Boolean(selectedEmployeeId.value) || taskOnly.value || lookbackWindow.value === "today",
);

const visibleMoments = computed(() => {
  const empId = selectedEmployeeId.value;
  const onlyTasks = taskOnly.value;
  const onlyToday = lookbackWindow.value === "today";
  const today = todayDayKey.value;
  return (moments.value || []).filter((m) => {
    if (!m) return false;
    if (empId && !matchesEmployee(m, empId)) return false;
    if (onlyTasks && !TASK_MOMENT_KINDS.has(m.kind) && !m.task) return false;
    if (onlyToday && m.dayKey !== today) return false;
    return true;
  });
});

const groupedMoments = computed(() => {
  const groups = [];
  const byDay = new Map();
  for (const item of visibleMoments.value) {
    const key = item.dayKey || formatBeijingDayKey(item.ts || Date.now());
    let group = byDay.get(key);
    if (!group) {
      const labels = formatDayGroupHeader(key);
      group = { dayKey: key, primary: labels.primary, secondary: labels.secondary, items: [] };
      byDay.set(key, group);
      groups.push(group);
    }
    group.items.push(item);
  }
  return groups;
});

function currentLookbackMeta() {
  return LOOKBACK_OPTIONS.find((opt) => opt.id === lookbackWindow.value) || LOOKBACK_OPTIONS[1];
}

async function fetchChronicles({ forceMarkRead = false } = {}) {
  if (!props.api || !props.groupId) return;
  const token = ++fetchToken;
  loading.value = true;
  error.value = "";
  const wantMarkRead = forceMarkRead || !hasMarkedRead;
  const meta = currentLookbackMeta();
  const params = new URLSearchParams();
  if (wantMarkRead) params.set("markRead", "1");
  params.set("days", String(meta.days));
  params.set("limit", String(meta.limit));
  if (selectedEmployeeId.value) params.set("employeeId", selectedEmployeeId.value);
  try {
    const res = await props.api(
      `/groups/${encodeURIComponent(props.groupId)}/town/chronicles?${params.toString()}`,
    );
    if (token !== fetchToken) return;
    loadedDays = meta.days;
    loadedOnce.value = true;
    // Defensive fallback if an older backend ever returns a bare TownChronicle[] array.
    if (Array.isArray(res)) {
      issues.value = res;
      if (activeIndex.value >= res.length) activeIndex.value = 0;
      moments.value = [];
      memberSummaries.value = [];
      stats.value = null;
      if (res.length > 0) activeView.value = "archive";
      if (!hasMarkedRead) {
        hasMarkedRead = true;
        emit("marked-read");
      }
      return;
    }
    if (res && typeof res === "object") {
      if (Array.isArray(res.chronicles)) {
        issues.value = res.chronicles;
        if (activeIndex.value >= res.chronicles.length) activeIndex.value = 0;
      }
      moments.value = Array.isArray(res.moments) ? res.moments : [];
      memberSummaries.value = Array.isArray(res.memberSummaries) ? res.memberSummaries : [];
      stats.value = res.stats && typeof res.stats === "object" ? res.stats : null;
      if (wantMarkRead || res.unread === false) {
        hasMarkedRead = true;
        emit("marked-read");
      }
    }
  } catch (e) {
    if (token !== fetchToken) return;
    error.value = e?.message || "加载工作室晨报失败";
  } finally {
    if (token === fetchToken) loading.value = false;
  }
}

function selectMember(employeeId) {
  const next = employeeId && selectedEmployeeId.value === employeeId ? "" : employeeId || "";
  if (next === selectedEmployeeId.value) return;
  selectedEmployeeId.value = next;
  activeView.value = "moments";
  void fetchChronicles();
}

function selectLookback(id) {
  if (lookbackWindow.value === id) return;
  const prevDays = loadedDays;
  lookbackWindow.value = id;
  const nextMeta = currentLookbackMeta();
  if (nextMeta.days !== prevDays || !loadedOnce.value) {
    void fetchChronicles();
  }
}

function resetFilters() {
  const hadEmployee = Boolean(selectedEmployeeId.value);
  const needDaysRefetch = loadedDays !== 7;
  selectedEmployeeId.value = "";
  taskOnly.value = false;
  lookbackWindow.value = "7d";
  if (hadEmployee || needDaysRefetch) {
    void fetchChronicles();
  }
}

function openTask(task) {
  if (!task?.canOpen || !task?.id) return;
  emit("open-task", {
    employeeId: task.employeeId || "",
    taskId: task.id,
    title: task.title || "",
  });
}

function openChat(employeeId, draft = "") {
  if (!employeeId || employeeId === "system") return;
  emit("open-chat", draft ? { employeeId, draft } : { employeeId });
}

function focusNpc(employeeId) {
  if (!employeeId || employeeId === "system") return;
  emit("focus-npc", { employeeId });
}

function memberSummaryCounts(member) {
  const parts = [];
  if (member.completedCount > 0) parts.push({ tone: "done", text: `完成 ${member.completedCount}` });
  if (member.runningCount > 0) parts.push({ tone: "running", text: `进行 ${member.runningCount}` });
  if (member.attentionCount > 0) parts.push({ tone: "attention", text: `待关注 ${member.attentionCount}` });
  if (member.failedCount > 0) parts.push({ tone: "failed", text: `异常 ${member.failedCount}` });
  return parts;
}

function storyActors(item) {
  return (item.involvedEmployeeIds || [])
    .map((id) => {
      const emp = empMap.value.get(id);
      if (!emp) return null;
      return { id, name: emp.name, avatar: emp.avatar || "" };
    })
    .filter(Boolean);
}

function kindInfo(kind) {
  return CHRONICLE_KIND_META[kind] || CHRONICLE_KIND_META.quirk;
}

function clickStory(item) {
  const leadId =
    item.involvedEmployeeIds?.find((id) => empMap.value.has(id)) ||
    item.involvedEmployeeIds?.[0] ||
    "";
  const draft =
    item.chatPromptHint || `刚在《工作室晨报》看到「${item.headline}」，来聊聊当时发生了什么！`;
  emit("focus-story", {
    employeeId: leadId,
    zone: item.zone,
    draft,
    headline: item.headline,
  });
}

function onKeydown(e) {
  if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    emit("close");
  }
}

onMounted(() => {
  window.addEventListener("keydown", onKeydown, true);
  void fetchChronicles({ forceMarkRead: true });
});

onBeforeUnmount(() => {
  window.removeEventListener("keydown", onKeydown, true);
});
</script>

<template>
  <div
    class="town-modal-backdrop"
    :data-town-theme="theme === 'ink-dark' ? 'dark' : 'light'"
    role="presentation"
    @click.self="emit('close')"
  >
    <section class="moments-modal" role="dialog" aria-modal="true" aria-label="晨报 · 团队朋友圈">
      <!-- COVER BANNER -->
      <header class="moments-cover">
        <div class="cover-top">
          <div class="cover-brand">
            <span class="cover-badge">晨报 · 团队朋友圈</span>
            <span v-if="headerDateText" class="cover-date">{{ headerDateText }}</span>
          </div>

          <div class="cover-actions">
            <div class="view-seg" role="tablist" aria-label="晨报视图切换">
              <button
                type="button"
                role="tab"
                class="view-seg-btn"
                :class="{ active: activeView === 'moments' }"
                :aria-selected="activeView === 'moments'"
                @click="activeView = 'moments'"
              >
                动态流
              </button>
              <button
                type="button"
                role="tab"
                class="view-seg-btn"
                :class="{ active: activeView === 'archive' }"
                :aria-selected="activeView === 'archive'"
                @click="activeView = 'archive'"
              >
                往期简报
                <span v-if="issues.length > 0" class="seg-count">{{ issues.length }}</span>
              </button>
            </div>
            <button
              type="button"
              class="glass-close-btn"
              aria-label="关闭晨报"
              title="关闭 (Esc)"
              @click="emit('close')"
            >
              <Icon name="close" :size="15" />
            </button>
          </div>
        </div>

        <div class="cover-main">
          <div class="cover-title-block">
            <h1>{{ groupName || "织星工作室" }}</h1>
            <p class="cover-sub">
              {{
                activeView === "moments"
                  ? "记录每位成员的任务交付、推进进展与团队日常"
                  : activeIssue?.subtitle || "团队交付进展、茶水间趣闻与工作室精选简报"
              }}
            </p>
          </div>

          <div v-if="activeView === 'moments'" class="stat-pills" aria-label="今日任务统计">
            <span class="stat-pill is-done">
              <span class="stat-dot" aria-hidden="true"></span>
              今日完成 <strong>{{ headerStats.completedToday }}</strong>
            </span>
            <span class="stat-pill is-running">
              <span class="stat-dot" aria-hidden="true"></span>
              进行中 <strong>{{ headerStats.runningCount }}</strong>
            </span>
            <span
              class="stat-pill"
              :class="headerStats.attentionCount > 0 ? 'is-attention' : 'is-neutral'"
            >
              <span class="stat-dot" aria-hidden="true"></span>
              待关注 <strong>{{ headerStats.attentionCount }}</strong>
            </span>
          </div>

          <span v-else-if="activeIssue?.weatherSummary" class="weather-pill">
            {{ formatChronicleWeather(activeIssue.weatherSummary) }}
          </span>
        </div>
      </header>

      <!-- MOMENTS FILTER TOOLBAR -->
      <div v-if="activeView === 'moments'" class="moments-toolbar">
        <div
          v-if="memberSummaries.length > 0"
          class="member-strip"
          role="group"
          aria-label="按成员筛选动态"
        >
          <button
            type="button"
            class="member-chip is-all"
            :class="{ active: !selectedEmployeeId }"
            @click="selectMember('')"
          >
            <span class="member-all-icon" aria-hidden="true">
              <Icon name="users" :size="13" />
            </span>
            <span class="member-chip-name">全部</span>
            <span v-if="headerStats.totalMoments > 0" class="member-chip-count">
              {{ headerStats.totalMoments }}
            </span>
          </button>

          <button
            v-for="m in memberSummaries"
            :key="m.employeeId"
            type="button"
            class="member-chip"
            :class="{
              active: selectedEmployeeId === m.employeeId,
              'has-attention': m.attentionCount > 0,
            }"
            :title="
              m.name +
              ' · 完成 ' +
              m.completedCount +
              ' · 进行中 ' +
              m.runningCount +
              (m.attentionCount > 0 ? ' · 待关注 ' + m.attentionCount : '') +
              (restTagLabel(m) ? ' · ' + restTagLabel(m) : '')
            "
            @click="selectMember(m.employeeId)"
          >
            <span class="member-chip-avatar" aria-hidden="true">
              <EmployeeAvatar
                :employee-id="m.employeeId"
                :name="m.name"
                :avatar="resolveMemberAvatar(m)"
              />
              <span v-if="m.attentionCount > 0" class="member-attn-pip"></span>
            </span>
            <span class="member-chip-name">{{ m.name }}</span>
            <span v-if="restTagLabel(m)" class="member-rest-tag">{{ restTagLabel(m) }}</span>
            <span
              v-if="m.momentCount > 0"
              class="member-chip-count"
              :class="{ 'is-warn': m.attentionCount > 0 }"
            >
              {{ m.momentCount }}
            </span>
          </button>
        </div>

        <div class="filter-bar">
          <div class="filter-seg" role="group" aria-label="内容类型筛选">
            <button
              type="button"
              class="filter-seg-btn"
              :class="{ active: !taskOnly }"
              @click="taskOnly = false"
            >
              全部动态
            </button>
            <button
              type="button"
              class="filter-seg-btn"
              :class="{ active: taskOnly }"
              @click="taskOnly = true"
            >
              仅看任务
            </button>
          </div>

          <div class="filter-right">
            <div class="window-seg" role="group" aria-label="时间范围">
              <button
                v-for="opt in LOOKBACK_OPTIONS"
                :key="opt.id"
                type="button"
                class="window-btn"
                :class="{ active: lookbackWindow === opt.id }"
                @click="selectLookback(opt.id)"
              >
                {{ opt.label }}
              </button>
            </div>
            <button
              type="button"
              class="refresh-btn"
              :class="{ spinning: loading }"
              :disabled="loading"
              aria-label="刷新动态"
              title="刷新动态"
              @click="fetchChronicles()"
            >
              <Icon name="refresh" :size="13" />
            </button>
          </div>
        </div>
      </div>

      <!-- ARCHIVE ISSUE RAIL -->
      <nav v-else-if="issues.length > 1" class="issue-rail" aria-label="往期晨报">
        <button
          v-for="(issue, idx) in issues"
          :key="issue.id"
          type="button"
          class="issue-tab"
          :class="{ active: idx === activeIndex }"
          @click="activeIndex = idx"
        >
          第 {{ issue.issueNumber }} 期 · 第 {{ issue.townDay }} 日
        </button>
      </nav>

      <!-- MAIN SCROLL BODY -->
      <div class="moments-body">
        <div v-if="error" class="moments-error" role="alert">
          <span>{{ error }}</span>
          <button type="button" class="retry-btn" @click="fetchChronicles()">重试</button>
        </div>

        <!-- ==================== MOMENTS VIEW ==================== -->
        <template v-if="activeView === 'moments'">
          <!-- Collapsible 1-line Editorial Callout when latest chronicle exists -->
          <div v-if="latestIssue" class="editorial-callout" :class="{ expanded: editorialExpanded }">
            <div class="editorial-bar">
              <button
                type="button"
                class="editorial-toggle"
                :aria-expanded="editorialExpanded"
                @click="editorialExpanded = !editorialExpanded"
              >
                <span class="editorial-kicker">第 {{ latestIssue.issueNumber }} 期简报</span>
                <span class="editorial-title">{{ latestIssue.title }}</span>
                <span v-if="latestIssue.weatherSummary" class="editorial-weather hide-xs">
                  {{ formatChronicleWeather(latestIssue.weatherSummary) }}
                </span>
                <Icon
                  :name="editorialExpanded ? 'down' : 'right'"
                  :size="13"
                  class="editorial-chevron"
                />
              </button>
              <button
                type="button"
                class="editorial-jump"
                @click="activeIndex = 0; activeView = 'archive'"
              >
                查看简报
              </button>
            </div>

            <div v-if="editorialExpanded" class="editorial-detail">
              <p v-if="latestIssue.subtitle" class="editorial-sub">{{ latestIssue.subtitle }}</p>
              <ul v-if="(latestIssue.items || []).length > 0" class="editorial-bullets">
                <li v-for="story in (latestIssue.items || []).slice(0, 3)" :key="story.id">
                  <button type="button" class="editorial-bullet-btn" @click="clickStory(story)">
                    <span>{{ kindInfo(story.kind).icon }}</span>
                    <span class="editorial-bullet-text">{{ story.headline }}</span>
                  </button>
                </li>
              </ul>
            </div>
          </div>

          <!-- Initial Loading Skeleton -->
          <div v-if="loading && !loadedOnce" class="moments-empty">
            <span class="spinner" aria-hidden="true"></span>
            <strong>正在整理团队朋友圈…</strong>
            <p>同步成员近期任务交付与工作室动态</p>
          </div>

          <template v-else>
            <!-- Single-member focused summary card -->
            <section
              v-if="activeMember"
              class="member-focus-card"
              :aria-label="activeMember.name + ' 动态概览'"
            >
              <div class="focus-top">
                <span class="focus-avatar">
                  <EmployeeAvatar
                    :employee-id="activeMember.employeeId"
                    :name="activeMember.name"
                    :avatar="resolveMemberAvatar(activeMember)"
                  />
                </span>
                <div class="focus-info">
                  <div class="focus-name-row">
                    <strong>{{ activeMember.name }}</strong>
                    <span v-if="restTagLabel(activeMember)" class="member-rest-tag is-card">
                      {{ restTagLabel(activeMember) }}
                    </span>
                  </div>
                  <p class="focus-activity">
                    {{
                      activeMember.latestTaskTitle
                        ? `最近任务：${activeMember.latestTaskTitle}`
                        : activeMember.latestActivity || "近期暂无新动态"
                    }}
                  </p>
                </div>
                <div class="focus-btns">
                  <button
                    type="button"
                    class="focus-action-btn"
                    @click="focusNpc(activeMember.employeeId)"
                  >
                    定位
                  </button>
                  <button
                    type="button"
                    class="focus-action-btn is-primary"
                    @click="openChat(activeMember.employeeId)"
                  >
                    <Icon name="chat" :size="12" />
                    打开聊天
                  </button>
                </div>
              </div>

              <div class="focus-meta-row">
                <div class="focus-counts">
                  <span class="glance-badge tone-done">完成 {{ activeMember.completedCount }}</span>
                  <span class="glance-badge tone-running">
                    进行中 {{ activeMember.runningCount }}
                  </span>
                  <span
                    v-if="activeMember.attentionCount > 0"
                    class="glance-badge tone-attention"
                  >
                    待关注 {{ activeMember.attentionCount }}
                  </span>
                  <span v-if="activeMember.failedCount > 0" class="glance-badge tone-failed">
                    异常 {{ activeMember.failedCount }}
                  </span>
                  <span class="glance-badge tone-neutral">
                    动态 {{ activeMember.momentCount }}
                  </span>
                </div>
                <button type="button" class="clear-member-btn" @click="selectMember('')">
                  返回全部
                </button>
              </div>
            </section>

            <!-- Team glance ("每个人做了什么") in 全部 mode -->
            <section
              v-else-if="memberSummaries.length > 0"
              class="team-glance-card"
              aria-label="成员工作速览"
            >
              <button
                type="button"
                class="glance-head"
                :aria-expanded="glanceExpanded"
                @click="glanceExpanded = !glanceExpanded"
              >
                <span class="glance-title">
                  每个人做了什么
                  <span class="glance-sub">{{ memberSummaries.length }} 位成员</span>
                </span>
                <span class="glance-toggle-label">
                  {{ glanceExpanded ? "收起" : "展开" }}
                  <Icon :name="glanceExpanded ? 'down' : 'right'" :size="13" />
                </span>
              </button>

              <div v-if="glanceExpanded" class="glance-list">
                <button
                  v-for="m in memberSummaries"
                  :key="m.employeeId"
                  type="button"
                  class="glance-row"
                  :class="{ 'is-quiet': m.momentCount === 0 }"
                  @click="selectMember(m.employeeId)"
                >
                  <span class="glance-avatar" aria-hidden="true">
                    <EmployeeAvatar
                      :employee-id="m.employeeId"
                      :name="m.name"
                      :avatar="resolveMemberAvatar(m)"
                    />
                  </span>
                  <span class="glance-name">{{ m.name }}</span>
                  <span v-if="restTagLabel(m)" class="member-rest-tag">{{ restTagLabel(m) }}</span>
                  <span class="glance-latest">
                    {{ m.latestTaskTitle || m.latestActivity || "暂无近期记录" }}
                  </span>
                  <span class="glance-badges">
                    <span
                      v-for="(badge, bi) in memberSummaryCounts(m)"
                      :key="bi"
                      class="glance-badge"
                      :class="'tone-' + badge.tone"
                    >
                      {{ badge.text }}
                    </span>
                    <span
                      v-if="memberSummaryCounts(m).length === 0 && m.momentCount > 0"
                      class="glance-badge tone-neutral"
                    >
                      动态 {{ m.momentCount }}
                    </span>
                  </span>
                </button>
              </div>
            </section>

            <!-- Empty state (no moments or empty filter result) -->
            <div v-if="groupedMoments.length === 0" class="moments-empty">
              <span class="empty-stamp" aria-hidden="true">
                {{ hasActiveFilter ? "🔍" : "🌤️" }}
              </span>
              <strong>
                {{ hasActiveFilter ? "当前筛选条件下暂无动态" : "工作室朋友圈还很安静" }}
              </strong>
              <p>
                {{
                  hasActiveFilter
                    ? "试试切换时间范围、关闭「仅看任务」，或返回查看全部成员。"
                    : "成员认领与交付群任务、解锁荣誉或互相交流后，这里会自动生成简洁的动态流。"
                }}
              </p>
              <div class="empty-actions">
                <button
                  v-if="hasActiveFilter"
                  type="button"
                  class="empty-btn is-primary"
                  @click="resetFilters"
                >
                  查看全部
                </button>
                <button
                  v-if="issues.length > 0"
                  type="button"
                  class="empty-btn"
                  @click="activeView = 'archive'"
                >
                  浏览往期简报
                </button>
              </div>
            </div>

            <!-- Chronological Moments Feed grouped by dayKey -->
            <div v-else class="feed-groups" :class="{ 'is-refreshing': loading }">
              <section
                v-for="group in groupedMoments"
                :key="group.dayKey"
                class="day-section"
                :aria-label="group.primary + '动态'"
              >
                <header class="day-header">
                  <strong class="day-primary">{{ group.primary }}</strong>
                  <span v-if="group.secondary" class="day-secondary">{{ group.secondary }}</span>
                  <span class="day-rule" aria-hidden="true"></span>
                  <span class="day-count">{{ group.items.length }} 条</span>
                </header>

                <div class="day-feed">
                  <article v-for="moment in group.items" :key="moment.id" class="moment-row">
                    <!-- Left Avatar Column -->
                    <button
                      v-if="moment.authorId !== 'system'"
                      type="button"
                      class="moment-avatar-btn"
                      :title="'只看 ' + moment.authorName + ' 的动态'"
                      :aria-label="'筛选 ' + moment.authorName + ' 的动态'"
                      @click="selectMember(moment.authorId)"
                    >
                      <EmployeeAvatar
                        :employee-id="moment.authorId"
                        :name="moment.authorName"
                        :avatar="resolveAuthorAvatar(moment)"
                      />
                    </button>
                    <span v-else class="moment-system-avatar" aria-hidden="true">
                      <Icon name="sparkles" :size="17" />
                    </span>

                    <!-- Right Content Column -->
                    <div class="moment-content">
                      <div class="moment-head">
                        <button
                          v-if="moment.authorId !== 'system'"
                          type="button"
                          class="moment-author-btn"
                          @click="selectMember(moment.authorId)"
                        >
                          {{ moment.authorName }}
                        </button>
                        <span v-else class="moment-author-system">
                          {{ moment.authorName || "工作室简讯" }}
                        </span>

                        <span class="moment-tag" :class="'kind-' + (moment.kind || 'memory')">
                          {{ moment.tag }}
                        </span>
                        <span v-if="moment.mood" class="moment-mood">{{ moment.mood }}</span>
                      </div>

                      <p class="moment-text">{{ moment.text }}</p>

                      <!-- Structured Task Card (Moments link-card feel) -->
                      <button
                        v-if="moment.task && moment.task.canOpen"
                        type="button"
                        class="moment-task-card is-clickable"
                        :class="'kind-' + (moment.kind || 'task_created')"
                        @click="openTask(moment.task)"
                      >
                        <span class="task-card-top">
                          <span class="task-status-badge">
                            <span
                              class="task-status-dot"
                              :class="'kind-' + (moment.kind || 'task_created')"
                              aria-hidden="true"
                            ></span>
                            <span>{{ moment.task.statusLabel }}</span>
                          </span>
                          <span
                            v-if="moment.task.scheduleTemplateId && moment.task.runSeq != null"
                            class="task-run-seq"
                          >
                            #{{ moment.task.runSeq }}
                          </span>
                          <span class="task-card-spacer"></span>
                          <span class="task-open-hint">
                            详情
                            <Icon name="right" :size="12" />
                          </span>
                        </span>
                        <strong class="task-card-title">{{ moment.task.title }}</strong>
                        <span v-if="taskSummaryText(moment)" class="task-card-summary">
                          {{ taskSummaryText(moment) }}
                        </span>
                        <span
                          v-if="moment.task.stepInfo || moment.task.artifactCount"
                          class="task-card-meta"
                        >
                          <span v-if="moment.task.stepInfo" class="task-step-info">
                            {{ moment.task.stepInfo }}
                          </span>
                          <span v-if="moment.task.artifactCount" class="task-artifact-pill">
                            <Icon name="paperclip" :size="11" />
                            {{ moment.task.artifactCount }} 个产物
                          </span>
                        </span>
                      </button>

                      <div
                        v-else-if="moment.task"
                        class="moment-task-card is-readonly"
                        :class="'kind-' + (moment.kind || 'task_created')"
                      >
                        <div class="task-card-top">
                          <span class="task-status-badge">
                            <span
                              class="task-status-dot"
                              :class="'kind-' + (moment.kind || 'task_created')"
                              aria-hidden="true"
                            ></span>
                            <span>{{ moment.task.statusLabel }}</span>
                          </span>
                          <span
                            v-if="moment.task.scheduleTemplateId && moment.task.runSeq != null"
                            class="task-run-seq"
                          >
                            #{{ moment.task.runSeq }}
                          </span>
                        </div>
                        <strong class="task-card-title">{{ moment.task.title }}</strong>
                        <p v-if="taskSummaryText(moment)" class="task-card-summary">
                          {{ taskSummaryText(moment) }}
                        </p>
                        <div
                          v-if="moment.task.stepInfo || moment.task.artifactCount"
                          class="task-card-meta"
                        >
                          <span v-if="moment.task.stepInfo" class="task-step-info">
                            {{ moment.task.stepInfo }}
                          </span>
                          <span v-if="moment.task.artifactCount" class="task-artifact-pill">
                            <Icon name="paperclip" :size="11" />
                            {{ moment.task.artifactCount }} 个产物
                          </span>
                        </div>
                      </div>

                      <!-- Footer Metadata + Micro Actions -->
                      <footer class="moment-foot">
                        <div class="moment-meta">
                          <time v-if="moment.ts">{{
                            formatMomentTime(moment.ts, moment.dayKey)
                          }}</time>
                          <span v-if="moment.location" class="meta-sep">·</span>
                          <span v-if="moment.location" class="meta-location">
                            {{ moment.location }}
                          </span>
                          <span v-if="otherParticipantsLabel(moment)" class="meta-sep">·</span>
                          <span v-if="otherParticipantsLabel(moment)" class="meta-peers">
                            {{ otherParticipantsLabel(moment) }}
                          </span>
                        </div>

                        <div v-if="moment.authorId !== 'system'" class="moment-actions">
                          <button
                            type="button"
                            class="moment-link-btn"
                            @click="focusNpc(moment.authorId)"
                          >
                            定位
                          </button>
                          <button
                            type="button"
                            class="moment-link-btn"
                            @click="openChat(moment.authorId)"
                          >
                            聊天
                          </button>
                        </div>
                      </footer>

                      <!-- Authentic Moments Likes & Comments Box (factual records only) -->
                      <div
                        v-if="(moment.likes && moment.likes.length > 0) || (moment.comments && moment.comments.length > 0)"
                        class="moment-social"
                      >
                        <div v-if="moment.likes && moment.likes.length > 0" class="social-likes">
                          <svg
                            class="social-heart"
                            width="12"
                            height="12"
                            viewBox="0 0 24 24"
                            aria-hidden="true"
                          >
                            <path
                              d="M12 20.4 4.6 13.4a4.9 4.9 0 0 1 6.9-7l.5.5.5-.5a4.9 4.9 0 0 1 6.9 7Z"
                              fill="none"
                              stroke="currentColor"
                              stroke-width="2"
                              stroke-linejoin="round"
                            />
                          </svg>
                          <span class="social-like-names">{{ moment.likes.join("，") }}</span>
                        </div>

                        <div
                          v-if="
                            moment.likes &&
                            moment.likes.length > 0 &&
                            moment.comments &&
                            moment.comments.length > 0
                          "
                          class="social-divider"
                          aria-hidden="true"
                        ></div>

                        <ul
                          v-if="moment.comments && moment.comments.length > 0"
                          class="social-comments"
                        >
                          <li
                            v-for="(cmt, ci) in moment.comments"
                            :key="ci"
                            class="social-comment-line"
                          >
                            <span class="comment-author">{{ cmt.authorName }}</span
                            >：<span class="comment-body">{{ cmt.text }}</span>
                          </li>
                        </ul>
                      </div>
                    </div>
                  </article>
                </div>
              </section>
            </div>
          </template>
        </template>

        <!-- ==================== ARCHIVE VIEW (往期简报) ==================== -->
        <template v-else>
          <div v-if="loading && !activeIssue" class="moments-empty">
            <span class="spinner" aria-hidden="true"></span>
            <strong>正在整理往期工作室简报…</strong>
          </div>

          <div v-else-if="!activeIssue" class="moments-empty">
            <span class="empty-stamp" aria-hidden="true">📰</span>
            <strong>暂无往期简报</strong>
            <p>
              离屏一段时间返回或度过一个完整周期后，系统会自动汇编一期工作室简报归档在此。
            </p>
            <button type="button" class="empty-btn is-primary" @click="activeView = 'moments'">
              返回动态流
            </button>
          </div>

          <div v-else class="stories-layout">
            <div class="headline-banner">
              <span class="headline-kicker">
                第 {{ activeIssue.issueNumber }} 期 · 第 {{ activeIssue.townDay }} 日
              </span>
              <h2>{{ activeIssue.title }}</h2>
              <time>{{ formatShortTownDate(activeIssue.createdAt) }}</time>
            </div>

            <div v-if="(activeIssue.items || []).length === 0" class="moments-empty is-compact">
              <p>本期简报暂无专栏条目，可切换至「动态流」查看具体任务进展。</p>
            </div>

            <div v-else class="stories-grid">
              <article
                v-for="item in activeIssue.items || []"
                :key="item.id"
                class="story-card"
                tabindex="0"
                @click="clickStory(item)"
                @keydown.enter="clickStory(item)"
              >
                <div class="story-top">
                  <span class="story-kind" :class="'tone-' + kindInfo(item.kind).tone">
                    {{ kindInfo(item.kind).icon }} {{ kindInfo(item.kind).label }}
                  </span>
                  <span class="story-zone">{{ getZoneLabel(item.zone) }}</span>
                </div>

                <h3 class="story-headline">{{ item.headline }}</h3>
                <p class="story-body">{{ item.body }}</p>

                <footer class="story-foot">
                  <div class="story-portraits">
                    <div v-for="actor in storyActors(item)" :key="actor.id" class="portrait-pill">
                      <span class="mini-avatar">
                        <EmployeeAvatar
                          :employee-id="actor.id"
                          :name="actor.name"
                          :avatar="actor.avatar"
                        />
                      </span>
                      <span>{{ actor.name }}</span>
                    </div>
                  </div>
                  <span class="chat-link-cta">
                    去聊当事人
                    <Icon name="right" :size="12" />
                  </span>
                </footer>
              </article>
            </div>
          </div>
        </template>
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
  background: rgba(4, 7, 16, 0.66);
}

.moments-modal {
  display: flex;
  flex-direction: column;
  width: min(760px, 100%);
  max-width: 100%;
  min-width: 0;
  max-height: min(88vh, 800px);
  overflow: hidden;
  border: 1px solid rgba(15, 23, 42, 0.1);
  border-radius: 18px;
  background: rgba(255, 255, 255, 0.96);
  color: #15181e;
  box-shadow: 0 24px 68px rgba(15, 23, 42, 0.2), 0 4px 16px rgba(15, 23, 42, 0.06);
  backdrop-filter: blur(14px) saturate(140%);
}

/* Header Cover Banner */
.moments-cover {
  flex: none;
  min-width: 0;
  padding: 16px 20px 14px;
  border-bottom: 1px solid rgba(15, 23, 42, 0.08);
  background:
    radial-gradient(circle at 92% 0%, rgba(40, 96, 225, 0.12), transparent 52%),
    radial-gradient(circle at 8% 100%, rgba(16, 185, 129, 0.08), transparent 46%),
    linear-gradient(180deg, #f3f6fb 0%, #f8fafc 100%);
}
.cover-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-width: 0;
  margin-bottom: 12px;
}
.cover-brand {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1;
  flex-wrap: wrap;
  min-width: 0;
}
.cover-badge {
  display: inline-flex;
  align-items: center;
  flex: none;
  padding: 2.5px 9px;
  border: 1px solid rgba(40, 96, 225, 0.22);
  border-radius: 999px;
  background: rgba(40, 96, 225, 0.08);
  color: #1c4cbc;
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
}
.cover-date {
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: 12px;
  font-weight: 500;
  color: #64748b;
  white-space: nowrap;
}
.cover-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
}
.view-seg {
  display: inline-flex;
  align-items: center;
  padding: 2px;
  border: 1px solid rgba(15, 23, 42, 0.09);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.78);
}
.view-seg-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 25px;
  min-height: 25px;
  padding: 0 10px;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: #475569;
  font-size: 11.5px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: background 0.14s ease, color 0.14s ease;
}
.view-seg-btn.active {
  background: #1e293b;
  color: #ffffff;
  font-weight: 600;
}
.seg-count {
  font-size: 10px;
  opacity: 0.78;
  font-variant-numeric: tabular-nums;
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
  background: rgba(255, 255, 255, 0.85);
  color: #475569;
  cursor: pointer;
  transition: background 0.14s ease, color 0.14s ease;
}
.glass-close-btn:hover {
  background: #ffffff;
  color: #15181e;
}

.cover-main {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  min-width: 0;
}
.cover-title-block {
  min-width: 0;
}
.cover-title-block h1 {
  margin: 0;
  min-width: 0;
  overflow-wrap: anywhere;
  font-size: 20px;
  font-weight: 700;
  letter-spacing: -0.02em;
  color: #0f172a;
  line-height: 1.25;
}
.cover-sub {
  margin: 4px 0 0;
  min-width: 0;
  overflow-wrap: anywhere;
  font-size: 12.5px;
  color: #64748b;
}
.stat-pills {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  min-width: 0;
}
.stat-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3.5px 10px;
  border: 1px solid rgba(15, 23, 42, 0.08);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.86);
  color: #334155;
  font-size: 11.5px;
  font-weight: 500;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.stat-pill strong {
  font-weight: 700;
}
.stat-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: #94a3b8;
}
.stat-pill.is-done {
  border-color: rgba(16, 185, 129, 0.24);
  background: rgba(236, 253, 245, 0.9);
  color: #065f46;
}
.stat-pill.is-done .stat-dot {
  background: #10b981;
}
.stat-pill.is-running {
  border-color: rgba(40, 96, 225, 0.22);
  background: rgba(239, 246, 255, 0.9);
  color: #1e40af;
}
.stat-pill.is-running .stat-dot {
  background: #3b82f6;
}
.stat-pill.is-attention {
  border-color: rgba(217, 119, 6, 0.34);
  background: rgba(255, 251, 235, 0.96);
  color: #92400e;
}
.stat-pill.is-attention .stat-dot {
  background: #f59e0b;
}
.weather-pill {
  flex: none;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  padding: 3.5px 10px;
  border: 1px solid rgba(15, 23, 42, 0.08);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.86);
  font-size: 11.5px;
  font-weight: 500;
  color: #475569;
  white-space: nowrap;
}

/* Toolbar: Member Strip + Quick Filters */
.moments-toolbar {
  flex: none;
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  padding: 10px 20px;
  border-bottom: 1px solid rgba(15, 23, 42, 0.07);
  background: rgba(255, 255, 255, 0.92);
}
.member-strip {
  display: flex;
  align-items: center;
  gap: 6px;
  overflow-x: auto;
  overflow-y: hidden;
  flex-wrap: nowrap;
  scrollbar-width: none;
  -ms-overflow-style: none;
  -webkit-overflow-scrolling: touch;
  padding: 1px 0;
}
.member-strip::-webkit-scrollbar {
  display: none;
}
.member-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
  height: 32px;
  min-height: 32px;
  padding: 0 9px 0 4px;
  border: 1px solid rgba(15, 23, 42, 0.09);
  border-radius: 10px;
  background: #f8fafc;
  color: #334155;
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: background 0.14s ease, border-color 0.14s ease, color 0.14s ease;
}
.member-chip:hover {
  background: #f1f5f9;
  border-color: rgba(40, 96, 225, 0.28);
  color: #0f172a;
}
.member-chip.active {
  background: #1e293b;
  border-color: #1e293b;
  color: #ffffff;
  font-weight: 600;
}
.member-chip.has-attention:not(.active) {
  border-color: rgba(217, 119, 6, 0.4);
  background: rgba(255, 251, 235, 0.85);
}
.member-all-icon {
  display: inline-grid;
  place-items: center;
  width: 24px;
  height: 24px;
  border-radius: 7px;
  background: rgba(15, 23, 42, 0.06);
  color: inherit;
}
.member-chip.active .member-all-icon {
  background: rgba(255, 255, 255, 0.16);
}
.member-chip-avatar {
  position: relative;
  width: 24px;
  height: 24px;
  flex: none;
  border-radius: 7px;
  overflow: visible;
}
.member-attn-pip {
  position: absolute;
  right: -2px;
  top: -2px;
  width: 7px;
  height: 7px;
  border-radius: 999px;
  background: #f59e0b;
  box-shadow: 0 0 0 1.5px #ffffff;
}
.member-chip-name {
  max-width: 72px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.member-rest-tag {
  padding: 1px 5px;
  border-radius: 999px;
  background: rgba(100, 116, 139, 0.12);
  color: #475569;
  font-size: 10px;
  font-weight: 500;
  line-height: 1.3;
  white-space: nowrap;
}
.member-chip.active .member-rest-tag {
  background: rgba(255, 255, 255, 0.18);
  color: #e2e8f0;
}
.member-chip-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 17px;
  height: 17px;
  padding: 0 4.5px;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.07);
  color: #475569;
  font-size: 10.5px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.member-chip-count.is-warn {
  background: rgba(217, 119, 6, 0.16);
  color: #b45309;
}
.member-chip.active .member-chip-count {
  background: rgba(255, 255, 255, 0.2);
  color: #ffffff;
}

.filter-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.filter-seg,
.window-seg {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: 8px;
  background: #f1f5f9;
}
.filter-seg-btn,
.window-btn {
  height: 24px;
  min-height: 24px;
  padding: 0 9px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: #64748b;
  font-size: 11.5px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: background 0.14s ease, color 0.14s ease, box-shadow 0.14s ease;
}
.filter-seg-btn.active,
.window-btn.active {
  background: #ffffff;
  color: #0f172a;
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(15, 23, 42, 0.08);
}
.filter-right {
  display: flex;
  align-items: center;
  gap: 6px;
}
.refresh-btn {
  display: inline-grid;
  place-items: center;
  width: 28px;
  height: 28px;
  min-height: 28px;
  padding: 0;
  border: 1px solid rgba(15, 23, 42, 0.09);
  border-radius: 8px;
  background: #ffffff;
  color: #475569;
  cursor: pointer;
  transition: background 0.14s ease, color 0.14s ease;
}
.refresh-btn:hover:not(:disabled) {
  background: #f8fafc;
  color: #0f172a;
}
.refresh-btn.spinning :deep(svg) {
  animation: moments-spin 0.9s linear infinite;
}
@keyframes moments-spin {
  to {
    transform: rotate(360deg);
  }
}

/* Main Scroll Body */
.moments-body {
  flex: 1;
  min-height: 0;
  min-width: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 14px 20px 24px;
}
.moments-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-width: 0;
  margin: 0 0 12px;
  padding: 9px 12px;
  border: 1px solid rgba(220, 38, 38, 0.28);
  border-radius: 10px;
  background: rgba(254, 242, 242, 0.94);
  color: #b91c1c;
  font-size: 12px;
  overflow-wrap: anywhere;
}
.retry-btn {
  flex: none;
  padding: 3px 10px;
  border: 1px solid rgba(185, 28, 28, 0.28);
  border-radius: 6px;
  background: #ffffff;
  color: #b91c1c;
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}

/* Collapsible Editorial Callout */
.editorial-callout {
  min-width: 0;
  max-width: 100%;
  margin-bottom: 12px;
  border: 1px solid rgba(40, 96, 225, 0.14);
  border-radius: 11px;
  background: rgba(239, 246, 255, 0.56);
  overflow: hidden;
}
.editorial-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
  padding: 6px 10px;
}
.editorial-toggle {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 2px 0;
  border: 0;
  background: transparent;
  color: #1e293b;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}
.editorial-kicker {
  flex: none;
  padding: 1.5px 7px;
  border-radius: 999px;
  background: rgba(40, 96, 225, 0.12);
  color: #1c4cbc;
  font-size: 10.5px;
  font-weight: 600;
}
.editorial-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 600;
}
.editorial-weather {
  flex: none;
  font-size: 11px;
  color: #64748b;
}
.editorial-chevron {
  flex: none;
  color: #64748b;
}
.editorial-jump {
  flex: none;
  padding: 2.5px 8px;
  border: 1px solid rgba(40, 96, 225, 0.22);
  border-radius: 999px;
  background: #ffffff;
  color: #1c4cbc;
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
}
.editorial-jump:hover {
  background: #eff6ff;
}
.editorial-detail {
  padding: 0 12px 10px;
  border-top: 1px solid rgba(40, 96, 225, 0.08);
}
.editorial-sub {
  margin: 7px 0 6px;
  min-width: 0;
  overflow-wrap: anywhere;
  font-size: 12px;
  color: #475569;
  line-height: 1.5;
}
.editorial-bullets {
  margin: 0;
  padding: 0;
  list-style: none;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 4px;
  min-width: 0;
}
.editorial-bullet-btn {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-width: 0;
  padding: 3px 6px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: #334155;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}
.editorial-bullet-btn:hover {
  background: rgba(40, 96, 225, 0.08);
  color: #1c4cbc;
}
.editorial-bullet-text {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* Team Glance Card ("每个人做了什么") */
.team-glance-card {
  min-width: 0;
  max-width: 100%;
  margin-bottom: 16px;
  border: 1px solid rgba(15, 23, 42, 0.08);
  border-radius: 12px;
  background: #f8fafc;
  overflow: hidden;
}
.glance-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  min-width: 0;
  padding: 9px 12px;
  border: 0;
  background: transparent;
  color: #0f172a;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
}
.glance-title {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}
.glance-sub {
  font-size: 11px;
  font-weight: 500;
  color: #64748b;
}
.glance-toggle-label {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 11.5px;
  font-weight: 500;
  color: #64748b;
}
.glance-list {
  display: flex;
  flex-direction: column;
  border-top: 1px solid rgba(15, 23, 42, 0.06);
}
.glance-row {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-width: 0;
  padding: 7px 12px;
  border: 0;
  border-bottom: 1px solid rgba(15, 23, 42, 0.045);
  background: transparent;
  color: #1e293b;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
  transition: background 0.12s ease;
}
.glance-row:last-child {
  border-bottom: 0;
}
.glance-row:hover {
  background: rgba(255, 255, 255, 0.86);
}
.glance-row.is-quiet {
  opacity: 0.72;
}
.glance-avatar {
  width: 24px;
  height: 24px;
  flex: none;
  border-radius: 6px;
  overflow: hidden;
}
.glance-name {
  flex: none;
  max-width: 84px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 600;
  color: #576b95;
}
.glance-latest {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: #475569;
}
.glance-badges {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
}
.glance-badge {
  padding: 1.5px 6.5px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 600;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.glance-badge.tone-done {
  background: rgba(16, 185, 129, 0.12);
  color: #047857;
}
.glance-badge.tone-running {
  background: rgba(59, 130, 246, 0.12);
  color: #1d4ed8;
}
.glance-badge.tone-attention {
  background: rgba(245, 158, 11, 0.16);
  color: #b45309;
}
.glance-badge.tone-failed {
  background: rgba(244, 63, 94, 0.13);
  color: #be123c;
}
.glance-badge.tone-neutral {
  background: rgba(100, 116, 139, 0.11);
  color: #475569;
}

/* Single-Member Focused Summary Card */
.member-focus-card {
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  margin-bottom: 16px;
  padding: 13px 14px;
  border: 1px solid rgba(15, 23, 42, 0.09);
  border-radius: 13px;
  background: #f8fafc;
}
.focus-top {
  display: flex;
  align-items: center;
  gap: 11px;
  min-width: 0;
}
.focus-avatar {
  width: 44px;
  height: 44px;
  flex: none;
  border-radius: 10px;
  overflow: hidden;
}
.focus-info {
  flex: 1;
  min-width: 0;
}
.focus-name-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  min-width: 0;
}
.focus-name-row strong {
  min-width: 0;
  overflow-wrap: anywhere;
  font-size: 15px;
  font-weight: 700;
  color: #0f172a;
}
.focus-activity {
  margin: 3px 0 0;
  font-size: 12.5px;
  color: #64748b;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.focus-btns {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: none;
}
.focus-action-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 30px;
  min-height: 30px;
  padding: 0 10px;
  border: 1px solid rgba(15, 23, 42, 0.11);
  border-radius: 8px;
  background: #ffffff;
  color: #334155;
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
  transition: background 0.14s ease, border-color 0.14s ease;
}
.focus-action-btn:hover {
  background: #f1f5f9;
}
.focus-action-btn.is-primary {
  border-color: #2860e1;
  background: #2860e1;
  color: #ffffff;
}
.focus-action-btn.is-primary:hover {
  background: #1f51c4;
}
.focus-meta-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 10px;
  padding-top: 9px;
  border-top: 1px solid rgba(15, 23, 42, 0.06);
  flex-wrap: wrap;
}
.focus-counts {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}
.clear-member-btn {
  padding: 2px 6px;
  border: 0;
  background: transparent;
  color: #576b95;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
.clear-member-btn:hover {
  text-decoration: underline;
}

/* Feed Groups & Day Headers */
.feed-groups {
  display: flex;
  flex-direction: column;
  gap: 18px;
  min-width: 0;
  transition: opacity 0.15s ease;
}
.feed-groups.is-refreshing {
  opacity: 0.68;
}
.day-header {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}
.day-primary {
  font-size: 15px;
  font-weight: 700;
  color: #0f172a;
  letter-spacing: -0.01em;
}
.day-secondary {
  font-size: 11.5px;
  font-weight: 500;
  color: #64748b;
}
.day-rule {
  flex: 1;
  height: 1px;
  background: rgba(15, 23, 42, 0.07);
}
.day-count {
  font-size: 11px;
  color: #94a3b8;
  font-variant-numeric: tabular-nums;
}

/* Classic Two-Column WeChat Moments Row */
.day-feed {
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.moment-row {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  min-width: 0;
  padding: 14px 2px;
  border-bottom: 1px solid rgba(15, 23, 42, 0.065);
}
.moment-row:last-child {
  border-bottom: 0;
  padding-bottom: 4px;
}
.moment-avatar-btn {
  width: 40px;
  height: 40px;
  min-height: 40px;
  padding: 0;
  flex: none;
  border: 1px solid rgba(15, 23, 42, 0.07);
  border-radius: 8px;
  overflow: hidden;
  background: #f1f5f9;
  cursor: pointer;
  transition: transform 0.14s ease, border-color 0.14s ease;
}
.moment-avatar-btn:hover {
  transform: translateY(-1px);
  border-color: rgba(40, 96, 225, 0.35);
}
.moment-system-avatar {
  display: inline-grid;
  place-items: center;
  width: 40px;
  height: 40px;
  flex: none;
  border-radius: 8px;
  background: linear-gradient(135deg, #2860e1 0%, #4f46e5 100%);
  color: #ffffff;
}
.moment-content {
  flex: 1;
  min-width: 0;
}
.moment-head {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  min-width: 0;
  margin-bottom: 4px;
}
.moment-author-btn {
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
  padding: 0;
  border: 0;
  background: transparent;
  color: #576b95;
  font-size: 14px;
  font-weight: 700;
  line-height: 1.3;
  cursor: pointer;
}
.moment-author-btn:hover {
  text-decoration: underline;
}
.moment-author-system {
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
  color: #334155;
  font-size: 14px;
  font-weight: 700;
  line-height: 1.3;
}
.moment-tag {
  display: inline-flex;
  align-items: center;
  padding: 1.5px 7px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 600;
  line-height: 1.35;
  white-space: nowrap;
}
.moment-tag.kind-task_done {
  background: rgba(16, 185, 129, 0.12);
  color: #047857;
}
.moment-tag.kind-task_running {
  background: rgba(59, 130, 246, 0.12);
  color: #1d4ed8;
}
.moment-tag.kind-task_attention {
  background: rgba(245, 158, 11, 0.16);
  color: #b45309;
}
.moment-tag.kind-task_failed {
  background: rgba(244, 63, 94, 0.13);
  color: #be123c;
}
.moment-tag.kind-task_created {
  background: rgba(99, 102, 241, 0.11);
  color: #4338ca;
}
.moment-tag.kind-trophy {
  background: rgba(234, 179, 8, 0.16);
  color: #a16207;
}
.moment-tag.kind-encounter {
  background: rgba(13, 148, 136, 0.12);
  color: #0f766e;
}
.moment-tag.kind-memory,
.moment-tag.kind-digest {
  background: rgba(100, 116, 139, 0.11);
  color: #475569;
}
.moment-mood {
  padding: 1px 6.5px;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.04);
  color: #64748b;
  font-size: 10.5px;
  font-weight: 500;
  white-space: nowrap;
}

.moment-text {
  margin: 0;
  color: #15181e;
  font-size: 14px;
  line-height: 1.55;
  overflow-wrap: anywhere;
}

/* Compact Structured Task Card */
.moment-task-card {
  display: flex;
  flex-direction: column;
  gap: 5px;
  width: 100%;
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  margin-top: 8px;
  padding: 10px 12px;
  border: 1px solid rgba(15, 23, 42, 0.08);
  border-left: 3px solid #94a3b8;
  border-radius: 10px;
  background: #f5f6f8;
  color: #1e293b;
  text-align: left;
  transition: background 0.14s ease, border-color 0.14s ease, box-shadow 0.14s ease;
}
.moment-task-card.kind-task_done {
  border-left-color: #10b981;
}
.moment-task-card.kind-task_running {
  border-left-color: #3b82f6;
}
.moment-task-card.kind-task_attention {
  border-left-color: #f59e0b;
}
.moment-task-card.kind-task_failed {
  border-left-color: #f43f5e;
}
.moment-task-card.kind-task_created {
  border-left-color: #6366f1;
}
.moment-task-card.is-clickable {
  cursor: pointer;
}
.moment-task-card.is-clickable:hover {
  background: #eef2f7;
  border-color: rgba(40, 96, 225, 0.24);
  box-shadow: 0 3px 10px rgba(15, 23, 42, 0.05);
}
.moment-task-card.is-clickable:focus-visible {
  outline: 2px solid #2860e1;
  outline-offset: 2px;
}
.moment-task-card.is-readonly {
  opacity: 0.86;
  cursor: default;
}
.task-card-top {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  min-width: 0;
  font-size: 11px;
  color: #64748b;
}
.task-status-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-weight: 600;
  color: #334155;
}
.task-status-dot {
  width: 6.5px;
  height: 6.5px;
  border-radius: 999px;
  background: #94a3b8;
}
.task-status-dot.kind-task_done {
  background: #10b981;
}
.task-status-dot.kind-task_running {
  background: #3b82f6;
}
.task-status-dot.kind-task_attention {
  background: #f59e0b;
}
.task-status-dot.kind-task_failed {
  background: #f43f5e;
}
.task-status-dot.kind-task_created {
  background: #6366f1;
}
.task-run-seq {
  padding: 0.5px 5px;
  border-radius: 5px;
  background: rgba(15, 23, 42, 0.06);
  color: #475569;
  font-family: var(--mono);
  font-size: 10px;
  font-weight: 600;
}
.task-card-spacer {
  flex: 1;
}
.task-open-hint {
  display: inline-flex;
  align-items: center;
  gap: 1px;
  color: #576b95;
  font-weight: 600;
}
.task-card-title {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  min-width: 0;
  overflow: hidden;
  overflow-wrap: anywhere;
  word-break: break-word;
  font-size: 13px;
  font-weight: 600;
  color: #0f172a;
  line-height: 1.4;
}
.task-card-summary {
  margin: 0;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  min-width: 0;
  overflow: hidden;
  overflow-wrap: anywhere;
  word-break: break-word;
  font-size: 12px;
  color: #475569;
  line-height: 1.45;
}
.task-card-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
  margin-top: 1px;
  font-size: 11px;
  color: #64748b;
}
.task-step-info {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.task-artifact-pill {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(40, 96, 225, 0.08);
  color: #1c4cbc;
  font-size: 10.5px;
  font-weight: 600;
  white-space: nowrap;
}

/* Footer Row */
.moment-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  min-width: 0;
  margin-top: 8px;
  font-size: 11.5px;
  color: #94a3b8;
}
.moment-meta {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  flex-wrap: wrap;
}
.meta-sep {
  opacity: 0.65;
}
.meta-location,
.meta-peers {
  min-width: 0;
  overflow-wrap: anywhere;
  color: #64748b;
}
.moment-actions {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  flex: none;
}
.moment-link-btn {
  padding: 1px 2px;
  border: 0;
  background: transparent;
  color: #576b95;
  font-size: 11.5px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
}
.moment-link-btn:hover {
  text-decoration: underline;
  color: #2860e1;
}

/* Authentic Moments Likes & Comments Triangle-Tip Callout */
.moment-social {
  position: relative;
  min-width: 0;
  max-width: 100%;
  margin-top: 10px;
  padding: 7px 10px;
  border-radius: 6px;
  background: #f3f4f6;
  font-size: 12.5px;
  line-height: 1.5;
}
.moment-social::before {
  content: "";
  position: absolute;
  top: -4px;
  left: 14px;
  width: 8px;
  height: 8px;
  background: #f3f4f6;
  transform: rotate(45deg);
}
.social-likes {
  display: flex;
  align-items: baseline;
  gap: 5px;
  color: #576b95;
  font-weight: 600;
}
.social-heart {
  flex: none;
  transform: translateY(1.5px);
}
.social-like-names {
  min-width: 0;
  overflow-wrap: anywhere;
}
.social-divider {
  height: 1px;
  margin: 5px -10px;
  background: rgba(15, 23, 42, 0.065);
}
.social-comments {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.social-comment-line {
  color: #334155;
  overflow-wrap: anywhere;
}
.comment-author {
  font-weight: 600;
  color: #576b95;
}

/* Empty State */
.moments-empty {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  justify-items: center;
  gap: 8px;
  min-width: 0;
  overflow-wrap: anywhere;
  padding: 44px 20px;
  text-align: center;
  color: #64748b;
}
.moments-empty.is-compact {
  padding: 24px 12px;
}
.empty-stamp {
  font-size: 32px;
  line-height: 1;
}
.moments-empty strong {
  font-size: 14.5px;
  color: #15181e;
}
.moments-empty p {
  margin: 0;
  max-width: 390px;
  font-size: 12.5px;
  line-height: 1.6;
}
.empty-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 4px;
}
.empty-btn {
  height: 30px;
  min-height: 30px;
  padding: 0 13px;
  border: 1px solid rgba(15, 23, 42, 0.12);
  border-radius: 999px;
  background: #ffffff;
  color: #334155;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}
.empty-btn.is-primary {
  border-color: #2860e1;
  background: #2860e1;
  color: #ffffff;
}

/* Archive View (往期简报) */
.issue-rail {
  flex: none;
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  padding: 8px 20px;
  overflow-x: auto;
  scrollbar-width: none;
  -ms-overflow-style: none;
  border-bottom: 1px solid rgba(15, 23, 42, 0.07);
  background: rgba(248, 250, 252, 0.72);
}
.issue-rail::-webkit-scrollbar {
  display: none;
}
.issue-tab {
  flex: none;
  min-height: 27px;
  padding: 0 11px;
  border: 1px solid rgba(15, 23, 42, 0.1);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.85);
  color: #475569;
  font-size: 11.5px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
}
.issue-tab.active {
  border-color: rgba(40, 96, 225, 0.36);
  background: #2860e1;
  color: #ffffff;
  font-weight: 600;
}
.stories-layout {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 14px;
  min-width: 0;
}
.headline-banner {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  min-width: 0;
  padding: 12px 15px;
  border: 1px solid rgba(40, 96, 225, 0.18);
  border-radius: 13px;
  background: linear-gradient(135deg, rgba(235, 241, 255, 0.72) 0%, rgba(248, 250, 252, 0.92) 100%);
}
.headline-kicker {
  flex: none;
  white-space: nowrap;
  padding: 2px 8px;
  border-radius: 999px;
  background: #2860e1;
  color: #ffffff;
  font-size: 11px;
  font-weight: 600;
}
.headline-banner h2 {
  flex: 1;
  min-width: 0;
  margin: 0;
  overflow-wrap: anywhere;
  word-break: break-word;
  font-size: 15px;
  font-weight: 700;
  color: #15181e;
}
.headline-banner time {
  flex: none;
  white-space: nowrap;
  font-family: var(--mono);
  font-size: 11px;
  color: #64748b;
}
.stories-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(270px, 100%), 1fr));
  gap: 12px;
  min-width: 0;
}
.story-card {
  display: flex;
  flex-direction: column;
  gap: 9px;
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  padding: 14px 15px;
  border: 1px solid rgba(15, 23, 42, 0.09);
  border-radius: 13px;
  background: #ffffff;
  box-shadow: 0 2px 10px rgba(15, 23, 42, 0.04);
  cursor: pointer;
  transition: transform 0.14s ease, border-color 0.14s ease, box-shadow 0.14s ease;
}
.story-card:hover,
.story-card:focus-visible {
  transform: translateY(-2px);
  border-color: rgba(40, 96, 225, 0.34);
  box-shadow: 0 10px 26px rgba(15, 23, 42, 0.09);
  outline: none;
}
.story-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
}
.story-kind {
  flex: none;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
}
.story-kind.tone-blue,
.story-kind.tone-gold {
  background: rgba(40, 96, 225, 0.1);
  color: #1c4cbc;
}
.story-kind.tone-rose {
  background: rgba(225, 29, 72, 0.1);
  color: #be123c;
}
.story-kind.tone-amber {
  background: rgba(217, 119, 6, 0.12);
  color: #b45309;
}
.story-kind.tone-teal {
  background: rgba(14, 116, 144, 0.1);
  color: #0e7490;
}
.story-kind.tone-sage {
  background: rgba(22, 131, 74, 0.11);
  color: #15803d;
}
.story-zone {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
  font-weight: 500;
  color: #64748b;
}
.story-headline {
  margin: 0;
  min-width: 0;
  overflow-wrap: anywhere;
  word-break: break-word;
  font-size: 14px;
  font-weight: 700;
  color: #15181e;
  line-height: 1.4;
}
.story-body {
  margin: 0;
  min-width: 0;
  overflow-wrap: anywhere;
  word-break: break-word;
  font-size: 12.5px;
  color: #475569;
  line-height: 1.62;
  flex: 1;
}
.story-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
  padding-top: 9px;
  border-top: 1px solid rgba(15, 23, 42, 0.06);
}
.story-portraits {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
  min-width: 0;
}
.portrait-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  min-width: 0;
  overflow: hidden;
  padding: 2px 8px 2px 3px;
  border: 1px solid rgba(15, 23, 42, 0.08);
  border-radius: 999px;
  background: rgba(248, 250, 252, 0.9);
  font-size: 11px;
  font-weight: 600;
  color: #334155;
}
.portrait-pill > span:last-child {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mini-avatar {
  display: inline-grid;
  flex: none;
  width: 18px;
  height: 18px;
  border-radius: 5px;
  overflow: hidden;
}
.chat-link-cta {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  flex: none;
  margin-left: auto;
  font-size: 11.5px;
  font-weight: 600;
  color: #2860e1;
  white-space: nowrap;
}

/* ==================== DARK GLASS THEME (ink-dark) ==================== */
[data-town-theme="dark"] .moments-modal {
  background: rgba(16, 22, 38, 0.96);
  color: #eef2ff;
  border-color: rgba(148, 174, 240, 0.18);
  box-shadow: 0 28px 72px rgba(2, 5, 14, 0.72), inset 0 1px 0 rgba(255, 255, 255, 0.05);
}
[data-town-theme="dark"] .moments-cover {
  border-bottom-color: rgba(148, 174, 240, 0.13);
  background:
    radial-gradient(circle at 92% 0%, rgba(96, 145, 255, 0.18), transparent 54%),
    radial-gradient(circle at 8% 100%, rgba(52, 211, 153, 0.1), transparent 46%),
    linear-gradient(180deg, rgba(13, 18, 32, 0.96) 0%, rgba(18, 25, 44, 0.92) 100%);
}
[data-town-theme="dark"] .cover-badge {
  border-color: rgba(122, 162, 255, 0.34);
  background: rgba(122, 162, 255, 0.16);
  color: #b4cbff;
}
[data-town-theme="dark"] .cover-date,
[data-town-theme="dark"] .cover-sub,
[data-town-theme="dark"] .day-secondary,
[data-town-theme="dark"] .glance-sub,
[data-town-theme="dark"] .glance-toggle-label,
[data-town-theme="dark"] .focus-activity,
[data-town-theme="dark"] .editorial-weather,
[data-town-theme="dark"] .editorial-chevron,
[data-town-theme="dark"] .task-card-top,
[data-town-theme="dark"] .task-card-meta,
[data-town-theme="dark"] .meta-location,
[data-town-theme="dark"] .meta-peers,
[data-town-theme="dark"] .headline-banner time,
[data-town-theme="dark"] .story-zone,
[data-town-theme="dark"] .moments-empty p {
  color: #94a3c4;
}
[data-town-theme="dark"] .cover-title-block h1,
[data-town-theme="dark"] .day-primary,
[data-town-theme="dark"] .focus-name-row strong,
[data-town-theme="dark"] .glance-head,
[data-town-theme="dark"] .moment-text,
[data-town-theme="dark"] .task-card-title,
[data-town-theme="dark"] .moments-empty strong,
[data-town-theme="dark"] .headline-banner h2,
[data-town-theme="dark"] .story-headline {
  color: #eef2ff;
}
[data-town-theme="dark"] .view-seg {
  border-color: rgba(148, 174, 240, 0.16);
  background: rgba(255, 255, 255, 0.05);
}
[data-town-theme="dark"] .view-seg-btn {
  color: #b7c4e0;
}
[data-town-theme="dark"] .view-seg-btn.active {
  background: #3b6ef5;
  color: #ffffff;
}
[data-town-theme="dark"] .glass-close-btn,
[data-town-theme="dark"] .weather-pill,
[data-town-theme="dark"] .refresh-btn,
[data-town-theme="dark"] .empty-btn:not(.is-primary) {
  background: rgba(255, 255, 255, 0.05);
  border-color: rgba(148, 174, 240, 0.16);
  color: #cbd5f0;
}
[data-town-theme="dark"] .glass-close-btn:hover,
[data-town-theme="dark"] .refresh-btn:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.11);
  color: #ffffff;
}
[data-town-theme="dark"] .stat-pill {
  background: rgba(255, 255, 255, 0.05);
  border-color: rgba(148, 174, 240, 0.14);
  color: #cbd5f0;
}
[data-town-theme="dark"] .stat-pill.is-done {
  background: rgba(16, 185, 129, 0.15);
  border-color: rgba(52, 211, 153, 0.3);
  color: #6ee7b7;
}
[data-town-theme="dark"] .stat-pill.is-running {
  background: rgba(59, 130, 246, 0.16);
  border-color: rgba(96, 165, 250, 0.32);
  color: #93c5fd;
}
[data-town-theme="dark"] .stat-pill.is-attention {
  background: rgba(245, 158, 11, 0.18);
  border-color: rgba(251, 191, 36, 0.38);
  color: #fde68a;
}

[data-town-theme="dark"] .moments-toolbar {
  border-bottom-color: rgba(148, 174, 240, 0.12);
  background: rgba(14, 19, 34, 0.88);
}
[data-town-theme="dark"] .member-chip {
  background: rgba(255, 255, 255, 0.045);
  border-color: rgba(148, 174, 240, 0.15);
  color: #cbd5f0;
}
[data-town-theme="dark"] .member-chip:hover {
  background: rgba(255, 255, 255, 0.09);
  border-color: rgba(122, 162, 255, 0.4);
  color: #ffffff;
}
[data-town-theme="dark"] .member-chip.has-attention:not(.active) {
  background: rgba(120, 53, 15, 0.36);
  border-color: rgba(251, 191, 36, 0.42);
  color: #fef3c7;
}
[data-town-theme="dark"] .member-chip.active {
  background: #3b6ef5;
  border-color: #5b87fa;
  color: #ffffff;
}
[data-town-theme="dark"] .member-all-icon {
  background: rgba(255, 255, 255, 0.08);
}
[data-town-theme="dark"] .member-attn-pip {
  background: #fbbf24;
  box-shadow: 0 0 0 1.5px rgba(16, 22, 38, 0.96);
}
[data-town-theme="dark"] .member-rest-tag {
  background: rgba(148, 174, 240, 0.14);
  color: #b7c4e0;
}
[data-town-theme="dark"] .member-chip-count {
  background: rgba(148, 174, 240, 0.14);
  color: #cbd5f0;
}
[data-town-theme="dark"] .member-chip-count.is-warn {
  background: rgba(251, 191, 36, 0.22);
  color: #fde68a;
}
[data-town-theme="dark"] .filter-seg,
[data-town-theme="dark"] .window-seg {
  background: rgba(255, 255, 255, 0.05);
}
[data-town-theme="dark"] .filter-seg-btn,
[data-town-theme="dark"] .window-btn {
  color: #94a3c4;
}
[data-town-theme="dark"] .filter-seg-btn.active,
[data-town-theme="dark"] .window-btn.active {
  background: rgba(40, 56, 94, 0.9);
  color: #eef2ff;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.35);
}

[data-town-theme="dark"] .moments-error {
  border-color: rgba(248, 113, 113, 0.35);
  background: rgba(127, 29, 29, 0.35);
  color: #fecaca;
}
[data-town-theme="dark"] .retry-btn {
  background: rgba(255, 255, 255, 0.08);
  border-color: rgba(248, 113, 113, 0.4);
  color: #fecaca;
}
[data-town-theme="dark"] .editorial-callout {
  border-color: rgba(122, 162, 255, 0.22);
  background: rgba(40, 62, 114, 0.22);
}
[data-town-theme="dark"] .editorial-toggle {
  color: #e2e8f0;
}
[data-town-theme="dark"] .editorial-kicker {
  background: rgba(122, 162, 255, 0.2);
  color: #b4cbff;
}
[data-town-theme="dark"] .editorial-jump {
  background: rgba(255, 255, 255, 0.07);
  border-color: rgba(122, 162, 255, 0.3);
  color: #b4cbff;
}
[data-town-theme="dark"] .editorial-detail {
  border-top-color: rgba(122, 162, 255, 0.14);
}
[data-town-theme="dark"] .editorial-sub,
[data-town-theme="dark"] .editorial-bullet-btn {
  color: #cbd5f0;
}
[data-town-theme="dark"] .editorial-bullet-btn:hover {
  background: rgba(122, 162, 255, 0.14);
  color: #ffffff;
}

[data-town-theme="dark"] .team-glance-card,
[data-town-theme="dark"] .member-focus-card {
  border-color: rgba(148, 174, 240, 0.14);
  background: rgba(24, 32, 54, 0.68);
}
[data-town-theme="dark"] .glance-list,
[data-town-theme="dark"] .focus-meta-row {
  border-top-color: rgba(148, 174, 240, 0.1);
}
[data-town-theme="dark"] .glance-row {
  border-bottom-color: rgba(148, 174, 240, 0.07);
  color: #dce5fa;
}
[data-town-theme="dark"] .glance-row:hover {
  background: rgba(148, 174, 240, 0.07);
}
[data-town-theme="dark"] .glance-latest,
[data-town-theme="dark"] .task-card-summary,
[data-town-theme="dark"] .social-comment-line,
[data-town-theme="dark"] .story-body {
  color: #b7c4e0;
}
[data-town-theme="dark"] .focus-action-btn:not(.is-primary) {
  background: rgba(255, 255, 255, 0.06);
  border-color: rgba(148, 174, 240, 0.18);
  color: #dce5fa;
}
[data-town-theme="dark"] .focus-action-btn:not(.is-primary):hover {
  background: rgba(255, 255, 255, 0.12);
}

[data-town-theme="dark"] .glance-badge.tone-done,
[data-town-theme="dark"] .moment-tag.kind-task_done {
  background: rgba(16, 185, 129, 0.18);
  color: #6ee7b7;
}
[data-town-theme="dark"] .glance-badge.tone-running,
[data-town-theme="dark"] .moment-tag.kind-task_running {
  background: rgba(59, 130, 246, 0.2);
  color: #93c5fd;
}
[data-town-theme="dark"] .glance-badge.tone-attention,
[data-town-theme="dark"] .moment-tag.kind-task_attention {
  background: rgba(245, 158, 11, 0.2);
  color: #fde68a;
}
[data-town-theme="dark"] .glance-badge.tone-failed,
[data-town-theme="dark"] .moment-tag.kind-task_failed {
  background: rgba(244, 63, 94, 0.2);
  color: #fda4af;
}
[data-town-theme="dark"] .moment-tag.kind-task_created {
  background: rgba(129, 140, 248, 0.2);
  color: #c7d2fe;
}
[data-town-theme="dark"] .moment-tag.kind-trophy {
  background: rgba(250, 204, 21, 0.18);
  color: #fef08a;
}
[data-town-theme="dark"] .moment-tag.kind-encounter {
  background: rgba(45, 212, 191, 0.16);
  color: #99f6e4;
}
[data-town-theme="dark"] .glance-badge.tone-neutral,
[data-town-theme="dark"] .moment-tag.kind-memory,
[data-town-theme="dark"] .moment-tag.kind-digest {
  background: rgba(148, 174, 240, 0.14);
  color: #b7c4e0;
}
[data-town-theme="dark"] .moment-mood {
  background: rgba(255, 255, 255, 0.06);
  color: #b7c4e0;
}

[data-town-theme="dark"] .day-rule {
  background: rgba(148, 174, 240, 0.12);
}
[data-town-theme="dark"] .moment-row {
  border-bottom-color: rgba(148, 174, 240, 0.1);
}
[data-town-theme="dark"] .moment-avatar-btn {
  border-color: rgba(148, 174, 240, 0.16);
  background: rgba(255, 255, 255, 0.06);
}
[data-town-theme="dark"] .glance-name,
[data-town-theme="dark"] .moment-author-btn,
[data-town-theme="dark"] .moment-link-btn,
[data-town-theme="dark"] .clear-member-btn,
[data-town-theme="dark"] .task-open-hint,
[data-town-theme="dark"] .social-likes,
[data-town-theme="dark"] .comment-author {
  color: #8fb2f0;
}
[data-town-theme="dark"] .moment-author-system {
  color: #cbd5f0;
}
[data-town-theme="dark"] .moment-task-card {
  background: rgba(148, 174, 240, 0.075);
  border-top-color: rgba(148, 174, 240, 0.14);
  border-right-color: rgba(148, 174, 240, 0.14);
  border-bottom-color: rgba(148, 174, 240, 0.14);
  color: #e2e8f0;
}
[data-town-theme="dark"] .moment-task-card.is-clickable:hover {
  background: rgba(148, 174, 240, 0.13);
  border-top-color: rgba(122, 162, 255, 0.36);
  border-right-color: rgba(122, 162, 255, 0.36);
  border-bottom-color: rgba(122, 162, 255, 0.36);
}
[data-town-theme="dark"] .task-status-badge {
  color: #dce5fa;
}
[data-town-theme="dark"] .task-run-seq {
  background: rgba(255, 255, 255, 0.09);
  color: #cbd5f0;
}
[data-town-theme="dark"] .task-artifact-pill {
  background: rgba(122, 162, 255, 0.18);
  color: #b4cbff;
}
[data-town-theme="dark"] .moment-social,
[data-town-theme="dark"] .moment-social::before {
  background: rgba(255, 255, 255, 0.055);
}
[data-town-theme="dark"] .social-divider {
  background: rgba(148, 174, 240, 0.11);
}

[data-town-theme="dark"] .issue-rail {
  background: rgba(14, 19, 34, 0.72);
  border-bottom-color: rgba(148, 174, 240, 0.12);
}
[data-town-theme="dark"] .issue-tab {
  background: rgba(255, 255, 255, 0.04);
  border-color: rgba(148, 174, 240, 0.16);
  color: #cbd5f0;
}
[data-town-theme="dark"] .issue-tab.active {
  background: #3b6ef5;
  border-color: rgba(122, 162, 255, 0.45);
  color: #ffffff;
}
[data-town-theme="dark"] .headline-banner {
  border-color: rgba(122, 162, 255, 0.24);
  background: linear-gradient(135deg, rgba(40, 62, 114, 0.34) 0%, rgba(24, 32, 54, 0.72) 100%);
}
[data-town-theme="dark"] .story-card {
  background: rgba(26, 34, 56, 0.78);
  border-color: rgba(148, 174, 240, 0.14);
  box-shadow: 0 4px 16px rgba(2, 5, 14, 0.3);
}
[data-town-theme="dark"] .story-card:hover {
  border-color: rgba(122, 162, 255, 0.44);
}
[data-town-theme="dark"] .story-foot {
  border-top-color: rgba(148, 174, 240, 0.12);
}
[data-town-theme="dark"] .portrait-pill {
  background: rgba(14, 19, 34, 0.75);
  border-color: rgba(148, 174, 240, 0.16);
  color: #dce5fa;
}
[data-town-theme="dark"] .story-kind.tone-blue,
[data-town-theme="dark"] .story-kind.tone-gold {
  background: rgba(122, 162, 255, 0.18);
  color: #a9c4ff;
}
[data-town-theme="dark"] .story-kind.tone-rose {
  background: rgba(251, 113, 133, 0.18);
  color: #fda4af;
}
[data-town-theme="dark"] .story-kind.tone-amber {
  background: rgba(251, 191, 36, 0.18);
  color: #fde68a;
}
[data-town-theme="dark"] .story-kind.tone-teal {
  background: rgba(56, 189, 248, 0.18);
  color: #7dd3fc;
}
[data-town-theme="dark"] .story-kind.tone-sage {
  background: rgba(74, 222, 128, 0.16);
  color: #86efac;
}
[data-town-theme="dark"] .chat-link-cta {
  color: #7aa2ff;
}

/* ==================== MOBILE / NARROW (<=767px full-bleed + 390px safe) ==================== */
@media (max-width: 767px) {
  .town-modal-backdrop {
    padding: 0;
  }
  .moments-modal {
    width: 100%;
    max-height: var(--app-height, 100dvh);
    height: var(--app-height, 100dvh);
    border: 0;
    border-radius: 0;
  }
  .moments-cover {
    padding: max(12px, env(safe-area-inset-top, 0px)) max(14px, env(safe-area-inset-right, 0px)) 12px max(14px, env(safe-area-inset-left, 0px));
  }
  .moments-toolbar {
    padding: 9px max(14px, env(safe-area-inset-right, 0px)) 9px max(14px, env(safe-area-inset-left, 0px));
  }
  .issue-rail {
    padding: 8px max(14px, env(safe-area-inset-right, 0px)) 8px max(14px, env(safe-area-inset-left, 0px));
  }
  .moments-body {
    padding: 12px max(14px, env(safe-area-inset-right, 0px)) max(18px, env(safe-area-inset-bottom, 0px)) max(14px, env(safe-area-inset-left, 0px));
  }
  .glass-close-btn {
    width: 40px;
    height: 40px;
    min-height: 40px;
  }
  .refresh-btn {
    width: 40px;
    height: 40px;
    min-height: 40px;
  }
  .view-seg-btn {
    height: 36px;
    min-height: 36px;
    padding: 0 11px;
  }
  .member-chip {
    height: 40px;
    min-height: 40px;
  }
  .filter-seg-btn,
  .window-btn {
    height: 36px;
    min-height: 36px;
    padding: 0 9px;
  }
  .issue-tab,
  .empty-btn,
  .focus-action-btn,
  .editorial-jump,
  .retry-btn {
    min-height: 40px;
    height: auto;
  }
  .moment-avatar-btn,
  .moment-system-avatar {
    width: 40px;
    height: 40px;
    min-height: 40px;
  }
  .moment-link-btn,
  .clear-member-btn {
    min-height: 40px;
    padding: 0 8px;
  }
}

@media (max-width: 640px) {
  .cover-top {
    flex-wrap: wrap;
    row-gap: 8px;
    margin-bottom: 10px;
  }
  .cover-actions {
    margin-left: auto;
  }
  .cover-title-block h1 {
    font-size: 18px;
  }
  .hide-xs {
    display: none;
  }
  .glance-row {
    flex-wrap: wrap;
    row-gap: 4px;
    padding: 8px 10px;
  }
  .glance-latest {
    order: 4;
    flex: 1 0 100%;
    padding-left: 32px;
  }
  .glance-badges {
    margin-left: auto;
  }
  .focus-top {
    flex-wrap: wrap;
  }
  .focus-btns {
    width: 100%;
    justify-content: flex-end;
  }
  .moment-row {
    gap: 10px;
    padding: 12px 0;
  }
  .moment-text {
    font-size: 13.5px;
  }
  .stories-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}

@media (pointer: coarse) {
  .glass-close-btn,
  .refresh-btn {
    width: 40px;
    height: 40px;
    min-height: 40px;
  }
  .view-seg-btn,
  .filter-seg-btn,
  .window-btn {
    min-height: 36px;
    height: 36px;
  }
  .member-chip,
  .issue-tab,
  .empty-btn,
  .focus-action-btn,
  .editorial-jump,
  .retry-btn,
  .moment-link-btn,
  .clear-member-btn {
    min-height: 40px;
  }
}
</style>
