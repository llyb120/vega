import { beijingParts, beijingTimestamp } from "./time";

export type ScheduleRepeatScope = {
  /** 生效星期（0=周日..6=周六）；省略或为空表示每天都生效。 */
  weekdays?: number[];
  /** 可选开始日期（YYYY-MM-DD，包含当天）；省略表示立即可生效。 */
  startDate?: string;
  /** 可选结束日期（YYYY-MM-DD，包含当天）；省略表示一直重复；与 startDate 相同时即“仅某一天内重复”。 */
  endDate?: string;
};

export type ScheduleRepeat =
  | (ScheduleRepeatScope & {
      kind: "interval";
      everyMinutes: number;
      /** 每日生效起始时间（HH:mm，可选）。 */
      windowStart?: string;
      /** 每日生效结束时间（HH:mm，可选，包含端点）。 */
      windowEnd?: string;
    })
  | (ScheduleRepeatScope & {
      kind: "daily";
      time: string;
    })
  | (ScheduleRepeatScope & {
      kind: "weekly";
      weekday: number;
      time: string;
    });

export type ExplicitScheduleLike = {
  dueAt: number;
  repeat?: ScheduleRepeat;
  request: string;
  queuedFire?: { at: number; eventId: string };
  byOwner?: boolean;
};

export type ScheduleAuditSource =
  | "ui_schedule"
  | "ui_control"
  | "chat_intake"
  | "model_chat"
  | "model_task"
  | "system";

export type ScheduleAuditAction =
  | "create"
  | "update_rule"
  | "pause"
  | "resume"
  | "reschedule"
  | "supplement"
  | "run_now"
  | "chat_overwrite_blocked"
  | "exhausted"
  | "wake_skip";

export type ScheduleAuditEntry = {
  at: number;
  source: ScheduleAuditSource;
  action: ScheduleAuditAction;
  actorId?: string;
  actorName?: string;
  sessionId?: string;
  before?: { status?: string; dueAt?: number; repeat?: ScheduleRepeat | null };
  after?: { status?: string; dueAt?: number; repeat?: ScheduleRepeat | null };
  note?: string;
};

export type ScheduledTaskLike = {
  id: string;
  title?: string;
  text: string;
  status: string;
  createdAt?: number;
  finishedAt?: number;
  nextCheckAt?: number;
  workSession?: string;
  computerSession?: string;
  result?: string;
  summary?: string;
  waiting?: string;
  approval?: string;
  schedule?: ExplicitScheduleLike;
  scheduleTemplateId?: string;
  runSeq?: number;
  scheduleFiredAt?: number;
  silent?: boolean;
  delivered?: boolean;
  templateTitle?: string;
  scheduleRequest?: string;
  scheduleStats?: {
    activeRunId?: string;
    activeRunStatus?: string;
    activeRunNextCheckAt?: number;
    activeRunCheckpoint?: string;
    activeRunWaitCount?: number;
    activeRunHandoffPending?: boolean;
  };
  scheduleAudit?: ScheduleAuditEntry[];
};

export type ScheduleRunLike = {
  taskId: string;
  session?: string;
  scene?: string;
  at: number;
  ended?: number;
  status?: string;
  result?: string;
  wake?: { kind?: string; text?: string; at?: number };
};

export type ScheduleDayItem = {
  id: string;
  kind: "scheduled" | "projected" | "run";
  taskId: string;
  templateTaskId?: string;
  runSeq?: number;
  silent?: boolean;
  delivered?: boolean;
  title: string;
  text: string;
  request: string;
  status: string;
  taskStatus: string;
  at: number;
  time: string;
  endedAt?: number;
  dueAt: number;
  repeat: ScheduleRepeat | null;
  sessionId?: string;
  scene?: string;
  result?: string;
  attentionText?: string;
  occurrenceCount?: number;
  sampleTimes?: string[];
  activeRunId?: string;
  activeRunStatus?: string;
  activeRunNextCheckAt?: number;
  activeRunWaitCount?: number;
  activeRunHandoffPending?: boolean;
  activeRunCheckpoint?: string;
  lastAudit?: ScheduleAuditEntry;
  canEdit: boolean;
  paused: boolean;
};

export type ScheduleDaySummary = {
  total: number;
  planned: number;
  executed: number;
  silentExecuted?: number;
  active: number;
  attention: number;
  paused: number;
  repeating: number;
};

