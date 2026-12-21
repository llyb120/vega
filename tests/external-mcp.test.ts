import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Auth, AuthError, digest, type User } from "../server/core/auth";
import { NARRATOR_SYSTEM } from "../server/core/narrator";
import { GROUP_INTENT_SYSTEM } from "../server/core/group-dispatch";
import { sleep } from "../server/core/util";
import {
  EXTERNAL_MCP_REJECTED,
  externalMcpApi,
  interpretDelivery,
  TargetError,
  tokenFromHeaders,
  type TargetRef,
} from "../server/core/external-mcp";
import { externalMcpResponse } from "../server/core/external-mcp-server";

const ORIGIN = "https://vega.test";
const zhang: TargetRef = { type: "employee", id: "e-zhang", name: "老张" };
const zhang3: TargetRef = { type: "employee", id: "e-zhang3", name: "老张三" };
const lookalike: TargetRef = { type: "group", id: "g-zhang", name: "老张" };
const project: TargetRef = { type: "group", id: "g-project", name: "项目群" };
const wang: TargetRef = { type: "employee", id: "e-wang", name: "老王" };

test("name routing stays inside the bound set and does not guess", () => {
  assert.deepEqual(interpretDelivery("给老张说做这个", "", [zhang, project]), { target: zhang, message: "做这个" });
  assert.deepEqual(interpretDelivery("给老张说：写报告", "", [zhang]), { target: zhang, message: "写报告" });
  assert.deepEqual(interpretDelivery("给老张说:写周报", "", [zhang]), { target: zhang, message: "写周报" });
  assert.deepEqual(interpretDelivery("给老张：写周报", "", [zhang, project]), { target: zhang, message: "写周报" });
  assert.deepEqual(interpretDelivery("给老张三说只给三", "", [zhang, zhang3]), { target: zhang3, message: "只给三" });
  assert.deepEqual(interpretDelivery("给老张说只给张", "", [zhang, zhang3]), { target: zhang, message: "只给张" });
  assert.deepEqual(interpretDelivery("给abc说hi", "", [{ type: "employee", id: "e-abc", name: "ABC" }]), { target: { type: "employee", id: "e-abc", name: "ABC" }, message: "hi" });
  assert.deepEqual(interpretDelivery("做这个", "", [zhang]), { target: zhang, message: "做这个" });
  assert.deepEqual(interpretDelivery("直接说", zhang.id, [zhang, project]), { target: zhang, message: "直接说" });
  assert.deepEqual(interpretDelivery("给老张说做这个", zhang.id, [zhang, project]), { target: zhang, message: "做这个" });

  const ambiguous = thrown("给老张说做这个", "", [zhang, lookalike]);
  assert.ok(ambiguous instanceof TargetError);
  assert.deepEqual(ambiguous.candidates.map((item) => item.id).sort(), [lookalike.id, zhang.id].sort());
  assert.match(ambiguous.message, /多个对象/);

  const unknown = thrown("给小李说你好", "", [zhang]);
  assert.ok(unknown instanceof TargetError);
  assert.match(unknown.message, /小李/);
  assert.deepEqual(unknown.candidates.map((item) => item.id), [zhang.id]);
  assert.equal(JSON.stringify(unknown.candidates).includes("老王"), false);

  const unnamed = thrown("做这个", "", [zhang, project]);
  assert.ok(unnamed instanceof TargetError);
  assert.match(unnamed.message, /请指明/);
  assert.deepEqual(unnamed.candidates.map((item) => item.id).sort(), [project.id, zhang.id].sort());

  const conflict = thrown("给老张说做这个", project.id, [zhang, project]);
  assert.ok(conflict instanceof TargetError);
  assert.match(conflict.message, /不是同一个/);

  assert.throws(() => interpretDelivery("给老张说：", "", [zhang]), /消息是空的/);
  assert.throws(() => interpretDelivery("   ", "", [zhang]), /消息是空的/);
  const missing = thrown("给老张说做这个", "", []);
  assert.ok(missing instanceof TargetError);
  assert.deepEqual(missing.candidates, []);
});

