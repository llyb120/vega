import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { estimateCost, modelPriceIndex } from "../server/core/model-prices";
import { extractUpstreamCallId, extractUpstreamHost, reportedCost, sanitizeUsageErrorSummary, usageCounts, type RequestUsage } from "../server/core/request-usage";
import { Providers, normalizeUsage } from "../server/core/provider";
import { SYSTEM_TAIL } from "../server/core/prompt";
import { Context } from "../server/core/context";
import { resolveModel } from "../server/core/config";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";

const pricing = { owner: { models: { "model-v1": { canonical_model_id: "owner/model-v1", cost: { input: 2, output: 4, cache_read: 0.5, cache_write: 3,
  tiers: [{ tier: { type: "context", size: 200000 }, input: 8, output: 12, cache_read: 1, cache_write: 5 }],
} } } }, reseller: { models: { "reseller-alias": { canonical_model_id: "owner/model-v1", cost: { input: 30, output: 40 } } } } };
const raw = { prompt_tokens: 200, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 100, cache_write_tokens: 50 }, total_tokens: 210 };
const cfg = (url: string, api = "openai-completions") => ({ model: "gateway/alias", scenes: { lightweight: ["gateway/alias"] },
  provider: { gateway: { api, baseURL: url, models: { alias: { localModel: "reseller-alias", limit: { context: 400000, output: 8192 } } } } } });
const done = (usage: unknown, model = "owner/model-v1") => ({ model, usage, choices: [{ finish_reason: "stop", message: { content: "ok" } }] });
const frame = (value: any) => "data: " + JSON.stringify(value) + "\n\n";
const dollars = (nanos: number) => nanos / 1e9;
const scope = { userId: "alice", session: "session" };
async function fixture(t: TestContext, route: (a: any, res: ServerResponse, req: IncomingMessage) => void) {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    route(JSON.parse(Buffer.concat(chunks).toString()), res, req);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const json = (res: ServerResponse, data: any, status = 200) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(data));

test("official model IDs take precedence over channel prices and estimates apply per-request tariffs", () => {
  const lookup = modelPriceIndex(pricing);
  assert.equal(lookup("RESELLER-ALIAS-fast")?.input, 2);
  assert.equal(lookup("owner/model-v1-1017")?.input, 2, "dated variants without a distinct official rate inherit the base model rate");
  assert.equal(lookup("owner/model-v1-0999"), undefined, "non-date suffixes are not stripped");
  assert.equal(lookup("unknown"), undefined);
  const conflict = modelPriceIndex({ a: { models: { x: { cost: { input: 2 } } } }, b: { models: { x: { cost: { input: 3 } } } } });
  assert.equal(conflict("x"), undefined);
  assert.deepEqual(usageCounts("openai-completions", raw), { input: 50, output: 10, cacheRead: 100, cacheWrite: 50, total: 210, reasoningTokens: undefined });
  assert.equal(estimateCost(lookup("owner/model-v1"), usageCounts("openai-completions", raw)), 340000);
  assert.equal(estimateCost(lookup("owner/model-v1"), { input: 200001, output: 100 }), 1601208000);
  assert.equal(estimateCost({ input: 1, output: 2, reasoning: 3 }, { input: 100, output: 10 }), undefined);
  assert.equal(estimateCost({ input: 1, output: 2, reasoning: 3 }, { input: 100, output: 10, reasoningTokens: 4 }), 124000);
  assert.equal(estimateCost({ input: 1, output: 2 }, { input: 100, output: 10, cacheRead: 5 }), undefined);
  assert.equal(reportedCost("https://openrouter.ai", { cost: 0 }), 0);
  assert.equal(reportedCost("https://openrouter.ai", { cost: 0.00215 }), 2150000);
  assert.equal(reportedCost("https://openrouter.ai", { cost: 0.00215, is_byok: true }), undefined);
  assert.equal(reportedCost("https://compatible.test", { cost: 0.00215 }), undefined);
});

