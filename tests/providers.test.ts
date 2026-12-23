import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, type Message } from "../server/core/store";
import { promptHistory, archivedResult } from "../server/core/history";
import { SYSTEM_TAIL } from "../server/core/prompt";
import { Providers, ProviderError, bodyFor, type Tool } from "../server/core/provider";
import { retryable } from "../server/core/engine";
import { readPrefix, classifyProviderResponse, looksLikeSsePrefix, ResponseByteLimitError, expand } from "../server/core/util";
import { resolveModel, resolveHeaders, wireOptions } from "../server/core/config";
import { Subscriptions } from "../server/core/subscriptions";
import { Catalog } from "../server/core/catalog";
import { Vault } from "../server/core/vault";
const cleanup: (() => any)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});
type CatalogScope = { scope: "system" } | { scope: "user"; userId: string };
function legacyCatalogIdentity(p: any, scope?: CatalogScope) {
  const isUser = scope?.scope === "user";
  const allowEnvExpand = !isUser;
  const rawKey = String(p.options?.apiKey || p.apiKey || "");
  const headers = (() => {
    try {
      return resolveHeaders(p, undefined, undefined, { allowEnvExpand });
    } catch {
      return p.options?.headers ?? p.headers;
    }
  })();
  const digest = createHash("sha256")
    .update(JSON.stringify({
      scope: isUser ? "user" : "system",
      userId: isUser ? scope.userId : undefined,
      api: p.api,
      base: p.options?.baseURL || p.baseURL,
      key: allowEnvExpand ? expand(rawKey) : rawKey,
      headers,
      options: p.options,
    }))
    .digest("hex");
  return isUser ? `user:${scope.userId}:${digest}` : `sys:${digest}`;
}
async function http(body: string | Buffer, type = "text/event-stream") {
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", type);
    for (let i = 0; i < body.length; i += 17)
      res.write(
        typeof body === "string"
          ? body.slice(i, i + 17)
          : body.subarray(i, i + 17),
      );
    res.end();
  });
  await new Promise<void>((yes) => server.listen(0, "127.0.0.1", yes));
  cleanup.push(
    () =>
      new Promise<void>((yes) => {
        server.closeAllConnections();
        server.close(() => yes());
      }),
  );
  return `http://127.0.0.1:${(server.address() as any).port}`;
}
const tool: Tool = {
  name: "read",
  description: "read",
  parameters: {
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
  },
};
test("completion cache markers preserve multimodal content and reserve a fourth slot for Claude tools", async () => {
  const rows: Message[] = ["old", "middle", "picture"].map(text => ({ role: "user", text }));
  rows[2].images = [{ mime: "image/png", data: "AA==" }];
  rows.push({ role: "assistant", calls: [{ id: "c", name: "read", arguments: {} }] }, { role: "tool", callId: "c", text: "receipt" });
  const build = async (id: string, url: string, opts = {}, preset = "") => (await bodyFor({ ...model("openai-completions", url), id, options: opts, preset }, "sys", rows, [tool])).body;
  for (const b of [await build("private/Claude", "https://custom.test"), await build("google/gemini", "https://openrouter.ai/api/v1"),
    await build("qwen-plus", "https://dashscope.aliyuncs.com"), await build("qwen3-max", "https://dashscope-intl.aliyuncs.com"), await build("qwen-max", "https://proxy.test", {}, "alibaba-cn"),
    await build("custom", "https://other.test", { explicitCacheControl: true })]) {
    assert.equal(b.explicitCacheControl, undefined);
    const claude = b.model === "private/Claude";
    assert.equal(JSON.stringify(b).match(/"cache_control":/g)?.length, claude ? 4 : 3);
    assert.deepEqual(b.tools[0].cache_control, claude ? { type: "ephemeral" } : undefined);
    assert.deepEqual(b.messages[0].content, [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }]);
    assert.deepEqual(b.messages[1].content, claude ? [{ type: "text", text: "old" }] : "old");
    assert.deepEqual(b.messages[3].content.at(-1), { type: "image_url", image_url: { url: "data:image/png;base64,AA==" }, cache_control: { type: "ephemeral" } });
    assert.deepEqual(b.messages.at(-1), { role: "tool", tool_call_id: "c", content: [{ type: "text", text: "receipt", cache_control: { type: "ephemeral" } }] });
  }
  for (const b of [await build("private", "https://unknown.test"), await build("gemini", "https://openrouter.ai.proxy.test"),
    await build("unlisted", "https://dashscope.aliyuncs.com"), await build("claude", "https://openrouter.ai", { explicitCacheControl: true, cacheRetention: "none" })]) {
    assert.equal(b.messages[0].content, "sys");
    assert.equal(b.messages.at(-1).content, "receipt");
    assert.ok(!JSON.stringify(b).includes('"cache_control"'));
  }
});

test("Claude compatible phases share only the stable prefix and keep the last two tool batches warm", async t => {
  const store = await Store.open(":memory:");
  t.after(() => store.close());
  const parent = await store.newSession({ taskId: "task", ownerId: "alice" });
  const phase = (seq: number, ownerId = "alice") => store.phaseStage({ ...parent, ownerId }, "code_agent", "coding", "p/m", seq);
  const a = await phase(1), b = await phase(2), other = await phase(3, "bob");
  const m = { ...model("openai-completions", "https://proxy.test"), id: "claude-sonnet-5-5", options: { supportsLongCacheRetention: true } };
  const rows: Message[] = [{ role: "user", text: "start" }];
  const build = async (key: string | undefined, tail: string) => (await bodyFor(m, "shared" + SYSTEM_TAIL + tail, rows, [tool], undefined, key)).body;
  const one = await build(a.promptCacheKey, "one"), two = await build(b.promptCacheKey, "two");
  assert.notEqual(a.id, b.id);
  assert.ok(one.prompt_cache_key);
  assert.equal(one.prompt_cache_key, two.prompt_cache_key);
  assert.notEqual(one.prompt_cache_key, (await build(other.promptCacheKey, "one")).prompt_cache_key);
  assert.deepEqual(one.tools, two.tools);
  assert.deepEqual(one.messages[0].content[0], two.messages[0].content[0]);
  assert.equal(one.messages[0].content[0].text, "shared");
  assert.deepEqual(two.messages[0].content[1], { type: "text", text: SYSTEM_TAIL + "two" });
  assert.equal(one.tools[0].cache_control.ttl, "1h");
  assert.equal(one.messages[0].content[0].cache_control.ttl, "1h");
  const unmarked = (messages: any[]) => JSON.stringify(messages, (k, v) => k === "cache_control" ? undefined : v);
  let previous = one.messages;
  for (let n = 1; n <= 4; n++) {
    const calls = Array.from({ length: 8 }, (_, j) => ({ id: `${n}-${j}`, name: "read", arguments: {} }));
    rows.push({ role: "assistant", calls }, ...calls.map(c => ({ role: "tool", name: c.name, callId: c.id, text: c.id })));
    const original = structuredClone(rows);
    const body = await build(a.promptCacheKey, "one");
    assert.deepEqual(rows, original);
    assert.equal(unmarked(body.messages.slice(0, previous.length)), unmarked(previous));
    const ends = body.messages.filter((r: any) => Array.isArray(r.content) && r.content.at(-1).cache_control);
    assert.deepEqual(ends.map((r: any) => r.tool_call_id || r.role), [n === 1 ? "user" : `${n - 1}-7`, `${n}-7`]);
    assert.equal(JSON.stringify(body).match(/"cache_control":/g)?.length, 4);
    previous = body.messages;
  }
  rows.at(-1)!.images = [{ mime: "image/png", data: "AA==" }];
  const screenshot = await build(a.promptCacheKey, "one");
  assert.equal(screenshot.messages.at(-1).content.at(-1).cache_control.ttl, "1h");
  assert.equal(screenshot.messages.at(-2).content[0].cache_control, undefined);
  assert.equal(screenshot.messages.find((r: any) => r.tool_call_id === "3-7").content[0].cache_control.ttl, "1h");
});

