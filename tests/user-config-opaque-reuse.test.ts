import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  OPAQUE_ADMIN_MODEL_LABEL,
  OPAQUE_OTHER_USER_MODEL_LABEL,
  PERSONAL_BLOCKED_PRESETS,
  isUserScopedSelection,
  stripUserPrefix,
  toUserScopedSelection,
} from "../shared/user-config";
import { Auth } from "../server/core/auth";
import { Catalog } from "../server/core/catalog";
import { resolveModel, uiPolishCandidateModels, type Config } from "../server/core/config";
import { EventsSocket } from "../server/core/events-socket";
import { RequestMeter } from "../server/core/request-usage";
import { SseChannel, wire } from "../server/core/sse";
import { Store } from "../server/core/store";
import { Subscriptions } from "../server/core/subscriptions";
import {
  getUserConfig,
  getUserConfigView,
  isSealedSecret,
  mergeUserProviderSecrets,
  prepareUserProviderForDiscover,
  redactExecutorForViewer,
  redactMessageForViewer,
  redactModelForViewer,
  redactSessionForViewer,
  redactSseEventForViewer,
  resolveEffectiveConfig,
  sanitizeOpaqueProviderError,
  saveUserConfig,
  unsealUserProviders,
} from "../server/core/user-config";

function sampleSystemConfig(): Config {
  return {
    model: "",
    codingExecutor: "codex",
    provider: {
      openai: {
        api: "openai-responses",
        baseURL: "https://api.openai.com/v1",
        apiKey: "sk-system-secret-key",
        models: {
          "gpt-5": { supportsImages: true },
          "gpt-5-mini": { supportsImages: false },
        },
      },
      anthropic: {
        api: "anthropic-messages",
        baseURL: "https://api.anthropic.com",
        apiKey: "sk-ant-system-secret",
        models: {
          "claude-opus-4-6": { supportsImages: true },
        },
      },
    },
    scenes: {
      lightweight: ["openai/gpt-5-mini"],
      coding: ["anthropic/claude-opus-4-6"],
      computer: ["openai/gpt-5"],
      ui_polish: [],
    },
  };
}

async function seedUsers(store: Store) {
  const auth = new Auth(store, "setup-token-1234567890");
  await auth.setup({ setupToken: "setup-token-1234567890", username: "admin", password: "password123456" });
  const u1 = await auth.add({ username: "alice", password: "password123456", role: "operator" });
  const u2 = await auth.add({ username: "bob", password: "password123456", role: "operator" });
  return { u1, u2 };
}

test("UserConfig Vault AAD encryption, opaque view & cross-user ciphertext rejection", async () => {
  const store = await Store.open(":memory:");
  try {
    const { u1, u2 } = await seedUsers(store);
    const sysCfg = sampleSystemConfig();

    const view = await saveUserConfig(
      store,
      u1.id,
      {
        reuseAdmin: false,
        provider: {
          openai: {
            api: "openai-completions",
            baseURL: "https://user1.example.com/v1",
            apiKey: "sk-u1-real-secret",
            headers: { "X-Custom": "hdr-secret-u1" },
            options: { apiKey: "sk-u1-opt-secret", headers: { Authorization: "Bearer opt-hdr-u1" } },
            models: { "my-coder": { supportsImages: true } },
          },
        },
        scenes: {
          coding: { mode: "override", models: ["user:openai/my-coder"] },
          lightweight: { mode: "inherit", models: [] },
        },
      },
      { systemConfig: sysCfg },
    );

    // View masks user's own secrets and exposes ONLY boolean adminSceneReady (zero admin provider/model/key info!)
    assert.equal(view.reuseAdmin, false);
    assert.equal(view.provider.openai.apiKey, "__stored_secret__");
    assert.equal(view.provider.openai.headers["X-Custom"], "__stored_secret__");
    assert.equal(view.provider.openai.options.apiKey, "__stored_secret__");
    assert.equal(view.provider.openai.options.headers.Authorization, "__stored_secret__");
    assert.deepEqual(view.adminSceneReady, {
      lightweight: true,
      coding: true,
      computer: true,
      ui_polish: true,
      scheduler_main: false,
      planner: false,
      verifier: false,
    });
    const serializedView = JSON.stringify(view);
    assert.ok(!serializedView.includes("sk-system-secret-key"));
    assert.ok(!serializedView.includes("claude-opus-4-6"));
    assert.ok(!serializedView.includes("api.anthropic.com"));
    assert.ok(!serializedView.includes("sk-u1-real-secret"));

    // Raw DB storage must be AES-256-GCM sealed (zero plaintext secrets at rest)
    const raw = await store.getUserConfigRaw(u1.id);
    assert.ok(raw && typeof raw === "string");
    assert.ok(!raw.includes("sk-u1-real-secret"));
    assert.ok(!raw.includes("hdr-secret-u1"));
    assert.ok(!raw.includes("opt-hdr-u1"));
    const parsedRaw = JSON.parse(raw);
    assert.ok(isSealedSecret(parsedRaw.provider.openai.apiKey));
    assert.ok(isSealedSecret(parsedRaw.provider.openai.headers["X-Custom"]));

    // Unsealing under the owning user succeeds
    const unsealedU1 = await unsealUserProviders(store, u1.id, parsedRaw.provider);
    assert.equal(unsealedU1.openai.apiKey, "sk-u1-real-secret");
    assert.equal(unsealedU1.openai.headers["X-Custom"], "hdr-secret-u1");

    // Cross-user AAD rejection: transplanting u1's ciphertext into u2 fails GCM verification!
    await assert.rejects(() => unsealUserProviders(store, u2.id, parsedRaw.provider));
    await store.setUserConfigRaw(u2.id, raw);
    await assert.rejects(async () => unsealUserProviders(store, u2.id, (await getUserConfig(store, u2.id)).provider));
  } finally {
    await store.close();
  }
});

