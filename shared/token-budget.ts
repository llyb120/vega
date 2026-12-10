import { beijingParts, beijingTimestamp } from "./time";

export const TOKEN_BUDGET_SETTING_KEY = "token-budget";
export const TOKEN_BUDGET_MIN_DAILY = 1;
export const TOKEN_BUDGET_MAX_DAILY = 1_000_000_000_000;
export const MIN_DAILY_COST_LIMIT_USD = 0.000001;
export const MAX_DAILY_COST_LIMIT_USD = 1_000_000;
export const TOKEN_BUDGET_ERROR_CODE = "TOKEN_BUDGET_TRIPPED";
export const TOKEN_BUDGET_TRIPPED_MESSAGE =
  "今日预算已达到上限，系统已进入熔断状态，停止调用大模型，请等待管理员手动启动。";
export const TOKEN_BUDGET_TOKENS_TRIPPED_MESSAGE =
  "今日 Token 消耗已达到预算上限，系统已进入熔断状态，停止调用大模型，请等待管理员手动启动。";
export const TOKEN_BUDGET_COST_TRIPPED_MESSAGE =
  "今日费用消费已达到预算上限，系统已进入熔断状态，停止调用大模型，请等待管理员手动启动。";

export type TokenBudgetTrippedMetric = "tokens" | "cost";

export function formatTokenBudgetTrippedMessage(metric?: TokenBudgetTrippedMetric | null): string {
  if (metric === "tokens") return TOKEN_BUDGET_TOKENS_TRIPPED_MESSAGE;
  if (metric === "cost") return TOKEN_BUDGET_COST_TRIPPED_MESSAGE;
  return TOKEN_BUDGET_TRIPPED_MESSAGE;
}

export type TokenBudgetPatch = {
  dailyLimit?: number | null;
  dailyCostLimitUsd?: number | null;
};

export type DailyCostTotals = {
  reportedNanos?: number;
  estimatedNanos?: number;
  totalCostNanos?: number;
  unknownCost?: number;
};

export type TokenBudgetState = {
  dailyLimit: number | null;
  dailyCostLimitUsd: number | null;
  tripped: boolean;
  trippedAt: number | null;
  trippedDay: string | null;
  trippedMetric: TokenBudgetTrippedMetric | null;
  trippedReason: string | null;
  trippedUsedTokens: number | null;
  trippedLimitTokens: number | null;
  trippedUsedCostUsd: number | null;
  trippedLimitCostUsd: number | null;
  resumeDay: string | null;
  resumeOffset: number;
  resumeCostOffsetNanos: number;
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
  todayCostUsd: number;
  todayReportedCostUsd: number;
  todayEstimatedCostUsd: number;
  todayUnknownCost: number;
  activeResumeCostOffsetUsd: number;
  effectiveCostUsd: number;
  remainingCostUsd: number | null;
  costPercent: number | null;
};

export type TokenBudgetSummary = {
  tripped: boolean;
  trippedAt: number | null;
  dailyLimit?: number | null;
  effectiveUsed?: number;
  todayTotal?: number;
  dailyCostLimitUsd?: number | null;
  effectiveCostUsd?: number;
  todayCostUsd?: number;
  trippedMetric?: TokenBudgetTrippedMetric | null;
};

export type TokenBudgetResumeResult = TokenBudgetStatus & {
  baselineReset: boolean;
  tokenBaselineReset: boolean;
  costBaselineReset: boolean;
};

export const DEFAULT_TOKEN_BUDGET_STATE: TokenBudgetState = {
  dailyLimit: null,
  dailyCostLimitUsd: null,
  tripped: false,
  trippedAt: null,
  trippedDay: null,
  trippedMetric: null,
  trippedReason: null,
  trippedUsedTokens: null,
  trippedLimitTokens: null,
  trippedUsedCostUsd: null,
  trippedLimitCostUsd: null,
  resumeDay: null,
  resumeOffset: 0,
  resumeCostOffsetNanos: 0,
  resumedAt: null,
  resumedBy: null,
  updatedAt: 0,
};

const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
const DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;

function optionalSafeNonNegativeInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
  return value;
}

function optionalNonNegativeUsd(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return value;
}

function optionalPositiveUsd(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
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

export function usdToNanos(usd: number): number {
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0) return 0;
  const nanos = Math.round(usd * 1e9);
  if (!Number.isSafeInteger(nanos)) return Number.MAX_SAFE_INTEGER;
  return Math.max(0, nanos);
}

