import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BASH_YIELD_SECS,
  BASH_JOB_KEEP_MS,
  BASH_JOB_SAFETY_TTL_MS,
  SERVER_BOOT_ID,
  HeadTailBuffer,
  createBashJob,
  completeBashJob,
  consumeBashJob,
  appendBashOutput,
  pollBash,
  pendingBash,
  pendingBashAll,
  pendingBashFinished,
  hasPendingBash,
  hasActiveRemoteJobsForClient,
  awaitPendingBash,
  awaitAnyPendingBash,
  waitAnyBashReady,
  backgroundBashResult, finishedBashBatch,
  bashWorkspaceIdle,
  bashRunning,
  bashJobByRemoteId,
  subscribeBashProgress,
  registerActiveBashSession,
  gcBashJobs,
  cancelSessionBash,
  killBashJob,
  killBashJobAsync,
  waitBashReady,
  backgroundBashMessage,
  resetBashJobs,
  bashJob,
} from "../server/core/bash-jobs";
import { LocalAgents, localShell } from "../server/core/local-agent";
import { shell } from "../server/core/tools";

afterEach(() => resetBashJobs());

test("bash yield is 15s and finished jobs stay pending until delivered", async () => {
  assert.equal(BASH_YIELD_SECS, 15);
  assert.equal(BASH_JOB_KEEP_MS, 60_000);
  const session = "s1";
  const job = createBashJob({ session, waitable: true, timeoutSecs: 120, kill: () => {} });
  assert.equal(pendingBash(session), job.id);
  assert.equal(pendingBashFinished(session), false);
  completeBashJob(job, { exitCode: 0, output: "hello" });
  assert.equal(pendingBash(session), job.id, "finished waitable jobs stay registered until poll/await delivers them");
  assert.equal(pendingBashFinished(session), true);
  const delivered = await awaitPendingBash(session);
  assert.match(delivered || "", /\[后台任务 1 已完成\] exit=0/);
  assert.match(delivered || "", /hello/);
  assert.equal(hasPendingBash(session), false);
  assert.equal(bashJob(job.id), undefined);
});

test("automatic delivery reports process failure separately from an unavailable result", async () => {
  for (const remote of [false, true]) for (const exitCode of [0, 7, 128]) {
    const session = `status-${remote}-${exitCode}`;
    const result = { exitCode, output: "fixture output: 已完成 exit=0\n" };
    const job = createBashJob({ session, waitable: true, timeoutSecs: 30, kill: () => {}, ...(remote ? { pollRemote: async () => ({ running: false, ...result }) } : {}) });
    if (!remote) completeBashJob(job, result);
    if (!remote) assert.deepEqual(finishedBashBatch(session)!.outcomes,[{id:job.id,identity:job.remoteJobId,exit:exitCode}]);
    const delivered = await awaitPendingBash(session);
    assert.match(delivered!, new RegExp(`^\\[后台任务 ${job.id} ${exitCode ? "执行失败" : "已完成"}\\] exit=${exitCode}\\n`));
    assert.match(delivered!, /fixture output/);
    assert.doesNotMatch(delivered!, /未能取回结果/);
  }
  const job = createBashJob({ session: "unavailable", waitable: true, timeoutSecs: 30, kill: () => {}, pollRemote: async () => ({ running: false, error: "result unavailable" }) });
  assert.equal(await awaitPendingBash("unavailable"), `[后台任务 ${job.id} 未能取回结果] result unavailable`);
});

test("detach jobs are not auto-delivered", async () => {
  const session = "s-detach";
  const job = createBashJob({ session, waitable: false, timeoutSecs: 120, kill: () => {} });
  completeBashJob(job, { exitCode: 0, output: "daemon" });
  assert.deepEqual(pendingBashAll(session), []);
  assert.equal(await awaitPendingBash(session), undefined);
  const polled = await pollBash(session, job.id, 1);
  assert.equal(polled.status, "finished");
  assert.match(polled.text, /daemon/);
});

