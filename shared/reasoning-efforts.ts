import { applyObservedLimits, observeLimits } from "./directory-limits";
import { mergeOutputLimit, outputTokens } from "./output-limit";
import { keepOwnNameSource, observedName, syncCatalogName } from "./model-names";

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

/** Exact endpoint evidence is a ceiling, not an editable default. Weak observations
 * may fill gaps but cannot undo a stronger observed restriction for the same SKU. */
export type EffortCapability = {
  sku: string;
  source: "channel" | "catalog" | "family" | "unknown" | "conflict" | "unlisted-route";
  values: string[];
  disabled?: boolean;
  /** Per-config veto, never copied as capability from a sibling/alias. */
  manualOff?: "reasoning" | "effort";
};
export function configuredEffortBlock(row: Record<string,any>) : EffortCapability["manualOff"] {
  const prior = row.effortCapability as EffortCapability | undefined;
  // A negative created by discovery is not a user preference. A changed checkbox
  // on a row that was previously positive is; switching it back releases only the veto.
  if (row.reasoning === false && (!prior || prior.manualOff === "reasoning" || prior.values?.length && !prior.disabled))
    return "reasoning";
  if (row.options?.supportsReasoningEffort === false && (!prior || prior.manualOff === "effort" ||
      !prior.manualOff && prior.values?.length && !prior.disabled))
    return "effort";
  return undefined;
}
export function chooseEffortCapability(fresh: EffortCapability, previous?: EffortCapability): EffortCapability {
  if (fresh.source === "channel" || !previous || previous.sku !== fresh.sku) return fresh;
  if (previous.source === "channel") {
    if (fresh.source === "conflict") return {...previous,values:[]};
    // A lean/outage refresh cannot widen a known channel capability. A newly
    // observed exact-directory restriction may narrow it until the channel speaks again.
    if (fresh.source === "catalog") return { ...previous,
      values: previous.values.filter(v => fresh.values.includes(v)),
      ...(fresh.disabled ? {disabled:true} : {}) };
    return previous;
  }
  if (fresh.source === "conflict") return fresh;
  if (previous.source === "conflict" && fresh.source === "unknown") return previous;
  if (previous.source === "catalog" && (fresh.source === "family" || fresh.source === "unknown")) return previous;
  return fresh;
}
export function privateModelRoute(row?: Record<string,any>) {
  return Boolean(row && [row,row.options].some(o => o && (o.baseURL || o.baseUrl || o.apiKey || Object.keys(o.headers || {}).length)));
}
/** Changing the actual connection also changes the identity of these observations.
 * Preserve user-entered effort names/override and unrelated per-model options. */