test("对外 MCP is a personal settings section and does not open admin settings", () => {
  const settings = readFileSync("web/src/SettingsView.vue", "utf8");
  const capabilities = readFileSync("web/src/EmployeeCapabilities.vue", "utf8");
  const app = readFileSync("web/src/App.vue", "utf8");
  const router = readFileSync("web/src/router.js", "utf8");
  const gate = readFileSync("server/core/http-auth.ts", "utf8");
  const route = readFileSync("server/routes/api/[...path].ts", "utf8");
  const endpoint = readFileSync("server/routes/api/mcp/[id].ts", "utf8");
  const operatorSections = settings.split("\n").find((line) => line.includes("const OPERATOR_SECTIONS")) || "";
  const viewerSections = settings.split("\n").find((line) => line.includes("const VIEWER_SECTIONS")) || "";
  const admin = settings.split("\n").find((line) => line.includes("const ADMIN_SECTIONS")) || "";
  const adminOnlyStart = settings.indexOf('<template v-if="admin">');
  const adminOnly = settings.slice(adminOnlyStart, settings.indexOf("</template>", adminOnlyStart));
  assert.match(operatorSections, /对外 MCP/);
  assert.match(viewerSections, /对外 MCP/);
  assert.match(admin, /对外 MCP/);
  assert.doesNotMatch(operatorSections, /任务调度/);
  assert.doesNotMatch(viewerSections, /服务商|场景模型|任务调度/);
  assert.match(settings, /<ProviderSettings\b[^>]*:personal="!admin"/);
  assert.match(settings, /<SceneSettings\b[^>]*:personal="!admin"/);
  assert.match(adminOnly, /SchedulerSettings/);
  assert.doesNotMatch(adminOnly, /ExternalMcpSettings|VaultSettings/);
  assert.match(settings, /<ExternalMcpSettings :api="api" :employees="employees \|\| \[\]"/);
  assert.match(settings, /props\.admin \|\| props\.canExecute \? "providers" : "vault"/);
  const page = readFileSync("web/src/ExternalMcpSettings.vue", "utf8");
  assert.match(page, /mcpServers/);
  assert.match(page, /复制 JSON/);
  assert.match(page, /\/me\/external-mcp/);
  assert.match(page, /Streamable HTTP/);
  assert.match(capabilities, /<h3>MCP 客户端<\/h3>/);
  assert.match(capabilities, /对外 MCP/);
  assert.match(capabilities, /尚未配置 MCP/);
  assert.match(app, /function isAllowedSettingsSub\(sub\)/);
  assert.match(app, /\["vault", "external-mcp", "principles"\]\.includes\(sub\)/);
  assert.match(router, /settings: \[[^\]]*"external-mcp"[^\]]*\]/);
  assert.doesNotMatch(readFileSync("web/src/router.js", "utf8"), /ADMIN_PAGES = \[[^\]]*settings/);
  const exempt = gate.indexOf("/^\\/api\\/mcp\\/[^/]+$/");
  const origin = gate.indexOf("sameOrigin(event", exempt);
  const signIn = gate.indexOf("Please sign in");
  const manage = gate.indexOf("me\\/external-mcp");
  const adminError = gate.indexOf("Administrator permission required");
  assert.ok(exempt > 0 && exempt < origin, "the MCP endpoint is exempt before the website origin check");
  assert.ok(signIn > 0 && signIn < manage, "managing a config still requires a signed-in user");
  assert.ok(manage < adminError, "a signed-in non-admin is allowed to manage their own configs");
  assert.match(route, /path\[1\] === "external-mcp"/);
  assert.match(endpoint, /externalMcpResponse/);
  assert.equal(/^\/api\/mcp\/[^/]+$/.test("/api/mcp/xm" + "a".repeat(32)), true);
  assert.equal(/^\/api\/mcp\/[^/]+$/.test("/api/config"), false);
  assert.equal(/^\/api\/me\/external-mcp(?:\/|$)/.test("/api/me/external-mcp"), true);
  assert.equal(/^\/api\/me\/external-mcp(?:\/|$)/.test("/api/me/external-mcp/xm/rotate"), true);
  assert.equal(tokenFromHeaders(new Headers({ authorization: "Bearer one", "x-vega-mcp-token": "two" })), undefined);
});

