import { test } from "node:test";
import assert from "node:assert/strict";
import {
  catalogModel,
  convertCatalog,
  enrichSavedModelsCapabilities,
} from "../server/core/model-capabilities";
import { wireOptions } from "../server/core/config";
test("multi-endpoint catalogs prefer native Claude and Responses families without inventing an endpoint", () => {
  const all = ["/chat/completions", "/messages", "/responses"];
  for (const [id, endpoints, api] of [
    ["gateway/CLAUDE-sonnet", all, "anthropic-messages"], ["openai/gpt-5.4", all, "openai-responses"],
    ["gpt-6-astra", all, "openai-responses"], ["gpt-6.1-sol", all, "openai-responses"], ["o3", all, "openai-responses"], ["openai/o4-mini", all, "openai-responses"],
    ["gpt-6-astra", ["/chat/completions"], undefined], ["other", all, undefined], ["claude", ["/responses"], "openai-responses"],
  ] as const) {
    const model = convertCatalog({ data: [{ id, supported_endpoints: endpoints }] })[id];
    assert.equal(model.api, api, id);
  }
});

test("original CommandCode endpoint fixture: mixed protocols, agent-only filtering", () => {
  const models = convertCatalog({
    data: [
      {
        id: "claude-opus-5-5",
        name: "Claude Opus 5.5",
        context_length: 1000000,
        supported_endpoints: ["/messages"],
      },
      {
        id: "deepseek/deepseek-v4-pro",
        context_length: 1000000,
        supported_endpoints: ["/chat/completions", "/responses"],
      },
      { id: "jev-1", supported_endpoints: ["/systemone"] },
      { id: "odd", supported_endpoints: ["/systemone"] },
    ],
  });
  assert.deepEqual(models["claude-opus-5-5"], {
    api: "anthropic-messages",
    name: "Claude Opus 5.5",
    channelLimits: { context: 1000000 }, providerContextCap: 1000000,
  });
  assert.deepEqual(models["deepseek/deepseek-v4-pro"], {
    channelLimits: { context: 1000000 }, providerContextCap: 1000000,
  });
  assert(!models["jev-1"] && !models.odd);
});
test("original models.dev fallback fixture: no /models, deprecated/non-agent filtering", () => {
  const meta = {
    npm: "@ai-sdk/anthropic",
    models: {
      m3: { name: "M3", interleaved: { field: "reasoning_content" } },
      old: { status: "deprecated" },
      research: { tool_call: false },
    },
  };
  assert.deepEqual(convertCatalog(null, meta), {
    m3: {
      api: "anthropic-messages",
      name: "M3",
      options: { requiresReasoningContentOnAssistantMessages: true },
    },
  });
});
test("own provider output limits take priority over cross-provider capabilities", () => {
  const id = "deepseek/deepseek-v4.1-flash",
    catalog = {
      deepseek: {
        models: {
          "deepseek-v4.1-flash": {
            limit: { context: 1048576, output: 1048576 },
          },
        },
      },
      commandcode: {
        models: {
          [id]: {
            canonical_model_id: id,
            limit: { context: 1000000, output: 384000 },
            reasoning: true,
            reasoning_options: [{ type: "effort", values: ["high"] }],
          },
        },
      },
    };
  const result = convertCatalog(
    {
      data: [
        {
          id,
          context_length: 1000000,
          supported_endpoints: ["/chat/completions"],
        },
      ],
    },
    undefined,
    catalog,
    "commandcode",
  );
  assert.deepEqual(result[id].limit, { context: 1000000, output: 384000 });
  assert.equal(result[id].api, undefined);
  assert(result[id].variants.high);
});
test("vendor thinking parameters are translated rather than leaking capability metadata", () => {
  const base: any = {
    selection: "p/m",
    provider: "p",
    id: "m",
    api: "openai-completions",
    baseURL: "https://example.com",
    apiKey: "x",
    headers: {},
    contextWindow: 128000,
    maxOutputTokens: 8192,
    supportsImages: false,
  };
  const qwen = wireOptions({
    ...base,
    options: {
      thinkingFormat: "qwen",
      reasoningEffort: "none",
      supportsThinkingToggle: true,
    },
  });
  assert.equal(qwen.enable_thinking, false);
  assert.equal(qwen.thinkingFormat, undefined);
  assert.equal(qwen.reasoning_effort, undefined);
  const qwenEffort = wireOptions({
    ...base,
    options: {
      thinkingFormat: "qwen",
      reasoningEffort: "xhigh",
      supportsThinkingToggle: true,
      supportsReasoningEffort: true,
    },
  });
  assert.equal(qwenEffort.enable_thinking, true);
  assert.equal(qwenEffort.reasoning_effort, "xhigh");
  const zai = wireOptions({
    ...base,
    options: {
      thinkingFormat: "zai",
      reasoningEffort: "none",
      supportsThinkingToggle: false,
    },
  });
  assert.equal(zai.thinking.type, "enabled");
  const router = wireOptions({
    ...base,
    options: { thinkingFormat: "openrouter", reasoningEffort: "high" },
  });
  assert.equal(router.reasoning.effort, "high");
});

