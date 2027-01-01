import type { Message } from "./store";

export type Phase = "open" | "resume" | "private";
export const RESUME_MS = 24;
const MAX_ACTIVE = 3;

// Keep the choice independent of language, file names and task type labels.
// Tool dependencies and multiple observations increase the cost of a bad join.
export function phaseFor(rows: Message[], goal: string, bytes: number): Phase {
  if (bytes > 16_384 || Buffer.byteLength(goal) > 1_024) return "private";
  let actions = 0, receipts = 0;
  for (const m of rows) {
    if (m.error || m.runtime === "steer" || m.asyncPending || m.historicalRead ||
        m.retiredContextReceipt || m.codingGate) return "private";
    if (m.role === "assistant") {
      const call = m.calls?.[0];
      if (++actions > 1 || m.calls?.length !== 1 || !call ||
          !["read","workspace_probe","polaris"].includes(call.name) ||
          Object.hasOwn(call.arguments,"_after")) return "private";
    }
    if (m.role === "tool" && ++receipts > 1) return "private";
  }
  if (!actions && !receipts) return "open";
  return actions === 1 && receipts === 1 ? "resume" : "private";
}

type Entry = {
  binding: { matter: string };
  phase?: Phase;
  deadline: number;
  signature: string;
  settled: boolean;
  bytes: number;
};

// A source holds one token per physical decision. A shared call reserves its
// matter IDs until it publishes the results, but only consumes one token.
export class AdaptiveQueue<T extends Entry> {
  private active = 0;
  private readonly busy = new Set<string>();
  private timer?: NodeJS.Timeout;
  private wake = Infinity;
  constructor(
    private readonly pending: T[],
    private readonly limit: (p: T) => number,
    private readonly dispatch: (group: T[]) => Promise<void>,
    private readonly idle: () => void,
  ) {}

  private heads() {
    const blocked = new Set(this.busy);
    return this.pending.filter(p => {
      if (p.settled || blocked.has(p.binding.matter)) return false;
      blocked.add(p.binding.matter);
      return true;
    });
  }

  arm() {
    for (let i = this.pending.length-1; i>=0; i--) {
      if (this.pending[i].settled) this.pending.splice(i,1);
    }
    const earliest = this.active >= MAX_ACTIVE ? Infinity :
      this.heads().reduce((at,p) => Math.min(at,p.deadline), Infinity);
    if (!this.active && !this.pending.length) this.idle();
    if (this.wake === earliest) return;
    clearTimeout(this.timer);
    this.wake = earliest;
    if (!Number.isFinite(earliest)) return;
    this.timer = setTimeout(() => {
      this.wake = Infinity;
      this.timer = undefined;
      this.pump();
    }, Math.max(0, Math.ceil(earliest-performance.now())));
  }

  private pump() {
    while (this.active < MAX_ACTIVE) {
      const heads = this.heads();
      const now = performance.now();
      const first = heads.find(p => p.deadline <= now);
      if (!first) break;
      const group = [first];
      if (first.phase !== "private") {
        const limit = this.limit(first);
        let bytes = first.bytes;
        // Prefer small joins with spare slots. At saturation the final slot
        // may serve one extra ready peer, without delaying anyone further.
        const width = (first.phase === "resume" ? 2 : 3) + Number(this.active === MAX_ACTIVE-1);
        for (const p of heads) {
          if (group.length >= width) break;
          if (p === first || p.phase !== first.phase || p.signature !== first.signature ||
              bytes + p.bytes > limit) continue;
          bytes += p.bytes;
          group.push(p);
        }
      }
      this.active++;
      for (const p of group) {
        this.busy.add(p.binding.matter);
        this.pending.splice(this.pending.indexOf(p),1);
      }
      void this.dispatch(group).finally(() => {
        this.active--;
        for (const p of group) this.busy.delete(p.binding.matter);
        this.arm();
      });
    }
    this.arm();
  }
}
