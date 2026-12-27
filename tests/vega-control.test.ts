import { createHash } from "node:crypto";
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
import { effectiveWorkPrinciples, getWorkPrinciples, savePrincipleItems, setWorkPrinciples, workPrincipleDocument, ruleHistory, selectRuleVersion } from "../server/core/work-principles";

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
        decideVegaControl(engine, session.employeeId!, actor, { session: session.id, seq, receipt: result.vegaControl?.receipt, decision }) };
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
  assert.equal(requests, 1, "the live confirmation card does not need another provider call");
  assert.equal(await getWorkPrinciples(store, "alice"), "");
  const input = { session: chat.id, seq: row!.seq, receipt: row!.vegaControl!.receipt, decision: "apply", changes: [{ key: "add", content: "不能用客户端替换" }] };
  await assert.rejects(decideVegaControl(engine, emp.employeeId, "bob", input));
  const results = await Promise.allSettled([1, 2].map(() => decideVegaControl(engine, emp.employeeId, "alice", input)));
  assert.equal(results.filter(outcome => outcome.status === "fulfilled").length, 1, JSON.stringify(results));
  assert.equal(await getWorkPrinciples(store, "alice"), "先给结论");
  const changed = await store.message(chat.id, row!.seq!);
  assert.equal(changed?.vegaControl?.status, "applied");
  assert.equal(changed?.text, row!.text, "approval must not rewrite the frozen tool response");
  assert((await store.updatedMessageSeqs(chat.id)).seqs.includes(row!.seq!));
  assert.equal((await emp.state()).tasks.length, 0);
  const undo = { ...input, decision: "undo" };
  await assert.rejects(decideVegaControl(engine, emp.employeeId, "alice", { ...undo, receipt: "another" }));
  await assert.rejects(decideVegaControl(engine, emp.employeeId, "bob", undo));
  const undos = await Promise.allSettled([1, 2].map(() => decideVegaControl(engine, emp.employeeId, "alice", undo)));
  assert.equal(undos.filter(outcome => outcome.status === "fulfilled").length, 1);
  assert.equal(await getWorkPrinciples(store, "alice"), "");
  assert.equal((await store.message(chat.id, row!.seq!))?.vegaControl?.status, "undone");
  assert.equal(await store.object("vega-control-undo:" + chat.id, String(row!.seq)), undefined);
  await assert.rejects(decideVegaControl(engine, emp.employeeId, "alice", input));
});

