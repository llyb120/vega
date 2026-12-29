import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { catalogContextModels, serializeContextRules } from "../shared/context-rules";
import {
  REASONING_EFFORT_PRESETS,
  effortLabel,
  effortsToVariants,
  listEffectiveVariantKeys,
  mergeCatalogModels,
  normalizeEffortToken,
  normalizeReasoningEfforts,
  orderReasoningEfforts,
  resolveEffectiveModelVariants,
  validateReasoningEfforts,
} from "../shared/reasoning-efforts";
import {
  resolveModel,
  validateConfig,
  wireOptions,
  type Config,
} from "../server/core/config";
import { Catalog } from "../server/core/catalog";
import { Engine } from "../server/core/engine";
import { bodyFor } from "../server/core/provider";
import { Store } from "../server/core/store";
import { Subscriptions } from "../server/core/subscriptions";
import { listUserCatalogModels, saveUserConfig } from "../server/core/user-config";

const providerSettingsSrc = readFileSync("web/src/ProviderSettings.vue", "utf8");
function extractProviderFn(name: string, scope: Record<string, any>) {
  const match = providerSettingsSrc.match(new RegExp(`(?:async )?function ${name}\\([^]*?\\n}`));
  assert(match?.[0], `Function ${name} not found in ProviderSettings.vue`);
  return runInNewContext(`(${match[0]})`, scope);
}

test("manual reasoning efforts take effect when interface returns no variants and pass effort on wire across protocols", async () => {
  const store = await Store.open(":memory:");
  const catalog = new Catalog(store, new Subscriptions(store, ""));
  // Simulate provider /models returning DeepSeek-V4.1-Flash-1017 without reasoning_options (variants undefined)
  // alongside DeepSeek-V4.1-Flash WITH interface variants.
  catalog.models = async () => ({
    at: Date.now(),
    models: {
      "deepseek-ai/DeepSeek-V4.1-Flash": {
        name: "DeepSeek V4.1 Flash",
        reasoning: true,
        modalities: { input: ["text", "image"] },
        limit: { context: 1048576, output: 384000 },
        variants: {
          low: { reasoningEffort: "low" },
          high: { reasoningEffort: "high" },
          max: { reasoningEffort: "max" },
        },
      },
      "DeepSeek-V4.1-Flash-1017": {
        name: "DeepSeek V4.1 Flash 1017",
        reasoning: true,
        modalities: { input: ["text", "image"] },
        limit: { context: 1048576, output: 384000 },
      },
    },
  });

  try {
    // 1. Unconfigured: DeepSeek-V4.1-Flash-1017 only gets built-in Epic (niu-m)
    const unconfigured: Config = {
      model: "",
      provider: {
        "provider-6": {
          preset: "openai-compatible",
          api: "openai-completions",
          options: { baseURL: "https://fixture.test/v1" },
          models: {
            "DeepSeek-V4.1-Flash-1017": {
              name: "DeepSeek V4.1 Flash 1017",
              reasoning: true,
              supportsImages: true,
              limit: { context: 1048576, output: 384000 },
            },
          },
        },
      },
    };
    const initialList = await catalog.list(unconfigured);
    assert.deepEqual(
      initialList.find((m) => m.id === "provider-6/DeepSeek-V4.1-Flash-1017")?.variants,
      ["niu-m"],
    );

    // 2. Configure manual reasoningEfforts (including custom token "auto"): selector lists all + Epic
    const configured: Config = {
      model: "",
      provider: {
        "provider-6": {
          preset: "openai-compatible",
          api: "openai-completions",
          options: { baseURL: "https://fixture.test/v1" },
          models: {
            "DeepSeek-V4.1-Flash-1017": {
              name: "DeepSeek V4.1 Flash 1017",
              reasoning: true,
              supportsImages: true,
              limit: { context: 1048576, output: 384000 },
              // Even if a preset heuristic previously marked supportsReasoningEffort/Toggle false, manual config enables them.
              options: { supportsReasoningEffort: false, supportsThinkingToggle: false },
              reasoningEfforts: ["none", "low", "medium", "high", "max", "auto"],
            },
          },
        },
      },
    };

    const afterList = await catalog.list(configured);
    assert.deepEqual(
      afterList.find((m) => m.id === "provider-6/DeepSeek-V4.1-Flash-1017")?.variants,
      ["none", "low", "medium", "high", "max", "auto", "niu-m"],
    );

    // 3. Resolve and verify wire payload across OpenAI Chat, OpenAI Responses, and Anthropic Messages
    const highChat = await catalog.resolve(configured, "provider-6/DeepSeek-V4.1-Flash-1017/variant/high");
    assert.equal(highChat.options.reasoningEffort, "high");
    assert.equal(wireOptions(highChat).reasoning_effort, "high");
    const chatReq = await bodyFor(highChat, "sys", [{ role: "user", text: "hi" }], []);
    assert.equal(chatReq.body.reasoning_effort, "high");

    const customChat = await catalog.resolve(configured, "provider-6/DeepSeek-V4.1-Flash-1017/variant/auto");
    assert.equal(wireOptions(customChat).reasoning_effort, "auto");

    const noneChat = await catalog.resolve(configured, "provider-6/DeepSeek-V4.1-Flash-1017/variant/none");
    assert.equal(wireOptions(noneChat).reasoning_effort, "none");

    // Responses protocol passes reasoning.effort
    configured.provider["provider-6"].models["DeepSeek-V4.1-Flash-1017"].api = "openai-responses";
    const highResp = await catalog.resolve(configured, "provider-6/DeepSeek-V4.1-Flash-1017/variant/high");
    const respReq = await bodyFor(highResp, "sys", [{ role: "user", text: "hi" }], []);
    assert.deepEqual(respReq.body.reasoning, { effort: "high" });

    // Anthropic Messages protocol passes thinking / output_config effort even if m.reasoning was omitted
    configured.provider["provider-6"].models["claude-opus-4-6-relay"] = {
      api: "anthropic-messages",
      limit: { context: 200000, output: 32000 },
      reasoningEfforts: ["none", "low", "high", "max"],
    };
    const claudeHigh = await catalog.resolve(configured, "provider-6/claude-opus-4-6-relay/variant/max");
    const claudeReq = await bodyFor(claudeHigh, "sys", [{ role: "user", text: "hi" }], []);
    assert.equal(claudeReq.body.thinking?.type, "adaptive");
    assert.equal(claudeReq.body.output_config?.effort, "max");

    const claudeOff = await catalog.resolve(configured, "provider-6/claude-opus-4-6-relay/variant/none");
    const claudeOffReq = await bodyFor(claudeOff, "sys", [{ role: "user", text: "hi" }], []);
    assert.deepEqual(claudeOffReq.body.thinking, { type: "disabled" });
  } finally {
    await store.close();
  }
});

