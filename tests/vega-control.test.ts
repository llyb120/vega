import { externalMcpApi } from "../server/core/external-mcp";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store, type Session } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Tools } from "../server/core/tools";
import { Redactor, type Obj } from "../server/core/util";
import { botDialog, changeShare } from "../server/core/bot-sharing";
import { decideVegaControl } from "../server/core/vega-control";
import { effectiveWorkPrinciples, getWorkPrinciples, savePrincipleItems, setWorkPrinciples, workPrincipleDocument } from "../server/core/work-principles";

async function fixture() {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  for (const [id, role] of [["alice", "admin"], ["bob", "operator"], ["eve", "viewer"]]) {
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", id, id, "unused", role, 0, Date.now(), 0);
  }
  await store.put("config", {
    model: "demo/model", scenes: { lightweight: ["demo/model"], computer: ["demo/model"] },
    provider: { demo: { api: "openai-completions", apiKey: "secret-fixture", baseURL: "https://example.test/v1",
      models: { model: { modalities: { input: ["text", "image"] }, limit: { context: 128000, output: 8192 } } } } },
  });
  const emp = await engine.employee.for((await engine.employee.create({ name: "小周", instruction: "保留旧内容" }, "alice")).id);
  const chat = await emp.chat("alice");
  const create = async (session: Session) => Tools.create(engine, session, await engine.config(session), new AbortController().signal, () => {});
  async function sender(session: Session) {
    const tools = await create(session);
    const actorId = session.botUserId || session.ownerId!;
    await store.append(session.id, { role: "user", actorId, text: "帮我调整设置", webControl: true });
    return async (args: Obj) => {
      const call = { id: "control", name: "vega_control", arguments: args };
      const result = await tools.execute(call, {} as any);
      await engine.outcome(session.id, call, result, () => {}, new Redactor(), false, undefined, session);
      const seq = await store.lastSeq(session.id);
      return { seq, result, decide: (decision = "apply", actor = actorId) =>
        decideVegaControl(engine, session.employeeId!, actor, { session: session.id, seq, decision }) };
    };
  }
  return { engine, store, emp, chat, sender, create, close: async () => { await engine.close(); await store.close(); } };
}

const one = { id: "r1", title: "交付", content: "先给结论", enabled: true };
const two = { id: "r2", title: "验证", content: "列出测试", enabled: true };
test("principles preserve older text, reject conflicts and invalid edits and keep merged instructions on the existing path", async t => {
  const { store, emp, close } = await fixture();
  t.after(close);
  await setWorkPrinciples(store, "alice", "旧\n\n原则");
  const old = await workPrincipleDocument(store, "alice");
  assert.equal(old.items.length, 1);
  assert.equal(old.items[0].content, "旧\n\n原则");
  await savePrincipleItems(store, "alice", [two, one], old.items);
  assert.equal(await getWorkPrinciples(store, "alice"), "列出测试\n\n先给结论");
  await setWorkPrinciples(store, "alice", "列出测试\n\n先给结论");
  assert.deepEqual((await workPrincipleDocument(store, "alice")).items, [two, one]);
  await assert.rejects(savePrincipleItems(store, "alice", [], old.items), /重新加载/);
  for (const raw of [[one, one], [{ ...one, title: " " }], [{ ...one, enabled: 1 }], [{ ...two, content: "字".repeat(7998) }, one]])
    await assert.rejects(savePrincipleItems(store, "alice", raw));
  assert.equal(await getWorkPrinciples(store, "bob"), "");
  await emp.control({ action: "settings", instructionItems: [one, { ...two, enabled: false }], instruction: "伪造合并文本" });
  const p = await emp.profile();
  assert.equal(p.instruction, one.content);
  assert.equal(effectiveWorkPrinciples(await getWorkPrinciples(store, "alice"), p.instruction), "列出测试\n\n先给结论\n\n先给结论");
  await emp.control({ action: "settings", instruction: p.instruction });
  assert.equal((await emp.profile()).instructionItems?.length, 2);
  await assert.rejects(emp.control({ action: "settings", instructionItems: [], expectedInstructionItems: [two] }), /重新加载/);
  await emp.control({ action: "settings", instruction: "旧客户端改动" });
  assert.equal((await emp.profile()).instructionItems, undefined);
});

