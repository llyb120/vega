import { groupTasksByChain } from "../../shared/task-chain";
import { isEnded, isRunningTask, isScheduleRun, isScheduleTemplate, isSilentScheduleRun, needsAttention } from "./task-status";

/**
 * Group visible tasks while giving recurring Schedule Templates (Option B) clean
 * top-level representation without spamming the list with ended child runs or
 * inflating ad-hoc task chains.
 *
 * Returns items of:
 * - { kind: "single", task }
 * - { kind: "chain", ... } (from groupTasksByChain)
 * - { kind: "schedule", template, activeRun, headTask, stats, hasActive, hasAttention }
 */
export function buildScheduleAwareGroups(visibleTasks, allTasks, options = {}) {
  const { keepAttentionChildSingle = false } = options;
  const visible = Array.isArray(visibleTasks) ? visibleTasks : [];
  const all = Array.isArray(allTasks) ? allTasks : visible;

  const templateById = new Map();
  const activeRunByTemplate = new Map();
  for (const task of all) {
    if (!task?.id) continue;
    if (isScheduleTemplate(task)) templateById.set(task.id, task);
    if (isScheduleRun(task) && !isEnded(task.status)) {
      const prev = activeRunByTemplate.get(task.scheduleTemplateId);
      if (!prev || needsAttention(task.status) || (!needsAttention(prev.status) && (task.runSeq || 0) >= (prev.runSeq || 0))) {
        activeRunByTemplate.set(task.scheduleTemplateId, task);
      }
    }
  }

  const emittedTemplates = new Set();
  const regularVisible = [];
  const regularAll = all.filter((t) => t && !isScheduleTemplate(t) && !isScheduleRun(t));

  // Precompute ad-hoc chain groups for non-schedule tasks in one pass.
  const preRegular = [];
  for (const task of visible) {
    if (!task?.id) continue;
    if (!isScheduleTemplate(task) && !isScheduleRun(task)) preRegular.push(task);
  }
  const chainGroups = groupTasksByChain(preRegular, regularAll);
  const chainByTaskId = new Map();
  for (const grp of chainGroups) {
    if (grp.kind === "single") chainByTaskId.set(grp.task.id, grp);
    else {
      for (const node of grp.nodes) {
        if (!node.missing && node.task?.id) chainByTaskId.set(node.task.id, grp);
      }
    }
  }
  const emittedChains = new Set();

  const out = [];
  for (const task of visible) {
    if (!task?.id) continue;

    if (isScheduleRun(task)) {
      const tpl = templateById.get(task.scheduleTemplateId);
      // Attention child runs can stay top-level single cards (e.g. WorkPanel actionable attention cards).
      if (keepAttentionChildSingle && needsAttention(task.status)) {
        out.push({ kind: "single", task });
        continue;
      }
      // Ended child runs never clutter top-level lists if their template exists.
      if (isEnded(task.status) && tpl) continue;
      if (tpl) {
        if (emittedTemplates.has(tpl.id)) continue;
        emittedTemplates.add(tpl.id);
        const activeRun = activeRunByTemplate.get(tpl.id) || (!isEnded(task.status) ? task : null);
        out.push({
          kind: "schedule",
          templateId: tpl.id,
          template: tpl,
          activeRun,
          headTask: activeRun || tpl,
          stats: tpl.scheduleStats || null,
          hasActive: Boolean(activeRun && isRunningTask(activeRun.status)) || !isEnded(tpl.status),
          hasAttention: Boolean(activeRun && needsAttention(activeRun.status)),
        });
        continue;
      }
      // Orphaned child run (template deleted or unloaded): render cleanly as single.
      out.push({ kind: "single", task });
      continue;
    }

    if (isScheduleTemplate(task)) {
      if (emittedTemplates.has(task.id)) continue;
      emittedTemplates.add(task.id);
      const activeRun = activeRunByTemplate.get(task.id) || null;
      out.push({
        kind: "schedule",
        templateId: task.id,
        template: task,
        activeRun,
        headTask: activeRun || task,
        stats: task.scheduleStats || null,
        hasActive: Boolean(activeRun && isRunningTask(activeRun.status)) || !isEnded(task.status),
        hasAttention: Boolean(activeRun && needsAttention(activeRun.status)),
      });
      continue;
    }

    const grp = chainByTaskId.get(task.id);
    if (!grp) {
      regularVisible.push(task);
      out.push({ kind: "single", task });
      continue;
    }
    if (grp.kind === "single") {
      out.push(grp);
    } else if (!emittedChains.has(grp.chainId)) {
      emittedChains.add(grp.chainId);
      out.push(grp);
    }
  }
  return out;
}

