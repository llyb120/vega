// The author’s own final argument is report text, never evidence of the facts it describes.
// Only Engine mints this handle, after storing the real model reply; public tool arguments cannot supply it.
import { omittable } from "./tool-args";
import { partialDigest } from "./partial-delivery";
import type { Message, Session } from "./store";
import type { Task } from "./employee";

export type CompletionReportSource = {
  seq: number; callId: string; digest: string; scope: string; generation?: string;
};

function reportScope(t: Task) {
  return partialDigest([t.employeeId, t.id, t.workSession, t.owner?.token, t.group?.groupId,
    t.runSeq, t.revision || 0, t.cycleBoundaryAt, t.cycleBoundarySeq]);
}

function authoredCall(row?: Message) {
  if (row?.role !== "assistant" || !row.model || row.error || row.runtime || row.agentPhase ||
      row.privateResultRef || row.historicalRead || row.retiredContextReceipt) return;
  const calls = row.calls, final = calls?.at(-1), args = final?.arguments;
  if (!calls || !final?.id || final.name !== "task_complete" || typeof args?.reportBody !== "string" ||
      !args.reportBody.trim() || !omittable(undefined, args.deliverableRefs) || !omittable(undefined, args.revision?.edits) ||
      !omittable({minLength:1}, args.outlineReviewRetry)) return;
  if (calls.slice(0, -1).some(c => c.id === final.id || !["task_progress", "memory_propose"].includes(c.name))) return;
  return { id: final.id, body: args.reportBody as string };
}

export function captureCompletionReport(s: Session, t: Task | undefined, row: Message, generation?: string): CompletionReportSource | undefined {
  if (!t || !s.explicitReportBodyV1 || !s.asyncCoordinator || s.phaseParent || s.phaseRole || s.relayComputer ||
      s.novaChecks || t.novaVerify || s.taskId !== t.id || !s.employeeId || s.employeeId !== t.employeeId ||
      s.id !== t.workSession || t.status !== "running" || t.supplementPending || !Number.isSafeInteger(row.seq) ||
      (row.seq || 0) <= Math.max(t.cycleBoundarySeq || 0, s.checkpointSeq || 0)) return;
  const call = authoredCall(row);
  return call ? { seq: row.seq!, callId: call.id, digest: partialDigest(call.body),
    scope: reportScope(t), ...(generation && { generation }) } : undefined;
}

export function resolveCompletionReport(rows: readonly Message[], t: Task, source: CompletionReportSource, generation?: string) {
  if (source.generation !== generation || source.scope !== reportScope(t) ||
      !Number.isSafeInteger(source.seq) || source.seq <= (t.cycleBoundarySeq || 0)) return;
  const row = rows.find(r => r.seq === source.seq), finished = t.deliveries?.at(-1)?.finishedAt;
  if (!row || (t.cycleBoundaryAt && (row.at || 0) <= t.cycleBoundaryAt) || (finished && (row.at || 0) <= finished)) return;
  const call = authoredCall(row);
  return call && call.id === source.callId && partialDigest(call.body) === source.digest ? call.body : undefined;
}
