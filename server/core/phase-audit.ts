import type { Message, Session, Store } from "./store";

/** Advisory only. No tools, task writes, delivery decisions or model-visible messages. */
export class PhaseAudit {
  private pending: Message[] = [];
  private generation = 0;
  private active = false;
  private remaining = 3;
  private timer?: ReturnType<typeof setTimeout>;
  private readonly control = new AbortController();

  constructor(
    private store: Store, private session: Session,
    private ask: (input: string, signal: AbortSignal) => Promise<string>,
    private redact: (s: string) => string,
  ) {}

  invalidate() {
    this.generation++;
  }

  enqueue(receipt: Message) {
    if (this.control.signal.aborted || !this.remaining) return;
    this.invalidate();
    this.pending.push(receipt);
    if (this.pending.length > 6) this.pending.shift();
    this.schedule();
  }

  private schedule() {
    if (this.timer || this.active || !this.pending.length || !this.remaining || this.control.signal.aborted) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.active = true;
      void this.review().catch(() => {
        // An unavailable judge never retries in a loop or changes the task.
      }).finally(() => {
        this.active = false;
        this.schedule();
      });
    }, 50);
  }

  private async review() {
    const batch = this.pending.splice(0);
    const version = this.generation;
    const { id, taskId } = this.session;
    if (!taskId) return;
    const read = async () => (await this.store.employeeTask(taskId))?.task;
    const task = await read();
    if (this.control.signal.aborted || task?.status !== "running" || version !== this.generation) return;
    const revision = task.revision || 0;
    const sources = batch.map(m => ({ seq: m.seq, stage: m.phaseWork?.stage, call: m.phaseWork?.phase.callId }));
    const input = this.redact(JSON.stringify({
      goal: String(task.text).slice(0, 1600), supplement: String(task.answer || "").slice(-900), revision,
      receipts: batch.map((m, i) => ({ ...sources[i], data: m.text?.slice(0, 1300) })),
    }));
    const signal = AbortSignal.any([this.control.signal, AbortSignal.timeout(8000)]);
    this.remaining--;
    const note = this.redact(await this.ask(input, signal)).slice(0, 1000);
    if (signal.aborted || version !== this.generation || !note) return;
    const current = await read();
    if (signal.aborted || current?.status !== "running" || (current.revision || 0) !== revision || version !== this.generation) return;
    await this.store.save("phase_audit", id, { taskId, revision, sources, note, at: Date.now() });
  }

  close() {
    clearTimeout(this.timer);
    this.control.abort();
    this.pending.length = 0;
  }
}
