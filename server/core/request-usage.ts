import type { Model } from "./config";
import type { Session } from "./store";
import { object, request, type Obj } from "./util";
import { routeDispatcher } from "./route";
import { isUserScopedSelection, type ProviderScope } from "../../shared/user-config";

export type UsageScope = {
  userId?: string;
  teamId?: string;
  session?: string;
  employee?: string;
  task?: string;
  groupId?: string;
  scheduleTemplateId?: string;
  scene?: string;
};
export const usageScope = (session: Session): UsageScope => ({
  userId: session.ownerId,
  session: session.id,
  employee: session.employeeId,
  task: session.taskId,
  ...(session.groupId || session.taskGroupId ? { groupId: session.groupId || session.taskGroupId } : {}),
  ...(session.scheduleTemplateId ? { scheduleTemplateId: session.scheduleTemplateId } : {}),
  scene: session.scene,
});
export type UsageCounts = { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; total?: number; reasoningTokens?: number };
export type LengthFinishReason = "length" | "max_tokens" | "max_output_tokens";
type OutputLimitField = "max_tokens" | "max_completion_tokens" | "max_output_tokens";
export type WireOutputLimits = Partial<Record<OutputLimitField, number>>;
/** Exact final wire fields and provider-reported token counts.
 * Missing data remains absent, never estimated from configuration or content. */
export type OutputLengthDiagnostic = {
  finishReason: LengthFinishReason;
  requestLimits?: WireOutputLimits;
  reportedUsage?: Record<string, number>;
};
const outputLimitFields = ["max_tokens", "max_completion_tokens", "max_output_tokens"] as const;
export function wireOutputLimits(body: Obj): WireOutputLimits | undefined {
  const result: WireOutputLimits = {};
  for (const field of outputLimitFields) {
    const n = body[field];
    if (typeof n === "number" && Number.isSafeInteger(n) && n >= 0) result[field] = n;
  }
  return Object.keys(result).length ? result : undefined;
}
const reportedTokenFields = [
  "input", "output", "total", "input_tokens", "output_tokens", "prompt_tokens", "completion_tokens", "total_tokens", "totalTokens",
  "reasoning_tokens", "reasoningTokens", "cache_read_input_tokens", "cache_creation_input_tokens", "prompt_cache_hit_tokens",
  "prompt_cache_miss_tokens", "cacheRead", "cacheWrite", "cached_tokens", "cache_read_tokens",
  "cache_creation_tokens", "cached_content_token_count", "cachedContentTokenCount",
] as const;
const reportedTokenDetails = ["input_tokens_details", "prompt_tokens_details", "output_tokens_details", "completion_tokens_details"] as const;
const reportedDetailFields = ["reasoning_tokens", "cached_tokens", "cache_write_tokens", "cache_creation_input_tokens", "text_tokens", "audio_tokens", "image_tokens"] as const;
function reportedLengthUsage(raw: Obj): Record<string, number> | undefined {
  const result: Record<string, number> = {};
  const add = (field: string, value: unknown) => {
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) result[field] = value;
  };
  for (const field of reportedTokenFields) add(field, raw[field]);
  for (const family of reportedTokenDetails) for (const field of reportedDetailFields) add(family + "." + field, raw[family]?.[field]);
  return Object.keys(result).length ? result : undefined;
}
export type RequestUsage = UsageScope & UsageCounts & {
  requestId: string; at: number; model: string; modelId: string;
  provider?: string;
  providerScope?: ProviderScope;
  providerUserId?: string;
  status?: number; outcome: "completed" | "failed" | "interrupted";
  usageComplete: boolean; reportedNanos?: number;
  cacheTrace?: { route?: string; prefix: string; tools: boolean; system: boolean; boundaries: number[] };
  upstreamCallId?: string;
  upstreamHost?: string;
  errorSummary?: string;
  outputLengthDiagnostic?: OutputLengthDiagnostic;
};
export type UsageSink = (usage: RequestUsage) => Promise<void>;
function tokens(...values: unknown[]): number | undefined {
  let zero: number | undefined;
  for (const v of values) if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) {
    if (v > 0) return v;
    zero = 0;
  }
  return zero;
}

/** SSE usage frames are partial snapshots, not increments. Some gateways zero-fill the tail. */
export function mergeUsageRaw(target: Obj, incoming: unknown) {
  for (const [k, v] of Object.entries(object(incoming))) {
    if (k.endsWith("_details")) {
      if (v && typeof v === "object" && !Array.isArray(v)) target[k] = mergeUsageRaw(object(target[k]), v);
    } else if (k === "currency" || k === "is_byok") {
      if (v != null) target[k] = v;
    } else if ((k === "cost" ? dollarNanos(v) : tokens(v)) !== undefined && (v !== 0 || !(target[k] > 0))) {
      target[k] = v;
    }
  }
  return target;
}

