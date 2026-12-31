import type { Obj } from "./util";
import { modelOutput } from "../../shared/output-limit";
import { assert, expand, httpURL, object, clone } from "./util";
import { validateMcpServer } from "../../shared/mcp-config";
import { modelContext, validateChatContextBudget, validateContextRules } from "../../shared/context-rules";
import { normalizeModelCost, validateModelCost } from "../../shared/model-cost";
import { effortPermitted, resolveEffectiveModelVariants, supportsImplicitEpic, validateReasoningEfforts } from "../../shared/reasoning-efforts";
import {
  SCHEDULER_SCENE_KEYS,
  isRetiredDeliveryReviewScene,
  isPersonalAllowedProtocol,
  isUserScopedSelection,
  resolveEffectiveProtocol,
  stripUserPrefix,
  type ProviderScope,
  type SceneKey,
} from "../../shared/user-config";
export type SchedulerConfig = {
  /** Site-wide max concurrently running employee tasks. Default 3. */
  globalSlots?: number;
  /** Per-employee max concurrently running tasks. Default 3. */
  perEmployeeSlots?: number;
};
export type PhaseBudgetRole = "code_agent" | "browser_agent" | "ui_polish_agent";
export type PhaseBudgetOverride = {
  /** Initial soft wall-clock checkpoint duration in ms (default 20 min; 0 disables). */
  checkpointDurationMs?: number;
  /** Initial soft effective-token checkpoint threshold (default 1.5M; 0 disables). */
  checkpointEffectiveTokens?: number;
  /** Soft token floor when provider cache-read ratio is below 10% (default 3.5M). */
  uncachedCheckpointTokens?: number;
  /** Wall-clock extension step when progress is healthy (default 10 min). */
  extendDurationMs?: number;
  /** Effective-token extension step when progress is healthy (default 1.0M). */
  extendEffectiveTokens?: number;
  /** Max auto-extensions (default 0 = unlimited while progress stays healthy; positive caps count). */
  maxExtensions?: number;
  /** Effective tokens spent without a milestone before triggering a stall nudge (default 250K; 0 disables). */
  stagnantEffectiveTokens?: number;
  /** Minimum recent milestone rate [0,1] required to qualify for healthy budget auto-extension (default 0.25). */
  minHealthyMilestoneRate?: number;
  /** Minimum 20-turn milestone rate [0,1] below which low-progress stall nudges fire (default 0.15). */
  minStallMilestoneRate?: number;
  /** Weight applied to cacheRead tokens when computing effective tokens [0,1] (default 0.1). */
  cacheReadWeight?: number;
};
export type PhaseBudgetsConfig = PhaseBudgetOverride & {
  roles?: Partial<Record<PhaseBudgetRole, PhaseBudgetOverride>>;
};
export type ResolvedPhaseBudget = Required<PhaseBudgetOverride>;
export const PHASE_BUDGET_ROLES: readonly PhaseBudgetRole[] = ["code_agent", "browser_agent", "ui_polish_agent"] as const;
export const DEFAULT_PHASE_BUDGET: Readonly<ResolvedPhaseBudget> = Object.freeze({
  checkpointDurationMs: 20 * 60_000,
  checkpointEffectiveTokens: 1_500_000,
  uncachedCheckpointTokens: 3_500_000,
  extendDurationMs: 10 * 60_000,
  extendEffectiveTokens: 1_000_000,
  maxExtensions: 0,
  stagnantEffectiveTokens: 250_000,
  minHealthyMilestoneRate: 0.25,
  minStallMilestoneRate: 0.15,
  cacheReadWeight: 0.1,
});
export type SceneModelRow = string | { model: string };
export type SceneModelSelection = { model: string };
export type Config = {
  model: string;
  provider: Record<string, Obj>;
  scenes?: Record<string, SceneModelRow[]>;
  systemPrompt?: string;
  contextMode?: string;
  mcp?: Record<string, Obj>;
  skills?: Obj[];
  employeeId?: string;
  skillsDirectory?: string;
  scheduler?: SchedulerConfig;
  phaseBudgets?: PhaseBudgetsConfig;
  codingExecutor?: "model" | "codex" | "antigravity";
  /** ACP context compression budget in tokens for employee chat sessions (default 128_000). */
  chatContextBudget?: number;
};
export type EffectiveConfig = Config & {
  _userId?: string;
  _systemProviders?: Record<string, Obj>;
  _userProviders?: Record<string, Obj>;
  _sceneOrigin?: Record<SceneKey, "inherit" | "override">;
};
export const DEFAULT_GLOBAL_SLOTS = 3;
export const DEFAULT_PER_EMPLOYEE_SLOTS = 3;
/** ACP is the only mode; the historical auto setting normalizes to it. */
export function resolveContextMode(_config?: { contextMode?: string } | null): "acp" {
  return "acp";
}
/** Clamp scheduler slot settings; invalid values fall back to defaults. */
export function schedulerLimits(config: { scheduler?: SchedulerConfig } | null | undefined) {
  const clamp = (value: unknown, fallback: number) => {
    const n = Number(value);
    return Number.isInteger(n) && n >= 1 && n <= 64 ? n : fallback;
  };
  return {
    global: clamp(config?.scheduler?.globalSlots, DEFAULT_GLOBAL_SLOTS),
    perEmployee: clamp(config?.scheduler?.perEmployeeSlots, DEFAULT_PER_EMPLOYEE_SLOTS),
  };
}

