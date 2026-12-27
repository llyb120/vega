import { mergeCatalogModels } from "../shared/reasoning-efforts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { buildMcpConfig, extractMcpEntries, validateMcpServer } from "../shared/mcp-config";
import { catalogContextModels, modelContext, serializeContextRules } from "../shared/context-rules";
import {
  DEFAULT_PHASE_BUDGET,
  isDeepseekFlash,
  maskedConfig,
  mergeSecrets,
  normalizePhaseBudgets,
  resolveModel,
  resolvePhaseBudget,
  sceneModelRows,
  sceneModels,
  validateConfig,
  validatePhaseBudgets,
  variantLabel,
  type Config,
} from "../server/core/config";
import { Catalog } from "../server/core/catalog";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Engine } from "../server/core/engine";
import { Subscriptions } from "../server/core/subscriptions";
import { saveUserConfig } from "../server/core/user-config";
import { Vault } from "../server/core/vault";
import { Store } from "../server/core/store";

const settings = readFileSync("web/src/SettingsView.vue", "utf8");
const capabilities = readFileSync("web/src/EmployeeCapabilities.vue", "utf8");
const providers = readFileSync("web/src/ProviderSettings.vue", "utf8");
const vaultSettings = readFileSync("web/src/VaultSettings.vue", "utf8");
function vaultFunction(name: string, scope: any) {
  const source = vaultSettings.match(new RegExp(`(?:async )?function ${name}\\([^]*?\\n}`))?.[0];
  assert(source, name);
  return runInNewContext(`(${source})`, scope);
}
function settingsFunction(name: string, scope: any) {
  const source = (["provider", "edit", "choosePreset", "discover", "limitValue", "moveContextRule", "contextPreview"].includes(name) ? providers : ["saveMcp", "addMcp", "removeMcp", "loadMcp", "onMcpPaste", "applyExtractedEntries"].includes(name) ? capabilities : settings).match(new RegExp(`(?:async )?function ${name}\\([^]*?\\n}`))?.[0];
  assert(source, name);
  return runInNewContext(`(${source})`, {...scope,observedFormKey:"saved",savedFormKey:"saved",editEpoch:0,disposed:false,directoryFormKey:()=>"saved"});
}

test("model discovery uses the draft key or retains the unchanged saved key in either config format", async () => {
  for (const stored of [
    {},
    { apiKey: "saved-legacy-key" },
    { options: { apiKey: "saved-options-key" } },
    { apiKey: "legacy-key", options: { apiKey: "preferred-options-key" } },
  ]) {
    const original = structuredClone(stored);
    const masked = maskedConfig({ model: "", provider: { p: stored } }).provider.p;
    const requests: string[] = [];
    const scope: any = {
      draft: { value: masked }, id: { value: "p" }, name: { value: "Provider" },
      preset: { value: "openai-compatible" }, apiType: { value: "openai-completions" },
      baseURL: { value: "https://provider.example/v1" }, source: { value: undefined },
      // provider() reads these computed values from ProviderSettings.vue (buddy = preset is CodeBuddy, site = login channel, discoverEndpoint = admin/personal route).
      buddy: { get value() { return scope.preset.value === "codebuddy"; } }, site: { value: "global" },
      discoverEndpoint: { value: "/providers/discover" },
      apiKey: { value: masked.options?.apiKey || masked.apiKey || "" },
      autoRoute: { value: false },
      modelMap: { value: {} }, contextRules: { value: [] }, options: { value: "{}" }, headers: { value: "{}" },
      catalogContextModels, mergeCatalogModels, serializeContextRules,
      copy: structuredClone, run: async (fn: any) => fn(), emit() {},
      props: { api: async (path: string, method: string, body: any) => {
        assert.equal(path, "/providers/discover", "discovery must not save the provider");
        assert.equal(method, "POST");
        assert.equal(body.id, "p");
        const raw = structuredClone(body.provider);
        mergeSecrets(raw, stored);
        requests.push(raw.options?.apiKey || raw.apiKey || "");
        return { models: { fixture: { name: "Fixture" } } };
      } },
    };
    scope.provider = settingsFunction("provider", scope);
    const discover = settingsFunction("discover", scope);
    const unchanged = scope.apiKey.value;
    await discover();
    assert.equal(requests.at(-1), stored.options?.apiKey || stored.apiKey || "");
    assert.equal(scope.apiKey.value, unchanged, "saved secrets must remain masked in the editor");
    const saved = { provider: { p: scope.provider() } };
    mergeSecrets(saved, { provider: { p: stored } });
    assert.equal(saved.provider.p.options?.apiKey || saved.provider.p.apiKey || "", requests.at(-1));
    for (const key of ["unsaved-current-key", ""]) {
      scope.apiKey.value = key;
      await discover();
      assert.equal(requests.at(-1), key, "an edited or cleared key must not fall back to the saved key");
    }
    assert.deepEqual(stored, original, "discovery must leave the persisted config unchanged");
  }
});

