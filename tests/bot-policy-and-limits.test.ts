import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_BOT_POLICY,
  canCreateOverrideToDb,
  dbToCanCreateOverride,
  normalizeBotPolicy,
  type BotPolicy,
} from "../shared/bot-policy";
import { Auth } from "../server/core/auth";
import {
  BotLimitError,
  assertAndReserveBotInTx,
  evaluateBotCreation,
  getBotCreationSnapshot,
  getBotPolicy,
  parseUserBotLimitsPatch,
  saveBotPolicy,
} from "../server/core/bot-policy";
import { Store } from "../server/core/store";

test("BotPolicy defaults, normalization, saveBotPolicy & parseUserBotLimitsPatch validation", async () => {
  const store = await Store.open(":memory:");
  try {
    const initial = await getBotPolicy(store);
    assert.deepEqual(initial, DEFAULT_BOT_POLICY);

    // normalizeBotPolicy handles garbage gracefully
    assert.deepEqual(normalizeBotPolicy(null), DEFAULT_BOT_POLICY);
    assert.deepEqual(
      normalizeBotPolicy({
        botCreatePolicy: "admins_only",
        defaultMaxBotsPerUser: 3.9,
        globalMaxBots: 50,
        autoCreateDefaultBot: false,
      }),
      {
        botCreatePolicy: "admins_only",
        defaultMaxBotsPerUser: 3,
        globalMaxBots: 50,
        autoCreateDefaultBot: false,
      },
    );
    assert.equal(normalizeBotPolicy({ globalMaxBots: 0 }).globalMaxBots, null);

    // Partial updates preserve untouched fields
    const updated = await saveBotPolicy(store, {
      botCreatePolicy: "admins_only",
      defaultMaxBotsPerUser: 2,
    });
    assert.deepEqual(updated, {
      botCreatePolicy: "admins_only",
      defaultMaxBotsPerUser: 2,
      globalMaxBots: null,
      autoCreateDefaultBot: true,
    });
    assert.deepEqual(await getBotPolicy(store), updated);

    const cleared = await saveBotPolicy(store, {
      defaultMaxBotsPerUser: null,
      globalMaxBots: 10,
      autoCreateDefaultBot: false,
    });
    assert.deepEqual(cleared, {
      botCreatePolicy: "admins_only",
      defaultMaxBotsPerUser: null,
      globalMaxBots: 10,
      autoCreateDefaultBot: false,
    });

    // Reject invalid inputs
    await assert.rejects(() => saveBotPolicy(store, { unknown: 1 }), /Unsupported/);
    await assert.rejects(() => saveBotPolicy(store, { botCreatePolicy: "other" }), /admins_only/);
    await assert.rejects(() => saveBotPolicy(store, { defaultMaxBotsPerUser: -1 }), /defaultMaxBotsPerUser/);
    await assert.rejects(() => saveBotPolicy(store, { globalMaxBots: 0 }), /globalMaxBots/);
    await assert.rejects(() => saveBotPolicy(store, { autoCreateDefaultBot: "yes" }), /boolean/);

    // parseUserBotLimitsPatch & DB enum helpers
    assert.equal(canCreateOverrideToDb("allow"), 1);
    assert.equal(canCreateOverrideToDb("deny"), 0);
    assert.equal(canCreateOverrideToDb("inherit"), null);
    assert.equal(dbToCanCreateOverride(1), "allow");
    assert.equal(dbToCanCreateOverride(0), "deny");
    assert.equal(dbToCanCreateOverride(null), "inherit");
    assert.equal(dbToCanCreateOverride(undefined), "inherit");

    assert.deepEqual(parseUserBotLimitsPatch({ canCreateBot: "deny", maxBots: -1 }), {
      canCreateBot: 0,
      maxBots: -1,
    });
    assert.deepEqual(parseUserBotLimitsPatch({ canCreateBot: "inherit", maxBots: null }), {
      canCreateBot: null,
      maxBots: null,
    });
    assert.deepEqual(parseUserBotLimitsPatch({ maxBots: 0 }), { maxBots: 0 });
    assert.throws(() => parseUserBotLimitsPatch({}), /At least one/);
    assert.throws(() => parseUserBotLimitsPatch({ canCreateBot: "yes" }), /inherit/);
    assert.throws(() => parseUserBotLimitsPatch({ maxBots: -2 }), /maxBots/);
    assert.throws(() => parseUserBotLimitsPatch({ extra: true }), /Unsupported/);
  } finally {
    await store.close();
  }
});