export function usageCounts(api: string, raw: Obj): UsageCounts {
  const gross = tokens(raw.input, raw.input_tokens, raw.prompt_tokens), output = tokens(raw.output, raw.output_tokens, raw.completion_tokens);
  const a = raw.input_tokens_details, b = raw.prompt_tokens_details;
  const cacheRead = tokens(raw.cacheRead, raw.cache_read_input_tokens, a?.cached_tokens, b?.cached_tokens,
    raw.prompt_cache_hit_tokens, raw.cached_tokens, raw.cache_read_tokens, raw.cached_content_token_count, raw.cachedContentTokenCount) ?? 0;
  const cacheWrite = tokens(raw.cacheWrite, raw.cache_creation_input_tokens, a?.cache_write_tokens, b?.cache_write_tokens,
    a?.cache_creation_input_tokens, b?.cache_creation_input_tokens, raw.cache_creation_tokens) ?? 0;
  const hit = cacheRead + cacheWrite, total = tokens(raw.total_tokens, raw.totalTokens);
  const anthropicFields = tokens(raw.cache_read_input_tokens, raw.cache_creation_input_tokens, a?.cache_creation_input_tokens, b?.cache_creation_input_tokens) !== undefined;
  const additive = api === "anthropic-messages" || raw.input !== undefined || (gross !== undefined &&
    ((output !== undefined && hit > 0 && gross + hit + output === total) || (gross < hit && anthropicFields)));
  const input = gross === undefined || additive ? gross : hit <= gross ? gross - hit : undefined;
  return { input, output, cacheRead, cacheWrite,
    total: total ?? (input !== undefined && output !== undefined ? tokens(input + hit + output) : undefined),
    reasoningTokens: tokens(raw.output_tokens_details?.reasoning_tokens, raw.completion_tokens_details?.reasoning_tokens),
  };
}

export function dollarNanos(value: unknown) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return;
  const nanos = Math.round(value * 1e9);
  return Number.isSafeInteger(nanos) && (value === 0 || nanos > 0) ? nanos : undefined;
}
export function reportedCost(
  origin: string,
  usage: Obj,
  opts?: { trusted?: boolean; headerCost?: unknown },
) {
  // Only an explicitly known contract (OpenRouter) or a provider-trusted relay defines cost in USD.
  // BYOK may bill elsewhere too.
  if (!opts?.trusted && origin !== "https://openrouter.ai") return undefined;
  if (usage.is_byok === true) return undefined;
  if (usage.currency != null && usage.currency !== "USD") return undefined;
  const bodyCost = dollarNanos(usage.cost);
  if (bodyCost !== undefined) return bodyCost;
  if (opts?.trusted && opts.headerCost !== undefined && opts.headerCost !== null) {
    const rawHeader = typeof opts.headerCost === "string" ? opts.headerCost.trim() : opts.headerCost;
    if (rawHeader !== "") {
      const parsed = typeof rawHeader === "number" ? rawHeader : Number(rawHeader);
      return dollarNanos(parsed);
    }
  }
  return undefined;
}

const UPSTREAM_CALL_ID_HEADERS = [
  "x-litellm-call-id",
  "x-request-id",
  "request-id",
  "openai-request-id",
  "anthropic-request-id",
  "x-amzn-requestid",
  "x-ms-request-id",
] as const;

export function extractUpstreamCallId(headers?: Headers | null): string | undefined {
  if (!headers || typeof headers.get !== "function") return undefined;
  for (const name of UPSTREAM_CALL_ID_HEADERS) {
    const raw = headers.get(name)?.trim();
    if (!raw) continue;
    const cleaned = raw.replace(/[\r\n\t\0]/g, "").slice(0, 128);
    if (cleaned) return cleaned;
  }
  return undefined;
}

export function extractUpstreamHost(headers?: Headers | null): string | undefined {
  if (!headers || typeof headers.get !== "function") return undefined;
  for (const name of ["x-litellm-model-api-base", "x-litellm-api-base"] as const) {
    const raw = headers.get(name)?.trim();
    if (!raw) continue;
    try {
      const host = new URL(raw).hostname.trim().toLowerCase();
      if (host && host.length <= 128 && /^[a-z0-9.-]+$/.test(host)) return host;
    } catch {
      const bare = raw.replace(/^\/+|\/+$/g, "").toLowerCase();
      if (bare && bare.length <= 128 && /^[a-z0-9.-]+$/.test(bare) && bare.includes(".")) return bare;
    }
  }
  return undefined;
}