test("precedence: interface variants win by default; manual override takes over only when reasoningEffortOverride is true", async () => {
  const store = await Store.open(":memory:");
  const catalog = new Catalog(store, new Subscriptions(store, ""));
  let liveVariants: Record<string, any> | undefined = undefined;
  catalog.models = async () => ({
    at: Date.now(),
    models: {
      "relay-model": {
        name: "Relay Model",
        reasoning: true,
        limit: { context: 200000, output: 32000 },
        ...(liveVariants ? { variants: liveVariants } : {}),
      },
    },
  });

  try {
    const cfg: Config = {
      model: "",
      provider: {
        p: {
          preset: "openai-compatible",
          api: "openai-completions",
          options: { baseURL: "https://fixture.test/v1" },
          contextRules: [{ keyword: "relay", context: 100000 }],
          models: {
            "relay-model": {
              name: "Relay Custom Name",
              // Explicit manual context limit (no contextSource: "catalog") must NOT be clobbered by mergeCatalogModels
              limit: { context: 64000, output: 16000 },
              reasoningEfforts: ["low", "medium", "xhigh"],
            },
          },
        },
      },
    };

    // Phase 1: Interface returns no variants -> manual fallback ["low", "medium", "xhigh"] is used
    let listed = await catalog.list(cfg);
    assert.deepEqual(listed.find((m) => m.id === "p/relay-model")?.variants, ["low", "medium", "xhigh"]);
    assert.equal(listed.find((m) => m.id === "p/relay-model")?.context, 64000, "manual context window stays authoritative");
    const resolvedFallback = await catalog.resolve(cfg, "p/relay-model/variant/xhigh");
    assert.equal(resolvedFallback.options.reasoningEffort, "xhigh");
    assert.equal(resolvedFallback.contextWindow, 64000);

    // Phase 2: Upstream interface starts returning ["low", "high"] -> interface wins automatically (override is false)
    liveVariants = {
      low: { reasoningEffort: "low" },
      high: { reasoningEffort: "high" },
    };
    listed = await catalog.list(cfg);
    assert.deepEqual(listed.find((m) => m.id === "p/relay-model")?.variants, ["low", "high"]);
    assert.equal((await catalog.resolve(cfg, "p/relay-model/variant/high")).options.reasoningEffort, "high");
    await assert.rejects(catalog.resolve(cfg, "p/relay-model/variant/xhigh"), /Variant not configured: xhigh/);

    // Phase 3: User opts into reasoningEffortOverride = true -> manual ["low", "medium", "xhigh"] overrides interface
    cfg.provider.p.models["relay-model"].reasoningEffortOverride = true;
    listed = await catalog.list(cfg);
    assert.deepEqual(listed.find((m) => m.id === "p/relay-model")?.variants, ["low", "medium", "xhigh"]);
    assert.equal((await catalog.resolve(cfg, "p/relay-model/variant/xhigh")).options.reasoningEffort, "xhigh");
    await assert.rejects(catalog.resolve(cfg, "p/relay-model/variant/high"), /Variant not configured: high/);
  } finally {
    await store.close();
  }
});

