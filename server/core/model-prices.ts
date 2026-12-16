import { isDeepStrictEqual } from "node:util";
import { object, type Obj } from "./util";
import { dollarNanos, type UsageCounts } from "./request-usage";
import { modelEntries } from "./config";
import { normalizeModelCost } from "../../shared/model-cost";

type Quote = { rank: number; price?: Obj };
const modelName = (value: string) => value.trim().toLowerCase();
const bare = (value: string) => modelName(value).split("/").at(-1)!;
const priceVariantSuffixes: readonly RegExp[] = [
  // Context / channel / routing variant tags that share base-model pricing when not separately priced by the owner.
  /(?:\[1m\]|-1m|-fast|-paid|:(?:free|thinking|extended|exacto|nitro|floor|online))$/,
  // Dated snapshot suffixes: -YYYY-MM-DD, -YYYYMMDD, -YYYY-MM, -YYYYMM, -MM-DD, -MMDD
  /-(?:20\d{2})-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/,
  /-(?:20\d{2})(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/,
  /-(?:20\d{2})-(?:0[1-9]|1[0-2])$/,
  /-(?:20\d{2})(?:0[1-9]|1[0-2])$/,
  /-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/,
  /-(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/,
  // Rolling / release-tag aliases
  /(?:@latest|-(?:latest|preview|exp|beta))$/,
];

/** Peel one trailing price-alias suffix (dated snapshot, context/channel tag, etc.) while keeping a non-empty bare name. */
export function stripPriceVariant(id: string): string | undefined {
  for (const re of priceVariantSuffixes) {
    const next = id.replace(re, "");
    if (next !== id && bare(next)) return next;
  }
  return undefined;
}

/**
 * Official models.dev provider IDs for each canonical model author, in preference order.
 * The canonical author itself is always preferred first when present; aliases cover authors
 * whose first-party pricing lives under a vendor-specific or regional provider key.
 */
const OWNER_PROVIDERS: Readonly<Record<string, readonly string[]>> = {
  tencent: ["tencent", "tencent-tokenhub", "tencent-token-plan"],
  "bytedance-seed": ["bytedance-seed", "volcengine"],
  amazon: ["amazon", "amazon-bedrock"],
  fireworks: ["fireworks", "fireworks-ai"],
  huawei: ["huawei", "huawei-maas"],
  alibaba: ["alibaba", "alibaba-cn"],
  minimax: ["minimax", "minimax-cn"],
  moonshotai: ["moonshotai", "moonshotai-cn"],
  zhipuai: ["zhipuai", "zai"],
  stepfun: ["stepfun", "stepfun-ai"],
  xiaomi: ["xiaomi", "xiaomi-token-plan-sgp", "xiaomi-token-plan-cn"],
};

const PROVIDER_AUTHORS = new Map<string, string[]>();
for (const [author, providers] of Object.entries(OWNER_PROVIDERS)) {
  for (const provider of providers) {
    const list = PROVIDER_AUTHORS.get(provider) || [];
    list.push(author);
    PROVIDER_AUTHORS.set(provider, list);
  }
}

const ownerProviders = (author: string): readonly string[] => OWNER_PROVIDERS[author] ?? [author];

/**
 * Parse a dated canonical model ID (`<author>/<base>-<YYYY-MM-DD|YYYYMMDD|YYYY-MM|YYYYMM|MMDD>`) into its undated base
 * and a comparable sort key so rolling first-party updates cover both undated aliases and other dated snapshots.
 */
function parseDatedCanonical(canonical: string): { base: string; sortKey: string } | undefined {
  const slash = canonical.indexOf("/");
  if (slash < 0) return undefined;
  const author = canonical.slice(0, slash);
  const id = canonical.slice(slash + 1);
  let match = /^(.*)-((?:20\d{2}))-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.exec(id);
  if (match && match[1]) return { base: `${author}/${match[1]}`, sortKey: `2:${match[2]}${match[3]}${match[4]}` };
  match = /^(.*)-((?:20\d{2}))(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])$/.exec(id);
  if (match && match[1]) return { base: `${author}/${match[1]}`, sortKey: `2:${match[2]}${match[3]}${match[4]}` };
  match = /^(.*)-((?:20\d{2}))-(0[1-9]|1[0-2])$/.exec(id);
  if (match && match[1]) return { base: `${author}/${match[1]}`, sortKey: `2:${match[2]}${match[3]}00` };
  match = /^(.*)-((?:20\d{2}))(0[1-9]|1[0-2])$/.exec(id);
  if (match && match[1]) return { base: `${author}/${match[1]}`, sortKey: `2:${match[2]}${match[3]}00` };
  match = /^(.*)-(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])$/.exec(id);
  if (match && match[1]) return { base: `${author}/${match[1]}`, sortKey: `1:${match[2]}${match[3]}` };
  return undefined;
}

