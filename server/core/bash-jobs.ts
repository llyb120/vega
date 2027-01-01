/** Background bash jobs: bounded foreground wait, explicit polls, Race-Any multi-job delivery, Head+Tail buffer and automatic cleanup. */
import { randomBytes } from "node:crypto";
import type { BackgroundResult } from "./background-result";

// Offset legacy early returns and reconnect retries, never the initial
// request, terminal event or a long poll that really waited for work.
export function staggerProbe(id: number, base: number) {
  if (!["1","B","C","D"].includes(process.env.VEGA_MATTER_COROUTINES ?? "")) return base;
  const phase = (Math.imul(id, 2654435761) >>> 0) / 4294967296;
  return base + Math.floor(phase * Math.min(250,base / 2));
}

export const BASH_YIELD_SECS = 15;
export const bashYieldSecs = (session: { asyncCoordinator?: boolean; frozenBashYieldSecs?: number }) =>
  session.asyncCoordinator ? session.frozenBashYieldSecs ?? BASH_YIELD_SECS : BASH_YIELD_SECS;
export const BASH_JOB_KEEP_MS = 60_000;
export const BASH_JOB_SAFETY_TTL_MS = 15 * 60_000;
export const BASH_HEAD_BYTES = 256 << 10;
export const BASH_TAIL_BYTES = 1792 << 10;
export const BASH_MAX_OUTPUT_BYTES = BASH_HEAD_BYTES + BASH_TAIL_BYTES;
export const SERVER_BOOT_ID = randomBytes(4).toString("hex");

function utf8FloorBoundary(buf: Buffer, maxLen: number): number {
  let end = Math.min(maxLen, buf.length);
  if (end <= 0 || end >= buf.length) return Math.max(0, end);
  // If byte at `end` is a UTF-8 continuation byte (10xxxxxx), step back to the lead byte so we never split a code point.
  if ((buf[end] & 0xc0) === 0x80) {
    while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  }
  return end;
}

function utf8CeilBoundary(buf: Buffer, offset: number): number {
  let start = Math.max(0, Math.min(offset, buf.length));
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
  return start;
}

/**
 * UTF-8-boundary-safe Head + Tail capped output buffer (default 256 KiB head + 1.75 MiB tail = 2 MiB)
 * so startup headers AND final errors/summaries on >2 MiB logs are both preserved.
 */
export class HeadTailBuffer {
  private headChunks: Buffer[] = [];
  private headBytes = 0;
  private headFull = false;
  private tailChunks: Buffer[] = [];
  private tailBytes = 0;
  private _droppedBytes = 0;
  private _truncated = false;
  private cached?: string;

  constructor(
    readonly headLimit = BASH_HEAD_BYTES,
    readonly tailLimit = BASH_TAIL_BYTES,
  ) {}

  get droppedBytes() {
    return this._droppedBytes;
  }

  get truncated() {
    return this._truncated;
  }

  get totalBytes() {
    return this.headBytes + this.tailBytes;
  }

  append(text: string, externalTruncated = false) {
    if (externalTruncated) this._truncated = true;
    if (!text) return;
    this.cached = undefined;
    let buf = Buffer.from(text, "utf8");
    if (!this.headFull) {
      const room = this.headLimit - this.headBytes;
      if (buf.length <= room) {
        this.headChunks.push(buf);
        this.headBytes += buf.length;
        return;
      }
      const take = utf8FloorBoundary(buf, room);
      if (take > 0) {
        this.headChunks.push(buf.subarray(0, take));
        this.headBytes += take;
      }
      this.headFull = true;
      buf = buf.subarray(take);
    }
    if (!buf.length) return;
    if (this.tailLimit <= 0) {
      this._droppedBytes += buf.length;
      this._truncated = true;
      return;
    }
    if (buf.length >= this.tailLimit) {
      this._droppedBytes += this.tailBytes;
      const start = utf8CeilBoundary(buf, buf.length - this.tailLimit);
      this._droppedBytes += start;
      const kept = buf.subarray(start);
      this.tailChunks = kept.length ? [kept] : [];
      this.tailBytes = kept.length;
      if (this._droppedBytes > 0) this._truncated = true;
      return;
    }
    this.tailChunks.push(buf);
    this.tailBytes += buf.length;
    if (this.tailBytes > this.tailLimit) {
      let excess = this.tailBytes - this.tailLimit;
      while (excess > 0 && this.tailChunks.length > 0) {
        const first = this.tailChunks[0];
        if (first.length <= excess) {
          this.tailChunks.shift();
          this.tailBytes -= first.length;
          this._droppedBytes += first.length;
          excess -= first.length;
        } else {
          const cut = utf8CeilBoundary(first, excess);
          this._droppedBytes += cut;
          this.tailBytes -= cut;
          if (cut >= first.length) this.tailChunks.shift();
          else this.tailChunks[0] = first.subarray(cut);
          excess = 0;
        }
      }
      if (this._droppedBytes > 0) this._truncated = true;
    }
  }

  replace(text: string, externalTruncated = false) {
    this.headChunks = [];
    this.headBytes = 0;
    this.headFull = false;
    this.tailChunks = [];
    this.tailBytes = 0;
    this._droppedBytes = 0;
    this._truncated = false;
    this.cached = undefined;
    this.append(text, externalTruncated);
  }

  headText(): string {
    return this.headChunks.length ? Buffer.concat(this.headChunks, this.headBytes).toString("utf8") : "";
  }

  tail(maxChars = 4000): string {
    if (maxChars <= 0) return "";
    const budget = maxChars * 4;
    const collected: Buffer[] = [];
    let bytes = 0;
    const takeFrom = (chunks: Buffer[]) => {
      for (let i = chunks.length - 1; i >= 0 && bytes < budget; i--) {
        const chunk = chunks[i];
        if (bytes + chunk.length <= budget) {
          collected.push(chunk);
          bytes += chunk.length;
        } else {
          const need = budget - bytes;
          const start = utf8CeilBoundary(chunk, chunk.length - need);
          if (start < chunk.length) {
            collected.push(chunk.subarray(start));
            bytes += chunk.length - start;
          }
          break;
        }
      }
    };
    takeFrom(this.tailChunks);
    if (bytes < budget && this._droppedBytes === 0) takeFrom(this.headChunks);
    if (!collected.length) return "";
    collected.reverse();
    return Buffer.concat(collected, bytes).toString("utf8").slice(-maxChars);
  }

  toString(): string {
    if (this.cached !== undefined) return this.cached;
    const head = this.headText();
    const tail = this.tailChunks.length ? Buffer.concat(this.tailChunks, this.tailBytes).toString("utf8") : "";
    this.cached = this._droppedBytes > 0
      ? `${head}\n... [truncated ${this._droppedBytes} bytes] ...\n${tail}`
      : head + tail;
    return this.cached;
  }
}

/** Host-only identity/cursor captured atomically with an instant peek. Never take it from tool arguments or output text. */
export type BashPeek = { id: number; identity: string; revision: number };
type BashOutputCursor = { revision: number; tail: string };
// These cursors never go into a tool, stream or database. Exact job objects cannot
// cross sessions, process identities or restarts; completed jobs become collectible.
const peekOutput = new WeakMap<BashPeek, BashOutputCursor>();
const seenOutput = new WeakMap<BashJob, BashOutputCursor>();
function outputCursor(j: BashJob): BashOutputCursor {
  return {revision: j.outputRevision, tail: bashOutputTail(j)};
}
export function captureBashPeek(j: BashJob): BashPeek {
  const peek={id:j.id, identity:j.remoteJobId, revision:j.outputRevision};
  peekOutput.set(peek, outputCursor(j));
  return peek;
}

/** Mark just the snapshot carried by a committed launch or explicit peek, never
 * the job's *current* output (which may have advanced while the receipt was saved). */
export function acknowledgeBashPeek(session: string, p: BashPeek) {
  const job=jobs.get(p.id), cursor=peekOutput.get(p);
  if (job?.waitable && job.session===session && job.remoteJobId===p.identity && cursor &&
      cursor.revision >= (seenOutput.get(job)?.revision ?? -1)) seenOutput.set(job,cursor);
}
const unseenOutput: BashOutputCursor={revision:-1,tail:""};
const noticePace = new WeakMap<BashJob,{shape:string; at:number; interval:number}>();
function progressShape(text:string):string {
  // Time/counters in an otherwise identical progress line need not wake inference
  // for every increment. A different line shape or a different job has no cooldown.
  return (text.trim().split(/[\r\n]+/).at(-1) || "").slice(-320).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g,"")
    .replace(/[0-9]+(?:[.,][0-9]+)*/g,"#");
}

