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
  assert.deepEqual(Object.keys(modelEntries({ empty: { channelLimits:{output:32000}, providerOutputCap:32000 } })), ["empty"], "a freshly observed ceiling alone still describes a model row");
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
  const labs = { ["deepseek/"+id]: {id:"deepseek/"+id,limit:{context:1000000,output:384000}} };
  const rows = convertCatalog({ data: [
    { id }, { id: "mixed", top_provider: { max_completion_tokens: 0 }, max_output_tokens: -1 },
    { id: "foo", max_completion_tokens: "4096", max_output_tokens: 8192 },
    { id: "bad", maxOutputTokens: "NaN", max_output_tokens: 3.5, metadata: { output_budget: 123 } },
    { id: "other", limit: { output: 8192 } }, { id: "alias", maxOutputTokens: "8192" },
    { id: "deepseek-v4.1-flash-fast" },
  ] }, undefined, catalog, "gateway", undefined, labs);
  assert.equal(rows[id].limit.output, 384000);
  assert.equal(rows.mixed.limit.output, 88000);
  assert.equal(rows.foo.providerOutputCap, 4096);
  assert.equal(rows.foo.limit, undefined);
  assert.equal(rows.bad.limit, undefined);
  assert.equal(rows.other.providerOutputCap, 8192);
  assert.equal(rows.alias.providerOutputCap, 8192);
  assert.equal(rows["deepseek-v4.1-flash-fast"].limit,undefined);
  assert.equal(rows["deepseek-v4.1-flash"], undefined);
  const eco = "deepseek-v4.1-flash-eco-1214";
  const onlyEco = { data: [{ id: eco, metadata: { output_budget: 32000 } }] };
  assert.equal(convertCatalog(onlyEco, undefined, catalog, "opendesign")[eco].limit, undefined);
  assert.equal(convertCatalog(onlyEco, undefined, undefined, "opendesign")[eco].limit, undefined);
  const saved = enrichSavedModelsCapabilities({ [id]: { reasoning: false }, Mixed: { variants: { high: {} } } }, catalog, "gateway", undefined, labs);
  assert.equal(saved[id].limit.output, 384000);
  assert.equal(saved.Mixed.limit.output, 88000);
});

