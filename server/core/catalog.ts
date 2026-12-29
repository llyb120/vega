import { observeLimits, applyObservedLimits, type LimitObservation } from "../../shared/directory-limits";
import { modelOutput, outputTokens } from "../../shared/output-limit";
import { catalogLabels, observedName } from "../../shared/model-names";
import { ecoBase } from "./eco-efforts";
import { convertCatalog, enrichSavedModelsCapabilities, alignOpendesignEco, directoryCapacity } from "./model-capabilities";
import { estimateCost, modelPriceIndex } from "./model-prices";
import type { RequestUsage } from "./request-usage";
import { createHash, randomUUID } from "node:crypto";
import presets from "../../shared/provider-presets.json";
import type { Store } from "./store";
import type { Config, EffectiveConfig, Model } from "./config";
import { isDeepseekFlash, modelEntries, resolveHeaders, resolveModel } from "./config";
import {
  isPersonalAllowedProtocol,
  isPersonalBlockedPreset,
  isUserScopedSelection,
  resolveEffectiveProtocol,
  stripUserPrefix,
  toUserScopedSelection,
} from "../../shared/user-config";
import { catalogContextModels, modelContext, validateContextRules } from "../../shared/context-rules";
import {
  dedupeProviderModels,
  applyEffortCapability, chooseEffortCapability, listEffectiveVariantKeys,
  mergeCatalogModels,
  resolveEffectiveModelVariants,
} from "../../shared/reasoning-efforts";
import { Subscriptions } from "./subscriptions";
import { routeDispatcher } from "./route";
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
type ModelsDev = { at: number; data: Obj; labs?: Obj; providerEtag?: string; labEtag?: string; providerComplete?: boolean; labComplete?: boolean };
type CatalogEntry = { at: number; models: Obj; version?: string; raw?: Obj[]; observedNames?: Record<string, string> };
export type ProviderCatalogScope = { scope: "system" } | { scope: "user"; userId: string };
// A custom endpoint may use another provider's protocol/preset. Match its actual directory
// identity by complete base URL (including path), never just the hostname or model family.
function capacityProvider(p: Obj, data?: Obj): string {
  const clean = (value: unknown) => typeof value === "string" ? value.trim().replace(/\/+$/, "") : "";
  const base = clean(p.options?.baseURL || p.baseURL), preset = p.preset || "";
  if (!base) return preset;
  if (data?.[preset]?.models && (clean(data?.[preset]?.api) === base || clean(presets.find(row=>row.id===preset)?.baseURL) === base)) return preset;
  const ids = Object.keys(data || {}).filter(id => clean(data![id]?.api) === base);
  return ids.length === 1 ? ids[0] : "";
}
const METADATA_TTL_MS = 6 * 60 * 60 * 1000;
const MODEL_MEM_TTL_MS = 60 * 1000;
const MODEL_DISK_TTL_MS = 6 * 60 * 60 * 1000;
const BG_REFRESH_BACKOFF_MS = 60 * 1000;

export class Catalog {
  private metadata?: Promise<ModelsDev | null>;
  private metadataRefresh?: Promise<ModelsDev | null>;
  private nextMetadataAttempt = 0;
  private nextExplicitMetadataAttempt = 0;
  private priceIndex?: { data: Obj; lookup: ReturnType<typeof modelPriceIndex> };
  refreshPrices = false;
  onMetadataUpdated?: (metadata: ModelsDev) => void;

