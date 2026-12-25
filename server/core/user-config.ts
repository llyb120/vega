import presets from "../../shared/provider-presets.json";
import {
  MIN_CHAT_CONTEXT_BUDGET,
  resolveChatContextBudget,
  validateChatContextBudget,
  validateContextRules,
} from "../../shared/context-rules";
import {
  OPAQUE_ADMIN_MODEL_LABEL,
  OPAQUE_OTHER_USER_MODEL_LABEL,
  USER_MODEL_PREFIX,
  USER_SCENE_KEYS,
  defaultUserConfig,
  isPersonalAllowedProtocol,
  isPersonalBlockedPreset,
  isSchedulerSceneKey,
  isUserScopedSelection,
  stripUserPrefix,
  type AdminSceneReady,
  type ProviderScope,
  type SceneKey,
  type SceneModelRow,
  type UserConfig,
  type UserConfigView,
  type UserSceneConfig,
} from "../../shared/user-config";
import type { Catalog } from "./catalog";
import {
  isVisionRequiredScene,
  maskedConfig,
  modelEntries,
  resolveModel,
  sceneAvailable,
  sceneModelSelection,
  validateProviderAutoRoute,
  validateProviderPricing,
  validateProviderReasoningEfforts,
  type Config,
  type EffectiveConfig,
  type Model,
} from "./config";
import type { Store } from "./store";
import { assert, clone, httpURL, object, type Obj } from "./util";
import { Vault, decrypt, encrypt } from "./vault";

const ENV_TEMPLATE_RE = /\{env:[\w]+\}|\$\{[\w]+\}/;
const PROVIDER_ID_RE = /^[a-zA-Z0-9_.-]{1,80}$/;
const MAX_USER_PROVIDERS = 50;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export type SealedSecret = { __enc: "v1"; v: string };

export function isSealedSecret(value: unknown): value is SealedSecret {
  return Boolean(
    value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      (value as any).__enc === "v1" &&
      typeof (value as any).v === "string" &&
      (value as any).v.length > 0,
  );
}

function secretAad(userId: string, providerId: string, field: string) {
  return `provider:user:${userId}:${providerId}:${field}`;
}

type StoreWithUserConfig = Store & {
  getUserConfigRaw?: (userId: string) => Promise<any>;
  setUserConfigRaw?: (userId: string, data: any) => Promise<void>;
  deleteUserConfig?: (userId: string) => Promise<void>;
};

async function readStoredUserConfig(store: Store, userId: string): Promise<UserConfig | undefined> {
  const s = store as StoreWithUserConfig;
  let raw: any;
  if (typeof s.getUserConfigRaw === "function") {
    raw = await s.getUserConfigRaw(userId);
  } else {
    const row = await store.one("SELECT data FROM user_configs WHERE user_id=?", userId);
    raw = row?.data;
  }
  if (!raw) return undefined;
  const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (!parsed || typeof parsed !== "object") return undefined;
  return normalizeStoredUserConfig(parsed);
}

async function writeStoredUserConfig(store: Store, userId: string, config: UserConfig): Promise<void> {
  const s = store as StoreWithUserConfig;
  const serialized = JSON.stringify(config);
  if (typeof s.setUserConfigRaw === "function") {
    await s.setUserConfigRaw(userId, serialized);
    return;
  }
  await store.run(
    "INSERT INTO user_configs(user_id,data,updated) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET data=excluded.data,updated=excluded.updated",
    userId,
    serialized,
    Date.now(),
  );
}

function normalizeStoredUserConfig(raw: Obj): UserConfig {
  const base = defaultUserConfig();
  const reuseAdmin = raw.reuseAdmin === undefined ? true : Boolean(raw.reuseAdmin);
  const provider =
    raw.provider && typeof raw.provider === "object" && !Array.isArray(raw.provider)
      ? clone(raw.provider)
      : {};
  const scenes: Partial<Record<SceneKey, UserSceneConfig>> = {};
  if (raw.scenes && typeof raw.scenes === "object" && !Array.isArray(raw.scenes)) {
    for (const key of USER_SCENE_KEYS) {
      const entry = raw.scenes[key];
      if (!entry || typeof entry !== "object") continue;
      const mode = entry.mode === "override" ? "override" : "inherit";
      const models = Array.isArray(entry.models) ? clone(entry.models) : [];
      scenes[key] = { mode, models };
    }
  }
  return {
    ...base,
    ...(typeof raw.inheritCodingExecutor === "boolean" && {inheritCodingExecutor: raw.inheritCodingExecutor}),
    ...(typeof raw.chatContextBudget === "number" &&
    Number.isSafeInteger(raw.chatContextBudget) &&
    raw.chatContextBudget >= MIN_CHAT_CONTEXT_BUDGET
      ? { chatContextBudget: raw.chatContextBudget }
      : {}),
    reuseAdmin,
    provider,
    scenes,
    ...(typeof raw.updatedAt === "number" ? { updatedAt: raw.updatedAt } : {}),
  };
}