test("a real conversation only proposes, approval binds to a single persisted diff and updates the chat revision", async t => {
  const { engine, chat, store, emp, close } = await fixture();
  t.after(close);
  let requests = 0;
  engine.providers.chat = async (_model, _system, _rows, tools) => {
    assert(tools.some(tool => tool.name === "vega_control"));
    if (++requests === 1) return { role: "assistant", text: "", calls: [{ id: "config", name: "vega_control", arguments: {
      action: "propose", area: "principles", changes: [{ key: "add", title: "交付", content: "先给结论" }],
    } }] };
    return { role: "assistant", text: "请核对这条公共原则。" };
  };
  await engine.run(chat.id, { role: "user", actorId: "alice", webControl: true, text: "加一条公共工作原则，交付时先给结论" });
  const rows = await store.messages(chat.id);
  const row = rows.find(r => r.vegaControl);
  assert.equal(row?.vegaControl?.status, "pending", JSON.stringify(rows.map(m => m.text)));
  assert.equal(await getWorkPrinciples(store, "alice"), "");
  const input = { session: chat.id, seq: row!.seq, decision: "apply", changes: [{ key: "add", content: "不能用客户端替换" }] };
  await assert.rejects(decideVegaControl(engine, emp.employeeId, "bob", input));
  const results = await Promise.allSettled([1, 2].map(() => decideVegaControl(engine, emp.employeeId, "alice", input)));
  assert.equal(results.filter(outcome => outcome.status === "fulfilled").length, 1, JSON.stringify(results));
  assert.equal(await getWorkPrinciples(store, "alice"), "先给结论");
  const changed = await store.message(chat.id, row!.seq!);
  assert.equal(changed?.vegaControl?.status, "applied");
  assert.equal(changed?.text, row!.text, "approval must not rewrite the frozen tool response");
  assert((await store.updatedMessageSeqs(chat.id)).seqs.includes(row!.seq!));
  assert.equal((await emp.state()).tasks.length, 0);
});

test("configuration is restricted to web DMs and granted sections, including a fresh check after revocation", async t => {
  const { sender, store, emp, create, chat, close } = await fixture();
  t.after(close);
  const owner = { id: "alice", role: "admin" };
  for (const session of [{ ...chat, groupId: "group" }, { ...chat, taskId: "task" }, { ...chat, readOnly: true }])
    assert(!(await (await create(session)).definitions()).some(tool => tool.name === "vega_control"));
  const tool = await create(chat);
  await store.append(chat.id, { role: "user", actorId: "alice", text: "非网页请求" });
  await assert.rejects(tool.execute({ id: "1", name: "vega_control", arguments: { action: "list" } }, {} as any), /私聊/);
  await changeShare(emp, owner, { userId: "bob", access: "use", settings: false, principles: true });
  const dialog = await botDialog(emp, { id: "bob", role: "operator" });
  const send = await sender(dialog);
  const areas = (await send({ action: "list" })).result.value.areas;
  assert(areas.privatePrinciples && !areas.bot && !areas.principles && !areas.scenes);
  for (const area of ["bot", "principles", "mcp", "budget", "scenes", "scheduler", "triggers", "creation"])
    await assert.rejects(send({ action: "read", area }), /授权/);
  await assert.rejects(send({ action: "read", area: "privatePrinciples", userId: "alice" }), /不接受字段/);
  const edit = await send({ action: "propose", area: "privatePrinciples", changes: [{ key: "update", id: "original", title: "新标题" }] });
  await changeShare(emp, owner, { userId: "bob", access: "use", settings: true, principles: false });
  await assert.rejects(edit.decide(), /权限/);
  await assert.rejects(send({ action: "propose", area: "bot", changes: [{ key: "experimentalAlignment", value: true }] }));
  const sleep = await send({ action: "propose", area: "bot", changes: [{ key: "sleepStart", value: "21:00" }, { key: "sleepEnd", value: "07:30" }] });
  await sleep.decide();
  assert.equal((await emp.profile()).sleepSchedule?.start, "21:00");
  await changeShare(emp, owner, { userId: "bob", access: "read" });
  await assert.rejects(send({ action: "list" }), /权限/);
});