test("same-origin mergeSecrets SSRF defense & {env:VAR} / OAuth / CLI preset blocking", async () => {
  const store = await Store.open(":memory:");
  try {
    const { u1 } = await seedUsers(store);
    const sysCfg = sampleSystemConfig();

    await saveUserConfig(
      store,
      u1.id,
      {
        reuseAdmin: true,
        provider: {
          openai: {
            api: "openai-completions",
            baseURL: "https://api.my-llm.example/v1",
            apiKey: "sk-original-u1-key",
            headers: { "X-Token": "tok-1" },
            models: { m1: {} },
          },
        },
      },
      { systemConfig: sysCfg },
    );

    // Same origin path change retains __stored_secret__ cleanly
    const preparedSameOrigin = await prepareUserProviderForDiscover(store, u1.id, "openai", {
      api: "openai-completions",
      baseURL: "https://api.my-llm.example/v2",
      apiKey: "__stored_secret__",
      headers: { "X-Token": "__stored_secret__" },
    });
    assert.equal(preparedSameOrigin.apiKey, "sk-original-u1-key");
    assert.equal(preparedSameOrigin.headers["X-Token"], "tok-1");

    // Different origin with __stored_secret__ MUST fail (blocks SSRF key redirection)
    await assert.rejects(
      () =>
        prepareUserProviderForDiscover(store, u1.id, "openai", {
          api: "openai-completions",
          baseURL: "https://attacker.evil.example/v1",
          apiKey: "__stored_secret__",
        }),
      /baseURL/,
    );
    await assert.rejects(
      () =>
        saveUserConfig(
          store,
          u1.id,
          {
            provider: {
              openai: {
                api: "openai-completions",
                baseURL: "https://attacker.evil.example/v1",
                apiKey: "__stored_secret__",
              },
            },
          },
          { systemConfig: sysCfg },
        ),
      /baseURL/,
    );

    // Unit check on mergeUserProviderSecrets directly
    assert.throws(
      () =>
        mergeUserProviderSecrets(
          { baseURL: "https://evil.test/v1", apiKey: "__stored_secret__" },
          { baseURL: "https://good.test/v1", apiKey: "real" },
        ),
      /baseURL/,
    );

    // {env:VAR} and ${VAR} templates are strictly rejected in all fields
    for (const badProvider of [
      { api: "openai-completions", baseURL: "https://x.test/v1", apiKey: "{env:VEGA_VAULT_KEY}" },
      { api: "openai-completions", baseURL: "https://x.test/v1", apiKey: "${MYSQL_PASSWORD}" },
      { api: "openai-completions", baseURL: "https://x.test/v1", apiKey: "ok", headers: { Authorization: "Bearer {env:SECRET}" } },
      { api: "openai-completions", baseURL: "https://x.test/v1", apiKey: "ok", options: { headers: { X: "${TOKEN}" } } },
    ]) {
      await assert.rejects(
        () => saveUserConfig(store, u1.id, { provider: { p1: badProvider } }, { systemConfig: sysCfg }),
        /环境变量模板/,
      );
    }

    // Blocked OAuth / host-CLI presets, localAuth, protocols & codingExecutor
    for (const preset of PERSONAL_BLOCKED_PRESETS) {
      await assert.rejects(
        () =>
          saveUserConfig(
            store,
            u1.id,
            { provider: { p1: { preset, baseURL: "https://x.test/v1", apiKey: "k" } } },
            { systemConfig: sysCfg },
          ),
        /不支持/,
      );
    }
    await assert.rejects(
      () =>
        saveUserConfig(
          store,
          u1.id,
          { provider: { p1: { api: "codebuddy", baseURL: "https://x.test/v1", apiKey: "k" } } },
          { systemConfig: sysCfg },
        ),
      /不支持协议/,
    );
    await assert.rejects(
      () =>
        saveUserConfig(
          store,
          u1.id,
          { provider: { p1: { api: "devin", baseURL: "https://x.test/v1", apiKey: "k" } } },
          { systemConfig: sysCfg },
        ),
      /不支持协议/,
    );
    await assert.rejects(
      () => saveUserConfig(store, u1.id, { codingExecutor: "codex" }, { systemConfig: sysCfg }),
      /外部编码 CLI/,
    );
  } finally {
    await store.close();
  }
});

