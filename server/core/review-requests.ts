import { isTokenBudgetTrippedError } from "./token-budget";

const IDLE_MS = 30_000;
const TOTAL_MS = 120_000;

// Propagate the cause of the request that actually stopped a parallel review.
export class ReviewTimeout extends DOMException {
  constructor(readonly kind: "first_output" | "idle" | "total") {
    super(kind === "total" ? "总时长已达 " + TOTAL_MS / 1000 + " 秒" :
      kind === "idle" ? "模型连续 " + IDLE_MS / 1000 + " 秒没有新输出" :
        IDLE_MS / 1000 + " 秒内没有收到模型输出", "TimeoutError");
  }
}

// Stored on the tool row, never in the model's receipt. No prompt or generated text.
export type ReviewAttempt = {
  section: number; retry: boolean; model?: string; inputChars: number;
  precheck?: boolean; reusedReceipts?: number;
  elapsedMs: number; firstOutputMs?: number; firstTextMs?: number; thinkingMs?: number;
  outcome: "received" | "failed" | "cancelled" | "first_output" | "idle" | "total" | "upstream_timeout";
};
type Progress = {
  select: (model: string) => void;
  emit: (type: string, data?: unknown) => void;
};
export type ReviewRequest = (input: string, signal: AbortSignal, retry: boolean, progress: Progress, precheck?: boolean) => Promise<string>;

// A single submission shares a wall clock and one timeout retry across all
// sections. Only actual model output can extend a section's idle window.
export class ReviewRequests {
  private stop = new AbortController();
  private signal: AbortSignal;
  private deadline: NodeJS.Timeout;
  private retried = false;
  private total = new ReviewTimeout("total");

  constructor(parent: AbortSignal, private ask: ReviewRequest, private attempts: ReviewAttempt[], private precheck = false) {
    this.signal = AbortSignal.any([parent, this.stop.signal]);
    this.deadline = setTimeout(() => this.stop.abort(this.total), TOTAL_MS);
  }

  close() {
    clearTimeout(this.deadline);
    this.stop.abort();
  }

  async request(input: string, section: number): Promise<string> {
    try {
      return await this.run(input, section, false);
    } catch (error) {
      this.signal.throwIfAborted();
      if (this.precheck || this.retried || isTokenBudgetTrippedError(error) || !(error instanceof Error && error.name === "TimeoutError")) throw error;
      this.retried = true;
      return await this.run(input, section, true);
    }
  }

  private async run(input: string, section: number, retry: boolean) {
    this.signal.throwIfAborted();
    const idle = new AbortController();
    const signal = AbortSignal.any([this.signal, idle.signal]);
    const record = (): ReviewAttempt => {
      const row: ReviewAttempt = { section, retry, ...(this.precheck && { precheck: true }), inputChars: input.length, elapsedMs: 0, outcome: "failed" };
      this.attempts.push(row);
      return row;
    };
    let attempt = record(), start = Date.now();
    let last = start, thinking: number | undefined, settled = false;
    const checkIdle = () => {
      const left = IDLE_MS - (Date.now() - last);
      if (left > 0) timer = setTimeout(checkIdle, left);
      else idle.abort(new ReviewTimeout(attempt.firstOutputMs === undefined ? "first_output" : "idle"));
    };
    let timer = setTimeout(checkIdle, IDLE_MS);
    const progress: Progress = {
      select: model => {
        if (settled || signal.aborted) return;
        // An immediate provider error may switch models inside the same time window.
        if (attempt.model) {
          const now = Date.now();
          attempt.elapsedMs = now - start;
          attempt = record();
          start = now;
          thinking = undefined;
        }
        attempt.model = model;
      },
      emit: (type, data) => {
        if (settled || signal.aborted || typeof data !== "string" || !data || (type !== "text_delta" && type !== "thinking_delta")) return;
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
      throw signal.aborted ? signal.reason : error;
    } finally {
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      attempt.elapsedMs = Date.now() - start;
    }
  }
}