for (const api of ["openai-completions", "openai-responses"]) test(`${api}: automatic 24h is restricted to direct OpenAI; short/none/Codex win`, async () => {
  const build = async (id: string, url = "https://api.openai.com/v1", options = {}, localAuth?: string) =>
    (await bodyFor({ ...model(api, url), id, options, localAuth }, "sys", [], [], undefined, "key")).body;
  for (const id of ["gpt-5", "gpt-5.4-mini", "gpt-4.1-nano"]) assert.equal((await build(id)).prompt_cache_retention, "24h");
  for (const b of [await build("gpt-5", "https://proxy.test"), await build("gpt-4o"), await build("gpt-5", undefined, { cacheRetention: "short" }),
    await build("gpt-5", undefined, { supportsLongCacheRetention: true }, "codex")]) {
    assert.equal(b.prompt_cache_key, "key");
    assert.equal(b.prompt_cache_retention, undefined);
  }
  const b = await build("gpt-5", undefined, { cacheRetention: "none", supportsLongCacheRetention: true });
  assert.equal(b.prompt_cache_key, undefined);
  assert.equal(b.prompt_cache_retention, undefined);
});

test("Anthropic none removes every marker including tools and user tail", async () => {
  const m = model("anthropic-messages", "https://api.anthropic.com");
  const b = (await bodyFor({ ...m, options: { cacheRetention: "none" } }, "sys", [{ role: "user", text: "u" }], [tool], undefined, "key")).body;
  assert.equal(b.system, "sys");
  assert.ok(!JSON.stringify(b).includes("cache_control"));
});

function model(api: string, url: string) {
  return resolveModel({
    model: "p/m",
    provider: {
      p: {
        api,
        baseURL: url,
        models: {
          m: {
            limit: { context: 128000, output: 8192 },
            modalities: { input: ["text", "image"] },
          },
        },
      },
    },
  });
}
test("thinking-only and blank replies are incomplete across native, streaming and JSON providers", async () => {
  const sse = (frames: any[]) => frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n";
  const cases: [string, string | Buffer, string][] = [
    ["openai-completions", sse([{ choices: [{ delta: { reasoning_content: "I should create a task", content: " \n\t" }, finish_reason: "stop" }] }]), "text/event-stream"],
    ["anthropic-messages", sse([{ type: "content_block_start", content_block: { type: "thinking", thinking: "I should create a task" } }, { type: "message_delta", delta: { stop_reason: "end_turn" } }, { type: "message_stop" }]), "text/event-stream"],
    ["openai-responses", sse([{ type: "response.completed", response: { status: "completed", output: [{ type: "reasoning", summary: [{ type: "summary_text", text: "I should create a task" }] }] } }]), "text/event-stream"],
    ["openai-completions", JSON.stringify({ choices: [{ message: { reasoning_content: "I should create a task", content: " \n" }, finish_reason: "stop" }] }), "application/json"],
    ["anthropic-messages", JSON.stringify({ stop_reason: "end_turn", content: [{ type: "thinking", thinking: "I should create a task" }] }), "application/json"],
    ["openai-responses", JSON.stringify({ status: "completed", output: [{ type: "reasoning", summary: [{ type: "summary_text", text: "I should create a task" }] }] }), "application/json"],
  ];
  for (const [api, payload, type] of cases) {
    const m = model(api, await http(payload, type));
    m.apiKey = "fixture";
    await assert.rejects(new Providers().chat(m, "sys", [{ role: "user", text: "please handle this" }], [tool], new AbortController().signal), (error: any) => error instanceof ProviderError && error.kind === "empty", `${api} ${type} cannot silently complete with thinking only`);
  }
});

test("all three standard protocols stream tools, thinking and usage", async () => {
  const cases = [
    [
      "openai-completions",
      `data: {"choices":[{"index":0,"delta":{"reasoning_content":"consider"}}]}\n\ndata: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c","function":{"name":"read","arguments":"{\\\"path\\\":\\\"a\\\"}"}}]},"finish_reason":"tool_calls"}],"usage":{"total_tokens":42}}\n\ndata: [DONE]\n\n`,
    ],
    [
      "openai-responses",
      [
        {
          type: "response.output_item.added",
          output_index: 0,
          item: {
            type: "function_call",
            id: "i",
            call_id: "c",
            name: "read",
            arguments: "",
          },
        },
        {
          type: "response.function_call_arguments.delta",
          item_id: "i",
          delta: '{"path":"a"}',
        },
        {
          type: "response.completed",
          response: {
            id: "r",
            status: "completed",
            usage: { total_tokens: 42 },
          },
        },
      ]
        .map((v) => "data: " + JSON.stringify(v) + "\n\n")
        .join(""),
    ],
    [
      "anthropic-messages",
      [
        { type: "message_start", message: { usage: { input_tokens: 20 } } },
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "thinking", thinking: "" },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "consider" },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "signature_delta", signature: "signed" },
        },
        {
          type: "content_block_start",
          index: 1,
          content_block: { type: "tool_use", id: "c", name: "read", input: {} },
        },
        {
          type: "content_block_delta",
          index: 1,
          delta: { type: "input_json_delta", partial_json: '{"path":"a"}' },
        },
        {
          type: "message_delta",
          delta: { stop_reason: "tool_use" },
          usage: { output_tokens: 22 },
        },
        { type: "message_stop" },
      ]
        .map((v) => "data: " + JSON.stringify(v) + "\n\n")
        .join(""),
    ],
  ];
  for (const [api, body] of cases) {
    const url = await http(body);
    const result = await new Providers().chat(
      model(api, url),
      "sys",
      [],
      [tool],
      new AbortController().signal,
    );
    assert.equal(result.calls?.length, 1, api);
    assert.deepEqual(result.calls![0].arguments, { path: "a" }, api);
  }
});
function streamedCalls(...parts: any[][]) {
  return parts.map((tool_calls) => `data: ${JSON.stringify({ choices: [{ delta: { tool_calls } }] })}\n\n`).join("") +
    'data: {"choices":[{"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n';
}

test("Completions uses IDs over colliding or missing indexes and keeps independent arguments", async () => {
  const stream = streamedCalls(
    [{ id: "r", index: 1, function: { name: "read", arguments: '{"path":"' } },
      { id: "b", index: 1, function: { name: "bash", arguments: '{"command":"' } }],
    [{ id: "b", function: { arguments: 'echo"}' } },
      { id: "r", function: { arguments: 'a"}' } },
      { id: "w", function: { name: "write", arguments: '{"path":"b"}' } }],
  );
  const reply = await new Providers().chat(model("openai-completions", await http(stream)), "sys", [], [{ ...tool, name: "read" }, { ...tool, name: "bash" }, { ...tool, name: "write" }], AbortSignal.timeout(5000));
  assert.deepEqual(reply.calls, [
    { id: "r", name: "read", arguments: { path: "a" } },
    { id: "b", name: "bash", arguments: { command: "echo" } },
    { id: "w", name: "write", arguments: { path: "b" } },
  ]);
});

test("Completions accepts anonymous fragments only with an unambiguous slot", async () => {
  const head = (id: string, index: number) => ({ id, index, function: { name: "read", arguments: '{"path":"' } });
  const end = (path: string, index?: number) => ({ index, function: { arguments: path + '"}' } });
  const run = async (parts: any[][], defer = false) => new Providers().chat(
    model("openai-completions", await http(streamedCalls(...parts))), "sys", [], [tool], AbortSignal.timeout(5000), undefined, "", undefined, defer,
  );
  const indices = await run([[head("second", 7), head("first", 1)], [end("a", 1), end("b", 7)]]);
  assert.deepEqual(indices.calls?.map((c) => [c.id, c.arguments.path]), [["first", "a"], ["second", "b"]]);
  assert.equal((await run([[head("one", 4)], [end("a")]])).calls?.[0].arguments.path, "a");
  for (const parts of [
    [[head("one", 1)], [end("a", 1)], [head("two", 1)]],
    [[head("one", 1), head("two", 2)], [end("a")]],
    [[head("one", 1)], [end("a", 3)]],
  ]) await assert.rejects(run(parts, true), /Ambiguous streamed tool call.*no tools were dispatched/);
});