  async modelMetadata(refresh = false, force = false) {
    const cached = await (this.metadata ??= this.store.get<ModelsDev | null>("models.dev", null).catch(() => null));
    if (!refresh || (!force && cached && !this.isMetadataStale(cached) && cached.labComplete !== false)) return cached;
    if (this.metadataRefresh) return this.metadataRefresh;
    if (Date.now() < (force ? this.nextExplicitMetadataAttempt : this.nextMetadataAttempt)) return cached;
    this.nextExplicitMetadataAttempt = Date.now() + 15_000;
    this.nextMetadataAttempt = Date.now() + 5 * 60000;
    this.metadataRefresh = (async () => {
      try {
        // Public catalog only: no model request, credential or account is sent here.
        const readPublic = async (url: string, max: number, old?: Obj, etag?: string) => {
          const response = await request(url, etag && old ? {headers:{"If-None-Match":etag}} : {}, 20000);
          if (response.status === 304 && old) return {json:old, etag};
          if (!response.ok) { await response.body?.cancel().catch(() => {}); return undefined; }
          return {json:object(JSON.parse((await bounded(response,max)).toString("utf8"))),etag:response.headers.get("etag") || undefined};
        };
        const [providers,originals] = await Promise.all([
          readPublic("https://models.dev/api.json", 16 << 20, cached?.data, cached?.providerEtag).catch(() => undefined),
          readPublic("https://models.dev/models.json", 8 << 20, cached?.labs, cached?.labEtag).catch(() => undefined),
        ]);
        const data=providers?.json, labs=originals?.json;
        const validProviders = !!data && Object.values(data).some((provider) => Object.keys(object(provider?.models)).length);
        const validLabs = !!labs && Object.entries(labs).some(([k,v]) => k === v?.id && !!v?.limit);
        if (!validProviders && !validLabs && !cached) return null;
        // Keep cached capability data for existing clients, but never report a stale
        // directory's missing entries as an authoritative miss after a partial outage.
        const fresh: ModelsDev = {
          at: validProviders ? Date.now() : cached?.at ?? 0,
          data: validProviders ? data! : cached?.data ?? {},
          providerEtag: validProviders ? providers?.etag : cached?.providerEtag,
          labs: validLabs ? labs : cached?.labs,
          labEtag: validLabs ? originals?.etag : cached?.labEtag,
          providerComplete: validProviders, labComplete: validLabs,
        };
        await this.store.put("models.dev", fresh);
        this.metadata = Promise.resolve(fresh);
        try { this.onMetadataUpdated?.(fresh); } catch {}
        return fresh;
      } catch { return cached; }
    })().finally(() => { this.metadataRefresh = undefined; });
    return this.metadataRefresh;
  }

  isMetadataStale(metadata: ModelsDev | null) {
    return !metadata || metadata.providerComplete === false || Date.now() - metadata.at >= METADATA_TTL_MS;
  }

  priceLookupFor(data: Obj) {
    if (this.priceIndex?.data !== data) this.priceIndex = { data, lookup: modelPriceIndex(data) };
    return this.priceIndex.lookup;
  }

