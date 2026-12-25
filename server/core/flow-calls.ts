import { randomUUID } from "node:crypto";
import type { Store } from "./store";

export type ReviewFlowKind = "delivery" | "preview";
export type ReviewFlowVerdict = "passed" | "gaps" | "unavailable" | "preview";
type ReviewFlowStatus = "running" | "returned" | "failed" | "stopped" | "no_result";
export type ReviewFlowSummary = { id: string; kind: ReviewFlowKind; at: number; endedAt?: number;
  status: ReviewFlowStatus; verdict?: ReviewFlowVerdict };
type SavedReviewFlow = ReviewFlowSummary & { token: string };
/** Host-only runtime linkage. Never included in the model's prompt or a provider request. */
export type ReviewFlowScope = { id: string; root: string; kind: ReviewFlowKind; token: string; started?: Promise<void> };
const activeReviews = new Map<string, string>();
const reviewKind = (root: string) => "flow-review:" + root;
const reviewKey = (root: string, id: string) => root + "\0" + id;
export function reviewFlowScope(root: string, kind: ReviewFlowKind, id = "review-" + randomUUID()): ReviewFlowScope {
  return { id, root, kind, token: randomUUID() };
}
async function startReviewFlow(store: Store, scope: ReviewFlowScope, at: number) {
  if (!scope.started) {
    activeReviews.set(reviewKey(scope.root, scope.id), scope.token);
    scope.started = store.transaction(async () => {
      const prev = await store.object<SavedReviewFlow>(reviewKind(scope.root), scope.id);
      await store.save(reviewKind(scope.root), scope.id, {
        id: scope.id, kind: scope.kind, at: prev?.kind === scope.kind ? Math.min(prev.at, at) : at,
        token: scope.token, status: "running",
      } satisfies SavedReviewFlow);
    }).then(() => {}, () => {}); // telemetry only
  }
  await scope.started;
}
/** Lazily created on the first real model call. Local/cached/OFF checks invent no review stage.
 * A stale worker cannot overwrite a restarted review's status. */
export async function finishReviewFlow(store: Store, scope: ReviewFlowScope, status: "returned" | "failed" | "stopped",
  verdict: ReviewFlowVerdict, notify?: () => void) {
  if (!scope.started) return;
  await scope.started;
  try {
    await store.transaction(async () => {
      const row = await store.object<SavedReviewFlow>(reviewKind(scope.root), scope.id);
      if (!row || row.token !== scope.token) return;
      await store.save(reviewKind(scope.root), scope.id, { ...row, endedAt: Date.now(), status, verdict });
      if (notify) store.afterCommit(notify);
    });
  } catch { /* telemetry cannot change the review's outcome */ }
  finally { if (activeReviews.get(reviewKey(scope.root, scope.id)) === scope.token) activeReviews.delete(reviewKey(scope.root, scope.id)); }
}

export type FlowRole = "planner" | "verifier" | "audit";
export type FlowCallLink = { sessionId?: string; startMsgSeq?: number; runId?: string };
// Historical receipts keep their original role for the session viewer.
export type FlowCall = { id: string; role: FlowRole | "precheck"; at: number; anchor: number; status: string;
  endedAt?: number; receipt?: boolean; retry?: boolean; section?: number;
  sessionId?: string; startMsgSeq?: number; runId?: string; reviewGroupId?: string; reviewGroupKind?: ReviewFlowKind };
export const FLOW_MAX = 512;
const live = new Set<string>();
let sequence = 0;
const kind = (session: string) => "flow-call:" + session;
export const FLOW_CUTOFF = "flow-call-cutover";

// Record only the transport boundary. No question, response, paths, model configuration or transcript.
// A failed observability write must never retry a provider request or change a delivery verdict.
export async function tracedFlowCall<T>(store: Store, session: string, role: FlowRole, signal: AbortSignal,
  retry: boolean, notify: () => void, invoke: (link?: (info: FlowCallLink) => void, callId?: string) => Promise<T>, review?: ReviewFlowScope) {
  signal.throwIfAborted();
  let anchor = 0;
  try {
    anchor = await store.lastSeq(session);
    if (await store.object(FLOW_CUTOFF, session) == null)
      await store.run("INSERT OR IGNORE INTO objects(kind,id,data) VALUES(?,?,?)",
        FLOW_CUTOFF, session, JSON.stringify(anchor));
  } catch { /* best effort */ }
  signal.throwIfAborted();
  const at = Date.now(), id = at.toString(36).padStart(11, "0") + "-" + (++sequence).toString(36).padStart(8, "0") + "-" + randomUUID();
  const group = role === "audit" && review?.root === session ? review : undefined;
  if (group) await startReviewFlow(store, group, at);
  signal.throwIfAborted();
  const row: FlowCall = { id, role, at, anchor, status: "running", ...(retry && { retry }),
    ...(group && { reviewGroupId: group.id, reviewGroupKind: group.kind }) };
  live.add(id);
  const publish = async (snapshot: FlowCall) => {
    try {
      if (snapshot.status === "running") await store.save(kind(session), id, snapshot);
      else await store.run("UPDATE objects SET data=? WHERE kind=? AND id=?", JSON.stringify(snapshot), kind(session), id);
      store.afterCommit(notify);
    } catch { /* telemetry only */ }
  };
  let started = publish({ ...row });
  const attach = (info: FlowCallLink) => {
    if (info.sessionId) row.sessionId = info.sessionId;
    if (Number.isFinite(info.startMsgSeq) && info.startMsgSeq! > 0) row.startMsgSeq = info.startMsgSeq;
    if (info.runId) row.runId = info.runId;
    started = started.then(() => publish({ ...row }));
  };
  try {
    const result = await invoke(attach, id);
    row.status = "returned";
    return result;
  } catch (error) {
    row.status = signal.aborted ? "stopped" : "failed";
    throw error;
  } finally {
    row.endedAt = Date.now();
    if (signal.aborted) row.status = "stopped";
    try { await started; await publish(row); } finally { live.delete(id); }
  }
}

