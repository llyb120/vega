import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { AuthError } from "../server/core/auth";
import { checkArgs, employeeTools, toInternal, type ToolContext } from "../server/core/public-tools";
import { credentialValues, extractEnvKeys, isShellSourceableEnv } from "../server/core/credentials";
import { submitTaskCredential } from "../server/core/task-credential";
import {
  isCredentialFieldSecret,
  resolveCredentialFields,
  serializeCredentialFields,
  type TaskAssistCredential,
} from "../shared/task-assist";

const taskCtx: ToolContext = { kind: "task" };
const askSchema = () => employeeTools(taskCtx).find((t) => t.name === "task_ask_user")!.parameters;

async function createTestEngine() {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(
    store,
    new Catalog(store, new Subscriptions(store, "")),
    new Chrome(store, new ChromeBridge(), ""),
  );
  engine.employee.closed = true;
  return { store, engine };
}

async function seedUser(store: Store, id: string, username: string, role: "admin" | "operator" | "viewer") {
  await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", id, username, "x", role, 0, Date.now(), 0);
  return { id, username, role };
}

async function createWaitingTask(
  emp: Awaited<ReturnType<Engine["employee"]["for"]>>,
  text: string,
  helpArgs: Record<string, any>,
  opts?: { group?: any },
) {
  const added = await emp.execute("", { action: "add", kind: "todo", text });
  const taskId = String(added.value.id);
  await emp.update((s) => {
    const task = emp.task(s, taskId);
    task.status = "running";
    if (opts?.group) task.group = opts.group;
  });
  emp.busy.set(taskId, { session: "test-session" } as any);
  try {
    await emp.execute(taskId, { action: "help", ...helpArgs });
  } finally {
    emp.busy.delete(taskId);
  }
  return taskId;
}

