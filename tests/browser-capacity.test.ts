import { test } from "node:test";
import assert from "node:assert/strict";
import { BrowserCapacity, underPressure } from "../server/core/browser-capacity";

test("pressure thresholds bound new admissions, abort releases queued slots and idle sampling stops", async () => {
  const normal = { hostCpuPct: 20, availableMiB: 2048, loopBusyPct: 10 };
  assert(!underPressure(normal));
  assert(underPressure({ ...normal, hostCpuPct: 99 }));
  assert(underPressure({ ...normal, availableMiB: 500 }));
  assert(underPressure({ ...normal, loopBusyPct: 85 }));
  let idle = 0;
  const pool = new BrowserCapacity(() => undefined, () => idle++);
  const release = await pool.enter(1, new AbortController().signal);
  pool.throttle();
  const cancel = new AbortController();
  const queued = pool.enter(2, cancel.signal);
  cancel.abort();
  await assert.rejects(queued, /aborted/i);
  assert.equal(idle, 0);
  const next = pool.enter(2, new AbortController().signal);
  release();
  const finish = await next;
  assert.equal(idle, 0);
  finish();
  assert.equal(idle, 1);
});

const tick = () => new Promise<void>(resolve => setImmediate(resolve));

test("a shared workflow serializes without blocking other scopes, abort does not leak a reservation", async t => {
  const { loadavg, cpus, freemem } = await import("node:os");
  if (Math.min(freemem(), process.availableMemory()) < 768 * 1024 * 1024 || loadavg()[0] >= cpus().length * 0.9)
    return t.skip("requires room for two workers");
  const pool = new BrowserCapacity(() => undefined, () => {});
  const signal = new AbortController().signal;
  const a = await pool.enter(2, signal, "checkout");
  assert.equal(a.overlapped!(), false);
  const cancel = new AbortController();
  const repeated = pool.enter(2, cancel.signal, "checkout");
  await tick();
  assert.equal(pool.activeCount, 1);
  cancel.abort();
  await assert.rejects(repeated, /aborted/i);
  const b = await pool.enter(2, signal, "docs");
  assert.equal(pool.activeCount, 2);
  assert(a.overlapped!() && b.overlapped!());
  a.bindStage!("form");
  assert.equal(pool.awaitingTabs(new Set(["form", "unrelated"])), 1);
  b();
  assert(a.overlapped!(), "remember overlap when the faster stage already finished");
  a();
  assert.equal(pool.activeCount, 0);
});

test("memory pressure between admissions is honored before the sampler ticks", async t => {
  const pool = new BrowserCapacity(() => undefined, () => {});
  const signal = new AbortController().signal;
  const a = await pool.enter(2, signal);
  t.mock.method(process, "availableMemory", () => 512 * 1024 * 1024);
  const waiting = pool.enter(2, signal);
  await tick();
  assert.equal(pool.activeCount, 1);
  a();
  const b = await waiting;
  assert(!b.overlapped!());
  b();
});
