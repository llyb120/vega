import { test } from "node:test";
import assert from "node:assert/strict";
import { catalogContextModels, modelContext, parseContextTokens, serializeContextRules, validateContextRules } from "../shared/context-rules";
import { modelEntries, resolveModel, validateConfig, type Config } from "../server/core/config";
import { Catalog } from "../server/core/catalog";
import { convertCatalog, enrichSavedModelsCapabilities } from "../server/core/model-capabilities";
import { mergeCatalogModels } from "../shared/reasoning-efforts";
import { bodyFor } from "../server/core/provider";
import { Engine } from "../server/core/engine";

const rules = [{ keyword: " HAIKU ", context: 100000 }, { keyword: "claude", context: 150000 }];

test("context rules parse decimal k units and reject invalid shapes or budgets", () => {
  for (const [text, expected] of [["100k", 100000], [" 100K ", 100000], ["100000", 100000], ["1024", 1024]] as const) assert.equal(parseContextTokens(text), expected);
  for (const text of ["", "0", "-1", "1.5", "1e5", "100kb", "Infinity", "9007199254740992", "9007199254741k"]) assert.equal(parseContextTokens(text), null, text);
  assert.deepEqual(serializeContextRules([{ keyword: " haiku ", context: "100k" }]), [{ keyword: "haiku", context: 100000 }]);
  assert.deepEqual(validateContextRules(undefined), []);
  for (const value of [null, {}, "bad", [null], [{}], [{ keyword: " ", context: 100000 }], [{ keyword: "haiku", context: "100k" }], [{ keyword: "haiku", context: 1023 }], [{ keyword: "haiku", context: 1.5 }], [{ keyword: "haiku", context: Number.MAX_SAFE_INTEGER + 1 }], [{ keyword: "haiku", context: 100000, unknown: true }]]) {
    assert.throws(() => validateContextRules(value));
    assert.throws(() => validateConfig({ model: "", provider: { unused: { contextRules: value } } }));
  }
});

test("context rules use first case-insensitive ID/name match without changing manual or catalog values", () => {
  const original = { alias: { name: "Claude Haiku", limit: { context: 400000, output: 32000 } } };
  const before = structuredClone(original), models = catalogContextModels(original), provider = { contextRules: rules };
  assert.deepEqual(modelContext(provider, "alias", models.alias), { context: 100000, source: "rule", keyword: "HAIKU" });
  assert.equal(modelContext(provider, "vendor/HAIKU-new", { contextSource: "catalog", contextWindow: 400000 }).context, 100000);
  assert.equal(modelContext({ contextRules: [...rules].reverse() }, "alias", models.alias).context, 150000);
  assert.equal(modelContext({}, "alias", models.alias).context, 400000);
  assert.equal(modelContext(provider, "alias", { ...original.alias, limit: { context: 64000 } }).context, 64000);
  assert.equal(modelContext(provider, "haiku", { contextWindow: 64000 }).context, 64000);
  assert.deepEqual(Object.keys(modelEntries(catalogContextModels({ empty: {} }))), ["empty"]);
  assert.deepEqual(original, before);
  assert.equal(models.alias.limit.context, 400000);
});

