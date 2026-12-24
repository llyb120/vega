import { PassThrough, type Readable } from "node:stream";
import { constants as zlibConstants, createGzip } from "node:zlib";
import { Context } from "./context";
import type { Engine } from "./engine";
import type { Message, Session, Store } from "./store";

export const EXPORT_BATCH_SIZE = 200;
export const EXPORT_CONTEXT_MAX_MESSAGES = 500;

const PHASE_SCENES = new Map<string, string>([
  ["code_agent", "coding"],
  ["browser_agent", "computer"],
  ["ui_polish_agent", "ui_polish"],
]);

type LightMessage = {
  seq: number;
  role?: string;
  text?: string;
  isLegacyReturnNotice: boolean;
  toolScene?: string;
  agentPhase?: { seq: number; name: string; callId?: string };
  callId?: string;
  name?: string;
  phaseReturned?: boolean;
  error?: boolean;
  calls?: { id: string; name: string; task?: unknown; resumePhase?: string }[];
};

type PhaseEntry = {
  seq: number;
  name: string;
  callId?: string;
  task?: unknown;
  status: string;
  executor?: unknown;
  phaseSession?: string;
  resumedBySeq?: number;
  checkpointed?: boolean;
  checkpointTrigger?: string;
  budgetStats?: Record<string, unknown>;
  evidence?: Record<string, unknown>;
  verificationStatus?: string;
  unmetChecks?: string[];
  diagnostics?: Record<string, unknown>;
  resultArchived?: boolean;
  resultArchivePath?: string;
  resultSeq?: number;
  messageSeqs: number[];
};