export async function readFlowCalls(store: Store, session: string) {
  const [rows, cutoff] = await Promise.all([
    store.all("SELECT data FROM objects WHERE kind=? ORDER BY id DESC LIMIT ?", kind(session), FLOW_MAX + 1),
    store.object<number>(FLOW_CUTOFF, session),
  ]);
  const calls = rows.map(r => JSON.parse(r.data) as FlowCall).map(r => r.status === "running" && !live.has(r.id)
    ? { ...r, status: "no_result" } : r);
  let more = calls.length > FLOW_MAX;
  if (!more && cutoff !== 0) {
    const tracedAuditIds = new Set(calls.filter(c => c.role === "audit" || c.role === "precheck").map(c => c.id));
    // Pre-instrumentation receipts are proof of a completed response, NOT its start time.
    // Never infer a call from a generic task_complete, a missing configuration, a cache hit, or prose.
    const receipts = await store.flowReceiptRows(session, cutoff ?? Number.MAX_SAFE_INTEGER, FLOW_MAX + 1);
    more = receipts.length > FLOW_MAX;
    for (const r of receipts) {
      const at = Number(r.at), anchor = Number(r.seq);
      const base = { at, anchor, receipt: true };
      if (!Number.isSafeInteger(at) || at <= 0) continue;
      if ((r.adviser === "planner" && r.verdict === "planned") ||
        (r.adviser === "verifier" && ["reviewed","gaps"].includes(r.verdict)))
        calls.push({ ...base, id: "receipt-" + anchor, role: r.adviser, status: r.verdict });
      let diagnostics: any;
      try { diagnostics = JSON.parse(r.reviews || "[]"); } catch { continue; }
      if (!Array.isArray(diagnostics)) continue;
      for (const [index, a] of diagnostics.entries()) {
        // Old attempts start before model resolution. Only a returned answer or recorded output
        // proves a call. No invented starts/durations for simultaneous sections or rolled-up prechecks.
        if (!a || a.outcome === "reused" ||
          // A missing legacy cutover marker does not permit a synthetic copy
          // of an exact raw transport that is already visible.
          (typeof a.flowCallId === "string" && tracedAuditIds.has(a.flowCallId)) ||
          !(a.outcome === "received" || Number.isFinite(a.firstOutputMs) || a.outputTokens > 0)) continue;
        calls.push({ ...base, id: "audit-receipt-" + anchor + "-" + index,
          role: a.precheck ? "precheck" : "audit", status: a.verdict === "gaps" || a.precheckResult === "gaps" ? "gaps" :
            a.outcome === "received" ? "returned" : "stopped",
          ...(a.retry === true && { retry: true }), ...(Number.isSafeInteger(a.section) && { section: a.section }) });
      }
    }
  }
  calls.sort((a,b) => a.at - b.at || a.anchor - b.anchor || (a.receipt || b.receipt ? 0 : a.id.localeCompare(b.id)));
  const visible = calls.slice(-FLOW_MAX);
  const ids = [...new Set(visible.flatMap(c => c.role === "audit" && c.reviewGroupId ? [c.reviewGroupId] : []))];
  const groups: Record<string, ReviewFlowSummary> = {};
  const records = ids.length ? await store.objectsByIds<SavedReviewFlow>(reviewKind(session), ids).catch(() => new Map<string,SavedReviewFlow>()) : new Map<string,SavedReviewFlow>();
  for (const [id, row] of records) {
    if (!row || row.id !== id || !["delivery","preview"].includes(row.kind)) continue;
    const { token, ...summary } = row;
    if (summary.status === "running" && activeReviews.get(reviewKey(session, id)) !== token) summary.status = "no_result";
    groups[id] = summary;
  }
  return { calls: visible, truncated: more || calls.length > FLOW_MAX, ...(Object.keys(groups).length && { reviewGroups: groups }) };
}