export type UpcomingScheduleSummary = {
  taskId: string;
  title: string;
  dueAt: number;
  dateKey: string;
  time: string;
  repeat: ScheduleRepeat | null;
  status: string;
  paused: boolean;
};

export type ScheduleRangeSummary = {
  from: string;
  to: string;
  days: Record<string, ScheduleDaySummary>;
  stats: {
    active: number;
    paused: number;
    repeating: number;
    total: number;
  };
  upcoming: UpcomingScheduleSummary[];
};

const OFFSET = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MINUTE_MS = 60_000;
export const MIN_SCHEDULE_INTERVAL_MINUTES = 10;
export const MAX_SCHEDULE_INTERVAL_MINUTES = 10080;
const ENDED = new Set(["done", "failed", "cancelled", "stopped", "sealed"]);
const ATTENTION = new Set(["waiting", "approval"]);
const MAX_RANGE_DAYS = 62;

export const WEEKDAY_SHORT = ["日", "一", "二", "三", "四", "五", "六"] as const;
export const WEEKDAY_FULL = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;
export const CALENDAR_WEEKDAYS = ["一", "二", "三", "四", "五", "六", "日"] as const;

export const pad2 = (n: number) => String(n).padStart(2, "0");

export function beijingDateKey(at: number) {
  const p = beijingParts(at);
  return `${p.year}-${pad2(p.month + 1)}-${pad2(p.day)}`;
}

export function beijingTimeKey(at: number) {
  const p = beijingParts(at);
  return `${pad2(p.hour)}:${pad2(p.minute)}`;
}

export function beijingMonthKey(at: number) {
  const p = beijingParts(at);
  return `${p.year}-${pad2(p.month + 1)}`;
}

export function parseDateKey(dateKey: string): { year: number; month: number; day: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateKey || "").trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const ts = beijingTimestamp(year, month - 1, day, 0, 0);
  if (!Number.isFinite(ts) || beijingDateKey(ts) !== match[0]) return null;
  return { year, month, day };
}

export function parseMonthKey(monthKey: string): { year: number; month: number } | null {
  const match = /^(\d{4})-(\d{2})$/.exec(String(monthKey || "").trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (month < 1 || month > 12) return null;
  return { year, month };
}

export function parseTimeKey(timeKey: string): { hour: number; minute: number; normalized: string } | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(timeKey || "").trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59)
    return null;
  return { hour, minute, normalized: `${pad2(hour)}:${pad2(minute)}` };
}

export function beijingDayRange(dateKey: string): { start: number; end: number } | null {
  const parsed = parseDateKey(dateKey);
  if (!parsed) return null;
  const start = beijingTimestamp(parsed.year, parsed.month - 1, parsed.day, 0, 0);
  return { start, end: start + DAY_MS };
}

export function beijingWeekdayOfDate(dateKey: string) {
  const range = beijingDayRange(dateKey);
  if (!range) return -1;
  return new Date(range.start + OFFSET).getUTCDay();
}

export function shiftDateKey(dateKey: string, deltaDays: number) {
  const range = beijingDayRange(dateKey);
  if (!range) return dateKey;
  return beijingDateKey(range.start + deltaDays * DAY_MS);
}

export function shiftMonth(year: number, month: number, delta: number) {
  const total = year * 12 + (month - 1) + delta;
  const nextYear = Math.floor(total / 12);
  const nextMonth = ((total % 12) + 12) % 12 + 1;
  return { year: nextYear, month: nextMonth, key: `${nextYear}-${pad2(nextMonth)}` };
}

export type CalendarGridCell = {
  dateKey: string;
  year: number;
  month: number;
  day: number;
  inMonth: boolean;
  weekday: number;
};

/** 6-week Monday-first month grid (42 cells) in Beijing time. */
export function buildMonthGrid(year: number, month: number): CalendarGridCell[] {
  const firstStart = beijingTimestamp(year, month - 1, 1, 0, 0);
  const firstWeekday = new Date(firstStart + OFFSET).getUTCDay(); // 0=Sun..6=Sat
  const leading = (firstWeekday + 6) % 7; // 0 for Mon, 6 for Sun
  const gridStart = firstStart - leading * DAY_MS;
  const cells: CalendarGridCell[] = [];
  for (let i = 0; i < 42; i++) {
    const at = gridStart + i * DAY_MS;
    const p = beijingParts(at);
    const cellMonth = p.month + 1;
    cells.push({
      dateKey: `${p.year}-${pad2(cellMonth)}-${pad2(p.day)}`,
      year: p.year,
      month: cellMonth,
      day: p.day,
      inMonth: p.year === year && cellMonth === month,
      weekday: new Date(at + OFFSET).getUTCDay(),
    });
  }
  return cells;
}