test("serializeCredentialFields formats login, multi-field, env, raw token, and ssh_key cleanly", () => {
  // 1. Default login (2 fields)
  const loginRes = serializeCredentialFields(
    { vaultType: "login" },
    { account: "alice@example.test", password: "P@ss word!123" },
  );
  assert.equal(loginRes.ok, true);
  if (loginRes.ok) {
    assert.equal(loginRes.content, "账号：alice@example.test\n密码：P@ss word!123");
    assert.deepEqual(loginRes.filledLabels, ["账号", "密码"]);
    const extracted = credentialValues(loginRes.content);
    assert.ok(extracted.includes("alice@example.test"));
    assert.ok(extracted.includes("P@ss word!123"));
  }

  // 2. Multi-field login with extra tenant field
  const multiLogin: TaskAssistCredential = {
    vaultType: "login",
    fields: [
      { key: "tenant", label: "企业号", type: "text", required: true },
      { key: "account", label: "登录账号", type: "text", required: true },
      { key: "password", label: "登录密码", type: "password", required: true },
    ],
  };
  const multiLoginRes = serializeCredentialFields(multiLogin, {
    tenant: "corp-01",
    account: "bob",
    password: "secret-login-99",
  });
  assert.equal(multiLoginRes.ok, true);
  if (multiLoginRes.ok) {
    assert.equal(multiLoginRes.content, "企业号：corp-01\n登录账号：bob\n登录密码：secret-login-99");
    const extracted = credentialValues(multiLoginRes.content);
    assert.ok(extracted.includes("bob"));
    assert.ok(extracted.includes("secret-login-99"));
  }

  // 3. Single-field token defaults to raw secret value
  const rawToken = serializeCredentialFields(
    { vaultType: "token" },
    { token: "ghp_ExampleSecretToken987654" },
  );
  assert.equal(rawToken.ok, true);
  if (rawToken.ok) {
    assert.equal(rawToken.content, "ghp_ExampleSecretToken987654");
  }

  // 4. Multi-field UPPER_SNAKE_CASE keys auto-format as shell-sourceable POSIX env lines
  const envSpec: TaskAssistCredential = {
    vaultType: "token",
    fields: [
      { key: "TENCENTCLOUD_SECRET_ID", label: "SecretId", type: "text", required: true, secret: false },
      { key: "TENCENTCLOUD_SECRET_KEY", label: "SecretKey", type: "password", required: true, secret: true },
      { key: "TENCENTCLOUD_REGION", label: "Region", type: "text", required: false, secret: false },
    ],
  };
  const envRes = serializeCredentialFields(envSpec, {
    TENCENTCLOUD_SECRET_ID: "AKIDExample123456",
    TENCENTCLOUD_SECRET_KEY: "sec$key with space",
    TENCENTCLOUD_REGION: "ap-shanghai",
  });
  assert.equal(envRes.ok, true);
  if (envRes.ok) {
    assert.equal(
      envRes.content,
      "TENCENTCLOUD_SECRET_ID=AKIDExample123456\nTENCENTCLOUD_SECRET_KEY='sec$key with space'\nTENCENTCLOUD_REGION=ap-shanghai",
    );
    assert.equal(isShellSourceableEnv(envRes.content), true);
    assert.deepEqual(extractEnvKeys(envRes.content), [
      "TENCENTCLOUD_SECRET_ID",
      "TENCENTCLOUD_SECRET_KEY",
      "TENCENTCLOUD_REGION",
    ]);
    const extracted = credentialValues(envRes.content);
    assert.ok(extracted.includes("AKIDExample123456"));
    assert.ok(extracted.includes("sec$key with space"));
    assert.ok(!extracted.includes("ap-shanghai"), "non-secret region metadata should not be over-redacted");
  }

  // 5. Custom Chinese labeled multi-field credential redaction extraction
  const cnSpec: TaskAssistCredential = {
    vaultType: "general",
    fields: [
      { key: "app_id", label: "应用账号", type: "text", required: true },
      { key: "app_secret", label: "应用密钥", type: "password", required: true },
      { key: "endpoint", label: "服务地址", type: "text", required: false },
    ],
  };
  const cnRes = serializeCredentialFields(cnSpec, {
    app_id: "wx_demo_app",
    app_secret: "cn_secret_value_7788",
    endpoint: "https://api.example.test",
  });
  assert.equal(cnRes.ok, true);
  if (cnRes.ok) {
    const extracted = credentialValues(cnRes.content);
    assert.ok(extracted.includes("wx_demo_app"));
    assert.ok(extracted.includes("cn_secret_value_7788"));
    assert.ok(!extracted.includes("https://api.example.test"), "non-secret endpoint URL should not be redacted");
  }

  // 6. SSH key enforces single raw field even if extra fields were provided
  const sshFields = resolveCredentialFields({
    vaultType: "ssh_key",
    fields: [
      { key: "k1", label: "私钥", type: "textarea", required: true },
      { key: "k2", label: "多余字段", type: "text", required: true },
    ],
  });
  assert.equal(sshFields.length, 1);

  // 7. Validation guards
  const missingReq = serializeCredentialFields({ vaultType: "login" }, { account: "alice", password: "" });
  assert.equal(missingReq.ok, false);
  const redactedInput = serializeCredentialFields({ vaultType: "token" }, { token: "[credential redacted]" });
  assert.equal(redactedInput.ok, false);

  // 8. Secret field detection
  assert.equal(isCredentialFieldSecret({ key: "api_token", label: "Token" }), true);
  assert.equal(isCredentialFieldSecret({ key: "tenant", label: "企业号", type: "text" }), false);
  assert.equal(isCredentialFieldSecret({ key: "custom", label: "备注", type: "password" }), true);
});

test("task_ask_user schema accepts kind=credential with dynamic multi-field definitions", () => {
  const parsed = checkArgs(askSchema(), {
    question: "密码本里没有该报销系统的登录凭据，请通过下方加密输入框录入。",
    kind: "credential",
    title: "录入报销系统凭据",
    credential: {
      vaultType: "login",
      name: "内部报销系统",
      condition: "仅用于 https://expense.example.test 账号密码登录",
      fields: [
        { key: "corp", label: "企业代码", type: "text", required: true, placeholder: "例如 ACME" },
        { key: "account", label: "工号/邮箱", type: "text", required: true },
        { key: "password", label: "密码", type: "password", required: true, secret: true },
      ],
    },
  });
  const mapped = toInternal("task_ask_user", parsed, taskCtx);
  assert.equal(mapped.args.action, "help");
  assert.equal(mapped.args.assist.kind, "credential");
  assert.equal(mapped.args.assist.credential.vaultType, "login");
  assert.equal(mapped.args.assist.credential.fields.length, 3);
});

