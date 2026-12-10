import { convertCatalog } from "./model-capabilities";
import { estimateCost, modelPriceIndex } from "./model-prices";
import type { RequestUsage } from "./request-usage";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import presets from "../../shared/provider-presets.json";
import snapshot from "../../shared/devin-models.json";
import type { Store } from "./store";
import type { Config, EffectiveConfig, Model } from "./config";
import { isDeepseekFlash, modelEntries, resolveHeaders, resolveModel } from "./config";
import {
  isPersonalAllowedProtocol,
  isPersonalBlockedPreset,
  isUserScopedSelection,
  stripUserPrefix,
  toUserScopedSelection,
} from "../../shared/user-config";
import { catalogContextModels, modelContext, validateContextRules } from "../../shared/context-rules";
import { Subscriptions } from "./subscriptions";
import {
  assert,
  bounded,
  clone,
  expand,
  httpURL,
  jsonRequest,
  localJSON,
  object,
  request,
  type Obj,
} from "./util";
const exec = promisify(execFile);
function execUnref(
  file: string,
  args: string[],
  options: { timeout: number; maxBuffer: number; windowsHide: boolean },
) {
  return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    const child = execFile(file, args, options, (err, stdout, stderr) => {
      if (err) reject(err);
      else resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
    child.unref();
    (child.stdout as any)?.unref?.();
    (child.stderr as any)?.unref?.();
    (child.stdin as any)?.unref?.();
  });
}
type ModelsDev = { at: number; data: Obj };
type CatalogEntry = { at: number; models: Obj; version?: string; raw?: Obj[] };
export type ProviderCatalogScope = { scope: "system" } | { scope: "user"; userId: string };
const METADATA_TTL_MS = 6 * 60 * 60 * 1000;
const MODEL_MEM_TTL_MS = 60 * 1000;
const MODEL_DISK_TTL_MS = 6 * 60 * 60 * 1000;
const BG_REFRESH_BACKOFF_MS = 60 * 1000;

export class Catalog {
  private metadata?: Promise<ModelsDev | null>;
  private metadataRefresh?: Promise<ModelsDev | null>;
  private nextMetadataAttempt = 0;
  private priceIndex?: { data: Obj; lookup: ReturnType<typeof modelPriceIndex> };
  refreshPrices = false;