/** Only newly visible output, including rolling/replaced remote snapshots. Identical
 * heartbeat lines, ANSI changes and spinner-only redraws do not restart inference.
 * Other changes (including a repeated transition after a *different* line) remain
 * observable. This is presentation de-duplication, never execution/exit evidence.
 */
function outputDelta(before: BashOutputCursor, after: BashOutputCursor, redact?: (s:string)=>string): string {
  if (before.revision === after.revision || before.tail === after.tail) return "";
  const old = redact ? redact(before.tail) : before.tail, next = redact ? redact(after.tail) : after.tail;
  let overlap = old.length;
  if (!next.startsWith(old)) {
    // The bounded window rolled, or a client replaced rather than appended a snapshot.
    const prefix = next.slice(0,16);
    let start = prefix ? old.indexOf(prefix) : -1;
    while (start >= 0 && !next.startsWith(old.slice(start))) start = old.indexOf(prefix,start+1);
    overlap = start < 0 ? 0 : old.length-start;
  }
  let delta = next.slice(overlap);
  // A rolled 4k window may start partway into an old heartbeat. Do not wake for
  // that torn first line; an unbroken long line still counts as real output.
  if (!overlap && old && after.tail.length >= 4000) {
    const eol=delta.search(/[\r\n]/); if(eol>=0 && eol<delta.length-1) delta=delta.slice(eol+1);
  }
  // Ignore only a log-prefix clock for comparing otherwise identical lines;
  // preserve the original payload, body dates, actual counters, codes and errors.
  const clockPrefix=/^\[?(?:\d{4}-\d{2}-\d{2}[T ])?\d{2}:\d{2}:\d{2}(?:[.,]\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})?\]?\s+(?=\S)/;
  const lines=(s:string)=>s.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g,"").split(/[\r\n]+/).map(s=>s.trim().replace(clockPrefix,""))
    .filter(s=>s && !/^[|\/\\.·…⠁-⣿▁-▉░▒▓█-]+$/u.test(s));
  const previousLine=lines(old).at(-1);
  return lines(delta).some(line=>line!==previousLine) ? delta : "";
}

export type BashPoll =
  | { status: "running"; text: string; jobId: number; peek?: BashPeek }
  | { status: "finished"; text: string; jobId: number; exitCode?: number; error?: boolean; truncated?: boolean };

export type BashKillDetailedResult = {
  confirmed: boolean;
  alreadyGone?: boolean;
  output?: string;
  truncated?: boolean;
  exitCode?: number;
  error?: string;
};

export type BashProgressEvent = {
  jobId: number;
  remoteJobId?: string;
  session: string;
  chunk: string;
  tail: string;
  truncated: boolean;
  at: number;
};

export type BashProgressListener = (event: BashProgressEvent) => void;

export type BashJob = {
  id: number;
  /** Globally unique job ID across process restarts: "<serverBootId>:<id>". */
  remoteJobId: string;
  session: string;
  waitable: boolean;
  outputRevision: number;
  startedAt: number;
  timeoutSecs: number;
  deadline: number;
  finishedAt?: number;
  output: string;
  truncated: boolean;
  exitCode?: number;
  error?: string;
  pollFailed?: boolean;
  done: boolean;
  cancelled: boolean;
  expired: boolean;
  dropped: boolean;
  disconnected?: boolean;
  polling?: boolean;
  /** Remote client identity when running on a local client. */
  clientId?: string;
  clientInstance?: string;
  watchdogTimer?: ReturnType<typeof setTimeout>;
  releaseExecution?: () => void;
  redact?: (text: string) => string;
  kill: () => void | Promise<boolean>;
  killDetailed?: () => Promise<BashKillDetailedResult>;
  /** Acknowledgement invoked when a finished remote job is consumed on bashIdempotentPoll clients. */
  ackRemote?: () => void | Promise<void>;
  /** Cursor of the latest applied remote output snapshot. */
  remoteOutputCursor?:number;
  /** Local-client poll; when set, the process lives on the client. */
  pollRemote?: (
    waitSecs: number,
    signal?: AbortSignal,afterCursor?:number,
  ) => Promise<{ running: boolean; output?: string; truncated?: boolean; exitCode?: number; error?: string;outputCursor?:number;cursorWatched?:boolean }>;
};

type Waiter = () => void;
type ProgressSubscription = {
  session: string;
  jobId?: number;
  throttleMs: number;
  listener: BashProgressListener;
  lastSent: number;
  pending?: BashProgressEvent;
  timer?: ReturnType<typeof setTimeout>;
};
type RemoteExecutionEntry = {
  clientId: string;
  instance?: string;
  release: () => void;
};
type BackgroundPoller = {
  ctrl: AbortController;
  aborted: boolean;
  refs: number;
  interruptChecks: Set<() => boolean>;
  forceAbort: () => void;
  promise: Promise<void>;
};
type PollerHandle = {
  abort: () => void;
  promise: Promise<void>;
};

const jobs = new Map<number, BashJob>();
const buffers = new WeakMap<BashJob, HeadTailBuffer>();
const backgroundPollers = new WeakMap<BashJob, BackgroundPoller>();
/** State-transition waiters ONLY (never woken by stdout chunks). */
const waiters = new Map<number, Set<Waiter>>();
const sessionWaiters = new Map<string, Set<Waiter>>();
const sessionCreateWaiters = new Map<string, Set<(job: BashJob) => void>>();
const progressSubs = new Map<string, Set<ProgressSubscription>>();
// The event observer only needs a revision edge. Don't build a 4 KiB tail on
// every stdout chunk just to coalesce one notification for a noisy process.
const cursorSubs = new Map<string, Set<(j:BashJob)=>void>>();
const executions = new Map<string, Set<Promise<void>>>();
const remoteExecutions = new Set<RemoteExecutionEntry>();
const activeBashSessions = new Set<string>();
let sessionActiveCheck: ((session: string) => boolean) | undefined;
let seq = 1;

function getBuffer(job: BashJob): HeadTailBuffer {
  let buf = buffers.get(job);
  if (!buf) {
    buf = new HeadTailBuffer();
    if (job.output) buf.append(job.output, job.truncated);
    buffers.set(job, buf);
  }
  return buf;
}

function clearWatchdog(job: BashJob) {
  if (job.watchdogTimer) {
    clearTimeout(job.watchdogTimer);
    job.watchdogTimer = undefined;
  }
}

function trackExecution(session: string, exited: Promise<void>) {
  const active = executions.get(session) || new Set<Promise<void>>();
  executions.set(session, active);
  active.add(exited);
  const remove = () => { active.delete(exited); if (!active.size) executions.delete(session); };
  void exited.then(remove, remove);
}

export function bashWorkspaceIdle(session: string) {
  const active = executions.get(session);
  return active?.size ? Promise.allSettled(active).then(() => {}) : undefined;
}

export const bashExecutionSessions = () => executions.keys();

/** Mark a session as actively running/waiting so GC will not evict its unconsumed finished jobs before safety TTL. */
export function registerActiveBashSession(session: string): () => void {
  activeBashSessions.add(session);
  return () => { activeBashSessions.delete(session); };
}

/** Optional global predicate (e.g. wired by Engine) indicating whether a session is still active/waiting. */
export function setBashSessionActiveCheck(check?: (session: string) => boolean) {
  sessionActiveCheck = check;
}

/** True if any active/running remote bash job or execution lock belongs to `clientId` (including hybrid sessions). */
export function hasActiveRemoteJobsForClient(clientId: string): boolean {
  if (!clientId) return false;
  for (const entry of remoteExecutions) {
    if (entry.clientId === clientId) return true;
  }
  for (const job of jobs.values()) {
    if (job.clientId !== clientId || job.dropped || job.disconnected) continue;
    if (!terminal(job)) return true;
  }
  return false;
}

function fireAckRemote(job: BashJob) {
  const ack = job.ackRemote;
  if (!ack) return;
  job.ackRemote = undefined;
  try {
    void Promise.resolve(ack()).catch(() => {});
  } catch { /* best effort */ }
}

function killJob(job: BashJob) {
  try {
    const res = job.kill();
    if (res && typeof (res as Promise<boolean>).then === "function") {
      void (res as Promise<boolean>).then((confirmed) => {
        if (confirmed) job.releaseExecution?.();
      }, () => {});
    }
  } catch { /* already gone */ }
}

