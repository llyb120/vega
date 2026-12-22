import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import {
  isAnthropicModel,
  isPersonalAllowedProtocol,
  resolveEffectiveProtocol,
} from "../shared/user-config";
import { resolveModel, validateConfig, type Config } from "../server/core/config";
import { bodyFor } from "../server/core/provider";
import { convertCatalog } from "../server/core/model-capabilities";
import { Store } from "../server/core/store";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { saveUserConfig } from "../server/core/user-config";
import { serializeContextRules } from "../shared/context-rules";

test("isAnthropicModel and resolveEffectiveProtocol route Anthropic/Claude models to anthropic-messages and others to openai-completions", () => {
  const anthropicCases: Array<[string, string?]> = [
    ["claude-haiku-5-5", "Claude Haiku 5.5"],
    ["claude-sonnet-5-5", "Claude Sonnet 5.5"],
    ["claude-opus-4-6[1m]"],
    ["anthropic/claude-sonnet-4-5"],
    ["us.anthropic.claude-opus-4-6-v1"],
    ["bedrock/anthropic.claude-3-7-sonnet-20250219-v1:0"],
    ["vertex_ai/claude-sonnet-4@20250514"],
    ["claude"],
    ["custom-alias", "Anthropic Claude 4.5"],
  ];
  for (const [id, name] of anthropicCases) {
    assert.equal(isAnthropicModel(id, name), true, `expected Anthropic model: ${id}`);
    assert.equal(resolveEffectiveProtocol("auto", id, name), "anthropic-messages", `expected anthropic-messages for ${id}`);
  }

  const openaiCases: Array<[string, string?]> = [
    ["deepseek-ai/DeepSeek-V4.1-Flash", "DeepSeek V4.1 Flash"],
    ["hy4-flash", "Hy4 flash"],
    ["vertex_ai/gemini-4-hydrogen", "vertex_ai/gemini-4-hydrogen"],
    ["gpt-6.1-terra", "GPT-6.1 Terra"],
    ["gpt-6.2-sol", "GPT-6.2 Sol"],
    ["o3"],
    ["qwen/qwen3-coder"],
    ["minimax/minimax-m2.5"],
    ["notclaude-internal-v1"],
  ];
  for (const [id, name] of openaiCases) {
    assert.equal(isAnthropicModel(id, name), false, `expected non-Anthropic model: ${id}`);
    assert.equal(resolveEffectiveProtocol("auto", id, name), "openai-completions", `expected openai-completions for ${id}`);
  }

  // Fixed protocols are never overridden by model name
  assert.equal(resolveEffectiveProtocol("openai-completions", "claude-sonnet-5-5"), "openai-completions");
  assert.equal(resolveEffectiveProtocol("openai-responses", "claude-sonnet-5-5"), "openai-responses");
  assert.equal(resolveEffectiveProtocol("anthropic-messages", "gpt-6.1-terra"), "anthropic-messages");
  assert.equal(isPersonalAllowedProtocol("auto"), true);
});