test("provider rules serialize, reorder and preserve manual overrides without rewriting catalog limits", async () => {
  const scope: any = {
    draft: { value: { keep: true } }, id: { value: "p" }, name: { value: "Provider" },
    preset: { value: "openai-compatible" }, apiType: { value: "openai-completions" },
    baseURL: { value: "https://provider.example/v1" }, source: { value: undefined }, apiKey: { value: "__stored_secret__" },
    autoRoute: { value: false },
    buddy: { get value() { return scope.preset.value === "codebuddy"; } }, site: { value: "global" },
    options: { value: "{}" }, headers: { value: "{}" }, copy: structuredClone,
    contextRules: { value: [{ keyword: " haiku ", context: "100k" }, { keyword: "claude", context: "200K" }] },
    modelMap: { value: catalogContextModels({ alias: { name: "Claude Haiku", limit: { context: 400000, output: 32000 } } }) },
    modelContext, serializeContextRules,
  };
  const provider = settingsFunction("provider", scope), preview = settingsFunction("contextPreview", scope);
  let row = provider();
  assert.deepEqual(row.contextRules, [{ keyword: "haiku", context: 100000 }, { keyword: "claude", context: 200000 }]);
  assert.equal(row.models.alias.limit.context, 400000);
  assert.equal(row.models.alias.contextSource, "catalog");
  assert.match(preview("alias", row.models.alias), /100,000 tokens（规则：haiku）/);
  settingsFunction("moveContextRule", scope)(1, -1);
  assert.equal(scope.contextRules.value[0].keyword, "claude");
  assert.match(preview("alias", row.models.alias), /200,000 tokens（规则：claude）/);
  settingsFunction("limitValue", scope)("alias", "context", "64000");
  row = provider();
  assert.equal(row.models.alias.contextSource, "manual");
  assert.equal(row.models.alias.limit.output, 32000);
  assert.match(preview("alias", row.models.alias), /64,000 tokens（手动设置）/);
  scope.modelMap.value.alias.contextSource = "catalog";
  assert.match(preview("alias", scope.modelMap.value.alias), /200,000 tokens（规则：claude）/);
  assert.equal(provider().models.alias.limit.context, 64000, "allowing rules keeps the old window as fallback");
  scope.contextRules.value = [];
  assert.equal(Object.hasOwn(provider(), "contextRules"), false);
  scope.contextRules.value = [{ keyword: "haiku", context: "0" }];
  assert.throws(provider, /上下文规则/);
});

