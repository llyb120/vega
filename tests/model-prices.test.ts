import assert from "node:assert/strict";
import { test } from "node:test";
import { configuredModelCost, estimateCost, modelPriceIndex } from "../server/core/model-prices";
import { normalizeModelCost, validateModelCost } from "../shared/model-cost";

test("modelPriceIndex resolves vendor-aliased official providers and owner entries omitting canonical_model_id", () => {
  const catalog = {
    "tencent-tokenhub": {
      models: {
        "hy4-flash": {
          canonical_model_id: "tencent/hy4-flash",
          cost: { input: 0.07, output: 0.281, cache_read: 0.003 },
        },
        "hy4-flash-long": {
          canonical_model_id: "tencent/hy4-flash",
          cost: { input: 0.14, output: 0.562, cache_read: 0.006 },
        },
      },
    },
    "tencent-token-plan": {
      models: {
        "hy4-flash": {
          canonical_model_id: "tencent/hy4-flash",
          cost: { input: 0.074858, output: 0.299433, cache_read: 0.002994 },
        },
        "hy3-202608": {
          canonical_model_id: "tencent/hy3",
          cost: { input: 0.149716, output: 0.598865, cache_read: 0.037429 },
        },
      },
    },
    openrouter: {
      models: {
        "tencent/hy4-flash": {
          canonical_model_id: "tencent/hy4-flash",
          cost: { input: 0.07, output: 0.281, cache_read: 0.003 },
        },
        "anthropic/claude-opus-4-8": {
          canonical_model_id: "anthropic/claude-opus-4-8",
          cost: { input: 5.5, output: 27.5 },
        },
      },
    },
    crossmodel: {
      models: {
        "tencent/hy4-flash": {
          canonical_model_id: "tencent/hy4-flash",
          cost: { input: 0.08, output: 0.32, cache_read: 0.0032 },
        },
        "anthropic/claude-opus-4-8": {
          canonical_model_id: "anthropic/claude-opus-4-8",
          cost: { input: 6, output: 30 },
        },
      },
    },
    opencode: {
      models: {
        "hy4-flash-free": {
          canonical_model_id: "tencent/hy4-flash",
          cost: { input: 0, output: 0, cache_read: 0 },
        },
      },
    },
    anthropic: {
      models: {
        // Real models.dev first-party entries frequently omit canonical_model_id.
        "claude-opus-4-8": {
          cost: { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 },
        },
      },
    },
    "amazon-bedrock": {
      models: {
        "amazon.nova-2-lite-v1:0": {
          canonical_model_id: "amazon/nova-2-lite",
          cost: { input: 0.33, output: 2.75 },
        },
        "eu.amazon.nova-2-lite-v1:0": {
          canonical_model_id: "amazon/nova-2-lite",
          cost: { input: 0.374, output: 3.157 },
        },
      },
    },
  };

  const lookup = modelPriceIndex(catalog);
  // Tencent canonical resolves via tencent-tokenhub (preferred over tencent-token-plan and conflicting resellers).
  assert.deepEqual(lookup("hy4-flash"), { input: 0.07, output: 0.281, cache_read: 0.003 });
  assert.deepEqual(lookup("tencent/hy4-flash"), { input: 0.07, output: 0.281, cache_read: 0.003 });
  assert.deepEqual(lookup("provider-6/Hy4-Flash"), { input: 0.07, output: 0.281, cache_read: 0.003 });
  // Official provider's explicit SKU variant keeps its own rank-3 rate.
  assert.deepEqual(lookup("hy4-flash-long"), { input: 0.14, output: 0.562, cache_read: 0.006 });
  // Fallback to secondary official plan when primary provider lacks the model.
  assert.deepEqual(lookup("tencent/hy3"), { input: 0.149716, output: 0.598865, cache_read: 0.037429 });
  // First-party owner entry without canonical_model_id still outranks conflicting resellers.
  assert.deepEqual(lookup("claude-opus-4-8"), { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 });
  assert.deepEqual(lookup("anthropic/claude-opus-4-8"), { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 });
  // Bedrock base SKU resolves canonical without conflicting with regional SKU; regional SKU retains its own rate.
  assert.deepEqual(lookup("nova-2-lite"), { input: 0.33, output: 2.75 });
  assert.deepEqual(lookup("eu.amazon.nova-2-lite-v1:0"), { input: 0.374, output: 3.157 });

  // Direct canonical author provider beats aliased providers when present.
  const directOwner = modelPriceIndex({
    ...catalog,
    tencent: {
      models: {
        "hy4-flash": {
          canonical_model_id: "tencent/hy4-flash",
          cost: { input: 0.065, output: 0.26, cache_read: 0.002 },
        },
      },
    },
  });
  assert.deepEqual(directOwner("hy4-flash"), { input: 0.065, output: 0.26, cache_read: 0.002 });

  // Equal-rank reseller disagreement with no official provider remains conflict-voided.
  const conflict = modelPriceIndex({
    a: { models: { x: { cost: { input: 2 } } } },
    b: { models: { x: { cost: { input: 3 } } } },
  });
  assert.equal(conflict("x"), undefined);

  // Estimate cost with hy4-flash rate and cacheRead (cacheWrite=0).
  assert.equal(
    estimateCost(lookup("hy4-flash"), { input: 10_000_000, output: 1_000_000, cacheRead: 50_000_000, cacheWrite: 0 }),
    1_131_000_000,
  );
});

