import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../server/core/store";
import { Vault, vaultKind } from "../server/core/vault";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Tools } from "../server/core/tools";
import { credentialValues } from "../server/core/credentials";
import { verifyVaultUse, vaultJudgeModel, VAULT_REASON_MAX } from "../server/core/vault-use";
import { setWorkPrinciples } from "../server/core/work-principles";
import { loadTaskBrief, templateBriefKey, upsertTaskBriefNote } from "../server/core/phase-context";
import { Redactor } from "../server/core/util";
import { employeeCall, vaultCall } from "./public-call";

const decision = (allowed: boolean, reason = "匹配当前用途", pageUrl?: string) => ({ role: "assistant" as const, calls: [{ id: "check", name: "check_credential_use", arguments: { allowed, reason, ...(pageUrl ? { pageUrl } : {}) } }] });
async function fixture() {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  await store.put("config", { scenes: { lightweight: ["fixture/light"], coding: ["fixture/light"], computer: ["fixture/light"] }, provider: { fixture: { api: "openai-completions", baseURL: "https://unused.test", models: { light: { modalities: { input: ["text", "image"] }, limit: { context: 128000, output: 8192 } } } } } });
  engine.catalog.resolve = async () => ({ selection: "fixture/light" } as any);
  // The vault belongs to an employee, so the checks run in a personal employee's own chat session.
  const owner = await engine.employee.for((await engine.employee.create({ name: "Owner" }, "owner")).id);
  const session = await store.newSession({ cwd: ".", scene: "computer", employeeId: owner.employeeId });
  await store.append(session.id, { role: "user", text: "按当前任务的授权检查系统，不尝试其他系统账号" });
  engine.browsers.peek = () => engine.chrome as any;
  const tools = await Tools.create(engine, session, await engine.config(session), new AbortController().signal, () => {});
  const get = (id: string, text = "当前任务需要核对授权信息") => tools.execute({ id: "get", ...vaultCall({ action: "get", id, text }) }, { supportsImages: true } as any);
  return { store, engine, session, tools, get, vault: owner.vault };
}

test("natural-language usage conditions need no website field and the verifier never receives credential contents", async () => {
  const { store, engine, get, vault } = await fixture();
  const entry = await vault.save({ name: "审批账号", condition: "仅用于已授权的审批客户端核对待办", content: "example-private-password" });
  try {
    engine.providers.chat = async (_model, system, messages, tools) => {
      assert(system.includes("不要求网站名") && system.includes("OA和合作伙伴认证"));
      const input = JSON.parse(messages[0].text!);
      assert.deepEqual(input.credential, { name: "审批账号", condition: "仅用于已授权的审批客户端核对待办" });
      assert(!JSON.stringify(messages).includes("example-private-password"));
      assert.equal(tools.length, 1);
      return decision(true);
    };
    const result = await get(entry.id, "用户授权在审批客户端核对待办，符合只读核对条件");
    assert.equal(JSON.parse(result.secret!).content, "example-private-password");
    assert.equal(JSON.parse(result.secret!).scopeSite, "");
    assert(!JSON.stringify(result.value).includes("example-private-password"));
    assert.equal((await vault.list())[0].site, undefined);
  } finally { await engine.close(); await store.close(); }
});

test("a different actual login system rejects the requested credential before decrypting it", async () => {
  const { store, engine, session, get, vault } = await fixture();
  const entry = await vault.save({ name: "DataBrain", condition: "仅用于 DataBrain Email Login，不适用于 OA 或合作伙伴登录", content: "do-not-release" });
  engine.chrome.observations.set(session.id + ":tab", { tabTag: "tab", pages: [{ url: "https://partner.example/login?ticket=private", title: "Partner Authentication Center", visibleText: "Tencent Partner Password Login" }] } as any);
  try {
    engine.providers.chat = async (_model, _system, messages) => {
      const input = JSON.parse(messages[0].text!);
      assert.equal(input.pages[0].url, "https://partner.example/login");
      assert(input.pages[0].text.includes("Partner"));
      assert(!JSON.stringify(messages).includes("do-not-release"));
      return decision(false, "当前是合作伙伴认证，不是 DataBrain 邮箱登录");
    };
    await assert.rejects(get(entry.id, "处理 DataBrain 任务，现在需要登录"), /合作伙伴认证/);
    assert.equal((await store.object<any>(vaultKind("owner"), entry.id)).usedAt, undefined);
  } finally { await engine.close(); await store.close(); }
});