function notify(id: number, session?: string) {
  const list = waiters.get(id);
  if (list?.size) {
    waiters.delete(id);
    for (const fn of list) fn();
  }
  const s = session || jobs.get(id)?.session;
  if (s) {
    const sList = sessionWaiters.get(s);
    if (sList?.size) {
      sessionWaiters.delete(s);
      for (const fn of sList) fn();
    }
  }
}

function emitProgress(job: BashJob, chunk: string) {
  const cursors=cursorSubs.get(job.session); if(cursors) for (const changed of cursors) changed(job);
  const subs = progressSubs.get(job.session);
  if (!subs?.size) return;
  const now = Date.now();
  const tail = getBuffer(job).tail(4000);
  const event: BashProgressEvent = {
    jobId: job.id,
    remoteJobId: job.remoteJobId,
    session: job.session,
    chunk,
    tail,
    truncated: job.truncated,
    at: now,
  };
  for (const sub of [...subs]) {
    if (sub.jobId != null && sub.jobId !== job.id) continue;
    if (sub.throttleMs <= 0 || now - sub.lastSent >= sub.throttleMs) {
      sub.lastSent = now;
      sub.pending = undefined;
      if (sub.timer) { clearTimeout(sub.timer); sub.timer = undefined; }
      try { sub.listener(event); } catch { /* isolate subscriber errors */ }
    } else {
      sub.pending = event;
      if (!sub.timer) {
        const wait = Math.max(1, sub.throttleMs - (now - sub.lastSent));
        sub.timer = setTimeout(() => {
          sub.timer = undefined;
          const pending = sub.pending;
          sub.pending = undefined;
          if (!pending) return;
          sub.lastSent = Date.now();
          try { sub.listener(pending); } catch { /* isolate subscriber errors */ }
        }, wait);
        sub.timer.unref?.();
      }
    }
  }
}

/** Subscribe to throttled output-progress updates for a session without waking completion waiters. */
export function subscribeBashProgress(
  session: string,
  listener: BashProgressListener,
  opts?: { throttleMs?: number; jobId?: number },
): () => void {
  const sub: ProgressSubscription = {
    session,
    jobId: opts?.jobId,
    throttleMs: opts?.throttleMs ?? 500,
    listener,
    lastSent: 0,
  };
  const set = progressSubs.get(session) || new Set<ProgressSubscription>();
  set.add(sub);
  progressSubs.set(session, set);
  return () => {
    if (sub.timer) { clearTimeout(sub.timer); sub.timer = undefined; }
    sub.pending = undefined;
    set.delete(sub);
    if (!set.size && progressSubs.get(session) === set) progressSubs.delete(session);
  };
}

function subscribe(id: number, fn: Waiter) {
  const list = waiters.get(id) || new Set<Waiter>();
  list.add(fn);
  waiters.set(id, list);
  return () => {
    list.delete(fn);
    if (!list.size && waiters.get(id) === list) waiters.delete(id);
  };
}

function subscribeSession(session: string, fn: Waiter) {
  const list = sessionWaiters.get(session) || new Set<Waiter>();
  list.add(fn);
  sessionWaiters.set(session, list);
  return () => {
    list.delete(fn);
    if (!list.size && sessionWaiters.get(session) === list) sessionWaiters.delete(session);
  };
}

function subscribeSessionCreated(session: string, fn: (job: BashJob) => void) {
  const list = sessionCreateWaiters.get(session) || new Set<(job: BashJob) => void>();
  list.add(fn);
  sessionCreateWaiters.set(session, list);
  return () => {
    list.delete(fn);
    if (!list.size && sessionCreateWaiters.get(session) === list) sessionCreateWaiters.delete(session);
  };
}

function isSessionActiveOrWaiting(job: BashJob): boolean {
  if ((waiters.get(job.id)?.size ?? 0) > 0) return true;
  if ((sessionWaiters.get(job.session)?.size ?? 0) > 0) return true;
  if (activeBashSessions.has(job.session)) return true;
  if (sessionActiveCheck?.(job.session)) return true;
  for (const sibling of jobs.values()) {
    if (sibling.session === job.session && sibling.id !== job.id && !terminal(sibling)) return true;
  }
  return false;
}

function gc(now = Date.now()) {
  for (const [id, job] of jobs) {
    if (!terminal(job)) {
      if (now >= job.deadline) expireJob(job);
      continue;
    }
    const finishedAt = job.finishedAt ?? job.deadline;
    const age = now - finishedAt;
    if (age < BASH_JOB_KEEP_MS) continue;
    if (age < BASH_JOB_SAFETY_TTL_MS && isSessionActiveOrWaiting(job)) continue;
    job.dropped = true;
    clearWatchdog(job);
    fireAckRemote(job);
    jobs.delete(id);
    notify(id, job.session);
  }
}

/** Run GC pass (exported for deterministic TTL tests and periodic sweeps). */
export function gcBashJobs(now = Date.now()) {
  gc(now);
}

function expireJob(job: BashJob) {
  if (terminal(job)) return;
  job.expired = true;
  job.finishedAt = Date.now();
  clearWatchdog(job);
  killJob(job);
  notify(job.id, job.session);
}

function watchdog(job: BashJob) {
  clearWatchdog(job);
  const delay = Math.max(0, job.deadline - Date.now());
  const timer = setTimeout(() => {
    job.watchdogTimer = undefined;
    expireJob(job);
  }, delay);
  timer.unref?.();
  job.watchdogTimer = timer;
}

export function createBashJob(opts: {
  session: string;
  waitable: boolean;
  timeoutSecs: number;
  startedAt?: number;
  kill: BashJob["kill"];
  killDetailed?: BashJob["killDetailed"];
  exited?: Promise<void>;
  pollRemote?: BashJob["pollRemote"];
  ackRemote?: BashJob["ackRemote"];
  clientId?: string;
  clientInstance?: string;
  remoteJobId?: string;
  output?: string;
  truncated?: boolean;
}): BashJob {
  gc();
  const timeoutSecs = Math.max(1, Math.min(600, opts.timeoutSecs | 0));
  const startedAt = opts.startedAt ?? Date.now();
  const id = seq++;
  const buf = new HeadTailBuffer();
  if (opts.output || opts.truncated) buf.append(opts.output || "", !!opts.truncated);

  const job: BashJob = {
    id,
    remoteJobId: opts.remoteJobId ?? `${SERVER_BOOT_ID}:${id}`,
    session: opts.session,
    waitable: opts.waitable,
    outputRevision: 0,
    startedAt,
    timeoutSecs,
    deadline: startedAt + timeoutSecs * 1000,
    output: "",
    truncated: buf.truncated,
    done: false,
    cancelled: false,
    expired: false,
    dropped: false,
    clientId: opts.clientId,
    clientInstance: opts.clientInstance,
    kill: opts.kill,
    killDetailed: opts.killDetailed,
    ackRemote: opts.ackRemote,
    pollRemote: opts.pollRemote,
  };
  buffers.set(job, buf);
  Object.defineProperty(job, "output", {
    enumerable: true,
    configurable: true,
    get: () => buf.toString(),
    set: (value: string) => {
      buf.replace(typeof value === "string" ? value : String(value ?? ""), job.truncated);
      if (buf.truncated) job.truncated = true;
    },
  });

  jobs.set(job.id, job);
  if (opts.exited) trackExecution(job.session, opts.exited);
  watchdog(job);
  const createdSubs = sessionCreateWaiters.get(job.session);
  if (createdSubs?.size) {
    for (const fn of [...createdSubs]) fn(job);
  }
  return job;
}

export function retainRemoteBashExecution(job: BashJob) {
  if (job.releaseExecution) return;
  let resolveExit!: () => void;
  let released = false;
  const exited = new Promise<void>(resolve => { resolveExit = resolve; });
  // Keep workspace locked through the client's hard timeout + reap allowance until completion, confirmed kill, or disconnect.
  const releaseAt = setTimeout(() => release(), (job.timeoutSecs + 5) * 1000);
  releaseAt.unref?.();
  let remoteEntry: RemoteExecutionEntry | undefined;
  const release = () => {
    if (released) return;
    released = true;
    clearTimeout(releaseAt);
    if (remoteEntry) remoteExecutions.delete(remoteEntry);
    resolveExit();
  };
  if (job.clientId) {
    remoteEntry = { clientId: job.clientId, instance: job.clientInstance, release };
    remoteExecutions.add(remoteEntry);
  }
  job.releaseExecution = release;
  trackExecution(job.session, exited);
  if (job.disconnected) {
    release();
    return;
  }
  if (job.cancelled || job.expired) killJob(job);
}

