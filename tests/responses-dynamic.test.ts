import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Store, type Message } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Context, estimate } from "../server/core/context";
import { bodyFor } from "../server/core/provider";

const config: any = {
  contextMode: "acp",
  scenes: { lightweight: ["p/m"], coding: ["p/m"], computer: ["p/m"] },
  provider: { p: { api: "openai-completions", baseURL: "https://unused.test", models: {
    m: { modalities: { input: ["text", "image"] }, limit: { context: 128000, output: 8192 } },
  } } },
};
async function fixture(t: TestContext) {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  await store.put("config", structuredClone(config));
  const session = await store.newSession({ scene: "lightweight", model: "p/m", ownerId: "owner" });
  t.after(async () => { await engine.close(); await store.close(); });
  return { store, engine, session };
}

async function responsesDmFixture(t: TestContext) {
  const { store, engine } = await fixture(t), requests: any[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString()));
    const n = requests.length;
    const event = { type: "response.output_text.delta", delta: "done" };
    res.setHeader("Content-Type", "text/event-stream");
    res.end([event, { type: "response.completed", response: { status: "completed", id: `r${n}` } }]
      .map(e => `data: ${JSON.stringify(e)}\n\n`).join(""));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const cfg = structuredClone(config);
  cfg.provider.p.api = "openai-responses";
  cfg.provider.p.baseURL = `http://127.0.0.1:${(server.address() as any).port}`;
  await store.put("config", cfg);
  const emp = await engine.employee.for((await engine.employee.create({name:"DM"}, "owner")).id);
  const session = await emp.chat("owner");
  return { store, engine, requests, emp, session };
}

test("stateful employee DM keeps the Responses checkpoint across host replyToSeq and topicTaskId annotations", async t => {
  const { store, engine, requests, emp, session } = await responsesDmFixture(t);
  // Select a real authorized task, as the UI does, rather than fabricating a
  // topic ID that no current BOT task owns.
  const topic = (await emp.execute("", {action:"add", kind:"todo", text:"Current BOT task"})).value.id;
  assert.equal((await emp.findTask(topic))?.creatorId, "owner");
  for (let i = 0; i < 3; ++i) await engine.run(session.id, {role:"user", actorId:"owner", text:`hello ${i}`, topicTaskId:topic});
  const rows = await store.messages(session.id);
  const users = rows.filter(r => r.role === "user" && /^hello [0-2]$/.test(r.text || ""));
  const replies = rows.filter(r => r.role === "assistant" && r.text === "done" && !r.error);
  assert.equal(users.length, 3);
  assert.deepEqual(replies.map(r => [r.replyToSeq, r.topicTaskId]), users.map(r => [r.seq, topic]));
  assert.deepEqual(requests.map(r => r.previous_response_id), [undefined, "r1", "r2"]);
  assert(!requests.slice(1).some(r => JSON.stringify(r.input).includes("hello 0")));
});

test("stateful employee DM strips missing and other-BOT topic annotations without losing its Responses checkpoint", async t => {
  const { store, engine, requests, emp, session } = await responsesDmFixture(t);
  const other = await engine.employee.for((await engine.employee.create({name:"Other DM"}, "owner")).id);
  const foreign = (await other.execute("", {action:"add", kind:"todo", text:"Other BOT's private task"})).value.id;
  assert.ok(await other.findTask(foreign));
  const invalid = ["missing-topic", foreign];
  for (const [i, topicTaskId] of invalid.entries()) {
    assert.equal(await emp.findTask(topicTaskId), undefined);
    await engine.run(session.id, {role:"user", actorId:"owner", text:`invalid topic ${i}`, topicTaskId});
  }
  const rows = await store.messages(session.id);
  const users = rows.filter(r => r.role === "user" && /^invalid topic [01]$/.test(r.text || ""));
  const replies = rows.filter(r => r.role === "assistant" && r.text === "done" && !r.error);
  assert.equal(users.length, 2);
  assert.deepEqual(replies.map(r => [r.replyToSeq, r.topicTaskId]), users.map(r => [r.seq, undefined]));
  assert.deepEqual(requests.map(r => r.previous_response_id), [undefined, "r1"]);
  assert(!JSON.stringify(requests[1].input).includes("invalid topic 0"));
});