test("a card does not end a turn with other outstanding requests", async t => {
  const { engine, chat, store, close } = await fixture();
  t.after(close);
  let requests = 0;
  engine.providers.chat = async () => {
    if (++requests === 1) return { role: "assistant", text: "", calls: [{ id: "config", name: "vega_control", arguments: {
      action: "propose", area: "bot", changes: [{ key: "name", value: "小林" }], more: true,
    } }] };
    return { role: "assistant", text: "私有工作原则只对当前热心市民生效。" };
  };
  await engine.run(chat.id, { role: "user", actorId: "alice", webControl: true, text: "改名小林，再说一下私有原则的作用范围" });
  const rows = await store.messages(chat.id);
  assert.equal(requests, 2);
  assert(rows.some(r => r.vegaControl?.status === "pending"));
  assert.match(rows.at(-1)?.text ?? "", /只对当前/);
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
  for (const area of ["bot", "principles", "mcp", "budget", "scenes", "scheduler", "triggers"])
    await assert.rejects(send({ action: "read", area }), /授权/);
  await assert.rejects(send({ action: "read", area: "privatePrinciples", userId: "alice" }), /不接受字段/);
  const edit = await send({ action: "propose", area: "privatePrinciples", changes: [{ key: "update", id: "original", title: "新标题" }] });
  await changeShare(emp, owner, { userId: "bob", access: "use", settings: true, principles: false });
  await assert.rejects(edit.decide(), /权限/);
  await assert.rejects(send({ action: "propose", area: "bot", changes: [{ key: "experimentalAlignment", value: true }] }));
  const rename = await send({ action: "propose", area: "bot", changes: [{ key: "name", value: "小孙" }] });
  await rename.decide();
  await changeShare(emp, owner, { userId: "bob", access: "use", settings: false, principles: true });
  await assert.rejects(rename.decide("undo"), /权限/);
  assert.equal((await emp.profile()).name, "小孙");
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
  for (const area of ["bot", "scenes", "mcp", "budget", "vault", "externalMcp", "triggers"]) {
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
  for (const [area, key, value] of [
    ["scheduler", "globalSlots", 5], ["scenes", "chatContextBudget", 64000], ["budget", "dailyLimit", 250000],
    ["mcp", "office", false], ["vault", "name", "save"], ["bot", "sleeping", true], ["bot", "takeoverSeconds", 1],
    ["bot", "sleepEnabled", true], ["bot", "idleMinutes", 0], ["sharing", "settings", true], ["skills", "enabled", true],
  ] as const) await assert.rejects(propose(area, key, value));
  assert.equal((await store.object<Obj>("employee-capabilities", emp.employeeId))?.mcp.office.enabled, undefined);
  assert.equal((await engine.systemConfig()).scheduler?.globalSlots, undefined);
});

test("bot lifecycle and provisioning are unavailable even to administrators in a private chat", async t => {
  const { sender, store, emp, chat, close } = await fixture();
  t.after(close);
  const send = await sender(chat);
  const areas = (await send({ action: "list" })).result.value.areas;
  const before = await store.countEmployeeMeta("alice");
  for (const area of ["newBot", "deleteBot", "copyBot", "resetBot", "creation"]) {
    assert(!Object.hasOwn(areas, area));
    for (const action of ["read", "open", "propose"]) {
      await assert.rejects(send({ action, area, ...(action === "propose" && { changes: [{ key: "name", value: "小雨" }] }) }));
    }
  }
  for (const key of ["create", "delete", "remove", "reset", "copy", "autoCreateDefaultBot"]) {
    await assert.rejects(send({ action: "propose", area: "bot", changes: [{ key, value: true }] }));
  }
  const old = await send({ action: "propose", area: "bot", changes: [{ key: "name", value: "小雨" }] });
  const row = (await store.message(chat.id, old.seq))!;
  Object.assign(row.vegaControl!, { area: "newBot" });
  await store.transaction(() => store.updateControlReceipt(chat.id, row));
  await assert.rejects(old.decide(), /权限/);
  assert.equal(await store.countEmployeeMeta("alice"), before);
  assert.equal((await emp.profile()).name, "小周");
});

test("webhooks and external MCP are read-only and never expose URLs, headers or tokens", async t => {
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
    const entries = result.value.triggers || result.value.configs;
    assert.equal(entries[0].id, id);
    assert.doesNotMatch(JSON.stringify(result.value), /https:|secret|token|employees|headers/i);
    await assert.rejects(send({ action: "propose", area, changes: [{ key: id, value }] }), /手动/);
  }
});

test("reorder, pause and edit together, then restore the original order, titles and state", async t => {
  const { sender, chat, emp, close } = await fixture();
  t.after(close);
  const send = await sender(chat);
  await emp.control({ action: "settings", instructionItems: [one, two] });
  await assert.rejects(send({ action: "propose", area: "privatePrinciples", changes: [one, two].map(rule =>
    ({ key: "update", id: rule.id, enabled: false })) }), /停用/);
  const edit = await send({ action: "propose", area: "privatePrinciples", changes: [
    { key: "move", id: two.id, position: 1 }, { key: "update", id: one.id, enabled: false },
    { key: "update", id: two.id, title: "验收", content: "列出验证结果" },
  ] });
  await edit.decide();
  assert.equal((await emp.profile()).instruction, "列出验证结果");
  assert.equal((await emp.profile()).instructionItems?.[0].title, "验收");
  await assert.rejects(send({ action: "propose", area: "privatePrinciples", changes: [{ key: "remove", id: two.id }] }));
  await assert.rejects(send({ action: "propose", area: "privatePrinciples", changes: [
    { key: "update", id: two.id, enabled: false },
  ] }), /最后一条/);
  await edit.decide("undo");
  assert.deepEqual((await emp.profile()).instructionItems, [one, two]);
  assert.equal((await emp.profile()).instruction, "先给结论\n\n列出测试");
});

