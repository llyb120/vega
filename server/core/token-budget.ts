import {
  DEFAULT_TOKEN_BUDGET_STATE,
  TOKEN_BUDGET_ERROR_CODE,
  TOKEN_BUDGET_SETTING_KEY,
  beijingDayWindow,
  computeTokenBudgetStatus,
  formatTokenBudgetTrippedMessage,
  formatUsdAmount,
  nanosToUsd,
  normalizeTokenBudgetState,
  usdToNanos,
  validateDailyTokenLimit,
  validateTokenBudgetPatch,
  type TokenBudgetPatch,
  type TokenBudgetResumeResult,
  type TokenBudgetState,
  type TokenBudgetStatus,
  type TokenBudgetTrippedMetric,
} from "../../shared/token-budget";
import { check } from "./auth";
import { Mutex } from "./db";
import type { DailyTokenUsageTotals, Store } from "./store";

export class TokenBudgetTrippedError extends Error {
  readonly status = 503 as const;
  readonly statusCode = 503 as const;
  readonly code = TOKEN_BUDGET_ERROR_CODE;
  readonly snapshot: TokenBudgetStatus;
  readonly data: {
    error: string;
    code: typeof TOKEN_BUDGET_ERROR_CODE;
    snapshot: {
      tripped: true;
      trippedAt: number | null;
      trippedDay: string | null;
    };
  };

  constructor(snapshot: TokenBudgetStatus, message?: string) {
    const text = message || formatTokenBudgetTrippedMessage(snapshot.trippedMetric);
    super(text);
    this.name = "TokenBudgetTrippedError";
    this.snapshot = snapshot;
    this.data = {
      error: text,
      code: TOKEN_BUDGET_ERROR_CODE,
      snapshot: {
        tripped: true,
        trippedAt: snapshot.trippedAt,
        trippedDay: snapshot.trippedDay,
      },
    };
  }
}

export function isTokenBudgetTrippedError(error: unknown): error is TokenBudgetTrippedError {
  return (
    error instanceof TokenBudgetTrippedError ||
    Boolean(error && typeof error === "object" && (error as any).code === TOKEN_BUDGET_ERROR_CODE)
  );
}

export function parseTokenBudgetPatch(input: Record<string, unknown>): TokenBudgetPatch {
  const validated = validateTokenBudgetPatch(input);
  check(validated.ok, 400, validated.ok ? "" : validated.error);
  return validated.value;
}

type BudgetBreach = {
  trippedMetric: TokenBudgetTrippedMetric;
  tokenBreached: boolean;
  costBreached: boolean;
  effectiveUsed: number;
  activeResumeOffset: number;
  effectiveCostNanos: number;
  limitCostNanos: number | null;
  activeResumeCostOffsetNanos: number;
};

function evaluateBudgetBreach(
  state: TokenBudgetState,
  totals: Pick<DailyTokenUsageTotals, "total" | "totalCostNanos">,
  dayKey: string,
): BudgetBreach | null {
  const safeTotal = Math.max(0, Math.trunc(Number(totals.total) || 0));
  const activeResumeOffset =
    state.resumeDay === dayKey ? Math.max(0, Math.trunc(Number(state.resumeOffset) || 0)) : 0;
  const effectiveUsed = Math.max(0, safeTotal - activeResumeOffset);
  const tokenBreached = state.dailyLimit !== null && effectiveUsed >= state.dailyLimit;

  const safeCostNanos = Math.max(0, Math.trunc(Number(totals.totalCostNanos) || 0));
  const activeResumeCostOffsetNanos =
    state.resumeDay === dayKey ? Math.max(0, Math.trunc(Number(state.resumeCostOffsetNanos) || 0)) : 0;
  const effectiveCostNanos = Math.max(0, safeCostNanos - activeResumeCostOffsetNanos);
  const limitCostNanos = state.dailyCostLimitUsd === null ? null : usdToNanos(state.dailyCostLimitUsd);
  const costBreached = limitCostNanos !== null && limitCostNanos > 0 && effectiveCostNanos >= limitCostNanos;

  if (!tokenBreached && !costBreached) return null;
  const trippedMetric: TokenBudgetTrippedMetric = tokenBreached ? "tokens" : "cost";
  return {
    trippedMetric,
    tokenBreached,
    costBreached,
    effectiveUsed,
    activeResumeOffset,
    effectiveCostNanos,
    limitCostNanos,
    activeResumeCostOffsetNanos,
  };
}