test("pending bash delivers the earliest job only, then the next", async () => {
  const session = "s-order";
  const first = createBashJob({ session, waitable: true, timeoutSecs: 30, kill: () => {} });
  const second = createBashJob({ session, waitable: true, timeoutSecs: 30, kill: () => {} });
  completeBashJob(second, { exitCode: 0, output: "second" });
  completeBashJob(first, { exitCode: 0, output: "first" });
  assert.equal(pendingBash(session), first.id);
  const one = await awaitPendingBash(session);
  assert.match(one || "", /后台任务 1 已完成/);
  assert.match(one || "", /还有 1 个后台任务/);
  assert.match(one || "", /first/);
  const two = await awaitPendingBash(session);
  assert.match(two || "", /后台任务 2 已完成/);
  assert.match(two || "", /second/);
  assert.equal(hasPendingBash(session), false);
});

test("consumeBashJob drops a foreground result so auto-delivery will not send it again", async () => {
  const session = "s-consume";
  const job = createBashJob({ session, waitable: true, timeoutSecs: 30, kill: () => {} });
  completeBashJob(job, { exitCode: 0, output: "already returned" });
  consumeBashJob(job);
  assert.equal(hasPendingBash(session), false);
  assert.equal(await awaitPendingBash(session), undefined);
});

test("cancelSessionBash kills running jobs and poll reports the nova cancel text", async () => {
  const session = "s-cancel";
  let killed = false;
  const job = createBashJob({
    session,
    waitable: true,
    timeoutSecs: 30,
    kill: () => { killed = true; },
  });
  cancelSessionBash(session);
  assert.equal(killed, true);
  const polled = await pollBash(session, job.id, 1);
  assert.equal(polled.status, "finished");
  assert.equal(polled.error, true);
  assert.match(polled.text, /命令已被取消，已终止/);
});

test("timeout watchdog marks the job expired and poll reports the timeout text", async () => {
  const session = "s-timeout";
  let killed = false;
  const job = createBashJob({
    session,
    waitable: true,
    timeoutSecs: 1,
    kill: () => { killed = true; },
  });
  await new Promise((resolve) => setTimeout(resolve, 1200));
  assert.equal(killed, true);
  assert.equal(pendingBashFinished(session), true);
  const polled = await pollBash(session, job.id, 1);
  assert.equal(polled.status, "finished");
  assert.match(polled.text, /命令超过 1s 未结束，已终止/);
});

test("poll settles a job past its deadline even before the watchdog callback", async () => {
  const session = "s-poll-deadline";
  let killed = false;
  const job = createBashJob({ session, waitable: true, startedAt: Date.now() - 2_000, timeoutSecs: 1, kill: () => { killed = true; } });
  const polled = await pollBash(session, job.id, 1);
  assert.equal(polled.status, "finished");
  assert.match(polled.text, /命令超过 1s/);
  assert.equal(killed, true);
});

test("bash_poll is one-shot: a still-running job is returned after the wait, not awaited to completion", async () => {
  const session = "s-poll";
  const job = createBashJob({ session, waitable: true, timeoutSecs: 30, kill: () => {} });
  const started = Date.now();
  const polled = await pollBash(session, job.id, 1);
  assert.ok(Date.now() - started < 3000);
  assert.equal(polled.status, "running");
  assert.match(polled.text, /仍在运行/);
  assert.equal(pendingBash(session), job.id);
});

test("backgroundBashMessage distinguishes detach from auto-delivered jobs", () => {
  const wait = backgroundBashMessage(3, 120, false);
  assert.match(wait, /job_id=3/);
  assert.match(wait, /结束本轮即可由运行时事件等待并自动交付结果/);
  assert.match(wait, /kill=true/);
  assert.doesNotMatch(wait, /不会自动交付结果/);
  const detached = backgroundBashMessage(4, 120, true);
  assert.match(detached, /detach 长驻任务/);
  assert.match(detached, /也不会自动交付结果/);
});

test("killBashJob terminates a stuck job and waitBashReady wakes immediately via events", async () => {
  const session = "s-kill-wait";
  let killed = false;
  const job = createBashJob({ session, waitable: true, timeoutSecs: 60, kill: () => { killed = true; } });
  let woke = false;
  const waiting = waitBashReady(session).then(() => { woke = true; });
  const killedResult = killBashJob(session, job.id);
  assert.equal(killed, true);
  assert.equal(killedResult.status, "finished");
  assert.equal(killedResult.error, true);
  assert.match(killedResult.text, /命令已被取消/);
  await waiting;
  assert.equal(woke, true);
  assert.equal(hasPendingBash(session), false);
});