test("retained runtime snapshots and notices enter token accounting exactly once", async (t) => {
  const { store, engine, session } = await fixture(t), ctx = await Context.open(store, session.id), fixed = 100;
  await store.append(session.id, { role: "user", text: "one" });
  engine.providers.dynamicPrompt(session.id, await ctx.promptView(), "first snapshot");
  await store.append(session.id, { role: "assistant", text: "done" });
  await store.append(session.id, { role: "user", text: "two" });
  const base = await ctx.promptView(), sent = engine.providers.dynamicPrompt(session.id, base, "second snapshot", "budget notice");
  const runtimeTokens = sent.filter(message => message.runtime === "dynamic").reduce((n, message) => n + estimate(message), 0);
  await ctx.configure(200000, 32000, fixed, "p/m", runtimeTokens - estimate(sent.at(-1)));
  const raw = estimate(sent) + fixed;
  await ctx.recordUsage(sent, { input: raw * 2 }, base);
  assert.equal(ctx.dynamicTokens, runtimeTokens);
  assert.equal(ctx.overhead, fixed + runtimeTokens);
  assert.equal((await ctx.state()).lastUsage!.localEstimate, raw);
  assert.equal(await ctx.promptTokens(base), raw * 2);
  const anchor = (await ctx.state()).anchor;
  await ctx.tool("context_budget", {});
  assert.deepEqual((await ctx.state()).anchor, anchor);
  const restored = await Context.open(store, session.id);
  assert.equal(restored.dynamicTokens, runtimeTokens);
  assert.equal(await restored.promptTokens(base), raw * 2);
});

test("Responses replays oversized foreign call IDs with a stable matching ID and preserves native IDs", async (t) => {
  const { engine } = await fixture(t);
  const cfg = structuredClone(config);
  cfg.provider.p.api = "openai-responses";
  const model = await engine.catalog.resolve(cfg, "p/m");
  const prefix = "call_" + "a".repeat(946), foreign = prefix + "1", other = prefix + "2", native = "call_" + "b".repeat(59);
  const pair = (id: string, selection: string): Message[] => [
    { role: "assistant", model: selection, calls: [{ id, name: "read", arguments: {} }] },
    { role: "tool", callId: id, text: "receipt" },
  ];
  const rows = [...pair(foreign, "p/gemini"), ...pair(other, "p/gemini"), ...pair(native, model.selection)];
  const original = structuredClone(rows);
  const { body } = await bodyFor(model, "", rows, []);
  const ids = body.input.map((part: any) => part.call_id);
  assert.equal(ids.length, 6);
  assert(ids.every((id: string) => id.length <= 64));
  assert.notEqual(ids[0], ids[2], "IDs sharing the same long prefix must not collide");
  assert.deepEqual(ids, [ids[0], ids[0], ids[2], ids[2], native, native]);
  const suffix = await bodyFor(model, "", [rows[1]], []);
  assert.equal(suffix.body.input[0].call_id, ids[0], "a suffix request without the call still uses the same ID");
  assert.deepEqual(rows, original, "wire normalization must not alter canonical history");
});

