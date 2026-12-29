import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../server/core/store";
import { Sqlite } from "../server/core/db";
import { DatabaseSync } from "node:sqlite";

test("SQLite runs in WAL with synchronous=NORMAL off the main thread, with an index for per-session grant cleanup", { skip: process.env.DB_TYPE === "mysql" && "SQLite only" }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "vega-sqlite-"));
  const store = await Store.open(join(dir, "vega.db"));
  try {
    assert.equal((await store.one("PRAGMA journal_mode") as any).journal_mode, "wal");
    assert.equal((await store.one("PRAGMA synchronous") as any).synchronous, 1);
    assert.equal((await store.one("PRAGMA busy_timeout") as any).timeout, 5000);
    const plan = await store.all("EXPLAIN QUERY PLAN DELETE FROM blob_access WHERE session=?", "s") as any[];
    assert(plan.some((row) => /blob_access_session/.test(row.detail)), JSON.stringify(plan));
    // Statements stay valid across transactions and repeated use.
    const session = await store.newSession({ cwd: dir });
    for (let i = 0; i < 3; i++) await store.append(session.id, { role: "user", text: "m" + i });
    assert.deepEqual((await store.messages(session.id)).map((m) => m.text), ["m0", "m1", "m2"]);
  } finally { await store.close(); await rm(dir, { recursive: true, force: true }); }
});

// Fresh file, independent real SQLite connections, and a rollback-mode reader
// held across worker startup force the WAL upgrade's transient lock. The lock is
// held by a separate connection, not a synthetic worker error or a mocked SQL.
const sqliteOnly = { skip: process.env.DB_TYPE === "mysql" && "SQLite only", timeout: 12000 };
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
async function deadline<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(label)), ms); })]);
  } finally { clearTimeout(timer); }
}

const lockedError = (e: unknown) => {
  const code = (e as { errcode?: number })?.errcode;
  return typeof code === "number" && ((code & 255) === 5 || (code & 255) === 6);
};

test("SQLite workers recover concurrent WAL startup on the same real database file", sqliteOnly, async () => {
  const dir = await mkdtemp(join(tmpdir(), "vega-sqlite-startup-"));
  const path = join(dir, "diagnostics.sqlite");
  const holder = new DatabaseSync(path);
  const dbs: Sqlite[] = [];
  let held = false;
  try {
    holder.exec("CREATE TABLE probe (n INTEGER PRIMARY KEY); INSERT INTO probe VALUES (0); BEGIN");
    holder.prepare("SELECT * FROM probe").all(); // acquire an actual shared rollback-journal lock
    held = true;
    assert.equal(holder.prepare("PRAGMA journal_mode").get()?.journal_mode, "delete");
    const workload = Promise.all(Array.from({ length: 6 }, (_, i) => {
      const db = new Sqlite(path); dbs.push(db);
      return db.exec("CREATE TABLE IF NOT EXISTS probe (n INTEGER PRIMARY KEY)")
        .then(() => db.run("INSERT INTO probe VALUES (?)", [i + 1]));
    }));
    // Keep the actual overlap until the independent timer runs; old code can
    // fail before this timer because WAL had no busy handler or retry.
    workload.catch(() => {});
    await pause(500);
    holder.exec("COMMIT"); held = false;
    await deadline(workload, 7500, "concurrent SQLite startup did not recover").catch(e => { console.error("SQLite startup failure:", e); throw e; });
    for (const db of dbs) {
      assert.equal((await db.get("PRAGMA journal_mode"))?.journal_mode, "wal");
      assert.equal((await db.get("PRAGMA busy_timeout"))?.timeout, 5000);
      assert.equal((await db.get("PRAGMA synchronous"))?.synchronous, 1);
      assert.equal((await db.get("PRAGMA foreign_keys"))?.foreign_keys, 1);
      assert.deepEqual((await db.all("SELECT n FROM probe ORDER BY n")).map(r => r.n), [0, 1, 2, 3, 4, 5, 6]);
    }
  } finally {
    if (held) holder.exec("ROLLBACK");
    holder.close();
    try { await deadline(Promise.all(dbs.map(db => db.close())), 1500, "SQLite worker close did not settle"); }
    finally { await rm(dir, { recursive: true, force: true }); }
  }
});

