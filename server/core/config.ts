import type { Obj } from "./util";
import { assert, expand, httpURL, object, clone } from "./util";
import { validateMcpServer } from "../../shared/mcp-config";
import { modelContext, validateContextRules } from "../../shared/context-rules";
import {
  isPersonalAllowedProtocol,
  isUserScopedSelection,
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
export type SceneModelRow = string | { model: string; allowSpawn?: boolean };
export type SceneModelSelection = { model: string; allowSpawn: boolean };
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
  ponytail?: string;
  scheduler?: SchedulerConfig;
  codingExecutor?: "model" | "codex" | "antigravity";
};
export type EffectiveConfig = Config & {
  _userId?: string;
  _systemProviders?: Record<string, Obj>;
  _userProviders?: Record<string, Obj>;
  _sceneOrigin?: Record<SceneKey, "inherit" | "override">;
};
export const DEFAULT_GLOBAL_SLOTS = 3;
export const DEFAULT_PER_EMPLOYEE_SLOTS = 3;
/** Default context management mode is ACP; only explicit `"auto"` opts out. */
export function resolveContextMode(config?: { contextMode?: string } | null): "acp" | "auto" {
  return config?.contextMode === "auto" ? "auto" : "acp";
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
export type Model = {
  selection: string;
  providerScope?: ProviderScope;
  providerUserId?: string;
  provider: string;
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
    variant ? model?.variants?.[variant]?.headers : undefined,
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
        "contextWindow",
        "contextSource",
        "supportsImages",
        "supportsVideo",
      ].some((k) => k in row)
    )
      result[prefix + key] = row;
    else Object.assign(result, modelEntries(row, prefix + key + "/"));
  }
  return result;
}
export const protocols = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "codebuddy",
  "devin",
];

export const SCENE_KEYS = ["lightweight", "coding", "computer", "ui_polish"] as const;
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
/** Normalize a scene row from the legacy string or { model, allowSpawn? } shape. */
export function sceneModelSelection(row: SceneModelRow | null | undefined, scene?: string): SceneModelSelection | undefined {
  if (row == null) return;
  const model = typeof row === "string" ? row.trim() : String((row as any).model || "").trim();
  if (!model) return;
  const allowSpawn = !isVisionRequiredScene(scene || "") && typeof row === "object" && !!(row as any).allowSpawn;
  return { model, allowSpawn };
}
export function sceneModelRows(config: Config | { scenes?: Record<string, SceneModelRow[]> } | null | undefined, scene: string): SceneModelSelection[] {
  const ids = config?.scenes?.[scene];
  return Array.isArray(ids) ? ids.map((row) => sceneModelSelection(row, scene)).filter((row): row is SceneModelSelection => !!row) : [];
}
export function sceneModels(config: Config, scene: string): string[] {
  return sceneModelRows(config, scene).map((row) => row.model);
}
/**
 * Ordered candidate model selections for `ui_polish`:
 * 1) explicitly configured `scenes.ui_polish` models;
 * 2) fallback to `scenes.coding` models (filtered to image-capable at resolve time);
 * 3) fallback to `scenes.computer` models (always image-capable).
 */
export function uiPolishCandidateModels(config: Config): string[] {
  return [
    ...new Set([
      ...sceneModels(config, "ui_polish"),
      ...sceneModels(config, "coding"),
      ...sceneModels(config, "computer"),
    ]),
  ];
}
/**
 * Resolve the primary image-capable model selection for `ui_polish`:
 * 1) explicitly configured `scenes.ui_polish[0]`;
 * 2) first `scenes.coding` model that supports images;
 * 3) `scenes.computer[0]`.
 */
