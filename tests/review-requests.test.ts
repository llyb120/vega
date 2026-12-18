import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { ReviewRequests, type ReviewAttempt, type ReviewRequest } from "../server/core/review-requests";

function fixture(t: TestContext, ask: ReviewRequest) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const parent = new AbortController();
  const attempts: ReviewAttempt[] = [];
  const requests = new ReviewRequests(parent.signal, ask, attempts);
  t.after(() => requests.close());
  const tick = async (ms: number) => {
    t.mock.timers.tick(ms);
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  return { attempts, requests, tick, parent };
}

test("reasoning and text keep a slow review alive, timing contains no generated content", async t => {
  const { attempts, requests, tick } = fixture(t, async (_input, _signal, _retry, progress) => {
    progress.select("p/judge");
    setTimeout(() => progress.emit("thinking_delta", "private"), 24_000);
    setTimeout(() => progress.emit("text_delta", "partial"), 47_000);
    return new Promise(resolve => setTimeout(() => resolve("done"), 68_000));
  });
  const result = requests.request("test", 1);
  for (const delta of [24_000, 6_000, 17_000, 7_000, 14_000]) await tick(delta);
  assert.equal(await result, "done");
  assert.deepEqual(attempts, [{ model: "p/judge", inputChars: 4, retry: false, section: 1,
    firstOutputMs: 24_000, firstTextMs: 47_000, thinkingMs: 23_000, elapsedMs: 68_000, outcome: "received" }]);
});

test("heartbeats do not count as output, one timeout retry shared across sections, stalled providers aborted", async t => {
  const signals: AbortSignal[] = [];
  const { attempts, requests, tick } = fixture(t, async (_, signal, retry, progress) => {
    signals.push(signal);
    if (retry) return "ok";
    setTimeout(() => progress.emit("activity", "ping"), 25_000);
    setTimeout(() => progress.emit("text_delta", ""), 26_000);
    return new Promise<string>(() => {});
  });
  const first = requests.request("test", 1);
  await tick(29_999);
  assert.equal(signals.length, 1);
  await tick(1);
  assert.equal(await first, "ok");
  assert(signals[0].aborted);
  const second = assert.rejects(requests.request("next", 2), { name: "TimeoutError" });
  await tick(30_000);
  await second;
  assert.deepEqual(attempts.map(a => a.outcome), ["first_output", "received", "first_output"]);
});

test("only a single-endpoint silent review may recover once, within the original deadline", async t => {
  const { requests, attempts, parent, tick } = fixture(t, async (input, _, retry, progress) => {
    progress.select("primary", input === "backup");
    if (input === "backup") progress.select("fallback");
    if (input === "started") progress.emit("text_delta", "partial");
    if (input === "slow" && retry) {
      for (let i = 1; i <= 30; i++) setTimeout(() => progress.emit("thinking_delta", "thinking"), i * 20_000);
      return new Promise<string>(() => {});
    }
    throw Object.assign(Error("empty"), { kind: "empty", emptyKind: "silent_thinking" });
  });
  for (const [i, value] of ["silent", "backup", "started"].entries())
    await assert.rejects(requests.request(value, i + 1), /empty/);
  assert.deepEqual(attempts.map(a => [a.section, !!a.reducedThinking]),
    [[1, false], [1, true], [2, false], [2, false], [3, false]]);
  const pre = new ReviewRequests(parent.signal, async () => {
    throw Object.assign(Error("empty"), { kind: "empty", emptyKind: "silent_thinking" });
  }, attempts, true);
  t.after(() => pre.close());
  await assert.rejects(pre.request("precheck", 1));
  assert.equal(attempts.filter(a => a.precheck).length, 1);
  await tick(50_000);
  const result = assert.rejects(requests.request("slow", 4), /600 秒/);
  await tick(0);
  for (let i = 0; i < 27; i++) await tick(20_000);
  await tick(10_000);
  await result;
  assert.equal(attempts.at(-1)?.elapsedMs, 550_000);
  assert.equal(attempts.at(-1)?.outcome, "total");
});

test("idle timeout is measured from the last real delta", async t => {
  const { attempts, requests, tick } = fixture(t, async (_, _signal, retry, progress) => {
    if (retry) return "ok";
    setTimeout(() => progress.emit("thinking_delta", "reasoning"), 13_000);
    return new Promise<string>(() => {});
  });
  const first = requests.request("test", 1);
  await tick(13_000);
  await tick(17_000);
  await tick(12_999);
  assert.equal(attempts.length, 1);
  await tick(1);
  assert.equal(await first, "ok");
  assert.equal(attempts[0].elapsedMs, 43_000);
  assert.equal(attempts[0].outcome, "idle");
});

test("two active sections and their retry share one hard deadline even when reasoning continues", async t => {
  const { attempts, requests, tick } = fixture(t, async (input, _signal, retry, progress) => {
    if (input === "a" && !retry) throw new DOMException("timeout", "TimeoutError");
    for (let i = 1; i <= 30; i++) setTimeout(() => progress.emit("thinking_delta", "chunk"), i * 20_000);
    return new Promise<string>(() => {});
  });
  const a = assert.rejects(requests.request("a", 1), { name: "TimeoutError" });
  await tick(0);
  await tick(20_000);
  const b = assert.rejects(requests.request("b", 2), { name: "TimeoutError" });
  for (let i = 0; i < 29; i++) await tick(20_000);
  await Promise.all([a, b]);
  assert.deepEqual(attempts.map(a => [a.outcome, a.elapsedMs]), [
    ["upstream_timeout", 0], ["total", 600_000], ["total", 580_000],
  ]);
});

