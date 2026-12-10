import assert from "node:assert/strict";
import { test } from "node:test";
import { estimateCost, modelPriceIndex } from "../server/core/model-prices";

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