test("modelPriceIndex inherits rolling dated official canonicals and prevents rank-1 reseller conflicts from shadowing bare official quotes", () => {
  // Exact 2026-12-15 DeepSeek-V4.1-Flash regression shape:
  // Official `deepseek` rolled to `deepseek/deepseek-v4.1-flash-1214`, while resellers expose
  // `deepseek-ai/DeepSeek-V4.1-Flash` under undated `deepseek/deepseek-v4.1-flash` or older `-1017`.
  const catalog = {
    deepseek: {
      models: {
        "deepseek-flash": {
          canonical_model_id: "deepseek/deepseek-v4.1-flash-1214",
          cost: { input: 0.15, output: 0.6, reasoning: 0.6, cache_read: 0.003 },
        },
        "deepseek-v4-flash-vision-exp": {
          canonical_model_id: "deepseek/deepseek-v4.1-flash-1214",
          cost: { input: 0.25, output: 0.9, reasoning: 0.9, cache_read: 0.01 },
        },
        "deepseek-v4-pro": {
          canonical_model_id: "deepseek/deepseek-v4-pro-0813",
          cost: { input: 0.66, output: 1.98, reasoning: 1.98, cache_read: 0.022 },
        },
      },
    },
    lithosai: {
      models: {
        "deepseek-ai/DeepSeek-V4.1-Flash": {
          canonical_model_id: "deepseek/deepseek-v4.1-flash-1017",
          cost: { input: 0.15, output: 1.2, cache_read: 0.003 },
        },
      },
    },
    crusoe: {
      models: {
        "deepseek-ai/DeepSeek-V4.1-Flash": {
          canonical_model_id: "deepseek/deepseek-v4.1-flash-1017",
          cost: { input: 0.29, output: 1.2, cache_read: 0.007 },
        },
      },
    },
    modal: {
      models: {
        "deepseek-ai/DeepSeek-V4.1-Flash": {
          canonical_model_id: "deepseek/deepseek-v4.1-flash",
          cost: { input: 0.3, output: 1.2, cache_read: 0.03 },
        },
      },
    },
    huggingface: {
      models: {
        "deepseek-ai/DeepSeek-V4.1-Flash": {
          canonical_model_id: "deepseek/deepseek-v4.1-flash",
          cost: { input: 0.15, output: 0.2, cache_read: 0.02 },
        },
      },
    },
    // Even if every reseller mapped an org-prefixed alias to an older dated canonical (leaving exact key rank-1 voided),
    // lookup must still prefer the higher-rank official bare key.
    resellerA: {
      models: {
        "deepseek-ai/DeepSeek-V4-Pro": {
          canonical_model_id: "deepseek/deepseek-v4-pro-0501",
          cost: { input: 1.0, output: 3.0 },
        },
      },
    },
    resellerB: {
      models: {
        "deepseek-ai/DeepSeek-V4-Pro": {
          canonical_model_id: "deepseek/deepseek-v4-pro-0501",
          cost: { input: 1.5, output: 4.0 },
        },
      },
    },
  };

  const lookup = modelPriceIndex(catalog);
  const officialFlash = { input: 0.15, output: 0.6, reasoning: 0.6, cache_read: 0.003 };
  const officialPro = { input: 0.66, output: 1.98, reasoning: 1.98, cache_read: 0.022 };
  assert.deepEqual(lookup("deepseek-ai/DeepSeek-V4.1-Flash"), officialFlash);
  assert.deepEqual(lookup("deepseek/deepseek-v4.1-flash"), officialFlash);
  assert.deepEqual(lookup("deepseek-v4.1-flash"), officialFlash);
  assert.deepEqual(lookup("provider-6/deepseek-ai/DeepSeek-V4.1-Flash"), officialFlash);
  assert.deepEqual(lookup("deepseek-ai/DeepSeek-V4-Pro"), officialPro);
  assert.deepEqual(lookup("deepseek/deepseek-v4-pro"), officialPro);
  // Dated / channel variants without an official price (including ones with conflicting reseller quotes
  // like DeepSeek-V4.1-Flash-1017) fall back to the base model's official rate.
  assert.deepEqual(lookup("DeepSeek-V4.1-Flash-1017"), officialFlash);
  assert.deepEqual(lookup("deepseek-ai/DeepSeek-V4.1-Flash-1017"), officialFlash);
  assert.deepEqual(lookup("deepseek/deepseek-v4.1-flash-1017"), officialFlash);
  assert.deepEqual(lookup("provider-6/deepseek-ai/DeepSeek-V4.1-Flash-1017"), officialFlash);
  assert.deepEqual(lookup("DeepSeek-V4.1-Flash-1017:free"), officialFlash);
  assert.deepEqual(lookup("deepseek-ai/DeepSeek-V4.1-Flash-2026-10-17"), officialFlash);
  assert.deepEqual(lookup("deepseek-ai/DeepSeek-V4.1-Flash-20261017"), officialFlash);
  assert.deepEqual(lookup("deepseek-ai/DeepSeek-V4.1-Flash-202610"), officialFlash);
  assert.deepEqual(lookup("deepseek/deepseek-v4-pro-0101"), officialPro);
  assert.deepEqual(lookup("deepseek-ai/DeepSeek-V4.1-Flash-preview-10-17"), officialFlash);
  // Distinct official SKU variants keep their own official rate (never overwritten by base).
  assert.deepEqual(lookup("deepseek-v4-flash-vision-exp"), { input: 0.25, output: 0.9, reasoning: 0.9, cache_read: 0.01 });
  // Non-date invalid suffixes (day 99) do not match date peeling.
  assert.equal(lookup("deepseek/deepseek-v4.1-flash-0999"), undefined);

  // Even if a single reseller quotes a dated alias, the official base rate still outranks it.
  const singleResellerDated = modelPriceIndex({
    deepseek: {
      models: {
        "deepseek-flash": {
          canonical_model_id: "deepseek/deepseek-v4.1-flash-1214",
          cost: officialFlash,
        },
      },
    },
    resellerOnly: {
      models: {
        "deepseek-ai/DeepSeek-V4.1-Flash-1017": {
          canonical_model_id: "deepseek/deepseek-v4.1-flash-1017",
          cost: { input: 0.99, output: 3.99 },
        },
      },
    },
  });
  assert.deepEqual(singleResellerDated("DeepSeek-V4.1-Flash-1017"), officialFlash);

  // When two dated official snapshots exist for the same undated base, pick the latest dated snapshot
  // for the undated base and unknown dates, while keeping each known official dated snapshot's own rate.
  const multiDate = modelPriceIndex({
    vendor: {
      models: {
        "m-old": { canonical_model_id: "vendor/model-x-2026-01-10", cost: { input: 3, output: 9 } },
        "m-new": { canonical_model_id: "vendor/model-x-2026-12-14", cost: { input: 1, output: 4 } },
      },
    },
  });
  assert.deepEqual(multiDate("vendor/model-x"), { input: 1, output: 4 });
  assert.deepEqual(multiDate("model-x"), { input: 1, output: 4 });
  assert.deepEqual(multiDate("vendor/model-x-2026-01-10"), { input: 3, output: 9 });
  assert.deepEqual(multiDate("vendor/model-x-2026-06-01"), { input: 1, output: 4 });
  assert.deepEqual(multiDate("vendor/model-x-latest"), { input: 1, output: 4 });
});

