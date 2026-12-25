import { withReviewer } from "./worker-fixture";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { OPAQUE_ADMIN_MODEL_LABEL } from "../shared/user-config";
import { postTrigger, publicAddress, triggersApi } from "../server/core/triggers";
import { NARRATOR_SYSTEM } from "../server/core/narrator";
import { formatRoute, parseRoute } from "../web/src/router.js";
import { sleep } from "../server/core/util";

const alice = { id: "u1", role: "operator" } as any, bob = { id: "u2", role: "operator" } as any;
const input = { name: "微信", condition: "employee_message", action: "http", enabled: true, url: "https://example.com/hook?key=secret", headers: '{"Authorization":"Bearer secret-header"}', body: '{"msgtype":"text","text":{"content":"{{employeeName}}: {{message}} / {{groupName}}"}}' };
async function fixture() {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  for (const user of [alice, bob]) await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", user.id, user.id, "x", user.role, 0, Date.now(), 0);
  await store.put("config", { scenes: { lightweight: ["fixture/model"], coding: ["fixture/model"] }, provider: { fixture: { api: "openai-completions", baseURL: "https://unused.test", models: { model: { limit: { context: 128000, output: 8192 } } } } } });
  return { store, engine, close: async () => { await engine.close(); await store.close(); } };
}
async function until(predicate: () => boolean) {
  for (let i = 0; i < 400 && !predicate(); i++) await sleep(5);
  assert(predicate(), "event did not arrive");
}

test("personal trigger CRUD encrypts secrets, preserves edits and rejects other accounts and viewers", async () => {
  const { store, engine, close } = await fixture();
  try {
    const created = await triggersApi(engine.triggers, alice, "POST", [], input) as any;
    const item = created.trigger;
    assert(item.id && item.hasUrl && item.hasHeaders);
    assert.equal(item.url, input.url);
    assert(!JSON.stringify(item).includes("secret-header") && !("secret" in item));
    assert.equal((await triggersApi(engine.triggers, alice, "GET", [], {}) as any).triggers[0].url, input.url);
    const saved = await store.object<any>("trigger:user:u1", item.id);
    assert(!JSON.stringify(saved).includes("key=secret") && !JSON.stringify(saved).includes("secret-header"));
    assert.equal((await triggersApi(engine.triggers, bob, "GET", [], {}) as any).triggers.length, 0);
    await assert.rejects(triggersApi(engine.triggers, bob, "POST", [item.id, "update"], { enabled: false }), /不存在/);
    await assert.rejects(triggersApi(engine.triggers, { ...alice, role: "viewer" }, "GET", [], {}), /只读/);
    await assert.rejects(triggersApi(engine.triggers, alice, "POST", [], { ...input, name: "bad", url: "http://127.0.0.1/" }), /内网|本机/);
    await assert.rejects(triggersApi(engine.triggers, alice, "POST", [], { ...input, body: '{"x":{{message}}}' }), /JSON/);
    await assert.rejects(triggersApi(engine.triggers, alice, "POST", [], { ...input, headers: '{"Host":"internal"}' }), /请求头/);
    const kept = await triggersApi(engine.triggers, alice, "POST", [], { ...input, id: item.id, url: "", headers: "", name: "改名" }) as any;
    assert.equal(kept.trigger.url, input.url);
    const changedUrl = "https://example.com/new-hook?key=updated";
    const changed = await triggersApi(engine.triggers, alice, "POST", [], { ...input, id: item.id, url: changedUrl, headers: "" }) as any;
    assert.equal(changed.trigger.url, changedUrl);
    const sent: any[] = [];
    engine.triggers.post = async (url, headers, body) => { sent.push({ url, headers, body: JSON.parse(body) }); };
    engine.triggers.fire(alice.id, { employeeId: "e", employeeName: "热心市民小周", message: '引号"\n换行', groupName: "" });
    await until(() => sent.length === 1);
    assert.equal(sent[0].url, changedUrl);
    assert.equal(sent[0].headers.Authorization, "Bearer secret-header");
    assert.equal(sent[0].body.text.content, '热心市民小周: 引号"\n换行 / ');
    await triggersApi(engine.triggers, alice, "POST", [item.id, "update"], { enabled: false });
    engine.triggers.fire(alice.id, { employeeId: "e", employeeName: "热心市民小周", message: "disabled", groupName: "" });
    await Promise.allSettled([...engine.triggers.pending]);
    assert.equal(sent.length, 1);
    await triggersApi(engine.triggers, alice, "POST", [item.id, "delete"], {});
    assert.deepEqual(await engine.triggers.list(alice.id), []);
  } finally { await close(); }
});