test("usage aliases choose the first valid positive count across both details objects", () => {
  for (const alias of ["cacheRead", "cache_read_input_tokens", "prompt_cache_hit_tokens", "cached_tokens", "cache_read_tokens", "cached_content_token_count", "cachedContentTokenCount"]) {
    const raw = { cacheRead: 0, prompt_tokens: 9000, completion_tokens: 11, [alias]: 8000 };
    assert.equal(usageCounts("openai-completions", raw).input, 1000, alias);
    assert.equal(normalizeUsage("openai-completions", raw).cacheRead, 8000, alias);
  }
  for (const invalid of [-1, null, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "12", 0]) {
    const raw = { input_tokens: invalid, prompt_tokens: 9000, cache_read_input_tokens: invalid,
      cacheWrite: invalid, input_tokens_details: {}, prompt_tokens_details: { cached_tokens: 8000, cache_creation_input_tokens: 500 }, completion_tokens: 11 };
    assert.deepEqual(normalizeUsage("openai-completions", raw), { input: 500, output: 11, cacheRead: 8000, cacheWrite: 500, totalTokens: 9011 });
  }
  assert.equal(usageCounts("openai-completions", { input: 100, cacheRead: 2, cacheWrite: 5 }).input, 100);
  assert.equal(usageCounts("openai-completions", { input_tokens_details: { cached_tokens: 6 }, cached_tokens: 50 }).cacheRead, 6);
  assert.equal(usageCounts("openai-completions", { cache_creation_input_tokens: 0, cache_creation_tokens: 17 }).cacheWrite, 17);
  assert.equal(usageCounts("openai-completions", { cache_read_tokens: 0 }).cacheRead, 0);
});

for (const api of ["anthropic-messages", "openai-completions", "openai-responses"]) {
  test(`${api}: partial SSE frames preserve earlier counts in message, receipt and context anchor`, async (t) => {
    const open = { prompt_tokens: api === "openai-completions" ? 40 : 100, cache_read_input_tokens: 70, input_tokens_details: {}, prompt_tokens_details: { cache_creation_input_tokens: 10 }, output_tokens_details: { reasoning_tokens: 2 } };
    const tail = { cache_read_input_tokens: api === "anthropic-messages" ? null : 0, prompt_tokens_details: { cache_creation_input_tokens: 0 }, output_tokens_details: {}, output_tokens: 4 };
    const frames = api === "anthropic-messages" ? [
      { type: "message_start", message: { usage: open } }, { type: "content_block_start", content_block: { type: "text", text: "ok" } },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: tail }, { type: "message_stop" },
    ] : api === "openai-responses" ? [
      { type: "response.created", response: { usage: open } }, { type: "response.output_text.delta", delta: "ok" },
      { type: "response.completed", usage: tail, response: { id: "r", status: "completed", usage: {} } },
    ] : [{ choices: [{ delta: { content: "ok" }, finish_reason: "stop" }], usage: open }, { choices: [], usage: tail }];
    const url = await fixture(t, (_body, res) => res.writeHead(200, { "Content-Type": "text/event-stream" }).end(frames.map(frame).join("") + "data: [DONE]\n\n"));
    const rows: RequestUsage[] = [], p = new Providers();
    p.onRequestUsage = async row => { rows.push(row); };
    const messages = [{ role: "user", text: "one" }];
    const reply = await p.chat(resolveModel(cfg(url, api)), "s", messages, [], AbortSignal.timeout(5000));
    await p.flushUsage();
    const input = api === "anthropic-messages" ? 100 : api === "openai-responses" ? 20 : 40;
    assert.deepEqual(reply.usage, { input, output: 4, cacheRead: 70, cacheWrite: 10, totalTokens: input + 84 });
    assert.deepEqual([rows.length, rows[0].input, rows[0].total, rows[0].usageComplete, rows[0].reasoningTokens], [1, input, input + 84, true, 2]);
    const store = await Store.open(":memory:");
    t.after(() => store.close());
    const ctx = await Context.open(store, (await store.newSession()).id);
    await ctx.recordUsage(messages, reply.usage!);
    assert.equal((await ctx.state()).anchor?.actual, input + 80);
  });
}

test("an explicit total disambiguates additive gateway counts even when gross covers the hits", () => {
  for (const [total, input] of [[184, 100], [104, 20]]) {
    const counts = usageCounts("openai-completions", { prompt_tokens: 100, completion_tokens: 4, cached_tokens: 70, cache_creation_tokens: 10, total_tokens: total });
    assert.equal(counts.input, input);
    assert.equal(counts.total, input + 84);
  }
});