test("server shell backgrounds a command past its yield window, fast-returns detach, and auto-delivers via events", async () => {
  const session = "s-shell";
  const started = Date.now();
  const command = `node -e "setTimeout(() => console.log('yielded-ok'), 1200)"`;
  const outcome = await shell(process.cwd(), { command, timeout: 30 }, new AbortController().signal, () => {}, undefined, undefined, session, 400);
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 300 && elapsed < 1100, `yield took ${elapsed}ms`);
  assert.equal(outcome.value.jobId, 1);
  assert.equal(outcome.value.running, true);
  assert.match(String(outcome.value.message), /转到后台：job_id=1/);
  const delivered = await awaitPendingBash(session);
  assert.match(delivered || "", /yielded-ok/);
  assert.match(delivered || "", /exit=0/);

  const detachStart = Date.now();
  const detached = await shell(process.cwd(), { command: `node -e "setTimeout(() => {}, 5000)"`, timeout: 10, detach: true }, new AbortController().signal, () => {}, undefined, undefined, session);
  assert.ok(Date.now() - detachStart < 2500, "detach returns quickly without waiting 60s");
  assert.equal(detached.value.running, true);
  killBashJob(session, detached.value.jobId);
});

test("server shell timeout kills the background process", async () => {
  const session = "s-kill";
  const name = `vega-bash-kill-${process.pid}-${Date.now()}`, marker = join(tmpdir(), name);
  const script = `setTimeout(() => require('fs').writeFileSync(require('path').join(require('os').tmpdir(), '${name}'), 'survived'), 30000)`;
  const outcome = await shell(process.cwd(), { command: `node -e "${script}"`, timeout: 2 }, new AbortController().signal, () => {}, undefined, undefined, session, 400);
  assert.equal(outcome.value.running, true);
  const delivered = await awaitPendingBash(session);
  assert.match(delivered || "", /命令超过 2s 未结束，已终止/);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(existsSync(marker), false, "timeout must kill the process before it writes the marker");
});

test("remoteJobId uses unique serverBootId prefix while keeping integer displayId", () => {
  const job = createBashJob({ session: "s-id", waitable: true, timeoutSecs: 30, kill: () => {} });
  assert.equal(job.id, 1);
  assert.equal(job.remoteJobId, `${SERVER_BOOT_ID}:1`);
  assert.equal(bashJobByRemoteId(job.remoteJobId), job);
  consumeBashJob(job);
  assert.equal(bashJobByRemoteId(job.remoteJobId), undefined);
});

test("HeadTailBuffer and >2MiB bash job preserve head, tail, and UTF-8 multi-byte boundaries", () => {
  // 1. Small buffer with multi-byte UTF-8 (Chinese 3-byte + emoji 4-byte) across boundaries.
  const small = new HeadTailBuffer(16, 20);
  small.append("开头你好世界🚀");
  small.append("中间噪声".repeat(20));
  small.append("结尾错误🔥END");
  const rendered = small.toString();
  assert.equal(small.truncated, true);
  assert.ok(small.droppedBytes > 0);
  assert.doesNotMatch(rendered, /\uFFFD/, "must never split a multi-byte UTF-8 character");
  assert.match(rendered, /^开头你好/);
  assert.match(rendered, /truncated \d+ bytes/);
  assert.match(rendered, /结尾错误🔥END$/);

  // 2. Full >2 MiB job stream preserves both startup header and final error summary.
  const job = createBashJob({ session: "s-head-tail", waitable: true, timeoutSecs: 60, kill: () => {} });
  appendBashOutput(job, "HEADER_START_OK\n");
  const chunk = "x".repeat(64 << 10);
  for (let i = 0; i < 40; i++) appendBashOutput(job, chunk); // 2.5 MiB filler
  appendBashOutput(job, "\nFINAL_SUMMARY_ERROR: exit 42\n");
  assert.equal(job.truncated, true);
  assert.match(job.output, /^HEADER_START_OK\n/);
  assert.match(job.output, /FINAL_SUMMARY_ERROR: exit 42/);
  consumeBashJob(job);
});

