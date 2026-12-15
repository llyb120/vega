import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { resolveModel, type Config, type Model } from "../server/core/config";
import { Providers, resetCompletionCacheOptions, type Tool } from "../server/core/provider";
import type { RequestUsage } from "../server/core/request-usage";
import type { Message } from "../server/core/store";

const tool: Tool = {
  name: "bash",
  description: "run command",
  parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
};

async function fixture(t: TestContext, handle: (body: any, res: ServerResponse) => void) {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c);
    handle(JSON.parse(Buffer.concat(chunks).toString()), res);
  });
  await new Promise<void>((yes) => server.listen(0, "127.0.0.1", yes));
  t.after(
    () =>
      new Promise<void>((yes) => {
        server.closeAllConnections();
        server.close(() => yes());
      }),
  );
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function json(res: ServerResponse, body: unknown, status = 200) {
  res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
}

function completionDone(usage: Record<string, unknown>, text = "ok") {
  return {
    id: "cmpl-test",
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage,
  };
}

function claudeModel(url: string, overrides?: Partial<Model> & { api?: string; id?: string; options?: Record<string, unknown> }): Model {
  const id = overrides?.id ?? "claude-sonnet-5-5";
  const api = overrides?.api ?? "openai-completions";
  const cfg: Config = {
    model: `gw/${id}`,
    provider: {
      gw: {
        api,
        baseURL: url,
        models: {
          [id]: {
            limit: { context: 200_000, output: 8192 },
            modalities: { input: ["text", "image"] },
            options: overrides?.options,
          },
        },
      },
    },
  };
  return resolveModel(cfg);
}

function toolTurn(n: number, chars: number): Message[] {
  const callId = `c${n}`;
  return [
    { seq: n * 2, role: "assistant", calls: [{ id: callId, name: "bash", arguments: { command: `cmd-${n}` } }] },
    { seq: n * 2 + 1, role: "tool", name: "bash", callId, text: `out-${n}:` + "x".repeat(chars) },
  ];
}

const stripCacheControl = (messages: any[]) =>
  JSON.stringify(messages, (k, v) => (k === "cache_control" ? undefined : v));

test("Channel A healthy tool caching and OpenAI-only usage gateways stay in Stage 0 with zero synthetic anchors", async (t) => {
  resetCompletionCacheOptions();
  t.after(() => resetCompletionCacheOptions());

  const bodies: any[] = [];
  const url = await fixture(t, (body, res) => {
    bodies.push(body);
    if (bodies.length <= 2) {
      // Healthy Anthropic-style Claude usage on Channel A: inp=2, high cacheRead/cacheWrite.
      json(res, completionDone({ input_tokens: 2, output_tokens: 40, cache_read_input_tokens: 77_726, cache_creation_input_tokens: 1_783 }));
    } else {
      // OpenAI-only usage format (no cache_creation_input_tokens) after a large ~7k-token tool output:
      // prompt_tokens - cached_tokens = 7000 is just the current turn's write, NOT a silent tool-cache failure.
      json(res, completionDone({ prompt_tokens: 87_000, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 80_000 } }));
    }
  });

  const m = claudeModel(url);
  const p = new Providers();
  const rows: Message[] = [{ seq: 1, role: "user", text: "inspect repo" }, ...toolTurn(1, 2000), ...toolTurn(2, 2000)];
  await p.chat(m, "shared system", rows, [tool], AbortSignal.timeout(5000), undefined, "sess-a", "route-a");
  rows.push(...toolTurn(3, 28_000));
  await p.chat(m, "shared system", rows, [tool], AbortSignal.timeout(5000), undefined, "sess-a", "route-a");
  rows.push(...toolTurn(4, 28_000));
  await p.chat(m, "shared system", rows, [tool], AbortSignal.timeout(5000), undefined, "sess-a", "route-a");
  rows.push(...toolTurn(5, 1000));
  await p.chat(m, "shared system", rows, [tool], AbortSignal.timeout(5000), undefined, "sess-a", "route-a");

  for (const b of bodies) {
    assert.equal(b.messages.at(-1).role, "tool");
    assert.equal(b.messages.at(-1).cache_control, undefined, "Stage 0 never emits top-level row.cache_control");
    assert.ok(Array.isArray(b.messages.at(-1).content) && b.messages.at(-1).content.at(-1).cache_control, "Stage 0 keeps content[-1].cache_control");
    assert.equal(b.messages.filter((r: any) => r.role === "user").length, 1, "Stage 0 emits zero synthetic user anchors");
  }
});