test("two users each own their configs, and a token cannot use another user's bindings", async () => {
  const { engine, auth, close } = await fixture();
  try {
    const alice = person("u1", "alice", "operator");
    const bob = person("u2", "bob", "operator");
    const vera = person("u3", "vera", "viewer");
    assert.notEqual(alice.role, "admin");
    const zhangId = await make(engine, "老张", alice.id);
    const wangId = await make(engine, "老王", alice.id);
    const liId = await make(engine, "老李", bob.id);
    // Simulate a viewer who owns a pre-existing bot (created prior to role demotion), since viewers cannot create new bots.
    await engine.store.run("UPDATE web_users SET role='operator' WHERE id=?", vera.id);
    const readerId = await make(engine, "只读", vera.id);
    await engine.store.run("UPDATE web_users SET role='viewer' WHERE id=?", vera.id);
    const projectId = (await engine.groups.create(alice, { name: "项目群", bulletin: "老张负责", employees: [zhangId] })).id;
    const sameNameId = (await engine.groups.create(alice, { name: "老张", employees: [zhangId] })).id;
    const bobGroup = (await engine.groups.create(bob, { name: "鲍勃的群", employees: [liId] })).id;

    await assert.rejects(externalMcpApi(engine, alice, "POST", [], { name: "越权", employees: [liId], groups: [] }, ORIGIN), /只能绑定你名下的热心市民/);
    await assert.rejects(externalMcpApi(engine, alice, "POST", [], { name: "越权群", employees: [], groups: [bobGroup] }, ORIGIN), /只能绑定你已经加入的群聊/);

    const aliceConfig = await issued(engine, alice, [], { name: "爱丽丝的 Cursor", employees: [zhangId], groups: [projectId] });
    const solo = await issued(engine, alice, [], { name: "只连老王", employees: [wangId], groups: [] });
    const ambiguous = await issued(engine, alice, [], { name: "同名", employees: [zhangId], groups: [sameNameId] });
    const bobConfig = await issued(engine, bob, [], { name: "鲍勃的客户端", employees: [liId], groups: [] });
    const readerConfig = await issued(engine, vera, [], { name: "只读连接", employees: [readerId], groups: [] });
    assert.match(aliceConfig.token, /^vmcp_[A-Za-z0-9_-]{43}$/);
    assert.equal(aliceConfig.config.tokenHint, "vmcp_…" + aliceConfig.token.slice(-4));
    assert.equal("token" in aliceConfig.config, false);

    const aliceList = await listConfigs(engine, alice);
    const aliceJson = JSON.stringify(aliceList);
    for (const token of [aliceConfig.token, solo.token, bobConfig.token, readerConfig.token]) assert.equal(aliceJson.includes(token), false, "list APIs must not return raw tokens");
    assert.equal(aliceJson.includes("tokenHash"), false);
    assert.equal(aliceJson.includes(bobConfig.config.id), false, "alice cannot see bob's config");
    assert.deepEqual(aliceList.configs.map((item: { id: string }) => item.id).sort(), [aliceConfig.config.id, ambiguous.config.id, solo.config.id].sort());
    for (const item of aliceList.configs) {
      assert.equal("token" in item, false);
      assert.equal("ownerId" in item, false);
    }
    const bobList = await listConfigs(engine, bob);
    assert.deepEqual(bobList.configs.map((item: { id: string }) => item.id), [bobConfig.config.id]);
    const stored = await engine.store.object<any>("external-mcp", aliceConfig.config.id);
    assert.equal(stored.tokenHash, digest(aliceConfig.token));
    assert.equal(stored.ownerId, alice.id);
    assert.equal("token" in stored, false);
    assert.equal(await auth.authenticate(aliceConfig.token), undefined, "an MCP token is not a website session");

    await assert.rejects(externalMcpApi(engine, alice, "POST", [bobConfig.config.id, "update"], { name: "偷走" }, ORIGIN), /配置不存在/);
    await assert.rejects(externalMcpApi(engine, alice, "POST", [bobConfig.config.id, "delete"], {}, ORIGIN), /配置不存在/);
    assert.equal((await listConfigs(engine, bob)).configs.length, 1);

    const listed = await call(engine, auth, aliceConfig.config.id, aliceConfig.token, "list_targets", {});
    assert.equal(listed.isError, false);
    assert.deepEqual(listed.json.targets.map((item: TargetRef) => item.name).sort(), ["老张", "项目群"]);
    assert.equal(JSON.stringify(listed.json).includes(liId), false);
    assert.equal(JSON.stringify(listed.json).includes("老王"), false);

    const cross = await post(engine, auth, bobConfig.config.id, aliceConfig.token, rpc("tools/list", {}));
    assert.equal(cross.status, 401);
    assert.match(cross.text, /凭据无效或已停用/);
    assert.equal(cross.text.includes(aliceConfig.token), false);
    assert.equal(cross.text.includes(bobConfig.token), false);

    const queryOnly = await externalMcpResponse(new Request(ORIGIN + "/api/mcp/" + aliceConfig.config.id + "?token=query-secret-token", { method: "POST", headers: { accept: "application/json, text/event-stream", "content-type": "application/json" }, body: JSON.stringify(rpc("tools/list", {})) }), { engine, auth, configId: aliceConfig.config.id });
    const queryText = await queryOnly.text();
    assert.equal(queryOnly.status, 401);
    assert.equal(queryText.includes("query-secret-token"), false);

    const alternate = new Headers({ "x-vega-mcp-token": aliceConfig.token });
    const byHeader = await post(engine, auth, aliceConfig.config.id, undefined, rpc("tools/list", {}), alternate);
    assert.equal(byHeader.status, 200, byHeader.text);
    const mismatched = new Headers({ authorization: "Bearer " + aliceConfig.token, "x-vega-mcp-token": bobConfig.token });
    const rejected = await post(engine, auth, aliceConfig.config.id, undefined, rpc("tools/list", {}), mismatched);
    assert.equal(rejected.status, 401);
    assert.equal(rejected.text.includes(aliceConfig.token), false);

    const sent = await call(engine, auth, aliceConfig.config.id, aliceConfig.token, "send_message", { text: "给老张说做这个" });
    assert.equal(sent.isError, false, sent.text);
    assert.equal(sent.json.target.id, zhangId);
    await until(async () => (await userTexts(engine, zhangId)).includes("做这个"), "老张收到「做这个」");
    const delivered = (await employeeMessages(engine, zhangId)).find((message) => message.role === "user" && message.text === "做这个");
    assert.equal(delivered?.actorId, alice.id);
    assert.equal((await userTexts(engine, zhangId)).includes("给老张说做这个"), false);
    await waitReplies(engine, (await chatSession(engine, zhangId))!, 1);
    const reply = await call(engine, auth, aliceConfig.config.id, aliceConfig.token, "read_reply", { target: "老张", afterSeq: sent.json.afterSeq });
    assert.equal(reply.isError, false, reply.text);
    assert.equal(reply.json.running, false);
    assert.match(reply.json.summary, /收到/);
    assert.equal(JSON.stringify(reply.json).includes(aliceConfig.token), false);
    assert.equal(JSON.stringify(reply.json).includes("chatSession"), false);

    const colon = await call(engine, auth, aliceConfig.config.id, aliceConfig.token, "send_message", { text: "给老张说：写报告" });
    assert.equal(colon.isError, false, colon.text);
    await until(async () => (await userTexts(engine, zhangId)).includes("写报告"), "冒号后的正文");
    await waitReplies(engine, (await chatSession(engine, zhangId))!, 2);

    const named = await call(engine, auth, aliceConfig.config.id, aliceConfig.token, "send_message", { target: "老张", message: "直接说" });
    assert.equal(named.isError, false, named.text);
    await until(async () => (await userTexts(engine, zhangId)).includes("直接说"));
    await waitReplies(engine, (await chatSession(engine, zhangId))!, 3);

    const beforeGroup = (await groupMessages(engine, projectId)).length;
    const grouped = await call(engine, auth, aliceConfig.config.id, aliceConfig.token, "send_message", { text: "给项目群说@老张 看一下" });
    assert.equal(grouped.isError, false, grouped.text);
    assert.equal(grouped.json.target.id, projectId);
    await until(async () => (await groupMessages(engine, projectId)).some((message) => message.role === "user" && message.text === "@老张 看一下" && message.author?.id === alice.id));
    await waitReplies(engine, (await engine.groups.get(projectId))!.session, 1);
    assert.ok((await groupMessages(engine, projectId)).length > beforeGroup);

    const unknown = await call(engine, auth, aliceConfig.config.id, aliceConfig.token, "send_message", { text: "给小李说你好" });
    assert.equal(unknown.isError, true);
    assert.match(unknown.json.error, /小李/);
    assert.equal(unknown.json.candidates.some((item: TargetRef) => item.id === liId || item.name === "老王"), false);
    assert.equal((await userTexts(engine, zhangId)).includes("你好"), false);
    assert.equal(await chatSession(engine, wangId), undefined);
    assert.equal(await chatSession(engine, liId), undefined);

    const beforeAmbiguous = (await userTexts(engine, zhangId)).length;
    const beforeSame = (await groupMessages(engine, sameNameId)).length;
    const both = await call(engine, auth, ambiguous.config.id, ambiguous.token, "send_message", { text: "给老张说别猜" });
    assert.equal(both.isError, true);
    assert.match(both.json.error, /多个对象/);
    assert.deepEqual(both.json.candidates.map((item: TargetRef) => item.id).sort(), [sameNameId, zhangId].sort());
    assert.equal((await userTexts(engine, zhangId)).length, beforeAmbiguous);
    assert.equal((await groupMessages(engine, sameNameId)).length, beforeSame);
    const byId = await call(engine, auth, ambiguous.config.id, ambiguous.token, "send_message", { target: zhangId, message: "按 ID 发给热心市民" });
    assert.equal(byId.isError, false, byId.text);
    await until(async () => (await userTexts(engine, zhangId)).includes("按 ID 发给热心市民"));
    await waitReplies(engine, (await chatSession(engine, zhangId))!, 4);

    const beforeConflict = (await userTexts(engine, zhangId)).length;
    const conflict = await call(engine, auth, aliceConfig.config.id, aliceConfig.token, "send_message", { target: projectId, text: "给老张说不要发到群里" });
    assert.equal(conflict.isError, true);
    assert.match(conflict.json.error, /不是同一个/);
    assert.equal((await userTexts(engine, zhangId)).length, beforeConflict);

    const setup = await call(engine, auth, aliceConfig.config.id, aliceConfig.token, "send_message", { text: "给老张说/setup 把模型改了" });
    assert(!setup.isError);
    assert((await userTexts(engine, zhangId)).some((text) => text.includes("/setup")));

    const stolen = await call(engine, auth, aliceConfig.config.id, aliceConfig.token, "send_message", { target: liId, message: "偷偷说" });
    assert.equal(stolen.isError, true);
    assert.equal(JSON.stringify(stolen.json.candidates).includes(liId), false);
    assert.equal(await chatSession(engine, liId), undefined);
    const otherToken = await call(engine, auth, solo.config.id, solo.token, "send_message", { target: zhangId, message: "老王的令牌找老张" });
    assert.equal(otherToken.isError, true);
    assert.equal((await userTexts(engine, zhangId)).includes("老王的令牌找老张"), false);

    const alone = await call(engine, auth, solo.config.id, solo.token, "send_message", { message: "单独去做" });
    assert.equal(alone.isError, false, alone.text);
    assert.equal(alone.json.target.id, wangId);
    await until(async () => (await userTexts(engine, wangId)).includes("单独去做"));
    const wangSession = (await chatSession(engine, wangId))!;
    await waitReplies(engine, wangSession, 1);
    const missed = (await userTexts(engine, wangId)).length;
    const notHim = await call(engine, auth, solo.config.id, solo.token, "send_message", { text: "给小李说你好" });
    assert.equal(notHim.isError, true);
    assert.equal((await userTexts(engine, wangId)).length, missed, "a named miss does not fall through to the only bound bot");

    const denied = await call(engine, auth, readerConfig.config.id, readerConfig.token, "send_message", { message: "只读也想说" });
    assert.equal(denied.isError, true);
    assert.match(denied.json.error, /只读账号不能执行操作/);
    assert.equal(await chatSession(engine, readerId), undefined);
    const readable = await call(engine, auth, readerConfig.config.id, readerConfig.token, "list_targets", {});
    assert.equal(readable.isError, false);
    assert.equal(readable.json.targets[0].id, readerId);

    await externalMcpApi(engine, alice, "POST", [solo.config.id, "update"], { enabled: false }, ORIGIN);
    const disabled = await post(engine, auth, solo.config.id, solo.token, rpc("tools/list", {}));
    assert.equal(disabled.status, 401);
    assert.match(disabled.text, new RegExp(EXTERNAL_MCP_REJECTED));
    const still = await call(engine, auth, aliceConfig.config.id, aliceConfig.token, "list_targets", {});
    assert.equal(still.isError, false, "disabling one config leaves the others working");
    const bobStill = await call(engine, auth, bobConfig.config.id, bobConfig.token, "list_targets", {});
    assert.equal(bobStill.json.targets[0].id, liId);
    await externalMcpApi(engine, alice, "POST", [solo.config.id, "update"], { enabled: true }, ORIGIN);
    assert.equal((await call(engine, auth, solo.config.id, solo.token, "list_targets", {})).isError, false);

    await externalMcpApi(engine, alice, "POST", [solo.config.id, "revoke"], {}, ORIGIN);
    assert.equal((await post(engine, auth, solo.config.id, solo.token, rpc("tools/list", {}))).status, 401);
    const rotated = await issued(engine, alice, [solo.config.id, "rotate"], {});
    assert.notEqual(rotated.token, solo.token);
    assert.equal((await post(engine, auth, solo.config.id, solo.token, rpc("tools/list", {}))).status, 401, "the previous token dies on rotate");
    assert.equal((await call(engine, auth, solo.config.id, rotated.token, "list_targets", {})).isError, false);
    assert.equal(JSON.stringify(await externalMcpApi(engine, alice, "GET", [], {}, ORIGIN)).includes(rotated.token), false);

    const kept = await userTexts(engine, wangId);
    await externalMcpApi(engine, alice, "POST", [solo.config.id, "delete"], {}, ORIGIN);
    assert.deepEqual(await userTexts(engine, wangId), kept, "deleting a config leaves the conversation");
    assert.equal((await post(engine, auth, solo.config.id, rotated.token, rpc("tools/list", {}))).status, 401);

    await engine.store.run("UPDATE web_users SET disabled=1 WHERE id=?", alice.id);
    assert.equal((await post(engine, auth, aliceConfig.config.id, aliceConfig.token, rpc("tools/list", {}))).status, 401);
    await engine.store.run("UPDATE web_users SET disabled=0 WHERE id=?", alice.id);
    const get = await externalMcpResponse(new Request(ORIGIN + "/api/mcp/" + aliceConfig.config.id, { method: "GET", headers: { authorization: "Bearer " + aliceConfig.token, accept: "text/event-stream" } }), { engine, auth, configId: aliceConfig.config.id });
    assert.equal(get.status, 405);
    await get.body?.cancel();
  } finally {
    await close();
  }
});