test("settings use existing handlers, do not return secrets and never apply cancelled, stale or invalid proposals", async t => {
  const { sender, chat, store, emp, engine, close } = await fixture();
  t.after(close);
  await store.save("employee-capabilities", emp.employeeId, { mcp: { office: { url: "https://office.test", headers: { Authorization: "secret-fixture" } } } });
  const send = await sender(chat);
  const propose = (area: string, key: string, value: unknown) => send({ action: "propose", area, changes: [{ key, value }] });
  const open = await send({ action: "open", area: "vault" });
  assert.equal(open.result.vegaControl?.status, "open");
  await assert.rejects(open.decide());
  for (const area of ["bot", "scenes", "mcp", "budget", "creation", "vault", "externalMcp", "triggers"]) {
    const { result } = await send({ action: "read", area });
    assert.doesNotMatch(JSON.stringify(result.value), /secret-fixture|office\.test|example\.test/);
  }
  const cancel = await propose("bot", "name", "不应保存");
  await cancel.decide("cancel");
  await assert.rejects(cancel.decide());
  assert.equal((await emp.profile()).name, "小周");
  for (const [key, value] of [["cwd", "/tmp"], ["sleeping", "true"], ["sleepEnd", "24:01"], ["idleMinutes", -1]] as const)
    await assert.rejects(propose("bot", key, value));
  const rename = await propose("bot", "name", "新名字");
  await emp.control({ action: "settings", name: "别人已修改" });
  await assert.rejects(rename.decide(), /已变化/);
  await (await propose("scheduler", "globalSlots", 5)).decide();
  assert.equal((await engine.systemConfig()).scheduler?.globalSlots, 5);
  await (await propose("scenes", "chatContextBudget", 64000)).decide();
  assert.equal((await engine.systemConfig()).chatContextBudget, 64000);
  await (await propose("budget", "dailyLimit", 250000)).decide();
  assert.equal((await engine.tokenBudget.getStatus()).dailyLimit, 250000);
  await (await propose("mcp", "office", false)).decide();
  const saved = await store.object<Obj>("employee-capabilities", emp.employeeId);
  assert.equal(saved?.mcp.office.headers.Authorization, "secret-fixture");
  assert.equal(saved?.mcp.office.enabled, false);
  await (await propose("creation", "defaultMaxBotsPerUser", 6)).decide();
  assert.equal((await store.get<Obj>("bot-policy", {})).defaultMaxBotsPerUser, 6);
});

test("a new bot can start with separate principles and consumes quota only once", async t => {
  const { sender, chat, store, engine, close } = await fixture();
  t.after(close);
  const send = await sender(chat);
  const request = { action: "propose", area: "newBot", changes: [
    { key: "name", value: "小明" }, { key: "add", title: "沟通", content: "使用中文" },
    { key: "add", title: "测试", content: "记录结果", enabled: false },
  ] };
  const create = await send(request);
  assert.equal(await store.countEmployeeMeta("alice"), 1);
  const { createdBot } = await create.decide();
  assert(createdBot);
  const profile = await (await engine.employee.for(createdBot)).profile();
  assert.equal(profile.name, "小明");
  assert.equal(profile.instruction, "使用中文");
  assert.equal(profile.instructionItems?.length, 2);
  assert.equal((await store.message(chat.id, create.seq))?.vegaControl?.createdBot, createdBot);
  await assert.rejects(create.decide());
  assert.equal(await store.countEmployeeMeta("alice"), 2);
  const changed = await send({ ...request, changes: [{ key: "name", value: "小李" }] });
  await store.put("bot-policy", { globalMaxBots: 2 });
  await assert.rejects(changed.decide(), /上限/);
  assert.equal(await store.countEmployeeMeta("alice"), 2);
});

test("enable controls for existing webhooks and external MCP never expose URLs, header values or tokens", async t => {
  const { sender, chat, emp, engine, close } = await fixture();
  t.after(close);
  const send = await sender(chat);
  const actor = { id: "alice", username: "alice", role: "admin" as const, disabled: false, createdAt: 0, lastLogin: 0 };
  const origin = "https://example.test";
  const mcp = await externalMcpApi(engine, actor, "POST", [], { name: "远端", employees: [emp.employeeId] }, origin) as Obj;
  const trigger = await engine.triggers.save("alice", { name: "消息通知", condition: "employee_message", action: "http",
    enabled: false, url: "https://example.com/hook?key=secret", headers: '{"Authorization":"Bearer test-secret"}', body: JSON.stringify({ text: "{{message}}" }) });
  for (const [area, id, value] of [["externalMcp", mcp.config.id, false], ["triggers", trigger.id, true]] as const) {
    const { result } = await send({ action: "read", area });
    assert.equal(result.value.fields[0].key, id);
    assert.doesNotMatch(JSON.stringify(result.value), /https:|secret|token|employees|headers/i);
    const edit = await send({ action: "propose", area, changes: [{ key: id, value }] });
    await edit.decide();
    assert.equal((await send({ action: "read", area })).result.value.fields[0].value, value);
  }
  const revoke = await send({ action: "propose", area: "externalMcp", changes: [{ key: mcp.config.id, value: true }] });
  await externalMcpApi(engine, actor, "POST", [mcp.config.id, "revoke"], {}, origin);
  await assert.rejects(revoke.decide());
});

