import { createHash } from "node:crypto";
import { hasDsmlArguments, hasDsmlLeak, normalizeDsmlArguments, projectDsmlHistory } from "./dsml";
import { ProtocolTextGate, protocolOnly, leadingReasoningBody, PROTOCOL_BLOCKER } from "./assistant-output-protocol";
import type { Message, Call, Store, EmptyKind } from "./store";
import { historyImages, type HistoryProjectionOptions } from "./history";
import type { Model } from "./config";
import { wireOptions } from "./config";
import { SYSTEM_TAIL, attachDynamic, clampPromptCacheKey, dynamicBoundaryAnchor, type DynamicSections, type DynamicPromptMeta } from "./prompt";
import {
  assert,
  clip,
  object,
  classifyProviderResponse,
  ResponseByteLimitError,
  StreamLimitError,
  DEFAULT_SSE_MAX_THINKING_CHARS,
  readPrefix,
  nativeArguments,
  type Obj,
} from "./util";
import { mergeUsageRaw, RequestMeter, usageCounts, wireOutputLimits, type WireOutputLimits, type LengthFinishReason, type OutputLengthDiagnostic, type UsageScope, type UsageSink } from "./request-usage";
import { isTokenBudgetTrippedError } from "./token-budget";
import { RESPONSES_ERROR_PREFIX, invalidResponsesEncryptedContent } from "./responses-errors";
import { isUserScopedSelection, type ProviderScope } from "../../shared/user-config";
export type Tool = { name: string; description: string; parameters: Obj };
export function normalizeUsage(api: string, u: Obj) {
  const { input = 0, output = 0, cacheRead = 0, cacheWrite = 0, total } = usageCounts(api, u);
  return { input, output, cacheRead, cacheWrite, totalTokens: total ?? input + output + cacheRead + cacheWrite };
}
export const REPETITIVE_OUTPUT_ERROR =
  "检测到模型输出长段机械重复，已停止本轮；请切换模型或从异常输出前分叉后继续。";
// Require 8 KiB and at least 32 exact cycles (period <= 256B); ordinary fences and short repeats pass.
const REPETITION_WINDOW = 8192;
const MAX_REPETITION_PERIOD = REPETITION_WINDOW / 32;

export class RepetitionGuard {
  private tail: Buffer = Buffer.alloc(0);
  push(delta: string): boolean {
    if (!delta) return false;
    const incoming = Buffer.from(delta, "utf8");
    for (let off = 0; off < incoming.length; off += REPETITION_WINDOW) {
      const slice = incoming.subarray(off, Math.min(incoming.length, off + REPETITION_WINDOW));
      this.tail = this.tail.length ? Buffer.concat([this.tail, slice]) : Buffer.from(slice);
      if (this.tail.length < REPETITION_WINDOW) continue;
      if (this.tail.length > REPETITION_WINDOW) {
        this.tail = this.tail.subarray(this.tail.length - REPETITION_WINDOW);
      }
      for (let period = 1; period <= MAX_REPETITION_PERIOD; period++) {
        if (this.tail.subarray(period).equals(this.tail.subarray(0, REPETITION_WINDOW - period))) {
          return true;
        }
      }
    }
    return false;
  }
}

type ProtocolGuard = boolean | "isolate" | "dsml";

function toolArguments(raw: string, deferToolErrors: boolean) {
  return nativeArguments(deferToolErrors ? normalizeDsmlArguments(raw) : raw, deferToolErrors);
}

export type Emit = (type: string, data?: any) => void;
export type RepetitionStream = "text" | "thinking" | "tool_args";
export class ProviderError extends Error {
  repetitionStream?: RepetitionStream;
  providerScope?: ProviderScope;
  provider?: string;
  modelSelection?: string;
  requestId?: string;
  emptyKind?: EmptyKind;
  outputTokens?: number;
  outputLengthDiagnostic?: OutputLengthDiagnostic;
  constructor(
    message: string,
    public status = 0,
    public kind?: "length" | "empty" | "repetitive" | "byte_limit" | "thinking_limit" | "protocol_output",
    meta?: {
      providerScope?: ProviderScope;
      provider?: string;
      modelSelection?: string;
      requestId?: string;
      emptyKind?: EmptyKind;
      outputTokens?: number;
      outputLengthDiagnostic?: OutputLengthDiagnostic;
      repetitionStream?: RepetitionStream;
      cause?: unknown;
    },
  ) {
    super(message, meta?.cause !== undefined ? { cause: meta.cause } : undefined);
    if (meta) {
      this.repetitionStream = meta.repetitionStream;
      this.providerScope = meta.providerScope;
      this.provider = meta.provider;
      this.modelSelection = meta.modelSelection;
      this.requestId = meta.requestId;
      this.emptyKind = meta.emptyKind;
      this.outputTokens = meta.outputTokens;
      this.outputLengthDiagnostic = meta.outputLengthDiagnostic;
    }
  }
}
export function usableReply(reply: Message) {
  if (!reply.text?.trim() && !reply.calls?.length) {
    const rawOut =
      reply.usage?.output ??
      reply.usage?.output_tokens ??
      reply.usage?.completion_tokens ??
      0;
    const outputTokens =
      Number.isFinite(Number(rawOut)) && Number(rawOut) > 0
        ? Math.round(Number(rawOut))
        : 0;
    const emptyKind: EmptyKind =
      outputTokens > 0 || !!reply.thinking?.trim()
        ? "silent_thinking"
        : "zero_output";
    throw new ProviderError(
      "模型只返回了思考内容或空白，没有回复正文或工具调用",
      0,
      "empty",
      { emptyKind, outputTokens },
    );
  }
  return reply;
}

export function codebuddyRequestHeaders(session?: string) {
  const messageId = crypto.randomUUID().replaceAll("-", "");
  const headers: Record<string, string> = {
    "X-Request-ID": messageId,
    "X-Conversation-Message-ID": messageId,
    "X-Agent-Type": "main",
  };
  if (session) {
    const requestId = createHash("sha256").update(session).digest("hex").slice(0, 32);
    headers["X-Conversation-ID"] = session;
    headers["X-Session-ID"] = session;
    headers["X-Conversation-Request-ID"] = requestId;
    headers["X-Root-Request-ID"] = requestId;
  }
  return headers;
}
/**
 * OpenCode gateways (Console Go / Zen) require `x-opencode-session` for routing; missing it returns
 * HTTP 400 MissingSessionID. Applied after custom headers; one-shot calls without a session fall back
 * to a generated UUID unless `x-opencode-session` was already provided explicitly.
 */
export function applyOpencodeSessionHeader(
  headers: Obj,
  model: Model,
  session?: string,
) {
  const needsOpencodeHeader =
    model.options.thinkingFormat === "opencode" ||
    (!!model.opencodeGateway && model.options.thinkingFormat === "anthropic");
  if (!needsOpencodeHeader) return;
  const existingKey = Object.keys(headers).find(
    (k) => k.toLowerCase() === "x-opencode-session",
  );
  if (session) {
    if (existingKey && existingKey !== "x-opencode-session")
      delete headers[existingKey];
    headers["x-opencode-session"] = session;
  } else if (!existingKey) {
    headers["x-opencode-session"] = crypto.randomUUID();
  }
}
class NegativeCache extends Map<string, number> {
  denied(key: string) {
    const at = this.get(key);
    if (at === undefined) return false;
    if (Date.now() - at < 60 * 60_000) return true;
    this.delete(key);
    return false;
  }
  deny(key: string) {
    this.delete(key);
    this.set(key, Date.now());
    if (this.size > 256) this.delete(this.keys().next().value!);
  }
}
const negativeContinuationCache = new NegativeCache();
type CacheFeature =
  | "24h"
  | "1h"
  | "max_tokens"
  | "max_completion_tokens"
  | "multipart"
  | "tool-marker"
  | "tool-content"
  | "tool-msg-marker"
  | "tool-cache-silent"
  | "tool-msg-cache-silent";
type ToolCacheMode = "content" | "message" | "user-anchor" | "none";
const negativeCacheOptions = new NegativeCache();
const verifiedToolMsgMarkers = new NegativeCache();
const TOOL_CACHE_ANCHOR_TEXT = "[Tool results received; continue]";
const TOOL_CACHE_ANCHOR_MIN_TOKENS = 2000;
const capabilityKey = (model: Model, feature: CacheFeature) => `${feature}|${new URL(model.baseURL).origin}|${model.id}`;
const isOpenAICompletionsClaude = (model: Model) =>
  model.api === "openai-completions" && /claude/i.test(model.id);
const OPENAI_MAX_COMPLETION_TOKENS_MODEL_RE =
  /(?:^|[/:._-])(?:o1|o3|o4|gpt-(?:[5-9]|[1-9]\d))(?:$|[/:._\-\d])/i;