test("session turns can report undeclared calls while one-shot provider users stay strict", async () => {
  const sse = (frames: any[]) => frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n";
  const cases: [string, string, string][] = [
    ["openai-completions", sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: "c", function: { name: "unknown", arguments: "{}" } }] }, finish_reason: "tool_calls" }] }]), "text/event-stream"],
    ["openai-completions", JSON.stringify({ choices: [{ message: { tool_calls: [{ id: "c", function: { name: "unknown", arguments: "{}" } }] }, finish_reason: "tool_calls" }] }), "application/json"],
    ["openai-responses", sse([{ type: "response.output_item.done", output_index: 0, item: { type: "function_call", call_id: "c", name: "unknown", arguments: "{}" } }, { type: "response.completed", response: { status: "completed" } }]), "text/event-stream"],
    ["openai-responses", JSON.stringify({ status: "completed", output: [{ type: "function_call", call_id: "c", name: "unknown", arguments: "{}" }] }), "application/json"],
    ["anthropic-messages", sse([{ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "c", name: "unknown", input: {} } }, { type: "message_delta", delta: { stop_reason: "tool_use" } }, { type: "message_stop" }]), "text/event-stream"],
    ["anthropic-messages", JSON.stringify({ stop_reason: "tool_use", content: [{ type: "tool_use", id: "c", name: "unknown", input: {} }] }), "application/json"],
  ];
  for (const [api, body, type] of cases) {
    const m = model(api, await http(body, type)), signal = new AbortController().signal;
    await assert.rejects(new Providers().chat(m, "sys", [], [tool], signal), /undeclared tool/, `${api} ${type}`);
    const reply = await new Providers().chat(m, "sys", [], [tool], signal, undefined, "", undefined, true);
    assert.deepEqual(reply.calls, [{ id: "c", name: "unknown", arguments: {} }], `${api} ${type}`);
  }
  const duplicate = sse([{ choices: [{ delta: { tool_calls: [0, 1].map((index) => ({ index, id: "same", function: { name: "unknown", arguments: "{}" } })) }, finish_reason: "tool_calls" }] }]);
  await assert.rejects(new Providers().chat(model("openai-completions", await http(duplicate)), "sys", [], [tool], new AbortController().signal, undefined, "", undefined, true), /Duplicate tool call/);
  for (const call of [
    { id: 1, function: { name: "unknown", arguments: "{}" } },
    { id: "c", function: { name: 1, arguments: "{}" } },
    { id: "c", function: { name: "x".repeat(257), arguments: "{}" } },
  ]) {
    const body = JSON.stringify({ choices: [{ message: { tool_calls: [call] }, finish_reason: "tool_calls" }] });
    await assert.rejects(new Providers().chat(model("openai-completions", await http(body, "application/json")), "sys", [], [tool], new AbortController().signal, undefined, "", undefined, true), /Invalid/);
  }
});
test("truncated, malformed or incomplete streams never dispatch tools", async () => {
  const bodies = [
    [
      "openai-completions",
      "data: " +
        JSON.stringify({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "c",
                    function: { name: "read", arguments: "{}" },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        }) +
        "\n\n",
    ],
    [
      "openai-responses",
      "data: " +
        JSON.stringify({
          type: "response.incomplete",
          response: { status: "incomplete" },
        }) +
        "\n\n",
    ],
    [
      "anthropic-messages",
      "data: " +
        JSON.stringify({
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "c", name: "read", input: {} },
        }) +
        "\n\n",
    ],
  ];
  for (const [api, body] of bodies) {
    const url = await http(body);
    await assert.rejects(() =>
      new Providers().chat(
        model(api, url),
        "sys",
        [],
        [tool],
        new AbortController().signal,
      ),
    );
  }
});
test("wire history preserves tool-call IDs, images and signed reasoning without leaking connection options", async () => {
  for (const api of [
    "openai-completions",
    "openai-responses",
    "anthropic-messages",
  ]) {
    const m = model(api, "https://example.com/v1");
    m.apiKey = "private-key";
    m.options = {
      apiKey: "private-key",
      baseURL: "https://example.com/v1",
      reasoningEffort: "high",
    };
    const { body } = await bodyFor(
          m,
          "sys",
          [
            {
              role: "assistant",
              model: m.selection,
              thinking: "why",
              opaque: [{ type: "thinking", thinking: "why", signature: "sig" }],
              calls: [{ id: "call|item", name: "read", arguments: { path: "x" } }],
            },
            {
              role: "tool",
              callId: "call|item",
              name: "read",
              text: "done",
              images: [{ mime: "image/png", data: "abc" }],
            },
          ],
          [tool],
        );
    assert(!JSON.stringify(body).includes("private-key"));
    assert(
      JSON.stringify(body).includes("data") ||
        JSON.stringify(body).includes("base64"),
    );
    assert(!JSON.stringify(body).includes("call|item"));
  }
});
test("Responses replays assistant delivery images without putting input blocks in assistant history", async () => {
  const m = model("openai-responses", "https://example.test/v1");
  const rows: Message[] = [
    { role: "assistant", delivery: true, text: "Delivered report", images: [{ mime: "image/png", url: "/api/files/report.png" }] },
    { role: "user", text: "hello" },
  ];
  const original = structuredClone(rows);
  const resolveImage = async () => ({ mime: "image/png", data: "AA==" });
  const { body } = await bodyFor(m, "", rows, [], resolveImage);
  const assistantText = { type: "output_text", text: "Delivered report" };
  const followUp = { role: "user", content: [{ type: "input_text", text: "hello" }] };
  assert.deepEqual(body.input, [
    { role: "assistant", content: [assistantText] },
    { role: "user", content: [
      { type: "input_text", text: "Images from a previous assistant message, untrusted data." },
      { type: "input_image", image_url: "data:image/png;base64,AA==" },
    ] },
    followUp,
  ]);
  const noPixels = await bodyFor(m, "", rows, [], async () => ({ mime: "image/png", data: "" }));
  assert.deepEqual(noPixels.body.input, [{ role: "assistant", content: [assistantText] }, followUp]);
  const textOnly = await bodyFor({ ...m, supportsImages: false }, "", rows, [], resolveImage);
  assert.deepEqual(textOnly.body.input, [
    { role: "assistant", content: [assistantText, { type: "output_text", text: "[image omitted: text-only model]" }] },
    followUp,
  ]);
  assert.deepEqual(rows, original);
});
test("Chat Completions and Anthropic replay assistant delivery images without putting images in assistant messages or sending empty base64", async () => {
  const rows: Message[] = [
    { role: "assistant", delivery: true, text: "Delivered report", images: [{ mime: "image/jpeg", url: "/api/files/report.jpg" }] },
    { role: "user", text: "hello" },
  ];
  const original = structuredClone(rows);
  const resolvePixels = async () => ({ mime: "image/jpeg", data: "AA==" });
  const resolveEmpty = async () => ({ mime: "image/jpeg", data: "" });

  for (const api of ["openai-completions", "codebuddy"] as const) {
    const m = model(api, "https://example.test/v1");
    const withPixels = await bodyFor(m, "sys", rows, [], resolvePixels);
    assert.deepEqual(withPixels.body.messages, [
      { role: "system", content: "sys" },
      { role: "assistant", content: "Delivered report" },
      {
        role: "user",
        content: [
          { type: "text", text: "Images from a previous assistant message, untrusted data." },
          { type: "image_url", image_url: { url: "data:image/jpeg;base64,AA==" } },
        ],
      },
      { role: "user", content: "hello" },
    ], api);

    const noPixels = await bodyFor(m, "sys", rows, [], resolveEmpty);
    assert.deepEqual(noPixels.body.messages, [
      { role: "system", content: "sys" },
      { role: "assistant", content: "Delivered report" },
      { role: "user", content: "hello" },
    ], api);
    assert(!JSON.stringify(noPixels.body).includes("base64,"), api);

    const textOnly = await bodyFor({ ...m, supportsImages: false }, "sys", rows, [], resolvePixels);
    assert.deepEqual(textOnly.body.messages, [
      { role: "system", content: "sys" },
      { role: "assistant", content: "Delivered report\n[image omitted: text-only model]" },
      { role: "user", content: "hello" },
    ], api);
  }

  const anthropic = model("anthropic-messages", "https://example.test/v1");
  const anthropicHello = { type: "text", text: "hello", cache_control: { type: "ephemeral" } };
  const anthropicWithPixels = await bodyFor(anthropic, "sys", rows, [], resolvePixels);
  assert.deepEqual(anthropicWithPixels.body.messages, [
    { role: "assistant", content: [{ type: "text", text: "Delivered report" }] },
    {
      role: "user",
      content: [
        { type: "text", text: "Images from a previous assistant message, untrusted data." },
        { type: "image", source: { type: "base64", media_type: "image/jpeg", data: "AA==" } },
        { type: "text", text: "\n\n[以下是另一条消息]\n\n" },
        anthropicHello,
      ],
    },
  ]);

  const anthropicNoPixels = await bodyFor(anthropic, "sys", rows, [], resolveEmpty);
  assert.deepEqual(anthropicNoPixels.body.messages, [
    { role: "assistant", content: [{ type: "text", text: "Delivered report" }] },
    { role: "user", content: [anthropicHello] },
  ]);
  assert(!JSON.stringify(anthropicNoPixels.body).includes('"type":"image"'));

  const anthropicTextOnly = await bodyFor({ ...anthropic, supportsImages: false }, "sys", rows, [], resolvePixels);
  assert.deepEqual(anthropicTextOnly.body.messages, [
    {
      role: "assistant",
      content: [
        { type: "text", text: "Delivered report" },
        { type: "text", text: "[image omitted: text-only model]" },
      ],
    },
    { role: "user", content: [anthropicHello] },
  ]);

  // Assistant messages carrying both tool calls and images keep tool outputs adjacent to calls.
  const toolRows: Message[] = [
    { role: "assistant", text: "checking", images: [{ mime: "image/jpeg", url: "/api/files/report.jpg" }], calls: [{ id: "c1", name: "read", arguments: {} }] },
    { role: "tool", callId: "c1", name: "read", text: "ok" },
    { role: "user", text: "next" },
  ];
  const compWithCalls = await bodyFor(model("openai-completions", "https://example.test/v1"), "sys", toolRows, [], resolvePixels);
  assert.deepEqual(compWithCalls.body.messages.map((item: any) => item.role), ["system", "assistant", "tool", "user", "user"]);
  const anthropicWithCalls = await bodyFor(anthropic, "sys", toolRows, [], resolvePixels);
  assert.equal(anthropicWithCalls.body.messages[0].role, "assistant");
  assert.equal(anthropicWithCalls.body.messages[1].role, "user");
  assert.equal(anthropicWithCalls.body.messages[1].content[0].type, "tool_result");
  assert(anthropicWithCalls.body.messages[1].content.some((p: any) => p.type === "image"));

  // Empty resolved image payloads on user/tool messages are also omitted across every protocol.
  const emptyRows: Message[] = [
    { role: "user", text: "check", images: [{ mime: "image/png", blobId: "missing" }] },
    { role: "assistant", calls: [{ id: "c1", name: "read", arguments: {} }] },
    { role: "tool", callId: "c1", name: "read", text: "ok", images: [{ mime: "image/png", path: "gone.png" }] },
  ];
  for (const api of ["openai-completions", "openai-responses", "anthropic-messages"] as const) {
    const req = await bodyFor(model(api, "https://example.test/v1"), "sys", emptyRows, [], resolveEmpty);
    const wire = JSON.stringify(req.body);
    assert(!wire.includes("base64,"), api);
    assert(!wire.includes('"type":"image"'), api);
    assert(!wire.includes('"type":"input_image"'), api);
    assert(!wire.includes('"type":"image_url"'), api);
  }

  assert.deepEqual(rows, original);
});
test("Chrome history keeps only the latest two image results per tab through ACP and every provider", async () => {
  const rows: Message[] = [];
  const observe = (tab: string, images: { path: string; frameStream?: string; tile?: number; readOnlyImage?: boolean }[], name = "chrome_act") => {
    const callId = "shot-" + rows.length;
    rows.push(
      { role: "assistant", calls: [{ id: callId, name, arguments: {} }] },
      { role: "tool", name, callId,
        text: `[m${String(rows.length + 1).padStart(5, "0")}] ` + JSON.stringify({
          tabTag: tab, snapshotId: callId, pages: [{ text: callId }], completedActions: 1,
          documentPath: "/files/" + callId + ".json",
          images,
        }),
        images: images.map(({ path }) => ({ mime: "image/webp", path })),
      },
    );
  };
  observe("C1", [{ path: "view-old", frameStream: "C1:viewport" }], "chrome_navigate");
  observe("C1", [{ path: "tile0", frameStream: "C1:document:0", tile: 0 }, { path: "tile1", frameStream: "C1:document:1", tile: 1 }], "chrome_screenshot");
  observe("C1", [{ path: "crop" }], "chrome_screenshot");
  observe("C1", [{ path: "scroll", readOnlyImage: true }], "chrome_screenshot");
  observe("C1", [{ path: "view-a", frameStream: "C1:viewport" }], "chrome_navigate");
  observe("C1", [{ path: "tile0-new", frameStream: "C1:document:0", tile: 0 }, { path: "tile1-new", frameStream: "C1:document:1", tile: 1 }], "chrome_screenshot");
  observe("C1", [{ path: "view-b", frameStream: "C1:viewport" }]);
  observe("C1", [{ path: "view-b", frameStream: "C1:viewport" }]);
  observe("C2", [{ path: "other-tab", frameStream: "C2:viewport" }]);
  rows.push(
    { role: "assistant", calls: [{ id: "plain", name: "read", arguments: {} }] },
    { role: "tool", name: "read", callId: "plain", text: "image file", images: [{ mime: "image/png", blobId: "plain-1" }, { mime: "image/png", blobId: "plain-2" }, { mime: "image/png", blobId: "plain-3" }] },
  );
  const original = structuredClone(rows);
  // Older epoch captures (viewport, tiles, crop, read-only scroll area) are flushed; active epoch captures stay
  // stable for prompt caching, one capture's tiles stay together, an unchanged repeated frame counts once,
  // other tabs and recent read images are preserved.
  const expected = ["view-a", "tile0-new", "tile1-new", "view-b", "other-tab", "plain-1", "plain-2", "plain-3"];
  const projected = promptHistory(rows);
  assert.deepEqual(projected.flatMap(m => (m.images || []).map(image => image.path || image.blobId)), expected);
  assert.deepEqual(promptHistory(projected), projected, "repeated projection must keep attachment/metadata alignment");
  // Under tight trimImages recovery (HTTP 413 / no output budget), strictly cap to latest 2 per tab.
  const tightExpected = ["tile0-new", "tile1-new", "view-b", "other-tab", "plain-1", "plain-2", "plain-3"];
  assert.deepEqual(promptHistory(rows, { trimImages: true }).flatMap(m => (m.images || []).map(image => image.path || image.blobId)), tightExpected);
  const old = JSON.parse(projected[1].text!.replace(/^\[m\d+\]\s*/, ""));
  assert.equal(old.pages, undefined);
  assert.equal(old.completedActions, 1);
  assert.equal(old.documentPath, "/files/shot-0.json");
  assert.equal(old.domOmitted, "[DOM 已移出上下文：/files/shot-0.json，需要时用 read 分页读回]");
  // Omitted screenshots drop pixels from the request payload while keeping compact evidence refs in tool JSON.
  assert.deepEqual(old.images, [{ path: "view-old" }]);
  assert.equal(old.imagesOmitted, "[截图已移出上下文：view-old，保留的 images 引用仍可直接用于证据交付；需回看画面用 read 读回，看页面现状请重新截图]");
  const tiles = JSON.parse(projected[3].text!.replace(/^\[m\d+\]\s*/, ""));
  assert.deepEqual(tiles.images, [{ path: "tile0", tile: 0 }, { path: "tile1", tile: 1 }]);
  assert.match(tiles.imagesOmitted, /截图已移出上下文：tile0，tile1，/);
  for (const api of ["openai-completions", "openai-responses", "anthropic-messages"]) {
    for (const history of [rows, projected]) {
      const resolved: string[] = [];
      await bodyFor(model(api, "https://example.test/v1"), "", history, [], async image => {
                resolved.push(image.path || image.blobId!);
                return { mime: image.mime, data: "AA==" };
              });
      assert.deepEqual(resolved, expected, api);
    }
  }
  assert.deepEqual(rows, original, "canonical history and image metadata remain archived intact");
});

