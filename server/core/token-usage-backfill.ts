import type { Catalog } from "./catalog";
import { estimateCost } from "./model-prices";
import type { UsageCounts } from "./request-usage";
import type { Store } from "./store";
import type { TokenBudgetGuard } from "./token-budget";
import { sleep, type Obj } from "./util";

const DEFAULT_BATCH_SIZE = 200;
const DEFAULT_YIELD_MS = 10;
const DEFAULT_STARTUP_DELAY_MS = 100;

export type TokenUsageCostBackfillResult = {
  skipped?: boolean;
  aborted?: boolean;
  completed: boolean;
  scanned: number;
  updated: number;
  unresolved: number;
};

export type TokenUsageCostBackfillOptions = {
  batchSize?: number;
  yieldMs?: number;
  delayMs?: number;
  signal?: AbortSignal;
  shouldStop?: () => boolean;
  tokenBudget?: Pick<TokenBudgetGuard, "invalidate" | "observeUsage">;
  log?: (msg: string) => void;
};

function isAbortLike(error: any, signal?: AbortSignal) {
  if (signal?.aborted) return true;
  const msg = String(error?.message || error || "");
  return /database.*closed|Pool is closed|closed/i.test(msg);
}

function parseUsageRowData(raw: string | Obj): Obj | null {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw;
  }
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function extractUsageCounts(parsed: Obj): UsageCounts {
  return {
    input: nonNegativeInt(parsed.input),
    output: nonNegativeInt(parsed.output),
    cacheRead: nonNegativeInt(parsed.cacheRead),
    cacheWrite: nonNegativeInt(parsed.cacheWrite),
    total: nonNegativeInt(parsed.total),
    reasoningTokens: nonNegativeInt(parsed.reasoningTokens),
  };
}

function resolveModelId(parsed: Obj): string {
  if (typeof parsed.modelId === "string" && parsed.modelId.trim()) {
    return parsed.modelId.trim();
  }
  if (typeof parsed.model !== "string" || !parsed.model.trim()) return "";
  let selection = parsed.model.trim();
  if (selection.startsWith("user:")) selection = selection.slice(5);
  const variantIdx = selection.indexOf("/variant/");
  if (variantIdx >= 0) selection = selection.slice(0, variantIdx);
  const slash = selection.indexOf("/");
  return slash >= 0 ? selection.slice(slash + 1).trim() : selection;
}

async function runBackfillPass(
  store: Store,
  lookup: (id: string) => Obj | undefined,
  opts: {
    batchSize: number;
    yieldMs: number;
    isStopped: () => boolean;
    signal?: AbortSignal;
  },
): Promise<{ aborted: boolean; scanned: number; updated: number; unresolved: number }> {
  let cursor = 0;
  let scanned = 0;
  let updated = 0;
  let unresolved = 0;
  const maybeYield = () => (opts.yieldMs > 0 ? sleep(opts.yieldMs) : Promise.resolve());

  for (;;) {
    if (opts.isStopped()) return { aborted: true, scanned, updated, unresolved };
    const rows = await store.listMissingTokenUsageCosts(cursor, opts.batchSize);
    if (!rows.length) break;

    const lastId = rows.at(-1)!.id;
    if (!Number.isFinite(lastId) || lastId <= cursor) break;
    cursor = lastId;

    const updates: Array<{ id: number; data: string }> = [];
    for (const row of rows) {
      if (opts.isStopped()) return { aborted: true, scanned, updated, unresolved };
      scanned++;
      const parsed = parseUsageRowData(row.data);
      if (!parsed) {
        unresolved++;
        continue;
      }
      if (parsed.reportedNanos != null || parsed.estimatedNanos != null || parsed.usageComplete !== true) {
        continue;
      }
      const modelId = resolveModelId(parsed);
      if (!modelId) {
        unresolved++;
        continue;
      }
      const estimatedNanos = estimateCost(lookup(modelId), extractUsageCounts(parsed));
      if (estimatedNanos === undefined) {
        unresolved++;
        continue;
      }
      updates.push({
        id: row.id,
        data: JSON.stringify({ ...parsed, estimatedNanos }),
      });
    }

    if (updates.length) {
      if (opts.isStopped()) return { aborted: true, scanned, updated, unresolved };
      updated += await store.backfillTokenUsageEstimates(updates);
    }

    if (rows.length < opts.batchSize) break;
    await maybeYield();
  }

  return { aborted: false, scanned, updated, unresolved };
}

/**
 * Idempotent, SQLite+MySQL-compatible startup backfill for historical complete `token_usage` rows
 * missing `estimatedNanos` (e.g. previously conflict-voided models such as `hy4-flash`).
 * Never modifies rows with `reportedNanos`, existing `estimatedNanos`, or `usageComplete !== true`.
 */