for (const feature of ["multipart", "1h", "24h"]) {
  test(`400 rejection of ${feature} downgrades only that option and remembers origin/model across sessions`, async (t) => {
    const api = feature === "1h" ? "anthropic-messages" : feature === "24h" ? "openai-responses" : "openai-completions";
    const bodies: any[] = [], receipts: RequestUsage[] = [];
    const url = await fixture(t, (body, res) => {
      bodies.push(body);
      const reject = feature === "multipart" ? Array.isArray(body.messages[0].content) : feature === "1h" ? body.system[0].cache_control.ttl : body.prompt_cache_retention;
      if (reject) return json(res, { error: { message: { multipart: "content must be a string", "1h": "unexpected cache_control.ttl", "24h": "unknown prompt_cache_retention" }[feature] } }, 400);
      json(res, feature === "multipart" ? done(raw) : feature === "1h" ? { content: [{ type: "text", text: "ok" }] } : { status: "completed", output: [{ content: [{ type: "output_text", text: "ok" }] }] });
    });
    const m = { ...resolveModel(cfg(url, api)), id: feature === "multipart" ? "my-claude" : "long", options: { supportsLongCacheRetention: feature !== "multipart" } };
    const chat = async (id: string, session: string) => {
      const p = new Providers();
      p.onRequestUsage = async row => { receipts.push(row); };
      await p.chat({ ...m, id }, "sys", feature === "1h" ? [{ role: "user", text: "first" }, { role: "assistant", text: "ok" }, { role: "user", text: "hi" }] : [{ role: "user", text: "hi" }], feature === "1h" ? [{ name: "read", description: "read", parameters: { type: "object" } }] : [], AbortSignal.timeout(5000), undefined, session, "affinity");
      await p.flushUsage();
    };
    await chat(m.id, "first");
    await chat(m.id, "second");
    await chat(m.id + "-other", "third");
    assert.deepEqual(receipts.map(r => r.status), [400, 200, 200, 400, 200]);
    const otherOrigin = await fixture(t, (body, res) => {
      assert.ok(feature === "multipart" ? Array.isArray(body.messages[0].content) : feature === "1h" ? body.system[0].cache_control.ttl : body.prompt_cache_retention);
      json(res, {}, 403);
    });
    await assert.rejects(new Providers().chat({ ...m, baseURL: otherOrigin }, "sys", [], [], AbortSignal.timeout(5000)), /HTTP 403/);
    assert.deepEqual(bodies[2], bodies[1]);
    if (feature === "multipart") {
      assert.deepEqual(bodies[1].messages, [{ role: "system", content: "sys" }, { role: "user", content: "hi" }]);
      assert.equal(bodies[1].prompt_cache_key, "affinity");
    } else if (feature === "1h") {
      assert.deepEqual(bodies[1].system[0].cache_control, { type: "ephemeral" });
      assert.equal(JSON.stringify(bodies[0]).match(/"ttl":"1h"/g)?.length, 4);
      assert.equal(JSON.stringify(bodies[1]).includes('"ttl"'), false);
      assert.deepEqual(bodies[1].messages[0].content[0].cache_control, { type: "ephemeral" });
    } else {
      assert.deepEqual(bodies[1], Object.fromEntries(Object.entries(bodies[0]).filter(([k]) => k !== "prompt_cache_retention")));
    }
  });
}

test("Claude gateway downgrades tool features independently and meters the actual sent markers", async t => {
  const bodies: any[] = [], receipts: RequestUsage[] = [];
  const url = await fixture(t, (body, res) => {
    bodies.push(body);
    if (body.tools[0].cache_control) return json(res, { error: { message: "unknown tools[0].cache_control" } }, 400);
    if (Array.isArray(body.messages.at(-1).content)) return json(res, { error: { message: "role=tool content must be a string" } }, 400);
    json(res, done(raw));
  });
  const m = { ...resolveModel(cfg(url)), id: "claude-sonnet-5-5" };
  const p = new Providers();
  p.onRequestUsage = async row => { receipts.push(row); };
  for (const tail of ["private A", "private B"]) {
    await p.chat(m, "shared" + SYSTEM_TAIL + tail, [{ role: "user", text: "hello" },
      { role: "assistant", calls: [{ name: "read", id: "id", arguments: {} }] }, { role: "tool", callId: "id", text: "private result" }],
      [{ name: "read", description: "read", parameters: {} }], AbortSignal.timeout(5000), undefined, tail, "private route");
  }
  await p.flushUsage();
  assert.deepEqual(receipts.map(r => r.status), [400, 400, 200, 200]);
  assert.deepEqual(receipts.map(r => r.cacheTrace?.tools), [true, false, false, false]);
  assert.deepEqual(receipts.map(r => r.cacheTrace?.boundaries), [[1, 3], [1, 3], [1], [1]]);
  assert.deepEqual(receipts[2].cacheTrace, receipts[3].cacheTrace);
  assert.doesNotMatch(JSON.stringify(receipts.map(r => r.cacheTrace)), /private|shared|hello/);
  assert.equal(bodies[3].messages[0].content[0].cache_control.type, "ephemeral");
  assert.equal(bodies[3].messages.at(-1).content, "private result");
  assert.equal(bodies[3].messages[0].content[1].text, SYSTEM_TAIL + "private B");
});

