import { forgetEffortCapability } from "../../shared/reasoning-efforts";
import { applyObservedLimits, type LimitObservation } from "../../shared/directory-limits";
import { isDeepStrictEqual } from "node:util";
import { type Catalog, type ProviderCatalogScope } from "./catalog";
import { type Config, mergeSecrets, modelEntries, resolveHeaders } from "./config";
import type { Store } from "./store";
import { prepareUserProviderForDiscover } from "./user-config";
import { observedName, syncCatalogName } from "../../shared/model-names";
import type { Obj } from "./util";

// Compare normalized connection data, excluding all provider/model editor-only fields.
// Omitted empty API keys and {} headers in old configs are equivalent to the form's defaults.
function sameDirectory(catalog: Catalog, a: Obj, b: Obj, scope?: ProviderCatalogScope) {
  const sort = (row: any): any => Array.isArray(row) ? row.map(sort)
    : row && typeof row === "object" ? Object.fromEntries(Object.keys(row).sort().map(k => [k, sort(row[k])])) : row;
  const normalize = (p: Obj) => {
    const options = { ...p.options };
    const headers = resolveHeaders(p, undefined, undefined, { allowEnvExpand: scope?.scope !== "user" });
    const key = options.apiKey || p.apiKey || "";
    const base = options.baseURL || p.baseURL || "";
    delete options.apiKey; delete options.baseURL; delete options.headers;
    return { ...p, apiKey: key, baseURL: base, headers: sort(headers), options: sort(options) };
  };
  return (a.preset || "openai-compatible") === (b.preset || "openai-compatible")
    && a.localAuth === b.localAuth
    && catalog.identity(normalize(a), scope) === catalog.identity(normalize(b), scope);
}

/** Write only observed names and capacities on existing unambiguous rows, preserving storage shape. */
function refreshStoredDirectory(provider: Obj, observed: Record<string, string>, limits: Record<string, LimitObservation>) {
  const targets = new Map<string, Obj[]>();
  const walk = (models: Obj, prefix = "") => {
    for (const [key, row] of Object.entries(models || {})) {
      if (!row || typeof row !== "object" || Array.isArray(row)) continue;
      const id = prefix + key;
      if (modelEntries({ [key]: row }, prefix)[id] === row) {
        const existing = targets.get(id) || [];
        targets.set(id, [...existing, row]);
      } else walk(row, id + "/");
    }
  };
  walk(provider.models);
  let updatedNames = 0, updatedLimits = 0;
  for (const [id, rows] of targets) {
    // An old config can contain the same path both nested and flat; don't rewrite ambiguous records.
    if (rows.length !== 1) continue;
    const row = rows[0], next = syncCatalogName(row, row, observedName(observed, id));
    if (!isDeepStrictEqual(row, next)) {
      row.name = next.name; row.nameSource = next.nameSource; row.catalogName = next.catalogName;
      updatedNames++;
    }
    const observation = Object.hasOwn(limits, id) ? limits[id] : undefined;
    if (!observation) continue;
    const updated = { ...row };
    applyObservedLimits(updated, row, observation);
    if (!isDeepStrictEqual(row, updated)) {
      for (const k of Object.keys(row)) if (!Object.hasOwn(updated, k)) delete row[k];
      Object.assign(row, updated);
      updatedLimits++;
    }
  }
  return { updatedNames, updatedLimits };
}

export async function discoverAndRefreshProviderNames(
  store: Store, catalog: Catalog, id: string, draft: Obj, config: Config, userId?: string,
) {
  const scope: ProviderCatalogScope | undefined = userId ? { scope: "user", userId } : undefined;
  const readStored = async (): Promise<Obj> => userId
    ? JSON.parse(await store.getUserConfigRaw(userId) || "{}")
    : await store.get("config", {});
  const initial = await readStored();
  const saved = Object.hasOwn(initial.provider || {}, id) ? initial.provider[id] : undefined;
  const prepare = async (raw: Obj) => {
    if (userId) return catalog.provider(await prepareUserProviderForDiscover(store, userId, id, raw), config, scope);
    const next = structuredClone(raw);
    mergeSecrets(next, saved);
    return catalog.provider(next, config);
  };
  const submitted = await prepare(draft);
  // Preparation of local subscriptions may have side effects; never fetch the directory twice.
  const reference = saved && await prepare(saved).catch(() => undefined);
  const same = reference && sameDirectory(catalog, submitted, reference, scope);
  // Use the stored connection's exact cache identity (legacy/default option shape can differ
  // from the editor) so the next scene-model read immediately sees the newly fetched names.
  // Only storage, never submitted editor rows, can supply retained ceiling or
  // directory provenance. Unsaved manual preferences remain in the editor.
  const discoveryProvider = same ? reference : { ...submitted, models: Object.fromEntries(
    Object.entries(modelEntries(submitted.models)).map(([modelId, row]) => {
      const clean = structuredClone(row);
      forgetEffortCapability(clean);
      for (const key of ["directoryLimits", "channelLimits", "providerOutputCap", "providerContextCap", "catalogOutput", "outputBudget"]) delete clean[key];
      for (const field of ["context", "output"]) if (clean[field + "Source"] === "catalog") {
        if (clean.limit) delete clean.limit[field];
        delete clean[field === "context" ? "contextWindow" : "maxOutputTokens"];
      }
      return [modelId, clean];
    }),
  ) };
  const result = await catalog.discoverModels(discoveryProvider, scope);
  if (!same) return { ...result, nameRefresh: "draft", updatedNames: 0, updatedLimits: 0 };
  // The network request is outside the lock. Re-read inside the serialized transaction; do not
  // overwrite a provider changed or deleted on another tab while the directory was in flight.
  const committed = await store.transaction(async () => {
    const latest = await readStored();
    if (!Object.hasOwn(latest.provider || {}, id) || !isDeepStrictEqual(latest.provider[id], saved)) return undefined;
    const count = refreshStoredDirectory(latest.provider[id], result.observedNames || {}, result.observedLimits || {});
    if (count.updatedNames || count.updatedLimits) {
      if (userId) await store.setUserConfigRaw(userId, JSON.stringify({ ...latest, updatedAt: Date.now() }));
      else await store.put("config", latest);
    }
    return count;
  });
  return { ...result, nameRefresh: committed ? "saved" : "draft", ...(committed || {updatedNames: 0, updatedLimits: 0}) };
}