export function repeatWeekdays(repeat?: ScheduleRepeat | null): number[] | null {
  if (!repeat) return null;
  if (Array.isArray(repeat.weekdays) && repeat.weekdays.length) {
    const clean = [...new Set(repeat.weekdays.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort((a, b) => a - b);
    if (clean.length === 7) return null;
    if (clean.length > 0) return clean;
  }
  if (repeat.kind === "weekly" && Number.isInteger(repeat.weekday) && repeat.weekday >= 0 && repeat.weekday <= 6) {
    return [repeat.weekday];
  }
  return null;
}

function formatWeekdaysScope(weekdays: number[] | null) {
  if (!weekdays || weekdays.length === 7) return "每天";
  const key = weekdays.join(",");
  if (key === "1,2,3,4,5") return "工作日";
  if (key === "0,6") return "周末";
  if (weekdays.length === 1) return `每${WEEKDAY_FULL[weekdays[0]] || "周"}`;
  // 按周一..周日顺序展示更符合中文习惯
  const ordered = [...weekdays].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7));
  return `每周${ordered.map((d) => WEEKDAY_SHORT[d]).join("、")}`;
}

function formatDateBoundSuffix(repeat: ScheduleRepeat) {
  const start = repeat.startDate;
  const end = repeat.endDate;
  if (start && end && start === end) return `${start} 当日`;
  if (start && end) return `${start} 至 ${end}`;
  if (start) return `${start} 起`;
  if (end) return `至 ${end}`;
  return "";
}

export function formatRepeatLabel(repeat?: ScheduleRepeat | null) {
  if (!repeat) return "仅一次";
  const singleDay = !!(repeat.startDate && repeat.endDate && repeat.startDate === repeat.endDate);
  const scopeText = singleDay ? `${repeat.startDate} 当日` : formatWeekdaysScope(repeatWeekdays(repeat));
  const dateNote = singleDay ? "" : formatDateBoundSuffix(repeat);
  if (repeat.kind === "daily" || repeat.kind === "weekly") {
    const core = `${scopeText} ${repeat.time}`;
    return dateNote ? `${core}（${dateNote}）` : core;
  }
  const mins = repeat.everyMinutes;
  const step = mins >= 60 && mins % 60 === 0 ? `每 ${mins / 60} 小时` : `每 ${mins} 分钟`;
  const win = repeat.windowStart || repeat.windowEnd
    ? ` ${repeat.windowStart || "00:00"}–${repeat.windowEnd || "23:59"}`
    : "";
  const core = `${scopeText}${win} · ${step}`;
  return dateNote ? `${core}（${dateNote}）` : core;
}

export function isRepeatAllowedOnDate(repeat: ScheduleRepeat, dateKey: string) {
  if (repeat.startDate && dateKey < repeat.startDate) return false;
  if (repeat.endDate && dateKey > repeat.endDate) return false;
  const allowed = repeatWeekdays(repeat);
  if (allowed && !allowed.includes(beijingWeekdayOfDate(dateKey))) return false;
  return true;
}

function intervalDayWindow(
  repeat: Extract<ScheduleRepeat, { kind: "interval" }>,
  dateKey: string,
  dayStart: number,
  dayEnd: number,
): { winStart: number; winEnd: number; hasWindow: boolean } | null {
  const parsed = parseDateKey(dateKey);
  if (!parsed) return null;
  const startClock = repeat.windowStart ? parseTimeKey(repeat.windowStart) : null;
  const endClock = repeat.windowEnd ? parseTimeKey(repeat.windowEnd) : null;
  const winStart = startClock
    ? beijingTimestamp(parsed.year, parsed.month - 1, parsed.day, startClock.hour, startClock.minute)
    : dayStart;
  const winEnd = endClock
    ? beijingTimestamp(parsed.year, parsed.month - 1, parsed.day, endClock.hour, endClock.minute)
    : dayEnd - 1;
  if (winEnd < winStart) return null;
  return { winStart, winEnd, hasWindow: !!(startClock || endClock) };
}

