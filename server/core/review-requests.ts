import type { ReviewFlowScope } from "./flow-calls";
import type { FormatContext, FormatNote } from "./review-verdict";
import type { ShapeIssue } from "./review-text";
import type { ReadIssue, ReviewTurn, ReviewWindow } from "./review-session";
import { isTokenBudgetTrippedError } from "./token-budget";

const IDLE_MS = 30_000;
const RECOVERY_HINT = "上次请求仅收到推理，未收到正文。请完整核对上述材料，直接按规定格式输出结论。保留全部缺口和必要引用，不要复述材料或输出分析过程。";
// Only persist known protocol values, never free-form error or response text.
const FINISH_REASONS = new Set([
  "stop", "length", "content_filter", "tool_calls", "function_call", "end_turn", "stop_sequence",
  "max_tokens", "max_output_tokens", "model_context_window_exceeded", "tool_use", "pause_turn",
  "refusal", "completed", "incomplete", "failed", "cancelled", "error",
]);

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
  read_duplicate: "连续三次补读无效，最后一次重复请求了已读材料",
  read_target: "连续三次补读无效，最后一次未提供可读的页号或回执编号",
  read_offset: "连续三次补读无效，最后一次偏移量越界",
  read_format: "连续三次补读无效，最后一次指令格式错误",
  read_count: "复核补读超过本段 12 轮上限（含纠错）",
  read_size: "复核补读超过本段 48000 字符上限",
  read_no_progress: "连续补读未获得新的原文范围或查询进展，已停止。已有证据保留；请修正具体缺口。",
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
  constructor(readonly code: ReadIssue | "read_count" | "read_size" | "read_no_progress" | "invalid_json" | "invalid_shape" | "invalid_refs" | "invalid_scope", readonly detail?: ShapeIssue) {
    super(REVIEW_FAILURES[code]);
  }
}

export type ReviewAttempt = {
  section: number; retry: boolean; model?: string; inputChars: number;
  formatIssue?: FormatNote; formatRound?: number;
  flowCallId?: string;
  hostDecision?: {basis:"receipts"|"answer"; refCount:number; missingCount:number};
  backup?: true; finishReason?: string; read?: number; readCorrection?: ReadIssue;
  referenceRepair?: true; reducedThinking?: boolean; emptyRecovery?: true; verdict?: "passed" | "gaps";
  outputBudget?: number; outputTokens?: number; contextWindow?:number; contextReserve?:number; systemTokens?:number; failure?: keyof typeof REVIEW_FAILURES; httpStatus?: number;
  elapsedMs: number; firstOutputMs?: number; firstTextMs?: number; thinkingMs?: number;
  outcome: "received" | "reused" | "failed" | "cancelled" | "first_output" | "idle" | "total" | "handoff" | "upstream_timeout";
};
type Progress = {
  section?: number;
  reviewFlow?: ReviewFlowScope;
  turn?: ReviewTurn;
  formatHistory?: ReviewTurn["history"];
  referenceRepair?: true;
  backupModel?: string;
  recoveryHint?: string;
  select: (model: string) => void;
  failure: (error: unknown) => void;
  emit: (type: string, data?: unknown) => void;
};
export type ReviewRequest = (input: string, signal: AbortSignal, retry: boolean, progress: Progress, previewOnly?: true) => Promise<string>;

// Each stream has its own read timeout. A busy stream cannot keep a stalled
// sibling alive, and there is no wall-clock deadline for active output.
export class ReviewRequests {
  private stop = new AbortController();
  private signal: AbortSignal;
  private retried = false;
  private failures = new Map<unknown, ReviewAttempt>();

  constructor(parent: AbortSignal, private ask: ReviewRequest, private attempts: ReviewAttempt[], private backupModel?: string, private reviewFlow?: ReviewFlowScope) {
    this.signal = AbortSignal.any([parent, this.stop.signal]);
  }

  close() {
    this.stop.abort();
  }

  // Parallel sections can finish out of order. Explain only the request that stopped the review.
  failureMessage(error: unknown) {
    const describe = (row: ReviewAttempt) => {
      if (row.outcome === "idle" || row.outcome === "first_output")
        return "交付复核超时（" + new ReviewTimeout(row.outcome).message + "）";
      if (row.outcome === "upstream_timeout") return "交付复核超时（上游请求超时）";
      if (row.failure === "invalid_shape" && row.formatIssue) {
        const { line, field, reason } = row.formatIssue;
        const cause = { end:"缺少结束标记", control:"含非法控制字符", count:"记录数超限", fields:"字段格式错误",
          duplicate:"记录重复", conflict:"判定与记录冲突", missing:"缺少必要字段", pair:"记录不配对", changed:"纠错改变了原判定或依据" };
        return "复核判定第 " + line + " 行 " + field + " " + cause[reason];
      }
      return row.failure ? REVIEW_FAILURES[row.failure] : "交付复核不可用或回执格式无效";
    };
    const last = this.failures.get(error);
    if (!last) return "交付复核不可用或回执格式无效";
    if (!last.retry) return describe(last);
    const first = this.attempts.findLast(a => a.section === last.section && !a.retry && a.referenceRepair === last.referenceRepair);
    if (!first) return describe(last);
    const detail = (attempt: ReviewAttempt) => describe(attempt).replace(/^复核模型/, "");
    if (last.backup) return "主模型" + detail(first) + "。备用模型" + detail(last);
    return "首次" + describe(first) + "。重试时" + describe(last);
  }