test("evaluateBotCreation enforces full role × policy × per-user override × quota matrix", () => {
  const allMembers: BotPolicy = { ...DEFAULT_BOT_POLICY, botCreatePolicy: "all_members", defaultMaxBotsPerUser: 2, globalMaxBots: 5 };
  const adminsOnly: BotPolicy = { ...allMembers, botCreatePolicy: "admins_only" };

  // Disabled & viewer always denied
  assert.deepEqual(
    evaluateBotCreation({ id: "u1", role: "operator", disabled: true }, allMembers, { canCreateBot: 1, maxBots: -1 }, 0, 0),
    { canCreate: false, reason: "user_disabled", used: 0, limit: null, globalUsed: 0, globalLimit: 5 },
  );
  assert.deepEqual(
    evaluateBotCreation({ id: "v1", role: "viewer" }, allMembers, { canCreateBot: 1, maxBots: 10 }, 0, 0),
    { canCreate: false, reason: "viewer", used: 0, limit: 0, globalUsed: 0, globalLimit: 5 },
  );

  // Admin exempt from admins_only & defaultMaxBotsPerUser, still bound by globalMaxBots or explicit maxBots >= 0
  assert.equal(evaluateBotCreation({ id: "a1", role: "admin" }, adminsOnly, null, 10, 4).canCreate, true);
  assert.equal(evaluateBotCreation({ id: "a1", role: "admin" }, adminsOnly, null, 10, 4).limit, null);
  assert.equal(evaluateBotCreation({ id: "a1", role: "admin" }, adminsOnly, null, 10, 5).reason, "global_quota_full");
  assert.equal(evaluateBotCreation({ id: "a1", role: "admin" }, adminsOnly, { canCreateBot: 0, maxBots: 2 }, 2, 2).reason, "user_quota_full");

  // Operator inherit under all_members vs admins_only
  assert.equal(evaluateBotCreation({ id: "o1", role: "operator" }, allMembers, null, 1, 1).canCreate, true);
  assert.equal(evaluateBotCreation({ id: "o1", role: "operator" }, allMembers, null, 2, 2).reason, "user_quota_full");
  assert.equal(evaluateBotCreation({ id: "o1", role: "operator" }, adminsOnly, null, 0, 0).reason, "policy_denied");

  // Operator explicit overrides
  assert.equal(evaluateBotCreation({ id: "o1", role: "operator" }, adminsOnly, { canCreateBot: 1, maxBots: null }, 1, 1).canCreate, true);
  assert.equal(evaluateBotCreation({ id: "o1", role: "operator" }, allMembers, { canCreateBot: 0, maxBots: -1 }, 0, 0).reason, "user_denied");

  // maxBots = -1 overrides defaultMaxBotsPerUser to unlimited
  const unlimitedRes = evaluateBotCreation({ id: "o1", role: "operator" }, allMembers, { canCreateBot: null, maxBots: -1 }, 99, 4);
  assert.equal(unlimitedRes.canCreate, true);
  assert.equal(unlimitedRes.limit, null);

  // maxBots = 0 blocks even at 0 used
  const zeroCap = evaluateBotCreation({ id: "o1", role: "operator" }, allMembers, { canCreateBot: 1, maxBots: 0 }, 0, 0);
  assert.equal(zeroCap.canCreate, false);
  assert.equal(zeroCap.reason, "user_quota_full");
  assert.equal(zeroCap.limit, 0);
});