/**
 * Fold consecutive silent/no-op child runs into compact expandable segments
 * so users see delivered/failed/attention runs immediately without scrolling
 * past hundreds of quiet patrol cycles.
 */
export function foldSilentRuns(runs) {
  const list = Array.isArray(runs) ? runs : [];
  const out = [];
  let silentBuf = [];

  const flushSilent = () => {
    if (!silentBuf.length) return;
    const first = silentBuf[0];
    const last = silentBuf[silentBuf.length - 1];
    const seqs = silentBuf.map((r) => r.runSeq).filter((n) => typeof n === "number" && Number.isFinite(n));
    const times = silentBuf.map((r) => r.scheduleFiredAt || r.createdAt || 0).filter((t) => t > 0);
    out.push({
      kind: "silent_group",
      key: `silent:${first.id}:${last.id}:${silentBuf.length}`,
      runs: silentBuf,
      count: silentBuf.length,
      firstSeq: seqs.length ? Math.min(...seqs) : undefined,
      lastSeq: seqs.length ? Math.max(...seqs) : undefined,
      fromAt: times.length ? Math.min(...times) : 0,
      toAt: times.length ? Math.max(...times) : 0,
    });
    silentBuf = [];
  };

  for (const run of list) {
    if (!run) continue;
    if (isSilentScheduleRun(run) || (run.silent && run.status === "done")) {
      silentBuf.push(run);
    } else {
      flushSilent();
      out.push({ kind: "run", key: run.id, run });
    }
  }
  flushSilent();
  return out;
}

/**
 * Partition ScheduleDayItems for EmployeeSchedule.vue so silent patrol runs can be
 * folded cleanly behind a single summary bar while keeping scheduled/projected rules
 * and delivered/failed/attention runs prominently visible.
 */
export function partitionScheduleDayItems(items) {
  const list = Array.isArray(items) ? items : [];
  const primary = [];
  const silentRuns = [];
  for (const item of list) {
    if (!item) continue;
    if (item.kind === "run" && item.silent && item.status === "done") {
      silentRuns.push(item);
    } else {
      primary.push(item);
    }
  }
  return {
    primary,
    silentRuns,
    silentCount: silentRuns.length,
    silentTimeSpan:
      silentRuns.length >= 2
        ? `${silentRuns[0].time}–${silentRuns[silentRuns.length - 1].time}`
        : silentRuns.length === 1
          ? silentRuns[0].time
          : "",
  };
}

export const SCHEDULE_DAY_FILTERS = [
  { id: "all", label: "全部" },
  { id: "rules", label: "定时规则" },
  { id: "active", label: "生效中" },
  { id: "paused", label: "已暂停" },
  { id: "runs", label: "执行记录" },
  { id: "attention", label: "需处理" },
];

export const SCHEDULE_DAY_SORTS = [
  { id: "time_asc", label: "时间从早到晚", desc: "按当日触发时刻正序排列", icon: "clock" },
  { id: "time_desc", label: "时间从晚到早", desc: "较晚或最新触发排在前面", icon: "arrow-up" },
  { id: "rules_first", label: "定时规则优先", desc: "可调整规则置顶，执行记录靠后", icon: "repeat" },
  { id: "status_priority", label: "状态优先", desc: "需处理、异常与执行中排在最前", icon: "zap" },
  { id: "title_asc", label: "按标题名称", desc: "按拼音与数字自然顺序排列", icon: "list" },
];

const ACTIVE_SCHEDULE_STATUSES = new Set(["deferred", "queued", "running", "recovering", "waiting", "approval"]);
const ATTENTION_SCHEDULE_STATUSES = new Set(["waiting", "approval", "failed"]);
const DEFAULT_DAY_KIND_ORDER = { run: 0, scheduled: 1, projected: 2 };
const RULES_FIRST_KIND_ORDER = { scheduled: 0, projected: 1, run: 2 };

export function matchesScheduleDayFilter(item, filter = "all") {
  if (!item) return false;
  if (!filter || filter === "all") return true;
  if (filter === "rules") return item.kind === "scheduled" || item.kind === "projected";
  if (filter === "active") return !item.paused && (item.kind === "projected" || ACTIVE_SCHEDULE_STATUSES.has(item.status));
  if (filter === "paused") return Boolean(item.paused);
  if (filter === "runs") return item.kind === "run";
  if (filter === "attention") return ATTENTION_SCHEDULE_STATUSES.has(item.status);
  return true;
}