test("submitTaskCredential encrypts to owner's Vault and resumes task with zero plaintext leakage", async () => {
  const { store, engine } = await createTestEngine();
  try {
    const owner = await seedUser(store, "u-owner-1", "owner1", "operator");
    const other = await seedUser(store, "u-other-1", "other1", "operator");
    const created = await engine.employee.create({ name: "报销助手" }, owner.id);
    const emp = await engine.employee.for(created.id);

    const taskId = await createWaitingTask(emp, "登录报销系统导出月报", {
      text: "缺少报销系统凭据，请录入。",
      assist: {
        kind: "credential",
        credential: {
          vaultType: "login",
          name: "报销系统账号",
          condition: "用于 https://expense.example.test 账号密码登录",
          fields: [
            { key: "corp", label: "企业代码", type: "text", required: true },
            { key: "account", label: "账号", type: "text", required: true },
            { key: "password", label: "密码", type: "password", required: true },
          ],
        },
      },
    });

    const waitingTask = await emp.findTask(taskId);
    assert.equal(waitingTask?.status, "waiting");
    assert.equal(waitingTask?.waitingAssist?.kind, "credential");
    assert.equal(waitingTask?.waitingAssist?.credential?.fields?.length, 3);

    // Non-owner cannot submit credentials
    await assert.rejects(
      () => submitTaskCredential({
        engine,
        employee: emp,
        taskId,
        actor: { id: other.id, username: other.username, role: other.role },
        input: {
          mode: "create",
          vaultType: "login",
          name: "恶意注入",
          condition: "test",
          fields: { corp: "X", account: "a", password: "b" },
        },
        echoChatReply: true,
      }),
      (err: any) => err instanceof AuthError && err.statusCode === 403,
    );

    // Owner submits multi-field credential
    const secretPassword = "UltraSecret!Password#2026";
    const result = await submitTaskCredential({
      engine,
      employee: emp,
      taskId,
      actor: { id: owner.id, username: owner.username, role: owner.role },
      input: {
        mode: "create",
        vaultType: "login",
        name: "报销系统账号",
        condition: "用于 https://expense.example.test 账号密码登录",
        scope: "all",
        fields: {
          corp: "ACME-CN",
          account: "owner1@acme.test",
          password: secretPassword,
        },
      },
      echoChatReply: true,
    });

    assert.equal(result.ok, true);
    assert.equal(result.mode, "create");
    assert.equal(result.scope, "all");
    assert.ok(result.entryId.startsWith("v"));

    // Verify encrypted in owner's Vault and readable by the employee via vault_get
    const bookEntries = await engine.vault.book(owner.id).list();
    assert.equal(bookEntries.length, 1);
    assert.equal(bookEntries[0].id, result.entryId);
    assert.equal(bookEntries[0].employees, undefined, "default scope 'all' shares across owner's bots");

    const fetched = await emp.vault.get(result.entryId, "登录报销系统导出月报");
    assert.equal(fetched.content, `企业代码：ACME-CN\n账号：owner1@acme.test\n密码：${secretPassword}`);

    // Verify task resumed cleanly and ZERO plaintext leaked into task.answer or chat messages
    const resumed = await emp.findTask(taskId);
    assert.equal(resumed?.status, "queued");
    assert.equal(resumed?.waitingAssist, undefined);
    assert.ok(resumed?.answer?.includes(result.entryId), "resume answer should reference the saved Vault entry ID");
    assert.ok(resumed?.answer?.includes("vault_get"), "resume answer should instruct agent to fetch from Vault");
    assert.ok(!resumed?.answer?.includes(secretPassword), "plaintext password MUST NOT appear in task.answer");
    assert.ok(!resumed?.answer?.includes("owner1@acme.test"), "account value MUST NOT appear in task.answer");
    assert.ok(!resumed?.answer?.includes("ACME-CN"), "field values MUST NOT appear in task.answer");

    const profile = await emp.profile();
    if (profile.chatSession) {
      const chatRows = (await store.sharedMessages(profile.chatSession)).rows;
      const serializedChat = JSON.stringify(chatRows);
      assert.ok(!serializedChat.includes(secretPassword), "plaintext password MUST NOT appear in chat history");
    }
  } finally {
    await engine.close();
    await store.close();
  }
});