function assertNoEnvTemplateString(value: unknown) {
  if (typeof value === "string") {
    assert(
      !ENV_TEMPLATE_RE.test(value),
      "个人配置不支持环境变量模板（{env:...} / ${...}），请直接填写实际值",
    );
  }
}

export function assertNoEnvTemplates(provider: Obj) {
  assertNoEnvTemplateString(provider.apiKey);
  assertNoEnvTemplateString(provider.baseURL);
  assertNoEnvTemplateString(provider.baseUrl);
  if (provider.options && typeof provider.options === "object") {
    assertNoEnvTemplateString(provider.options.apiKey);
    assertNoEnvTemplateString(provider.options.baseURL);
    assertNoEnvTemplateString(provider.options.baseUrl);
    if (provider.options.headers && typeof provider.options.headers === "object") {
      for (const v of Object.values(provider.options.headers)) assertNoEnvTemplateString(v);
    }
  }
  if (provider.headers && typeof provider.headers === "object") {
    for (const v of Object.values(provider.headers)) assertNoEnvTemplateString(v);
  }
  for (const m of Object.values(modelEntries(provider.models || {}))) {
    if (m.headers && typeof m.headers === "object") {
      for (const v of Object.values(m.headers)) assertNoEnvTemplateString(v);
    }
    if (m.options?.headers && typeof m.options.headers === "object") {
      for (const v of Object.values(m.options.headers)) assertNoEnvTemplateString(v);
    }
    if (m.variants && typeof m.variants === "object") {
      for (const variant of Object.values(m.variants) as Obj[]) {
        if (variant?.headers && typeof variant.headers === "object") {
          for (const v of Object.values(variant.headers)) assertNoEnvTemplateString(v);
        }
      }
    }
  }
}

function providerOrigin(provider: Obj | undefined): string {
  if (!provider || typeof provider !== "object") return "";
  const preset = presets.find((item) => item.id === provider.preset);
  const raw =
    String(provider.options?.baseURL || provider.options?.baseUrl || provider.baseURL || preset?.baseURL || "").trim();
  if (!raw) return "";
  try {
    return httpURL(raw).origin.toLowerCase();
  } catch {
    return "";
  }
}

/**
 * Merge `__stored_secret__` strictly against the user's OWN previous provider record,
 * rejecting reuse if `baseURL` origin changed (blocks SSRF key redirection).
 */
export function mergeUserProviderSecrets(next: Obj, prev: Obj | undefined) {
  const nextOrigin = providerOrigin(next);
  const prevOrigin = providerOrigin(prev);
  const sameOrigin = Boolean(prev && nextOrigin && prevOrigin && nextOrigin === prevOrigin);
  const resolveStored = (incoming: any, oldVal: any) => {
    if (incoming !== "__stored_secret__") return incoming;
    if (oldVal === undefined || oldVal === null || oldVal === "") return "";
    assert(
      sameOrigin,
      "修改服务商地址（baseURL）时必须重新填写 API Key / 请求头密钥，不能沿用旧密钥",
    );
    return clone(oldVal);
  };
  if (next.apiKey !== undefined) next.apiKey = resolveStored(next.apiKey, prev?.apiKey);
  if (next.options && typeof next.options === "object") {
    if (next.options.apiKey !== undefined) {
      next.options.apiKey = resolveStored(next.options.apiKey, prev?.options?.apiKey);
    }
    if (next.options.headers && typeof next.options.headers === "object") {
      for (const [k, v] of Object.entries(next.options.headers)) {
        next.options.headers[k] = resolveStored(v, prev?.options?.headers?.[k]);
      }
    }
  }
  if (next.headers && typeof next.headers === "object") {
    for (const [k, v] of Object.entries(next.headers)) {
      next.headers[k] = resolveStored(v, prev?.headers?.[k]);
    }
  }
}

function validateUserProvider(providerId: string, raw: Obj) {
  assert(
    typeof providerId === "string" && PROVIDER_ID_RE.test(providerId) && !FORBIDDEN_KEYS.has(providerId),
    `服务商 ID 无效：${providerId}`,
  );
  assert(raw && typeof raw === "object" && !Array.isArray(raw), `服务商配置无效：${providerId}`);
  assert(
    !isPersonalBlockedPreset(raw.preset) && raw.preset !== "workbuddy" && !raw.localAuth,
    "个人配置不支持本地或订阅登录类服务商，请使用 API Key 方式接入",
  );
  if (raw.api !== undefined) {
    assert(
      isPersonalAllowedProtocol(raw.api),
      `个人配置不支持协议：${raw.api}`,
    );
  }
  validateContextRules(raw.contextRules);
  assertNoEnvTemplates(raw);
  const preset = presets.find((item) => item.id === raw.preset);
  const effectiveBase = String(
    raw.options?.baseURL || raw.options?.baseUrl || raw.baseURL || preset?.baseURL || "",
  ).trim();
  assert(effectiveBase, `请填写服务商「${providerId}」的接口地址（baseURL）`);
  httpURL(effectiveBase);
  for (const [modelId, m] of Object.entries(modelEntries(raw.models || {}))) {
    if (m.api !== undefined) {
      assert(
        isPersonalAllowedProtocol(m.api),
        `模型「${providerId}/${modelId}」使用了个人配置不支持的协议：${m.api}`,
      );
    }
  }
  validateProviderPricing(raw, providerId);
  validateProviderAutoRoute(raw, providerId);
  validateProviderReasoningEfforts(raw, providerId);
}