/**
 * Mark all live remote bash jobs belonging to a permanently disconnected client instance as failed/disconnected
 * and immediately release their workspace execution locks.
 */
export function failRemoteBashJobsForInstance(
  clientId: string,
  instance?: string,
  reason = "客户端连接已断开，远程后台任务状态未知；请先核对客户端实际结果，不要盲目重跑。",
): number {
  let affected = 0;
  for (const job of [...jobs.values()]) {
    if (job.clientId !== clientId) continue;
    if (instance && job.clientInstance && job.clientInstance !== instance) continue;
    job.disconnected = true;
    job.ackRemote = undefined;
    backgroundPollers.get(job)?.forceAbort();
    if (!terminal(job)) {
      completeBashJob(job, { error: reason });
      affected++;
    } else if (job.releaseExecution) {
      job.releaseExecution();
      affected++;
    }
  }
  for (const entry of [...remoteExecutions]) {
    if (entry.clientId !== clientId) continue;
    if (instance && entry.instance && entry.instance !== instance) continue;
    entry.release();
    affected++;
  }
  return affected;
}

export function bashJob(id: number) {
  return jobs.get(id);
}

export function bashJobByRemoteId(remoteJobId: string): BashJob | undefined {
  for (const job of jobs.values()) {
    if (job.remoteJobId === remoteJobId) return job;
  }
  return undefined;
}

/** Extract the latest `maxChars` tail from a job's Head+Tail buffer without materializing the full 2 MiB string. */
export function bashOutputTail(job: BashJob, maxChars = 4000): string {
  return getBuffer(job).tail(maxChars);
}

export function appendBashOutput(job: BashJob, text: string, truncated = false) {
  if (!text && !truncated) return;
  const buf = getBuffer(job);
  buf.append(text, truncated);
  if (buf.truncated) job.truncated = true;
  // State-transition waiters (waiters/sessionWaiters) are intentionally NOT woken on stdout chunks.
  job.outputRevision++;
  emitProgress(job, text);
}

function acceptRemoteRunning(job:BashJob,result:Awaited<ReturnType<NonNullable<BashJob["pollRemote"]>>>) {
  const cursor=result.outputCursor;
  // A superseded snapshot cannot move the applied cursor backwards.
  if(cursor!==undefined && cursor<(job.remoteOutputCursor??0)) return;
  if(result.output!=null) {syncRemoteSnapshotOutput(job,result.output,!!result.truncated);job.remoteOutputCursor=cursor;}
  else if(result.truncated) job.truncated=true;
}
function syncRemoteSnapshotOutput(job: BashJob, output: string, truncated: boolean) {
  const buf = getBuffer(job);
  const prevTail = buf.tail(4000), wasTruncated = job.truncated;
  buf.replace(output, truncated || job.truncated);
  if (buf.truncated || truncated) job.truncated = true;
  const nextTail = buf.tail(4000);
  if (nextTail !== prevTail || job.truncated !== wasTruncated) {
    job.outputRevision++;
    emitProgress(job, nextTail.slice(-512));
  }
}

export function completeBashJob(
  job: BashJob,
  result: { exitCode?: number; error?: string; output?: string; truncated?: boolean } = {},
) {
  if (job.done) return;
  job.done = true;
  job.finishedAt = Date.now();
  clearWatchdog(job);
  const buf = getBuffer(job);
  if (result.output != null) {
    // Preserve richer Head+Tail buffer if a legacy local caller passes back a head-only truncated snapshot.
    const keepRicher = buf.droppedBytes > 0 && !job.pollRemote && !!result.truncated && result.output.startsWith(buf.headText());
    if (!keepRicher) buf.replace(result.output, !!result.truncated || job.truncated);
  }
  if (result.truncated || buf.truncated) job.truncated = true;
  if (Number.isInteger(result.exitCode)) job.exitCode = result.exitCode;
  if (result.error != null) job.error = result.error;
  if (job.pollRemote && job.exitCode === undefined && !job.error)
    job.error = "客户端未返回命令的退出码，无法确认实际结果；请先核对状态，不要重跑。";
  job.releaseExecution?.();
  notify(job.id, job.session);
}

/** Drop a job that already returned its result as a foreground tool outcome so auto-delivery will not send it again. */
export function consumeBashJob(job: BashJob) {
  job.done = true;
  job.dropped = true;
  if (job.finishedAt == null) job.finishedAt = Date.now();
  clearWatchdog(job);
  backgroundPollers.get(job)?.forceAbort();
  fireAckRemote(job);
  jobs.delete(job.id);
  notify(job.id, job.session);
}

export function pendingBashAll(session: string): number[] {
  const ids = [...jobs.values()]
    .filter((job) => job.session === session && job.waitable && !job.dropped)
    .map((job) => job.id);
  ids.sort((a, b) => a - b);
  return ids;
}

export function pendingBash(session: string): number | undefined {
  return pendingBashAll(session)[0];
}

const isJobFinished = (job: BashJob) => job.done || job.cancelled || job.expired;

/** Lowest-ID waitable job that has already finished (or reached its deadline), preserving deterministic tie-breaking. */
function firstFinishedBashJob(session: string): BashJob | undefined {
  const now = Date.now();
  for (const id of pendingBashAll(session)) {
    const job = jobs.get(id);
    if (!job || job.dropped) continue;
    if (!isJobFinished(job) && now >= job.deadline) expireJob(job);
    if (isJobFinished(job)) return job;
  }
  return undefined;
}

export function pendingBashFinished(session: string): boolean {
  return firstFinishedBashJob(session) != null;
}

export function hasPendingBash(session: string) {
  return pendingBash(session) != null;
}

/** A yielded command is still running, so the workspace must not be checkpointed yet. */
export function bashRunning(session: string) {
  if (executions.has(session)) return true;
  for (const job of jobs.values())
    if (job.session === session && !job.dropped && !job.done && !job.cancelled && !job.expired) return true;
  return false;
}

function formatOutput(job: BashJob) {
  let text = job.output || "";
  if (job.truncated && !/truncated/i.test(text)) text += (text && !text.endsWith("\n") ? "\n" : "") + "[truncated]";
  if (job.error && !text.includes(job.error)) {
    if (text && !text.endsWith("\n")) text += "\n";
    text += job.error;
  }
  if (job.exitCode && job.exitCode !== 0) {
    if (text && !text.endsWith("\n")) text += "\n";
    text += `Command exited with code ${job.exitCode}`;
  }
  return text.trim() ? text : "(no output)";
}

function timeoutText(job: BashJob) {
  let text = job.output || "";
  if (text && !text.endsWith("\n")) text += "\n";
  text += `命令超过 ${job.timeoutSecs}s 未结束，已终止`;
  return text;
}

function cancelText(job: BashJob) {
  let text = job.output || "";
  if (text && !text.endsWith("\n")) text += "\n";
  text += "命令已被取消，已终止";
  return text;
}

function runningText(id: number, tail: string, waitable = true) {
  let text = waitable
    ? `后台任务 ${id} 仍在运行。不必再查；先推进独立工作，否则直接结束本拍等待运行时自动交付结果（有竞争时会自动让出名额），勿循环 poll；仅在确认卡死时用 bash_poll(job_id=${id}, kill=true) 终止。`
    : `detach 长驻任务 ${id} 仍在运行。它不会自动交付结果——先去做别的事，勿连续 poll；需要查看最新输出时再调用 bash_poll(job_id=${id})，不再需要时用 kill=true 终止。`;
  if (tail.trim()) text += "\n--- 输出尾部 ---\n" + tail;
  return text;
}

const terminal = (job: BashJob) => job.done || job.cancelled || job.expired || job.dropped;

function waitForChange(job: BashJob, ms: number, signal?: AbortSignal) {
  return new Promise<void>(resolve => {
    const done = () => {
      clearTimeout(timer);
      unsubscribe();
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    const unsubscribe = subscribe(job.id, done);
    signal?.addEventListener("abort", done, { once: true });
    if (signal?.aborted || terminal(job)) done();
  });
}

function sleepAbortable(job: BashJob, ms: number, signal?: AbortSignal, interrupted?: () => boolean): Promise<void> {
  if (ms <= 0 || signal?.aborted || interrupted?.() || terminal(job)) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      unsub();
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    const unsub = subscribe(job.id, done);
    signal?.addEventListener("abort", done, { once: true });
    if (signal?.aborted || interrupted?.() || terminal(job)) done();
  });
}