test("trigger scopes match selected employees or groups by ID without crossing accounts", async () => {
  const { store, engine, close } = await fixture();
  try {
    const one = await engine.employee.for((await engine.employee.create({ name: "一号" }, alice.id)).id);
    const two = await engine.employee.for((await engine.employee.create({ name: "二号" }, alice.id)).id);
    const other = await engine.employee.for((await engine.employee.create({ name: "热心市民小bob" }, bob.id)).id);
    const group = await engine.groups.create(alice, { name: "同名群", employees: [one.employeeId, two.employeeId], users: [bob.id] });
    const sameName = await engine.groups.create(alice, { name: "同名群", employees: [one.employeeId, two.employeeId] });
    const privateGroup = await engine.groups.create(bob, { name: "私有群", employees: [other.employeeId] });
    await engine.groups.addEmployee(bob, group.id, other.employeeId);
    const scope = (employees: string[], groups: string[]) => ({ employees, groups });
    const hook = (name: string, selection?: { employees: string[]; groups: string[] }) => ({ ...input, url: `https://example.com/${name}`, ...(selection ? { scope: selection } : {}) });
    await engine.triggers.save(alice.id, hook("all"));
    const selected = await engine.triggers.save(alice.id, hook("employee", scope([one.employeeId], [])));
    await engine.triggers.save(alice.id, hook("group", scope([], [group.id])));
    await engine.triggers.save(alice.id, hook("union", scope([one.employeeId], [group.id])));
    await engine.triggers.save(bob.id, hook("bob"));
    await assert.rejects(engine.triggers.save(alice.id, hook("empty", scope([], []))), /至少选择/);
    await assert.rejects(engine.triggers.save(alice.id, hook("other", scope([other.employeeId], []))), /你名下的热心市民/);
    await assert.rejects(engine.triggers.save(alice.id, hook("other-group", scope([], [privateGroup.id]))), /已加入的群聊/);
    await assert.rejects(engine.triggers.save(alice.id, { ...input, scope: { employees: "wrong", groups: [] } }), /范围无效/);
    // Omitting groups (or passing null/empty groups) is valid and persists without writing a groups binding.
    const empOnly = await engine.triggers.save(alice.id, hook("no-groups-key", { employees: [one.employeeId] } as any));
    assert.deepEqual(empOnly.scope, { employees: [one.employeeId] });
    const rawEmpOnly = await store.object<any>("trigger:user:u1", empOnly.id);
    assert.equal("groups" in rawEmpOnly.scope, false, "new trigger must not write groups field by default");
    const nullGroups = await engine.triggers.save(alice.id, { ...hook("no-groups-null", { employees: [one.employeeId], groups: null } as any), id: empOnly.id });
    assert.deepEqual(nullGroups.scope, { employees: [one.employeeId] });
    const emptyStrGroups = await engine.triggers.save(alice.id, { ...hook("no-groups-str", { employees: [one.employeeId], groups: "" } as any), id: empOnly.id });
    assert.deepEqual(emptyStrGroups.scope, { employees: [one.employeeId] });
    await engine.triggers.remove(alice.id, empOnly.id);
    // Legacy DB records keep existing groups field intact when read/toggled/partially updated without scope, and missing/null/empty groups behave as no-group.
    const legacyBound = await engine.triggers.save(alice.id, hook("legacy-bound", scope([one.employeeId], [group.id])));
    assert.deepEqual(legacyBound.scope, { employees: [one.employeeId], groups: [group.id] });
    await engine.triggers.setEnabled(alice.id, legacyBound.id, false);
    await engine.triggers.setEnabled(alice.id, legacyBound.id, true);
    await engine.triggers.save(alice.id, { ...input, id: legacyBound.id, name: "旧群聊保留", url: "", headers: "" });
    assert.deepEqual((await engine.triggers.list(alice.id)).find((item) => item.id === legacyBound.id)!.scope, { employees: [one.employeeId], groups: [group.id] });
    const clearedLegacy = await engine.triggers.save(alice.id, { ...hook("legacy-bound", scope([one.employeeId], [])), id: legacyBound.id });
    assert.deepEqual(clearedLegacy.scope, { employees: [one.employeeId] });
    const rawNullRecord = await store.object<any>("trigger:user:u1", legacyBound.id);
    rawNullRecord.scope = { employees: [one.employeeId], groups: null };
    await store.save("trigger:user:u1", legacyBound.id, rawNullRecord);
    assert.deepEqual((await engine.triggers.list(alice.id)).find((item) => item.id === legacyBound.id)!.scope, { employees: [one.employeeId], groups: null });
    await engine.triggers.remove(alice.id, legacyBound.id);
    // An older client that omits scope must not turn a restricted trigger into an unrestricted one.
    await engine.triggers.save(alice.id, { ...input, id: selected.id, url: "", headers: "" });
    assert.deepEqual((await engine.triggers.list(alice.id)).find((item) => item.id === selected.id)!.scope, { employees: [one.employeeId] });
    const sent: { url: string; text: string }[] = [];
    engine.triggers.post = async (url, _headers, body) => { sent.push({ url, text: JSON.parse(body).text.content }); };
    await one.toChat((await one.chat(alice.id)).id, undefined, { role: "assistant", text: "私聊一" }, false);
    await two.toChat((await two.chat(alice.id)).id, undefined, { role: "assistant", text: "私聊二" }, false);
    await engine.groups.replied({ groupId: group.id } as any, one.employeeId, "目标群一", [], 1);
    await engine.groups.replied({ groupId: group.id } as any, two.employeeId, "目标群二", [], 1);
    await engine.groups.replied({ groupId: sameName.id } as any, one.employeeId, "同名群一", [], 1);
    await engine.groups.replied({ groupId: sameName.id } as any, two.employeeId, "同名群二", [], 1);
    await engine.groups.replied({ groupId: group.id } as any, other.employeeId, "其他人", [], 1);
    await until(() => sent.length === 16);
    await Promise.allSettled([...engine.triggers.pending]);
    const texts = (name: string) => sent.filter((item) => item.url.endsWith("/" + name)).map((item) => item.text).sort();
    assert.equal(texts("all").length, 6);
    assert.deepEqual(texts("employee"), ["一号: 私聊一 / ", "一号: 目标群一 / 同名群", "一号: 同名群一 / 同名群"].sort());
    assert.deepEqual(texts("group"), ["一号: 目标群一 / 同名群", "二号: 目标群二 / 同名群"].sort());
    assert.deepEqual(texts("union"), ["一号: 私聊一 / ", "一号: 目标群一 / 同名群", "一号: 同名群一 / 同名群", "二号: 目标群二 / 同名群"].sort());
    assert.deepEqual(texts("bob"), ["热心市民小bob: 其他人 / 同名群"]);
    await engine.triggers.save(alice.id, { ...input, id: selected.id, url: "", headers: "", scope: null });
    assert.equal((await engine.triggers.list(alice.id)).find((item) => item.id === selected.id)!.scope, undefined);
    const groupSession = (await engine.groups.get(group.id))!.session;
    const delayed = await store.append(groupSession, { role: "assistant", text: "离群前的延迟消息", author: { kind: "employee", id: other.employeeId, name: "热心市民小bob" } });
    await engine.groups.removeUser(bob, group.id, bob.id);
    engine.employeeMessage(other.employeeId, groupSession, delayed, { id: group.id, name: group.name });
    await sleep(80);
    await Promise.allSettled([...engine.triggers.pending]);
    assert.equal(sent.length, 16, "a delayed group event must not be delivered after its owner leaves");
  } finally { await close(); }
});

test("only public IPs may be used, including mapped and reserved addresses", async () => {
  for (const address of ["127.0.0.1", "10.0.1.1", "169.254.169.254", "100.64.0.1", "192.168.1.1", "192.0.2.1", "::1", "::ffff:127.0.0.1", "fc00::1", "fe80::1", "2001:db8::1", "2002:7f00:1::1"]) assert.equal(publicAddress(address), false, address);
  for (const address of ["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"]) assert.equal(publicAddress(address), true, address);
  await assert.rejects(postTrigger("http://127.0.0.1/hook", {}, "{}"), /本机|内网/);
  await assert.rejects(postTrigger("http://localhost/hook", {}, "{}"), /本机|内网/);
});

test("committed private, group and task messages trigger once; users, notices and rolled-back messages do not", async () => {
  const { store, engine, close } = await fixture();
  try {
    const e = await engine.employee.for((await engine.employee.create({ name: "小牛" }, alice.id)).id);
    const chat = await e.chat(alice.id);
    await engine.triggers.save(alice.id, input);
    await engine.triggers.save(bob.id, { ...input, url: "https://example.com/bob" });
    const sent: { url: string; body: any }[] = [];
    engine.triggers.post = async (url, _headers, body) => { sent.push({ url, body: JSON.parse(body) }); };
    engine.providers.chat = (async (_model: any, system: string) => system === NARRATOR_SYSTEM
      ? { role: "assistant", calls: [{ id: "n", name: "route_message", arguments: { targets: [], reason: "无回复" } }] }
      : { role: "assistant", model: "fixture/model", text: "私聊回复" }) as any;
    await engine.run(chat.id, { role: "user", text: "你好" });
    await until(() => sent.length === 1);
    assert.match(sent[0].body.text.content, /小牛: 私聊回复/);
    await assert.rejects(store.transaction(async () => {
      await e.toChat(chat.id, undefined, { role: "assistant", text: "回滚消息" }, false);
      throw Error("rollback");
    }), /rollback/);
    await store.transaction(async () => {
      await assert.rejects(store.transaction(async () => {
        await e.toChat(chat.id, undefined, { role: "assistant", text: "嵌套回滚消息" }, false);
        throw Error("nested rollback");
      }), /nested rollback/);
    });
    await e.toChat(chat.id, undefined, { role: "assistant", text: "任务已交付", delivery: true }, false);
    const group = await engine.groups.create(alice, { name: "项目群", employees: [e.employeeId], users: [bob.id] });
    await engine.groups.replied({ groupId: group.id } as any, e.employeeId, "群里回复", [], 1);
    await engine.groups.post({ groupId: group.id, hop: 0 } as any, e.employeeId, { role: "assistant", text: "群任务进度", stepOutput: true }, false);
    await engine.groups.send(alice, group.id, { text: "@u2 普通用户消息" });
    await until(() => sent.length === 4);
    assert(sent.every((item) => item.url === input.url), "other users' triggers must not receive this employee's messages");
    assert.deepEqual(sent.map((item) => item.body.text.content).sort(), ["小牛: 私聊回复 / ", "小牛: 任务已交付 / ", "小牛: 群里回复 / 项目群", "小牛: 群任务进度 / 项目群"].sort());
    await sleep(30);
    assert.equal(sent.length, 4);
  } finally { await close(); }
});

