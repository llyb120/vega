import { AsyncLocalStorage } from "node:async_hooks";
import { Worker } from "node:worker_threads";

export type Row = Record<string, any>;
export type Dialect = "sqlite" | "mysql";
export type Op = "all" | "run" | "exec";
/** One connection: SQLite's worker, or a MySQL pool connection (released after its transaction). */
export type Conn = { query(op: Op, sql: string, params: unknown[]): Promise<any>; release?(): void };
type Tx = { db: Db; conn: Conn; open: boolean; depth: number; after: (() => void)[] };
type CommitScope = { tx: Tx; parent?: CommitScope; rolledBack: boolean };

/** FIFO async lock. */
export class Mutex {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn);
    this.tail = result.catch(() => {});
    return result;
  }
}

/** The transaction the current async flow runs in (AsyncLocalStorage, so callees need no handle). */
const current = new AsyncLocalStorage<Tx>();
const commitScope = new AsyncLocalStorage<CommitScope>();

/**
 * Run fn outside any transaction. Timers and fire-and-forget work started inside a transaction inherit it otherwise,
 * and would issue their own statements on its connection, interleaved with (or, once it ends, outside) its work.
 */
export const outsideTransaction = <T>(fn: () => T): T => current.exit(fn);

/**
 * Async database access shared by both backends. Statements use a portable subset of SQL (see Mysql.translate).
 *
 * Transactions run one at a time in this process (`writer`), like SQLite's single writer, so a read-modify-write
 * inside `transaction` cannot interleave with another one on either backend. Queries issued inside it, by any callee,
 * use its connection; outside a transaction they run on their own.
 */
export abstract class Db {
  abstract readonly dialect: Dialect;
  /** Called if a backend singleton lock is unexpectedly lost while the process is still running. */
  onLockLost?: (reason: string) => void;
  protected writer = new Mutex();
  /** A statement outside any transaction. */
  protected abstract direct(op: Op, sql: string, params: unknown[]): Promise<any>;
  /** A connection for a transaction. */
  protected abstract acquire(): Promise<Conn>;
  abstract close(): Promise<void>;
  private query(op: Op, sql: string, params: unknown[]) {
    const tx = current.getStore();
    return tx?.db === this && tx.open ? tx.conn.query(op, sql, params) : this.direct(op, sql, params);
  }
  all(sql: string, params: unknown[] = []): Promise<Row[]> { return this.query("all", sql, params); }
  async get(sql: string, params: unknown[] = []): Promise<Row | undefined> { return (await this.all(sql, params))[0]; }
  run(sql: string, params: unknown[] = []): Promise<{ changes: number; lastId: number }> { return this.query("run", sql, params); }
  exec(sql: string): Promise<void> { return this.query("exec", sql, []); }
  get inTransaction() { const tx = current.getStore(); return tx?.db === this && tx.open; }
  /** Run fn once the outermost transaction commits (dropped on rollback), or now when there is none; never inside it. */
  afterCommit(fn: () => void) {
    const tx = current.getStore();
    if (tx?.db === this && tx.open) {
      const scope = commitScope.getStore();
      tx.after.push(scope?.tx === tx ? () => {
        for (let branch: CommitScope | undefined = scope; branch; branch = branch.parent) if (branch.rolledBack) return;
        fn();
      } : fn);
    } else outsideTransaction(fn);
  }
  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    const tx = current.getStore();
    if (tx?.db === this && tx.open) {
      const name = "vega_" + ++tx.depth;
      await tx.conn.query("exec", "SAVEPOINT " + name, []);
      const parent = commitScope.getStore(), scope: CommitScope = { tx, parent: parent?.tx === tx ? parent : undefined, rolledBack: false };
      try {
        const value = await commitScope.run(scope, fn);
        // Only work the outer transaction awaits can nest; anything else must not outlive it.
        if (!tx.open) throw Error("Nested transaction outlived its outer transaction");
        await tx.conn.query("exec", "RELEASE SAVEPOINT " + name, []);
        return value;
      } catch (e) {
        scope.rolledBack = true;
        if (tx.open) await tx.conn.query("exec", "ROLLBACK TO SAVEPOINT " + name, []);
        throw e;
      } finally { tx.depth--; }
    }
    return this.writer.run(async () => {
      const conn = await this.acquire(), next: Tx = { db: this, conn, open: true, depth: 0, after: [] };
      let value: T;
      try {
        await conn.query("exec", this.dialect === "sqlite" ? "BEGIN IMMEDIATE" : "START TRANSACTION", []).catch(async (e) => {
          // Holding the writer lock, an open transaction on SQLite's one connection can only be a stray one: roll it
          // back instead of failing every write until restart.
          if (this.dialect !== "sqlite" || !/within a transaction/.test(String(e?.message))) throw e;
          await conn.query("exec", "ROLLBACK", []);
          await conn.query("exec", "BEGIN IMMEDIATE", []);
        });
        try {
          value = await current.run(next, fn);
          // Closed before COMMIT is sent: work the transaction started but did not await can no longer reach its
          // connection (a late SAVEPOINT there would silently open a stray transaction), it queues like any other.
          next.open = false;
          await conn.query("exec", "COMMIT", []);
        } catch (e) {
          next.open = false;
          await conn.query("exec", "ROLLBACK", []).catch(() => {});
          throw e;
        }
      } finally {
        next.open = false;
        conn.release?.();
      }
      for (const fn of next.after) queueMicrotask(() => outsideTransaction(fn));
      return value;
    });
  }
}

