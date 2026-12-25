import { createHash } from "node:crypto";
import { cleanDiagnosticText } from "./diagnostic-redaction";
import type { Message, Session, Store } from "./store";
import { readFlowCalls } from "./flow-calls";
import type { Redactor } from "./util";

// Capture the actual visible text messages supplied by Engine, not an
// approximation of the provider's private payload. Keep diagnostic I/O bounded.
const MAX_COMPONENT_CHARS = 8 * 1024 * 1024;
const MAX_CALL_CHARS = 2 * 1024 * 1024;
const CHUNK_CHARS = 16 * 1024;
const MAX_HISTORY = 128;
const MAX_SESSION_BYTES = 64 * 1024 * 1024;
const MAX_SESSION_CALLS = 128;
export const auditInputManifestKind = (root: string) => "flow-audit-input:" + root;
export const auditInputChunkKind = (root: string) => "flow-audit-input-chunk:" + root;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const validCall = (id: string) => /^[a-z\d-]{1,128}$/i.test(id);
// The opaque scope binds a snapshot to the actual task/owner/group at send
// time. Root IDs can survive reassignment; new permissions cannot recover a
// previous owner's retained payload or share a chunk across that boundary.
function scopeOf(root: Session) {
  return digest(JSON.stringify([root.id,root.ownerId,root.employeeId,root.taskId,root.groupId,root.taskGroupId,root.botUserId,root.phaseParent,root.stageSource]));
}
type Source = "history" | "input" | "recovery";
type Component = {
  index: number;
  source: Source;
  role: "user" | "assistant" | "excluded";
  originalChars: number;
  savedChars: number;
  redacted: boolean;
  truncated: boolean;
  omitted?: "sensitive_content" | "non_visible_role" | "component_size_limit" | "call_size_limit" | "non_text";
  chunks: string[];
};
type InputArchive = {
  schema: 1;
  callId: string;
  scope: string;
  at: number;
  historyTotal: number;
  historyOmitted: number;
  originalChars: number;
  savedChars: number;
  retainedBytes: number;
  components: Component[];
};
type ArchiveSource = { source: Source; role: Component["role"]; index: number; text: string };
function safeSlice(text: string, at: number, size: number) {
  let end = Math.min(text.length, at + size);
  // Chunk boundaries must not split Unicode surrogate pairs.
  if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
  return text.slice(at, end);
}
function publicComponent(c: Component) {
  const { chunks, ...meta } = c;
  return { ...meta, pages: chunks.length };
}
function publicManifest(row: InputArchive) {
  return {
    schema: row.schema, state: "recorded" as const,
    coverage: "host_visible_text_before_provider" as const,
    callId: row.callId, at: row.at,
    historyTotal: row.historyTotal, historyOmitted: row.historyOmitted,
    originalChars: row.originalChars, savedChars: row.savedChars,
    excluded: ["system_and_developer_prompts", "private_reasoning", "provider_payload", "non_text_fields"],
    limits: { chunkChars: CHUNK_CHARS, callChars: MAX_CALL_CHARS, componentScanChars: MAX_COMPONENT_CHARS, historyTurns: MAX_HISTORY,
      sessionBytes: MAX_SESSION_BYTES, sessionCalls: MAX_SESSION_CALLS },
    components: row.components.map(publicComponent),
  };
}