test("each MCP JSON keeps its complete config and stored secrets", async () => {
  const original = { model: "", provider: {}, mcp: { remote: { url: "https://example.com/mcp", headers: { Authorization: "Bearer secret" } }, local: { command: "node", args: ["service.mjs"], env: { TOKEN: "secret" }, cwd: "C:\\project", enabled: false } } };
  const masked = maskedConfig(original);
  let saved: any;
  let seq = 0;
  const blankMcp = (name = "", json = "", savedName = "") => ({ id: ++seq, name, json, savedName });
  const scope: any = {
    canEdit: { value: true },
    base: "/employees/fixture",
    disposed: false,
    blankMcp,
    nextTick: () => Promise.resolve(),
    props: { api: async (path: string, method: string, next: any) => { assert.equal(path, "/employees/fixture/mcp"); assert.equal(method, "POST"); saved = next; return {}; } },
    mcpItems: { value: Object.entries(masked.mcp!).map(([name, config]) => blankMcp(name, JSON.stringify(config), name)) },
    refreshSkills: async () => ({ mcp: Object.entries(saved.mcp).map(([name, config]) => ({ name, config })) }),
    run: async (fn: any) => fn(),
    buildMcpConfig,
    extractMcpEntries,
    emit: () => {},
  };
  scope.loadMcp = settingsFunction("loadMcp", scope);
  await settingsFunction("saveMcp", scope)();
  mergeSecrets(saved, original);
  assert.deepEqual(JSON.parse(JSON.stringify(saved.mcp)), original.mcp);
  assert.equal(scope.mcpItems.value[0].savedName, "remote");

  // Renaming an entry that still holds __stored_secret__ must be rejected so secrets are not silently cleared.
  scope.mcpItems.value[0].name = "remote-renamed";
  saved = undefined;
  await assert.rejects(settingsFunction("saveMcp", scope)(), /重命名.*__stored_secret__/);
  assert.equal(saved, undefined);
  scope.mcpItems.value[0].name = "remote";

  scope.mcpItems.value[0].json = "{invalid";
  saved = undefined;
  await assert.rejects(settingsFunction("saveMcp", scope)(), /remote.*JSON/);
  assert.equal(saved, undefined, "invalid JSON must not partially save other services");

  scope.mcpItems.value[0].json = "[]";
  await assert.rejects(settingsFunction("saveMcp", scope)(), /JSON 对象/);
  scope.mcpItems.value[0].json = JSON.stringify(masked.mcp!.remote);

  // Adding an item opens a blank editable row immediately; duplicate names are rejected on save without overwriting existing rows.
  settingsFunction("addMcp", scope)();
  assert.equal(scope.mcpItems.value.length, 3);
  assert.equal(scope.mcpItems.value[2].name, "");
  assert.equal(scope.mcpItems.value[2].json, "");
  scope.mcpItems.value[2].name = "local";
  scope.mcpItems.value[2].json = '{"url":"https://dup.example/mcp"}';
  await assert.rejects(settingsFunction("saveMcp", scope)(), /重复/);
  assert.equal(JSON.parse(scope.mcpItems.value[1].json).command, "node");

  // Removing all items leaves one blank editable row, and saving it clears MCP config cleanly.
  const removeMcp = settingsFunction("removeMcp", scope);
  for (const row of [...scope.mcpItems.value]) removeMcp(row.id);
  assert.equal(scope.mcpItems.value.length, 1);
  assert.equal(scope.mcpItems.value[0].name, "");
  assert.equal(scope.mcpItems.value[0].json, "");
  await settingsFunction("saveMcp", scope)();
  assert.deepEqual(saved!.mcp, {});
  assert.equal(scope.mcpItems.value.length, 1);

  // Smart paste unpacks mcpServers JSON (both in JSON box and when pasted into name box) and moves single config pasted into name box.
  const notices: any[] = [];
  scope.emit = (...args: any[]) => notices.push(args);
  scope.applyExtractedEntries = settingsFunction("applyExtractedEntries", scope);
  const onMcpPaste = settingsFunction("onMcpPaste", scope);
  const pasteEvent = (text: string) => {
    let prevented = false;
    return {
      clipboardData: { getData: () => text },
      target: { selectionStart: 0, selectionEnd: 0, value: "" },
      preventDefault: () => { prevented = true; },
      get prevented() { return prevented; },
    };
  };
  const wrapped = JSON.stringify({ mcpServers: { alpha: { url: "https://a.example/mcp" }, beta: { command: "npx", args: ["-y", "demo"] } } });
  const ev1 = pasteEvent(wrapped);
  onMcpPaste(scope.mcpItems.value[0], "json", ev1);
  assert.equal(ev1.prevented, true);
  assert.equal(scope.mcpItems.value.map((r: any) => r.name).join(","), "alpha,beta");
  assert.equal(JSON.parse(scope.mcpItems.value[0].json).url, "https://a.example/mcp");
  assert.equal(JSON.parse(scope.mcpItems.value[1].json).command, "npx");

  // Unpacking mcpServers also works directly in buildMcpConfig when name is left blank.
  assert.deepEqual(buildMcpConfig([{ name: "", json: wrapped }]), {
    alpha: { url: "https://a.example/mcp" },
    beta: { command: "npx", args: ["-y", "demo"] },
  });
  assert.equal(extractMcpEntries('{"Authorization":"Bearer secret"}'), null);

  scope.mcpItems.value = [blankMcp()];
  const ev2 = pasteEvent('{"url":"https://single.example/mcp"}');
  onMcpPaste(scope.mcpItems.value[0], "name", ev2);
  assert.equal(ev2.prevented, true);
  assert.equal(scope.mcpItems.value[0].name, "");
  assert.equal(JSON.parse(scope.mcpItems.value[0].json).url, "https://single.example/mcp");
  assert.match(notices.at(-1)[1], /配置框/);
});