export function nanosToUsd(nanos: number): number {
  if (typeof nanos !== "number" || !Number.isFinite(nanos) || nanos <= 0) return 0;
  return Math.round(nanos) / 1e9;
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

const DAILY_COST_LIMIT_ERROR = `每日金额预算上限必须为不限制（null）或大于 0 且不超过 $${MAX_DAILY_COST_LIMIT_USD.toLocaleString("en-US")} 的正数（最小 $${MIN_DAILY_COST_LIMIT_USD.toFixed(6)}）`;

export function validateDailyCostLimitUsd(
  raw: unknown,
): { ok: true; value: number | null } | { ok: false; error: string } {
  if (raw === null) return { ok: true, value: null };
  let parsed: number;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "") return { ok: true, value: null };
    if (!DECIMAL_RE.test(trimmed)) {
      return { ok: false, error: DAILY_COST_LIMIT_ERROR };
    }
    parsed = Number(trimmed);
  } else if (typeof raw === "number") {
    parsed = raw;
  } else {
    return { ok: false, error: DAILY_COST_LIMIT_ERROR };
  }
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > MAX_DAILY_COST_LIMIT_USD) {
    return { ok: false, error: DAILY_COST_LIMIT_ERROR };
  }
  // Round cleanly to 6 decimal places (microdollars = 1,000 nanodollars) so nanos <= 1e15 < MAX_SAFE_INTEGER with zero drift.
  const rounded = Math.round(parsed * 1e6) / 1e6;
  if (!Number.isFinite(rounded) || rounded <= 0 || rounded > MAX_DAILY_COST_LIMIT_USD) {
    return { ok: false, error: DAILY_COST_LIMIT_ERROR };
  }
  const nanos = usdToNanos(rounded);
  if (!Number.isSafeInteger(nanos) || nanos <= 0 || nanos > MAX_DAILY_COST_LIMIT_USD * 1e9) {
    return { ok: false, error: DAILY_COST_LIMIT_ERROR };
  }
  return { ok: true, value: rounded };
}

export function validateTokenBudgetPatch(
  input: unknown,
): { ok: true; value: TokenBudgetPatch } | { ok: false; error: string } {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, error: "Invalid token budget payload" };
  }
  const record = input as Record<string, unknown>;
  const keys = Object.keys(record);
  for (const key of keys) {
    if (key !== "dailyLimit" && key !== "dailyCostLimitUsd") {
      return { ok: false, error: `Unsupported token budget field: ${key}` };
    }
  }
  const hasToken = Object.hasOwn(record, "dailyLimit");
  const hasCost = Object.hasOwn(record, "dailyCostLimitUsd");
  if (!hasToken && !hasCost) {
    return { ok: false, error: "At least one of dailyLimit or dailyCostLimitUsd is required" };
  }
  const patch: TokenBudgetPatch = {};
  if (hasToken) {
    const validated = validateDailyTokenLimit(record.dailyLimit);
    if (!validated.ok) return validated;
    patch.dailyLimit = validated.value;
  }
  if (hasCost) {
    const validated = validateDailyCostLimitUsd(record.dailyCostLimitUsd);
    if (!validated.ok) return validated;
    patch.dailyCostLimitUsd = validated.value;
  }
  return { ok: true, value: patch };
}

