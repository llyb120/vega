import { test } from "node:test";
import assert from "node:assert/strict";
import { liveRead } from "../web/src/live-read.js";
import { createChatHistory } from "../web/src/chat-history.js";
import { createChatTailProbe, classifyChatHead } from "../web/src/chat-tail.js";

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

test("an acknowledged tail invalidation must read again after an older successful in-flight snapshot", async () => {
  const older = gate(), paths: string[] = [], messages = { value: [] as any[] };
  let count = 0;
  const history = createChatHistory({ path: () => "/chat", messages, hasMore: { value: false }, running: { value: false },
    api: async (path: string) => {
      paths.push(path); const n = count++;
      if (n === 1) await older.wait;
      return { session: { id: "chat" }, messages: n === 0 ? [{seq:1}] : n === 1 ? [] : [{seq:2}], lastSeq: n < 2 ? 1 : 2 };
    }
  });
  await history.load();
  const old = history.newer();
  await flush();
  const fresh = history.newer(undefined, true, true);
  older.release();
  await Promise.all([old, fresh]);
  assert.equal(paths.length, 3);
  assert.equal(history.lastSeq(), 2, "a pre-commit empty GET must not swallow a later invalidation");
  history.dispose();
});

test("tail reconciliation is single-flight, can be cancelled, and resumes only while visible", async () => {
  const first=gate(), next=gate(), reads: AbortSignal[]=[];
  let visible=true, busy=true;
  const probe=createChatTailProbe({eligible:()=>visible,busy:()=>busy,fastMs:10,idleMs:1000,
    probe:async(signal:AbortSignal)=>{reads.push(signal);await (reads.length===1?first.wait:next.wait);}});
  try{
    probe.kick();
    for(let i=0;i<100&&!reads.length;i++)await new Promise(r=>setTimeout(r,5));
    assert.equal(reads.length,1);
    for(let i=0;i<20;i++)probe.kick();
    await new Promise(r=>setTimeout(r,30));assert.equal(reads.length,1,"bursts do not overlap reads");
    visible=false;probe.pause();
    assert(reads[0].aborted);first.release();
    await new Promise(r=>setTimeout(r,30));assert.equal(reads.length,1,"hidden or offline view must not poll");
    visible=true;probe.wake();
    for(let i=0;i<100&&reads.length<2;i++)await new Promise(r=>setTimeout(r,5));
    assert.equal(reads.length,2);busy=false;
    next.release();await flush();probe.pause();
  }finally{probe.pause();first.release();next.release();}
});

test("slow head behind a newer pushed row is stale, not a conversation reset", () => {
  const before={session:"dm",lastSeq:10,updateRev:2}, live={session:"dm",lastSeq:11,updateRev:3};
  const head=(session:string,lastSeq:number,updateRev:number)=>({session:{id:session},lastSeq,updateRev});
  assert.equal(classifyChatHead(before,live,head("dm",10,2)),"stale");
  assert.equal(classifyChatHead(before,live,head("dm",9,2)),"reset");
  assert.equal(classifyChatHead(before,live,head("dm",10,1)),"reset");
  assert.equal(classifyChatHead(before,live,head("other",20,1)),"reset");
  assert.equal(classifyChatHead(before,{session:"new",lastSeq:20,updateRev:0},head("dm",10,2)),"stale");
  assert.equal(classifyChatHead(before,live,head("dm",11,3)),"current");
});