/** Prefer model-owner rates over reseller catalog rates. Equal-rank disagreements are not estimates. */
export function modelPriceIndex(catalog: unknown) {
  const rates = new Map<string, Quote>();
  const rows = Object.entries(object(catalog)).flatMap(([owner, provider]) => Object.entries(object(provider?.models))
    .map(([id, value]) => ({ owner: modelName(owner), id: modelName(id), canonical: typeof value?.canonical_model_id === "string" ? modelName(value.canonical_model_id) : "", price: object(value?.cost) })));
  const knownCanonicals = new Set<string>();
  for (const row of rows) if (row.canonical) knownCanonicals.add(row.canonical);
  // First-party entries in models.dev frequently omit canonical_model_id on their own SKU while resellers set it.
  for (const row of rows) {
    if (row.canonical) continue;
    const authors = PROVIDER_AUTHORS.get(row.owner) ?? [row.owner];
    for (const author of authors) {
      const candidate = `${author}/${row.id}`;
      if (knownCanonicals.has(candidate)) {
        row.canonical = candidate;
        break;
      }
    }
  }
  const priced = rows.filter((row) => Object.keys(row.price).length);
  const byCanonical = new Map<string, typeof rows>();
  for (const row of priced) if (row.canonical) {
    const group = byCanonical.get(row.canonical) || [];
    group.push(row);
    byCanonical.set(row.canonical, group);
  }
  const officialByCanonical = new Map<string, typeof rows>();
  const officialProviderByCanonical = new Map<string, string>();
  for (const [canonical, group] of byCanonical.entries()) {
    const [author, ...parts] = canonical.split("/"), canonicalId = parts.join("/");
    for (const provider of ownerProviders(author)) {
      const items = group.filter((item) => item.owner === provider);
      if (!items.length) continue;
      officialProviderByCanonical.set(canonical, provider);
      const exact = items.find((item) => item.id === canonicalId || `${item.owner}/${item.id}` === canonical)
        ?? (author === "deepseek" && canonicalId.startsWith("deepseek-v4.1-flash")
          ? items.find((item) => item.id === "deepseek-flash" || item.id === "deepseek-v4-flash")
          : undefined)
        ?? (provider === "amazon-bedrock"
          ? items.find((item) => item.id === `${author}.${canonicalId}` || item.id === `${author}.${canonicalId}-v1:0` || item.id === `global.${author}.${canonicalId}`)
          : undefined);
      officialByCanonical.set(canonical, exact ? [exact] : items);
      break;
    }
  }
  // When an official vendor rolls its first-party SKU forward to a newer dated canonical
  // (e.g. deepseek/deepseek-v4.1-flash-1214), undated aliases (deepseek/deepseek-v4.1-flash)
  // inherit the latest official dated snapshot instead of collapsing into reseller rank-1 conflicts.
  const latestOfficialByUndatedBase = new Map<string, { sortKey: string; provider: string; items: typeof rows }>();
  for (const [canonical, items] of officialByCanonical.entries()) {
    const dated = parseDatedCanonical(canonical);
    if (!dated || officialByCanonical.has(dated.base)) continue;
    const provider = officialProviderByCanonical.get(canonical);
    if (!provider) continue;
    const prev = latestOfficialByUndatedBase.get(dated.base);
    if (!prev || dated.sortKey > prev.sortKey) {
      latestOfficialByUndatedBase.set(dated.base, { sortKey: dated.sortKey, provider, items });
    }
  }
  const put = (id: string, price: Obj, rank: number) => {
    if (!id) return;
    const previous = rates.get(id);
    if (!previous || rank > previous.rank) rates.set(id, { rank, price });
    else if (rank === previous.rank && !isDeepStrictEqual(previous.price, price)) previous.price = undefined;
  };
  for (const [undatedCanonical, entry] of latestOfficialByUndatedBase.entries()) {
    officialByCanonical.set(undatedCanonical, entry.items);
    officialProviderByCanonical.set(undatedCanonical, entry.provider);
    for (const item of entry.items) {
      put(undatedCanonical, item.price, 2);
      put(bare(undatedCanonical), item.price, 2);
    }
  }
  for (const row of rows) {
    const own = Boolean(row.canonical) && officialProviderByCanonical.get(row.canonical) === row.owner;
    if (Object.keys(row.price).length) {
      put(row.id, row.price, own ? 3 : 1);
      put(bare(row.id), row.price, own ? 3 : 1);
      put(`${row.owner}/${row.id}`, row.price, own ? 3 : 0);
    }
    const group = byCanonical.get(row.canonical);
    if (!group) continue;
    const official = officialByCanonical.get(row.canonical) ?? [];
    for (const item of official.length ? official : group) {
      const rank = official.length ? 2 : 1;
      put(row.canonical, item.price, rank);
      put(bare(row.canonical), item.price, rank);
      // Do not overwrite the owner's explicit edition (e.g. a long-context SKU).
      put(row.id, item.price, rank);
      put(`${row.owner}/${row.id}`, item.price, rank);
    }
  }
  const lookupCandidate = (candidate: string): Quote | undefined => {
    const exact = rates.get(candidate);
    const bareKey = bare(candidate);
    const fallback = bareKey !== candidate ? rates.get(bareKey) : undefined;
    if (!exact) return fallback;
    if (!fallback) return exact;
    // Higher-rank official quotes on the bare model ID must not be shadowed by a lower-rank
    // reseller entry or reseller conflict on an org-prefixed alias (e.g. deepseek-ai/...).
    if (fallback.rank > exact.rank) return fallback;
    if (exact.rank > fallback.rank) return exact;
    return exact.price ? exact : (fallback.price ? fallback : exact);
  };
  return (id: string) => {
    let best: Quote | undefined;
    for (let candidate: string | undefined = modelName(id); candidate; candidate = stripPriceVariant(candidate)) {
      const found = lookupCandidate(candidate);
      if (found) {
        // An authoritative official rate on the most specific matching model ID always wins.
        if (found.rank >= 2 && found.price) return found.price;
        if (!best) best = found;
        else if (found.rank > best.rank && found.price) best = found;
        else if (!best.price && found.price) best = found;
      }
    }
    return best?.price;
  };
}