test("system saveConfig and personal saveUserConfig persist, normalize, and validate manual reasoningEfforts", async () => {
  const store = await Store.open(":memory:");
  const catalog = new Catalog(store, new Subscriptions(store, ""));
  catalog.models = async () => ({
    at: Date.now(),
    models: {
      "ds-1017": {
        name: "DS 1017",
        modalities: { input: ["text", "image"] },
        limit: { context: 128000, output: 16000 },
      },
    },
  });

  try {
    // 1. Validation normalizes Epic -> niu-m, deduplicates, cleans empty defaults, and rejects bad tokens
    const validCfg: Config = {
      model: "",
      scenes: {
        lightweight: ["p/ds-1017/variant/low"],
        coding: ["p/ds-1017/variant/niu-m"],
        computer: ["p/ds-1017/variant/high"],
      },
      provider: {
        p: {
          api: "openai-completions",
          baseURL: "https://fixture.test/v1",
          models: {
            "ds-1017": {
              supportsImages: true,
              limit: { context: 128000, output: 16000 },
              reasoningEfforts: ["low", "high", "Epic", "low"],
              reasoningEffortOverride: false,
            },
            clean: {
              limit: { context: 128000, output: 16000 },
              reasoningEfforts: [],
              reasoningEffortOverride: false,
            },
          },
        },
      },
    };
    validateConfig(validCfg);
    assert.deepEqual(validCfg.provider.p.models["ds-1017"].reasoningEfforts, ["low", "high", "niu-m"]);
    assert.equal("reasoningEffortOverride" in validCfg.provider.p.models["ds-1017"], false);
    assert.equal("reasoningEfforts" in validCfg.provider.p.models.clean, false);
    assert.equal(resolveModel(validCfg, "p/ds-1017/variant/niu-m").options.reasoningEffort, "max");

    for (const bad of ["not-an-array", [""], ["bad/slash"], ["has space"], ["__proto__"]] as any[]) {
      assert.throws(() =>
        validateConfig({
          model: "",
          provider: { p: { api: "openai-completions", baseURL: "https://fixture.test/v1", models: { m: { reasoningEfforts: bad } } } },
        }),
      );
    }

    // 2. Engine.prototype.saveConfig persists system provider reasoningEfforts and validates scene variant selection
    let savedSystem: any;
    const fakeEngine = {
      systemConfig: async () => ({ model: "", provider: {}, scenes: {} }),
      catalog,
      store: { put: async (_k: string, val: any) => { savedSystem = val; } },
      emit() {},
    };
    await Engine.prototype.saveConfig.call(fakeEngine as any, structuredClone(validCfg));
    assert.deepEqual(savedSystem.provider.p.models["ds-1017"].reasoningEfforts, ["low", "high", "niu-m"]);

    // 3. Personal user config (saveUserConfig + listUserCatalogModels) supports manual reasoningEfforts & variants
    await store.run(
      "INSERT INTO web_users(id,username,password,role,disabled,createdAt,lastLogin) VALUES(?,?,?,?,0,?,0)",
      "user-1",
      "user1",
      "hash",
      "operator",
      Date.now(),
    );
    const userView = await saveUserConfig(
      store,
      "user-1",
      {
        reuseAdmin: false,
        provider: {
          myp: {
            name: "My Relay",
            preset: "openai-compatible",
            api: "openai-completions",
            options: { baseURL: "https://personal.fixture.test/v1", apiKey: "sk-user-123" },
            models: {
              "ds-1017": {
                name: "DS 1017",
                supportsImages: true,
                limit: { context: 128000, output: 16000 },
                reasoningEfforts: ["low", "medium", "high"],
              },
            },
          },
        },
        scenes: {
          lightweight: { mode: "override", models: ["user:myp/ds-1017/variant/low"] },
          coding: { mode: "override", models: ["user:myp/ds-1017/variant/high"] },
          computer: { mode: "override", models: ["user:myp/ds-1017/variant/medium"] },
        },
      },
      { catalog, systemConfig: { model: "", provider: {} } },
    );
    assert.deepEqual(userView.provider.myp.models["ds-1017"].reasoningEfforts, ["low", "medium", "high"]);
    const userModels = await listUserCatalogModels(store, catalog, "user-1");
    assert.deepEqual(
      userModels.find((m: any) => m.id === "user:myp/ds-1017")?.variants,
      ["low", "medium", "high"],
    );
  } finally {
    await store.close();
  }
});