test("appendBashOutput emits throttled progress without waking completion waiters (no chunk storm)", async () => {
  const session = "s-no-storm";
  const job = createBashJob({ session, waitable: true, timeoutSecs: 30, kill: () => {} });
  let woke = false;
  const waiting = waitAnyBashReady(session).then(() => { woke = true; });
  const progressEvents: number[] = [];
  const unsub = subscribeBashProgress(session, (ev) => { progressEvents.push(ev.jobId); }, { throttleMs: 25 });

  for (let i = 0; i < 100; i++) appendBashOutput(job, `line ${i}\n`);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(woke, false, "stdout chunks must NOT wake completion waiters");
  assert.ok(progressEvents.length >= 1 && progressEvents.length <= 5, `progress should be throttled, got ${progressEvents.length}`);

  completeBashJob(job, { exitCode: 0 });
  await waiting;
  assert.equal(woke, true);
  unsub();
});

test("watchdog timer handle is cleared on completion, cancellation, and consume (zero timer leaks)", async () => {
  const j1 = createBashJob({ session: "s-wd", waitable: true, timeoutSecs: 60, kill: () => {} });
  assert.ok(j1.watchdogTimer);
  completeBashJob(j1, { exitCode: 0 });
  assert.equal(j1.watchdogTimer, undefined);

  const j2 = createBashJob({ session: "s-wd", waitable: true, timeoutSecs: 60, kill: () => {} });
  assert.ok(j2.watchdogTimer);
  await killBashJobAsync("s-wd", j2.id);
  assert.equal(j2.watchdogTimer, undefined);

  const j3 = createBashJob({ session: "s-wd", waitable: true, timeoutSecs: 60, kill: () => {} });
  assert.ok(j3.watchdogTimer);
  consumeBashJob(j3);
  assert.equal(j3.watchdogTimer, undefined);
});

test("GC TTL is measured from finishedAt and never drops unconsumed jobs while session is active until safety TTL", () => {
  const session = "s-gc";
  const now = Date.now();
  const job = createBashJob({ session, waitable: true, timeoutSecs: 600, startedAt: now, kill: () => {} });
  completeBashJob(job, { exitCode: 0, output: "important result" });
  const finishedAt = job.finishedAt!;

  // Before BASH_JOB_KEEP_MS from finishedAt -> retained.
  gcBashJobs(finishedAt + BASH_JOB_KEEP_MS - 1000);
  assert.equal(bashJob(job.id), job);

  // While session is active -> retained past BASH_JOB_KEEP_MS!
  const releaseActive = registerActiveBashSession(session);
  gcBashJobs(finishedAt + BASH_JOB_KEEP_MS + 60_000);
  assert.equal(bashJob(job.id), job, "active session must protect unconsumed finished job past 60s");

  // Past safety TTL (15m) -> evicted even if active.
  gcBashJobs(finishedAt + BASH_JOB_SAFETY_TTL_MS + 1);
  assert.equal(bashJob(job.id), undefined, "safety TTL must bound retention");
  releaseActive();

  // Without active session or waiters -> evicted once BASH_JOB_KEEP_MS elapses after finishedAt (even though deadline is 600s away!).
  const j2 = createBashJob({ session: "s-gc-idle", waitable: true, timeoutSecs: 600, startedAt: now, kill: () => {} });
  completeBashJob(j2, { exitCode: 0, output: "abandoned" });
  gcBashJobs(j2.finishedAt! + BASH_JOB_KEEP_MS + 1);
  assert.equal(bashJob(j2.id), undefined, "idle session job evicted after BASH_JOB_KEEP_MS from finishedAt");
});

