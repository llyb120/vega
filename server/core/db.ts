import { AsyncLocalStorage } from "node:async_hooks";
import { Worker } from "node:worker_threads";

export type Row = Record<string, any>;
export type Dialect = "sqlite" | "mysql";
export type Op = "all" | "run" | "exec";
/** One connection: SQLite's worker, or a MySQL pool connection (released after its transaction). */
export type Conn = { query(op: Op, sql: string, params: unknown[]): Promise<any>; release?(): void };
type Tx = { db: Db; conn: Conn; open: boolean; depth: number; mutation: number; readFences:number; after: (() => void)[] };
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
    if(tx?.db===this&&tx.open){
      if(tx.readFences&&(op!=="all"||!isReadOnlySql(sql)))tx.mutation++;
      return tx.conn.query(op,sql,params);
    }
    return this.direct(op,sql,params);
  }
  all(sql: string, params: unknown[] = []): Promise<Row[]> { return this.query("all", sql, params); }
  async get(sql: string, params: unknown[] = []): Promise<Row | undefined> { return (await this.all(sql, params))[0]; }
  run(sql: string, params: unknown[] = []): Promise<{ changes: number; lastId: number }> { return this.query("run", sql, params); }
  exec(sql: string): Promise<void> { return this.query("exec", sql, []); }
  get inTransaction() { const tx = current.getStore(); return tx?.db === this && tx.open; }
  /** A feature-local live-read fence, valid only in the same open transaction
   * without any writes or nested transaction since capture. This exposes no
   * DB data/cache and never changes scheduling or transaction isolation. */
  transactionReadFence(): {current:()=>boolean;close:()=>void}|undefined {
    const tx=current.getStore();if(tx?.db!==this||!tx.open)return;
    const mutation=tx.mutation;let active=true;tx.readFences++;
    return {
      current:()=>active&&current.getStore()===tx&&tx.open&&tx.mutation===mutation,
      close:()=>{if(active){active=false;tx.readFences--;}}
    };
  }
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
      if(tx.readFences)tx.mutation++; // even a savepoint/rollback ends an earlier feature read view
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
      const conn = await this.acquire(), next: Tx = { db: this, conn, open: true, depth: 0, mutation: 0, readFences:0, after: [] };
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
const db = workerData.readOnly
  ? new DatabaseSync(workerData.path, { readOnly: true })
  : new DatabaseSync(workerData.path);
const statements = new Map();
let lastGen = 0;
if (workerData.readOnly) {
  db.exec("PRAGMA query_only=ON; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000; PRAGMA temp_store=MEMORY; PRAGMA cache_size=-32000");
} else {
  db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA temp_store=MEMORY; PRAGMA cache_size=-32000");
}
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
  isReady = false;
  readonly ready: Promise<void>;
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
        this.isReady = true;
        resolveReady();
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
    this.worker.on("error", (e) => {
      if (!this.isReady) rejectReady(e);
      for (const call of this.pending.values()) call.reject(e);
      this.pending.clear();
    });
    this.worker.on("exit", (code) => {
      const err = new Error(`SQLite worker exited unexpectedly (${code})`);
      if (!this.isReady) rejectReady(err);
      for (const call of this.pending.values()) call.reject(err);
      this.pending.clear();
    });
  }
  send(op: string, sql: string, params: unknown[], gen: number) {
    return new Promise<any>((resolve, reject) => {
      const id = ++this.next;
      // The worker keeps the process alive only while a statement is in flight.
      if (!this.pending.size) this.worker.ref();
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, op, sql, params: params.map((p) => (p === undefined ? null : p)), gen });
    });
  }
  async close() {
    try {
      await this.send("close", "", [], 0);
    } finally {
      await this.worker.terminate();
    }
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
    if (!this.main.isReady) await this.main.ready;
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
      if (reader) await reader.close();
      await this.writer.run(() => this.main.close());
    })();
    return this.closing;
  }
}