test("invalid or ambiguous condition checks fail closed instead of trying another account", async () => {
  for (const reply of [{ role: "assistant", text: "seems fine" }, decision(false, "无法判断适用的账号"), { role: "assistant", calls: [{ id: "bad", name: "check_credential_use", arguments: { allowed: "yes", reason: "guess" } }] }]) {
    const { store, engine, get, vault } = await fixture();
    try {
      const entry = await vault.save({ name: "account", condition: "only authorized operation", content: "not-released" });
      engine.providers.chat = async () => reply as any;
      await assert.rejects(get(entry.id));
      assert.equal((await store.object<any>(vaultKind("owner"), entry.id)).usedAt, undefined);
    } finally { await engine.close(); await store.close(); }
  }
});

test("approved website context is derived from the observed page, never from a required vault configuration", async () => {
  const { store, engine, session, get, vault } = await fixture();
  const entry = await vault.save({ name: "account", condition: "当前业务站的邮箱登录", content: "账号：sample@example.test\n密码：password-example" });
  engine.chrome.observations.set(session.id + ":tab", { tabTag: "tab", pages: [{ url: "https://business.example/login", title: "Email Login", visibleText: "Email Password" }] } as any);
  try {
    engine.providers.chat = async () => decision(true, "已观察的业务站邮箱登录符合条件");
    const result = await get(entry.id, "登录业务站邮箱入口");
    assert.equal(JSON.parse(result.secret!).scopeSite, "https://business.example");
    assert.equal((await vault.list())[0].site, undefined);
    assert.equal((await store.object<any>(vaultKind("owner"), entry.id)).scopeSite, undefined, "approval context is not permanent configuration");
  } finally { await engine.close(); await store.close(); }
});

test("condition edits during verification invalidate the approval before a secret is read", async () => {
  const { store, engine, get, vault } = await fixture();
  const entry = await vault.save({ name: "account", condition: "old condition", content: "keep-encrypted" });
  try {
    engine.providers.chat = async () => {
      await vault.save({ id: entry.id, name: "account", condition: "new restriction", content: "" });
      return decision(true);
    };
    await assert.rejects(get(entry.id), /条件已变化/);
    assert.equal((await store.object<any>(vaultKind("owner"), entry.id)).usedAt, undefined);
    assert.equal((await vault.get(entry.id, "explicit direct test")).content, "keep-encrypted");
  } finally { await engine.close(); await store.close(); }
});

test("employee task vault reads pass the same semantic check before releasing a secret", async () => {
  const { store, engine } = await fixture();
  const employee = await engine.employee.for((await engine.employee.create({ name: "Worker" }, "owner")).id);
  try {
    const created = await employee.execute("", { action: "add", kind: "todo", text: "在授权客户端只读核对待办" });
    await employee.update((state) => { state.tasks[0].status = "running"; });
    const session = await store.newSession({ employeeId: employee.employeeId, taskId: created.value.id, scene: "computer" });
    employee.busy.set(created.value.id, { session: session.id, computer: true });
    const tools = await Tools.create(engine, session, await engine.config(), new AbortController().signal, () => {});
    const entry = await employee.vault.save({ name: "account", condition: "仅用于授权客户端只读核对", content: "private-value" });
    const call = { id: "get", ...employeeCall({ action: "vault_get", id: entry.id, text: "按任务授权核对待办" }) };
    engine.providers.chat = async () => decision(false, "需要确认客户端类型");
    await assert.rejects(tools.execute(call, { supportsImages: true } as any), /客户端类型/);
    assert.equal((await store.object<any>(vaultKind("owner"), entry.id)).usedAt, undefined);
    engine.providers.chat = async () => decision(true);
    assert.equal(JSON.parse((await tools.execute(call, { supportsImages: true } as any)).secret!).content, "private-value");
    employee.busy.clear();
    engine.providers.chat = async () => { throw Error("inactive task must not reach credential verification"); };
    await assert.rejects(tools.execute(call, { supportsImages: true } as any), /Task is no longer running/);
  } finally { employee.busy.clear(); await engine.close(); await store.close(); }
});