test("submitTaskCredential supports binding existing Vault entry and auto-granting current bot", async () => {
  const { store, engine } = await createTestEngine();
  try {
    const owner = await seedUser(store, "u-owner-2", "owner2", "operator");
    const createdA = await engine.employee.create({ name: "机器人A" }, owner.id);
    const createdB = await engine.employee.create({ name: "机器人B" }, owner.id);
    const botA = await engine.employee.for(createdA.id);
    const botB = await engine.employee.for(createdB.id);

    // Pre-existing Vault entry restricted only to botA
    const existingSecret = "tok_existing_only_in_vault_999";
    const saved = await engine.vault.book(owner.id).save({
      type: "token",
      name: "GitHub Token",
      condition: "用于访问内部 GitHub 仓库",
      content: existingSecret,
      employees: [botA.employeeId],
    });

    // botB cannot see it before grant
    assert.equal((await botB.vault.list()).length, 0);

    // Create waiting task on botB
    const taskId = await createWaitingTask(botB, "拉取 GitHub PR 列表", {
      text: "缺少 GitHub Token",
      assist: { kind: "credential", credential: { vaultType: "token", name: "GitHub Token" } },
    });

    const result = await submitTaskCredential({
      engine,
      employee: botB,
      taskId,
      actor: { id: owner.id, username: owner.username, role: owner.role },
      input: {
        mode: "existing",
        entryId: saved.id,
        condition: "用于访问内部 GitHub 仓库及拉取 PR",
      },
      echoChatReply: false,
    });

    assert.equal(result.ok, true);
    assert.equal(result.mode, "existing");
    assert.equal(result.grantedCurrent, true);
    assert.equal(result.entryId, saved.id);

    // Now botB CAN fetch the original secret untouched!
    const fetched = await botB.vault.get(saved.id, "拉取 PR 列表");
    assert.equal(fetched.content, existingSecret);
    assert.equal(fetched.condition, "用于访问内部 GitHub 仓库及拉取 PR");

    const resumed = await botB.findTask(taskId);
    assert.equal(resumed?.status, "queued");
    assert.ok(!resumed?.answer?.includes(existingSecret));
  } finally {
    await engine.close();
    await store.close();
  }
});

test("submitTaskCredential validates SSH private key before resuming task", async () => {
  const { store, engine } = await createTestEngine();
  try {
    const owner = await seedUser(store, "u-owner-3", "owner3", "operator");
    const created = await engine.employee.create({ name: "代码助手" }, owner.id);
    const emp = await engine.employee.for(created.id);

    const taskId = await createWaitingTask(emp, "clone 私有仓库", {
      text: "缺少 SSH 私钥",
      assist: { kind: "credential", credential: { vaultType: "ssh_key", name: "Git SSH Key" } },
    });

    // Reject invalid SSH key text without changing task state
    await assert.rejects(
      () => submitTaskCredential({
        engine,
        employee: emp,
        taskId,
        actor: { id: owner.id, username: owner.username, role: owner.role },
        input: {
          mode: "create",
          vaultType: "ssh_key",
          name: "Git SSH Key",
          condition: "用于 git clone git@github.com:org/repo.git",
          fields: { private_key: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA invalid-pub-key" },
        },
        echoChatReply: false,
      }),
      /SSH 私钥格式不对/,
    );
    assert.equal((await emp.findTask(taskId))?.status, "waiting");

    // Valid unencrypted PEM private key succeeds
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs1", format: "pem" },
      publicKeyEncoding: { type: "pkcs1", format: "pem" },
    });
    const okRes = await submitTaskCredential({
      engine,
      employee: emp,
      taskId,
      actor: { id: owner.id, username: owner.username, role: owner.role },
      input: {
        mode: "create",
        vaultType: "ssh_key",
        name: "Git SSH Key",
        condition: "用于 git clone git@github.com:org/repo.git",
        fields: { private_key: privateKey },
      },
      echoChatReply: false,
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.type, "ssh_key");
    const resumed = await emp.findTask(taskId);
    assert.equal(resumed?.status, "queued");
    assert.ok(!resumed?.answer?.includes("BEGIN RSA PRIVATE KEY"));
  } finally {
    await engine.close();
    await store.close();
  }
});

