import { workerOwner } from "./worker-fixture";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Store, type Message } from "../server/core/store";
import { Catalog } from "../server/core/catalog";
import { Engine } from "../server/core/engine";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Tools } from "../server/core/tools";
import { Providers, bodyFor } from "../server/core/provider";
import { SYSTEM_TAIL } from "../server/core/prompt";
import { proposeMemory, type MemoryRecord } from "../server/core/memory";
import { resolveModel } from "../server/core/config";
import { promptHistory, type HistoryEvictionState } from "../server/core/history";

async function fixture(t: TestContext) {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  const config = { model: "p/main", scenes: { lightweight: ["p/main", "p/spare"], coding: ["p/main"] }, provider: {
    p: { api: "openai-completions", baseURL: "https://unused.test", models: { main: {}, spare: {}, replacement: {} } },
  } };
  await store.put("config", config);
  t.after(async () => { await engine.close(); await store.close(); });
  return { store, engine, config };
}

test("media and other image watermarks batch-evict, deduplicating media forward per tab", () => {
  for (const media of [true, false]) {
    const wm: HistoryEvictionState = { dom: {}, images: {} }, rows: Message[] = [];
    const append = (id: number, url = id) => {
      const name = media ? "browser_view" : "example_tool", callId = `c${id}`;
      rows.push({ role: "assistant", seq: rows.length + 1, calls: [{ id: callId, name, arguments: {} }] },
        { role: "tool", seq: rows.length + 2, name, callId, text: JSON.stringify({ tabTag: "A", mediaReady: true, url: `https://example.test/${url}` }), images: [{ mime: "image/png", path: `/${url}` }] });
      return promptHistory(rows, { hysteresis: { watermarks: wm } });
    };
    let previous: Message[] = [];
    const high = media ? 10 : 6;
    for (let i = 1; i <= high; i++) {
      const curr = append(i);
      assert.deepEqual(curr.slice(0, previous.length), previous);
      previous = curr;
    }
    if (media) {
      const repeat = append(100, 1);
      assert.deepEqual(repeat.slice(0, previous.length), previous);
      assert.equal(repeat.at(-1)?.images?.length, 0);
    }
    const after = append(101);
    assert.equal(after.flatMap(m => m.images || []).length, media ? 6 : 2);
    assert.ok(media ? wm.media?.["browser:A"] : wm.other);
    assert.deepEqual(append(102).slice(0, after.length), after);
  }
});

test("dynamic section hashes survive restart: background deliveries and resumed phases append only changed blocks", async (t) => {
  const store = await Store.open(":memory:"); t.after(() => store.close());
  const p = new Providers(), key = "phase-cache", rows: Message[] = [{ role: "user", seq: 1, text: "task" }];
  const sections = { agentsHash: "agents-v1", skillsHash: "skills-v1", phaseBriefHash: "brief-v1" };
  const first = await p.dynamicPromptPersisted(store, key, rows, "rules", "", undefined, sections);
  rows.push({ role: "user", seq: 2, text: "[后台命令交付]" });
  const fresh = new Providers();
  const second = await fresh.dynamicPromptPersisted(store, key, rows, "rules", "", undefined, sections);
  assert.deepEqual(second, [...first, rows[1]]);
  rows.push({ role: "user", seq: 3, text: "resumePhase" });
  const third = await fresh.dynamicPromptPersisted(store, key, rows, "rules", "", undefined, { ...sections, phaseBriefHash: "brief-v2" });
  assert.deepEqual(third.slice(0, second.length), second);
  assert.equal(third.at(-1)?.text, "brief-v2");
  assert.match((await store.dynamicPrompts(key))!.sections!.phaseBriefHash!, /^[0-9a-f]{64}$/);
});