export function uiPolishPrimaryModel(config: Config): string | undefined {
  const explicit = sceneModels(config, "ui_polish")[0];
  if (explicit) return explicit;
  for (const id of sceneModels(config, "coding")) {
    try {
      if (resolveModel(config, id).supportsImages) return id;
    } catch {
      // Dynamic/catalog-only models are checked again during catalog.resolve.
    }
  }
  return sceneModels(config, "computer")[0];
}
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
export function sceneAllowSpawn(config: Config, scene: string, selection?: string) {
  if (isVisionRequiredScene(scene)) return false;
  const rows = sceneModelRows(config, scene);
  const row = selection ? rows.find((item) => item.model === selection) : rows[0];
  return !!row?.allowSpawn;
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
  const epic = variant === "niu-m" && isDeepseekFlash(modelId);
  assert(
    !variant || m.variants?.[variant] || epic,
    `Variant not configured: ${variant}`,
  );
  const opts = {
    ...object(p.options),
    ...object(m.options),
    ...object(m.variants?.[variant]),
    ...(epic ? { reasoningEffort: "max" } : {}),
  } as Record<string, any>;
  const api =
    m.api ||
    p.api ||
    (String(p.npm).includes("anthropic")
      ? "anthropic-messages"
      : "openai-completions");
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
    maxOutputTokens = m.limit?.output || m.maxOutputTokens || 32000;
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
    m.variants?.[variant || ""],
    m.options,
    p.options,
  ].reduce<string | undefined>((found, scope) => {
    if (found) return found;
    const raw = scope?.thinkingFormat ?? scope?.thinking_format;
    return typeof raw === "string" && raw ? raw : undefined;
  }, undefined);
  if (explicitThinkingFormat) opts.thinkingFormat = explicitThinkingFormat;
  else if (opencodeGateway) opts.thinkingFormat = "opencode";
  return {
    selection,
    providerScope: userScoped ? "user" : "system",
    ...(userScoped && effective._userId ? { providerUserId: effective._userId } : {}),
    provider,
    id: m.localModel || key,
    api,
    baseURL: baseURL.replace(/\/$/, ""),
    apiKey: maybeExpand(opts.apiKey || p.apiKey || ""),
    headers,
    contextWindow,
    maxOutputTokens,
    reasoning: m.reasoning ?? Object.keys(m.variants || {}).length > 0,
    supportsImages:
      m.supportsImages ?? m.modalities?.input?.includes("image") ?? false,
    supportsVideo:
      m.supportsVideo ?? m.modalities?.input?.includes("video") ?? false,
    localAuth: allowLocalAuth ? p.localAuth : undefined,
    opencodeGateway,
    options: opts,
  };
}
export function validateConfig(c: Config) {
  validateCodingExecutor(c.codingExecutor);
  for (const p of Object.values(c.provider || {})) validateContextRules(p.contextRules);
  if (c.model) resolveModel(c);
  assert(
    !c.contextMode || ["auto", "acp"].includes(c.contextMode),
    "contextMode must be auto or acp",
  );
  for (const [scene, models] of Object.entries(c.scenes || {})) {
    assert(
      ["lightweight", "coding", "computer", "ui_polish"].includes(scene) &&
        Array.isArray(models),
      "Invalid scene",
    );
    for (const row of models) {
      assert(
        !isVisionRequiredScene(scene) || typeof row !== "object" || !row || !(row as any).allowSpawn,
        scene === "computer" ? "Computer scene cannot enable 分身" : "UI polish scene cannot enable 分身",
      );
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
  "__devinVersion",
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
  "requiresReasoningContentOnAssistantMessages",
  "sendSessionAffinityHeaders",
  "supportsImages",
  "supportsVideo",
  "cacheRetention",
  "codebuddySource",
  "codebuddyModel",
  "codebuddyPackage",
  "codebuddyProxy",
  "devinCli",
  "devinModel",
  "devinProxy",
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
    effort = opts.reasoning_effort || opts.reasoning?.effort,
    disabled =
      ["none", "off"].includes(effort) &&
      m.options.supportsThinkingToggle !== false;
  if (effort && m.options.supportsReasoningEffort === false) {
    delete opts.reasoning_effort;
    if (opts.reasoning) delete opts.reasoning.effort;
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
    delete opts.reasoning_effort;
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