test("Claude multipart rejection restores the whole system and unmarked text without losing pictures", async t => {
  const bodies: any[] = [];
  const url = await fixture(t, (body, res) => {
    bodies.push(body);
    if (Array.isArray(body.messages[0].content)) return json(res, { error: { message: "system content must be a string" } }, 400);
    json(res, done(raw));
  });
  const m = { ...resolveModel(cfg(url)), id: "claude", supportsImages: true };
  const system = "public" + SYSTEM_TAIL + "private";
  for (const session of ["a", "b"]) await new Providers().chat(m, system,
    [{ role: "user", text: "old" }, { role: "user", text: "picture", images: [{ mime: "image/png", data: "AA==" }] }, { role: "user", text: "new" }],
    [{ name: "read", description: "read", parameters: {} }], AbortSignal.timeout(5000), undefined, session, "route");
  assert.equal(bodies.length, 3);
  assert.deepEqual(bodies[1], bodies[2]);
  assert.equal(bodies[1].messages[0].content, system);
  assert.equal(bodies[1].messages[1].content, "old");
  assert.equal(bodies[1].messages[2].content[1].image_url.url, "data:image/png;base64,AA==");
  assert.doesNotMatch(JSON.stringify(bodies[1]), /cache_control/);
});

test("a failing multipart fallback does not poison the cache or loop on invalid_request_error", async (t) => {
  const seen: boolean[] = [];
  const url = await fixture(t, (body, res) => {
    seen.push(Array.isArray(body.messages[0].content));
    json(res, { error: { type: "invalid_request_error", message: "invalid model" } }, 400);
  });
  const m = { ...resolveModel(cfg(url)), id: "claude" };
  for (let i = 0; i < 2; i++) await assert.rejects(new Providers().chat(m, "sys", [], [], AbortSignal.timeout(5000)), /invalid model/);
  assert.deepEqual(seen, [true, false, true, false]);
});

test("heavy tool rounds keep reasoning, thinking and the real Responses checkpoint scope stable", async (t) => {
  const bodies: any[] = [], keys: string[][] = [];
  const url = await fixture(t, (body, res) => {
    bodies.push(body);
    const i = bodies.length;
    const output = i <= 6 ? [{ type: "function_call", call_id: `c${i}`, name: "context_budget", arguments: "{}" }] : [{ content: [{ type: "output_text", text: "ok" }] }];
    res.writeHead(200, { "Content-Type": "text/event-stream" }).end(frame({ type: "response.completed", response: { status: "completed", id: `r${i}`, output, usage: { input_tokens: 12000, output_tokens: i === 5 ? 400 : 1500 } } }));
  });
  const store = await Store.open(":memory:");
  const config = cfg(url, "openai-responses");
  Object.assign(config.provider.gateway.models.alias, { reasoning: true, options: { reasoningEffort: "high", thinking: { type: "enabled" } } });
  await store.put("config", config);
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  t.after(async () => { await engine.close(); await store.close(); });
  const session = await store.newSession({ ownerId: "alice" });
  const chat = engine.providers.chat.bind(engine.providers);
  engine.providers.chat = async (...args) => {
    const reply = await chat(...args);
    keys.push([...engine.providers.checkpoints.keys()]);
    return reply;
  };
  await engine.run(session.id, { role: "user", text: "check budget" });
  assert.equal(bodies.length, 7);
  assert.equal(keys[0].length, 1);
  for (const [i, b] of bodies.entries()) {
    assert.deepEqual([b.reasoning.effort, b.thinking, keys[i]], ["high", { type: "enabled" }, keys[0]]);
  }
});