test("credential components are redacted in audit copies without replacing actual tool inputs", () => {
  for (const content of ['账号：sample@example.test\n密码：password-example', '{"username":"sample@example.test","password":"password-example"}']) {
    const values = credentialValues(content), redactor = new Redactor();
    assert(values.includes("sample@example.test") && values.includes("password-example"));
    values.forEach((value) => redactor.add(value));
    const action = { action: "fill", text: "sample@example.test" };
    assert.equal(redactor.value(action).text, "[credential redacted]");
    assert.equal(action.text, "sample@example.test");
  }
});

test("credentialScope passes safe queryHints and previousUse for explicitly included unified SSO portals without leaking tokens", async () => {
  const { store, engine, session, get, vault } = await fixture();
  const entry = await vault.save({ name: "company-sso", condition: "用于登录工作门户或公司统一身份认证 SSO", content: "sso-secret" });
  await vault.get(entry.id, "通过公司统一身份认证登录授权的工作门户");
  engine.chrome.snapshots.set(session.id + ":tab", {
    id: "snap-1",
    tabTag: "tab",
    url: "https://sso.example.test/oauth/login?client_id=portal-web&redirect_uri=https%3A%2F%2Fapp.example.test%2Fprivate%2Fpath%3Ftoken%3Dleaked-token&login_challenge=secret123&ticket=private",
    title: "Unified Identity Authentication",
    text: "Authentication Center Employee Partner Password Token",
    captured: Date.now(),
    items: [{ id: 1, role: "textbox", name: "Account or email", editable: true, inView: true }],
  } as any);
  try {
    let seenSystem = "";
    let seenInput: any;
    engine.providers.chat = async (_model, system, messages) => {
      seenSystem = system;
      seenInput = JSON.parse(messages[0].text!);
      return decision(true, "条件明确包含统一身份认证 SSO 且来源吻合");
    };
    const result = await get(entry.id, "通过统一身份认证只读访问工作门户");
    assert.equal(seenInput.pages.length, 1);
    assert.equal(seenInput.pages[0].url, "https://sso.example.test/oauth/login");
    assert.deepEqual(seenInput.pages[0].queryHints, { client_id: "portal-web", redirect_uri: "https://app.example.test" });
    assert(!JSON.stringify(seenInput).includes("secret123"));
    assert(!JSON.stringify(seenInput).includes("ticket"));
    assert(!JSON.stringify(seenInput).includes("leaked-token"));
    assert(!JSON.stringify(seenInput).includes("/private/path"));
    assert.match(seenInput.previousUse, /统一身份认证/);
    assert.match(seenSystem, /统一登录\/身份认证系统本身/);
    assert(!/太湖/.test(seenSystem), "verifier prompt stays system-agnostic");
    assert.equal(JSON.parse(result.secret!).scopeSite, "https://sso.example.test");
  } finally { await engine.close(); await store.close(); }
});

test("credentialScope passes parent task user answers and updatedAfterLastUse to verifier after vault update", async () => {
  const { store, engine } = await fixture();
  const employee = await engine.employee.for((await engine.employee.create({ name: "Worker" }, "owner")).id);
  try {
    const created = await employee.execute("", { action: "add", kind: "todo", text: "登录工作门户并读取需求" });
    await employee.update((state) => { state.tasks[0].status = "running"; });
    const taskSession = await store.newSession({ employeeId: employee.employeeId, taskId: created.value.id, scene: "lightweight" });
    await store.append(taskSession.id, { role: "user", text: "开始执行" });
    await store.append(taskSession.id, { role: "user", text: "续做", taskInput: { answer: "用户答：密码本已经更新" } });
    const phaseSession = await store.phaseStage(taskSession, "browser_agent", "computer", "fixture/light", 1);
    employee.busy.set(created.value.id, { session: taskSession.id, computer: true });

    const entry = await employee.vault.save({ name: "sso", condition: "用于登录工作门户或统一认证", content: "old-secret" });
    const firstList = (await employee.vault.list()).find((item) => item.id === entry.id)!;
    assert.equal(typeof firstList.updatedAt, "number");
    assert.equal(typeof firstList.secretUpdatedAt, "number");

    await employee.vault.get(entry.id, "初次登录工作门户");
    await new Promise((r) => setTimeout(r, 10));
    await employee.vault.save({ id: entry.id, name: "sso", condition: "用于登录工作门户或统一认证", content: "new-secret" });

    const tools = await Tools.create(engine, phaseSession, await engine.config(), new AbortController().signal, () => {});
    const call = { id: "get", ...employeeCall({ action: "vault_get", id: entry.id, text: "用户已确认密码本更新，重新取用登录" }) };
    let seenInput: any;
    let seenSystem = "";
    engine.providers.chat = async (_model, system, messages) => {
      seenSystem = system;
      seenInput = JSON.parse(messages[0].text!);
      return decision(true, "条目已更新且用户确认已更新");
    };
    const res = await tools.execute(call, { supportsImages: true } as any);
    assert.equal(JSON.parse(res.secret!).content, "new-secret");
    assert.equal(seenInput.updatedAfterLastUse, true);
    assert.match(seenInput.task, /\[最新用户补充\]/);
    assert.match(seenInput.task, /用户答：密码本已经更新/);
    assert.match(seenSystem, /updatedAfterLastUse=true/);
  } finally { employee.busy.clear(); await engine.close(); await store.close(); }
});