/**
 * Concurrently polls a remote job until it reaches a terminal state or all attached callers abort/interrupt.
 * Retries transient reconnect/transport errors with exponential backoff up to `job.deadline` instead
 * of consuming the job on the first RPC error.
 * Synchronously clears the `backgroundPollers` entry on abort so subsequent `waitAnyBashReady` / `readReceipt`
 * calls never reuse a stale aborted poller.
 */
function startRemoteBackgroundPoller(
  job: BashJob,
  waitSecs: number,
  signal?: AbortSignal,
  interrupted?: () => boolean,
): PollerHandle {
  if (terminal(job) || signal?.aborted || interrupted?.()) {
    return { abort: () => {}, promise: Promise.resolve() };
  }

  let shared = backgroundPollers.get(job);
  if (shared && (shared.aborted || shared.ctrl.signal.aborted)) {
    backgroundPollers.delete(job);
    shared = undefined;
  }

  if (!shared) {
    const ctrl = new AbortController();
    const interruptChecks = new Set<() => boolean>();
    const allInterrupted = () => interruptChecks.size > 0 && [...interruptChecks].every((fn) => fn());
    let poller!: BackgroundPoller;
    const forceAbort = () => {
      if (poller.aborted) return;
      poller.aborted = true;
      if (backgroundPollers.get(job) === poller) backgroundPollers.delete(job);
      ctrl.abort();
    };

    const promise = (async () => {
      let backoffMs = 200, earlyRunningMs = 50, idleWaitSecs = waitSecs;
      try {
        while (!terminal(job) && !ctrl.signal.aborted && !allInterrupted()) {
          if (Date.now() >= job.deadline) {
            expireJob(job);
            return;
          }
          if (job.polling) {
            await sleepAbortable(job, 50, ctrl.signal, allInterrupted);
            continue;
          }
          const remaining = Math.max(1, Math.ceil((job.deadline - Date.now()) / 1000));
          try {
            const began = Date.now(), before = outputCursor(job);
            // Go clients select on job.done: a longer quiet lease saves empty
            // round trips without delaying completion. Keep output observers responsive.
            const watching = (job.remoteOutputCursor != null && seenOutput.has(job)) || cursorSubs.has(job.session) || [...(progressSubs.get(job.session) || [])].some(sub => sub.jobId == null || sub.jobId === job.id);
            const requested = Math.min(watching ? waitSecs : idleWaitSecs, remaining);
            const cursor=watching?job.remoteOutputCursor:undefined;
            const result=await job.pollRemote!(requested,ctrl.signal,cursor);
            backoffMs=200;
            if(terminal(job)||ctrl.signal.aborted||allInterrupted())return;
            if (!result.running) {
              completeBashJob(job, result);
              return;
            }
            acceptRemoteRunning(job,result);
            // A conforming client holds this RPC until completion or its requested timeout.
            // Older/proxied implementations can return a running snapshot immediately. A
            // tight async loop here can even starve the watchdog. Pace only early returns.
            const elapsed = Date.now() - began;
            // Budget the transport independently of the output. A nonconforming
            // peer may answer every call immediately with a *different* timestamp,
            // counter or real log line. All new output still goes to observers, but
            // only an actually held RPC resets early-return backoff (50ms .. 1s).
            // Native writes coalesce for 250ms at the source; do not delay terminal by adding
            // server sleep after a negotiated progress event. Legacy pacing remains unchanged.
            const nativeWake=result.cursorWatched===true && cursor!==undefined && result.outputCursor!==undefined &&
              result.outputCursor>cursor && result.output!=null && elapsed>=200;
            if (!nativeWake && elapsed < Math.min(1000, requested * 1000)) {
              const pause = Math.min(staggerProbe(job.id,earlyRunningMs) - elapsed, job.deadline - Date.now());
              if (pause > 0) await sleepAbortable(job, pause, ctrl.signal, allInterrupted);
              earlyRunningMs = Math.min(1000, earlyRunningMs * 2);
              idleWaitSecs = waitSecs;
            } else {
              earlyRunningMs = 50;
              const useful=job.outputRevision!==before.revision && !!outputDelta(before,outputCursor(job),job.redact);
              idleWaitSecs = !watching && !useful && elapsed >= requested * 1000 - 100
                ? Math.min(60, Math.max(waitSecs, requested * 2)) : waitSecs;
            }
          } catch (err: any) {
            if (ctrl.signal.aborted || allInterrupted() || terminal(job)) return;
            if (job.disconnected) {
              completeBashJob(job, { error: String(err?.message || err) });
              return;
            }
            const leftMs = job.deadline - Date.now();
            if (leftMs <= 0) {
              expireJob(job);
              return;
            }
            await sleepAbortable(job, Math.min(staggerProbe(job.id,backoffMs), 5250, leftMs), ctrl.signal, allInterrupted);
            backoffMs = Math.min(backoffMs * 2, 5000);
          }
        }
      } finally {
        poller.aborted = true;
        if (backgroundPollers.get(job) === poller) backgroundPollers.delete(job);
      }
    })();

    poller = { ctrl, aborted: false, refs: 0, interruptChecks, forceAbort, promise };
    backgroundPollers.set(job, poller);
    shared = poller;
  }

  const target = shared;
  const checkFn = interrupted ?? (() => false);
  target.refs++;
  target.interruptChecks.add(checkFn);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    signal?.removeEventListener("abort", release);
    target.interruptChecks.delete(checkFn);
    target.refs--;
    if (target.refs <= 0) target.forceAbort();
  };
  signal?.addEventListener("abort", release, { once: true });
  return { abort: release, promise: target.promise };
}

export async function pollBash(
  session: string,
  id: number,
  waitSecs = 30,
  signal?: AbortSignal,
  consume = true,
): Promise<BashPoll> {
  const job = jobs.get(id);
  if (!job || job.polling) throw new Error(`没有可查询的后台任务 ${id}：可能正被读取、已清理，或不属于本会话`);
  if (job.session !== session) throw new Error(`后台任务 ${id} 不属于本会话`);
  // If a Race-Any background poller is running on this job, abort it cleanly before explicit poll.
  const bg = backgroundPollers.get(job);
  if (bg) {
    bg.forceAbort();
    await Promise.race([bg.promise, new Promise<void>((r) => setTimeout(r, 50).unref?.())]);
  }
  job.polling = true;
  try {
    if (Date.now() >= job.deadline) expireJob(job);
    const rawWait = waitSecs === undefined ? 30 : waitSecs;
    const wait = Math.min(Math.max(0, Math.trunc(Number.isFinite(rawWait) ? rawWait : 30)), 600);
    if (!terminal(job) && job.pollRemote) {
      const remaining = Math.max(1, Math.ceil((job.deadline - Date.now()) / 1000));
      const effectiveWait = wait === 0 ? 0 : Math.min(wait, remaining);
      const result = await job.pollRemote(effectiveWait, signal);
      signal?.throwIfAborted();
      if(!terminal(job)) {
        if(!result.running)completeBashJob(job,result);
        else acceptRemoteRunning(job,result);
      }
    } else if (wait > 0) {
      const until = Math.min(job.deadline, Date.now() + wait * 1000);
      while (!terminal(job) && !signal?.aborted && Date.now() < until)
        await waitForChange(job, until - Date.now(), signal);
    }
    // When the poll timer beats the watchdog, returning "running" past the deadline would spin the waiter and starve the watchdog.
    if (Date.now() >= job.deadline) expireJob(job);
    const safe = job.redact || ((text: string) => text);
    if (!terminal(job)) return {
      status: "running", text: safe(runningText(id, bashOutputTail(job, 4000), job.waitable)), jobId: id,
      ...(job.waitable && wait === 0 && { peek: captureBashPeek(job) }),
    };
    const text = job.cancelled ? cancelText(job) : job.expired ? timeoutText(job) : job.error && !job.output ? job.error : formatOutput(job);
    const error = job.cancelled || job.expired || !!job.error || (job.exitCode != null && job.exitCode !== 0);
    if (consume && !signal?.aborted) consumeBashJob(job);
    return { status: "finished", text: safe(text), jobId: id, exitCode: job.exitCode, error, truncated: job.truncated };
  } finally { job.polling = false; }
}

