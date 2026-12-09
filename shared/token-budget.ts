import { beijingParts, beijingTimestamp } from "./time";

export const TOKEN_BUDGET_SETTING_KEY = "token-budget";
export const TOKEN_BUDGET_MIN_DAILY = 1;
export const TOKEN_BUDGET_MAX_DAILY = 1_000_000_000_000;
export const TOKEN_BUDGET_ERROR_CODE = "TOKEN_BUDGET_TRIPPED";
export const TOKEN_BUDGET_TRIPPED_MESSAGE =
  "今日 Token 消耗已达到预算上限，系统已进入熔断状态，停止调用大模型，请等待管理员手动启动。";

export type TokenBudgetState = {
  dailyLimit: number | null;
  tripped: boolean;
  trippedAt: number | null;
  trippedDay: string | null;
  trippedReason: string | null;
  trippedUsedTokens: number | null;
  trippedLimitTokens: number | null;
  resumeDay: string | null;
  resumeOffset: number;
  resumedAt: number | null;
  resumedBy: string | null;
  updatedAt: number;
};

export type TokenBudgetStatus = TokenBudgetState & {
  dayKey: string;
  dayStartAt: number;
  nextResetAt: number;
  todayTotal: number;
  todayMissingUsage: number;
  activeResumeOffset: number;
  effectiveUsed: number;
  remaining: number | null;
  percent: number | null;
};

export type TokenBudgetSummary = {
  tripped: boolean;
  trippedAt: number | null;
  dailyLimit?: number | null;
  effectiveUsed?: number;
  todayTotal?: number;
};

export type TokenBudgetResumeResult = TokenBudgetStatus & {
  baselineReset: boolean;
};

export const DEFAULT_TOKEN_BUDGET_STATE: TokenBudgetState = {
  dailyLimit: null,
  tripped: false,
  trippedAt: null,
  trippedDay: null,
  trippedReason: null,
  trippedUsedTokens: null,
  trippedLimitTokens: null,
  resumeDay: null,
  resumeOffset: 0,
  resumedAt: null,
  resumedBy: null,
  updatedAt: 0,
};

const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

function optionalSafeNonNegativeInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
  return value;
}

function optionalPositiveTimestamp(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return Math.trunc(value);
}

function optionalDayKey(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return DAY_KEY_RE.test(trimmed) ? trimmed : null;
}

function optionalText(value: unknown, maxLen = 500): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLen) : null;
}

export function validateDailyTokenLimit(
  raw: unknown,
): { ok: true; value: number | null } | { ok: false; error: string } {
  if (raw === null) return { ok: true, value: null };
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "") return { ok: true, value: null };
    if (!/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
      return {
        ok: false,
        error: `每日 Token 预算上限必须为不限制（null）或 ${TOKEN_BUDGET_MIN_DAILY}–${TOKEN_BUDGET_MAX_DAILY.toLocaleString("en-US")} 之间的正整数`,
      };
    }
    const parsed = Number(trimmed);
    if (
      !Number.isSafeInteger(parsed) ||
      parsed < TOKEN_BUDGET_MIN_DAILY ||
      parsed > TOKEN_BUDGET_MAX_DAILY
    ) {
      return {
        ok: false,
        error: `每日 Token 预算上限必须为不限制（null）或 ${TOKEN_BUDGET_MIN_DAILY}–${TOKEN_BUDGET_MAX_DAILY.toLocaleString("en-US")} 之间的正整数`,
      };
    }
    return { ok: true, value: parsed };
  }
  if (typeof raw !== "number") {
    return {
      ok: false,
      error: `每日 Token 预算上限必须为不限制（null）或 ${TOKEN_BUDGET_MIN_DAILY}–${TOKEN_BUDGET_MAX_DAILY.toLocaleString("en-US")} 之间的正整数`,
    };
  }
  if (
    !Number.isSafeInteger(raw) ||
    raw < TOKEN_BUDGET_MIN_DAILY ||
    raw > TOKEN_BUDGET_MAX_DAILY
  ) {
    return {
      ok: false,
      error: `每日 Token 预算上限必须为不限制（null）或 ${TOKEN_BUDGET_MIN_DAILY}–${TOKEN_BUDGET_MAX_DAILY.toLocaleString("en-US")} 之间的正整数`,
    };
  }
  return { ok: true, value: raw };
}