test("validateModelCost, normalizeModelCost, and configuredModelCost resolve explicit overrides cleanly", () => {
  assert.deepEqual(
    validateModelCost({ input: 0.15, output: "0.6", cache_read: 0.003, cache_write: "" }),
    { input: 0.15, output: 0.6, cache_read: 0.003 },
  );
  assert.equal(validateModelCost({}), undefined);
  assert.throws(() => validateModelCost({ input: -1 }), /non-negative/);
  assert.throws(() => validateModelCost("bad" as any), /must be an object/);
  assert.equal(normalizeModelCost({ input: NaN, output: -2 }), undefined);

  const providers = {
    "provider-6": {
      models: {
        "deepseek-ai/DeepSeek-V4.1-Flash": {
          cost: { input: 0.12, output: 0.48, cache_read: 0.002 },
        },
        alias: {
          localModel: "custom/private-model",
          cost: { input: 1, output: 2 },
        },
      },
    },
  };
  assert.deepEqual(
    configuredModelCost(providers, {
      provider: "provider-6",
      model: "provider-6/deepseek-ai/DeepSeek-V4.1-Flash/variant/high",
      modelId: "deepseek-ai/DeepSeek-V4.1-Flash",
    }),
    { input: 0.12, output: 0.48, cache_read: 0.002 },
  );
  // Dated variant inherits manual base-model override when the dated key has no explicit override.
  assert.deepEqual(
    configuredModelCost(providers, {
      provider: "provider-6",
      model: "provider-6/deepseek-ai/DeepSeek-V4.1-Flash-1017/variant/high",
      modelId: "DeepSeek-V4.1-Flash-1017",
    }),
    { input: 0.12, output: 0.48, cache_read: 0.002 },
  );
  assert.deepEqual(
    configuredModelCost(providers, {
      model: "user:provider-6/alias",
      modelId: "custom/private-model",
    }),
    { input: 1, output: 2 },
  );
  assert.equal(configuredModelCost(providers, { provider: "other", modelId: "x" }), undefined);
});