test("continuous reasoning can reach its first verdict after two minutes, but speculation stays bounded", async t => {
  const ask: ReviewRequest = async (_, _signal, _retry, progress) => {
    progress.select("judge");
    for (let n = 1; n <= 7; n++) setTimeout(() => progress.emit("thinking_delta", "chunk"), n * 20_000);
    return new Promise(resolve => setTimeout(() => resolve("done"), 145_000));
  };
  const { attempts, requests, tick, parent } = fixture(t, ask);
  const speculative = new ReviewRequests(parent.signal, ask, [], true);
  t.after(() => speculative.close());
  const timeout = assert.rejects(speculative.request("test", 1), /120 秒/);
  const result = requests.request("test", 1);
  for (let n = 0; n < 7; n++) await tick(20_000);
  await timeout;
  await tick(5000);
  assert.equal(await result, "done");
  assert.equal(attempts[0].firstTextMs, 145_000);
  assert.equal(attempts.length, 1);
});

test("parallel active primaries leave three minutes for backups without restarting the global clock", async t => {
  const { attempts, requests, tick } = fixture(t, async (input, _, retry, progress) => {
    progress.select(retry ? "backup" : "primary", !retry);
    for (let i = 1; i <= (retry ? 9 : 21); i++) setTimeout(() => progress.emit("thinking_delta", "chunk"), i * 20_000);
    if (retry && input === "a") return new Promise(resolve => setTimeout(() => resolve("pass"), 170_000));
    return new Promise<string>(() => {});
  });
  const a = requests.request("a", 1);
  const b = assert.rejects(requests.request("b", 2), /600 秒/);
  for (let n = 0; n < 29; n++) await tick(20_000);
  await tick(10000);
  await tick(10000);
  assert.equal(await a, "pass");
  await b;
  assert.deepEqual(attempts.map(a => [a.model, a.outcome, a.elapsedMs]), [
    ["primary", "handoff", 420000], ["primary", "handoff", 420000],
    ["backup", "received", 170000], ["backup", "total", 180000],
  ]);
});

test("parent cancellation aborts immediately without rotating reviewers", async t => {
  const { requests, attempts, parent } = fixture(t, async () => new Promise<string>(() => {}));
  const result = requests.request("test", 1);
  parent.abort();
  await assert.rejects(result, { name: "AbortError" });
  assert.deepEqual(attempts.map(a => a.outcome), ["cancelled"]);
});

test("simultaneous stalls switch both sections and the remaining queue to a configured backup", async t => {
  const { attempts, requests, tick } = fixture(t, async (_, _signal, retry, progress) => {
    progress.select(retry ? "backup" : "primary", !retry);
    if (retry) return "ok";
    return new Promise<string>(() => {});
  });
  const sections = Promise.all([requests.request("a", 1), requests.request("b", 2)]);
  await tick(30000);
  assert.deepEqual(await sections, ["ok", "ok"]);
  assert.equal(await requests.request("c", 3), "ok");
  assert.deepEqual(attempts.map(a => a.model), ["primary", "primary", "backup", "backup", "backup"]);
});

test("fast provider fallback has separate timings, no reasoning is attributed to the backup", async t => {
  const { attempts, requests, tick } = fixture(t, async (_, _signal, _retry, progress) => {
    progress.select("slow");
    progress.emit("thinking_delta", "first provider");
    await new Promise(resolve => setTimeout(resolve, 200));
    progress.select("backup");
    return "ok";
  });
  const result = requests.request("test", 1);
  await tick(200);
  assert.equal(await result, "ok");
  assert.deepEqual(attempts.map(a => [a.model, a.outcome, a.elapsedMs, a.thinkingMs]), [
    ["slow", "failed", 200, 0], ["backup", "received", 0, undefined],
  ]);
});

test("budget and usage are numeric metadata, failures are classified without storing provider messages", async t => {
  const { requests, attempts } = fixture(t, async (kind, _, _retry, progress) => {
    progress.select("p/model");
    progress.emit("review_budget", 32000);
    progress.emit("review_usage", 30000);
    if (kind === "bad JSON") return "secret";
    if (kind === "empty") progress.emit("thinking_delta", "secret");
    if (kind === "stream") throw Error("Truncated provider stream; no tool was dispatched");
    throw Object.assign(Error("secret"), { kind, ...(kind === "proxy" && { status: 503 }) });
  });
  for (const [i, kind] of ["length", "empty", "stream", "proxy", "bad JSON"].entries())
    await assert.rejects(requests.decide(kind, i + 1, JSON.parse));
  assert.deepEqual(attempts.map(x => x.failure), ["length", "silent_thinking", "truncated", "http", "invalid"]);
  assert.equal(attempts[3].httpStatus, 503);
  assert.equal(attempts[0].firstOutputMs, undefined);
  assert(attempts.every(x => x.outputBudget === 32000 && x.outputTokens === 30000 && x.outcome === "failed"));
  assert(!JSON.stringify(attempts).includes("secret"));
});