test("undo is scoped to the changed settings and refuses to overwrite subsequent edits", async t => {
  const { sender, chat, emp, store, close } = await fixture();
  t.after(close);
  await emp.updateProfile(p => { p.experimentalAlignment = false; }); // exercise undo of an explicit opt-out
  const send = await sender(chat);
  const info=(await send({action:"read",area:"bot"})).result.value;
  assert(!JSON.stringify(info).includes("experimentalProgressiveQuery"));
  await assert.rejects(send({action:"propose",area:"bot",changes:[{key:"experimentalProgressiveQuery",value:true}]}));
  const patch = { action: "propose", area: "bot", changes: [{ key: "name", value: "小吴" }, { key: "experimentalAlignment", value: true }] };
  const first = await send(patch);
  await first.decide();
  await emp.control({ action: "settings", idleMinutes: 20 });
  await first.decide("undo");
  assert.equal((await emp.profile()).name, "小周");
  assert.equal((await emp.profile()).idleMinutes, 20);
  assert(!(await emp.profile()).experimentalAlignment);
  const second = await send(patch);
  await second.decide();
  await emp.control({ action: "settings", name: "新名字" });
  await assert.rejects(second.decide("undo"), /未覆盖/);
  assert.equal((await emp.profile()).name, "新名字");
  assert((await emp.profile()).experimentalAlignment);
  const rules = await send({ action: "propose", area: "principles", changes: [{ key: "add", title: "沟通", content: "使用中文" }] });
  await rules.decide();
  await savePrincipleItems(store, "alice", [one]);
  await assert.rejects(rules.decide("undo"), /未覆盖/);
  assert.equal(await getWorkPrinciples(store, "alice"), one.content);
  await store.clearSessionHistory(chat.id);
  assert.equal((await store.objects("vega-control-undo:" + chat.id)).length, 0);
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
  await engine.saveConfig({ ...cfg, scenes: { ...cfg.scenes, planner: order } });
  await assert.rejects(admin({ action: "propose", area: "scenes", changes: [{ key: "planner", value: [...order].reverse() }] }));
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
  const original = [...models].reverse();
  await engine.saveUserConfig("bob", { scenes: { planner: { mode: "override", models: original } } });
  await assert.rejects(user({ action: "propose", area: "scenes", changes: [{ key: "planner", value: [models[0]] }] }));
  const choose = await user({ action: "propose", area: "scenes", changes: [
    { key: "planner", value: models }, { key: "chatContextBudget", value: 33000 },
  ] });
  await choose.decide();
  const config = await engine.userConfigView("bob");
  assert.deepEqual(config.scenes.planner.models, models);
  assert.equal(config.chatContextBudget, 33000);
  await choose.decide("undo");
  assert.deepEqual((await engine.userConfigView("bob")).scenes.planner.models, original);
  assert.equal((await engine.userConfigView("bob")).chatContextBudget, undefined);
  assert.deepEqual((await engine.systemConfig()).scenes?.planner, order);
});