function formatTrippedReason(state: TokenBudgetState, breach: BudgetBreach): string {
  if (breach.tokenBreached && breach.costBreached && state.dailyLimit !== null && state.dailyCostLimitUsd !== null) {
    const usedTok = breach.effectiveUsed.toLocaleString("en-US");
    const limitTok = state.dailyLimit.toLocaleString("en-US");
    const usedUsd = formatUsdAmount(nanosToUsd(breach.effectiveCostNanos));
    const limitUsd = formatUsdAmount(state.dailyCostLimitUsd);
    return breach.activeResumeOffset > 0 || breach.activeResumeCostOffsetNanos > 0
      ? `本轮计入 Token（${usedTok} / ${limitTok}）与费用（${usedUsd} / ${limitUsd}）均达到每日预算上限，已自动触发熔断`
      : `今日 Token 消耗（${usedTok} / ${limitTok}）与费用消费（${usedUsd} / ${limitUsd}）均达到每日预算上限，已自动触发熔断`;
  }
  if (breach.costBreached && state.dailyCostLimitUsd !== null) {
    const usedUsd = formatUsdAmount(nanosToUsd(breach.effectiveCostNanos));
    const limitUsd = formatUsdAmount(state.dailyCostLimitUsd);
    return breach.activeResumeCostOffsetNanos > 0
      ? `本轮计入费用（${usedUsd}）达到每日金额预算上限（${limitUsd}），已自动触发熔断`
      : `今日费用消费（${usedUsd}）达到每日金额预算上限（${limitUsd}），已自动触发熔断`;
  }
  const usedStr = breach.effectiveUsed.toLocaleString("en-US");
  const limitStr = (state.dailyLimit ?? 0).toLocaleString("en-US");
  return breach.activeResumeOffset > 0
    ? `本轮计入 Token（${usedStr}）达到每日预算上限（${limitStr}），已自动触发熔断`
    : `今日 Token 消耗（${usedStr}）达到每日预算上限（${limitStr}），已自动触发熔断`;
}

function applyTrip(state: TokenBudgetState, breach: BudgetBreach, now: number, dayKey: string): TokenBudgetState {
  return {
    ...state,
    tripped: true,
    trippedAt: now,
    trippedDay: dayKey,
    trippedMetric: breach.trippedMetric,
    trippedUsedTokens: breach.tokenBreached ? breach.effectiveUsed : null,
    trippedLimitTokens: breach.tokenBreached ? state.dailyLimit : null,
    trippedUsedCostUsd: breach.costBreached ? nanosToUsd(breach.effectiveCostNanos) : null,
    trippedLimitCostUsd: breach.costBreached ? state.dailyCostLimitUsd : null,
    trippedReason: formatTrippedReason(state, breach),
    updatedAt: now,
  };
}

function statusFromTotals(
  state: TokenBudgetState,
  totals: DailyTokenUsageTotals,
  now: number,
): TokenBudgetStatus {
  return computeTokenBudgetStatus(state, totals.total, totals.missingUsage, now, {
    reportedNanos: totals.reportedNanos,
    estimatedNanos: totals.estimatedNanos,
    totalCostNanos: totals.totalCostNanos,
    unknownCost: totals.unknownCost,
  });
}

const ZERO_DAY_TOTALS: DailyTokenUsageTotals = {
  total: 0,
  missingUsage: 0,
  reportedNanos: 0,
  estimatedNanos: 0,
  totalCostNanos: 0,
  unknownCost: 0,
};

export type TokenBudgetGuardOptions = {
  now?: () => number;
  flushUsage?: () => Promise<void>;
  onChange?: (status: TokenBudgetStatus) => void;
  onResumed?: (result: TokenBudgetResumeResult) => void;
};

type CachedDayTotals = DailyTokenUsageTotals & {
  dayKey: string;
  dayStartAt: number;
  nextResetAt: number;
};

