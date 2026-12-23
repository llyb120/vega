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

test("a reasoning-only reply may recover once with the same model", async t => {
  const { requests, attempts, parent } = fixture(t, async (input, _, retry, progress) => {
    progress.select("primary");
    if (input === "started") progress.emit("text_delta", "partial");
    throw Object.assign(Error("empty"), { kind: "empty", emptyKind: "silent_thinking" });
  });
  for (const [i, value] of ["silent", "started"].entries())
    await assert.rejects(requests.request(value, i + 1), /empty/);
  assert.deepEqual(attempts.map(a => [a.section, !!a.emptyRecovery]),
    [[1, false], [1, true], [2, false]]);
  const pre = new ReviewRequests(parent.signal, async () => {
    throw Object.assign(Error("empty"), { kind: "empty", emptyKind: "silent_thinking" });
  }, attempts, true);
  t.after(() => pre.close());
  await assert.rejects(pre.request("precheck", 1));
  assert.equal(attempts.filter(a => a.precheck).length, 1);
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

test("active audit, retry, preview and reference repair can stream past ten minutes independently", async t => {
  const ask: ReviewRequest = async (input, _signal, retry, progress) => {
    progress.select("judge");
    if (input === "again" && !retry) throw new DOMException("timeout", "TimeoutError");
    for (let n = 1; n <= 33; n++) setTimeout(() => progress.emit(
      input === "text" ? "text_delta" : "thinking_delta", "chunk"), n * 20_000);
    return new Promise(resolve => setTimeout(() => resolve("done"), 675_000));
  };
  const { requests, attempts, tick, parent } = fixture(t, ask);
  const pre = new ReviewRequests(parent.signal, ask, attempts, true);
  t.after(() => pre.close());
  const all = Promise.all([requests.request("again", 1), requests.request("text", 2),
    pre.request("pre", 3), requests.repairReferences("repair", 4)]);
  await tick(0);
  for (let n = 0; n < 33; n++) await tick(20_000);
  await tick(15_000);
  assert.deepEqual(await all, Array(4).fill("done"));
  assert.equal(attempts.filter(a => a.outcome === "received" && a.elapsedMs === 675_000).length, 4);
});

test("one stream cannot renew another stream's idle timer", async t => {
  const { requests, attempts, tick } = fixture(t, async (input, _signal, retry, progress) => {
    if (retry) return "recovered";
    if (input === "active") {
      setTimeout(() => progress.emit("text_delta", "a"), 20_000);
      return new Promise(resolve => setTimeout(() => resolve("done"), 40_000));
    }
    progress.emit("thinking_delta", "x");
    return new Promise(() => {});
  });
  const slow = requests.request("active", 1);
  const stalled = requests.request("stalled", 2);
  await tick(20_000);
  await tick(10_000);
  assert.equal(await stalled, "recovered");
  assert.equal(attempts[1].outcome, "idle");
  await tick(10_000);
  assert.equal(await slow, "done");
});

test("parent cancellation aborts immediately without rotating reviewers", async t => {
  const { requests, attempts, parent } = fixture(t, async () => new Promise<string>(() => {}));
  const result = requests.request("test", 1);
  parent.abort();
  await assert.rejects(result, { name: "AbortError" });
  assert.deepEqual(attempts.map(a => a.outcome), ["cancelled"]);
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