test("a non-admin connects with the MCP client and reaches only their own bot", async () => {
  const { engine, auth, close } = await fixture();
  let client: Client | undefined;
  let stop = async () => {};
  try {
    const alice = person("u1", "alice", "operator");
    assert.notEqual(alice.role, "admin");
    const zhangId = await make(engine, "老张", alice.id);
    await make(engine, "老王", alice.id);
    const created = await issued(engine, alice, [], { name: "我的客户端", employees: [zhangId], groups: [] });
    const endpoint = await serve(async (request, id) => externalMcpResponse(request, { engine, auth, configId: id }));
    stop = endpoint.close;
    client = new Client({ name: "vega-test", version: "0.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(endpoint.base + "/api/mcp/" + created.config.id), {
      requestInit: { headers: { Authorization: "Bearer " + created.token } },
    });
    await client.connect(transport);
    const tools = await client.listTools();
    assert.deepEqual(tools.tools.map((tool) => tool.name).sort(), ["list_targets","nova_preview","nova_result","nova_take","nova_tasks","nova_verify","read_reply","send_message"]);
    const targets = payload(await client.callTool({ name: "list_targets", arguments: {} }));
    assert.deepEqual(targets.json.targets.map((item: TargetRef) => item.id), [zhangId]);
    const sent = payload(await client.callTool({ name: "send_message", arguments: { text: "给老张说从客户端来" } }));
    assert.equal(sent.isError, false, sent.text);
    assert.equal(sent.json.target.id, zhangId);
    await until(async () => (await userTexts(engine, zhangId)).includes("从客户端来"));
    const session = (await chatSession(engine, zhangId))!;
    await waitReplies(engine, session, 1);
    const reply = payload(await client.callTool({ name: "read_reply", arguments: { afterSeq: sent.json.afterSeq } }));
    assert.match(reply.json.summary, /收到/);
    assert.equal((await employeeMessages(engine, zhangId)).some((message) => message.role === "user" && message.actorId === alice.id && message.text === "从客户端来"), true);
  } finally {
    await client?.close().catch(() => {});
    await stop();
    await close();
  }
});