test("resolveModel and bodyFor route adaptive provider models to /v1/messages vs /chat/completions", async () => {
  const config: Config = {
    model: "litellm/claude-sonnet-5-5",
    scenes: {
      coding: ["litellm/claude-sonnet-5-5", "litellm/gpt-6.1-terra"],
      lightweight: ["litellm/deepseek-ai/DeepSeek-V4.1-Flash"],
    },
    provider: {
      litellm: {
        name: "litellm-ai-native",
        preset: "openai-compatible",
        api: "auto",
        options: {
          baseURL: "https://litellm.ai.levelinfinite.com/v1",
          apiKey: "sk-test",
        },
        models: {
          "claude-sonnet-5-5": { name: "Claude Sonnet 5.5", reasoning: true, limit: { context: 200000, output: 32000 } },
          "claude-haiku-5-5": { name: "Claude Haiku 5.5", reasoning: true, limit: { context: 200000, output: 32000 } },
          "deepseek-ai/DeepSeek-V4.1-Flash": { name: "DeepSeek V4.1 Flash", reasoning: true, limit: { context: 128000, output: 16000 } },
          "vertex_ai/gemini-4-hydrogen": { name: "vertex_ai/gemini-4-hydrogen", limit: { context: 200000, output: 32000 } },
          "gpt-6.1-terra": { name: "GPT-6.1 Terra", limit: { context: 200000, output: 32000 } },
          "gpt-6.2-responses": { name: "GPT-6.2 Explicit Responses", api: "openai-responses", limit: { context: 200000, output: 32000 } },
        },
      },
      litellmNoV1: {
        api: "auto",
        options: { baseURL: "https://litellm.example.test", apiKey: "sk-test" },
        models: {
          "claude-sonnet-5-5": { name: "Claude Sonnet 5.5", limit: { context: 200000, output: 32000 } },
        },
      },
    },
  };

  validateConfig(config);

  const claude = resolveModel(config, "litellm/claude-sonnet-5-5");
  assert.equal(claude.api, "anthropic-messages");
  const claudeWire = await bodyFor(claude, "sys", [{ role: "user", text: "hi" }], []);
  assert.equal(claudeWire.path, "/messages", "baseURL ending with /v1 appends /messages (no /v1/v1 duplication)");
  assert.equal(claude.baseURL + claudeWire.path, "https://litellm.ai.levelinfinite.com/v1/messages");

  const claudeNoV1 = resolveModel(config, "litellmNoV1/claude-sonnet-5-5");
  assert.equal(claudeNoV1.api, "anthropic-messages");
  assert.equal((await bodyFor(claudeNoV1, "sys", [{ role: "user", text: "hi" }], [])).path, "/v1/messages");

  const deepseek = resolveModel(config, "litellm/deepseek-ai/DeepSeek-V4.1-Flash");
  assert.equal(deepseek.api, "openai-completions");
  const deepseekWire = await bodyFor(deepseek, "sys", [{ role: "user", text: "hi" }], []);
  assert.equal(deepseekWire.path, "/chat/completions");
  assert.equal(deepseek.baseURL + deepseekWire.path, "https://litellm.ai.levelinfinite.com/v1/chat/completions");

  const gemini = resolveModel(config, "litellm/vertex_ai/gemini-4-hydrogen");
  assert.equal(gemini.api, "openai-completions");

  const gpt = resolveModel(config, "litellm/gpt-6.1-terra");
  assert.equal(gpt.api, "openai-completions");

  const explicitResponses = resolveModel(config, "litellm/gpt-6.2-responses");
  assert.equal(explicitResponses.api, "openai-responses");
});

test("convertCatalog and Catalog.list resolve concrete per-model protocols under providerApi=auto without baking stale api", async () => {
  const discovered = convertCatalog(
    {
      data: [
        { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", reasoning: true, reasoning_options: [{ type: "effort", values: ["low", "medium", "high"] }] },
        { id: "gpt-6.1-terra", name: "GPT-6.1 Terra" },
        { id: "deepseek-ai/DeepSeek-V4.1-Flash", name: "DeepSeek V4.1 Flash" },
      ],
    },
    undefined,
    undefined,
    "openai-compatible",
    "auto",
  );

  // Adaptive discovery keeps m.api unset so models dynamically follow provider api, while configuring Anthropic reasoning for Claude
  assert.equal(discovered["claude-sonnet-5-5"].api, undefined);
  assert.equal(discovered["claude-sonnet-5-5"].options?.thinkingFormat, "anthropic");
  assert.equal(discovered["gpt-6.1-terra"].api, undefined);
  assert.equal(discovered["deepseek-ai/DeepSeek-V4.1-Flash"].api, undefined);

  const store = await Store.open(":memory:");
  try {
    const catalog = new Catalog(store, new Subscriptions(store, ""));
    const listed = await catalog.list({
      model: "",
      provider: {
        litellm: {
          api: "auto",
          options: { baseURL: "https://litellm.example.test/v1", apiKey: "sk-1" },
          models: {
            "claude-haiku-5-5": { name: "Claude Haiku 5.5" },
            "gpt-6.1-terra": { name: "GPT-6.1 Terra" },
          },
        },
      },
    });
    const haiku = listed.find((r) => r.id === "litellm/claude-haiku-5-5");
    const gpt = listed.find((r) => r.id === "litellm/gpt-6.1-terra");
    assert.equal(haiku?.api, "anthropic-messages");
    assert.equal(gpt?.api, "openai-completions");

    // Personal user config also accepts api: "auto"
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "u1", "user1", "x", "operator", 0, Date.now(), 0);
    const saved = await saveUserConfig(store, "u1", {
      provider: {
        myproxy: {
          name: "My Proxy",
          preset: "openai-compatible",
          api: "auto",
          options: { baseURL: "https://proxy.example.test/v1", apiKey: "sk-user" },
          models: {
            "claude-sonnet-5-5": { name: "Claude Sonnet 5.5" },
            "gpt-6.2-sol": { name: "GPT-6.2 Sol" },
          },
        },
      },
    });
    assert.equal(saved.provider.myproxy.api, "auto");
  } finally {
    await store.close();
  }
});