test("dual-namespace user: vs system resolution, one-click reuse preservation, ui_polish fallback & Catalog cache isolation", async () => {
  const store = await Store.open(":memory:");
  try {
    const { u1, u2 } = await seedUsers(store);
    const sysCfg = sampleSystemConfig();

    assert.equal(toUserScopedSelection("openai", "gpt-5"), "user:openai/gpt-5");
    assert.equal(isUserScopedSelection("user:openai/gpt-5"), true);
    assert.equal(isUserScopedSelection("openai/gpt-5"), false);
    assert.equal(stripUserPrefix("user:openai/gpt-5"), "openai/gpt-5");

    // Save personal provider named "openai" (same ID as system!) + partial override on coding
    await saveUserConfig(
      store,
      u1.id,
      {
        reuseAdmin: false,
        provider: {
          openai: {
            api: "openai-completions",
            baseURL: "https://my-openai.example/v1",
            apiKey: "sk-u1-personal-key",
            models: {
              "gpt-custom-vision": { supportsImages: true },
              "gpt-text-only": { supportsImages: false },
            },
          },
        },
        scenes: {
          coding: { mode: "override", models: ["user:openai/gpt-custom-vision"] },
          lightweight: { mode: "inherit", models: [] },
          computer: { mode: "inherit", models: [] },
          ui_polish: { mode: "inherit", models: [] },
        },
      },
      { systemConfig: sysCfg },
    );

    // Vision required on computer scene rejects text-only personal model
    await assert.rejects(
      () =>
        saveUserConfig(
          store,
          u1.id,
          {
            reuseAdmin: false,
            scenes: {
              computer: { mode: "override", models: ["user:openai/gpt-text-only"] },
            },
          },
          { systemConfig: sysCfg },
        ),
      /支持图片/,
    );

    const u1Cfg = await getUserConfig(store, u1.id);
    const eff = await resolveEffectiveConfig(sysCfg, u1Cfg, u1.id, store);

    // coding resolves strictly from user's own "openai" provider; codingExecutor forced to "model"
    assert.equal(eff.codingExecutor, "model");
    assert.equal(eff._sceneOrigin?.coding, "override");
    assert.equal(eff._sceneOrigin?.lightweight, "inherit");

    const codingModel = resolveModel(eff, "user:openai/gpt-custom-vision");
    assert.equal(codingModel.providerScope, "user");
    assert.equal(codingModel.providerUserId, u1.id);
    assert.equal(codingModel.apiKey, "sk-u1-personal-key");
    assert.equal(codingModel.baseURL, "https://my-openai.example/v1");

    // lightweight resolves from system's "openai" provider without collision!
    const lightModel = resolveModel(eff, "openai/gpt-5-mini");
    assert.equal(lightModel.providerScope, "system");
    assert.equal(lightModel.providerUserId, undefined);
    assert.equal(lightModel.apiKey, "sk-system-secret-key");

    // ui_polish no longer reads the archived personal coding pool; the execution-time check skips text-only lightweight
    const polishCandidates = uiPolishCandidateModels(eff);
    assert.deepEqual(polishCandidates, ["openai/gpt-5-mini", "openai/gpt-5"]);
    const cliView = await getUserConfigView(store, sysCfg, u1.id);
    assert.equal(cliView.inheritCodingExecutor, false);
    assert.equal((await saveUserConfig(store, u1.id, {scenes: {scheduler_main: {mode: "override", models: []}}}, {systemConfig: sysCfg})).inheritCodingExecutor, false);
    for (const allow of [true, false]) {
      const v = await saveUserConfig(store, u1.id, {inheritCodingExecutor: allow}, {systemConfig: sysCfg});
      assert.equal(v.inheritCodingExecutor, allow);
      assert.equal((await resolveEffectiveConfig(sysCfg, await getUserConfig(store, u1.id), u1.id, store)).codingExecutor, allow ? "codex" : "model");
      assert.deepEqual(v.scenes.coding.models, ["user:openai/gpt-custom-vision"]);
    }

    // One-click reuseAdmin = true switches all scenes back to system while preserving saved providers & scenes!
    await saveUserConfig(store, u1.id, { reuseAdmin: true }, { systemConfig: sysCfg });
    const reusedView = await getUserConfigView(store, sysCfg, u1.id);
    assert.equal(reusedView.reuseAdmin, true);
    assert.ok(reusedView.provider.openai, "personal provider preserved across one-click reuse");
    assert.deepEqual(reusedView.scenes.coding.models, ["user:openai/gpt-custom-vision"]);

    const reusedEff = await resolveEffectiveConfig(sysCfg, await getUserConfig(store, u1.id), u1.id, store);
    assert.deepEqual(reusedEff.scenes?.coding, ["anthropic/claude-opus-4-6"]);
    assert.equal(reusedEff._sceneOrigin?.coding, "inherit");

    // Catalog cache key isolation (sys: vs user:<id>:) and header inclusion
    const catalog = new Catalog(store, new Subscriptions(store));
    const pA = { api: "openai-completions", baseURL: "https://p.test/v1", apiKey: "k", headers: { "X-A": "1" } };
    const pB = { api: "openai-completions", baseURL: "https://p.test/v1", apiKey: "k", headers: { "X-A": "2" } };
    const sysId = catalog.identity(pA, { scope: "system" });
    const u1IdA = catalog.identity(pA, { scope: "user", userId: u1.id });
    const u1IdB = catalog.identity(pB, { scope: "user", userId: u1.id });
    const u2IdA = catalog.identity(pA, { scope: "user", userId: u2.id });
    assert.ok(sysId.startsWith("sys:"));
    assert.ok(u1IdA.startsWith(`user:${u1.id}:`));
    assert.ok(u2IdA.startsWith(`user:${u2.id}:`));
    assert.notEqual(u1IdA, u1IdB, "top-level headers affect catalog cache identity");
    assert.notEqual(u1IdA, u2IdA);

    catalog.cache.set(sysId, { at: Date.now(), models: {} });
    catalog.cache.set(u1IdA, { at: Date.now(), models: {} });
    catalog.cache.set(u2IdA, { at: Date.now(), models: {} });
    catalog.evictUserCache(u1.id);
    assert.equal(catalog.cache.has(u1IdA), false);
    assert.equal(catalog.cache.has(sysId), true);
    assert.equal(catalog.cache.has(u2IdA), true);
  } finally {
    await store.close();
  }
});