export function sanitizeUsageErrorSummary(raw: string, apiKey?: string, maxChars = 400): string | undefined {
  if (!raw) return undefined;
  let text = String(raw);
  if (apiKey && apiKey.length >= 4) {
    text = text.split(apiKey).join("[redacted]");
  }
  text = text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}\b/gi, "Bearer [redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[redacted]")
    .replace(/([?&](?:api[-_]?key|key|token|access_token|sig|signature|salt)=)[^&\s"'<>]+/gi, "$1[redacted]")
    .replace(/\b((?:api[-_]?key|access[-_]?token|secret|password|authorization)\s*[:=]\s*["']?)[^\s"',;}]+/gi, "$1[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return undefined;
  return text.length > maxChars ? text.slice(0, maxChars - 1) + "…" : text;
}

function formatErrorBodySummary(rawText: string): string {
  try {
    const data = JSON.parse(rawText);
    const err = data?.error;
    if (typeof err === "string" && err.trim()) return err.trim();
    if (err && typeof err === "object" && !Array.isArray(err)) {
      const parts: string[] = [];
      if (typeof err.type === "string" && err.type.trim()) parts.push(err.type.trim());
      const meta: string[] = [];
      if (err.code != null && String(err.code).trim()) meta.push(`code=${String(err.code).trim()}`);
      if (typeof err.param === "string" && err.param.trim()) meta.push(`param=${err.param.trim()}`);
      const head = parts.join(" ") + (meta.length ? ` (${meta.join(", ")})` : "");
      const msg = typeof err.message === "string" && err.message.trim()
        ? err.message.trim()
        : JSON.stringify(err);
      return head ? `${head}: ${msg}` : msg;
    }
    if (typeof data?.message === "string" && data.message.trim()) return data.message.trim();
  } catch {
    // Non-JSON upstream error body (e.g. reverse proxy HTML/plain text).
  }
  return rawText;
}

/** One receipt per explicit inference request. Fallback POSTs replace a settled attempt, not a turn total. */
export class RequestMeter {
  private active?: {
    requestId: string; at: number; modelId: string; raw: Obj; final: boolean;
    status?: number; origin?: string; headerCost?: string; cacheTrace?: RequestUsage["cacheTrace"];
    upstreamCallId?: string; upstreamHost?: string; errorSummary?: string;
    outputLengthDiagnostic?: OutputLengthDiagnostic;
  };
  private lastRequestId?: string;
  private lastUpstreamCallId?: string;
  private lastUpstreamHost?: string;
  constructor(private model: Model, private scope?: UsageScope, private save?: UsageSink, private scene?: string) {}

  get requestId(): string | undefined {
    return this.active?.requestId || this.lastRequestId;
  }

  get upstreamCallId(): string | undefined {
    return this.active?.upstreamCallId || this.lastUpstreamCallId;
  }

  get upstreamHost(): string | undefined {
    return this.active?.upstreamHost || this.lastUpstreamHost;
  }

  async send(url: string, init: RequestInit, cacheTrace?: RequestUsage["cacheTrace"]) {
    init.signal?.throwIfAborted();
    if (this.active) await this.finish("failed");
    init.signal?.throwIfAborted();
    const requestId = crypto.randomUUID();
    this.lastRequestId = requestId;
    this.lastUpstreamCallId = undefined;
    this.lastUpstreamHost = undefined;
    if (this.save)
      this.active = { requestId, at: Date.now(), modelId: this.model.id, raw: {}, final: false, cacheTrace };
    const dispatcher = routeDispatcher(this.model.preset, this.model.autoRoute, url);
    const response = await request(url, dispatcher ? { ...init, dispatcher } : init, 0);
    const upstreamCallId = extractUpstreamCallId(response.headers);
    const upstreamHost = extractUpstreamHost(response.headers);
    this.lastUpstreamCallId = upstreamCallId;
    this.lastUpstreamHost = upstreamHost;
    if (this.active) {
      this.active.status = response.status;
      if (upstreamCallId) this.active.upstreamCallId = upstreamCallId;
      if (upstreamHost) this.active.upstreamHost = upstreamHost;
      if (response.url && new URL(url).origin === new URL(response.url).origin) this.active.origin = new URL(response.url).origin;
      if (this.model.trustReportedCost) {
        const litellmCost = response.headers?.get?.("x-litellm-response-cost");
        if (litellmCost) this.active.headerCost = litellmCost;
      }
    }
    return response;
  }
  observe(usage: unknown, modelId?: unknown, final = false) {
    if (!this.active) return;
    if (typeof modelId === "string" && /^[\w.:[\]+/-]{1,256}$/.test(modelId)) this.active.modelId = modelId;
    const raw = object(usage);
    if (!Object.keys(raw).length) return;
    mergeUsageRaw(this.active.raw, raw);
    this.active.final ||= final;
  }
  completeUsage() { if (this.active) this.active.final = true; }
  recordOutputLength(finishReason: LengthFinishReason, requestLimits?: WireOutputLimits, rawUsage?: unknown): OutputLengthDiagnostic {
    // Only the explicit upstream terminal reason calls this method. The meter
    // already retains observed raw counters from this exact HTTP attempt.
    const reportedUsage = reportedLengthUsage(this.active?.raw ?? object(rawUsage));
    const diagnostic: OutputLengthDiagnostic = {
      finishReason,
      ...(requestLimits ? { requestLimits } : {}),
      ...(reportedUsage ? { reportedUsage } : {}),
    };
    if (this.active) this.active.outputLengthDiagnostic = diagnostic;
    return diagnostic;
  }
  observeError(bytes: Buffer) {
    if (!this.active) return;
    const rawText = bytes.toString("utf8");
    const summary = sanitizeUsageErrorSummary(formatErrorBodySummary(rawText), this.model.apiKey);
    if (summary) this.active.errorSummary = summary;
    let data;
    try { data = JSON.parse(rawText); } catch { return; }
    this.observe(data?.usage ?? data?.error?.usage, data?.model, true);
  }
  observeException(error: unknown) {
    if (!this.active || this.active.errorSummary) return;
    const base = error instanceof Error ? (error.message || error.name) : String(error ?? "");
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : "";
    const combined = cause && !base.includes(cause) ? `${base} (${cause})` : base;
    const summary = sanitizeUsageErrorSummary(combined, this.model.apiKey);
    if (summary) this.active.errorSummary = summary;
  }
  async finish(outcome: RequestUsage["outcome"]) {
    // shortcut: a hard crash before settlement cannot supply a receipt; add a durable in-flight ledger if invoice reconciliation is required.
    const attempt = this.active;
    this.active = undefined;
    if (!attempt) return;
    const { requestId, at, modelId, status, raw, origin, final, upstreamCallId, upstreamHost, errorSummary } = attempt;
    const counts = usageCounts(this.model.api, raw);
    // An opening usage snapshot is useful as partial data, but not a complete price on interruption.
    const usageComplete = final && counts.input !== undefined && counts.output !== undefined &&
      counts.total === counts.input + counts.output + (counts.cacheRead || 0) + (counts.cacheWrite || 0);
    const reportedNanos = final
      ? reportedCost(origin || "", raw, {
          trusted: Boolean(this.model.trustReportedCost),
          headerCost: attempt.headerCost,
        })
      : undefined;
    const providerScope: ProviderScope = this.model.providerScope ?? (isUserScopedSelection(this.model.selection) ? "user" : "system");
    const effectiveScene = this.scene || this.scope?.scene;
    const includeDiagnostics = outcome !== "completed" || (typeof status === "number" && status >= 400);
    try {
      await this.save?.({
        ...this.scope,
        ...(!this.scope?.userId && !this.scope?.teamId ? { userId: "__system__" } : {}),
        ...counts,
        requestId,
        at,
        model: this.model.selection,
        modelId,
        provider: this.model.provider,
        providerScope,
        ...(this.model.providerUserId ? { providerUserId: this.model.providerUserId } : {}),
        ...(effectiveScene ? { scene: effectiveScene } : {}),
        status,
        outcome,
        usageComplete,
        ...(attempt.cacheTrace ? { cacheTrace: attempt.cacheTrace } : {}),
        reportedNanos,
        ...(includeDiagnostics && upstreamCallId ? { upstreamCallId } : {}),
        ...(includeDiagnostics && upstreamHost ? { upstreamHost } : {}),
        ...(includeDiagnostics && errorSummary ? { errorSummary } : {}),
        ...(attempt.outputLengthDiagnostic ? { outputLengthDiagnostic: attempt.outputLengthDiagnostic } : {}),
      });
    }
    catch {
      // Metering must not turn a finished model response into a retry (or hide the original error).
      console.error("[Vega] Failed to persist model request usage", requestId);
    }
  }
}