export function forgetEffortCapability(model: Record<string,any>) {
  if (!model.effortCapability) return;
  const manualOff = configuredEffortBlock(model);
  delete model.effortCapability;
  delete model.variants;
  delete model.reasoning;
  if (model.options) {
    model.options = { ...model.options };
    delete model.options.supportsReasoningEffort;
    delete model.options.supportsThinkingToggle;
    delete model.options.requiresReasoningContentOnAssistantMessages;
  }
  if (manualOff === "reasoning") model.reasoning = false;
  if (manualOff === "effort") model.options = {...model.options,supportsReasoningEffort:false};
}
export function applyEffortCapability(model: Record<string, any>, cap: EffortCapability, manualOff?: EffortCapability["manualOff"]) {
  const values = cap.disabled ? [] : normalizeReasoningEfforts(cap.values)
    .filter(value => model.options?.supportsThinkingToggle !== false || !["none","off"].includes(value));
  model.effortCapability = {...cap,values};
  if (manualOff) model.effortCapability.manualOff = manualOff;
  else delete model.effortCapability.manualOff;
  if (manualOff) {
    delete model.variants;
    if (manualOff === "reasoning") model.reasoning = false;
    model.options = {...model.options,supportsReasoningEffort:false};
    return;
  }
  if (cap.source === "unknown") { delete model.variants; return; }
  const options = { ...model.options, supportsReasoningEffort: values.length > 0 };
  if (options.reasoningEffort && !values.includes(options.reasoningEffort)) delete options.reasoningEffort;
  if (options.reasoning_effort && !values.includes(options.reasoning_effort)) delete options.reasoning_effort;
  model.options = options;
  if (values.length) { model.reasoning = true; model.variants = effortsToVariants(values); }
  else { delete model.variants; if (cap.disabled) model.reasoning = false; }
}
// In scoped Eco rows the wire tier must satisfy BOTH the real SKU's evidence
// and the local model's explicit policy. Legacy/unrelated models remain unchanged.
function protocolEffort(key: unknown) {
  const value = normalizeEffortToken(key);
  return value === "niu-m" ? "max" : value;
}
function observedEffortPermitted(model: Record<string,any> | null | undefined, key: string) {
  const cap = model?.effortCapability as EffortCapability | undefined;
  if (!cap) return true;
  const value = protocolEffort(key);
  if (!value || cap.manualOff || cap.disabled) return false;
  if (cap.source === "unknown") {
    // No evidence is not a denial of a deliberately configured custom model.
    // Provider-wide defaults and names alone must not invent an effort.
    const options = model?.options;
    const explicit = [...normalizeReasoningEfforts(model?.reasoningEfforts),
      options?.reasoningEffort, options?.reasoning_effort, options?.reasoning?.effort];
    return explicit.some(e => protocolEffort(e) === value);
  }
  return Array.isArray(cap.values) && cap.values.some(e => protocolEffort(e) === value);
}
export function effortPermitted(model: Record<string,any> | null | undefined, key:string) {
  if (!observedEffortPermitted(model,key)) return false;
  return !model?.effortCapability || !model.reasoningEffortOverride ||
    normalizeReasoningEfforts(model.reasoningEfforts).some(e => protocolEffort(e) === protocolEffort(key));
}
export function supportsImplicitEpic(model: Record<string,any>|null|undefined, id?:string|null) {
  const cap = model?.effortCapability as EffortCapability | undefined;
  return !model?.reasoningEffortOverride && isDeepseekFlashModel(id) && (!cap ||
    cap.source !== "unknown" && effortPermitted(model,"niu-m") &&
    model?.reasoning !== false && model?.options?.supportsReasoningEffort !== false);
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

function normalizeCatalogVariantsMap(
  rawVariants: Record<string, any>,
): { variants: Record<string, Record<string, any>>; efforts: string[] } {
  const byToken = new Map<string, Record<string, any>>();
  const extras: string[] = [];
  for (const [rawKey, rawCfg] of Object.entries(rawVariants)) {
    const cfg = isPlainRecord(rawCfg) ? rawCfg : {};
    const token = normalizeEffortToken(rawKey);
    if (token) {
      if (!byToken.has(token)) {
        byToken.set(token, token === "niu-m" && !cfg.reasoningEffort ? { ...cfg, reasoningEffort: "max" } : cfg);
      }
    } else if (rawKey && !FORBIDDEN_EFFORT_KEYS.has(rawKey) && !byToken.has(rawKey)) {
      byToken.set(rawKey, cfg);
      extras.push(rawKey);
    }
  }
  const orderedTokens = orderReasoningEfforts([...byToken.keys()].filter((k) => !extras.includes(k)));
  const finalKeys = [...orderedTokens, ...extras];
  const variants: Record<string, Record<string, any>> = {};
  for (const key of finalKeys) {
    variants[key] = byToken.get(key)!;
  }
  return { variants, efforts: finalKeys };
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
  const rawCatalogVariants = Object.fromEntries(Object.entries(isPlainRecord(model?.variants) ? model.variants : {}).filter(([key]) => observedEffortPermitted(model,key)));
  const normalizedCatalog = normalizeCatalogVariantsMap(rawCatalogVariants);
  const catalogVariants = normalizedCatalog.variants;
  const catalogEfforts = normalizedCatalog.efforts;
  const hasCatalogVariants = catalogEfforts.length > 0;
  const override = model?.reasoningEffortOverride === true;
  const manualEfforts = orderReasoningEfforts(normalizeReasoningEfforts(model?.reasoningEfforts));

  if (override) {
    return {
      variants: effortsToVariants(manualEfforts.filter(key => effortPermitted(model,key))),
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
      variants: effortsToVariants(manualEfforts.filter(key => effortPermitted(model,key))),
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
  const keys = [...Object.keys(resolved.variants)];
  if (supportsImplicitEpic(model, modelId) && !keys.includes("niu-m")) {
    keys.push("niu-m");
  }
  return keys;
}

function mergeSingleCatalogAndSavedModel(
  dyn: Record<string, any>,
  saved: Record<string, any>,
  source: "raw" | "discovery",
  label: unknown,
  key: string,
): Record<string, any> {
  const dynHasVariants = isPlainRecord(dyn.variants) && Object.keys(dyn.variants).length > 0;
  const savedHasVariants = isPlainRecord(saved.variants) && Object.keys(saved.variants).length > 0;
  const hasExplicitSavedContext =
    saved.contextSource !== "catalog" &&
    Boolean(saved.limit?.context || saved.contextWindow);
  const merged: Record<string, any> = {
    ...dyn,
    ...saved,
    ...(isPlainRecord(dyn.limit) || isPlainRecord(saved.limit)
      ? {
          limit: {
            ...(isPlainRecord(dyn.limit) ? dyn.limit : {}),
            ...(isPlainRecord(saved.limit) ? saved.limit : {}),
          },
        }
      : {}),
    ...(isPlainRecord(dyn.options) || isPlainRecord(saved.options)
      ? {
          options: {
            ...(isPlainRecord(dyn.options) ? dyn.options : {}),
            ...(isPlainRecord(saved.options) ? saved.options : {}),
          },
        }
      : {}),
  };
  const historicalChannel = saved.channelLimits || outputTokens(saved.providerOutputCap) || outputTokens(saved.providerContextCap);
  const legacyLiveChannel = {
    context: outputTokens(dyn.providerContextCap),
    output: outputTokens(dyn.providerOutputCap),
  };
  if (dyn.directoryLimits !== undefined || dyn.channelLimits !== undefined) {
    applyObservedLimits(merged, saved, {
      ...observeLimits(dyn),
      ...(dyn.channelLimits === undefined && historicalChannel ? { channelLimits: legacyLiveChannel } : {}),
    });
  } else {
    mergeOutputLimit(merged, dyn, saved, source === "discovery");
    if (historicalChannel) applyObservedLimits(merged, saved, { channelLimits: legacyLiveChannel });
  }
  if (dyn.directoryLimits === undefined && hasExplicitSavedContext && saved.contextSource === undefined) {
    delete merged.contextSource;
  }
  if (dynHasVariants && (source === "discovery" || !savedHasVariants || saved.contextSource === "catalog")) {
    merged.variants = dyn.variants;
  }
  const actualId = String(saved.localModel || dyn.localModel || key);
  const remapped = !!dyn.effortCapability && dyn.effortCapability.sku !== actualId;
  if (remapped || dyn.effortCapability && privateModelRoute(saved)) {
    // The provider's default /models did not probe the per-model route.
    forgetEffortCapability(merged);
    const own = {...saved};
    if (own.effortCapability && (privateModelRoute(saved) || own.effortCapability.sku !== actualId))
      forgetEffortCapability(own);
    // Don't copy protocol flags or default effort from the discovery key to a different requested SKU.
    for (const k of ["options","variants","reasoning","effortCapability"]) {
      if (Object.hasOwn(own,k)) merged[k]=own[k]; else delete merged[k];
    }
    if (remapped && !own.effortCapability && !privateModelRoute(saved)) delete merged.variants;
  } else if (dyn.effortCapability) {
    const observed = chooseEffortCapability(dyn.effortCapability,saved.effortCapability);
    // A manual restriction on a previously unobserved model is never lifted by its sibling.
    applyEffortCapability(merged, observed, configuredEffortBlock(saved));
  }
  // Discovery already merged any local alias; never treat that alias as the directory label.
  return syncCatalogName(merged, saved, label);
}

/**
 * Merge live catalog/discovered models with persisted `provider.models` without leaking `contextSource`,
 * matching case-insensitively to prevent duplicate case-variant entries while preserving user custom fields
 * and keeping interface-returned `variants` fresh on persisted models.
 */
export function mergeCatalogModels(
  catalogModels: Record<string, any> = {},
  savedModels: Record<string, any> = {},
  source: "raw" | "discovery" = "raw",
  observedNames?: Record<string, string>,
): Record<string, any> {
  const label = (id: string, row: Record<string, any>) => observedNames === undefined
    ? (source === "discovery" ? row.catalogName : row.name) : observedName(observedNames, id);
  const savedByLower = new Map<string, string>();
  for (const savedKey of Object.keys(savedModels)) {
    const lower = savedKey.toLowerCase();
    if (!savedByLower.has(lower)) savedByLower.set(lower, savedKey);
  }
  const out: Record<string, any> = {};
  const matchedCatalogBySaved = new Map<string, Record<string, any>>();
  for (const [catKey, dyn] of Object.entries(catalogModels)) {
    if (Object.prototype.hasOwnProperty.call(savedModels, catKey)) {
      if (isPlainRecord(dyn)) matchedCatalogBySaved.set(catKey, dyn);
      continue;
    }
    const ciSavedKey = savedByLower.get(catKey.toLowerCase());
    // Token limits and ceilings are bound to an exact routable ID. A case sibling
    // can be a different SKU; do not transfer its observation to the stored ID.
    if (ciSavedKey && dyn?.directoryLimits === undefined && dyn?.channelLimits === undefined && dyn?.effortCapability === undefined &&
        !Object.prototype.hasOwnProperty.call(catalogModels, ciSavedKey)) {
      if (isPlainRecord(dyn) && !matchedCatalogBySaved.has(ciSavedKey)) {
        matchedCatalogBySaved.set(ciSavedKey, dyn);
      }
      continue;
    }
    out[catKey] = source === "raw" && isPlainRecord(dyn) ? syncCatalogName(dyn, undefined, label(catKey, dyn)) : dyn;
  }
  for (const [savedKey, saved] of Object.entries(savedModels)) {
    const dyn = matchedCatalogBySaved.get(savedKey);
    if (dyn && isPlainRecord(saved)) {
      out[savedKey] = mergeSingleCatalogAndSavedModel(dyn, saved, source, label(savedKey, dyn), savedKey);
    } else {
      out[savedKey] = saved;
    }
  }
  return out;
}

const KNOWN_VENDOR_PREFIX_RE =
  /^(?:openai|anthropic|deepseek|deepseek-ai|google|xai|x-ai|zhipuai|zai|z-ai|thudm|moonshotai|moonshotai-cn|moonshot|kimi|alibaba|alibaba-cn|qwen|minimax|minimax-cn|minimaxai)\/(.+)$/i;

/** Strip trailing date snapshot suffix (`-YYYY-MM-DD`, `-YYYYMMDD`, `-YYMMDD`, `-MMDD`). */
export function stripDateSnapshotSuffix(id: string): string | null {
  const m10 = /^(.+)-(20\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.exec(id);
  if (m10) return m10[1];
  const m8 = /^(.+)-(20\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])$/.exec(id);
  if (m8) return m8[1];
  const m6 = /^(.+)-(2\d|3\d)(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])$/.exec(id);
  if (m6) return m6[1];
  const m4 = /^(.+)-(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])$/.exec(id);
  if (m4) return m4[1];
  return null;
}

function isDatedOrLatestModelId(id: string): boolean {
  return (
    stripDateSnapshotSuffix(id) !== null ||
    (id.length > 7 && id.toLowerCase().endsWith("-latest"))
  );
}

function canonicalProviderModelKey(id: string): string {
  const unprefixed = KNOWN_VENDOR_PREFIX_RE.exec(id)?.[1] ?? id;
  const base =
    unprefixed.length > 7 && unprefixed.toLowerCase().endsWith("-latest")
      ? unprefixed.slice(0, -7)
      : (stripDateSnapshotSuffix(unprefixed) ?? unprefixed);
  return base.toLowerCase().replace(/[_.]/g, "-");
}

function normalizeModelDisplayName(name: string): string {
  return String(name || "")
    .toLowerCase()
    .replace(/[-_\s]+/g, " ")
    .trim();
}

function explicitHumanModelName(id: string, model: Record<string, any>): string | null {
  const raw = typeof model?.name === "string" ? model.name.trim() : "";
  if (!raw || raw.toLowerCase() === id.toLowerCase()) return null;
  return raw;
}

function backfillDuplicateModelFields(
  winner: Record<string, any>,
  loser: Record<string, any>,
): Record<string, any> {
  const next: Record<string, any> = { ...loser, ...winner };
  if (isPlainRecord(loser.limit) || isPlainRecord(winner.limit)) {
    next.limit = {
      ...(isPlainRecord(loser.limit) ? loser.limit : {}),
      ...(isPlainRecord(winner.limit) ? winner.limit : {}),
    };
  }
  if (isPlainRecord(loser.options) || isPlainRecord(winner.options)) {
    next.options = {
      ...(isPlainRecord(loser.options) ? loser.options : {}),
      ...(isPlainRecord(winner.options) ? winner.options : {}),
    };
  }
  if (
    (!isPlainRecord(winner.variants) || !Object.keys(winner.variants).length) &&
    isPlainRecord(loser.variants) &&
    Object.keys(loser.variants).length > 0 &&
    winner.reasoning !== false &&
    winner.options?.supportsReasoningEffort !== false
  ) {
    next.variants = loser.variants;
  }
  const winHasManualContext =
    winner.contextSource !== "catalog" &&
    Boolean(winner.limit?.context || winner.contextWindow);
  if (winHasManualContext && winner.contextSource === undefined) {
    delete next.contextSource;
  }
  // A snapshot or a prefixed duplicate cannot lift an exact restriction or change the route.
  if (winner.effortCapability || loser.effortCapability) {
    for (const key of ["api","localModel","baseURL","apiKey","headers","options","reasoning","variants","effortCapability","reasoningEfforts","reasoningEffortOverride"]) {
      if (Object.hasOwn(winner,key)) next[key]=winner[key]; else delete next[key];
    }
  }
  // Snapshot-specific caps and manual settings belong only to their exact ID.
  for (const key of ["limit", "maxOutputTokens", "contextWindow", "providerContextCap", "contextSource", "directoryLimits", "channelLimits", "providerOutputCap", "outputSource", "outputBudget", "catalogOutput"])
    if (!Object.hasOwn(winner, key)) delete next[key];
  if (winner.limit) next.limit = { ...winner.limit };
  if (!Object.hasOwn(winner, "name") && loser.nameSource === "manual") delete next.name;
  return keepOwnNameSource(next, winner);
}

/**
 * Deduplicate same-provider rolling aliases vs date-snapshot / vendor-prefixed / case-variant duplicates
 * (e.g. `deepseek-v4.1-flash` + `deepseek-v4.1-flash-1214` both named `DeepSeek V4.1 Flash 1214`)
 * while keeping genuinely distinct models/tiers and preserving user custom overrides & active selections.
 */
export function dedupeProviderModels(
  models: Record<string, any> = {},
  opts?: { selectedIds?: ReadonlySet<string> },
): Record<string, any> {
  const selectedIds = opts?.selectedIds;
  const hasUserCustomization = (m: Record<string, any>) =>
    Boolean(
      m.outputSource === "manual" ||
        m.reasoningEffortOverride ||
        normalizeReasoningEfforts(m.reasoningEfforts).length > 0 ||
        (isPlainRecord(m.cost) && Object.keys(m.cost).length > 0) ||
        (m.contextSource !== "catalog" && (m.limit?.context || m.contextWindow)),
    );
  const scoreEntry = (id: string, m: Record<string, any>): number[] => [
    selectedIds?.has(id) ? 1 : 0,
    hasUserCustomization(m) ? 1 : 0,
    m.localModel ? 0 : 1,
    explicitHumanModelName(id, m) ? 1 : 0,
    isDatedOrLatestModelId(id) ? 0 : 1,
    id.includes("/") ? 0 : 1,
    isPlainRecord(m.variants) ? Object.keys(m.variants).length : 0,
    Number(m.limit?.output || m.maxOutputTokens || 0),
  ];
  const isBetterScore = (a: number[], b: number[]): boolean => {
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return a[i] > b[i];
    }
    return false;
  };
  const areDuplicates = (
    idA: string,
    mA: Record<string, any>,
    idB: string,
    mB: Record<string, any>,
  ): boolean => {
    if (idA === "codebuddy" || idA === "workbuddy" || idB === "codebuddy" || idB === "workbuddy") {
      return false;
    }
    if (selectedIds?.has(idA) && selectedIds?.has(idB)) {
      return false;
    }
    if (idA.toLowerCase() === idB.toLowerCase()) return true;
    const ctxA = Number(mA.limit?.context || mA.contextWindow || 200000);
    const ctxB = Number(mB.limit?.context || mB.contextWindow || 200000);
    const dispA = normalizeModelDisplayName(mA.name || idA);
    const dispB = normalizeModelDisplayName(mB.name || idB);
    if ((mA.localModel === idB || mB.localModel === idA) && ctxA === ctxB && dispA === dispB) {
      return true;
    }
    if (canonicalProviderModelKey(idA) !== canonicalProviderModelKey(idB)) {
      return false;
    }
    const humanA = explicitHumanModelName(idA, mA);
    const humanB = explicitHumanModelName(idB, mB);
    if (humanA && humanB) {
      return normalizeModelDisplayName(humanA) === normalizeModelDisplayName(humanB);
    }
    if (Boolean(humanA) !== Boolean(humanB)) {
      return isDatedOrLatestModelId(idA) !== isDatedOrLatestModelId(idB);
    }
    return false;
  };

  const kept: Array<{ id: string; model: Record<string, any> }> = [];
  for (const [id, rawModel] of Object.entries(models)) {
    const model = isPlainRecord(rawModel) ? rawModel : {};
    const hitIndex = kept.findIndex((entry) => areDuplicates(entry.id, entry.model, id, model));
    if (hitIndex < 0) {
      kept.push({ id, model });
      continue;
    }
    const existing = kept[hitIndex];
    if (isBetterScore(scoreEntry(id, model), scoreEntry(existing.id, existing.model))) {
      kept[hitIndex] = {
        id,
        model: backfillDuplicateModelFields(model, existing.model),
      };
    } else {
      kept[hitIndex] = {
        id: existing.id,
        model: backfillDuplicateModelFields(existing.model, model),
      };
    }
  }
  return Object.fromEntries(kept.map((entry) => [entry.id, entry.model]));
}