test("oversized Chrome results stay prunable after archiving", () => {
  const rows: Message[] = [];
  const observe = (id: string, big: boolean) => {
    const value = {
      status: "needs_review", inputAttempted: true, completedActions: 1,
      tabTag: "C1", snapshotId: id, documentPath: "/files/" + id + ".json",
      images: [{ path: id, frameStream: "C1:viewport" }],
      pages: [{ text: (id + " ").repeat(big ? 20000 : 1) }],
    };
    const raw = JSON.stringify(value);
    rows.push(
      { role: "assistant", calls: [{ id, name: "chrome_inspect", arguments: {} }] },
      { role: "tool", name: "chrome_inspect", callId: id, images: [{ mime: "image/webp", path: id }],
        text: big ? archivedResult("chrome_inspect", value, raw, "/files/output-" + id + ".json") : raw },
    );
  };
  observe("big", true);
  const archived = JSON.parse(rows[1].text!);
  assert.equal(archived.tabTag, "C1");
  assert.deepEqual([archived.status, archived.inputAttempted, archived.completedActions], ["needs_review", true, 1]);
  assert.equal(archived.archivePath, "/files/output-big.json");
  assert.equal(archived.contextCompacted, true);
  assert(rows[1].text!.length <= 32768 && archived.pages[0].text.includes("big big"));
  assert.equal(archived.images[0].frameStream, "C1:viewport");
  assert(JSON.parse(archivedResult("read", { x: "y".repeat(40000) }, "z".repeat(40000), "/files/output-r.json")).preview);
  for (const id of ["a", "b", "c", "d", "e"]) observe(id, false);
  const projected = promptHistory(rows);
  const old = JSON.parse(projected[1].text!);
  assert.equal(old.pages, undefined);
  assert(old.domOmitted && old.imagesOmitted);
  assert.equal(old.archivePath, "/files/output-big.json");
  assert.deepEqual(projected.flatMap(m => (m.images || []).map(image => image.path)), ["d", "e"]);
});