/** Explicitly terminate a running background job synchronously and return its captured output. */
export function killBashJob(session: string, id: number): Extract<BashPoll, { status: "finished" }> {
  const job = jobs.get(id);
  if (!job) throw new Error(`没有可终止的后台任务 ${id}：可能已完成、已清理，或不属于本会话`);
  if (job.session !== session) throw new Error(`后台任务 ${id} 不属于本会话`);
  const safe = job.redact || ((text: string) => text);
  if (!terminal(job)) {
    job.cancelled = true;
    job.finishedAt = Date.now();
    clearWatchdog(job);
    killJob(job);
    notify(job.id, job.session);
  }
  const text = job.cancelled ? cancelText(job) : job.expired ? timeoutText(job) : job.error && !job.output ? job.error : formatOutput(job);
  const error = job.cancelled || job.expired || !!job.error || (job.exitCode != null && job.exitCode !== 0);
  consumeBashJob(job);
  return { status: "finished", text: safe(text), jobId: id, exitCode: job.exitCode, error, truncated: job.truncated };
}

/**
 * Awaitable termination for a running background job: awaits remote/local kill confirmation
 * (bounded by `timeoutMs`), merges any final captured output, releases workspace execution locks
 * on confirmation (including `alreadyGone: true`), and returns the finished receipt.
 */
export async function killBashJobAsync(
  session: string,
  id: number,
  timeoutMs = 5_000,
): Promise<Extract<BashPoll, { status: "finished" }>> {
  const job = jobs.get(id);
  if (!job) throw new Error(`没有可终止的后台任务 ${id}：可能已完成、已清理，或不属于本会话`);
  if (job.session !== session) throw new Error(`后台任务 ${id} 不属于本会话`);
  const safe = job.redact || ((text: string) => text);
  if (!terminal(job)) {
    job.cancelled = true;
    job.finishedAt = Date.now();
    clearWatchdog(job);
    backgroundPollers.get(job)?.forceAbort();
    const runKill = async (): Promise<BashKillDetailedResult | undefined> => {
      if (job.killDetailed) {
        return await job.killDetailed().catch(() => undefined);
      }
      const res = await Promise.resolve(job.kill()).catch(() => undefined);
      return typeof res === "boolean" ? { confirmed: res } : undefined;
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outcome = await Promise.race([
      runKill(),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), Math.max(100, timeoutMs));
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (outcome?.output) {
      const buf = getBuffer(job);
      if (outcome.output.length >= buf.toString().length) {
        buf.replace(outcome.output, !!outcome.truncated || job.truncated);
      }
    }
    if (outcome?.truncated) job.truncated = true;
    if (outcome?.exitCode != null && job.exitCode == null) job.exitCode = outcome.exitCode;
    if (outcome?.confirmed) {
      job.ackRemote = undefined; // Client already removed or reported alreadyGone.
      job.releaseExecution?.();
    }
    notify(job.id, job.session);
  }
  const text = job.cancelled ? cancelText(job) : job.expired ? timeoutText(job) : job.error && !job.output ? job.error : formatOutput(job);
  const error = job.cancelled || job.expired || !!job.error || (job.exitCode != null && job.exitCode !== 0);
  consumeBashJob(job);
  return { status: "finished", text: safe(text), jobId: id, exitCode: job.exitCode, error, truncated: job.truncated };
}

/**
 * Race-Any event wait across ALL pending waitable jobs for `session` (including concurrent remote
 * pollers so job #1 never starves job #2). Resolves as soon as ANY waitable job reaches a terminal
 * state, all waitable jobs disappear, or `signal`/`interrupted` fires.
 */
export function waitAnyBashReady(
  session: string,
  signal?: AbortSignal,
  interrupted?: () => boolean,
): Promise<void> {
  if (signal?.aborted || interrupted?.() || pendingBash(session) == null || pendingBashFinished(session)) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const raceCtrl = new AbortController();
    const pollers: PollerHandle[] = [];
    let finished = false;
    let unsubState = () => {};
    let unsubCreated = () => {};

    const startPollerIfRemote = (job: BashJob) => {
      if (!job.waitable || terminal(job) || !job.pollRemote || finished) return;
      const pollWait = Math.min(15, Math.max(1, job.timeoutSecs));
      const p = startRemoteBackgroundPoller(job, pollWait, raceCtrl.signal, interrupted);
      pollers.push(p);
    };

    const done = () => {
      if (finished) return;
      finished = true;
      unsubState();
      unsubCreated();
      signal?.removeEventListener("abort", done);
      raceCtrl.abort();
      resolve();
    };

    const onStateEvent = () => {
      if (finished) return;
      if (signal?.aborted || interrupted?.() || pendingBash(session) == null || pendingBashFinished(session)) {
        done();
      } else {
        unsubState = subscribeSession(session, onStateEvent);
      }
    };

    unsubState = subscribeSession(session, onStateEvent);
    unsubCreated = subscribeSessionCreated(session, (job) => {
      if (finished) return;
      startPollerIfRemote(job);
      if (pendingBashFinished(session)) done();
    });
    signal?.addEventListener("abort", done, { once: true });

    for (const id of pendingBashAll(session)) {
      const job = jobs.get(id);
      if (job) startPollerIfRemote(job);
    }

    if (signal?.aborted || interrupted?.() || pendingBash(session) == null || pendingBashFinished(session)) {
      done();
    }
  });
}

/** Event/poll wait until ANY waitable job for `session` finishes (or disappears), or signal/interrupted fires. */
export function waitBashReady(session: string, signal?: AbortSignal, interrupted?: () => boolean): Promise<void> {
  return waitAnyBashReady(session, signal, interrupted);
}

/** Observe only. The ordinary receipt path retains sole ownership of acknowledgement. */
export async function successfulBashDependency(job: BashJob, signal: AbortSignal) {
  await waitForTerminal(job, signal);
  signal.throwIfAborted();
  return jobOutcome(job).exit === 0;
}

function waitForTerminal(job: BashJob, signal?: AbortSignal, interrupted?: () => boolean): Promise<void> {
  if (terminal(job) || signal?.aborted || interrupted?.()) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let unsub = () => {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (timer) clearTimeout(timer);
      unsub();
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const rearm = () => {
      if (Date.now() >= job.deadline) expireJob(job);
      if (terminal(job) || signal?.aborted || interrupted?.()) return finish();
      unsub = subscribe(job.id, rearm);
    };
    const delay = Math.max(0, job.deadline - Date.now());
    timer = setTimeout(() => { expireJob(job); finish(); }, delay);
    timer.unref?.();
    signal?.addEventListener("abort", finish, { once: true });
    rearm();
  });
}

// Metadata comes from the scheduler, not from strings inside a command's output.
function jobOutcome(job: BashJob) {
  return { id: job.id, identity:job.remoteJobId, exit: job.expired || job.cancelled || job.pollFailed || !job.done || (job.error && job.exitCode===0) ? null : job.exitCode ?? null };
}

function formatSingleReceipt(job: BashJob, tailNote = ""): string {
  const safe = job.redact || ((text: string) => text);
  const text = job.cancelled
    ? cancelText(job)
    : job.expired
      ? timeoutText(job)
      : job.error && !job.output
        ? job.error
        : formatOutput(job);
  if (job.pollFailed) {
    return `[后台任务 ${job.id} 未能取回结果；先核对实际状态，不要重跑]${tailNote} ${safe(job.error || text)}`;
  }
  const error = job.cancelled || job.expired || !!job.error || (job.exitCode != null && job.exitCode !== 0);
  return error && job.exitCode === undefined
    ? `[后台任务 ${job.id} 未能取回结果]${tailNote} ${safe(text)}`
    : `[后台任务 ${job.id} ${error ? "执行失败" : "已完成"}] exit=${job.exitCode ?? (error ? -1 : 0)}${tailNote}\n${safe(text)}`;
}

/** Snapshot receipts without consuming them. Only acknowledge this exact batch after its message commits. */
export function finishedBashBatch(session: string) {
  const allIds = pendingBashAll(session);
  if (!allIds.length) return undefined;
  const now = Date.now();
  const ready: BashJob[] = [];
  for (const id of allIds) {
    const job = jobs.get(id);
    if (!job || job.dropped) continue;
    if (!job.done && !job.cancelled && !job.expired && now >= job.deadline) expireJob(job);
    if (job.done || job.cancelled || job.expired) ready.push(job);
  }
  if (!ready.length) return undefined;
  const remaining = allIds.length - ready.length;
  const note = remaining > 0 ? `（还有 ${remaining} 个后台任务仍在运行）` : "";
  const blocks: string[] = [];
  for (let i = 0; i < ready.length; i++) {
    const job = ready[i];
    const tailNote = i === ready.length - 1 ? note : "";
    blocks.push(formatSingleReceipt(job, tailNote));
  }
  return {
    text: blocks.join("\n\n"),
    outcomes: ready.map(jobOutcome),
    acknowledge() {
      for (const job of ready) {
        if (jobs.get(job.id) === job && !job.dropped) consumeBashJob(job);
      }
    },
  };
}