export function estimateCost(price: Obj | undefined, usage: UsageCounts) {
  if (!price || usage.input === undefined || usage.output === undefined) return;
  const { input, output, cacheRead = 0, cacheWrite = 0 } = usage;
  const context = input + cacheRead + cacheWrite;
  let tier = price;
  if (Array.isArray(price.tiers) && price.tiers.length) {
    let lower = 0;
    for (const entry of price.tiers) {
      const size = entry?.tier?.size;
      if (entry?.tier?.type !== "context" || !Number.isSafeInteger(size) || size < 0) return;
      if (context > size && size >= lower) { tier = entry; lower = size; }
    }
  } else if (context > 200000 && price.context_over_200k) tier = price.context_over_200k;
  const valid = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0;
  const separateReasoning = tier.reasoning !== undefined && tier.reasoning !== tier.output && output > 0;
  const reasoning = separateReasoning ? usage.reasoningTokens : 0;
  if (reasoning === undefined || reasoning > output) return;
  const parts = [[input, "input"], [output - reasoning, "output"], [reasoning, "reasoning"], [cacheRead, "cache_read"], [cacheWrite, "cache_write"]] as const;
  let total = 0;
  for (const [count, key] of parts) if (count > 0) {
    if (!valid(tier[key])) return;
    total += count * tier[key] / 1_000_000;
  }
  // A priced model with a reported zero-token request can be exactly zero, unlike absent usage.
  return dollarNanos(total);
}

