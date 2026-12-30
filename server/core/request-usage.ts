import type { Model } from "./config";
import { tapProviderResponse,type RawCollector,type RawCapture,type RawScope } from "./provider-raw-tap";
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
  /** Host-only, stripped before ordinary usage persistence. */
  rawResponse?:RawScope;
  /** Existing Redactor values, transient scanner only; never serialized. */
  rawSecrets?:readonly string[];
};
export const usageScope = (session: Session,rawResponse?:RawScope,rawSecrets?:readonly string[]): UsageScope => ({
  ...(rawResponse?{rawResponse,rawSecrets}:{}),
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
  private raw?:RawCapture;
  private rawScope?:RawScope;
  private rawSecrets?:readonly string[];
  private scope?:UsageScope;
  constructor(private model: Model, scope?: UsageScope, private save?: UsageSink, private scene?: string,private rawJournal?:RawCollector) {
    if(scope){const {rawResponse,rawSecrets,...usage}=scope;this.rawScope=rawResponse;this.rawSecrets=rawSecrets;this.scope=usage;}
  }
  rawFinish(outcome:string,parsed?:{text?:string;thinking?:string;calls?:readonly unknown[];finishReason?:string}){
    try{this.raw?.finish(outcome,parsed);}catch{}this.raw=undefined;
  }
  rawFrame(terminal=false){if(this.raw){this.raw.meta.counts.frames++;if(terminal)this.raw.meta.counts.protocolTerminal=true;}}
  rawChannels(data:Obj){
    const c=this.raw?.meta.counts;if(!c)return;
    const text=(v:unknown)=>typeof v==="string"?v.length:0;
    const add=(v:Obj|undefined)=>{if(!v)return;c.textChars+=text(v.content)+text(v.text)+text(v.output_text);c.reasoningChars+=text(v.thinking)+text(v.reasoning)+text(v.reasoning_content);if(Array.isArray(v.tool_calls))c.callFragments+=v.tool_calls.length;if(v.function_call)c.callFragments++;};
    const finish=(v:unknown)=>{if(typeof v==="string"&&/^(stop|tool_calls|function_call|length|max_tokens|max_output_tokens|end_turn|tool_use|stop_sequence|content_filter|completed|incomplete|failed)$/i.test(v))c.wireFinish=v;};
    for(const ch of Array.isArray(data.choices)?data.choices:[]){add(ch.delta||ch.message);finish(ch.finish_reason);}
    finish(data.stop_reason);finish(data.delta?.stop_reason);finish(data.response?.status);
    const block=data.content_block||data.delta;
    if(block&&typeof block==="object"){
      if(block.type==="thinking"||block.type==="thinking_delta")c.reasoningChars+=text(block.thinking);
      else if(block.type==="text"||block.type==="text_delta")c.textChars+=text(block.text);
      if(block.type==="tool_use"||block.type==="input_json_delta")c.callFragments++;
    }
    for(const item of Array.isArray(data.content)?data.content:[]){if(item.type==="text")c.textChars+=text(item.text);if(item.type==="thinking")c.reasoningChars+=text(item.thinking);if(item.type==="tool_use")c.callFragments++;}
    if(typeof data.type==="string"){
      if(data.type==="response.output_text.delta")c.textChars+=text(data.delta);
      if(data.type.includes("reasoning")&&data.type.endsWith(".delta"))c.reasoningChars+=text(data.delta);
      if(data.type.includes("function_call_arguments")&&data.type.endsWith(".delta")||data.item?.type==="function_call")c.callFragments++;
    }
  }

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
    this.rawFinish("failed");
    if (this.active) await this.finish("failed");
    init.signal?.throwIfAborted();
    const requestId = crypto.randomUUID();
    this.lastRequestId = requestId;
    this.lastUpstreamCallId = undefined;
    this.lastUpstreamHost = undefined;
    // Subscription-generated authentication material is not fully known here.
    // Skip capture rather than retain an unclassifiable credential echo.
    if(this.rawScope&&this.rawJournal&&!this.model.localAuth&&this.model.api!=="codebuddy")try{
      const endpoint=new URL(this.model.baseURL);
      if(!endpoint.search&&!endpoint.username&&!endpoint.password){
        const headers=Object.values(this.model.headers||{});
        if(headers.every(v=>typeof v==="string")){
          const secrets=[this.model.apiKey,this.model.baseURL,...this.rawSecrets||[],...headers.flatMap(v=>typeof v==="string"?[v,...(v.match(/^(?:Bearer|Basic)\s+(.+)$/i)?.slice(1)||[])]:[])].filter((v):v is string=>typeof v==="string"&&!!v);
          // If the host's existing credential set is too large to scan within
          // the diagnostic budget, skip capture instead of ignoring secrets.
          if(secrets.length<=256&&secrets.reduce((n,v)=>n+v.length,0)<=65536)
            this.raw=this.rawJournal.begin(this.rawScope,requestId,this.model.provider,this.model.id,this.model.api,[...new Set(secrets)]);
        }
      }
    }catch{}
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
    return tapProviderResponse(response,this.raw);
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
  observeError(bytes: Buffer, safeSummary?: string) {
    if (!this.active) return;
    const rawText = bytes.toString("utf8");
    const summary = sanitizeUsageErrorSummary(safeSummary ?? formatErrorBodySummary(rawText), this.model.apiKey);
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