test("the vault belongs to every account's settings; MCP and skill editors stay with the employee", () => {
  assert.match(settings, /<PageHeader :title="admin \? '系统设置' : '设置'"/);
  assert.match(capabilities, /v-model="item\.json"[^>]*JSON配置/);
  assert.match(capabilities, /v-model="item\.name"/);
  assert(!capabilities.includes("不推荐使用 Skill 或 MCP") && !capabilities.includes("capabilities-warning"));
  assert(!settings.includes("saveMcp") && !settings.includes("/skills/upload"));
  assert(capabilities.includes('v-if="canEdit"') && capabilities.includes("v-else") && capabilities.includes("尚未配置 MCP"));
  assert.match(settings, /props\.admin \? ADMIN_SECTIONS : props\.canExecute \? OPERATOR_SECTIONS : VIEWER_SECTIONS/);
  assert.match(settings, /<ProviderSettings[^>]*:personal="!admin"/);
  assert.match(settings, /<SceneSettings[^>]*:personal="!admin"/);
  assert.match(settings, /<VaultSettings :api="api" :user-id="userId" :employees="employees \|\| \[\]"/);
  assert.match(vaultSettings, /const base = "\/me\/vault"/);
  assert.match(vaultSettings, /@click="edit\(item\)"/);
  assert.match(vaultSettings, /@click="reset"/);
  assert.match(vaultSettings, /v-model="form.content" :required="!form.id"/);
  assert.match(vaultSettings, /form.id \? '保存修改' : '新增并加密保存'/);
  assert.match(vaultSettings, /value="all".*所有热心市民/s);
  assert.match(vaultSettings, /value="specific".*指定热心市民/s);
  const employeeSettings = readFileSync("web/src/EmployeeSettings.vue", "utf8");
  const app = readFileSync("web/src/App.vue", "utf8");
  assert(!/EmployeeVault|\['vault', '密码本'\]/.test(app), "the employee no longer has a vault tab");
  assert.match(app, /<SettingsView v-else-if="view === 'settings'"/);
  assert.match(app, /:employees="myEmployees"/);
  assert(!employeeSettings.includes("vaultIds") && !employeeSettings.includes("vaultEntries"));
  assert(!app.includes("vaultIds") && !app.includes("vaultEntries"));
});

test("MCP JSON validation rejects malformed transports and options", () => {
  for (const value of [null, [], "text", { url: "file:///secret" }, { command: "" }, { command: "node", url: "https://example.com" }, { command: "node", args: "script" }, { url: "https://example.com", headers: [] }, { command: "node", env: { TOKEN: 12 } }, { command: "node", enabled: "yes" }]) assert.throws(() => validateMcpServer(value, "service"));
  assert.doesNotThrow(() => validateMcpServer({ command: "node", args: [], env: {}, enabled: false }, "service"));
});