function completionMaxTokensField(model: Model, explicit?: string): string {
  if (model.api === "codebuddy") return "max_tokens";
  if (negativeCacheOptions.denied(capabilityKey(model, "max_tokens"))) return "max_completion_tokens";
  if (negativeCacheOptions.denied(capabilityKey(model, "max_completion_tokens"))) return "max_tokens";
  if (explicit) return explicit;
  return OPENAI_MAX_COMPLETION_TOKENS_MODEL_RE.test(model.id)
    ? "max_completion_tokens"
    : "max_tokens";
}
export function resetCompletionCacheOptions(): void {
  negativeCacheOptions.clear();
  verifiedToolMsgMarkers.clear();
}
function completionToolCacheMode(model: Model): ToolCacheMode {
  if (!isOpenAICompletionsClaude(model)) {
    return negativeCacheOptions.denied(capabilityKey(model, "tool-content")) ? "none" : "content";
  }
  if (negativeCacheOptions.denied(capabilityKey(model, "tool-content"))) return "user-anchor";
  if (!negativeCacheOptions.denied(capabilityKey(model, "tool-cache-silent"))) return "content";
  if (
    negativeCacheOptions.denied(capabilityKey(model, "tool-msg-marker")) ||
    negativeCacheOptions.denied(capabilityKey(model, "tool-msg-cache-silent"))
  ) {
    return "user-anchor";
  }
  return "message";
}
function estimateTextTokens(text: string): number {
  let tokens = 0;
  for (const c of text) tokens += c.charCodeAt(0) > 127 ? 1 : 0.25;
  return Math.ceil(tokens);
}
function estimateWireMessageTokens(row: Obj): number {
  let tokens = 24;
  if (typeof row.content === "string") {
    tokens += estimateTextTokens(row.content);
  } else if (Array.isArray(row.content)) {
    for (const part of row.content) {
      if (typeof part?.text === "string") tokens += estimateTextTokens(part.text);
      else if (part?.type === "image_url") tokens += 1600;
      else if (part?.type === "video_url") tokens += 4000;
    }
  }
  if (typeof row.reasoning_content === "string") tokens += estimateTextTokens(row.reasoning_content);
  if (Array.isArray(row.tool_calls)) tokens += estimateTextTokens(JSON.stringify(row.tool_calls));
  return tokens;
}
function estimateUncachedTailTokens(messages: Obj[]): number {
  let total = 0;
  for (let i = messages.length - 1; i > 0; i--) {
    if (messages[i]?.role === "user") break;
    total += estimateWireMessageTokens(messages[i]);
  }
  return total;
}
function estimateTrailingToolBatchTokens(messages: Obj[]): number {
  let i = messages.length - 1, total = 0;
  while (i > 0 && messages[i]?.role === "tool") {
    total += estimateWireMessageTokens(messages[i]);
    i--;
  }
  if (i > 0 && messages[i]?.role === "assistant") {
    total += estimateWireMessageTokens(messages[i]);
  }
  return total;
}
function tailToolMarkerKind(body: Obj): "content" | "message" | undefined {
  const last = Array.isArray(body.messages) ? body.messages.at(-1) : undefined;
  if (!last || last.role !== "tool") return undefined;
  if (last.cache_control) return "message";
  if (Array.isArray(last.content) && last.content.at(-1)?.cache_control) return "content";
  return undefined;
}
function isSilentToolCacheMiss(
  usage: { input?: number; cacheRead?: number; cacheWrite?: number },
  trailingBatchTokens: number,
): boolean {
  const inp = usage.input || 0, cr = usage.cacheRead || 0, cw = usage.cacheWrite || 0;
  if (cr <= 0 && cw <= 0) return false;
  if (cw > 0) return inp >= 1024 && inp > cw * 2;
  return inp >= Math.max(4000, trailingBatchTokens * 3 + 2000);
}
function observeCompletionCacheOutcome(
  model: Model,
  body: Obj,
  usage: { input?: number; cacheRead?: number; cacheWrite?: number },
): void {
  if (
    !isOpenAICompletionsClaude(model) ||
    model.options.cacheRetention === "none" ||
    model.options.cacheSystemOnly ||
    negativeCacheOptions.denied(capabilityKey(model, "multipart"))
  ) {
    return;
  }
  const marker = tailToolMarkerKind(body);
  if (!marker) return;
  const inp = usage.input || 0, cr = usage.cacheRead || 0, cw = usage.cacheWrite || 0;
  const trailingTokens = estimateTrailingToolBatchTokens(body.messages || []);
  if (isSilentToolCacheMiss(usage, trailingTokens)) {
    if (marker === "content") {
      negativeCacheOptions.deny(capabilityKey(model, "tool-cache-silent"));
    } else {
      verifiedToolMsgMarkers.delete(capabilityKey(model, "tool-msg-marker"));
      negativeCacheOptions.deny(capabilityKey(model, "tool-msg-cache-silent"));
    }
    return;
  }
  if (marker === "message" && inp <= 64 && (cr > 0 || cw > 0)) {
    verifiedToolMsgMarkers.deny(capabilityKey(model, "tool-msg-marker"));
  }
}
function needsOpenAICompletionsCacheControl(model: Model) {
  if (model.api !== "openai-completions" || model.options.cacheRetention === "none") return false;
  const url = new URL(model.baseURL);
  const dashscope = /^alibaba(?:-|$)/.test(model.preset || "") || /^(?:[\w-]+\.)?dashscope(?:-intl)?\.aliyuncs\.com$/i.test(url.hostname);
  return /claude/i.test(model.id) || (url.origin === "https://openrouter.ai" && /gemini/i.test(model.id)) ||
    (dashscope && /^qwen(?:3(?:\.\d+)?)?-(?:plus|max|flash|coder-plus)(?:-|$)/i.test(model.id)) || model.options.explicitCacheControl === true;
}
function ephemeral(model: Model) {
  const long = model.options.cacheRetention !== "short" && (model.options.supportsLongCacheRetention === true ||
    new URL(model.baseURL).origin === "https://api.anthropic.com");
  return long && !negativeCacheOptions.denied(capabilityKey(model, "1h")) ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" };
}
function applyPromptCache(body: Obj, model: Model, cacheKey?: string) {
  if (model.options.cacheRetention === "none") {
    delete body.prompt_cache_key;
    delete body.prompt_cache_retention;
    return;
  }
  if (model.api === "codebuddy" || model.api === "anthropic-messages") return;
  const key = clampPromptCacheKey(cacheKey);
  if (key) body.prompt_cache_key = key;
  if (model.options.cacheRetention === "short" || model.localAuth === "codex" || negativeCacheOptions.denied(capabilityKey(model, "24h"))) {
    delete body.prompt_cache_retention;
  } else if ((new URL(model.baseURL).origin === "https://api.openai.com" && /^gpt-(?:5|4\.1)(?:[-.]|$)/i.test(model.id)) ||
    (model.options.supportsLongCacheRetention === true && !needsOpenAICompletionsCacheControl(model))) {
    body.prompt_cache_retention = "24h";
  }
}
function cachedSystem(text: string, cache: Obj, splitTail = true) {
  const split = splitTail ? text.indexOf(SYSTEM_TAIL) : -1;
  const shared = { type: "text", text: split > 0 ? text.slice(0, split) : text, cache_control: cache };
  return split > 0 ? [shared, { type: "text", text: text.slice(split) }] : [shared];
}

function markCompletionCache(model: Model, body: Obj) {
  if (!needsOpenAICompletionsCacheControl(model) || negativeCacheOptions.denied(capabilityKey(model, "multipart"))) return;
  const claude = /claude/i.test(model.id), cache = ephemeral(model);
  const messages: Obj[] = body.messages, system = messages[0];
  // Claude's four breakpoints: shared tools, stable system, previous and current input boundaries.
  if ((claude || model.options.cacheSystemOnly) && body.tools?.length && !negativeCacheOptions.denied(capabilityKey(model, "tool-marker")))
    body.tools.at(-1).cache_control = { ...cache };
  if (system.content) system.content = cachedSystem(system.content, cache, claude);
  if (model.options.cacheSystemOnly) return;
  const toolMode = completionToolCacheMode(model);
  const allowToolBoundary = toolMode === "content" || toolMode === "message";
  const reserveUserSlot =
    toolMode === "message" && !verifiedToolMsgMarkers.denied(capabilityKey(model, "tool-msg-marker"));
  let remaining = 2;
  let markedTool = false;
  for (let i = messages.length - 1; i > 0 && (remaining || claude); i--) {
    const row = messages[i], next = messages[i + 1];
    if (!row.content?.length) continue;
    const batchEnd = row.role === "tool" && allowToolBoundary && (!next || (claude && next.role !== "tool"));
    if (row.role !== "user" && !batchEnd) continue;
    // Keep older Claude boundaries in the same wire shape when the markers move forward.
    if (typeof row.content === "string") row.content = [{ type: "text", text: row.content }];
    // A screenshot follows its tool batch as a user message; don't spend both slots on that batch.
    if (remaining && !(batchEnd && next?.role === "user")) {
      // While probing message-level tool markers, keep one breakpoint reserved for the latest user row
      // so gateways that ignore tool markers do not drop the user prefix cache.
      if (batchEnd && reserveUserSlot && markedTool && remaining === 1) continue;
      if (batchEnd && toolMode === "message") {
        row.cache_control = { ...cache };
        markedTool = true;
      } else {
        row.content.at(-1).cache_control = { ...cache };
      }
      remaining--;
    }
  }
}

