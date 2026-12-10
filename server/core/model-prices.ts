import { isDeepStrictEqual } from "node:util";
import { object, type Obj } from "./util";
import { dollarNanos, type UsageCounts } from "./request-usage";

type Quote = { rank: number; price?: Obj };
const modelName = (value: string) => value.trim().toLowerCase();
const bare = (value: string) => modelName(value).split("/").at(-1)!;
const knownVariant = /(?:\[1m\]|-1m|-fast|-paid|:free)$/;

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
        ?? (canonical === "deepseek/deepseek-v4.1-flash-1017" ? items.find((item) => item.id === "deepseek-flash") : undefined)
        ?? (provider === "amazon-bedrock"
          ? items.find((item) => item.id === `${author}.${canonicalId}` || item.id === `${author}.${canonicalId}-v1:0` || item.id === `global.${author}.${canonicalId}`)
          : undefined);
      officialByCanonical.set(canonical, exact ? [exact] : items);
      break;
    }
  }
  const put = (id: string, price: Obj, rank: number) => {
    if (!id) return;
    const previous = rates.get(id);
    if (!previous || rank > previous.rank) rates.set(id, { rank, price });
    else if (rank === previous.rank && !isDeepStrictEqual(previous.price, price)) previous.price = undefined;
  };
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
  return (id: string) => {
    for (let candidate = modelName(id); candidate; candidate = candidate.replace(knownVariant, "")) {
      const found = rates.get(candidate) ?? rates.get(bare(candidate));
      if (found) return found.price;
      if (!knownVariant.test(candidate)) return undefined;
    }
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