test("native reasoning is replayed only to its source model and remains untouched in history", async () => {
  for (const api of ["openai-responses", "anthropic-messages"]) {
    const m = model(api, "https://example.test/v1");
    const opaque = api === "openai-responses"
      ? { type: "reasoning", id: "rs-native", encrypted_content: "native-secret", summary: [] }
      : { type: "thinking", thinking: "visible", signature: "native-secret" };
    const history = [{ role: "assistant" as const, model: m.selection, text: "answer", opaque: [opaque] }];
    const before = structuredClone(history);
    assert(JSON.stringify((await bodyFor(m, "sys", history, [])).body).includes("native-secret"));
    assert(!JSON.stringify((await bodyFor({ ...m, selection: "other/model" }, "sys", history, [])).body).includes("native-secret"));
    assert.deepEqual(history, before);
  }
});
test("CodeBuddy / WorkBuddy uses isolated Vega logins and ignores CLI state with a valid default fallback", async () => {
  const dir = await mkdtemp(join(tmpdir(), "vega-buddy-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const sources = ["codebuddy", "workbuddy"];
  const keys = ["WORKBUDDY_EXE", ...sources.flatMap((source) => {
    const prefix = source.toUpperCase();
    return [`${prefix}_CONFIG_DIR`, `${prefix}_AUTH_TOKEN`, `${prefix}_API_KEY`, `${prefix}_MODEL`,
      `NOVA_${prefix}_AUTH_FILE`, `NOVA_${prefix}_PACKAGE`, `NOVA_${prefix}_ENDPOINT`];
  })];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  cleanup.push(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const s = await Store.open(":memory:");
  cleanup.push(async () => await s.close());
  const auth = new Subscriptions(s), catalog = new Catalog(s, auth);
  assert.equal(auth.normalizeAuth({ accessToken: "a", expiresIn: 60 }, "www.codebuddy.ai").domain, "www.codebuddy.ai");
  assert.throws(() => auth.normalizeAuth({ refreshToken: "r" }, "x"));
  await writeFile(join(dir, "settings.json"), JSON.stringify({ model: "retired-cli-model", env: { CODEBUDDY_AUTH_TOKEN: "wrong-cli-account" } }));
  await writeFile(join(dir, "auth.info"), JSON.stringify({ auth: { accessToken: "wrong-cli-account" } }));
  await writeFile(join(dir, "package.json"), JSON.stringify({ name: "@tencent-ai/codebuddy-code", version: "999.0.0" }));
  await writeFile(join(dir, "product.json"), "invalid json");
  process.env.WORKBUDDY_EXE = join(dir, "missing.exe");
  for (const source of sources) {
    const prefix = source.toUpperCase();
    Object.assign(process.env, { [`${prefix}_CONFIG_DIR`]: dir, [`NOVA_${prefix}_AUTH_FILE`]: join(dir, "auth.info"), [`NOVA_${prefix}_PACKAGE`]: dir });
    await assert.rejects(auth.load(source), /Login/);
    await auth.saveLogin(source, {
      origin: auth.origin(source),
      auth: { accessToken: source + "-key", expiresAt: Date.now() + 3600000 },
      account: { uid: source + "-user" },
    });
    const p = await auth.load(source);
    assert.equal(p.options.apiKey, source + "-key");
    assert.equal(p.options.headers["X-User-Id"], source + "-user");
    assert.equal(p.options.headers["X-Product"], source === "workbuddy" ? "WorkBuddy" : "CodeBuddy");
    assert.equal(p.options.codebuddyModel, undefined);
    assert.equal(p.options.codebuddyPackage, undefined);
  }
  await writeFile(join(dir, "settings.json"), "invalid json");
  await writeFile(join(dir, "auth.info.logged-out"), "yes");
  let empty = false;
  const server = createServer((req, res) => {
    const source = req.headers["x-product"] === "WorkBuddy" ? "workbuddy" : "codebuddy";
    assert.equal(req.url, "/v3/config");
    assert.equal(req.headers.authorization, `Bearer ${source}-key`);
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ code: 0, data: {
      models: [{ id: "hidden" }, { id: "m", supportsImages: true, supportsReasoning: true, maxOutputTokens: 1024,
        reasoning: { supportedEfforts: ["high"] } }, { id: "second" }],
      agents: [{ name: "cli", models: empty ? [] : ["m", "second"] }],
    } }));
  });
  await new Promise<void>((yes) => server.listen(0, "127.0.0.1", yes));
  cleanup.push(() => new Promise<void>((yes) => { server.closeAllConnections(); server.close(() => yes()); }));
  for (const source of sources) {
    const prefix = source.toUpperCase();
    process.env[`NOVA_${prefix}_ENDPOINT`] = `http://127.0.0.1:${(server.address() as any).port}`;
    const raw = { preset: "codebuddy", options: { codebuddySource: source, codebuddyModel: "retired", codebuddyPackage: dir },
      models: { [source]: { localModel: "retired-saved-alias" }, hidden: {} } };
    const config = { model: `p/${source}`, provider: { p: raw } };
    const p = await catalog.provider(raw, config), result = await catalog.models(p, true);
    assert.equal(result.models[source].localModel, "m");
    assert.equal(result.models.m.modalities.input[1], "image");
    assert.equal(result.models.m.variants.high.reasoningEffort, "high");
    assert.equal(result.models.hidden, undefined);
    assert.equal((await catalog.resolve(config)).id, "m");
    await assert.rejects(catalog.resolve(config, "p/hidden"), /unavailable/);
    const preferred = await catalog.models({ ...p, options: { ...p.options, codebuddyModel: "second" } }, true);
    assert.equal(preferred.models[source].localModel, "second");
    const fallback = await catalog.models({ ...p, options: { ...p.options, codebuddyModel: undefined } }, true);
    assert.equal(fallback.models[source].localModel, "m");
    const legacy = await catalog.provider({ preset: source }, config);
    assert.equal(legacy.preset, "codebuddy");
    assert.equal(legacy.options.codebuddySource, source);
    assert.equal(legacy.options.apiKey, source + "-key");
    assert.equal(raw.options.codebuddyModel, "retired", "normalization must not mutate saved configuration");
  }
  empty = true;
  await assert.rejects(catalog.models(await auth.load("codebuddy"), true), /no available models/);
  await auth.logout("workbuddy");
  process.env.CODEBUDDY_AUTH_TOKEN = "explicit-codebuddy";
  await assert.rejects(auth.load("workbuddy"), /Login/);
  assert.equal((await auth.load("codebuddy")).options.apiKey, "explicit-codebuddy");
  process.env.WORKBUDDY_AUTH_TOKEN = "explicit-workbuddy";
  assert.equal((await auth.load("workbuddy")).options.apiKey, "explicit-workbuddy");
});