/**
 * Compute the next trigger timestamp (ms) for a repeat rule after `after`.
 * Returns `null` when the repeat has an `endDate` and no further valid slot exists.
 */
export function nextRepeatDue(
  repeat: ScheduleRepeat,
  after: number,
  opts: { inclusive?: boolean; fromSlot?: boolean } = {},
): number | null {
  const minTs = opts.inclusive ? after : after + 1;
  const startDayKey = beijingDateKey(after);
  const effectiveStartDay = repeat.startDate && repeat.startDate > startDayKey ? repeat.startDate : startDayKey;
  const startRange = beijingDayRange(effectiveStartDay);
  if (!startRange) return null;

  if (repeat.kind === "interval") {
    const stepMs = Math.max(1, repeat.everyMinutes) * MINUTE_MS;
    const unconstrained = !repeatWeekdays(repeat) && !repeat.windowStart && !repeat.windowEnd && !repeat.startDate && !repeat.endDate;
    if (unconstrained) {
      return opts.inclusive ? after : after + stepMs;
    }
    const maxDays = 400;
    for (let i = 0; i < maxDays; i++) {
      const dayStart = startRange.start + i * DAY_MS;
      const dayEnd = dayStart + DAY_MS;
      const dayKey = beijingDateKey(dayStart);
      if (repeat.endDate && dayKey > repeat.endDate) return null;
      if (!isRepeatAllowedOnDate(repeat, dayKey)) continue;
      const win = intervalDayWindow(repeat, dayKey, dayStart, dayEnd);
      if (!win) continue;
      if (repeat.windowStart) {
        let floor: number;
        if (opts.inclusive || after < win.winStart || after > win.winEnd) {
          floor = minTs;
        } else if (opts.fromSlot) {
          floor = minTs;
        } else {
          const offsetInStep = (after - win.winStart) % stepMs;
          const jitterGraceMs = Math.min(MINUTE_MS, Math.floor(stepMs / 2));
          floor = offsetInStep < jitterGraceMs ? minTs : after + stepMs;
        }
        const lower = Math.max(win.winStart, floor);
        const k = Math.max(0, Math.ceil((lower - win.winStart) / stepMs));
        const slot = win.winStart + k * stepMs;
        if (slot <= win.winEnd) return slot;
      } else {
        const floor = !opts.inclusive ? after + stepMs : minTs;
        const slot = Math.max(win.winStart, floor);
        if (slot <= win.winEnd) return slot;
      }
    }
    return null;
  }

  const clock = parseTimeKey(repeat.time);
  if (!clock) return null;
  const maxDays = 400;
  for (let i = 0; i < maxDays; i++) {
    const dayStart = startRange.start + i * DAY_MS;
    const dayKey = beijingDateKey(dayStart);
    if (repeat.endDate && dayKey > repeat.endDate) return null;
    if (!isRepeatAllowedOnDate(repeat, dayKey)) continue;
    const parsed = parseDateKey(dayKey);
    if (!parsed) continue;
    const at = beijingTimestamp(parsed.year, parsed.month - 1, parsed.day, clock.hour, clock.minute);
    if (at >= minTs) return at;
  }
  return null;
}

export function formatScheduleRequest(repeat: ScheduleRepeat | undefined, dueAt: number, text: string) {
  const clean = text.replace(/\s+/g, " ").trim();
  const prefix = repeat ? formatRepeatLabel(repeat) : `${beijingDateKey(dueAt)} ${beijingTimeKey(dueAt)}`;
  return `${prefix} ${clean}`.trim();
}

function taskTitleOf(task: ScheduledTaskLike) {
  const raw = String(task.title || task.text || task.schedule?.request || "").replace(/\s+/g, " ").trim();
  return [...raw].slice(0, 80).join("") || "定时会话";
}

function excerptText(value: string | undefined, max = 220) {
  const clean = String(value || "").trim();
  if (!clean) return "";
  const chars = [...clean];
  return chars.length > max ? chars.slice(0, max).join("") + "…" : clean;
}