test("fallback task events follow the outer commit and finish preparation before shutdown drains triggers", async () => {
  const { store, engine, close } = await fixture();
  const sent: string[] = [];
  try {
    const employee = await engine.employee.create({ name: "任务通知" }, alice.id);
    await engine.triggers.save(alice.id, { ...input, condition: "task_conclusion" });
    engine.triggers.post = async (_url, _headers, body) => { sent.push(JSON.parse(body).text.content); };
    const fire = (message: string) => engine.employeeTaskEvent(employee.id, {
      taskId: "task", taskTitle: "test", taskStatus: "done", conclusion: "success", message,
    });
    await store.transaction(async () => {
      await assert.rejects(store.transaction(async () => {
        fire("rolled back");
        throw Error("rollback");
      }), /rollback/);
      fire("committed");
    });
  } finally { await close(); }
  assert.equal(sent.length, 1);
  assert.match(sent[0], /committed/);
});

test("task messages include usable task links based on the owner's saved site", async () => {
  const { engine, close } = await fixture();
  try {
    const e = await engine.employee.for((await engine.employee.create({ name: "小牛" }, alice.id)).id);
    const chat = await e.chat(alice.id);
    await triggersApi(engine.triggers, alice, "POST", [], { ...input, siteOrigin: "https://attacker.example", body: JSON.stringify({ text: "{{message}}\n{{taskLinks}}" }) }, "https://vega.example");
    const sent: string[] = [];
    engine.triggers.post = async (_url, _headers, body) => { sent.push(JSON.parse(body).text); };
    await e.toChat(chat.id, undefined, { role: "assistant", text: "任务完成", tasks: [{ id: "t1", title: "一", status: "done" }, { id: "t2", title: "二", status: "done" }] }, false);
    await e.toChat(chat.id, undefined, { role: "assistant", text: "没有任务" }, false);
    await until(() => sent.length === 2);
    assert(sent.includes(`任务完成\nhttps://vega.example/employees/${e.employeeId}/tasks/t1\nhttps://vega.example/employees/${e.employeeId}/tasks/t2`));
    assert(sent.includes("没有任务\n"));
  } finally { await close(); }
});