test("first task launch injects a recalled memory once while retaining its audit id", async (t) => {
  const { engine, store } = await fixture(t);
  await workerOwner(store);
  const employee = await engine.employee.create({ name: "First" }, "owner");
  const emp = await engine.employee.for(employee.id);
  const claim = "验收报告使用合成测试编号 CACHE-FIXTURE-17";
  await emp.update(s => { proposeMemory(s.memories as MemoryRecord[], { claim, kind: "preference", origin: "ui", pinned: true }); });
  const id = (await emp.execute("", { action: "add", kind: "todo", text: "检查报告" })).value.id;
  const memoryId = (await emp.profile()).memories.find(m => m.claim === claim)!.id;
  await emp.update(s => { emp.task(s, id).status = "running"; });
  emp.busy.set(id, { session: "", computer: false });
  let first: Message[] = [];
  engine.providers.chat = async (_m, _s, rows) => { first = rows; return { role: "assistant", calls: [{ id: "wait", name: "task_wait", arguments: { checkpoint: "已提交作业" } }] }; };
  await emp.run((await emp.findTask(id))!);
  assert.equal(first.map(m => m.text).join("\n").split(claim).length - 1, 1);
  assert.ok(first.some(m => m.runtime === "dynamic" && m.text?.includes(claim)));
  assert.ok((await emp.findTask(id))?.recalledMemoryIds?.includes(memoryId));
  assert.ok(!JSON.stringify(await store.messages((await emp.findTask(id))!.workSession!)).includes(claim));
});

test("native Claude marks shared system + last tool + last two user boundaries and quantizes enabled thinking", async () => {
  const model = resolveModel({ model: "p/claude-sonnet-4-5", provider: { p: { api: "anthropic-messages", baseURL: "https://api.anthropic.com", models: { "claude-sonnet-4-5": { reasoning: true, options: { reasoningEffort: "high" } } } } } });
  const rows: Message[] = [{ role: "user", text: "start" }];
  const tools = [{ name: "read", description: "read", parameters: { type: "object" } }];
  for (let i = 0; i < 10; i++) {
    const calls = Array.from({ length: 8 }, (_, n) => ({ name: "read", id: `${i}-${n}`, arguments: {} }));
    rows.push({ role: "assistant", calls }, ...calls.map(c => ({ role: "tool", name: c.name, callId: c.id, text: "ok" })), { role: "assistant", text: "continue" });
    const { body } = await bodyFor({ ...model, maxOutputTokens: 16000 - i * 400 }, "shared" + SYSTEM_TAIL + "owner", rows, tools);
    assert.equal(body.thinking.budget_tokens, 8192);
    assert.equal(JSON.stringify(body).match(/"cache_control":/g)?.length, 4);
    assert.equal(body.system[0].text, "shared"); assert.equal(body.system[1].cache_control, undefined);
    assert.equal(body.tools.at(-1).cache_control.ttl, "1h");
    for (const m of body.messages.filter((r: Message) => r.role === "user").slice(-2)) assert.equal(m.content.at(-1).cache_control.ttl, "1h");
  }
});

test("a tool result survives quantum and loss of the RAM copy without storing private skill bytes; scene rebind honors edits", async (t) => {
  const { engine, store, config } = await fixture(t);
  const e = await engine.employee.create({ name: "Cache" }, "owner");
  const emp = await engine.employee.for(e.id);
  const id = (await emp.execute("", { action: "add", kind: "todo", text: "read skill" })).value.id;
  const session = await store.newSession({ scene: "lightweight", employeeId: e.id, ownerId: "owner", taskId: id, asyncCoordinator: true });
  const content = "private skill test fixture 73461";
  await store.save(`skill:${e.id}`, "note", { id: "note", name: "note", content });
  engine.turnQuantumTurns = 1;
  engine.employee.hasSlotContentionFor = () => true;
  const models: string[] = [], replays: string[] = [];
  engine.providers.chat = async (m, _s, rows) => {
    models.push(m.id);
    if (m.id === "main") throw Error("fixture upstream unavailable");
    const skill = rows.find(r => r.role === "tool" && r.callId === "skill");
    if (!skill) return { role: "assistant", calls: [{ id: "skill", name: "read", arguments: { path: "sqlite:skill/note" } }] };
    replays.push(skill.text!);
    if (replays.length === 1) return { role: "assistant", calls: [{ id: "check", name: "context_budget", arguments: {} }] };
    return { role: "assistant", text: "checked" };
  };
  const run = (input?: Message) => engine.run(session.id, input, undefined, undefined, true);
  assert.equal((await run({ role: "user", text: "inspect" }))?.kind, "quantum");
  assert.equal((await run())?.kind, "quantum");
  engine.runStates.get(session.id)!.secrets.clear();
  config.scenes.lightweight.unshift("p/replacement"); await store.put("config", config);
  await run();
  assert.deepEqual(models, ["main", "spare", "spare", "replacement"]);
  assert.equal(JSON.parse(replays[0]).content, content); assert.equal(replays[1], replays[0]);
  assert.ok(!JSON.stringify(await store.messages(session.id)).includes(content));
  assert.equal(engine.runStates.has(session.id), false);
});