for (const [api, label] of [["openai-responses", "Responses"], ["openai-completions", "Chat Completions"]] as const)
test(`${label} keeps user-bound dynamic snapshots through tool rounds, notices and the next user turn`, { timeout: 15000 }, async (t) => {
  const { store, engine, session } = await fixture(t), requests: any[] = [], views: Message[][] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString()));
    const n = requests.length, events: any[] = [];
    if (api === "openai-completions") {
      const tool = [1, 2, 4].includes(n);
      const delta = tool ? { content: "checking " + n, tool_calls: [{ index: 0, id: "call-" + n, type: "function", function: { name: "read", arguments: JSON.stringify({ path: "package.json", offset: 1, limit: 1 }) } }] } : { content: "done" };
      response.setHeader("Content-Type", "text/event-stream");
      response.end("data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: tool ? "tool_calls" : "stop" }], usage: { prompt_tokens: 10000, completion_tokens: 10 } }) + "\n\ndata: [DONE]\n\n");
      return;
    }
    if (n === 6) { response.writeHead(404); response.end("previous response not found"); return; }
    if ([1, 2, 4].includes(n)) events.push({ type: "response.output_item.done", output_index: 0, item: { type: "function_call", call_id: "call-" + n, name: "read", arguments: JSON.stringify({ path: "package.json", offset: 1, limit: 1 }) } });
    else events.push({ type: "response.output_text.delta", delta: "done" });
    events.push({ type: "response.completed", response: { status: "completed", id: "response-" + n, usage: { input_tokens: 10000, output_tokens: 10 } } });
    response.setHeader("Content-Type", "text/event-stream");
    response.end(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join(""));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const cfg = structuredClone(config);
  cfg.provider.p.api = api;
  cfg.provider.p.baseURL = "http://127.0.0.1:" + (server.address() as any).port;
  await store.put("config", cfg);
  let runtimeLabel = "runtime-v1";
  const dynamicPrompt = engine.providers.dynamicPromptPersisted.bind(engine.providers);
  engine.providers.dynamicPromptPersisted = (store, owner, messages, text, ...args) => dynamicPrompt(store, owner, messages, text ? text + "\n" + runtimeLabel : text, ...args);
  const chat = engine.providers.chat.bind(engine.providers);
  engine.providers.chat = async (...args) => {
    views.push(structuredClone(args[2]));
    const reply = await chat(...args);
    if (views.length === 1) runtimeLabel = "runtime-v2";
    return reply;
  };
  const compact = engine.compact.bind(engine);
  engine.compact = async (...args) => {
    const result = await compact(...args);
    if (views.length === 1) args[0].context.nudge = async () => "<context-budget>fixture notice</context-budget>";
    return result;
  };
  await engine.run(session.id, { role: "user", text: "first task" });
  await engine.run(session.id, { role: "user", text: "follow-up" });
  assert.equal(requests.length, 5);
  if (api === "openai-responses") {
    assert.deepEqual(requests.map(request => request.previous_response_id), [undefined, "response-1", "response-2", "response-3", "response-4"]);
    assert.deepEqual(requests[1].input.map((item: any) => item.type || item.role), ["function_call_output", "user"]);
    assert.match(requests[1].input[1].content[0].text, /fixture notice/);
    assert.deepEqual(requests[2].input.map((item: any) => item.type || item.role), ["function_call_output", "user"]);
    assert.deepEqual(requests[3].input.map((item: any) => item.type || item.role), ["user", "user"]);
    assert.deepEqual(requests[4].input.map((item: any) => item.type || item.role), ["function_call_output"]);
  } else {
    assert.deepEqual(requests[0].messages.map((message: any) => message.role), ["system", "user", "user"]);
    for (let i = 1; i < requests.length; i++) {
      const previous = requests[i - 1];
      assert.deepEqual(requests[i].messages.slice(0, previous.messages.length), previous.messages, `request ${i + 1} must retain the serialized prefix, including prior tool calls and results`);
      assert.deepEqual(requests[i].tools, requests[0].tools);
      assert.equal(requests[i].prompt_cache_key, requests[0].prompt_cache_key);
    }
    assert.match(requests[0].messages[2].content, /runtime-v1/);
    assert.match(requests[1].messages.at(-1).content, /fixture notice/);
    assert.match(requests[3].messages.at(-1).content, /runtime-v2/);
  }
  const firstDynamic = views[0].find(message => message.runtime === "dynamic")!;
  assert.match(firstDynamic.text!, /runtime-v1/);
  assert.deepEqual(views[1].slice(0, views[0].length), views[0]);
  assert.deepEqual(views[1][1], firstDynamic, "changed runtime context cannot replace a sent snapshot");
  const nextDynamic = views[3].findLast(message => message.runtime === "dynamic")!;
  assert.match(nextDynamic.text!, /runtime-v2/);
  assert(views[3].some(message => message.text?.includes("fixture notice")), "budget notices remain in the request prefix");
  const canonical = await store.messages(session.id);
  assert(!canonical.some(message => message.runtime === "dynamic"));
  assert.deepEqual(canonical.filter(message => message.role === "user").map(message => message.text), ["first task", "follow-up"]);
  assert(canonical.every(message => !message.text?.includes("fixture notice")));
  if (api !== "openai-responses") return;
  await engine.run(session.id, { role: "user", text: "fallback" });
  assert.equal(requests.length, 7, "an unavailable continuation falls back only once");
  assert.equal(requests[5].previous_response_id, "response-5");
  assert.equal(requests[6].previous_response_id, undefined);
  assert.deepEqual(requests[6].input[1], requests[0].input[1], "full fallback retains the original dynamic snapshot");
  assert.equal((await store.messages(session.id)).filter(message => message.role === "tool").length, 3, "full history is replayed to the model, not executed again");
});