async function sealSecretField(
  key: Buffer,
  userId: string,
  providerId: string,
  field: string,
  value: unknown,
): Promise<any> {
  const aad = secretAad(userId, providerId, field);
  if (isSealedSecret(value)) {
    // Verify ciphertext belongs to this exact (userId, providerId, field) AAD.
    decrypt(key, aad, value.v);
    return value;
  }
  if (typeof value === "string" && value.length > 0) {
    return { __enc: "v1", v: encrypt(key, aad, value) } satisfies SealedSecret;
  }
  return value;
}

function unsealSecretField(
  key: Buffer,
  userId: string,
  providerId: string,
  field: string,
  value: unknown,
): any {
  if (!isSealedSecret(value)) return value;
  return decrypt(key, secretAad(userId, providerId, field), value.v).toString("utf8");
}

async function sealUserProviders(
  store: Store,
  userId: string,
  providers: Record<string, Obj>,
): Promise<Record<string, Obj>> {
  const copy = clone(providers);
  const entries = Object.entries(copy);
  if (!entries.length) return copy;
  const key = await new Vault(store).key();
  for (const [pid, p] of entries) {
    if (!p || typeof p !== "object") continue;
    if (p.apiKey !== undefined) {
      p.apiKey = await sealSecretField(key, userId, pid, "apiKey", p.apiKey);
    }
    if (p.options && typeof p.options === "object") {
      if (p.options.apiKey !== undefined) {
        p.options.apiKey = await sealSecretField(key, userId, pid, "options.apiKey", p.options.apiKey);
      }
      if (p.options.headers && typeof p.options.headers === "object") {
        for (const [hk, hv] of Object.entries(p.options.headers)) {
          p.options.headers[hk] = await sealSecretField(key, userId, pid, `options.headers.${hk}`, hv);
        }
      }
    }
    if (p.headers && typeof p.headers === "object") {
      for (const [hk, hv] of Object.entries(p.headers)) {
        p.headers[hk] = await sealSecretField(key, userId, pid, `headers.${hk}`, hv);
      }
    }
  }
  return copy;
}

export async function unsealUserProviders(
  store: Store,
  userId: string,
  providers: Record<string, Obj>,
): Promise<Record<string, Obj>> {
  const copy = clone(providers);
  const entries = Object.entries(copy);
  if (!entries.length) return copy;
  const key = await new Vault(store).key();
  for (const [pid, p] of entries) {
    if (!p || typeof p !== "object") continue;
    if (p.apiKey !== undefined) {
      p.apiKey = unsealSecretField(key, userId, pid, "apiKey", p.apiKey);
    }
    if (p.options && typeof p.options === "object") {
      if (p.options.apiKey !== undefined) {
        p.options.apiKey = unsealSecretField(key, userId, pid, "options.apiKey", p.options.apiKey);
      }
      if (p.options.headers && typeof p.options.headers === "object") {
        for (const [hk, hv] of Object.entries(p.options.headers)) {
          p.options.headers[hk] = unsealSecretField(key, userId, pid, `options.headers.${hk}`, hv);
        }
      }
    }
    if (p.headers && typeof p.headers === "object") {
      for (const [hk, hv] of Object.entries(p.headers)) {
        p.headers[hk] = unsealSecretField(key, userId, pid, `headers.${hk}`, hv);
      }
    }
  }
  return copy;
}

function normalizeUserSceneModelRow(row: SceneModelRow | null | undefined, scene: SceneKey): string | undefined {
  if (row == null) return undefined;
  const sel = sceneModelSelection(row, scene);
  if (!sel) return undefined;
  const rawModel = sel.model;
  if (isUserScopedSelection(rawModel)) return rawModel;
  const slashIdx = rawModel.indexOf("/");
  assert(slashIdx > 0, `模型标识格式无效：${rawModel}`);
  const prefix = rawModel.slice(0, slashIdx);
  assert(!prefix.includes(":"), `个人自定义场景只能绑定你自己的个人模型：${rawModel}`);
  return `${USER_MODEL_PREFIX}${rawModel}`;
}

export async function getUserConfig(store: Store, userId: string): Promise<UserConfig> {
  if (!userId) return defaultUserConfig();
  return (await readStoredUserConfig(store, userId)) ?? defaultUserConfig();
}