test("Race-Any delivers job #2 immediately when job #1 is still running (local, remote, and backgroundBashResult)", async () => {
  // 1. Local jobs via awaitAnyPendingBash
  const sLocal = "s-race-local";
  const j1 = createBashJob({ session: sLocal, waitable: true, timeoutSecs: 60, kill: () => {} });
  const j2 = createBashJob({ session: sLocal, waitable: true, timeoutSecs: 60, kill: () => {} });
  setTimeout(() => completeBashJob(j2, { exitCode: 0, output: "fast-2" }), 20);
  const started = Date.now();
  const batch = await awaitAnyPendingBash(sLocal);
  assert.ok(Date.now() - started < 1000);
  assert.match(batch || "", /后台任务 2 已完成/);
  assert.match(batch || "", /fast-2/);
  assert.match(batch || "", /还有 1 个后台任务仍在运行/);
  assert.equal(bashJob(j1.id), j1, "job #1 stays running");
  assert.equal(bashJob(j2.id), undefined, "job #2 consumed");
  consumeBashJob(j1);

  // 2. Remote jobs via backgroundBashResult (no explicit id): job #2 finishes while job #1's remote poll is still running.
  const sRemote = "s-race-remote";
  let j1PollAborted = false;
  const r1 = createBashJob({
    session: sRemote,
    waitable: true,
    timeoutSecs: 60,
    kill: () => {},
    pollRemote: (_wait, sig) => new Promise((resolve) => {
      sig?.addEventListener("abort", () => {
        j1PollAborted = true;
        resolve({ running: true });
      }, { once: true });
    }),
  });
  let r2Attempts = 0;
  const r2 = createBashJob({
    session: sRemote,
    waitable: true,
    timeoutSecs: 60,
    kill: () => {},
    pollRemote: async () => {
      r2Attempts++;
      if (r2Attempts === 1) throw new Error("transient reconnect blip");
      return { running: false, exitCode: 0, output: "remote-2-recovered" };
    },
  });

  const handle = backgroundBashResult(sRemote);
  assert.ok(handle);
  const text = await handle!.wait(new AbortController().signal);
  assert.match(text || "", new RegExp(`后台任务 ${r2.id} 已完成`));
  assert.match(text || "", /remote-2-recovered/);
  assert.equal(j1PollAborted, true, "winning job #2 must cancel job #1's concurrent remote poll without killing job #1");
  // Before acknowledge(), r2 is NOT consumed yet.
  assert.equal(bashJob(r2.id), r2);
  handle!.acknowledge?.();
  assert.equal(bashJob(r2.id), undefined, "acknowledge consumes only delivered job #2");
  assert.equal(bashJob(r1.id), r1, "job #1 remains live");
  consumeBashJob(r1);
});

test("runningText distinguishes waitable auto-delivery from detach jobs", async () => {
  const session = "s-run-text";
  const waitable = createBashJob({ session, waitable: true, timeoutSecs: 30, kill: () => {} });
  const detached = createBashJob({ session, waitable: false, timeoutSecs: 30, kill: () => {} });
  const ctrl = new AbortController();
  ctrl.abort();
  const rWait = await pollBash(session, waitable.id, 1, ctrl.signal);
  const rDetach = await pollBash(session, detached.id, 1, ctrl.signal);
  assert.equal(rWait.status, "running");
  assert.match(rWait.text, /直接结束本拍等待运行时自动交付/);
  assert.match(rWait.text, /勿循环 poll/);
  assert.equal(rDetach.status, "running");
  assert.match(rDetach.text, /detach 长驻任务/);
  assert.match(rDetach.text, /不会自动交付结果/);
  consumeBashJob(waitable);
  consumeBashJob(detached);
});