const parseJsonSafe = (text?: string) => {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

function toLightMessage(m: Message, seq: number): LightMessage {
  const isLegacyReturnNotice =
    m.role === "user" &&
    typeof m.text === "string" &&
    m.text.startsWith("[Runtime: scene result is completed data,");
  const calls = Array.isArray(m.calls)
    ? m.calls.map((c) => ({
        id: c.id,
        name: c.name,
        ...(PHASE_SCENES.has(c.name)
          ? {
              task: c.arguments?.task,
              ...(typeof c.arguments?.resumePhase === "string" && c.arguments.resumePhase.trim()
                ? { resumePhase: c.arguments.resumePhase.trim() }
                : {}),
            }
          : {}),
      }))
    : undefined;
  return {
    seq,
    role: m.role,
    // Keep text only when needed for tool phase receipt parsing (not huge general outputs).
    text: m.role === "tool" && m.name && PHASE_SCENES.has(m.name) ? m.text : undefined,
    isLegacyReturnNotice,
    toolScene: m.toolScene,
    agentPhase: m.agentPhase,
    callId: m.callId,
    name: m.name,
    phaseReturned: m.phaseReturned,
    error: m.error,
    calls,
  };
}

/**
 * Streaming equivalent of web/src/agent-phases.js `phaseIndex()`.
 * Keeps O(phases) memory using a single-message lookahead buffer for legacy phase detection.
 */
export class PhaseIndexTracker {
  private phases = new Map<string, PhaseEntry>();
  private pending = new Map<string, PhaseEntry>();
  private resumeTargets = new WeakMap<PhaseEntry, string>();
  private legacy?: PhaseEntry;
  private buffered?: LightMessage;

  private keyFor(seq: number, callId?: string) {
    return callId ? `${seq}:${callId}` : String(seq);
  }

  private phaseFor(seq: number, name: string, callId?: string) {
    const key = this.keyFor(seq, callId);
    let entry = this.phases.get(key);
    if (!entry) {
      entry = {
        seq,
        name,
        ...(callId ? { callId } : {}),
        status: "unconfirmed",
        messageSeqs: [],
      };
      this.phases.set(key, entry);
    }
    return entry;
  }

  push(m: Message, seq: number) {
    const light = toLightMessage(m, seq);
    if (this.buffered) this.process(this.buffered, light);
    this.buffered = light;
  }

  finish(): PhaseEntry[] {
    if (this.buffered) {
      this.process(this.buffered, undefined);
      this.buffered = undefined;
    }
    const ordered = [...this.phases.values()];
    const pendingPausedBySession = new Map<string, PhaseEntry[]>();
    for (const entry of ordered) {
      const targetSession = entry.phaseSession || this.resumeTargets.get(entry);
      if (targetSession) {
        const pausedList = pendingPausedBySession.get(targetSession);
        if (pausedList?.length) {
          for (const paused of pausedList) {
            if (paused !== entry) paused.resumedBySeq = entry.seq;
          }
          pendingPausedBySession.delete(targetSession);
        }
      }
      if ((entry.status === "paused_for_lock" || entry.status === "queued") && entry.phaseSession) {
        const list = pendingPausedBySession.get(entry.phaseSession) || [];
        list.push(entry);
        pendingPausedBySession.set(entry.phaseSession, list);
      }
    }
    return ordered;
  }

  private process(m: LightMessage, next: LightMessage | undefined) {
    const phaseCalls =
      m.role === "assistant" && Array.isArray(m.calls)
        ? m.calls.filter((c) => PHASE_SCENES.has(c.name))
        : [];
    if (!m.agentPhase && phaseCalls.length && (!m.toolScene || m.toolScene === "lightweight")) {
      this.legacy = undefined;
      const multi = phaseCalls.length > 1;
      for (const call of phaseCalls) {
        const p = this.phaseFor(m.seq, call.name, multi ? call.id : undefined);
        p.callId = call.id;
        p.task = call.task;
        if (call.resumePhase) this.resumeTargets.set(p, call.resumePhase);
        p.messageSeqs.push(m.seq);
        this.pending.set(call.id, p);
      }
      return;
    }

    let p = m.agentPhase
      ? this.phases.get(this.keyFor(m.agentPhase.seq, m.agentPhase.callId)) ||
        (m.role === "tool" && m.callId ? this.pending.get(m.callId) : undefined) ||
        this.phaseFor(m.agentPhase.seq, m.agentPhase.name, m.agentPhase.callId)
      : undefined;

    if (!p && m.role === "tool" && m.callId) {
      p = this.pending.get(m.callId);
      this.pending.delete(m.callId);
    } else if (m.role === "tool" && m.callId) {
      this.pending.delete(m.callId);
    } else if (!p && this.legacy) {
      if (
        m.toolScene === PHASE_SCENES.get(this.legacy.name) ||
        (m.role === "assistant" && next?.isLegacyReturnNotice)
      ) {
        p = this.legacy;
      } else if (m.isLegacyReturnNotice) {
        this.legacy.status = "returned";
        this.legacy = undefined;
      } else {
        this.legacy = undefined;
      }
    }

    if (!p) return;
    p.messageSeqs.push(m.seq);
    for (const c of m.calls || []) this.pending.set(c.id, p);
    if (m.phaseReturned) p.status = "returned";
    if (m.role === "tool" && m.name === p.name && (!p.callId || m.callId === p.callId)) {
      const receipt = parseJsonSafe(m.text);
      p.executor = receipt?.executor;
      if (typeof receipt?.phaseSession === "string") p.phaseSession = receipt.phaseSession;
      if (receipt?.checkpointed === true) p.checkpointed = true;
      const checkpointTrigger =
        typeof receipt?.checkpointTrigger === "string" && receipt.checkpointTrigger
          ? receipt.checkpointTrigger
          : typeof receipt?.checkpoint?.trigger === "string" && receipt.checkpoint.trigger
            ? receipt.checkpoint.trigger
            : undefined;
      if (checkpointTrigger) p.checkpointTrigger = checkpointTrigger;
      if (receipt?.budgetStats && typeof receipt.budgetStats === "object" && !Array.isArray(receipt.budgetStats)) {
        p.budgetStats = receipt.budgetStats;
      }
      if (receipt?.evidence && typeof receipt.evidence === "object") p.evidence = receipt.evidence;
      const isLockPaused = receipt?.status === "paused_for_lock" || receipt?.status === "queued";
      if (!isLockPaused && typeof receipt?.verificationStatus === "string") p.verificationStatus = receipt.verificationStatus;
      if (!isLockPaused && Array.isArray(receipt?.unmetChecks)) {
        const unmet = receipt.unmetChecks.filter((item: unknown): item is string => typeof item === "string" && item.length > 0);
        if (unmet.length) p.unmetChecks = unmet;
      }
      if (receipt?.diagnostics && typeof receipt.diagnostics === "object" && !Array.isArray(receipt.diagnostics)) {
        p.diagnostics = receipt.diagnostics;
      }
      if (receipt?.resultArchived === true) p.resultArchived = true;
      if (typeof receipt?.resultArchivePath === "string" && receipt.resultArchivePath) {
        p.resultArchivePath = receipt.resultArchivePath;
      }
      if (typeof receipt?.result === "string") p.resultSeq = m.seq;
      if (receipt?.status === "paused_for_lock") {
        p.status = "paused_for_lock";
        delete p.verificationStatus;
        delete p.unmetChecks;
      } else if (receipt?.status === "queued") {
        p.status = "queued";
        delete p.verificationStatus;
        delete p.unmetChecks;
      } else if (m.error) p.status = "error";
      else if (receipt?.status === "blocked") p.status = "blocked";
      else if (receipt?.status === "interrupted_by_steer") p.status = "interrupted";
      else if (receipt?.executor) p.status = "returned";
      else if (!m.agentPhase && receipt?.scene === PHASE_SCENES.get(p.name)) this.legacy = p;
    }
  }
}

export function safeExportFilename(sessionId: string) {
  const safe = String(sessionId || "session").replace(/[^a-zA-Z0-9._-]/g, "_");
  return `vega-session-${safe}.json`;
}

async function writeChunk(stream: PassThrough, chunk: string, isAborted: () => boolean): Promise<boolean> {
  if (isAborted() || stream.destroyed || stream.writableEnded) return false;
  if (!stream.write(chunk)) {
    await new Promise<void>((resolve) => {
      const done = () => {
        stream.off("drain", done);
        stream.off("close", done);
        stream.off("error", done);
        resolve();
      };
      stream.once("drain", done);
      stream.once("close", done);
      stream.once("error", done);
    });
  }
  return !isAborted() && !stream.destroyed && !stream.writableEnded;
}

async function streamMessageArray(
  store: Store,
  sessionId: string,
  out: PassThrough,
  isAborted: () => boolean,
  batchSize: number,
  onRow?: (message: Message, seq: number) => void,
): Promise<boolean> {
  if (!(await writeChunk(out, "[", isAborted))) return false;
  let after = 0;
  let first = true;
  for (;;) {
    if (isAborted() || out.destroyed) return false;
    const rows = (await store.all(
      "SELECT seq,data FROM messages WHERE session=? AND seq>? ORDER BY seq LIMIT ?",
      sessionId,
      after,
      batchSize,
    )) as { seq: number; data: string }[];
    if (!rows.length) break;
    for (const row of rows) {
      const seq = Number(row.seq);
      const parsed = JSON.parse(row.data) as Message;
      onRow?.(parsed, seq);
      // Reuse raw DB JSON string when seq already matches to avoid re-serializing large tool outputs.
      const serialized = parsed.seq === seq ? row.data : JSON.stringify({ ...parsed, seq });
      const piece = (first ? "\n" : ",\n") + serialized;
      first = false;
      if (!(await writeChunk(out, piece, isAborted))) return false;
    }
    after = Number(rows[rows.length - 1].seq);
    if (rows.length < batchSize) break;
  }
  return writeChunk(out, first ? "]" : "\n]", isAborted);
}

export type SessionExportOptions = {
  canWrite?: boolean;
  gzip?: boolean;
  batchSize?: number;
  contextMaxMessages?: number;
  signal?: AbortSignal;
  canReadPhase?: (child: Session) => Promise<boolean>;
  expertDiagnostics?: (signal: AbortSignal) => AsyncIterable<string>;
};

/**
 * Streams a complete session export JSON directly from cursor-paginated DB queries.
 * Guarantees sub-second TTFB, constant memory regardless of session size, and zero full-body JSON.stringify.
 */
export function createSessionExportStream(
  engine: Pick<Engine, "store" | "active" | "config"> & { systemConfig?: () => Promise<any> },
  session: Session,
  options: SessionExportOptions = {},
): { stream: Readable; gzip: boolean; abort: () => void } {
  const store = engine.store;
  const key = session.id;
  const canWrite = !!options.canWrite;
  const useGzip = !!options.gzip;
  const batchSize = Math.max(1, options.batchSize ?? EXPORT_BATCH_SIZE);
  const contextMaxMessages = options.contextMaxMessages ?? EXPORT_CONTEXT_MAX_MESSAGES;

  const raw = new PassThrough({ highWaterMark: 64 * 1024 });
  const gzipStream = useGzip ? createGzip({ level: 5 }) : undefined;
  const output: Readable = gzipStream ? raw.pipe(gzipStream) : raw;

  const controller = new AbortController();
  const isAborted = () => controller.signal.aborted || !!options.signal?.aborted;
  const abort = () => {
    controller.abort();
    raw.destroy();
    gzipStream?.destroy();
  };
  options.signal?.addEventListener("abort", abort, { once: true });
  raw.once("close", () => {
    controller.abort();
  });
  if (gzipStream) raw.on("error", error => gzipStream.destroy(error));
  gzipStream?.once("close", () => {
    controller.abort();
    raw.destroy();
  });

  const flushGzip = () => {
    if (gzipStream && !gzipStream.destroyed && !gzipStream.writableEnded) {
      try {
        gzipStream.flush(zlibConstants.Z_SYNC_FLUSH);
      } catch {}
    }
  };

  void (async () => {
    try {
      // Flush header fields immediately for millisecond-level TTFB before scanning DB tables.
      const head =
        `{"exportedAt":${JSON.stringify(new Date().toISOString())}` +
        `,"session":${JSON.stringify(session)}` +
        `,"running":${JSON.stringify(engine.active.has(key))}` +
        `,"canWrite":${JSON.stringify(canWrite)}`;
      if (!(await writeChunk(raw, head, isAborted))) return;
      flushGzip();

      const [foldRows, countRow] = await Promise.all([
        store.all("SELECT data FROM folds WHERE session=?", key),
        store.one("SELECT COUNT(*) n FROM messages WHERE session=?", key),
      ]);
      if (isAborted()) return;

      const folds = foldRows.map((r: any) => JSON.parse(r.data));
      const messageCount = Number((countRow as any)?.n) || 0;
      let metaChunk = `,"folds":${JSON.stringify(folds)}`;

      if (messageCount <= contextMaxMessages) {
        const context = await (await Context.open(store, key)).status();
        if (isAborted()) return;
        metaChunk += `,"context":${JSON.stringify(context)}`;
      } else {
        metaChunk += `,"context":${JSON.stringify({ skipped: true, messageCount, reason: "large_session_export" })}`;
      }

      if (!(await writeChunk(raw, metaChunk + `,"messages":`, isAborted))) return;
      flushGzip();

      const tracker = new PhaseIndexTracker();
      const wroteMessages = await streamMessageArray(store, key, raw, isAborted, batchSize, (m, seq) => {
        tracker.push(m, seq);
      });
      if (!wroteMessages) return;

      const agentPhases = tracker.finish();
      if (!(await writeChunk(raw, `,"agentPhases":${JSON.stringify(agentPhases)}`, isAborted))) return;

      if (!session.phaseRole) {
        const parentId = session.phaseParent;
        const rootId = parentId || key;
        const siblings = await store.sessionsByStageSource(rootId);
        if (isAborted()) return;
        const childPhases: Session[] = [];
        for (const item of siblings) {
          if (isAborted()) return;
          if (item.phaseRole && (!options.canReadPhase || await options.canReadPhase(item))) childPhases.push(item);
        }
        if (childPhases.length) {
          if (!(await writeChunk(raw, `,"phaseTranscripts":{`, isAborted))) return;
          for (let i = 0; i < childPhases.length; i++) {
            const child = childPhases[i];
            const prefix = (i === 0 ? "" : ",") + JSON.stringify(child.id) + ":";
            if (!(await writeChunk(raw, prefix, isAborted))) return;
            const ok = await streamMessageArray(store, child.id, raw, isAborted, batchSize);
            if (!ok) return;
          }
          if (!(await writeChunk(raw, "}", isAborted))) return;
        }
      }

      if (options.expertDiagnostics) {
        if (!(await writeChunk(raw, ',"expertDiagnostics":', isAborted))) return;
        for await (const chunk of options.expertDiagnostics(controller.signal)) {
          if (!(await writeChunk(raw, chunk, isAborted))) return;
        }
      }
      if (!(await writeChunk(raw, "}\n", isAborted))) return;
      raw.end();
    } catch (error) {
      if (!isAborted()) {
        raw.destroy(error instanceof Error ? error : new Error(String(error)));
      }
    } finally {
      options.signal?.removeEventListener("abort", abort);
    }
  })();

  return { stream: output, gzip: useGzip, abort };
}
