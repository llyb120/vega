import { isTokenBudgetTrippedError } from "./token-budget";

const IDLE_MS = 30_000;

// Propagate the cause of the request that actually stopped a parallel review.
export class ReviewTimeout extends DOMException {
  constructor(readonly kind: "first_output" | "idle") {
    super(kind === "idle" ? "模型连续 " + IDLE_MS / 1000 + " 秒没有新输出" :
        IDLE_MS / 1000 + " 秒内没有收到模型输出", "TimeoutError");
  }
}

// Only allow fixed diagnostic codes. Provider error messages can include
// credentials, snippets of a page, or a private model response.
export const REVIEW_FAILURES = {
  length: "复核输出达到模型或上下文上限",
  silent_thinking: "复核模型仅返回推理，未生成结论",
  empty: "复核模型未返回正文",
  truncated: "复核响应流未正常结束",
  invalid: "复核结论格式或引用无效",
  invalid_json: "复核模型未返回可读取的 JSON 判定",
  invalid_shape: "复核模型返回的判定字段缺失或互相矛盾",
  invalid_refs: "复核模型引用了未提供或无效的回执编号",
  invalid_scope: "复核模型未提供可核对的范围变更原文或补查回执",
  repetitive: "复核模型重复输出",
  byte_limit: "复核响应体过大",
  thinking_limit: "复核推理内容超出安全上限",
  context: "复核输入已占满上下文",
  http: "复核服务返回请求错误",
  upstream: "复核请求失败",
} as const;
function failureKind(error: unknown, row: ReviewAttempt): keyof typeof REVIEW_FAILURES {
  const e = error as { kind?: string; emptyKind?: string; message?: string; status?: number; outputTokens?: number } | null;
  if (typeof e?.outputTokens === "number" && Number.isSafeInteger(e.outputTokens) && e.outputTokens > 0)
    row.outputTokens = e.outputTokens;
  if (e?.kind === "empty") return e.emptyKind === "silent_thinking" || row.thinkingMs != null ? "silent_thinking" : "empty";
  if (e?.kind === "length" || e?.kind === "repetitive" || e?.kind === "thinking_limit" || e?.kind === "byte_limit") return e.kind;
  if (e?.message === "Context window input leaves no output budget") return "context";
  if (e?.message === "Truncated provider stream; no tool was dispatched" || e?.message === "Malformed provider stream") return "truncated";
  if (typeof e?.status === "number" && Number.isInteger(e.status) && e.status >= 400 && e.status < 600) {
    row.httpStatus = e.status;
    return "http";
  }
  return "upstream";
}

// Stored on the tool row, never in the model's receipt. No prompt or generated text.
export class ReviewDecisionError extends Error {
  constructor(readonly code: "invalid_json" | "invalid_shape" | "invalid_refs" | "invalid_scope") {
    super(REVIEW_FAILURES[code]);
  }
}

export type ReviewAttempt = {
  section: number; retry: boolean; model?: string; inputChars: number;
  precheck?: boolean; reusedReceipts?: number;
  referenceRepair?: true; reducedThinking?: boolean; emptyRecovery?: true; verdict?: "passed" | "gaps";
  precheckResult?: "checked" | "gaps" | "superseded" | "unsupported"; verifiedReceipts?: number;
  outputBudget?: number; outputTokens?: number; failure?: keyof typeof REVIEW_FAILURES; httpStatus?: number;
  elapsedMs: number; firstOutputMs?: number; firstTextMs?: number; thinkingMs?: number;
  outcome: "received" | "reused" | "failed" | "cancelled" | "first_output" | "idle" | "total" | "handoff" | "upstream_timeout";
};
type Progress = {
  referenceRepair?: true;
  select: (model: string) => void;
  failure: (error: unknown) => void;
  emit: (type: string, data?: unknown) => void;
};
export type ReviewRequest = (input: string, signal: AbortSignal, retry: boolean, progress: Progress, precheck?: boolean, previewOnly?: true) => Promise<string>;

// Each stream has its own read timeout. A busy stream cannot keep a stalled
// sibling alive, and there is no wall-clock deadline for active output.
export class ReviewRequests {
  private stop = new AbortController();
  private signal: AbortSignal;
  private retried = false;

  constructor(parent: AbortSignal, private ask: ReviewRequest, private attempts: ReviewAttempt[], private precheck = false) {
    this.signal = AbortSignal.any([parent, this.stop.signal]);
  }

  close() {
    this.stop.abort();
  }