test("verifyVaultUse downgrades judge reasoning, retries/falls back on per-attempt timeout, and preserves 800-char rejection reasons", async () => {
  const { store, engine, vault } = await fixture();
  try {
    // 1. vaultJudgeModel lowers high reasoning effort without mutating the source model.
    const highModel = {
      selection: "p/m",
      api: "openai-completions",
      reasoning: true,
      options: { reasoningEffort: "high", thinking: { type: "enabled", budget_tokens: 8192 }, reasoning: { effort: "xhigh" } },
    } as any;
    const lowered = vaultJudgeModel(highModel);
    assert.equal(lowered.options.reasoningEffort, "low");
    assert.equal(lowered.options.thinking.budget_tokens, 1024);
    assert.equal(lowered.options.reasoning.effort, "low");
    assert.equal(highModel.options.reasoningEffort, "high", "original model options stay immutable");

    // 2. Single lightweight model retries once on timeout and succeeds on attempt 2.
    let attempts = 0;
    engine.providers.chat = async (_m, _s, _msgs, _t, sig) => {
      attempts++;
      if (attempts === 1) {
        return await new Promise((_res, rej) => {
          sig.addEventListener("abort", () => rej(sig.reason), { once: true });
        });
      }
      return decision(true, "第二次重试核对通过");
    };
    const scope = await verifyVaultUse(
      engine,
      { name: "cls", condition: "仅用于 CLS 日志查询" },
      { purpose: "只读查询日志", task: "巡检日志", pages: [] },
      new AbortController().signal,
      undefined,
      { attemptTimeoutMs: 120, totalBudgetMs: 1000 },
    );
    assert.equal(scope, "");
    assert.equal(attempts, 2);

    // 3. Multiple lightweight selections fall back when selection 1 times out.
    await store.put("config", {
      scenes: { lightweight: ["fixture/slow", "fixture/fast"], coding: ["fixture/fast"], computer: ["fixture/fast"] },
      provider: { fixture: { api: "openai-completions", baseURL: "https://unused.test", models: { slow: {}, fast: {} } } },
    });
    engine.catalog.resolve = async (_cfg, sel) => ({ selection: sel } as any);
    const tried: string[] = [];
    engine.providers.chat = async (m, _s, _msgs, _t, sig) => {
      tried.push(String(m.selection));
      if (m.selection === "fixture/slow") {
        return await new Promise((_res, rej) => {
          sig.addEventListener("abort", () => rej(sig.reason), { once: true });
        });
      }
      return decision(true, "备选模型通过");
    };
    await verifyVaultUse(
      engine,
      { name: "cls", condition: "仅用于 CLS 日志查询" },
      { purpose: "只读查询日志", task: "巡检日志", pages: [] },
      new AbortController().signal,
      undefined,
      { attemptTimeoutMs: 120, totalBudgetMs: 1000 },
    );
    assert.deepEqual(tried, ["fixture/slow", "fixture/fast"]);

    // 4. Exhausted timeouts fail closed with a clear Chinese error (never raw Node TimeoutError).
    engine.providers.chat = async (_m, _s, _msgs, _t, sig) =>
      await new Promise((_res, rej) => {
        sig.addEventListener("abort", () => rej(sig.reason), { once: true });
      });
    await assert.rejects(
      verifyVaultUse(
        engine,
        { name: "cls", condition: "仅用于 CLS 日志查询" },
        { purpose: "只读查询日志", task: "巡检日志", pages: [] },
        new AbortController().signal,
        undefined,
        { attemptTimeoutMs: 120, totalBudgetMs: 400 },
      ),
      /凭据使用条件核对超时，未读取凭据/,
    );

    // 5. Long rejection reasons survive past 300 chars without mid-word cut, and cap cleanly at VAULT_REASON_MAX with ellipsis.
    const longReason = "原".repeat(320) + "缺少的信息：cls-rules.md 当前 notificationMode 配置";
    engine.providers.chat = async () => decision(false, longReason);
    await assert.rejects(
      verifyVaultUse(engine, { name: "wh", condition: "仅测试模式" }, { purpose: "发通知", task: "巡检", pages: [] }, new AbortController().signal),
      /notificationMode 配置$/,
    );
    const hugeReason = "因".repeat(VAULT_REASON_MAX + 50);
    engine.providers.chat = async () => decision(false, hugeReason);
    await assert.rejects(
      verifyVaultUse(engine, { name: "wh", condition: "仅测试模式" }, { purpose: "发通知", task: "巡检", pages: [] }, new AbortController().signal),
      (err: any) => {
        const body = String(err.message).replace(/^当前条件不适合取用这条凭据：/, "");
        return [...body].length === VAULT_REASON_MAX + 1 && body.endsWith("…");
      },
    );
    void vault;
  } finally { await engine.close(); await store.close(); }
});