function thrown(text: string, explicit: string, targets: TargetRef[]) {
  try {
    interpretDelivery(text, explicit, targets);
  } catch (error) {
    return error;
  }
  assert.fail("expected a routing error for " + text);
}

function person(id: string, username: string, role: User["role"]): User {
  return { id, username, role, disabled: false, createdAt: 0, lastLogin: 0 };
}
function rpc(method: string, params: unknown, id = 1) {
  return { jsonrpc: "2.0", id, method, params };
}
async function fixture() {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  await store.put("config", { scenes: { lightweight: ["fixture/model"], coding: ["fixture/model"] }, provider: { fixture: { api: "openai-completions", baseURL: "https://unused.test", models: { model: { limit: { context: 128000, output: 8192 } } } } } });
  for (const [id, name, role] of [["u1", "alice", "operator"], ["u2", "bob", "operator"], ["u3", "vera", "viewer"]])
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", id, name, "x", role, 0, Date.now(), 0);
  engine.providers.chat = (async (_model: unknown, system: string) => {
    if (system === NARRATOR_SYSTEM) return { role: "assistant", calls: [{ id: "n", name: "route_message", arguments: { targets: [], reason: "闲聊" } }] };
    if (system === GROUP_INTENT_SYSTEM) return { role: "assistant", calls: [{ id: "gi", name: "judge_intent", arguments: { intent: "work", teamwork: false, reason: "work" } }] };
    return { role: "assistant", model: "fixture/model", text: "收到" };
  }) as typeof engine.providers.chat;
  const auth = new Auth(store, "");
  return { store, engine, auth, close: async () => { await engine.close(); await store.close(); } };
}
async function make(engine: Engine, name: string, ownerId: string) {
  return (await engine.employee.create({ name }, ownerId)).id as string;
}
async function employeeMessages(engine: Engine, employeeId: string) {
  const session = await chatSession(engine, employeeId);
  return session ? engine.store.messages(session) : [];
}
async function chatSession(engine: Engine, employeeId: string) {
  return (await (await engine.employee.for(employeeId)).profile()).chatSession;
}
async function userTexts(engine: Engine, employeeId: string) {
  return (await employeeMessages(engine, employeeId)).flatMap((message) => message.role === "user" && typeof message.text === "string" ? [message.text] : []);
}
async function issued(engine: Engine, user: User, path: string[], body: Record<string, unknown>) {
  const result = await externalMcpApi(engine, user, "POST", path, body, ORIGIN) as { token: string; config: { id: string; tokenHint: string; url: string } };
  assert.equal(typeof result.token, "string");
  assert.equal(typeof result.config?.id, "string");
  return result;
}
async function listConfigs(engine: Engine, user: User) {
  const result = await externalMcpApi(engine, user, "GET", [], {}, ORIGIN) as { configs: { id: string }[] };
  assert.ok(Array.isArray(result.configs));
  return result;
}
async function groupMessages(engine: Engine, groupId: string) {
  return engine.store.messages((await engine.groups.get(groupId))!.session);
}
const until = async (ready: () => boolean | Promise<boolean>, label = "condition") => {
  for (let i = 0; i < 800 && !await ready(); i++) await sleep(10);
  assert.equal(await ready(), true, label);
};
async function waitReplies(engine: Engine, session: string, count: number) {
  await until(async () => (await engine.store.messages(session)).filter((message) => message.role === "assistant" && message.text === "收到" && !message.notice).length >= count, "reply " + count + " in " + session);
  await until(() => engine.active.size === 0, "turn still running");
}
async function post(engine: Engine, auth: Auth, configId: string, token: string | undefined, message: unknown, extra?: Headers) {
  const headers = new Headers(extra);
  if (token) headers.set("authorization", "Bearer " + token);
  if (!headers.has("accept")) headers.set("accept", "application/json, text/event-stream");
  if (!headers.has("content-type")) headers.set("content-type", "application/json");
  const response = await externalMcpResponse(new Request(ORIGIN + "/api/mcp/" + configId, { method: "POST", headers, body: JSON.stringify(message) }), { engine, auth, configId });
  const text = await response.text();
  let json: any;
  try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
  return { status: response.status, text, json };
}
async function call(engine: Engine, auth: Auth, configId: string, token: string, name: string, args: Record<string, unknown>) {
  const response = await post(engine, auth, configId, token, rpc("tools/call", { name, arguments: args }));
  assert.equal(response.status, 200, response.text);
  const text = response.json.result.content[0].text as string;
  return { isError: !!response.json.result.isError, text, json: JSON.parse(text) };
}
function payload(result: unknown) {
  const value = result as { isError?: boolean; content?: { type: string; text?: string }[] };
  const text = value.content?.find((item) => item.type === "text")?.text || "";
  return { isError: !!value.isError, text, json: JSON.parse(text) };
}
/** Tiny HTTP server so the official MCP client connects the same way Cursor would. */
async function serve(handler: (request: Request, configId: string) => Promise<Response>) {
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      const method = req.method || "GET";
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (value == null || ["host", "connection", "keep-alive", "transfer-encoding", "content-length", "upgrade", "te", "trailer"].includes(key)) continue;
        for (const item of Array.isArray(value) ? value : [value]) headers.append(key, item);
      }
      const request = new Request("http://127.0.0.1" + (req.url || "/"), { method, headers, body: method === "GET" || method === "HEAD" ? undefined : Buffer.concat(chunks) });
      const id = new URL(request.url).pathname.split("/").pop() || "";
      const response = await handler(request, id);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      res.statusCode = 500;
      res.end(String(error));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { base: "http://127.0.0.1:" + port, close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())) };
}

