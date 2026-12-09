import {
  DEFAULT_TOKEN_BUDGET_STATE,
  TOKEN_BUDGET_ERROR_CODE,
  TOKEN_BUDGET_SETTING_KEY,
  TOKEN_BUDGET_TRIPPED_MESSAGE,
  beijingDayWindow,
  computeTokenBudgetStatus,
  normalizeTokenBudgetState,
  validateDailyTokenLimit,
  type TokenBudgetResumeResult,
  type TokenBudgetState,
  type TokenBudgetStatus,
} from "../../shared/token-budget";
import { check } from "./auth";
import { Mutex } from "./db";
import type { Store } from "./store";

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
    const text = message || TOKEN_BUDGET_TRIPPED_MESSAGE;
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

export function parseTokenBudgetPatch(input: Record<string, unknown>): { dailyLimit: number | null } {
  check(input && typeof input === "object" && !Array.isArray(input), 400, "Invalid token budget payload");
  const keys = Object.keys(input);
  for (const key of keys) {
    check(key === "dailyLimit", 400, `Unsupported token budget field: ${key}`);
  }
  check(Object.hasOwn(input, "dailyLimit"), 400, "dailyLimit is required");
  const validated = validateDailyTokenLimit(input.dailyLimit);
  check(validated.ok, 400, validated.ok ? "" : validated.error);
  return { dailyLimit: validated.value };
}

function formatTrippedReason(effectiveUsed: number, dailyLimit: number, activeResumeOffset: number): string {
  const usedStr = effectiveUsed.toLocaleString("en-US");
  const limitStr = dailyLimit.toLocaleString("en-US");
  return activeResumeOffset > 0
    ? `本轮计入 Token（${usedStr}）达到每日预算上限（${limitStr}），已自动触发熔断`
    : `今日 Token 消耗（${usedStr}）达到每日预算上限（${limitStr}），已自动触发熔断`;
}

export type TokenBudgetGuardOptions = {
  now?: () => number;
  flushUsage?: () => Promise<void>;
  onChange?: (status: TokenBudgetStatus) => void;
  onResumed?: (result: TokenBudgetResumeResult) => void;
};