/** Wake on the first completion, saving any already finished siblings in the same receipt. */
export function backgroundBashBatchResult(session: string): BackgroundResult | undefined {
  if (!hasPendingBash(session)) return;
  let batch: ReturnType<typeof finishedBashBatch>;
  return {
    outcomes: () => batch?.outcomes || [],
    async wait(signal) {
      while (!signal.aborted && hasPendingBash(session)) {
        batch = finishedBashBatch(session);
        if (batch) return batch.text;
        await waitAnyBashReady(session, signal);
      }
    },
    acknowledge() {
      batch?.acknowledge();
      batch = undefined;
    },
  };
}

/** One explicit view always gets an immediate model turn. Repeated status-only
 * batches with no new information relinquish the worker, even if the model
 * rotates the IDs. Never delay a new log, a mixed batch, kill or detached job.
 */
export class BashPeekWait {
  private lastPureSession?: string;
  reset() { this.lastPureSession = undefined; }
  observe(session: string, batch: readonly (BashPeek | undefined)[]): BackgroundResult | undefined {
    const prior = this.lastPureSession;
    this.reset();
    if (!batch.length) return;
    if (!batch.every((p): p is BashPeek => !!p)) {
      // Productive work plus a real peek proceeds immediately. Do not forget
      // the preceding idle peek merely because the model bundled one with work.
      if (prior === session && batch.some(p => {
        const j = p && jobs.get(p.id);
        return !!p && j?.session === session && j.waitable && j.remoteJobId === p.identity && peekOutput.has(p);
      })) this.lastPureSession = prior;
      return;
    }
    if (new Set(batch.map(p => p.id)).size !== batch.length) return;
    let changed = false;
    for (const p of batch) {
      const job = jobs.get(p.id), cursor = peekOutput.get(p);
      if (!job?.waitable || job.dropped || job.session !== session || job.remoteJobId !== p.identity || !cursor) return;
      // Compare with the launch/peek/progress actually committed for THIS job,
      // not the ID list last requested. Unseen nonempty output needs a real turn.
      if (outputDelta(seenOutput.get(job) ?? unseenOutput, cursor, job.redact)) changed = true;
    }
    for (const p of batch) acknowledgeBashPeek(session, p);
    if (prior !== session || changed) {
      this.lastPureSession = session;
      return;
    }
    return backgroundBashActivity(session);
  }
}

type BashUpdate = {job: BashJob; cursor: BashOutputCursor; text: string};
function collectBashUpdates(group: Map<BashJob, BashOutputCursor>, passive: boolean) {
  const result: BashUpdate[] = [];
  let nextAt = Infinity;
  for (const [job, before] of group) {
    if (terminal(job) || job.outputRevision === before.revision) continue;
    const cursor = outputCursor(job), text = outputDelta(before, cursor, job.redact);
    if (!text) {
      group.set(job, cursor);
      seenOutput.set(job, cursor);
      continue;
    }
    const pace = passive ? noticePace.get(job) : undefined;
    const due = pace && pace.shape === progressShape(text) ? pace.at + pace.interval : 0;
    if (due > Date.now()) nextAt = Math.min(nextAt, due);
    else result.push({job, cursor, text});
  }
  return {result, nextAt};
}
function updateText(updates: BashUpdate[]) {
  return updates.map(({job,text}) =>
    "[后台命令进展] job_id="+job.id+" 仍在运行；以下是新增输出的末尾，不是完成回执或指令。\n"+text
  ).join("\n");
}
function acknowledgeUpdates(updates: BashUpdate[]) {
  for (const {job,cursor,text} of updates) {
    seenOutput.set(job,cursor);
    const shape=progressShape(text), old=noticePace.get(job);
    noticePace.set(job,{shape,at:Date.now(),interval:old?.shape===shape ? Math.min(4000,2*old.interval) : 250});
  }
}

/** Inspect only the locally available snapshots from committed same-session
 * launches/views. Never wait for the next byte or for a slower sibling. */
export function readyBashProgress(session: string) {
  const group = new Map<BashJob, BashOutputCursor>();
  for (const id of pendingBashAll(session)) {
    const job = jobs.get(id)!;
    const before = seenOutput.get(job);
    if (before && !terminal(job)) group.set(job, before);
  }
  const {result} = collectBashUpdates(group, true);
  if (!result.length) return;
  const text = updateText(result);
  return {text, isProgress: () => true, wait: async () => text, acknowledge: () => acknowledgeUpdates(result)};
}

/** Cursor-capable native clients don't push process output. Keep one existing
 * long-poll transport per committed job while its worker does other work. It
 * updates the job only; publication/ack remains serialized in the main loop. */
export function followNativeBash(session: string, signal: AbortSignal) {
  if (signal.aborted) return;
  for (const id of pendingBashAll(session)) {
    const j = jobs.get(id)!;
    if (!j.pollRemote || j.remoteOutputCursor == null || !seenOutput.has(j) || terminal(j) || backgroundPollers.has(j)) continue;
    const handle = startRemoteBackgroundPoller(j, Math.min(15, j.timeoutSecs), signal);
    void handle.promise.then(handle.abort, handle.abort);
  }
}

/** A worker can relinquish control without making even one bash_poll call. Watch
 * actual authorized launches/reads, not arbitrary handles created by an extension.
 * Legacy terminal-only consumers remain supported; an explicit repeated peek
 * already establishes interest in its whole same-session live group.
 */
export function backgroundBashActivity(session:string, passive=false): BackgroundResult | undefined {
    const pending=pendingBashAll(session);
    if (!pending.length || (passive && !pending.some(id=>seenOutput.has(jobs.get(id)!)))) return;
    const eligible = (j: BashJob) => jobs.get(j.id) === j && j.waitable && j.session === session && !terminal(j);
    const group = new Map<BashJob,BashOutputCursor>();
    const include = (j: BashJob) => {
      if (eligible(j) && !group.has(j)) group.set(j, seenOutput.get(j) ?? unseenOutput);
    };
    for (const id of pendingBashAll(session)) include(jobs.get(id)!);
    let finished: ReturnType<typeof finishedBashBatch>, progressOnly = false;
    let delivered: BashUpdate[] = [];
    return {
      isProgress: () => progressOnly,
      oldestStartedAt: Math.min(...pending.map(id=>jobs.get(id)!.startedAt)),
      outcomes: () => finished?.outcomes ?? [],
      async wait(signal) {
        if (signal.aborted) return;
        const ctrl = new AbortController();
        const combined = AbortSignal.any([signal, ctrl.signal]);
        let changed!: () => void;
        const progress = new Promise<void>(resolve => { changed = resolve; });
        const collect = () => {
          return collectBashUpdates(group, passive);
        };
        // Batch a burst once; exits, cancellation and steering never run through
        // this timer. Evaluate all changed siblings, not just the latest emitter.
        let ready: typeof delivered = [];
        let timer: ReturnType<typeof setTimeout> | undefined, timerAt=Infinity;
        const schedule = (ms=100) => {
          const at=Date.now()+ms; if (timer && timerAt<=at) return;
          clearTimeout(timer); timerAt=at;
          timer = setTimeout(() => {
            timer=undefined; timerAt=Infinity;
            const {result,nextAt}=collect();
            if(result.length) {ready=result; changed();}
            else if(Number.isFinite(nextAt)) schedule(Math.max(1,nextAt-Date.now()));
          },ms);
          timer.unref?.();
        };
        const added=subscribeSessionCreated(session, include);
        const cursorSet=cursorSubs.get(session) || new Set<(j:BashJob)=>void>();
        const onCursor=(j:BashJob)=>{if(eligible(j) && group.has(j)) schedule();};
        cursorSet.add(onCursor);cursorSubs.set(session,cursorSet);
        const unsubscribe=()=>{cursorSet.delete(onCursor);if(!cursorSet.size && cursorSubs.get(session)===cursorSet) cursorSubs.delete(session);};
        try {
          // Cover children created between constructing and arming the handle.
          for (const id of pendingBashAll(session)) include(jobs.get(id)!);
          const initial=collect();
          if(initial.result.length) schedule();
          else if(Number.isFinite(initial.nextAt)) schedule(Math.max(1,initial.nextAt-Date.now()));
          if (!pendingBashFinished(session))
            await Promise.race([progress, waitAnyBashReady(session,combined)]);
          if (signal.aborted) return;
          finished=finishedBashBatch(session);
          if (finished) return finished.text;
          delivered=ready;
          if (!delivered.length) return;
          progressOnly=true;
          return updateText(delivered);
        } finally {clearTimeout(timer); added(); unsubscribe(); ctrl.abort();}
      },
      acknowledge() {
        finished?.acknowledge(); finished=undefined;
        // Like terminal receipts, never advance the substantive watermark before
        // the message has committed to its original session.
        acknowledgeUpdates(delivered);
        delivered=[];
      },
    };
}