test("credentialScope deduplicates recurring answers, includes workPrinciples & sessionContext, and stores 200-char usedFor", async () => {
  const { store, engine } = await fixture();
  const employee = await engine.employee.for((await engine.employee.create({ name: "DutyBot" }, "owner")).id);
  try {
    await setWorkPrinciples(store, "owner", "测试模式下统一向两个测试群 Webhook 发送告警结论，不向正式群发送。");
    const created = await employee.execute("", { action: "add", kind: "todo", text: "巡检 cls-rules.md 并按当前模式推送" });
    await employee.update((state) => { state.tasks[0].status = "running"; });
    const taskSession = await store.newSession({ employeeId: employee.employeeId, taskId: created.value.id, scene: "lightweight", ownerId: "owner" });
    employee.busy.set(created.value.id, { session: taskSession.id, computer: false });
    const repeatedAnswer = "归属用户要求每轮巡检后在「情报小分队」群同步摘要";
    for (let i = 0; i < 4; i++) {
      await store.append(taskSession.id, { role: "user", text: `tick ${i}`, taskInput: { answer: repeatedAnswer } });
    }
    await upsertTaskBriefNote(store, taskSession.id, { key: "rules", content: "cls-rules.md 第 3 行：当前通知模式为测试模式" });
    await store.run(
      "INSERT INTO folds(session,id,data) VALUES(?,?,?)",
      taskSession.id,
      "b1",
      JSON.stringify({ id: "b1", start: 1, end: 2, active: true, summary: "已核对 cls-rules.md 确认为测试模式，仅推两个测试群" }),
    );
    const entry = await employee.vault.save({ name: "测试群Webhook", condition: "测试模式下推送两个测试群 Webhook", content: "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=aaaaaaaa-1111-2222-3333-444444444444" });
    const longPurpose = "测试模式下按 cls-rules.md 推送告警报告至两个测试群 Webhook，" + "详".repeat(180) + "尾部标记";
    await employee.vault.get(entry.id, longPurpose);
    const savedUsedFor = (await employee.vault.list()).find((e) => e.id === entry.id)!.usedFor as string;
    assert.equal([...savedUsedFor].length, 200);
    assert(!savedUsedFor.includes("尾部标记"));

    let seenInput: any;
    let seenSystem = "";
    engine.providers.chat = async (_m, system, messages) => {
      seenSystem = system;
      seenInput = JSON.parse(messages[0].text!);
      return decision(true, "符合测试模式条件");
    };
    const tools = await Tools.create(engine, taskSession, await engine.config(), new AbortController().signal, () => {});
    const call = { id: "get", ...employeeCall({ action: "vault_get", id: entry.id, text: "推送本轮修复结论至两个测试群 Webhook" }) };
    const res = await tools.execute(call, { supportsImages: true } as any);
    assert(res.secret);
    const occurrences = seenInput.task.split(repeatedAnswer).length - 1;
    assert.equal(occurrences, 1, "identical recurring taskInput.answer must be deduplicated");
    assert.match(seenInput.workPrinciples, /两个测试群 Webhook/);
    assert.match(seenInput.sessionContext, /\[brief:rules\]/);
    assert.match(seenInput.sessionContext, /\[fold:b1\]/);
    assert.equal([...seenInput.previousUse].length, 200);
    assert.match(seenSystem, /workPrinciples/);
    assert.match(seenSystem, /sessionContext/);
    assert.match(seenSystem, /多项并行要求/);
  } finally { employee.busy.clear(); await engine.close(); await store.close(); }
});

