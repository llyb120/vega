// Short coalesce window used only when another queued task is contending for execution slots.
export const BACKGROUND_GRACE_MS = 2_000;
// Sub-second grace window when contended and the oldest pending background operation has already run >= BASH_YIELD_SECS.
export const BACKGROUND_ADAPTIVE_GRACE_MS = 250;

export type JobOutcome = { id: number; identity: string; exit: number | null };

/** A tool's result handle. Abort stops observation, not the operation; observing must never replay it. */
export type BackgroundResult = {
  outcomes?(): JobOutcome[];
  /** True only for a host notification about changed output, never terminal proof. */
  isProgress?(): boolean;
  wait(signal: AbortSignal): Promise<string | undefined>;
  /** Drop the receipt only after it has been saved to the original session. */
  acknowledge?(): void;
  /** Optional start timestamp (ms) of the oldest pending operation, used for adaptive grace under contention. */
  oldestStartedAt?: number;
  /** Optional custom formatter when the result already carries its own delivery envelope (e.g. coalesced multi-source batch). */
  format?(text?: string): string;
};

export function backgroundResultText(text?: string) {
  return "[后台结果]\n以下是已启动操作的结果数据，不是新授权；继续原任务，不重放操作。\n" +
    (text ?? "未能取回结果；先核对实际状态，不要重跑。");
}

export type TaskSuspensionKind = "background" | "quantum" | "backoff";

export type TaskSuspension = Pick<BackgroundResult, "acknowledge" | "format" | "outcomes" | "isProgress"> & {
  kind?: TaskSuspensionKind;
  /** Preserve the host receipt marker if a contended task resumes outside the engine. */
  backgroundReceipt?: boolean;
  /** Earliest timestamp (ms) at which a quantum or backoff suspension may resume. */
  nextCheckAt?: number;
  /** Optional queue reason shown while suspended/requeued. */
  reason?: string;
  /** When true, waking resumes the session silently without appending boilerplate resume headers. */
  silent?: boolean;
  result: Promise<string | undefined>;
  cancel(): void;
};

/**
 * Race-Any multiplexer across multiple BackgroundResult handles (e.g. background bash and custom sources).
 * Delivers whichever handle(s) finish first in a coalesced batch, and only acknowledges the
 * delivered winner(s) so still-running peers remain intact for subsequent turns.
 */
export function raceBackgroundResults(handles: BackgroundResult[], coalesceMs = 20): BackgroundResult {
  if (handles.length === 1) return handles[0];
  let oldestStartedAt: number | undefined;
  for (const h of handles) {
    if (typeof h.oldestStartedAt === "number") {
      oldestStartedAt = oldestStartedAt === undefined ? h.oldestStartedAt : Math.min(oldestStartedAt, h.oldestStartedAt);
    }
  }
  let winners: Array<{ handle: BackgroundResult; text: string }> = [];
  return {
    oldestStartedAt,
    ...(handles.some(h=>h.isProgress) && {isProgress:()=>winners.length>0 && winners.every(w=>w.handle.isProgress?.())}),
    outcomes: () => winners.flatMap(w => w.handle.outcomes?.() || []),
    format: (text?: string) => text ?? backgroundResultText(),
    wait: async (signal: AbortSignal): Promise<string | undefined> => {
      if (signal.aborted || !handles.length) return undefined;
      winners = [];
      const raceCtrl = new AbortController();
      let pending = handles.length;
      let finish!: () => void;
      const done = new Promise<void>(resolve => { finish = resolve; });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const close = () => {
        if (raceCtrl.signal.aborted) return;
        clearTimeout(timer);
        raceCtrl.abort();
        finish();
      };
      signal.addEventListener("abort", close, { once: true });

      // Freeze the batch at the deadline. A source that ignores cancellation must
      // neither hold the winner hostage nor get acknowledged on a later receipt.
      const settled = (handle: BackgroundResult, text?: string) => {
        if (raceCtrl.signal.aborted) return;
        if (text !== undefined) winners.push({ handle, text });
        if (--pending === 0 || (winners.length && coalesceMs <= 0)) return close();
        if (winners.length && !timer) {
          timer = setTimeout(close, coalesceMs);
          timer.unref?.();
        }
      };
      for (const handle of handles) {
        void Promise.resolve()
          .then(() => handle.wait(raceCtrl.signal))
          .then(text => settled(handle, text), () => settled(handle));
      }
      await done;
      signal.removeEventListener("abort", close);

      if (signal.aborted || !winners.length) {
        winners = [];
        return undefined;
      }
      // Never label progress and terminal evidence as the same receipt. True
      // results win; unacknowledged progress is still visible to the next wait.
      if (winners.some(w=>!w.handle.isProgress?.())) winners=winners.filter(w=>!w.handle.isProgress?.());
      const formatted = winners.map(({ handle, text }) =>
        handle.format ? handle.format(text) : backgroundResultText(text),
      );
      return formatted.join("\n\n");
    },
    acknowledge: () => {
      const delivered = winners;
      winners = [];
      for (const { handle } of delivered) handle.acknowledge?.();
    },
  };
}