test("group chat strictly allows ONLY the bot's owner (not requester, not admin, not viewer) to submit credentials", async () => {
  const { store, engine } = await createTestEngine();
  try {
    const botOwner = await seedUser(store, "u-bot-owner", "botowner", "operator");
    const requesterAdmin = await seedUser(store, "u-req-admin", "reqadmin", "admin");
    const spectator = await seedUser(store, "u-viewer", "viewer1", "viewer");

    const createdBot = await engine.employee.create({ name: "群里小助手" }, botOwner.id);
    const bot = await engine.employee.for(createdBot.id);
    const group = await engine.groups.create(botOwner, {
      name: "项目协作群",
      bulletin: "",
      users: [requesterAdmin.id, spectator.id],
      employees: [bot.employeeId],
    });

    const taskId = await createWaitingTask(
      bot,
      "查询外部系统数据",
      {
        text: "需要外部系统 API 密钥",
        assist: {
          kind: "credential",
          credential: {
            vaultType: "token",
            name: "外部系统 API Key",
            condition: "用于查询外部系统数据",
          },
        },
      },
      {
        group: {
          groupId: group.id,
          name: group.name,
          hop: 0,
          requester: { kind: "user", id: requesterAdmin.id, name: requesterAdmin.username },
          byOwner: false,
        },
      },
    );

    // Check taskView flags for each group member
    const ownerTaskView = await engine.groups.task(botOwner, group.id, bot.employeeId, taskId);
    assert.equal(ownerTaskView.canControl, true);
    assert.equal(ownerTaskView.isOwner, true);
    assert.equal(ownerTaskView.canSubmitCredential, true);

    const reqTaskView = await engine.groups.task(requesterAdmin, group.id, bot.employeeId, taskId);
    assert.equal(reqTaskView.canControl, true, "requester can still view/stop their own requested task");
    assert.equal(reqTaskView.isOwner, false);
    assert.equal(reqTaskView.canSubmitCredential, false, "non-owner requester (even admin) MUST NOT be allowed to submit credentials");

    const viewerTaskView = await engine.groups.task(spectator, group.id, bot.employeeId, taskId);
    assert.equal(viewerTaskView.canSubmitCredential, false);

    // Non-owner requester (even admin) is strictly rejected by taskCredentialAccess (HTTP 403)
    await assert.rejects(
      () => engine.groups.taskCredentialAccess(requesterAdmin, group.id, bot.employeeId, taskId),
      (err: any) => err instanceof AuthError && err.statusCode === 403 && /归属用户/.test(err.message),
    );

    // Spectator is rejected
    await assert.rejects(
      () => engine.groups.taskCredentialAccess(spectator, group.id, bot.employeeId, taskId),
      (err: any) => err instanceof AuthError && err.statusCode === 403,
    );

    // Bot owner succeeds!
    const access = await engine.groups.taskCredentialAccess(botOwner, group.id, bot.employeeId, taskId);
    const groupSecret = "grp_api_secret_xyz_456";
    const saved = await submitTaskCredential({
      engine,
      employee: access.employee,
      taskId: access.task.id,
      actor: { id: botOwner.id, username: botOwner.username, role: botOwner.role },
      input: {
        mode: "create",
        vaultType: "token",
        name: "外部系统 API Key",
        condition: "用于查询外部系统数据",
        fields: { token: groupSecret },
      },
      echoChatReply: false,
      groupMode: true,
    });
    assert.equal(saved.ok, true);
    assert.equal((await bot.vault.get(saved.entryId, "查询外部系统数据")).content, groupSecret);

    // Requester's Vault remains completely empty; botOwner's Vault has the secret
    assert.equal((await engine.vault.book(requesterAdmin.id).list()).length, 0);
    assert.equal((await engine.vault.book(botOwner.id).list()).length, 1);

    // Group messages do NOT contain the secret
    const groupRecord = await engine.groups.mine(botOwner, group.id);
    const groupMessages = (await store.sharedMessages(groupRecord.session)).rows;
    assert.ok(!JSON.stringify(groupMessages).includes(groupSecret));
  } finally {
    await engine.close();
    await store.close();
  }
});