export function normalizeTokenBudgetState(raw: unknown): TokenBudgetState {
  const src =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};

  let dailyLimit: number | null = DEFAULT_TOKEN_BUDGET_STATE.dailyLimit;
  if (src.dailyLimit !== undefined && src.dailyLimit !== null && src.dailyLimit !== "") {
    const validated = validateDailyTokenLimit(src.dailyLimit);
    if (validated.ok) dailyLimit = validated.value;
  }

  const tripped = typeof src.tripped === "boolean" ? src.tripped : false;
  const trippedAt = tripped ? optionalPositiveTimestamp(src.trippedAt) : null;
  const trippedDay = tripped ? optionalDayKey(src.trippedDay) : null;
  const trippedReason = tripped ? optionalText(src.trippedReason, 500) : null;
  const trippedUsedTokens = tripped ? optionalSafeNonNegativeInt(src.trippedUsedTokens) : null;
  const trippedLimitTokens = tripped ? optionalSafeNonNegativeInt(src.trippedLimitTokens) : null;

  const resumeDay = optionalDayKey(src.resumeDay);
  const rawOffset = optionalSafeNonNegativeInt(src.resumeOffset);
  const resumeOffset = resumeDay && rawOffset !== null ? rawOffset : 0;
  const resumedAt = optionalPositiveTimestamp(src.resumedAt);
  const resumedBy = optionalText(src.resumedBy, 128);
  const updatedAt = optionalPositiveTimestamp(src.updatedAt) ?? 0;

  return {
    dailyLimit,
    tripped,
    trippedAt,
    trippedDay,
    trippedReason,
    trippedUsedTokens,
    trippedLimitTokens,
    resumeDay,
    resumeOffset,
    resumedAt,
    resumedBy,
    updatedAt,
  };
}

export function beijingDayWindow(now = Date.now()): {
  dayKey: string;
  dayStartAt: number;
  nextResetAt: number;
} {
  const ts = typeof now === "number" && Number.isFinite(now) ? now : Date.now();
  const p = beijingParts(ts);
  const dayKey = `${p.year}-${String(p.month + 1).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
  const dayStartAt = beijingTimestamp(p.year, p.month, p.day, 0, 0);
  const nextResetAt = beijingTimestamp(p.year, p.month, p.day + 1, 0, 0);
  return { dayKey, dayStartAt, nextResetAt };
}

export function computeTokenBudgetStatus(
  state: TokenBudgetState,
  todayTotal: number,
  todayMissingUsage: number,
  now = Date.now(),
): TokenBudgetStatus {
  const { dayKey, dayStartAt, nextResetAt } = beijingDayWindow(now);
  const safeTodayTotal = Math.max(0, Math.trunc(Number(todayTotal) || 0));
  const safeMissingUsage = Math.max(0, Math.trunc(Number(todayMissingUsage) || 0));
  const activeResumeOffset =
    state.resumeDay === dayKey
      ? Math.max(0, Math.trunc(Number(state.resumeOffset) || 0))
      : 0;
  const effectiveUsed = Math.max(0, safeTodayTotal - activeResumeOffset);
  const remaining =
    state.dailyLimit === null ? null : Math.max(0, state.dailyLimit - effectiveUsed);
  const percent =
    state.dailyLimit === null
      ? null
      : Math.min(100, Math.max(0, (effectiveUsed / state.dailyLimit) * 100));

  return {
    ...state,
    dayKey,
    dayStartAt,
    nextResetAt,
    todayTotal: safeTodayTotal,
    todayMissingUsage: safeMissingUsage,
    activeResumeOffset,
    effectiveUsed,
    remaining,
    percent,
  };
}

export function summarizeTokenBudget(
  status: TokenBudgetStatus,
  includeAdminDetails = false,
): TokenBudgetSummary {
  if (!includeAdminDetails) {
    return {
      tripped: status.tripped,
      trippedAt: status.trippedAt,
    };
  }
  return {
    tripped: status.tripped,
    trippedAt: status.trippedAt,
    dailyLimit: status.dailyLimit,
    effectiveUsed: status.effectiveUsed,
    todayTotal: status.todayTotal,
  };
}

function trimDecimalZeros(value: number, maxDecimals: number): string {
  return value.toFixed(maxDecimals).replace(/\.?0+$/, "");
}

export function formatTokenCountChinese(n: number): string {
  if (typeof n !== "number" || !Number.isFinite(n)) return "0";
  const sign = n < 0 ? "-" : "";
  const abs = Math.abs(n);
  if (abs >= 1e8) {
    const scaled = abs / 1e8;
    return `${sign}${trimDecimalZeros(scaled, scaled >= 100 ? 1 : 2)} 亿`;
  }
  if (abs >= 1e4) {
    const scaled = abs / 1e4;
    return `${sign}${trimDecimalZeros(scaled, scaled >= 100 ? 1 : 2)} 万`;
  }
  return `${sign}${Math.trunc(abs).toLocaleString("en-US")}`;
}