for (const api of ["openai-completions", "openai-responses", "anthropic-messages"] as const) {
  test(`semantic stickers: real ${api} SSE → DM live events, committed history and follow-up`, async t => {
    const {store, engine} = await fixture(t);
    const { ensureSoul, SOUL_KIND } = await import("../server/core/soul");
    const requests: any[] = [];
    const keys: (string|undefined)[] = [];
    const bodyText = "那封信值得你留下来。".repeat(11);
    const server = createServer(async (req, res) => {
      const bytes: Buffer[] = [];
      for await (const b of req) bytes.push(b);
      const request = JSON.parse(Buffer.concat(bytes).toString());
      requests.push(request);
      const key = JSON.stringify(request).match(/\[\[rx:([a-f0-9]{10}):cheer\]\]/)?.[1];
      keys.push(key);
      const n = requests.length;
      const ds = n === 2 ? [bodyText, "\n[", "[", "rx:", key || "missing", ":th", "anks]", "]"] : ["普通答复" + n];
      const events: any[] = api === "anthropic-messages"
        ? [{type:"content_block_start", index:0, content_block:{type:"text",text:""}},
           ...ds.map(text=>({type:"content_block_delta", index:0, delta:{type:"text_delta",text}})),
           {type:"message_delta",delta:{stop_reason:"end_turn"}},{type:"message_stop"}]
        : api === "openai-responses"
        ? [...ds.map(delta=>({type:"response.output_text.delta",delta})),{type:"response.completed", response:{status:"completed",id:"reaction-"+n}}]
        : [...ds.map(content=>({choices:[{index:0,delta:{content}}]})),{choices:[{index:0,delta:{},finish_reason:"stop"}]}];
      if (n === 2) {
        const chunks = ["前", "[[r", "x:" + key + ":laugh]]", "后"];
        if (api === "anthropic-messages") {
          events.unshift({type:"content_block_start",index:1,content_block:{type:"thinking",thinking:"",signature:"signed-fixture"}},
            ...chunks.map(thinking=>({type:"content_block_delta",index:1,delta:{type:"thinking_delta",thinking}})));
        } else if (api === "openai-responses") {
          events.unshift(...chunks.map(delta=>({type:"response.reasoning_summary_text.delta",delta})),
            {type:"response.output_item.done",output_index:1,item:{id:"reasoning-fixture",type:"reasoning",summary:[{type:"summary_text",text:chunks.join("")}]}});
        } else events.unshift(...chunks.map(reasoning_content=>({choices:[{index:0,delta:{reasoning_content}}]})));
      }
      res.setHeader("content-type","text/event-stream");
      res.end(events.map(e=>"data: "+JSON.stringify(e)+"\n\n").join("") + (api === "openai-completions" ? "data: [DONE]\n\n" : ""));
    });
    await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
    t.after(()=>new Promise<void>(resolve=>{server.closeAllConnections();server.close(()=>resolve());}));
    const cfg = structuredClone(config);
    cfg.provider.p.api=api;
    cfg.provider.p.baseURL=`http://127.0.0.1:${(server.address() as any).port}`;
    await store.put("config",cfg);
    const bot = await engine.employee.create({name:"私聊",avatar:"pixel:coder:blue"}, "owner");
    await store.save(SOUL_KIND,bot.id,{...await ensureSoul(store,bot.id),traits:[]});
    const session=await (await engine.employee.for(bot.id)).chat("owner");
    let live="", thought="", ended:any;
    engine.events.on("event", e=>{if(e.session===session.id){if(e.type==="text_delta") live+=e.data;if(e.type==="thinking_delta") thought+=e.data;if(e.type==="message_end") ended=e.data;}});
    await engine.run(session.id,{role:"user",actorId:"owner",text:"看看窗外。"});
    live=""; ended=undefined;
    await engine.run(session.id,{role:"user",actorId:"owner",text:"她把旧日的信放在了我的书桌上。".repeat(6)});
    assert.equal(live,bodyText);
    assert.equal(ended.text,bodyText);
    assert.equal(thought,"前后");
    assert.equal(ended.thinking,"前后");
    assert(!JSON.stringify(ended.opaque).includes("[[rx:"));
    assert.deepEqual(ended.sticker,{role:"coder",kind:"thanks"});
    await engine.run(session.id,{role:"user",actorId:"owner",text:"我会收好的。"});
    assert.equal(requests.length,3,"no sticker-specific request");
    assert.ok(keys.every(k=>k) && new Set(keys).size===3);
    const history=await store.messages(session.id);
    assert.equal(history.filter(m=>m.sticker).length,1);
    assert(!JSON.stringify(history).includes("[[rx:"));
    assert(!JSON.stringify(requests[2]).includes(keys[1]!));
    assert(!JSON.stringify(requests[2]).includes('"sticker":'));
    if(api==="openai-responses"){
      assert.equal(requests[1].previous_response_id,"reaction-1","unmarked DM continues provider checkpoint");
      assert.equal(requests[2].previous_response_id,undefined,"after a raw control frame, replay sanitized history once");
    }
  });
}