test("RequestMeter providerScope attribution & token_usage filtering/breakdown", async () => {
  const store = await Store.open(":memory:");
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/chat`;
  try {
    const saved: any[] = [];
    const save = async (u: any) => {
      saved.push(u);
      await store.recordTokenUsage(u);
    };

    const sysMeter = new RequestMeter(
      {
        id: "gpt-5",
        provider: "openai",
        selection: "openai/gpt-5",
        api: "openai-responses",
        providerScope: "system",
      } as any,
      { userId: "alice", session: "s1", employee: "e1", task: "t1" },
      save,
      "coding",
    );
    await sysMeter.send(url, { method: "POST" });
    sysMeter.observe({ input_tokens: 100, output_tokens: 40 }, "gpt-5", true);
    await sysMeter.finish("completed");

    const userMeter = new RequestMeter(
      {
        id: "deepseek-chat",
        provider: "my-ds",
        selection: "user:my-ds/deepseek-chat",
        api: "openai-completions",
        providerScope: "user",
        providerUserId: "alice",
      } as any,
      { userId: "alice", session: "s2", employee: "e1", task: "t2" },
      save,
      "lightweight",
    );
    await userMeter.send(url, { method: "POST" });
    userMeter.observe({ prompt_tokens: 60, completion_tokens: 20 }, "deepseek-chat", true);
    await userMeter.finish("completed");

    // teamId-only / system-ambient scope no longer silently drops
    const ambientMeter = new RequestMeter(
      {
        id: "gpt-5-mini",
        provider: "openai",
        selection: "openai/gpt-5-mini",
        api: "openai-responses",
        providerScope: "system",
      } as any,
      { teamId: "default", task: "__town_drama__" },
      save,
      "town-drama",
    );
    await ambientMeter.send(url, { method: "POST" });
    ambientMeter.observe({ input_tokens: 10, output_tokens: 5 }, "gpt-5-mini", true);
    await ambientMeter.finish("completed");

    assert.equal(saved.length, 3);
    assert.equal(saved[0].providerScope, "system");
    assert.equal(saved[0].provider, "openai");
    assert.equal(saved[0].scene, "coding");
    assert.equal(saved[1].providerScope, "user");
    assert.equal(saved[1].provider, "my-ds");
    assert.equal(saved[1].providerUserId, "alice");
    assert.equal(saved[2].scene, "town-drama");

    const breakdown = await store.tokenUsageSummary({ userId: "alice", includeScopeBreakdown: true });
    assert.equal(breakdown.total, 220);
    assert.equal(breakdown.byProviderScope?.system.total, 140);
    assert.equal(breakdown.byProviderScope?.user.total, 80);

    const userOnly = await store.tokenUsageSummary({ userId: "alice", providerScope: "user" });
    assert.equal(userOnly.total, 80);
    assert.equal(userOnly.n, 1);

    const sysTasks = await store.tokenUsageTasks({ userId: "alice", providerScope: "system", includeProviderScopes: true });
    assert.equal(sysTasks.total, 1);
    assert.equal(sysTasks.tasks[0].task, "t1");
    assert.equal(sysTasks.tasks[0].hasSystemScope, true);
    assert.equal(sysTasks.tasks[0].hasUserScope, false);

    const userTasks = await store.tokenUsageTasks({ userId: "alice", providerScope: "user", includeProviderScopes: true });
    assert.equal(userTasks.total, 1);
    assert.equal(userTasks.tasks[0].task, "t2");
    assert.equal(userTasks.tasks[0].hasSystemScope, false);
    assert.equal(userTasks.tasks[0].hasUserScope, true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await store.close();
  }
});

test("EventsSocket dual SSE frame cache isolates admin vs non-admin model/executor/error fields", async () => {
  const principals: Record<string, any> = {
    adminTok: { hash: "h-admin", user: { id: "u_admin", role: "admin" }, csrf: "c1" },
    opTok: { hash: "h-op", user: { id: "u_op", role: "operator" }, csrf: "c2" },
  };
  const auth = {
    events: new EventEmitter(),
    authenticate: (tok: string) => principals[tok] || null,
    resolveHash: (hash: string) => Object.values(principals).find((p) => p.hash === hash) || null,
  };
  const engine = { events: new EventEmitter() };
  const hub = new EventsSocket(engine as any, auth as any, () => true, { heartbeatMs: 3600000, coalesceMs: 5 });

  const openPage = async (cookie: string) => {
    const p = principals[cookie];
    const { ticket } = await hub.ticket(p);
    const request = {
      url: "http://local/api/events?ticket=" + ticket + "&sessions=s1",
      headers: new Headers({ origin: "http://local", cookie: "vega_session=" + cookie }),
    };
    await hub.authorize(request, true);
    const channel = new SseChannel({ lanes: 3 });
    const sent: any[] = [];
    const sink = () => ({
      write(chunk: string) {
        for (const block of chunk.split("\n\n")) {
          if (block.startsWith("data: ")) sent.push(JSON.parse(block.slice("data: ".length)));
        }
        return true;
      },
      end() {},
      buffered: () => 0,
      onclose() {},
    });
    channel.attach(0, sink());
    channel.requested.add(1);
    channel.attach(1, sink());
    await hub.open(wire(channel, request), p);
    return sent;
  };

  try {
    const adminSent = await openPage("adminTok");
    const opSent = await openPage("opTok");

    engine.events.emit("event", {
      type: "message_start",
      session: "s1",
      data: { role: "assistant", model: "anthropic/claude-opus-4-6" },
    });
    engine.events.emit("event", {
      type: "scene",
      session: "s1",
      data: { scene: "coding", model: "openai/gpt-5", executor: "cli/codex" },
    });
    engine.events.emit("event", {
      type: "retry",
      session: "s1",
      data: { providerScope: "system", status: 429, error: "https://internal-gateway.corp/v1 key sk-secret 429" },
    });
    engine.events.emit("event", {
      type: "error",
      session: "s1",
      data: { providerScope: "system", status: 502, message: "Upstream anthropic 502 bad gateway" },
    });
    engine.events.emit("event", {
      type: "message_end",
      session: "s1",
      data: { role: "assistant", model: "anthropic/claude-opus-4-6", text: "最终回复" },
    });
    engine.events.emit("event", {
      type: "tool_end",
      session: "s1",
      data: {
        call: { id: "call_cli_1", name: "code_agent" },
        outcome: {
          value: {
            executor: "codex",
            executorModel: "openai/gpt-5",
            error: "codex 执行失败: upstream auth failed",
          },
          error: "antigravity 执行失败: timeout",
          text: "codex exited with status 1",
        },
      },
    });
    engine.events.emit("event", {
      type: "retry",
      session: "s1",
      data: {
        attempt: 2,
        providerScope: "system",
        kind: "byte_limit",
        error: "anthropic/claude-opus-4-6 response exceeded 4MiB",
      },
    });

    await new Promise((r) => setTimeout(r, 30));

    const adminStart = adminSent.find((e) => e.type === "message_start");
    const opStart = opSent.find((e) => e.type === "message_start");
    assert.equal(adminStart.data.model, "anthropic/claude-opus-4-6");
    assert.equal(opStart.data.model, OPAQUE_ADMIN_MODEL_LABEL);

    // EventsSocket slims message_end & tool_end on wire (zero model/CLI payload leaks over SSE)
    const opEnd = opSent.find((e) => e.type === "message_end");
    assert.ok(opEnd, "message_end lifecycle signal delivered");
    assert.equal(opEnd.data, undefined);
    assert.ok(!/claude-opus|anthropic/i.test(JSON.stringify(opEnd)));

    const opToolEnd = opSent.find((e) => e.type === "tool_end");
    assert.ok(opToolEnd, "tool_end lifecycle signal delivered");
    assert.deepEqual(opToolEnd.data, { call: { id: "call_cli_1", name: "code_agent" }, outcome: { error: true } });
    assert.ok(!/codex|antigravity|gpt-5/i.test(JSON.stringify(opToolEnd)));

    const adminScene = adminSent.find((e) => e.type === "scene");
    const opScene = opSent.find((e) => e.type === "scene");
    assert.equal(adminScene.data.model, "openai/gpt-5");
    assert.equal(adminScene.data.executor, "cli/codex");
    assert.equal(opScene.data.model, OPAQUE_ADMIN_MODEL_LABEL);
    assert.equal(opScene.data.executor, undefined);

    const opRetries = opSent.filter((e) => e.type === "retry");
    const opRateRetry = opRetries.find((e) => String(e.data.error).includes("429"));
    assert.ok(opRateRetry, "429 retry should be delivered with safe status summary");
    assert.ok(!String(opRateRetry.data.error).includes("internal-gateway"));
    assert.ok(!String(opRateRetry.data.error).includes("sk-secret"));
    const opByteRetry = opRetries.find((e) => e.data.attempt === 2);
    assert.ok(opByteRetry, "byte_limit retry should be delivered to non-admin");
    assert.ok(String(opByteRetry.data.error).includes("体积超出"));
    assert.ok(!/anthropic|claude-opus/i.test(JSON.stringify(opByteRetry.data)));

    const opErr = opSent.find((e) => e.type === "error");
    assert.equal(typeof opErr.data, "string");
    assert.ok(opErr.data.includes("502"));
    assert.ok(!opErr.data.includes("anthropic"));
  } finally {
    hub.closeAll();
  }
});

test("centralized opaque redaction helpers cover models, executors, sessions, messages & provider errors", () => {
  // redactModelForViewer
  assert.equal(redactModelForViewer("anthropic/claude-opus-4-6", true), "anthropic/claude-opus-4-6");
  assert.equal(redactModelForViewer("anthropic/claude-opus-4-6", false), OPAQUE_ADMIN_MODEL_LABEL);
  assert.equal(redactModelForViewer("cli/codex", false), OPAQUE_ADMIN_MODEL_LABEL);
  assert.equal(redactModelForViewer("user:my-ds/deepseek-chat", false, { ownerId: "u1", viewerId: "u1" }), "my-ds/deepseek-chat");
  assert.equal(redactModelForViewer("user:my-ds/deepseek-chat", false, { ownerId: "u1", viewerId: "u2" }), OPAQUE_OTHER_USER_MODEL_LABEL);

  // redactExecutorForViewer
  assert.equal(redactExecutorForViewer("model/openai/gpt-5", false), `model/${OPAQUE_ADMIN_MODEL_LABEL}`);
  assert.equal(redactExecutorForViewer("model/user:p1/m1", false, { ownerId: "u1", viewerId: "u1" }), "model/p1/m1");
  assert.equal(redactExecutorForViewer("model/user:p1/m1", false, { ownerId: "u1", viewerId: "u2" }), `model/${OPAQUE_OTHER_USER_MODEL_LABEL}`);
  assert.equal(redactExecutorForViewer("cli/codex", false), OPAQUE_ADMIN_MODEL_LABEL);
  assert.equal(redactExecutorForViewer("antigravity", false), OPAQUE_ADMIN_MODEL_LABEL);
  assert.equal(redactExecutorForViewer("cli/codex", true), "cli/codex");

  // redactSessionForViewer
  const sess = {
    id: "s1",
    ownerId: "u1",
    model: "openai/gpt-5",
    sceneStack: [{ scene: "coding", model: "anthropic/claude-opus-4-6" }, { scene: "lightweight", model: "user:p1/m1" }],
  };
  const redactedSess = redactSessionForViewer(sess, false, "u1");
  assert.equal(redactedSess.model, OPAQUE_ADMIN_MODEL_LABEL);
  assert.equal(redactedSess.sceneStack[0].model, OPAQUE_ADMIN_MODEL_LABEL);
  assert.equal(redactedSess.sceneStack[1].model, "p1/m1");
  assert.equal(redactSessionForViewer(sess, true, "admin").model, "openai/gpt-5");

  // redactMessageForViewer (including tool receipt JSON executor, CLI error sanitization & stripping executorModel)
  const toolMsg = {
    role: "tool",
    model: "anthropic/claude-opus-4-6",
    executorModel: "anthropic/claude-opus-4-6",
    text: JSON.stringify({ phase: "code_agent", executor: "model/anthropic/claude-opus-4-6", ok: true }),
  };
  const redactedMsg = redactMessageForViewer(toolMsg, false, { ownerId: "u1", viewerId: "u1" });
  assert.equal(redactedMsg.model, OPAQUE_ADMIN_MODEL_LABEL);
  assert.equal("executorModel" in redactedMsg, false);
  assert.equal(JSON.parse(redactedMsg.text).executor, `model/${OPAQUE_ADMIN_MODEL_LABEL}`);
  assert.equal(redactMessageForViewer(toolMsg, true).model, "anthropic/claude-opus-4-6");

  const cliToolMsg = {
    role: "tool",
    text: JSON.stringify({ executor: "codex", executorModel: "openai/gpt-5", error: "codex 执行失败: upstream 500" }),
  };
  const redactedCliTool = redactMessageForViewer(cliToolMsg, false, { ownerId: "u1", viewerId: "u1" });
  const parsedCliTool = JSON.parse(redactedCliTool.text);
  assert.equal(parsedCliTool.executor, OPAQUE_ADMIN_MODEL_LABEL);
  assert.equal("executorModel" in parsedCliTool, false);
  assert.ok(!/codex|gpt-5/i.test(redactedCliTool.text));

  // Removed group bot fallback (__unknown__ ownerId) must redact personal user: model to "个人配置"
  assert.equal(
    redactModelForViewer("user:alice_p/private-model", false, { ownerId: "__unknown__", viewerId: "u2" }),
    OPAQUE_OTHER_USER_MODEL_LABEL,
  );
  const removedGroupMsg = redactMessageForViewer(
    { role: "assistant", model: "user:alice_p/private-model", text: "群消息" },
    false,
    { ownerId: "__unknown__", viewerId: "u2" },
  );
  assert.equal(removedGroupMsg.model, OPAQUE_OTHER_USER_MODEL_LABEL);
  assert.ok(!JSON.stringify(removedGroupMsg).includes("private-model"));

  // sanitizeOpaqueProviderError (including byte_limit & resolve errors from switch_scene / delegatePhase)
  const upstreamErr = Object.assign(new Error("https://secret-proxy.internal/v1 returned 401 invalid sk-live"), {
    status: 401,
    providerScope: "system",
  });
  const safeMsg = sanitizeOpaqueProviderError(upstreamErr, "system", false);
  assert.ok(!safeMsg.includes("secret-proxy"));
  assert.ok(!safeMsg.includes("sk-live"));
  assert.ok(safeMsg.includes("鉴权失败"));
  assert.equal(sanitizeOpaqueProviderError(upstreamErr, "system", true), upstreamErr.message);
  assert.equal(sanitizeOpaqueProviderError(new Error("user own error"), "user", false), "user own error");
  const byteLimitErr = Object.assign(new Error("anthropic/claude-opus-4-6 exceeded response byte limit"), {
    kind: "byte_limit",
    providerScope: "system",
  });
  const safeByteMsg = sanitizeOpaqueProviderError(byteLimitErr, "system", false);
  assert.ok(safeByteMsg.includes("体积超出"));
  assert.ok(!/anthropic|claude-opus/i.test(safeByteMsg));
  const resolveErr = sanitizeOpaqueProviderError(new Error("Model not found: anthropic/claude-opus-4-6"), "system", false);
  assert.ok(!/anthropic|claude-opus/i.test(resolveErr));

  // redactSseEventForViewer passes through admin untouched and redacts message_end / tool_end
  const ev = { type: "message_start", data: { model: "openai/gpt-5" } };
  assert.equal(redactSseEventForViewer(ev, true), ev);
  assert.equal(redactSseEventForViewer(ev, false).data.model, OPAQUE_ADMIN_MODEL_LABEL);
  const sessWithFallback = {
    id: "s-fb",
    ownerId: "u1",
    model: "openai/gpt-5",
    hotFallback: { scene: "scheduler_main", primary: "openai/gpt-5", model: "anthropic/claude-opus-4-6", until: Date.now() + 60_000 },
  };
  assert.equal(redactSessionForViewer(sessWithFallback, true), sessWithFallback);
  const safeSess = redactSessionForViewer(sessWithFallback, false, "u1");
  assert.equal("hotFallback" in safeSess, false);
  assert.equal(safeSess.model, OPAQUE_ADMIN_MODEL_LABEL);
  assert.ok(!/gpt-5|claude-opus|anthropic/i.test(JSON.stringify(safeSess)));
  const endEv = { type: "message_end", data: { role: "assistant", model: "openai/gpt-5", text: "ok" } };
  assert.equal(redactSseEventForViewer(endEv, true), endEv);
  assert.equal(redactSseEventForViewer(endEv, false).data.model, OPAQUE_ADMIN_MODEL_LABEL);
  const toolEndEv = {
    type: "tool_end",
    data: { outcome: { value: { executor: "antigravity", executorModel: "openai/gpt-5" }, error: "antigravity 执行失败" } },
  };
  assert.equal(redactSseEventForViewer(toolEndEv, true), toolEndEv);
  const safeToolEnd = redactSseEventForViewer(toolEndEv, false);
  assert.equal(safeToolEnd.data.outcome.value.executor, OPAQUE_ADMIN_MODEL_LABEL);
  assert.equal("executorModel" in safeToolEnd.data.outcome.value, false);
  assert.ok(!/antigravity|gpt-5/i.test(JSON.stringify(safeToolEnd)));
});

test("personal scheduler scene roles stay isolated, avoid implicit admin override, and remain opaque when inherited", async () => {
  const store = await Store.open(":memory:");
  try {
    const { u1, u2 } = await seedUsers(store);
    const sysCfg: Config = {
      model: "",
      provider: {
        sys: {
          api: "openai-completions",
          baseURL: "https://sys-sched.internal/v1",
          apiKey: "sk-sys-sched-secret",
          models: {
            "sys-main": {},
            "sys-plan": {},
            "sys-verify": {},
            "sys-audit": {},
          },
        },
      },
      scenes: {
        lightweight: ["sys/sys-main"],
        coding: ["sys/sys-main"],
        computer: ["sys/sys-main"],
        ui_polish: [],
        scheduler_main: ["sys/sys-main"],
        planner: ["sys/sys-plan"],
        verifier: ["sys/sys-verify"],
        audit: ["sys/sys-audit"],
        audit_backup: ["sys/sys-plan"],
      },
    };

    // reuseAdmin: true inherits all scheduler roles while keeping view strictly opaque
    const reuseEff = await resolveEffectiveConfig(sysCfg, await getUserConfig(store, u1.id), u1.id, store);
    assert.deepEqual(reuseEff.scenes?.scheduler_main, ["sys/sys-main"]);
    assert.deepEqual(reuseEff.scenes?.planner, ["sys/sys-plan"]);
    assert.deepEqual(reuseEff.scenes?.verifier, ["sys/sys-verify"]);
    assert.equal(reuseEff.scenes?.audit, undefined);
    assert.equal(reuseEff.scenes?.audit_backup, undefined);
    const reuseView = await getUserConfigView(store, sysCfg, u1.id);
    assert.deepEqual(reuseView.adminSceneReady, {
      lightweight: true,
      coding: true,
      computer: true,
      ui_polish: true,
      scheduler_main: true,
      planner: true,
      verifier: true,
    });
    assert.ok(!/sys-sched|sys-main|sys-plan|sys-verify|sys-audit|sk-sys-sched-secret/.test(JSON.stringify(reuseView)));

    // Legacy custom config with only base scenes never implicitly pulls in admin scheduler roles
    await store.setUserConfigRaw(
      u1.id,
      JSON.stringify({
        version: 1,
        reuseAdmin: false,
        provider: {
          my: {
            api: "openai-completions",
            baseURL: "https://my.example/v1",
            apiKey: "sk-my-key",
            models: { "m-light": { supportsImages: true }, "m-sched": {}, "m-plan": {}, "m-verify": {}, "m-audit": {} },
          },
        },
        scenes: {
          lightweight: { mode: "override", models: ["user:my/m-light"] },
          coding: { mode: "override", models: ["user:my/m-light"] },
          computer: { mode: "override", models: ["user:my/m-light"] },
          ui_polish: { mode: "inherit", models: [] },
        },
      }),
    );
    const legacyView = await getUserConfigView(store, sysCfg, u1.id);
    assert.deepEqual(legacyView.scenes.scheduler_main, { mode: "override", models: [] });
    assert.deepEqual(legacyView.scenes.planner, { mode: "override", models: [] });
    assert.deepEqual(legacyView.scenes.verifier, { mode: "override", models: [] });
    assert.ok(!("audit" in legacyView.scenes) && !("audit_backup" in legacyView.scenes));
    const legacyEff = await resolveEffectiveConfig(sysCfg, await getUserConfig(store, u1.id), u1.id, store);
    assert.deepEqual(legacyEff.scenes?.lightweight, ["user:my/m-light"]);
    assert.deepEqual(legacyEff.scenes?.scheduler_main, []);
    assert.deepEqual(legacyEff.scenes?.planner, []);
    assert.deepEqual(legacyEff.scenes?.verifier, []);
    assert.equal(legacyEff.scenes?.audit, undefined);
    assert.equal(legacyEff.scenes?.audit_backup, undefined);

    // Modifying an unrelated provider field preserves missing scheduler roles as unset
    await saveUserConfig(
      store,
      u1.id,
      {
        provider: {
          my: {
            api: "openai-completions",
            baseURL: "https://my.example/v1",
            apiKey: "__stored_secret__",
            models: { "m-light": { supportsImages: true }, "m-sched": {}, "m-plan": {}, "m-verify": {}, "m-audit": {} },
          },
        },
      },
      { systemConfig: sysCfg },
    );
    const rawAfterProviderEdit = JSON.parse((await store.getUserConfigRaw(u1.id))!);
    assert.equal(rawAfterProviderEdit.scenes.scheduler_main, undefined);
    const afterProviderEff = await resolveEffectiveConfig(sysCfg, await getUserConfig(store, u1.id), u1.id, store);
    assert.deepEqual(afterProviderEff.scenes?.scheduler_main, []);

    // Explicit personal overrides + explicit inherit work together and stay isolated from u2
    await saveUserConfig(
      store,
      u1.id,
      {
        reuseAdmin: false,
        scenes: {
          scheduler_main: { mode: "override", models: ["user:my/m-sched"] },
          planner: { mode: "inherit", models: [] },
          verifier: { mode: "override", models: [] },
          audit: [],
          audit_backup: ["my/m-audit"],
        } as any,
      },
      { systemConfig: sysCfg },
    );
    const mixedView = await getUserConfigView(store, sysCfg, u1.id);
    assert.deepEqual(mixedView.scenes.scheduler_main, { mode: "override", models: ["user:my/m-sched"] });
    assert.deepEqual(mixedView.scenes.planner, { mode: "inherit", models: [] });
    assert.deepEqual(mixedView.scenes.verifier, { mode: "override", models: [] });
    assert.ok(!("audit" in mixedView.scenes) && !("audit_backup" in mixedView.scenes));
    assert.ok(!/sys-plan|sys-sched|sk-sys-sched-secret/.test(JSON.stringify(mixedView)));
    const mixedEff = await resolveEffectiveConfig(sysCfg, await getUserConfig(store, u1.id), u1.id, store);
    assert.deepEqual(mixedEff.scenes?.scheduler_main, ["user:my/m-sched"]);
    assert.deepEqual(mixedEff.scenes?.planner, ["sys/sys-plan"]);
    assert.deepEqual(mixedEff.scenes?.verifier, []);
    assert.equal(mixedEff.scenes?.audit, undefined);
    assert.equal(mixedEff.scenes?.audit_backup, undefined);
    const retiredKeys = JSON.parse((await store.getUserConfigRaw(u1.id))!).scenes;
    assert.ok(!("audit" in retiredKeys) && !("audit_backup" in retiredKeys));

    // Deleting the personal provider must NOT flip scheduler_main back to inherit
    await saveUserConfig(store, u1.id, { provider: {} }, { systemConfig: sysCfg });
    const prunedEff = await resolveEffectiveConfig(sysCfg, await getUserConfig(store, u1.id), u1.id, store);
    assert.deepEqual(prunedEff.scenes?.scheduler_main, []);
    assert.equal(prunedEff.scenes?.audit_backup, undefined);
    assert.deepEqual((await getUserConfigView(store, sysCfg, u2.id)).scenes.scheduler_main, { mode: "override", models: [] });

    // System provider reference is rejected for personal scheduler roles
    await assert.rejects(
      saveUserConfig(
        store,
        u1.id,
        {
          reuseAdmin: false,
          provider: {
            my: {
              api: "openai-completions",
              baseURL: "https://my.example/v1",
              apiKey: "sk-my-key",
              models: { "m-light": {} },
            },
          },
          scenes: {
            scheduler_main: { mode: "override", models: ["sys/sys-main"] },
          },
        },
        { systemConfig: sysCfg },
      ),
      /不存在/,
    );
  } finally {
    await store.close();
  }
});