test("ProviderSettings UI helpers toggle presets, add/remove custom efforts, seed override, and serialize cleanly", async () => {
  const errors: string[] = [];
  const scope: any = {
    REASONING_EFFORT_PRESETS,
    effortLabel,
    listEffectiveVariantKeys,
    normalizeEffortToken,
    normalizeReasoningEfforts,
    orderReasoningEfforts,
    resolveEffectiveModelVariants,
    catalogContextModels, mergeCatalogModels,
    serializeContextRules,
    copy: structuredClone,
    run: async (fn: any) => fn(),
    emit: (type: string, msg: string) => { if (type === "error") errors.push(msg); },
    // The component scopes observations to its connection and ignores late form results.
    observedFormKey: "", editEpoch: 0, disposed: false,
    selected: {value:"provider-6"}, autoRoute: {value:false},
    id: { value: "provider-6" },
    name: { value: "Provider 6" },
    preset: { value: "openai-compatible" },
    apiType: { value: "openai-completions" },
    baseURL: { value: "https://provider.example/v1" },
    apiKey: { value: "sk-test" },
    source: { value: undefined },
    buddy: { value: false },
    site: { value: "global" },
    discoverEndpoint: { value: "/providers/discover" },
    draft: { value: {} },
    options: { value: "{}" },
    headers: { value: "{}" },
    contextRules: { value: [] },
    customEffortDraft: { value: {} },
    modelMap: {
      value: {
        "DeepSeek-V4.1-Flash-1017": {
          name: "DeepSeek V4.1 Flash 1017",
          limit: { context: 1048576, output: 384000 },
        },
        "claude-haiku-5-5": {
          name: "Claude Haiku 5.5",
          reasoning: true,
          variants: effortsToVariants(["low", "medium", "high"]),
        },
      },
    },
    props: {
      api: async () => ({
        models: {
          "DeepSeek-V4.1-Flash-1017": {
            name: "DeepSeek V4.1 Flash 1017",
            variants: { low: { reasoningEffort: "low" }, max: { reasoningEffort: "max" } },
          },
        },
      }),
    },
  };

  for (const fnName of [
    "directoryFormKey",
    "flatten",
    "provider",
    "discover",
    "hasManualEfforts",
    "catalogEfforts",
    "manualEffortList",
    "customEffortList",
    "isEffortChecked",
    "setModelEfforts",
    "togglePresetEffort",
    "setCustomEffortInput",
    "addCustomEffort",
    "removeManualEffort",
    "clearManualEfforts",
    "toggleEffortOverride",
    "effortsPreview",
  ]) {
    scope[fnName] = extractProviderFn(fnName, scope);
  }

  scope.observedFormKey = scope.directoryFormKey();
  // 1. Before configuration on DeepSeek-V4.1-Flash-1017: preview explains built-in Epic only
  assert.match(scope.effortsPreview("DeepSeek-V4.1-Flash-1017", scope.modelMap.value["DeepSeek-V4.1-Flash-1017"]), /Epic（内置默认/);

  // 2. Toggle presets out of order -> sorted canonically, auto-checks m.reasoning = true
  scope.togglePresetEffort("DeepSeek-V4.1-Flash-1017", "max", true);
  scope.togglePresetEffort("DeepSeek-V4.1-Flash-1017", "low", true);
  scope.togglePresetEffort("DeepSeek-V4.1-Flash-1017", "high", true);
  assert.equal(scope.modelMap.value["DeepSeek-V4.1-Flash-1017"].reasoning, true);
  assert.deepEqual(scope.modelMap.value["DeepSeek-V4.1-Flash-1017"].reasoningEfforts, ["low", "high", "max"]);

  // 3. Add custom effort + Epic alias + reject invalid token; remove custom effort
  scope.setCustomEffortInput("DeepSeek-V4.1-Flash-1017", "ultra");
  scope.addCustomEffort("DeepSeek-V4.1-Flash-1017");
  assert.deepEqual(scope.customEffortList(scope.modelMap.value["DeepSeek-V4.1-Flash-1017"]), ["ultra"]);
  assert.equal(scope.customEffortDraft.value["DeepSeek-V4.1-Flash-1017"], "");

  scope.setCustomEffortInput("DeepSeek-V4.1-Flash-1017", "bad/value");
  scope.addCustomEffort("DeepSeek-V4.1-Flash-1017");
  assert.equal(errors.length, 1);

  scope.removeManualEffort("DeepSeek-V4.1-Flash-1017", "ultra");
  assert.deepEqual(scope.modelMap.value["DeepSeek-V4.1-Flash-1017"].reasoningEfforts, ["low", "high", "max"]);
  assert.match(
    scope.effortsPreview("DeepSeek-V4.1-Flash-1017", scope.modelMap.value["DeepSeek-V4.1-Flash-1017"]),
    /low \/ high \/ max \/ Epic（接口未返回，使用手动配置）/,
  );

  // 4. Enabling override on claude-haiku-5-5 seeds from interface variants ["low", "medium", "high"]
  scope.toggleEffortOverride("claude-haiku-5-5", true);
  assert.equal(scope.modelMap.value["claude-haiku-5-5"].reasoningEffortOverride, true);
  assert.deepEqual(scope.modelMap.value["claude-haiku-5-5"].reasoningEfforts, ["low", "medium", "high"]);
  scope.togglePresetEffort("claude-haiku-5-5", "xhigh", true);
  assert.deepEqual(scope.modelMap.value["claude-haiku-5-5"].reasoningEfforts, ["low", "medium", "high", "xhigh"]);
  scope.clearManualEfforts("claude-haiku-5-5");
  assert.equal(scope.hasManualEfforts(scope.modelMap.value["claude-haiku-5-5"]), false);

  // 5. flatten recognizes nested leaf model with only reasoningEfforts, and provider() omits empty effort fields
  const flattened = scope.flatten({ vendor: { modelA: { reasoningEfforts: ["low"] } } });
  assert.deepEqual(flattened["vendor/modelA"], { reasoningEfforts: ["low"] });
  const serialized = scope.provider();
  assert.deepEqual(serialized.models["DeepSeek-V4.1-Flash-1017"].reasoningEfforts, ["low", "high", "max"]);
  assert.equal("reasoningEfforts" in serialized.models["claude-haiku-5-5"], false);
  assert.equal("reasoningEffortOverride" in serialized.models["claude-haiku-5-5"], false);

  // 6. Re-discover backfills newly returned interface variants onto existing model while keeping manual fallback saved
  await scope.discover();
  assert.deepEqual(Object.keys(scope.modelMap.value["DeepSeek-V4.1-Flash-1017"].variants), ["low", "max"]);
  assert.deepEqual(scope.modelMap.value["DeepSeek-V4.1-Flash-1017"].reasoningEfforts, ["low", "high", "max"]);
  assert.match(
    scope.effortsPreview("DeepSeek-V4.1-Flash-1017", scope.modelMap.value["DeepSeek-V4.1-Flash-1017"]),
    /low \/ max \/ Epic（接口返回，默认优先；手动备用：low \/ high \/ max）/,
  );
});