test("output discovery, saved preferences, both scopes and the wire body agree", async () => {
  const id = "deepseek-v4.1-flash", preset = "opendesign";
  const catalog = new Catalog({} as any, {} as any);
  const data = { opendesign: { models: { [id]: { limit: { context: 1048000, output: 393216 } } } } };
  catalog.modelMetadata = async () => ({ at: Date.now(), data });
  const entry: Record<string, any> = { id, metadata: { context_limit: 1048000, output_budget: 32000 } };
  catalog.models = async () => ({ models: convertCatalog({ data: [entry] }, undefined, data, preset) });
  const provider = { preset, options: { baseURL: "https://example.test/v1" }, models: {
    [id]: { contextSource: "catalog", outputSource: "catalog", limit: { output: 32000 } },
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
  data.opendesign.models[id].limit.output = 128000;
  await verify(draft, 128000);
  await verify({ [id]: { limit: { output: 32000 } } }, 32000);
  await verify({ [id]: { maxOutputTokens: 16384 } }, 16384);
  const manual = { [id]: { ...draft[id], outputSource: "manual", limit: { output: 32000 } } };
  await verify(manual, 32000);
  entry.max_completion_tokens = 8192;
  await verify(manual, 8192);
  const capped = await catalog.discoverModels({ ...provider, models: manual });
  assert.equal(capped.models[id].limit.output, 32000);
  assert.equal(capped.models[id].directoryLimits.output, 128000);
  assert.equal(capped.models[id].providerOutputCap, 8192);
  delete entry.max_completion_tokens;
  await verify(capped.models, 8192); // omitted maximum cannot erase the stored hard ceiling
  entry.max_completion_tokens = 65536;
  await verify(capped.models, 32000); // explicit new maximum supersedes the old one; manual stays 32k
});

test("exact lab vs channel vs unknown SKU; two relays, fixed date, partial metadata and false friends", () => {
  const id = "deepseek-v4.1-flash-1214", key = "deepseek/"+id;
  const labs = { [key]: {id:key,limit:{context:1000000,output:384000}},
    "a/shared":{id:"a/shared",limit:{output:30000}}, "b/shared":{id:"b/shared",limit:{output:60000}} };
  const data = { p: {models:{[id]:{limit:{output:180000,context:800000}}}},
    q:{models:{[id]:{limit:{output:64000,context:200000}}}} };
  const providerEntry = {id, context_length:1048000,max_completion_tokens:32000,metadata:{output_budget:120000}};
  const external = {data:[providerEntry, {id:"deepseek-v4.1-flash-eco-1214"}, {id:"unrelated/route-"+id}, {id:"shared"}]};
  for (const [channel,want] of [["p",180000],["q",64000],["missing",384000]] as const) {
    const row = convertCatalog(external,undefined,data,channel,undefined,labs)[id];
    assert.equal(row.limit.output,want);
    assert.equal(row.directoryLimits.kind,channel==="missing"?"model":"provider");
    assert.equal(row.providerOutputCap,32000);
    assert.equal(row.providerContextCap,1048000);
  }
  const rows=convertCatalog(external,undefined,data,"missing",undefined,labs);
  for (const other of ["deepseek-v4.1-flash-eco-1214","unrelated/route-"+id,"shared"]) {
    assert.deepEqual(rows[other].directoryLimits,{});
    assert.equal(rows[other].limit,undefined);
  }
  const noLab = convertCatalog({data:[providerEntry]},undefined,data,"missing")[id];
  assert.equal(noLab.limit,undefined,"cannot borrow another channel's limit");
  assert.equal(noLab.providerOutputCap,32000);
  assert.equal(noLab.directoryLimits,undefined,"unavailable lab dataset is not an authoritative miss");
});

test("Kimi exact bare and qualified lab identities use only an unambiguous canonical vendor alias", () => {
  // Public models.dev canonical row (2026-12-28); gateway owner values below
  // are synthetic alias cases, NOT claims about OpenDesign's authenticated response.
  const id="kimi-k3.2-flash", key="moonshotai/"+id;
  const labs={ [key]:{id:key,limit:{context:1048576,output:1048576}} };
  const cap={context_length:1048000,max_completion_tokens:32000};
  for(const [sku,owned_by] of [[id,undefined],[id,"Moonshot AI"],[id,"moonshotai-cn"],[id,"moonshot"],[key,undefined],["moonshot/"+id,undefined],["moonshotai-cn/"+id,undefined]]){
    const row=convertCatalog({data:[{id:sku,owned_by,...cap}]},undefined,{},"opendesign","openai-completions",labs)[sku!];
    assert.deepEqual(row.directoryLimits,{kind:"model",reference:key,context:1048576,output:1048576},String(sku)+" owner="+owned_by);
    assert.equal(row.providerContextCap,1048000);
    assert.equal(row.providerOutputCap,32000);
  }
});

test("conflicting canonical vendor identities and genuinely different model variants stay unknown", () => {
  const id="kimi-k3.2-flash", key="moonshotai/"+id, alternate="moonshotai-cn/"+id, other="otherlab/"+id;
  const primary={id:key,limit:{context:1048576,output:1048576}};
  const labs={ [key]:primary,[alternate]:{id:alternate,limit:{context:500000,output:64000}},[other]:{id:other,limit:{context:400000,output:8000}} };
  for(const entry of [{id,owned_by:"gateway"},{id,owned_by:"moonshot"},{id,owned_by:"openai"},{id:id+"-fast",owned_by:"moonshotai"},{id:"unrelated/"+id}]){
    const row=convertCatalog({data:[{...entry,context_length:1048000,max_completion_tokens:32000}]},undefined,{},"opendesign","openai-completions",labs)[entry.id];
    assert.deepEqual(row.directoryLimits,{},JSON.stringify(entry));
    assert.equal(row.limit,undefined);
  }
  // A real exact qualified vendor ID wins; a known partial provider row
  // keeps its own positive field but must not guess its conflicting lab field.
  const exact=convertCatalog({data:[{id:key}]},undefined,{},"opendesign","openai-completions",labs)[key];
  assert.equal(exact.directoryLimits.reference,key);
  const provider={opendesign:{models:{[id]:{canonical_model_id:key,limit:{context:900000}}}}};
  const conflict=convertCatalog({data:[{id,canonical_model_id:other,max_completion_tokens:32000}]},undefined,provider,"opendesign","openai-completions",labs)[id];
  assert.equal(conflict.limit.context,900000);
  assert.equal(conflict.limit.output,undefined,"two conflicting explicit canonical mappings cannot supply the missing field");
});

test("explicit endpoint maxima fill only unknown effective token limits before legacy defaults", async () => {
  const {modelOutput}=await import("../shared/output-limit");
  const id="kimi-k3.2-flash", entry={id,context_length:1048000,max_completion_tokens:96000};
  const unknown=convertCatalog({data:[entry]},undefined,{},"opendesign","openai-completions",{})[id];
  assert.deepEqual(unknown.directoryLimits,{}); assert.equal(unknown.limit,undefined);
  assert.deepEqual(modelContext({},id,unknown),{context:1048000,source:"endpoint",keyword:undefined},"known endpoint context when the directory cannot identify the lab");
  assert.equal(modelOutput(unknown),96000,"known endpoint output when the directory cannot identify the lab");
  const partialContext=convertCatalog({data:[entry]},undefined,{},"opendesign","openai-completions",{["moonshotai/"+id]:{id:"moonshotai/"+id,limit:{context:800000}}})[id];
  assert.deepEqual(modelContext({},id,partialContext),{context:800000,source:"catalog",keyword:undefined});
  assert.deepEqual(modelContext({},id,{...partialContext,providerContextCap:400000}),{context:400000,source:"catalog",keyword:undefined},"a channel constrains a known directory value, not its provenance");
  assert.equal(modelOutput(partialContext),96000);
  const exact=convertCatalog({data:[entry]},undefined,{},"opendesign","openai-completions",{["moonshotai/"+id]:{id:"moonshotai/"+id,limit:{output:64000}}})[id];
  assert.equal(modelContext({},id,exact).context,1048000);assert.equal(modelOutput(exact),64000);
  const manual={...unknown,limit:{context:500000,output:120000},contextSource:"manual",outputSource:"manual"};
  assert.deepEqual(modelContext({contextRules:[{keyword:"kimi",context:100000}]},id,manual),{context:500000,source:"manual",keyword:undefined});
  assert.equal(modelOutput(manual),96000,"manual cannot exceed explicit endpoint ceiling");
  assert.deepEqual(modelContext({contextRules:[{keyword:"kimi",context:300000}]},id,unknown),{context:300000,source:"rule",keyword:"kimi"});
  assert.deepEqual(modelContext({},id,{}),{context:200000,source:"default",keyword:undefined});assert.equal(modelOutput({}),32000);
});
