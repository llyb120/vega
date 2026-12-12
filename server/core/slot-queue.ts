/** Abort-aware FIFO concurrency slot pool supporting dynamic limit reductions (e.g. browser CDP contention fallback). */
export class AbortableSlotQueue {
  private active = 0;
  private waiters: {
    resolve: () => void;
    reject: (reason: unknown) => void;
    signal?: AbortSignal;
    onAbort?: () => void;
  }[] = [];

  constructor(private limit: number) {}

  get activeCount() {
    return this.active;
  }

  get queuedCount() {
    return this.waiters.length;
  }

  setLimit(nextLimit: number) {
    this.limit = Math.max(1, nextLimit);
    this.drain();
  }

  async acquire(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.active < this.limit && this.waiters.length === 0) {
      this.active++;
      return;
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: (typeof this.waiters)[number] = { resolve, reject, signal };
      if (signal) {
        const onAbort = () => {
          const idx = this.waiters.indexOf(waiter);
          if (idx >= 0) this.waiters.splice(idx, 1);
          reject(signal.reason ?? new Error("Aborted"));
        };
        waiter.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) {
          onAbort();
          return;
        }
      }
      this.waiters.push(waiter);
      this.drain();
    });
  }

  release() {
    if (this.active > 0) this.active--;
    this.drain();
  }

  private drain() {
    while (this.active < this.limit && this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener("abort", waiter.onAbort);
      }
      if (waiter.signal?.aborted) {
        waiter.reject(waiter.signal.reason ?? new Error("Aborted"));
        continue;
      }
      this.active++;
      waiter.resolve();
    }
  }
}