test("catalog listing and execution agree on rules, variants, provider scope and persisted discovery", async () => {
  const automatic = { "vendor/HAIKU-new": { limit: { context: 400000, output: 32000 }, variants: { high: {} } }, alias: { name: "Claude Haiku", limit: { context: 300000 } } };
  const before = structuredClone(automatic);
  const catalog = new Catalog({ get: async () => null } as any, {} as any);
  catalog.models = async () => ({ at: 0, models: automatic });
  const config: Config = { model: "p/vendor/HAIKU-new", provider: {
    p: { preset: "openai-compatible", options: { baseURL: "https://example.test/v1" }, contextRules: rules, models: { "haiku-manual": { limit: { context: 64000, output: 2048 } } } },
    other: { preset: "openai-compatible", options: { baseURL: "https://example.test/v1" } },
  } };
  const raw = JSON.stringify(config);
  const resolved = await catalog.resolve(config, "p/vendor/HAIKU-new/variant/high");
  assert.equal(resolved.contextWindow, 100000);
  assert.equal(resolved.maxOutputTokens, 32000);
  assert.equal((await catalog.resolve(config, "p/haiku-manual")).contextWindow, 64000);
  assert.equal((await catalog.resolve(config, "other/vendor/HAIKU-new")).contextWindow, 400000);
  const listed = await catalog.list(config);
  assert.equal(listed.find((m) => m.id === "p/vendor/HAIKU-new")?.context, 100000);
  assert.equal(listed.find((m) => m.id === "p/alias")?.context, 100000);
  assert.equal(JSON.stringify(config), raw);
  const persisted = structuredClone(config);
  persisted.provider.p.models = { ...catalogContextModels(automatic), ...persisted.provider.p.models };
  assert.equal((await catalog.resolve(persisted, "p/alias")).contextWindow, 100000);
  delete persisted.provider.p.contextRules;
  assert.equal((await catalog.resolve(persisted, "p/alias")).contextWindow, 300000);
  assert.equal(resolveModel({ model: "p/alias", provider: { p: { api: "openai-completions", options: { baseURL: "https://example.test/v1" }, contextRules: rules, models: catalogContextModels(automatic) } } }).contextWindow, 100000);
  assert.deepEqual(automatic, before);
});

test("local provider windows follow rules while explicit model limits remain authoritative", async () => {
  const catalog = new Catalog({ get: async () => ({}) } as any, { load: async () => ({ api: "openai-completions", options: { baseURL: "https://example.test/v1" }, models: { haiku: { limit: { context: 200000 } } } }) } as any);
  catalog.models = async () => ({ at: 0, models: {} });
  const config: Config = { model: "p/haiku", provider: { p: { preset: "local-codex", contextRules: rules } } };
  assert.equal((await catalog.resolve(config)).contextWindow, 100000);
  config.provider.p.models = { haiku: { limit: { context: 64000 } } };
  assert.equal((await catalog.resolve(config)).contextWindow, 64000);
});

test("saving rejects invalid rules on unused providers before changing stored config", async () => {
  let written = false, resolved = false;
  const engine = {
    config: async () => ({ provider: {}, scenes: {} }),
    catalog: { resolve: async () => { resolved = true; } },
    store: { put: async () => { written = true; } },
    relay: { restart: async () => {} }, emit() {},
  };
  await assert.rejects(Engine.prototype.saveConfig.call(engine as any, { model: "", provider: { unused: { contextRules: [{ keyword: "haiku", context: 0 }] } } }), /上下文规则/);
  assert.equal(written, false);
  assert.equal(resolved, false);
});