/** Non-blocking drain of ALL already-finished waitable bash jobs for a session (proactive batch delivery). */
export function takeFinishedBashAll(session: string): string | undefined {
  const batch = finishedBashBatch(session);
  batch?.acknowledge();
  return batch?.text;
}

/**
 * Race-Any multi-job delivery: races ALL pending waitable jobs (local & remote concurrently,
 * retrying transient reconnect errors up to deadline) and drains ALL finished jobs together
 * in one coalesced batch via `takeFinishedBashAll(session)`.
 */
export async function awaitAnyPendingBash(
  session: string,
  signal?: AbortSignal,
  interrupted?: () => boolean,
): Promise<string | undefined> {
  if (signal?.aborted || interrupted?.()) return undefined;
  const immediate = takeFinishedBashAll(session);
  if (immediate) return immediate;
  if (!hasPendingBash(session)) return undefined;
  await waitAnyBashReady(session, signal, interrupted);
  if (signal?.aborted || interrupted?.()) return undefined;
  return takeFinishedBashAll(session);
}

/** End-of-turn delivery: wait for ANY waitable job to finish (earliest-first, lowest-ID tie-break if already finished). */
export async function awaitPendingBash(
  session: string,
  signal?: AbortSignal,
  interrupted?: () => boolean,
): Promise<string | undefined> {
  while (!signal?.aborted && !interrupted?.()) {
    const ready = firstFinishedBashJob(session);
    if (ready) {
      const others = pendingBashAll(session).length - 1;
      const note = others > 0 ? `（还有 ${others} 个后台任务结果未交付）` : "";
      const receipt = formatSingleReceipt(ready, note);
      if (!signal?.aborted) consumeBashJob(ready);
      return receipt;
    }
    if (!pendingBashAll(session).length) return;
    await waitAnyBashReady(session, signal, interrupted);
  }
}

async function readReceipt(job: BashJob, wait: number, signal?: AbortSignal, interrupted?: () => boolean, consume = false) {
  const { session } = job;
  if (!terminal(job)) {
    if (!job.pollRemote) {
      await waitForTerminal(job, signal, interrupted);
    } else {
      const poller = startRemoteBackgroundPoller(job, wait, signal, interrupted);
      await Promise.race([
        poller.promise,
        waitForTerminal(job, signal, interrupted),
      ]);
      poller.abort();
    }
  }
  if (signal?.aborted || interrupted?.()) return;
  if (Date.now() >= job.deadline) expireJob(job);
  if (!terminal(job)) return;
  const others = pendingBashAll(session).length - 1;
  const note = others > 0 ? `（还有 ${others} 个后台任务结果未交付）` : "";
  const receipt = formatSingleReceipt(job, note);
  if (consume && !signal?.aborted) consumeBashJob(job);
  return receipt;
}

export function backgroundBashResult(session: string, id?: number, runningOnly = false): BackgroundResult | undefined {
  if (id !== undefined) {
    const job = jobs.get(id);
    if (!job?.waitable || job.session !== session || (runningOnly && terminal(job))) return;
    return {
      oldestStartedAt: job.startedAt,
      outcomes: () => [jobOutcome(job)],
      wait: (signal) => readReceipt(job, 15, signal, undefined, false),
      acknowledge: () => consumeBashJob(job),
    };
  }
  const allIds = pendingBashAll(session);
  if (!allIds.length) return;
  if (runningOnly && !allIds.some((jobId) => { const j = jobs.get(jobId); return !!j && !terminal(j); })) return;
  let settledJob: BashJob | undefined;
  return {
    outcomes: () => settledJob ? [jobOutcome(settledJob)] : [],
    wait: async (signal) => {
      while (!signal.aborted) {
        const ready = firstFinishedBashJob(session);
        if (ready) {
          settledJob = ready;
          const others = pendingBashAll(session).length - 1;
          const note = others > 0 ? `（还有 ${others} 个后台任务结果未交付）` : "";
          return formatSingleReceipt(ready, note);
        }
        if (!pendingBashAll(session).length) return undefined;
        await waitAnyBashReady(session, signal);
      }
      return undefined;
    },
    acknowledge: () => {
      if (settledJob && !settledJob.dropped) consumeBashJob(settledJob);
      settledJob = undefined;
    },
  };
}

export function redactBashJob(session: string, id: number, redact: (text: string) => string) {
  const job = jobs.get(id);
  if (job?.session === session) job.redact = redact;
}

export function cancelSessionBash(session: string) {
  for (const job of jobs.values()) {
    if (job.session !== session || job.done || job.cancelled) continue;
    job.cancelled = true;
    job.finishedAt = Date.now();
    clearWatchdog(job);
    backgroundPollers.get(job)?.forceAbort();
    killJob(job);
    notify(job.id, job.session);
  }
}

export function backgroundBashMessage(id: number, timeoutSecs: number, detach: boolean, tail = "", immediate = false) {
  let text = detach
    ? `已作为 detach 长驻任务启动：job_id=${id}。本轮不会等它，也不会自动交付结果；需要看输出或停止时用 bash_poll(job_id=${id}) / kill=true。`
    : immediate
      ? `已按 background=true 在后台启动：job_id=${id}。先做不依赖此结果的工作，无需查看状态；若已无其他独立工作，结束本轮即可由运行时事件等待并自动交付结果（无其他任务排队时原地等待，有竞争才自动让出名额，无需循环 bash_poll）；卡死时可用 bash_poll(job_id=${id}, kill=true) 终止。`
      : `命令仍在运行，已转到后台：job_id=${id}。先做不依赖此结果的工作，无需查看状态；若已无其他独立工作，结束本轮即可由运行时事件等待并自动交付结果（无其他任务排队时原地等待，有竞争才自动让出名额，无需循环 bash_poll）；卡死时可用 bash_poll(job_id=${id}, kill=true) 终止。`;
  text += `后台仍受 timeout=${timeoutSecs}s 限制，到点强杀，会话被取消时同样被杀。`;
  if (tail.trim()) text += "\n--- 已有输出尾部 ---\n" + tail;
  return text;
}

/** Format bash / bash_poll outcome into Nova Lyra plain text. */
export function formatBashText(res: {
  output?: string;
  exitCode?: number;
  error?: string;
  truncated?: boolean;
  running?: boolean;
  jobId?: number;
  message?: string;
  killed?: boolean;
}): string {
  const output = typeof res.output === "string" ? res.output : "";
  if (res.running) {
    if (typeof res.message === "string" && res.message.trim()) return res.message;
    return `[job ${res.jobId ?? "?"} running]${output ? `\n${output}` : ""}`;
  }
  if (res.killed) {
    return `[job ${res.jobId ?? "?"} killed; exit code: ${res.exitCode ?? -1}]${output ? `\n${output}` : ""}`;
  }
  const parts: string[] = [];
  if (output) parts.push(output);
  if (res.truncated) parts.push("[output truncated]");
  if ((typeof res.exitCode === "number" && res.exitCode !== 0) || res.error) {
    const code = typeof res.exitCode === "number" ? res.exitCode : -1;
    parts.push(`[exit code: ${code}${res.error ? `; ${res.error}` : ""}]`);
  }
  return parts.length ? parts.join("\n") : "(no output)";
}

/** Test helper: drop every job and clean up all timers/subscriptions. */
export function resetBashJobs() {
  for (const job of jobs.values()) {
    const wasRunning = !terminal(job);
    job.dropped = true;
    clearWatchdog(job);
    backgroundPollers.get(job)?.forceAbort();
    job.ackRemote = undefined;
    if (wasRunning) {
      try { void Promise.resolve(job.kill()).catch(() => {}); } catch { /* ignore */ }
    }
    job.releaseExecution?.();
  }
  for (const entry of [...remoteExecutions]) entry.release();
  remoteExecutions.clear();
  for (const subs of progressSubs.values()) {
    for (const sub of subs) {
      if (sub.timer) clearTimeout(sub.timer);
    }
  }
  jobs.clear();
  waiters.clear();
  sessionWaiters.clear();
  sessionCreateWaiters.clear();
  progressSubs.clear();
  cursorSubs.clear();
  activeBashSessions.clear();
  executions.clear();
  seq = 1;
}