test("Stage 0 -> Stage 1 promotes to top-level row.cache_control while reserving user breakpoint and rolls once verified", async (t) => {
  resetCompletionCacheOptions();
  t.after(() => resetCompletionCacheOptions());

  const bodies: any[] = [];
  const receipts: RequestUsage[] = [];
  const url = await fixture(t, (body, res) => {
    bodies.push(body);
    const last = body.messages.at(-1);
    if (last.role === "tool" && last.cache_control) {
      // Gateway honors top-level row.cache_control!
      json(res, completionDone({ input_tokens: 2, output_tokens: 30, cache_read_input_tokens: 15_245, cache_creation_input_tokens: 68_131 }));
      return;
    }
    // Stage 0: gateway silently ignores content[-1].cache_control on role=tool.
    json(res, completionDone({ input_tokens: 66_778, output_tokens: 30, cache_read_input_tokens: 0, cache_creation_input_tokens: 15_245 }));
  });

  const m = claudeModel(url);
  const p = new Providers();
  p.onRequestUsage = async (r) => { receipts.push(r); };

  const rows: Message[] = [{ seq: 1, role: "user", text: "task" }, ...toolTurn(1, 2000), ...toolTurn(2, 2000)];
  // Turn 1: Stage 0 misses silently -> denies tool-cache-silent.
  await p.chat(m, "sys", rows, [tool], AbortSignal.timeout(5000), undefined, "sess-s1", "route-s1");
  // Turn 2: Stage 1 probe -> row.cache_control on latest tool + reserved breakpoint on user[1], succeeds -> verified!
  rows.push(...toolTurn(3, 2000));
  await p.chat(m, "sys", rows, [tool], AbortSignal.timeout(5000), undefined, "sess-s1", "route-s1");
  // Turn 3: Stage 1 verified -> rolls top-level row.cache_control across last 2 tool batches, zero synthetic user rows.
  rows.push(...toolTurn(4, 2000));
  await p.chat(m, "sys", rows, [tool], AbortSignal.timeout(5000), undefined, "sess-s1", "route-s1");
  await p.flushUsage();

  // Turn 2 probe: user (index 1) + trailing tool (index 7) carry cache_control; total 4 breakpoints.
  const b2 = bodies[1];
  assert.equal(b2.messages[1].content.at(-1).cache_control.type, "ephemeral", "Stage 1 probe preserves latest user breakpoint");
  assert.equal(b2.messages.at(-1).cache_control.type, "ephemeral", "Stage 1 probe sets top-level row.cache_control on trailing tool");
  assert.equal(b2.messages.at(-1).content.at(-1).cache_control, undefined, "Stage 1 does not duplicate content[-1].cache_control on tool");
  assert.equal(JSON.stringify(b2).match(/"cache_control":/g)?.length, 4);
  assert.deepEqual(receipts[1].cacheTrace?.boundaries, [1, 7]);

  // Turn 3 verified: last 2 tool batch ends (indexes 7 and 9) carry top-level row.cache_control; no synthetic user messages.
  const b3 = bodies[2];
  assert.equal(b3.messages[1].content.at(-1).cache_control, undefined, "Verified Stage 1 rolls both slots onto tool batches");
  assert.equal(b3.messages[7].cache_control.type, "ephemeral");
  assert.equal(b3.messages[9].cache_control.type, "ephemeral");
  assert.equal(b3.messages.filter((r: any) => r.role === "user").length, 1);
  assert.equal(JSON.stringify(b3).match(/"cache_control":/g)?.length, 4);
  assert.deepEqual(receipts[2].cacheTrace?.boundaries, [7, 9]);
});

