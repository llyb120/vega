import { applyObservedLimits, type DirectoryLimits } from "../../shared/directory-limits";
import { outputTokens } from "../../shared/output-limit";
import builtinModelCapabilities from "../../shared/builtin-model-capabilities.json";
import { applyEffortCapability, chooseEffortCapability, configuredEffortBlock, forgetEffortCapability, privateModelRoute, stripDateSnapshotSuffix } from "../../shared/reasoning-efforts";
import { resolveEffectiveProtocol } from "../../shared/user-config";
import { ecoBase, ecoEffortResolver } from "./eco-efforts";
import type { Obj } from "./util";

type BuiltinModelCapability = {
  limit?: { context?: number; output?: number };
  reasoning?: boolean;
  modalities?: { input?: string[] };
  variants?: Record<string, { reasoningEffort?: string }>;
  options?: Record<string, unknown>;
};

const BUILTIN_BY_ID = new Map(
  Object.entries(builtinModelCapabilities as Record<string, BuiltinModelCapability>).map(
    ([id, caps]) => [id.toLowerCase(), caps],
  ),
);

const AUTHOR_PROVIDER_ALIASES: Readonly<Record<string, readonly string[]>> = {
  openai: ["openai"],
  anthropic: ["anthropic"],
  deepseek: ["deepseek"],
  "deepseek-ai": ["deepseek"],
  google: ["google"],
  xai: ["xai"],
  "x-ai": ["xai"],
  zhipuai: ["zhipuai", "zai"],
  zai: ["zai", "zhipuai"],
  "z-ai": ["zhipuai", "zai"],
  thudm: ["zhipuai", "zai"],
  moonshotai: ["moonshotai", "moonshotai-cn"],
  "moonshotai-cn": ["moonshotai-cn", "moonshotai"],
  moonshot: ["moonshotai", "moonshotai-cn"],
  kimi: ["moonshotai", "moonshotai-cn"],
  alibaba: ["alibaba", "alibaba-cn"],
  "alibaba-cn": ["alibaba-cn", "alibaba"],
  qwen: ["alibaba", "alibaba-cn"],
  minimax: ["minimax", "minimax-cn"],
  "minimax-cn": ["minimax-cn", "minimax"],
  minimaxai: ["minimax", "minimax-cn"],
};

const FIRST_PARTY_PROVIDERS = new Set(
  Object.values(AUTHOR_PROVIDER_ALIASES).flat(),
);

function stripCatalogVariantSuffix(id: string): string {
  return id.replace(/\[1m\]$|-1m$|-fast$|-paid$|:free$/, "");
}

type OwnerCatalogLookup =
  | { kind: "hit"; model: Obj }
  | { kind: "ambiguous" }
  | { kind: "miss" };