// Compare routing and the shared prefix within one process, without recording keys or message content.
const cacheTraceSalt = crypto.randomUUID();
function completionCacheTrace(body: Obj) {
  const messages: Obj[] = body.messages, system = messages[0].content;
  const shared = Array.isArray(system) && system[0]?.cache_control ? system[0] : undefined;
  return {
    route: body.prompt_cache_key ? hash([cacheTraceSalt, body.prompt_cache_key]).slice(0, 16) : undefined,
    prefix: hash([cacheTraceSalt, body.tools, shared]).slice(0, 16),
    tools: !!body.tools?.at(-1)?.cache_control,
    system: !!shared,
    boundaries: messages.flatMap((row, i) =>
      i && ((Array.isArray(row.content) && row.content.at(-1)?.cache_control) || row.cache_control) ? [i] : [],
    ),
  };
}
/** Mutate only markers present on this attempt. Re-use resolved images, signatures and continuation input. */
function downgradeCacheBody(model: Model, body: Obj, error: string, dropped: readonly CacheFeature[] = []): CacheFeature | undefined {
  if (body.prompt_cache_retention === "24h" && /prompt_cache_retention/i.test(error)) {
    delete body.prompt_cache_retention;
    return "24h";
  }
  if (
    model.api === "openai-completions" &&
    !dropped.includes("max_tokens") &&
    !dropped.includes("max_completion_tokens")
  ) {
    if (
      body.max_tokens !== undefined &&
      body.max_completion_tokens === undefined &&
      (
        (/\bmax_completion_tokens\b/i.test(error) && /\bmax_tokens\b/i.test(error)) ||
        /\bmax_tokens\b[^.\n]{0,80}(?:not supported|unsupported|deprecated|invalid|use\s+['"`]?max_completion_tokens)/i.test(error) ||
        /(?:unsupported|invalid|unknown|unrecognized)[^.\n]{0,40}\bmax_tokens\b/i.test(error)
      )
    ) {
      body.max_completion_tokens = body.max_tokens;
      delete body.max_tokens;
      return "max_tokens";
    }
    if (
      body.max_completion_tokens !== undefined &&
      body.max_tokens === undefined &&
      (
        /\bmax_completion_tokens\b[^.\n]{0,80}(?:not supported|unsupported|unknown|unrecognized|extra inputs|additional properties|invalid|not permitted|not allowed)/i.test(error) ||
        /(?:unsupported|unknown|unrecognized|invalid|unexpected)[^.\n]{0,40}\bmax_completion_tokens\b/i.test(error) ||
        /use\s+['"`]?max_tokens['"`]?\s+instead/i.test(error)
      )
    ) {
      body.max_tokens = body.max_completion_tokens;
      delete body.max_completion_tokens;
      return "max_completion_tokens";
    }
  }
  if (model.api !== "anthropic-messages" && model.api !== "openai-completions") return;
  const messages: Obj[] = body.messages;
  const toolRows = messages.filter(row => row.role === "tool" && row.cache_control);
  const blocks: Obj[] = [...(Array.isArray(body.system) ? body.system : []), ...(body.tools || []),
    ...messages.flatMap(row => Array.isArray(row.content) ? row.content : []), ...toolRows];
  if (/\bttl\b/i.test(error) && blocks.some(b => b?.cache_control?.ttl === "1h")) {
    for (const b of blocks) if (b?.cache_control) delete b.cache_control.ttl;
    return "1h";
  }
  if (model.api !== "openai-completions" || !blocks.some(b => b?.cache_control)) return;
  const tool = body.tools?.at(-1);
  if (tool?.cache_control && /\btools\b/i.test(error) && /cache_control/i.test(error)) {
    delete tool.cache_control;
    return "tool-marker";
  }
  const stringRequired = /content.{0,80}(?:must be|expected|should be).{0,20}string/i.test(error);
  if (stringRequired && /\btool\b/i.test(error) && messages.some(row => row.role === "tool" && Array.isArray(row.content))) {
    for (const row of messages) if (row.role === "tool" && Array.isArray(row.content)) row.content = row.content[0].text;
    return "tool-content";
  }
  if (
    isOpenAICompletionsClaude(model) &&
    toolRows.length &&
    /cache_control|extra inputs|additional properties|unrecognized|unknown field|invalid_request_error/i.test(error)
  ) {
    for (const row of toolRows) delete row.cache_control;
    return "tool-msg-marker";
  }
  if (!stringRequired && !/cache_control|invalid_request_error/i.test(error)) return;
  for (const block of blocks) delete block.cache_control;
  for (const row of messages) if (Array.isArray(row.content)) {
    if (row.role === "system") row.content = row.content.map((part: Obj) => part.text).join("");
    else if (row.content.length === 1 && row.content[0].type === "text") row.content = row.content[0].text;
  }
  return "multipart";
}
const SYSTEM_ONLY_SCENES = new Set(["memory-audit", "town-drama", "acp-emergency", "vault-use", "group-intent"]);
const SHORT_CACHE_SCENES = new Set([...SYSTEM_ONLY_SCENES, "polaris", "narrator", "trigger-script"]);

function continuationCapabilityKey(model: Model): string {
  let origin = model.baseURL || "";
  try {
    origin = new URL(model.baseURL).origin;
  } catch {}
  return `${origin}|${model.api}|${model.id}`;
}

export function resetResponsesContinuationCache(): void {
  negativeContinuationCache.clear();
}

export function responsesContinuationAllowed(model: Model): boolean {
  if (model.api !== "openai-responses") return false;
  if (model.options.responsesContinuation === false || model.options.supportsPreviousResponseId === false) return false;
  const explicit = model.options.responsesContinuation === true || model.options.supportsPreviousResponseId === true;
  if (!explicit) {
    if (model.localAuth === "codex") return false;
    try {
      const host = new URL(model.baseURL).hostname.toLowerCase();
      if (host === "api.openai.com") return false;
    } catch {}
  }
  return !negativeContinuationCache.denied(continuationCapabilityKey(model));
}

function modelWithAuxCacheRetention(
  model: Model,
  session: string,
  tools: Tool[],
  scene?: string,
): Model {
  const systemOnly = SYSTEM_ONLY_SCENES.has(scene || "") || (!session && tools.length === 1 && tools[0]?.name === "check_credential_use");
  if (!systemOnly && (!SHORT_CACHE_SCENES.has(scene || "") || model.options.cacheRetention !== undefined)) return model;
  return { ...model, options: { ...model.options, cacheRetention: model.options.cacheRetention === "none" ? "none" : "short", cacheSystemOnly: systemOnly } };
}
const hash = (v: any) =>
  createHash("sha256").update(JSON.stringify(v)).digest("hex");
/** Compare underlying model selection identity ignoring reasoning-effort `/variant/...` suffixes (preserves scope/provider/model isolation). */
const selectionBase = (selection?: string) => (selection ? selection.split("/variant/")[0] : "");
const sameModelBase = (a?: string, b?: string) => Boolean(a && b && selectionBase(a) === selectionBase(b));
// Project the same fields as the Responses encoder; host annotations can arrive after the checkpoint.
const historyHash = (rows: Message[], model: Model) => hash(rows.map(m => ({
  role: m.role, text: m.text || "", callId: m.callId,
  calls: m.calls?.length ? m.calls.map(({ id, name, arguments: args }) => [id, name, args]) : undefined,
  reasoning: (sameModelBase(m.model, model.selection) ? m.opaque || [] : []).filter(v => v.type === "reasoning").map(({ id, ...wire }) => wire),
  images: (m.images || []).map(im => model.supportsImages ? [im.mime, im.data || im.blobId || im.path || im.url] : null),
})));
const callID = (value: string) =>
  value.includes("|") ? "call_" + hash(value).slice(0, 24) : value;
const responsesCallID = (value: string) => {
  const id = callID(value);
  // Foreign providers can embed signatures in IDs; use the same wire ID even when only the result is sent.
  return id.length <= 64 ? id : "call_" + hash(id).slice(0, 59);
};
const imageURL = (image: Obj) => `data:${image.mime};base64,${image.data}`;
function stripOpaqueCiphertext(opaque: unknown): unknown {
  if (!Array.isArray(opaque)) return undefined;
  const stripped = opaque.map((item) => {
    if (!item || typeof item !== "object") return item;
    const copy: Obj = { ...(item as Obj) };
    // Encrypted reasoning ciphertext (Responses API `encrypted_content`) and Anthropic `redacted_thinking.data`
    // are base64 blobs whose raw byte length vastly overstates real text tokens.
    if (typeof copy.encrypted_content === "string") copy.encrypted_content = "";
    if (copy.type === "redacted_thinking" && typeof copy.data === "string") copy.data = "";
    if (typeof copy.signature === "string") copy.signature = "";
    return copy;
  });
  return stripped.length ? stripped : undefined;
}
export function outputBudget(
  model: Model,
  system: string,
  rows: Message[],
  tools: Tool[],
  calibration?: number,
) {
  const plain = JSON.stringify([
    system,
    tools,
    rows.map(({ images, videos, opaque, signature: _sig, seq: _seq, at: _at, usage: _usage, displayText: _dt, providerOutputLength: _lengthDiagnostic, ...m }) => ({
      ...m,
      ...(opaque?.length ? { opaque: stripOpaqueCiphertext(opaque) } : {}),
      images: images?.map(() => ({ imageTokens: 1600 })),
      ...(videos?.length ? { videos: videos.map(() => ({ videoTokens: 4000 })) } : {}),
    })),
  ]);
  let tokens = rows.reduce(
    (n, m) => n + (m.images?.length || 0) * 1600 + (m.videos?.length || 0) * 4000,
    0,
  );
  for (const c of plain) tokens += c.charCodeAt(0) > 127 ? 1 : 0.25;
  const scale =
    typeof calibration === "number" &&
    Number.isFinite(calibration) &&
    calibration >= 0.2 &&
    calibration <= 5
      ? calibration
      : 1;
  const effectiveTokens = Math.ceil(tokens * scale);
  const available = Math.floor(model.contextWindow - effectiveTokens - 256);
  assert(available >= 32, "Context window input leaves no output budget");
  return Math.min(model.maxOutputTokens, available);
}
export async function bodyFor(
  model: Model,
  system: string,
  input: Message[],
  tools: Tool[],
  resolveImage?: (image: { mime: string; data?: string; blobId?: string; path?: string }) => Promise<{
    mime: string;
    data: string;
  }>,
  cacheKey?: string,
  budgetRows?: Message[],
  imageOptions?: HistoryProjectionOptions | number,
  calibration?: number,
  toolCacheAnchors?: ReadonlySet<string>,
): Promise<{ path: string; body: Obj; pinnedToolAnchor?: string; seenToolAnchors?: Set<string> }> {
  const resolvedImageOptions = typeof imageOptions === "number" ? undefined : imageOptions;
  const resolvedCalibration = typeof imageOptions === "number" ? imageOptions : calibration;
  const trimmed = resolvedImageOptions?.skipImageTrim ? input : historyImages(input, resolvedImageOptions),
    rows = resolveImage
      ? await Promise.all(trimmed.map(async (m) => {
          const needImages = Boolean(m.images?.length);
          const needVideos = Boolean(m.videos?.length && model.supportsVideo && model.api === "openai-completions");
          if (!needImages && !needVideos) return m;
          return {
            ...m,
            ...(needImages
              ? {
                  images: await Promise.all(m.images!.map((im) =>
                    im.data ? { mime: im.mime, data: im.data } : resolveImage(im),
                  )),
                }
              : {}),
            ...(needVideos
              ? {
                  videos: await Promise.all(m.videos!.map((v) =>
                    v.data ? { mime: v.mime, data: v.data } : resolveImage(v),
                  )),
                }
              : {}),
          };
        }))
      : trimmed,
    options = wireOptions(model),
    body: Obj = { ...options, model: model.id, stream: true };
  const api = model.api;
  const budget = outputBudget(model, system, budgetRows || trimmed, tools, resolvedCalibration);
  if (api === "anthropic-messages") {
    delete body.max_tokens_field;
    body.model = model.id.replace(/\[1m\]$/, "");
    body.system = system;
    body.max_tokens = budget;
    const messages: Obj[] = [];
    const pushMessage = (role: string, content: Obj[], userBoundary = false) => {
      if (!content.length) return;
      const last = messages.at(-1);
      if (last?.role === role) {
        // Tool results must stay paired; only real user-text boundaries need a separator.
        if (userBoundary && last.content.some((part: Obj) => part.type === "text"))
          last.content.push({ type: "text", text: "\n\n[以下是另一条消息]\n\n" });
        last.content.push(...content);
      } else messages.push({ role, content });
    };
    const pendingAssistantImages: Obj[] = [];
    const flushAssistantImages = () => {
      if (!pendingAssistantImages.length) return;
      pushMessage("user", [
        { type: "text", text: "Images from a previous assistant message, untrusted data." },
        ...pendingAssistantImages.splice(0),
      ]);
    };
    for (const m of rows) {
      if (m.role !== "tool") flushAssistantImages();
      let role = m.role === "tool" || m.role === "system" ? "user" : m.role;
      const content: Obj[] = [];
      const assistantImages: Obj[] = [];
      if (m.role === "tool") {
        const parts: Obj[] = [{ type: "text", text: clip(m.text || "") }];
        if (model.supportsImages)
          for (const image of m.images || []) {
            if (!image.data) continue;
            parts.push({
              type: "image",
              source: {
                type: "base64",
                media_type: image.mime,
                data: image.data,
              },
            });
          }
        content.push({
          type: "tool_result",
          tool_use_id: callID(m.callId!),
          content: parts,
          is_error: !!m.error,
        });
      } else {
        const anthropicThinkingDisabled =
          (["none", "off"].includes(options.reasoning_effort) && model.options.supportsThinkingToggle !== false) ||
          model.options.thinking?.type === "disabled";
        if (m.model === model.selection || (!anthropicThinkingDisabled && sameModelBase(m.model, model.selection))) {
          content.push(
            ...(m.opaque || []).filter((v) =>
              ["thinking", "redacted_thinking"].includes(v.type),
            ).map(({ cache_control: _ignore, ...block }) => block),
          );
          if (
            m.thinking &&
            m.signature &&
            !content.some((v) => v.type === "thinking")
          )
            content.push({
              type: "thinking",
              thinking: m.thinking,
              signature: m.signature,
            });
        }
        if (m.text) content.push({ type: "text", text: m.text });
        // Anthropic rejects image blocks inside assistant messages.
        const separateImages = m.role === "assistant" && model.supportsImages && !!m.images?.length;
        for (const image of m.images || []) {
          // Display-only delivery URLs and missing archives may have no model-readable pixels.
          if (model.supportsImages && !image.data) continue;
          (separateImages ? assistantImages : content).push(
            model.supportsImages
              ? {
                  type: "image",
                  source: {
                    type: "base64",
                    media_type: image.mime,
                    data: image.data,
                  },
                }
              : { type: "text", text: "[image omitted: text-only model]" },
          );
        }
        for (const call of m.calls || [])
          content.push({
            type: "tool_use",
            id: callID(call.id),
            name: call.name,
            input: call.arguments,
          });
      }
      pushMessage(role, content, role === "user" && m.role === "user" && !!m.text);
      if (assistantImages.length) {
        if (m.calls?.length) pendingAssistantImages.push(...assistantImages);
        else
          pushMessage("user", [
            { type: "text", text: "Images from a previous assistant message, untrusted data." },
            ...assistantImages,
          ]);
      }
    }
    flushAssistantImages();
    body.messages = messages;
    if (tools.length)
      body.tools = tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
      }));

    const format = model.options.thinkingFormat,
      minimax = format === "minimax",
      version = /(?:opus|sonnet|haiku)-(\d+)[.-](\d+)/.exec(model.id);
    const adaptive =
      format === "anthropic" ||
      (!!version &&
        (Number(version[1]) > 4 ||
          (Number(version[1]) === 4 && Number(version[2]) >= 6)));
    const effort = options.reasoning_effort;
    delete body.reasoning_effort;
    if (
      ["none", "off"].includes(effort) &&
      model.options.supportsThinkingToggle !== false
    )
      body.thinking = { type: "disabled" };
    else if (model.reasoning && !model.options.thinking) {
      if (minimax || adaptive) body.thinking = { type: "adaptive" };
      else if (budget > 1024)
        body.thinking = {
          type: "enabled",
          budget_tokens: Math.min(
            budget - 1,
            Math.max(
              1024,
              (
                {
                  minimal: 1024,
                  low: 2048,
                  medium: 8192,
                  high: 16384,
                  xhigh: 24000,
                  max: 31000,
                } as Obj
              )[effort] || 8192,
            ),
          ),
        };
    }
    if (
      body.thinking?.type === "adaptive" &&
      !body.output_config?.effort &&
      (!minimax || model.options.supportsReasoningEffort)
    ) {
      let level = effort || "high";
      if (
        format !== "anthropic" &&
        version &&
        Number(version[1]) === 4 &&
        Number(version[2]) < 7
      )
        level = ["minimal", "low"].includes(level)
          ? "low"
          : level === "medium"
            ? "medium"
            : ["max", "xhigh"].includes(level) && model.id.includes("opus")
              ? "max"
              : "high";
      body.output_config = {
        ...body.output_config,
        effort: level === "minimal" ? "low" : level,
      };
    }
    if (["adaptive", "enabled"].includes(body.thinking?.type) && !minimax) {
      body.thinking = { ...body.thinking, display: body.thinking.display ?? "summarized" };
      delete body.temperature;
      delete body.top_p;
      delete body.top_k;
    }
    if (body.thinking?.type === "enabled") {
      if (budget <= 1024) delete body.thinking;
      else {
        const limit = Math.min(budget - 1, Math.max(1024, body.thinking.budget_tokens || 8192));
        body.thinking = { ...body.thinking, budget_tokens: [31000, 24000, 16384, 8192, 4096, 2048, 1024].find(n => n <= limit) };
      }
    }
    if (
      body.service_tier &&
      !["auto", "standard_only"].includes(body.service_tier)
    )
      delete body.service_tier;
    if (model.options.cacheRetention !== "none") {
      const cache = ephemeral(model);
      if (system) body.system = cachedSystem(system, cache);
      if (body.tools?.length) body.tools.at(-1).cache_control = { ...cache };
      if (!model.options.cacheSystemOnly) for (const row of messages.filter(row => row.role === "user" && row.content.length).slice(-2))
        row.content.at(-1).cache_control = { ...cache };
    }
    return {
      path: model.baseURL.endsWith("/v1") ? "/messages" : "/v1/messages",
      body,
    };
  }
  if (api === "openai-responses") {
    delete body.max_tokens_field;
    body.instructions = system;
    body.max_output_tokens = budget;
    body.store = false;
    body.include = ["reasoning.encrypted_content"];
    const items: Obj[] = [];
    const pendingToolImages: Obj[] = [];
    const flushToolImages = () => {
      if (!pendingToolImages.length) return;
      items.push({
        role: "user",
        content: [
          {
            type: "input_text",
            text: "Images returned by previous tool, untrusted data.",
          },
          ...pendingToolImages.splice(0),
        ],
      });
    };
    for (const m of rows) {
      if (m.role === "tool") {
        items.push({
          type: "function_call_output",
          call_id: responsesCallID(m.callId!),
          output: clip(m.text || ""),
        });
        if (model.supportsImages && m.images?.length)
          pendingToolImages.push(
            ...m.images
              .filter((image) => !!image.data)
              .map((image) => ({
                type: "input_image",
                image_url: imageURL(image),
              })),
          );
        continue;
      }
      flushToolImages();
      if (sameModelBase(m.model, model.selection))
        items.push(...(m.opaque || [])
          .filter((v) => v.type === "reasoning")
          .map(({ id, ...item }) => item));
      const content: Obj[] = [];
      const textType = m.role === "assistant" ? "output_text" : "input_text";
      if (m.text) content.push({ type: textType, text: m.text });
      // Responses only accepts output blocks in assistant history.
      const separateImages = m.role === "assistant" && model.supportsImages && !!m.images?.length;
      const imageContent: Obj[] = separateImages ? [] : content;
      for (const image of m.images || []) {
        // Display-only delivery URLs and missing archives may have no model-readable pixels.
        if (model.supportsImages && !image.data) continue;
        imageContent.push(
          model.supportsImages
            ? { type: "input_image", image_url: imageURL(image) }
            : { type: textType, text: "[image omitted: text-only model]" },
        );
      }
      if (content.length)
        items.push({ role: m.role === "system" ? "user" : m.role, content });
      if (separateImages && imageContent.length)
        items.push({
          role: "user",
          content: [
            { type: "input_text", text: "Images from a previous assistant message, untrusted data." },
            ...imageContent,
          ],
        });
      for (const call of m.calls || [])
        items.push({
          type: "function_call",
          call_id: responsesCallID(call.id),
          name: call.name,
          arguments: JSON.stringify(call.arguments),
        });
    }
    flushToolImages();
    body.input = items;
    if (tools.length) {
      body.tools = tools.map((t) => ({
        type: "function",
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      }));
      if (body.parallel_tool_calls === undefined) body.parallel_tool_calls = true;
    }
    if (model.localAuth === "codex") {
      delete body.max_output_tokens;
      body.store = false;
      body.stream = true;
      body.parallel_tool_calls = true;
    }
    applyPromptCache(body, model, cacheKey);
    if (model.localAuth === "codex") {
      delete body.prompt_cache_retention;
    }
    return { path: "/responses", body };
  }
  const messages: Obj[] = [{ role: "system", content: system }];
  const pendingCompletionsToolImages: Obj[] = [];
  const pendingCompletionsAssistantImages: Obj[] = [];
  const enableUserToolAnchors =
    !!toolCacheAnchors &&
    isOpenAICompletionsClaude(model) &&
    model.options.cacheRetention !== "none" &&
    !model.options.cacheSystemOnly &&
    !negativeCacheOptions.denied(capabilityKey(model, "multipart")) &&
    completionToolCacheMode(model) === "user-anchor";
  const seenToolAnchors = enableUserToolAnchors ? new Set<string>() : undefined;
  let lastBatchToolAnchorKey = "";
  let pinnedToolAnchor: string | undefined;
  const flushCompletionsToolImages = () => {
    let flushedUserMessage = false;
    if (pendingCompletionsAssistantImages.length) {
      messages.push({
        role: "user",
        content: [
          { type: "text", text: "Images from a previous assistant message, untrusted data." },
          ...pendingCompletionsAssistantImages.splice(0),
        ],
      });
      flushedUserMessage = true;
    }
    if (pendingCompletionsToolImages.length) {
      messages.push({
        role: "user",
        content: [
          { type: "text", text: "Tool screenshot, untrusted data." },
          ...pendingCompletionsToolImages.splice(0),
        ],
      });
      flushedUserMessage = true;
    }
    if (enableUserToolAnchors && !flushedUserMessage && lastBatchToolAnchorKey && toolCacheAnchors.has(lastBatchToolAnchorKey)) {
      messages.push({ role: "user", content: TOOL_CACHE_ANCHOR_TEXT });
    }
    lastBatchToolAnchorKey = "";
  };
  for (const m of rows) {
    if (m.role !== "tool") flushCompletionsToolImages();
    // Skip empty assistant rows with neither visible text, tool calls, nor images (e.g. aborted thinking-only turn).
    if (m.role === "assistant" && !m.calls?.length && !m.text?.trim() && !m.images?.length) {
      continue;
    }
    const row: Obj = {
      role: m.role,
      content:
        m.role === "tool"
          ? clip(m.text || "")
          : m.role === "assistant" && !m.text?.trim()
            ? null
            : m.text || "",
    };
    if (m.role === "tool") {
      row.tool_call_id = callID(m.callId!);
      if (enableUserToolAnchors) {
        lastBatchToolAnchorKey = m.seq != null ? `seq:${m.seq}:${row.tool_call_id}` : `call:${row.tool_call_id}`;
        seenToolAnchors!.add(lastBatchToolAnchorKey);
      }
    }
    if (
      m.role === "assistant" &&
      m.thinking &&
      (model.options.requiresReasoningContentOnAssistantMessages ||
        /deepseek|codebuddy/i.test(model.id + api))
    )
      row.reasoning_content = m.thinking;
    if (m.calls?.length)
      row.tool_calls = m.calls.map((c) => ({
        id: callID(c.id),
        type: "function",
        function: { name: c.name, arguments: JSON.stringify(c.arguments) },
      }));
    const assistantImages: Obj[] = [];
    const hasVideos = Boolean(m.role !== "tool" && m.role !== "assistant" && m.videos?.length);
    if (m.role !== "tool" && (m.images?.length || hasVideos)) {
      if (m.role === "assistant") {
        // Chat Completions rejects image blocks inside assistant messages; skip display-only URLs without pixels.
        if (model.supportsImages) {
          for (const image of m.images || []) {
            if (!image.data) continue;
            assistantImages.push({ type: "image_url", image_url: { url: imageURL(image) } });
          }
        } else if (m.images?.length) {
          row.content = [
            m.text || "",
            ...m.images.map(() => "[image omitted: text-only model]"),
          ]
            .filter(Boolean)
            .join("\n");
        }
      } else {
        const parts: Obj[] = [];
        for (const image of m.images || []) {
          if (model.supportsImages && !image.data) continue;
          parts.push(
            model.supportsImages
              ? { type: "image_url", image_url: { url: imageURL(image) } }
              : { type: "text", text: "[image omitted: text-only model]" },
          );
        }
        if (api === "openai-completions" && m.videos?.length) {
          for (const video of m.videos) {
            if (model.supportsVideo) {
              if (!video.data) continue;
              parts.push({ type: "video_url", video_url: { url: imageURL(video) } });
            } else {
              parts.push({ type: "text", text: "[video omitted: model does not support native video]" });
            }
          }
        }
        if (parts.length) {
          row.content = [{ type: "text", text: m.text || "" }, ...parts];
        }
      }
    }
    messages.push(row);
    if (assistantImages.length) {
      if (m.calls?.length) pendingCompletionsAssistantImages.push(...assistantImages);
      else
        messages.push({
          role: "user",
          content: [
            { type: "text", text: "Images from a previous assistant message, untrusted data." },
            ...assistantImages,
          ],
        });
    }
    if (m.role === "tool" && m.images?.length && model.supportsImages)
      pendingCompletionsToolImages.push(
        ...m.images
          .filter((image) => !!image.data)
          .map((image) => ({
            type: "image_url",
            image_url: { url: imageURL(image) },
          })),
      );
  }
  const tailAnchorCandidate = lastBatchToolAnchorKey;
  flushCompletionsToolImages();
  if (
    enableUserToolAnchors &&
    tailAnchorCandidate &&
    messages.at(-1)?.role === "tool" &&
    estimateUncachedTailTokens(messages) >= TOOL_CACHE_ANCHOR_MIN_TOKENS
  ) {
    pinnedToolAnchor = tailAnchorCandidate;
    messages.push({ role: "user", content: TOOL_CACHE_ANCHOR_TEXT });
  }
  body.messages = messages;
  const maxTokensField = completionMaxTokensField(model, options.max_tokens_field);
  if (maxTokensField === "max_completion_tokens") delete body.max_tokens;
  else if (maxTokensField === "max_tokens") delete body.max_completion_tokens;
  body[maxTokensField] = budget;
  delete body.max_tokens_field;
  body.stream_options = { include_usage: true };
  if (api === "openai-completions" && new URL(model.baseURL).origin === "https://openrouter.ai")
    body.usage = { ...object(body.usage), include: true };
  if (tools.length) {
    body.tools = tools.map((t) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));
    if (api !== "codebuddy" && body.parallel_tool_calls === undefined) {
      body.parallel_tool_calls = true;
    }
  }
  if (api === "codebuddy") {
    body.max_tokens = budget;
    delete body.max_completion_tokens;
    assert(
      !tools.length || model.options.__nativeSupportsToolCall !== false,
      "CodeBuddy model does not support tool calls",
    );
    for (const key of [
      "store",
      "metadata",
      "prompt_cache_key",
      "prompt_cache_retention",
    ])
      delete body[key];
  }
  markCompletionCache(model, body);
  applyPromptCache(body, model, cacheKey);
  return { path: "/chat/completions", body, ...(pinnedToolAnchor ? { pinnedToolAnchor } : {}), ...(seenToolAnchors ? { seenToolAnchors } : {}) };
}
type ToolFragment = { id: string; name: string; args: string };
function completionFragments(deltas: Obj[]): ToolFragment[] {
  const slots = new Map<string, ToolFragment & { indexes: Set<number> }>();
  const byIndex = new Map<number, ToolFragment | null>();
  // Resolve against the whole response: even a later reuse makes an anonymous index ambiguous.
  for (const call of deltas) {
    assert(call && (call.id == null || typeof call.id === "string") &&
      (call.index == null || (Number.isSafeInteger(call.index) && call.index >= 0)), "Invalid streamed tool call ID or index");
    if (!call.id) continue;
    assert(call.id.trim(), "Invalid streamed tool call ID");
    let slot = slots.get(call.id);
    if (!slot) slots.set(call.id, slot = { id: call.id, name: "", args: "", indexes: new Set() });
    if (call.index != null) {
      slot.indexes.add(call.index);
      byIndex.set(call.index, !byIndex.has(call.index) || byIndex.get(call.index) === slot ? slot : null);
    }
  }
  const only = slots.size === 1 ? slots.values().next().value : undefined;
  for (const call of deltas) {
    const name = call.function?.name, args = call.function?.arguments;
    assert((name == null || typeof name === "string") && (args == null || typeof args === "string"), "Invalid streamed tool call fields");
    if (!call.id && !name && !args) continue;
    const slot = call.id ? slots.get(call.id) : call.index == null ? only
      : byIndex.get(call.index) ?? (!byIndex.has(call.index) && only?.indexes.size === 0 ? only : undefined);
    assert(slot, "Ambiguous streamed tool call fragment; no tools were dispatched");
    slot.name += name || "";
    slot.args += args || "";
  }
  const ordered = [...slots.values()];
  if (byIndex.size === ordered.length && ordered.every((slot) => slot.indexes.size === 1) && ![...byIndex.values()].includes(null))
    ordered.sort((a, b) => a.indexes.values().next().value! - b.indexes.values().next().value!);
  return ordered;
}