  async request(input: string, section: number, referenceRepair = false, turn?: ReviewTurn, prior?: ReviewTurn["history"]): Promise<string> {
    // Keep a read continuation or citation repair with the judge that asked for it.
    const formatHistory = turn ? undefined : prior;
    const onBackup = (referenceRepair || !!prior || !!turn?.read || !!turn?.correction) && this.attempts.findLast(a => a.section === section && !a.referenceRepair)?.backup;
    try {
      return await this.run(input, section, { turn, formatHistory, referenceRepair, backup: onBackup });
    } catch (error) {
      this.signal.throwIfAborted();
      if (isTokenBudgetTrippedError(error) || onBackup || error instanceof ReviewDecisionError ||
          (error instanceof Error && error.name === "AbortError")) throw error;
      const first = this.failures.get(error);
      const emptyRecovery = first?.firstTextMs === undefined &&
        (first?.failure === "silent_thinking" || first?.thinkingMs !== undefined);
      // A configured backup replaces the ordinary retry. No third call and no replay of a verdict.
      if (this.backupModel && this.backupModel !== first?.model)
        return this.run(input, section, { turn, formatHistory, retry: true, backup: true, referenceRepair, emptyRecovery });
      if (referenceRepair) throw error;
      if (emptyRecovery && (error as { emptyKind?: string })?.emptyKind === "silent_thinking")
        return this.run(input, section, { turn, formatHistory, retry: true, emptyRecovery });
      if (!(error instanceof Error && error.name === "TimeoutError")) throw error;
      if (this.retried) throw error;
      this.retried = true;
      return this.run(input, section, { turn, formatHistory, retry: true, emptyRecovery });
    }
  }

  async decide<T>(input: string, section: number, parse: (reply: string, format: FormatContext) => T | Promise<T>, window?: ReviewWindow,
    continuation?: { prior?: ReviewTurn["history"]; remember: (history: ReviewTurn["history"]) => void }): Promise<T> {
    try {
      for (;;) {
        const reply = await this.request(input, section, false, window?.turn(), continuation?.prior);
        const attempt = () => this.attempts.findLast(a => a.section === section && !a.referenceRepair)!;
        const observed=attempt();
        const next = await window?.follow(input, reply, observed.emptyRecovery ? RECOVERY_HINT : undefined,
          observed.contextWindow ? {contextTokens:observed.contextWindow,reserveTokens:observed.contextReserve??1024,systemTokens:observed.systemTokens} : undefined);
        if (next) { input = next; continue; }
        const turn = window?.turn();
        const history = [...(turn?.history ?? continuation?.prior ?? [])];
        let last = input;
        const parsed = await parse(reply, {
          note: detail => { attempt().formatIssue = detail; },
          correct: (previous, hint, round) => {
            // Reuse the exact judge, read history and system/cache namespace.
            // A format retry must never dispatch new reads or rotate judges.
            history.push({ role: "user", text: last });
            if (attempt().emptyRecovery) history.push({ role: "user", text: RECOVERY_HINT });
            history.push({ role: "assistant", text: previous });
            last = hint;
            return this.run(hint, section, {
              ...(turn ? {turn:{...turn, fit:undefined, history:history.slice()}} : {formatHistory:history.slice()}),
              backup:attempt().backup, formatRound:round,
            });
          },
        });
        if (continuation) {
          history.push({ role: "user", text: last });
          if (attempt().emptyRecovery) history.push({ role: "user", text: RECOVERY_HINT });
          continuation.remember(history);
        }
        return parsed;
      }
    } catch (error) {
      this.signal.throwIfAborted();
      if (isTokenBudgetTrippedError(error)) throw error;
      if (this.failures.has(error)) throw error;
      const attempt = this.attempts.findLast(a => a.section === section);
      if (attempt) {
        attempt.failure ??= error instanceof ReviewDecisionError ? error.code : "invalid";
        if (attempt.outcome === "received") attempt.outcome = "failed";
        this.failures.set(error, attempt);
      }
      throw error;
    }
  }

  // Repair can only normalize the supplied receipt identifiers.
  async repairReferences(input: string, section: number) {
    try {
      return await this.request(input, section, true);
    } catch (error) {
      this.signal.throwIfAborted();
      if (isTokenBudgetTrippedError(error)) throw error;
      throw new ReviewDecisionError("invalid_refs");
    }
  }