test("vault keeps the existing name/condition/content form and only saves the chosen scope", async () => {
  const form = { value: {} as any };
  vaultFunction("edit", { form })({ id: "entry", type: "login", name: "account", condition: "仅用于合作伙伴身份验证，不用于业务站邮箱登录", employees: ["e1"] });
  assert.equal(form.value.type, "login");
  assert.equal(form.value.condition, "仅用于合作伙伴身份验证，不用于业务站邮箱登录");
  assert.equal(form.value.content, "");
  assert.equal(form.value.employees.join(","), "e1");
  assert.equal(form.value.scope, "specific", "an entry limited to one employee reopens as 指定热心市民");
  let body: any, path = "";
  form.value.scope = "all";
  await vaultFunction("save", { form, base: "/me/vault", selected: () => [], props: { api: async (p: string, _method: string, value: any) => { path = p; body = value; } }, run: async (fn: any) => fn(), reset() {}, load: async () => {}, emit() {}, disposed: false })();
  assert.equal(path, "/me/vault");
  assert.equal(body.employees.length, 0, "所有热心市民 is stored as an empty scope, never as a stale list");
  assert.equal(body.condition, form.value.condition);
  assert.equal(body.content, "");
  // 「指定热心市民」without a selection must not silently widen the entry to every employee.
  form.value.scope = "specific";
  body = undefined;
  const errors: string[] = [];
  await vaultFunction("save", { form, base: "/me/vault", selected: () => [], props: { api: async () => { throw Error("must not save"); } }, run: async (fn: any) => fn(), reset() {}, load: async () => {}, emit: (type: string, message: string) => { if (type === "error") errors.push(message); }, disposed: false })();
  assert.equal(body, undefined);
  assert.match(errors[0], /至少一位热心市民/);
  assert(!vaultSettings.includes('v-model="form.site"'));
});

test("vault adds multiple entries and edits only the chosen one without exposing secrets", async () => {
  const store = await Store.open(":memory:"), vault = new Vault(store);
  try {
    const first = await vault.save({ name: "account", condition: "first task", content: "secret-one" });
    const second = await vault.save({ name: "account", condition: "second task", content: "secret-two" });
    assert.notEqual(first.id, second.id);
    assert.equal((await vault.list()).length, 2);
    assert(!JSON.stringify(await vault.list()).includes("secret-"));
    const form = { value: {} };
    vaultFunction("edit", { form })((await vault.list())[0]);
    assert.equal((form.value as any).content, "");
    await vault.save({ id: first.id, name: "renamed", condition: "updated condition", content: "" });
    assert.equal((await vault.get(first.id, "test")).content, "secret-one");
    assert.equal((await vault.get(second.id, "test")).content, "secret-two");
    await vault.save({ id: second.id, name: "replacement", condition: "second task", content: "new-secret" });
    await vault.remove(first.id);
    assert.equal((await vault.list()).length, 1);
    assert.equal((await vault.get(second.id, "test")).content, "new-secret");
    vaultFunction("reset", { form, blank: () => ({ type: "login", name: "", condition: "", content: "", scope: "all", employees: [] }) })();
    assert.equal((form.value as any).id, undefined);
  } finally { await store.close(); }
});