export function parseTokenBudgetPatch(input: unknown): TokenBudgetPatch {
  const res = validateTokenBudgetPatch(input);
  if (!res.ok) {
    throw Object.assign(new Error(res.error), { statusCode: 400, statusMessage: res.error });
  }
  return res.value;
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

  let dailyCostLimitUsd: number | null = DEFAULT_TOKEN_BUDGET_STATE.dailyCostLimitUsd;
  if (src.dailyCostLimitUsd !== undefined && src.dailyCostLimitUsd !== null && src.dailyCostLimitUsd !== "") {
    const validated = validateDailyCostLimitUsd(src.dailyCostLimitUsd);
    if (validated.ok) dailyCostLimitUsd = validated.value;
  }

  const tripped = typeof src.tripped === "boolean" ? src.tripped : false;
  const trippedAt = tripped ? optionalPositiveTimestamp(src.trippedAt) : null;
  const trippedDay = tripped ? optionalDayKey(src.trippedDay) : null;
  const trippedReason = tripped ? optionalText(src.trippedReason, 500) : null;
  const trippedUsedTokens = tripped ? optionalSafeNonNegativeInt(src.trippedUsedTokens) : null;
  const trippedLimitTokens = tripped ? optionalSafeNonNegativeInt(src.trippedLimitTokens) : null;
  const trippedUsedCostUsd = tripped ? optionalNonNegativeUsd(src.trippedUsedCostUsd) : null;
  const trippedLimitCostUsd = tripped ? optionalPositiveUsd(src.trippedLimitCostUsd) : null;

  let trippedMetric: TokenBudgetTrippedMetric | null = null;
  if (tripped) {
    if (src.trippedMetric === "tokens" || src.trippedMetric === "cost") {
      trippedMetric = src.trippedMetric;
    } else if (trippedLimitTokens !== null) {
      trippedMetric = "tokens";
    } else if (trippedLimitCostUsd !== null) {
      trippedMetric = "cost";
    }
  }

  const resumeDay = optionalDayKey(src.resumeDay);
  const rawOffset = optionalSafeNonNegativeInt(src.resumeOffset);
  const resumeOffset = resumeDay && rawOffset !== null ? rawOffset : 0;
  const rawCostOffset = optionalSafeNonNegativeInt(src.resumeCostOffsetNanos);
  const resumeCostOffsetNanos = resumeDay && rawCostOffset !== null ? rawCostOffset : 0;
  const resumedAt = optionalPositiveTimestamp(src.resumedAt);
  const resumedBy = optionalText(src.resumedBy, 128);
  const updatedAt = optionalPositiveTimestamp(src.updatedAt) ?? 0;

  return {
    dailyLimit,
    dailyCostLimitUsd,
    tripped,
    trippedAt,
    trippedDay,
    trippedMetric,
    trippedReason,
    trippedUsedTokens,
    trippedLimitTokens,
    trippedUsedCostUsd,
    trippedLimitCostUsd,
    resumeDay,
    resumeOffset,
    resumeCostOffsetNanos,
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
  costTotals?: DailyCostTotals,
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

  const safeReportedNanos = Math.max(0, Math.trunc(Number(costTotals?.reportedNanos) || 0));
  const safeEstimatedNanos = Math.max(0, Math.trunc(Number(costTotals?.estimatedNanos) || 0));
  const safeTotalCostNanos =
    costTotals?.totalCostNanos !== undefined
      ? Math.max(0, Math.trunc(Number(costTotals.totalCostNanos) || 0))
      : safeReportedNanos + safeEstimatedNanos;
  const safeUnknownCost = Math.max(0, Math.trunc(Number(costTotals?.unknownCost) || 0));

  const activeResumeCostOffsetNanos =
    state.resumeDay === dayKey
      ? Math.max(0, Math.trunc(Number(state.resumeCostOffsetNanos) || 0))
      : 0;
  const effectiveCostNanos = Math.max(0, safeTotalCostNanos - activeResumeCostOffsetNanos);
  const limitCostNanos = state.dailyCostLimitUsd === null ? null : usdToNanos(state.dailyCostLimitUsd);
  const remainingCostNanos =
    limitCostNanos === null ? null : Math.max(0, limitCostNanos - effectiveCostNanos);
  const costPercent =
    limitCostNanos === null || limitCostNanos <= 0
      ? null
      : Math.min(100, Math.max(0, (effectiveCostNanos / limitCostNanos) * 100));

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
    todayCostUsd: nanosToUsd(safeTotalCostNanos),
    todayReportedCostUsd: nanosToUsd(safeReportedNanos),
    todayEstimatedCostUsd: nanosToUsd(safeEstimatedNanos),
    todayUnknownCost: safeUnknownCost,
    activeResumeCostOffsetUsd: nanosToUsd(activeResumeCostOffsetNanos),
    effectiveCostUsd: nanosToUsd(effectiveCostNanos),
    remainingCostUsd: remainingCostNanos === null ? null : nanosToUsd(remainingCostNanos),
    costPercent,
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
    dailyCostLimitUsd: status.dailyCostLimitUsd,
    effectiveCostUsd: status.effectiveCostUsd,
    todayCostUsd: status.todayCostUsd,
    trippedMetric: status.trippedMetric,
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

const usdFmt4 = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 4,
});
const usdFmt6 = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 6,
});
const usdFmt9 = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 9,
});

export function formatUsdAmount(usd: number): string {
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd === 0) return "$0.00";
  const abs = Math.abs(usd);
  if (abs >= 0.01) return usdFmt4.format(usd);
  if (abs >= 0.000001) return usdFmt6.format(usd);
  return usdFmt9.format(usd);
}