const PHASE_BUDGET_NON_NEG_KEYS = [
  "checkpointDurationMs",
  "checkpointEffectiveTokens",
  "uncachedCheckpointTokens",
  "extendDurationMs",
  "extendEffectiveTokens",
  "stagnantEffectiveTokens",
] as const;

const PHASE_BUDGET_RATIO_KEYS = [
  "minHealthyMilestoneRate",
  "minStallMilestoneRate",
  "cacheReadWeight",
] as const;

function pickPhaseBudgetOverride(raw: unknown): PhaseBudgetOverride {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const src = raw as Record<string, unknown>;
  const out: PhaseBudgetOverride = {};
  for (const key of PHASE_BUDGET_NON_NEG_KEYS) {
    if (src[key] === undefined) continue;
    const n = Number(src[key]);
    if (Number.isFinite(n) && n >= 0) out[key] = Math.round(n);
  }
  if (src.maxExtensions !== undefined) {
    const n = Number(src.maxExtensions);
    if (Number.isInteger(n) && n >= 0) out.maxExtensions = n;
  }
  for (const key of PHASE_BUDGET_RATIO_KEYS) {
    if (src[key] === undefined) continue;
    const n = Number(src[key]);
    if (Number.isFinite(n) && n >= 0 && n <= 1) out[key] = n;
  }
  return out;
}

/** Validate a `Config.phaseBudgets` object (throws descriptive assertion errors on malformed fields). */
export function validatePhaseBudgets(value: unknown) {
  if (value === undefined) return;
  assert(value && typeof value === "object" && !Array.isArray(value), "phaseBudgets must be an object");
  const checkOverride = (obj: unknown, prefix: string) => {
    assert(obj && typeof obj === "object" && !Array.isArray(obj), `${prefix} must be an object`);
    const rec = obj as Record<string, unknown>;
    for (const key of PHASE_BUDGET_NON_NEG_KEYS) {
      if (rec[key] === undefined) continue;
      assert(typeof rec[key] === "number" && Number.isFinite(rec[key]) && (rec[key] as number) >= 0, `${prefix}.${key} must be a non-negative number`);
    }
    if (rec.maxExtensions !== undefined) {
      assert(
        typeof rec.maxExtensions === "number" && Number.isInteger(rec.maxExtensions) && rec.maxExtensions >= 0,
        `${prefix}.maxExtensions must be a non-negative integer`,
      );
    }
    for (const key of PHASE_BUDGET_RATIO_KEYS) {
      if (rec[key] === undefined) continue;
      assert(
        typeof rec[key] === "number" && Number.isFinite(rec[key]) && (rec[key] as number) >= 0 && (rec[key] as number) <= 1,
        `${prefix}.${key} must be a number between 0 and 1`,
      );
    }
  };
  checkOverride(value, "phaseBudgets");
  const roles = (value as Record<string, unknown>).roles;
  if (roles !== undefined) {
    assert(roles && typeof roles === "object" && !Array.isArray(roles), "phaseBudgets.roles must be an object");
    for (const [role, override] of Object.entries(roles as Record<string, unknown>)) {
      assert((PHASE_BUDGET_ROLES as readonly string[]).includes(role), `Invalid phaseBudgets role: ${role}`);
      if (override !== undefined) checkOverride(override, `phaseBudgets.roles.${role}`);
    }
  }
}

/** Normalize and preserve valid `phaseBudgets` settings for config load/save pipelines. */
export function normalizePhaseBudgets(value: unknown): PhaseBudgetsConfig | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const base = pickPhaseBudgetOverride(value);
  const rawRoles = (value as Record<string, unknown>).roles;
  let roles: Partial<Record<PhaseBudgetRole, PhaseBudgetOverride>> | undefined;
  if (rawRoles && typeof rawRoles === "object" && !Array.isArray(rawRoles)) {
    const cleaned: Partial<Record<PhaseBudgetRole, PhaseBudgetOverride>> = {};
    for (const role of PHASE_BUDGET_ROLES) {
      const ov = pickPhaseBudgetOverride((rawRoles as Record<string, unknown>)[role]);
      if (Object.keys(ov).length) cleaned[role] = ov;
    }
    if (Object.keys(cleaned).length) roles = cleaned;
  }
  const merged: PhaseBudgetsConfig = { ...base, ...(roles ? { roles } : {}) };
  return Object.keys(merged).length ? merged : undefined;
}