test("SQLite workers concurrently bootstrap a new diagnostics file and preserve all writes", sqliteOnly, async () => {
  const dir = await mkdtemp(join(tmpdir(), "vega-sqlite-fresh-"));
  const path = join(dir, "diagnostics.sqlite");
  const dbs = Array.from({ length: 8 }, () => new Sqlite(path));
  try {
    await deadline(Promise.all(dbs.map(async (db, i) => {
      await db.exec("CREATE TABLE IF NOT EXISTS probe (n INTEGER PRIMARY KEY)");
      await db.run("INSERT INTO probe VALUES (?)", [i]);
    })), 7500, "fresh SQLite startup did not settle");
    assert.deepEqual((await dbs[0].all("SELECT n FROM probe ORDER BY n")).map(r => r.n), [0, 1, 2, 3, 4, 5, 6, 7]);
  } finally {
    try { await deadline(Promise.all(dbs.map(db => db.close())), 1500, "SQLite worker close did not settle"); }
    finally { await rm(dir, { recursive: true, force: true }); }
  }
});

test("SQLite startup lock exhaustion is bounded; failed worker requests and cleanup settle", sqliteOnly, async () => {
  const dir = await mkdtemp(join(tmpdir(), "vega-sqlite-exhaustion-"));
  const path = join(dir, "diagnostics.sqlite");
  const holder = new DatabaseSync(path);
  let db: Sqlite | undefined, reopened: Sqlite | undefined;
  try {
    holder.exec("CREATE TABLE probe (n INTEGER); BEGIN");
    holder.prepare("SELECT * FROM probe").all();
    db = new Sqlite(path);
    let failure: unknown;
    await assert.rejects(deadline(db.exec("INSERT INTO probe VALUES (1)"), 7500, "startup lock retry exceeded budget"), e => {
      failure = e; return lockedError(e);
    });
    await assert.rejects(deadline(db.exec("INSERT INTO probe VALUES (2)"), 1500, "failed worker accepted a later write"), e => e === failure);
    await assert.rejects(deadline(db.get("SELECT n FROM probe"), 1500, "failed worker accepted a later read"), e => e === failure);
    await deadline(db.close(), 1500, "failed worker close hung");
    assert.equal(holder.prepare("SELECT count(*) n FROM probe").get()?.n, 0, "no failed write reached the database");
    holder.exec("COMMIT"); holder.close();
    reopened = new Sqlite(path);
    await reopened.run("INSERT INTO probe VALUES (3)");
    assert.deepEqual((await reopened.all("SELECT n FROM probe")).map(r => r.n), [3]);
  } finally {
    try { holder.close(); } catch { /* already closed */ }
    try { await deadline(Promise.all([db?.close(), reopened?.close()]), 1500, "SQLite worker close did not settle"); }
    finally { await rm(dir, { recursive: true, force: true }); }
  }
});

test("SQLite startup preserves non-busy corruption errors and leaves the original bytes unchanged", sqliteOnly, async () => {
  const dir = await mkdtemp(join(tmpdir(), "vega-sqlite-corruption-"));
  const path = join(dir, "corrupt.sqlite");
  const original = Buffer.from("not a sqlite database!".repeat(100));
  await writeFile(path, original);
  const db = new Sqlite(path);
  const isNotDb = (e: unknown) => (e as { errcode?: number })?.errcode === 26;
  try {
    let failure: unknown;
    // A non-lock error must not consume the startup retry budget.
    await assert.rejects(deadline(db.exec("CREATE TABLE probe(n INTEGER)"), 3000, "corrupt database was retried"), e => {
      failure = e; return isNotDb(e);
    });
    await assert.rejects(deadline(db.get("SELECT 1"), 1500, "corrupt worker accepted subsequent work"), e => e === failure);
    await deadline(db.close(), 1500, "corrupt worker close hung");
    await assert.rejects(deadline(Store.open(path), 3000, "Store.open failed cleanup hung"), isNotDb);
    assert.deepEqual(await readFile(path), original);
  } finally {
    try { await deadline(db.close(), 1500, "SQLite worker close did not settle"); }
    finally { await rm(dir, { recursive: true, force: true }); }
  }
});
