import { test } from "node:test";
import assert from "node:assert/strict";
import { liveRead } from "../web/src/live-read.js";
import { createChatHistory } from "../web/src/chat-history.js";

const flush = () => new Promise<void>(resolve => setImmediate(resolve));
function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

test("event bursts keep useful responses, run a single trailing read and release superseded scopes", async () => {
  const first = gate(), next = gate();
  const started: string[] = [], shown: string[] = [];
  let signal: AbortSignal | undefined;
  const read = liveRead(async (s: AbortSignal, name: string) => {
    signal = s;
    started.push(name);
    if (name === "first") await first.wait;
    if (name === "last") await next.wait;
    if (!s.aborted) shown.push(name);
  });
  const done = read("a", "first");
  await flush();
  for (let i = 0; i < 50; i++) void read("a", String(i));
  void read("a", "last");
  first.release();
  await flush();
  assert.deepEqual(started, ["first", "last"]);
  assert.deepEqual(shown, ["first"]);
  const previous = signal!;
  await read("b", "other");
  assert(previous.aborted);
  next.release();
  await done;
  assert.deepEqual(shown, ["first", "other"]);
});

test("scrollback cannot block live chat, and old HTTP snapshots cannot roll back a pushed tail", async () => {
  const older = gate(), newer = gate(), calls: string[] = [];
  const messages = { value: [] as any[] };
  const history = createChatHistory({ path: () => "/chat", messages, hasMore: { value: false }, running: { value: false },
    api: async (path: string) => {
      calls.push(path);
      if (path.includes("before")) await older.wait;
      if (path.includes("after")) await newer.wait;
      const seq = path.includes("before") ? 1 : path.includes("after") ? 3 : 2;
      return { session: { id: "chat" }, messages: [{ seq }], lastSeq: Math.max(2, seq), hasMore: true };
    } });
  await history.load();
  const prev = history.older();
  const pending = history.newer();
  await flush();
  assert.equal(calls.length, 3);
  assert(!history.append("different", { seq: 3 }));
  assert(!history.append("chat", { seq: 4 }), "a gap must fall back to HTTP");
  assert(history.append("chat", { seq: 3 }));
  assert(history.append("chat", { seq: 3 }));
  assert(history.append("chat", { seq: 4 }));
  newer.release();
  await pending;
  older.release();
  await prev;
  assert.deepEqual(messages.value.map(m => m.seq), [1, 2, 3, 4]);
  history.dispose();
  assert(!history.append("chat", { seq: 5 }));
});

test("cached text can render immediately but cannot be acknowledged before server verification", async () => {
  const cache = { valid: () => true, read: () => ({ session: "chat", messages: [{ seq: 2 }] }), put() {} };
  const messages = { value: [] as any[] };
  const history = createChatHistory({ path: () => "/chat", messages, cache, hasMore: { value: false }, running: { value: false },
    api: async () => ({ session: { id: "chat" }, messages: [], lastSeq: 2 }) });
  await history.load(() => {
    assert.equal(history.lastSeq(), 2);
    assert.equal(history.verified, false);
    assert(!history.append("chat", { seq: 3 }));
  });
  assert.equal(history.verified, true);
  assert(history.append("chat", { seq: 3 }));
  history.dispose();
});