export async function backfillMissingTokenUsageCosts(
  store: Store,
  catalog: Pick<Catalog, "modelMetadata" | "isMetadataStale" | "priceLookupFor" | "refreshPrices">,
  options: TokenUsageCostBackfillOptions = {},
): Promise<TokenUsageCostBackfillResult> {
  const batchSize = Math.max(1, Math.trunc(options.batchSize ?? DEFAULT_BATCH_SIZE));
  const yieldMs = Math.max(0, Math.trunc(options.yieldMs ?? DEFAULT_YIELD_MS));
  const signal = options.signal;
  const isStopped = () => Boolean(signal?.aborted || options.shouldStop?.());
  const log = options.log ?? ((msg: string) => console.info(msg));

  if (isStopped()) {
    return { aborted: true, completed: false, scanned: 0, updated: 0, unresolved: 0 };
  }

  let scanned = 0;
  let updated = 0;
  let unresolved = 0;
  let hadCatalog = false;

  const notifyUpdated = async () => {
    if (updated <= 0 || !options.tokenBudget) return;
    options.tokenBudget.invalidate();
    await options.tokenBudget.observeUsage().catch(() => {});
  };

  try {
    // Phase 1: Run immediately against the cached models.dev snapshot so restarts backfill within seconds
    // even when outbound models.dev refresh is slow or unreachable.
    const cached = await catalog.modelMetadata(false);
    if (isStopped()) {
      return { aborted: true, completed: false, scanned, updated, unresolved };
    }
    if (cached) {
      hadCatalog = true;
      const pass1 = await runBackfillPass(store, catalog.priceLookupFor(cached.data), {
        batchSize,
        yieldMs,
        isStopped,
        signal,
      });
      scanned += pass1.scanned;
      updated += pass1.updated;
      unresolved = pass1.unresolved;
      if (pass1.updated > 0) await notifyUpdated();
      if (pass1.aborted) {
        return { aborted: true, completed: false, scanned, updated, unresolved };
      }
    }

    // Phase 2: If price refresh is enabled and metadata was missing or stale, retry unresolved rows once
    // the fresh catalog arrives (shares the in-flight refresh started during boot).
    if (catalog.refreshPrices && catalog.isMetadataStale(cached) && (!cached || unresolved > 0)) {
      const fresh = await catalog.modelMetadata(true);
      if (isStopped()) {
        return { aborted: true, completed: false, scanned, updated, unresolved };
      }
      if (fresh && fresh.data !== cached?.data) {
        hadCatalog = true;
        const pass2 = await runBackfillPass(store, catalog.priceLookupFor(fresh.data), {
          batchSize,
          yieldMs,
          isStopped,
          signal,
        });
        scanned += Math.max(0, pass2.scanned - unresolved);
        updated += pass2.updated;
        unresolved = pass2.unresolved;
        if (pass2.updated > 0) await notifyUpdated();
        if (pass2.aborted) {
          return { aborted: true, completed: false, scanned, updated, unresolved };
        }
      }
    }

    if (!hadCatalog) {
      return { skipped: true, completed: false, scanned: 0, updated: 0, unresolved: 0 };
    }

    if (updated > 0) {
      log(
        `[Vega] 启动自动补全历史费用估算完成：scanned=${scanned}, updated=${updated}, unresolved=${unresolved}`,
      );
    }
    return { completed: true, scanned, updated, unresolved };
  } catch (error) {
    if (isAbortLike(error, signal) || isStopped()) {
      return { aborted: true, completed: false, scanned, updated, unresolved };
    }
    throw error;
  }
}

/** Schedule the non-blocking startup cost backfill after server boot (never blocks healthcheck). */
export function startBackgroundTokenUsageCostBackfill(
  store: Store,
  catalog: Pick<Catalog, "modelMetadata" | "isMetadataStale" | "priceLookupFor" | "refreshPrices">,
  options: TokenUsageCostBackfillOptions = {},
) {
  const delayMs = Math.max(0, Math.trunc(options.delayMs ?? DEFAULT_STARTUP_DELAY_MS));
  const onAbort = () => clearTimeout(timer);
  const timer = setTimeout(() => {
    options.signal?.removeEventListener("abort", onAbort);
    void backfillMissingTokenUsageCosts(store, catalog, options).catch((error: any) => {
      if (!isAbortLike(error, options.signal) && !options.shouldStop?.()) {
        console.warn("[Vega] 启动自动补全历史费用估算异常（将在下次启动重试）：", error?.message || error);
      }
    });
  }, delayMs);
  timer.unref?.();
  if (options.signal) {
    if (options.signal.aborted) clearTimeout(timer);
    else options.signal.addEventListener("abort", onAbort, { once: true });
  }
  return timer;
}
