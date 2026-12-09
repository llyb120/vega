import { test } from "node:test";
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { strToU8, zipSync } from "fflate";
import { Auth } from "../server/core/auth";
import { BotLimitError, saveBotPolicy } from "../server/core/bot-policy";
import { Employee } from "../server/core/employee";
import {
  CopyEmployeeError,
  copyEmployeeToUser,
  listCopyTargets,
  pickCopiedEmployeeName,
  type CopyEmployeeDeps,
} from "../server/core/employee-copy";
import { mcpOAuthKind } from "../server/core/mcp-oauth";
import { skillKind } from "../server/core/skills";
import { uploadSkill } from "../server/core/skill-upload";
import { BOND_KIND, PERSONALITIES, SOUL_KIND, bondStorageId, createBond, peerKeyForUser } from "../server/core/soul";
import { Store } from "../server/core/store";
import { NPC_EPISODIC_KIND, NPC_LIFE_KIND } from "../server/core/town-memory";
import { Vault } from "../server/core/vault";
import { id } from "../server/core/util";

async function createFixture() {
  const store = await Store.open(":memory:");
  const auth = new Auth(store, "setup-token-1234567890");
  const { principal: adminP } = await auth.setup({
    setupToken: "setup-token-1234567890",
    username: "admin",
    password: "password123456",
  });
  const alice = await auth.add({ username: "alice", password: "password123456", role: "operator" });
  const bob = await auth.add({ username: "bob", password: "password123456", role: "operator" });
  const viewer = await auth.add({ username: "reader", password: "password123456", role: "viewer" });
  const disabledUser = await auth.add({ username: "paused", password: "password123456", role: "operator" });
  await auth.update(disabledUser.id, { disabled: true });

  const emitted: Array<{ type: string; data: any }> = [];
  const runtime: any = {
    emit(type: string, data: any) {
      emitted.push({ type, data });
    },
  };
  const vaults = new Vault(store);
  const root = new Employee(store, vaults, runtime);
  root.closed = true;

  // Mark legacy default employee deleted so counts reflect only explicitly created bots
  await store.put("employee:default-deleted", true);

  const deps: CopyEmployeeDeps = {
    store,
    root,
    auth,
    emit(type, data) {
      emitted.push({ type, data });
    },
  };

  async function seedEmployee(ownerId: string, name: string, overrides: Record<string, any> = {}) {
    const botId = id("e");
    const profile: any = {
      id: botId,
      name,
      avatar: "pixel:coder:blue",
      instruction: "专注排查，先读代码再改。",
      ownerId,
      enabled: true,
      sleeping: false,
      public: false,
      workStart: "00:00",
      workEnd: "00:00",
      idleMinutes: 10,
      takeoverSeconds: 15,
      desktopAskAfter: 0,
      cwd: process.cwd(),
      memories: [],
      orbit: [],
      ...overrides,
    };
    await store.save("employee", botId, profile);
    await store.upsertEmployeeMeta({ id: botId, ownerId, name, createdAt: Date.now() });
    const emp = new Employee(store, vaults, runtime, botId, root);
    await root.all();
    root.members.set(botId, emp);
    return emp;
  }

  return {
    store,
    auth,
    vaults,
    root,
    deps,
    emitted,
    admin: adminP.user,
    alice,
    bob,
    viewer,
    disabledUser,
    seedEmployee,
  };
}

function skillZip(name: string, body: string, refContent: string) {
  return {
    filename: `${name}.zip`,
    content: Buffer.from(
      zipSync({
        "SKILL.md": strToU8(`---\nname: ${name}\ndescription: desc-${name}\n---\n${body}`),
        "references/guide.txt": strToU8(refContent),
      }),
    ).toString("base64"),
  };
}