test("output discovery respects the selected channel, explicit caps and standalone variants", () => {
  const id = "deepseek-v4.1-flash-1214";
  const catalog = {
    deepseek: { models: {
      "deepseek-flash": { canonical_model_id: "deepseek/" + id, limit: { output: 393216 } },
      "deepseek-v4.1-flash": { limit: { output: 393216 } },
    } },
    gateway: { models: {
      [id]: { canonical_model_id: "deepseek/" + id },
      Mixed: { limit: { output: 88000 } },
      "deepseek-v4.1-flash": { limit: { output: 384000 } },
    } },
  };
  const rows = convertCatalog({ data: [
    { id }, { id: "mixed", top_provider: { max_completion_tokens: 0 }, max_output_tokens: -1 },
    { id: "foo", max_completion_tokens: "4096", max_output_tokens: 8192 },
    { id: "bad", maxOutputTokens: "NaN", max_output_tokens: 3.5, metadata: { output_budget: 123 } },
    { id: "other", limit: { output: 8192 } }, { id: "alias", maxOutputTokens: "8192" },
    { id: "deepseek-v4.1-flash-fast" },
  ] }, undefined, catalog, "gateway");
  assert.equal(rows[id].limit.output, 393216);
  assert.equal(rows.mixed.limit.output, 88000);
  assert.equal(rows.foo.limit.output, 4096);
  assert.equal(rows.bad.limit, undefined);
  assert.equal(rows.other.limit.output, 8192);
  assert.equal(rows.alias.limit.output, 8192);
  assert.equal(rows["deepseek-v4.1-flash-fast"].limit.output, 384000);
  assert.equal(rows["deepseek-v4.1-flash"], undefined);
  const eco = "deepseek-v4.1-flash-eco-1214";
  const onlyEco = { data: [{ id: eco, metadata: { output_budget: 32000 } }] };
  assert.equal(convertCatalog(onlyEco, undefined, catalog, "opendesign")[eco].limit.output, 393216);
  assert.equal(convertCatalog(onlyEco, undefined, undefined, "opendesign")[eco].limit.output, 32000);
  const saved = enrichSavedModelsCapabilities({ [id]: { reasoning: false }, Mixed: { variants: { high: {} } } }, catalog, "gateway");
  assert.equal(saved[id].limit.output, 393216);
  assert.equal(saved.Mixed.limit.output, 88000);
});

test("output discovery, saved preferences, both scopes and the wire body agree", async () => {
  const id = "deepseek-v4.1-flash", preset = "opendesign";
  const catalog = new Catalog({} as any, {} as any);
  const data = { deepseek: { models: { [id]: { limit: { output: 393216 } } } } };
  catalog.modelMetadata = async () => ({ at: Date.now(), data });
  const entry: Record<string, any> = { id, metadata: { context_limit: 1048000, output_budget: 32000 } };
  catalog.models = async () => ({ models: convertCatalog({ data: [entry] }, undefined, data, preset) });
  const provider = { preset, options: { baseURL: "https://example.test/v1" }, models: {
    [id]: { contextSource: "catalog", limit: { output: 32000 } },
  } };
  const verify = async (models: any, expected: number) => {
    const config = { model: "od/" + id, provider: { od: { ...provider, models } } };
    const original = structuredClone(config);
    assert.equal((await catalog.list(config))[0].output, expected);
    assert.equal((await catalog.listUserModels(config, "u"))[0].output, expected);
    for (const model of [
      await catalog.resolve(config),
      await catalog.resolve({ ...config, _userId: "u", _userProviders: config.provider } as any, "user:" + config.model),
    ]) {
      assert.equal(model.maxOutputTokens, expected);
      const { body } = await bodyFor(model, "sys", [{ role: "user", text: "hi" }], []);
      assert.equal(body.max_tokens, expected);
      assert.equal(body.providerOutputCap, undefined);
      assert.equal(body.outputBudget, undefined);
    }
    assert.deepEqual(config, original);
  };
  await verify(provider.models, 393216);
  const discovery = await catalog.discoverModels(provider);
  const draft = mergeCatalogModels(catalogContextModels(discovery.models), provider.models, "discovery");
  assert.equal(draft[id].outputSource, "catalog");
  assert.equal(draft[id].limit.output, 393216);
  data.deepseek.models[id].limit.output = 128000;
  await verify(draft, 128000);
  await verify({ [id]: { limit: { output: 32000 } } }, 32000);
  await verify({ [id]: { maxOutputTokens: 16384 } }, 16384);
  const manual = { [id]: { ...draft[id], outputSource: "manual", limit: { output: 32000 } } };
  await verify(manual, 32000);
  entry.max_completion_tokens = 8192;
  await verify(manual, 8192);
  const capped = await catalog.discoverModels({ ...provider, models: manual });
  assert.equal(capped.models[id].limit.output, 32000);
  assert.equal(capped.models[id].catalogOutput, 8192);
  delete entry.max_completion_tokens;
  await verify(capped.models, 32000);
});
