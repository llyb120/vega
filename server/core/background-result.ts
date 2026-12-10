// Short coalesce window used only when another queued task is contending for execution slots.
export const BACKGROUND_GRACE_MS = 5_000;
// Sub-second grace window when contended and the oldest pending background operation has already run >= BASH_YIELD_SECS.
export const BACKGROUND_ADAPTIVE_GRACE_MS = 250;

/** A tool's result handle. Abort stops observation, not the operation; observing must never replay it. */
export type BackgroundResult = {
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

export type TaskSuspension = Pick<BackgroundResult, "acknowledge" | "format"> & {
  kind?: TaskSuspensionKind;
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
    format: (text?: string) => text ?? backgroundResultText(),
    wait: async (signal: AbortSignal): Promise<string | undefined> => {
      if (signal.aborted) return undefined;
      winners = [];
      const raceCtrl = new AbortController();
      const onOuterAbort = () => raceCtrl.abort(signal.reason);
      signal.addEventListener("abort", onOuterAbort, { once: true });
      const raceSignal = raceCtrl.signal;

      let settledCount = 0;
      let finishCoalesce!: () => void;
      const done = new Promise<void>((resolve) => { finishCoalesce = resolve; });
      let coalesceTimer: ReturnType<typeof setTimeout> | undefined;

      const triggerFinish = () => {
        if (coalesceTimer) { clearTimeout(coalesceTimer); coalesceTimer = undefined; }
        raceCtrl.abort();
        finishCoalesce();
      };

      const onOuterDone = () => triggerFinish();
      signal.addEventListener("abort", onOuterDone, { once: true });

      const tasks = handles.map((handle) =>
        Promise.resolve()
          .then(() => handle.wait(raceSignal))
          .then(
            (text) => {
              settledCount++;
              if (!signal.aborted && text !== undefined) {
                winners.push({ handle, text });
                if (settledCount >= handles.length) {
                  triggerFinish();
                } else if (!coalesceTimer) {
                  if (coalesceMs <= 0) triggerFinish();
                  else {
                    coalesceTimer = setTimeout(triggerFinish, coalesceMs);
                    coalesceTimer.unref?.();
                  }
                }
              } else if (settledCount >= handles.length) {
                triggerFinish();
              }
            },
            () => {
              settledCount++;
              if (settledCount >= handles.length) triggerFinish();
            },
          ),
      );

      try {
        await done;
      } finally {
        if (coalesceTimer) clearTimeout(coalesceTimer);
        signal.removeEventListener("abort", onOuterAbort);
        signal.removeEventListener("abort", onOuterDone);
        raceCtrl.abort();
        await Promise.allSettled(tasks);
      }

      if (signal.aborted || !winners.length) {
        winners = [];
        return undefined;
      }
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