test("history preserves /easy expansion while /setup and /plan are plain text", async (t) => {
  const { engine, store } = await fixture(t), s = await store.newSession({ scene: "lightweight" });
  const requests: Message[][] = [];
  engine.providers.chat = async (_m, _s, rows) => { requests.push(rows); return { role: "assistant", text: "ok" }; };
  for (const text of ["/easy example", "/setup example", "/plan example"]) await engine.run(s.id, { role: "user", text });
  assert.match(requests[0][0].text!, /快速小改动/);
  assert.deepEqual(requests[2][0], requests[0][0]);
  assert(requests[2].some(row => row.text?.endsWith("/setup example")));
  assert(requests[2].some(row => row.text?.endsWith("/plan example")));
});

test("concurrent first tool requests share the session-freeze write before either can execute", async t => {
  const {engine, store, config} = await fixture(t);
  const s = await store.newSession({scene:"lightweight"});
  const tools = await Tools.create(engine, s, config, new AbortController().signal, () => {});
  const save = store.saveSession.bind(store);
  let release!: () => void, writes = 0, completed = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  t.mock.method(store, "saveSession", async (session: typeof s) => { ++writes; await gate; await save(session); });
  const first = tools.definitions().then(() => ++completed), sibling = tools.definitions().then(() => ++completed);
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(writes, 1); assert.equal(completed, 0);
  } finally { release(); await Promise.all([first, sibling]); }
  assert.deepEqual((await store.session(s.id)).phaseToolsFrozen, s.phaseToolsFrozen);
});

test("a fresh MCP list with full definitions substitutes for the adjacent catalog, unlike a summary", async (t) => {
  const { engine, store } = await fixture(t), s = await store.newSession({scene:"lightweight"});
  const tools = await Tools.create(engine, s, await engine.config(s), new AbortController().signal, () => {});
  tools.mcpPrompt = "catalog";
  const call: Message = {role:"assistant", calls:[{id:"l",name:"mcp",arguments:{op:"list",server:"svc"}}]};
  const result: Message = {role:"tool",callId:"l",name:"mcp",text:'[m00002] {"tools":[{"name":"lookup","definition":{"name":"lookup"},"definitionRef":"abc"}]}'};
  assert.equal(tools.catalogForView([call, result]), undefined);
  assert.equal(tools.catalogForView([call,{...result,text:'{"tools":[{"name":"lookup"}]}'}]), "catalog");
  assert.equal(tools.catalogForView([call,result,{role:"user",text:"next"}]), "catalog");
});

test("employee chat fallback sticks across turns, and shared prefixes omit employee identity", async (t) => {
  const { engine, store, config } = await fixture(t);
  const models: string[] = [], systems: string[] = [];
  engine.providers.chat = async (m, system) => {
    models.push(m.id); if (m.id === "main") throw Error("fixture upstream unavailable");
    systems.push(system); return { role: "assistant", text: "ok" };
  };
  const create = async (name: string) => store.newSession({ scene: "lightweight", ownerId: "owner", employeeId: (await engine.employee.create({ name }, "owner")).id });
  const a = await create("Alpha"), b = await create("Beta");
  for (const id of [a.id, a.id, b.id]) await engine.run(id, { role: "user", text: "hello" });
  config.scenes.lightweight.unshift("p/replacement"); await store.put("config", config);
  await engine.run(a.id, { role: "user", text: "hi" });
  assert.deepEqual(models, ["main", "spare", "spare", "main", "spare", "replacement"]);
  assert.deepEqual(systems[0].split(SYSTEM_TAIL)[0], systems[2].split(SYSTEM_TAIL)[0]);
  assert.match(systems[0].split(SYSTEM_TAIL)[1], /Alpha/);
  assert.match(systems[2].split(SYSTEM_TAIL)[1], /Beta/);
  const first = await store.phaseStage(a, "code_agent", "coding", "p/main", 1);
  const next = await store.phaseStage(a, "code_agent", "coding", "p/main", 2);
  assert.notEqual(first.id, next.id); assert.equal(first.promptCacheKey, next.promptCacheKey);
});