export class TokenBudgetGuard {
  /** Clock function (mutable for deterministic day-rollover tests). */
  now: () => number;
  private readonly mutex = new Mutex();
  private stateCache?: TokenBudgetState;
  private cachedDay?: CachedDayTotals;
  private dayHydrationEpoch = 0;
  private readonly flushUsage?: () => Promise<void>;
  private readonly onChange?: (status: TokenBudgetStatus) => void;
  private readonly onResumed?: (result: TokenBudgetResumeResult) => void;
  private readonly prevStoreUsageHook?: Store["onTokenUsageRecorded"];
  private readonly storeUsageHook: NonNullable<Store["onTokenUsageRecorded"]>;

  constructor(
    private readonly store: Store,
    opts: TokenBudgetGuardOptions = {},
  ) {
    this.now = opts.now ?? (() => Date.now());
    this.flushUsage = opts.flushUsage;
    this.onChange = opts.onChange;
    this.onResumed = opts.onResumed;
    this.prevStoreUsageHook = store.onTokenUsageRecorded;
    this.storeUsageHook = (at, total, missingUsage) => {
      this.dayHydrationEpoch++;
      this.cachedDay = undefined;
      this.prevStoreUsageHook?.(at, total, missingUsage);
    };
    store.onTokenUsageRecorded = this.storeUsageHook;
  }

  detach() {
    if (this.store.onTokenUsageRecorded === this.storeUsageHook) {
      this.store.onTokenUsageRecorded = this.prevStoreUsageHook;
    }
  }

  invalidate() {
    this.stateCache = undefined;
    this.cachedDay = undefined;
    this.dayHydrationEpoch++;
  }

  /** Fast synchronous check used by background schedulers (populated via `hydrate()`). */
  isTrippedSync(): boolean {
    return Boolean(this.stateCache?.tripped);
  }

  private hasAnyLimit(state: TokenBudgetState): boolean {
    return state.dailyLimit !== null || state.dailyCostLimitUsd !== null;
  }

  async hydrate(): Promise<TokenBudgetState> {
    return await this.mutex.run(async () => {
      const state = await this.loadStateFresh();
      this.stateCache = state;
      return state;
    });
  }

  private async loadStateFresh(): Promise<TokenBudgetState> {
    const raw = await this.store.get<unknown>(TOKEN_BUDGET_SETTING_KEY, DEFAULT_TOKEN_BUDGET_STATE);
    return normalizeTokenBudgetState(raw);
  }

  private async ensureState(): Promise<TokenBudgetState> {
    if (this.stateCache) return this.stateCache;
    const state = await this.loadStateFresh();
    this.stateCache = state;
    return state;
  }

  private async queryDayTotals(now: number): Promise<CachedDayTotals> {
    const win = beijingDayWindow(now);
    const epoch = this.dayHydrationEpoch;
    const totals = await this.store.dailyTokenUsageTotals(win.dayStartAt, win.nextResetAt);
    const entry: CachedDayTotals = {
      ...win,
      ...totals,
    };
    if (this.dayHydrationEpoch === epoch) {
      this.cachedDay = entry;
    }
    return entry;
  }

  private async ensureDayTotals(now: number): Promise<CachedDayTotals> {
    const win = beijingDayWindow(now);
    if (this.cachedDay && this.cachedDay.dayKey === win.dayKey) {
      return this.cachedDay;
    }
    return await this.queryDayTotals(now);
  }

  async getStatus(): Promise<TokenBudgetStatus> {
    return await this.mutex.run(async () => {
      const now = this.now();
      const state = await this.loadStateFresh();
      this.stateCache = state;
      const day = await this.queryDayTotals(now);
      return statusFromTotals(state, day, now);
    });
  }