  async request(input: string, section: number): Promise<string> {
    try {
      return await this.run(input, section, false);
    } catch (error) {
      this.signal.throwIfAborted();
      if (this.precheck || isTokenBudgetTrippedError(error)) throw error;
      // Allow one same-model recovery for an empty reasoning-only reply.
      const attempts = this.attempts.filter(a => !a.precheck && a.section === section);
      if (attempts.length === 1 && attempts[0].failure === "silent_thinking" && attempts[0].firstTextMs === undefined &&
          (error as { emptyKind?: string })?.emptyKind === "silent_thinking")
        return this.run(input, section, true, true);
      if (!(error instanceof Error && error.name === "TimeoutError")) throw error;
      if (this.retried) throw error;
      this.retried = true;
      return await this.run(input, section, true);
    }
  }

  async decide<T>(input: string, section: number, parse: (reply: string) => T | Promise<T>): Promise<T> {
    const reply = await this.request(input, section);
    try {
      return await parse(reply);
    } catch (error) {
      this.signal.throwIfAborted();
      if (isTokenBudgetTrippedError(error)) throw error;
      const attempt = this.attempts.findLast(a => !!a.precheck === this.precheck && a.section === section);
      if (attempt) {
        attempt.failure = error instanceof ReviewDecisionError ? error.code : "invalid";
        attempt.outcome = "failed";
      }
      throw error;
    }
  }

  // Format repair gets a single attempt with the same read timeout.
  async repairReferences(input: string, section: number) {
    try {
      return await this.run(input, section, false, false, true);
    } catch (error) {
      this.signal.throwIfAborted();
      if (isTokenBudgetTrippedError(error)) throw error;
      throw new ReviewDecisionError("invalid_refs");
    }
  }

  private async run(input: string, section: number, retry: boolean, emptyRecovery = false, referenceRepair = false) {
    this.signal.throwIfAborted();
    const idle = new AbortController();
    const signal = AbortSignal.any([this.signal, idle.signal]);
    const record = (): ReviewAttempt => {
      const row: ReviewAttempt = { section, retry, ...(this.precheck && { precheck: true }),
        ...(referenceRepair && { referenceRepair: true }), ...(emptyRecovery && { emptyRecovery: true }), inputChars: input.length, elapsedMs: 0, outcome: "failed" };
      this.attempts.push(row);
      return row;
    };
    const attempt = record(), start = Date.now();
    let last = start, thinking: number | undefined, settled = false;
    const checkIdle = () => {
      const left = IDLE_MS - (Date.now() - last);
      if (left > 0) timer = setTimeout(checkIdle, left);
      else idle.abort(new ReviewTimeout(attempt.firstOutputMs === undefined ? "first_output" : "idle"));
    };
    let timer = setTimeout(checkIdle, IDLE_MS);
    const progress: Progress = {
      ...(referenceRepair && { referenceRepair: true }),
      select: model => {
        if (!settled && !signal.aborted) attempt.model = model;
      },
      failure: error => {
        if (!settled && !signal.aborted && !(error instanceof Error && error.name === "TimeoutError"))
          attempt.failure = failureKind(error, attempt);
      },
      emit: (type, data) => {
        if (settled || signal.aborted) return;
        if (typeof data === "number" && Number.isSafeInteger(data) && data > 0) {
          if (type === "review_budget") attempt.outputBudget = data;
          if (type === "review_usage") attempt.outputTokens = data;
          return;
        }
        if (typeof data !== "string" || !data || (type !== "text_delta" && type !== "thinking_delta")) return;
        last = Date.now();
        attempt.firstOutputMs ??= last - start;
        if (type === "thinking_delta") thinking ??= last;
        else attempt.firstTextMs ??= last - start;
        if (thinking !== undefined) {
          attempt.thinkingMs = (attempt.thinkingMs || 0) + (last - thinking);
          thinking = type === "text_delta" ? undefined : last;
        }
      },
    };
    // Configuration lookup and some transports don't observe abort immediately.
    let abort!: () => void;
    const stopped = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
    });
    try {
      const result = await Promise.race([stopped, this.ask(input, signal, retry, progress, this.precheck)]);
      signal.throwIfAborted();
      if (result) progress.emit("text_delta", result); // non-streaming response
      attempt.outcome = "received";
      return result;
    } catch (error) {
      if (signal.reason instanceof ReviewTimeout) attempt.outcome = signal.reason.kind;
      else if (this.signal.aborted) attempt.outcome = "cancelled";
      else if (error instanceof Error && error.name === "TimeoutError") attempt.outcome = "upstream_timeout";
      else attempt.failure ??= failureKind(error, attempt);
      throw signal.aborted ? signal.reason : error;
    } finally {
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      attempt.elapsedMs = Date.now() - start;
    }
  }
}