test("SceneSettings selector lists manually configured reasoning effort variants and preserves unconfigured behavior", async () => {
  const sceneSrc = readFileSync("web/src/SceneSettings.vue", "utf8");
  const variantNameMatch = sceneSrc.match(/const variantName = [^;\n]+;/);
  const entriesBodyMatch = sceneSrc.match(/const entries = computed\(\s*\(\) =>\s*([\s\S]*?),\r?\n\);/);
  assert(variantNameMatch && entriesBodyMatch, "SceneSettings entries definition not found");
  const buildEntries = runInNewContext(
    `(function(props, stripUserPrefix) { ${variantNameMatch[0]} return (${entriesBodyMatch[1]}); })`,
    {},
  );

  const store = await Store.open(":memory:");
  const catalog = new Catalog(store, new Subscriptions(store, ""));
  catalog.models = async () => ({
    at: Date.now(),
    models: {
      "DeepSeek-V4.1-Flash-1017": {
        name: "DeepSeek V4.1 Flash 1017",
        reasoning: true,
        modalities: { input: ["text", "image"] },
        limit: { context: 1048576, output: 384000 },
      },
      "plain-model": {
        name: "Plain Model",
        limit: { context: 128000, output: 16000 },
      },
    },
  });

  try {
    const cfg: Config = {
      model: "",
      provider: {
        "provider-6": {
          preset: "openai-compatible",
          api: "openai-completions",
          options: { baseURL: "https://fixture.test/v1" },
          models: {
            "DeepSeek-V4.1-Flash-1017": {
              name: "DeepSeek V4.1 Flash 1017",
              reasoning: true,
              supportsImages: true,
              limit: { context: 1048576, output: 384000 },
              reasoningEfforts: ["low", "medium", "high", "max"],
            },
            "plain-model": {
              name: "Plain Model",
              limit: { context: 128000, output: 16000 },
            },
          },
        },
      },
    };
    const models = await catalog.list(cfg);
    const selectorEntries = buildEntries({ models, personal: false }, (s: string) => s);
    const dsLabels = selectorEntries
      .filter((e: any) => e.id.startsWith("provider-6/DeepSeek-V4.1-Flash-1017"))
      .map((e: any) => ({ id: e.id, name: e.name }));
    assert.deepEqual(dsLabels, [
      {
        id: "provider-6/DeepSeek-V4.1-Flash-1017",
        name: "DeepSeek V4.1 Flash 1017 · provider-6/DeepSeek-V4.1-Flash-1017",
      },
      {
        id: "provider-6/DeepSeek-V4.1-Flash-1017/variant/low",
        name: "DeepSeek V4.1 Flash 1017 · low · provider-6/DeepSeek-V4.1-Flash-1017",
      },
      {
        id: "provider-6/DeepSeek-V4.1-Flash-1017/variant/medium",
        name: "DeepSeek V4.1 Flash 1017 · medium · provider-6/DeepSeek-V4.1-Flash-1017",
      },
      {
        id: "provider-6/DeepSeek-V4.1-Flash-1017/variant/high",
        name: "DeepSeek V4.1 Flash 1017 · high · provider-6/DeepSeek-V4.1-Flash-1017",
      },
      {
        id: "provider-6/DeepSeek-V4.1-Flash-1017/variant/max",
        name: "DeepSeek V4.1 Flash 1017 · max · provider-6/DeepSeek-V4.1-Flash-1017",
      },
      {
        id: "provider-6/DeepSeek-V4.1-Flash-1017/variant/niu-m",
        name: "DeepSeek V4.1 Flash 1017 · Epic · provider-6/DeepSeek-V4.1-Flash-1017",
      },
    ]);

    const plainLabels = selectorEntries
      .filter((e: any) => e.id.startsWith("provider-6/plain-model"))
      .map((e: any) => e.id);
    assert.deepEqual(plainLabels, ["provider-6/plain-model"]);
  } finally {
    await store.close();
  }
});