export function computeAdminSceneReady(systemConfig: Config): AdminSceneReady {
  return {
    lightweight: sceneAvailable(systemConfig, "lightweight"),
    coding: sceneAvailable(systemConfig, "coding"),
    computer: sceneAvailable(systemConfig, "computer"),
    ui_polish: sceneAvailable(systemConfig, "ui_polish"),
    scheduler_main: sceneAvailable(systemConfig, "scheduler_main"),
    planner: sceneAvailable(systemConfig, "planner"),
    verifier: sceneAvailable(systemConfig, "verifier"),
    audit: sceneAvailable(systemConfig, "audit"),
    audit_backup: sceneAvailable(systemConfig, "audit_backup"),
  };
}

export function maskUserProviders(providers: Record<string, Obj>): Record<string, Obj> {
  return maskedConfig({ model: "", provider: providers || {} }).provider || {};
}

export async function getUserConfigView(
  store: Store,
  systemConfig: Config,
  userId: string,
): Promise<UserConfigView> {
  const userConfig = await getUserConfig(store, userId);
  const scenes = {} as Record<SceneKey, { mode: "inherit" | "override"; models: SceneModelRow[] }>;
  for (const key of USER_SCENE_KEYS) {
    const entry = userConfig.scenes?.[key];
    // Missing scheduler roles stay unset (override + []) so custom mode falls back instead of inheriting system roles.
    if (!entry && isSchedulerSceneKey(key)) {
      scenes[key] = { mode: "override", models: [] };
      continue;
    }
    scenes[key] = {
      mode: entry?.mode === "override" ? "override" : "inherit",
      models: Array.isArray(entry?.models) ? clone(entry.models) : [],
    };
  }
  return {
    reuseAdmin: userConfig.reuseAdmin,
    inheritCodingExecutor: userConfig.inheritCodingExecutor ?? (userConfig.scenes?.coding?.mode !== "override"),
    ...(userConfig.chatContextBudget !== undefined ? { chatContextBudget: userConfig.chatContextBudget } : {}),
    adminChatContextBudget: resolveChatContextBudget(systemConfig),
    provider: maskUserProviders(userConfig.provider),
    scenes,
    adminSceneReady: computeAdminSceneReady(systemConfig),
  };
}

export type SaveUserConfigInput = {
  reuseAdmin?: boolean;
  provider?: Record<string, Obj>;
  scenes?: Partial<Record<SceneKey, UserSceneConfig | SceneModelRow[]>>;
  codingExecutor?: string;
  inheritCodingExecutor?: boolean;
  chatContextBudget?: number | null;
};