export async function archiveAuditInput(store: Store, root: string, callId: string, input: string,
  history: readonly Message[] | undefined, recovery: string | undefined, redact: Redactor, sourceRoot?: Session) {
  if (!validCall(callId)) return false;
  try {
    const expectedScope = sourceRoot && scopeOf(sourceRoot);
    const initialRoot = await store.session(root).catch(() => undefined);
    if (!initialRoot || initialRoot.phaseParent || initialRoot.stageSource || (sourceRoot && (sourceRoot.id !== root || expectedScope !== scopeOf(initialRoot)))) return false;
    const scope = expectedScope || scopeOf(initialRoot);
    const turns = Array.isArray(history) ? history : [];
    // Preserve the provider-facing order; prioritize the new input and recovery
    // over older context if a call exceeds the archive budget.
    const historyOmitted = Math.max(0, turns.length - MAX_HISTORY);
    const sources: ArchiveSource[] = turns.slice(historyOmitted).map((m, i) => ({
      source: "history", role: m.role === "user" || m.role === "assistant" ? m.role : "excluded",
      index: historyOmitted + i, text: typeof m.text === "string" ? m.text : "",
    }));
    sources.push({ source: "input", role: "user", index: turns.length, text: input });
    if (recovery) sources.push({ source: "recovery", role: "user", index: turns.length + 1, text: recovery });
    let remaining = MAX_CALL_CHARS;
    const chunks = new Map<string, string>();
    const components: Component[] = [];
    for (const s of [...sources].reverse()) {
      const { text, ...identity } = s;
      const c: Component = { ...identity, originalChars: text.length, savedChars: 0, redacted: false, truncated: false, chunks: [] };
      if (s.role === "excluded") c.omitted = "non_visible_role";
      else if (!text) c.omitted = "non_text";
      else if (text.length > MAX_COMPONENT_CHARS) c.omitted = "component_size_limit";
      else if (!remaining) c.omitted = "call_size_limit";
      else {
        // Run all credential/envelope detection before slicing. A credential
        // spanning chunk boundaries must never become two harmless-looking pieces.
        const registered = redact.text(text);
        const clean = cleanDiagnosticText(registered, Number.MAX_SAFE_INTEGER);
        if (clean?.omitted) c.omitted = "sensitive_content";
        else {
          const sanitized = clean && "text" in clean ? clean.text : registered;
          c.redacted = sanitized !== text;
          const saved = safeSlice(sanitized, 0, remaining);
          c.savedChars = saved.length;
          c.truncated = saved.length < sanitized.length;
          remaining -= saved.length;
          for (let i = 0; i < saved.length;) {
            const page = safeSlice(saved, i, CHUNK_CHARS);
            const key = scope + ":" + digest(page);
            chunks.set(key, page); // dedupe identical redacted chunks within this root
            c.chunks.push(key);
            i += page.length;
          }
        }
      }
      components.push(c);
    }
    components.reverse();
    const row: InputArchive = {
      schema: 1, callId, scope, at: Date.now(), historyTotal: turns.length, historyOmitted,
      originalChars: turns.reduce((n, m) => n + (typeof m.text === "string" ? m.text.length : 0), 0) + input.length + (recovery?.length || 0),
      savedChars: components.reduce((n, c) => n + c.savedChars, 0),
      retainedBytes: 0, components,
    };
    row.retainedBytes = [...chunks.values()].reduce((n, text) => n + Buffer.byteLength(JSON.stringify(text)) + 128, 0)
      + Buffer.byteLength(JSON.stringify(row)) + 128;
    await store.transaction(async () => {
      // An old callback must not recreate data after its root was deleted.
      const rootSession = await store.session(root).catch(() => undefined);
      if (!rootSession || scopeOf(rootSession) !== scope) throw Error("archive root scope changed");
      const trace = await store.object<{id: string; role: string}>("flow-call:" + root, callId);
      if (!trace || trace.id !== callId || trace.role !== "audit") throw Error("archive flow no longer exists");
      const existing = await store.object<InputArchive>(auditInputManifestKind(root), callId);
      if (existing) { if (existing.scope !== scope) throw Error("archive scope changed"); return; } // immutable, exact call identity
      const manifests = (await store.objects<InputArchive>(auditInputManifestKind(root))).sort((a,b) => b.at - a.at || b.callId.localeCompare(a.callId));
      let bytes = row.retainedBytes, retained = 1;
      const kept = new Set(chunks.keys());
      const removed = new Set<string>();
      // Conservatively budget each call's logical stored bytes; physical chunks
      // are content-addressed within this root only. No cross-task dedupe/grants.
      for (const prior of manifests) {
        const refs = prior.components.flatMap(c => c.chunks);
        if (retained < MAX_SESSION_CALLS && bytes + prior.retainedBytes <= MAX_SESSION_BYTES) {
          bytes += prior.retainedBytes;
          retained++;
          refs.forEach(k => kept.add(k));
        } else if (validCall(prior.callId)) {
          refs.forEach(k => removed.add(k));
          await store.remove(auditInputManifestKind(root), prior.callId);
        }
      }
      const garbage = [...removed].filter(k => !kept.has(k));
      for (let i = 0; i < garbage.length; i += 200) {
        const batch = garbage.slice(i, i + 200);
        await store.run("DELETE FROM objects WHERE kind=? AND id IN (" + batch.map(() => "?").join(",") + ")",
          auditInputChunkKind(root), ...batch);
      }
      // Batch inserts cap writer round-trips; duplicate redacted chunks share
      // exact text only inside this authorized root.
      const entries = [...chunks.entries()];
      for (let i = 0; i < entries.length; i += 16) {
        const batch = entries.slice(i, i + 16);
        await store.run("INSERT OR IGNORE INTO objects(kind,id,data) VALUES" + batch.map(() => "(?,?,?)").join(","),
          ...batch.flatMap(([key, text]) => [auditInputChunkKind(root), key, JSON.stringify(text)]));
      }
      await store.save(auditInputManifestKind(root), callId, row);
    });
    return true;
  } catch {
    return false; // diagnostics may fail; never retry or alter the audit verdict
  }
}