test("Responses re-send without continuation settles two distinct attempts, even when the first has usage", async (t) => {
  const rows: RequestUsage[] = [], p = new Providers();
  p.onRequestUsage = async (row) => { rows.push(row); };
  let called = 0;
  const url = await fixture(t, (body, res) => {
    called++;
    if (called === 2) {
      assert.equal(body.previous_response_id, "r1");
      json(res, { usage: { input_tokens: 11, output_tokens: 0 }, error: { message: "previous response missing" } }, 404);
    } else {
      assert.equal(body.previous_response_id, undefined);
      res.writeHead(200, { "Content-Type": "text/event-stream" }).end(frame({ type: "response.completed", response: {
        status: "completed", id: "r" + called, model: "owner/model-v1", usage: { input_tokens: 7, output_tokens: 3 }, output: [{ content: [{ type: "output_text", text: "ok" }] }],
      } }));
    }
  });
  const model = resolveModel(cfg(url, "openai-responses"));
  const input = { role: "user", text: "one" };
  const chat = (messages: any[]) => p.chat(model, "sys", messages, [], AbortSignal.timeout(5000), undefined, scope.session, undefined, false, scope);
  const reply = await chat([input]);
  await chat([input, reply, { role: "user", text: "two" }]);
  assert.equal(rows.length, called);
  assert.equal(new Set(rows.map((row) => row.requestId)).size, 3);
  assert.deepEqual(rows.map((row) => [row.outcome, row.status, row.usageComplete, row.input]), [["completed", 200, true, 7], ["failed", 404, true, 11], ["completed", 200, true, 7]]);
});

test("interrupted streams retain partial counts without inventing fees; already aborted calls are not metered", async (t) => {
  const rows: RequestUsage[] = [], p = new Providers(), stop = new AbortController();
  p.onRequestUsage = async (row) => { rows.push(row); };
  let requests = 0;
  const url = await fixture(t, (_body, res) => {
    requests++;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(frame({ model: "owner/model-v1", usage: { prompt_tokens: 200 }, choices: [{ delta: { content: "partial" } }] }));
  });
  const m = resolveModel(cfg(url));
  await assert.rejects(p.chat(m, "sys", [], [], stop.signal, (event) => { if (event === "text_delta") stop.abort(Error("user stop")); }, "", undefined, false, scope), /user stop/);
  await assert.rejects(p.chat(m, "sys", [], [], stop.signal, undefined, "", undefined, false, scope), /user stop/);
  assert.equal(requests, 1);
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].outcome, rows[0].usageComplete, rows[0].input, rows[0].output, rows[0].reportedNanos], ["interrupted", false, 200, undefined, undefined]);
});

test("real Engine requests, including failed retry and Stages, are totalled once under the session owner", async (t) => {
  let requests = 0;
  const url = await fixture(t, (_body, res) => {
    requests++;
    if (requests === 1) return json(res, { error: { message: "please retry" } }, 429);
    json(res, done(raw));
  });
  const store = await Store.open(":memory:");
  await store.put("config", cfg(url));
  await store.put("models.dev", { at: Date.now(), data: pricing });
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  t.after(async () => { await engine.close(); await store.close(); });
  const first = await store.newSession({ ownerId: "alice" });
  const stage = await store.stage(first.id);
  await engine.run(first.id, { role: "user", text: "answer" });
  await engine.run(stage.id, { role: "user", text: "answer in stage" });
  assert.equal(requests, 3);
  const rows = (await store.all("SELECT data FROM token_usage ORDER BY id")).map((row) => JSON.parse(row.data));
  assert.deepEqual(rows.map((row) => [row.session, row.outcome, row.modelId]), [[first.id, "failed", "reseller-alias"], [first.id, "completed", "owner/model-v1"], [stage.id, "completed", "owner/model-v1"]]);
  assert.equal(new Set(rows.map((row) => row.requestId)).size, 3);
  await store.recordTokenUsage({ ...rows[2], requestId: "separate-reported-request", at: rows[2].at + 10000, estimatedNanos: undefined, reportedNanos: 0 });
  await store.recordTokenUsage({ ...rows[2], userId: "bob", requestId: "other-account", estimatedNanos: undefined, reportedNanos: 950000 });
  const summary = await store.tokenUsageSummary({ userId: "alice" });
  assert.equal(summary.n, 4);
  assert.equal(summary.total, 630);
  assert.deepEqual(summary.cost, { reportedUsd: 0, estimatedUsd: dollars(680000), unknown: 1, missingPrice: 0, missingUsage: 1 });
  assert.deepEqual((await store.tokenUsageTasks({ userId: "alice" })).tasks[0].cost, summary.cost);
  assert.deepEqual((await store.tokenUsageSummary({ userId: "alice", from: rows[2].at + 9999 })).cost, { reportedUsd: 0, estimatedUsd: null, unknown: 0, missingPrice: 0, missingUsage: 0 });
});