test("reorder, pause, edit and delete principles as a single reviewable change", async t => {
  const { sender, chat, emp, close } = await fixture();
  t.after(close);
  const send = await sender(chat);
  await emp.control({ action: "settings", instructionItems: [one, two] });
  const edit = await send({ action: "propose", area: "privatePrinciples", changes: [
    { key: "move", id: two.id, position: 1 }, { key: "update", id: one.id, enabled: false },
    { key: "update", id: two.id, title: "验收", content: "列出验证结果" },
  ] });
  await edit.decide();
  assert.equal((await emp.profile()).instruction, "列出验证结果");
  assert.equal((await emp.profile()).instructionItems?.[0].title, "验收");
  const remove = await send({ action: "propose", area: "privatePrinciples", changes: [{ key: "remove", id: two.id }] });
  await remove.decide();
  assert.equal((await emp.profile()).instruction, "");
  assert.equal((await emp.profile()).instructionItems?.[0].id, one.id);
});

test("personal models and fallback order stay separate from site settings", async t => {
  const { engine, chat, sender, close } = await fixture();
  t.after(close);
  const admin = await sender(chat);
  const model = { supportsImages: true, limit: { context: 128000, output: 4096 } };
  const cfg = await engine.systemConfig();
  cfg.provider.demo.models.backup = model;
  await engine.saveConfig(cfg);
  const catalog = (await admin({ action: "read", area: "providers" })).result.value;
  assert(!JSON.stringify(catalog).includes("secret-fixture"));
  assert(catalog.models.find((m: Obj) => m.id === "demo/backup"));
  const order = ["demo/model", "demo/backup"];
  await (await admin({ action: "propose", area: "scenes", changes: [{ key: "planner", value: order }] })).decide();
  const bob = await engine.employee.for((await engine.employee.create({ name: "Bob" }, "bob")).id);
  const user = await sender(await bob.chat("bob"));
  const settings = (await user({ action: "read", area: "scenes" })).result.value;
  assert(!JSON.stringify(settings).includes("demo/"));
  await assert.rejects(user({ action: "read", area: "budget" }), /授权/);
  await engine.saveUserConfig("bob", { reuseAdmin: false, provider: { personal: {
    api: "openai-completions", baseURL: "https://example.test/v1", apiKey: "private-key", models: { first: model, second: model },
  } } });
  const own = (await user({ action: "read", area: "providers" })).result.value;
  assert.doesNotMatch(JSON.stringify(own), /demo\/|private-key/);
  assert(own.models.find((m: Obj) => m.id === "user:personal/first"));
  const models = ["user:personal/first", "user:personal/second"];
  const choose = await user({ action: "propose", area: "scenes", changes: [
    { key: "planner", value: models }, { key: "chatContextBudget", value: 33000 },
  ] });
  await choose.decide();
  const config = await engine.userConfigView("bob");
  assert.deepEqual(config.scenes.planner.models, models);
  assert.equal(config.chatContextBudget, 33000);
  assert.deepEqual((await engine.systemConfig()).scenes?.planner, order);
});

test("a changed role and expired receipt block all fields in a batch", async t => {
  const { store, chat, sender, emp, close } = await fixture();
  t.after(close);
  const send = await sender(chat);
  const request = { action: "propose", area: "bot", changes: [
    { key: "name", value: "小姚" }, { key: "sleepEnabled", value: true },
    { key: "sleepStart", value: "21:15" }, { key: "sleepEnd", value: "07:00" },
  ] };
  const expired = await send(request);
  const row = (await store.message(chat.id, expired.seq))!;
  row.vegaControl!.expires = Date.now() - 1;
  await store.transaction(() => store.updateControlReceipt(chat.id, row));
  await assert.rejects(expired.decide(), /过期/);
  const fresh = await send(request);
  await store.run("UPDATE web_users SET role='viewer' WHERE id='alice'");
  await assert.rejects(fresh.decide(), /权限/);
  assert.equal((await emp.profile()).name, "小周");
  assert(!(await emp.profile()).sleepSchedule?.enabled);
});