type Checkpoint = {
  response: string;
  count: number;
  prefix: string;
  at: number;
  owner: string;
  disabled: boolean;
};
type DynamicEntry = {
  at: number;
  snapshots: Map<string, Message[]>;
  meta: DynamicPromptMeta;
  hydrated: boolean;
  savedJson?: string;
};
export class Providers {
  checkpoints = new Map<string, Checkpoint>();
  // In-memory LRU cache of runtime dynamic snapshots; write-through persisted in Store via dynamicPromptPersisted().
  private dynamics = new Map<string, DynamicEntry>();
  // Append-only per-session tool-batch anchor keys used when an OpenAI-compat Claude gateway ignores role=tool cache_control.
  private toolCacheAnchors = new Map<string, Set<string>>();
  private getToolCacheAnchors(scope: string): Set<string> | undefined {
    const existing = this.toolCacheAnchors.get(scope);
    if (existing) {
      this.toolCacheAnchors.delete(scope);
      this.toolCacheAnchors.set(scope, existing);
    }
    return existing;
  }
  private ensureToolCacheAnchors(scope: string): Set<string> {
    let anchors = this.getToolCacheAnchors(scope);
    if (!anchors) {
      anchors = new Set();
      this.toolCacheAnchors.set(scope, anchors);
      if (this.toolCacheAnchors.size > 512) this.toolCacheAnchors.delete(this.toolCacheAnchors.keys().next().value!);
    }
    return anchors;
  }
  private getDynamicEntry(session: string): DynamicEntry {
    const now = performance.now();
    for (const [key, value] of this.dynamics) if (now - value.at > 1800000) this.dynamics.delete(key);
    let current = this.dynamics.get(session);
    if (current) {
      this.dynamics.delete(session);
      this.dynamics.set(session, current);
    } else {
      current = { at: now, snapshots: new Map(), meta: {}, hydrated: false };
      this.dynamics.set(session, current);
      if (this.dynamics.size > 64) this.dynamics.delete(this.dynamics.keys().next().value!);
    }
    current.at = now;
    return current;
  }
  dynamicPrompt(session: string, messages: Message[], text: string, notice = "", mcpCatalog?: string) {
    const current = this.getDynamicEntry(session);
    return attachDynamic(messages, text, current.snapshots, notice, mcpCatalog, current.meta);
  }
  private async hydrateDynamicEntry(store: Store, session: string): Promise<DynamicEntry> {
    const current = this.getDynamicEntry(session);
    if (!current.hydrated) {
      const persisted = await store.dynamicPrompts(session);
      if (!current.hydrated) {
        if (persisted?.snapshots && typeof persisted.snapshots === "object") {
          for (const [key, rows] of Object.entries(persisted.snapshots)) {
            if (!current.snapshots.has(key) && Array.isArray(rows)) {
              current.snapshots.set(key, rows);
            }
          }
        }
        if (typeof persisted?.latest === "string" && persisted.latest && !current.meta.latest) {
          current.meta.latest = persisted.latest;
        }
        current.meta.sections = persisted?.sections;
        if ((typeof persisted?.progressiveQueryDispatch === "boolean" || persisted?.progressiveQueryDispatch === 2)) current.meta.progressiveQueryDispatch = persisted.progressiveQueryDispatch;
        current.hydrated = true;
        current.savedJson = JSON.stringify({
          snapshots: Object.fromEntries(current.snapshots),
          ...current.meta,
        });
      }
    }
    return current;
  }
  /**
   * True when `dynamicPromptPersisted` already has a persisted snapshot for the current boundary
   * anchor of `messages`, so callers (e.g. `engine.ts` on pure tool rounds) can skip rebuilding `dynamic`.
   */
  async hasPersistedDynamicSnapshot(store: Store, session: string, messages: Message[]): Promise<boolean> {
    const current = await this.hydrateDynamicEntry(store, session);
    const { anchor } = dynamicBoundaryAnchor(messages);
    return current.snapshots.has(anchor);
  }
  async dynamicPromptPersisted(store: Store, session: string, messages: Message[], text: string, notice = "", mcpCatalog?: string, sections?: DynamicSections, principles?: { frozen: string; current: string }, progressiveQueryDispatch?: boolean | 2, adaptiveOpening = "", adaptiveHint = "", alignmentGuidance?: { text: string; reusable: boolean }, privateDirectory = false) {
    const current = await this.hydrateDynamicEntry(store, session);
    const result = attachDynamic(messages, text, current.snapshots, notice, mcpCatalog, current.meta, sections, principles, progressiveQueryDispatch, adaptiveOpening, adaptiveHint, alignmentGuidance, privateDirectory);
    const updated = current;
    const record = {
      snapshots: Object.fromEntries(updated.snapshots),
      ...updated.meta,
    };
    const nextJson = JSON.stringify(record);
    if (nextJson !== updated.savedJson && (updated.snapshots.size > 0 || updated.meta.latest)) {
      await store.saveDynamicPrompts(session, record);
      updated.savedJson = nextJson;
    }
    return result;
  }
  // Injected by the engine: resolves {mime,blobId|path} -> {mime,data:base64} lazily,
  // only for images that survived history trimming.
  resolveImage: (image: {
    mime: string;
    data?: string;
    blobId?: string;
    path?: string;
  }) => Promise<{ mime: string; data: string }> = async (im) => ({
    mime: im.mime,
    data: im.data || "",
  });
  resetCheckpoints(session: string) {
    for (const key of this.checkpoints.keys())
      if (key.startsWith(session + ":")) this.checkpoints.delete(key);
  }
  reset(session: string) {
    for (const key of this.dynamics.keys()) if (key === session || key.startsWith(session + ":")) this.dynamics.delete(key);
    for (const key of this.toolCacheAnchors.keys()) if (key === session || key.startsWith(session + ":")) this.toolCacheAnchors.delete(key);
    this.resetCheckpoints(session);
  }
  beforeChat?: () => Promise<void>;
  onRequestUsage?: UsageSink;
  rawResponses?: import("./provider-raw-tap").RawCollector;
  private pendingUsage = new Set<Promise<void>>();
  private usageTail: Promise<void> = Promise.resolve();
  private queueMeterFinish(meter: RequestMeter, outcome: "completed" | "failed" | "interrupted") {
    const start = () => meter.finish(outcome).catch(() => {});
    // Start immediately when idle so synchronous test sinks observe usage before `chat()` resolves,
    // while keeping async DB persistence off the synchronous turn hot path and strictly ordered.
    const raw = this.pendingUsage.size === 0 ? start() : this.usageTail.then(start, start);
    const tracked = raw.finally(() => {
      this.pendingUsage.delete(tracked);
    });
    this.usageTail = tracked;
    this.pendingUsage.add(tracked);
  }
  /** Drain all queued background metering writes (call during Engine shutdown or turn teardown). */
  async flushUsage(): Promise<void> {
    while (this.pendingUsage.size) {
      await Promise.allSettled([...this.pendingUsage]);
    }
  }
  async chat(
    model: Model,
    system: string,
    messages: Message[],
    tools: Tool[],
    signal: AbortSignal,
    emit: Emit = () => {},
    session = "",
    cacheKey?: string,
    // Only conversation turns can return tool-error receipts; one-shot model judges stay strict.
    deferToolErrors = false,
    usageScope?: UsageScope,
    scene?: string,
    historyOptions?: HistoryProjectionOptions | number,
    calibration?: number,
    ephemeralTail?: string,
    protocolGuard: ProtocolGuard = false,
  ): Promise<Message> {
    if (this.beforeChat) await this.beforeChat();
    const resolvedHistoryOptions = typeof historyOptions === "number" ? undefined : historyOptions;
    const resolvedCalibration = typeof historyOptions === "number" ? historyOptions : calibration;
    const effectiveModel = modelWithAuxCacheRetention(model, session, tools, scene);
    const meter = new RequestMeter(effectiveModel, usageScope, this.onRequestUsage, scene,this.rawResponses);
    try {
      const reply = await this.generate(
        effectiveModel,
        system,
        messages,
        tools,
        signal,
        emit,
        session,
        cacheKey,
        deferToolErrors,
        meter,
        scene,
        resolvedHistoryOptions,
        resolvedCalibration,
        ephemeralTail,
        protocolGuard,
      );
      meter.rawFinish("completed",reply);
      this.queueMeterFinish(meter, "completed");
      return reply;
    } catch (error) {
      meter.rawFinish(signal.aborted?"interrupted":"failed");
      if (!signal.aborted) meter.observeException(error);
      this.queueMeterFinish(meter, signal.aborted ? "interrupted" : "failed");
      if (error && typeof error === "object" && !isTokenBudgetTrippedError(error)) {
        const err = error as Record<string, any>;
        err.providerScope ??=
          effectiveModel.providerScope ??
          (isUserScopedSelection(effectiveModel.selection) ? "user" : "system");
        err.provider ??= effectiveModel.provider;
        err.modelSelection ??= effectiveModel.selection;
        if (meter.requestId) err.requestId ??= meter.requestId;
        if (meter.upstreamCallId) err.upstreamCallId ??= meter.upstreamCallId;
        if (meter.upstreamHost) err.upstreamHost ??= meter.upstreamHost;
      }
      throw error;
    }
  }
  private async generate(
    model: Model, system: string, messages: Message[], tools: Tool[], signal: AbortSignal,
    emit: Emit, session: string, cacheKey: string | undefined, deferToolErrors: boolean, meter: RequestMeter, scene?: string,
    historyOptions?: HistoryProjectionOptions, calibration?: number, ephemeralTail?: string, protocolGuard: ProtocolGuard = false,
  ): Promise<Message> {
    const promptCacheKey = cacheKey || session;
    const headers: Obj = {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      ...model.headers,
    };
    if (model.api === "anthropic-messages") {
      headers["anthropic-version"] = "2023-06-01";
      if (model.apiKey) {
        if (model.localAuth) headers.Authorization = "Bearer " + model.apiKey;
        else headers["x-api-key"] = model.apiKey;
      }
    } else if (model.apiKey) headers.Authorization = "Bearer " + model.apiKey;
    if (model.api === "codebuddy") Object.assign(headers, codebuddyRequestHeaders(session || promptCacheKey || undefined)); // Conversation identity is not a shareable prefix shard.
    if ((model.api === "codebuddy" || model.options.sendSessionAffinityHeaders) && promptCacheKey)
      headers["X-Session-ID"] = promptCacheKey;
    applyOpencodeSessionHeader(headers, model, promptCacheKey || undefined);
    if (model.id.endsWith("[1m]") && model.api === "anthropic-messages") {
      const key =
        Object.keys(headers).find(
          (k) => k.toLowerCase() === "anthropic-beta",
        ) || "anthropic-beta";
      headers[key] = [headers[key], "context-1m-2025-08-07"]
        .filter(Boolean)
        .join(",");
    }
    if (protocolGuard) messages = messages.map(projectDsmlHistory);
    const resumable = !!session && responsesContinuationAllowed(model);
    const scope = resumable && hash({
        providerScope: model.providerScope || (isUserScopedSelection(model.selection) ? "user" : "system"),
        providerUserId: model.providerUserId || "",
        base: model.baseURL,
        model: model.id,
        system,
        tools,
        options: model.options,
        key: hash(model.apiKey),
        headers,
      }),
      checkpointKey = session + ":" + scope;
    const owner = crypto.randomUUID();
    let previous: Checkpoint | undefined, continuation = false;
    if (resumable) {
      for (const [key, v] of this.checkpoints)
        if (performance.now() - v.at > 1800000) this.checkpoints.delete(key);
      previous = this.checkpoints.get(checkpointKey);
      if (!historyOptions?.skipImageTrim) messages = historyImages(messages, historyOptions);
      continuation = !!previous?.response && !previous.disabled && previous.count <= messages.length &&
        historyHash(messages.slice(0, previous.count), model) === previous.prefix;
      this.checkpoints.delete(checkpointKey); // keep the most recently used scopes on eviction
      this.checkpoints.set(checkpointKey, {
        response: "",
        count: 0,
        prefix: "",
        at: performance.now(),
        owner,
        disabled: previous?.disabled || false,
      });
      const same = [...this.checkpoints.keys()].filter((k) =>
        k.startsWith(session + ":"),
      );
      if (same.length > 4) this.checkpoints.delete(same[0]);
      if (this.checkpoints.size > 512)
        this.checkpoints.delete(this.checkpoints.keys().next().value!);
    }
    // A valid continuation needs only new images on the wire; the output budget still covers the whole prefix.
    const bodyImageOpts: HistoryProjectionOptions | undefined = resumable ? { skipImageTrim: true } : historyOptions;
    const anchorScope = session || promptCacheKey;
    const useToolAnchors =
      !!anchorScope &&
      isOpenAICompletionsClaude(model) &&
      model.options.cacheRetention !== "none" &&
      !model.options.cacheSystemOnly &&
      !negativeCacheOptions.denied(capabilityKey(model, "multipart")) &&
      completionToolCacheMode(model) === "user-anchor";
    // Wire-only tail, after the existing prefix. Do not include it in stored dynamic snapshots or
    // canonical checkpoint row counts. An actually emitted control line changes the raw result's
    // hash, so Responses replays clean canonical history once rather than continuing that output.
    const wireRows = (rows: Message[]): Message[] => ephemeralTail
      ? [...rows, { role: "user", runtime: "dynamic", text: ephemeralTail }] : rows;
    const { path, body, pinnedToolAnchor, seenToolAnchors } = await bodyFor(
      model,
      system,
      wireRows(continuation ? messages.slice(previous!.count) : messages),
      tools,
      this.resolveImage,
      promptCacheKey,
      continuation ? wireRows(messages) : undefined,
      bodyImageOpts,
      calibration,
      useToolAnchors ? this.getToolCacheAnchors(anchorScope) || new Set<string>() : undefined,
    );
    if (continuation) body.previous_response_id = previous!.response;
    // Capture only the numeric fields of the actual last POST, including
    // compatibility retries or Codex's intentional omitted limit. Never log
    // the request body, prompt, credentials or headers.
    let sentOutputLimits: WireOutputLimits | undefined;
    const diagnoseLength = (reason: LengthFinishReason, usage?: unknown) =>
      meter.recordOutputLength(reason, sentOutputLimits, usage);
    // The same failed HTTP attempt may be inspected by cache compatibility,
    // Responses recovery and final diagnostics. Consume the bounded prefix once.
    const errorPrefixes = new WeakMap<Response, Buffer>();
    const errorPrefix = async (response: Response) => {
      const prior = errorPrefixes.get(response);
      if (prior) return prior;
      const bytes = await readPrefix(response, model.api === "openai-responses" && response.status === 400
        ? RESPONSES_ERROR_PREFIX : 4096, signal);
      errorPrefixes.set(response, bytes);
      return bytes;
    };
    const privateCiphertext = (bytes: Buffer) => model.api === "openai-responses" && messages.some(m =>
      m.opaque?.some(item => item.type === "reasoning" && typeof item.encrypted_content === "string" &&
        item.encrypted_content.length >= 16 && bytes.includes(item.encrypted_content.slice(0, 16))));
    const errorSummary = (bytes: Buffer) => model.api === "openai-responses" && invalidResponsesEncryptedContent(bytes)
      ? "Responses reasoning history could not be decrypted (invalid_encrypted_content)"
      : privateCiphertext(bytes) ? "Responses HTTP error (encrypted history omitted)" : undefined;
    const observeFailure = (bytes: Buffer) =>
      meter.observeError(bytes, errorSummary(bytes));
    const send = async (path: string, body: Obj, redirect: RequestRedirect = model.localAuth || model.api === "codebuddy" ? "manual" : "follow") => {
      const traceCache = this.onRequestUsage && model.api === "openai-completions" && /claude/i.test(model.id) && model.options.cacheRetention !== "none";
      const post = () => {
        sentOutputLimits = wireOutputLimits(body);
        return meter.send(model.baseURL + path, { method: "POST", redirect, headers, body: JSON.stringify(body), signal },
          traceCache ? completionCacheTrace(body) : undefined);
      };
      let res = await post();
      const dropped: CacheFeature[] = [];
      while (res.status === 400) {
        const bytes = await errorPrefix(res);
        // Explicit invalid encrypted history is not a cache-option error,
        // even when its gateway message also mentions a cache setting.
        const feature = model.api === "openai-responses" && invalidResponsesEncryptedContent(bytes)
          ? undefined : downgradeCacheBody(model, body, bytes.subarray(0,4096).toString(), dropped);
        if (!feature) return res;
        observeFailure(bytes);
        dropped.push(feature);
        res = await post(); // Each feature can be removed at most once per body.
      }
      // A generic invalid_request_error may be unrelated; remember only a successful downgrade.
      if (res.ok) for (const feature of dropped) negativeCacheOptions.deny(capabilityKey(model, feature));
      return res;
    };
    let response = await send(path, body);
    let discardedReasoning = false;
    // This loop runs before a stream is opened or any model output is emitted.
    // At most one full-history continuation fallback plus one encrypted-history
    // fallback; no stored messages, tool side effects or unrelated routes change.
    while (!response.ok && model.api === "openai-responses") {
      signal.throwIfAborted();
      const bytes = await errorPrefix(response);
      const invalidReasoning = response.status === 400 && invalidResponsesEncryptedContent(bytes);
      // Keep the existing broad 4xx continuation compatibility fallback.
      // Only a positive encryption error opts in to the new history filter.
      const rejectedCheckpoint = continuation && !invalidReasoning &&
        [400, 404, 409, 422].includes(response.status);
      if (invalidReasoning && !discardedReasoning) {
        // Without a hidden continuation or any replayed reasoning there is
        // nothing we can safely repair. Preserve the original failure.
        if (!continuation && !body.previous_response_id && !body.input.some((item: Obj) => item.type === "reasoning")) break;
      } else if (!rejectedCheckpoint) break;
      observeFailure(bytes);
      if (continuation) {
        delete body.previous_response_id;
        body.input = (await bodyFor(model, system, wireRows(messages), tools,
          this.resolveImage, promptCacheKey, undefined, bodyImageOpts, calibration)).body.input;
        continuation = false;
        if (rejectedCheckpoint) {
          // Preserve the existing compatibility cache for ordinary continuation
          // fallback. Invalid encryption alone says nothing about support
          // for future checkpoints or other credentials/deployments.
          negativeContinuationCache.deny(continuationCapabilityKey(model));
          const state = this.checkpoints.get(checkpointKey);
          if (state?.owner === owner) state.disabled = true;
        }
      }
      if (invalidReasoning) {
        discardedReasoning = true;
        delete body.previous_response_id;
        body.input = body.input.filter((item: Obj) => item.type !== "reasoning");
      }
      // Re-use the ordinary wire body: user/assistant text, image blocks,
      // exact function call IDs/results, instructions, model and new effort
      // all survive. The next successful response can make a fresh checkpoint.
      signal.throwIfAborted();
      response = await send(path, body);
    }
    const signedRows = messages.some(
      (m) =>
        m.signature ||
        m.opaque?.some(
          (p) => p.type === "thinking" || p.type === "redacted_thinking",
        ),
    );
    if (
      !response.ok &&
      response.status === 400 &&
      model.api === "anthropic-messages" &&
      signedRows
    ) {
      const bytes = await errorPrefix(response);
      if (/invalid.*signature/i.test(bytes.toString())) {
        observeFailure(bytes);
        const unsigned = messages.map((m) => ({
          ...m,
          signature: undefined,
          opaque: m.opaque?.filter(
            (p) => !["thinking", "redacted_thinking"].includes(p.type),
          ),
        }));
        const retry = await bodyFor(
                model,
                system,
                wireRows(unsigned),
                tools,
                this.resolveImage,
                promptCacheKey,
                undefined,
                bodyImageOpts,
                calibration,
              );
        response = await send(retry.path, retry.body, "manual");
      }
    }
    if (!response.ok) {
      const bytes = await errorPrefix(response);
      observeFailure(bytes);
      const data = (errorSummary(bytes) ?? bytes.toString())
        .split(model.apiKey || "\u0000")
        .join("[redacted]");
      throw new ProviderError(
        `${model.localAuth || model.api === "codebuddy" ? "Subscription authentication/upstream" : clip(data, 1000)} HTTP ${response.status}`.trim(),
        response.status,
      );
    }
    if (useToolAnchors && !negativeCacheOptions.denied(capabilityKey(model, "multipart"))) {
      const anchors = this.ensureToolCacheAnchors(anchorScope);
      if (seenToolAnchors) {
        for (const key of anchors) if (!seenToolAnchors.has(key)) anchors.delete(key);
      }
      if (pinnedToolAnchor) anchors.add(pinnedToolAnchor);
      if (!anchors.size) this.toolCacheAnchors.delete(anchorScope);
    }
    let result: Message = {
      role: "assistant",
      text: "",
      thinking: "",
      opaque: [],
      calls: [],
      model: model.selection,
      usage: {},
    };
    const fragments = new Map<number, ToolFragment>(),
      completionDeltas: Obj[] = [],
      blocks = new Map<number, Obj>(),
      itemIndexes = new Map<string, number>();
    let complete = false,
      finish = "",
      responseID = "";
    const textGuard = new RepetitionGuard(),
      thinkingGuard = new RepetitionGuard(),
      toolArgGuards = new Map<string, RepetitionGuard>(),
      combinedToolArgsGuard = new RepetitionGuard();
    const checkToolArgs = (slot: string, chunk: string) => {
      if (!chunk) return;
      let guard = toolArgGuards.get(slot);
      if (!guard) {
        guard = new RepetitionGuard();
        toolArgGuards.set(slot, guard);
      }
      if (guard.push(chunk) || combinedToolArgsGuard.push(chunk)) {
        if (session) this.reset(session);
        void response.body?.cancel().catch(() => {});
        throw new ProviderError(REPETITIVE_OUTPUT_ERROR, 0, "repetitive", { repetitionStream: "tool_args" });
      }
    };
    const protocolText = protocolGuard ? new ProtocolTextGate(protocolGuard === "dsml") : undefined;
    const delta = (kind: string, value: string) => {
      if (!value) return;
      const hit = kind === "thinking_delta" ? thinkingGuard.push(value) : textGuard.push(value);
      if (hit) {
        if (session) this.reset(session);
        void response.body?.cancel().catch(() => {});
        throw new ProviderError(REPETITIVE_OUTPUT_ERROR, 0, "repetitive", { repetitionStream: kind === "thinking_delta" ? "thinking" : "text" });
      }
      if (kind === "thinking_delta") {
        if ((result.thinking?.length || 0) + value.length > DEFAULT_SSE_MAX_THINKING_CHARS) {
          if (session) this.reset(session);
          void response.body?.cancel().catch(() => {});
          throw new ProviderError(
            `上游模型思考内容超过安全上限（>${DEFAULT_SSE_MAX_THINKING_CHARS} 字符，model=${model.selection}），已中止本轮异常流。`,
            0,
            "thinking_limit",
          );
        }
        result.thinking += value;
      } else {
        result.text += value;
        if (protocolText) {
          const visible = protocolText.push(result.text || "", value);
          if (visible) emit(kind, visible);
          return;
        }
      }
      emit(kind, value);
    };
    const contentType = (response.headers.get("content-type") || "").toLowerCase();
    const redactKey = (text: string) =>
      text.split(model.apiKey || "\u0000").join("[provider key redacted]");
    const rethrowStreamLimit = (err: any): never => {
      if (err instanceof ResponseByteLimitError || err?.code === "RESPONSE_BYTE_LIMIT") {
        if (session) this.reset(session);
        const limitMiB = Math.max(1, Math.round((err.limitBytes || 32 * 1024 * 1024) / (1024 * 1024)));
        const preview = err.preview ? clip(redactKey(String(err.preview)), 200) : "";
        throw new ProviderError(
          `上游模型响应体超过字节上限（Response exceeds byte limit，>${limitMiB}MiB，model=${model.selection}，HTTP ${response.status}，content-type=${contentType || "unknown"}${preview ? `，首段=${preview}` : ""}）；这是模型接口响应超限，不是浏览器或工具返回超限。`,
          0,
          "byte_limit",
        );
      }
      if (err instanceof StreamLimitError || err?.code === "STREAM_LIMIT") {
        if (session) this.reset(session);
        throw new ProviderError(
          `上游模型思考内容超过安全上限（>${err.limit || DEFAULT_SSE_MAX_THINKING_CHARS} 字符，model=${model.selection}），已中止本轮异常流。`,
          0,
          "thinking_limit",
        );
      }
      throw err;
    };
    let classified!: Awaited<ReturnType<typeof classifyProviderResponse>>;
    try {
      classified = await classifyProviderResponse(response, signal);
    } catch (err: any) {
      throw rethrowStreamLimit(err);
    }
    if (classified.kind === "json") {
      const rawText = classified.body.toString("utf8");
      let data: Obj;
      try {
        data = JSON.parse(rawText);
      } catch {
        const preview = clip(redactKey(rawText.replace(/\s+/g, " ").trim()), 200);
        throw new ProviderError(
          `上游模型返回了非 JSON 响应（HTTP ${response.status}，content-type=${contentType || "unknown"}${preview ? `，首段=${preview}` : ""}）`,
          0,
        );
      }
      meter.rawFrame();meter.rawChannels(data);
      meter.observe(data.usage ?? data.error?.usage, data.model, true);
      result = this.jsonResult(model, data, deferToolErrors, diagnoseLength);
      complete = true;
    } else {
      try {
      const observe = (raw: unknown, modelId?: string, final = false) => {
        meter.observe(raw, modelId, final);
        if (raw) mergeUsageRaw(result.usage!, raw);
      };
      for await (const frame of classified.stream) {
        meter.rawFrame(frame.data==="[DONE]");
        emit("activity");
        if (!frame.data) continue;
        if (frame.data === "[DONE]") {
          complete = true;
          continue;
        }
        let data: Obj;
        try {
          data = JSON.parse(frame.data);
        } catch {
          throw new ProviderError("Malformed provider stream");
        }
        meter.rawChannels(data);
        const type = data.type || frame.event;
        if (model.api === "anthropic-messages") {
          if (type === "message_start") observe(data.message?.usage, data.message?.model);
          if (type === "message_delta") observe(data.usage, undefined, !!data.delta?.stop_reason);
        } else if (model.api === "openai-responses") {
          const final = ["response.completed", "response.failed", "response.incomplete"].includes(type);
          if (data.usage) observe(data.usage, data.response?.model, final);
          observe(data.response?.usage, data.response?.model, final);
        } else {
          const choices = Array.isArray(data.choices) ? data.choices : [];
          observe(data.usage ?? data.error?.usage, data.model, !!finish || !choices.length || choices.some((choice: Obj) => !!choice.finish_reason));
        }
        if (data.error)
          throw new ProviderError(
            model.localAuth || model.api === "codebuddy"
              ? "Subscription provider stream error; check login, model permissions and quota"
              : clip(
                  JSON.stringify(data.error)
                    .split(model.apiKey || "\u0000")
                    .join("[provider key redacted]"),
                  1000,
                ),
          );
        if (model.api === "anthropic-messages") {
          const index = data.index || 0;
          if (type === "content_block_start") {
            const block = data.content_block;
            blocks.set(index, block);
            if (block.type === "tool_use")
              fragments.set(index, {
                id: block.id,
                name: block.name,
                args: Object.keys(block.input || {}).length
                  ? JSON.stringify(block.input)
                  : "",
              });
            if (block.type === "text") delta("text_delta", block.text || "");
            if (block.type === "thinking")
              delta("thinking_delta", block.thinking || "");
          }
          if (type === "content_block_delta") {
            const d = data.delta,
              b = blocks.get(index);
            if (d.type === "text_delta") delta("text_delta", d.text);
            if (d.type === "thinking_delta") {
              delta("thinking_delta", d.thinking);
              if (b) b.thinking = (b.thinking || "") + d.thinking;
            }
            if (d.type === "signature_delta" && b)
              b.signature = (b.signature || "") + d.signature;
            if (d.type === "input_json_delta") {
              assert(fragments.has(index), "Tool JSON delta without block");
              checkToolArgs(`a:${index}`, d.partial_json || "");
              fragments.get(index)!.args += d.partial_json;
            }
          }
          if (type === "message_delta") {
            finish = data.delta?.stop_reason;
          }
          if (type === "message_stop") complete = true;
        } else if (model.api === "openai-responses") {
          if (type === "response.output_text.delta")
            delta("text_delta", data.delta);
          if (
            [
              "response.reasoning_summary_text.delta",
              "response.reasoning_text.delta",
            ].includes(type)
          )
            delta("thinking_delta", data.delta);
          if (type === "response.output_item.added") {
            const item = data.item,
              index = data.output_index;
            itemIndexes.set(item.id, index);
            if (item.type === "function_call")
              fragments.set(index, {
                id: item.call_id,
                name: item.name,
                args: item.arguments || "",
              });
          }
          if (type === "response.function_call_arguments.delta") {
            const index = itemIndexes.get(data.item_id) ?? data.output_index;
            assert(fragments.has(index), "Tool delta without function item");
            checkToolArgs(`r:${index}`, data.delta || "");
            fragments.get(index)!.args += data.delta;
          }
          if (type === "response.output_item.done") {
            const item = data.item;
            if (item.type === "function_call")
              fragments.set(data.output_index, {
                id: item.call_id,
                name: item.name,
                args: item.arguments,
              });
            if (item.type === "reasoning") result.opaque!.push(item);
          }
          if (type === "response.completed") {
            assert(
              !data.response?.status || data.response.status === "completed",
              "Response did not complete",
            );
            complete = true;
            finish = "stop";
            responseID = data.response.id || "";
            if (!result.text)
              for (const item of data.response.output || [])
                for (const c of item.content || [])
                  if (c.type === "output_text") delta("text_delta", c.text);
            if (!fragments.size)
              for (const [i, item] of (data.response.output || []).entries())
                if (item.type === "function_call")
                  fragments.set(i, {
                    id: item.call_id,
                    name: item.name,
                    args: item.arguments,
                  });
          }
          if (
            type === "response.incomplete" &&
            data.response?.incomplete_details?.reason === "max_output_tokens"
          )
            throw new ProviderError(
              "Provider output length exhausted; tools not dispatched",
              0,
              "length",
              { outputLengthDiagnostic: diagnoseLength("max_output_tokens", result.usage) },
            );
          if (["response.failed", "response.incomplete", "error"].includes(type)) {
            const rawError = JSON.stringify(data.response?.error || data.error || {});
            // A stream failure after output cannot be replayed. It still
            // must not surface an encrypted-history echo in diagnostics.
            const safe = errorSummary(Buffer.from(rawError).subarray(0, RESPONSES_ERROR_PREFIX)) ?? rawError;
            throw new ProviderError(
              `Provider ${type}: ${clip(safe.split(model.apiKey || "\u0000").join("[provider key redacted]"), 1000)}`,
            );
          }
        } else {
          for (const choice of data.choices || []) {
            if (choice.index && choice.index !== 0) continue;
            const d = choice.delta || {};
            delta("text_delta", d.content || "");
            delta("thinking_delta", d.reasoning_content || d.reasoning || "");
            if (choice.finish_reason) {
              finish = choice.finish_reason;
            }
            if (model.api !== "codebuddy") {
              const ids = new Set<string>();
              for (const call of d.tool_calls || []) {
                if (call?.id) {
                  assert(!ids.has(call.id), "Duplicate tool call ID in one stream delta");
                  ids.add(call.id);
                }
                if (typeof call?.function?.arguments === "string" && call.function.arguments) {
                  const slot = typeof call.index === "number" ? `idx:${call.index}` : call.id ? `id:${call.id}` : "default";
                  checkToolArgs(slot, call.function.arguments);
                }
                completionDeltas.push(call);
              }
              continue;
            }
            // CodeBuddy has its own index-based protocol and can reuse IDs across different slots.
            for (const call of d.tool_calls || []) {
              const index = call.index || 0;
              let f = fragments.get(index);
              if (!f) {
                f = { id: "", name: "", args: "" };
                fragments.set(index, f);
              }
              if (call.id && !f.id) f.id = call.id;
              f.name += call.function?.name || "";
              const argDelta = call.function?.arguments || "";
              if (argDelta) checkToolArgs(`cb:${index}`, argDelta);
              f.args += argDelta;
            }
          }
        }
      }
      } catch (err: any) {
        rethrowStreamLimit(err);
      }
      assert(
        complete && finish,
        "Truncated provider stream; no tool was dispatched",
      );
      if (finish === "length" || finish === "max_tokens")
        throw new ProviderError(
          "Provider output length exhausted; tools not dispatched",
          0,
          "length",
          { outputLengthDiagnostic: diagnoseLength(finish, result.usage) },
        );
      assert(
        finish !== "content_filter",
        "Provider output blocked by content filter; tools not dispatched",
      );
      const seen = new Set<string>();
      const calls: Call[] = [];
      const ordered = completionDeltas.length
        ? completionFragments(completionDeltas).map((f, i) => [i, f] as const)
        : [...fragments].sort(([a], [b]) => a - b);
      for (const [index, f] of ordered) {
        assert(f.id && f.name, "Invalid tool call");
        if (seen.has(f.id) && model.api === "codebuddy")
          f.id = callID("duplicate|" + f.id + "|" + index);
        assert(!seen.has(f.id), "Duplicate tool call");
        seen.add(f.id);
        const args = toolArguments(f.args, deferToolErrors);
        assert(
          args && typeof args === "object" && !Array.isArray(args),
          "Tool arguments must be a complete JSON object",
        );
        assert(
          deferToolErrors || tools.some((t) => t.name === f.name),
          "Provider returned undeclared tool",
        );
        calls.push({ id: f.id, name: f.name, arguments: args });
      }
      result.calls = calls;
      if (finish) result.finishReason = String(finish);
      if (model.api === "anthropic-messages")
        result.opaque = [...blocks]
          .sort(([a], [b]) => a - b)
          .map(([, b]) => b)
          .filter(
            (b) =>
              b.type === "redacted_thinking" ||
              (b.type === "thinking" && b.signature),
          );
    }
    result.usage = normalizeUsage(model.api, result.usage || {});
    observeCompletionCacheOutcome(model, body, result.usage);
    const seenCalls = new Set<string>();
    for (const call of result.calls || []) {
      assert(
        typeof call.id === "string" && call.id &&
          typeof call.name === "string" && call.name && call.name.length <= 256 &&
          call.arguments && typeof call.arguments === "object" && !Array.isArray(call.arguments) &&
          (deferToolErrors || tools.some((t) => t.name === call.name)) &&
          !seenCalls.has(call.id),
        "Invalid/duplicate/undeclared tool call",
      );
      seenCalls.add(call.id);
    }
    signal.throwIfAborted();
    // Unlike a redundant printed call, leaked DSML can be the missing half
    // of a native argument. Never dispatch even a syntactically valid sibling.
    if (protocolText && (hasDsmlLeak(result.text) || result.calls?.some(c => hasDsmlLeak(c.name) || hasDsmlArguments(c.arguments)))) {
      if (session) this.resetCheckpoints(session);
      if (protocolGuard !== "isolate") throw new ProviderError(PROTOCOL_BLOCKER, 0, "protocol_output");
      result.calls = [];
      result.text = "[BLOCKED] " + PROTOCOL_BLOCKER;
      if (classified.kind === "sse") emit("text_delta", result.text);
    } else if (protocolText?.withheld()) {
      const anomaly = protocolGuard !== "dsml" && protocolOnly(result.text || "");
      if (anomaly && (result.calls?.length || /^(stop|end_turn|complete|completed)$/i.test(result.finishReason || ""))) {
        if (!result.calls?.length) {
          // No formal proposal exists. Never convert printed data into Call.
          if (session) this.resetCheckpoints(session);
          if (protocolGuard !== "isolate") throw new ProviderError(PROTOCOL_BLOCKER, 0, "protocol_output");
          result.text = "[BLOCKED] " + PROTOCOL_BLOCKER;
          if (classified.kind === "sse") emit("text_delta", result.text);
        }
        // Real calls still take the original dispatch path. Do not fabricate
        // native reasoning/signatures from content-channel text.
        if (result.calls?.length) result.text = "";
        if (session) this.resetCheckpoints(session);
      } else {
        const body = protocolGuard === "dsml" ? undefined : leadingReasoningBody(result.text || "");
        if (body !== undefined) {
          result.text = body;
          if (session) this.resetCheckpoints(session);
        }
        const remaining = protocolText.remaining(result.text || "");
        if (classified.kind === "sse" && remaining) emit("text_delta", remaining);
      }
    }
    usableReply(result);
    if (responseID && session && model.api === "openai-responses") {
      const state = this.checkpoints.get(checkpointKey);
      if (state?.owner === owner) {
        const history = [...messages, result];
        state.response = responseID;
        state.count = history.length;
        state.prefix = historyHash(history, model);
        state.at = performance.now();
      }
    }
    return result;
  }
  jsonResult(model: Model, data: Obj, deferToolErrors = false, diagnoseLength?: (reason: LengthFinishReason, usage?: unknown) => OutputLengthDiagnostic): Message {
    const r: Message = {
      role: "assistant",
      text: "",
      thinking: "",
      opaque: [],
      calls: [],
      model: model.selection,
      usage: data.usage || {},
    };
    const lengthReason: LengthFinishReason | undefined =
      data.stop_reason === "max_tokens" ? "max_tokens" :
      data.choices?.[0]?.finish_reason === "length" ? "length" :
      data.incomplete_details?.reason === "max_output_tokens" ? "max_output_tokens" : undefined;
    if (lengthReason)
      throw new ProviderError(
        "Provider output length exhausted; tools not dispatched",
        0,
        "length",
        { outputLengthDiagnostic: diagnoseLength?.(lengthReason, data.usage ?? data.error?.usage) },
      );
    if (model.api === "anthropic-messages") {
      assert(
        !["max_tokens", "content_filter"].includes(data.stop_reason),
        "Incomplete Anthropic response",
      );
      for (const p of data.content || []) {
        if (p.type === "text") r.text += p.text;
        if (p.type === "thinking") {
          r.thinking += p.thinking;
          r.opaque!.push(p);
        }
        if (p.type === "redacted_thinking") r.opaque!.push(p);
        if (p.type === "tool_use")
          r.calls!.push({ id: p.id, name: p.name, arguments: p.input });
      }
    } else if (model.api === "openai-responses") {
      assert(data.status === "completed", "Incomplete Responses result");
      for (const p of data.output || []) {
        if (p.type === "reasoning") r.opaque!.push(p);
        if (p.type === "function_call")
          r.calls!.push({
            id: p.call_id,
            name: p.name,
            arguments: toolArguments(p.arguments, deferToolErrors),
          });
        for (const c of p.content || [])
          if (c.type === "output_text") r.text += c.text;
      }
    } else {
      const choice = data.choices?.[0];
      assert(
        choice && !["length", "content_filter"].includes(choice.finish_reason),
        "Incomplete completion",
      );
      const m = choice.message;
      r.text = m.content || "";
      r.thinking = m.reasoning_content || m.reasoning || "";
      r.calls = (m.tool_calls || []).map((c: Obj) => ({
        id: c.id,
        name: c.function.name,
        arguments: toolArguments(c.function.arguments, deferToolErrors),
      }));
    }
    const finishReason =
      data.stop_reason || data.choices?.[0]?.finish_reason || data.status;
    if (typeof finishReason === "string" && finishReason) {
      r.finishReason = finishReason;
    }
    for (const call of r.calls!) {
      if (deferToolErrors && (!call.arguments || typeof call.arguments !== "object" || Array.isArray(call.arguments)))
        call.arguments = { __invalidJson: JSON.stringify(call.arguments) ?? "" };
      assert(
        call.id &&
          call.name &&
          call.arguments &&
          !Array.isArray(call.arguments),
        "Invalid tool call",
      );
    }
    return r;
  }
}