test("Nova handoff · standard authenticated MCP works through a gateway that strips the old selector", async () => {
  const { engine, auth, close } = await fixture();
  const alice = person("u1", "alice", "operator");
  const target = await make(engine, "验收", alice.id);
  const other = await make(engine, "不在连接范围内", alice.id);
  const granted = await issued(engine, alice, [], { name: "granted", employees: [target], groups: [] });
  const ordinary = await issued(engine, alice, [], { name: "ordinary", employees: [target], groups: [] });
  const stripped = new Set<string>();
  const endpoint = await serve(async (request, configId) => {
    if (new URL(request.url).pathname.startsWith("/gateway/")) {
      const headers = new Headers(request.headers);
      if (request.method === "POST" && headers.has("x-nova-desktop")) {
        const body = await request.clone().json();
        if (typeof body?.method === "string") stripped.add(body.method);
      }
      headers.delete("x-nova-desktop");
      request = new Request(request, { headers });
    }
    return externalMcpResponse(request, { engine, auth, configId });
  });
  const clients: Client[] = [];
  const original = process.env.VEGA_NOVA_GRANTS;
  const open = async (connection: typeof granted, legacy = false, gateway = false, token = connection.token) => {
    const client = new Client({ name: "mcp-client", version: "1" });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(
      new URL(endpoint.base + (gateway ? "/gateway" : "") + "/api/mcp/" + connection.config.id),
      { requestInit: { headers: { Authorization: "Bearer " + token, ...(legacy && { "X-Nova-Desktop": "1" }) } } },
    ));
    return client;
  };
  const names = async (client: Client) => (await client.listTools()).tools.map(tool => tool.name).sort();
  const call = async (client: Client, name: string, args: Record<string, string> = {}) =>
    payload(await client.callTool({ name, arguments: { target, ...args } }));
  const baseNames = ["list_targets", "read_reply", "send_message"];
  const allNames = [...baseNames, "nova_preview", "nova_result", "nova_take", "nova_tasks", "nova_verify"].sort();
  const repo = "https://example.invalid/fixture.git";
  const grant = { configId: granted.config.id, employeeId: target, repo, root: "/fixture-only", actions: ["read"] };
  try {
    delete process.env.VEGA_NOVA_GRANTS;
    const normal = await open(granted);
    assert.deepEqual(normal.getServerCapabilities()?.experimental?.["vega.novaDesktop"], { version: 1, enabled: true });
    assert.deepEqual(await names(normal), allNames);
    assert.equal((await call(normal, "nova_tasks")).isError, true);

    process.env.VEGA_NOVA_GRANTS = JSON.stringify([{ ...grant, employeeId: other }]);
    assert.deepEqual((await open(granted)).getServerCapabilities()?.experimental?.["vega.novaDesktop"], { version: 1, enabled: true });
    assert.deepEqual(await names(normal), allNames, "discoverability is uniform even with no usable binding");
    assert.equal((await call(normal, "nova_tasks", { target: other })).isError, true);
    for (const invalidGrants of [[{ ...grant, actions: ["verify"] }], [grant, { ...grant, actions: ["take"] }]]) {
      process.env.VEGA_NOVA_GRANTS = JSON.stringify(invalidGrants);
      assert.deepEqual((await open(granted)).getServerCapabilities()?.experimental?.["vega.novaDesktop"], { version: 1, enabled: true });
      assert.deepEqual(await names(normal), allNames, "discovery does not imply any action permission");
      assert.equal((await call(normal, "nova_tasks")).isError, true);
    }

    process.env.VEGA_NOVA_GRANTS = JSON.stringify([grant]);
    const standard = await open(granted);
    const legacy = await open(granted, true);
    const gateway = await open(granted, true, true);
    for (const client of [standard, legacy, gateway]) {
      assert.deepEqual(client.getServerCapabilities()?.experimental?.["vega.novaDesktop"], { version: 1, enabled: true });
    }
    for (const client of [normal, standard, legacy, gateway]) {
      assert.deepEqual(await names(client), allNames);
      const result = await call(client, "nova_tasks");
      assert.equal(result.isError, false, result.text);
      assert.equal(result.json.repo, repo);
      assert.deepEqual(result.json.actions, ["read"]);
      assert.deepEqual(result.json.tasks, []);
    }
    assert.ok(["initialize", "tools/list", "tools/call"].every(method => stripped.has(method)),
      "the old header was removed before every tested handshake/list/call entered Vega");

    const wrongExport = await open(ordinary, true);
    assert.deepEqual(wrongExport.getServerCapabilities()?.experimental?.["vega.novaDesktop"], { version: 1, enabled: true });
    assert.deepEqual(await names(wrongExport), allNames);
    assert.equal((await call(wrongExport, "nova_tasks")).isError, true);
    await assert.rejects(open(granted, true, true, ordinary.token), { code: 401, message: new RegExp(EXTERNAL_MCP_REJECTED) });
    assert.equal((await call(normal, "nova_tasks", { target: other })).isError, true);
    assert.equal((await call(normal, "nova_tasks_extra")).isError, true);
    const denied = await call(gateway, "nova_take", { taskId: "fixture-task", requestId: "fixture-request-001", revision: "fixture-revision" });
    assert.equal(denied.isError, true);
    assert.match(denied.text, /当前连接没有相应权限/);
  } finally {
    if (original === undefined) delete process.env.VEGA_NOVA_GRANTS;
    else process.env.VEGA_NOVA_GRANTS = original;
    await Promise.all(clients.map(client => client.close()));
    await endpoint.close();
    await close();
  }
});