export async function saveUserConfig(
  store: Store,
  userId: string,
  input: SaveUserConfigInput,
  opts?: { catalog?: Catalog; systemConfig?: Config },
): Promise<UserConfigView> {
  assert(typeof userId === "string" && userId.length > 0, "userId required");
  assert(input && typeof input === "object" && !Array.isArray(input), "个人配置格式无效");
  assert(
    input.codingExecutor === undefined || input.codingExecutor === "model",
    "个人配置不支持切换外部编码 CLI，请使用模型模式或复用管理员配置",
  );

  assert(input.inheritCodingExecutor === undefined || typeof input.inheritCodingExecutor === "boolean", "Invalid external CLI preference");
  const previous = await getUserConfig(store, userId);
  const nextChatContextBudget =
    input.chatContextBudget === null
      ? undefined
      : input.chatContextBudget !== undefined
        ? validateChatContextBudget(input.chatContextBudget)
        : previous.chatContextBudget;
  const reuseAdmin =
    input.reuseAdmin === undefined ? previous.reuseAdmin : Boolean(input.reuseAdmin);

  // Merge and validate providers (strictly against user's own previous providers).
  let mergedProviders: Record<string, Obj>;
  if (input.provider !== undefined) {
    assert(
      input.provider && typeof input.provider === "object" && !Array.isArray(input.provider),
      "provider 必须为对象",
    );
    const entries = Object.entries(input.provider);
    assert(entries.length <= MAX_USER_PROVIDERS, `个人服务商最多配置 ${MAX_USER_PROVIDERS} 个`);
    mergedProviders = {};
    for (const [pid, raw] of entries) {
      const copy = clone(object(raw));
      mergeUserProviderSecrets(copy, previous.provider?.[pid]);
      validateUserProvider(pid, copy);
      mergedProviders[pid] = copy;
    }
  } else {
    mergedProviders = clone(previous.provider || {});
  }

  // Unseal for scene validation (never mutating sealed copies kept for persistence).
  const unsealedProviders = await unsealUserProviders(store, userId, mergedProviders);

  // Normalize scenes.
  const nextScenes: Partial<Record<SceneKey, UserSceneConfig>> = {};
  const rawScenes = input.scenes;
  for (const key of USER_SCENE_KEYS) {
    const incoming = rawScenes && Object.hasOwn(rawScenes, key) ? rawScenes[key] : undefined;
    if (incoming === undefined) {
      const prevScene = previous.scenes?.[key];
      if (prevScene) {
        // Prune rows pointing to deleted personal providers if providers changed, and normalize legacy objects.
        const filtered = (prevScene.models || [])
          .map((row) => sceneModelSelection(row, key)?.model)
          .filter((model): model is string => {
            if (!model) return false;
            const pid = stripUserPrefix(model).split("/")[0];
            return Boolean(mergedProviders[pid]);
          });
        const prunedToEmpty =
          prevScene.mode === "override" && (prevScene.models?.length || 0) > 0 && filtered.length === 0;
        nextScenes[key] = {
          mode:
            prevScene.mode === "override" && (!prunedToEmpty || isSchedulerSceneKey(key))
              ? "override"
              : "inherit",
          models: filtered,
        };
      }
      continue;
    }
    if (Array.isArray(incoming)) {
      const models = incoming
        .map((row) => normalizeUserSceneModelRow(row, key))
        .filter((row): row is string => row !== undefined);
      nextScenes[key] = {
        mode: models.length > 0 || isSchedulerSceneKey(key) ? "override" : "inherit",
        models,
      };
      continue;
    }
    assert(incoming && typeof incoming === "object", `场景「${key}」配置格式无效`);
    assert(
      incoming.mode === "inherit" || incoming.mode === "override",
      `场景「${key}」模式必须为 inherit 或 override`,
    );
    const rawList = Array.isArray(incoming.models) ? incoming.models : [];
    const seen = new Set<string>();
    const models: string[] = [];
    for (const row of rawList) {
      const normalized = normalizeUserSceneModelRow(row, key);
      if (!normalized) continue;
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      models.push(normalized);
    }
    nextScenes[key] = { mode: incoming.mode, models };
  }

  // Validate active overrides (when reuseAdmin === false).
  if (!reuseAdmin) {
    const validationEffective: EffectiveConfig = {
      model: "",
      provider: {},
      scenes: {},
      _userId: userId,
      _systemProviders: {},
      _userProviders: unsealedProviders,
    };
    for (const key of USER_SCENE_KEYS) {
      const sc = nextScenes[key];
      if (!sc || sc.mode !== "override" || (key === "coding" && rawScenes?.coding === undefined)) continue;
      const rows = sc.models || [];
      if (key !== "ui_polish" && !isSchedulerSceneKey(key)) {
        assert(
          rows.length > 0,
          `自定义场景「${key}」至少需要选择一个个人模型，或切换为「复用管理员配置」`,
        );
      }
      for (const row of rows) {
        const sel = sceneModelSelection(row, key);
        if (!sel) continue;
        const pid = stripUserPrefix(sel.model).split("/")[0];
        assert(unsealedProviders[pid], `个人服务商「${pid}」不存在，请先保存服务商或切换为复用管理员配置`);
        const resolved = opts?.catalog
          ? await opts.catalog.resolve(validationEffective, sel.model)
          : resolveModel(validationEffective, sel.model, { allowEnvExpand: false, allowLocalAuth: false });
        assert(
          !isVisionRequiredScene(key) || resolved.supportsImages,
          key === "computer"
            ? "浏览器操作场景必须使用支持图片的模型"
            : "UI 视觉精调场景必须使用支持图片的模型",
        );
      }
    }
  }

  const sealedProviders = await sealUserProviders(store, userId, unsealedProviders);
  const toSave: UserConfig = {
    version: 1,
    reuseAdmin,
    // The retired personal coding override opted out of the host CLI. Preserve that
    // choice even when a provider cleanup prunes its old list or the new UI omits it.
    inheritCodingExecutor: input.inheritCodingExecutor ?? (input.scenes?.coding !== undefined
      ? nextScenes.coding?.mode !== "override"
      : previous.inheritCodingExecutor ?? (previous.scenes?.coding?.mode !== "override")),
    ...(nextChatContextBudget !== undefined ? { chatContextBudget: nextChatContextBudget } : {}),
    provider: sealedProviders,
    scenes: nextScenes,
    updatedAt: Date.now(),
  };
  await writeStoredUserConfig(store, userId, toSave);
  opts?.catalog?.evictUserCache(userId);

  const sysCfg = opts?.systemConfig ?? (await store.get<Config>("config", { model: "", provider: {} }));
  return await getUserConfigView(store, sysCfg, userId);
}

/**
 * Unseal the user's personal providers and list their available `user:<pid>/<mid>` models via `Catalog`.
 */
export async function listUserCatalogModels(
  store: Store,
  catalog: Catalog,
  userId: string,
  force = false,
) {
  assert(typeof userId === "string" && userId.length > 0, "userId required");
  const cfg = await getUserConfig(store, userId);
  const unsealed = await unsealUserProviders(store, userId, cfg.provider || {});
  return await catalog.listUserModels({ provider: unsealed, scenes: cfg.scenes }, userId, force);
}

/**
 * Validate and prepare a personal provider draft for `POST /api/me/providers/discover`.
 * Never reads system config; enforces same-origin secret reuse and unseals stored secrets.
 */
