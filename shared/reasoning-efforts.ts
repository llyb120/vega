export const REASONING_EFFORT_PRESETS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "niu-m",
] as const;

export type ReasoningEffortPreset = (typeof REASONING_EFFORT_PRESETS)[number];

const PRESET_ORDER = new Map<string, number>(
  REASONING_EFFORT_PRESETS.map((value, index) => [value, index]),
);
const FORBIDDEN_EFFORT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const EFFORT_TOKEN_RE = /^[a-zA-Z0-9_.:-]{1,64}$/;

export function isDeepseekFlashModel(modelId?: string | null): boolean {
  const id = String(modelId || "").toLowerCase();
  return id.includes("deepseek") && id.includes("flash");
}

export function effortLabel(effort: string): string {
  return effort === "niu-m" ? "Epic" : effort;
}

/**
 * Normalize a single reasoning effort token.
 * Accepts `"Epic"` (case-insensitive) as an alias for Vega's `"niu-m"` variant.
 * Returns `null` if empty or invalid.
 */
export function normalizeEffortToken(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const token = /^epic$/i.test(trimmed) ? "niu-m" : trimmed;
  if (!EFFORT_TOKEN_RE.test(token) || FORBIDDEN_EFFORT_KEYS.has(token)) return null;
  return token;
}

/**
 * Strictly validate `model.reasoningEfforts` on save/config load.
 * Throws a descriptive Error on invalid types or malformed tokens.
 */
export function validateReasoningEfforts(
  value: unknown,
  label = "model.reasoningEfforts",
): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new Error(`${label} 必须是字符串数组`);
  if (value.length > 32) throw new Error(`${label} 最多配置 32 个思考强度`);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    const token = normalizeEffortToken(item);
    if (!token) {
      throw new Error(
        `${label} 包含无效的思考强度「${String(item ?? "")}」（仅支持 1-64 位字母、数字、点、下划线、冒号和横线）`,
      );
    }
    if (seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out;
}

/** Non-throwing runtime normalizer for `model.reasoningEfforts`. */
export function normalizeReasoningEfforts(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    const token = normalizeEffortToken(item);
    if (!token || seen.has(token)) continue;
    seen.add(token);
    out.push(token);
  }
  return out;
}

/** Sort preset efforts in canonical low-to-high order while keeping custom tokens in insertion order. */
export function orderReasoningEfforts(efforts: readonly string[]): string[] {
  const normalized = normalizeReasoningEfforts(efforts);
  const presets = normalized
    .filter((item) => PRESET_ORDER.has(item))
    .sort((a, b) => PRESET_ORDER.get(a)! - PRESET_ORDER.get(b)!);
  const custom = normalized.filter((item) => !PRESET_ORDER.has(item));
  return [...presets, ...custom];
}

/** Convert an array of effort tokens into Vega's `model.variants` map shape. */
export function effortsToVariants(
  efforts: readonly string[],
): Record<string, { reasoningEffort: string }> {
  const out: Record<string, { reasoningEffort: string }> = {};
  for (const raw of efforts) {
    const token = normalizeEffortToken(raw);
    if (!token) continue;
    out[token] = { reasoningEffort: token === "niu-m" ? "max" : token };
  }
  return out;
}

export type EffectiveVariantsSource =
  | "catalog"
  | "manual_fallback"
  | "manual_override"
  | "none";

export type ResolvedModelVariants = {
  variants: Record<string, Record<string, any>>;
  source: EffectiveVariantsSource;
  override: boolean;
  hasCatalogVariants: boolean;
  catalogEfforts: string[];
  manualEfforts: string[];
};

function isPlainRecord(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Resolve effective model variants with interface-first precedence:
 * 1. When `reasoningEffortOverride === true`, manual `reasoningEfforts` overrides interface/catalog `variants`.
 * 2. Otherwise, non-empty interface/catalog `variants` takes precedence.
 * 3. When interface/catalog `variants` is missing or empty, manual `reasoningEfforts` is used.
 */
export function resolveEffectiveModelVariants(
  model: Record<string, any> | null | undefined,
): ResolvedModelVariants {
  const catalogVariants = isPlainRecord(model?.variants) ? model.variants : {};
  const catalogEfforts = Object.keys(catalogVariants);
  const hasCatalogVariants = catalogEfforts.length > 0;
  const override = model?.reasoningEffortOverride === true;
  const manualEfforts = normalizeReasoningEfforts(model?.reasoningEfforts);

  if (override) {
    return {
      variants: effortsToVariants(manualEfforts),
      source: "manual_override",
      override: true,
      hasCatalogVariants,
      catalogEfforts,
      manualEfforts,
    };
  }
  if (hasCatalogVariants) {
    return {
      variants: catalogVariants,
      source: "catalog",
      override: false,
      hasCatalogVariants: true,
      catalogEfforts,
      manualEfforts,
    };
  }
  if (manualEfforts.length > 0) {
    return {
      variants: effortsToVariants(manualEfforts),
      source: "manual_fallback",
      override: false,
      hasCatalogVariants: false,
      catalogEfforts: [],
      manualEfforts,
    };
  }
  return {
    variants: {},
    source: "none",
    override: false,
    hasCatalogVariants: false,
    catalogEfforts: [],
    manualEfforts: [],
  };
}

/** List effective variant keys for model selectors (preserving built-in DeepSeek Flash `Epic` unless manually overridden). */
export function listEffectiveVariantKeys(
  model: Record<string, any> | null | undefined,
  modelId?: string | null,
): string[] {
  const resolved = resolveEffectiveModelVariants(model);
  const keys = Object.keys(resolved.variants);
  if (!resolved.override && isDeepseekFlashModel(modelId) && !keys.includes("niu-m")) {
    keys.push("niu-m");
  }
  return keys;
}

/**
 * Merge live catalog/discovered models with persisted `provider.models` without leaking `contextSource`
 * while keeping interface-returned `variants` fresh on persisted models.
 */
export function mergeCatalogModels(
  catalogModels: Record<string, any> = {},
  savedModels: Record<string, any> = {},
): Record<string, any> {
  const out: Record<string, any> = { ...catalogModels, ...savedModels };
  for (const [key, dyn] of Object.entries(catalogModels)) {
    const saved = savedModels[key];
    if (!isPlainRecord(dyn) || !isPlainRecord(saved)) continue;
    const dynHasVariants = isPlainRecord(dyn.variants) && Object.keys(dyn.variants).length > 0;
    const savedHasVariants = isPlainRecord(saved.variants) && Object.keys(saved.variants).length > 0;
    if (dynHasVariants && (!savedHasVariants || saved.contextSource === "catalog")) {
      out[key] = {
        ...saved,
        variants: dyn.variants,
        ...(isPlainRecord(dyn.options) || isPlainRecord(saved.options)
          ? { options: { ...(isPlainRecord(dyn.options) ? dyn.options : {}), ...(isPlainRecord(saved.options) ? saved.options : {}) } }
          : {}),
      };
    }
  }
  return out;
}