  private async run(input: string, section: number, { retry = false, backup, emptyRecovery, referenceRepair, turn, formatHistory, formatRound }: {
    formatHistory?: ReviewTurn["history"]; formatRound?: number;
    turn?: ReviewTurn;
    retry?: boolean; backup?: boolean; emptyRecovery?: boolean; referenceRepair?: boolean;
  }) {
    this.signal.throwIfAborted();
    const idle = new AbortController();
    const signal = AbortSignal.any([this.signal, idle.signal]);
    const recoveryHint = !emptyRecovery ? "" : referenceRepair
      ? "上次未收到正文。请直接按规定格式返回引用编号，保留原次序，不要输出分析过程。"
      : RECOVERY_HINT;
    const historyChars = (turn?.history ?? formatHistory)?.reduce((n, m) => n + (m.text?.length || 0), 0) || 0;
    const attempt: ReviewAttempt = {
      section, retry, ...(!formatRound && turn?.read && { read: turn.read }), ...(backup && { backup: true }), ...(referenceRepair && { referenceRepair: true }),
      ...(formatRound && { formatRound }),
      ...(!formatRound && turn?.correction && { readCorrection: turn.correction }),
      ...(emptyRecovery && { emptyRecovery: true }), inputChars: input.length + recoveryHint.length + historyChars,
      elapsedMs: 0, outcome: "failed",
    };
    this.attempts.push(attempt);
    const start = Date.now();
    let last = start, thinking: number | undefined, settled = false;
    const checkIdle = () => {
      const left = IDLE_MS - (Date.now() - last);
      if (left > 0) timer = setTimeout(checkIdle, left);
      else idle.abort(new ReviewTimeout(attempt.firstOutputMs === undefined ? "first_output" : "idle"));
    };
    let timer = setTimeout(checkIdle, IDLE_MS);
    const progress: Progress = {
      section,
      ...(this.reviewFlow && { reviewFlow: this.reviewFlow }),
      ...(turn && { turn }),
      ...(formatHistory && { formatHistory }),
      ...(referenceRepair && { referenceRepair: true }),
      ...(backup && { backupModel: this.backupModel }),
      ...(recoveryHint && { recoveryHint }),
      select: model => {
        if (!settled && !signal.aborted) attempt.model = model;
      },
      failure: error => {
        if (!settled && !signal.aborted && !(error instanceof Error && error.name === "TimeoutError"))
          attempt.failure = failureKind(error, attempt);
      },
      emit: (type, data) => {
        if (settled || signal.aborted) return;
        if (type === "review_flow_call_id" && typeof data === "string" && /^[a-zA-Z0-9_-]{1,160}$/.test(data)) {
          attempt.flowCallId ??= data;
          return;
        }
        if (type === "review_finish" && typeof data === "string" && data) {
          attempt.finishReason = FINISH_REASONS.has(data) ? data : "other";
          return;
        }
        if (typeof data === "number" && Number.isSafeInteger(data) && data >= 0) {
          if (type === "review_budget" && data > 0) attempt.outputBudget = data;
          if(type==="review_actual_input_chars")attempt.inputChars=data;
          if(type==="review_context_window"&&data>0)attempt.contextWindow=data;
          if(type==="review_context_reserve"&&data>0)attempt.contextReserve=data;
          if(type==="review_system_tokens"&&data>0)attempt.systemTokens=data;
          if (type === "review_usage") attempt.outputTokens = data;
          return;
        }
        if (typeof data !== "string" || !data || (type !== "text_delta" && type !== "thinking_delta")) return;
        last = Date.now();
        attempt.firstOutputMs ??= last - start;
        if (type === "thinking_delta") thinking ??= last;
        else if (data.trim()) attempt.firstTextMs ??= last - start;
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
      const result = await Promise.race([stopped, this.ask(input, signal, retry, progress)]);
      signal.throwIfAborted();
      if (!result.trim() && attempt.thinkingMs !== undefined && attempt.firstTextMs === undefined)
        throw Object.assign(Error("Empty review after reasoning"), { kind: "empty", emptyKind: "silent_thinking" });
      if (result) progress.emit("text_delta", result); // non-streaming response
      attempt.outcome = "received";
      return result;
    } catch (error) {
      if (signal.reason instanceof ReviewTimeout) attempt.outcome = signal.reason.kind;
      else if (this.signal.aborted) attempt.outcome = "cancelled";
      else if (error instanceof Error && error.name === "TimeoutError") attempt.outcome = "upstream_timeout";
      else attempt.failure ??= failureKind(error, attempt);
      const cause = signal.aborted ? signal.reason : error;
      this.failures.set(cause, attempt);
      throw cause;
    } finally {
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      attempt.elapsedMs = Date.now() - start;
    }
  }
}