export function matchesScheduleDayQuery(item, query = "", helpers = {}) {
  if (!item) return false;
  const terms = String(query || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return true;
  const parts = [
    item.title,
    item.text,
    item.request,
    item.result,
    item.attentionText,
    item.time,
    item.taskId,
    item.templateTaskId,
    item.runSeq != null ? `#${item.runSeq} 第 #${item.runSeq} 次` : "",
    Array.isArray(item.sampleTimes) ? item.sampleTimes.join(" ") : "",
    helpers.repeatLabel ? helpers.repeatLabel(item.repeat) : "",
    helpers.statusLabel ? helpers.statusLabel(item) : "",
    helpers.kindLabel ? helpers.kindLabel(item) : "",
  ];
  const haystack = parts.filter(Boolean).join(" ").toLowerCase();
  return terms.every((term) => haystack.includes(term));
}

export function countScheduleDayFilters(items, query = "", helpers = {}) {
  const counts = { all: 0, rules: 0, active: 0, paused: 0, runs: 0, attention: 0 };
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || !matchesScheduleDayQuery(item, query, helpers)) continue;
    counts.all++;
    if (matchesScheduleDayFilter(item, "rules")) counts.rules++;
    if (matchesScheduleDayFilter(item, "active")) counts.active++;
    if (matchesScheduleDayFilter(item, "paused")) counts.paused++;
    if (matchesScheduleDayFilter(item, "runs")) counts.runs++;
    if (matchesScheduleDayFilter(item, "attention")) counts.attention++;
  }
  return counts;
}

export function filterScheduleDayItems(items, options = {}) {
  const { query = "", filter = "all", repeatLabel, statusLabel, kindLabel } = options;
  const helpers = { repeatLabel, statusLabel, kindLabel };
  const list = Array.isArray(items) ? items : [];
  if (!String(query || "").trim() && (!filter || filter === "all")) return list.filter(Boolean);
  return list.filter((item) => item && matchesScheduleDayFilter(item, filter) && matchesScheduleDayQuery(item, query, helpers));
}

function scheduleDayStatusPriority(item) {
  if (!item) return 9;
  if (item.status === "approval" || item.status === "waiting") return 0;
  if (item.status === "failed") return 1;
  if (item.status === "running" || item.status === "recovering") return 2;
  if (!item.paused && (item.status === "deferred" || item.status === "queued")) return 3;
  if (!item.paused && item.kind === "projected") return 4;
  if (item.paused) return 5;
  if (item.status === "done" && !item.silent) return 6;
  if (item.status === "done" && item.silent) return 7;
  return 8;
}

export function sortScheduleDayItems(items, sortBy = "time_asc") {
  const list = Array.isArray(items) ? items.filter(Boolean) : [];
  if (list.length <= 1) return list;
  return list.slice().sort((a, b) => {
    const atA = Number(a.at) || 0;
    const atB = Number(b.at) || 0;
    const idCmp = String(a.id || "").localeCompare(String(b.id || ""));
    if (sortBy === "time_desc") {
      return atB - atA || (DEFAULT_DAY_KIND_ORDER[a.kind] ?? 9) - (DEFAULT_DAY_KIND_ORDER[b.kind] ?? 9) || idCmp;
    }
    if (sortBy === "rules_first") {
      return (
        (RULES_FIRST_KIND_ORDER[a.kind] ?? 9) - (RULES_FIRST_KIND_ORDER[b.kind] ?? 9) ||
        Number(Boolean(a.paused)) - Number(Boolean(b.paused)) ||
        atA - atB ||
        idCmp
      );
    }
    if (sortBy === "status_priority") {
      return scheduleDayStatusPriority(a) - scheduleDayStatusPriority(b) || atA - atB || idCmp;
    }
    if (sortBy === "title_asc") {
      return (
        String(a.title || "").localeCompare(String(b.title || ""), "zh-CN", { numeric: true, sensitivity: "base" }) ||
        atA - atB ||
        idCmp
      );
    }
    return atA - atB || (DEFAULT_DAY_KIND_ORDER[a.kind] ?? 9) - (DEFAULT_DAY_KIND_ORDER[b.kind] ?? 9) || idCmp;
  });
}

/** Compact run duration formatting (e.g. "12s", "3m 10s"). */
export function formatRunDuration(startAt, endAt) {
  const s = Number(startAt) || 0;
  const e = Number(endAt) || 0;
  if (!s || !e || e <= s) return "";
  const sec = Math.round((e - s) / 1000);
  if (sec < 1) return "<1s";
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  if (min < 60) return rem ? `${min}m ${rem}s` : `${min}m`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin ? `${hr}h ${remMin}m` : `${hr}h`;
}