function intervalSlotsOnDay(
  repeat: Extract<ScheduleRepeat, { kind: "interval" }>,
  dueAt: number,
  dateKey: string,
  dayStart: number,
  dayEnd: number,
) {
  if (!isRepeatAllowedOnDate(repeat, dateKey)) return null;
  const win = intervalDayWindow(repeat, dateKey, dayStart, dayEnd);
  if (!win || win.winEnd < dueAt) return null;
  const stepMs = Math.max(1, repeat.everyMinutes) * MINUTE_MS;
  const anchor = repeat.windowStart ? win.winStart : dueAt;
  const lower = Math.max(win.winStart, dueAt);
  const kStart = Math.max(0, Math.ceil((lower - anchor) / stepMs));
  const firstAt = anchor + kStart * stepMs;
  if (firstAt > win.winEnd) return null;
  const occurrenceCount = Math.floor((win.winEnd - firstAt) / stepMs) + 1;
  const sampleTimes: string[] = [];
  const headCount = Math.min(occurrenceCount, 6);
  for (let i = 0; i < headCount; i++) {
    sampleTimes.push(beijingTimeKey(firstAt + i * stepMs));
  }
  if (occurrenceCount > headCount) {
    const lastAt = firstAt + (occurrenceCount - 1) * stepMs;
    sampleTimes.push(beijingTimeKey(lastAt));
  }
  return { firstAt, occurrenceCount, sampleTimes };
}

function occurrenceOnDate(
  repeat: ScheduleRepeat,
  dueAt: number,
  dateKey: string,
  dayStart: number,
  dayEnd: number,
): { at: number; occurrenceCount?: number; sampleTimes?: string[] } | null {
  if (!isRepeatAllowedOnDate(repeat, dateKey)) return null;
  if (repeat.kind === "interval") {
    const slots = intervalSlotsOnDay(repeat, dueAt, dateKey, dayStart, dayEnd);
    return slots ? { at: slots.firstAt, occurrenceCount: slots.occurrenceCount, sampleTimes: slots.sampleTimes } : null;
  }
  const time = parseTimeKey(repeat.time);
  const parsed = parseDateKey(dateKey);
  if (!time || !parsed) return null;
  const at = beijingTimestamp(parsed.year, parsed.month - 1, parsed.day, time.hour, time.minute);
  if (at < dayStart || at >= dayEnd || at < dueAt) return null;
  return { at };
}

function templateObservability(task: ScheduledTaskLike): Pick<
  ScheduleDayItem,
  | "activeRunId"
  | "activeRunStatus"
  | "activeRunNextCheckAt"
  | "activeRunWaitCount"
  | "activeRunHandoffPending"
  | "activeRunCheckpoint"
  | "lastAudit"
> {
  const stats = task.scheduleStats;
  const lastAudit = task.scheduleAudit?.length ? task.scheduleAudit[task.scheduleAudit.length - 1] : undefined;
  const out: Pick<
    ScheduleDayItem,
    | "activeRunId"
    | "activeRunStatus"
    | "activeRunNextCheckAt"
    | "activeRunWaitCount"
    | "activeRunHandoffPending"
    | "activeRunCheckpoint"
    | "lastAudit"
  > = {};
  if (stats?.activeRunId) out.activeRunId = stats.activeRunId;
  if (stats?.activeRunStatus) out.activeRunStatus = stats.activeRunStatus;
  if (typeof stats?.activeRunNextCheckAt === "number" && Number.isFinite(stats.activeRunNextCheckAt) && stats.activeRunNextCheckAt > 0) {
    out.activeRunNextCheckAt = stats.activeRunNextCheckAt;
  }
  if (typeof stats?.activeRunWaitCount === "number" && Number.isFinite(stats.activeRunWaitCount) && stats.activeRunWaitCount >= 0) {
    out.activeRunWaitCount = stats.activeRunWaitCount;
  }
  if (typeof stats?.activeRunHandoffPending === "boolean") {
    out.activeRunHandoffPending = stats.activeRunHandoffPending;
  }
  const checkpoint = excerptText(stats?.activeRunCheckpoint, 140);
  if (checkpoint) out.activeRunCheckpoint = checkpoint;
  if (lastAudit) out.lastAudit = lastAudit;
  return out;
}

/**
 * Project all scheduled sessions (planned, projected repeats, and historical runs)
 * that belong to a single Beijing calendar date `YYYY-MM-DD`.
 */