  async requestEstimate(usage: RequestUsage, configuredPrice?: Obj) {
    if (usage.reportedNanos !== undefined || !usage.usageComplete) return;
    if (configuredPrice && Object.keys(configuredPrice).length) {
      return estimateCost(configuredPrice, usage);
    }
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
            : undefined;
    if (source) {
      const local = await this.auth.load(source);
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
        models: mergeCatalogModels(catalogContextModels(local.models), modelEntries(p.models)),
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
          preset: p.preset || "openai-compatible",
          catalogRevision: "models-dev-capacity-v1",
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
  ): Promise<Omit<CatalogEntry, "at">> {
    const identity = this.identity(p, scope);
    const now = Date.now();
    // Check 60s in-memory cache first before touching persistent DB storage.
    const cached = this.cache.get(identity);
    // Re-read old Eco rows once: older caches discarded explicit negative declarations.
    // Keep the connection identity and all its retained capacity observations intact.
    const usable = (entry: CatalogEntry) => p.api === "codebuddy" || Object.entries(entry.models || {}).every(([id,m])=>!ecoBase(id) || m.effortCapability?.sku === id);
    if (!force && cached && now - cached.at < MODEL_MEM_TTL_MS && usable(cached)) return cached;
    const isDynamic = scope?.scope !== "user" && p.api === "codebuddy";
    if (!force) {
      const saved = await this.store.object<CatalogEntry>("model-cache", identity);
      if (saved && now - Number(saved.at || 0) < MODEL_DISK_TTL_MS && usable(saved)) {
        this.cache.set(identity, saved);
        if (isDynamic && now - Number(saved.at || 0) >= MODEL_MEM_TTL_MS) {
          this.triggerBackgroundRefresh(p, identity, scope);
        }
        return saved;
      }
      // Stale-while-revalidate for codebuddy: serve stale cache immediately and refresh in background.
      const stale = cached || saved;
      if (isDynamic && stale && stale.models && Object.keys(stale.models).length > 0) {
        this.cache.set(identity, stale);
        this.triggerBackgroundRefresh(p, identity, scope);
        return stale;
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
    // Force means bypass the cached response, not race another in-flight discovery
    // of the same connection and let its slower reply overwrite the cache.
    const existing = this.inflightModels.get(identity);
    if (existing) return existing;
    const isUser = scope?.scope === "user";
    if (isUser) {
      assert(
        !p.localAuth && isPersonalAllowedProtocol(p.api),
        "个人配置不支持本地或订阅登录类服务商",
      );
    }
    const task = (async (): Promise<CatalogEntry> => {
      let models: Obj = {}, observedNames: Record<string, string> = {},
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
          const cap = outputTokens(m.maxOutputTokens);
          models[m.id] = {
            ...(cap ? { providerOutputCap: cap } : {}),
            ...(m.name ? { name: m.name } : {}),
            providerContextCap: outputTokens(m.maxAllowedSize || m.contextWindow?.maxLength),
            channelLimits: {
              ...(cap ? {output: cap} : {}),
              ...(outputTokens(m.maxAllowedSize || m.contextWindow?.maxLength) ? {context: outputTokens(m.maxAllowedSize || m.contextWindow?.maxLength)} : {}),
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
        for (const paidId of Object.keys(models)) {
          if (!paidId.endsWith("-paid")) continue;
          const baseId = paidId.slice(0, -5);
          const baseName = String(models[baseId]?.name || "").trim();
          const paidName = String(models[paidId]?.name || "").trim();
          if (
            baseName &&
            baseName.toLowerCase() === paidName.toLowerCase() &&
            !paidName.toLowerCase().includes("paid")
          ) {
            models[paidId].name = `${paidName} (Paid)`;
          }
        }
        const meta = await this.modelMetadata(true);
        const capacityKey = capacityProvider(p, meta?.data);
        if (meta?.data && meta.providerComplete !== false) for (const [id, model] of Object.entries(models)) {
          applyObservedLimits(model, {}, { directoryLimits: directoryCapacity(meta.data[capacityKey]?.models || {}, capacityKey, id, {}, meta.labComplete === false ? undefined : meta.labs) });
        }
        observedNames = catalogLabels(models); // before synthesizing the default-model label
        const defaultID = raw!.find((m) => m.id === p.options.codebuddyModel)?.id || raw![0].id;
        models[p.options.codebuddySource || "codebuddy"] = {
          ...models[defaultID],
          name: "CodeBuddy / WorkBuddy（默认模型）",
          localModel: defaultID,
        };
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
        const metadata = await this.modelMetadata(true);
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
            const dispatcher = routeDispatcher(p.preset, p.options?.autoRoute, current.href);
            data = await jsonRequest(current.href, dispatcher ? { headers: h, dispatcher } : { headers: h });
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
        if (["local-codex", "local-claude-code"].includes(p.preset)) {
          const claudeAliases = new Set(["sonnet", "opus", "haiku", "opusplan", "sonnet[1m]", "opus[1m]", "haiku[1m]", "opusplan[1m]"]);
          const seenIds = new Set(entriesAll.map((m) => String(m?.id || "")));
          for (const id of Object.keys(modelEntries(p.models))) {
            if (!id || seenIds.has(id)) continue;
            if (p.localAuth === "claude-code" && claudeAliases.has(id)) continue;
            entriesAll.push({ id });
            seenIds.add(id);
          }
        }
        const catalogID =
          p.preset || "";
        models = convertCatalog(
          availability ? { data: entriesAll } : null,
          preset?.modelsDev ? metadata?.data?.[catalogID] : undefined,
          metadata?.data,
          catalogID,
          p.api,
          metadata?.labComplete === false ? undefined : metadata?.labs,
          capacityProvider(p, metadata?.data),
          metadata?.providerComplete !== false,
        );
        // models.dev fallback, missing names and synthesized CLI aliases are not upstream renames.
        if (availability) observedNames = Object.fromEntries(entriesAll.flatMap(entry => {
          const name = entry.name || entry.display_name;
          return typeof name === "string" && name.trim() && Object.hasOwn(models, entry.id)
            ? [[entry.id, name]] : [];
        }));
        for (const model of Object.values(models) as Obj[])
          if (!model.api && p.api && p.api !== "auto" && p.api !== "manual") model.api = p.api;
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

              };
          }
        }
      }
      // Lack of a field (including a models.dev-only fallback during a gateway outage)
      // is not permission to raise a known ceiling. Only the same scoped cache identity
      // can lend its previous ceiling; an explicit new ceiling replaces it.
      if (Object.values(models).some(row => !row.channelLimits?.context || !row.channelLimits?.output || row.effortCapability && row.effortCapability.source !== "channel")) {
        const previous = this.cache.get(identity) || await this.store.object<CatalogEntry>("model-cache", identity);
        for (const [id,row] of Object.entries(models)) {
          const prev = previous && Object.hasOwn(previous.models,id) ? previous.models[id] : undefined;
          if (row.effortCapability && prev?.effortCapability) {
            const cap = chooseEffortCapability(row.effortCapability,prev.effortCapability);
            if (cap !== row.effortCapability) applyEffortCapability(row,cap);
          }
          const prior = prev?.channelLimits;
          if (!prior) continue;
          const channel = { ...row.channelLimits }, retained: ("context"|"output")[] = [];
          for (const field of ["context","output"] as const) {
            if (!channel[field] && outputTokens(prior[field])) {
              channel[field] = prior[field];
              retained.push(field);
            }
          }
          if (retained.length) applyObservedLimits(row,row,{channelLimits:{...channel,retained}});
        }
      }
      const result: CatalogEntry = { at: Date.now(), models, version, raw, observedNames };
      this.cache.set(identity, result);
      if (background) {
        await this.store.save("model-cache", identity, result).catch(() => {});
      } else {
        await this.store.save("model-cache", identity, result);
      }
      return result;
    })();
    this.inflightModels.set(identity, task);
    try {
      return await task;
    } finally {
      if (this.inflightModels.get(identity) === task) this.inflightModels.delete(identity);
    }
  }
  private async enrichProviderModels(p: Obj, models: Obj, refreshMetadata = false): Promise<Obj> {
    if (p.api === "codebuddy" || !Object.keys(models).length) return models;
    const metadata = await this.modelMetadata(refreshMetadata);
    const enriched = enrichSavedModelsCapabilities(models, metadata?.data, p.preset || "", p.api, metadata?.labComplete === false ? undefined : metadata?.labs, capacityProvider(p, metadata?.data), metadata?.providerComplete !== false);
    if (p.preset === "opendesign") alignOpendesignEco(enriched);
    return enriched;
  }
  private collectSelectedModelIdsForProvider(
    providerId: string,
    cfg: { model?: string; scenes?: Record<string, any> } | null | undefined,
    userScoped = false,
  ): Set<string> {
    const selected = new Set<string>();
    const recordSelection = (raw: unknown) => {
      const text =
        typeof raw === "string"
          ? raw.trim()
          : raw && typeof raw === "object" && typeof (raw as any).model === "string"
            ? (raw as any).model.trim()
            : "";
      if (!text) return;
      const bare = userScoped ? (isUserScopedSelection(text) ? stripUserPrefix(text) : "") : text;
      if (!bare) return;
      const base = bare.split("/variant/")[0];
      const prefix = `${providerId}/`;
      if (base.startsWith(prefix) && base.length > prefix.length) {
        selected.add(base.slice(prefix.length));
      }
    };
    recordSelection(cfg?.model);
    for (const [sceneKey, sceneVal] of Object.entries(cfg?.scenes || {})) {
      if (sceneKey === "coding") continue; // Archived lists do not pin obsolete models in active pickers.
      const list = Array.isArray(sceneVal)
        ? sceneVal
        : sceneVal && typeof sceneVal === "object" && Array.isArray((sceneVal as any).models)
          ? (sceneVal as any).models
          : [];
      for (const item of list) recordSelection(item);
    }
    return selected;
  }
  async discoverModels(p: Obj, scope?: ProviderCatalogScope) {
    await this.modelMetadata(true, true);
    const fetched = await this.models(p, true, scope);
    // Never persist a field from the submitted draft (including hidden/deduplicated IDs).
    const observedLimits: Record<string, LimitObservation> = Object.fromEntries(Object.entries(fetched.models)
      .map(([id, row]) => [id, observeLimits(row)] as const)
      .filter(([, observed]) => Object.keys(observed).length));
    const saved = modelEntries(p.models);
    const observedNames = fetched.observedNames ?? catalogLabels(fetched.models);
    const merged = mergeCatalogModels(fetched.models, saved, "raw", observedNames);
    const enriched = await this.enrichProviderModels(p, merged, true);
    const models = dedupeProviderModels(enriched);
    // Hidden, already-saved date snapshots still need their own labels, not another ID's.
    const hiddenCatalogNames = Object.fromEntries(Object.keys(saved)
      .filter(id => !Object.hasOwn(models, id) && typeof observedName(observedNames, id) === "string")
      .map(id => [id, observedName(observedNames, id)]));
    return { models, hiddenCatalogNames, observedNames, observedLimits };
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
          p.models = mergeCatalogModels(catalogContextModels(dynamic.models), modelEntries(p.models), "raw", dynamic.observedNames);
        }
        p.models = await this.enrichProviderModels(p, modelEntries(p.models));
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
        p.api === "codebuddy" ||
        !Object.keys(p.models || {}).length
      ) {
        dynamic = await this.models(p, false, scope);
        p.models = mergeCatalogModels(catalogContextModels(dynamic.models), modelEntries(p.models), "raw", dynamic.observedNames);
        if (p.api === "codebuddy") {
          const alias = p.options.codebuddySource || "codebuddy";
          // Old saved alias mappings must not override the current account's available default.
          p.models[alias].localModel = dynamic.models[alias].localModel;
        }
      }
      p.models = await this.enrichProviderModels(p, modelEntries(p.models));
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
        const modelKey = base.slice(providerID.length + 1);
        const resolvedVariants = resolveEffectiveModelVariants(modelEntries(p.models)[modelKey]);
        const manualAllowed =
          (resolvedVariants.source === "manual_fallback" ||
            resolvedVariants.source === "manual_override") &&
          Boolean(
            resolvedVariants.variants[effort] ||
              (effort === "max" && resolvedVariants.variants["niu-m"]),
          );
        if (effort)
          assert(
            manualAllowed ||
              info.reasoning?.supportedEfforts?.includes(effort) ||
              (effort === "none" && info.reasoning?.canDisableThinking),
            "CodeBuddy model does not support this reasoning effort",
          );
        model.maxOutputTokens = Math.min(
          model.maxOutputTokens,
          outputTokens(info.maxOutputTokens) ?? Infinity,
        );
        model.headers = { ...model.headers, "X-Request-ID": randomUUID() };
        if (
          model.options.reasoning_summary === undefined &&
          (info.supportsReasoning || effort) &&
          !["none", "off"].includes(effort)
        )
          model.options.reasoning_summary = "auto";
      }
      return model;
    } catch (err: any) {
      if (err && typeof err === "object" && !err.providerScope) err.providerScope = "system";
      throw err;
    }
  }
  async listUserModels(
    userConfig: { provider?: Record<string, Obj>; scenes?: Record<string, any> },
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
            const fetched = await this.models(p, force, scope);
            models = mergeCatalogModels(catalogContextModels(fetched.models), models, "raw", fetched.observedNames);
          }
          models = await this.enrichProviderModels(p, models, force);
          models = dedupeProviderModels(models, {
            selectedIds: this.collectSelectedModelIdsForProvider(id, userConfig, true),
          });
          for (const [key, m] of Object.entries(models)) {
            if (
              raw.modelFilter?.length &&
              !raw.modelFilter.some((v: string) =>
                (key + " " + m.name).toLowerCase().includes(v.toLowerCase()),
              )
            )
              continue;
            const variants = listEffectiveVariantKeys(m, m.localModel || key);
            rows.push({
              id: toUserScopedSelection(id, key),
              displayId: `${id}/${key}`,
              name: m.name || key,
              variants,
              api: resolveEffectiveProtocol(m.api || p.api, m.localModel || key, m.name),
              supportsImages:
                m.supportsImages ??
                m.modalities?.input?.includes("image") ??
                false,
              context: modelContext(p, key, m).context,
              output: modelOutput(m),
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
            const fetched = await this.models(p, force);
            models = mergeCatalogModels(catalogContextModels(fetched.models), models, "raw", fetched.observedNames);
          }
          models = await this.enrichProviderModels(p, models, force);
          models = dedupeProviderModels(models, {
            selectedIds: this.collectSelectedModelIdsForProvider(id, config, false),
          });
          for (const [key, m] of Object.entries(models)) {
            if (
              raw.modelFilter?.length &&
              !raw.modelFilter.some((v: string) =>
                (key + " " + m.name).toLowerCase().includes(v.toLowerCase()),
              )
            )
              continue;
            const variants = listEffectiveVariantKeys(m, m.localModel || key);
            rows.push({
              id: `${id}/${key}`,
              name: m.name || key,
              variants,
              api: resolveEffectiveProtocol(m.api || p.api, m.localModel || key, m.name),
              supportsImages:
                m.supportsImages ??
                m.modalities?.input?.includes("image") ??
                false,
              context: modelContext(p, key, m).context,
              output: modelOutput(m),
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