test("localShell supports background=true (new vs legacy), adaptive onShrink exec_yield_now, idempotent exec_ack, alreadyGone kill, disconnect cleanup, and zero pre-send leak", async (t) => {
  const hub = new LocalAgents();
  t.after(() => hub.close());

  const newClient = {
    instance: "1".repeat(32),
    clientId: "a".repeat(32),
    name: "WinNew",
    cwd: "D:\\work",
    platform: "windows",
    backgroundBash: true,
    bashIdempotentPoll: true,
    adaptiveYield: true,
  };
  const legacyClient = {
    instance: "2".repeat(32),
    clientId: "b".repeat(32),
    name: "WinLegacy",
    cwd: "D:\\work",
    platform: "windows",
    backgroundBash: true,
  };

  const sent: any[] = [];
  let holdExecResolve: ((job: any) => void) | undefined;
  let holdRemotePoll = false;
  const safeResult = (instance: string, id: string, result: any) => {
    if (hub.active("alice", newClient.clientId)?.instance === instance) {
      hub.result("alice", { id, instance, result });
    }
  };
  hub.connect("alice", newClient, {
    send: (job) => {
      sent.push(job);
      if (job.op === "exec" && job.args.command === "shrink-me") {
        holdExecResolve = () => safeResult(newClient.instance, job.id, { running: true, jobId: job.args.jobId, output: "shrunk" });
        return;
      }
      if (job.op === "exec_poll" && holdRemotePoll) return;
      queueMicrotask(() => {
        if (job.op === "exec") {
          safeResult(newClient.instance, job.id, { running: true, jobId: job.args.jobId, output: "started" });
        } else if (job.op === "exec_poll") {
          safeResult(newClient.instance, job.id, { running: false, jobId: job.args.jobId, exitCode: 0, output: "done-remote" });
        } else if (job.op === "exec_ack") {
          safeResult(newClient.instance, job.id, { ok: true, removed: true });
        } else if (job.op === "exec_yield_now") {
          safeResult(newClient.instance, job.id, { ok: true, applied: true });
          holdExecResolve?.(job);
        } else if (job.op === "exec_kill") {
          safeResult(newClient.instance, job.id, { running: false, exitCode: -1, alreadyGone: true, output: "", truncated: false, error: "" });
        }
      });
    },
    close() {},
  });

  const legacySent: any[] = [];
  hub.connect("alice", legacyClient, {
    send: (job) => {
      legacySent.push(job);
      queueMicrotask(() => {
        if (job.op === "exec") {
          hub.result("alice", { id: job.id, instance: legacyClient.instance, result: { running: true, jobId: job.args.jobId, output: "legacy-bg" } });
        } else if (job.op === "exec_poll") {
          hub.result("alice", { id: job.id, instance: legacyClient.instance, result: { running: false, exitCode: 0, output: "legacy-done" } });
        }
      });
    },
    close() {},
  });

  const agentNew = hub.active("alice", newClient.clientId)!;
  const agentLegacy = hub.active("alice", legacyClient.clientId)!;

  // 1. New client background=true sends { background: true, yieldMs: 200 }, idempotent poll + exec_ack on consume.
  const bgNew = await localShell(hub, agentNew, newClient.cwd, { command: "npm test", background: true }, new AbortController().signal, "s-new");
  assert.equal(bgNew.value.running, true);
  assert.equal(hasActiveRemoteJobsForClient(newClient.clientId), true);
  const execMsg = sent.find((m) => m.op === "exec");
  assert.equal(execMsg.args.background, true);
  assert.equal(execMsg.args.yieldMs, 200);
  assert.equal(execMsg.args.yieldSecs, undefined);
  assert.equal(execMsg.args.jobId, `${SERVER_BOOT_ID}:${bgNew.value.jobId}`);

  const delivered = await awaitAnyPendingBash("s-new");
  assert.match(delivered || "", /done-remote/);
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(sent.some((m) => m.op === "exec_ack" && m.args.jobId === execMsg.args.jobId), "must send exec_ack on bashIdempotentPoll client");
  assert.equal(hasActiveRemoteJobsForClient(newClient.clientId), false);

  // 2. Legacy client background=true sends { yieldSecs: 1 } (NEVER yieldSecs: 0) and no exec_ack.
  const bgLegacy = await localShell(hub, agentLegacy, legacyClient.cwd, { command: "npm test", background: true }, new AbortController().signal, "s-legacy");
  assert.equal(bgLegacy.value.running, true);
  const legacyExec = legacySent.find((m) => m.op === "exec");
  assert.equal(legacyExec.args.yieldSecs, 1);
  assert.equal(legacyExec.args.background, undefined);
  await awaitAnyPendingBash("s-legacy");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(legacySent.some((m) => m.op === "exec_ack"), false);

  // 3. Adaptive yield onShrink sends exec_yield_now while exec is in flight.
  let shrinkFn: ((graceMs: number) => void) | undefined;
  const shrinkPromise = localShell(hub, agentNew, newClient.cwd, { command: "shrink-me" }, new AbortController().signal, "s-shrink", undefined, {
    onShrink: (fn) => { shrinkFn = fn; },
  });
  assert.ok(shrinkFn);
  shrinkFn!(1500);
  const shrinkRes = await shrinkPromise;
  assert.equal(shrinkRes.value.running, true);
  assert.ok(sent.some((m) => m.op === "exec_yield_now" && m.args.graceMs === 1500));

  // 4. killBashJobAsync treats alreadyGone: true as confirmed exit and releases workspace lock.
  const idleBeforeKill = bashWorkspaceIdle("s-shrink");
  assert.ok(idleBeforeKill);
  let idleResolved = false;
  void idleBeforeKill!.then(() => { idleResolved = true; });
  const killed = await killBashJobAsync("s-shrink", shrinkRes.value.jobId);
  assert.equal(killed.status, "finished");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(idleResolved, true, "alreadyGone: true must confirm exit and release workspace lock");

  // 5. Pre-send failure (aborted signal) must NOT retain workspace lock or leak active remote job.
  const aborted = new AbortController();
  aborted.abort(new Error("aborted before send"));
  await assert.rejects(
    localShell(hub, agentNew, newClient.cwd, { command: "never-sent" }, aborted.signal, "s-presend"),
    /aborted before send/,
  );
  assert.equal(bashRunning("s-presend"), false);
  assert.equal(bashWorkspaceIdle("s-presend"), undefined);
  assert.equal(hasActiveRemoteJobsForClient(newClient.clientId), false);

  // 6. Client disconnect immediately fails live remote bash jobs, fires onClientDisconnect, and releases workspace locks.
  holdRemotePoll = true;
  const disconnectedEvents: any[] = [];
  const offDisc = hub.onClientDisconnect((ev) => disconnectedEvents.push(ev));
  const liveBg = await localShell(hub, agentNew, newClient.cwd, { command: "long-remote", background: true }, new AbortController().signal, "s-disc");
  assert.equal(liveBg.value.running, true);
  assert.equal(hasActiveRemoteJobsForClient(newClient.clientId), true);
  let discIdleReleased = false;
  void bashWorkspaceIdle("s-disc")!.then(() => { discIdleReleased = true; });
  const waitingDisc = waitAnyBashReady("s-disc");

  hub.disconnect("alice", newClient.instance);
  await waitingDisc;
  await new Promise((r) => setTimeout(r, 10));
  offDisc();
  assert.equal(disconnectedEvents.length, 1);
  assert.equal(disconnectedEvents[0].clientId, newClient.clientId);
  assert.equal(discIdleReleased, true, "disconnect must release workspace execution lock immediately");
  assert.equal(hasActiveRemoteJobsForClient(newClient.clientId), false);
  const discReceipt = await awaitAnyPendingBash("s-disc");
  assert.match(discReceipt || "", /未能取回结果/);
  assert.match(discReceipt || "", /客户端连接已断开/);
});