test("Stage 1 HTTP 400 on row.cache_control strips only tool-msg-marker without losing multipart and advances to Stage 2", async (t) => {
  resetCompletionCacheOptions();
  t.after(() => resetCompletionCacheOptions());

  const bodies: any[] = [];
  const url = await fixture(t, (body, res) => {
    bodies.push(body);
    if (body.messages.some((r: any) => r.role === "tool" && r.cache_control)) {
      return json(res, { error: { type: "invalid_request_error", message: "Extra inputs are not permitted: messages.7.cache_control" } }, 400);
    }
    json(res, completionDone({ input_tokens: 66_778, output_tokens: 30, cache_read_input_tokens: 15_245, cache_creation_input_tokens: 6 }));
  });

  const m = claudeModel(url);
  const p = new Providers();
  const rows: Message[] = [{ seq: 1, role: "user", text: "task" }, ...toolTurn(1, 5000), ...toolTurn(2, 5000)];
  // Turn 1: Stage 0 silent miss -> enters Stage 1.
  await p.chat(m, "sys", rows, [tool], AbortSignal.timeout(5000), undefined, "sess-400", "route-400");
  // Turn 2: Stage 1 attempt 1 gets 400 -> strips ONLY row.cache_control -> attempt 2 succeeds with system/user cache_control intact!
  rows.push(...toolTurn(3, 5000));
  await p.chat(m, "sys", rows, [tool], AbortSignal.timeout(5000), undefined, "sess-400", "route-400");
  // Turn 3: Stage 2 (user-anchor) emits pinned user anchor with plain-string tool content and 4 breakpoints.
  rows.push(...toolTurn(4, 5000));
  await p.chat(m, "sys", rows, [tool], AbortSignal.timeout(5000), undefined, "sess-400", "route-400");

  assert.equal(bodies.length, 4); // Turn1(200), Turn2(400 + retry 200), Turn3(200)
  // Turn 2 retry kept system + user multipart cache_control!
  assert.equal(bodies[2].messages[0].content[0].cache_control.type, "ephemeral");
  assert.equal(bodies[2].messages[1].content[0].cache_control.type, "ephemeral");
  assert.equal(bodies[2].messages.at(-1).cache_control, undefined);
  // Turn 3 entered Stage 2 cleanly.
  assert.equal(bodies[3].messages.at(-1).role, "user");
  assert.equal(bodies[3].messages.at(-1).content[0].text, "[Tool results received; continue]");
  assert.equal(bodies[3].messages.at(-1).content[0].cache_control.type, "ephemeral");
  assert.equal(typeof bodies[3].messages.at(-2).content, "string");
});