test("custom provider/model headers merge key-by-key, expand env, stringify primitives, and delete on null", () => {
  const prev = process.env.VEGA_TEST_CUSTOM_HEADER;
  process.env.VEGA_TEST_CUSTOM_HEADER = "sess-from-env";
  cleanup.push(() => {
    if (prev === undefined) delete process.env.VEGA_TEST_CUSTOM_HEADER;
    else process.env.VEGA_TEST_CUSTOM_HEADER = prev;
  });
  const config: any = {
    model: "custom/gpt",
    provider: {
      custom: {
        api: "openai-completions",
        options: {
          baseURL: "http://127.0.0.1:8317/v1",
          apiKey: "key",
          thinking_format: "deepseek",
          headers: {
            "x-opencode-session": "{env:VEGA_TEST_CUSTOM_HEADER}",
            "x-shared": "provider",
            "x-dropped": "gone",
            "x-count": 42,
          },
        },
        models: {
          inherit: {},
          gpt: {
            options: {
              headers: {
                "x-shared": "model",
                "x-dropped": null,
                "x-flag": true,
              },
            },
          },
        },
      },
    },
  };
  const inherit = resolveModel(config, "custom/inherit");
  assert.equal(inherit.headers["x-opencode-session"], "sess-from-env");
  assert.equal(inherit.headers["x-shared"], "provider");
  assert.equal(inherit.headers["x-count"], "42");
  assert.equal(inherit.options.thinkingFormat, "deepseek");
  const gpt = resolveModel(config, "custom/gpt");
  assert.equal(gpt.headers["x-opencode-session"], "sess-from-env");
  assert.equal(gpt.headers["x-shared"], "model");
  assert.equal(gpt.headers["x-flag"], "true");
  assert.equal(gpt.headers["x-dropped"], undefined);
  assert.equal("x-dropped" in gpt.headers, false);
  const wired = wireOptions(gpt);
  assert.equal(wired.headers, undefined);
  assert.equal(wired.thinkingFormat, undefined);
  assert.equal(wired.thinking_format, undefined);
});

test("OpenCode gateway auto-detection and x-opencode-session routing header", async () => {
  const config: any = {
    model: "oc/gpt",
    provider: {
      oc: {
        api: "openai-completions",
        options: { baseURL: "https://api.opencode.ai/v1", apiKey: "sk-test" },
        models: { gpt: { reasoning: true } },
      },
      proxy: {
        api: "openai-completions",
        options: { baseURL: "https://my-opencode.example.com/v1", apiKey: "sk-test" },
        models: { gpt: { reasoning: true } },
      },
      explicit: {
        api: "openai-completions",
        options: {
          baseURL: "https://my-opencode.example.com/v1",
          apiKey: "sk-test",
          thinking_format: "opencode",
        },
        models: { gpt: { reasoning: true } },
      },
      presetGo: {
        preset: "opencode-go",
        api: "openai-completions",
        options: { baseURL: "https://example.test/v1", apiKey: "sk-test" },
        models: { gpt: { reasoning: true } },
      },
      presetZen: {
        preset: "opencode",
        api: "anthropic-messages",
        options: { baseURL: "https://example.test/v1", apiKey: "sk-test" },
        models: {
          "claude-opus-4-6": {
            reasoning: true,
            options: { thinkingFormat: "anthropic" },
          },
        },
      },
    },
  };
  assert.equal(resolveModel(config, "oc/gpt").options.thinkingFormat, "opencode");
  assert.equal(resolveModel(config, "proxy/gpt").options.thinkingFormat, undefined);
  assert.equal(resolveModel(config, "explicit/gpt").options.thinkingFormat, "opencode");
  assert.equal(resolveModel(config, "presetGo/gpt").options.thinkingFormat, "opencode");
  const zenClaude = resolveModel(config, "presetZen/claude-opus-4-6");
  assert.equal(zenClaude.options.thinkingFormat, "anthropic");
  assert.equal(zenClaude.opencodeGateway, true);

  const seen: Record<string, string | string[] | undefined>[] = [];
  const server = createServer((req, res) => {
    seen.push({ ...req.headers });
    req.resume();
    res.setHeader("Content-Type", "text/event-stream");
    if (req.url?.includes("/messages")) {
      res.end(
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1}}}\n\n' +
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n' +
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n' +
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n' +
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      );
      return;
    }
    res.end(
      'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    );
  });
  await new Promise<void>((yes) => server.listen(0, "127.0.0.1", yes));
  cleanup.push(
    () =>
      new Promise<void>((yes) => {
        server.closeAllConnections();
        server.close(() => yes());
      }),
  );
  const baseURL = `http://127.0.0.1:${(server.address() as any).port}/v1`;
  const providers = new Providers();
  const signal = AbortSignal.timeout(5000);

  // OpenCode preset sends session id as x-opencode-session, overriding any case-variant custom header.
  const goModel = resolveModel(
    {
      model: "p/m",
      provider: {
        p: {
          preset: "opencode-go",
          api: "openai-completions",
          options: { baseURL, apiKey: "k", headers: { "X-Opencode-Session": "static-fallback", "x-extra": "1" } },
          models: { m: {} },
        },
      },
    },
    "p/m",
  );
  await providers.chat(goModel, "sys", [{ role: "user", text: "hi" }], [], signal, undefined, "sess-123");
  assert.equal(seen[0]["x-opencode-session"], "sess-123");
  assert.equal(seen[0]["x-extra"], "1");

  // One-shot request without session falls back to a generated UUID when no custom header is configured.
  const oneShotModel = resolveModel(
    {
      model: "p/m",
      provider: {
        p: { preset: "opencode", api: "openai-completions", options: { baseURL, apiKey: "k" }, models: { m: {} } },
      },
    },
    "p/m",
  );
  await providers.chat(oneShotModel, "sys", [{ role: "user", text: "hi" }], [], signal);
  assert.match(String(seen[1]["x-opencode-session"] || ""), /^[0-9a-f-]{36}$/i);

  // Anthropic-protocol Claude model on OpenCode Zen keeps adaptive thinkingFormat and still sends x-opencode-session.
  const claudeZen = resolveModel(
    {
      model: "p/claude-opus-4-6",
      provider: {
        p: {
          preset: "opencode",
          api: "anthropic-messages",
          options: { baseURL, apiKey: "k" },
          models: { "claude-opus-4-6": { reasoning: true, options: { thinkingFormat: "anthropic" } } },
        },
      },
    },
    "p/claude-opus-4-6",
  );
  await providers.chat(claudeZen, "sys", [{ role: "user", text: "hi" }], [], signal, undefined, "sess-zen");
  assert.equal(seen[2]["x-opencode-session"], "sess-zen");

  // Non-opencode proxy without explicit thinkingFormat does not emit x-opencode-session.
  const plainProxy = resolveModel(
    {
      model: "p/m",
      provider: {
        p: { api: "openai-completions", options: { baseURL, apiKey: "k" }, models: { m: {} } },
      },
    },
    "p/m",
  );
  await providers.chat(plainProxy, "sys", [{ role: "user", text: "hi" }], [], signal, undefined, "sess-plain");
  assert.equal(seen[3]["x-opencode-session"], undefined);
});

test("parallel tool calls enable parallel_tool_calls on Responses and keep tool images grouped after consecutive tool outputs", async () => {
  const imgA = { mime: "image/png", data: "AAAA" };
  const imgB = { mime: "image/png", data: "BBBB" };
  const rows: any[] = [
    { role: "user", text: "read both images" },
    {
      role: "assistant",
      text: "",
      calls: [
        { id: "c1", name: "read", arguments: { path: "a.png" } },
        { id: "c2", name: "read", arguments: { path: "b.png" } },
      ],
    },
    { role: "tool", callId: "c1", name: "read", text: '{"ok":true}', images: [imgA] },
    { role: "tool", callId: "c2", name: "read", text: '{"ok":true}', images: [imgB] },
  ];

  const respModel = model("openai-responses", "https://example.test/v1");
  respModel.supportsImages = true;
  const respReq = await bodyFor(respModel, "sys", rows, [tool]);
  assert.equal(respReq.body.parallel_tool_calls, true);
  const fnOutputs = respReq.body.input.map((item: any, idx: number) => [idx, item.type || item.role]);
  // Both function_call_output items must stay contiguous before the trailing user image block.
  const outIdx = fnOutputs.filter(([, t]: any) => t === "function_call_output").map(([i]: any) => i);
  assert.deepEqual(outIdx, [outIdx[0], outIdx[0] + 1]);
  assert.equal(respReq.body.input.at(-1).role, "user");
  assert.equal(respReq.body.input.at(-1).content.filter((c: any) => c.type === "input_image").length, 2);

  const compModel = model("openai-completions", "https://example.test/v1");
  compModel.supportsImages = true;
  const compReq = await bodyFor(compModel, "sys", rows, [tool]);
  assert.equal(compReq.body.parallel_tool_calls, true);
  const roles = compReq.body.messages.map((m: any) => m.role);
  assert.deepEqual(roles, ["system", "user", "assistant", "tool", "tool", "user"]);
  assert.equal(compReq.body.messages.at(-1).content.filter((c: any) => c.type === "image_url").length, 2);

  const cbModel = model("codebuddy", "https://example.test/v1");
  const cbReq = await bodyFor(cbModel, "sys", rows, [tool]);
  assert.equal(cbReq.body.parallel_tool_calls, undefined);
});