async function listDirSafe(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

test("copyEmployeeToUser deep-copies profile, avatar, skills, sanitized MCP, active memories, experiences & soul while strictly excluding Vault & private state", async () => {
  const f = await createFixture();
  try {
    // 1. Seed rich source bot owned by alice
    const sourceBot = await f.seedEmployee(f.alice.id, "代码搭档", {
      sleeping: true,
      chatSession: "s_private_chat",
      executionCwds: { server: "/home/alice/secret-repo", c_laptop: "C:\\Users\\alice\\work" },
      handoffPolicy: { defaultClientId: "c_laptop" },
      cwd: "/home/alice/secret-repo",
      memories: [
        {
          id: "m_old_1",
          kind: "convention",
          claim: "提交前必须运行单测并检查 lint",
          evidence: "团队规范",
          scope: "repo",
          scene: "coding",
          tags: ["git", "ci"],
          confidence: 0.9,
          usefulness: 0.85,
          status: "active",
          links: { related: ["m_old_2", "m_archived"], vaultNames: ["alice-prod-ssh-key"] },
          pinned: true,
          createdAt: 1000,
          updatedAt: 2000,
          lastVerifiedAt: 1500,
          source: "user",
          provenance: { taskId: "t_alice_1", sessionId: "s_alice_1", actorId: f.alice.id, byOwner: true, verifiedBy: "user" },
          stats: { recalledCount: 9, corroboratedTaskIds: ["t_alice_1", "t_alice_2"], failureCount: 0, rejectionCount: 0 },
          audit: { rulesFingerprint: "v1:alice-principles-fp", verdict: "pass", auditedAt: 1900 },
        },
        {
          id: "m_old_2",
          kind: "procedure",
          claim: "构建产物统一输出到 dist 目录",
          scope: "repo",
          scene: "coding",
          confidence: 0.8,
          usefulness: 0.7,
          status: "active",
          links: { related: ["m_old_1"] },
          createdAt: 1100,
          updatedAt: 2100,
          source: "model",
          provenance: { taskId: "t_alice_2", sessionId: "s_alice_2", actorId: f.alice.id, verifiedBy: "corroborated" },
          audit: { rulesFingerprint: "v1:alice-principles-fp", verdict: "pass" },
        },
        {
          id: "m_archived",
          kind: "convention",
          claim: "已归档旧记忆",
          scope: "repo",
          scene: "any",
          confidence: 0.5,
          usefulness: 0.1,
          status: "archived",
          links: {},
          createdAt: 900,
          updatedAt: 900,
        },
        {
          id: "m_quarantined",
          kind: "procedure",
          claim: "被隔离的可疑规则",
          scope: "repo",
          scene: "any",
          confidence: 0.5,
          usefulness: 0.2,
          status: "active",
          links: {},
          createdAt: 950,
          updatedAt: 950,
          audit: { verdict: "quarantined", reason: "conflicts" },
        },
        {
          id: "m_secret_leak",
          kind: "environment",
          claim: "生产接口 password: super-secret-password-999",
          scope: "repo",
          scene: "any",
          confidence: 0.9,
          usefulness: 0.9,
          status: "active",
          links: {},
          createdAt: 960,
          updatedAt: 960,
        },
      ],
    });

    // Custom uploaded WebP avatar on disk
    const customAvatarId = id("avatar-");
    const avatarBytes = Buffer.from("RIFFxxxxWEBPVP8 fake-webp-payload");
    await f.store.files.writeAvatar("employees", sourceBot.employeeId, customAvatarId, avatarBytes);
    await sourceBot.updateProfile((s) => {
      s.avatar = customAvatarId;
    });

    // 2 Skills with real disk assets
    await uploadSkill(f.store, skillZip("deploy-check", "检查发布清单", "ref-v1-content"), sourceBot.employeeId);
    await uploadSkill(f.store, skillZip("sql-audit", "检查 SQL 索引", "sql-ref-content"), sourceBot.employeeId);

    // MCP config (1 remote OAuth + headers + query token, 1 stdio with env + cwd) + OAuth record
    await f.store.save("employee-capabilities", sourceBot.employeeId, {
      skills: ["legacy-tag"],
      skillsDirectory: "/home/alice/private-skills",
      mcp: {
        figma: {
          url: "https://mcp.figma.example/sse?token=url-secret-123&team=design",
          headers: { Authorization: "Bearer alice-bearer-secret", "X-Env": "prod" },
          oauth: { enabled: true, clientId: "cid-1", clientSecret: "oauth-client-secret", scope: "read" },
        },
        localDb: {
          command: "npx",
          args: ["-y", "db-mcp"],
          cwd: "/home/alice/secret-repo",
          env: { DB_TOKEN: "alice-db-secret" },
        },
      },
    });
    await f.store.save(mcpOAuthKind(sourceBot.employeeId), "figma", {
      server: "figma",
      url: "https://mcp.figma.example/sse?token=url-secret-123&team=design",
      tokens: { access_token: "alice-oauth-access-token", refresh_token: "alice-oauth-refresh" },
      updatedAt: Date.now(),
    });

    // Web operational experiences (1 active reused, 1 disabled)
    await f.store.save("experience:" + sourceBot.employeeId, "exp_active", {
      id: "exp_active",
      scope: "https://console.example.com",
      task: "查看部署流水线日志",
      conditions: ["已登录控制台"],
      steps: ["打开流水线列表", "点击最近一次构建"],
      checks: ["看到构建日志输出"],
      pitfalls: [],
      alternatives: [],
      successes: ["s_alice_private_1", "s_alice_private_2"],
      failures: ["s_alice_fail_1"],
      disabled: false,
      source: "model",
      lastReason: "verified",
      evidence: "日志正常加载",
      snapshotId: "snap_alice_99",
      updatedAt: 1000,
    });
    await f.store.save("experience:" + sourceBot.employeeId, "exp_disabled", {
      id: "exp_disabled",
      scope: "https://console.example.com",
      task: "失效旧流程",
      conditions: ["x"],
      steps: ["y"],
      checks: ["z"],
      successes: ["s_alice_old"],
      failures: [],
      disabled: true,
      updatedAt: 1000,
    });

    // Soul personality + private bond with alice + town episodic / legacy thoughts
    await f.store.save(SOUL_KIND, sourceBot.employeeId, {
      version: 1,
      employeeId: sourceBot.employeeId,
      personality: "calm_mentor",
      traits: ["detail_obsessed", "emoji_none"],
      baseline: { warmth: 0.62, volatility: 0.24, sociability: 0.53 },
      mood: { valence: -45, arousal: 60, hint: "stressed", updatedAt: Date.now() },
      activity: { recentTurns: [1, 2, 3], lastSignalText: "alice private text" },
      createdAt: 1000,
    });
    const aliceBond = { ...createBond(sourceBot.employeeId, f.alice.id, true, 1000), affinity: 88, totalTurns: 75 };
    await f.store.save(BOND_KIND, bondStorageId(sourceBot.employeeId, aliceBond.peerKey), aliceBond);
    await f.store.save(NPC_EPISODIC_KIND, sourceBot.employeeId, { version: 1, employeeId: sourceBot.employeeId, entries: [{ id: "ep1", summary: "群聊八卦" }] });
    await f.store.save(NPC_LIFE_KIND, sourceBot.employeeId, { version: 1, activeArcId: "pet_orange_cat_vaccine" });
    await f.store.save("employee-thoughts", sourceBot.employeeId, { text: "old thoughts" });

    // Alice's Vault entries (1 employee-bound, 1 account-wide) — MUST NOT be copied!
    const aliceVault = f.vaults.book(f.alice.id);
    const vScoped = await aliceVault.save({
      name: "alice-prod-ssh-key",
      type: "token",
      condition: "仅代码搭档使用",
      content: "SUPER_SECRET_ALICE_VAULT_TOKEN",
      employees: [sourceBot.employeeId],
    });
    await aliceVault.save({
      name: "alice-global-token",
      type: "token",
      condition: "Alice 通用令牌",
      content: "ALICE_GLOBAL_SECRET",
    });

    // 2. Execute one-click copy: alice -> bob (default includeMcpSecrets: false)
    const res = await copyEmployeeToUser(f.deps, f.alice, sourceBot, {
      targetUserId: f.bob.id,
    });

    assert.equal(res.employee.ownerId, f.bob.id);
    assert.equal(res.employee.targetUsername, f.bob.username);
    assert.equal(res.employee.name, "代码搭档");
    assert.notEqual(res.employee.id, sourceBot.employeeId);
    assert.deepEqual(res.summary, {
      skillsCopied: 2,
      mcpCopied: 2,
      mcpSecretsStripped: ["figma", "localDb"],
      mcpOAuthExcluded: ["figma"],
      memoriesCopied: 2,
      memoriesSkipped: 3,
      experiencesCopied: 1,
      vaultCopied: 0,
    });

    // 3. Verify copied bot profile & reset fields
    const copiedBot = await f.root.for(res.employee.id);
    const copiedProfile = await copiedBot.profile();
    assert.equal(copiedProfile.ownerId, f.bob.id);
    assert.equal(copiedProfile.instruction, "专注排查，先读代码再改。");
    assert.equal(copiedProfile.sleeping, false);
    assert.equal(copiedProfile.chatSession, undefined);
    assert.equal(copiedProfile.executionCwds, undefined);
    assert.equal(copiedProfile.handoffPolicy, undefined);
    assert.notEqual(copiedProfile.cwd, "/home/alice/secret-repo");

    // 4. Verify custom avatar file deep-copy isolation
    assert.ok(copiedProfile.avatar && copiedProfile.avatar.startsWith("avatar-"));
    assert.notEqual(copiedProfile.avatar, customAvatarId);
    await f.store.files.removeAvatar("employees", sourceBot.employeeId, customAvatarId);
    const copiedAvatarBytes = await f.store.files.readAvatar("employees", copiedBot.employeeId, copiedProfile.avatar!);
    assert.deepEqual(copiedAvatarBytes, avatarBytes);

    // 5. Verify skill asset file deep-copy isolation (replacing source skill must NOT damage copied bot!)
    const copiedSkills = await f.store.objects<any>(skillKind(copiedBot.employeeId));
    assert.equal(copiedSkills.length, 2);
    const copiedDeploy = copiedSkills.find((s) => s.id === "deploy-check");
    assert.ok(copiedDeploy);
    assert.equal(copiedDeploy.employeeId, copiedBot.employeeId);
    assert.equal("sourcePath" in copiedDeploy, false);
    const origDeploy = await f.store.object<any>(skillKind(sourceBot.employeeId), "deploy-check");
    assert.notEqual(copiedDeploy.assets[0].file, origDeploy.assets[0].file);

    // Replace source skill -> importSkill deletes origDeploy's old disk asset files (skills.ts:253-255)
    await uploadSkill(
      f.store,
      { ...skillZip("deploy-check", "新版说明", "ref-v2-content"), replace: true },
      sourceBot.employeeId,
    );
    for (const asset of copiedDeploy.assets) {
      const bytes = await f.store.files.readSkillAsset(asset.file);
      assert.ok(bytes, `copied skill asset ${asset.path} must survive source replacement`);
      if (asset.path === "references/guide.txt") {
        assert.equal(bytes.toString("utf8"), "ref-v1-content");
      }
    }

    // 6. Verify MCP sanitization & OAuth exclusion
    const copiedCaps = await f.store.object<any>("employee-capabilities", copiedBot.employeeId);
    assert.equal(copiedCaps.skillsDirectory, undefined);
    assert.equal(copiedCaps.mcp.figma.headers.Authorization, "");
    assert.equal(copiedCaps.mcp.figma.headers["X-Env"], "");
    assert.equal(copiedCaps.mcp.figma.oauth.clientSecret, undefined);
    assert.equal(copiedCaps.mcp.figma.oauth.clientId, "cid-1");
    assert.equal(copiedCaps.mcp.figma.url, "https://mcp.figma.example/sse?team=design");
    assert.equal(copiedCaps.mcp.localDb.cwd, undefined);
    assert.equal(copiedCaps.mcp.localDb.env.DB_TOKEN, "");
    assert.deepEqual(await f.store.objects(mcpOAuthKind(copiedBot.employeeId)), []);

    // 7. Verify memories sanitization, ID remapping & vaultNames/provenance/audit scrubbing
    assert.equal(copiedProfile.memories.length, 2);
    const m1 = copiedProfile.memories.find((m: any) => m.claim.includes("单测")) as any;
    const m2 = copiedProfile.memories.find((m: any) => m.claim.includes("dist")) as any;
    assert.ok(m1 && m2);
    assert.notEqual(m1.id, "m_old_1");
    assert.notEqual(m2.id, "m_old_2");
    assert.deepEqual(m1.links.related, [m2.id], "related links remapped to new IDs & dropped archived ref");
    assert.deepEqual(m2.links.related, [m1.id]);
    assert.equal(m1.links.vaultNames, undefined, "source vaultNames must never leak");
    assert.deepEqual(m1.provenance, { verifiedBy: "user" });
    assert.deepEqual(m2.provenance, { verifiedBy: "corroborated" });
    assert.equal(m1.stats.corroboratedTaskIds, undefined);
    assert.equal(m1.audit, undefined, "rulesFingerprint cleared so MemoryAuditor re-audits for target");

    // 8. Verify experiences scrub sessionIds while preserving reused confidence
    const copiedExps = await f.store.objects<any>("experience:" + copiedBot.employeeId);
    assert.equal(copiedExps.length, 1);
    assert.notEqual(copiedExps[0].id, "exp_active");
    assert.deepEqual(copiedExps[0].successes, ["copied:1", "copied:2"]);
    assert.deepEqual(copiedExps[0].failures, []);
    assert.equal(copiedExps[0].snapshotId, undefined);
    assert.ok(!JSON.stringify(copiedExps).includes("s_alice_"));

    // 9. Verify soul copied with neutral mood + fresh owner bond for bob (source bond excluded)
    const copiedSoul = await f.store.object<any>(SOUL_KIND, copiedBot.employeeId);
    assert.equal(copiedSoul.personality, "calm_mentor");
    assert.deepEqual(copiedSoul.traits, ["detail_obsessed", "emoji_none"]);
    assert.equal(copiedSoul.mood.valence, PERSONALITIES.calm_mentor.moodBase.valence);
    assert.deepEqual(copiedSoul.activity.recentTurns, []);
    const bobBond = await f.store.object<any>(BOND_KIND, bondStorageId(copiedBot.employeeId, peerKeyForUser(f.bob.id)));
    assert.ok(bobBond);
    assert.equal(bobBond.isOwner, true);
    assert.equal(bobBond.totalTurns, 0);
    assert.equal(await f.store.object(BOND_KIND, bondStorageId(copiedBot.employeeId, peerKeyForUser(f.alice.id))), undefined);

    // 10. Verify Vault, Town memory, thoughts strictly excluded; meta + provisioned + SSE updated
    assert.deepEqual(await f.vaults.book(f.bob.id).list(), []);
    const aliceVaultEntry = (await f.store.object<any>("vault:user:" + f.alice.id, vScoped.id))!;
    assert.deepEqual(aliceVaultEntry.employees, [sourceBot.employeeId]);
    assert.equal(await f.store.object(NPC_EPISODIC_KIND, copiedBot.employeeId), undefined);
    assert.equal(await f.store.object(NPC_LIFE_KIND, copiedBot.employeeId), undefined);
    assert.equal(await f.store.object("employee-thoughts", copiedBot.employeeId), undefined);

    assert.equal(await f.store.countEmployeeMeta(f.bob.id), 1);
    assert.equal((await f.store.getUserBotLimits(f.bob.id))?.defaultBotProvisioned, true);
    assert.ok(
      f.emitted.some(
        (ev) => ev.type === "employee_changed" && ev.data.employeeId === copiedBot.employeeId && ev.data.ownerId === f.bob.id && ev.data.copied === true,
      ),
    );
  } finally {
    await f.store.close();
  }
});

test("includeMcpSecrets opt-in preserves literal secrets but strips admin {env:VAR} templates when copying to non-admin", async () => {
  const f = await createFixture();
  try {
    const adminBot = await f.seedEmployee(f.admin.id, "运维助手");
    await f.store.save("employee-capabilities", adminBot.employeeId, {
      mcp: {
        sharedApi: {
          url: "https://api.corp.example/mcp?envTok={env:HOST_URL_TOK}&safe=1",
          headers: {
            Authorization: "Bearer literal-team-token",
            "X-Host-Secret": "{env:VEGA_VAULT_KEY}",
            "X-Other": "${MYSQL_PASSWORD}",
          },
          oauth: { enabled: true, clientId: "c1", clientSecret: "{env:OAUTH_HOST_SECRET}" },
        },
      },
    });

    // Admin -> operator with includeMcpSecrets=true: literal token kept, ALL {env:...}/${...} stripped!
    const toBob = await copyEmployeeToUser(f.deps, f.admin, adminBot, {
      targetUserId: f.bob.id,
      includeMcpSecrets: true,
    });
    const bobCaps = await f.store.object<any>("employee-capabilities", toBob.employee.id);
    assert.equal(bobCaps.mcp.sharedApi.headers.Authorization, "Bearer literal-team-token");
    assert.equal(bobCaps.mcp.sharedApi.headers["X-Host-Secret"], "");
    assert.equal(bobCaps.mcp.sharedApi.headers["X-Other"], "");
    assert.equal(bobCaps.mcp.sharedApi.oauth.clientSecret, undefined);
    assert.equal(bobCaps.mcp.sharedApi.url, "https://api.corp.example/mcp?safe=1");
    assert.deepEqual(toBob.summary.mcpSecretsStripped, ["sharedApi"]);

    // Admin -> self (admin) with includeMcpSecrets=true: admin retains {env:...} templates
    const toSelf = await copyEmployeeToUser(f.deps, f.admin, adminBot, {
      targetUserId: f.admin.id,
      includeMcpSecrets: true,
    });
    const selfCaps = await f.store.object<any>("employee-capabilities", toSelf.employee.id);
    assert.equal(selfCaps.mcp.sharedApi.headers["X-Host-Secret"], "{env:VEGA_VAULT_KEY}");
    assert.equal(selfCaps.mcp.sharedApi.oauth.clientSecret, "{env:OAUTH_HOST_SECRET}");
    assert.deepEqual(toSelf.summary.mcpSecretsStripped, []);
  } finally {
    await f.store.close();
  }
});

test("name auto-disambiguation, explicit conflict, copy-targets, permissions, anti-bypass & quota bypass", async () => {
  const f = await createFixture();
  try {
    // listCopyTargets includes enabled admin + operators only (excludes viewer & disabled)
    const targets = await listCopyTargets(f.store);
    assert.deepEqual(
      targets.map((t) => t.username),
      ["admin", "alice", "bob"],
    );

    // pickCopiedEmployeeName handles NFKC conflicts and 80-char Unicode truncation
    assert.equal(pickCopiedEmployeeName("小助手", undefined, ["小助手"]), "小助手 (副本)");
    assert.equal(pickCopiedEmployeeName("小助手", undefined, ["小助手", "小助手 (副本)"]), "小助手 (副本 2)");
    const longName = "🤖".repeat(80);
    const disambigLong = pickCopiedEmployeeName(longName, undefined, [longName]);
    assert.ok([...disambigLong].length <= 80);
    assert.ok(disambigLong.endsWith(" (副本)"));
    assert.throws(
      () => pickCopiedEmployeeName("A", "ＡＢＣ", ["abc"]),
      (err: any) => err instanceof CopyEmployeeError && err.statusCode === 409 && err.code === "NAME_CONFLICT",
    );

    const aliceBot = await f.seedEmployee(f.alice.id, "小助理");
    const adminBot = await f.seedEmployee(f.admin.id, "模板市民");

    // Owner-only privacy: even admin CANNOT copy alice's bot!
    await assert.rejects(
      () => copyEmployeeToUser(f.deps, f.admin, aliceBot, { targetUserId: f.bob.id }),
      (err: any) => err instanceof CopyEmployeeError && err.statusCode === 404 && err.code === "EMPLOYEE_NOT_FOUND",
    );

    // Viewer actor forbidden; viewer/disabled targets rejected
    await assert.rejects(
      () => copyEmployeeToUser(f.deps, f.viewer, aliceBot, { targetUserId: f.bob.id }),
      (err: any) => err instanceof CopyEmployeeError && err.statusCode === 403 && err.code === "FORBIDDEN",
    );
    await assert.rejects(
      () => copyEmployeeToUser(f.deps, f.alice, aliceBot, { targetUserId: f.viewer.id }),
      (err: any) => err instanceof CopyEmployeeError && err.statusCode === 400 && err.code === "INVALID_TARGET",
    );
    await assert.rejects(
      () => copyEmployeeToUser(f.deps, f.alice, aliceBot, { targetUserId: f.disabledUser.id }),
      (err: any) => err instanceof CopyEmployeeError && err.statusCode === 400 && err.code === "INVALID_TARGET",
    );

    // Lock policy to admins_only & cap bob to 1 bot
    await saveBotPolicy(f.store, { botCreatePolicy: "admins_only", defaultMaxBotsPerUser: 1 });

    // Anti-bypass: operator alice CANNOT copy to denied bob or self-clone
    await assert.rejects(
      () => copyEmployeeToUser(f.deps, f.alice, aliceBot, { targetUserId: f.bob.id }),
      (err: any) => (err instanceof CopyEmployeeError || err instanceof BotLimitError) && err.statusCode === 403 && err.code === "BOT_CREATE_FORBIDDEN",
    );
    await assert.rejects(
      () => copyEmployeeToUser(f.deps, f.alice, aliceBot, { targetUserId: f.alice.id }),
      (err: any) => (err instanceof CopyEmployeeError || err instanceof BotLimitError) && err.statusCode === 403 && err.code === "BOT_CREATE_FORBIDDEN",
    );

    // Admin CAN copy own bot to denied bob (uses bob's 1/1 slot)
    const first = await copyEmployeeToUser(f.deps, f.admin, adminBot, { targetUserId: f.bob.id });
    assert.equal(first.employee.name, "模板市民");
    assert.equal(await f.store.countEmployeeMeta(f.bob.id), 1);

    // Second admin copy hits bob's quota (1/1) unless bypassQuota: true
    await assert.rejects(
      () => copyEmployeeToUser(f.deps, f.admin, adminBot, { targetUserId: f.bob.id }),
      (err: any) => (err instanceof CopyEmployeeError || err instanceof BotLimitError) && err.statusCode === 409 && err.code === "USER_BOT_QUOTA_EXCEEDED",
    );
    const second = await copyEmployeeToUser(f.deps, f.admin, adminBot, {
      targetUserId: f.bob.id,
      bypassQuota: true,
    });
    assert.equal(second.employee.name, "模板市民 (副本)");
    assert.equal(await f.store.countEmployeeMeta(f.bob.id), 2);
  } finally {
    await f.store.close();
  }
});

test("TX failure cleans up all staged disk avatar & skill asset files and does not pollute root.members", async () => {
  const f = await createFixture();
  try {
    const sourceBot = await f.seedEmployee(f.alice.id, "源市民");
    const customAvatarId = id("avatar-");
    await f.store.files.writeAvatar("employees", sourceBot.employeeId, customAvatarId, Buffer.from("webp-bytes"));
    await sourceBot.updateProfile((s) => {
      s.avatar = customAvatarId;
    });
    await uploadSkill(f.store, skillZip("my-skill", "skill body", "extra-file"), sourceBot.employeeId);

    // Seed an existing bot on bob named "冲突名称" so Phase 2 TX fails AFTER Phase 1 stages avatar + skill files!
    await f.seedEmployee(f.bob.id, "冲突名称");

    const skillsDir = join(f.store.files.root, "skills");
    const avatarsDir = join(f.store.files.root, "avatars", "employees");
    const skillsBefore = (await listDirSafe(skillsDir)).sort();
    const avatarsBefore = (await listDirSafe(avatarsDir)).sort();
    const membersBefore = f.root.members.size;

    await assert.rejects(
      () =>
        copyEmployeeToUser(f.deps, f.alice, sourceBot, {
          targetUserId: f.bob.id,
          name: "冲突名称",
        }),
      (err: any) => err instanceof CopyEmployeeError && err.statusCode === 409 && err.code === "NAME_CONFLICT",
    );

    // Every staged skill asset file and staged avatar file MUST be deleted on rollback!
    const skillsAfter = (await listDirSafe(skillsDir)).sort();
    assert.deepEqual(skillsAfter, skillsBefore, "no orphan skill asset files left on disk");
    const avatarsAfter = (await listDirSafe(avatarsDir)).sort();
    for (const dirName of avatarsAfter) {
      if (!avatarsBefore.includes(dirName)) {
        const leftover = await listDirSafe(join(avatarsDir, dirName));
        assert.deepEqual(leftover, [], "no orphan avatar files left on disk");
      }
    }
    assert.equal(f.root.members.size, membersBefore, "root.members must not be polluted on rollback");
    assert.equal(await f.store.countEmployeeMeta(f.bob.id), 1);
  } finally {
    await f.store.close();
  }
});