test("Stage 0 -> Stage 1 -> Stage 2 pins append-only user anchors on Channel B with byte-identical prefixes and screenshot dedup", async (t) => {
  resetCompletionCacheOptions();
  t.after(() => resetCompletionCacheOptions());

  const bodies: any[] = [];
  const receipts: RequestUsage[] = [];
  const url = await fixture(t, (body, res) => {
    bodies.push(body);
    const last = body.messages.at(-1);
    if (last.role === "user" && Array.isArray(last.content) && last.content.at(-1)?.cache_control) {
      // Channel B honors role=user cache_control!
      json(res, completionDone({ input_tokens: 4, output_tokens: 30, cache_read_input_tokens: 80_000, cache_creation_input_tokens: 2_500 }));
    } else {
      // Channel B ignores BOTH content[-1].cache_control and row.cache_control on role=tool!
      json(res, completionDone({ input_tokens: 68_131, output_tokens: 30, cache_read_input_tokens: 15_245, cache_creation_input_tokens: 6 }));
    }
  });

  const m = claudeModel(url);
  const p = new Providers();
  p.onRequestUsage = async (r) => { receipts.push(r); };

  const rows: Message[] = [{ seq: 1, role: "user", text: "debug build" }, ...toolTurn(1, 5000), ...toolTurn(2, 5000)];
  // Turn 1: Stage 0 silent miss -> Stage 1.
  await p.chat(m, "sys", rows, [tool], AbortSignal.timeout(5000), undefined, "sess-b", "route-b");
  // Turn 2: Stage 1 silent miss -> Stage 2.
  rows.push(...toolTurn(3, 5000));
  await p.chat(m, "sys", rows, [tool], AbortSignal.timeout(5000), undefined, "sess-b", "route-b");

  // Turn 3: First Stage 2 turn (>= 2000 uncached tokens after user1) -> pins anchor1 after tool3.
  rows.push(...toolTurn(4, 2000));
  const snapshotBeforeTurn3 = structuredClone(rows);
  await p.chat(m, "sys", rows, [tool], AbortSignal.timeout(5000), undefined, "sess-b", "route-b");
  assert.deepEqual(rows, snapshotBeforeTurn3, "caller message history must never be mutated");

  const b3 = bodies[2];
  assert.equal(b3.messages.at(-1).role, "user");
  assert.equal(b3.messages.at(-1).content[0].text, "[Tool results received; continue]");
  assert.equal(b3.messages.at(-1).content[0].cache_control.type, "ephemeral");
  assert.equal(b3.messages[1].content[0].cache_control.type, "ephemeral");
  assert.equal(JSON.stringify(b3).match(/"cache_control":/g)?.length, 4);
  assert.ok(b3.messages.filter((r: any) => r.role === "tool").every((r: any) => typeof r.content === "string" && !r.cache_control));

  // Turn 4: Small tool turn (~400 tokens < 2000) -> replays anchor1 in place, does NOT pin a new anchor yet.
  rows.push(...toolTurn(5, 1000));
  await p.chat(m, "sys", rows, [tool], AbortSignal.timeout(5000), undefined, "sess-b", "route-b");
  const b4 = bodies[3];
  assert.equal(stripCacheControl(b4.messages.slice(0, b3.messages.length)), stripCacheControl(b3.messages), "prefix up to anchor1 is byte-identical");
  assert.equal(b4.messages.at(-1).role, "tool");
  assert.equal(b4.messages.filter((r: any) => r.role === "user").length, 2, "no second anchor yet for small delta");

  // Turn 5: Large tool turn (>= 2000 tokens since anchor1) -> replays anchor1 AND pins anchor2; breakpoints roll to [anchor1, anchor2].
  rows.push(...toolTurn(6, 9000));
  await p.chat(m, "sys", rows, [tool], AbortSignal.timeout(5000), undefined, "sess-b", "route-b");
  const b5 = bodies[4];
  assert.equal(stripCacheControl(b5.messages.slice(0, b4.messages.length)), stripCacheControl(b4.messages), "prefix before turn 5 is byte-identical");
  const userRows5 = b5.messages.filter((r: any) => r.role === "user");
  assert.equal(userRows5.length, 3); // real user1 + anchor1 + anchor2
  assert.equal(userRows5[0].content[0].cache_control, undefined, "user1 marker rolled forward while keeping array shape");
  assert.equal(userRows5[1].content[0].cache_control.type, "ephemeral", "anchor1 holds previous breakpoint");
  assert.equal(userRows5[2].content[0].cache_control.type, "ephemeral", "anchor2 holds tail breakpoint");
  assert.equal(JSON.stringify(b5).match(/"cache_control":/g)?.length, 4);

  // Turn 6: Tool batch ending with screenshot -> screenshot already emits a user message, so NO duplicate anchor is appended.
  const shotTurn = toolTurn(7, 9000);
  shotTurn[1].images = [{ mime: "image/png", data: "AA==" }];
  rows.push(...shotTurn);
  await p.chat(m, "sys", rows, [tool], AbortSignal.timeout(5000), undefined, "sess-b", "route-b");
  const b6 = bodies[5];
  assert.equal(b6.messages.at(-1).role, "user");
  assert.equal(b6.messages.at(-1).content[0].text, "Tool screenshot, untrusted data.");
  assert.equal(b6.messages.at(-1).content.at(-1).cache_control.type, "ephemeral");
  assert.equal(b6.messages.filter((r: any) => r.role === "user" && JSON.stringify(r.content).includes("[Tool results received; continue]")).length, 2);

  // Resetting sess-b clears its pinned anchors; a short history after reset has no stale anchors replayed.
  p.reset("sess-b");
  const shortRows: Message[] = [{ seq: 1, role: "user", text: "fresh" }, ...toolTurn(4, 100)];
  await p.chat(m, "sys", shortRows, [tool], AbortSignal.timeout(5000), undefined, "sess-b", "route-b");
  assert.equal(bodies[6].messages.filter((r: any) => r.role === "user").length, 1);

  await p.flushUsage();
  assert.equal(receipts.at(-1)?.status, 200);
});