type CachedDayTotals = {
  dayKey: string;
  dayStartAt: number;
  nextResetAt: number;
  total: number;
  missingUsage: number;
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
      total: totals.total,
      missingUsage: totals.missingUsage,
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
      return computeTokenBudgetStatus(state, day.total, day.missingUsage, now);
    });
  }

  async saveLimit(rawLimit: unknown): Promise<TokenBudgetStatus> {
    const validated = validateDailyTokenLimit(rawLimit);
    check(validated.ok, 400, validated.ok ? "" : validated.error);
    await this.flushUsage?.().catch(() => {});

    const status = await this.mutex.run(async () => {
      const epoch = this.dayHydrationEpoch;
      const result = await this.store.transaction(async () => {
        const now = this.now();
        const current = await this.loadStateFresh();
        const win = beijingDayWindow(now);
        const totals = await this.store.dailyTokenUsageTotals(win.dayStartAt, win.nextResetAt);

        const next: TokenBudgetState = {
          ...current,
          dailyLimit: validated.value,
          updatedAt: now,
        };

        // Saving a new limit NEVER auto-clears an active circuit breaker.
        // If not tripped and the new limit is already <= current effective usage, trip immediately.
        const preview = computeTokenBudgetStatus(next, totals.total, totals.missingUsage, now);
        if (!next.tripped && next.dailyLimit !== null && preview.effectiveUsed >= next.dailyLimit) {
          next.tripped = true;
          next.trippedAt = now;
          next.trippedDay = win.dayKey;
          next.trippedUsedTokens = preview.effectiveUsed;
          next.trippedLimitTokens = next.dailyLimit;
          next.trippedReason = formatTrippedReason(
            preview.effectiveUsed,
            next.dailyLimit,
            preview.activeResumeOffset,
          );
        }

        await this.store.put(TOKEN_BUDGET_SETTING_KEY, next);
        return {
          state: next,
          day: { ...win, total: totals.total, missingUsage: totals.missingUsage },
          status: computeTokenBudgetStatus(next, totals.total, totals.missingUsage, now),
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
            day: { ...win, total: totals.total, missingUsage: totals.missingUsage },
            resumeResult: {
              ...computeTokenBudgetStatus(current, totals.total, totals.missingUsage, now),
              baselineReset: false,
            } satisfies TokenBudgetResumeResult,
          };
        }

        const needsBaselineReset = current.dailyLimit !== null && totals.total >= current.dailyLimit;
        const next: TokenBudgetState = {
          ...current,
          tripped: false,
          trippedAt: null,
          trippedDay: null,
          trippedReason: null,
          trippedUsedTokens: null,
          trippedLimitTokens: null,
          resumeDay: needsBaselineReset ? win.dayKey : null,
          resumeOffset: needsBaselineReset ? totals.total : 0,
          resumedAt: now,
          resumedBy: String(actor || "admin").trim().slice(0, 128) || "admin",
          updatedAt: now,
        };

        await this.store.put(TOKEN_BUDGET_SETTING_KEY, next);
        return {
          changed: true,
          state: next,
          day: { ...win, total: totals.total, missingUsage: totals.missingUsage },
          resumeResult: {
            ...computeTokenBudgetStatus(next, totals.total, totals.missingUsage, now),
            baselineReset: needsBaselineReset,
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
      const preview = computeTokenBudgetStatus(current, totals.total, totals.missingUsage, now);

      if (current.tripped) {
        return {
          trippedNow: false,
          state: current,
          day: { ...win, total: totals.total, missingUsage: totals.missingUsage },
          status: preview,
        };
      }
      if (current.dailyLimit === null || preview.effectiveUsed < current.dailyLimit) {
        return {
          trippedNow: false,
          state: current,
          day: { ...win, total: totals.total, missingUsage: totals.missingUsage },
          status: preview,
        };
      }

      const next: TokenBudgetState = {
        ...current,
        tripped: true,
        trippedAt: now,
        trippedDay: win.dayKey,
        trippedUsedTokens: preview.effectiveUsed,
        trippedLimitTokens: current.dailyLimit,
        trippedReason: formatTrippedReason(
          preview.effectiveUsed,
          current.dailyLimit,
          preview.activeResumeOffset,
        ),
        updatedAt: now,
      };
      await this.store.put(TOKEN_BUDGET_SETTING_KEY, next);
      return {
        trippedNow: true,
        state: next,
        day: { ...win, total: totals.total, missingUsage: totals.missingUsage },
        status: computeTokenBudgetStatus(next, totals.total, totals.missingUsage, now),
      };
    });

    this.stateCache = result.state;
    this.cachedDay = this.dayHydrationEpoch === epoch ? result.day : undefined;
    return { trippedNow: result.trippedNow, status: result.status };
  }

  async assertCanInvoke(): Promise<void> {
    if (this.stateCache && !this.stateCache.tripped && this.stateCache.dailyLimit === null) {
      return;
    }

    if (this.stateCache?.tripped) {
      const now = this.now();
      const day = this.cachedDay && this.cachedDay.dayKey === beijingDayWindow(now).dayKey
        ? this.cachedDay
        : { total: 0, missingUsage: 0 };
      const status = computeTokenBudgetStatus(this.stateCache, day.total, day.missingUsage, now);
      throw new TokenBudgetTrippedError(status);
    }

    const initialState = await this.mutex.run(() => this.ensureState());
    if (!initialState.tripped && initialState.dailyLimit === null) {
      return;
    }

    if (!initialState.tripped && initialState.dailyLimit !== null) {
      // Drain in-flight background usage accounting from the preceding turn before allowing the next LLM call.
      await this.flushUsage?.().catch(() => {});
    }

    let notifyStatus: TokenBudgetStatus | undefined;
    let trippedError: TokenBudgetTrippedError | undefined;

    await this.mutex.run(async () => {
      const now = this.now();
      const state = await this.ensureState();
      const day = await this.ensureDayTotals(now);
      const status = computeTokenBudgetStatus(state, day.total, day.missingUsage, now);

      if (state.tripped) {
        trippedError = new TokenBudgetTrippedError(status);
        return;
      }
      if (state.dailyLimit !== null && status.effectiveUsed >= state.dailyLimit) {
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
    if (this.stateCache && (this.stateCache.tripped || this.stateCache.dailyLimit === null)) {
      return undefined;
    }

    let notifyStatus: TokenBudgetStatus | undefined;
    const status = await this.mutex.run(async () => {
      const state = await this.ensureState();
      if (state.tripped || state.dailyLimit === null) return undefined;
      const now = this.now();
      const day = await this.ensureDayTotals(now);
      const currentStatus = computeTokenBudgetStatus(state, day.total, day.missingUsage, now);
      if (currentStatus.effectiveUsed < state.dailyLimit) return currentStatus;

      const res = await this.tripInTransactionIfNeeded();
      if (res.trippedNow) notifyStatus = res.status;
      return res.status;
    });

    if (notifyStatus) this.onChange?.(notifyStatus);
    return status;
  }
}