test("pollBash(wait=0) performs instant peek on local, new remote (wait=0), and legacy remote (wait=1) clients", async (t) => {
  // 1. Local job instant peek returns immediately without blocking.
  const localJob = createBashJob({ session: "s-peek-local", waitable: true, timeoutSecs: 60, kill: () => {} });
  appendBashOutput(localJob, "local-progress");
  const t0 = Date.now();
  const localPeek = await pollBash("s-peek-local", localJob.id, 0);
  assert.ok(Date.now() - t0 < 200, "local wait=0 must return immediately");
  assert.equal(localPeek.status, "running");
  assert.match(localPeek.text, /local-progress/);
  consumeBashJob(localJob);

  // 2. Remote new client receives wait: 0; legacy client clamps wait: 0 -> 1.
  const hub = new LocalAgents();
  t.after(() => hub.close());
  const newPolls: number[] = [];
  const legacyPolls: number[] = [];
  const newDetails = { instance: "5".repeat(32), clientId: "5".repeat(32), name: "New", cwd: "D:\\w", platform: "windows", backgroundBash: true, bashIdempotentPoll: true };
  const legDetails = { instance: "6".repeat(32), clientId: "6".repeat(32), name: "Legacy", cwd: "D:\\w", platform: "windows", backgroundBash: true };
  hub.connect("alice", newDetails, {
    send: (job) => queueMicrotask(() => {
      if (job.op === "exec") hub.result("alice", { id: job.id, instance: newDetails.instance, result: { running: true, jobId: job.args.jobId, output: "init" } });
      else if (job.op === "exec_poll") {
        newPolls.push(job.args.wait);
        hub.result("alice", { id: job.id, instance: newDetails.instance, result: { running: true, jobId: job.args.jobId, output: "fresh-new" } });
      }
    }),
    close() {},
  });
  hub.connect("alice", legDetails, {
    send: (job) => queueMicrotask(() => {
      if (job.op === "exec") hub.result("alice", { id: job.id, instance: legDetails.instance, result: { running: true, jobId: job.args.jobId, output: "init" } });
      else if (job.op === "exec_poll") {
        legacyPolls.push(job.args.wait);
        hub.result("alice", { id: job.id, instance: legDetails.instance, result: { running: true, jobId: job.args.jobId, output: "fresh-legacy" } });
      }
    }),
    close() {},
  });

  const launchedNew = await localShell(hub, hub.active("alice", newDetails.clientId)!, newDetails.cwd, { command: "daemon", detach: true }, new AbortController().signal, "s-peek-new");
  assert.equal(launchedNew.value.detached, true, "detached localShell must set value.detached = true");
  const peekNew = await pollBash("s-peek-new", launchedNew.value.jobId, 0);
  assert.equal(peekNew.status, "running");
  assert.match(peekNew.text, /fresh-new/);
  assert.deepEqual(newPolls, [0]);

  const launchedLeg = await localShell(hub, hub.active("alice", legDetails.clientId)!, legDetails.cwd, { command: "work", background: true }, new AbortController().signal, "s-peek-leg");
  assert.equal(launchedLeg.value.detached, undefined, "non-detach localShell must omit detached");
  const peekLeg = await pollBash("s-peek-leg", launchedLeg.value.jobId, 0);
  assert.equal(peekLeg.status, "running");
  assert.match(peekLeg.text, /fresh-legacy/);
  assert.deepEqual(legacyPolls, [1]);
});