test("lean openai-compatible catalog: builtin table fills models.dev-aligned efforts when models.dev misses", () => {
  const models = convertCatalog({
    data: [
      { id: "gpt-5.3-codex-spark", object: "model", created: 1, owned_by: "openai" },
      { id: "gpt-5.5", object: "model", created: 1, owned_by: "openai" },
      { id: "gpt-5.6-sol", object: "model", created: 1, owned_by: "openai" },
      { id: "gpt-6-astra", object: "model", created: 1, owned_by: "openai" },
      { id: "gpt-6.1-sol", object: "model", created: 1, owned_by: "openai" },
      { id: "gpt-6.1-terra", object: "model", created: 1, owned_by: "openai" },
      { id: "gpt-6.2-sol", object: "model", created: 1, owned_by: "openai" },
      { id: "grok-4.7", object: "model", created: 1, owned_by: "xai" },
      { id: "gpt-live-1", object: "model", created: 1, owned_by: "openai" },
      { id: "gpt-image-2", object: "model", created: 1, owned_by: "openai" },
      { id: "GPT-5.5", object: "model", created: 1, owned_by: "openai" },
    ],
  });
  const expectedEfforts: Record<string, string[]> = {
    "gpt-5.3-codex-spark": ["low", "medium", "high", "xhigh"],
    "gpt-5.5": ["none", "low", "medium", "high", "xhigh"],
    "gpt-5.6-sol": ["none", "low", "medium", "high", "xhigh", "max"],
    "gpt-6-astra": ["low", "medium", "high", "xhigh", "max"],
    "gpt-6.1-sol": ["low", "medium", "high", "xhigh", "max"],
    "gpt-6.1-terra": ["none", "low", "medium", "high", "xhigh", "max"],
    "gpt-6.2-sol": ["low", "medium", "high", "xhigh", "max"],
    "grok-4.7": ["low", "medium", "high", "xhigh"],
  };
  for (const [id, efforts] of Object.entries(expectedEfforts)) {
    assert.equal(models[id].limit, undefined, id + ": builtins are not a directory");
    assert.equal(models[id].reasoning, true, id + " reasoning");
    assert.equal(models[id].options.supportsReasoningEffort, true, id + " effort flag");
    assert.deepEqual(
      Object.keys(models[id].variants),
      efforts,
      id + " variants",
    );
  }
  assert.equal(models["gpt-live-1"].reasoning, false);
  assert.equal(models["gpt-live-1"].variants, undefined);
  assert.equal(models["gpt-image-2"].reasoning, false);
  assert.equal(models["gpt-image-2"].variants, undefined);
  assert.deepEqual(models["gpt-image-2"].modalities?.input, ["text", "image"]);
  assert.equal(models["gpt-image-2"].limit, undefined);
  // Case-insensitive exact id match still enriches.
  assert.equal(models["GPT-5.5"].reasoning, true);
  assert.ok(models["GPT-5.5"].variants.xhigh);
});

