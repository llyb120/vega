export type ModelCostConfig = {
  input?: number;
  output?: number;
  cache_read?: number;
  cache_write?: number;
  reasoning?: number;
};

export const MODEL_COST_FIELDS = ["input", "output", "cache_read", "cache_write", "reasoning"] as const;
export type ModelCostField = (typeof MODEL_COST_FIELDS)[number];

const MODEL_COST_FIELD_SET = new Set<string>(MODEL_COST_FIELDS);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Validate an explicit model cost override object (`USD per 1M tokens`, same schema as models.dev `cost`).
 * Throws a descriptive Error when malformed; returns normalized object or `undefined` if empty.
 */
export function validateModelCost(value: unknown, label = "model.cost"): ModelCostConfig | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isPlainObject(value)) throw new Error(`${label} must be an object`);
  const out: ModelCostConfig = {};
  for (const [key, raw] of Object.entries(value)) {
    if (!MODEL_COST_FIELD_SET.has(key)) continue;
    if (raw === undefined || raw === null || raw === "") continue;
    const num = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() ? Number(raw.trim()) : NaN;
    if (!Number.isFinite(num) || num < 0) {
      throw new Error(`${label}.${key} must be a non-negative finite number (USD per 1M tokens)`);
    }
    out[key as ModelCostField] = num;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Non-throwing normalization for runtime lookup/backfill paths. */
export function normalizeModelCost(value: unknown): ModelCostConfig | undefined {
  if (!isPlainObject(value)) return undefined;
  const out: ModelCostConfig = {};
  for (const key of MODEL_COST_FIELDS) {
    const raw = value[key];
    if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
      out[key] = raw;
    }
  }
  return Object.keys(out).length ? out : undefined;
}