test("ProviderSettings provider() clears stale inherited model.api when switching an existing provider to auto", () => {
  const src = readFileSync("web/src/ProviderSettings.vue", "utf8");
  const fnSrc = src.match(/function provider\(\)[^]*?\n}/)?.[0];
  assert(fnSrc, "provider() not found in ProviderSettings.vue");
  const scope: any = {
    draft: { value: { api: "openai-completions", options: { baseURL: "https://litellm.example.test/v1", apiKey: "__stored_secret__" } } },
    id: { value: "provider-6" },
    name: { value: "litellm-ai-native" },
    preset: { value: "openai-compatible" },
    apiType: { value: "auto" },
    baseURL: { value: "https://litellm.example.test/v1" },
    apiKey: { value: "__stored_secret__" },
    source: { value: undefined },
    buddy: { value: false },
    site: { value: "global" },
    options: { value: "{}" },
    headers: { value: "{}" },
    contextRules: { value: [] },
    serializeContextRules,
    copy: structuredClone,
    modelMap: {
      value: {
        "claude-sonnet-5-5": { name: "Claude Sonnet 5.5", api: "openai-completions" },
        "deepseek-ai/DeepSeek-V4.1-Flash": { name: "DeepSeek V4.1 Flash", api: "openai-completions" },
        "gpt-6.2-responses": { name: "GPT-6.2 Responses", api: "openai-responses" },
      },
    },
  };
  const buildProvider = runInNewContext(`(${fnSrc})`, scope);
  const out = buildProvider();
  assert.equal(out.api, "auto");
  assert.equal(out.models["claude-sonnet-5-5"].api, undefined, "stale inherited openai-completions should be cleared so auto routes Claude to anthropic-messages");
  assert.equal(out.models["deepseek-ai/DeepSeek-V4.1-Flash"].api, undefined);
  assert.equal(out.models["gpt-6.2-responses"].api, "openai-responses", "explicit non-matching per-model override should be preserved");
});