test("Nova standard MCP · scoped verification, exact receipts, evidence, immutable claim", async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { execFileSync } = await import("node:child_process");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { recordPhaseInBrief } = await import("../server/core/phase-context");
  const { engine, auth, close } = await fixture();
  const alice = person("u1", "alice", "operator");
  const target = await make(engine, "验收", alice.id);
  const issuedToken = await issued(engine, alice, [], { name: "desktop", employees: [target], groups: [] });
  const root = mkdtempSync(join(tmpdir(), "vega-nova-"));
  const repo = join(root, "remote.git");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
  const endpoint = await serve((request, configId) => externalMcpResponse(request, { engine, auth, configId }));
  const client = new Client({ name: "nova", version: "1" });
  const original = process.env.VEGA_NOVA_GRANTS;
  delete process.env.VEGA_NOVA_GRANTS;
  try {

    const source = join(root, "source");
    git(root, "init", "-b", "trial", "-q", source);
    writeFileSync(join(source, "sample.txt"), "ok\n");
    writeFileSync(join(source, "sample.cjs"), "module.exports = 1;\n");
    writeFileSync(join(source,"fail.cjs"),"throw new Error('intentional fixture failure');\n");
    git(source, "add", ".");
    git(source, "-c", "user.name=Tester", "-c", "user.email=fixture@example.org", "commit", "-qm", "fixture");
    git(root, "clone", "--bare", "--local", source, repo);
    const sha = git(source, "rev-parse", "HEAD"),
      tree = git(source, "rev-parse", "HEAD^{tree}");
    await client.connect(
      new StreamableHTTPClientTransport(new URL(endpoint.base + "/api/mcp/" + issuedToken.config.id), {
        requestInit: { headers: { Authorization: "Bearer " + issuedToken.token } },
      }),
    );
    assert.deepEqual(client.getServerCapabilities()?.experimental?.["vega.novaDesktop"], { version: 1, enabled: true });
    const send = async (name: string, args: Record<string, unknown> = {}) =>
      payload(await client.callTool({ name, arguments: { target, ...args } }));
    const verified = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await send(name, args);
      assert.equal(result.isError, false, result.text);
      return result.json;
    };
    const allow = (actions: string[], checks=["node --check sample.cjs"]) =>
      (process.env.VEGA_NOVA_GRANTS = JSON.stringify([
        { configId: issuedToken.config.id, employeeId: target, root, repo, actions, checks },
      ]));
    assert.equal((await client.listTools()).tools.length, 8);
    assert.equal((await send("nova_tasks")).isError, true);
    const requestId = "test-request-id-0001";
    const input = {
      suite: JSON.stringify(["node --check sample.cjs"]),
      repo,
      stage: "fixture",
      requestId,
      criteria: "sample.txt contains ok",
      sha,
      tree,
      ref: "refs/heads/trial",
    };
    allow(["read"]);
    const granted = new Client({ name: "nova-granted", version: "1" });
    await granted.connect(
      new StreamableHTTPClientTransport(new URL(endpoint.base + "/api/mcp/" + issuedToken.config.id), {
        requestInit: { headers: { Authorization: "Bearer " + issuedToken.token } },
      }),
    );
    try {
      assert.deepEqual(granted.getServerCapabilities()?.experimental?.["vega.novaDesktop"], { version: 1, enabled: true });
      const names = (await granted.listTools()).tools.map((tool) => tool.name).sort();
      assert.deepEqual(names, ["list_targets", "nova_preview", "nova_result", "nova_take", "nova_tasks", "nova_verify", "read_reply", "send_message"].sort());
    } finally {
      await granted.close();
    }
    assert.equal((await send("nova_verify", input)).isError, true);
    allow(["read", "verify", "take"]);
    assert.equal((await send("nova_tasks", { target: "other" })).isError, true);
    assert.equal((await send("nova_verify", { ...input, sha: "0".repeat(40) })).isError, true);
    assert.equal((await verified("nova_tasks")).tasks.length, 0);
    assert.equal((await send("nova_verify", { ...input, suite: '["other"]' })).isError, true);
    const [one, two] = await Promise.all([verified("nova_verify", input), verified("nova_verify", input)]);
    assert.equal(one.taskId, two.taskId);
    assert.equal((await verified("nova_tasks")).tasks.length, 1);
    assert.equal((await send("nova_verify", { ...input, criteria: "different" })).isError, true);
    const employee = await engine.employee.for(target);
    assert.equal((await send("nova_result", { requestId, taskId: one.taskId, sha: "f".repeat(40) })).isError, true);
    const task = (await employee.findTask(one.taskId))!;
    assert.notEqual(task.cwd, source);
    assert.equal(git(task.cwd, "rev-parse", "HEAD"), sha);
    const session = await engine.store.newSession({
      title: "fixture",
      cwd: task.cwd,
      taskId: task.id,
      ownerId: alice.id,
      employeeId: target, asyncCoordinator:true, novaChecks:["node --check sample.cjs"],
    });
    const taskId = task.id;
    await employee.update((s) => Object.assign(employee.task(s, taskId), { status: "running", workSession: session.id }));
    assert.equal((await send("nova_preview", { taskId })).isError, true);
    await employee.update((s) =>
      Object.assign(employee.task(s, taskId), { status: "done", summary: "[PASS] sample", deliveryQuality: "full" }),
    );
    assert.equal((await verified("nova_result", { requestId })).verdict, "blocked");
    const command = "node --check sample.cjs";
    assert.equal(git(task.cwd, "status", "--porcelain"), "");
    await recordPhaseInBrief(engine.store, session.id, {
      taskId,
      phaseSession: "phase1",
      role: "code_agent",
      seq: 1,
      status: "completed",
      verificationStatus: "verified",
      task: "status",
      result: "ok",
      evidence: { filesChanged: [], commands: [{ command, exitCode: 0 }], failedCommands: 0, passedChecks: 1 },
    });
    assert.equal((await verified("nova_result",{requestId})).verdict,"blocked","phase-summary alone is not a host process receipt");
    const {Tools} = await import("../server/core/tools");
    const tools = await Tools.create(engine,session,await engine.config(),new AbortController().signal,()=>{});
    const run = (args: Record<string,unknown>)=>tools.execute({id:"fixture-call",name:"bash",arguments:args},{} as never);
    await employee.update(s=>{employee.task(s,taskId).status="running";});
    await assert.rejects(run({command:"git status"}),/已授权/);
    await assert.rejects(run({command,background:true}),/已授权/);
    await assert.rejects(run({command,target:"client"}),/禁止转移/);
    allow(["read"]);
    await assert.rejects(run({command}),/权限/);
    allow(["read","verify","take"]);
    const checked = await run({command});
    assert.equal(checked.value.exitCode,0);
    await employee.update(s=>{employee.task(s,taskId).status="done";});
    const report = await verified("nova_result", { requestId });
    assert.equal(report.verdict, "passed", JSON.stringify(report));
    assert.equal(report.evidence[0].checks[0], command);
    writeFileSync(join(task.cwd, "sample.txt"), "changed\n");
    writeFileSync(join(task.cwd, "new.txt"), "extra\n");
    assert.equal((await verified("nova_result", { requestId })).verdict, "blocked");
    const inventory = ()=>[git(task.cwd,"count-objects","-v"),git(task.cwd,"ls-files","--stage")];
    const beforePreview=inventory();
    writeFileSync(join(task.cwd, "ordinary.txt"), "token=fixture-only-placeholder");
    assert.equal((await send("nova_preview", {taskId})).isError,true);
    assert.deepEqual(inventory(),beforePreview,"rejected contents never enter the task object store");
    rmSync(join(task.cwd, "ordinary.txt"));
    writeFileSync(join(task.cwd, ".env"), "private");
    assert.equal((await send("nova_preview", { taskId })).isError, true);
    rmSync(join(task.cwd, ".env"));
    const preview = await verified("nova_preview", { taskId });
    assert.deepEqual(preview.files, ["new.txt", "sample.txt"]);
    assert.deepEqual(inventory(),beforePreview,"preview never changes the task object store or index");
    const claim = { taskId, requestId: "claim-request-000111", revision: preview.revision };
    assert.equal((await send("nova_take", { ...claim, revision: "old" })).isError, true);
    const takeover = await verified("nova_take", claim);
    assert.equal(takeover.sealed, true);
    assert.match(Buffer.from(takeover.patch, "base64").toString(), /changed/);
    assert.deepEqual(await verified("nova_take", claim), takeover);
    assert.equal((await send("nova_take", { ...claim, requestId: "claim-request-000222" })).isError, true);
    assert.equal((await employee.findTask(taskId))?.status, "sealed");
    allow(["read"]);
    assert.equal((await send("nova_take", claim)).isError, true);
    const failing="node --test fail.cjs", secondId="test-fail-exit-00001";
    allow(["read","verify"],[failing]);
    const second=await verified("nova_verify",{...input,requestId:secondId,suite:JSON.stringify([failing])});
    const other=(await employee.findTask(second.taskId))!;
    const secondSession=await engine.store.newSession({taskId:other.id,employeeId:target,ownerId:alice.id,cwd:other.cwd,
      asyncCoordinator:true,novaChecks:[failing]});
    await employee.update(s=>Object.assign(employee.task(s,other.id),{status:"running",workSession:secondSession.id}));
    const failTools=await Tools.create(engine,secondSession,await engine.config(),new AbortController().signal,()=>{});
    const fail=await failTools.execute({id:"real-failure",name:"bash",arguments:{command:failing}},{} as never);
    assert.notEqual(fail.value.exitCode,0);
    await employee.update(s=>Object.assign(employee.task(s,other.id),{status:"done",summary:"[PASS] model text",deliveryQuality:"full"}));
    assert.equal((await verified("nova_result",{requestId:secondId})).verdict,"failed","green prose cannot override nonzero exit");
  } finally {
    if (original === undefined) delete process.env.VEGA_NOVA_GRANTS;
    else process.env.VEGA_NOVA_GRANTS = original;
    await client.close();
    await endpoint.close();
    await close();
    rmSync(root, { recursive: true, force: true });
  }
});