test("catalogModel prefers first-party SKUs even without canonical_model_id and honors vendor prefixes", () => {
  const catalog = {
    "sap-ai-core": {
      models: {
        "gpt-5.2": {
          canonical_model_id: "openai/gpt-5.2",
          reasoning: true,
          reasoning_options: [{ type: "effort", values: ["none", "minimal", "low", "medium", "high"] }],
        },
      },
    },
    bumo: {
      models: {
        "claude-opus-4-6": {
          canonical_model_id: "anthropic/claude-opus-4-6",
          reasoning: true,
          reasoning_options: [{ type: "effort", values: ["none", "low", "medium", "high", "max"] }],
        },
      },
    },
    baseten: {
      models: {
        "deepseek-ai/DeepSeek-V4.1-Flash": {
          canonical_model_id: "deepseek/deepseek-v4.1-flash-1214",
          reasoning: true,
          reasoning_options: [{ type: "effort", values: ["none", "high", "max"] }],
        },
      },
    },
    openai: {
      npm: "@ai-sdk/openai",
      models: {
        // Real models.dev first-party entries often omit canonical_model_id.
        "gpt-5.2": {
          reasoning: true,
          reasoning_options: [{ type: "effort", values: ["none", "low", "medium", "high", "xhigh"] }],
        },
      },
    },
    anthropic: {
      npm: "@ai-sdk/anthropic",
      models: {
        "claude-opus-4-6": {
          reasoning: true,
          reasoning_options: [
            { type: "toggle" },
            { type: "effort", values: ["low", "medium", "high", "max"] },
            { type: "budget_tokens", min: 1024 },
          ],
        },
      },
    },
    deepseek: {
      models: {
        "deepseek-flash": {
          canonical_model_id: "deepseek/deepseek-v4.1-flash-1214",
          reasoning: true,
          reasoning_options: [
            { type: "toggle" },
            { type: "effort", values: ["low", "high", "max"] },
          ],
        },
      },
    },
    zhipuai: {
      models: {
        "glm-5.3": {
          canonical_model_id: "zhipuai/glm-5.3",
          reasoning: true,
          reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }],
        },
      },
    },
  };

  assert.deepEqual(catalogModel(catalog, "gpt-5.2")?.reasoning_options?.[0]?.values, [
    "none",
    "low",
    "medium",
    "high",
    "xhigh",
  ]);
  assert.deepEqual(
    catalogModel(catalog, "claude-opus-4-6")?.reasoning_options?.find((c: any) => c.type === "effort")?.values,
    ["low", "medium", "high", "max"],
  );
  assert.deepEqual(
    catalogModel(catalog, "deepseek-ai/DeepSeek-V4.1-Flash")?.reasoning_options?.find((c: any) => c.type === "effort")?.values,
    ["low", "high", "max"],
  );
  assert.deepEqual(
    catalogModel(catalog, "THUDM/GLM-5.3")?.reasoning_options?.[0]?.values,
    ["low", "high", "max"],
  );
  // Unknown or mismatched vendor prefix must not borrow another vendor's same-named model.
  assert.equal(catalogModel(catalog, "openai/glm-5.3"), undefined);
  assert.equal(catalogModel(catalog, "unknown-vendor/glm-5.3"), undefined);
});