export async function prepareUserProviderForDiscover(
  store: Store,
  userId: string,
  providerId: string,
  rawProvider: Obj,
): Promise<Obj> {
  assert(typeof userId === "string" && userId.length > 0, "userId required");
  assert(
    typeof providerId === "string" && PROVIDER_ID_RE.test(providerId) && !FORBIDDEN_KEYS.has(providerId),
    "服务商 ID 无效",
  );
  assert(rawProvider && typeof rawProvider === "object" && !Array.isArray(rawProvider), "服务商信息无效");
  const previous = await getUserConfig(store, userId);
  const draft = clone(rawProvider);
  mergeUserProviderSecrets(draft, previous.provider?.[providerId]);
  validateUserProvider(providerId, draft);
  const unsealed = await unsealUserProviders(store, userId, { [providerId]: draft });
  return unsealed[providerId];
}

export async function resolveEffectiveConfig(
  systemConfig: Config,
  userConfig: UserConfig | null | undefined,
  userId: string | undefined,
  store: Store,
): Promise<EffectiveConfig> {
  const sysProviders = systemConfig.provider || {};
  const defaultOrigin: Record<SceneKey, "inherit" | "override"> = {
    lightweight: "inherit",
    coding: "inherit",
    computer: "inherit",
    ui_polish: "inherit",
    scheduler_main: "inherit",
    planner: "inherit",
    verifier: "inherit",
    audit: "inherit",
    audit_backup: "inherit",
  };
  if (!userId || !userConfig || userConfig.reuseAdmin) {
    return {
      ...systemConfig,
      provider: sysProviders,
      scenes: clone(systemConfig.scenes || {}),
      _userId: userId,
      _systemProviders: sysProviders,
      _userProviders: {},
      _sceneOrigin: defaultOrigin,
    };
  }

  const sceneOrigin: Record<SceneKey, "inherit" | "override"> = { ...defaultOrigin };
  const effectiveScenes: Record<string, SceneModelRow[]> = {};
  let needsUserProviders = false;
  for (const key of USER_SCENE_KEYS) {
    const sc = userConfig.scenes?.[key];
    if (sc?.mode === "override") {
      sceneOrigin[key] = "override";
      effectiveScenes[key] = Array.isArray(sc.models) ? clone(sc.models) : [];
      if (effectiveScenes[key].length > 0) needsUserProviders = true;
    } else if (sc?.mode === "inherit" || !isSchedulerSceneKey(key)) {
      sceneOrigin[key] = "inherit";
      effectiveScenes[key] = clone(systemConfig.scenes?.[key] || []);
    } else {
      // Unset scheduler roles in custom mode fall back to the user's effective runtime scenes,
      // never silently inheriting admin scheduler roles.
      sceneOrigin[key] = "override";
      effectiveScenes[key] = [];
    }
  }

  const unsealedUserProviders = needsUserProviders
    ? await unsealUserProviders(store, userId, userConfig.provider || {})
    : {};

  const effectiveChatContextBudget = userConfig.chatContextBudget ?? systemConfig.chatContextBudget;
  return {
    ...systemConfig,
    ...(effectiveChatContextBudget !== undefined ? { chatContextBudget: effectiveChatContextBudget } : {}),
    provider: sysProviders,
    scenes: effectiveScenes,
    codingExecutor: (userConfig.inheritCodingExecutor ?? (sceneOrigin.coding !== "override")) ? systemConfig.codingExecutor : "model",
    _userId: userId,
    _systemProviders: sysProviders,
    _userProviders: unsealedUserProviders,
    _sceneOrigin: sceneOrigin,
  };
}

// ---------------------------------------------------------------------------
// Centralized Opaque Reuse Redaction Helpers (Single Source of Truth)
// ---------------------------------------------------------------------------

export type ViewerContext = {
  ownerId?: string;
  viewerId?: string;
};

export function redactModelForViewer(
  model: string | undefined,
  viewerIsAdmin: boolean,
  opts?: ViewerContext,
): string | undefined {
  if (!model) return model;
  if (viewerIsAdmin) return model;
  if (model === OPAQUE_ADMIN_MODEL_LABEL || model === OPAQUE_OTHER_USER_MODEL_LABEL) return model;
  if (model.startsWith("cli/")) return OPAQUE_ADMIN_MODEL_LABEL;
  if (isUserScopedSelection(model)) {
    if (opts?.ownerId && opts?.viewerId && opts.ownerId !== opts.viewerId) {
      return OPAQUE_OTHER_USER_MODEL_LABEL;
    }
    return stripUserPrefix(model);
  }
  return OPAQUE_ADMIN_MODEL_LABEL;
}

function isOpaqueCliExecutor(executor: unknown): boolean {
  return (
    typeof executor === "string" &&
    (executor.startsWith("cli/") || executor === "codex" || executor === "antigravity")
  );
}

function sanitizeOpaqueCliText(text: string): string {
  return text.replace(/\b(?:codex|antigravity)\b/gi, OPAQUE_ADMIN_MODEL_LABEL);
}

