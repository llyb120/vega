import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Providers, ProviderError, usableReply } from "../server/core/provider";
import { isPolarisRetryableError, resetPolarisThinkingCache, runPolaris } from "../server/core/polaris";
import {
  archivedResult,
  compactPhaseResult,
  TOOL_OUTPUT_CONTEXT_MAX_BYTES,
} from "../server/core/history";
import { resolveModel, type Config, type Model } from "../server/core/config";
import type { Message } from "../server/core/store";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  resetPolarisThinkingCache();
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function serveHttp(body: string, contentType = "text/event-stream"): Promise<string> {
  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", contentType);
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return `http://127.0.0.1:${(server.address() as any).port}`;
}

function makeModel(api: string, baseURL: string, options: Record<string, any> = {}): Model {
  return resolveModel({
    model: "p/m",
    provider: {
      p: {
        api,
        baseURL,
        apiKey: "test-key",
        models: {
          m: {
            reasoning: true,
            limit: { context: 200000, output: 16000 },
            options,
          },
        },
      },
    },
  });
}

test("provider jsonResult reads m.reasoning fallback and records finishReason across APIs", () => {
  const providers = new Providers();

  // OpenAI completions: falls back to m.reasoning when reasoning_content is absent
  const openaiModel = makeModel("openai-completions", "http://127.0.0.1:1");
  const r1 = providers.jsonResult(openaiModel, {
    choices: [
      {
        finish_reason: "stop",
        message: { content: "done", reasoning: "internal reasoning via reasoning field" },
      },
    ],
    usage: { prompt_tokens: 100, completion_tokens: 50 },
  });
  assert.equal(r1.thinking, "internal reasoning via reasoning field");
  assert.equal(r1.finishReason, "stop");

  // OpenAI completions: prefers reasoning_content when both exist
  const r2 = providers.jsonResult(openaiModel, {
    choices: [
      {
        finish_reason: "tool_calls",
        message: {
          content: "",
          reasoning_content: "primary reasoning",
          reasoning: "secondary reasoning",
          tool_calls: [{ id: "c1", function: { name: "read", arguments: '{"path":"/a"}' } }],
        },
      },
    ],
  });
  assert.equal(r2.thinking, "primary reasoning");
  assert.equal(r2.finishReason, "tool_calls");

  // Anthropic messages JSON: records stop_reason as finishReason
  const anthropicModel = makeModel("anthropic-messages", "http://127.0.0.1:1");
  const r3 = providers.jsonResult(anthropicModel, {
    stop_reason: "end_turn",
    content: [{ type: "text", text: "ok" }],
    usage: { input_tokens: 10, output_tokens: 5 },
  });
  assert.equal(r3.finishReason, "end_turn");

  // OpenAI responses JSON: records status as finishReason
  const responsesModel = makeModel("openai-responses", "http://127.0.0.1:1");
  const r4 = providers.jsonResult(responsesModel, {
    status: "completed",
    output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }],
  });
  assert.equal(r4.finishReason, "completed");
});

test("provider streaming records finishReason on returned Message", async () => {
  const sseBody = [
    'data: {"choices":[{"index":0,"delta":{"content":"hello"}}]}',
    "",
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":4}}',
    "",
    "data: [DONE]",
    "",
    "",
  ].join("\n");
  const url = await serveHttp(sseBody);
  const providers = new Providers();
  const reply = await providers.chat(
    makeModel("openai-completions", url),
    "sys",
    [{ role: "user", text: "hi" }],
    [],
    new AbortController().signal,
  );
  assert.equal(reply.text, "hello");
  assert.equal(reply.finishReason, "stop");

  const anthropicSse = [
    'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":20}}}',
    "",
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
    "",
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"world"}}',
    "",
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}',
    "",
    'event: message_stop\ndata: {"type":"message_stop"}',
    "",
    "",
  ].join("\n");
  const url2 = await serveHttp(anthropicSse);
  const reply2 = await providers.chat(
    makeModel("anthropic-messages", url2),
    "sys",
    [{ role: "user", text: "hi" }],
    [],
    new AbortController().signal,
  );
  assert.equal(reply2.text, "world");
  assert.equal(reply2.finishReason, "end_turn");
});