  async saveLimit(rawPatch: TokenBudgetPatch | number | string | null, beforeWrite?: () => Promise<void>): Promise<TokenBudgetStatus> {
    let patch: TokenBudgetPatch;
    if (rawPatch !== null && typeof rawPatch === "object" && !Array.isArray(rawPatch)) {
      patch = parseTokenBudgetPatch(rawPatch as Record<string, unknown>);
    } else {
      const validated = validateDailyTokenLimit(rawPatch);
      check(validated.ok, 400, validated.ok ? "" : validated.error);
      patch = { dailyLimit: validated.value };
    }
    await this.flushUsage?.().catch(() => {});

    const status = await this.mutex.run(async () => {
      const epoch = this.dayHydrationEpoch;
      const result = await this.store.transaction(async () => {
        const now = this.now();
        const current = await this.loadStateFresh();
        const win = beijingDayWindow(now);
        const totals = await this.store.dailyTokenUsageTotals(win.dayStartAt, win.nextResetAt);

        await beforeWrite?.();
        let next: TokenBudgetState = {
          ...current,
          ...(patch.dailyLimit !== undefined ? { dailyLimit: patch.dailyLimit } : {}),
          ...(patch.dailyCostLimitUsd !== undefined ? { dailyCostLimitUsd: patch.dailyCostLimitUsd } : {}),
          updatedAt: now,
        };

        // Saving a new limit NEVER auto-clears an active circuit breaker.
        // If not tripped and either dimension is already >= its limit, trip immediately.
        if (!next.tripped) {
          const breach = evaluateBudgetBreach(next, totals, win.dayKey);
          if (breach) {
            next = applyTrip(next, breach, now, win.dayKey);
          }
        }

        await this.store.put(TOKEN_BUDGET_SETTING_KEY, next);
        return {
          state: next,
          day: { ...win, ...totals },
          status: statusFromTotals(next, totals, now),
        };
      });

      this.stateCache = result.state;
      this.cachedDay = this.dayHydrationEpoch === epoch ? result.day : undefined;
      return result.status;
    });

    this.onChange?.(status);
    return status;
  }

  async resume(actor = "admin"): Promise<TokenBudgetResumeResult> {
    await this.flushUsage?.().catch(() => {});

    const outcome = await this.mutex.run(async () => {
      const epoch = this.dayHydrationEpoch;
      const result = await this.store.transaction(async () => {
        const now = this.now();
        const current = await this.loadStateFresh();
        const win = beijingDayWindow(now);
        const totals = await this.store.dailyTokenUsageTotals(win.dayStartAt, win.nextResetAt);

        if (!current.tripped) {
          return {
            changed: false,
            state: current,
            day: { ...win, ...totals },
            resumeResult: {
              ...statusFromTotals(current, totals, now),
              baselineReset: false,
              tokenBaselineReset: false,
              costBaselineReset: false,
            } satisfies TokenBudgetResumeResult,
          };
        }

        const limitCostNanos = current.dailyCostLimitUsd === null ? null : usdToNanos(current.dailyCostLimitUsd);
        const tokenBaselineReset = current.dailyLimit !== null && totals.total >= current.dailyLimit;
        const costBaselineReset =
          limitCostNanos !== null && limitCostNanos > 0 && totals.totalCostNanos >= limitCostNanos;
        const baselineReset = tokenBaselineReset || costBaselineReset;

        const next: TokenBudgetState = {
          ...current,
          tripped: false,
          trippedAt: null,
          trippedDay: null,
          trippedMetric: null,
          trippedReason: null,
          trippedUsedTokens: null,
          trippedLimitTokens: null,
          trippedUsedCostUsd: null,
          trippedLimitCostUsd: null,
          resumeDay: baselineReset ? win.dayKey : null,
          resumeOffset: tokenBaselineReset ? totals.total : 0,
          resumeCostOffsetNanos: costBaselineReset ? totals.totalCostNanos : 0,
          resumedAt: now,
          resumedBy: String(actor || "admin").trim().slice(0, 128) || "admin",
          updatedAt: now,
        };

        await this.store.put(TOKEN_BUDGET_SETTING_KEY, next);
        return {
          changed: true,
          state: next,
          day: { ...win, ...totals },
          resumeResult: {
            ...statusFromTotals(next, totals, now),
            baselineReset,
            tokenBaselineReset,
            costBaselineReset,
          } satisfies TokenBudgetResumeResult,
        };
      });

      this.stateCache = result.state;
      this.cachedDay = this.dayHydrationEpoch === epoch ? result.day : undefined;
      return result;
    });

    if (outcome.changed) {
      this.onChange?.(outcome.resumeResult);
      this.onResumed?.(outcome.resumeResult);
    }
    return outcome.resumeResult;
  }