/** node:sqlite runs in worker threads so statements never block the event loop. */
const SQLITE_WORKER = `
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
let db;
try {
  db = workerData.readOnly
    ? new DatabaseSync(workerData.path, { readOnly: true })
    : new DatabaseSync(workerData.path);
  // Install a busy handler before touching the database's journal/schema. A
  // concurrent rollback-to-WAL upgrade can still return BUSY immediately
  // (SQLite may skip the handler). Retry only these idempotent startup PRAGMAs,
  // within one bounded wall-clock budget on this worker, not ordinary queries.
  const pragmas = workerData.readOnly
    ? ["query_only=ON", "synchronous=NORMAL", "temp_store=MEMORY", "cache_size=-32000"]
    : ["journal_mode=WAL", "synchronous=NORMAL", "foreign_keys=ON", "temp_store=MEMORY", "cache_size=-32000"];
  const deadline = performance.now() + 5000;
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  for (const pragma of pragmas) {
    let delay = 20;
    for (;;) {
      db.exec("PRAGMA busy_timeout=" + Math.max(1, Math.min(1000, Math.ceil(deadline - performance.now()))));
      try { db.exec("PRAGMA " + pragma); break; }
      catch (e) {
        const primary = Number.isInteger(e.errcode) ? e.errcode & 255 : -1;
        const left = deadline - performance.now();
        if ((primary !== 5 && primary !== 6) || left <= 0) throw e;
        Atomics.wait(sleeper, 0, 0, Math.min(delay, left));
        if (performance.now() >= deadline) throw e;
        delay = Math.min(200, delay * 2);
      }
    }
  }
  db.exec("PRAGMA busy_timeout=5000");
} catch (e) {
  try { db?.close(); } catch {} // preserve the original startup error
  throw e;
}
const statements = new Map();
let lastGen = 0;
parentPort.postMessage({ ready: true });
const prepare = (sql) => {
  let s = statements.get(sql);
  if (s) return s;
  if (statements.size >= 512) statements.delete(statements.keys().next().value);
  s = db.prepare(sql);
  statements.set(sql, s);
  return s;
};
parentPort.on("message", ({ id, op, sql, params, gen }) => {
  try {
    if (gen && gen !== lastGen) {
      statements.clear();
      if (workerData.readOnly) db.exec("PRAGMA table_list");
      lastGen = gen;
    }
    let value;
    if (op === "exec") db.exec(sql);
    else if (op === "all") value = prepare(sql).all(...params);
    else if (op === "run") { const r = prepare(sql).run(...params); value = { changes: Number(r.changes), lastId: Number(r.lastInsertRowid) }; }
    else if (op === "close") { statements.clear(); db.close(); }
    parentPort.postMessage({ id, value });
  } catch (e) { parentPort.postMessage({ id, error: { message: e.message, code: e.code } }); }
});`;

function stripLeadingSqlComments(sql: string): string {
  return sql.replace(/^(?:\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)+/, "");
}

function isReadOnlySql(sql: string): boolean {
  const trimmed = stripLeadingSqlComments(sql);
  if (/^(?:SELECT|EXPLAIN)\b/i.test(trimmed)) return true;
  if (/^WITH\b/i.test(trimmed)) {
    return !/\b(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|ATTACH|DETACH|VACUUM|REINDEX|PRAGMA)\b/i.test(trimmed);
  }
  return false;
}

function isSchemaSql(sql: string): boolean {
  return /^(?:CREATE|ALTER|DROP|VACUUM|REINDEX|ATTACH|DETACH)\b/i.test(stripLeadingSqlComments(sql));
}

