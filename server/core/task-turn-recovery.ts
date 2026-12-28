import type { Message } from "./store";
import type { Task } from "./employee";
import { isNewWork } from "./delivery-review";
import { protocolOnly } from "./assistant-output-protocol";

export const REVIEW_EXISTING = "核对现有结果并交付";
export const LEGACY_ACCEPT = "接受当前已有结论作为最终交付";

// A model can echo the provider's call transcript instead of actually calling a tool.
// Never execute arguments inferred from prose. Keep reports quoting an example eligible.
export function simulatedCall(row?: Readonly<Message>) {
  if (!row?.model || row.role !== "assistant" || row.error) return false;
  return !!protocolOnly(row.text || "");
}

// A repeated observation of the same result is not forward progress. Only inspect
// the active delivery window, and only on turns that have a retry budget to reset.
export function advancedSince(rows: readonly Readonly<Message>[], after: number, boundary: number) {
  const fresh = new Set<string>();
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i], seq = row.seq || 0;
    if (seq <= boundary || (seq <= after && !fresh.size)) break;
    if (row.error || row.commandReceipt?.running || (row.commandReceipt?.exit ?? 0) !== 0) continue;
    if (seq > after && row.role === "user" && row.backgroundReceipt && row.backgroundJobs?.some(j => j.exit === 0)) return true;
    if (seq > after && row.role === "user" && row.phaseWork?.stage && row.phaseObservation) return true;
    if (row.role !== "tool") continue;
    if (!row.text && !row.images?.length) continue;
    const key = JSON.stringify([row.name, row.text?.length, row.text?.slice(0, 512), row.images?.[0]?.blobId]);
    if (seq > after) {
      if (isNewWork(row) || (row.name === "bash" && row.commandReceipt?.exit === 0 && !row.codingGate)) fresh.add(key);
    } else if (fresh.has(key)) fresh.delete(key);
  }
  return fresh.size > 0;
}

export function resetFaultStreak(t: Task) {
  clearTurnNudges(t);
  const r = t.recovery;
  if (!r) return;
  t.hadRecovery = true;
  // Do not clear an independent service restart storm's counters.
  if (!r.restartAttempts) delete t.recovery;
  else {
    r.faultAttempts = 0;
    delete r.faultStartedAt;
    if (r.kind !== "restart") {
      r.attempts = 0;
      delete r.exhausted;
      delete r.outputLength;
      delete r.protocolOutput;
      delete r.protocolRevision;
      delete r.protocolCycle;
      delete r.reason;
    }
  }
}

export function clearTurnNudges(t: Task) {
  delete t.closeoutDraft;
  delete t.simulatedCallNudges;
  delete t.bodyNudges;
  delete t.settleNudges;
  delete t.idleTurnNudges;
}

// A failed tool batch may have carried the complete report in its assistant
// message. An adviser can mistakenly cite an earlier synopsis on retry. Ask
// once, without silently replacing an explicit citation or reusing a verdict.
export function reportRollback(rows: readonly Message[], refs: number[], texts: string[], later: Message[]) {
  if (refs.length !== 1 || !texts.length || !later.length) return;
  const draft = later.findLast(m => m.calls?.some(c => c.name === "task_complete" &&
    c.arguments?.deliverableRefs?.length === 1 && c.arguments.deliverableRefs[0] === m.seq));
  if (!draft?.seq || !draft.text || draft.text.length <= texts[0].length) return;
  const call = draft.calls!.find(c => c.name === "task_complete")!;
  if (rows.some(m => (m.seq || 0) > draft.seq! && m.taskInput)) return;
  if (!rows.some(m => (m.seq || 0) > draft.seq! && m.role === "tool" && m.callId === call.id && m.codingGate)) return;
  return { older: refs[0], newer: draft.seq };
}