test("credentialValues extracts ENV vars and multi-URL webhooks, Redactor avoids line-number over-redaction, bash blocks placeholders, and compress blocks cross-turn vault secrets", async () => {
  // 1. credentialValues & Redactor longest-first + no line-number corruption.
  const clsSecret = "TENCENTCLOUD_SECRET_ID=TEST_TENCENT_ID_PLACEHOLDER_0001\nTENCENTCLOUD_SECRET_KEY=TEST_TENCENT_KEY_PLACEHOLDER_0001";
  const clsVals = credentialValues(clsSecret);
  assert(clsVals.includes("TEST_TENCENT_ID_PLACEHOLDER_0001"));
  assert(clsVals.includes("TEST_TENCENT_KEY_PLACEHOLDER_0001"));

  const multiWebhook = "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=3c1bc04e-3890-4ed1-96ed-18024d7b180e,https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=3f1d2b75-c5c7-4046-b583-069d06fea4f9";
  const whVals = credentialValues(multiWebhook);
  assert(whVals.includes("https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=3c1bc04e-3890-4ed1-96ed-18024d7b180e"));
  assert(whVals.includes("https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=3f1d2b75-c5c7-4046-b583-069d06fea4f9"));
  assert(whVals.includes("3c1bc04e-3890-4ed1-96ed-18024d7b180e"));

  const redactor = new Redactor();
  for (const v of [...clsVals, ...whVals]) redactor.add(v);
  redactor.add("100|header\n101|\n---\n107|\nreal-secret-line");
  assert.equal(
    redactor.text("curl 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=3c1bc04e-3890-4ed1-96ed-18024d7b180e'"),
    "curl '[credential redacted]'",
    "longest-first replacement redacts the whole webhook URL cleanly",
  );
  assert.equal(redactor.text("100|\t}\n101|\n107|\tfoo"), "100|\t}\n101|\n107|\tfoo", "line numbers like 101|/107| must never be redacted");

  // 1b. Non-secret metadata keys in plain text and JSON must not over-redact ordinary URLs/regions,
  // while embedded webhook URLs / secret query params under url=/webhook_url= still stay redacted.
  const metaSecret = [
    "site: https://oa.example.com",
    "host: oa.example.com",
    "TENCENTCLOUD_REGION=ap-singapore",
    "TENCENTCLOUD_SECRET_ID=AKIDmeta9876543210",
    "url: https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=deadbeef-1234-5678-90ab-cdef12345678",
  ].join("\n");
  const metaVals = credentialValues(metaSecret);
  assert(!metaVals.includes("https://oa.example.com"), "site URL must not be added as standalone secret");
  assert(!metaVals.includes("oa.example.com"), "host must not be added as standalone secret");
  assert(!metaVals.includes("ap-singapore"), "TENCENTCLOUD_REGION value must not be added as standalone secret");
  assert(metaVals.includes("AKIDmeta9876543210"));
  assert(metaVals.includes("https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=deadbeef-1234-5678-90ab-cdef12345678"));
  assert(metaVals.includes("deadbeef-1234-5678-90ab-cdef12345678"));
  const metaRedactor = new Redactor();
  for (const v of metaVals) metaRedactor.add(v);
  assert.equal(
    metaRedactor.text("tccli cls SearchLog --region ap-singapore --endpoint https://oa.example.com"),
    "tccli cls SearchLog --region ap-singapore --endpoint https://oa.example.com",
  );
  assert.equal(
    metaRedactor.text("curl 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=deadbeef-1234-5678-90ab-cdef12345678'"),
    "curl '[credential redacted]'",
  );

  // 2. bash placeholder guard after vault_get & cross-turn compress secret rejection.
  const { store, engine } = await fixture();
  const employee = await engine.employee.for((await engine.employee.create({ name: "SecBot" }, "owner")).id);
  try {
    const created = await employee.execute("", { action: "add", kind: "todo", text: "巡检并压缩历史" });
    await employee.update((state) => { state.tasks[0].status = "running"; });
    const taskSession = await store.newSession({ cwd: process.cwd(), employeeId: employee.employeeId, taskId: created.value.id, scene: "lightweight", ownerId: "owner" });
    employee.busy.set(created.value.id, { session: taskSession.id, computer: false });
    const entry = await employee.vault.save({ name: "CLS", type: "token", condition: "仅用于日志查询", content: clsSecret });
    engine.providers.chat = async () => decision(true, "匹配");

    const toolsTurn1 = await Tools.create(engine, taskSession, await engine.config(), new AbortController().signal, () => {});
    const got = await toolsTurn1.execute({ id: "vg1", ...vaultCall({ action: "get", id: entry.id, text: "查日志" }) }, { supportsImages: true } as any);
    assert(got.secret);
    await assert.rejects(
      toolsTurn1.execute({ id: "b1", name: "bash", arguments: { command: "curl 'https://example.test/?key=[credential redacted]'" } }, {} as any),
      /历史脱敏占位符/,
    );

    // Simulate a LATER turn (engine.redactors cleared!) where prior transcript contains vault_get call for `entry.id`.
    engine.redactors.delete(taskSession.id);
    const usedAtBefore = (await employee.vault.list()).find((e) => e.id === entry.id)!.usedAt;
    await store.append(taskSession.id, { role: "assistant", calls: [{ id: "vg1", name: "vault_get", arguments: { credentialId: entry.id, purpose: "查日志" } }] });
    const toolsTurn2 = await Tools.create(engine, taskSession, await engine.config(), new AbortController().signal, () => {});
    await assert.rejects(
      toolsTurn2.execute(
        { id: "c1", name: "compress", arguments: { ranges: [{ startRef: "m00001", endRef: "m00001", summary: "已验证 TEST_TENCENT_ID_PLACEHOLDER_0001 可用" }] } },
        {} as any,
      ),
      /Credentials cannot be written to persistent context summaries/,
    );
    const usedAtAfter = (await employee.vault.list()).find((e) => e.id === entry.id)!.usedAt;
    assert.equal(usedAtAfter, usedAtBefore, "redaction lookup must not mutate usedAt");
  } finally { employee.busy.clear(); await engine.close(); await store.close(); }
});

