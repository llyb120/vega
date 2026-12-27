import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strToU8, zipSync } from "fflate";
import { createApp, toNodeListener } from "h3";
import { OPAQUE_ADMIN_MODEL_LABEL, OPAQUE_OTHER_USER_MODEL_LABEL } from "../shared/user-config";
import { initialize } from "../server/core/application";
import authMiddleware from "../server/middleware/auth";
import apiHandler from "../server/routes/api/[...path]";
import { Tools } from "../server/core/tools";
import { resolveModel } from "../server/core/config";

type SessionClient = {
  id: string;
  username: string;
  cookie: string;
  csrf: string;
  get: (path: string) => Promise<{ status: number; body: any }>;
  post: (path: string, data?: any) => Promise<{ status: number; body: any }>;
};

test("E2E HTTP & Engine integration: Feature 1 (Bot Limits), Feature 2 (Opaque Reuse), Feature 3 (One-Click Bot Copy)", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "vega-v1-e2e-"));
  const dbPath = join(dir, "test.db");
  const wsRoot = join(dir, "workspace");
  await mkdir(wsRoot, { recursive: true });
  const setupToken = "setup-token-v1-e2e-integration-123456";

  const prevEnv = {
    VEGA_DB: process.env.VEGA_DB,
    VEGA_TOKEN: process.env.VEGA_TOKEN,
    VEGA_WORKSPACE_ROOT: process.env.VEGA_WORKSPACE_ROOT,
    VEGA_CHROMIUM_EXTERNAL: process.env.VEGA_CHROMIUM_EXTERNAL,
    VEGA_PUBLIC_URL: process.env.VEGA_PUBLIC_URL,
  };
  process.env.VEGA_DB = dbPath;
  process.env.VEGA_TOKEN = setupToken;
  process.env.VEGA_WORKSPACE_ROOT = wsRoot;
  process.env.VEGA_CHROMIUM_EXTERNAL = "1";

  const h3App = createApp();
  h3App.use(authMiddleware);
  h3App.use("/api", apiHandler);
  const server = createServer(toNodeListener(h3App));
  await new Promise<void>((yes) => server.listen(0, "127.0.0.1", yes));
  const origin = `http://127.0.0.1:${(server.address() as any).port}`;
  process.env.VEGA_PUBLIC_URL = origin;

  const instance = await initialize("", "");
  instance.engine.employee.closed = true;
  // Seed fresh models.dev cache so Catalog never attempts outbound network calls during tests.
  await instance.store.put("models.dev", { at: Date.now(), data: {} });

  t.after(async () => {
    await new Promise<void>((yes) => server.close(() => yes()));
    instance.eventsSocket.closeAll();
    instance.clientSockets.closeAll();
    await instance.engine.close();
    await instance.store.close();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(dir, { recursive: true, force: true });
  });

  function makeClient(id: string, username: string, cookie: string, csrf: string): SessionClient {
    const req = async (path: string, method: "GET" | "POST", data?: any) => {
      const res = await fetch(`${origin}/api${path}`, {
        method,
        headers: {
          Cookie: cookie,
          Origin: origin,
          ...(method === "POST" ? { "X-CSRF-Token": csrf, "Content-Type": "application/json" } : {}),
        },
        body: method === "POST" ? JSON.stringify(data ?? {}) : undefined,
      });
      let body: any = null;
      try {
        body = await res.json();
      } catch {
        body = null;
      }
      return { status: res.status, body };
    };
    return {
      id,
      username,
      cookie,
      csrf,
      get: (p) => req(p, "GET"),
      post: (p, d) => req(p, "POST", d),
    };
  }

  async function loginAs(username: string, password: string): Promise<SessionClient> {
    const res = await fetch(`${origin}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify({ username, password }),
    });
    assert.equal(res.status, 200, `login failed for ${username}`);
    const cookie = res.headers.get("set-cookie")!.split(";")[0]!;
    const json = (await res.json()) as any;
    return makeClient(json.user.id, json.user.username, cookie, json.csrfToken);
  }

  // Setup admin + create alice (operator), bob (operator), reader (viewer)
  const setupRes = await fetch(`${origin}/api/auth/setup`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ setupToken, username: "admin", password: "admin-password-1234" }),
  });
  assert.equal(setupRes.status, 200, await setupRes.clone().text());
  const adminJson = (await setupRes.json()) as any;
  const admin = makeClient(adminJson.user.id, "admin", setupRes.headers.get("set-cookie")!.split(";")[0]!, adminJson.csrfToken);

  assert.equal((await admin.post("/users", { username: "alice", password: "alice-password-1234", role: "operator" })).status, 200);
  assert.equal((await admin.post("/users", { username: "bob", password: "bob-password-1234", role: "operator" })).status, 200);
  assert.equal((await admin.post("/users", { username: "reader", password: "reader-password-1234", role: "viewer" })).status, 200);

  const alice = await loginAs("alice", "alice-password-1234");
  const bob = await loginAs("bob", "bob-password-1234");
  const reader = await loginAs("reader", "reader-password-1234");

  // =========================================================================
  // FEATURE 1: Bot Creation Limits, Permissions, ensureOwned No-Resurrection
  // =========================================================================
  let aliceBot1Id = "";
  await t.test("Feature 1: bot-policy, bot-limits without session revoke, ensureOwned no-resurrection & admin reclaim", async () => {
    assert.equal((await alice.get("/bot-policy")).status, 403, "operator cannot read admin bot-policy");
    assert.equal((await alice.post("/bot-policy", { botCreatePolicy: "admins_only" })).status, 403);

    const initPolicy = await admin.get("/bot-policy");
    assert.equal(initPolicy.status, 200);
    assert.equal(initPolicy.body.botCreatePolicy, "all_members");
    assert.equal(initPolicy.body.defaultMaxBotsPerUser, null);

    // Set defaultMaxBotsPerUser = 1
    const setCap = await admin.post("/bot-policy", { defaultMaxBotsPerUser: 1, autoCreateDefaultBot: true });
    assert.equal(setCap.status, 200);
    assert.equal(setCap.body.defaultMaxBotsPerUser, 1);

    // Alice's first bootstrap auto-provisions 1 bot (hitting 1/1 cap)
    const aliceBoot1 = await alice.get("/auth/me?bootstrap=1");
    assert.equal(aliceBoot1.status, 200);
    assert.equal(aliceBoot1.body.employees.length, 1);
    const firstBotId = aliceBoot1.body.employees[0].id;
    // Note: botCreation MUST reflect the newly auto-provisioned bot (used=1, canCreate=false)!
    assert.equal(aliceBoot1.body.botCreation.used, 1, "botCreation on first bootstrap must be computed AFTER ensureOwned");
    assert.equal(aliceBoot1.body.botCreation.limit, 1);
    assert.equal(aliceBoot1.body.botCreation.canCreate, false);
    assert.equal(aliceBoot1.body.botCreation.reason, "user_quota_full");

    // Creating a 2nd bot fails with 409 USER_BOT_QUOTA_EXCEEDED + snapshot
    const overQuota = await alice.post("/employees", { name: "超额市民" });
    assert.equal(overQuota.status, 409);
    assert.equal(overQuota.body?.data?.code, "USER_BOT_QUOTA_EXCEEDED");

    // Alice deletes her ONLY bot (last-bot guard removed) -> next bootstrap does NOT resurrect!
    const delLast = await alice.post(`/employees/${firstBotId}/delete?confirmed=true`);
    assert.equal(delLast.status, 200);
    const aliceBootAfterDel = await alice.get("/auth/me?bootstrap=1");
    assert.equal(aliceBootAfterDel.status, 200);
    assert.equal(aliceBootAfterDel.body.employees.length, 0, "ensureOwned must NOT resurrect a deleted bot");
    assert.equal(aliceBootAfterDel.body.botCreation.used, 0);
    assert.equal(aliceBootAfterDel.body.botCreation.canCreate, true);

    // Admin updates alice's bot-limits (deny + maxBots=2) WITHOUT revoking alice's active session
    const limitsRes = await admin.post(`/users/${alice.id}/bot-limits`, { canCreateBot: "deny", maxBots: 2 });
    assert.equal(limitsRes.status, 200);
    const aliceStillAuthed = await alice.get("/bootstrap");
    assert.equal(aliceStillAuthed.status, 200, "updating bot-limits must NOT revoke active session");
    assert.equal(aliceStillAuthed.body.botCreation.canCreate, false);
    assert.equal(aliceStillAuthed.body.botCreation.reason, "user_denied");

    const deniedCreate = await alice.post("/employees", { name: "被禁止创建" });
    assert.equal(deniedCreate.status, 403);
    assert.equal(deniedCreate.body?.data?.code, "BOT_CREATE_FORBIDDEN");

    // Admin inspects GET /api/users (includes botPolicy & per-user limit fields)
    const usersList = await admin.get("/users");
    assert.equal(usersList.status, 200);
    assert.equal(usersList.body.botPolicy.defaultMaxBotsPerUser, 1);
    const aliceRow = usersList.body.users.find((u: any) => u.id === alice.id);
    assert.equal(aliceRow.canCreateBotOverride, "deny");
    assert.equal(aliceRow.maxBotsOverride, 2);
    assert.equal(aliceRow.effectiveCanCreateBot, false);
    assert.equal(aliceRow.effectiveMaxBots, 2);

    // Allow alice, create 2 bots, then admin inspects metadata-only list & reclaims 1 bot
    assert.equal((await admin.post(`/users/${alice.id}/bot-limits`, { canCreateBot: "allow", maxBots: 2 })).status, 200);
    const aliceBot1 = await alice.post("/employees", { name: "爱丽丝一号", instruction: "私密指令" });
    const aliceBot2 = await alice.post("/employees", { name: "爱丽丝二号" });
    assert.equal(aliceBot1.status, 200);
    assert.equal(aliceBot2.status, 200);
    aliceBot1Id = aliceBot1.body.id;

    const adminViewAliceBots = await admin.get(`/users/${alice.id}/employees`);
    assert.equal(adminViewAliceBots.status, 200);
    assert.equal(adminViewAliceBots.body.employees.length, 2);
    assert.equal("instruction" in adminViewAliceBots.body.employees[0], false, "admin bot listing is metadata-only");
    assert.equal("memories" in adminViewAliceBots.body.employees[0], false);

    const adminReclaim = await admin.post(`/users/${alice.id}/employees/${aliceBot2.body.id}/delete?confirmed=true`);
    assert.equal(adminReclaim.status, 200);
    assert.equal((await admin.get(`/users/${alice.id}/employees`)).body.employees.length, 1);
  });

  // Ensure alice has a source bot ready for Feature 3 even if Feature 1 assertion failed earlier
  if (!aliceBot1Id) {
    await admin.post(`/users/${alice.id}/bot-limits`, { canCreateBot: "allow", maxBots: 5 });
    const fallbackBot = await alice.post("/employees", { name: "爱丽丝一号", instruction: "私密指令" });
    assert.equal(fallbackBot.status, 200);
    aliceBot1Id = fallbackBot.body.id;
  }

  // =========================================================================
  // FEATURE 2: Per-User Providers, Opaque Admin Reuse & Zero Leakage
  // =========================================================================
  await t.test("Feature 2: opaque /api/me/config, L-3/L-9/L-10/L-11/L-12/L-14 redaction & isolation", async () => {
  // Admin saves System Config with secret keys & models
  const sysSave = await admin.post("/config", {
    provider: {
      openai: {
        api: "openai-responses",
        baseURL: "https://internal-sys-llm.example/v1",
        apiKey: "sk-sys-ultra-secret-999",
        models: {
          "gpt-5": { supportsImages: true },
          "gpt-5-mini": { supportsImages: false },
        },
      },
    },
    scenes: {
      lightweight: ["openai/gpt-5-mini"],
      coding: ["openai/gpt-5"],
      computer: ["openai/gpt-5"],
      ui_polish: [],
      // An older full config payload cannot revive either retired audit scene.
      audit: ["openai/gpt-5"],
      audit_backup: ["openai/gpt-5-mini"],
    },
  });
  assert.equal(sysSave.status, 200);
  const assertNoAuditScenes = (value: any) => {
    assert.ok(value && typeof value === "object");
    assert.ok(!Object.hasOwn(value, "audit") && !Object.hasOwn(value, "audit_backup"));
  };
  assertNoAuditScenes(sysSave.body.scenes);
  assertNoAuditScenes((await instance.engine.systemConfig()).scenes);
  assertNoAuditScenes((await instance.store.get<{ scenes?: Record<string, unknown> }>("config", {})).scenes);

  // Operator allowed on static /providers/presets, strictly 403 on admin /providers/models (L-12)
  assert.equal((await alice.get("/providers/presets")).status, 200);
  assert.equal((await alice.get("/providers/models")).status, 403);
  assert.equal((await reader.post("/me/config", { reuseAdmin: true })).status, 403);

  // GET /api/me/config & GET /api/bootstrap for alice are 100% opaque
  const meCfg1 = await alice.get("/me/config");
  assert.equal(meCfg1.status, 200);
  assert.equal(meCfg1.body.reuseAdmin, true);
  assert.deepEqual(meCfg1.body.adminSceneReady, {
    lightweight: true,
    coding: true,
    computer: true,
    ui_polish: true,
    scheduler_main: false,
    planner: false,
    verifier: false,
  });
  assertNoAuditScenes(meCfg1.body.adminSceneReady);
  const meCfgStr = JSON.stringify(meCfg1.body);
  assert.ok(!meCfgStr.includes("sk-sys-ultra-secret-999"));
  assert.ok(!meCfgStr.includes("internal-sys-llm"));
  assert.ok(!meCfgStr.includes("gpt-5"));

  const aliceBoot2 = await alice.get("/bootstrap");
  const bootStr = JSON.stringify(aliceBoot2.body.config);
  assert.ok(!bootStr.includes("sk-sys-ultra-secret-999"));
  assert.ok(!bootStr.includes("gpt-5"));

  // Alice saves personal provider + coding override, lists /api/me/providers/models, then one-click reuseAdmin: true
  const meSave = await alice.post("/me/config", {
    reuseAdmin: false,
    provider: {
      "my-ds": {
        api: "openai-completions",
        baseURL: "https://api.deepseek.example/v1",
        apiKey: "sk-alice-personal-key",
        models: { "deepseek-coder": { name: "DeepSeek Coder", supportsImages: false } },
      },
    },
    scenes: {
      coding: { mode: "override", models: ["user:my-ds/deepseek-coder"] },
      lightweight: { mode: "inherit", models: [] },
      audit: { mode: "override", models: ["user:my-ds/deepseek-coder"] },
      audit_backup: { mode: "override", models: ["user:my-ds/deepseek-coder"] },
    },
  });
  assert.equal(meSave.status, 200);
  assert.equal(meSave.body.reuseAdmin, false);
  assert.equal(meSave.body.provider["my-ds"].apiKey, "__stored_secret__");
  assertNoAuditScenes(meSave.body.scenes);
  const storedPersonal = await instance.store.getUserConfigRaw(alice.id);
  assert.ok(storedPersonal);
  assertNoAuditScenes(JSON.parse(storedPersonal).scenes);

  const myModels = await alice.get("/me/providers/models");
  assert.equal(myModels.status, 200);
  assert.ok(Array.isArray(myModels.body));
  assert.ok(myModels.body.some((m: any) => m.id === "user:my-ds/deepseek-coder"));
  assert.ok(!JSON.stringify(myModels.body).includes("gpt-5"), "personal catalog must never leak admin models");

  // One-click reuseAdmin: true keeps saved personal provider & scene intact
  const oneClick = await alice.post("/me/config", { reuseAdmin: true });
  assert.equal(oneClick.status, 200);
  assert.equal(oneClick.body.reuseAdmin, true);
  assert.ok(oneClick.body.provider["my-ds"], "personal provider preserved after one-click reuse");

  // L-14: POST /api/sessions blocks non-admin from specifying system model IDs (oracle prevention)
  const oracleRes = await alice.post("/sessions", { model: "openai/gpt-5" });
  assert.ok(oracleRes.status === 400 || oracleRes.status === 403, `expected 400/403, got ${oracleRes.status}`);
  const badUserModel = await alice.post("/sessions", { model: "user:missing/x" });
  assert.ok(badUserModel.status === 400 || badUserModel.status === 403);
  const okOwnModel = await alice.post("/sessions", { model: "user:my-ds/deepseek-coder" });
  assert.equal(okOwnModel.status, 200);

  // L-3: GET /api/sessions/:id redacts BOTH fullExport and paginated responses
  const sysSess = await instance.store.newSession({
    ownerId: alice.id,
    model: "openai/gpt-5",
    scene: "coding",
  });
  sysSess.sceneStack = [{ scene: "coding", model: "openai/gpt-5" }];
  await instance.store.saveSession(sysSess);
  await instance.store.append(sysSess.id, { role: "assistant", model: "openai/gpt-5", text: "完成分析" });
  await instance.store.append(sysSess.id, {
    role: "tool",
    text: JSON.stringify({ phase: "code_agent", executor: "model/openai/gpt-5", ok: true }),
  });

  for (const qs of ["", "?limit=10"]) {
    const sessRes = await alice.get(`/sessions/${sysSess.id}${qs}`);
    assert.equal(sessRes.status, 200);
    assert.equal(sessRes.body.session.model, OPAQUE_ADMIN_MODEL_LABEL);
    assert.equal(sessRes.body.session.sceneStack[0].model, OPAQUE_ADMIN_MODEL_LABEL);
    assert.equal(sessRes.body.messages[0].model, OPAQUE_ADMIN_MODEL_LABEL);
    assert.equal(JSON.parse(sessRes.body.messages[1].text).executor, `model/${OPAQUE_ADMIN_MODEL_LABEL}`);
    assert.ok(!JSON.stringify(sessRes.body).includes("gpt-5"), `session response (${qs || "fullExport"}) leaked admin model`);
  }

  // L-9 & L-10: Tools sqlite:config & sqlite:message/N redaction and role scoping
  const sysCfg = await instance.engine.systemConfig();
  const dummyModel = resolveModel(sysCfg, "openai/gpt-5");
  const aliceTools = await Tools.create(instance.engine, sysSess, sysCfg, new AbortController().signal, () => {});
  const viewerSess = await instance.store.newSession({ ownerId: reader.id });
  const viewerTools = await Tools.create(instance.engine, viewerSess, sysCfg, new AbortController().signal, () => {});
  try {
    const cfgRead = await aliceTools.read({ path: "sqlite:config" });
    assert.ok(!cfgRead.error);
    const cfgText = String(cfgRead.value?.text ?? cfgRead.text ?? "");
    assert.ok(!cfgText.includes("sk-sys-ultra-secret-999"), "sqlite:config read must never expose admin secret");
    assert.ok(!cfgText.includes("gpt-5"), "sqlite:config read must never expose admin model");
    assert.ok(cfgText.includes("adminSceneReady"));

    await assert.rejects(() => aliceTools.execute(
      {
        id: "tc-write-alice",
        name: "write",
        arguments: { path: "sqlite:config", content: JSON.stringify({ reuseAdmin: true }) },
      },
      dummyModel,
    ), /Configuration writes via chat tools are disabled/);
    const adminCfgAfterAliceWrite = await instance.engine.systemConfig();
    assert.equal(adminCfgAfterAliceWrite.provider?.openai?.apiKey, "sk-sys-ultra-secret-999");

    const msgRead = await aliceTools.read({ path: "sqlite:message/1" });
    assert.ok(!msgRead.error);
    const msgText = JSON.stringify(msgRead.value ?? msgRead.text ?? "");
    assert.ok(!msgText.includes("gpt-5"), "sqlite:message/1 must redact admin model");
    assert.ok(msgText.includes(OPAQUE_ADMIN_MODEL_LABEL), "sqlite:message/1 should replace admin model with opaque label");

    // Viewer cannot read admin secrets from sqlite:config and is blocked from writing sqlite:config
    const viewerCfgRead = await viewerTools.read({ path: "sqlite:config" });
    const viewerCfgText = String(viewerCfgRead.value?.text ?? viewerCfgRead.text ?? "");
    assert.ok(!viewerCfgText.includes("sk-sys-ultra-secret-999"));
    assert.ok(!viewerCfgText.includes("gpt-5"));
    await assert.rejects(
      () =>
        viewerTools.execute(
          {
            id: "tc-write-viewer",
            name: "write",
            arguments: { path: "sqlite:config", content: JSON.stringify({ reuseAdmin: true }) },
          },
          dummyModel,
        ),
      /Configuration writes via chat tools are disabled/,
      "viewer must be blocked from writing sqlite:config",
    );
  } finally {
    await aliceTools.close();
    await viewerTools.close();
  }

  // L-11: GET /api/usage non-admin masking vs admin byProviderScope
  await instance.store.recordTokenUsage({
    userId: alice.id,
    at: Date.now() - 1000,
    model: "openai/gpt-5",
    provider: "openai",
    providerScope: "system",
    scene: "coding",
    task: "t_sys_usage",
    input: 100,
    output: 50,
    total: 150,
    estimatedNanos: 5_000_000,
    usageComplete: true,
  });
  await instance.store.recordTokenUsage({
    userId: alice.id,
    at: Date.now(),
    model: "user:my-ds/deepseek-coder",
    provider: "my-ds",
    providerScope: "user",
    scene: "coding",
    task: "t_user_usage",
    input: 60,
    output: 40,
    total: 100,
    estimatedNanos: 2_000_000,
    usageComplete: true,
  });

  // Operator cannot view another user's usage
  assert.equal((await alice.get(`/usage?userId=${admin.id}`)).status, 403);
  const aliceUsage = await alice.get("/usage");
  assert.equal(aliceUsage.status, 200);
  const sysTaskRow = aliceUsage.body.taskPage.tasks.find((r: any) => r.task === "t_sys_usage");
  const userTaskRow = aliceUsage.body.taskPage.tasks.find((r: any) => r.task === "t_user_usage");
  assert.equal(sysTaskRow.cost.estimatedUsd, null, "non-admin system-scoped task cost must be masked");
  assert.equal(sysTaskRow.cost.reportedUsd, null);
  assert.ok(userTaskRow.cost.estimatedUsd !== null, "non-admin personal BYOK cost remains visible");

  const adminUsage = await admin.get("/usage");
  assert.equal(adminUsage.status, 200);
  assert.equal(adminUsage.body.byProviderScope.system.total, 150);
  assert.equal(adminUsage.body.byProviderScope.user.total, 100);
  const adminUserOnly = await admin.get("/usage?providerScope=user");
  assert.equal(adminUserOnly.status, 200);
  assert.equal(adminUserOnly.body.total, 100);

  // Multi-dimensional breakdown + non-admin model redaction & filter isolation
  const aliceModels = await alice.get("/usage?dimension=model");
  assert.equal(aliceModels.status, 200);
  assert.ok(Array.isArray(aliceModels.body.breakdown?.rows));
  const opaqueRow = aliceModels.body.breakdown.rows.find((r: any) => r.key === "__admin_opaque__");
  const personalRow = aliceModels.body.breakdown.rows.find((r: any) => r.key === "user:my-ds/deepseek-coder");
  assert.ok(opaqueRow, "non-admin system models must be aggregated under opaque bucket");
  assert.equal(opaqueRow.total, 150);
  assert.equal(opaqueRow.cost.estimatedUsd, null, "non-admin opaque model bucket must mask cost");
  assert.equal(aliceModels.body.breakdown.rows.some((r: any) => String(r.label || "").includes("gpt-5")), false, "admin model name must not leak to non-admin");
  assert.ok(personalRow, "non-admin personal BYOK model remains visible");
  assert.equal(personalRow.cost.estimatedUsd, 0.002);
  assert.equal(aliceModels.body.facets.models.some((m: any) => String(m.label || "").includes("gpt-5")), false);
  // Probing admin model via ?model= must not leak system rows to non-admin
  const aliceProbe = await alice.get("/usage?model=openai/gpt-5");
  assert.equal(aliceProbe.status, 200);
  assert.equal(aliceProbe.body.total, 0);

  const adminModels = await admin.get("/usage?dimension=model&sort=total");
  assert.equal(adminModels.status, 200);
  assert.ok(adminModels.body.breakdown.rows.some((r: any) => r.key === "openai/gpt-5" && r.total === 150));
  assert.ok(Array.isArray(adminModels.body.trend?.points) && adminModels.body.trend.points.length >= 1);
  const adminByScene = await admin.get("/usage?dimension=scene");
  assert.equal(adminByScene.status, 200);
  assert.ok(adminByScene.body.breakdown.rows.some((r: any) => r.key === "coding" && r.label === "代码与工程" && r.total === 250));
  const adminByGroup = await admin.get("/usage?dimension=group");
  assert.equal(adminByGroup.status, 200);
  assert.ok(adminByGroup.body.breakdown.rows.some((r: any) => r.key === "" && r.label === "非群聊"));

  // Synthetic system tasks must show descriptive labels (never falling back to deleted task),
  // and recurring schedule child runs must merge under their template title with run count.
  await instance.store.putEmployeeTask(
    "e_sched_usage",
    "tpl_usage_1",
    true,
    Date.now() - 5000,
    JSON.stringify({ id: "tpl_usage_1", title: "每日监控巡检", text: "每日监控巡检详细说明", createdAt: Date.now() - 5000, schedule: { repeat: { kind: "daily", time: "09:00" }, dueAt: Date.now() + 60000 } }),
    { hasSchedule: true, scheduleTemplateId: null },
  );
  await instance.store.putEmployeeTask(
    "e_sched_usage",
    "run_usage_1",
    false,
    Date.now() - 3000,
    JSON.stringify({ id: "run_usage_1", text: "每日监控巡检详细说明", createdAt: Date.now() - 3000, scheduleTemplateId: "tpl_usage_1", runSeq: 1 }),
    { hasSchedule: false, scheduleTemplateId: "tpl_usage_1", scheduleRunSeq: 1 },
  );
  await instance.store.putEmployeeTask(
    "e_sched_usage",
    "run_usage_2",
    false,
    Date.now() - 1000,
    JSON.stringify({ id: "run_usage_2", text: "每日监控巡检详细说明", createdAt: Date.now() - 1000, scheduleTemplateId: "tpl_usage_1", runSeq: 2 }),
    { hasSchedule: false, scheduleTemplateId: "tpl_usage_1", scheduleRunSeq: 2 },
  );
  await instance.store.recordTokenUsage({ userId: admin.id, employee: "e_sched_usage", task: "run_usage_1", at: Date.now() - 2500, model: "openai/gpt-5", input: 10, output: 5, total: 15 });
  await instance.store.recordTokenUsage({ userId: admin.id, employee: "e_sched_usage", task: "run_usage_2", at: Date.now() - 500, model: "openai/gpt-5", input: 20, output: 10, total: 30 });
  await instance.store.recordTokenUsage({ userId: admin.id, employee: "e_sched_usage", task: "__memory_audit__", at: Date.now() - 400, model: "openai/gpt-5", input: 30, output: 10, total: 40 });
  await instance.store.recordTokenUsage({ userId: "__system__", task: "__town_drama__", at: Date.now() - 300, model: "openai/gpt-5", input: 25, output: 5, total: 30 });

  const adminUsageMerged = await admin.get("/usage");
  assert.equal(adminUsageMerged.status, 200);
  const schedRow = adminUsageMerged.body.taskPage.tasks.find((r: any) => r.task === "tpl_usage_1");
  assert.ok(schedRow, "recurring runs must merge under tpl_usage_1");
  assert.equal(schedRow.text, "每日监控巡检");
  assert.equal(schedRow.isSchedule, true);
  assert.equal(schedRow.scheduleRuns, 2);
  assert.equal(schedRow.total, 45);
  assert.equal(adminUsageMerged.body.taskPage.tasks.some((r: any) => r.task === "run_usage_1" || r.task === "run_usage_2"), false);

  const auditRow = adminUsageMerged.body.taskPage.tasks.find((r: any) => r.task === "__memory_audit__");
  assert.equal(auditRow?.text, "长期记忆审计");
  assert.equal(auditRow?.systemTask, true);

  const dramaRow = adminUsageMerged.body.taskPage.tasks.find((r: any) => r.task === "__town_drama__");
  assert.equal(dramaRow?.text, "工作室剧场（NPC 台词）");
  assert.equal(dramaRow?.systemTask, true);
  assert.equal(dramaRow?.userName, "系统");

  // Removed group bot fallback: personal user: model of a bot removed from the group must redact to "个人配置" for other members
  const grp = await instance.engine.groups.create(
    { id: admin.id, role: "admin" },
    { name: "脱敏验证群", users: [bob.id], employees: [] },
  );
  const grpRecord = (await instance.engine.groups.get(grp.id))!;
  await instance.store.append(grpRecord.session, {
    role: "assistant",
    author: { kind: "employee", id: "e_removed_from_group", name: "已离群助手" },
    model: "user:alice_p/super-private-model",
    text: "历史群消息",
  });
  const bobGroupMsgs = await bob.get(`/groups/${grp.id}/messages?limit=20`);
  assert.equal(bobGroupMsgs.status, 200);
  const removedBotMsgForBob = bobGroupMsgs.body.messages.find((m: any) => m.author?.id === "e_removed_from_group");
  assert.equal(removedBotMsgForBob.model, OPAQUE_OTHER_USER_MODEL_LABEL);
  assert.ok(!JSON.stringify(bobGroupMsgs.body).includes("super-private-model"), "removed group bot model must not leak");
  const adminGroupMsgs = await admin.get(`/groups/${grp.id}/messages?limit=20`);
  assert.equal(adminGroupMsgs.status, 200);
  const removedBotMsgForAdmin = adminGroupMsgs.body.messages.find((m: any) => m.author?.id === "e_removed_from_group");
  assert.equal(removedBotMsgForAdmin.model, "user:alice_p/super-private-model");
  });

  // =========================================================================
  // FEATURE 3: One-Click Bot Copy (E2E HTTP)
  // =========================================================================
  await t.test("Feature 3: /api/employees/copy-targets, /api/employees/:id/copy, Vault exclusion & admin bypassQuota", async () => {
  assert.equal((await reader.get("/employees/copy-targets")).status, 403, "viewer cannot fetch copy targets");
  const targetsRes = await alice.get("/employees/copy-targets");
  assert.equal(targetsRes.status, 200);
  assert.deepEqual(
    targetsRes.body.users.map((u: any) => u.username),
    ["admin", "alice", "bob"],
  );

  // Seed skill, MCP, memory & Vault entry on aliceBot1
  const srcId = aliceBot1Id;
  const zipContent = Buffer.from(
    zipSync({
      "SKILL.md": strToU8("---\nname: qa-helper\ndescription: QA 技能\n---\n检查边界用例"),
      "notes.txt": strToU8("skill-asset-payload"),
    }),
  ).toString("base64");
  assert.equal(
    (await alice.post(`/employees/${srcId}/skills/upload`, { filename: "qa-helper.zip", content: zipContent })).status,
    200,
  );
  assert.equal(
    (
      await alice.post(`/employees/${srcId}/mcp`, {
        mcp: {
          internalApi: { url: "https://mcp.example/sse", headers: { Authorization: "Bearer alice-mcp-secret" } },
        },
      })
    ).status,
    200,
  );
  const srcEmp = await instance.engine.employee.for(srcId);
  await srcEmp.updateProfile((s) => {
    s.memories.push({
      id: "m_src_1",
      kind: "convention",
      claim: "所有接口变更需补齐集成测试",
      scope: "global",
      scene: "coding",
      confidence: 0.9,
      usefulness: 0.9,
      status: "active",
      links: { vaultNames: ["alice-secret-key"] },
      createdAt: Date.now(),
      updatedAt: Date.now(),
      source: "user",
      provenance: { verifiedBy: "user", taskId: "t_priv" },
    });
  });
  await instance.engine.vault.book(alice.id).save({
    name: "alice-secret-key",
    type: "token",
    condition: "Alice 私有密钥",
    content: "DO_NOT_COPY_VAULT_SECRET",
    employees: [srcId],
  });

  // Alice copies bot to Bob (Bob has 0/1 bots)
  const copyRes = await alice.post(`/employees/${srcId}/copy`, { targetUserId: bob.id });
  assert.equal(copyRes.status, 200);
  assert.equal(copyRes.body.employee.ownerId, bob.id);
  assert.equal(copyRes.body.summary.skillsCopied, 1);
  assert.equal(copyRes.body.summary.mcpCopied, 1);
  assert.deepEqual(copyRes.body.summary.mcpSecretsStripped, ["internalApi"]);
  assert.equal(copyRes.body.summary.memoriesCopied, 1);
  assert.equal(copyRes.body.summary.vaultCopied, 0);

  // Bob immediately sees copied bot with zero Vault entries
  const bobEmployees = await bob.get("/employees");
  assert.equal(bobEmployees.status, 200);
  assert.equal(bobEmployees.body.length, 1);
  assert.equal(bobEmployees.body[0].id, copyRes.body.employee.id);
  assert.deepEqual(await instance.engine.vault.book(bob.id).list(), []);

  // Bob is now at 1/1 quota: Admin copies admin's bot -> 409 without bypassQuota, 200 with bypassQuota: true!
  const adminBot = await admin.post("/employees", { name: "管理员样板" });
  assert.equal(adminBot.status, 200);
  const adminCopyFull = await admin.post(`/employees/${adminBot.body.id}/copy`, { targetUserId: bob.id });
  assert.equal(adminCopyFull.status, 409);
  assert.equal(adminCopyFull.body?.data?.code, "USER_BOT_QUOTA_EXCEEDED");

  const adminCopyBypass = await admin.post(`/employees/${adminBot.body.id}/copy`, {
    targetUserId: bob.id,
    bypassQuota: true,
  });
  assert.equal(adminCopyBypass.status, 200);
  assert.equal(adminCopyBypass.body.employee.ownerId, bob.id);
  });

  // =========================================================================
  // FEATURE 4: New Scheduler Settings, Profile Visibility & Artifacts API
  // =========================================================================
  await t.test("Feature 4: continuous artifacts, legacy settings payloads and owner isolation", async () => {
    const botId = aliceBot1Id;
    // Old clients see the capability immediately, without enabling the separate experiment
    const aliceProfile0 = await alice.get(`/employees/${botId}`);
    assert.equal(aliceProfile0.status, 200);
    assert.equal(aliceProfile0.body.useNewScheduler, true);
    assert.equal(aliceProfile0.body.experimentalAlignment, true);
    assert(!Object.hasOwn(aliceProfile0.body, "experimentalProgressiveQuery"));
    const retiredSettings = ["deliveryReviewEnabled", "deliveryReviewMode", "experimentalCausalChain"];
    const assertRetiredSettingsAbsent = (profile: any) => {
      assert.ok(profile && typeof profile === "object");
      for (const field of retiredSettings) assert.ok(!Object.hasOwn(profile, field), field + " must not revive");
    };
    assertRetiredSettingsAbsent(aliceProfile0.body);
    assert.equal((await alice.post(`/employees/${botId}/control`, { action: "stop", deliveryReviewEnabled: false })).status, 403);
    assert.equal((await alice.post(`/employees/${botId}/control`, { action: "settings", deliveryReviewEnabled: false })).status, 410);
    assertRetiredSettingsAbsent((await alice.get(`/employees/${botId}`)).body);
    assert.equal((await alice.post(`/employees/${botId}/control`, { action: "stop", experimentalAlignment: true })).status, 403);
    assert.equal((await bob.get(`/employees/${botId}`)).status, 404);
    assert.equal((await admin.get(`/employees/${botId}`)).status, 404);

    // Non-settings action carrying useNewScheduler is rejected
    const badAction = await alice.post(`/employees/${botId}/control`, { action: "stop", useNewScheduler: true });
    assert.equal(badAction.status, 403);

    // Viewer and non-owner cannot toggle
    const viewerToggle = await reader.post(`/employees/${botId}/control`, { action: "settings", useNewScheduler: true });
    assert.equal(viewerToggle.status, 403);
    const bobToggle = await bob.post(`/employees/${botId}/control`, { action: "settings", useNewScheduler: true });
    assert.equal(bobToggle.status, 404);
    const adminToggle = await admin.post(`/employees/${botId}/control`, { action: "settings", useNewScheduler: true });
    assert.equal(adminToggle.status, 404);

    // No opt-in needed
    const artifactsOff = await alice.get(`/employees/${botId}/tasks/nonexistent-task/artifacts`);
    assert.equal(artifactsOff.status, 404);

    // Owner can save old settings without changing the scheduler
    const enableRes = await alice.post(`/employees/${botId}/control`, { action: "settings", useNewScheduler: true });
    assert.equal(enableRes.status, 200);
    const aliceProfileOn = await alice.get(`/employees/${botId}`);
    assert.equal(aliceProfileOn.status, 200);
    assert.equal(aliceProfileOn.body.useNewScheduler, true);
    assert.equal(aliceProfileOn.body.experimentalAlignment, true);
    assertRetiredSettingsAbsent(aliceProfileOn.body);
    // Stale settings may not revive a separate reviewer or partly persist other edits.
    for (const payload of [{ deliveryReviewEnabled: true }, { deliveryReviewMode: "strict" }, { deliveryReviewMode: "off" }, { experimentalCausalChain: true }]) {
      assert.equal((await alice.post(`/employees/${botId}/control`, { action: "settings", name: "retired-settings-must-not-save", ...payload })).status, 410);
    }
    const afterRejectedSettings = (await alice.get(`/employees/${botId}`)).body;
    assertRetiredSettingsAbsent(afterRejectedSettings);
    assert.equal(afterRejectedSettings.name, aliceProfileOn.body.name);
    const storedProfile = await instance.store.object<Record<string, unknown>>("employee",botId);
    assertRetiredSettingsAbsent(storedProfile);
    assert.equal((await alice.post(`/employees/${botId}/control`, { action: "settings", experimentalAlignment: false })).status, 200);
    assert.equal((await alice.get(`/employees/${botId}`)).body.experimentalAlignment, false);
    assert.equal((await instance.store.object<Record<string, unknown>>("employee",botId))!.experimentalAlignment, false);
    assert.equal((await alice.post(`/employees/${botId}/control`, { action: "settings", useNewScheduler: false })).status, 200);
    assert.equal((await alice.get(`/employees/${botId}`)).body.experimentalAlignment, false);
    assert.equal((await alice.post(`/employees/${botId}/control`, { action: "settings", experimentalAlignment: true })).status, 200);
    assert.equal((await alice.get(`/employees/${botId}`)).body.experimentalAlignment, true);
    assert.equal((await reader.post(`/employees/${botId}/control`, { action: "settings", experimentalAlignment: true })).status, 403);
    assert.equal((await alice.post(`/employees/${botId}/control`, { action: "stop", experimentalProgressiveQuery: true })).status, 403);
    assert.equal((await reader.post(`/employees/${botId}/control`, { action: "settings", experimentalProgressiveQuery: true })).status, 403);
    assert.equal((await alice.post(`/employees/${botId}/control`, { action: "settings", experimentalProgressiveQuery: true })).status, 200);
    assert(!Object.hasOwn((await alice.get(`/employees/${botId}`)).body, "experimentalProgressiveQuery"));
    assert.equal((await alice.post(`/employees/${botId}/control`, { action: "settings", experimentalProgressiveQuery: false })).status, 200);
    assert(!Object.hasOwn((await alice.get(`/employees/${botId}`)).body, "experimentalProgressiveQuery"));

    const artifactsOn = await alice.get(`/employees/${botId}/tasks/nonexistent-task/artifacts`);
    assert.equal(artifactsOn.status, 404);
    assert.equal((await bob.get(`/employees/${botId}/tasks/nonexistent-task/artifacts`)).status, 404);
    assert.equal((await admin.get(`/employees/${botId}/tasks/nonexistent-task/artifacts`)).status, 404);

    // Seed a real continuous delivery task for Alice and confirm GET artifacts succeeds
    const taskId = "op-cont-task-1";
    const now = Date.now();
    const sess = await instance.store.newSession({ title: "op-cont", cwd: process.cwd(), taskId, employeeId: botId, ownerId: alice.id, asyncCoordinator: true });
    await instance.store.putEmployeeTask(
      botId,
      taskId,
      false,
      now,
      JSON.stringify({
        id: taskId, employee: botId, status: "done", text: "测试产物", result: "ok", summary: "ok",
        createdAt: now, finishedAt: now, workSession: sess.id, continuousDelivery: true, deliveredThroughSeq: 1,
      }),
      { status: "done" },
    );
    const ownArtifacts = await alice.get(`/employees/${botId}/tasks/${taskId}/artifacts`);
    assert.equal(ownArtifacts.status, 200);
    assert.ok(Array.isArray(ownArtifacts.body.stages));

    // An old client cannot disable the scheduler, lose alignment or hide published artifacts
    const disableRes = await alice.post(`/employees/${botId}/control`, { action: "settings", useNewScheduler: false });
    assert.equal(disableRes.status, 200);
    const saved = (await alice.get(`/employees/${botId}`)).body;
    assert.equal(saved.useNewScheduler, true);
    assert.equal(saved.experimentalAlignment, true);
    assert.equal((await alice.get(`/employees/${botId}/tasks/${taskId}/artifacts`)).status, 200);

    // Operator demoted to viewer cannot see or mutate useNewScheduler or read continuous artifacts even while enabled
    assert.equal((await alice.post(`/employees/${botId}/control`, { action: "settings", useNewScheduler: true })).status, 200);
    await instance.store.run("UPDATE web_users SET role='viewer' WHERE id=?", alice.id);
    const viewerOwnedProfile = await alice.get(`/employees/${botId}`);
    assert.equal(viewerOwnedProfile.status, 200);
    assert.equal(viewerOwnedProfile.body.canManage, false);
    assert.equal("useNewScheduler" in viewerOwnedProfile.body, false);
    assert.equal("experimentalAlignment" in viewerOwnedProfile.body, false);
    assert.equal("experimentalProgressiveQuery" in viewerOwnedProfile.body, false);
    assertRetiredSettingsAbsent(viewerOwnedProfile.body);
    assert.equal((await alice.post(`/employees/${botId}/control`, { action: "settings", deliveryReviewEnabled: false })).status, 403);
    assert.equal((await alice.post(`/employees/${botId}/control`, { action: "settings", useNewScheduler: true })).status, 403);
    assert.equal((await alice.get(`/employees/${botId}/tasks/${taskId}/artifacts`)).status, 403);
    await instance.store.run("UPDATE web_users SET role='operator' WHERE id=?", alice.id);
    assert.equal((await alice.post(`/employees/${botId}/control`, { action: "settings", useNewScheduler: false })).status, 200);

    // Disabled operator cannot authenticate or use stale cookie
    assert.equal((await admin.post(`/users/${alice.id}/update`, { disabled: true })).status, 200);
    assert.equal((await alice.get(`/employees/${botId}`)).status, 401);
    assert.equal((await alice.post(`/employees/${botId}/control`, { action: "settings", useNewScheduler: true })).status, 401);
    assert.equal((await admin.post(`/users/${alice.id}/update`, { disabled: false })).status, 200);

    // Non-admin still cannot access system-wide scheduler concurrency config (bob's session is still active)
    assert.equal((await bob.post("/config", { scheduler: { globalSlots: 10, perEmployeeSlots: 10 } })).status, 403);
  });
});