export function projectScheduleDay(
  tasks: ScheduledTaskLike[],
  runs: ScheduleRunLike[],
  dateKey: string,
): ScheduleDayItem[] {
  const range = beijingDayRange(dateKey);
  if (!range) return [];
  const { start: dayStart, end: dayEnd } = range;

  const scheduledTasks = (tasks || []).filter((t) => !!t.schedule && !t.scheduleTemplateId);
  const childTasks = (tasks || []).filter((t) => !!t.scheduleTemplateId);
  const taskById = new Map(scheduledTasks.map((t) => [t.id, t]));
  const childById = new Map(childTasks.map((t) => [t.id, t]));
  const allTasksById = new Map((tasks || []).map((t) => [t.id, t]));

  const dayRuns = (runs || []).filter(
    (run) =>
      Number.isFinite(run.at) &&
      run.at >= dayStart &&
      run.at < dayEnd &&
      (taskById.has(run.taskId) || childById.has(run.taskId) || run.wake?.kind === "schedule"),
  );
  const runsByTask = new Map<string, ScheduleRunLike[]>();
  for (const run of dayRuns) {
    const list = runsByTask.get(run.taskId) || [];
    list.push(run);
    runsByTask.set(run.taskId, list);
  }
  const consumedRuns = new Set<ScheduleRunLike>();
  const items: ScheduleDayItem[] = [];

  for (const task of scheduledTasks) {
    const sch = task.schedule!;
    const dueAt = Number(sch.dueAt) || 0;
    const repeat = sch.repeat || null;
    const endedTask = ENDED.has(task.status);
    const paused = task.status === "stopped";
    const active = !endedTask;
    const taskRuns = runsByTask.get(task.id) || [];
    const primarySession = task.workSession || task.computerSession;
    const attentionText = task.status === "approval" ? task.approval : task.status === "waiting" ? task.waiting : undefined;
    const obs = templateObservability(task);

    if (!repeat) {
      if (dueAt >= dayStart && dueAt < dayEnd) {
        const latestRun = taskRuns.at(-1);
        if (taskRuns.length === 1 && latestRun) consumedRuns.add(latestRun);
        items.push({
          id: `scheduled:${task.id}:${dueAt}`,
          kind: "scheduled",
          taskId: task.id,
          title: taskTitleOf(task),
          text: task.text || "",
          request: sch.request || task.text || "",
          status: task.status,
          taskStatus: task.status,
          at: dueAt,
          time: beijingTimeKey(dueAt),
          endedAt: latestRun?.ended || task.finishedAt || undefined,
          dueAt,
          repeat: null,
          sessionId: latestRun?.session || primarySession || undefined,
          scene: latestRun?.scene,
          result: excerptText(latestRun?.result || task.summary || task.result),
          attentionText: excerptText(attentionText, 180) || undefined,
          ...(obs.lastAudit ? { lastAudit: obs.lastAudit } : {}),
          canEdit: task.status !== "sealed",
          paused,
        });
      }
      continue;
    }

    // Repeating schedule
    if (!active) {
      if (dueAt >= dayStart && dueAt < dayEnd && taskRuns.length === 0) {
        items.push({
          id: `scheduled:${task.id}:${dueAt}`,
          kind: "scheduled",
          taskId: task.id,
          title: taskTitleOf(task),
          text: task.text || "",
          request: sch.request || task.text || "",
          status: task.status,
          taskStatus: task.status,
          at: dueAt,
          time: beijingTimeKey(dueAt),
          endedAt: task.finishedAt || undefined,
          dueAt,
          repeat,
          sessionId: primarySession || undefined,
          result: excerptText(task.summary || task.result),
          ...obs,
          canEdit: task.status !== "sealed",
          paused,
        });
      }
      continue;
    }

    // Active repeating schedule: exact due date or future projected date
    if (dueAt >= dayStart && dueAt < dayEnd) {
      const interval = repeat.kind === "interval" ? intervalSlotsOnDay(repeat, dueAt, dateKey, dayStart, dayEnd) : null;
      items.push({
        id: `scheduled:${task.id}:${dueAt}`,
        kind: "scheduled",
        taskId: task.id,
        title: taskTitleOf(task),
        text: task.text || "",
        request: sch.request || task.text || "",
        status: task.status,
        taskStatus: task.status,
        at: dueAt,
        time: beijingTimeKey(dueAt),
        dueAt,
        repeat,
        sessionId: primarySession || undefined,
        result: excerptText(task.summary || task.result),
        attentionText: excerptText(attentionText, 180) || undefined,
        occurrenceCount: interval?.occurrenceCount,
        sampleTimes: interval?.sampleTimes,
        ...obs,
        canEdit: true,
        paused: false,
      });
    } else if (dueAt > 0 && dayStart >= dueAt) {
      const projected = occurrenceOnDate(repeat, dueAt, dateKey, dayStart, dayEnd);
      if (projected) {
        items.push({
          id: `projected:${task.id}:${dateKey}:${projected.at}`,
          kind: "projected",
          taskId: task.id,
          title: taskTitleOf(task),
          text: task.text || "",
          request: sch.request || task.text || "",
          status: "projected",
          taskStatus: task.status,
          at: projected.at,
          time: beijingTimeKey(projected.at),
          dueAt,
          repeat,
          sessionId: primarySession || undefined,
          occurrenceCount: projected.occurrenceCount,
          sampleTimes: projected.sampleTimes,
          ...obs,
          canEdit: true,
          paused: false,
        });
      }
    }
  }

  const emittedChildTaskIds = new Set<string>();
  for (const run of dayRuns) {
    if (consumedRuns.has(run)) continue;
    const task = allTasksById.get(run.taskId);
    const isChildRun = Boolean(task?.scheduleTemplateId);
    const template = isChildRun ? allTasksById.get(task!.scheduleTemplateId!) : undefined;
    if (isChildRun && task) emittedChildTaskIds.add(task.id);
    const repeat = template?.schedule?.repeat || task?.schedule?.repeat || null;
    // 旧版周期任务执行完毕后 armSchedule 会把任务重设为 deferred，此时历史 run 本身已完成；
    // Option B 独立子任务处于 deferred 表示本轮仍在等待外部结果，不能误标为 done。
    const rawRunStatus = isChildRun ? (task?.status || run.status || "done") : (run.status || task?.status || "done");
    const runStatus = !isChildRun && rawRunStatus === "deferred" && run.ended ? "done" : rawRunStatus;
    const attentionText = task?.status === "approval" ? task.approval : task?.status === "waiting" ? task.waiting : undefined;
    const title = isChildRun
      ? (template ? taskTitleOf(template) : task?.templateTitle || (task ? taskTitleOf(task) : excerptText(run.wake?.text, 80) || "定时会话记录"))
      : (task ? taskTitleOf(task) : excerptText(run.wake?.text, 80) || "定时会话记录");
    items.push({
      id: `run:${run.taskId}:${run.at}:${run.session || ""}`,
      kind: "run",
      taskId: run.taskId,
      ...(isChildRun && task?.scheduleTemplateId ? { templateTaskId: task.scheduleTemplateId } : task?.schedule ? { templateTaskId: task.id } : {}),
      ...(typeof task?.runSeq === "number" ? { runSeq: task.runSeq } : {}),
      ...(isChildRun ? { silent: Boolean(task?.silent), delivered: Boolean(task?.delivered) } : {}),
      title,
      text: task?.text || run.wake?.text || "",
      request: template?.schedule?.request || task?.schedule?.request || task?.scheduleRequest || task?.text || run.wake?.text || "",
      status: runStatus,
      taskStatus: task?.status || runStatus,
      at: run.at,
      time: beijingTimeKey(run.at),
      endedAt: run.ended || task?.finishedAt || undefined,
      dueAt: template?.schedule?.dueAt || task?.schedule?.dueAt || run.at,
      repeat,
      sessionId: run.session || task?.workSession || task?.computerSession || undefined,
      scene: run.scene,
      result: excerptText(isChildRun ? (task?.summary || run.result || task?.result) : (run.result || task?.summary)),
      attentionText: excerptText(attentionText, 180) || undefined,
      canEdit: isChildRun ? false : (!!task && task.status !== "sealed"),
      paused: isChildRun ? template?.status === "stopped" : task?.status === "stopped",
    });
  }

  for (const child of childTasks) {
    if (emittedChildTaskIds.has(child.id)) continue;
    const firedAt = Number(child.scheduleFiredAt || child.createdAt) || 0;
    if (!Number.isFinite(firedAt) || firedAt < dayStart || firedAt >= dayEnd) continue;
    const template = child.scheduleTemplateId ? allTasksById.get(child.scheduleTemplateId) : undefined;
    const attentionText = child.status === "approval" ? child.approval : child.status === "waiting" ? child.waiting : undefined;
    items.push({
      id: `run:${child.id}:${firedAt}:${child.workSession || ""}`,
      kind: "run",
      taskId: child.id,
      templateTaskId: child.scheduleTemplateId,
      ...(typeof child.runSeq === "number" ? { runSeq: child.runSeq } : {}),
      silent: Boolean(child.silent),
      delivered: Boolean(child.delivered),
      title: template ? taskTitleOf(template) : child.templateTitle || taskTitleOf(child),
      text: child.text || "",
      request: template?.schedule?.request || child.scheduleRequest || child.text || "",
      status: child.status,
      taskStatus: child.status,
      at: firedAt,
      time: beijingTimeKey(firedAt),
      endedAt: child.finishedAt || undefined,
      dueAt: template?.schedule?.dueAt || firedAt,
      repeat: template?.schedule?.repeat || null,
      sessionId: child.workSession || child.computerSession || undefined,
      result: excerptText(child.summary || child.result),
      attentionText: excerptText(attentionText, 180) || undefined,
      canEdit: false,
      paused: template?.status === "stopped",
    });
  }

  const kindOrder = { run: 0, scheduled: 1, projected: 2 };
  items.sort((a, b) => a.at - b.at || kindOrder[a.kind] - kindOrder[b.kind] || a.id.localeCompare(b.id));
  return items;
}