test("phaseBudgets resolves defaults, top-level, and per-role overrides and preserves config across validation/masking", () => {
  // 1. Defaults when omitted or null
  assert.deepEqual(resolvePhaseBudget(undefined, "code_agent"), DEFAULT_PHASE_BUDGET);
  assert.equal(DEFAULT_PHASE_BUDGET.checkpointDurationMs, 20 * 60_000);
  assert.equal(DEFAULT_PHASE_BUDGET.checkpointEffectiveTokens, 1_500_000);
  assert.equal(DEFAULT_PHASE_BUDGET.uncachedCheckpointTokens, 3_500_000);
  assert.equal(DEFAULT_PHASE_BUDGET.extendDurationMs, 10 * 60_000);
  assert.equal(DEFAULT_PHASE_BUDGET.extendEffectiveTokens, 1_000_000);
  assert.equal(DEFAULT_PHASE_BUDGET.maxExtensions, 0);
  assert.equal(DEFAULT_PHASE_BUDGET.stagnantEffectiveTokens, 250_000);
  assert.equal(DEFAULT_PHASE_BUDGET.minHealthyMilestoneRate, 0.25);
  assert.equal(DEFAULT_PHASE_BUDGET.minStallMilestoneRate, 0.15);
  assert.equal(DEFAULT_PHASE_BUDGET.cacheReadWeight, 0.1);

  // 2. Top-level overrides + per-role overrides merge in precedence order
  const cfg: Config = {
    model: "",
    provider: {},
    phaseBudgets: {
      checkpointDurationMs: 25 * 60_000,
      checkpointEffectiveTokens: 2_000_000,
      maxExtensions: 0,
      cacheReadWeight: 0.15,
      roles: {
        browser_agent: {
          checkpointEffectiveTokens: 1_200_000,
          maxExtensions: 3,
          minHealthyMilestoneRate: 0.3,
        },
        ui_polish_agent: {
          extendDurationMs: 15 * 60_000,
        },
      },
    },
  };
  assert.doesNotThrow(() => validateConfig(cfg));
  const codeBudget = resolvePhaseBudget(cfg, "code_agent");
  assert.equal(codeBudget.checkpointDurationMs, 25 * 60_000);
  assert.equal(codeBudget.checkpointEffectiveTokens, 2_000_000);
  assert.equal(codeBudget.cacheReadWeight, 0.15);
  assert.equal(codeBudget.maxExtensions, 0);

  const browserBudget = resolvePhaseBudget(cfg, "browser_agent");
  assert.equal(browserBudget.checkpointDurationMs, 25 * 60_000);
  assert.equal(browserBudget.checkpointEffectiveTokens, 1_200_000);
  assert.equal(browserBudget.maxExtensions, 3);
  assert.equal(browserBudget.minHealthyMilestoneRate, 0.3);
  assert.equal(browserBudget.cacheReadWeight, 0.15);

  const uiBudget = resolvePhaseBudget(cfg, "ui_polish_agent");
  assert.equal(uiBudget.extendDurationMs, 15 * 60_000);
  assert.equal(uiBudget.checkpointEffectiveTokens, 2_000_000);

  // 3. Config masking, secret merging, and normalization preserve phaseBudgets cleanly
  const masked = maskedConfig(cfg);
  assert.deepEqual(masked.phaseBudgets, cfg.phaseBudgets);
  mergeSecrets(masked, cfg);
  assert.deepEqual(masked.phaseBudgets, cfg.phaseBudgets);
  assert.deepEqual(normalizePhaseBudgets(cfg.phaseBudgets), cfg.phaseBudgets);
  assert.equal(normalizePhaseBudgets({}), undefined);

  // 4. Invalid values fail validatePhaseBudgets and safely fall back in resolvePhaseBudget
  assert.throws(() => validatePhaseBudgets({ checkpointDurationMs: -1 }), /non-negative/);
  assert.throws(() => validatePhaseBudgets({ maxExtensions: 1.5 }), /non-negative integer/);
  assert.throws(() => validatePhaseBudgets({ cacheReadWeight: 1.5 }), /between 0 and 1/);
  assert.throws(() => validatePhaseBudgets({ roles: { unknown_role: {} } }), /Invalid phaseBudgets role/);
  const fallback = resolvePhaseBudget(
    { phaseBudgets: { checkpointDurationMs: -10, cacheReadWeight: 2, maxExtensions: -1 } as any },
    "code_agent",
  );
  assert.deepEqual(fallback, DEFAULT_PHASE_BUDGET);
});