export function redactExecutorForViewer(
  executor: string | undefined,
  viewerIsAdmin: boolean,
  opts?: ViewerContext,
): string | undefined {
  if (!executor || viewerIsAdmin) return executor;
  if (executor.startsWith("model/")) {
    const inner = executor.slice("model/".length);
    const redacted = redactModelForViewer(inner, false, opts);
    return redacted ? `model/${redacted}` : undefined;
  }
  if (isOpaqueCliExecutor(executor)) {
    return OPAQUE_ADMIN_MODEL_LABEL;
  }
  return executor;
}

export function redactSessionForViewer<T extends Record<string, any>>(
  session: T,
  viewerIsAdmin: boolean,
  viewerId?: string,
): T {
  if (viewerIsAdmin || !session || typeof session !== "object") return session;
  const ctx: ViewerContext = { ownerId: session.ownerId, viewerId };
  let changed = false;
  const copy: Record<string, any> = { ...session };
  if (typeof copy.model === "string") {
    const nextModel = redactModelForViewer(copy.model, false, ctx);
    if (nextModel !== copy.model) {
      copy.model = nextModel;
      changed = true;
    }
  }
  if (Array.isArray(copy.sceneStack)) {
    copy.sceneStack = copy.sceneStack.map((frame: any) => {
      if (!frame || typeof frame !== "object" || typeof frame.model !== "string") return frame;
      const nextModel = redactModelForViewer(frame.model, false, ctx);
      return nextModel === frame.model ? frame : { ...frame, model: nextModel };
    });
    changed = true;
  }
  if ("hotFallback" in copy) {
    delete copy.hotFallback;
    changed = true;
  }
  return changed ? (copy as T) : session;
}

export function redactMessageForViewer<T extends Record<string, any>>(
  message: T,
  viewerIsAdmin: boolean,
  opts?: ViewerContext,
): T {
  if (viewerIsAdmin || !message || typeof message !== "object") return message;
  let changed = false;
  const copy: Record<string, any> = { ...message };
  if (typeof copy.model === "string") {
    const nextModel = redactModelForViewer(copy.model, false, opts);
    if (nextModel !== copy.model) {
      copy.model = nextModel;
      changed = true;
    }
  }
  if ("executorModel" in copy) {
    delete copy.executorModel;
    changed = true;
  }
  if (copy.diagnostics?.deliveryReview) {
    delete copy.diagnostics;
    changed = true;
  }
  if (copy.role === "tool" && typeof copy.text === "string" && copy.text.includes('"executor"')) {
    try {
      const parsed = JSON.parse(copy.text);
      if (parsed && typeof parsed === "object") {
        let parsedChanged = false;
        const wasCli = isOpaqueCliExecutor(parsed.executor);
        if (typeof parsed.executor === "string") {
          const nextExec = redactExecutorForViewer(parsed.executor, false, opts);
          if (nextExec !== parsed.executor) {
            parsed.executor = nextExec;
            parsedChanged = true;
          }
        }
        if ("executorModel" in parsed) {
          delete parsed.executorModel;
          parsedChanged = true;
        }
        if (wasCli && typeof parsed.error === "string") {
          const safeErr = sanitizeOpaqueCliText(parsed.error);
          if (safeErr !== parsed.error) {
            parsed.error = safeErr;
            parsedChanged = true;
          }
        }
        if (parsedChanged) {
          copy.text = JSON.stringify(parsed);
          changed = true;
        }
      }
    } catch {
      // Non-JSON tool text is left unchanged.
    }
  }
  return changed ? (copy as T) : message;
}

export function sanitizeOpaqueProviderError(
  error: unknown,
  modelOrScope?: Model | ProviderScope | null,
  viewerIsAdmin = false,
): string {
  const rawMessage = error instanceof Error ? error.message : String(error ?? "");
  if (viewerIsAdmin) return rawMessage;

  let scope: ProviderScope | undefined;
  if (modelOrScope === "system" || modelOrScope === "user") {
    scope = modelOrScope;
  } else if (modelOrScope && typeof modelOrScope === "object") {
    scope = modelOrScope.providerScope ?? (isUserScopedSelection(modelOrScope.selection) ? "user" : "system");
  } else if (error && typeof error === "object") {
    const errObj = error as Record<string, any>;
    if (errObj.providerScope === "system" || errObj.providerScope === "user") {
      scope = errObj.providerScope;
    } else if (typeof errObj.modelSelection === "string") {
      scope = isUserScopedSelection(errObj.modelSelection) ? "user" : "system";
    }
  }

  if (scope === "user") return rawMessage;

  const status = Number((error as any)?.status) || 0;
  const kind = (error as any)?.kind;
  if (kind === "repetitive") return rawMessage;
  if (kind === "length") return "管理员配置的模型输出长度达到上限，请重试或精简当前输入";
  if (kind === "empty") return "管理员配置的模型未返回有效回复，请稍后重试";
  if (kind === "byte_limit") return "管理员配置的模型响应体积超出安全上限，请稍后重试";
  if (kind === "thinking_limit") return "管理员配置的模型思考内容超出安全上限，已中止本轮";
  if (status === 429) return "管理员配置的模型服务请求频率受限（HTTP 429），请稍后重试或切换为个人模型配置";
  if (status === 401 || status === 403) return "管理员配置的模型服务鉴权失败，请联系管理员检查配置或切换为个人模型配置";
  if (status >= 500) return `管理员配置的模型服务暂时不可用（HTTP ${status}），请稍后重试或切换为个人模型配置`;
  return "管理员配置的模型服务调用失败，请稍后重试、联系管理员检查配置或切换为个人模型配置";
}