test("trustReportedCost accepts relay usage.cost and LiteLLM x-litellm-response-cost header, and explicit model.cost overrides catalog prices", async (t) => {
  assert.equal(reportedCost("https://litellm.internal", { cost: 0.005 }), undefined);
  assert.equal(reportedCost("https://litellm.internal", { cost: 0.005 }, { trusted: true }), 5_000_000);
  assert.equal(reportedCost("https://litellm.internal", {}, { trusted: true, headerCost: "0.0025" }), 2_500_000);
  assert.equal(reportedCost("https://litellm.internal", { is_byok: true, cost: 0.005 }, { trusted: true }), undefined);
  assert.equal(reportedCost("https://litellm.internal", { currency: "EUR", cost: 0.005 }, { trusted: true }), undefined);

  let mode: "header" | "estimate" = "header";
  const url = await fixture(t, (_body, res) => {
    if (mode === "header") {
      res.writeHead(200, { "Content-Type": "application/json", "x-litellm-response-cost": "0.0042" })
        .end(JSON.stringify(done({ prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 }, "private-model")));
    } else {
      res.writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify(done({ prompt_tokens: 1_000_000, completion_tokens: 100_000, total_tokens: 1_100_000 }, "private-model")));
    }
  });

  const store = await Store.open(":memory:");
  await store.put("models.dev", { at: Date.now(), data: {} });
  await store.put("config", {
    model: "relay/private-model",
    scenes: { lightweight: ["relay/private-model"] },
    provider: {
      relay: {
        api: "openai-completions",
        baseURL: url,
        trustReportedCost: true,
        models: {
          "private-model": {
            cost: { input: 1.5, output: 6 },
            limit: { context: 128000, output: 8192 },
          },
        },
      },
    },
  });
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  t.after(async () => { await engine.close(); await store.close(); });

  const s1 = await store.newSession({ ownerId: "alice" });
  await engine.run(s1.id, { role: "user", text: "first with litellm header" });

  mode = "estimate";
  const s2 = await store.newSession({ ownerId: "alice" });
  await engine.run(s2.id, { role: "user", text: "second with configured cost override" });

  const summary = await store.tokenUsageSummary({ userId: "alice" });
  assert.equal(summary.cost.reportedUsd, 0.0042);
  // 1M * 1.5 + 0.1M * 6 = $2.10 from explicit configured cost despite empty models.dev catalog.
  assert.equal(summary.cost.estimatedUsd, 2.1);
  assert.equal(summary.cost.unknown, 0);
  assert.equal(summary.cost.missingPrice, 0);
  assert.equal(summary.cost.missingUsage, 0);
});

