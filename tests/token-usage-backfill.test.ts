import assert from "node:assert/strict";
import { test } from "node:test";
import { Catalog } from "../server/core/catalog";
import { Db, type Conn, type Op } from "../server/core/db";
import { estimateCost, modelPriceIndex } from "../server/core/model-prices";
import { Store } from "../server/core/store";
import { Subscriptions } from "../server/core/subscriptions";
import { TokenBudgetGuard } from "../server/core/token-budget";
import {
  backfillMissingTokenUsageCosts,
  startBackgroundTokenUsageCostBackfill,
} from "../server/core/token-usage-backfill";

const SAMPLE_MODELS_DEV = {
  "tencent-tokenhub": {
    models: {
      "hy4-flash": {
        canonical_model_id: "tencent/hy4-flash",
        cost: { input: 0.07, output: 0.281, cache_read: 0.003 },
      },
    },
  },
  "tencent-token-plan": {
    models: {
      "hy4-flash": {
        canonical_model_id: "tencent/hy4-flash",
        cost: { input: 0.074858, output: 0.299433, cache_read: 0.002994 },
      },
    },
  },
  crossmodel: {
    models: {
      "tencent/hy4-flash": {
        canonical_model_id: "tencent/hy4-flash",
        cost: { input: 0.08, output: 0.32, cache_read: 0.0032 },
      },
    },
  },
  anthropic: {
    models: {
      "claude-sonnet-5-5": {
        canonical_model_id: "anthropic/claude-sonnet-5-5",
        cost: { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
      },
    },
  },
};

test("backfillMissingTokenUsageCosts backfills missing complete rows in batches, stays idempotent, and refreshes TokenBudgetGuard", async () => {
  const store = await Store.open(":memory:");
  try {
    const now = Date.now();
    await store.put("models.dev", { at: now, data: SAMPLE_MODELS_DEV });
    const catalog = new Catalog(store, new Subscriptions(store, ""));
    const budget = new TokenBudgetGuard(store, { now: () => now });

    // 1-3: Complete hy4-flash rows missing estimatedNanos (spans multiple batches with batchSize=2)
    await store.recordTokenUsage({
      userId: "alice",
      task: "t1",
      employee: "e1",
      at: now - 5000,
      model: "provider-6/hy4-flash",
      modelId: "hy4-flash",
      input: 10_000_000,
      output: 1_000_000,
      cacheRead: 50_000_000,
      cacheWrite: 0,
      total: 61_000_000,
      outcome: "completed",
      status: 200,
      usageComplete: true,
    });
    await store.recordTokenUsage({
      userId: "alice",
      task: "t1",
      employee: "e1",
      at: now - 4000,
      model: "provider-6/hy4-flash/variant/high",
      // Missing modelId -> fallback parses model selection cleanly.
      input: 1_000_000,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 1_000_000,
      usageComplete: true,
    });
    await store.recordTokenUsage({
      userId: "alice",
      task: "t1",
      employee: "e1",
      at: now - 3500,
      model: "provider-6/hy4-flash",
      modelId: "hy4-flash",
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0,
      outcome: "completed",
      status: 200,
      usageComplete: true,
    });
    // 4: Already settled estimatedNanos -> must NOT be overwritten
    await store.recordTokenUsage({
      userId: "alice",
      task: "t1",
      employee: "e1",
      at: now - 3000,
      model: "provider-6/hy4-flash",
      modelId: "hy4-flash",
      input: 1_000_000,
      output: 0,
      total: 1_000_000,
      estimatedNanos: 123_456_789,
      usageComplete: true,
    });
    // 5: Upstream reportedNanos=0 (free) -> must NOT be estimated or overwritten
    await store.recordTokenUsage({
      userId: "alice",
      task: "t1",
      employee: "e1",
      at: now - 2500,
      model: "openrouter/tencent/hy4-flash",
      modelId: "hy4-flash",
      input: 1_000_000,
      output: 1_000_000,
      total: 2_000_000,
      reportedNanos: 0,
      usageComplete: true,
    });
    // 6: Failed 429 with usageComplete=false -> must NOT be backfilled as $0
    await store.recordTokenUsage({
      userId: "alice",
      task: "t1",
      employee: "e1",
      at: now - 2000,
      model: "provider-6/claude-sonnet-5-5",
      modelId: "claude-sonnet-5-5",
      total: 0,
      outcome: "failed",
      status: 429,
      usageComplete: false,
    });
    // 7: Legacy row without usageComplete -> must NOT be touched
    await store.recordTokenUsage({
      userId: "alice",
      task: "t1",
      employee: "e1",
      at: now - 1500,
      model: "provider-6/hy4-flash",
      input: 1000,
      output: 500,
      total: 1500,
    });
    // 8: Complete row with unpriced private model -> remains unresolved without looping
    await store.recordTokenUsage({
      userId: "alice",
      task: "t1",
      employee: "e1",
      at: now - 1000,
      model: "provider-6/private-internal-llm",
      modelId: "private-internal-llm",
      input: 1000,
      output: 500,
      total: 1500,
      outcome: "completed",
      status: 200,
      usageComplete: true,
    });

    // Warm TokenBudgetGuard cache before backfill to confirm invalidation works.
    const beforeBudget = await budget.getStatus();
    assert.equal(beforeBudget.todayUnknownCost, 6);
    assert.equal(beforeBudget.todayEstimatedCostUsd, 123_456_789 / 1e9);
    assert.equal(beforeBudget.todayCostUsd, 123_456_789 / 1e9);

    const logs: string[] = [];
    const first = await backfillMissingTokenUsageCosts(store, catalog, {
      batchSize: 2,
      yieldMs: 0,
      tokenBudget: budget,
      log: (m) => logs.push(m),
    });

    assert.deepEqual(first, {
      completed: true,
      scanned: 4,
      updated: 3,
      unresolved: 1,
    });
    assert.equal(logs.length, 1);

    const expectedRow1 = estimateCost(modelPriceIndex(SAMPLE_MODELS_DEV)("hy4-flash"), {
      input: 10_000_000,
      output: 1_000_000,
      cacheRead: 50_000_000,
      cacheWrite: 0,
    })!;
    const expectedRow2 = estimateCost(modelPriceIndex(SAMPLE_MODELS_DEV)("hy4-flash"), {
      input: 1_000_000,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    })!;
    assert.equal(expectedRow1, 1_131_000_000); // $0.70 + $0.281 + $0.15 = $1.131
    assert.equal(expectedRow2, 70_000_000); // $0.07

    const expectedTotalEstimatedNanos = expectedRow1 + expectedRow2 + 0 + 123_456_789;
    const summary = await store.tokenUsageSummary({ userId: "alice" });
    assert.equal(summary.cost.reportedUsd, 0);
    assert.equal(summary.cost.estimatedUsd, expectedTotalEstimatedNanos / 1e9);
    // Remaining unknown: row 6 (usageComplete=false) + row 7 (legacy without usageComplete) + row 8 (unpriced model)
    assert.equal(summary.cost.unknown, 3);
    assert.equal(summary.cost.missingUsage, 1);

    const taskRow = (await store.tokenUsageTasks({ userId: "alice" })).tasks[0];
    assert.deepEqual(taskRow.cost, summary.cost);

    // TokenBudgetGuard cache was invalidated and immediately sees updated today totals.
    const afterBudget = await budget.getStatus();
    assert.equal(afterBudget.todayUnknownCost, 3);
    assert.equal(afterBudget.todayEstimatedCostUsd, expectedTotalEstimatedNanos / 1e9);
    assert.equal(afterBudget.todayCostUsd, expectedTotalEstimatedNanos / 1e9);

    // Second run is strictly idempotent: only the 1 unpriced complete row is scanned, 0 updated.
    const second = await backfillMissingTokenUsageCosts(store, catalog, {
      batchSize: 2,
      yieldMs: 0,
      tokenBudget: budget,
      log: (m) => logs.push(m),
    });
    assert.deepEqual(second, {
      completed: true,
      scanned: 1,
      updated: 0,
      unresolved: 1,
    });
    assert.equal(logs.length, 1);
  } finally {
    await store.close();
  }
});

test("backfillMissingTokenUsageCosts retries unresolved rows after stale catalog refreshes", async () => {
  const store = await Store.open(":memory:");
  try {
    const oldAt = Date.now() - 12 * 60 * 60 * 1000;
    const staleCatalog = {
      "tencent-tokenhub": SAMPLE_MODELS_DEV["tencent-tokenhub"],
    };
    const freshCatalog = {
      ...staleCatalog,
      acme: {
        models: {
          "acme-fast": {
            canonical_model_id: "acme/acme-fast",
            cost: { input: 1, output: 2 },
          },
        },
      },
    };
    await store.recordTokenUsage({
      userId: "alice",
      at: Date.now() - 2000,
      model: "p/hy4-flash",
      modelId: "hy4-flash",
      input: 1_000_000,
      output: 0,
      total: 1_000_000,
      usageComplete: true,
    });
    await store.recordTokenUsage({
      userId: "alice",
      at: Date.now() - 1000,
      model: "p/acme-fast",
      modelId: "acme-fast",
      input: 1_000_000,
      output: 500_000,
      total: 1_500_000,
      usageComplete: true,
    });

    const mockCatalog = {
      refreshPrices: true,
      async modelMetadata(refresh = false) {
        return refresh ? { at: Date.now(), data: freshCatalog } : { at: oldAt, data: staleCatalog };
      },
      isMetadataStale(meta: { at: number } | null) {
        return !meta || Date.now() - meta.at >= 6 * 60 * 60 * 1000;
      },
      priceLookupFor(data: Record<string, any>) {
        return modelPriceIndex(data);
      },
    };

    const res = await backfillMissingTokenUsageCosts(store, mockCatalog, { yieldMs: 0, log: () => {} });
    assert.deepEqual(res, {
      completed: true,
      scanned: 2,
      updated: 2,
      unresolved: 0,
    });
    const summary = await store.tokenUsageSummary();
    assert.equal(summary.cost.unknown, 0);
    // $0.07 + ($1.00 + $1.00) = $2.07
    assert.equal(summary.cost.estimatedUsd, 2.07);
  } finally {
    await store.close();
  }
});

test("backfillMissingTokenUsageCosts respects AbortSignal cleanly", async () => {
  const store = await Store.open(":memory:");
  try {
    await store.put("models.dev", { at: Date.now(), data: SAMPLE_MODELS_DEV });
    const catalog = new Catalog(store, new Subscriptions(store, ""));
    const ac = new AbortController();
    ac.abort();
    const res = await backfillMissingTokenUsageCosts(store, catalog, { signal: ac.signal });
    assert.deepEqual(res, {
      aborted: true,
      completed: false,
      scanned: 0,
      updated: 0,
      unresolved: 0,
    });
  } finally {
    await store.close();
  }
});

test("backfillMissingTokenUsageCosts emits MySQL-safe JSON SQL and handles native JSON objects returned by mysql2", async () => {
  const captured: Array<{ op: Op; sql: string; params: unknown[] }> = [];
  let updatedJson = "";

  class MockMysqlDb extends Db {
    readonly dialect = "mysql" as const;
    protected async direct(op: Op, sql: string, params: unknown[]) {
      captured.push({ op, sql, params });
      if (/FROM\s+information_schema\.tables/i.test(sql)) {
        return [{ table_name: "token_usage" }];
      }
      if (/FROM\s+information_schema\.columns/i.test(sql)) {
        return [
          { name: "id" },
          { name: "user" },
          { name: "at" },
          { name: "data" },
          { name: "task" },
          { name: "employee" },
          { name: "provider_scope" },
          { name: "scene" },
          { name: "provider" },
        ];
      }
      if (/SELECT\s+id,at,data\s+FROM\s+token_usage/i.test(sql)) {
        if (Number(params[0]) > 0) return [];
        // Simulate mysql2 with supportBigNumbers: true + native JSON column object.
        return [
          {
            id: "42",
            at: "1765374403000",
            data: {
              userId: "alice",
              model: "provider-6/hy4-flash",
              modelId: "hy4-flash",
              input: 2_000_000,
              output: 500_000,
              cacheRead: 10_000_000,
              cacheWrite: 0,
              total: 12_500_000,
              outcome: "completed",
              status: 200,
              usageComplete: true,
            },
          },
        ];
      }
      if (/^UPDATE\s+token_usage\s+SET\s+data=\?/i.test(sql)) {
        updatedJson = String(params[0]);
        return { changes: 1, lastId: 0 };
      }
      return [];
    }
    protected async acquire(): Promise<Conn> {
      return { query: (op, sql, params) => this.direct(op, sql, params) };
    }
    async close() {}
  }

  const store = new (Store as any)(new MockMysqlDb(), process.cwd(), false) as Store;
  const mockCatalog = {
    refreshPrices: false,
    async modelMetadata() {
      return { at: Date.now(), data: SAMPLE_MODELS_DEV };
    },
    isMetadataStale() {
      return false;
    },
    priceLookupFor(data: Record<string, any>) {
      return modelPriceIndex(data);
    },
  };

  const res = await backfillMissingTokenUsageCosts(store, mockCatalog, { yieldMs: 0, log: () => {} });
  assert.deepEqual(res, {
    completed: true,
    scanned: 1,
    updated: 1,
    unresolved: 0,
  });

  const selectQuery = captured.find((c) => /SELECT\s+id,at,data\s+FROM\s+token_usage/i.test(c.sql));
  assert.ok(selectQuery, "expected MySQL SELECT query");
  assert.match(selectQuery.sql, /JSON_UNQUOTE\(JSON_EXTRACT\(data,'\$\.reportedNanos'\)\)\s+IS\s+NULL/);
  assert.match(selectQuery.sql, /JSON_UNQUOTE\(JSON_EXTRACT\(data,'\$\.estimatedNanos'\)\)\s+IS\s+NULL/);
  assert.match(selectQuery.sql, /JSON_UNQUOTE\(JSON_EXTRACT\(data,'\$\.usageComplete'\)\)\s*=\s*'true'/);
  assert.doesNotMatch(selectQuery.sql, /\bjson_extract\(/);

  const updateQuery = captured.find((c) => /^UPDATE\s+token_usage\s+SET\s+data=\?/i.test(c.sql));
  assert.ok(updateQuery, "expected MySQL conditional UPDATE query");
  assert.match(updateQuery.sql, /WHERE\s+id=\?\s+AND\s+\(JSON_UNQUOTE\(JSON_EXTRACT\(data,'\$\.reportedNanos'\)\)/);
  assert.doesNotMatch(updateQuery.sql, /\bjson_extract\(/);

  const parsedUpdated = JSON.parse(updatedJson);
  // $0.14 + $0.1405 + $0.03 = $0.3105 -> 310_500_000 nanos
  assert.equal(parsedUpdated.estimatedNanos, 310_500_000);
  assert.equal(parsedUpdated.modelId, "hy4-flash");
  assert.equal(parsedUpdated.outcome, "completed");
});

test("startBackgroundTokenUsageCostBackfill runs asynchronously after boot and cancels cleanly on abort", async () => {
  const store = await Store.open(":memory:");
  try {
    await store.put("models.dev", { at: Date.now(), data: SAMPLE_MODELS_DEV });
    await store.recordTokenUsage({
      userId: "alice",
      at: Date.now() - 1000,
      model: "provider-6/hy4-flash",
      modelId: "hy4-flash",
      input: 1_000_000,
      output: 0,
      total: 1_000_000,
      usageComplete: true,
    });
    const catalog = new Catalog(store, new Subscriptions(store, ""));

    // Aborting before the timer fires leaves the row untouched.
    const cancel = new AbortController();
    startBackgroundTokenUsageCostBackfill(store, catalog, { delayMs: 50, signal: cancel.signal, log: () => {} });
    cancel.abort();
    await new Promise((r) => setTimeout(r, 80));
    assert.equal((await store.tokenUsageSummary()).cost.unknown, 1);

    // Normal boot schedule completes and populates estimatedUsd.
    let doneResolve!: () => void;
    const done = new Promise<void>((resolve) => { doneResolve = resolve; });
    startBackgroundTokenUsageCostBackfill(store, catalog, {
      delayMs: 10,
      yieldMs: 0,
      log: () => doneResolve(),
    });
    await done;
    const summary = await store.tokenUsageSummary();
    assert.equal(summary.cost.unknown, 0);
    assert.equal(summary.cost.missingPrice, 0);
    assert.equal(summary.cost.estimatedUsd, 0.07);
  } finally {
    await store.close();
  }
});

test("background backfill trigger() re-runs after runtime catalog/config pricing updates and resolves configured overrides", async () => {
  const store = await Store.open(":memory:");
  try {
    await store.put("models.dev", { at: Date.now(), data: {} });
    await store.recordTokenUsage({
      userId: "alice",
      at: Date.now() - 2000,
      model: "provider-6/custom-private-model",
      modelId: "custom-private-model",
      provider: "provider-6",
      input: 1_000_000,
      output: 500_000,
      total: 1_500_000,
      usageComplete: true,
    });
    const catalog = new Catalog(store, new Subscriptions(store, ""));
    let configured: Record<string, any> | undefined;
    let updatedResolve!: () => void;
    const onUpdated = new Promise<void>((resolve) => { updatedResolve = resolve; });

    const handle = startBackgroundTokenUsageCostBackfill(store, catalog, {
      delayMs: 5,
      yieldMs: 0,
      resolveConfiguredPrice: () => configured,
      log: () => updatedResolve(),
    });
    // Wait for initial boot pass (no price yet -> remains missingPrice=1).
    await new Promise((r) => setTimeout(r, 40));
    const before = await store.tokenUsageSummary();
    assert.equal(before.cost.missingPrice, 1);
    assert.equal(before.cost.estimatedUsd, null);

    // Admin adds manual model cost and triggers runtime backfill.
    configured = { input: 2, output: 8 };
    handle.trigger();
    await onUpdated;

    const after = await store.tokenUsageSummary();
    assert.equal(after.cost.unknown, 0);
    assert.equal(after.cost.missingPrice, 0);
    // 1M * 2 + 0.5M * 8 = $6.00
    assert.equal(after.cost.estimatedUsd, 6);
    handle.cancel();
  } finally {
    await store.close();
  }
});
