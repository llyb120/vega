import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createServer as createNetServer, Socket } from "node:net";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, toNodeListener } from "h3";
import {
  SseChannel,
  SseChannels,
  openStream,
  closeAllForShutdown,
  activeSseChannelCount,
  type Sink,
} from "../server/core/sse";
import {
  createShutdownLifecycle,
  handleLockLost,
  initialize,
  shouldExitOnLockLost,
} from "../server/core/application";
import { Employee, type EmployeeRuntime } from "../server/core/employee";
import { Store } from "../server/core/store";
import { Vault } from "../server/core/vault";
import { sleep } from "../server/core/util";
import { MysqlSingletonLock, singletonLockName, type LockConnection } from "../server/core/mysql";
import authMiddleware from "../server/middleware/auth";
import apiHandler, { healthStatus, executeAdminDrain } from "../server/routes/api/[...path]";
import {
  DEFAULT_SHUTDOWN_GRACE_MS,
  DEFAULT_NITRO_SHUTDOWN_TIMEOUT_MS,
  shutdownGraceMs,
  nitroShutdownTimeout,
  superviseEnvironment,
} from "../docker/start.mjs";
import { CloudSupervisor, execCommand } from "../docker/cloud-supervisor.mjs";
import { cloudRequest, frames, send } from "../shared/cloud-wire.mjs";

function mockSink() {
  const raw: string[] = [];
  const state: { ended: number; buffered: number; close?: () => void } = { ended: 0, buffered: 0 };
  const sink: Sink = {
    write(chunk) {
      raw.push(chunk);
      return true;
    },
    end() {
      state.ended++;
    },
    buffered: () => state.buffered,
    onclose(fn) {
      state.close = fn;
    },
  };
  return { sink, raw, state };
}

test("SseChannel.closeForShutdown and SseChannels.closeAllForShutdown emit retry hint, close all lanes, and clear tracking", () => {
  const baseline = activeSseChannelCount();
  const hub = new SseChannels();
  const gone: string[] = [];
  const ch = hub.create("owner-1", { lanes: 3, ongone: () => gone.push("ch1") });
  const lane0 = mockSink();
  const lane1 = mockSink();
  ch.attach(0, lane0.sink);
  ch.requested.add(1);
  ch.attach(1, lane1.sink);
  assert.equal(activeSseChannelCount(), baseline + 1);

  hub.closeAllForShutdown(2500);
  assert.equal(activeSseChannelCount(), baseline);
  assert.equal(hub.size, 0);
  assert.deepEqual(gone, ["ch1"]);
  assert.equal(lane0.state.ended, 1);
  assert.equal(lane1.state.ended, 1);
  assert.match(lane0.raw.join(""), /^retry: 2500\n\ndata: \{"type":"closed","code":1001,"reason":"服务停止"\}\n\n$/);
  assert.match(lane1.raw.join(""), /^retry: 2500\n\ndata: \{"type":"closed","code":1001,"reason":"服务停止"\}\n\n$/);

  // Module-level closeAllForShutdown closes channels across multiple hubs.
  const standalone = new SseChannel();
  const s0 = mockSink();
  standalone.attach(0, s0.sink);
  assert.equal(activeSseChannelCount(), baseline + 1);
  const closedCount = closeAllForShutdown(2000);
  assert(closedCount >= 1);
  assert.equal(activeSseChannelCount(), baseline);
  assert.equal(s0.state.ended, 1);
  assert.match(s0.raw.join(""), /^retry: 2000\n\ndata: \{"type":"closed","code":1001,"reason":"服务停止"\}\n\n$/);
});

