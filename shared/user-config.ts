export type ProviderScope = "system" | "user";

export const SCHEDULER_SCENE_KEYS = ["scheduler_main", "planner", "verifier"] as const;

// Retired delivery-audit scenes can occur in older saved settings; never make them active.
export function isRetiredDeliveryReviewScene(key: string) {
  return key === "audit" || key === "audit_backup";
}

export type SchedulerSceneKey = (typeof SCHEDULER_SCENE_KEYS)[number];

export type SceneKey = "lightweight" | "coding" | "computer" | "ui_polish" | SchedulerSceneKey;

export type UserSceneMode = "inherit" | "override";

export type SceneModelRow = string | { model: string };

export const OPAQUE_ADMIN_MODEL_LABEL = "管理员配置";
export const OPAQUE_OTHER_USER_MODEL_LABEL = "个人配置";
export const USER_MODEL_PREFIX = "user:";

export const PERSONAL_BLOCKED_PRESETS = [
  "local-codex",
  "local-claude-code",
  "codebuddy",
  "workbuddy",
  "server-support",
] as const;

export const PERSONAL_ALLOWED_PROTOCOLS = [
  "auto",
  "manual",
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
] as const;

const ANTHROPIC_MODEL_ID_RE = /(?:^|[/.:_-])claude(?:$|[/.:_@\[\d-])|(?:^|[/.:_-])anthropic(?:$|[/.:_-])/i;
const ANTHROPIC_MODEL_NAME_RE = /(?:^|[\s/:._-])(?:claude|anthropic)(?:$|[\s/:._\-\d])/i;

/** Whether a model ID or display name identifies an Anthropic / Claude model. */
export function isAnthropicModel(modelId?: string | null, modelName?: string | null): boolean {
  const id = String(modelId || "").trim();
  if (id && ANTHROPIC_MODEL_ID_RE.test(id)) return true;
  const name = String(modelName || "").trim();
  return !!name && ANTHROPIC_MODEL_NAME_RE.test(name);
}

/**
 * Resolve the concrete wire protocol for a model.
 * When `rawApi` is `"auto"` (自适应): Anthropic/Claude models use `"anthropic-messages"` (`/v1/messages`),
 * and all other models use `"openai-completions"` (OpenAI Chat).
 * When `rawApi` is `"manual"` (手动): each model sets its own `api`, falling back to `"openai-completions"` when unset.
 */
export function resolveEffectiveProtocol(
  rawApi?: string | null,
  modelId?: string | null,
  modelName?: string | null,
): string {
  if (rawApi === "auto") {
    return isAnthropicModel(modelId, modelName) ? "anthropic-messages" : "openai-completions";
  }
  if (rawApi === "manual") {
    return "openai-completions";
  }
  return rawApi || "openai-completions";
}

export const USER_SCENE_KEYS: readonly SceneKey[] = [
  "lightweight",
  "coding",
  "computer",
  "ui_polish",
  ...SCHEDULER_SCENE_KEYS,
] as const;

const SCHEDULER_SCENE_KEY_SET = new Set<string>(SCHEDULER_SCENE_KEYS);

export function isSchedulerSceneKey(key: string): key is SchedulerSceneKey {
  return SCHEDULER_SCENE_KEY_SET.has(key);
}

export type UserSceneConfig = {
  mode: UserSceneMode;
  models?: SceneModelRow[];
};

export type UserConfig = {
  version: 1;
  reuseAdmin: boolean;
  inheritCodingExecutor?: boolean;
  chatContextBudget?: number;
  provider: Record<string, Record<string, any>>;
  scenes: Partial<Record<SceneKey, UserSceneConfig>>;
  updatedAt?: number;
};

export type AdminSceneReady = Record<SceneKey, boolean>;

export type UserConfigView = {
  reuseAdmin: boolean;
  inheritCodingExecutor?: boolean;
  chatContextBudget?: number;
  adminChatContextBudget: number;
  provider: Record<string, Record<string, any>>;
  scenes: Record<SceneKey, { mode: UserSceneMode; models: SceneModelRow[] }>;
  adminSceneReady: AdminSceneReady;
};

const BLOCKED_PRESET_SET = new Set<string>(PERSONAL_BLOCKED_PRESETS);
const ALLOWED_PROTOCOL_SET = new Set<string>(PERSONAL_ALLOWED_PROTOCOLS);

export function isUserScopedSelection(sel?: string | null): boolean {
  return typeof sel === "string" && sel.startsWith(USER_MODEL_PREFIX);
}

export function isAdminScopedSelection(sel?: string | null): boolean {
  return (
    typeof sel === "string" &&
    sel.length > 0 &&
    !sel.startsWith(USER_MODEL_PREFIX) &&
    !sel.startsWith("cli/") &&
    sel !== OPAQUE_ADMIN_MODEL_LABEL &&
    sel !== OPAQUE_OTHER_USER_MODEL_LABEL
  );
}

export function stripUserPrefix(sel: string): string {
  return sel.startsWith(USER_MODEL_PREFIX) ? sel.slice(USER_MODEL_PREFIX.length) : sel;
}

export function toUserScopedSelection(
  providerId: string,
  modelId: string,
  variant?: string,
): string {
  const cleanProvider = stripUserPrefix(providerId);
  return `${USER_MODEL_PREFIX}${cleanProvider}/${modelId}${variant ? `/variant/${variant}` : ""}`;
}

export function isPersonalBlockedPreset(preset?: string | null): boolean {
  return typeof preset === "string" && BLOCKED_PRESET_SET.has(preset);
}

export function isPersonalAllowedProtocol(api?: string | null): boolean {
  return typeof api === "string" && ALLOWED_PROTOCOL_SET.has(api);
}

export function defaultUserConfig(): UserConfig {
  return {
    version: 1,
    reuseAdmin: true,
    provider: {},
    scenes: {},
  };
}