function presentModelName(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function findOwnerCatalogModel(
  catalog: Obj,
  owner: string,
  ckey: string,
  canonicalLower?: string,
): OwnerCatalogLookup {
  const ownerLower = owner.toLowerCase();
  const ckeyLower = ckey.toLowerCase();
  const providers = AUTHOR_PROVIDER_ALIASES[ownerLower] ?? [ownerLower];
  const providerModels = (providerKey: string): Obj | undefined => {
    const direct = catalog[providerKey]?.models;
    if (direct && typeof direct === "object") return direct;
    for (const [k, v] of Object.entries(catalog) as [string, any][]) {
      if (k.toLowerCase() === providerKey && v?.models && typeof v.models === "object") {
        return v.models;
      }
    }
    return undefined;
  };
  if (ckey) {
    let deprecatedExact: Obj | undefined;
    for (const providerKey of providers) {
      const models = providerModels(providerKey);
      if (!models) continue;
      let exact: Obj | undefined =
        models[ckey] && typeof models[ckey] === "object" ? models[ckey] : undefined;
      if (!exact) {
        for (const [k, m] of Object.entries(models) as [string, any][]) {
          if (m && typeof m === "object" && k.toLowerCase() === ckeyLower) {
            exact = m;
            break;
          }
        }
      }
      if (exact) {
        if (exact.status !== "deprecated") return { kind: "hit", model: exact };
        deprecatedExact ??= exact;
      }
    }
    if (deprecatedExact) return { kind: "hit", model: deprecatedExact };
  }
  if (canonicalLower) {
    const seenMaps = new Set<Obj>();
    const matches: Array<{ providerIdx: number; keyLower: string; model: Obj }> = [];
    for (let i = 0; i < providers.length; i++) {
      const models = providerModels(providers[i]);
      if (!models || seenMaps.has(models)) continue;
      seenMaps.add(models);
      for (const [k, m] of Object.entries(models) as [string, any][]) {
        if (
          m &&
          typeof m === "object" &&
          typeof m.canonical_model_id === "string" &&
          m.canonical_model_id.trim().toLowerCase() === canonicalLower
        ) {
          matches.push({ providerIdx: i, keyLower: k.toLowerCase(), model: m });
        }
      }
    }
    if (matches.length) {
      const active = matches.filter((entry) => entry.model.status !== "deprecated");
      const pool = active.length ? active : matches;
      const sameMirrorKey =
        new Set(pool.map((entry) => entry.keyLower)).size === 1 &&
        new Set(pool.map((entry) => entry.providerIdx)).size === pool.length;
      return pool.length === 1 || sameMirrorKey
        ? { kind: "hit", model: pool[0].model }
        : { kind: "ambiguous" };
    }
  }
  return { kind: "miss" };
}

/**
 * Fill missing catalog fields from the built-in id table.
 * This table is for reasoning/modality only. Token limits have independent provenance.
 */
export function enrichBuiltinModelCapabilities(
  models: Obj,
  opts?: { skipReasoningIds?: ReadonlySet<string>; reasoningOnly?: boolean },
): Obj {
  for (const [id, model] of Object.entries(models) as [string, Obj][]) {
    const bare = stripCatalogVariantSuffix(id).split("/").at(-1)?.toLowerCase();
    if (!bare) continue;
    const builtin = BUILTIN_BY_ID.get(bare);
    if (!builtin) continue;

    if (!opts?.reasoningOnly) {
      if (!model.modalities && builtin.modalities)
        model.modalities = structuredClone(builtin.modalities);
    }

    const reasoningBlocked =
      model.effortCapability ||
      opts?.skipReasoningIds?.has(id) ||
      model.reasoning === false ||
      model.options?.supportsReasoningEffort === false;

    if (!reasoningBlocked) {
      if (model.reasoning == null && builtin.reasoning != null)
        model.reasoning = builtin.reasoning;

      const hasVariants =
        model.variants && typeof model.variants === "object" && Object.keys(model.variants).length > 0;
      if (!hasVariants && builtin.variants && Object.keys(builtin.variants).length)
        model.variants = structuredClone(builtin.variants);

      if (builtin.options)
        model.options = { ...builtin.options, ...(model.options || {}) };

      if (
        model.reasoning &&
        model.variants &&
        Object.keys(model.variants).length &&
        model.options?.supportsReasoningEffort == null
      ) {
        model.options = { ...model.options, supportsReasoningEffort: true };
      }
    }
  }
  return models;
}

function npmAPI(npm: string) {
  return npm.includes("google")
    ? undefined
    : npm === "@ai-sdk/anthropic"
      ? "anthropic-messages"
      : npm === "@ai-sdk/openai"
        ? "openai-responses"
        : "openai-completions";
}
export function catalogModel(catalog: Obj | undefined, id: string) {
  if (!catalog || typeof catalog !== "object" || !id) return undefined;
  const target = id.trim().toLowerCase();
  if (!target) return undefined;

  let bestRank = Infinity;
  let bestHasOpts = false;
  let bestExactName: string | undefined;
  let bestModel: Obj | undefined;

  let fallbackExactRank = Infinity;
  let fallbackExactHasOpts = false;
  let fallbackExactName: string | undefined;

  const recordExactName = (rank: number, candidate: Obj, exactName: string | undefined) => {
    if (!exactName) return;
    const hasOpts = Array.isArray(candidate.reasoning_options) && candidate.reasoning_options.length > 0;
    if (
      rank < fallbackExactRank ||
      (rank === fallbackExactRank && hasOpts && !fallbackExactHasOpts)
    ) {
      fallbackExactRank = rank;
      fallbackExactHasOpts = hasOpts;
      fallbackExactName = exactName;
    }
  };

  const consider = (rank: number, candidate: Obj | undefined, exactName?: string) => {
    if (!candidate || typeof candidate !== "object") return;
    const hasOpts = Array.isArray(candidate.reasoning_options) && candidate.reasoning_options.length > 0;
    const better =
      rank < bestRank ||
      (rank === bestRank && hasOpts && !bestHasOpts) ||
      (rank === bestRank && hasOpts === bestHasOpts && Boolean(exactName) && !bestExactName);
    if (better) {
      bestRank = rank;
      bestHasOpts = hasOpts;
      bestModel = candidate;
      bestExactName = exactName;
    }
  };

  for (const [provider, p] of Object.entries(catalog) as [string, any][]) {
    const models = p?.models;
    if (!models || typeof models !== "object") continue;
    const providerLower = provider.toLowerCase();
    for (const [key, m] of Object.entries(models) as [string, any][]) {
      if (!m || typeof m !== "object") continue;
      const keyLower = key.toLowerCase();
      const qualified = `${providerLower}/${keyLower}`;
      const canonical = typeof m.canonical_model_id === "string" ? m.canonical_model_id.trim() : "";
      const canonicalLower = canonical.toLowerCase();
      if (qualified === target) {
        const ownName = presentModelName(m.name);
        recordExactName(0, m, ownName);
        consider(0, m, ownName);
      } else if (keyLower === target) {
        const ownName = presentModelName(m.name);
        const slash = canonical.indexOf("/");
        if (slash > 0) {
          const owner = canonical.slice(0, slash);
          const ckey = canonical.slice(slash + 1);
          const ownerProviders = AUTHOR_PROVIDER_ALIASES[owner.toLowerCase()] ?? [owner.toLowerCase()];
          const native = ownerProviders.includes(providerLower);
          if (native) {
            recordExactName(1, m, ownName);
            consider(1, m, ownName);
          } else {
            const lookup = findOwnerCatalogModel(catalog, owner, ckey, canonicalLower);
            const origin = lookup.kind === "hit" ? lookup.model : undefined;
            const rank = origin ? 1 : 2;
            const resolved = origin || m;
            recordExactName(rank, resolved, ownName);
            consider(rank, resolved, ownName);
          }
        } else {
          const rank = FIRST_PARTY_PROVIDERS.has(providerLower) ? 1 : 2;
          recordExactName(rank, m, ownName);
          consider(rank, m, ownName);
        }
      } else if (canonicalLower && canonicalLower === target) {
        const slash = canonical.indexOf("/");
        if (slash > 0) {
          const owner = canonical.slice(0, slash);
          const ckey = canonical.slice(slash + 1);
          const ownerProviders = AUTHOR_PROVIDER_ALIASES[owner.toLowerCase()] ?? [owner.toLowerCase()];
          const native = ownerProviders.includes(providerLower);
          const lookup = findOwnerCatalogModel(catalog, owner, ckey, canonicalLower);
          if (lookup.kind === "hit") {
            consider(1, lookup.model, undefined);
          } else if (lookup.kind === "miss" && !native && m.status !== "deprecated") {
            consider(2, m, undefined);
          }
        } else if (m.status !== "deprecated") {
          consider(FIRST_PARTY_PROVIDERS.has(providerLower) ? 1 : 2, m, undefined);
        }
      }
    }
  }

  // Known official vendor alias prefix fallback (e.g. THUDM/GLM-5.3 -> zhipuai, deepseek-ai/... -> deepseek)
  // Scoped strictly to that vendor's own models.dev catalog so different vendors with same bare names never collide.
  if (bestRank > 1) {
    const slash = target.indexOf("/");
    if (slash > 0) {
      const prefix = target.slice(0, slash);
      const rest = target.slice(slash + 1);
      const aliases = AUTHOR_PROVIDER_ALIASES[prefix];
      if (aliases && rest) {
        const lookup = findOwnerCatalogModel(catalog, prefix, rest, `${aliases[0]}/${rest}`);
        if (lookup.kind === "hit") {
          consider(1, lookup.model, undefined);
        }
      }
    }
  }

  if (!bestModel) return undefined;
  const resolvedName = bestExactName ?? fallbackExactName ?? presentModelName(bestModel.name);
  if (resolvedName && resolvedName !== bestModel.name) {
    return { ...bestModel, name: resolvedName };
  }
  return bestModel;
}
export function configureReasoning(
  model: Obj,
  key: string,
  api: string,
  preset: string,
  caps?: Obj[],
) {
  const id = key.toLowerCase().replace(/\[1m\]$|-1m$/, ""),
    effort = caps?.some((c) => c.type === "effort"),
    toggle = caps?.some(
      (c) =>
        c.type === "toggle" ||
        (api === "anthropic-messages" && c.type === "budget_tokens") ||
        c.values?.includes("none"),
    );
  let format: string | undefined;
  if (
    api === "anthropic-messages" &&
    id.includes("claude") &&
    effort &&
    (!caps?.some((c) => c.type === "budget_tokens") ||
      /(opus|sonnet)-4[-.]6$/.test(id))
  )
    format = "anthropic";
  else if (preset === "deepseek") format = "deepseek";
  else if (/^(zai|zhipuai)(-coding-plan)?$/.test(preset)) format = "zai";
  else if (
    ["moonshotai", "moonshotai-cn", "kimi-code-plan-cn"].includes(preset)
  )
    format = id.startsWith("kimi-k2") ? "moonshot" : "kimi";
  else if (/^alibaba/.test(preset) && /^(qwen|qwq)/.test(id)) format = "qwen";
  else if (
    preset === "siliconflow-cn" &&
    /qwen3-|hunyuan-a13b-instruct|glm-5v-turbo|glm-4\.[56]v|deepseek-v3\.[12]/.test(
      id,
    )
  )
    format = "qwen";
  else if (preset === "minimax-cn") format = "minimax";
  else if (/^volcengine/.test(preset)) format = "volcengine";
  else if (preset === "openrouter") format = "openrouter";
  const o = { ...model.options };
  if (format) {
    o.thinkingFormat = format;
    if (!["openrouter", "volcengine"].includes(format))
      o.maxTokensField = "max_tokens";
  }
  if (caps) {
    o.supportsReasoningEffort = !!effort;
    o.supportsThinkingToggle = !!toggle;
  }
  if (format === "anthropic") {
    const defaultEffort = /(opus|haiku)-5[-.]5$/.test(id) ? "medium" : "high";
    if (
      caps?.some(
        (c) => c.type === "effort" && c.values?.includes(defaultEffort),
      )
    )
      o.reasoningEffort = defaultEffort;
  }
  if (
    ["deepseek", "zai", "moonshot", "kimi", "volcengine"].includes(format || "")
  )
    o.requiresReasoningContentOnAssistantMessages = true;
  if (format === "zai" && id.startsWith("glm-5.3"))
    o.supportsThinkingToggle = false;
  if (preset === "siliconflow-cn" && id.endsWith("deepseek-v3.1"))
    Object.assign(o, {
      enable_thinking: false,
      supportsThinkingToggle: false,
      supportsReasoningEffort: false,
    });
  if (format === "moonshot")
    Object.assign(o, {
      supportsReasoningEffort: false,
      supportsThinkingToggle: ["kimi-k2.5", "kimi-k2.6"].includes(id),
    });
  if (format === "kimi") o.supportsThinkingToggle = false;
  if (["moonshot", "kimi"].includes(format || ""))
    Object.assign(o, { temperature: null, top_p: null, topP: null });
  if (format === "minimax")
    Object.assign(o, {
      supportsThinkingToggle:
        id === "minimax-m3" || !!caps?.some((c) => c.type === "toggle"),
      supportsReasoningEffort:
        !!effort ||
        id === "minimax-m3.1-flash-preview" ||
        id.startsWith("minimax-m4"),
    });
  if (Object.keys(o).length) model.options = o;
}
// Only explicit maxima from this endpoint constrain requests. A gateway's suggested
// budget may be much smaller than the model's output capacity.
function liveOutputLimit(entry: Obj) {
  const caps = [entry.top_provider?.max_completion_tokens, entry.max_output_tokens,
    entry.max_completion_tokens, entry.maxOutputTokens, entry.limit?.output]
    .map(outputTokens).filter((value): value is number => value !== undefined);
  return caps.length ? Math.min(...caps) : undefined;
}

// Reasoning and variant lookups share identical full-catalog scans, including misses.
// Keep the cache scoped to one discovery so a refresh always observes new metadata.
function catalogLookup(catalog: Obj | undefined) {
  const cache = new Map<string, Obj | undefined>();
  return (id: string) => {
    if (!cache.has(id)) cache.set(id, catalogModel(catalog, id));
    return cache.get(id);
  };
}

// models.json indexes lab specifications, independently from provider rows in api.json.
// Bare slugs may name an original only when unique, with no stripping of dates, variants or routes.
const labIndices = new WeakMap<Obj, Map<string, string | null>>();
function exactLabIdentity(labs: Obj | undefined, candidate: string): string | null | undefined {
  if (!labs || !candidate) return;
  let index = labIndices.get(labs);
  if (!index) {
    index = new Map();
    for (const [key, row] of Object.entries(labs)) {
      if (row?.id !== key || !/^[^/]+\/[^/]+$/.test(key)) continue;
      for (const identity of [key, key.slice(key.indexOf("/") + 1)]) {
        const normalized = identity.toLowerCase();
        index.set(normalized, index.has(normalized) ? null : key);
      }
    }
    labIndices.set(labs,index);
  }
  return Object.hasOwn(labs,candidate) && labs[candidate]?.id === candidate ? candidate : index.get(candidate.toLowerCase());
}
/** An exact identity always wins (including an identity with unknown limits).
 * A recognized vendor alias is considered only after an exact miss. Never
 * strip model suffixes, search another vendor, or select the first of several
 * candidate lab identities. */
function labIdentity(labs: Obj | undefined, candidate: string): string | null | undefined {
  const exact = exactLabIdentity(labs,candidate);
  if (exact !== undefined) return exact;
  const sep = candidate.indexOf("/");
  if (sep <= 0) return;
  const prefix = candidate.slice(0,sep).toLowerCase(), model = candidate.slice(sep+1);
  if (!model || !Object.hasOwn(AUTHOR_PROVIDER_ALIASES,prefix)) return;
  const hits = new Set<string>();
  for (const alias of AUTHOR_PROVIDER_ALIASES[prefix]) {
    const key = exactLabIdentity(labs,alias+"/"+model);
    if (key === null) return null;
    if (key) hits.add(key);
  }
  return hits.size === 1 ? hits.values().next().value : hits.size > 1 ? null : undefined;
}
function labCapacity(labs: Obj | undefined, candidate: string): DirectoryLimits | undefined {
  const key = labIdentity(labs,candidate);
  if (!labs || !key) return;
  const cap = labs[key].limit, context = outputTokens(cap?.context), output = outputTokens(cap?.output);
  if (context || output) return { kind: "model", reference: key, ...(context ? {context}:{}), ...(output ? {output}:{}) };
}

// Quoted capacities belong to this provider's SKU. Only a qualified original model,
// an exact owner declaration, or an explicit canonical mapping may cross providers.
export function directoryCapacity(known: Obj, preset: string, id: string, entry: Obj = {}, labs?: Obj): DirectoryLimits | undefined {
  let ownKey: string | undefined = Object.hasOwn(known,id) ? id : undefined;
  if (!ownKey) {
    const matches = Object.keys(known).filter(key => key.toLowerCase() === id.toLowerCase());
    if (matches.length > 1) return {};
    ownKey = matches[0];
  }
  const own = ownKey ? known[ownKey] : undefined;
  const ownContext = outputTokens(own?.limit?.context);
  const ownOutput = outputTokens(own?.limit?.output);
  const providerLimits: DirectoryLimits = { kind: "provider", reference: [preset, ownKey].filter(Boolean).join("/"),
    ...(ownContext ? { context: ownContext } : {}), ...(ownOutput ? { output: ownOutput } : {}) };
  if (ownContext && ownOutput) return providerLimits;
  const ownCanonical = presentModelName(own?.canonical_model_id)?.trim();
  const liveCanonical = presentModelName(entry.canonical_model_id)?.trim();
  const canonical = ownCanonical || liveCanonical || id;
  const sep = canonical.indexOf("/");
  // owned_by may be a reseller/display label. A known vendor narrows a bare
  // slug to that vendor, without choosing a region alias arbitrarily. Unknown
  // labels do not authorize cross-vendor substitution: only unique bare IDs do.
  const owner = String(entry.owned_by || "").trim().toLowerCase();
  const candidate = sep < 0 && Object.hasOwn(AUTHOR_PROVIDER_ALIASES,owner) ? owner+"/"+canonical : canonical;
  const ownIdentity = ownCanonical && labIdentity(labs,ownCanonical);
  const explicitConflict = !!(ownCanonical && liveCanonical && ownCanonical.toLowerCase() !== liveCanonical.toLowerCase() &&
    (!ownIdentity || ownIdentity !== labIdentity(labs,liveCanonical)));
  const lab = explicitConflict ? undefined : labCapacity(labs,candidate);
  if (ownContext || ownOutput) {
    // A positive provider field takes precedence. If the independently identified
    // canonical lab publishes the other field, show that value with its own origin;
    // never pass the lab value off as a provider-specific maximum.
    if (lab?.kind && lab.reference) {
      const origin = { kind: lab.kind, reference: lab.reference };
      for (const field of ["context", "output"] as const) if (!providerLimits[field] && lab[field]) {
        providerLimits[field] = lab[field];
        providerLimits.fieldSources = { ...providerLimits.fieldSources, [field]: origin };
      }
    }
    if (labs === undefined && !explicitConflict && (!providerLimits.context || !providerLimits.output)) providerLimits.partial = true;
    return providerLimits;
  }
  if (lab) return lab;
  // A different provider's channel limits are never a substitute for the model's lab record.
  // Without a readable lab directory, a miss is unknown, not a definitive deletion.
  return labs !== undefined || explicitConflict ? {} : undefined;
}

export function convertCatalog(
  list: Obj | null,
  meta?: Obj,
  catalog?: Obj,
  preset = "",
  providerApi?: string,
  labs?: Obj,
  limitsProvider = preset,
  providerDirectoryComplete = true,
) {
  const source = meta || catalog?.[preset],
    known = source?.models || {},
    npm = source?.npm || "",
    entries: Obj[] = Array.isArray(list?.data)
      ? list!.data
      : Object.entries(known)
          .filter(([, v]: [string, any]) => v.status !== "deprecated")
          .map(([id]) => ({ id }));
  const out: Obj = {};
  const lookup = catalogLookup(catalog);
  const skipReasoningIds = new Set<string>();
  // Build per-discovery indexes lazily (no added catalogue scans when no Eco SKU is present).
  let ecoResolver: ReturnType<typeof ecoEffortResolver> | undefined;
  for (const entry of entries) {
    const id = entry.id;
    if (!id || id.startsWith("jev-")) continue;
    const providerInfo = known[id],
      info = providerInfo || lookup(id),
      hasTools = entry.supported_parameters?.includes("tools"),
      // OpenDesign may declare only reasoning parameters; missing tools is not an explicit denial.
      toolCall =
        hasTools === false && preset === "opendesign"
          ? (info?.tool_call ?? true)
          : (hasTools ?? info?.tool_call ?? true);
    if (!toolCall) continue;
    const name =
      presentModelName(entry.name) ||
      presentModelName(entry.display_name) ||
      presentModelName(info?.name);
    const endpoints = entry.supported_endpoints;
    let api: string | undefined;
    const hasExplicitEndpoints = Array.isArray(endpoints);
    if (hasExplicitEndpoints) {
      if (/claude/i.test(id) && endpoints.includes("/messages")) api = "anthropic-messages";
      else if (/^(?:gpt-[56]|o[34])(?:[.:-]|$)/i.test(id.split("/").at(-1)) && endpoints.includes("/responses")) api = "openai-responses";
      else if (endpoints.includes("/chat/completions")) api = "openai-completions";
      else if (endpoints.includes("/responses")) api = "openai-responses";
      else if (endpoints.includes("/messages")) api = "anthropic-messages";
    } else if (providerApi === "auto" || providerApi === "manual") {
      api = resolveEffectiveProtocol("auto", id, name);
    } else api = npmAPI(providerInfo?.provider?.npm || npm);
    if (!api) continue;
    const model: Obj = {};
    if (providerApi === "manual" || (api !== "openai-completions" && (hasExplicitEndpoints || providerApi !== "auto"))) model.api = api;
    if (name) model.name = name;
    const context = [entry.context_length, entry.context_window, entry.metadata?.context_limit, entry.limit?.context]
      .map(outputTokens).filter((n): n is number => n !== undefined);
    const cap = liveOutputLimit(entry);
    applyObservedLimits(model, {}, {
      ...(providerDirectoryComplete && (meta || catalog) ? { directoryLimits: directoryCapacity(limitsProvider === preset ? known : catalog?.[limitsProvider]?.models || {}, limitsProvider, id, entry, labs) } : {}),
      ...(list ? { channelLimits: { ...(context.length ? { context: Math.min(...context) } : {}), ...(cap ? { output: cap } : {}) } } : {}),
    });
    const inputModalities =
      entry.architecture?.input_modalities ||
      entry.input_modalities ||
      info?.modalities?.input;
    if (Array.isArray(inputModalities)) {
      const supported: string[] = ["text"];
      if (inputModalities.includes("image")) supported.push("image");
      if (inputModalities.includes("video")) supported.push("video");
      if (supported.length > 1)
        model.modalities = { input: supported };
    }
    const eco = ecoBase(id) ? (ecoResolver ??= ecoEffortResolver(
      Object.fromEntries(entries.map(row => [row.id,row])),
      limitsProvider === preset ? known : catalog?.[limitsProvider]?.models || {},
      catalog, AUTHOR_PROVIDER_ALIASES, findOwnerCatalogModel,false,labs,preset==="openrouter"))(id,entry) : undefined;
    // General display metadata may come from a reseller. Never use it to grant an Eco effort.
    const reasoningInfo = eco ? undefined :
      info ||
      catalogModel(
        catalog,
        id.replace(/\[1m\]$|-1m$|-fast$|-paid$|:free$/, ""),
      );
    if (reasoningInfo?.interleaved?.field === "reasoning_content")
      model.options = { requiresReasoningContentOnAssistantMessages: true };
    const caps = entry.reasoning_options || (eco && eco.cap.values.length
      ? [{type:"effort",values:eco.cap.values}] : reasoningInfo?.reasoning_options);
    const router =
      preset === "openrouter" && typeof entry.reasoning === "object"
        ? entry.reasoning
        : undefined;
    let efforts = router
      ? router.supported_efforts === null
        ? ["max", "xhigh", "high", "medium", "low", "minimal", "none"]
        : router.supported_efforts
      : caps?.find((c: Obj) => c.type === "effort")?.values;
    efforts = (efforts || []).filter(
      (e: string) => e && !(e === "none" && router?.mandatory),
    );
    const variants = Object.fromEntries(
      efforts.map((e: string) => [e, { reasoningEffort: e }]),
    );
    const reasoning =
      typeof entry.reasoning === "boolean"
        ? entry.reasoning
        : router
          ? true
          : entry.reasoning_options?.length
            ? true
            : (reasoningInfo?.reasoning ?? !!efforts.length);
    if (entry.reasoning === false) skipReasoningIds.add(id);
    if (reasoning) {
      model.reasoning = true;
      configureReasoning(model, id, api, preset, caps);
      if (router) {
        model.options ??= {};
        model.options.supportsThinkingToggle = !router.mandatory;
        model.options.supportsReasoningEffort = !!efforts.length;
        if (variants[router.default_effort])
          model.options.reasoningEffort = router.default_effort;
      }
      if (model.options?.supportsThinkingToggle === false) delete variants.none;
      if (
        model.options?.supportsReasoningEffort !== false &&
        Object.keys(variants).length
      )
        model.variants = variants;
    }
    if (eco) {
      if (eco.interleaved) model.options = {...model.options,requiresReasoningContentOnAssistantMessages:true};
      const blockedByProtocol = model.options?.supportsReasoningEffort === false && eco.cap.values.length;
      applyEffortCapability(model, blockedByProtocol ? {...eco.cap, values:[]} : eco.cap);
    } else if (entry.reasoning === false || entry.options?.supportsReasoningEffort === false ||
        Array.isArray(entry.reasoning_options) && (stripCatalogVariantSuffix(id) !== id || !Object.keys(variants).length)) {
      // A lean non-reasoning writer can also have stale persisted variants. Keep its explicit
      // rejection without changing the legacy absent 'reasoning' shape for a plain model.
      applyEffortCapability(model,{sku:id,source:"channel",values:entry.reasoning === false ||
        entry.options?.supportsReasoningEffort === false ? [] : Object.keys(variants),
        ...(entry.reasoning===false?{disabled:true}:{})});
      if (entry.reasoning === false && stripCatalogVariantSuffix(id) === id) delete model.reasoning;
    }
    out[id] = model;
  }
  for (const [id, m] of Object.entries(out)) {
    const base = out[stripCatalogVariantSuffix(id)];
    if (!base || base === m) continue;
    for (const key of ["modalities", "reasoning", "options", "variants"])
      if ((key === "modalities" || !m.effortCapability) && !(key in m) && key in base) m[key] = structuredClone(base[key]);
  }
  if (preset === "opendesign") alignOpendesignEco(out);
  return enrichBuiltinModelCapabilities(out, { skipReasoningIds });
}

/**
 * OpenDesign's `deepseek-v4.1-flash-eco` (and date snapshots like `-eco-1214`) shares `deepseek-v4.1-flash`
 * capabilities while upstream `/models` omits its display name, vision modality, and reasoning variants.
 */
export function alignOpendesignEco(models: Obj): Obj {
  if (!models || typeof models !== "object") return models;
  const base = "deepseek-v4.1-flash";
  const keys = Object.keys(models);
  for (const key of keys) {
    if (ecoBase(key)?.toLowerCase() !== base) continue;
    const current = models[key]; if (!current || typeof current !== "object") continue;
    const rolling = stripDateSnapshotSuffix(key);
    const compatible = (candidate: string) => keys.find(k => k.toLowerCase() === candidate.toLowerCase());
    const dated = keys.filter(k => stripDateSnapshotSuffix(k)?.toLowerCase() === base);
    const closest = (rolling && compatible(base+key.slice(rolling.length))) || compatible(base) || (dated.length===1 && dated[0]);
    if (!closest) continue;
    // Legacy display compatibility only; do not spread the base row, protocol, private options or limits.
    const existingName = typeof current.name === "string" ? current.name.trim() : "";
    if (!existingName || (current.nameSource !== "manual" && !current.catalogName && existingName.toLowerCase() === key.toLowerCase()))
      current.name = "DeepSeek V4.1 Flash Eco";
    if (!current.modalities && models[closest].modalities && current.effortCapability?.source !== "conflict")
      current.modalities = structuredClone(models[closest].modalities);
  }
  return models;
}

/**
 * Enrich persisted/default `provider.models` entries that lack `variants` using cached `models.dev`
 * metadata and the built-in capability fallback table, without clobbering manual limits, options,
 * or `reasoningEfforts` / `reasoningEffortOverride`.
 */
export function enrichSavedModelsCapabilities(
  models: Obj,
  catalog?: Obj,
  preset = "",
  providerApi?: string,
  labs?: Obj,
  limitsProvider = preset,
  providerDirectoryComplete = true,
): Obj {
  if (!models || typeof models !== "object" || providerApi === "codebuddy") return models;
  const known = catalog?.[preset]?.models || {};
  const lookup = catalogLookup(catalog);
  let ecoResolver: ReturnType<typeof ecoEffortResolver> | undefined;
  // Capture the provider's own records before enriching other models from the general catalog.
  // A base populated by a different reseller later in this loop isn't endpoint evidence.
  const original = Object.entries(models).some(([id,m])=>ecoBase(String(m?.localModel || id))) ? Object.fromEntries(
    Object.entries(models).map(([id,row])=>[id,{...row}])) : {};
  for (const [key, model] of Object.entries(models) as [string, Obj][]) {
    if (!model || typeof model !== "object" || Array.isArray(model)) continue;
    const lookupId = String(model.localModel || key);
    if (model.effortCapability && model.effortCapability.sku !== lookupId) forgetEffortCapability(model);
    const baseId = stripCatalogVariantSuffix(lookupId);
    if (providerDirectoryComplete && catalog && !model.directoryLimits) {
      applyObservedLimits(model, model, { directoryLimits: directoryCapacity(limitsProvider === preset ? known : catalog?.[limitsProvider]?.models || {}, limitsProvider, lookupId, {}, labs) });
    }
    if (lookupId !== key && !privateModelRoute(model)) {
      const actual = Object.hasOwn(models,lookupId) ? models[lookupId] : undefined;
      if (actual?.effortCapability?.sku === lookupId && !privateModelRoute(actual) &&
          (!actual.localModel || actual.localModel === lookupId)) {
        const old = model.effortCapability?.sku === lookupId ? model.effortCapability : undefined;
        applyEffortCapability(model,chooseEffortCapability(actual.effortCapability,old),configuredEffortBlock(model));
        continue;
      }
      if ((ecoBase(key) || ecoBase(lookupId)) && !actual) {
        // The configured row redirects to an unlisted SKU, not the similarly named Eco entry.
        // Do not synthesize an alternate date's capabilities for that hidden route.
        applyEffortCapability(model,{sku:lookupId,source:"unlisted-route",values:[]});
        continue;
      }
    }
    if (ecoBase(lookupId)) {
      const manual = configuredEffortBlock(model);
      if (model.effortCapability && manual !== model.effortCapability.manualOff) {
        applyEffortCapability(model,model.effortCapability,manual);
      } else if (!model.effortCapability) {
        // User switches constrain this display row, not the endpoint's underlying
        // facts. Keeping separate observations also makes a later explicit re-enable work.
        const physicalRow = manual ? {...model, options:{...model.options}} : model;
        if (manual === "reasoning") delete physicalRow.reasoning;
        if (manual) delete physicalRow.options.supportsReasoningEffort;
        const resolved = (ecoResolver ??= ecoEffortResolver(original,
          limitsProvider === preset ? known : catalog?.[limitsProvider]?.models || {},
          catalog,AUTHOR_PROVIDER_ALIASES,findOwnerCatalogModel,true,labs,preset==="openrouter"))(lookupId, physicalRow)!;
        if (resolved.interleaved) model.options = {...model.options,requiresReasoningContentOnAssistantMessages:true};
        applyEffortCapability(model,resolved.cap,manual);
      }
      continue;
    }
    const hasVariants =
      model.variants && typeof model.variants === "object" && Object.keys(model.variants).length > 0;
    if (hasVariants || model.reasoning === false || model.options?.supportsReasoningEffort === false) {
      continue;
    }
    const reasoningInfo =
      known[lookupId] ||
      known[baseId] ||
      lookup(lookupId) ||
      (baseId !== lookupId ? lookup(baseId) : undefined);
    if (reasoningInfo) {
      const caps = reasoningInfo.reasoning_options;
      const efforts: string[] = (caps?.find((c: Obj) => c.type === "effort")?.values || []).filter(Boolean);
      const variants: Record<string, { reasoningEffort: string }> = Object.fromEntries(
        efforts.map((e: string) => [e, { reasoningEffort: e }]),
      );
      const reasoning = model.reasoning ?? reasoningInfo.reasoning ?? Boolean(efforts.length);
      if (reasoning) {
        const derived: Obj = {};
        if (reasoningInfo.interleaved?.field === "reasoning_content") {
          derived.options = { requiresReasoningContentOnAssistantMessages: true };
        }
        const api = resolveEffectiveProtocol(model.api || providerApi, lookupId, model.name || reasoningInfo.name);
        configureReasoning(derived, lookupId, api, preset, caps);
        if (derived.options?.supportsThinkingToggle === false) delete variants.none;
        if (model.reasoning == null) model.reasoning = true;
        if (derived.options) {
          model.options = { ...derived.options, ...(model.options || {}) };
        }
        if (
          model.options?.supportsReasoningEffort !== false &&
          Object.keys(variants).length > 0
        ) {
          model.variants = variants;
        }
      }
    }
    const fallbackTarget: Obj = { [lookupId]: model };
    enrichBuiltinModelCapabilities(fallbackTarget, { reasoningOnly: true });
  }
  return models;
}