class SqliteWorker {
  private worker: Worker;
  private pending = new Map<number, { resolve(v: any): void; reject(e: Error): void }>();
  private next = 0;
  private failure?: Error;
  private closing?: Promise<void>;
  isReady = false;
  private readonly ready: Promise<void>;
  constructor(path: string, readOnly: boolean) {
    this.worker = new Worker(SQLITE_WORKER, { eval: true, workerData: { path, readOnly } });
    this.worker.unref();
    let resolveReady!: () => void;
    let rejectReady!: (e: Error) => void;
    this.ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
    // Prevent unhandled rejection if the worker fails before any caller awaits ready.
    this.ready.catch(() => {});
    this.worker.on("message", (msg) => {
      if (msg?.ready) {
        if (!this.failure) { this.isReady = true; resolveReady(); }
        return;
      }
      const { id, value, error } = msg;
      const call = this.pending.get(id);
      if (!call) return;
      this.pending.delete(id);
      if (!this.pending.size) this.worker.unref();
      if (error) call.reject(Object.assign(new Error(error.message), { code: error.code }));
      else call.resolve(value);
    });
    const fail = (e: Error) => {
      // Preserve the first error (including SQLite's numeric error code).
      // Exit often follows an error; never let either leave future calls hung.
      if (this.failure) return;
      this.failure = e;
      this.isReady = false;
      rejectReady(e);
      for (const call of this.pending.values()) call.reject(e);
      this.pending.clear();
      this.worker.unref();
    };
    this.worker.on("error", fail);
    this.worker.on("exit", (code) => fail(new Error(`SQLite worker exited unexpectedly (${code})`)));
  }
  async waitReady() {
    if (this.failure) throw this.failure;
    if (!this.isReady) {
      this.worker.ref();
      try { await this.ready; }
      finally { if (!this.pending.size) this.worker.unref(); }
    }
    if (this.failure) throw this.failure;
  }
  send(op: string, sql: string, params: unknown[], gen: number): Promise<any> {
    if (this.failure) return Promise.reject(this.failure);
    if (!this.isReady) return this.waitReady().then(() => this.send(op, sql, params, gen));
    return new Promise<any>((resolve, reject) => {
      const id = ++this.next;
      // The worker keeps the process alive only while a statement is in flight.
      if (!this.pending.size) this.worker.ref();
      this.pending.set(id, { resolve, reject });
      try { this.worker.postMessage({ id, op, sql, params: params.map((p) => (p === undefined ? null : p)), gen }); }
      catch (e) {
        this.pending.delete(id);
        if (!this.pending.size) this.worker.unref();
        reject(e);
      }
    });
  }
  close() {
    return this.closing ??= (async () => {
      try {
        if (!this.failure) await this.send("close", "", [], 0);
      } catch (e) {
        if (!this.failure) throw e;
      } finally {
        await this.worker.terminate();
      }
    })();
  }
}

export class Sqlite extends Db {
  readonly dialect = "sqlite";
  private readonly path: string;
  private readonly canReadSplit: boolean;
  private main: SqliteWorker;
  private reader?: SqliteWorker;
  private schemaGen = 1;
  private closing?: Promise<void>;
  private conn: Conn = { query: (op, sql, params) => this.sendWriter(op, sql, params) };
  constructor(path: string) {
    super();
    this.path = path;
    // File-backed SQLite uses WAL so read-only queries outside transactions run on a dedicated reader connection
    // without blocking behind `this.writer`; `:memory:` databases stay on a single connection.
    this.canReadSplit = Boolean(path) && path !== ":memory:" && !/^file::memory:/i.test(path);
    this.main = new SqliteWorker(path, false);
  }
  private sendWriter(op: Op, sql: string, params: unknown[]) {
    if ((op === "exec" || op === "run") && isSchemaSql(sql)) this.schemaGen++;
    return this.main.send(op, sql, params, this.schemaGen);
  }
  private async sendReader(sql: string, params: unknown[]) {
    if (!this.main.isReady) await this.main.waitReady();
    if (this.closing) throw new Error("Database is closed");
    if (!this.reader) this.reader = new SqliteWorker(this.path, true);
    return this.reader.send("all", sql, params, this.schemaGen);
  }
  protected direct(op: Op, sql: string, params: unknown[]) {
    if (this.canReadSplit && !this.closing && op === "all" && isReadOnlySql(sql)) {
      return this.sendReader(sql, params);
    }
    return this.writer.run(() => this.sendWriter(op, sql, params));
  }
  protected async acquire() { return this.conn; }
  async close() {
    if (this.closing) return this.closing;
    this.closing = (async () => {
      // Close the reader first so the writer is the final handle to checkpoint and clean up WAL files.
      const reader = this.reader;
      this.reader = undefined;
      try { if (reader) await reader.close(); }
      finally { await this.writer.run(() => this.main.close()); }
    })();
    return this.closing;
  }
}