/** Resolve effective phase budget thresholds for a specialist role (defaults <- top-level <- role override). */
export function resolvePhaseBudget(
  config: { phaseBudgets?: PhaseBudgetsConfig } | null | undefined,
  role?: PhaseBudgetRole | "planner" | "verifier",
): ResolvedPhaseBudget {
  const root = pickPhaseBudgetOverride(config?.phaseBudgets);
  const budgetRole: PhaseBudgetRole | undefined = role === "planner" || role === "verifier" ? "code_agent" : role;
  const roleOverride = budgetRole ? pickPhaseBudgetOverride(config?.phaseBudgets?.roles?.[budgetRole]) : {};
  return {
    ...DEFAULT_PHASE_BUDGET,
    ...root,
    ...roleOverride,
  };
}
export type Model = {
  selection: string;
  providerScope?: ProviderScope;
  providerUserId?: string;
  provider: string;
  preset?: string;
  id: string;
  api: string;
  baseURL: string;
  apiKey: string;
  headers: Record<string, string>;
  contextWindow: number;
  maxOutputTokens: number;
  supportsImages: boolean;
  supportsVideo?: boolean;
  reasoning?: boolean;
  localAuth?: string;
  opencodeGateway?: boolean;
  autoRoute?: boolean;
  cost?: Obj;
  trustReportedCost?: boolean;
  options: Obj;
};

/**
 * OpenCode gateways (Zen / Go) require `x-opencode-session` per request; missing it returns HTTP 400.
 * Match only explicit OpenCode presets or `opencode.ai` hosts so unrelated proxies are not misclassified.
 */
export function isOpencodeGateway(provider: Obj, baseURL: string) {
  if (provider?.preset === "opencode" || provider?.preset === "opencode-go")
    return true;
  try {
    const host = new URL(baseURL).hostname.toLowerCase();
    return host === "opencode.ai" || host.endsWith(".opencode.ai");
  } catch {
    return false;
  }
}

/**
 * Resolve custom HTTP headers by merging scopes key-by-key (`model` > `provider`).
 * Values expand `{env:NAME}`, numbers/booleans serialize to literal text, and `null` removes inherited headers.
 */
export function resolveHeaders(
  provider: Obj,
  model?: Obj,
  variant?: string,
  opts?: { allowEnvExpand?: boolean },
): Record<string, string> {
  const allowEnvExpand = opts?.allowEnvExpand !== false;
  const headers: Record<string, string> = {};
  for (const scope of [
    provider?.headers,
    provider?.options?.headers,
    model?.options?.headers,
    variant
      ? (model?.variants?.[variant]?.headers ??
          resolveEffectiveModelVariants(model).variants[variant]?.headers)
      : undefined,
    model?.headers,
  ]) {
    if (!scope || typeof scope !== "object" || Array.isArray(scope)) continue;
    for (const [k, v] of Object.entries(scope)) {
      if (v === null) {
        delete headers[k];
        continue;
      }
      if (v === undefined) continue;
      if (typeof v === "boolean" || typeof v === "number") {
        headers[k] = String(v);
        continue;
      }
      assert(
        typeof v === "string" && !/[\r\n]/.test(v),
        "Invalid provider headers",
      );
      headers[k] = allowEnvExpand ? expand(v) : v;
    }
  }
  return headers;
}
function mergeModelEntryRows(prev: Obj | undefined, next: Obj): Obj {
  if (!prev) return next;
  return {
    ...prev,
    ...next,
    ...(prev.limit || next.limit ? { limit: { ...object(prev.limit), ...object(next.limit) } } : {}),
    ...(prev.options || next.options ? { options: { ...object(prev.options), ...object(next.options) } } : {}),
    ...(prev.variants || next.variants ? { variants: { ...object(prev.variants), ...object(next.variants) } } : {}),
  };
}
export function modelEntries(models: Obj, prefix = ""): Record<string, Obj> {
  const result: Record<string, Obj> = {};
  for (const [key, v] of Object.entries(models || {})) {
    const row = object(v);
    if (
      !Object.keys(row).length ||
      [
        "name",
        "api",
        "reasoning",
        "modalities",
        "limit",
        "options",
        "variants",
        "effortCapability",
        "reasoningEfforts",
        "reasoningEffortOverride",
        "contextWindow",
        "contextSource",
        "maxOutputTokens",
        "outputSource",
        "directoryLimits",
        "channelLimits",
        "providerContextCap",
        "providerOutputCap",
        "nameSource",
        "catalogName",
        "supportsImages",
        "supportsVideo",
        "cost",
        "localModel",
      ].some((k) => k in row)
    )
      result[prefix + key] = mergeModelEntryRows(result[prefix + key], row);
    else {
      for (const [childKey, childRow] of Object.entries(modelEntries(row, prefix + key + "/"))) {
        result[childKey] = mergeModelEntryRows(result[childKey], childRow);
      }
    }
  }
  return result;
}
export const protocols = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "codebuddy",
];
export const providerProtocols = ["auto", "manual", ...protocols];