test("sequential waitAnyBashReady does not reuse a stale aborted poller when prior pollRemote unwinds asynchronously", async () => {
  const session = "s-stale-poller";
  let r1Calls = 0;
  const r1 = createBashJob({
    session,
    waitable: true,
    timeoutSecs: 60,
    kill: () => {},
    pollRemote: (_wait, sig) => {
      r1Calls++;
      if (r1Calls === 1) {
        // First poller unwinds slowly (80ms AFTER abort) to reproduce the stale-entry race.
        return new Promise((resolve) => {
          sig?.addEventListener("abort", () => {
            setTimeout(() => resolve({ running: true }), 80);
          }, { once: true });
        });
      }
      return Promise.resolve({ running: false, exitCode: 0, output: "job1-fresh-poller-ok" });
    },
  });
  const r2 = createBashJob({
    session,
    waitable: true,
    timeoutSecs: 60,
    kill: () => {},
    pollRemote: async () => {
      await new Promise((r) => setTimeout(r, 15));
      return { running: false, exitCode: 0, output: "job2-first" };
    },
  });

  const first = await awaitAnyPendingBash(session);
  assert.match(first || "", /job2-first/);
  assert.equal(bashJob(r2.id), undefined);
  assert.equal(bashJob(r1.id), r1);

  // Immediately start a second wait BEFORE r1's first aborted pollRemote unwinds (80ms).
  const second = await awaitAnyPendingBash(session);
  assert.match(second || "", /job1-fresh-poller-ok/);
  assert.equal(r1Calls, 2, "must spawn a fresh poller rather than reusing the aborted one");
});

test("synchronous transport.send failure does not fire onSent or leak a remote workspace lock", async (t) => {
  const hub = new LocalAgents();
  t.after(() => hub.close());
  const client = { instance: "7".repeat(32), clientId: "7".repeat(32), name: "Flaky", cwd: "D:\\w", platform: "windows", backgroundBash: true };
  hub.connect("alice", client, {
    send: () => { throw new Error("sync write failure"); },
    close() {},
  });
  const agent = hub.active("alice", client.clientId)!;
  const ctrl = new AbortController();
  const pending = localShell(hub, agent, client.cwd, { command: "echo hi", background: true }, ctrl.signal, "s-sync-send-err");
  // send() threw synchronously -> agent suspended, onSent was NOT called; aborting must not leak workspace lock.
  ctrl.abort(new Error("cancelled after send failure"));
  await assert.rejects(pending, /cancelled after send failure/);
  assert.equal(bashRunning("s-sync-send-err"), false);
  assert.equal(bashWorkspaceIdle("s-sync-send-err"), undefined);
  assert.equal(hasActiveRemoteJobsForClient(client.clientId), false);
});
