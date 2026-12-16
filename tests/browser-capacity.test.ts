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
