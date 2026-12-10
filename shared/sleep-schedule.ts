import { beijingParts, beijingTimestamp } from "./time";

export type SleepSource = "manual" | "schedule";

/** Daily sleep schedule configured in 24-hour Beijing time (`HH:MM`). */
export interface EmployeeSleepSchedule {
  enabled: boolean;
  start: string;
  end: string;
}

export interface SleepWindowEvaluation {
  enabled: boolean;
  inWindow: boolean;
  windowStartAt: number | null;
  windowEndAt: number | null;
  nextTransitionAt: number | null;
}

export const DEFAULT_SLEEP_SCHEDULE: EmployeeSleepSchedule = {
  enabled: false,
  start: "23:00",
  end: "08:00",
};

const CLOCK_HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function isValidClockHHMM(v: unknown): v is string {
  return typeof v === "string" && CLOCK_HHMM_RE.test(v);
}

function parseClockMinutes(hhmm: string): { hour: number; minute: number; totalMinutes: number } {
  const [hStr, mStr] = hhmm.split(":");
  const hour = Number(hStr);
  const minute = Number(mStr);
  return { hour, minute, totalMinutes: hour * 60 + minute };
}

export function normalizeSleepSchedule(input: unknown): EmployeeSleepSchedule | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const raw = input as Record<string, unknown>;
  if (typeof raw.enabled !== "boolean") return undefined;
  const start = typeof raw.start === "string" ? raw.start.trim() : "";
  const end = typeof raw.end === "string" ? raw.end.trim() : "";
  if (!isValidClockHHMM(start) || !isValidClockHHMM(end)) return undefined;
  if (raw.enabled && start === end) return undefined;
  return {
    enabled: raw.enabled,
    start,
    end,
  };
}

export function validateSleepSchedule(
  input: unknown,
): { ok: true; value: EmployeeSleepSchedule } | { ok: false; error: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, error: "睡眠时段配置格式无效" };
  }
  const raw = input as Record<string, unknown>;
  if (typeof raw.enabled !== "boolean") {
    return { ok: false, error: "睡眠时段开关必须为布尔值" };
  }
  const enabled = raw.enabled;
  const rawStart = raw.start;
  const rawEnd = raw.end;

  let start: string;
  if (rawStart === undefined || rawStart === null || (typeof rawStart === "string" && rawStart.trim() === "")) {
    if (enabled) return { ok: false, error: "请设置有效的睡眠开始时间（HH:MM）" };
    start = DEFAULT_SLEEP_SCHEDULE.start;
  } else if (typeof rawStart === "string" && isValidClockHHMM(rawStart.trim())) {
    start = rawStart.trim();
  } else {
    return { ok: false, error: "睡眠开始时间格式须为 HH:MM（24 小时制）" };
  }

  let end: string;
  if (rawEnd === undefined || rawEnd === null || (typeof rawEnd === "string" && rawEnd.trim() === "")) {
    if (enabled) return { ok: false, error: "请设置有效的睡眠结束时间（HH:MM）" };
    end = DEFAULT_SLEEP_SCHEDULE.end;
  } else if (typeof rawEnd === "string" && isValidClockHHMM(rawEnd.trim())) {
    end = rawEnd.trim();
  } else {
    return { ok: false, error: "睡眠结束时间格式须为 HH:MM（24 小时制）" };
  }

  if (enabled && start === end) {
    return { ok: false, error: "睡眠开始时间和结束时间不能相同" };
  }

  return {
    ok: true,
    value: { enabled, start, end },
  };
}

export function evaluateSleepWindow(
  schedule: EmployeeSleepSchedule | null | undefined,
  now = Date.now(),
): SleepWindowEvaluation {
  const norm = normalizeSleepSchedule(schedule);
  if (!norm || !norm.enabled || norm.start === norm.end) {
    return {
      enabled: false,
      inWindow: false,
      windowStartAt: null,
      windowEndAt: null,
      nextTransitionAt: null,
    };
  }
  const ts = typeof now === "number" && Number.isFinite(now) ? now : Date.now();
  const p = beijingParts(ts);
  const s = parseClockMinutes(norm.start);
  const e = parseClockMinutes(norm.end);

  const todayStart = beijingTimestamp(p.year, p.month, p.day, s.hour, s.minute);
  const todayEnd = beijingTimestamp(p.year, p.month, p.day, e.hour, e.minute);

  if (s.totalMinutes < e.totalMinutes) {
    // Same-day window (e.g. 13:00–15:00).
    if (ts < todayStart) {
      return {
        enabled: true,
        inWindow: false,
        windowStartAt: null,
        windowEndAt: null,
        nextTransitionAt: todayStart,
      };
    }
    if (ts < todayEnd) {
      return {
        enabled: true,
        inWindow: true,
        windowStartAt: todayStart,
        windowEndAt: todayEnd,
        nextTransitionAt: todayEnd,
      };
    }
    const tomorrowStart = beijingTimestamp(p.year, p.month, p.day + 1, s.hour, s.minute);
    return {
      enabled: true,
      inWindow: false,
      windowStartAt: null,
      windowEndAt: null,
      nextTransitionAt: tomorrowStart,
    };
  }

  // Overnight-wrap window across Beijing midnight (e.g. 23:00–08:00).
  if (ts < todayEnd) {
    const yesterdayStart = beijingTimestamp(p.year, p.month, p.day - 1, s.hour, s.minute);
    return {
      enabled: true,
      inWindow: true,
      windowStartAt: yesterdayStart,
      windowEndAt: todayEnd,
      nextTransitionAt: todayEnd,
    };
  }
  if (ts < todayStart) {
    return {
      enabled: true,
      inWindow: false,
      windowStartAt: null,
      windowEndAt: null,
      nextTransitionAt: todayStart,
    };
  }
  const tomorrowEnd = beijingTimestamp(p.year, p.month, p.day + 1, e.hour, e.minute);
  return {
    enabled: true,
    inWindow: true,
    windowStartAt: todayStart,
    windowEndAt: tomorrowEnd,
    nextTransitionAt: tomorrowEnd,
  };
}

export function formatSleepScheduleRange(schedule: EmployeeSleepSchedule | null | undefined): string {
  if (!schedule || typeof schedule !== "object") return "";
  const start = typeof schedule.start === "string" ? schedule.start.trim() : "";
  const end = typeof schedule.end === "string" ? schedule.end.trim() : "";
  if (!isValidClockHHMM(start) || !isValidClockHHMM(end)) return "";
  if (start > end) return `${start}–次日 ${end}`;
  return `${start}–${end}`;
}