/** Parse `<provider>/<modelKey>` (stripping optional `user:` prefix and `/variant/...` suffix). */
export function parseUsageModelSelection(selection?: string): { provider?: string; modelKey?: string } {
  if (typeof selection !== "string" || !selection.trim()) return {};
  let raw = selection.trim();
  if (raw.startsWith("user:")) raw = raw.slice(5);
  const variantIdx = raw.indexOf("/variant/");
  if (variantIdx >= 0) raw = raw.slice(0, variantIdx);
  const slash = raw.indexOf("/");
  if (slash <= 0) return { modelKey: raw || undefined };
  return {
    provider: raw.slice(0, slash).trim() || undefined,
    modelKey: raw.slice(slash + 1).trim() || undefined,
  };
}

/**
 * Resolve an explicitly configured model `cost` override from a provider map
 * (highest precedence over models.dev catalog quotes).
 */
export function configuredModelCost(
  providers: Record<string, Obj> | undefined,
  usage: { provider?: string; model?: string; modelId?: string },
): Obj | undefined {
  if (!providers || typeof providers !== "object") return undefined;
  const parsed = parseUsageModelSelection(usage.model);
  const providerId = (typeof usage.provider === "string" && usage.provider.trim()) || parsed.provider;
  if (!providerId) return undefined;
  const provider = providers[providerId];
  if (!provider || typeof provider !== "object") return undefined;
  const entries = modelEntries(object(provider.models));
  const rawCandidates = [parsed.modelKey, typeof usage.modelId === "string" ? usage.modelId.trim() : undefined]
    .filter((v): v is string => Boolean(v));
  const matchConfigured = (candidates: string[], allowBare = false) => {
    for (const key of candidates) {
      const cost = normalizeModelCost(entries[key]?.cost);
      if (cost) return cost;
    }
    const lowered = new Set(candidates.map((v) => v.toLowerCase()));
    const bareOnly = allowBare ? new Set(candidates.filter((v) => !v.includes("/")).map((v) => v.toLowerCase())) : undefined;
    for (const [key, entry] of Object.entries(entries)) {
      const keyLower = key.toLowerCase();
      const localModel = typeof entry?.localModel === "string" ? entry.localModel.trim().toLowerCase() : "";
      const hit =
        lowered.has(keyLower) ||
        (!!localModel && lowered.has(localModel)) ||
        (!!bareOnly?.size && (bareOnly.has(bare(keyLower)) || (!!localModel && bareOnly.has(bare(localModel)))));
      if (!hit) continue;
      const cost = normalizeModelCost(entry?.cost);
      if (cost) return cost;
    }
    return undefined;
  };
  const direct = matchConfigured(rawCandidates);
  if (direct) return direct;
  const variantCandidates: string[] = [];
  for (const raw of rawCandidates) {
    for (let next = stripPriceVariant(modelName(raw)); next; next = stripPriceVariant(next)) {
      variantCandidates.push(next);
      const b = bare(next);
      if (b !== next) variantCandidates.push(b);
    }
  }
  return variantCandidates.length ? matchConfigured(variantCandidates, true) : undefined;
}