test("failed request usage persists upstreamCallId, sanitized upstreamHost, and redacted errorSummary while keeping completed rows lean", async (t) => {
  // Unit checks for header extraction and secret redaction
  const h = new Headers({
    "x-litellm-call-id": "call-litellm-123",
    "x-request-id": "req-fallback-456",
    "x-litellm-model-api-base": "https://user:pass@iegg-gpt-148.openai.azure.com/openai/deployments/gpt-6.2-sol?api-key=TOPSECRET",
  });
  assert.equal(extractUpstreamCallId(h), "call-litellm-123");
  assert.equal(extractUpstreamHost(h), "iegg-gpt-148.openai.azure.com");
  assert.equal(extractUpstreamHost(new Headers({ "x-litellm-api-base": "iegg-gpt-168.openai.azure.com" })), "iegg-gpt-168.openai.azure.com");
  assert.equal(extractUpstreamHost(new Headers({ "x-litellm-model-api-base": "not a valid host/url" })), undefined);
  const redacted = sanitizeUsageErrorSummary(
    "Azure BadRequestError key=my-live-secret Bearer eyJhbGciOiJIUzI1NiJ9.abc sk-proj-1234567890abcdef https://x.test/v1?api-key=qs_secret_99",
    "my-live-secret",
  )!;
  assert.ok(!redacted.includes("my-live-secret"));
  assert.ok(!redacted.includes("eyJhbGciOiJIUzI1NiJ9"));
  assert.ok(!redacted.includes("sk-proj-1234567890abcdef"));
  assert.ok(!redacted.includes("qs_secret_99"));

  // End-to-end HTTP fixture covering: (1) HTTP 400 error body, (2) HTTP 200 SSE in-stream error, (3) HTTP 200 success
  let step = 0;
  const url = await fixture(t, (_body, res) => {
    step++;
    if (step === 1) {
      res.writeHead(400, {
        "Content-Type": "application/json",
        "x-litellm-call-id": "litellm-call-400",
        "x-litellm-model-api-base": "https://iegg-gpt-148.openai.azure.com/openai/deployments/gpt-6.2-sol?api-key=secret_qs",
      }).end(JSON.stringify({
        error: {
          message: "litellm.BadRequestError: Unsupported parameter 'parallel_tool_calls' for key=my-provider-secret",
          type: "invalid_request_error",
          param: "parallel_tool_calls",
          code: "400",
        },
      }));
      return;
    }
    if (step === 2) {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "x-request-id": "gw-stream-err-99",
        "x-litellm-model-api-base": "https://iegg-gpt-168.openai.azure.com/v1",
      });
      res.end(frame({ error: { message: "stream rejected Bearer tok_secret_abcdef" } }));
      return;
    }
    res.writeHead(200, {
      "Content-Type": "application/json",
      "x-litellm-call-id": "litellm-call-200",
      "x-litellm-model-api-base": "https://iegg-gpt-148.openai.azure.com/v1",
    }).end(JSON.stringify(done({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }, "gpt-6.2-sol")));
  });

  const rows: RequestUsage[] = [];
  const p = new Providers();
  p.onRequestUsage = async (row) => { rows.push(row); };
  const testCfg: any = cfg(url);
  testCfg.provider.gateway.apiKey = "my-provider-secret";
  const model = resolveModel(testCfg);

  // 1. HTTP 400
  let caught400: any;
  await assert.rejects(
    p.chat(model, "sys", [{ role: "user", text: "plan" }], [], AbortSignal.timeout(5000), undefined, "s1", undefined, false, scope, "planner"),
    (err: any) => { caught400 = err; return err.status === 400; },
  );
  assert.equal(caught400.upstreamCallId, "litellm-call-400");
  assert.equal(caught400.upstreamHost, "iegg-gpt-148.openai.azure.com");

  // 2. HTTP 200 SSE in-stream error
  await assert.rejects(
    p.chat(model, "sys", [{ role: "user", text: "plan" }], [], AbortSignal.timeout(5000), undefined, "s2", undefined, false, scope, "planner"),
    /stream rejected/,
  );

  // 3. HTTP 200 completed
  await p.chat(model, "sys", [{ role: "user", text: "plan" }], [], AbortSignal.timeout(5000), undefined, "s3", undefined, false, scope, "planner");
  await p.flushUsage();

  assert.equal(rows.length, 3);
  assert.equal(rows[0].outcome, "failed");
  assert.equal(rows[0].status, 400);
  assert.equal(rows[0].upstreamCallId, "litellm-call-400");
  assert.equal(rows[0].upstreamHost, "iegg-gpt-148.openai.azure.com");
  assert.match(rows[0].errorSummary || "", /invalid_request_error \(code=400, param=parallel_tool_calls\)/);
  assert.ok(!rows[0].errorSummary?.includes("my-provider-secret"));

  assert.equal(rows[1].outcome, "failed");
  assert.equal(rows[1].status, 200);
  assert.equal(rows[1].upstreamCallId, "gw-stream-err-99");
  assert.equal(rows[1].upstreamHost, "iegg-gpt-168.openai.azure.com");
  assert.match(rows[1].errorSummary || "", /stream rejected/);
  assert.ok(!rows[1].errorSummary?.includes("tok_secret_abcdef"));

  assert.equal(rows[2].outcome, "completed");
  assert.equal(rows[2].upstreamCallId, undefined);
  assert.equal(rows[2].upstreamHost, undefined);
  assert.equal(rows[2].errorSummary, undefined);
});