  private async tripInTransactionIfNeeded(): Promise<{ trippedNow: boolean; status: TokenBudgetStatus }> {
    const epoch = this.dayHydrationEpoch;
    const result = await this.store.transaction(async () => {
      const now = this.now();
      const current = await this.loadStateFresh();
      const win = beijingDayWindow(now);
      const totals = await this.store.dailyTokenUsageTotals(win.dayStartAt, win.nextResetAt);
      const preview = statusFromTotals(current, totals, now);

      if (current.tripped) {
        return {
          trippedNow: false,
          state: current,
          day: { ...win, ...totals },
          status: preview,
        };
      }
      const breach = evaluateBudgetBreach(current, totals, win.dayKey);
      if (!breach) {
        return {
          trippedNow: false,
          state: current,
          day: { ...win, ...totals },
          status: preview,
        };
      }

      const next = applyTrip(current, breach, now, win.dayKey);
      await this.store.put(TOKEN_BUDGET_SETTING_KEY, next);
      return {
        trippedNow: true,
        state: next,
        day: { ...win, ...totals },
        status: statusFromTotals(next, totals, now),
      };
    });

    this.stateCache = result.state;
    this.cachedDay = this.dayHydrationEpoch === epoch ? result.day : undefined;
    return { trippedNow: result.trippedNow, status: result.status };
  }

  async assertCanInvoke(): Promise<void> {
    if (this.stateCache && !this.stateCache.tripped && !this.hasAnyLimit(this.stateCache)) {
      return;
    }

    if (this.stateCache?.tripped) {
      const now = this.now();
      const day = this.cachedDay && this.cachedDay.dayKey === beijingDayWindow(now).dayKey
        ? this.cachedDay
        : ZERO_DAY_TOTALS;
      const status = statusFromTotals(this.stateCache, day, now);
      throw new TokenBudgetTrippedError(status);
    }

    const initialState = await this.mutex.run(() => this.ensureState());
    if (!initialState.tripped && !this.hasAnyLimit(initialState)) {
      return;
    }

    if (!initialState.tripped && this.hasAnyLimit(initialState)) {
      // Drain in-flight background usage accounting from the preceding turn before allowing the next LLM call.
      await this.flushUsage?.().catch(() => {});
    }

    let notifyStatus: TokenBudgetStatus | undefined;
    let trippedError: TokenBudgetTrippedError | undefined;

    await this.mutex.run(async () => {
      const now = this.now();
      const state = await this.ensureState();
      const day = await this.ensureDayTotals(now);
      const status = statusFromTotals(state, day, now);

      if (state.tripped) {
        trippedError = new TokenBudgetTrippedError(status);
        return;
      }
      if (evaluateBudgetBreach(state, day, day.dayKey)) {
        const res = await this.tripInTransactionIfNeeded();
        if (res.trippedNow) notifyStatus = res.status;
        if (res.status.tripped) {
          trippedError = new TokenBudgetTrippedError(res.status);
        }
      }
    });

    if (notifyStatus) this.onChange?.(notifyStatus);
    if (trippedError) throw trippedError;
  }

  async observeUsage(): Promise<TokenBudgetStatus | undefined> {
    if (this.stateCache && (this.stateCache.tripped || !this.hasAnyLimit(this.stateCache))) {
      return undefined;
    }

    let notifyStatus: TokenBudgetStatus | undefined;
    const status = await this.mutex.run(async () => {
      const state = await this.ensureState();
      if (state.tripped || !this.hasAnyLimit(state)) return undefined;
      const now = this.now();
      const day = await this.ensureDayTotals(now);
      const currentStatus = statusFromTotals(state, day, now);
      if (!evaluateBudgetBreach(state, day, day.dayKey)) return currentStatus;

      const res = await this.tripInTransactionIfNeeded();
      if (res.trippedNow) notifyStatus = res.status;
      return res.status;
    });

    if (notifyStatus) this.onChange?.(notifyStatus);
    return status;
  }
}