async function exactArchive(store: Store, root: Session, callId: string) {
  if (!validCall(callId) || root.phaseParent || root.stageSource) return;
  const current = await store.session(root.id).catch(() => undefined);
  if (!current || scopeOf(current) !== scopeOf(root)) return;
  // Exact root and flow-call identity, never guess by section/timing.
  const call = await store.object<{id: string; role: string}>("flow-call:" + root.id, callId);
  if (call?.role !== "audit" || call.id !== callId) return;
  const row = await store.object<InputArchive>(auditInputManifestKind(root.id), callId);
  if (row?.schema === 1 && row.callId === callId && row.scope === scopeOf(root)) return row;
}
export async function readAuditInputManifest(store: Store, root: Session, callId: string) {
  const row = await exactArchive(store, root, callId);
  if (row) return publicManifest(row);
  if (!validCall(callId) || root.phaseParent || root.stageSource) return;
  const current = await store.session(root.id).catch(() => undefined);
  if (!current || scopeOf(current) !== scopeOf(root)) return;
  const trace = await store.object<{id: string; role: string; archiveCapture?: boolean}>("flow-audit:" + root.id, callId);
  if (trace && trace.id === callId && trace.role === "audit") {
    return { state: trace.archiveCapture === true ? "expired_or_missing" as const
      : trace.archiveCapture === false ? "capture_failed" as const : "historical_not_archived" as const };
  }
  const flow = await readFlowCalls(store, root.id);
  if (flow.calls.some(c => c.id === callId && (c.role === "audit" || c.role === "precheck")))
    return { state: "historical_not_archived" as const };
}
async function readChunk(store: Store, root: string, row: InputArchive, c: Component, page: number) {
  if (!Number.isSafeInteger(page) || page < 0 || page >= c.chunks.length) return;
  const current = await store.session(root).catch(() => undefined);
  if (!current || scopeOf(current) !== row.scope) return;
  const key = c.chunks[page]!;
  const text = await store.object<string>(auditInputChunkKind(root), key);
  if (typeof text !== "string" || text.length > CHUNK_CHARS || row.scope + ":" + digest(text) !== key) return;
  return { component: c.index, page, text, chars: text.length, pages: c.chunks.length };
}
export async function readAuditInputChunk(store: Store, root: Session, callId: string, component: number, page: number) {
  const row = await exactArchive(store, root, callId);
  const c = row?.components.find(c => c.index === component);
  if (row && c) return await readChunk(store, root.id, row, c, page);
}

// Bound combined expert export separately. The manifest is explicit even when
// content is omitted; the paginated authorized view can fetch retained chunks.
export async function exportAuditInput(store: Store, root: Session, callId: string, budget: number, signal: AbortSignal) {
  const row = await exactArchive(store, root, callId);
  if (!row) return await readAuditInputManifest(store, root, callId);
  const meta = publicManifest(row);
  let used = Buffer.byteLength(JSON.stringify(meta));
  const content: { component: number; page: number; text: string }[] = [];
  let omittedPages = 0, missingPages = 0;
  for (const c of row.components) for (let page = 0; page < c.chunks.length; page++) {
    signal.throwIfAborted();
    if (used + 256 >= budget) { omittedPages++; continue; }
    const chunk = await readChunk(store, root.id, row, c, page);
    if (!chunk) { missingPages++; continue; }
    const value = { component: c.index, page, text: chunk.text };
    const size = Buffer.byteLength(JSON.stringify(value)) + 1;
    if (used + size + 256 > budget) { omittedPages++; continue; }
    content.push(value);
    used += size;
  }
  return { ...meta, content, omittedPages, missingPages, ...(omittedPages && { exportOmission: "export_detail_budget" }) };
}