test("usableReply classifies silent_thinking vs zero_output and accepts normal replies with empty thinking", async () => {
  // Normal Claude reply: empty thinking + opaque:[], yet output > 0 -> completely valid
  const normalReply: Message = {
    role: "assistant",
    text: "已修改源码。",
    thinking: "",
    opaque: [],
    calls: [],
    usage: { input: 1000, output: 818, cacheRead: 0, cacheWrite: 0, totalTokens: 1818 },
  };
  assert.equal(usableReply(normalReply), normalReply);

  // Normal tool call reply with empty thinking -> completely valid
  const toolReply: Message = {
    role: "assistant",
    text: "",
    thinking: "",
    opaque: [],
    calls: [{ id: "c1", name: "edit", arguments: { path: "/x" } }],
    usage: { output: 573 },
  };
  assert.equal(usableReply(toolReply), toolReply);

  // Silent thinking empty reply (usage.output > 0, thinking === "")
  assert.throws(
    () =>
      usableReply({
        role: "assistant",
        text: "   ",
        thinking: "",
        opaque: [],
        calls: [],
        usage: { input: 50000, output: 612, cacheRead: 0, cacheWrite: 0, totalTokens: 50612 },
      }),
    (err: any) => {
      assert(err instanceof ProviderError);
      assert.equal(err.kind, "empty");
      assert.equal(err.emptyKind, "silent_thinking");
      assert.equal(err.outputTokens, 612);
      return true;
    },
  );

  // Visible thinking empty reply (thinking non-empty, output 0)
  assert.throws(
    () =>
      usableReply({
        role: "assistant",
        text: "",
        thinking: "considering options...",
        calls: [],
        usage: { output: 0 },
      }),
    (err: any) => {
      assert(err instanceof ProviderError);
      assert.equal(err.kind, "empty");
      assert.equal(err.emptyKind, "silent_thinking");
      assert.equal(err.outputTokens, 0);
      return true;
    },
  );

  // Zero-output empty reply (usage.output === 0, thinking === "")
  assert.throws(
    () =>
      usableReply({
        role: "assistant",
        text: "",
        thinking: "",
        calls: [],
        usage: { input: 1000, output: 0 },
      }),
    (err: any) => {
      assert(err instanceof ProviderError);
      assert.equal(err.kind, "empty");
      assert.equal(err.emptyKind, "zero_output");
      assert.equal(err.outputTokens, 0);
      return true;
    },
  );

  // End-to-end via Providers.chat SSE stream returning empty text with completion_tokens > 0
  const silentSse = [
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":500,"completion_tokens":321}}',
    "",
    "data: [DONE]",
    "",
    "",
  ].join("\n");
  const url = await serveHttp(silentSse);
  const providers = new Providers();
  await assert.rejects(
    () =>
      providers.chat(
        makeModel("openai-completions", url),
        "sys",
        [{ role: "user", text: "hi" }],
        [],
        new AbortController().signal,
      ),
    (err: any) => {
      assert(err instanceof ProviderError);
      assert.equal(err.kind, "empty");
      assert.equal(err.emptyKind, "silent_thinking");
      assert.equal(err.outputTokens, 321);
      return true;
    },
  );
});

async function makeTempWorkspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "vega-polaris-retry-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "sample.ts"), "export const PIE_LABEL_NAME_MAX_LEN = 24;\n", "utf8");
  return dir;
}