/**
 * Lightweight calendar summary over a date range [fromDateKey, toDateKey] (inclusive).
 * Returns only counts/flags per day so the calendar grid never hydrates full task payloads.
 */
export function summarizeScheduleRange(
  tasks: ScheduledTaskLike[],
  runs: ScheduleRunLike[],
  fromDateKey: string,
  toDateKey: string,
): ScheduleRangeSummary {
  const fromRange = beijingDayRange(fromDateKey);
  const toRange = beijingDayRange(toDateKey);
  const days: Record<string, ScheduleDaySummary> = {};
  const scheduledTasks = (tasks || []).filter((t) => !!t.schedule && !t.scheduleTemplateId);

  if (fromRange && toRange && fromRange.start <= toRange.start) {
    const totalDays = Math.min(MAX_RANGE_DAYS, Math.floor((toRange.start - fromRange.start) / DAY_MS) + 1);
    for (let i = 0; i < totalDays; i++) {
      const dateKey = beijingDateKey(fromRange.start + i * DAY_MS);
      const dayItems = projectScheduleDay(tasks, runs, dateKey);
      if (!dayItems.length) continue;
      let planned = 0, executed = 0, silentExecuted = 0, active = 0, attention = 0, paused = 0, repeating = 0;
      for (const item of dayItems) {
        if (item.kind === "run") {
          executed++;
          if (item.silent) silentExecuted++;
        } else planned++;
        if (item.paused) paused++;
        else if (!ENDED.has(item.status) || item.kind === "projected") active++;
        if (ATTENTION.has(item.status)) attention++;
        if (item.repeat) repeating++;
      }
      days[dateKey] = {
        total: dayItems.length,
        planned,
        executed,
        ...(silentExecuted > 0 ? { silentExecuted } : {}),
        active,
        attention,
        paused,
        repeating,
      };
    }
  }

  const activeTasks = scheduledTasks.filter((t) => !ENDED.has(t.status));
  const pausedTasks = scheduledTasks.filter((t) => t.status === "stopped");
  const repeatingTasks = activeTasks.filter((t) => !!t.schedule?.repeat);

  const upcoming: UpcomingScheduleSummary[] = [...activeTasks, ...pausedTasks]
    .filter((t) => Number.isFinite(t.schedule?.dueAt) && (t.schedule?.dueAt || 0) > 0)
    .sort((a, b) => {
      const aPaused = a.status === "stopped" ? 1 : 0;
      const bPaused = b.status === "stopped" ? 1 : 0;
      return aPaused - bPaused || (a.schedule!.dueAt - b.schedule!.dueAt);
    })
    .slice(0, 12)
    .map((t) => ({
      taskId: t.id,
      title: taskTitleOf(t),
      dueAt: t.schedule!.dueAt,
      dateKey: beijingDateKey(t.schedule!.dueAt),
      time: beijingTimeKey(t.schedule!.dueAt),
      repeat: t.schedule!.repeat || null,
      status: t.status,
      paused: t.status === "stopped",
    }));

  return {
    from: fromDateKey,
    to: toDateKey,
    days,
    stats: {
      active: activeTasks.length,
      paused: pausedTasks.length,
      repeating: repeatingTasks.length,
      total: scheduledTasks.length,
    },
    upcoming,
  };
}