test("pre-shutdown signal listener breaks Nitro GracefulShutdown vs open SSE stream deadlock and runs close hooks cleanly", async () => {
  const gracefulShutdownPath =
    "../node_modules/nitropack/dist/runtime/internal/lib/http-graceful-shutdown.mjs";
  const { default: GracefulShutdown } = (await import(gracefulShutdownPath)) as { default: any };
  const channels = new SseChannels();
  const order: string[] = [];

  const server = createServer((req, res) => {
    if (req.url === "/api/events") {
      const event: any = {
        node: {
          req,
          res,
        },
      };
      const { sink, body } = openStream(event);
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
      });
      body.pipe(res);
      const ch = channels.create("u1", { lanes: 1 });
      ch.attach(0, sink);
      ch.control({ type: "ready" });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((yes) => server.listen(0, "127.0.0.1", yes));
  const port = (server.address() as any).port;
  const testSignal = `vega_test_shutdown_${randomUUID().slice(0, 8)}`;

  let onShutdownResolve!: () => void;
  const onShutdownDone = new Promise<void>((yes) => {
    onShutdownResolve = yes;
  });

  // Register Nitro's GracefulShutdown FIRST (exact order of Nitro node-server.mjs).
  let lifecycle!: ReturnType<typeof createShutdownLifecycle>;
  GracefulShutdown(server, {
    signals: testSignal,
    timeout: 4000,
    forceExit: false,
    onShutdown: async () => {
      order.push("nitro:onShutdown");
      await lifecycle.closeAll();
      onShutdownResolve();
    },
  });

  // Register our pre-shutdown handler SECOND via prependListener so it runs BEFORE GracefulShutdown.
  lifecycle = createShutdownLifecycle(
    {
      engine: {
        beginDrain: () => { order.push("engine.beginDrain"); },
        employee: { beginDrain: () => { order.push("employee.beginDrain"); } },
        close: async () => { order.push("engine.close"); },
      },
      eventsSocket: { closeAll: () => { order.push("eventsSocket.closeAll"); } },
      clientSockets: { closeAll: () => { order.push("clientSockets.closeAll"); } },
      browserLive: { close: async () => { order.push("browserLive.close"); } },
      employeeLives: new Map([["u1", { close: async () => { order.push("employeeLive.close"); } }]]),
      headless: { close: async () => { order.push("headless.close"); } },
      store: { close: async () => { order.push("store.close"); } },
    },
    { signals: [testSignal], retryMs: 2000, target: process },
  );

  try {
    // Open an active SSE stream so res.headersSent === true (the exact deadlock trigger).
    const response = await fetch(`http://127.0.0.1:${port}/api/events`);
    assert.equal(response.status, 200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    const first = await reader.read();
    let received = decoder.decode(first.value, { stream: true });
    assert.match(received, /"type":"ready"/);

    // Fire the shutdown signal and time completion: must beat the 4000ms GracefulShutdown timeout easily.
    const started = Date.now();
    (process as any).emit(testSignal, testSignal);

    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      received += decoder.decode(value, { stream: true });
    }
    await onShutdownDone;
    const elapsed = Date.now() - started;

    assert(elapsed < 2000, `Expected pre-shutdown SSE close to unblock Nitro immediately, took ${elapsed}ms`);
    assert.match(received, /retry: 2000\n\n/);
    assert.match(received, /"type":"closed","code":1001/);

    // Verify lifecycle hook ran cleanly and in the expected order after SSE closed.
    assert.equal(order[0], "engine.beginDrain");
    assert.equal(order[1], "employee.beginDrain");
    assert(order.indexOf("eventsSocket.closeAll") < order.indexOf("nitro:onShutdown"));
    assert(order.indexOf("nitro:onShutdown") < order.indexOf("headless.close"));
    assert(order.indexOf("headless.close") < order.indexOf("engine.close"));
    assert(order.indexOf("engine.close") < order.indexOf("store.close"));

    // Idempotency: calling closeAll() again does not double-close resources.
    const countBefore = order.length;
    await lifecycle.closeAll();
    assert.equal(order.length, countBefore);
  } finally {
    lifecycle.detachSignals();
    (process as any).removeAllListeners(testSignal);
    server.closeAllConnections();
    await new Promise<void>((yes) => server.close(() => yes()));
  }
});

test("docker/start.mjs configures 25s default SIGKILL grace (VEGA_SHUTDOWN_GRACE_MS) and shorter NITRO_SHUTDOWN_TIMEOUT", () => {
  assert.equal(DEFAULT_SHUTDOWN_GRACE_MS, 25000);
  assert.equal(DEFAULT_NITRO_SHUTDOWN_TIMEOUT_MS, 10000);
  assert.equal(shutdownGraceMs({}), 25000);
  assert.equal(shutdownGraceMs({ VEGA_SHUTDOWN_GRACE_MS: "35000" }), 35000);
  assert.equal(shutdownGraceMs({ VEGA_SHUTDOWN_GRACE_MS: "invalid" }), 25000);
  assert.equal(shutdownGraceMs({ VEGA_SHUTDOWN_GRACE_MS: "0" }), 25000);

  assert.equal(nitroShutdownTimeout({}), "10000");
  assert.equal(nitroShutdownTimeout({ VEGA_SHUTDOWN_GRACE_MS: "8000" }), "4000");
  assert.equal(nitroShutdownTimeout({ NITRO_SHUTDOWN_TIMEOUT: "12000" }), "12000");

  const env = superviseEnvironment({ VEGA_TOKEN: "test-token-123456" });
  assert.equal(env.NITRO_SHUTDOWN_TIMEOUT, "10000");
  assert(Number(env.NITRO_SHUTDOWN_TIMEOUT) < shutdownGraceMs(env));

  const readme = readFileSync("docker/README.md", "utf8");
  assert.match(readme, /stop_grace_period:\s*35s/);
  assert.match(readme, /VEGA_HEADLESS_MAX_OLD_SPACE_MB/);
  assert.match(readme, /VEGA_HEADLESS_RENDERER_LIMIT/);
  assert.match(readme, /cgroup/i);
});

test("Employee deploy drain pauses new queued/scheduled tasks while letting active tasks finish cleanly", async () => {
  const store = await Store.open(":memory:");
  const vault = new Vault(store);
  let releaseFirst!: () => void;
  const firstStarted = new Promise<void>((yes) => {
    releaseFirst = yes;
  });
  let finishFirst!: () => void;
  const firstGate = new Promise<void>((yes) => {
    finishFirst = yes;
  });
  const ranPrompts: string[] = [];

  const runtime: EmployeeRuntime = {
    run: async (_session, prompt) => {
      ranPrompts.push(prompt);
      if (ranPrompts.length === 1) {
        releaseFirst();
        await firstGate;
        await employee.execute(firstTaskId, { action: "complete", deliverableRef: [], text: "finished cleanly" });
      }
    },
    cancel: () => {},
    isRunning: () => false,
    emit: () => {},
    config: () => ({ scenes: { lightweight: ["p/m"], coding: ["p/m"], computer: ["p/m"] }, scheduler: { globalSlots: 4, perEmployeeSlots: 4 } }),
    isolated: true,
  };

  const employee = new Employee(store, vault, runtime);
  let firstTaskId = "";
  try {
    await employee.update((s) => { s.enabled = true; s.ownerId = "u1"; });
    firstTaskId = (await employee.execute("", { action: "add", kind: "todo", text: "in-flight task" })).value.id;

    // Start first task.
    await employee.drain();
    await firstStarted;
    assert.equal(employee.busyTotal(), 1);

    // Enter deploy drain mode while first task is actively running.
    employee.beginDrain();
    assert.equal(employee.isDraining(), true);

    // Queue a brand new task AND a due scheduled run while draining: neither may start.
    const secondTaskId = (await employee.execute("", { action: "add", kind: "todo", text: "queued during drain" })).value.id;
    const sched = await employee.createSchedule({ text: "due schedule during drain", repeat: { kind: "daily", time: "09:00" } }, { name: "u1" });
    const manual = await employee.runScheduleNow(sched.id);

    await employee.drain();
    const tickRes = await employee.tick();
    assert.equal(tickRes.claimed, 0);
    assert.equal(ranPrompts.length, 1, "no new tasks or scheduled runs may start while draining");

    // waitIdle returns false immediately when waitMs=0 while task 1 is still active.
    assert.equal(await employee.waitIdle(0), false);

    // Let task 1 finish cleanly; waitIdle should resolve true.
    const idlePromise = employee.waitIdle(3000);
    finishFirst();
    assert.equal(await idlePromise, true);
    assert.equal(employee.busyTotal(), 0);

    const state = await employee.state();
    assert.equal(employee.task(state, firstTaskId).status, "done");
    assert.equal(employee.task(state, secondTaskId).status, "queued");
    assert.equal(employee.task(state, sched.id).status, "deferred");
    assert.ok(manual.runTaskId);
    const pendingRun = employee.task(state, manual.runTaskId);
    assert.equal(pendingRun.scheduleTemplateId, sched.id);
    assert.equal(pendingRun.status, "queued");
    assert.equal(ranPrompts.length, 1);
  } finally {
    employee.close();
    await store.close();
  }
});

test("executeAdminDrain coordinates engine+employee drain and waitIdle, and healthStatus enforces 503 on readiness drain & lockLost", async () => {
  const store = await Store.open(":memory:");
  const employee = new Employee(store, new Vault(store), {
    run: async () => {},
    cancel: () => {},
    isRunning: () => false,
    emit: () => {},
    config: () => ({ scenes: { lightweight: ["p/m"] } }),
    isolated: true,
  });

  let engineDraining = false;
  const active = new Map<string, any>([["s1", {}]]);
  const mockEngine = {
    active,
    employee,
    chrome: { bridge: { status: () => ({ connected: true }) } },
    beginDrain: () => { engineDraining = true; },
    isDraining: () => engineDraining,
    waitIdle: async (timeoutMs: number) => {
      const deadline = Date.now() + timeoutMs;
      while (active.size > 0 && Date.now() < deadline) await sleep(10);
      return active.size === 0;
    },
  };

  try {
    // Healthy baseline.
    assert.deepEqual(await healthStatus({ engine: mockEngine as any, lockLost: false }, { readiness: false, cloud: false }), {
      status: 200,
      body: { connected: true, ready: true, draining: false, lockLost: false },
    });
    assert.deepEqual(
      await healthStatus({ engine: mockEngine as any, lockLost: false }, { readiness: true, cloud: true, cloudHealthy: async () => true }),
      {
        status: 200,
        body: { connected: false, ready: true, isolated: true, draining: false, lockLost: false },
      },
    );

    // Drain with waitMs=0 while s1 is still active -> drained: false.
    const immediate = await executeAdminDrain(mockEngine as any, 0);
    assert.deepEqual(immediate, { ok: true, draining: true, drained: false, activeTurns: 1, busyTasks: 0 });
    assert.equal(engineDraining, true);
    assert.equal(employee.isDraining(), true);

    // While draining: liveness /api/health stays 200 (draining:true, ready:false), readiness ?ready=1 returns 503.
    assert.deepEqual(await healthStatus({ engine: mockEngine as any, lockLost: false }, { readiness: false, cloud: false }), {
      status: 200,
      body: { connected: true, ready: false, draining: true, lockLost: false },
    });
    assert.deepEqual(await healthStatus({ engine: mockEngine as any, lockLost: false }, { readiness: true, cloud: false }), {
      status: 503,
      body: { connected: true, ready: false, draining: true, lockLost: false },
    });
    assert.deepEqual(
      await healthStatus({ engine: mockEngine as any, lockLost: false }, { readiness: true, cloud: true, cloudHealthy: async () => true }),
      {
        status: 503,
        body: { connected: false, ready: false, isolated: true, draining: true, lockLost: false },
      },
    );

    // Drain with waitMs=2000 while active turn finishes after 40ms -> drained: true.
    setTimeout(() => active.delete("s1"), 40);
    const waited = await executeAdminDrain(mockEngine as any, 2000);
    assert.deepEqual(waited, { ok: true, draining: true, drained: true, activeTurns: 0, busyTasks: 0 });

    // Lock loss forces 503 on BOTH /api/health AND /api/health?ready=1.
    assert.deepEqual(await healthStatus({ engine: mockEngine as any, lockLost: true }, { readiness: false, cloud: false }), {
      status: 503,
      body: { connected: true, ready: false, draining: true, lockLost: true },
    });
    assert.deepEqual(
      await healthStatus({ engine: mockEngine as any, lockLost: true }, { readiness: false, cloud: true, cloudHealthy: async () => true }),
      {
        status: 503,
        body: { connected: false, ready: false, isolated: true, draining: true, lockLost: true },
      },
    );
  } finally {
    employee.close();
    await store.close();
  }
});

test("CloudSupervisor uses zero spawnSync calls and keeps health probes responsive while async cleanup runs", async (t) => {
  const source = readFileSync("docker/cloud-supervisor.mjs", "utf8");
  assert(!/\bspawnSync\b/.test(source), "docker/cloud-supervisor.mjs must not call blocking spawnSync");
  assert.match(source, /\bexecFile\b/);

  // Verify execCommand returns non-zero numeric exit codes without throwing.
  const okRes = await execCommand(process.execPath, ["-e", "process.stdout.write('ok')"], { timeout: 5000 });
  assert.equal(okRes.status, 0);
  assert.equal(okRes.stdout, "ok");
  const code2 = await execCommand(process.execPath, ["-e", "process.exit(2)"], { timeout: 5000 });
  assert.equal(code2.status, 2);
  assert.equal(code2.error, undefined);

  // Spin up a real CloudSupervisor socket server with an intentionally slow async cleanup (350ms)
  // and verify health probes complete immediately without event-loop blocking.
  const dir = await mkdtemp(join(tmpdir(), "vega-sup-async-"));
  const socketPath = process.platform === "win32"
    ? "\\\\.\\pipe\\vega-sup-async-" + randomUUID()
    : join(dir, "cloud.sock");

  let cleanupStarted!: () => void;
  const cleanupBegun = new Promise<void>((yes) => {
    cleanupStarted = yes;
  });
  let cleanupCalls = 0;

  const supervisor = new CloudSupervisor(dir, dir, socketPath, {
    exec: async () => {
      cleanupCalls++;
      cleanupStarted();
      await sleep(350);
      return { status: 0, stdout: "", stderr: "", error: undefined };
    },
    spawn: () =>
      spawn(process.execPath, ["-e", "require('fs').writeSync(5,Buffer.from([1])); process.stdout.write('hi');"], {
        stdio: ["pipe", "pipe", "pipe", "pipe", "pipe", "pipe"],
      }),
  });
  supervisor.policyReady = true; // Mocked worker acknowledges the policy via fd 5.
  (supervisor as any).ensure = async (owner: string) => ({
    owner,
    uid: 10001,
    name: "vega_u10001",
    home: dir,
    cwd: dir,
    tmp: dir,
  });
  supervisor.server = createNetServer((socket) => supervisor.accept(socket));
  await new Promise<void>((yes, no) => {
    supervisor.server!.once("error", no);
    supervisor.server!.listen(socketPath, yes);
  });

  t.after(async () => {
    await supervisor.close();
    await rm(dir, { recursive: true, force: true });
  });

  // Trigger an exec request whose child exits quickly and launches the 350ms async setpriv cleanup.
  const execDone = new Promise<number>((resolve, reject) => {
    const client = new Socket();
    client.connect(socketPath, () => {
      send(client, { kind: "exec", owner: "alice", command: "echo", args: ["hi"], cwd: dir, env: {} });
    });
    client.on("error", reject);
    frames(client, (msg: any) => {
      if (msg.error) reject(Error(msg.error));
      if (msg.exit !== undefined) {
        client.destroy();
        resolve(msg.exit);
      }
    });
  });

  await cleanupBegun;

  // While the 350ms cleanup is still running, fire 3 consecutive health probes and verify fast response.
  const healthStart = Date.now();
  for (let i = 0; i < 3; i++) {
    const healthy = await cloudRequest(socketPath, { kind: "health" });
    assert.equal(healthy, true);
  }
  const healthElapsed = Date.now() - healthStart;
  assert(
    healthElapsed < 200,
    `Health probes must remain responsive while async cleanup runs (took ${healthElapsed}ms)`,
  );

  const exitCode = await execDone;
  assert.equal(exitCode, 0);
  assert.equal(cleanupCalls, 1);
});

test("MysqlSingletonLock retries GET_LOCK with bounded backoff, survives transient hiccups, and aborts backoff cleanly on release", async () => {
  const lockName = singletonLockName("vega_retry_test");
  let attempt = 0;
  const makeConn = (behavior: (sql: string) => Promise<[any]>) => {
    const emitter = new EventEmitter();
    return Object.assign(emitter, {
      ended: false,
      async query(sql: string) {
        return await behavior(sql);
      },
      async end() {
        this.ended = true;
      },
    }) as EventEmitter & LockConnection & { ended: boolean };
  };

  // Case 1: 2 transient failures (attempt 1 throws, attempt 2 returns locked:0), attempt 3 succeeds -> no onLost!
  const conns: Array<EventEmitter & LockConnection & { ended: boolean }> = [];
  const lost1: string[] = [];
  const lock1 = await MysqlSingletonLock.acquire(
    async () => {
      attempt++;
      if (attempt === 1) {
        const c = makeConn(async (sql) => {
          if (sql.includes("GET_LOCK")) return [[{ locked: 1 }]];
          if (sql.includes("IS_USED_LOCK")) return [[{ me: 1, holder: 999 }]];
          return [[]];
        });
        conns.push(c);
        return c;
      }
      if (attempt === 2) throw new Error("ETIMEDOUT transient MySQL blip");
      if (attempt === 3) {
        const c = makeConn(async () => [[{ locked: 0 }]]);
        conns.push(c);
        return c;
      }
      const c = makeConn(async (sql) => {
        if (sql.includes("GET_LOCK")) return [[{ locked: 1 }]];
        if (sql.includes("IS_USED_LOCK")) return [[{ me: 4, holder: 4 }]];
        return [[]];
      });
      conns.push(c);
      return c;
    },
    lockName,
    "vega_retry_test",
    {
      timeoutSeconds: 5,
      keepaliveMs: 60_000,
      recoverAttempts: 3,
      recoverDelayMs: 15,
      recoverLockTimeoutSeconds: 0,
      onLost: (reason) => lost1.push(reason),
    },
  );

  await lock1.check();
  assert.equal(attempt, 4, "1 initial + 3 recovery attempts (3rd succeeded)");
  assert.deepEqual(lost1, [], "recovering within retry budget must not trigger onLost");
  assert.equal(lock1.isLost, false);
  await lock1.release();

  // Case 2: All 3 retries fail -> fires onLost once and sets isLost=true.
  let failAttempts = 0;
  const lost2: string[] = [];
  const lock2 = await MysqlSingletonLock.acquire(
    async () => {
      failAttempts++;
      if (failAttempts === 1) {
        return makeConn(async (sql) => {
          if (sql.includes("GET_LOCK")) return [[{ locked: 1 }]];
          if (sql.includes("IS_USED_LOCK")) return [[{ me: 1, holder: 999 }]];
          return [[]];
        });
      }
      return makeConn(async () => [[{ locked: 0 }]]);
    },
    lockName,
    "vega_retry_test",
    {
      timeoutSeconds: 5,
      keepaliveMs: 60_000,
      recoverAttempts: 3,
      recoverDelayMs: 15,
      recoverLockTimeoutSeconds: 0,
      onLost: (reason) => lost2.push(reason),
    },
  );
  await lock2.check();
  assert.equal(failAttempts, 4, "1 initial + 3 failed recovery attempts");
  assert.equal(lost2.length, 1);
  assert.match(lost2[0], /3 次重试后仍无法重新获取 MySQL 单活锁/);
  assert.equal(lock2.isLost, true);
  await lock2.release();

  // Case 3: release() during long recovery backoff cancels sleep immediately and does not fire onLost.
  const lost3: string[] = [];
  let c3Attempt = 0;
  const lock3 = await MysqlSingletonLock.acquire(
    async () => {
      c3Attempt++;
      if (c3Attempt === 1) {
        return makeConn(async (sql) => {
          if (sql.includes("GET_LOCK")) return [[{ locked: 1 }]];
          if (sql.includes("IS_USED_LOCK")) return [[{ me: 1, holder: 999 }]];
          return [[]];
        });
      }
      return makeConn(async () => [[{ locked: 0 }]]);
    },
    lockName,
    "vega_retry_test",
    {
      timeoutSeconds: 5,
      keepaliveMs: 60_000,
      recoverAttempts: 3,
      recoverDelayMs: 5000,
      recoverLockTimeoutSeconds: 0,
      onLost: (reason) => lost3.push(reason),
    },
  );
  const checking = lock3.check();
  await sleep(30);
  const relStart = Date.now();
  await lock3.release();
  await checking;
  assert(Date.now() - relStart < 500, "release() must cancel recovery backoff sleep immediately");
  assert.deepEqual(lost3, [], "release() during recovery must not fire onLost");
});

test("handleLockLost marks lockLost=true, stops employee, and optionally triggers clean exit when VEGA_EXIT_ON_LOCK_LOST=1", () => {
  assert.equal(shouldExitOnLockLost({}), false);
  assert.equal(shouldExitOnLockLost({ VEGA_EXIT_ON_LOCK_LOST: "0" }), false);
  assert.equal(shouldExitOnLockLost({ VEGA_EXIT_ON_LOCK_LOST: "1" }), true);
  assert.equal(shouldExitOnLockLost({ VEGA_EXIT_ON_LOCK_LOST: "true" }), true);

  let employeeClosed = 0;
  let exited = 0;
  const state = {
    lockLost: false,
    lockLostReason: undefined as string | undefined,
    engine: {
      employee: { close: () => { employeeClosed++; } },
    },
  };

  handleLockLost(state, "lost-1", { env: {}, exit: () => { exited++; } });
  assert.equal(state.lockLost, true);
  assert.equal(state.lockLostReason, "lost-1");
  assert.equal(employeeClosed, 1);
  assert.equal(exited, 0, "default does not force process exit; /api/health returns 503");

  handleLockLost(state, "lost-2", { env: { VEGA_EXIT_ON_LOCK_LOST: "1" }, exit: () => { exited++; } });
  assert.equal(state.lockLostReason, "lost-2");
  assert.equal(employeeClosed, 2);
  assert.equal(exited, 1, "VEGA_EXIT_ON_LOCK_LOST=1 triggers clean shutdown");
});

test("createShutdownLifecycle re-raises signal if no other shutdown handler is installed", () => {
  const emitter = new EventEmitter();
  const rethrown: string[] = [];
  let streamsClosed = 0;
  const lifecycle = createShutdownLifecycle(
    {
      engine: { employee: {}, close: async () => {} },
      eventsSocket: { closeAll: () => {} },
      clientSockets: { closeAll: () => {} },
      browserLive: { close: async () => {} },
      employeeLives: new Map(),
      headless: { close: async () => {} },
      store: { close: async () => {} },
    },
    {
      signals: ["SIGTERM"],
      target: emitter as any,
      closeGlobalStreams: () => { streamsClosed++; },
      rethrowSignal: (sig) => { rethrown.push(sig); },
    },
  );
  emitter.emit("SIGTERM");
  assert.equal(streamsClosed, 1);
  assert.deepEqual(rethrown, ["SIGTERM"]);
  assert.equal(emitter.listenerCount("SIGTERM"), 0);
  lifecycle.detachSignals();
});

test("HTTP /api/admin/drain enforces admin+CSRF auth and updates /api/health & /api/health?ready=1 including MySQL lock loss", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "vega-drain-http-"));
  const dbPath = join(dir, "vega.db");
  const token = randomBytes(24).toString("base64url");

  // Seed fresh cached models.dev metadata so initialize() never makes outbound network requests.
  const seed = await Store.open(dbPath);
  await seed.put("models.dev", { at: Date.now(), data: {} });
  await seed.close();

  const savedEnv = {
    VEGA_DB: process.env.VEGA_DB,
    VEGA_TOKEN: process.env.VEGA_TOKEN,
    VEGA_CHROMIUM_EXTERNAL: process.env.VEGA_CHROMIUM_EXTERNAL,
    VEGA_CHROME_PORT: process.env.VEGA_CHROME_PORT,
    VEGA_CLOUD_ISOLATION: process.env.VEGA_CLOUD_ISOLATION,
    VEGA_PUBLIC_URL: process.env.VEGA_PUBLIC_URL,
  };
  process.env.VEGA_DB = dbPath;
  process.env.VEGA_TOKEN = token;
  process.env.VEGA_CHROMIUM_EXTERNAL = "1";
  process.env.VEGA_CHROME_PORT = "0";
  delete process.env.VEGA_CLOUD_ISOLATION;
  delete process.env.VEGA_PUBLIC_URL;

  const application = await initialize("", "");
  const h3App = createApp();
  h3App.use(authMiddleware);
  h3App.use("/api", apiHandler);
  const server = createServer(toNodeListener(h3App));
  await new Promise<void>((yes) => server.listen(0, "127.0.0.1", yes));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;

  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((yes) => server.close(() => yes()));
    application.eventsSocket.closeAll();
    application.clientSockets.closeAll();
    await application.browserLive.close();
    await application.headless.close();
    await application.engine.close();
    await application.store.close();
    await rm(dir, { recursive: true, force: true });
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  // 1. Health auth & baseline status.
  assert.equal((await fetch(`${base}/api/health`)).status, 401);
  const h1 = await fetch(`${base}/api/health`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(h1.status, 200);
  const h1Json = await h1.json() as any;
  assert.equal(h1Json.ready, true);
  assert.equal(h1Json.draining, false);
  assert.equal(h1Json.lockLost, false);

  const r1 = await fetch(`${base}/api/health?ready=1`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(r1.status, 200);

  // 2. Setup admin & operator users.
  const setupRes = await fetch(`${base}/api/auth/setup`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: base },
    body: JSON.stringify({ setupToken: token, username: "admin", password: "admin-test-password-123" }),
  });
  assert.equal(setupRes.status, 200);
  const adminCookie = setupRes.headers.get("set-cookie")!.split(";")[0];
  const adminCsrf = (await setupRes.json() as any).csrfToken;

  const createOp = await fetch(`${base}/api/users`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: adminCookie, "X-CSRF-Token": adminCsrf, Origin: base },
    body: JSON.stringify({ username: "operator1", password: "operator-test-password-123", role: "operator" }),
  });
  assert.equal(createOp.status, 200);
  const opLogin = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: base },
    body: JSON.stringify({ username: "operator1", password: "operator-test-password-123" }),
  });
  assert.equal(opLogin.status, 200);
  const opCookie = opLogin.headers.get("set-cookie")!.split(";")[0];
  const opCsrf = (await opLogin.json() as any).csrfToken;

  // 3. Enforce auth/CSRF/role/method on /api/admin/drain.
  assert.equal((await fetch(`${base}/api/admin/drain`, { method: "POST", headers: { Origin: base } })).status, 401);
  assert.equal(
    (await fetch(`${base}/api/admin/drain`, { method: "POST", headers: { Cookie: opCookie, "X-CSRF-Token": opCsrf, Origin: base } })).status,
    403,
  );
  assert.equal(
    (await fetch(`${base}/api/admin/drain`, { method: "POST", headers: { Cookie: adminCookie, Origin: base } })).status,
    403,
  );
  assert.equal(
    (await fetch(`${base}/api/admin/drain`, { method: "GET", headers: { Cookie: adminCookie, Origin: base } })).status,
    405,
  );

  // 4. Admin POST /api/admin/drain succeeds and transitions readiness probe to 503.
  const drainRes = await fetch(`${base}/api/admin/drain`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: adminCookie, "X-CSRF-Token": adminCsrf, Origin: base },
    body: JSON.stringify({ waitMs: 500 }),
  });
  assert.equal(drainRes.status, 200);
  assert.deepEqual(await drainRes.json(), {
    ok: true,
    draining: true,
    drained: true,
    activeTurns: 0,
    busyTasks: 0,
  });

  const liveWhileDraining = await fetch(`${base}/api/health`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(liveWhileDraining.status, 200);
  assert.equal((await liveWhileDraining.json() as any).draining, true);

  const readyWhileDraining = await fetch(`${base}/api/health?ready=1`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(readyWhileDraining.status, 503);
  const readyJson = await readyWhileDraining.json() as any;
  assert.equal(readyJson.draining, true);
  assert.equal(readyJson.ready, false);

  // 5. MySQL singleton lock loss marks /api/health 503 (both liveness and readiness).
  application.store.db.onLockLost?.("simulated MySQL singleton lock loss");
  const healthAfterLockLost = await fetch(`${base}/api/health`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(healthAfterLockLost.status, 503);
  const lockLostJson = await healthAfterLockLost.json() as any;
  assert.equal(lockLostJson.lockLost, true);
  assert.equal(lockLostJson.ready, false);
});