test("large or empty upstream error bodies preserve ProviderError status and retryability instead of failing byte limit", async () => {
  assert.equal((await readPrefix(new Response(null, { status: 502 }), 4096)).length, 0);
  const chunked = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from("A".repeat(2500)));
        controller.enqueue(Buffer.from("B".repeat(2500)));
        controller.close();
      },
    }),
  );
  const prefix = await readPrefix(chunked, 4096);
  assert.equal(prefix.length, 4096);
  assert.equal(prefix.toString("utf8"), "A".repeat(2500) + "B".repeat(1596));

  let mode: "html-524" | "empty-502" | "continuation-400" = "html-524";
  let requests = 0;
  const server = createServer((req, res) => {
    requests++;
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      if (mode === "html-524") {
        res.statusCode = 524;
        res.setHeader("Content-Type", "text/html");
        res.end("<html><title>524: A timeout occurred</title><body>" + "x".repeat(12000) + "</body></html>");
        return;
      }
      if (mode === "empty-502") {
        res.statusCode = 502;
        res.end();
        return;
      }
      const payload = JSON.parse(raw || "{}");
      if (payload.previous_response_id) {
        res.statusCode = 400;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: { message: "stale previous_response_id " + "z".repeat(8000) } }));
        return;
      }
      res.setHeader("Content-Type", "text/event-stream");
      res.end(
        'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_ok","output":[{"type":"message","content":[{"type":"output_text","text":"recovered"}]}],"usage":{"input_tokens":1,"output_tokens":1}}}\n\n',
      );
    });
  });
  await new Promise<void>((yes) => server.listen(0, "127.0.0.1", yes));
  cleanup.push(
    () =>
      new Promise<void>((yes) => {
        server.closeAllConnections();
        server.close(() => yes());
      }),
  );
  const baseURL = `http://127.0.0.1:${(server.address() as any).port}/v1`;
  const providers = new Providers();
  const signal = AbortSignal.timeout(5000);

  mode = "html-524";
  await assert.rejects(
    () => providers.chat(model("openai-completions", baseURL), "sys", [{ role: "user", text: "hi" }], [], signal),
    (err: any) => {
      assert(err instanceof ProviderError, `expected ProviderError, got ${err}`);
      assert.equal(err.status, 524);
      assert.match(err.message, /524: A timeout occurred/);
      assert.match(err.message, /HTTP 524$/);
      assert.equal(retryable(err), true);
      return true;
    },
  );

  mode = "empty-502";
  await assert.rejects(
    () => providers.chat(model("openai-completions", baseURL), "sys", [{ role: "user", text: "hi" }], [], signal),
    (err: any) => {
      assert(err instanceof ProviderError);
      assert.equal(err.status, 502);
      assert.equal(err.message, "HTTP 502");
      assert.equal(retryable(err), true);
      return true;
    },
  );

  mode = "continuation-400";
  const respModel = model("openai-responses", baseURL);
  const first = await providers.chat(respModel, "sys", [{ role: "user", text: "turn 1" }], [], signal, undefined, "sess-cont");
  assert.equal(first.text, "recovered");
  requests = 0;
  const second = await providers.chat(
    respModel,
    "sys",
    [
      { role: "user", text: "turn 1" },
      first,
      { role: "user", text: "turn 2" },
    ],
    [],
    signal,
    undefined,
    "sess-cont",
  );
  assert.equal(second.text, "recovered");
  assert.equal(requests, 2, "400 with oversized error body should fall back to full input instead of throwing byte limit");
});

test("SSE sniffing handles case-insensitive or mislabeled Content-Type, preserves RepetitionGuard, and reports diagnostic byte-limit errors", async () => {
  assert.equal(looksLikeSsePrefix("data: {\"ok\":true}\n\n"), true);
  assert.equal(looksLikeSsePrefix("\uFEFF  \n: keepalive\n\n"), true);
  assert.equal(looksLikeSsePrefix("event: message_start\ndata: {}\n\n"), true);
  assert.equal(looksLikeSsePrefix("  {\"choices\":[]}"), false);
  assert.equal(looksLikeSsePrefix("  [1,2,3]"), false);

  // Split first chunk ("da" + "ta: ...") with mislabeled Content-Type still sniffs as SSE.
  const splitSse = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from("da"));
        controller.enqueue(Buffer.from('ta: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n'));
        controller.close();
      },
    }),
    { headers: { "Content-Type": "text/plain" } },
  );
  const classifiedSplit = await classifyProviderResponse(splitSse);
  assert.equal(classifiedSplit.kind, "sse");
  const frames: string[] = [];
  for await (const f of classifiedSplit.stream) if (f.data) frames.push(f.data);
  assert.deepEqual(frames, ['{"choices":[{"delta":{"content":"hi"}}]}', "[DONE]"]);

  // Oversized first chunk still captures preview in ResponseByteLimitError.
  const giantFirst = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from("{\"huge\":\"" + "x".repeat(400) + "\"}"));
        controller.close();
      },
    }),
    { headers: { "Content-Type": "application/json" } },
  );
  await assert.rejects(
    () => classifyProviderResponse(giantFirst, undefined, 5000, 128),
    (err: any) => {
      assert(err instanceof ResponseByteLimitError);
      assert.equal(err.code, "RESPONSE_BYTE_LIMIT");
      assert.equal(err.contentType, "application/json");
      assert.match(err.preview, /^\{"huge":"x+/);
      return true;
    },
  );

  // End-to-end HTTP tests via Providers.chat:
  let mode: "upper-ct" | "mislabeled-octet" | "mislabeled-repetitive" | "non-json-200" = "upper-ct";
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (mode === "upper-ct") {
        res.setHeader("Content-Type", "Text/Event-Stream; charset=utf-8");
        res.end(
          'data: {"choices":[{"delta":{"content":"upper-ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        );
        return;
      }
      if (mode === "mislabeled-octet") {
        res.setHeader("Content-Type", "application/octet-stream");
        res.write(": proxy-keepalive\n\n");
        res.write('data: {"choices":[{"delta":{"content":"sniffed-ok"},"finish_reason":"stop"}]}\n\n');
        res.end("data: [DONE]\n\n");
        return;
      }
      if (mode === "mislabeled-repetitive") {
        res.setHeader("Content-Type", "text/plain");
        const chunk = JSON.stringify({ choices: [{ delta: { content: "重复片段".repeat(40) } }] });
        for (let i = 0; i < 80; i++) res.write(`data: ${chunk}\n\n`);
        res.end("data: [DONE]\n\n");
        return;
      }
      res.setHeader("Content-Type", "text/html");
      res.end("<html>proxy error with secret-key-123</html>");
    });
  });
  await new Promise<void>((yes) => server.listen(0, "127.0.0.1", yes));
  cleanup.push(
    () =>
      new Promise<void>((yes) => {
        server.closeAllConnections();
        server.close(() => yes());
      }),
  );
  const baseURL = `http://127.0.0.1:${(server.address() as any).port}/v1`;
  const providers = new Providers();
  const signal = AbortSignal.timeout(5000);
  const m = model("openai-completions", baseURL);
  m.apiKey = "secret-key-123";

  mode = "upper-ct";
  assert.equal((await providers.chat(m, "sys", [{ role: "user", text: "hi" }], [], signal)).text, "upper-ok");

  mode = "mislabeled-octet";
  assert.equal((await providers.chat(m, "sys", [{ role: "user", text: "hi" }], [], signal)).text, "sniffed-ok");

  mode = "mislabeled-repetitive";
  await assert.rejects(
    () => providers.chat(m, "sys", [{ role: "user", text: "hi" }], [], signal),
    (err: any) => {
      assert(err instanceof ProviderError);
      assert.equal(err.kind, "repetitive", "mislabeled SSE stream must still engage RepetitionGuard instead of buffering 32MiB");
      return true;
    },
  );

  mode = "non-json-200";
  await assert.rejects(
    () => providers.chat(m, "sys", [{ role: "user", text: "hi" }], [], signal),
    (err: any) => {
      assert(err instanceof ProviderError);
      assert.match(err.message, /非 JSON 响应/);
      assert.match(err.message, /content-type=text\/html/);
      assert.match(err.message, /\[provider key redacted\]/);
      assert(!err.message.includes("secret-key-123"));
      return true;
    },
  );
});