test("a changed role and expired receipt block all fields in a batch", async t => {
  const { store, chat, sender, emp, close } = await fixture();
  t.after(close);
  await emp.updateProfile(p => { p.experimentalAlignment = false; });
  const send = await sender(chat);
  const request = { action: "propose", area: "bot", changes: [
    { key: "name", value: "小姚" }, { key: "experimentalAlignment", value: true },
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
  assert(!(await emp.profile()).experimentalAlignment);
});

test("RSI keeps its own tools and chat edits cannot start, replace or cancel unattended work", async t => {
  const { sender, chat, emp, create, close } = await fixture();
  t.after(close);
  for (const mode of ["scan", "work"] as const) {
    const tools = await create(chat);
    tools.rsiMode = mode;
    assert(!(await tools.definitions()).some(t => t.name === "vega_control"));
  }
  const send = await sender(chat);
  await assert.rejects(send({ action: "propose", area: "bot", changes: [{ key: "rsiEnabled", value: true }] }));
  const update = { action: "propose", area: "privatePrinciples", changes: [{ key: "update", id: "original", content: "持续从测试项目的待办清单找活，独立处理每项" }] };
  const applied = await send(update);
  await applied.decide();
  const pending = await send({ action: "propose", area: "privatePrinciples", changes: [{ key: "add", title: "新方向", content: "执行其他事项" }] });
  const toggle = (rsiEnabled: boolean) => emp.control({ action: "settings", rsiEnabled }, undefined, true, undefined,
    { source: "ui_control", actorId: "alice", actorName: "alice" });
  await toggle(true);
  const plans = async () => (await emp.state()).tasks.filter(task => task.rsi).map(task => [task.id, task.status]);
  const before = await plans();
  assert.equal(before.length, 1);
  await assert.rejects(pending.decide(), /RSI/);
  await assert.rejects(applied.decide("undo"), /RSI/);
  const rename = await send({ action: "propose", area: "privatePrinciples", changes: [{ key: "update", id: "original", title: "只改标题" }] });
  await rename.decide();
  await rename.decide("undo");
  assert.deepEqual(await plans(), before);
  await toggle(false);
  await assert.rejects(applied.decide("undo"), /RSI/);
  assert.equal((await emp.profile()).instruction, update.changes[0].content);
});

test("account rule approval/undo retains exact version pointers and rejects same-text ABA",async t=>{
  const {store,chat,sender,close}=await fixture();t.after(close);
  await savePrincipleItems(store,"alice",[one,two]);
  const send=await sender(chat), edit={action:"propose",area:"principles",changes:[{key:"update",id:one.id,content:"具体结论"}]};
  const first=await send(edit);await first.decide();await first.decide("undo");
  const history=await ruleHistory(store,"alice",one.id);assert.equal(history.active,1);assert.equal(history.versions.length,2);
  const second=await send(edit);await second.decide();
  const after=await workPrincipleDocument(store,"alice");
  await selectRuleVersion(store,"alice",one.id,1,after.revision);
  await selectRuleVersion(store,"alice",one.id,3,after.revision!+1);
  await assert.rejects(second.decide("undo"),/未覆盖/);
  assert.equal((await ruleHistory(store,"alice",one.id)).active,3);
});

test("pre-upgrade account approval is honored only before any versioned change",async t=>{
  const {store,chat,sender,close}=await fixture();t.after(close);
  await store.save("user-work-principles","alice",{items:[one,two],workPrinciples:one.content+"\n\n"+two.content});
  const send=await sender(chat);
  async function oldCard() {
    const ask=await send({action:"propose",area:"principles",changes:[{key:"update",id:one.id,content:"具体结论"}]});
    const m=(await store.message(chat.id,ask.seq))!,c=m.vegaControl!;
    const common={area:c.area,label:c.label,scope:c.scope};
    const base=createHash("sha256").update(JSON.stringify([common,{items:[one,two]},c.diff])).digest("hex");
    await store.transaction(()=>store.updateControlReceipt(chat.id,{...m,vegaControl:{...c,base}}));
    return ask;
  }
  const first=await oldCard(), second=await oldCard();
  await first.decide();await first.decide("undo");
  assert.equal((await ruleHistory(store,"alice",one.id)).active,1);
  await assert.rejects(second.decide(),/设置已变化/);
});
