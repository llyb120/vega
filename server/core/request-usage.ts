import type { Model } from "./config";
import type { Session } from "./store";
import { object, request, type Obj } from "./util";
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
export type RequestUsage = UsageScope & UsageCounts & {
  requestId: string; at: number; model: string; modelId: string;
  provider?: string;
  providerScope?: ProviderScope;
  providerUserId?: string;
  status?: number; outcome: "completed" | "failed" | "interrupted";
  usageComplete: boolean; reportedNanos?: number;
  cacheTrace?: { route?: string; prefix: string; tools: boolean; system: boolean; boundaries: number[] };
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

/** One receipt per explicit inference request. Fallback POSTs replace a settled attempt, not a turn total. */
export class RequestMeter {
  private active?: { requestId: string; at: number; modelId: string; raw: Obj; final: boolean; status?: number; origin?: string; headerCost?: string; cacheTrace?: RequestUsage["cacheTrace"] };
  constructor(private model: Model, private scope?: UsageScope, private save?: UsageSink, private scene?: string) {}

  async send(url: string, init: RequestInit, cacheTrace?: RequestUsage["cacheTrace"]) {
    init.signal?.throwIfAborted();
    if (this.active) await this.finish("failed");
    init.signal?.throwIfAborted();
    if (this.save)
      this.active = { requestId: crypto.randomUUID(), at: Date.now(), modelId: this.model.id, raw: {}, final: false, cacheTrace };
    const response = await request(url, init, 0);
    if (this.active) {
      this.active.status = response.status;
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
  observeError(bytes: Buffer) {
    if (!this.active) return;
    let data;
    try { data = JSON.parse(bytes.toString()); } catch { return; }
    this.observe(data?.usage ?? data?.error?.usage, data?.model, true);
  }
  async finish(outcome: RequestUsage["outcome"]) {
    // shortcut: a hard crash before settlement cannot supply a receipt; add a durable in-flight ledger if invoice reconciliation is required.
    const attempt = this.active;
    this.active = undefined;
    if (!attempt) return;
    const { requestId, at, modelId, status, raw, origin, final } = attempt;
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
      });
    }
    catch {
      // Metering must not turn a finished model response into a retry (or hide the original error).
      console.error("[Vega] Failed to persist model request usage", requestId);
    }
  }
}
