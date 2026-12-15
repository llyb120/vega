import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { resolveModel, type Config } from "../server/core/config";
import { Providers, bodyFor, resetCompletionCacheOptions } from "../server/core/provider";

function sseDone(text = "ok") {
  return [
    `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}`,
    `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })}`,
    "data: [DONE]",
    "",
  ].join("\n\n");
}

async function startMockServer(handler: (body: any, attempt: number) => { status: number; body: string; contentType?: string }) {
  const received: any[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      received.push(parsed);
      const reply = handler(parsed, received.length);
      res.writeHead(reply.status, { "Content-Type": reply.contentType || "application/json" });
      res.end(reply.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseURL: `http://127.0.0.1:${port}/v1`,
    received,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test("openai-completions defaults gpt-5/6 and o1/o3/o4 models to max_completion_tokens while preserving max_tokens for others", async () => {
  resetCompletionCacheOptions();
  const config: Config = {
    model: "p/gpt-6.2-sol",
    provider: {
      p: {
        api: "auto",
        options: { baseURL: "https://litellm.example.test/v1", apiKey: "sk-test" },
        models: {
          "gpt-6.2-sol": {},
          "gpt-6.1-terra": {},
          "openai/gpt-5.4": {},
          "azure/o3-mini": {},
          "o4-mini": {},
          "o1": {},
          "gpt-4o": {},
          "deepseek-ai/DeepSeek-V4.1-Flash": {},
          "hy4-flash": {},
          "vertex_ai/gemini-4-hydrogen": {},
          "gpt-6.2-explicit-old": { options: { maxTokensField: "max_tokens" } },
        },
      },
    },
  };

  for (const id of ["gpt-6.2-sol", "gpt-6.1-terra", "openai/gpt-5.4", "azure/o3-mini", "o4-mini", "o1"]) {
    const model = resolveModel(config, `p/${id}`);
    const wire = await bodyFor(model, "sys", [{ role: "user", text: "hi" }], []);
    assert.equal(typeof wire.body.max_completion_tokens, "number", `${id} should send max_completion_tokens`);
    assert.equal(wire.body.max_tokens, undefined, `${id} must not send max_tokens`);
  }

  for (const id of ["gpt-4o", "deepseek-ai/DeepSeek-V4.1-Flash", "hy4-flash", "vertex_ai/gemini-4-hydrogen", "gpt-6.2-explicit-old"]) {
    const model = resolveModel(config, `p/${id}`);
    const wire = await bodyFor(model, "sys", [{ role: "user", text: "hi" }], []);
    assert.equal(typeof wire.body.max_tokens, "number", `${id} should send max_tokens`);
    assert.equal(wire.body.max_completion_tokens, undefined, `${id} must not send max_completion_tokens`);
  }
});

test("Providers.chat auto-retries and caches max_tokens -> max_completion_tokens on Azure/LiteLLM HTTP 400", async (t) => {
  resetCompletionCacheOptions();
  const mock = await startMockServer((body) => {
    if ("max_tokens" in body) {
      return {
        status: 400,
        body: JSON.stringify({
          error: {
            message: "litellm.BadRequestError: AzureException BadRequestError - Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.. Received Model Group=custom-azure-alias",
            type: "invalid_request_error",
            param: "max_tokens",
            code: "400",
          },
        }),
      };
    }
    return { status: 200, contentType: "text/event-stream", body: sseDone("hello-azure") };
  });
  t.after(() => mock.close());

  const providers = new Providers();
  const model = resolveModel({
    model: "p/custom-azure-alias",
    provider: {
      p: {
        api: "openai-completions",
        options: { baseURL: mock.baseURL, apiKey: "sk-test" },
        models: { "custom-azure-alias": {} },
      },
    },
  });

  const first = await providers.chat(model, "sys", [{ role: "user", text: "hi" }], [], AbortSignal.timeout(5000));
  assert.equal(first.text, "hello-azure");
  assert.equal(mock.received.length, 2, "first call retries once with max_completion_tokens");
  assert.ok("max_tokens" in mock.received[0] && !("max_completion_tokens" in mock.received[0]));
  assert.ok("max_completion_tokens" in mock.received[1] && !("max_tokens" in mock.received[1]));

  // Second call should directly send max_completion_tokens from negative cache (no wasted 400 round-trip)
  const second = await providers.chat(model, "sys", [{ role: "user", text: "again" }], [], AbortSignal.timeout(5000));
  assert.equal(second.text, "hello-azure");
  assert.equal(mock.received.length, 3, "cached preference skips HTTP 400 retry on subsequent turns");
  assert.ok("max_completion_tokens" in mock.received[2] && !("max_tokens" in mock.received[2]));
});

test("Providers.chat auto-retries and caches max_completion_tokens -> max_tokens for legacy proxies, and never loops", async (t) => {
  resetCompletionCacheOptions();
  const legacyMock = await startMockServer((body) => {
    if ("max_completion_tokens" in body) {
      return {
        status: 400,
        body: JSON.stringify({
          error: { message: "Unknown parameter: 'max_completion_tokens' is not supported; use 'max_tokens' instead", type: "invalid_request_error" },
        }),
      };
    }
    return { status: 200, contentType: "text/event-stream", body: sseDone("hello-legacy") };
  });
  t.after(() => legacyMock.close());

  const providers = new Providers();
  const model = resolveModel({
    model: "p/gpt-6.2-sol",
    provider: {
      p: {
        api: "openai-completions",
        options: { baseURL: legacyMock.baseURL, apiKey: "sk-test" },
        models: { "gpt-6.2-sol": {} },
      },
    },
  });

  const first = await providers.chat(model, "sys", [{ role: "user", text: "hi" }], [], AbortSignal.timeout(5000));
  assert.equal(first.text, "hello-legacy");
  assert.equal(legacyMock.received.length, 2);
  assert.ok("max_completion_tokens" in legacyMock.received[0]);
  assert.ok("max_tokens" in legacyMock.received[1] && !("max_completion_tokens" in legacyMock.received[1]));

  const second = await providers.chat(model, "sys", [{ role: "user", text: "again" }], [], AbortSignal.timeout(5000));
  assert.equal(second.text, "hello-legacy");
  assert.equal(legacyMock.received.length, 3);
  assert.ok("max_tokens" in legacyMock.received[2] && !("max_completion_tokens" in legacyMock.received[2]));

  // Broken proxy rejecting both must stop after a single swap (2 requests total, never ping-pong)
  resetCompletionCacheOptions();
  const brokenMock = await startMockServer(() => ({
    status: 400,
    body: JSON.stringify({ error: { message: "Unsupported parameter: 'max_tokens' and 'max_completion_tokens' are both invalid" } }),
  }));
  t.after(() => brokenMock.close());
  const brokenModel = resolveModel({
    model: "p/gpt-6.2-sol",
    provider: {
      p: {
        api: "openai-completions",
        options: { baseURL: brokenMock.baseURL, apiKey: "sk-test" },
        models: { "gpt-6.2-sol": {} },
      },
    },
  });
  await assert.rejects(
    () => providers.chat(brokenModel, "sys", [{ role: "user", text: "hi" }], [], AbortSignal.timeout(5000)),
    /HTTP 400/,
  );
  assert.equal(brokenMock.received.length, 2, "must swap at most once per request without looping");
});