test("DeepSeek Flash gets an Epic niu-m variant; other DeepSeek models do not", async () => {
  assert.equal(variantLabel("niu-m"), "Epic");
  assert.equal(isDeepseekFlash("deepseek-flash"), true);
  const store = await Store.open(":memory:");
  const catalog = new Catalog(store, new Subscriptions(store, ""));
  try {
    const c = {
      model: "p/deepseek-flash",
      provider: {
        p: {
          api: "openai-completions",
          baseURL: "https://fixture.test/v1",
          models: {
            "deepseek-flash": { modalities: { input: ["text"] }, limit: { context: 128000, output: 8192 } },
            "deepseek-chat": { modalities: { input: ["text"] }, limit: { context: 128000, output: 8192 } },
          },
        },
      },
    } as Config;
    const listed = await catalog.list(c);
    const flash = listed.find((m: any) => m.id === "p/deepseek-flash");
    const chat = listed.find((m: any) => m.id === "p/deepseek-chat");
    assert(flash?.variants?.includes("niu-m"), `Epic variant missing: ${JSON.stringify(listed)}`);
    assert(!chat?.variants?.includes("niu-m"), "Epic is only for DeepSeek Flash");
    const epic = resolveModel(c, "p/deepseek-flash/variant/niu-m");
    assert.equal(epic.options.reasoningEffort, "max");
  } finally {
    await store.close();
  }
});