test("non-preset default models get models.dev reasoning efforts while preserving manual override priority", async () => {
  const store = await Store.open(":memory:");
  await store.put("models.dev", {
    at: Date.now(),
    data: {
      openai: {
        models: {
          "gpt-5.4": {
            reasoning: true,
            reasoning_options: [{ type: "effort", values: ["none", "low", "medium", "high", "xhigh"] }],
          },
        },
      },
    },
  });
  const catalog = new Catalog(store, new Subscriptions(store, ""));
  try {
    const cfg: Config = {
      model: "",
      provider: {
        custom: {
          api: "openai-responses",
          options: { baseURL: "https://custom.fixture.test/v1", apiKey: "sk-test" },
          models: {
            "gpt-5.4": {
              name: "GPT-5.4 Default",
              limit: { context: 200000, output: 32000 },
              reasoningEfforts: ["low", "high"],
            },
          },
        },
      },
    };

    // models.dev enriches default model variants; interface/catalog takes precedence over non-override manual fallback
    let listed = await catalog.list(cfg);
    assert.deepEqual(listed.find((m) => m.id === "custom/gpt-5.4")?.variants, [
      "none",
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
    const resolved = await catalog.resolve(cfg, "custom/gpt-5.4/variant/xhigh");
    assert.equal(resolved.options.reasoningEffort, "xhigh");

    // Manual override still wins when reasoningEffortOverride is true
    cfg.provider.custom.models["gpt-5.4"].reasoningEffortOverride = true;
    listed = await catalog.list(cfg);
    assert.deepEqual(listed.find((m) => m.id === "custom/gpt-5.4")?.variants, ["low", "high"]);
    await assert.rejects(catalog.resolve(cfg, "custom/gpt-5.4/variant/xhigh"), /Variant not configured: xhigh/);
  } finally {
    await store.close();
  }
});

test("catalog.list, discoverModels, and SceneSettings deduplicate same-provider snapshots, case variants, and duplicate efforts while preserving custom fields", async () => {
  const sceneSrc = readFileSync("web/src/SceneSettings.vue", "utf8");
  const variantNameMatch = sceneSrc.match(/const variantName = [^;\n]+;/);
  const entriesBodyMatch = sceneSrc.match(/const entries = computed\(\s*\(\) =>\s*([\s\S]*?),\r?\n\);/);
  assert(variantNameMatch && entriesBodyMatch, "SceneSettings entries definition not found");
  const buildEntries = runInNewContext(
    `(function(props, stripUserPrefix) { ${variantNameMatch[0]} return (${entriesBodyMatch[1]}); })`,
    {},
  );

  const store = await Store.open(":memory:");
  await store.put("models.dev", {
    at: Date.now(),
    data: {
      deepseek: {
        models: {
          "deepseek-flash": {
            name: "DeepSeek V4.1 Flash 1214",
            canonical_model_id: "deepseek/deepseek-v4.1-flash-1214",
            reasoning: true,
            modalities: { input: ["text", "image"] },
            limit: { context: 1048000, output: 128000 },
            reasoning_options: [{ type: "effort", values: ["max", "low", "high"] }],
          },
        },
      },
    },
  });
  const catalog = new Catalog(store, new Subscriptions(store, ""));
  catalog.models = async (p: any) => ({
    at: Date.now(),
    models: {
      "deepseek-v4.1-flash": {
        name: "DeepSeek V4.1 Flash 1214",
        reasoning: true,
        modalities: { input: ["text", "image"] },
        limit: { context: 1048000, output: 128000 },
        variants: {
          max: { reasoningEffort: "max" },
          low: { reasoningEffort: "low" },
          high: { reasoningEffort: "high" },
          Epic: { reasoningEffort: "max" },
        },
      },
      "deepseek-v4.1-flash-1214": {
        name: "DeepSeek V4.1 Flash 1214",
        reasoning: true,
        modalities: { input: ["text", "image"] },
        limit: { context: 1048000, output: 32000 },
        variants: {
          low: { reasoningEffort: "low" },
          high: { reasoningEffort: "high" },
          max: { reasoningEffort: "max" },
        },
      },
      "deepseek-v4.1-flash-eco": { limit: { context: 1048000, output: 128000 } },
      "deepseek-v4.1-flash-eco-1214": { limit: { context: 1048000, output: 32000 } },
      "deepseek-v4.1-flash-fast": {
        name: "DeepSeek V4.1 Flash 1214 Fast",
        reasoning: true,
        variants: { low: { reasoningEffort: "low" }, high: { reasoningEffort: "high" } },
      },
      ...(p.name === "梦嘉"
        ? {
            "openai/gpt-5.4": {
              name: "GPT-5.4",
              reasoning: true,
              modalities: { input: ["text", "image"] },
              limit: { context: 272000, output: 128000 },
              variants: { high: { reasoningEffort: "high" }, low: { reasoningEffort: "low" } },
            },
          }
        : {}),
    },
  });

  try {
    const cfg: Config = {
      model: "",
      provider: {
        mj: {
          name: "梦嘉",
          preset: "opendesign",
          api: "openai-completions",
          options: { baseURL: "https://mj.fixture.test/v1", apiKey: "k1" },
          models: {
            // Case-variant + nested user override with custom name and cost
            OpenAI: {
              "GPT-5.4": {
                name: "我的 GPT-5.4", nameSource: "manual",
                cost: { input: 2, output: 8 },
              },
            },
            // Previously persisted duplicate snapshot from an old discovery
            "deepseek-v4.1-flash-1214": {
              name: "DeepSeek V4.1 Flash 1214",
              contextSource: "catalog",
            },
          },
        },
        od: {
          name: "OpenDesign",
          preset: "opendesign",
          api: "openai-completions",
          options: { baseURL: "https://od.fixture.test/v1", apiKey: "k2" },
          models: {},
        },
      },
    };

    const listed = await catalog.list(cfg);
    const mjFlash = listed.filter((m) => m.provider === "mj" && m.name === "DeepSeek V4.1 Flash 1214");
    assert.equal(mjFlash.length, 1, "same-provider rolling + dated snapshot collapses to 1 model");
    assert.equal(mjFlash[0].id, "mj/deepseek-v4.1-flash");
    assert.deepEqual(mjFlash[0].variants, ["low", "high", "max", "niu-m"], "efforts sorted canonically without duplicate Epic/niu-m");

    const mjEco = listed.filter((m) => m.provider === "mj" && m.id.includes("eco"));
    assert.equal(mjEco.length, 1, "eco and eco-1214 align and collapse to 1 model");
    assert.equal(mjEco[0].name, "DeepSeek V4.1 Flash Eco");
    assert.equal(mjEco[0].supportsImages, true);
    assert.deepEqual(mjEco[0].variants, ["low", "high", "max", "niu-m"]);

    // Distinct SKU on same provider and same model on another provider are both kept
    assert.ok(listed.some((m) => m.id === "mj/deepseek-v4.1-flash-fast"));
    assert.equal(listed.filter((m) => m.provider === "od" && m.name === "DeepSeek V4.1 Flash 1214").length, 1);

    // Case-variant nested user override preserves custom name while keeping catalog vision & variants
    const mjGpt = listed.filter((m) => m.provider === "mj" && m.id.toLowerCase().includes("gpt-5.4"));
    assert.equal(mjGpt.length, 1);
    assert.equal(mjGpt[0].id, "mj/OpenAI/GPT-5.4");
    assert.equal(mjGpt[0].name, "我的 GPT-5.4");
    assert.equal(mjGpt[0].supportsImages, true);
    assert.deepEqual(mjGpt[0].variants, ["low", "high"]);

    // SceneSettings selector entries have zero duplicate IDs or duplicate Epic rows even if fed duplicate models/variants
    const uiEntries = buildEntries(
      {
        models: [
          ...listed,
          listed[0],
          { id: "mj/dup-epic", name: "Dup Epic", variants: ["low", "Epic", "niu-m", "low"], supportsImages: true },
        ],
        personal: false,
      },
      (s: string) => s,
    );
    const ids = uiEntries.map((e: any) => e.id);
    assert.equal(ids.length, new Set(ids).size, "every (provider, modelId, variant) entry id is unique");
    const dupEpicRows = uiEntries.filter((e: any) => e.id.startsWith("mj/dup-epic/variant/"));
    assert.equal(dupEpicRows.length, 2, "low and Epic each appear once");

    // Historical scene selection referencing the dated snapshot ID still resolves at runtime
    const resolvedDated = await catalog.resolve(cfg, "mj/deepseek-v4.1-flash-1214/variant/high");
    assert.equal(resolvedDated.id, "deepseek-v4.1-flash-1214");
    assert.equal(resolvedDated.options.reasoningEffort, "high");
  } finally {
    await store.close();
  }
});