test("upgrading a pre-feature SCHEMA 6 SQLite DB backfills employee_meta, default_bot_provisioned & token_usage idempotently", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vega-bot-policy-upgrade-"));
  const dbPath = join(dir, "legacy.db");
  try {
    // Seed a legacy SCHEMA 6 DB without user_bot_limits / employee_meta / user_configs / new token_usage columns
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE settings(name TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE sessions(id TEXT PRIMARY KEY, data TEXT NOT NULL, updated INTEGER NOT NULL, employee TEXT, task TEXT, owner TEXT, source TEXT);
      CREATE TABLE employee_tasks(seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, employee TEXT NOT NULL, active INTEGER NOT NULL, created INTEGER NOT NULL, data TEXT NOT NULL, status TEXT, group_id TEXT, chain_id TEXT, has_schedule INTEGER NOT NULL DEFAULT 0, schedule_template_id TEXT, schedule_run_seq INTEGER, is_silent INTEGER NOT NULL DEFAULT 0, has_active_child INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE employee_runs(id INTEGER PRIMARY KEY, employee TEXT NOT NULL, task TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE messages(session TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, seq INTEGER NOT NULL, data TEXT NOT NULL, actor TEXT, client TEXT, PRIMARY KEY(session, seq));
      CREATE TABLE folds(session TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(session, id));
      CREATE TABLE objects(kind TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(kind, id));
      CREATE TABLE blobs(id TEXT PRIMARY KEY, mime TEXT NOT NULL, data BLOB NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE web_users(id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE, password TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('admin','operator','viewer')), disabled INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL, lastLogin INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE web_sessions(hash TEXT PRIMARY KEY, userId TEXT NOT NULL REFERENCES web_users(id) ON DELETE CASCADE, csrf TEXT NOT NULL, createdAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL);
      CREATE TABLE blob_access(blob_id TEXT NOT NULL REFERENCES blobs(id) ON DELETE CASCADE, session TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, PRIMARY KEY(blob_id, session));
      CREATE TABLE blob_user_access(blob_id TEXT NOT NULL REFERENCES blobs(id) ON DELETE CASCADE, user TEXT NOT NULL REFERENCES web_users(id) ON DELETE CASCADE, PRIMARY KEY(blob_id, user));
      CREATE TABLE token_usage(id INTEGER PRIMARY KEY, user TEXT NOT NULL, at INTEGER NOT NULL, data TEXT NOT NULL, task TEXT, employee TEXT);
    `);
    raw.prepare("INSERT INTO settings VALUES(?, ?)").run("schema", "6");
    raw.prepare("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)").run("u_admin", "admin", "scrypt1:aa:bb", "admin", 0, 1000, 0);
    raw.prepare("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)").run("u_op", "alice", "scrypt1:aa:bb", "operator", 0, 1001, 0);
    raw.prepare("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)").run("u_idle", "bob", "scrypt1:aa:bb", "operator", 0, 1002, 0);
    raw.prepare("INSERT INTO settings VALUES(?, ?)").run(
      "employee",
      JSON.stringify({ id: "default", name: "默认市民", ownerId: "u_admin" }),
    );
    raw.prepare("INSERT INTO objects VALUES(?, ?, ?)").run(
      "employee",
      "e_alice_1",
      JSON.stringify({ id: "e_alice_1", name: "Alice Bot", ownerId: "u_op" }),
    );
    raw.prepare("INSERT INTO token_usage(user, at, data, task, employee) VALUES(?,?,?,?,?)").run(
      "u_op",
      5000,
      JSON.stringify({ model: "openai/gpt-5", input: 100, output: 50, total: 150 }),
      "__memory_audit__",
      "e_alice_1",
    );
    raw.close();

    await assert.rejects(Store.open(dbPath), /Incomplete schema 6/);
    const untouched = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(untouched.prepare("SELECT name FROM sqlite_schema WHERE name='employee_meta'").get(), undefined);
    } finally { untouched.close(); }
    const store = await Store.open(dbPath, "upgrade-schema");
    try {
      const schemaVersion = await store.one("SELECT value FROM settings WHERE name='schema'");
      assert.equal(String(schemaVersion!.value), "6");

      const allMeta = await store.listEmployeeMeta();
      assert.equal(allMeta.length, 2);
      assert.ok(allMeta.some((m) => m.id === "default" && m.ownerId === "u_admin" && m.name === "默认市民"));
      assert.ok(allMeta.some((m) => m.id === "e_alice_1" && m.ownerId === "u_op" && m.name === "Alice Bot"));

      const adminLimits = await store.getUserBotLimits("u_admin");
      const aliceLimits = await store.getUserBotLimits("u_op");
      const bobLimits = await store.getUserBotLimits("u_idle");
      assert.equal(adminLimits?.defaultBotProvisioned, true);
      assert.equal(aliceLimits?.defaultBotProvisioned, true);
      assert.equal(bobLimits, undefined);

      const usageRow = (await store.one("SELECT provider_scope, provider, scene FROM token_usage WHERE user='u_op'")) as any;
      assert.equal(usageRow.provider_scope, "system");
      assert.equal(usageRow.provider, "openai");
      assert.equal(usageRow.scene, "memory-audit");
    } finally {
      await store.close();
    }

    // Reopen again -> strictly idempotent
    const reopened = await Store.open(dbPath);
    try {
      assert.equal(await reopened.countEmployeeMeta(), 2);
      assert.equal(await reopened.countEmployeeMeta("u_op"), 1);
    } finally {
      await reopened.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("concurrent assertAndReserveBotInTx strictly enforces per-user & global quotas and rolls back cleanly", async () => {
  const store = await Store.open(":memory:");
  try {
    const auth = new Auth(store, "setup-token-1234567890");
    const { principal: adminP } = await auth.setup({ setupToken: "setup-token-1234567890", username: "admin", password: "password123456" });
    const alice = await auth.add({ username: "alice", password: "password123456", role: "operator" });
    const bob = await auth.add({ username: "bob", password: "password123456", role: "operator" });

    await saveBotPolicy(store, { defaultMaxBotsPerUser: 2, globalMaxBots: 3 });

    // Fire 6 concurrent reserve attempts for alice (cap = 2)
    const aliceAttempts = await Promise.allSettled(
      Array.from({ length: 6 }, (_, i) =>
        store.transaction(async () => {
          await assertAndReserveBotInTx(store, {
            actor: { id: alice.id, role: alice.role },
            targetUserId: alice.id,
            mode: "create",
            botId: `e_alice_${i}`,
            botName: `Alice ${i}`,
          });
        }),
      ),
    );
    const aliceOk = aliceAttempts.filter((r) => r.status === "fulfilled");
    const aliceFail = aliceAttempts.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    assert.equal(aliceOk.length, 2);
    assert.equal(aliceFail.length, 4);
    for (const f of aliceFail) {
      assert.ok(f.reason instanceof BotLimitError);
      assert.equal(f.reason.status, 409);
      assert.equal(f.reason.code, "USER_BOT_QUOTA_EXCEEDED");
    }
    assert.equal(await store.countEmployeeMeta(alice.id), 2);
    assert.equal((await store.getUserBotLimits(alice.id))?.defaultBotProvisioned, true);

    // Deleting a bot frees quota while keeping default_bot_provisioned = true (anti-resurrection!)
    await store.deleteEmployeeMeta("e_alice_0");
    assert.equal(await store.countEmployeeMeta(alice.id), 1);
    assert.equal((await store.getUserBotLimits(alice.id))?.defaultBotProvisioned, true);

    // Rolled-back transaction must NOT leave employee_meta or increment count
    await assert.rejects(
      store.transaction(async () => {
        await assertAndReserveBotInTx(store, {
          actor: { id: bob.id, role: bob.role },
          targetUserId: bob.id,
          mode: "create",
          botId: "e_bob_rollback",
          botName: "Bob Rollback",
        });
        throw new Error("simulated-tx-failure");
      }),
      /simulated-tx-failure/,
    );
    assert.equal(await store.countEmployeeMeta(bob.id), 0);
    assert.equal(await store.getUserBotLimits(bob.id), undefined);

    // Global cap (3 total: alice has 1, so only 2 more slots left across bob + admin)
    const globalAttempts = await Promise.allSettled([
      store.transaction(() =>
        assertAndReserveBotInTx(store, {
          actor: { id: bob.id, role: bob.role },
          targetUserId: bob.id,
          mode: "create",
          botId: "e_bob_1",
          botName: "Bob 1",
        }),
      ),
      store.transaction(() =>
        assertAndReserveBotInTx(store, {
          actor: { id: bob.id, role: bob.role },
          targetUserId: bob.id,
          mode: "create",
          botId: "e_bob_2",
          botName: "Bob 2",
        }),
      ),
      store.transaction(() =>
        assertAndReserveBotInTx(store, {
          actor: { id: adminP.user.id, role: "admin" },
          targetUserId: adminP.user.id,
          mode: "create",
          botId: "e_admin_1",
          botName: "Admin 1",
        }),
      ),
    ]);
    assert.equal(globalAttempts.filter((r) => r.status === "fulfilled").length, 2);
    const globalRejects = globalAttempts.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    assert.equal(globalRejects.length, 1);
    assert.ok(globalRejects[0].reason instanceof BotLimitError);
    assert.equal(globalRejects[0].reason.status, 409);
    assert.equal(globalRejects[0].reason.code, "GLOBAL_BOT_QUOTA_EXCEEDED");
    assert.equal(await store.countEmployeeMeta(), 3);
  } finally {
    await store.close();
  }
});

test("copy anti-bypass rules & user_bot_limits updates preserve active login sessions", async () => {
  const store = await Store.open(":memory:");
  try {
    const auth = new Auth(store, "setup-token-1234567890");
    const { principal: adminP } = await auth.setup({ setupToken: "setup-token-1234567890", username: "admin", password: "password123456" });
    const alice = await auth.add({ username: "alice", password: "password123456", role: "operator" });
    const bob = await auth.add({ username: "bob", password: "password123456", role: "operator" });
    const { token: bobToken } = await auth.login({ username: "bob", password: "password123456" });
    assert.ok(await auth.authenticate(bobToken));

    // Lock down creation to admins_only & set bob's max_bots = 1
    await saveBotPolicy(store, { botCreatePolicy: "admins_only", defaultMaxBotsPerUser: 1 });
    await store.upsertUserBotLimits(bob.id, { canCreateBot: 0, maxBots: 1 });

    // Updating user_bot_limits MUST NOT revoke bob's active web_session!
    const stillSignedIn = await auth.authenticate(bobToken);
    assert.equal(stillSignedIn?.user.id, bob.id);

    // Snapshot reflects denied state
    const bobSnap = await getBotCreationSnapshot(store, bob);
    assert.equal(bobSnap.canCreate, false);
    assert.equal(bobSnap.reason, "user_denied");

    // Anti-bypass: operator alice CANNOT copy to denied bob
    await assert.rejects(
      store.transaction(() =>
        assertAndReserveBotInTx(store, {
          actor: { id: alice.id, role: alice.role },
          targetUserId: bob.id,
          mode: "copy",
          botId: "e_copy_denied",
          botName: "Copy Denied",
        }),
      ),
      (err: any) => err instanceof BotLimitError && err.status === 403 && err.code === "BOT_CREATE_FORBIDDEN",
    );

    // Admin CAN provision a copied bot to denied bob (up to bob's quota)
    await store.transaction(() =>
      assertAndReserveBotInTx(store, {
        actor: { id: adminP.user.id, role: "admin" },
        targetUserId: bob.id,
        mode: "copy",
        botId: "e_copy_admin_1",
        botName: "Admin Gift 1",
      }),
    );
    assert.equal(await store.countEmployeeMeta(bob.id), 1);

    // Second admin copy hits bob's quota (1/1) without bypassQuota
    await assert.rejects(
      store.transaction(() =>
        assertAndReserveBotInTx(store, {
          actor: { id: adminP.user.id, role: "admin" },
          targetUserId: bob.id,
          mode: "copy",
          botId: "e_copy_admin_2",
          botName: "Admin Gift 2",
        }),
      ),
      (err: any) => err instanceof BotLimitError && err.status === 409 && err.code === "USER_BOT_QUOTA_EXCEEDED",
    );

    // Operator passing bypassQuota=true is ignored (still blocked!)
    await store.upsertUserBotLimits(bob.id, { canCreateBot: 1 });
    await assert.rejects(
      store.transaction(() =>
        assertAndReserveBotInTx(store, {
          actor: { id: alice.id, role: alice.role },
          targetUserId: bob.id,
          mode: "copy",
          bypassQuota: true,
          botId: "e_copy_op_bypass",
          botName: "Op Bypass",
        }),
      ),
      (err: any) => err instanceof BotLimitError && err.status === 409 && err.code === "USER_BOT_QUOTA_EXCEEDED",
    );

    // Admin with bypassQuota=true succeeds
    await store.transaction(() =>
      assertAndReserveBotInTx(store, {
        actor: { id: adminP.user.id, role: "admin" },
        targetUserId: bob.id,
        mode: "copy",
        bypassQuota: true,
        botId: "e_copy_admin_bypass",
        botName: "Admin Bypass",
      }),
    );
    assert.equal(await store.countEmployeeMeta(bob.id), 2);
  } finally {
    await store.close();
  }
});