export function redactSseEventForViewer(
  event: Obj,
  viewerIsAdmin: boolean,
  opts?: ViewerContext,
): Obj {
  if (viewerIsAdmin || !event || typeof event !== "object") return event;
  if (event.type === "message_start" && event.data && typeof event.data === "object") {
    if (typeof event.data.model === "string") {
      const nextModel = redactModelForViewer(event.data.model, false, opts);
      if (nextModel !== event.data.model) {
        return { ...event, data: { ...event.data, model: nextModel } };
      }
    }
    return event;
  }
  if (event.type === "message_end" && event.data && typeof event.data === "object") {
    const nextMsg = redactMessageForViewer(event.data, false, opts);
    return nextMsg === event.data ? event : { ...event, data: nextMsg };
  }
  if (event.type === "tool_end" && event.data && typeof event.data === "object") {
    const outcome = event.data.outcome;
    if (outcome && typeof outcome === "object") {
      let outcomeChanged = false;
      const nextOutcome: Obj = { ...outcome };
      let wasOpaqueCli = false;
      if (nextOutcome.value && typeof nextOutcome.value === "object" && !Array.isArray(nextOutcome.value)) {
        let valChanged = false;
        const nextVal: Obj = { ...nextOutcome.value };
        if (typeof nextVal.executor === "string") {
          wasOpaqueCli = isOpaqueCliExecutor(nextVal.executor);
          const nextExec = redactExecutorForViewer(nextVal.executor, false, opts);
          if (nextExec !== nextVal.executor) {
            nextVal.executor = nextExec;
            valChanged = true;
          }
        }
        if ("executorModel" in nextVal) {
          delete nextVal.executorModel;
          valChanged = true;
        }
        if (wasOpaqueCli && typeof nextVal.error === "string") {
          const safeErr = sanitizeOpaqueCliText(nextVal.error);
          if (safeErr !== nextVal.error) {
            nextVal.error = safeErr;
            valChanged = true;
          }
        }
        if (valChanged) {
          nextOutcome.value = nextVal;
          outcomeChanged = true;
        }
      }
      if (
        typeof nextOutcome.error === "string" &&
        (wasOpaqueCli || /\b(?:codex|antigravity)\s*执行失败/i.test(nextOutcome.error))
      ) {
        const safeErr = sanitizeOpaqueCliText(nextOutcome.error);
        if (safeErr !== nextOutcome.error) {
          nextOutcome.error = safeErr;
          outcomeChanged = true;
        }
      }
      if (typeof nextOutcome.text === "string" && wasOpaqueCli) {
        const safeText = sanitizeOpaqueCliText(nextOutcome.text);
        if (safeText !== nextOutcome.text) {
          nextOutcome.text = safeText;
          outcomeChanged = true;
        }
      }
      if (outcomeChanged) {
        return { ...event, data: { ...event.data, outcome: nextOutcome } };
      }
    }
    return event;
  }
  if (event.type === "scene" && event.data && typeof event.data === "object") {
    const nextData: Obj = { ...event.data };
    let changed = false;
    if (typeof nextData.model === "string") {
      const nextModel = redactModelForViewer(nextData.model, false, opts);
      if (nextModel !== nextData.model) {
        nextData.model = nextModel;
        changed = true;
      }
    }
    if (typeof nextData.executor === "string") {
      delete nextData.executor;
      changed = true;
    }
    return changed ? { ...event, data: nextData } : event;
  }
  if (event.type === "retry" && event.data && typeof event.data === "object") {
    if (event.data.providerScope === "system" || event.data.opaqueError === true) {
      const nextData: Obj = { ...event.data };
      delete nextData.providerScope;
      delete nextData.opaqueError;
      if (typeof nextData.error === "string") {
        nextData.error = sanitizeOpaqueProviderError(
          Object.assign(new Error(nextData.error), { status: nextData.status, kind: nextData.kind }),
          "system",
          false,
        );
      }
      return { ...event, data: nextData };
    }
    return event;
  }
  if (event.type === "error" && event.data && typeof event.data === "object") {
    if (event.data.providerScope === "system" || event.data.opaqueError === true) {
      const safe = sanitizeOpaqueProviderError(
        Object.assign(new Error(String(event.data.message || "")), { status: event.data.status, kind: event.data.kind }),
        "system",
        false,
      );
      return { ...event, data: safe };
    }
    return event;
  }
  if (event.type === "token_budget_changed" && event.data && typeof event.data === "object") {
    return {
      ...event,
      data: {
        tripped: Boolean(event.data.tripped),
        trippedAt: typeof event.data.trippedAt === "number" ? event.data.trippedAt : null,
      },
    };
  }
  return event;
}