test("legacy { model, allowSpawn: true } scene rows load cleanly and normalize back to plain model strings on save", async () => {
  const provider = {
    p: {
      api: "openai-completions" as const,
      baseURL: "https://fixture.test/v1",
      models: {
        m: { modalities: { input: ["text", "image"] }, limit: { context: 128000, output: 8192 } },
      },
    },
  };
  const legacyCfg = {
    model: "",
    scenes: {
      lightweight: [{ model: "p/m", allowSpawn: true } as any],
      coding: [{ model: "p/m", allowSpawn: true } as any],
      computer: [{ model: "p/m", allowSpawn: true } as any],
    },
    provider,
  } as Config;

  // 1. Tolerant read helpers parse legacy { model, allowSpawn: true } objects without failing.
  assert.deepEqual(sceneModelRows(legacyCfg, "coding"), [{ model: "p/m" }]);
  assert.deepEqual(sceneModels(legacyCfg, "lightweight"), ["p/m"]);
  assert.doesNotThrow(() => validateConfig(legacyCfg));

  // 2. Admin Engine.saveConfig and personal saveUserConfig normalize legacy rows to plain strings.
  const store = await Store.open(":memory:");
  const catalog = new Catalog(store, new Subscriptions(store, ""));
  const engine = await Engine.create(store, catalog, new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  try {
    const savedAdmin = await engine.saveConfig(structuredClone(legacyCfg));
    assert.deepEqual(savedAdmin.scenes?.lightweight, ["p/m"]);
    assert.deepEqual(savedAdmin.scenes?.coding, ["p/m"]);
    assert.deepEqual(savedAdmin.scenes?.computer, ["p/m"]);
    const persistedAdmin = await store.get<Config>("config", {} as Config);
    assert.deepEqual(persistedAdmin.scenes?.coding, ["p/m"]);

    await store.run(
      "INSERT INTO web_users(id,username,password,role,disabled,createdAt,lastLogin) VALUES(?,?,?,?,0,?,0)",
      "user-legacy",
      "legacyuser",
      "hash",
      "operator",
      Date.now(),
    );
    const savedPersonal = await saveUserConfig(
      store,
      "user-legacy",
      {
        reuseAdmin: false,
        provider: {
          p: {
            api: "openai-completions",
            baseURL: "https://fixture.test/v1",
            apiKey: "sk-test",
            models: { m: { modalities: { input: ["text", "image"] }, limit: { context: 128000, output: 8192 } } },
          },
        },
        scenes: {
          lightweight: { mode: "override", models: [{ model: "p/m", allowSpawn: true } as any] },
          coding: [{ model: "p/m", allowSpawn: true } as any],
          computer: { mode: "override", models: [{ model: "p/m", allowSpawn: true } as any] },
        },
      },
      { catalog, systemConfig: persistedAdmin },
    );
    assert.deepEqual(savedPersonal.scenes.lightweight.models, ["user:p/m"]);
    assert.deepEqual(savedPersonal.scenes.coding.models, ["user:p/m"]);
    assert.deepEqual(savedPersonal.scenes.computer.models, ["user:p/m"]);
  } finally {
    await engine.close();
    await store.close();
  }
});

test("ProviderSettings exposes autoRoute switch only for opendesign and serializes without leaking into advanced JSON", () => {
  assert.match(providers, /v-if="preset === 'opendesign'"[^>]*auto-route-option/);
  assert.match(providers, /自动选择最优线路/);
  const presetsList = [
    { id: "opendesign", name: "OpenDesign", baseURL: "https://amr-link.open-design.ai/v1" },
    { id: "openai-compatible", name: "OpenAI 兼容", baseURL: "" },
    { id: "deepseek", name: "DeepSeek", baseURL: "https://api.deepseek.com" },
  ];
  const scope: any = {
    availablePresets: { value: presetsList },
    providers: { value: [] },
    creating: { value: true },
    selected: { value: "" },
    id: { value: "" },
    name: { value: "" },
    preset: { value: "openai-compatible" },
    apiType: { value: "openai-completions" },
    lastApiType: { value: "openai-completions" },
    baseURL: { value: "" },
    apiKey: { value: "" },
    autoRoute: { value: false },
    modelMap: { value: {} },
    draft: { value: {} },
    site: { value: "global" },
    login: { value: null },
    loginError: { value: "" },
    headers: { value: "{}" },
    options: { value: "{}" },
    contextRules: { value: [] },
    query: { value: "" },
    editingModel: { value: "" },
    customEffortDraft: { value: {} },
    props: { personal: false },
    source: { value: undefined },
    buddy: { get value() { return scope.preset.value === "codebuddy"; } },
    isPersonalBlockedPreset: () => false,
    validateContextRules: () => [],
    serializeContextRules,
    stopPolling() {},
    flatten: (m: any) => structuredClone(m || {}),
    copy: structuredClone,
  };
  const edit = settingsFunction("edit", scope);
  const choosePreset = settingsFunction("choosePreset", scope);
  const buildProvider = settingsFunction("provider", scope);

  // 1. New OpenDesign provider defaults to autoRoute off and omits options.autoRoute cleanly.
  edit("", {});
  scope.preset.value = "opendesign";
  choosePreset();
  scope.apiKey.value = "sk-od";
  assert.equal(scope.autoRoute.value, false);
  let built = buildProvider();
  assert.equal(Object.hasOwn(built.options, "autoRoute"), false);

  // 2. Enabling autoRoute writes options.autoRoute = true.
  scope.autoRoute.value = true;
  built = buildProvider();
  assert.equal(built.options.autoRoute, true);

  // 3. Editing saved OpenDesign with autoRoute: true loads switch = true and strips autoRoute from advanced options textarea.
  edit("od", {
    preset: "opendesign",
    name: "OpenDesign",
    api: "openai-completions",
    options: { baseURL: "https://amr-link.open-design.ai/v1", apiKey: "__stored_secret__", autoRoute: true, temperature: 0.2 },
  });
  assert.equal(scope.autoRoute.value, true);
  assert.equal(Object.hasOwn(JSON.parse(scope.options.value), "autoRoute"), false);
  assert.equal(JSON.parse(scope.options.value).temperature, 0.2);

  // 4. Turning off an already-configured autoRoute persists explicit false (does not leave stale true).
  scope.autoRoute.value = false;
  built = buildProvider();
  assert.equal(built.options.autoRoute, false);

  // 5. Editing saved OpenDesign with explicit autoRoute: false preserves false when kept off.
  edit("od", built);
  assert.equal(scope.autoRoute.value, false);
  assert.equal(buildProvider().options.autoRoute, false);

  // 6. Hand-typing autoRoute in advanced JSON textarea cannot override the dedicated switch.
  scope.options.value = JSON.stringify({ autoRoute: true, temperature: 0.3 });
  assert.equal(scope.autoRoute.value, false);
  built = buildProvider();
  assert.equal(built.options.autoRoute, false);
  assert.equal(built.options.temperature, 0.3);

  // 7. Switching preset resets autoRoute and strips options.autoRoute completely.
  scope.autoRoute.value = true;
  scope.preset.value = "deepseek";
  choosePreset();
  assert.equal(scope.autoRoute.value, false);
  scope.options.value = JSON.stringify({ autoRoute: true });
  built = buildProvider();
  assert.equal(Object.hasOwn(built.options, "autoRoute"), false);
});