// Optional execution roles available in both system and personal scene pickers.
export const SCHEDULER_SCENES = SCHEDULER_SCENE_KEYS;
export const SCENE_KEYS = ["lightweight", "coding", "computer", "ui_polish", ...SCHEDULER_SCENES] as const;
export function isVisionRequiredScene(scene: string) {
  return scene === "computer" || scene === "ui_polish";
}
export function isDeepseekFlash(modelId: string) {
  const id = String(modelId || "").toLowerCase();
  return id.includes("deepseek") && id.includes("flash");
}
export function variantLabel(variant: string) {
  return variant === "niu-m" ? "Epic" : variant;
}
/** Normalize a scene row from a model string or legacy { model } object shape. */
export function sceneModelSelection(row: SceneModelRow | null | undefined, _scene?: string): SceneModelSelection | undefined {
  if (row == null) return;
  const model = typeof row === "string" ? row.trim() : String((row as any).model || "").trim();
  if (!model) return;
  return { model };
}
export function sceneModelRows(config: Config | { scenes?: Record<string, SceneModelRow[]> } | null | undefined, scene: string): SceneModelSelection[] {
  if (isRetiredDeliveryReviewScene(scene)) return [];
  const ids = config?.scenes?.[scene];
  return Array.isArray(ids) ? ids.map((row) => sceneModelSelection(row, scene)).filter((row): row is SceneModelSelection => !!row) : [];
}
export function mainExecutionModels(config: Config): string[] {
  const main = sceneModels(config, "scheduler_main");
  return main.length ? main : sceneModels(config, "lightweight");
}
export function sceneModels(config: Config, scene: string): string[] {
  // "coding" remains a historical scene / standalone expert role, not a separately
  // configurable model pool. Storage readers use sceneModelRows for the raw rows.
  if (scene === "coding") return mainExecutionModels(config);
  return sceneModelRows(config, scene).map((row) => row.model);
}
/**
 * Ordered candidate model selections for `ui_polish`:
 * 1) explicitly configured `scenes.ui_polish` models;
 * 2) fallback to main and lightweight models (filtered to image-capable at resolve time);
 * 3) fallback to `scenes.computer` models (always image-capable).
 */
export function uiPolishCandidateModels(config: Config): string[] {
  return [
    ...new Set([
      ...sceneModels(config, "ui_polish"),
      ...sceneModels(config, "scheduler_main"),
      ...sceneModels(config, "lightweight"),
      ...sceneModels(config, "computer"),
    ]),
  ];
}
/**
 * Resolve the primary image-capable model selection for `ui_polish`:
 * 1) explicitly configured `scenes.ui_polish[0]`;
 * 2) first main or lightweight model that supports images;
 * 3) `scenes.computer[0]`.
 */
export function uiPolishPrimaryModel(config: Config): string | undefined {
  const explicit = sceneModels(config, "ui_polish")[0];
  if (explicit) return explicit;
  for (const id of [...sceneModels(config, "scheduler_main"), ...sceneModels(config, "lightweight")]) {
    try {
      if (resolveModel(config, id).supportsImages) return id;
    } catch {
      // Dynamic/catalog-only models are checked again during catalog.resolve.
    }
  }
  return sceneModels(config, "computer")[0];
}
/** Resolve only the current configuration's ordered visual candidates. Catalog
 * metadata (including dynamic and personal providers) must prove image support;
 * this is not permission to introduce an unconfigured model or another account.
 * A preferred ID is used only if it still belongs to the configured candidates. */