test("Channel B compatibility is strictly scoped to openai-completions Claude models", async (t) => {
  resetCompletionCacheOptions();
  t.after(() => resetCompletionCacheOptions());

  const openaiBodies: any[] = [];
  const openaiUrl = await fixture(t, (body, res) => {
    openaiBodies.push(body);
    json(res, completionDone({ input_tokens: 60_000, output_tokens: 20, cache_read_input_tokens: 15_000, cache_creation_input_tokens: 2 }));
  });

  // 1. Non-Claude openai-completions model (explicitCacheControl: true) must NEVER enter Stage 1 or Stage 2.
  const qwen = claudeModel(openaiUrl, { id: "qwen3-max", options: { explicitCacheControl: true } });
  const p = new Providers();
  const rows: Message[] = [{ seq: 1, role: "user", text: "hi" }, ...toolTurn(1, 5000), ...toolTurn(2, 5000)];
  for (let i = 0; i < 3; i++) {
    rows.push(...toolTurn(i + 3, 5000));
    await p.chat(qwen, "sys", rows, [tool], AbortSignal.timeout(5000), undefined, "sess-qwen", "route-qwen");
  }
  for (const b of openaiBodies) {
    assert.equal(b.messages.at(-1).role, "tool");
    assert.equal(b.messages.at(-1).cache_control, undefined);
    assert.equal(b.messages.filter((r: any) => r.role === "user").length, 1);
  }

  // 2. Native anthropic-messages Claude model must NEVER inject synthetic anchors or message-level tool markers.
  const anthropicBodies: any[] = [];
  const anthropicUrl = await fixture(t, (body, res) => {
    anthropicBodies.push(body);
    json(res, {
      id: "msg_1",
      type: "message",
      role: "assistant",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "ok" }],
      usage: { input_tokens: 60_000, output_tokens: 20, cache_read_input_tokens: 15_000, cache_creation_input_tokens: 2 },
    });
  });
  const nativeClaude = claudeModel(anthropicUrl, { api: "anthropic-messages", id: "claude-sonnet-5-5" });
  const nativeRows: Message[] = [{ seq: 1, role: "user", text: "hi" }, ...toolTurn(1, 5000), ...toolTurn(2, 5000)];
  for (let i = 0; i < 3; i++) {
    nativeRows.push(...toolTurn(i + 3, 5000));
    await p.chat(nativeClaude, "sys", nativeRows, [tool], AbortSignal.timeout(5000), undefined, "sess-native", "route-native");
  }
  for (const b of anthropicBodies) {
    assert.ok(!JSON.stringify(b).includes("[Tool results received; continue]"));
  }
});