test("manual provider protocol supports independent per-model protocols in config, discovery, personal config, and ProviderSettings", async () => {
  assert.equal(isPersonalAllowedProtocol("manual"), true);
  assert.equal(resolveEffectiveProtocol("manual", "claude-sonnet-5-5", "Claude Sonnet 5.5"), "openai-completions");
  assert.equal(resolveEffectiveProtocol("manual", "gpt-6.2-sol"), "openai-completions");

  const config: Config = {
    model: "litellm/gpt-6.2-sol",
    scenes: {
      planner: ["litellm/gpt-6.2-sol"],
      coding: ["litellm/claude-sonnet-5-5", "litellm/deepseek-ai/DeepSeek-V4.1-Flash"],
    },
    provider: {
      litellm: {
        name: "litellm-ai-native",
        preset: "openai-compatible",
        api: "manual",
        options: {
          baseURL: "https://litellm.ai.levelinfinite.com/v1",
          apiKey: "sk-test",
        },
        models: {
          "gpt-6.2-sol": { name: "GPT-6.2 Sol", api: "openai-responses", reasoning: true, limit: { context: 200000, output: 32000 } },
          "claude-sonnet-5-5": { name: "Claude Sonnet 5.5", api: "anthropic-messages", reasoning: true, limit: { context: 200000, output: 32000 } },
          "deepseek-ai/DeepSeek-V4.1-Flash": { name: "DeepSeek V4.1 Flash", api: "openai-completions", limit: { context: 128000, output: 16000 } },
          "fallback-unset": { name: "Unset Model", limit: { context: 128000, output: 16000 } },
        },
      },
    },
  };
  validateConfig(config);

  const gpt = resolveModel(config, "litellm/gpt-6.2-sol");
  assert.equal(gpt.api, "openai-responses");
  assert.equal((await bodyFor(gpt, "sys", [{ role: "user", text: "hi" }], [])).path, "/responses");

  const claude = resolveModel(config, "litellm/claude-sonnet-5-5");
  assert.equal(claude.api, "anthropic-messages");
  assert.equal((await bodyFor(claude, "sys", [{ role: "user", text: "hi" }], [])).path, "/messages");

  const deepseek = resolveModel(config, "litellm/deepseek-ai/DeepSeek-V4.1-Flash");
  assert.equal(deepseek.api, "openai-completions");
  assert.equal((await bodyFor(deepseek, "sys", [{ role: "user", text: "hi" }], [])).path, "/chat/completions");

  const fallback = resolveModel(config, "litellm/fallback-unset");
  assert.equal(fallback.api, "openai-completions");

  // convertCatalog under providerApi="manual" assigns concrete per-model protocols (never "manual")
  const discovered = convertCatalog(
    {
      data: [
        { id: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
        { id: "gpt-6.2-sol", name: "GPT-6.2 Sol" },
      ],
    },
    undefined,
    undefined,
    "openai-compatible",
    "manual",
  );
  assert.equal(discovered["claude-haiku-5-5"].api, "anthropic-messages");
  assert.equal(discovered["gpt-6.2-sol"].api, "openai-completions");

  // Catalog.list and personal saveUserConfig support manual mode + per-model overrides
  const store = await Store.open(":memory:");
  try {
    const catalog = new Catalog(store, new Subscriptions(store, ""));
    const listed = await catalog.list({
      model: "",
      provider: {
        litellm: {
          api: "manual",
          options: { baseURL: "https://litellm.example.test/v1", apiKey: "sk-1" },
          models: config.provider.litellm.models,
        },
      },
    });
    assert.equal(listed.find((r) => r.id === "litellm/gpt-6.2-sol")?.api, "openai-responses");
    assert.equal(listed.find((r) => r.id === "litellm/claude-sonnet-5-5")?.api, "anthropic-messages");
    assert.equal(listed.find((r) => r.id === "litellm/fallback-unset")?.api, "openai-completions");

    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "u2", "user2", "x", "operator", 0, Date.now(), 0);
    const saved = await saveUserConfig(store, "u2", {
      provider: {
        myproxy: {
          name: "My Manual Proxy",
          preset: "openai-compatible",
          api: "manual",
          options: { baseURL: "https://proxy.example.test/v1", apiKey: "sk-user" },
          models: {
            "gpt-6.2-sol": { name: "GPT-6.2 Sol", api: "openai-responses" },
            "claude-haiku-5-5": { name: "Claude Haiku 5.5", api: "anthropic-messages" },
          },
        },
      },
    });
    assert.equal(saved.provider.myproxy.api, "manual");
    assert.equal(saved.provider.myproxy.models["gpt-6.2-sol"].api, "openai-responses");
  } finally {
    await store.close();
  }

  // ProviderSettings UI helpers: auto -> manual snapshots effective protocols, per-model edit updates badge & payload, manual -> auto keeps explicit non-default override
  const src = readFileSync("web/src/ProviderSettings.vue", "utf8");
  assert.match(src, /\["manual",\s*"手动"\]/);
  assert.match(src, /<label v-if="!source">接口格式<select/);
  const extractFn = (name: string) => {
    const m = src.match(new RegExp(`function ${name}\\([^)]*\\)[^]*?\\n}`));
    assert(m?.[0], `${name}() not found in ProviderSettings.vue`);
    return m[0];
  };
  const scope: any = {
    draft: { value: { api: "auto", options: { baseURL: "https://litellm.example.test/v1", apiKey: "__stored_secret__" } } },
    id: { value: "provider-6" },
    name: { value: "litellm-ai-native" },
    preset: { value: "openai-compatible" },
    apiType: { value: "auto" },
    lastApiType: { value: "auto" },
    baseURL: { value: "https://litellm.example.test/v1" },
    apiKey: { value: "__stored_secret__" },
    source: { value: undefined },
    buddy: { value: false },
    site: { value: "global" },
    options: { value: "{}" },
    headers: { value: "{}" },
    contextRules: { value: [] },
    serializeContextRules,
    resolveEffectiveProtocol,
    copy: structuredClone,
    modelMap: {
      value: {
        "claude-haiku-5-5": { name: "Claude Haiku 5.5" },
        "deepseek-ai/DeepSeek-V4.1-Flash": { name: "DeepSeek V4.1 Flash" },
        "gpt-6.2-sol": { name: "GPT-6.2 Sol" },
      },
    },
  };
  const helpers = runInNewContext(
    `(() => {
      ${extractFn("onProtocolChange")}
      ${extractFn("modelApiValue")}
      ${extractFn("setModelApi")}
      ${extractFn("modelProtocolBadge")}
      ${extractFn("provider")}
      return { onProtocolChange, modelApiValue, setModelApi, modelProtocolBadge, provider };
    })()`,
    scope,
  );

  // Switch provider from auto -> manual: each model snapshots its previously effective concrete protocol
  scope.apiType.value = "manual";
  helpers.onProtocolChange();
  assert.equal(scope.modelMap.value["claude-haiku-5-5"].api, "anthropic-messages");
  assert.equal(scope.modelMap.value["deepseek-ai/DeepSeek-V4.1-Flash"].api, "openai-completions");
  assert.equal(scope.modelMap.value["gpt-6.2-sol"].api, "openai-completions");

  // Manually adjust gpt-6.2-sol to openai-responses
  helpers.setModelApi("gpt-6.2-sol", "openai-responses");
  assert.equal(helpers.modelApiValue("gpt-6.2-sol", scope.modelMap.value["gpt-6.2-sol"]), "openai-responses");
  assert.equal(helpers.modelProtocolBadge("gpt-6.2-sol", scope.modelMap.value["gpt-6.2-sol"]), "Responses");
  assert.equal(helpers.modelProtocolBadge("claude-haiku-5-5", scope.modelMap.value["claude-haiku-5-5"]), "v1/messages");
  assert.equal(helpers.modelProtocolBadge("deepseek-ai/DeepSeek-V4.1-Flash", scope.modelMap.value["deepseek-ai/DeepSeek-V4.1-Flash"]), "OpenAI");

  const manualOut = helpers.provider();
  assert.equal(manualOut.api, "manual");
  assert.equal(manualOut.models["gpt-6.2-sol"].api, "openai-responses");
  assert.equal(manualOut.models["claude-haiku-5-5"].api, "anthropic-messages");
  assert.equal(manualOut.models["deepseek-ai/DeepSeek-V4.1-Flash"].api, "openai-completions");

  // Switch back manual -> auto: defaults clear to follow auto while explicit openai-responses override is preserved
  scope.apiType.value = "auto";
  helpers.onProtocolChange();
  assert.equal(scope.modelMap.value["claude-haiku-5-5"].api, undefined);
  assert.equal(scope.modelMap.value["deepseek-ai/DeepSeek-V4.1-Flash"].api, undefined);
  assert.equal(scope.modelMap.value["gpt-6.2-sol"].api, "openai-responses");

  // In auto mode, selecting "" resets per-model override back to inherit provider
  helpers.setModelApi("gpt-6.2-sol", "");
  assert.equal(scope.modelMap.value["gpt-6.2-sol"].api, undefined);
  assert.equal(helpers.modelApiValue("gpt-6.2-sol", scope.modelMap.value["gpt-6.2-sol"]), "");
});