export async function resolveUiPolishModel(
  config: Config, resolve: (id: string) => Promise<Model>, preferred?: string, known?: Model,
): Promise<{ model?: Model; unresolved: boolean }> {
  const ids = uiPolishCandidateModels(config);
  const ordered = preferred && ids.includes(preferred) ? [preferred, ...ids.filter(id => id !== preferred)] : ids;
  let unresolved = false;
  for (const id of ordered) {
    try {
      const model = known?.selection === id ? known : await resolve(id);
      if (model.selection !== id) { unresolved = true; continue; }
      if (model.supportsImages) return { model, unresolved };
    } catch {
      unresolved = true;
    }
  }
  return { unresolved };
}
export const UI_POLISH_MODEL_MISSING = "UI 视觉精调需要支持图片的模型。当前 UI 精调、主执行、沟通与任务起步、浏览器场景均无已确认支持图片的可用模型；请到设置选择支持图片的模型。不是浏览器扩展连接问题。";
export const UI_POLISH_MODEL_UNVERIFIED = "UI 视觉精调暂不可用：已配置模型的图片能力无法完全核实，请检查当前模型目录或配置；不要把这种情况当作浏览器扩展连接问题。";
export function validateCodingExecutor(value: unknown) {
  assert(value === undefined || value === "model" || value === "codex" || value === "antigravity", "Invalid coding executor");
}
export function externalCoding(config: Config) {
  validateCodingExecutor(config.codingExecutor);
  return config.codingExecutor === "model" ? undefined : config.codingExecutor;
}
export function sceneAvailable(config: Config, scene: string) {
  if (scene === "ui_polish") {
    return !!uiPolishPrimaryModel(config) || !!sceneModels(config, "ui_polish").length || !!sceneModels(config, "computer").length;
  }
  return (scene === "coding" && !!externalCoding(config)) || !!sceneModels(config, scene).length;
}
export function requireSceneModel(config: Config, scene: string): string {
  const id = sceneModels(config, scene)[0];
  assert(id, `场景「${scene}」未配置模型，请在设置里为该场景选择模型后再运行（不再使用默认模型回退）`);
  return id;
}
export function resolveModel(
  config: Config | EffectiveConfig,
  selection = config.model,
  resolveOpts?: { allowEnvExpand?: boolean; allowLocalAuth?: boolean },
): Model {
  const userScoped = isUserScopedSelection(selection);
  const normalized = userScoped ? stripUserPrefix(selection) : selection;
  assert(
    typeof normalized === "string" && normalized.includes("/"),
    "Select a configured provider/model",
  );
  const [base, variant] = normalized.split("/variant/");
  const index = base.indexOf("/"),
    provider = base.slice(0, index),
    key = base.slice(index + 1);
  const effective = config as EffectiveConfig;
  const p = userScoped
    ? effective._userProviders?.[provider]
    : (effective._systemProviders ?? config.provider)?.[provider];
  assert(p, userScoped ? `User provider not found: ${provider}` : `Provider not found: ${provider}`);
  const allowEnvExpand = userScoped ? false : resolveOpts?.allowEnvExpand !== false;
  const allowLocalAuth = userScoped ? false : resolveOpts?.allowLocalAuth !== false;
  const maybeExpand = (value: string) => (allowEnvExpand ? expand(value) : value);
  if (!allowLocalAuth) {
    assert(!p.localAuth, "Local authentication providers are not permitted in personal configuration");
  }
  const m = modelEntries(p.models)[key];
  assert(m, `Model not found: ${base}`);
  const modelId = String(m.localModel || key);
  const resolvedVariants = resolveEffectiveModelVariants(m);
  const effectiveVariants = resolvedVariants.variants;
  const manualEffortsActive = Object.keys(effectiveVariants).length > 0 && (
    resolvedVariants.source === "manual_fallback" || resolvedVariants.source === "manual_override");
  const epic =
    variant === "niu-m" && supportsImplicitEpic(m, modelId);
  assert(
    !variant || effectiveVariants[variant] || epic,
    `Variant not configured: ${variant}`,
  );
  const opts = {
    ...object(p.options),
    ...object(m.options),
    ...(manualEffortsActive
      ? {
          supportsReasoningEffort: true,
          ...(effectiveVariants.none || effectiveVariants.off
            ? { supportsThinkingToggle: true }
            : {}),
        }
      : {}),
    ...object(effectiveVariants[variant || ""]),
    ...(epic && !effectiveVariants["niu-m"] ? { reasoningEffort: "max" } : {}),
  } as Record<string, any>;
  // Defaults can be set at provider, model or variant level. Apply exact SKU ceilings
  // after their merge and before any protocol-specific translation, including direct SDK paths.
  if (m.effortCapability?.sku === modelId) {
    // A concrete user selection wins even over a different, otherwise allowed
    // provider default written in another protocol's spelling.
    if (variant && typeof opts.reasoningEffort === "string") {
      delete opts.reasoning_effort;
      if (opts.reasoning && typeof opts.reasoning === "object" && "effort" in opts.reasoning) {
        opts.reasoning = {...opts.reasoning}; delete opts.reasoning.effort;
      }
    }
    for (const name of ["reasoningEffort","reasoning_effort"]) {
      if (opts[name] != null && !effortPermitted(m,opts[name])) delete opts[name];
    }
    if (opts.reasoning?.effort != null && !effortPermitted(m,opts.reasoning.effort)) {
      opts.reasoning = {...opts.reasoning}; delete opts.reasoning.effort;
    }
  }
  const rawApi =
    m.api ||
    p.api ||
    (String(p.npm).includes("anthropic")
      ? "anthropic-messages"
      : "openai-completions");
  const api = resolveEffectiveProtocol(rawApi, modelId, m.name);
  assert(protocols.includes(api), `Unsupported protocol ${api}`);
  if (userScoped || !allowLocalAuth) {
    assert(
      isPersonalAllowedProtocol(api),
      `Unsupported protocol for personal configuration: ${api}`,
    );
  }
  let baseURL = maybeExpand(opts.baseURL || opts.baseUrl || p.baseURL || "");
  if (allowLocalAuth && p.localAuth === "codex")
    baseURL = "https://chatgpt.com/backend-api/codex";
  if (allowLocalAuth && p.localAuth === "claude-code") baseURL = "https://api.anthropic.com";
  httpURL(baseURL);
  const contextWindow = modelContext(p, key, m).context,
    maxOutputTokens = modelOutput(m);
  assert(
    Number.isSafeInteger(contextWindow) &&
      Number.isSafeInteger(maxOutputTokens) &&
      contextWindow >= 1024 &&
      maxOutputTokens >= 1,
    "Invalid model token limits",
  );
  const headers = resolveHeaders(p, m, variant, { allowEnvExpand });
  const opencodeGateway = isOpencodeGateway(p, baseURL);
  const explicitThinkingFormat = [
    effectiveVariants[variant || ""],
    m.options,
    p.options,
  ].reduce<string | undefined>((found, scope) => {
    if (found) return found;
    const raw = scope?.thinkingFormat ?? scope?.thinking_format;
    return typeof raw === "string" && raw ? raw : undefined;
  }, undefined);
  if (explicitThinkingFormat) opts.thinkingFormat = explicitThinkingFormat;
  else if (opencodeGateway) opts.thinkingFormat = "opencode";
  const explicitCost = normalizeModelCost(m.cost);
  const trustReportedCost = Boolean(p.trustReportedCost ?? p.options?.trustReportedCost);
  const autoRoute = p.preset === "opendesign" && p.options?.autoRoute === true;
  return {
    selection,
    providerScope: userScoped ? "user" : "system",
    ...(userScoped && effective._userId ? { providerUserId: effective._userId } : {}),
    provider,
    ...(p.preset ? { preset: p.preset } : {}),
    id: m.localModel || key,
    api,
    baseURL: baseURL.replace(/\/$/, ""),
    apiKey: maybeExpand(opts.apiKey || p.apiKey || ""),
    headers,
    contextWindow,
    maxOutputTokens,
    reasoning:
      variant && !["none", "off"].includes(variant)
        ? true
        : (m.reasoning ?? Object.keys(effectiveVariants).length > 0),
    supportsImages:
      m.supportsImages ?? m.modalities?.input?.includes("image") ?? false,
    supportsVideo:
      m.supportsVideo ?? m.modalities?.input?.includes("video") ?? false,
    localAuth: allowLocalAuth ? p.localAuth : undefined,
    opencodeGateway,
    ...(autoRoute ? { autoRoute: true } : {}),
    ...(explicitCost ? { cost: explicitCost } : {}),
    ...(trustReportedCost ? { trustReportedCost: true } : {}),
    options: opts,
  };
}
/** Validate provider-level `trustReportedCost` and per-model explicit `cost` overrides. */
export function validateProviderPricing(provider: Obj, providerId = "provider") {
  if (!provider || typeof provider !== "object") return;
  if (provider.trustReportedCost !== undefined) {
    assert(typeof provider.trustReportedCost === "boolean", `${providerId}.trustReportedCost must be a boolean`);
  }
  if (provider.options && typeof provider.options === "object" && provider.options.trustReportedCost !== undefined) {
    assert(typeof provider.options.trustReportedCost === "boolean", `${providerId}.options.trustReportedCost must be a boolean`);
  }
  for (const [modelId, entry] of Object.entries(modelEntries(object(provider.models)))) {
    if (entry.cost === undefined) continue;
    const normalized = validateModelCost(entry.cost, `${providerId}/${modelId}.cost`);
    if (normalized) entry.cost = normalized;
    else delete entry.cost;
  }
}
/** Validate provider-level `options.autoRoute` connection flag. */
export function validateProviderAutoRoute(provider: Obj, providerId = "provider") {
  if (!provider || typeof provider !== "object") return;
  if (provider.options && typeof provider.options === "object" && provider.options.autoRoute !== undefined) {
    assert(typeof provider.options.autoRoute === "boolean", `${providerId}.options.autoRoute must be a boolean`);
  }
}
/** Validate per-model manual `reasoningEfforts` and `reasoningEffortOverride` fields. */
export function validateProviderReasoningEfforts(provider: Obj, providerId = "provider") {
  if (!provider || typeof provider !== "object") return;
  for (const [modelId, entry] of Object.entries(modelEntries(object(provider.models)))) {
    if (entry.reasoningEffortOverride !== undefined) {
      assert(
        typeof entry.reasoningEffortOverride === "boolean",
        `${providerId}/${modelId}.reasoningEffortOverride must be a boolean`,
      );
      if (!entry.reasoningEffortOverride) delete entry.reasoningEffortOverride;
    }
    if (entry.reasoningEfforts === undefined) continue;
    const normalized = validateReasoningEfforts(
      entry.reasoningEfforts,
      `${providerId}/${modelId}.reasoningEfforts`,
    );
    if (normalized && (normalized.length > 0 || entry.reasoningEffortOverride)) {
      entry.reasoningEfforts = normalized;
    } else {
      delete entry.reasoningEfforts;
    }
  }
}
export function normalizeLegacyConfig(config: Config): Config {
  // Remove only the retired independent delivery-audit roles, before the
  // legacy-provider early return. Old full-config payloads must not revive them.
  if (config.scenes && ("audit" in config.scenes || "audit_backup" in config.scenes)) {
    const { audit: _retired, audit_backup: _retiredBackup, ...scenes } = config.scenes;
    config.scenes = scenes;
  }
  if (config.contextMode === "auto") config.contextMode = "acp";
  const removed = new Set(Object.entries(config.provider || {}).filter(([, p]) => p?.api === "devin" || p?.preset === "devin" || p?.localAuth === "devin").map(([id]) => id));
  if (!removed.size) return config;
  config.provider = Object.fromEntries(Object.entries(config.provider).filter(([id]) => !removed.has(id)));
  const keep = (selection?: string) => !removed.has((selection || "").split("/")[0]);
  if (!keep(config.model)) config.model = "";
  if (config.scenes) config.scenes = Object.fromEntries(Object.entries(config.scenes).map(([scene, rows]) =>
    [scene, Array.isArray(rows) ? rows.filter(row => keep(sceneModelSelection(row)?.model)) : rows]));
  return config;
}
export function validateConfig(c: Config) {
  normalizeLegacyConfig(c);
  validateCodingExecutor(c.codingExecutor);
  validateChatContextBudget(c.chatContextBudget);
  validatePhaseBudgets(c.phaseBudgets);
  for (const [pid, p] of Object.entries(c.provider || {})) {
    if (p.api !== undefined) {
      assert(providerProtocols.includes(p.api), `Unsupported protocol ${p.api}`);
    }
    for (const m of Object.values(modelEntries(object(p.models)))) {
      if (m.api !== undefined) {
        assert(providerProtocols.includes(m.api), `Unsupported protocol ${m.api}`);
      }
    }
    validateContextRules(p.contextRules);
    validateProviderPricing(p, pid);
    validateProviderAutoRoute(p, pid);
    validateProviderReasoningEfforts(p, pid);
  }
  if (c.model) resolveModel(c);
  assert(
    !c.contextMode || ["auto", "acp"].includes(c.contextMode),
    "Unknown context mode",
  );
  if (c.contextMode === "auto") c.contextMode = "acp";
  for (const [scene, models] of Object.entries(c.scenes || {})) {
    assert(
      (SCENE_KEYS as readonly string[]).includes(scene) &&
        Array.isArray(models),
      "Invalid scene",
    );
    if (scene === "coding") continue; // Archived rows need not resolve after a provider is removed.
    for (const row of models) {
      const selection = sceneModelSelection(row, scene);
      if (!selection) continue;
      const m = resolveModel(c, selection.model);
      assert(
        !isVisionRequiredScene(scene) || m.supportsImages,
        scene === "computer" ? "Computer scene must support images" : "UI polish scene must support images",
      );
    }
  }
  assert(c.mcp === undefined || (c.mcp && typeof c.mcp === "object" && !Array.isArray(c.mcp)), "MCP configuration must be an object");
  for (const [name, cfg] of Object.entries(c.mcp || {})) validateMcpServer(cfg, name);
}
export function maskedConfig(config: Config) {
  const copy = clone(config);
  delete (copy as Obj).image;
  const isSealedSecret = (v: any) =>
    v && typeof v === "object" && !Array.isArray(v) && v.__enc === "v1" && typeof v.v === "string";
  const mask = (s: any) =>
    isSealedSecret(s) ||
    (typeof s === "string" && s && !s.includes("{env:") && !s.includes("${"))
      ? "__stored_secret__"
      : s;
  for (const p of Object.values(copy.provider || {})) {
    p.apiKey = mask(p.apiKey);
    if (p.options?.apiKey) p.options.apiKey = mask(p.options.apiKey);
    for (const h of [p.headers, p.options?.headers])
      if (h) for (const k in h) h[k] = mask(h[k]);
  }
  for (const m of Object.values(copy.mcp || {})) {
    for (const h of [m.env, m.headers])
      if (h) for (const k in h) h[k] = mask(h[k]);
    if (m.oauth && typeof m.oauth === "object" && m.oauth.clientSecret !== undefined) {
      m.oauth.clientSecret = mask(m.oauth.clientSecret);
    }
  }
  return copy;
}
export function mergeSecrets(next: any, old: any) {
  if (!next || typeof next !== "object") return;
  for (const k in next) {
    if (next[k] === "__stored_secret__") next[k] = old?.[k] ?? "";
    else if (next[k] && typeof next[k] === "object")
      mergeSecrets(next[k], old?.[k]);
  }
}
const aliases: Obj = {
  topP: "top_p",
  serviceTier: "service_tier",
  maxTokensField: "max_tokens_field",
};
const clientKeys = new Set([
  "__nativeSupportsToolCall",
  "cacheSystemOnly",
  "tokenizer",
  "responsesContinuation",
  "supportsPreviousResponseId",
  "baseURL",
  "baseUrl",
  "apiKey",
  "headers",
  "thinkingFormat",
  "thinking_format",
  "clearThinking",
  "supportsReasoningEffort",
  "supportsThinkingToggle",
  "supportsLongCacheRetention",
  "explicitCacheControl",
  "requiresReasoningContentOnAssistantMessages",
  "sendSessionAffinityHeaders",
  "supportsImages",
  "supportsVideo",
  "cacheRetention",
  "codebuddySource",
  "codebuddyModel",
  "codebuddyPackage",
  "codebuddyProxy",
  "trustReportedCost",
  "autoRoute",
]);
export function wireOptions(m: Model) {
  const opts: Obj = {};
  for (const [k, v] of Object.entries(m.options)) {
    if (!clientKeys.has(k)) opts[aliases[k] || k] = v;
  }
  if ("reasoningEffort" in opts) {
    const effort =
      ["none", "off"].includes(opts.reasoningEffort) &&
      m.options.supportsThinkingToggle === false
        ? "high"
        : opts.reasoningEffort;
    delete opts.reasoningEffort;
    if (m.api === "openai-responses")
      opts.reasoning = { ...opts.reasoning, effort };
    else opts.reasoning_effort = effort;
  }
  if ("clearThinking" in m.options)
    opts.thinking = {
      ...opts.thinking,
      clear_thinking: m.options.clearThinking,
    };
  const format = m.options.thinkingFormat,
    requestedEffort = opts.reasoning_effort || opts.reasoning?.effort,
    effort = m.options.supportsReasoningEffort === false ? undefined : requestedEffort,
    disabled =
      ["none", "off"].includes(requestedEffort) &&
      m.options.supportsThinkingToggle !== false;
  if (m.options.supportsReasoningEffort === false) {
    delete opts.reasoning_effort;
    if (opts.reasoning) { opts.reasoning = {...opts.reasoning}; delete opts.reasoning.effort; }
  }
  if (["deepseek", "zai", "moonshot", "volcengine"].includes(format)) {
    opts.thinking = {
      ...opts.thinking,
      type: disabled ? "disabled" : "enabled",
    };
    if (format === "moonshot") delete opts.reasoning_effort;
  }
  if (format === "qwen") {
    opts.enable_thinking = !disabled;
    if (disabled || !m.options.supportsReasoningEffort) delete opts.reasoning_effort;
  }
  if (format === "openrouter") {
    opts.reasoning = {
      ...opts.reasoning,
      ...(effort ? { effort: disabled ? "none" : effort } : {}),
      ...(disabled ? { enabled: false } : {}),
    };
    delete opts.reasoning_effort;
  }
  if (format === "kimi") {
    delete opts.thinking;
    if (effort) opts.reasoning_effort = effort;
  }
  for (const k of Object.keys(opts)) if (opts[k] === null) delete opts[k];
  return opts;
}