test("minimax-cn and explicit gateway reasoning=false / empty reasoning_options preserve exact capabilities", () => {
  const minimaxMeta = {
    npm: "@ai-sdk/anthropic",
    models: {
      "MiniMax-M3": { reasoning: true, reasoning_options: [{ type: "toggle" }] },
      "MiniMax-M4": {
        reasoning: true,
        reasoning_options: [{ type: "effort", values: ["low", "medium", "high", "xhigh", "max"] }],
      },
      "DeepSeek-Flash": {
        reasoning: true,
        reasoning_options: [
          { type: "toggle" },
          { type: "effort", values: ["low", "high", "max"] },
        ],
      },
      "MiniMax-M2.7": { reasoning: true, reasoning_options: [] },
    },
  };
  const minimaxModels = convertCatalog(null, minimaxMeta, undefined, "minimax-cn");
  assert.equal(minimaxModels["MiniMax-M3"].variants, undefined);
  assert.equal(minimaxModels["MiniMax-M3"].options.supportsThinkingToggle, true);
  assert.deepEqual(Object.keys(minimaxModels["MiniMax-M4"].variants), ["low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(Object.keys(minimaxModels["DeepSeek-Flash"].variants), ["low", "high", "max"]);
  assert.equal(minimaxModels["DeepSeek-Flash"].options.supportsThinkingToggle, true);
  assert.equal(minimaxModels["MiniMax-M2.7"].variants, undefined);

  // Explicit gateway reasoning: false or reasoning_options: [] must not be overridden by builtin table.
  const denied = convertCatalog({
    data: [
      { id: "gpt-5.5", reasoning: false },
      { id: "grok-4.7", reasoning: true, reasoning_options: [] },
    ],
  });
  assert.equal(denied["gpt-5.5"].reasoning, undefined);
  assert.equal(denied["gpt-5.5"].variants, undefined);
  assert.equal(denied["grok-4.7"].reasoning, true);
  assert.equal(denied["grok-4.7"].variants, undefined);
});

test("enrichSavedModelsCapabilities backfills models.dev efforts onto default/saved models without clobbering overrides", () => {
  const catalog = {
    openai: {
      models: {
        "gpt-5.4": {
          reasoning: true,
          reasoning_options: [{ type: "effort", values: ["none", "low", "medium", "high", "xhigh"] }],
        },
      },
    },
    anthropic: {
      models: {
        "claude-sonnet-4-6": {
          reasoning: true,
          reasoning_options: [
            { type: "toggle" },
            { type: "effort", values: ["low", "medium", "high", "max"] },
            { type: "budget_tokens", min: 1024 },
          ],
        },
      },
    },
  };
  const saved: Record<string, any> = {
    "gpt-5.4": { name: "My GPT-5.4", limit: { context: 128000, output: 16000 } },
    "claude-sonnet-4-6[1m]": { modalities: { input: ["text", "image"] }, options: { reasoningEffort: "medium" } },
    "gpt-6.2-sol": { name: "Builtin Fallback" },
    "plain-no-reasoning": { name: "Plain" },
  };
  enrichSavedModelsCapabilities(saved, catalog, "", "auto");
  assert.deepEqual(Object.keys(saved["gpt-5.4"].variants), ["none", "low", "medium", "high", "xhigh"]);
  assert.deepEqual(saved["gpt-5.4"].limit, { context: 128000, output: 16000 });
  assert.deepEqual(Object.keys(saved["claude-sonnet-4-6[1m]"].variants), ["low", "medium", "high", "max"]);
  assert.equal(saved["claude-sonnet-4-6[1m]"].options.reasoningEffort, "medium");
  assert.equal(saved["claude-sonnet-4-6[1m]"].options.thinkingFormat, "anthropic");
  assert.deepEqual(Object.keys(saved["gpt-6.2-sol"].variants), ["low", "medium", "high", "xhigh", "max"]);
  assert.equal(saved["plain-no-reasoning"].variants, undefined);
});

test("openai-compatible lean catalog: models.dev enriches before builtin table", () => {
  const catalog = {
    openai: {
      npm: "@ai-sdk/openai",
      models: {
        "gpt-5.5": {
          limit: { context: 1050000, output: 128000 },
          reasoning: true,
          reasoning_options: [
            { type: "effort", values: ["none", "low", "medium", "high", "xhigh"] },
          ],
        },
      },
    },
  };
  const models = convertCatalog(
    {
      data: [
        { id: "gpt-5.5", object: "model", created: 1, owned_by: "openai" },
        // Not in models.dev fixture → builtin last resort
        { id: "gpt-live-1-mini", object: "model", created: 1, owned_by: "openai" },
      ],
    },
    undefined,
    catalog,
    "openai-compatible", undefined, undefined, "openai",
  );
  assert.equal(models["gpt-5.5"].limit.context, 1050000);
  assert.equal(models["gpt-5.5"].limit.output, 128000);
  assert.equal(models["gpt-5.5"].reasoning, true);
  assert.deepEqual(
    Object.keys(models["gpt-5.5"].variants).sort(),
    ["high", "low", "medium", "none", "xhigh"],
  );
  // Builtin only fills ids models.dev did not cover.
  assert.equal(models["gpt-live-1-mini"].limit, undefined);
  assert.equal(models["gpt-live-1-mini"].options.reasoningEffort, "low");
  assert.ok(models["gpt-live-1-mini"].variants.medium);
});

test("directory and channel maxima are independent; transport capability flags still come from the gateway", () => {
  const catalog = {
    openai: {
      models: {
        "gpt-5.5": {
          limit: { context: 1050000, output: 128000 },
          reasoning: true,
          reasoning_options: [
            { type: "effort", values: ["none", "low", "medium", "high"] },
          ],
        },
      },
    },
  };
  const models = convertCatalog(
    {
      data: [
        {
          id: "gpt-5.5",
          context_length: 400000,
          max_output_tokens: 50000,
          reasoning: true,
          reasoning_options: [{ type: "effort", values: ["high", "low"] }],
          supported_endpoints: ["/chat/completions"],
        },
      ],
    },
    undefined,
    catalog,
    "openai-compatible", undefined, undefined, "openai",
  );
  assert.deepEqual(models["gpt-5.5"].channelLimits, { context: 400000, output: 50000 });
  assert.deepEqual(models["gpt-5.5"].limit,{context:1050000,output:128000});
  assert.deepEqual(Object.keys(models["gpt-5.5"].variants).sort(), ["high", "low"]);
});

test("gateway capability fields win over builtin table", () => {
  const models = convertCatalog({
    data: [
      {
        id: "gpt-5.5",
        context_length: 400000,
        max_output_tokens: 50000,
        reasoning: true,
        reasoning_options: [{ type: "effort", values: ["high", "low"] }],
        supported_endpoints: ["/chat/completions"],
      },
    ],
  });
  assert.deepEqual(models["gpt-5.5"].channelLimits, { context: 400000, output: 50000 });
  assert.equal(models["gpt-5.5"].limit,undefined);
  assert.deepEqual(Object.keys(models["gpt-5.5"].variants).sort(), ["high", "low"]);
});

test("gpt-6-astra / gpt-6.1-sol special responses selection stays intact with builtin enrich", () => {
  const models = convertCatalog({
    data: [
      {
        id: "gpt-6-astra",
        supported_endpoints: ["/responses", "/chat/completions"],
      },
      {
        id: "gpt-6.1-sol",
        supported_endpoints: ["/responses", "/chat/completions"],
      },
      {
        id: "other-model",
        supported_endpoints: ["/responses", "/chat/completions"],
      },
    ],
  });
  assert.equal(models["gpt-6-astra"].api, "openai-responses");
  assert.equal(models["gpt-6.1-sol"].api, "openai-responses");
  assert.equal(models["other-model"].api, undefined);
  assert.equal(models["gpt-6-astra"].reasoning, true);
  assert.ok(models["gpt-6-astra"].variants.medium);
});

test("OpenDesign keeps models with partial supported_parameters; other providers stay strict", () => {
  const id = "deepseek-v4.1-flash-1214";
  const partial = {
    id,
    name: "DeepSeek V4.1 Flash 1214",
    supported_parameters: ["reasoning", "include_reasoning"],
    context_length: 1048000,
    metadata: { context_limit: 1048000, output_budget: 32000 },
    architecture: { input_modalities: ["text", "image"] },
  };
  const cases = [
    { name: "OpenDesign partial params", preset: "opendesign", entry: partial, want: true },
    { name: "OpenDesign catalog confirms tools", preset: "opendesign", entry: { ...partial, supported_parameters: ["reasoning"] }, info: true, want: true },
    { name: "OpenDesign catalog explicitly denies tools", preset: "opendesign", entry: { ...partial, supported_parameters: ["reasoning"] }, info: false, want: false },
    { name: "OpenDesign empty params are not an explicit denial", preset: "opendesign", entry: { ...partial, supported_parameters: [] }, want: true },
    { name: "OpenDesign explicit tools wins over catalog denial", preset: "opendesign", entry: { ...partial, supported_parameters: ["tools"] }, info: false, want: true },
    { name: "OpenRouter missing tools stays unsupported", preset: "openrouter", entry: { ...partial, supported_parameters: ["reasoning"] }, info: true, want: false },
    { name: "Generic proxy missing tools stays unsupported", preset: "openai-compatible", entry: { ...partial, supported_parameters: ["reasoning"] }, want: false },
    { name: "No params falls back to catalog denial", preset: "opendesign", entry: { id }, info: false, want: false },
    { name: "No params and no catalog info defaults to supported", preset: "opendesign", entry: { id }, want: true },
  ];
  for (const c of cases) {
    const meta = c.info === undefined ? undefined : { models: { [id]: { tool_call: c.info } } };
    const models = convertCatalog({ data: [c.entry] }, meta, undefined, c.preset);
    assert.equal(!!models[id], c.want, c.name);
  }
  const model = convertCatalog({ data: [partial] }, undefined, undefined, "opendesign")[id];
  assert.deepEqual(model.channelLimits,{context:1048000});
  assert.equal(model.limit,undefined,"recommended budget is not a directory value or a hard cap");
  assert.deepEqual(model.modalities.input, ["text", "image"]);
});

test("canonical owner lookup disambiguates deprecated aliases and keeps exact-ID display names decoupled from capability origin", () => {
  const dsOpts = [
    { type: "toggle" },
    { type: "effort", values: ["low", "high", "max"] },
  ];
  const makeDeepseekModels = (order: readonly ("exp" | "active" | "v4")[]) => {
    const defs = {
      exp: [
        "deepseek-v4-flash-vision-exp",
        {
          name: "DeepSeek V4 Flash Vision Exp",
          status: "deprecated",
          canonical_model_id: "deepseek/deepseek-v4.1-flash-1214",
          modalities: { input: ["text", "image"] },
          interleaved: { field: "reasoning_content" },
          reasoning: true,
          reasoning_options: dsOpts,
        },
      ],
      active: [
        "deepseek-flash",
        {
          name: "DeepSeek V4.1 Flash 1214",
          canonical_model_id: "deepseek/deepseek-v4.1-flash-1214",
          modalities: { input: ["text", "image"] },
          interleaved: { field: "reasoning_content" },
          reasoning: true,
          reasoning_options: dsOpts,
        },
      ],
      v4: [
        "deepseek-v4-flash",
        {
          name: "DeepSeek V4 Flash",
          status: "deprecated",
          canonical_model_id: "deepseek/deepseek-v4.1-flash-1214",
          modalities: { input: ["text", "image"] },
          interleaved: { field: "reasoning_content" },
          reasoning: true,
          reasoning_options: dsOpts,
        },
      ],
    } as const;
    return Object.fromEntries(order.map((k) => structuredClone(defs[k])));
  };

  for (const order of [
    ["exp", "active", "v4"],
    ["v4", "exp", "active"],
    ["active", "exp", "v4"],
  ] as const) {
    const catalog = {
      amd: {
        models: {
          "DeepSeek-V4.1-Flash": {
            name: "DeepSeek V4.1 Flash (AMD Stale)",
            canonical_model_id: "deepseek/deepseek-v4.1-flash-1017",
            modalities: { input: ["text", "image"] },
            reasoning: true,
            reasoning_options: [
              { type: "effort", values: ["none", "minimal", "low", "medium", "high", "xhigh", "max"] },
            ],
          },
        },
      },
      "tencent-tokenhub": {
        models: {
          "deepseek-v4.1-flash-1214": {
            name: "DeepSeek V4.1 Flash 1214",
            canonical_model_id: "deepseek/deepseek-v4.1-flash-1214",
            modalities: { input: ["text", "image"] },
            reasoning: true,
            reasoning_options: [
              { type: "effort", values: ["none", "low", "medium", "high", "max"] },
            ],
          },
        },
      },
      "channel-rolling": {
        models: {
          "deepseek-v4.1-flash": {
            name: "DeepSeek V4.1 Flash",
            canonical_model_id: "deepseek/deepseek-v4.1-flash-1214",
            modalities: { input: ["text", "image"] },
            reasoning: true,
            reasoning_options: [{ type: "effort", values: ["none", "low", "high"] }],
          },
          "nameless-1214": {
            canonical_model_id: "deepseek/deepseek-v4.1-flash-1214",
            reasoning: true,
          },
        },
      },
      deepseek: { models: makeDeepseekModels(order) },
    };
    const snapshotBefore = structuredClone(catalog);

    const converted = convertCatalog(
      {
        data: [
          { id: "deepseek-v4.1-flash" },
          { id: "deepseek-v4.1-flash-1214" },
          { id: "deepseek-v4.1-flash-eco" },
          { id: "deepseek-v4-flash-vision-exp" },
          { id: "deepseek-v4-flash" },
          { id: "nameless-1214" },
        ],
      },
      undefined,
      catalog,
      "opendesign",
      "openai-completions",
    );

    // 1. Dated snapshot keeps its exact channel display name (never Vision Exp) + active owner capabilities.
    assert.equal(converted["deepseek-v4.1-flash-1214"].name, "DeepSeek V4.1 Flash 1214");
    assert.deepEqual(Object.keys(converted["deepseek-v4.1-flash-1214"].variants), ["low", "high", "max"]);
    assert.equal(converted["deepseek-v4.1-flash-1214"].options.requiresReasoningContentOnAssistantMessages, true);
    assert.deepEqual(converted["deepseek-v4.1-flash-1214"].modalities.input, ["text", "image"]);

    // 2. Rolling alias beats stale AMD 1017 mapping via valid 1214 owner, while keeping its own channel label ("DeepSeek V4.1 Flash").
    assert.equal(converted["deepseek-v4.1-flash"].name, "DeepSeek V4.1 Flash");
    assert.deepEqual(Object.keys(converted["deepseek-v4.1-flash"].variants), ["low", "high", "max"]);
    assert.equal(converted["deepseek-v4.1-flash"].options.requiresReasoningContentOnAssistantMessages, true);

    // 3. OpenDesign Eco still aligns capabilities and keeps its Eco display name.
    assert.equal(converted["deepseek-v4.1-flash-eco"].name, "DeepSeek V4.1 Flash Eco");
    assert.deepEqual(Object.keys(converted["deepseek-v4.1-flash-eco"].variants), ["low", "high", "max"]);
    assert.equal(converted["deepseek-v4.1-flash-eco"].options.requiresReasoningContentOnAssistantMessages, true);

    // 4. Explicit queries for deprecated aliases keep their own exact display names.
    assert.equal(converted["deepseek-v4-flash-vision-exp"].name, "DeepSeek V4 Flash Vision Exp");
    assert.equal(converted["deepseek-v4-flash"].name, "DeepSeek V4 Flash");

    // 5. Exact channel without a name falls back to the uniquely disambiguated owner name.
    assert.equal(converted["nameless-1214"].name, "DeepSeek V4.1 Flash 1214");

    // 6. Direct full canonical ID lookup also goes through disambiguation instead of picking the first native alias.
    assert.equal(catalogModel(catalog, "deepseek/deepseek-v4.1-flash-1214")?.name, "DeepSeek V4.1 Flash 1214");

    // 7. Explicit gateway name (or display_name when name is blank) always wins over catalog name, and catalog input is never mutated.
    const explicit = convertCatalog(
      {
        data: [
          { id: "deepseek-v4.1-flash-1214", name: "Gateway Custom Label" },
          { id: "deepseek-v4.1-flash", name: "   ", display_name: "Gateway Display Fallback" },
        ],
      },
      undefined,
      catalog,
      "opendesign",
    );
    assert.equal(explicit["deepseek-v4.1-flash-1214"].name, "Gateway Custom Label");
    assert.equal(explicit["deepseek-v4.1-flash"].name, "Gateway Display Fallback");
    assert.deepEqual(catalog, snapshotBefore);
  }

  // Multi-provider owner aliases (e.g. zhipuai + zai): deprecated entry on primary alias yields to unique active entry on secondary alias,
  // while distinct active keys across aliases remain ambiguous.
  const multiAliasCatalog = {
    zhipuai: {
      models: {
        "glm-old-alias": {
          name: "GLM Old Deprecated",
          status: "deprecated",
          canonical_model_id: "zhipuai/glm-5.3-1201",
          reasoning: true,
          reasoning_options: [{ type: "effort", values: ["low"] }],
        },
      },
    },
    zai: {
      models: {
        "glm-current": {
          name: "GLM-5.3",
          canonical_model_id: "zhipuai/glm-5.3-1201",
          reasoning: true,
          reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }],
        },
      },
    },
    reseller: {
      models: {
        "glm-5.3-1201": {
          name: "GLM-5.3 1201",
          canonical_model_id: "zhipuai/glm-5.3-1201",
          reasoning: true,
        },
      },
    },
  };
  const resolvedMulti = catalogModel(multiAliasCatalog, "glm-5.3-1201");
  assert.equal(resolvedMulti?.name, "GLM-5.3 1201");
  assert.deepEqual(resolvedMulti?.reasoning_options?.[0]?.values, ["low", "high", "max"]);
  assert.equal(catalogModel(multiAliasCatalog, "zhipuai/glm-5.3-1201")?.name, "GLM-5.3");

  const multiAliasConflict = {
    zhipuai: {
      models: {
        "glm-a": {
          name: "GLM A",
          canonical_model_id: "zhipuai/glm-5.3-1201",
          reasoning: true,
          reasoning_options: [{ type: "effort", values: ["low"] }],
        },
      },
    },
    zai: {
      models: {
        "glm-b": {
          name: "GLM B",
          canonical_model_id: "zhipuai/glm-5.3-1201",
          reasoning: true,
          reasoning_options: [{ type: "effort", values: ["max"] }],
        },
      },
    },
  };
  assert.equal(catalogModel(multiAliasConflict, "zhipuai/glm-5.3-1201"), undefined);

  // Multiple non-deprecated owner entries sharing the same canonical_model_id: do not arbitrarily pick the first.
  const ambiguousCatalog = {
    deepseek: {
      models: {
        "alias-a": {
          name: "Ambiguous Alias A",
          canonical_model_id: "deepseek/deepseek-v4.1-flash-1214",
          reasoning: true,
          reasoning_options: [{ type: "effort", values: ["low"] }],
        },
        "alias-b": {
          name: "Ambiguous Alias B",
          canonical_model_id: "deepseek/deepseek-v4.1-flash-1214",
          reasoning: true,
          reasoning_options: [{ type: "effort", values: ["max"] }],
        },
      },
    },
    reseller: {
      models: {
        "deepseek-v4.1-flash-1214": {
          name: "Reseller Exact 1214",
          canonical_model_id: "deepseek/deepseek-v4.1-flash-1214",
          reasoning: true,
          reasoning_options: [{ type: "effort", values: ["low", "high"] }],
        },
      },
    },
  };
  const keptExact = catalogModel(ambiguousCatalog, "deepseek-v4.1-flash-1214");
  assert.equal(keptExact?.name, "Reseller Exact 1214");
  assert.deepEqual(keptExact?.reasoning_options?.[0]?.values, ["low", "high"]);
  assert.equal(catalogModel(ambiguousCatalog, "deepseek/deepseek-v4.1-flash-1214"), undefined);
});