test("Option B recurring child runs mirror task_brief notes to template (blocking secrets) and pass cross-run continuity to vault_get", async () => {
  const { store, engine } = await fixture();
  const employee = await engine.employee.for((await engine.employee.create({ name: "ScheduleVaultBot" }, "owner")).id);
  try {
    await setWorkPrinciples(store, "owner", "测试模式下统一使用两个测试群 Webhook，绝不发正式群。");
    const now = Date.now();
    const tplId = "t-tpl-vault";
    const child1Id = "t-run-1";
    const child2Id = "t-run-2";
    const s1 = await store.newSession({ cwd: process.cwd(), employeeId: employee.employeeId, asyncCoordinator: true, taskId: child1Id, scene: "lightweight", ownerId: "owner" });
    const s2 = await store.newSession({ cwd: process.cwd(), employeeId: employee.employeeId, asyncCoordinator: true, taskId: child2Id, scene: "lightweight", ownerId: "owner" });
    await employee.update((state) => {
      state.tasks.push(
        {
          id: tplId,
          title: "每小时告警巡检",
          text: "每小时巡检 cls-rules.md 并按通知模式推送告警",
          status: "deferred",
          createdAt: now - 7200_000,
          profile: "lightweight",
          cwd: process.cwd(),
          owner: { token: "owner", name: "owner" },
          schedule: { dueAt: now + 3600_000, repeat: { kind: "interval", everyMinutes: 60 }, request: "每 1 小时巡检" },
          scheduleSupplements: ["归属用户补充：在情报小分队同步巡检摘要"],
        } as any,
        {
          id: child1Id,
          scheduleTemplateId: tplId,
          runSeq: 1,
          title: "每小时告警巡检 #1",
          text: "每小时巡检 cls-rules.md 并按通知模式推送告警",
          status: "running",
          workSession: s1.id,
          createdAt: now - 3600_000,
          profile: "lightweight",
          cwd: process.cwd(),
          owner: { token: "owner", name: "owner" },
        } as any,
        {
          id: child2Id,
          scheduleTemplateId: tplId,
          runSeq: 2,
          title: "每小时告警巡检 #2",
          text: "每小时巡检 cls-rules.md 并按通知模式推送告警",
          status: "running",
          workSession: s2.id,
          priorRunHandoff: "上轮已确认 cls-rules.md 为测试模式，待跟踪 gateway 超时告警。",
          createdAt: now,
          profile: "lightweight",
          cwd: process.cwd(),
          owner: { token: "owner", name: "owner" },
        } as any,
      );
    });
    employee.busy.set(child1Id, { session: s1.id, computer: false });
    employee.busy.set(child2Id, { session: s2.id, computer: false });

    const webhookSecret = "https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=bbbbb111-2222-3333-4444-555555555555";
    const entry = await employee.vault.save({ name: "测试群Webhook", condition: "测试模式下推送测试群", content: webhookSecret });
    await employee.vault.get(entry.id, "第 1 次巡检测试模式下推送测试群 Webhook");

    // Child #1 writes task_brief -> mirrored to templateBriefKey(tplId), and secrets are blocked.
    const redactor1 = new Redactor();
    redactor1.add(webhookSecret);
    engine.redactors.set(s1.id, redactor1);
    const tools1 = await Tools.create(engine, s1, await engine.config(), new AbortController().signal, () => {});
    await assert.rejects(
      tools1.execute({ id: "tb-bad", name: "task_brief", arguments: { op: "set", key: "leak", content: `webhook=${webhookSecret}` } }, {} as any),
      /禁止将凭据/,
    );
    const tbOk = await tools1.execute(
      { id: "tb-ok", name: "task_brief", arguments: { op: "set", key: "rules", content: "cls-rules.md 当前为测试模式" } },
      {} as any,
    );
    assert.equal(tbOk.value.mirroredToTemplate, tplId);
    const tplBrief = await loadTaskBrief(store, templateBriefKey(tplId));
    assert.equal(tplBrief.notes.length, 1);
    assert.equal(tplBrief.notes[0].key, "rules");

    // Child #2 (fresh empty workSession!) reads task_brief & calls vault_get -> gets template brief, priorRunHandoff, scheduleSupplements, previousUse, workPrinciples!
    let seenInput: any;
    engine.providers.chat = async (_m, _sys, messages) => {
      seenInput = JSON.parse(messages[0].text!);
      return decision(true, "符合测试模式条件");
    };
    const tools2 = await Tools.create(engine, s2, await engine.config(), new AbortController().signal, () => {});
    const read2 = await tools2.execute({ id: "tb-read", name: "task_brief", arguments: { op: "read" } }, {} as any);
    assert(String(read2.text || "").includes("cls-rules.md 当前为测试模式"));

    const got = await tools2.execute(
      { id: "vg2", ...employeeCall({ action: "vault_get", id: entry.id, text: "第 2 次巡检测试模式下推送测试群" }) },
      { supportsImages: true } as any,
    );
    assert(got.secret);
    assert.match(seenInput.workPrinciples, /两个测试群 Webhook/);
    assert.match(seenInput.task, /情报小分队同步巡检摘要/);
    assert.match(seenInput.previousUse, /第 1 次巡检/);
    assert.match(seenInput.sessionContext, /\[brief:rules\] cls-rules\.md 当前为测试模式/);
    assert.match(seenInput.sessionContext, /\[handoff\] 上轮已确认 cls-rules\.md 为测试模式/);
  } finally { employee.busy.clear(); await engine.close(); await store.close(); }
});