  async modelMetadata(refresh = false) {
    const cached = await (this.metadata ??= this.store.get<ModelsDev | null>("models.dev", null).catch(() => null));
    if (!refresh || (cached && Date.now() - cached.at < METADATA_TTL_MS)) return cached;
    if (this.metadataRefresh) return this.metadataRefresh;
    if (Date.now() < this.nextMetadataAttempt) return cached;
    this.nextMetadataAttempt = Date.now() + 5 * 60000;
    this.metadataRefresh = (async () => {
      try {
        // Public catalog only: no model request, credential or account is sent here.
        const response = await request("https://models.dev/api.json", {}, 20000);
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          return cached;
        }
        const data = object(JSON.parse((await bounded(response, 16 << 20)).toString("utf8")));
        if (!Object.values(data).some((provider) => Object.keys(object(provider?.models)).length)) return cached;
        const fresh = { at: Date.now(), data };
        await this.store.put("models.dev", fresh);
        this.metadata = Promise.resolve(fresh);
        return fresh;
      } catch { return cached; }
    })().finally(() => { this.metadataRefresh = undefined; });
    return this.metadataRefresh;
  }

  isMetadataStale(metadata: ModelsDev | null) {
    return !metadata || Date.now() - metadata.at >= METADATA_TTL_MS;
  }

  priceLookupFor(data: Obj) {
    if (this.priceIndex?.data !== data) this.priceIndex = { data, lookup: modelPriceIndex(data) };
    return this.priceIndex.lookup;
  }

  async requestEstimate(usage: RequestUsage) {
    if (usage.reportedNanos !== undefined || !usage.usageComplete) return;
    const metadata = await this.modelMetadata();
    if (this.refreshPrices && this.isMetadataStale(metadata)) {
      // Use the last quote without waiting on a network refresh in the model's path.
      void this.modelMetadata(true);
    }
    if (!metadata) return;
    return estimateCost(this.priceLookupFor(metadata.data)(usage.modelId), usage);
  }
  cache = new Map<string, CatalogEntry>();
  private inflightModels = new Map<string, Promise<CatalogEntry>>();
  private bgRefresh = new Map<string, Promise<void>>();
  private bgBackoff = new Map<string, number>();
  constructor(
    public store: Store,
    public auth: Subscriptions,
  ) {}
  async provider(raw: Obj, config: Config, scope?: ProviderCatalogScope) {
    validateContextRules(raw.contextRules);
    const p = clone(raw);
    if (scope?.scope === "user") {
      assert(
        !isPersonalBlockedPreset(p.preset) && !p.localAuth && p.preset !== "workbuddy",
        "个人配置不支持本地或订阅登录类服务商，请使用 API Key 方式接入",
      );
      const preset = presets.find((v) => v.id === p.preset);
      p.options = { ...p.options };
      if (!p.options.baseURL && !p.baseURL && preset)
        p.options.baseURL = preset.baseURL;
      p.api ??= /minimax|kimi-code/.test(p.preset || "")
        ? "anthropic-messages"
        : "openai-completions";
      assert(
        isPersonalAllowedProtocol(p.api),
        `个人配置不支持协议 ${p.api}`,
      );
      p.models = modelEntries(p.models);
      return p;
    }
    // Keep legacy provider IDs/model references, but use one preset and an explicit login channel.
    if (p.preset === "workbuddy") {
      p.preset = "codebuddy";
      p.options = { ...p.options, codebuddySource: "workbuddy" };
    }
    const preset = presets.find((v) => v.id === p.preset);
    const source =
      p.preset === "local-codex"
        ? "codex"
        : p.preset === "local-claude-code"
          ? "claude-code"
          : p.preset === "codebuddy"
            ? p.options?.codebuddySource === "workbuddy" ? "workbuddy" : "codebuddy"
            : p.preset === "devin" ? "devin" : undefined;
    if (source) {
      const local = await this.auth.load(source, await this.store.get("paths", {}));
      const subscription = !!local.localAuth;
      const options = { ...local.options, ...p.options };
      options.apiKey = local.options.apiKey;
      if (["codebuddy", "workbuddy"].includes(source)) options.codebuddySource = source;
      if (subscription) {
        options.baseURL = local.options.baseURL;
        options.headers = local.options.headers;
      }
      return {
        ...local,
        ...p,
        api: subscription ? local.api : local.api,
        localAuth: local.localAuth,
        options,
        models: { ...catalogContextModels(local.models), ...modelEntries(p.models) },
      };
    }
    p.options = { ...p.options };
    if (!p.options.baseURL && !p.baseURL && preset)
      p.options.baseURL = preset.baseURL;
    p.api ??= /minimax|kimi-code/.test(p.preset || "")
      ? "anthropic-messages"
      : "openai-completions";
    p.models = modelEntries(p.models);
    return p;
  }
  identity(p: Obj, scope?: ProviderCatalogScope) {
    const isUser = scope?.scope === "user";
    const allowEnvExpand = !isUser;
    const rawKey = String(p.options?.apiKey || p.apiKey || "");
    const headers = (() => {
      try {
        return resolveHeaders(p, undefined, undefined, { allowEnvExpand });
      } catch {
        return p.options?.headers ?? p.headers;
      }
    })();
    const digest = createHash("sha256")
      .update(
        JSON.stringify({
          scope: isUser ? "user" : "system",
          userId: isUser ? scope.userId : undefined,
          api: p.api,
          base: p.options?.baseURL || p.baseURL,
          key: allowEnvExpand ? expand(rawKey) : rawKey,
          headers,
          options: p.options,
        }),
      )
      .digest("hex");
    return isUser ? `user:${scope.userId}:${digest}` : `sys:${digest}`;
  }
  evictUserCache(userId: string) {
    if (!userId) return;
    const prefix = `user:${userId}:`;
    for (const key of [...this.cache.keys()]) {
      if (key.startsWith(prefix)) this.cache.delete(key);
    }
    for (const key of [...this.bgBackoff.keys()]) {
      if (key.startsWith(prefix)) this.bgBackoff.delete(key);
    }
    for (const key of [...this.bgRefresh.keys()]) {
      if (key.startsWith(prefix)) this.bgRefresh.delete(key);
    }
    for (const key of [...this.inflightModels.keys()]) {
      if (key.startsWith(prefix)) this.inflightModels.delete(key);
    }
  }
  async purgeUserCache(userId: string) {
    if (!userId) return;
    this.evictUserCache(userId);
    await this.store.run("DELETE FROM objects WHERE kind='model-cache' AND id LIKE ?", `user:${userId}:%`);
  }
  private buildDevinCatalog(p: Obj, data: Obj, version: string) {
    const models: Obj = {};
    const raw: Obj[] = (data.families || []).filter((f: Obj) => f.slug !== "fusion");
    for (const family of raw) {
      const bundled = snapshot.families.find((f) => f.slug === family.slug);
      for (const m of family.variants || [])
        if (m.model_uid && m.model_uid !== "adaptive") {
          const supportsImages =
            m.supports_images ??
            bundled?.variants?.find((v) => v.model_uid === m.model_uid)?.supports_images ??
            bundled?.variants?.[0]?.supports_images ??
            false;
          models[m.model_uid] = {
            name: m.label || m.model_uid,
            limit: {
              context: m.max_context_tokens || 128000,
              output: Math.min(128000, m.max_output_tokens || 128000),
            },
            // CLI models list 不含模态；快照 supports_images 来自 ACP cognition.ai/supportsImages。
            modalities: { input: supportsImages ? ["text", "image"] : ["text"] },
            options: {
              supportsReasoningEffort: false,
              supportsThinkingToggle: false,
            },
          };
        }
    }
    if (p.options?.devinModel && p.options.devinModel !== "adaptive") {
      const uid = this.devinModel(raw, p.options.devinModel);
      models.devin = {
        ...models[uid],
        localModel: uid,
        name: "Devin（跟随 CLI 默认模型）",
      };
    }
    return { models, version, raw };
  }
  private triggerBackgroundRefresh(p: Obj, identity: string, scope?: ProviderCatalogScope) {
    if (this.bgRefresh.has(identity) || this.inflightModels.has(identity)) return;
    if ((this.bgBackoff.get(identity) || 0) > Date.now()) return;
    const task = this.fetchModels(p, identity, true, true, scope)
      .then(() => {
        this.bgBackoff.delete(identity);
      })
      .catch(() => {
        this.bgBackoff.set(identity, Date.now() + BG_REFRESH_BACKOFF_MS);
      })
      .finally(() => {
        if (this.bgRefresh.get(identity) === task) this.bgRefresh.delete(identity);
      });
    this.bgRefresh.set(identity, task);
  }
  async models(
    p: Obj,
    force = false,
    scope?: ProviderCatalogScope,
  ): Promise<{ models: Obj; version?: string; raw?: Obj[] }> {
    const identity = this.identity(p, scope);
    const now = Date.now();
    // Check 60s in-memory cache first before touching persistent DB storage.
    const cached = this.cache.get(identity);
    if (!force && cached && now - cached.at < MODEL_MEM_TTL_MS) return cached;
    const isDynamic = scope?.scope !== "user" && (p.api === "codebuddy" || p.api === "devin");
    if (!force) {
      const saved = await this.store.object<CatalogEntry>("model-cache", identity);
      if (saved && now - Number(saved.at || 0) < MODEL_DISK_TTL_MS) {
        this.cache.set(identity, saved);
        if (isDynamic && now - Number(saved.at || 0) >= MODEL_MEM_TTL_MS) {
          this.triggerBackgroundRefresh(p, identity, scope);
        }
        return saved;
      }
      // Stale-while-revalidate for codebuddy/devin: serve stale cache immediately and refresh in background.
      const stale = cached || saved;
      if (isDynamic && stale && stale.models && Object.keys(stale.models).length > 0) {
        this.cache.set(identity, stale);
        this.triggerBackgroundRefresh(p, identity, scope);
        return stale;
      }
      // Cold-start devin: serve bundled snapshot immediately and probe CLI in background (never block 30s).
      if (scope?.scope !== "user" && p.api === "devin") {
        const result: CatalogEntry = {
          at: now,
          ...this.buildDevinCatalog(p, clone(snapshot), "3000.11.228"),
        };
        this.cache.set(identity, result);
        this.triggerBackgroundRefresh(p, identity, scope);
        return result;
      }
    }
    return await this.fetchModels(p, identity, force, false, scope);
  }
  private async fetchModels(
    p: Obj,
    identity: string,
    force: boolean,
    background: boolean,
    scope?: ProviderCatalogScope,
  ): Promise<CatalogEntry> {
    if (!force) {
      const existing = this.inflightModels.get(identity);
      if (existing) return existing;
    }
    const isUser = scope?.scope === "user";
    if (isUser) {
      assert(
        !p.localAuth && isPersonalAllowedProtocol(p.api),
        "个人配置不支持本地或订阅登录类服务商",
      );
    }
    const task = (async (): Promise<CatalogEntry> => {
      let models: Obj = {},
        version: string | undefined,
        raw: Obj[] | undefined;
      if (p.api === "codebuddy") {
        const url = new URL("/v3/config", p.options.baseURL);
        const response = await jsonRequest(url.href, {
          headers: {
            Authorization: "Bearer " + p.options.apiKey,
            ...p.options.headers,
          },
        });
        assert(
          response.code === 0 && Array.isArray(response.data?.models),
          "Invalid CodeBuddy catalog",
        );
        const merged = new Map<string, Obj>();
        for (const m of response.data.models)
          if (typeof m?.id === "string") merged.set(m.id, { ...merged.get(m.id), ...m });
        const allowed = response.data.agents?.find((a: Obj) => a.name === "cli")?.models;
        raw = (Array.isArray(allowed) ? allowed : [...merged.keys()])
          .filter((id: unknown) => typeof id === "string")
          .map((id: string) => merged.get(id) || { id });
        assert(raw!.length, "CodeBuddy / WorkBuddy has no available models");
        for (const m of raw!) {
          const variants = Object.fromEntries(
            [
              ...(m.reasoning?.supportedEfforts || []),
              ...(m.reasoning?.canDisableThinking ? ["none"] : []),
            ].map((e) => [e, { reasoningEffort: e }]),
          );
          models[m.id] = {
            name: m.name || m.id,
            limit: {
              context:
                m.contextWindow?.defaultLength ||
                m.maxAllowedSize ||
                m.maxInputTokens ||
                128000,
              output: m.maxOutputTokens || 32000,
            },
            modalities: {
              input: m.supportsImages ? ["text", "image"] : ["text"],
            },
            reasoning: m.supportsReasoning || !!Object.keys(variants).length,
            variants,
            options: {
              supportsReasoningEffort: !!m.reasoning?.supportedEfforts,
              supportsThinkingToggle: !!m.reasoning?.canDisableThinking,
            },
          };
        }
        const defaultID = raw!.find((m) => m.id === p.options.codebuddyModel)?.id || raw![0].id;
        models[p.options.codebuddySource || "codebuddy"] = {
          ...models[defaultID],
          name: "CodeBuddy / WorkBuddy（默认模型）",
          localModel: defaultID,
        };
      } else if (p.api === "devin") {
        let data: Obj = clone(snapshot);
        version = "3000.11.228";
        try {
          const binary = p.options.devinCli || "devin";
          const runExec = background ? execUnref : exec;
          const [catalog, v] = await Promise.all([
            runExec(binary, ["models", "list", "--format", "json"], {
              timeout: 30000,
              maxBuffer: 32 << 20,
              windowsHide: true,
            }),
            runExec(binary, ["version"], {
              timeout: 30000,
              maxBuffer: 1024,
              windowsHide: true,
            }),
          ]);
          data = JSON.parse(catalog.stdout);
          version = v.stdout.match(/\d+\.\d+\.\d+/)?.[0] || version;
          assert(
            Array.isArray(data.families) && data.families.length,
            "Invalid Devin CLI catalog",
          );
        } catch {
          /* The reference provider uses the bundled versioned catalog when CLI is absent. */
        }
        const built = this.buildDevinCatalog(p, data, version);
        models = built.models;
        version = built.version;
        raw = built.raw;
      } else {
        const allowEnvExpand = !isUser;
        const rawBase = String(p.options?.baseURL || p.baseURL || "");
        const rawKey = String(p.options?.apiKey || p.apiKey || "");
        let base = allowEnvExpand ? expand(rawBase) : rawBase,
          key = allowEnvExpand ? expand(rawKey) : rawKey,
          headers: Obj = resolveHeaders(p, undefined, undefined, { allowEnvExpand });
        if (!isUser && p.localAuth) {
          const auth = await this.auth.credentials(p.localAuth);
          key = auth.key;
          headers = auth.headers;
        }
        httpURL(base);
        let url =
          base.replace(/\/$/, "") +
          (p.api === "anthropic-messages" && !base.endsWith("/v1")
            ? "/v1/models"
            : "/models");
        if (!isUser && p.localAuth === "codex") url += "?client_version=0.134.0";
        const budget = { bytes: 16 << 20 };
        const preset = presets.find((v) => v.id === p.preset);
        const needsMetadata =
          !!preset?.modelsDev ||
          (isUser
            ? ["commandcode", "opendesign"].includes(p.preset)
            : ["commandcode", "opendesign", "local-codex", "local-claude-code"].includes(p.preset));
        const metadata = await this.modelMetadata(needsMetadata);
        const entriesAll: Obj[] = [];
        let availability = true;
        let cursor = "";
        const seen = new Set<string>();
        for (let page = 0; page < 1000; page++) {
          const current = new URL(url);
          if (cursor) current.searchParams.set("after_id", cursor);
          const h: Obj = { ...headers };
          if (key)
            h[
              p.api === "anthropic-messages" && !p.localAuth
                ? "x-api-key"
                : "Authorization"
            ] =
              p.api === "anthropic-messages" && !p.localAuth
                ? key
                : "Bearer " + key;
          if (p.api === "anthropic-messages")
            h["anthropic-version"] = "2023-06-01";
          let data: Obj;
          try {
            data = await jsonRequest(current.href, { headers: h });
          } catch (e) {
            if (
              !entriesAll.length &&
              preset?.modelsDev &&
              metadata?.data?.[p.preset]
            ) {
              availability = false;
              break;
            }
            throw e;
          }
          budget.bytes -= Buffer.byteLength(JSON.stringify(data));
          assert(budget.bytes >= 0, "Model catalog exceeds 16MiB");
          const entries = p.localAuth === "codex" ? data.models : data.data;
          assert(Array.isArray(entries), "Model catalog missing data/models");
          entriesAll.push(
            ...entries
              .filter((m: Obj) => m.visibility !== "hide")
              .map((m: Obj) =>
                p.localAuth === "codex"
                  ? {
                      ...m,
                      id: m.slug,
                      name: m.display_name,
                      reasoning_options: m.supported_reasoning_levels
                        ? [
                            {
                              type: "effort",
                              values: m.supported_reasoning_levels.map(
                                (v: Obj) => v.effort,
                              ),
                            },
                          ]
                        : m.reasoning_options,
                    }
                  : m,
              ),
          );
          if (p.localAuth === "codex" || !data.has_more) break;
          assert(
            typeof data.last_id === "string" && !seen.has(data.last_id),
            "Invalid/repeated model cursor",
          );
          cursor = data.last_id;
          seen.add(cursor);
          assert(page < 999, "Model catalog page limit reached");
        }
        const catalogID =
          p.preset || "";
        models = convertCatalog(
          availability ? { data: entriesAll } : null,
          preset?.modelsDev ? metadata?.data?.[catalogID] : undefined,
          metadata?.data,
          catalogID,
        );
        for (const model of Object.values(models) as Obj[])
          if (!model.api) model.api = p.api;
        if (p.localAuth === "claude-code") {
          for (const alias of [
            "sonnet",
            "opus",
            "haiku",
            "sonnet[1m]",
            "opus[1m]",
          ]) {
            const family = alias.replace("[1m]", "");
            const candidates = Object.keys(models)
              .filter((key) => key.includes(family))
              .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
            if (candidates.length)
              models[alias] = {
                ...models[candidates[0]],
                localModel: candidates[0],
                limit: {
                  ...models[candidates[0]].limit,
                  ...(alias.endsWith("[1m]") ? { context: 1000000 } : {}),
                },
              };
          }
        }
      }
      const result: CatalogEntry = { at: Date.now(), models, version, raw };
      this.cache.set(identity, result);
      if (background) {
        await this.store.save("model-cache", identity, result).catch(() => {});
      } else {
        await this.store.save("model-cache", identity, result);
      }
      return result;
    })();
    if (!force) this.inflightModels.set(identity, task);
    try {
      return await task;
    } finally {
      if (this.inflightModels.get(identity) === task) this.inflightModels.delete(identity);
    }
  }
  devinModel(families: Obj[], requested: string, effort?: string) {
    let uid = requested;
    const variants = families.flatMap((f) => f.variants || []);
    if (!variants.some((v) => v.model_uid === uid)) {
      const family = families.find(
        (f) => f.slug === uid || f.aliases?.includes(uid),
      );
      if (family) uid = family.variants?.[0]?.model_uid;
    }
    assert(
      uid !== "adaptive",
      "Devin Adaptive is not implemented by the reference protocol; select a concrete model",
    );
    if (effort) {
      assert(
        ["none", "minimal", "low", "medium", "high", "xhigh", "max"].includes(
          effort,
        ),
        "Invalid Devin effort",
      );
      const suffix = uid.endsWith("-priority") ? "-priority" : "";
      const base = uid.slice(0, uid.length - suffix.length || undefined);
      assert(
        /-(none|minimal|low|medium|high|xhigh|max)$/.test(base),
        "Model does not support effort selection",
      );
      uid =
        base.replace(
          /-(none|minimal|low|medium|high|xhigh|max)$/,
          "-" + effort,
        ) + suffix;
    }
    assert(
      variants.some((v) => v.model_uid === uid),
      "Devin model/effort not found",
    );
    return uid;
  }
  async resolve(config: Config | EffectiveConfig, selection = config.model) {
    const effective = config as EffectiveConfig;
    if (isUserScopedSelection(selection)) {
      try {
        const userId = effective._userId;
        assert(userId, "User context required for personal model");
        const bare = stripUserPrefix(selection);
        const base = bare.split("/variant/")[0],
          providerID = base.split("/")[0];
        const rawProvider = effective._userProviders?.[providerID];
        assert(rawProvider, "User provider not configured");
        const scope: ProviderCatalogScope = { scope: "user", userId };
        const p = await this.provider(rawProvider, config, scope);
        if (p.preset || !Object.keys(p.models || {}).length) {
          const dynamic = await this.models(p, false, scope);
          p.models = { ...catalogContextModels(dynamic.models), ...modelEntries(p.models) };
        }
        const nextEffective: EffectiveConfig = {
          ...effective,
          _userProviders: { ...effective._userProviders, [providerID]: p },
        };
        return resolveModel(nextEffective, selection, { allowEnvExpand: false, allowLocalAuth: false });
      } catch (err: any) {
        if (err && typeof err === "object" && !err.providerScope) err.providerScope = "user";
        throw err;
      }
    }
    try {
      const base = selection.split("/variant/")[0],
        providerID = base.split("/")[0];
      const sysProviders = effective._systemProviders ?? config.provider;
      assert(sysProviders?.[providerID], "Provider not configured");
      const scope: ProviderCatalogScope = { scope: "system" };
      const p = await this.provider(sysProviders[providerID], config, scope);
      let dynamic: any;
      if (
        p.preset ||
        ["codebuddy", "devin"].includes(p.api) ||
        !Object.keys(p.models || {}).length
      ) {
        dynamic = await this.models(p, false, scope);
        p.models = { ...catalogContextModels(dynamic.models), ...modelEntries(p.models) };
        if (p.api === "codebuddy") {
          const alias = p.options.codebuddySource || "codebuddy";
          // Old saved alias mappings must not override the current account's available default.
          p.models[alias].localModel = dynamic.models[alias].localModel;
        }
      }
      const updatedProviders = { ...sysProviders, [providerID]: p };
      const resolvedConfig: EffectiveConfig = effective._systemProviders
        ? { ...effective, _systemProviders: updatedProviders }
        : { ...config, provider: updatedProviders };
      const model = resolveModel(resolvedConfig, selection);
      if (p.localAuth) {
        const auth = await this.auth.credentials(p.localAuth);
        model.apiKey = auth.key;
        model.headers = auth.headers;
      }
      if (model.api === "codebuddy") {
        dynamic ??= await this.models(p, false, scope);
        const info = dynamic.raw?.find((v: Obj) => v.id === model.id);
        assert(info, "CodeBuddy model is unavailable");
        model.options.__nativeSupportsToolCall = info.supportsToolCall;
        const effort =
          model.options.reasoningEffort || model.options.reasoning_effort;
        if (effort)
          assert(
            info.reasoning?.supportedEfforts?.includes(effort) ||
              (effort === "none" && info.reasoning?.canDisableThinking),
            "CodeBuddy model does not support this reasoning effort",
          );
        model.maxOutputTokens = Math.min(
          model.maxOutputTokens,
          info.maxOutputTokens || Infinity,
        );
        model.headers = { ...model.headers, "X-Request-ID": randomUUID() };
        if (
          model.options.reasoning_summary === undefined &&
          (info.supportsReasoning || effort) &&
          !["none", "off"].includes(effort)
        )
          model.options.reasoning_summary = "auto";
      }
      if (model.api === "devin") {
        dynamic ??= await this.models(p, false, scope);
        model.id = this.devinModel(
          dynamic.raw,
          model.id,
          model.options.reasoningEffort || model.options.reasoning_effort,
        );
        model.options.__devinVersion = dynamic.version;
        model.options.requiresReasoningContentOnAssistantMessages ??= true;
      }
      return model;
    } catch (err: any) {
      if (err && typeof err === "object" && !err.providerScope) err.providerScope = "system";
      throw err;
    }
  }
  async listUserModels(
    userConfig: { provider?: Record<string, Obj> },
    userId: string,
    force = false,
  ) {
    assert(userId, "userId required");
    const scope: ProviderCatalogScope = { scope: "user", userId };
    const dummyConfig: Config = { model: "", provider: {} };
    const entries = Object.entries(userConfig?.provider || {});
    const groups = await Promise.all(
      entries.map(async ([id, raw]) => {
        const rows: Obj[] = [];
        try {
          const p = await this.provider(raw, dummyConfig, scope);
          let models = modelEntries(p.models);
          if (p.preset || !Object.keys(models).length) {
            models = { ...catalogContextModels((await this.models(p, force, scope)).models), ...models };
          }
          for (const [key, m] of Object.entries(models)) {
            if (
              raw.modelFilter?.length &&
              !raw.modelFilter.some((v: string) =>
                (key + " " + m.name).toLowerCase().includes(v.toLowerCase()),
              )
            )
              continue;
            const variants = Object.keys(m.variants || {});
            if (isDeepseekFlash(m.localModel || key) && !variants.includes("niu-m")) variants.push("niu-m");
            rows.push({
              id: toUserScopedSelection(id, key),
              displayId: `${id}/${key}`,
              name: m.name || key,
              variants,
              api: m.api || p.api,
              supportsImages:
                m.supportsImages ??
                m.modalities?.input?.includes("image") ??
                false,
              context: modelContext(p, key, m).context,
              output: m.limit?.output,
              provider: id,
              providerScope: "user" as const,
              available: true,
            });
          }
        } catch (e: any) {
          rows.push({ provider: id, providerScope: "user" as const, error: e.message, available: false });
        }
        return rows;
      }),
    );
    return groups.flat();
  }
  async list(config: Config, force = false) {
    const entries = Object.entries(config.provider || {});
    const groups = await Promise.all(
      entries.map(async ([id, raw]) => {
        const rows: Obj[] = [];
        try {
          const p = await this.provider(raw, config);
          let models = modelEntries(p.models);
          if (p.preset || !Object.keys(models).length) {
            models = { ...catalogContextModels((await this.models(p, force)).models), ...models };
          }
          for (const [key, m] of Object.entries(models)) {
            if (
              raw.modelFilter?.length &&
              !raw.modelFilter.some((v: string) =>
                (key + " " + m.name).toLowerCase().includes(v.toLowerCase()),
              )
            )
              continue;
            const variants = Object.keys(m.variants || {});
            if (isDeepseekFlash(m.localModel || key) && !variants.includes("niu-m")) variants.push("niu-m");
            rows.push({
              id: `${id}/${key}`,
              name: m.name || key,
              variants,
              api: m.api || p.api,
              supportsImages:
                m.supportsImages ??
                m.modalities?.input?.includes("image") ??
                false,
              context: modelContext(p, key, m).context,
              output: m.limit?.output,
              provider: id,
              available: true,
            });
          }
        } catch (e: any) {
          rows.push({ provider: id, error: e.message, available: false });
        }
        return rows;
      }),
    );
    return groups.flat();
  }
}
