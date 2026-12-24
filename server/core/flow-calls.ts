import { randomUUID } from "node:crypto";
import type { Store } from "./store";

export type FlowRole = "planner" | "verifier" | "audit";
export type FlowCallLink = { sessionId?: string; startMsgSeq?: number; runId?: string };
// Historical receipts keep their original role for the session viewer.
export type FlowCall = { id: string; role: FlowRole | "precheck"; at: number; anchor: number; status: string;
  endedAt?: number; receipt?: boolean; retry?: boolean; section?: number;
  sessionId?: string; startMsgSeq?: number; runId?: string };
export const FLOW_MAX = 512;
const live = new Set<string>();
let sequence = 0;
const kind = (session: string) => "flow-call:" + session;
export const FLOW_CUTOFF = "flow-call-cutover";

// Record only the transport boundary. No question, response, paths, model configuration or transcript.
// A failed observability write must never retry a provider request or change a delivery verdict.
export async function tracedFlowCall<T>(store: Store, session: string, role: FlowRole, signal: AbortSignal,
  retry: boolean, notify: () => void, invoke: (link?: (info: FlowCallLink) => void, callId?: string) => Promise<T>) {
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
  const row: FlowCall = { id, role, at, anchor, status: "running", ...(retry && { retry }) };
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
          !(a.outcome === "received" || Number.isFinite(a.firstOutputMs) || a.outputTokens > 0)) continue;
        calls.push({ ...base, id: "audit-receipt-" + anchor + "-" + index,
          role: a.precheck ? "precheck" : "audit", status: a.verdict === "gaps" || a.precheckResult === "gaps" ? "gaps" :
            a.outcome === "received" ? "returned" : "stopped",
          ...(a.retry === true && { retry: true }), ...(Number.isSafeInteger(a.section) && { section: a.section }) });
      }
    }
  }
  calls.sort((a,b) => a.at - b.at || a.anchor - b.anchor || (a.receipt || b.receipt ? 0 : a.id.localeCompare(b.id)));
  return { calls: calls.slice(-FLOW_MAX), truncated: more || calls.length > FLOW_MAX };
}