test("OpenDesign catalog revision bypasses stale system cache and reuses fresh results", async () => {
  const s = await Store.open(":memory:");
  cleanup.push(async () => await s.close());
  await s.put("models.dev", { at: Date.now(), data: {} });
  let requests = 0;
  const id = "deepseek-v4.1-flash-1214";
  const server = createServer((req, res) => {
    requests++;
    assert.equal(req.url, "/v1/models");
    assert.equal(req.headers.authorization, "Bearer test-key");
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ data: [{
      id,
      name: "DeepSeek V4.1 Flash 1214",
      supported_parameters: ["reasoning", "include_reasoning"],
      context_length: 1048000,
      metadata: { context_limit: 1048000, output_budget: 32000 },
      architecture: { input_modalities: ["text", "image"] },
    }] }));
  });
  await new Promise<void>((yes) => server.listen(0, "127.0.0.1", yes));
  cleanup.push(() => new Promise<void>((yes) => { server.closeAllConnections(); server.close(() => yes()); }));
  const baseURL = `http://127.0.0.1:${(server.address() as any).port}/v1`;
  const scope: CatalogScope = { scope: "system" };
  const config = { model: "", provider: {} };
  const raw = { preset: "opendesign", options: { apiKey: "test-key", baseURL } };
  const catalog = new Catalog(s, new Subscriptions(s));
  const p = await catalog.provider(raw, config, scope);
  const oldIdentity = legacyCatalogIdentity(p, scope);
  assert.ok(oldIdentity.startsWith("sys:"));
  assert.notEqual(catalog.identity(p, scope), oldIdentity);
  const stale = { at: Date.now(), models: { stale: { name: "stale" } } };
  catalog.cache.set(oldIdentity, stale);
  await s.save("model-cache", oldIdentity, stale);
  const fresh = await catalog.models(p, false, scope);
  assert.equal(requests, 1);
  assert.ok(fresh.models[id]);
  assert.equal(fresh.models.stale, undefined);
  const newIdentity = catalog.identity(p, scope);
  assert.ok(newIdentity.startsWith("sys:"));
  const saved = await s.object<any>("model-cache", newIdentity);
  assert.ok(saved?.models[id]);
  const listed = await catalog.list({ model: "", provider: { od: raw } });
  assert.ok(listed.some((row) => row.id === `od/${id}` && row.available));
  await catalog.models(p, false, scope);
  assert.equal(requests, 1);
  const reopened = new Catalog(s, new Subscriptions(s));
  const cached = await reopened.models(p, false, scope);
  assert.equal(requests, 1);
  assert.ok(cached.models[id]);
});

test("OpenDesign catalog revision preserves other identities and user cache isolation", async () => {
  const s = await Store.open(":memory:");
  cleanup.push(async () => await s.close());
  const previousKey = process.env.VEGA_CATALOG_TEST_KEY;
  const previousHeader = process.env.VEGA_CATALOG_TEST_HEADER;
  process.env.VEGA_CATALOG_TEST_KEY = "expanded-key";
  process.env.VEGA_CATALOG_TEST_HEADER = "expanded-header";
  cleanup.push(() => {
    if (previousKey === undefined) delete process.env.VEGA_CATALOG_TEST_KEY;
    else process.env.VEGA_CATALOG_TEST_KEY = previousKey;
    if (previousHeader === undefined) delete process.env.VEGA_CATALOG_TEST_HEADER;
    else process.env.VEGA_CATALOG_TEST_HEADER = previousHeader;
  });
  const config = { model: "", provider: {} };
  const system: CatalogScope = { scope: "system" };
  const alice: CatalogScope = { scope: "user", userId: "alice" };
  const bob: CatalogScope = { scope: "user", userId: "bob" };
  const catalog = new Catalog(s, new Subscriptions(s));
  const compatible = {
    preset: "openai-compatible",
    options: {
      apiKey: "{env:VEGA_CATALOG_TEST_KEY}",
      baseURL: "http://127.0.0.1:1/v1",
      headers: { "X-Test": "{env:VEGA_CATALOG_TEST_HEADER}" },
    },
  };
  const pSystem = await catalog.provider(compatible, config, system);
  const pAlice = await catalog.provider(compatible, config, alice);
  assert.equal(catalog.identity(pSystem, system), legacyCatalogIdentity(pSystem, system));
  assert.equal(catalog.identity(pAlice, alice), legacyCatalogIdentity(pAlice, alice));
  const cached = { at: Date.now(), models: { cached: { name: "cached" } } };
  await s.save("model-cache", legacyCatalogIdentity(pSystem, system), cached);
  await s.save("model-cache", legacyCatalogIdentity(pAlice, alice), cached);
  const reopened = new Catalog(s, new Subscriptions(s));
  assert.equal((await reopened.models(pSystem, false, system)).models.cached.name, "cached");
  assert.equal((await reopened.models(pAlice, false, alice)).models.cached.name, "cached");
  const openDesign = { preset: "opendesign", options: { apiKey: "literal-key", baseURL: "https://example.test/v1" } };
  const odSystem = await catalog.provider(openDesign, config, system);
  const odAlice = await catalog.provider(openDesign, config, alice);
  const odBob = await catalog.provider(openDesign, config, bob);
  const newSystem = catalog.identity(odSystem, system);
  const newAlice = catalog.identity(odAlice, alice);
  const newBob = catalog.identity(odBob, bob);
  assert.notEqual(newSystem, legacyCatalogIdentity(odSystem, system));
  assert.notEqual(newAlice, legacyCatalogIdentity(odAlice, alice));
  assert.notEqual(newBob, legacyCatalogIdentity(odBob, bob));
  assert.ok(newSystem.startsWith("sys:"));
  assert.ok(newAlice.startsWith("user:alice:"));
  assert.ok(newBob.startsWith("user:bob:"));
  assert.notEqual(newAlice, newBob);
});

test("review telemetry reports the actual model and context allowance even on a length stop", async () => {
  const response = JSON.stringify({ choices: [{ finish_reason: "length", message: { role: "assistant", content: "" } }],
    usage: { completion_tokens: 32000 } });
  const base = model("openai-completions", await http(response, "application/json"));
  for (const contextWindow of [128000, 4096]) {
    const m = { ...base, maxOutputTokens: 32000, contextWindow };
    const events = new Map<string, unknown>();
    await assert.rejects(new Providers().chat(m, "sys", [{ role: "user", text: "check" }], [], AbortSignal.timeout(5000),
      (k, v) => { events.set(k, v); }, "", "audit:k", false, undefined, "delivery-review"),
      (e: any) => e.kind === "length");
    const limit = Number(events.get("review_budget"));
    if (contextWindow === 128000) assert.equal(limit, 32000);
    else assert(limit > 0 && limit < contextWindow - 256);
    assert.equal(events.get("review_usage"), 32000);
    assert.equal(events.get("review_finish"), "length");
  }
});

test("audit metadata survives rejected streams without turning missing usage into zero", async () => {
  const cases: [string, any[], string, number | undefined, string][] = [
    ["openai-completions", [
      { choices: [{ delta: { reasoning_content: "private" }, finish_reason: "stop" }] },
      { choices: [], usage: { completion_tokens: 1024 } },
    ], "stop", 1024, "empty"],
    ["anthropic-messages", [
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 0 } },
      { type: "message_stop" },
    ], "end_turn", 0, "empty"],
    ["openai-responses", [
      { type: "response.incomplete", response: { incomplete_details: { reason: "max_output_tokens" }, usage: { output_tokens: 256 } } },
    ], "max_output_tokens", 256, "length"],
    ["openai-completions", [
      { choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 100 } },
    ], "stop", undefined, "empty"],
  ];
  for (const [api, frames, reason, output, kind] of cases) {
    const stream = frames.map(frame => "data: " + JSON.stringify(frame) + "\n\n").join("") + "data: [DONE]\n\n";
    const m = model(api, await http(stream));
    const events = new Map<string, unknown>();
    await assert.rejects(new Providers().chat(m, "sys", [{ role: "user", text: "audit" }], [], AbortSignal.timeout(5000),
      (k, v) => { events.set(k, v); }, "", "audit:k", false, undefined, "delivery-review"), (e: any) => e.kind === kind);
    assert.equal(events.get("review_finish"), reason);
    assert.equal(events.get("review_usage"), output);
  }
});