test("a rolled-back message cannot trigger again when its sequence and timestamp are reused", async () => {
  const { store, engine, close } = await fixture();
  try {
    const e = await engine.employee.for((await engine.employee.create({ name: "小牛" }, alice.id)).id);
    const chat = await e.chat(alice.id);
    let notifications = 0;
    engine.employeeMessage = () => { notifications++; };
    const message = { role: "assistant", text: "同一条消息", at: 123456789 };
    await store.transaction(async () => {
      await assert.rejects(store.transaction(async () => {
        await e.toChat(chat.id, undefined, message, false);
        throw Error("rollback");
      }), /rollback/);
      await e.toChat(chat.id, undefined, message, false);
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(notifications, 1);
  } finally { await close(); }
});

test("attachment-only and task-card messages also trigger, but empty, tool and notice messages do not", async () => {
  const { engine, close } = await fixture();
  try {
    const e = await engine.employee.for((await engine.employee.create({ name: "小牛" }, alice.id)).id);
    const chat = await e.chat(alice.id);
    await engine.triggers.save(alice.id, input);
    const sent: any[] = [];
    engine.triggers.post = async (_url, _headers, body) => { sent.push(JSON.parse(body)); };
    await e.toChat(chat.id, undefined, { role: "assistant", images: [{ mime: "image/png", data: "aW1hZ2U=" }] }, false);
    await e.toChat(chat.id, undefined, { role: "assistant", files: [{ name: "report.txt" } as any] }, false);
    await e.toChat(chat.id, undefined, { role: "assistant", tasks: [{ id: "t1", title: "任务", status: "done" }] }, false);
    await e.toChat(chat.id, undefined, { role: "assistant", text: "" }, false);
    await e.toChat(chat.id, undefined, { role: "tool", text: "内部结果" }, false);
    await e.toChat(chat.id, undefined, { role: "assistant", notice: true, text: "系统通知" }, false);
    await until(() => sent.length === 3);
    await Promise.allSettled([...engine.triggers.pending]);
    assert.deepEqual(sent.map((item) => item.text.content), ["小牛:  / ", "小牛:  / ", "小牛:  / "]);
  } finally { await close(); }
});

test("failed call status does not leak the URL or response, and calls are not replayed", async () => {
  const { engine, close } = await fixture();
  try {
    await engine.triggers.save(alice.id, input);
    let attempts = 0;
    engine.triggers.post = async (url) => { attempts++; throw Error("network failed " + url); };
    engine.triggers.fire(alice.id, { employeeId: "e", employeeName: "热心市民小周", message: "hello", groupName: "" });
    await until(() => attempts === 1);
    await Promise.allSettled([...engine.triggers.pending]);
    const item = (await engine.triggers.list(alice.id))[0];
    assert.match(item.lastResult!, /调用失败/);
    assert.equal(item.url, input.url);
    assert(!item.lastResult!.includes("secret") && !JSON.stringify(item).includes("secret-header"));
    assert.equal(attempts, 1);
  } finally { await close(); }
});

test("queue overflow is reported to the owner without sending or exposing it to other users", async () => {
  const { engine, close } = await fixture();
  try {
    for (let i = 0; i < 100; i++) engine.triggers.pending.add(Promise.resolve());
    engine.triggers.fire(alice.id, { employeeId: "e", employeeName: "热心市民小周", message: "overflow", groupName: "" });
    assert((await triggersApi(engine.triggers, alice, "GET", [], {}) as any).droppedAt > 0);
    assert.equal((await triggersApi(engine.triggers, bob, "GET", [], {}) as any).droppedAt, null);
    engine.triggers.pending.clear();
  } finally { await close(); }
});

test("HTTP saturation skips the call and records a visible result", async () => {
  const { engine, close } = await fixture();
  try {
    await engine.triggers.save(alice.id, input);
    (engine.triggers as any).inFlight = 100;
    let attempted = false;
    engine.triggers.post = async () => { attempted = true; };
    engine.triggers.fire(alice.id, { employeeId: "e", employeeName: "热心市民小周", message: "busy", groupName: "" });
    await Promise.allSettled([...engine.triggers.pending]);
    assert.equal(attempted, false);
    assert.equal((await engine.triggers.list(alice.id))[0].lastResult, "接口调用过多，本次跳过");
  } finally { await close(); }
});

test("the trigger settings route and form are available to personal settings", () => {
  assert.equal(formatRoute(parseRoute("/settings/triggers")), "/settings/triggers");
  const settings = readFileSync("web/src/SettingsView.vue", "utf8"), component = readFileSync("web/src/TriggerSettings.vue", "utf8");
  assert.match(settings, /TRIGGERS.*触发器/);
  assert.match(component, /热心市民发送消息/);
  assert.match(component, /热心市民发送任务结论/);
  assert.match(component, /有新产物生成/);
  assert.match(component, /调用接口（POST JSON）/);
  assert.match(component, /\{\{message\}\}/);
  assert.match(component, /JS 脚本（接管条件与动作）/);
  assert.match(component, /on\("task_conclusion"/);
  assert.match(component, /on\("artifact_created"/);
  assert.match(component, /一键编写脚本/);
  assert.match(component, /const showGroups = computed\(\(\) => editingGroups\.value\.length > 0\)/);
  assert.match(component, /<fieldset v-if="showGroups" name="trigger-groups">/);
  assert.match(component, /<label v-if="showGroups" class="check"><input v-model="testInput\.isGroup"/);
  assert.match(component, /showGroups \? '指定热心市民或群聊' : '指定热心市民'/);
});

test("async JS script triggers take over condition and HTTP actions with precompiled caching and non-blocking concurrency", async () => {
  const { store, engine, close } = await fixture();
  try {
    const script = `
      const text = event.message || "";
      if (!text.includes("【告警】") && !event.delivery) return;
      const first = await http.post("https://example.com/alert?key=secret-alert", {
        msgtype: "text",
        text: { content: (event.isGroup ? "[" + event.groupName + "] " : "") + event.employeeName + ": " + text + (event.taskLinks ? "\\n" + event.taskLinks : "") },
        delivery: event.delivery,
      }, { headers: { "X-Token": "secret-tok" } });
      if (first.ok && first.json && first.json.followUp) {
        await http.get("https://example.com/ack?id=" + encodeURIComponent(first.json.followUp));
      }
    `;
    // Script mode takes over completely: no url, headers, or body required on the trigger form.
    const created = await triggersApi(engine.triggers, alice, "POST", [], {
      name: "异步脚本告警",
      mode: "script",
      enabled: true,
      script,
    }, "https://vega.example") as any;
    const item = created.trigger;
    assert.equal(item.mode, "script");
    assert.equal(item.action, "script");
    assert.equal(item.script, script);
    const stored = await store.object<any>("trigger:user:u1", item.id);
    assert(!JSON.stringify(stored).includes("secret-alert"), "script must be encrypted at rest inside secret");

    // Syntax errors are rejected at save time before persisting.
    await assert.rejects(triggersApi(engine.triggers, alice, "POST", [], { name: "bad", mode: "script", enabled: true, script: "await http.post(;" }), /编译失败|语法错误/);

    const sent: any[] = [];
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => { releaseSlow = resolve; });
    engine.triggers.request = async (req) => {
      sent.push({ method: req.method, url: req.url, headers: req.headers, body: req.body ? JSON.parse(req.body) : undefined });
      if (req.body && req.body.includes("SLOW")) {
        await slowGate;
        return { ok: true, status: 200, headers: {}, text: '{"followUp":"f1"}' };
      }
      return { ok: true, status: 200, headers: {}, text: '{"ok":true}' };
    };

    // Spy on vault.openObject to prove skipped messages hit precompiled cache without decrypting secrets.
    let decryptCount = 0;
    const origOpen = engine.vault.openObject.bind(engine.vault);
    engine.vault.openObject = (async (...args: Parameters<typeof origOpen>) => {
      decryptCount++;
      return await origOpen(...args);
    }) as any;

    engine.triggers.fire(alice.id, { employeeId: "e1", employeeName: "小周", message: "普通消息，不需要推送", groupName: "" });
    await Promise.allSettled([...engine.triggers.pending]);
    assert.equal(sent.length, 0);
    assert.equal(decryptCount, 0, "skipped message must hit precompiled cache without opening vault");
    assert.equal((await store.object<any>("trigger:user:u1", item.id)).lastAt, undefined, "skipped message must not pollute lastAt");

    // Concurrency check: Message 1 awaits a slow HTTP call; Message 2 MUST finish immediately without blocking!
    engine.triggers.fire(alice.id, { employeeId: "e1", employeeName: "小周", message: "【告警】SLOW 请求", groupName: "运维群", groupId: "g1", taskIds: ["t9"] });
    await until(() => sent.length === 1);
    engine.triggers.fire(alice.id, { employeeId: "e1", employeeName: "小周", message: "【告警】FAST 请求", groupName: "" });
    await until(() => sent.length === 2);
    assert.equal(sent[1].body.text.content, "小周: 【告警】FAST 请求", "fast message must run concurrently while slow HTTP is still pending");
    assert.equal(sent[0].headers["X-Token"], "secret-tok");
    assert.equal(sent[0].body.text.content, "[运维群] 小周: 【告警】SLOW 请求\nhttps://vega.example/employees/e1/tasks/t9");

    // Release slow HTTP call and verify chained 2nd http.get call executes from res.json.followUp.
    releaseSlow();
    await until(() => sent.length === 3);
    await Promise.allSettled([...engine.triggers.pending]);
    assert.equal(sent[2].method, "GET");
    assert.equal(sent[2].url, "https://example.com/ack?id=f1");
    assert.equal(decryptCount, 0, "precompiled script never needed vault decryption on cache hits");

    // Verify real employee delivery metadata reaches the async script.
    const emp = await engine.employee.for((await engine.employee.create({ name: "小牛" }, alice.id)).id);
    const chat = await emp.chat(alice.id);
    await emp.toChat(chat.id, undefined, { role: "assistant", text: "报告已完成", delivery: true }, false);
    await until(() => sent.length === 4);
    assert.equal(sent[3].body.delivery, true);
    assert.equal(sent[3].body.text.content, "小牛: 报告已完成");

    // Cold-start cache miss compiles once and caches for subsequent runs.
    const cacheKey = `${alice.id}:${item.id}`;
    engine.triggers.scripts.evict(cacheKey);
    const mockHttp = async () => ({ ok: true, status: 200, headers: {}, text: "{}" });
    const cold = await engine.triggers.scripts.run(cacheKey, "h1", {
      type: "employee_message", message: "【告警】cold", employeeId: "e1", employeeName: "小周", groupId: "", groupName: "", isGroup: false,
      taskIds: [], taskLinks: "", tasks: [], delivery: false, progress: false, stepOutput: false, hasImages: false, hasFiles: false, hasPreview: false,
      outcome: "", taskId: "", taskTitle: "", taskStatus: "", artifact: null, at: 1,
    }, mockHttp, script);
    assert(!("cacheMiss" in cold) && cold.ok && cold.httpCount === 1 && cold.cacheHit === false);
    const warm = await engine.triggers.scripts.run(cacheKey, "h1", {
      type: "employee_message", message: "【告警】warm", employeeId: "e1", employeeName: "小周", groupId: "", groupName: "", isGroup: false,
      taskIds: [], taskLinks: "", tasks: [], delivery: false, progress: false, stepOutput: false, hasImages: false, hasFiles: false, hasPreview: false,
      outcome: "", taskId: "", taskTitle: "", taskStatus: "", artifact: null, at: 2,
    }, mockHttp);
    assert(!("cacheMiss" in warm) && warm.ok && warm.httpCount === 1 && warm.cacheHit === true);
  } finally { await close(); }
});

test("async JS script sandbox blocks host escape, SSRF, timeouts before/after await, dangling promises and request floods", async () => {
  const { engine, close } = await fixture();
  try {
    const runTest = (script: string, message = "hello") =>
      triggersApi(engine.triggers, alice, "POST", ["test-script"], { script, event: { message } }) as Promise<any>;

    const envCheck = await runTest(`await http.post("https://example.com/env", { p: typeof process, r: typeof require, f: typeof fetch });`);
    assert.equal(envCheck.ok, true);
    assert.equal(envCheck.httpCount, 1);
    assert.deepEqual(JSON.parse(envCheck.requests[0].body), { p: "undefined", r: "undefined", f: "undefined" });

    const evalCheck = await runTest(`eval("1+1");`);
    assert.equal(evalCheck.ok, false);
    assert.match(evalCheck.error, /Code generation|disallowed/i);

    const ctorCheck = await runTest(`event.constructor.constructor("return process")();`);
    assert.equal(ctorCheck.ok, false);
    assert.match(ctorCheck.error, /Code generation|disallowed/i);

    const protoCheck = await runTest(`Object.prototype.polluted = 1;`);
    assert.equal(protoCheck.ok, false);
    assert.equal(({} as any).polluted, undefined);

    const loopBeforeAwait = await runTest(`while (true) {}`);
    assert.equal(loopBeforeAwait.ok, false);
    assert.equal(loopBeforeAwait.error, "脚本执行超时");

    const loopAfterAwait = await runTest(`await http.get("https://example.com/ping"); while (true) {}`);
    assert.equal(loopAfterAwait.ok, false);
    assert.equal(loopAfterAwait.error, "脚本执行超时");

    const dangling = await runTest(`await new Promise(() => {});`);
    assert.equal(dangling.ok, false);
    assert.match(dangling.error, /未完成的 Promise/);

    // SSRF & header & body limits are enforced even in dry-run test mode.
    const ssrf = await runTest(`await http.post("http://127.0.0.1/admin", { a: 1 });`);
    assert.equal(ssrf.ok, false);
    assert.match(ssrf.error, /本机|内网/);

    const badHeader = await runTest(`await http.post("https://example.com/hook", { a: 1 }, { headers: { Host: "internal" } });`);
    assert.equal(badHeader.ok, false);
    assert.match(badHeader.error, /请求头/);

    const tooManyCalls = await runTest(`for (let i = 0; i < 6; i++) await http.get("https://example.com/" + i);`);
    assert.equal(tooManyCalls.ok, false);
    assert.match(tooManyCalls.error, /最多发起 5 次/);

    const hugeOutput = await runTest(`await http.post("https://example.com/hook", { big: "a".repeat(300 * 1024) });`);
    assert.equal(hugeOutput.ok, false);
    assert.equal(hugeOutput.error, "请求体超过 256 KiB");

    // Unhandled promise rejection inside worker must not crash the process, and worker stays healthy afterward.
    const rejectedPromise = await runTest(`Promise.reject(new Error("boom")); await http.post("https://example.com/ok", { ok: true });`);
    assert.equal(rejectedPromise.ok, true);
    const healthyAfter = await runTest(`if (event.message === "ok") await http.post("https://example.com/ok", { pass: 1 });`, "ok");
    assert.equal(healthyAfter.ok, true);
    assert.deepEqual(JSON.parse(healthyAfter.requests[0].body), { pass: 1 });

    // Runtime error containing a secret URL must be redacted before persisting to lastResult.
    const saved = await triggersApi(engine.triggers, alice, "POST", [], {
      name: "异常脚本",
      mode: "script",
      enabled: true,
      script: `if (event.message === "boom") throw new Error("failed https://example.com/hook?key=secret-do-not-leak");`,
    }) as any;
    engine.triggers.fire(alice.id, { employeeId: "e1", employeeName: "小周", message: "boom", groupName: "" });
    await Promise.allSettled([...engine.triggers.pending]);
    const updated = (await engine.triggers.list(alice.id)).find((item) => item.id === saved.trigger.id)!;
    assert.match(updated.lastResult!, /\[url\]/);
    assert(!updated.lastResult!.includes("secret-do-not-leak"));
  } finally { await close(); }
});

test("one-click script generation calls the main model and auto-repairs invalid async scripts in dry-run mode", async () => {
  const { store, engine, close } = await fixture();
  try {
    await store.put("config", {
      scenes: { lightweight: ["fixture/light"], scheduler_main: ["fixture/coder"], coding: ["fixture/retired"] },
      provider: {
        fixture: {
          api: "openai-completions",
          baseURL: "https://unused.test",
          models: {
            light: { limit: { context: 128000, output: 8192 } },
            coder: { limit: { context: 128000, output: 8192 } },
          },
        },
      },
    });

    let liveNetworkCalled = false;
    engine.triggers.request = async () => { liveNetworkCalled = true; return { ok: true, status: 200, headers: {}, text: "{}" }; };

    const calls: { model: string; cacheKey: string; scene?: string; usage?: any; messages: any[] }[] = [];
    engine.providers.chat = (async (model: any, _system: string, messages: any[], _tools: any, _sig: any, _emit: any, _sess: any, _cache: any, _defer: any, usage: any, scene?: string) => {
      calls.push({ model: model.selection, cacheKey: _cache, scene, usage, messages: JSON.parse(JSON.stringify(messages)) });
      // First attempt intentionally returns an unguarded JSON.parse that fails dry-run on plain text!
      if (calls.length === 1) {
        return {
          role: "assistant",
          calls: [{
            id: "c1",
            name: "write_trigger_script",
            arguments: {
              script: `const data = JSON.parse(event.message); if (data.alert) await http.post("https://example.com/hook", { text: data.msg });`,
              summary: "初稿",
            },
          }],
        };
      }
      // Second attempt repairs with safe checks (and wraps in async function(event, http) to verify normalization).
      return {
        role: "assistant",
        calls: [{
          id: "c2",
          name: "write_trigger_script",
          arguments: {
            script: "```js\nasync function(event, http) {\n  const text = event.message || '';\n  if (!text.includes('【告警】')) return;\n  await http.post('https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=YOUR_KEY', { msgtype: 'text', text: { content: event.employeeName + ': ' + text } });\n}\n```",
            summary: "消息包含【告警】时异步推送企业微信文本消息",
          },
        }],
      };
    }) as any;

    const generated = await triggersApi(engine.triggers, alice, "POST", ["generate-script"], {
      prompt: "当AI明确返回【告警】时异步推送企业微信消息",
      name: "告警推送",
    }) as any;

    assert.equal(liveNetworkCalled, false, "script validation during generation must use dry-run http and never hit live network");
    assert.equal(calls.length, 2, "must auto-repair failed draft in one retry");
    assert.equal(calls[0].model, "fixture/coder", "must use the main execution model");
    assert.equal(calls[0].scene, "trigger-script");
    assert.match(calls[0].cacheKey, /^trigger-script:/);
    assert.equal(calls[0].cacheKey, calls[1].cacheKey);
    assert.equal(calls[0].usage?.userId, alice.id);
    assert.equal(generated.model, OPAQUE_ADMIN_MODEL_LABEL, "non-admin reusing admin config must not see admin model ID");
    assert.equal(generated.summary, "消息包含【告警】时异步推送企业微信文本消息");
    assert(!generated.script.startsWith("async function"));

    // Admin calling generate-script still receives the raw admin model ID.
    await store.run("INSERT INTO web_users VALUES(?,?,?,?,?,?,?)", "u_admin", "admin_u", "x", "admin", 0, Date.now(), 0);
    const adminGenerated = await triggersApi(engine.triggers, { id: "u_admin", role: "admin" } as any, "POST", ["generate-script"], {
      prompt: "当AI明确返回【告警】时异步推送企业微信消息",
      name: "管理员告警推送",
    }) as any;
    assert.equal(adminGenerated.model, "fixture/coder");

    // Generated script works directly in dry-run test-script.
    const hit = await triggersApi(engine.triggers, alice, "POST", ["test-script"], {
      script: generated.script,
      event: { message: "【告警】服务异常", employeeName: "小周" },
    }) as any;
    assert.equal(hit.ok, true);
    assert.equal(hit.httpCount, 1);
    assert.equal(hit.requests[0].method, "POST");
    assert.equal(JSON.parse(hit.requests[0].body).text.content, "小周: 【告警】服务异常");

    const miss = await triggersApi(engine.triggers, alice, "POST", ["test-script"], {
      script: generated.script,
      event: { message: "一切正常", employeeName: "小周" },
    }) as any;
    assert.equal(miss.ok, true);
    assert.equal(miss.httpCount, 0);

    // Viewer cannot invoke generate-script or test-script.
    await assert.rejects(triggersApi(engine.triggers, { ...alice, role: "viewer" }, "POST", ["generate-script"], { prompt: "test" }), /只读/);
    await assert.rejects(triggersApi(engine.triggers, { ...alice, role: "viewer" }, "POST", ["test-script"], { script: "return;" }), /只读/);

    // An archived coding choice is not a live fallback or a prerequisite.
    await store.put("config", {
      scenes: { lightweight: [], coding: ["fixture/light"] },
      provider: { fixture: { api: "openai-completions", baseURL: "https://unused.test", models: { light: { limit: { context: 128000, output: 8192 } } } } },
    });
    await assert.rejects(triggersApi(engine.triggers, alice, "POST", ["generate-script"], { prompt: "test" }), /主执行模型/);
  } finally { await close(); }
});

test("webhook conditions task_conclusion and artifact_created accurately distinguish conclusions (success/failure) and new artifacts", async () => {
  const { engine, close } = await fixture();
  try {
    const emp = await engine.employee.for((await engine.employee.create({ name: "热心市民小牛" }, alice.id)).id);
    const chat = await emp.chat(alice.id);

    await triggersApi(engine.triggers, alice, "POST", [], {
      name: "仅推送任务结论",
      condition: "task_conclusion",
      action: "http",
      enabled: true,
      url: "https://example.com/conclusion",
      headers: "{}",
      body: JSON.stringify({
        eventType: "{{eventType}}",
        taskTitle: "{{taskTitle}}",
        outcome: "{{taskOutcome}}",
        outcomeLabel: "{{taskOutcomeLabel}}",
        message: "{{message}}",
        taskLinks: "{{taskLinks}}",
      }),
    }, "https://vega.example");

    await triggersApi(engine.triggers, alice, "POST", [], {
      name: "新产物推送",
      condition: "artifact_created",
      action: "http",
      enabled: true,
      url: "https://example.com/artifact",
      headers: "{}",
      body: JSON.stringify({
        eventType: "{{eventType}}",
        artifactKind: "{{artifactKind}}",
        artifactLabel: "{{artifactLabel}}",
        artifactLinks: "{{artifactLinks}}",
        message: "{{message}}",
        taskLinks: "{{taskLinks}}",
      }),
    }, "https://vega.example");

    const conclusions: any[] = [];
    const artifacts: any[] = [];
    engine.triggers.post = async (url, _headers, body) => {
      if (url.endsWith("/conclusion")) conclusions.push(JSON.parse(body));
      else if (url.endsWith("/artifact")) artifacts.push(JSON.parse(body));
    };

    // 1. Plain chat, progress update, mid-task waiting (even with assist images) and approval must NOT trigger either condition.
    await emp.toChat(chat.id, undefined, { role: "assistant", text: "普通私聊回复" }, false);
    await emp.toChat(chat.id, undefined, { role: "assistant", text: "阶段进展播报", progress: true }, false);
    await emp.toChat(chat.id, undefined, {
      role: "assistant",
      text: "**需要你处理**\n\n请提供登录验证码",
      delivery: true,
      images: [{ mime: "image/jpeg", url: "/api/files/captcha.jpg" }],
      tasks: [{ id: "t_wait", title: "等待中任务", status: "waiting" }],
    }, false);
    await emp.toChat(chat.id, undefined, {
      role: "assistant",
      text: "**需要你处理**\n\n请确认是否执行删除操作",
      delivery: true,
      tasks: [{ id: "t_app", title: "审批中任务", status: "approval" }],
    }, false);
    await sleep(60);
    await Promise.allSettled([...engine.triggers.pending]);
    assert.equal(conclusions.length, 0, "chat, progress, waiting and approval must not fire task_conclusion");
    assert.equal(artifacts.length, 0, "chat, progress and waiting assist screenshots must not fire artifact_created");

    // 2. Real task run producing a stepOutput mid-task, then completing with pure evidence (no final deliverable/files/preview).
    const plan = [
      { content: "撰写调研报告", status: "completed" },
      { content: "核对并收口", status: "in_progress" },
    ];
    let phase = 0;
    engine.providers.chat = withReviewer((async () => {
      phase++;
      if (phase === 1) {
        return {
          role: "assistant",
          model: "fixture/model",
          calls: [{ id: "c1", name: "task_progress", arguments: { message: "报告已产出", plan, stepOutput: { step: 1, text: "# 调研报告\n\n核心发现已整理完成。" } } }],
        };
      }
      if (phase === 2) {
        return {
          role: "assistant",
          model: "fixture/model",
          calls: [{ id: "c2", name: "task_progress", arguments: { message: "收尾检查", plan: [plan[0], { ...plan[1], status: "completed" }] } }],
        };
      }
      return {
        role: "assistant",
        model: "fixture/model",
        calls: [{ id: "c3", name: "task_complete", arguments: { evidence: "所有核对通过。", summary: "调研任务顺利完成。" } }],
      };
    }) as any);

    const created = await emp.execute("", { action: "add", kind: "todo", text: "完成调研并核对" });
    await emp.update((state) => { state.tasks[0].status = "running"; });
    emp.busy.set(created.value.id, { computer: false, session: "" });
    await emp.run(emp.task(await emp.state(), created.value.id));
    await until(() => conclusions.length === 1 && artifacts.length === 1);
    await Promise.allSettled([...engine.triggers.pending]);

    assert.equal(artifacts[0].eventType, "artifact_created");
    assert.equal(artifacts[0].artifactKind, "step_output");
    assert.equal(artifacts[0].artifactLabel, "撰写调研报告");
    assert.match(artifacts[0].message, /步骤产物（第 1 步：撰写调研报告）/);
    assert.equal(artifacts[0].taskLinks, `https://vega.example/employees/${emp.employeeId}/tasks/${created.value.id}`);

    assert.equal(conclusions[0].eventType, "task_conclusion");
    assert.equal(conclusions[0].outcome, "success");
    assert.equal(conclusions[0].outcomeLabel, "成功");
    assert.match(conclusions[0].message, /已交付/);
    assert.match(conclusions[0].message, /调研任务顺利完成/);
    assert.equal(conclusions[0].taskLinks, `https://vega.example/employees/${emp.employeeId}/tasks/${created.value.id}`);

    // 3. Successful delivery WITH files & preview triggers BOTH task_conclusion (success) and artifact_created (delivery with resolved links).
    await emp.toChat(chat.id, undefined, {
      role: "assistant",
      text: "**已交付**\n\n构建包和静态预览已生成。",
      delivery: true,
      conclusion: "success",
      files: [{ name: "bundle.zip", mime: "application/zip", size: 4096, url: "/api/files/del/bundle.zip" }],
      preview: { id: "pv-1", title: "演示页面", entry: "index.html", url: "/preview/pv-1/", fileCount: 2, totalBytes: 1024, createdAt: Date.now() },
      tasks: [{ id: "t_del", title: "前端发布", status: "done" }],
    }, false);
    await until(() => conclusions.length === 2 && artifacts.length === 2);
    assert.equal(conclusions[1].outcome, "success");
    assert.equal(conclusions[1].taskTitle, "前端发布");
    assert.equal(artifacts[1].artifactKind, "delivery");
    assert.equal(artifacts[1].artifactLabel, "前端发布");
    assert.equal(artifacts[1].artifactLinks, "https://vega.example/preview/pv-1/\nhttps://vega.example/api/files/del/bundle.zip");

    // 4. Task failure via exhausted auto-recovery fires task_conclusion (outcome: "failed") and NOT artifact_created.
    const failing = await emp.execute("", { action: "add", kind: "todo", text: "必定失败的排查任务" });
    await emp.update((state) => {
      const target = state.tasks.find((item) => item.id === failing.value.id)!;
      target.status = "running";
      target.recovery = { attempts: 3, faultAttempts: 3, faultStartedAt: Date.now(), startedAt: Date.now(), kind: "fault", reason: "prior err" };
    });
    engine.providers.chat = (async () => { throw Error("上游模型不可用"); }) as any;
    emp.busy.set(failing.value.id, { computer: false, session: "" });
    await emp.run(emp.task(await emp.state(), failing.value.id));
    await until(() => conclusions.length === 3);
    await Promise.allSettled([...engine.triggers.pending]);
    assert.equal(conclusions[2].outcome, "failed");
    assert.equal(conclusions[2].outcomeLabel, "失败");
    assert.match(conclusions[2].message, /自动恢复已达上限/);
    assert.equal(artifacts.length, 2, "failed task conclusion must not fire artifact_created");

    // 5. Direct failed status delivery message also triggers task_conclusion (failed).
    await emp.toChat(chat.id, undefined, {
      role: "assistant",
      text: "执行失败：远程服务超时",
      delivery: true,
      tasks: [{ id: "t_fail", title: "远程同步", status: "failed" }],
    }, false);
    await until(() => conclusions.length === 4);
    assert.equal(conclusions[3].outcome, "failed");
    assert.equal(conclusions[3].taskTitle, "远程同步");
    assert.equal(artifacts.length, 2);

    // 6. Headless employee (no chatSession, no group) still fires task_conclusion via taskEvent fallback.
    const headless = await engine.employee.for((await engine.employee.create({ name: "无会话市民" }, alice.id)).id);
    const headlessTask = await headless.execute("", { action: "add", kind: "todo", text: "后台静默交付任务" });
    await headless.update((state) => { state.tasks[0].status = "running"; });
    engine.providers.chat = withReviewer((async () => ({
      role: "assistant",
      model: "fixture/model",
      calls: [{ id: "ch1", name: "task_complete", arguments: { evidence: "后台执行完毕。", summary: "后台任务已完成。" } }],
    })) as any);
    headless.busy.set(headlessTask.value.id, { computer: false, session: "" });
    await headless.run(headless.task(await headless.state(), headlessTask.value.id));
    await until(() => conclusions.length === 5);
    assert.equal(conclusions[4].outcome, "success");
    assert.match(conclusions[4].message, /后台任务已完成/);
  } finally { await close(); }
});

test("JS script triggers support on(event, handler) multi-event hosting, validation, concurrency, and legacy isolation", async () => {
  const { store, engine, close } = await fixture();
  try {
    // Compile-time validation rejects invalid event names, non-function handlers, and mixing top-level event/http with on().
    await assert.rejects(
      triggersApi(engine.triggers, alice, "POST", [], { name: "bad1", mode: "script", enabled: true, script: `on("not_real", () => {});` }),
      /不支持的事件类型/,
    );
    await assert.rejects(
      triggersApi(engine.triggers, alice, "POST", [], { name: "bad2", mode: "script", enabled: true, script: `on("task_conclusion", 123);` }),
      /回调函数/,
    );
    await assert.rejects(
      triggersApi(engine.triggers, alice, "POST", [], { name: "bad3", mode: "script", enabled: true, script: `on("task_conclusion", () => {}); await http.post("https://example.com/x", {});` }),
      /不要在顶层/,
    );

    // 1. Multi-event script hosting BOTH task_conclusion and artifact_created with a shared helper closing over http.
    const multiScript = `
      const URL = "https://example.com/multi";
      const send = (payload) => http.post(URL, payload);

      on("task_conclusion", async (e) => {
        await send({
          kind: "conclusion",
          type: e.type,
          outcome: e.outcome,
          taskId: e.taskId,
          taskTitle: e.taskTitle,
          message: e.message,
          links: e.taskLinks,
        });
      });

      on("artifact_created", async (e) => {
        await send({
          kind: "artifact",
          type: e.type,
          artifactKind: e.artifact?.kind || "",
          label: e.artifact?.label || "",
          step: e.artifact?.step || 0,
          previewUrl: e.artifact?.preview?.url || "",
          fileUrls: (e.artifact?.files || []).map((f) => f.url),
        });
      });
    `;

    // 2. Legacy top-level script (no on()) saved alongside to prove it NEVER double-fires on task_conclusion / artifact_created.
    const legacyScript = `
      await http.post("https://example.com/legacy", { type: event.type, msg: event.message });
    `;

    // 3. Array subscription + sync arrow returning promise + wildcard listener + multiple listeners on same event.
    const arrayScript = `
      on(["task_conclusion", "artifact_created"], (e) => http.post("https://example.com/array", { type: e.type, outcome: e.outcome }));
      on("task_conclusion", async (e) => {
        await http.post("https://example.com/second", { outcome: e.outcome });
      });
    `;

    const multiSaved = await triggersApi(engine.triggers, alice, "POST", [], {
      name: "多事件托管",
      mode: "script",
      enabled: true,
      script: multiScript,
    }, "https://vega.example") as any;
    assert.deepEqual(multiSaved.trigger.scriptEvents, ["task_conclusion", "artifact_created"]);

    const legacySaved = await triggersApi(engine.triggers, alice, "POST", [], {
      name: "旧版消息脚本",
      mode: "script",
      enabled: true,
      script: legacyScript,
    }, "https://vega.example") as any;
    assert.deepEqual(legacySaved.trigger.scriptEvents, ["employee_message"]);

    const arraySaved = await triggersApi(engine.triggers, alice, "POST", [], {
      name: "数组与多监听脚本",
      mode: "script",
      enabled: true,
      script: arrayScript,
    }, "https://vega.example") as any;
    assert.deepEqual(arraySaved.trigger.scriptEvents, ["task_conclusion", "artifact_created"]);

    const hits: { url: string; body: any }[] = [];
    engine.triggers.request = async (req) => {
      hits.push({ url: req.url, body: req.body ? JSON.parse(req.body) : undefined });
      return { ok: true, status: 200, headers: {}, text: '{"ok":true}' };
    };

    let decrypts = 0;
    const origOpen = engine.vault.openObject.bind(engine.vault);
    engine.vault.openObject = (async (...args: Parameters<typeof origOpen>) => {
      decrypts++;
      return await origOpen(...args);
    }) as any;

    const emp = await engine.employee.for((await engine.employee.create({ name: "热心市民小周" }, alice.id)).id);
    const chat = await emp.chat(alice.id);

    // Plain chat message: ONLY legacy script triggers (once); multiScript and arrayScript are skipped completely!
    await emp.toChat(chat.id, undefined, { role: "assistant", text: "普通你好" }, false);
    await until(() => hits.length === 1);
    await Promise.allSettled([...engine.triggers.pending]);
    assert.equal(hits[0].url, "https://example.com/legacy");
    assert.equal(hits[0].body.type, "employee_message");
    assert.equal(decrypts, 0, "precompiled cache avoids vault opens");

    // Step output card: legacy fires ONCE (employee_message), multi fires ONCE (artifact), array fires ONCE (artifact_created).
    await emp.toChat(chat.id, undefined, {
      role: "assistant",
      text: "步骤一完成",
      progress: true,
      stepOutput: {
        step: 1,
        label: "接口方案文档",
        text: "# 方案\n\n已完成。",
        files: [{ name: "spec.pdf", mime: "application/pdf", size: 512, url: "/api/files/s/spec.pdf" }],
        preview: { id: "pv-s1", title: "架构图", entry: "index.html", url: "/preview/pv-s1/", fileCount: 1, totalBytes: 256, createdAt: Date.now() },
      },
      tasks: [{ id: "t1", title: "需求设计", status: "running" }],
    }, false);
    await until(() => hits.length === 4);
    await Promise.allSettled([...engine.triggers.pending]);
    const stepBatch = hits.slice(1);
    assert.equal(stepBatch.filter((h) => h.url.endsWith("/legacy")).length, 1, "legacy script must fire only once on employee_message");
    const multiArt = stepBatch.find((h) => h.url.endsWith("/multi"))!;
    assert.equal(multiArt.body.kind, "artifact");
    assert.equal(multiArt.body.artifactKind, "step_output");
    assert.equal(multiArt.body.label, "接口方案文档");
    assert.equal(multiArt.body.step, 1);
    assert.equal(multiArt.body.previewUrl, "https://vega.example/preview/pv-s1/");
    assert.deepEqual(multiArt.body.fileUrls, ["https://vega.example/api/files/s/spec.pdf"]);
    assert.equal(stepBatch.filter((h) => h.url.endsWith("/array")).length, 1);
    assert.equal(stepBatch.filter((h) => h.url.endsWith("/second")).length, 0);

    // Failed task conclusion: legacy fires ONCE (employee_message), multi fires ONCE (conclusion failed), array fires BOTH handlers (array + second).
    await emp.toChat(chat.id, undefined, {
      role: "assistant",
      text: "**需要你处理**\n\n自动恢复已达上限：构建失败",
      delivery: true,
      conclusion: "failed",
      tasks: [{ id: "t2", title: "夜间构建", status: "waiting" }],
    }, false);
    await until(() => hits.length === 8);
    await Promise.allSettled([...engine.triggers.pending]);
    const failBatch = hits.slice(4);
    assert.equal(failBatch.filter((h) => h.url.endsWith("/legacy")).length, 1);
    const multiFail = failBatch.find((h) => h.url.endsWith("/multi"))!;
    assert.equal(multiFail.body.kind, "conclusion");
    assert.equal(multiFail.body.outcome, "failed");
    assert.equal(multiFail.body.taskId, "t2");
    assert.equal(multiFail.body.links, `https://vega.example/employees/${emp.employeeId}/tasks/t2`);
    assert.equal(failBatch.find((h) => h.url.endsWith("/array"))!.body.outcome, "failed");
    assert.equal(failBatch.find((h) => h.url.endsWith("/second"))!.body.outcome, "failed");

    // Cold-start cache miss + legacy DB record without scriptEvents field still routes accurately.
    const rawLegacy = await store.object<any>("trigger:user:u1", legacySaved.trigger.id);
    delete rawLegacy.scriptEvents;
    await store.save("trigger:user:u1", legacySaved.trigger.id, rawLegacy);
    engine.triggers.scripts.evict(`${alice.id}:${multiSaved.trigger.id}`);
    engine.triggers.scripts.evict(`${alice.id}:${legacySaved.trigger.id}`);

    // Simulate test-script with task_conclusion, artifact_created, and mismatched event type.
    const testConclusion = await triggersApi(engine.triggers, alice, "POST", ["test-script"], {
      script: multiScript,
      event: { type: "task_conclusion", outcome: "failed", message: "构建失败", taskTitle: "CI 流水线" },
    }, "https://vega.example") as any;
    assert.equal(testConclusion.ok, true);
    assert.equal(testConclusion.httpCount, 1);
    assert.deepEqual(testConclusion.subscribedEvents, ["task_conclusion", "artifact_created"]);
    assert.equal(JSON.parse(testConclusion.requests[0].body).outcome, "failed");

    const testArtifact = await triggersApi(engine.triggers, alice, "POST", ["test-script"], {
      script: multiScript,
      event: { type: "artifact_created", message: "已生成产物" },
    }, "https://vega.example") as any;
    assert.equal(testArtifact.ok, true);
    assert.equal(testArtifact.httpCount, 1);
    assert.equal(JSON.parse(testArtifact.requests[0].body).kind, "artifact");

    const testMiss = await triggersApi(engine.triggers, alice, "POST", ["test-script"], {
      script: multiScript,
      event: { type: "employee_message", message: "普通消息" },
    }) as any;
    assert.equal(testMiss.ok, true);
    assert.equal(testMiss.httpCount, 0);
    assert.deepEqual(testMiss.subscribedEvents, ["task_conclusion", "artifact_created"]);

    // Wildcard on("*") receives every event type.
    const wildcardRes = await triggersApi(engine.triggers, alice, "POST", ["test-script"], {
      script: `on("*", async (e) => { await http.post("https://example.com/any", { type: e.type }); });`,
      event: { type: "artifact_created", message: "新产物" },
    }) as any;
    assert.equal(wildcardRes.ok, true);
    assert.equal(wildcardRes.httpCount, 1);
    assert.deepEqual(wildcardRes.subscribedEvents, ["*"]);
    assert.equal(JSON.parse(wildcardRes.requests[0].body).type, "artifact_created");

    // One-click generation validates on("artifact_created", ...) against no-preview sample and auto-repairs unguarded access!
    let genCalls = 0;
    engine.providers.chat = (async () => {
      genCalls++;
      if (genCalls === 1) {
        return {
          role: "assistant",
          calls: [{
            id: "g1",
            name: "write_trigger_script",
            arguments: {
              script: `on("artifact_created", async (e) => { await http.post("https://example.com/art", { preview: e.artifact.preview.url }); });`,
              summary: "初稿未判空 preview",
            },
          }],
        };
      }
      return {
        role: "assistant",
        calls: [{
          id: "g2",
          name: "write_trigger_script",
          arguments: {
            script: `on("artifact_created", async (e) => { await http.post("https://example.com/art", { label: e.artifact?.label || "", preview: e.artifact?.preview?.url || "" }); });`,
            summary: "有新产物生成时推送标题与可选预览链接",
          },
        }],
      };
    }) as any;
    const gen = await triggersApi(engine.triggers, alice, "POST", ["generate-script"], {
      prompt: "有新产物生成时推送标题和预览链接",
    }) as any;
    assert.equal(genCalls, 2, "dry-run validation against no-preview delivery sample must catch and auto-repair unguarded preview.url");
    assert.match(gen.script, /on\("artifact_created"/);
  } finally { await close(); }
});