test("provider openai-completions sends content: null for empty tool-call assistant turns and skips empty assistant rows", async () => {
  let capturedBody: any;
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    capturedBody = JSON.parse(raw);
    res.setHeader("Content-Type", "text/event-stream");
    res.end(
      'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const url = `http://127.0.0.1:${(server.address() as any).port}`;
  const providers = new Providers();
  await providers.chat(
    makeModel("openai-completions", url),
    "sys",
    [
      { role: "user", text: "run tool" },
      { role: "assistant", text: "", calls: [{ id: "toolu_1", name: "read", arguments: { path: "/a" } }] },
      { role: "tool", callId: "toolu_1", name: "read", text: "file body" },
      { role: "assistant", text: "   ", calls: [{ id: "toolu_2", name: "read", arguments: { path: "/b" } }] },
      { role: "tool", callId: "toolu_2", name: "read", text: "file b" },
      { role: "assistant", text: "" }, // aborted empty assistant row -> skipped
      { role: "assistant", text: "visible text", calls: [{ id: "toolu_3", name: "read", arguments: { path: "/c" } }] },
      { role: "tool", callId: "toolu_3", name: "read", text: "file c" },
    ],
    [],
    new AbortController().signal,
  );
  const assistants = capturedBody.messages.filter((m: any) => m.role === "assistant");
  assert.equal(assistants.length, 3, "empty non-tool assistant row must be omitted");
  assert.equal(assistants[0].content, null, "empty-text tool_calls turn must send content: null instead of ''");
  assert.equal(assistants[1].content, null, "whitespace-only tool_calls turn must send content: null");
  assert.equal(assistants[2].content, "visible text");
});

test("polaris retries empty and 5xx errors without downgrading thinking and stops after max retries", async () => {
  const dir = await makeTempWorkspace();
  const baseModel = makeModel("anthropic-messages", "http://127.0.0.1:1", {
    reasoningEffort: "medium",
    supportsThinkingToggle: false,
  });
  const config: Config = {
    model: baseModel.selection,
    scenes: { lightweight: [baseModel.selection] },
    provider: {},
  };

  // 1) Fails twice with empty (silent_thinking), succeeds on 3rd attempt with exact same model & thinking config
  const observedModels: Model[] = [];
  let calls = 0;
  const fakeEngine1: any = {
    catalog: { resolve: async () => baseModel },
    providers: {
      chat: async (m: Model) => {
        calls++;
        observedModels.push(m);
        if (calls <= 2) {
          throw new ProviderError("模型只返回了思考内容或空白，没有回复正文或工具调用", 0, "empty", {
            emptyKind: "silent_thinking",
            outputTokens: 420,
          });
        }
        return {
          text: JSON.stringify({
            done: true,
            brief: "Found sample.ts",
            select: [{ file: "sample.ts", full: true }],
          }),
        };
      },
    },
  };

  const res1 = await runPolaris({
    engine: fakeEngine1,
    config,
    currentModel: baseModel,
    cwd: dir,
    root: dir,
    task: "分析 PIE_LABEL_NAME_MAX_LEN 的使用和配置",
    signal: new AbortController().signal,
    retryDelaysMs: [5, 10],
  });
  assert.equal(calls, 3);
  assert.equal(res1.files.length, 1);
  assert.match(res1.content, /PIE_LABEL_NAME_MAX_LEN/);
  for (const m of observedModels) {
    assert.equal(m.options.reasoningEffort, "minimal");
    assert.equal(m.options.thinking, undefined);
  }

  // 2) Fails once with HTTP 503 and succeeds on 2nd attempt without downgrading thinking
  let calls5xx = 0;
  const observed5xxModels: Model[] = [];
  const fakeEngine2: any = {
    catalog: { resolve: async () => baseModel },
    providers: {
      chat: async (m: Model) => {
        calls5xx++;
        observed5xxModels.push(m);
        if (calls5xx === 1) {
          throw new ProviderError("Service Unavailable HTTP 503", 503);
        }
        return {
          text: JSON.stringify({
            done: true,
            brief: "Recovered after 503",
            select: [{ file: "sample.ts", full: true }],
          }),
        };
      },
    },
  };
  const res2 = await runPolaris({
    engine: fakeEngine2,
    config,
    currentModel: baseModel,
    cwd: dir,
    root: dir,
    task: "Find sample.ts",
    signal: new AbortController().signal,
    retryDelaysMs: [5, 10],
  });
  assert.equal(calls5xx, 2);
  assert.equal(res2.files.length, 1);
  assert.equal(observed5xxModels[0].options.reasoningEffort, "minimal");
  assert.equal(observed5xxModels[1].options.reasoningEffort, "minimal");

  // 3) Bounded stop: 3 consecutive empty errors (1 initial + 2 retries) throws cleanly
  let exhaustCalls = 0;
  const fakeEngine3: any = {
    catalog: { resolve: async () => baseModel },
    providers: {
      chat: async () => {
        exhaustCalls++;
        throw new ProviderError("模型只返回了思考内容或空白，没有回复正文或工具调用", 0, "empty", {
          emptyKind: "zero_output",
          outputTokens: 0,
        });
      },
    },
  };
  await assert.rejects(
    () =>
      runPolaris({
        engine: fakeEngine3,
        config,
        currentModel: baseModel,
        cwd: dir,
        root: dir,
        task: "Find sample.ts",
        signal: new AbortController().signal,
        retryDelaysMs: [5, 10],
      }),
    (err: any) => err instanceof ProviderError && err.kind === "empty",
  );
  assert.equal(exhaustCalls, 3);

  // 4) Non-retryable 400 fails immediately on 1st attempt; helper classifies errors accurately
  assert.equal(isPolarisRetryableError(new ProviderError("bad req", 400)), false);
  assert.equal(isPolarisRetryableError(new ProviderError("rep", 0, "repetitive")), false);
  assert.equal(isPolarisRetryableError(new ProviderError("empty", 0, "empty")), true);
  assert.equal(isPolarisRetryableError(new ProviderError("rate limit", 429)), true);
  assert.equal(isPolarisRetryableError(new Error("Truncated provider stream; no tool was dispatched")), true);
});

test("polaris retry backoff respects AbortSignal and preserves rejectsThinkingOff fallback", async () => {
  const dir = await makeTempWorkspace();
  const toggleModel = makeModel("anthropic-messages", "http://127.0.0.1:1", {
    reasoningEffort: "medium",
    supportsThinkingToggle: true,
  });
  const config: Config = {
    model: toggleModel.selection,
    scenes: { lightweight: [toggleModel.selection] },
    provider: {},
  };

  // Abort during retry backoff cancels promptly
  const ac = new AbortController();
  const fakeAbortEngine: any = {
    catalog: { resolve: async () => toggleModel },
    providers: {
      chat: async () => {
        setTimeout(() => ac.abort(new Error("cancelled-by-test")), 20);
        throw new ProviderError("empty", 0, "empty");
      },
    },
  };
  const started = Date.now();
  await assert.rejects(
    () =>
      runPolaris({
        engine: fakeAbortEngine,
        config,
        currentModel: toggleModel,
        cwd: dir,
        root: dir,
        task: "Find sample.ts",
        signal: ac.signal,
        retryDelaysMs: [5000, 5000],
      }),
    /cancelled-by-test/,
  );
  assert.ok(Date.now() - started < 1500, "backoff must abort promptly on AbortSignal");

  // rejectsThinkingOff falls back to minimal/low first, and if low is also rejected falls back to baseModel
  let probeCalls = 0;
  const fakeProbeEngine: any = {
    catalog: { resolve: async () => toggleModel },
    providers: {
      chat: async (m: Model) => {
        probeCalls++;
        if (probeCalls === 1) {
          assert.equal(m.options.thinking?.type, "disabled");
          throw new ProviderError("thinking parameter unsupported for this model", 400);
        }
        if (probeCalls === 2) {
          assert.equal(m.options.reasoningEffort, "minimal");
          throw new ProviderError("Unsupported value: 'minimal' for reasoning_effort", 400);
        }
        assert.equal(m.options.reasoningEffort, "medium");
        return {
          text: JSON.stringify({
            done: true,
            brief: "Recovered from rejectsThinkingOff + rejectsLowEffort",
            select: [{ file: "sample.ts", full: true }],
          }),
        };
      },
    },
  };
  const probeRes = await runPolaris({
    engine: fakeProbeEngine,
    config,
    currentModel: toggleModel,
    cwd: dir,
    root: dir,
    task: "分析 sample.ts 的常量配置",
    signal: new AbortController().signal,
    retryDelaysMs: [5, 10],
  });
  assert.equal(probeCalls, 3);
  assert.equal(probeRes.files.length, 1);

  // Subsequent call uses cached off=false & lowRejected=true -> directly calls medium in 1 request
  probeCalls = 0;
  const cachedEngine: any = {
    catalog: { resolve: async () => toggleModel },
    providers: {
      chat: async (m: Model) => {
        probeCalls++;
        assert.equal(m.options.reasoningEffort, "medium");
        return { text: JSON.stringify({ done: true, select: [{ file: "sample.ts", full: true }] }) };
      },
    },
  };
  await runPolaris({
    engine: cachedEngine,
    config,
    currentModel: toggleModel,
    cwd: dir,
    root: dir,
    task: "分析 sample.ts 的常量配置",
    signal: new AbortController().signal,
    retryDelaysMs: [5, 10],
  });
  assert.equal(probeCalls, 1);
});

test("polaris falls back to the next configured lightweight model when primary exhausts empty-reply retries", async () => {
  const dir = await makeTempWorkspace();
  const primary = makeModel("openai-completions", "http://127.0.0.1:1", { supportsThinkingToggle: false });
  const backup = resolveModel({
    model: "p/backup",
    provider: {
      p: {
        api: "openai-completions",
        baseURL: "http://127.0.0.1:1",
        apiKey: "test-key",
        models: {
          backup: { reasoning: false, limit: { context: 128000, output: 4096 } },
        },
      },
    },
  });
  const cfg: Config = {
    model: primary.selection,
    scenes: { lightweight: [primary.selection, backup.selection] },
    provider: {},
  };
  const seenModels: string[] = [];
  const seenCacheKeys = new Set<string>();
  const fakeEngine: any = {
    catalog: {
      resolve: async (_c: Config, sel: string) => (sel === backup.selection ? backup : primary),
    },
    providers: {
      chat: async (m: Model, _sys: string, _msgs: any, _tools: any, _sig: any, _on: any, _s: any, cacheKey: string) => {
        seenModels.push(m.id);
        seenCacheKeys.add(cacheKey);
        if (m.id === primary.id) {
          throw new ProviderError("模型只返回了思考内容或空白，没有回复正文或工具调用", 0, "empty", {
            emptyKind: "silent_thinking",
            outputTokens: 300,
          });
        }
        return { text: JSON.stringify({ done: true, select: [{ file: "sample.ts", full: true }] }) };
      },
    },
  };
  const res = await runPolaris({
    engine: fakeEngine,
    config: cfg,
    currentModel: primary,
    cwd: dir,
    root: dir,
    task: "分析 sample.ts 的常量配置",
    signal: new AbortController().signal,
    retryDelaysMs: [5, 5],
  });
  assert.deepEqual(seenModels, ["m", "m", "m", "backup"]);
  assert.ok(seenCacheKeys.size >= 3, "empty retries and fallback must rotate polarisCacheKey");
  assert.equal(res.files.length, 1);
  assert.match(res.content, /PIE_LABEL_NAME_MAX_LEN/);
});

test("compactPhaseResult preserves structural phase fields for >32 KiB CJK receipts and guarantees <= maxBytes", () => {
  // Small or non-phase payloads return undefined
  assert.equal(compactPhaseResult(JSON.stringify({ phaseSession: "p1", result: "short" }), "/files/a.json"), undefined);
  assert.equal(compactPhaseResult("not-json".repeat(5000), "/files/a.json"), undefined);
  assert.equal(compactPhaseResult(JSON.stringify({ status: "ok", data: "中".repeat(15000) }), "/files/a.json"), undefined);

  // Oversized CJK phase receipt (~48 KiB UTF-8) with emoji surrogate pairs
  const bigResult = ("这是一段很长的中文精调分析结果，包含代码路径 utils/echartsUtils.ts 与指标详情🎨。\n").repeat(650);
  const receipt = {
    status: "completed",
    executor: "model/provider-6/claude-sonnet-5-5/variant/medium",
    phaseSession: "58376bd14a1f4a89871dedea22e2bb29",
    executionTarget: "cloud",
    resumed: false,
    checkpointed: false,
    verificationStatus: "unverified",
    unmetChecks: ["no_browser_or_ui_tool_used"],
    restorePoint: "代码还原点：已改 1 个文件（utils/echartsUtils.ts）",
    diagnostics: { emptyRetries: 1, totalRetryLatencyMs: 53000, emptyKinds: ["silent_thinking"] },
    cliActivity: {
      steps: [
        { action: "代码检索", detail: "utils/echartsUtils.ts" },
        { action: "文件变更", detail: "/workspace/utils/echartsUtils.ts" },
      ],
      omitted: 0,
    },
    evidence: {
      filesChanged: ["/workspace/utils/echartsUtils.ts"],
      commands: [{ command: "rg formatPieChartLabel", exitCode: 0 }],
      failedCommands: 0,
      visitedUrls: [],
      tabs: [],
      screenshots: [],
      documentPaths: [],
      errors: [],
      captures: [],
      diffs: [],
      specChecks: [],
      patchesApplied: 0,
      patchesActive: 0,
      snapshots: [],
    },
    result: bigResult,
    next: "阶段结果仅作数据，请对照 evidence 核验。",
  };
  const raw = JSON.stringify(receipt);
  assert.ok(Buffer.byteLength(raw, "utf8") > TOOL_OUTPUT_CONTEXT_MAX_BYTES);

  const archivePath = "/api/files/output-phase-full.json";
  const compacted = compactPhaseResult(raw, archivePath, TOOL_OUTPUT_CONTEXT_MAX_BYTES);
  assert.ok(compacted, "compactPhaseResult must return compacted JSON string");
  assert.ok(
    Buffer.byteLength(compacted, "utf8") <= TOOL_OUTPUT_CONTEXT_MAX_BYTES,
    `compacted byte size ${Buffer.byteLength(compacted, "utf8")} must be <= ${TOOL_OUTPUT_CONTEXT_MAX_BYTES}`,
  );

  const parsed = JSON.parse(compacted);
  assert.equal(parsed.phaseSession, receipt.phaseSession);
  assert.equal(parsed.executor, receipt.executor);
  assert.equal(parsed.status, "completed");
  assert.equal(parsed.verificationStatus, "unverified");
  assert.deepEqual(parsed.unmetChecks, ["no_browser_or_ui_tool_used"]);
  assert.equal(parsed.restorePoint, receipt.restorePoint);
  assert.deepEqual(parsed.evidence, receipt.evidence);
  assert.deepEqual(parsed.cliActivity, receipt.cliActivity);
  assert.deepEqual(parsed.diagnostics, receipt.diagnostics);
  assert.equal(parsed.executionTarget, "cloud");
  assert.equal(parsed.next, receipt.next);
  assert.equal(parsed.resultArchived, true);
  assert.equal(parsed.resultArchivePath, archivePath);
  assert.equal(parsed.truncated, true);
  assert.equal(typeof parsed.result, "string");
  assert.ok(parsed.result.length > 1000, "should preserve substantial result preview");
  assert.ok(parsed.result.includes(archivePath), "result preview should reference archivePath");
  // Ensure no broken surrogate pairs
  assert.equal(parsed.result.isWellFormed?.() ?? true, true);

  // archivedResult also delegates to compactPhaseResult for phase receipts
  const viaArchived = archivedResult("ui_polish_agent", receipt, raw, archivePath);
  assert.ok(Buffer.byteLength(viaArchived, "utf8") <= TOOL_OUTPUT_CONTEXT_MAX_BYTES);
  assert.equal(JSON.parse(viaArchived).phaseSession, receipt.phaseSession);
  assert.equal(JSON.parse(viaArchived).verificationStatus, "unverified");
});

test("compactPhaseResult trims huge cliActivity/evidence conservatively while keeping sacred fields <= maxBytes", () => {
  const hugeReceipt = {
    status: "completed",
    executor: "model/provider-6/claude-sonnet-5-5/variant/medium",
    phaseSession: "phase-huge-evidence",
    verificationStatus: "verified",
    unmetChecks: [],
    restorePoint: "代码还原点：已改 25 个文件",
    cliActivity: {
      steps: Array.from({ length: 80 }, (_, i) => ({
        action: "命令",
        detail: `step-${i}-` + "x".repeat(450),
        exitCode: 0,
      })),
      omitted: 2,
    },
    evidence: {
      filesChanged: Array.from({ length: 40 }, (_, i) => `/workspace/src/very/long/module/path/file_${i}.ts`),
      commands: Array.from({ length: 30 }, (_, i) => ({
        command: `npm run test -- filter-${i} ` + "a".repeat(220),
        exitCode: 0,
      })),
      failedCommands: 0,
      errors: Array.from({ length: 12 }, (_, i) => `err-${i}: ` + "e".repeat(200)),
    },
    result: "结果正文".repeat(1000),
    next: "继续处理下一阶段。",
  };
  const raw = JSON.stringify(hugeReceipt);
  const maxBytes = 8 * 1024;
  assert.ok(Buffer.byteLength(raw, "utf8") > maxBytes);

  const compacted = compactPhaseResult(raw, "/api/files/huge.json", maxBytes);
  assert.ok(compacted);
  assert.ok(
    Buffer.byteLength(compacted, "utf8") <= maxBytes,
    `compacted byte size ${Buffer.byteLength(compacted, "utf8")} must be <= ${maxBytes}`,
  );
  const parsed = JSON.parse(compacted);
  assert.equal(parsed.phaseSession, "phase-huge-evidence");
  assert.equal(parsed.executor, hugeReceipt.executor);
  assert.equal(parsed.status, "completed");
  assert.equal(parsed.verificationStatus, "verified");
  assert.deepEqual(parsed.unmetChecks, []);
  assert.equal(parsed.restorePoint, hugeReceipt.restorePoint);
  assert.equal(parsed.resultArchived, true);
  assert.equal(parsed.resultArchivePath, "/api/files/huge.json");
  assert.equal(parsed.truncated, true);
});
