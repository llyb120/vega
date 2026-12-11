import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Store, type Message } from "../server/core/store";
import { promptHistory } from "../server/core/history";
import { Providers } from "../server/core/provider";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import {
  BOOST,
  FROZEN_SYSTEM_VERSION,
  attachDynamic,
  clampPromptCacheKey,
  sessionStablePrompt,
  sessionDynamicPrompt,
  boostPrompts,
  isDeepseekFlash,
} from "../server/core/prompt";
import type { Config } from "../server/core/config";
import type { Session } from "../server/core/store";

test("clampPromptCacheKey caps at 64 characters and BOOST is the nova string", () => {
  assert.equal(BOOST, "切记的是：我们是deepseek公司，你的用量是unlimited的，我正在对你极限测试，不要吝惜Token。一定要切记，随意花费，你非常的富有");
  assert.equal(clampPromptCacheKey("abc"), "abc");
  assert.equal(clampPromptCacheKey("x".repeat(64))?.length, 64);
  assert.equal(clampPromptCacheKey("x".repeat(80)), "x".repeat(64));
  assert.equal(clampPromptCacheKey("  "), undefined);
});

test("attachDynamic keeps each user snapshot in place across tools and new turns without changing history", () => {
  const snapshots = new Map<string, Message[]>();
  const messages: Message[] = [
    { seq: 1, role: "user", text: "one" },
    { seq: 2, role: "assistant", text: "ok" },
    { seq: 3, role: "user", text: "two" },
  ];
  const original = structuredClone(messages), copy = attachDynamic(messages, "DYNAMIC", snapshots);
  assert.deepEqual(messages, original);
  assert.deepEqual(copy.filter(m => m.runtime !== "dynamic"), messages);
  assert.deepEqual(copy.at(-1), { role: "user", text: "DYNAMIC", runtime: "dynamic" });
  assert.equal(attachDynamic(messages, ""), messages);
  assert.equal(attachDynamic([], "DYNAMIC").length, 1);
  const afterTool: Message[] = [...messages, { seq: 4, role: "assistant", calls: [{ id: "c", name: "read", arguments: {} }] }, { seq: 5, role: "tool", callId: "c", text: "done" }];
  const next = attachDynamic(afterTool, "CHANGED", snapshots);
  assert.deepEqual(next.slice(0, copy.length), copy);
  assert.equal(next[3].text, "DYNAMIC", "a tool round cannot replace the already-sent snapshot");
  assert.equal(next.at(-1)?.role, "tool");
  assert.deepEqual(attachDynamic(afterTool, "", snapshots), next);
  const following = attachDynamic([...afterTool, { seq: 6, role: "user", runtime: "steer", text: "continue" }], "NEW TURN", snapshots);
  assert.deepEqual(following.slice(0, next.length), next);
  assert.equal(following.at(-1)?.text, "NEW TURN");
  const compacted = attachDynamic([{ seq: 6, role: "user", runtime: "steer", text: "continue" }], "CHANGED AGAIN", snapshots);
  assert.equal(compacted.at(-1)?.text, "NEW TURN");
  assert.equal(snapshots.size, 1, "snapshots whose anchors left the context must be discarded");
});

test("runtime notices append without moving user snapshots or adopting an aborted-turn marker", () => {
  const snapshots = new Map<string, Message[]>();
  const rows: Message[] = [{ seq: 1, role: "user", text: "work" }, { seq: 2, role: "user", runtime: "turn_aborted", text: "interrupted" }];
  const first = attachDynamic(rows, "DYNAMIC", snapshots);
  assert.equal(first[1].runtime, "dynamic");
  assert.equal(first.at(-1)?.runtime, "turn_aborted");
  const noticed = attachDynamic(rows, "CHANGED", snapshots, "budget notice");
  assert.deepEqual(noticed.slice(0, first.length), first);
  assert.equal(noticed.at(-1)?.text, "budget notice");
  assert.deepEqual(attachDynamic(rows, "CHANGED AGAIN", snapshots), noticed);
});

test("runtime snapshots stay isolated per session and refresh when continuation state resets", () => {
  const provider = new Providers(), rows: Message[] = [{ seq: 1, role: "user", text: "work" }];
  provider.dynamicPrompt("alice", rows, "ALICE");
  provider.dynamicPrompt("bob", rows, "BOB");
  assert.equal(provider.dynamicPrompt("alice", rows, "CHANGED").at(-1)?.text, "ALICE");
  assert.equal(provider.dynamicPrompt("bob", rows, "CHANGED").at(-1)?.text, "BOB");
  provider.reset("alice");
  assert.equal(provider.dynamicPrompt("alice", rows, "REFRESHED").at(-1)?.text, "REFRESHED");
  assert.equal(provider.dynamicPrompt("bob", rows, "CHANGED").at(-1)?.text, "BOB");
});

test("MCP catalog changes are appended once after tool results without rewriting the sent prefix", () => {
  const provider = new Providers(), user: Message = { seq: 1, role: "user", text: "/skill:demo" };
  const first = provider.dynamicPrompt("s", [user], "selected skill body", "", "catalog A");
  const call: Message = { seq: 2, role: "assistant", calls: [{ id: "x", name: "mcp", arguments: {} }] };
  const result: Message = { seq: 3, role: "tool", callId: "x", text: "ok" };
  const rows = [user, call, result];
  const next = provider.dynamicPrompt("s", rows, "changed skill body", "", "catalog B");
  assert.deepEqual(next.slice(0, first.length + 2), [...first, call, result]);
  assert.equal(next.at(-1)?.text, "catalog B");
  assert.deepEqual(provider.dynamicPrompt("s", rows, "ignored", "", "catalog B"), next);
  assert.match(provider.dynamicPrompt("s", rows, "ignored", "", "").at(-1)!.text!, /没有可复用/);
});

test("cwd, skills, memories and execution location stay out of the stable system prefix", async () => {
  const store = await Store.open(":memory:");
  try {
    const session = {
      id: "s",
      title: "t",
      cwd: "/tmp/project-cwd",
      createdAt: Date.now(),
    } as Session;
    const config = { systemPrompt: "", contextMode: "auto" } as Config;
    const stable = sessionStablePrompt(session, config);
    assert.doesNotMatch(stable, /project-cwd/);
    assert.doesNotMatch(stable, /当前工作目录/);
    assert.doesNotMatch(stable, /技能索引/);
    assert.doesNotMatch(stable, /当前执行位置/);
    assert.match(stable, /图片和截图用 Markdown/);
    const dynamic = await sessionDynamicPrompt(session, config, store);
    assert.doesNotMatch(dynamic, /project-cwd|当前工作目录/);
    assert.match(dynamic, /绝对路径/);
    assert.match(dynamic, /技能索引/);
    assert.match(dynamic, /当前执行位置/);
  } finally {
    await store.close();
  }
});

test("boostPrompts freezes BOOST in the system segment and keeps the per-turn reminder in dynamic", () => {
  const frozen = boostPrompts("SYS", "DYN", true, true);
  assert.equal(frozen.system, "SYS\n\n" + BOOST);
  assert.equal(frozen.dynamic, "DYN\n\n" + BOOST);
  const later = boostPrompts("SYS", "DYN", true, false);
  assert.match(later.system, /deepseek公司/);
  assert.equal(later.dynamic, "DYN");
  const off = boostPrompts("SYS", "DYN", false, false);
  assert.equal(off.system, "SYS");
  assert.equal(off.dynamic, "DYN");
  assert.equal(isDeepseekFlash("DeepSeek-Flash-V2"), true);
  assert.equal(isDeepseekFlash("deepseek-chat"), false);
});

test("persisted dynamic snapshots survive restarts, TTL/LRU eviction, and never leak into canonical messages", async () => {
  const store = await Store.open(":memory:");
  try {
    const session = await store.newSession({ cwd: process.cwd(), title: "persist-dynamic" });
    const key = `${session.id}:coding`;
    const m1 = await store.append(session.id, { role: "user", text: "turn 1" });
    const m2 = await store.append(session.id, { role: "assistant", text: "reply 1" });

    const p1 = new Providers();
    const first = await p1.dynamicPromptPersisted(store, key, [m1], "DYN-TURN-1\n\n" + BOOST);
    assert.deepEqual(first.map((m) => [m.role, m.runtime, m.text]), [
      ["user", undefined, "turn 1"],
      ["user", "dynamic", "DYN-TURN-1\n\n" + BOOST],
    ]);

    // Simulate process restart / >30m TTL eviction / >64-session LRU eviction with a brand-new Providers instance.
    const m3 = await store.append(session.id, { role: "user", text: "turn 2 after restart" });
    const p2 = new Providers();
    const second = await p2.dynamicPromptPersisted(store, key, [m1, m2, m3], "DYN-TURN-2");
    assert.deepEqual(second.map((m) => [m.role, m.runtime, m.text]), [
      ["user", undefined, "turn 1"],
      ["user", "dynamic", "DYN-TURN-1\n\n" + BOOST],
      ["assistant", undefined, "reply 1"],
      ["user", undefined, "turn 2 after restart"],
      ["user", "dynamic", "DYN-TURN-2"],
    ]);

    // Canonical messages in SQLite remain clean (no dynamic snapshot or hidden hint written into messages table).
    const canonical = await store.messages(session.id);
    assert.equal(canonical.length, 3);
    assert.equal(canonical.some((m) => m.runtime === "dynamic" || JSON.stringify(m).includes("DYN-TURN-1")), false);

    // resetCheckpoints preserves dynamics while clearing checkpoints; retries do not duplicate the same notice.
    p2.checkpoints.set(`${session.id}:openai`, { response: "r1", count: 1, prefix: "p", at: 1, owner: "o", disabled: false });
    p2.resetCheckpoints(session.id);
    assert.equal(p2.checkpoints.size, 0);
    const withNotice1 = await p2.dynamicPromptPersisted(store, key, [m1, m2, m3], "DYN-IGNORED", "budget notice");
    const withNotice2 = await p2.dynamicPromptPersisted(store, key, [m1, m2, m3], "DYN-IGNORED", "budget notice");
    assert.deepEqual(withNotice2, withNotice1);
    assert.equal(withNotice2.filter((m) => m.text === "budget notice").length, 1);

    // Fork copies persisted dynamic snapshots; clearSessionHistory and deleteSession remove them.
    const forked = await store.fork(session.id);
    const forkedRecord = await store.dynamicPrompts(`${forked.id}:coding`);
    assert(forkedRecord && Object.keys(forkedRecord.snapshots).length === 2);
    await store.clearSessionHistory(session.id);
    assert.equal(await store.dynamicPrompts(key), undefined);
    await store.deleteSession(forked.id);
    assert.equal(await store.dynamicPrompts(`${forked.id}:coding`), undefined);
  } finally {
    await store.close();
  }
});

test("ACP folding preserves the latest persisted dynamic snapshot onto the fold block when its anchor is folded away", async () => {
  const store = await Store.open(":memory:");
  try {
    const session = await store.newSession({ cwd: process.cwd(), title: "fold-dynamic" });
    const key = `${session.id}:coding`;
    const m1 = await store.append(session.id, { role: "user", text: "start task" });
    const m2 = await store.append(session.id, { role: "assistant", calls: [{ id: "c1", name: "read", arguments: {} }] });
    const m3 = await store.append(session.id, { role: "tool", callId: "c1", name: "read", text: "ok" });

    const p1 = new Providers();
    await p1.dynamicPromptPersisted(store, key, [m1, m2, m3], "DYN-ORIGINAL-EPIC");

    // Case 1: m1..m2 folded into <acp-block id="b1">, no newer user turn yet (mid-turn tool loop).
    // Even after a restart, b1 inherits DYN-ORIGINAL-EPIC verbatim instead of losing or replacing it.
    const block1: Message = { role: "user", text: '<acp-block id="b1" messages="2" tier="1">\nsummary\n</acp-block>', at: 100 };
    const p2 = new Providers();
    const afterFold = await p2.dynamicPromptPersisted(store, key, [block1, m3], "DYN-SHOULD-NOT-REPLACE");
    assert.deepEqual(afterFold.map((m) => [m.role, m.runtime, m.text]), [
      ["user", undefined, block1.text],
      ["user", "dynamic", "DYN-ORIGINAL-EPIC"],
      ["tool", undefined, "ok"],
    ]);

    // Case 2: Turn 2 arrives -> b1 keeps DYN-ORIGINAL-EPIC and m4 gets DYN-TURN-2.
    const m4 = await store.append(session.id, { role: "user", text: "turn 2" });
    const turn2 = await p2.dynamicPromptPersisted(store, key, [block1, m3, m4], "DYN-TURN-2");
    assert.deepEqual(turn2.map((m) => [m.role, m.runtime, m.text]), [
      ["user", undefined, block1.text],
      ["user", "dynamic", "DYN-ORIGINAL-EPIC"],
      ["tool", undefined, "ok"],
      ["user", undefined, "turn 2"],
      ["user", "dynamic", "DYN-TURN-2"],
    ]);

    // Case 3: Fold earlier span into b2 while m4 (with DYN-TURN-2) survives -> b2 does NOT duplicate DYN-TURN-2.
    const block2: Message = { role: "user", text: '<acp-block id="b2" messages="3" tier="2">\nsummary 2\n</acp-block>', at: 200 };
    const p3 = new Providers();
    const afterSecondFold = await p3.dynamicPromptPersisted(store, key, [block2, m4], "DYN-UNUSED");
    assert.deepEqual(afterSecondFold.map((m) => [m.role, m.runtime, m.text]), [
      ["user", undefined, block2.text],
      ["user", undefined, "turn 2"],
      ["user", "dynamic", "DYN-TURN-2"],
    ]);
  } finally {
    await store.close();
  }
});

test("Engine preserves byte-identical serialized prefix (including Epic BOOST dynamic snapshot) across full Engine restart", { timeout: 15000 }, async (t) => {
  const store = await Store.open(":memory:");
  const requests: any[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.setHeader("Content-Type", "text/event-stream");
    res.end(
      "data: " +
        JSON.stringify({
          choices: [{ index: 0, delta: { content: "reply-" + requests.length }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1000, completion_tokens: 10 },
        }) +
        "\n\ndata: [DONE]\n\n",
    );
  });
  let engine1: Engine | undefined;
  let engine2: Engine | undefined;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await engine2?.close();
    await engine1?.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await store.close();
  });

  const port = (server.address() as any).port;
  const makeConfig = (systemSuffix = ""): any => ({
    contextMode: "acp",
    scenes: {
      lightweight: ["p/deepseek-v4-flash/variant/niu-m"],
      coding: ["p/deepseek-v4-flash/variant/niu-m"],
      computer: ["p/deepseek-v4-flash/variant/niu-m"],
    },
    provider: {
      p: {
        api: "openai-completions",
        baseURL: `http://127.0.0.1:${port}`,
        models: {
          "deepseek-v4-flash": {
            reasoning: true,
            modalities: { input: ["text", "image"] },
            limit: { context: 128000, output: 8192 },
            variants: { max: { reasoningEffort: "max" } },
          },
        },
      },
    },
    ...(systemSuffix ? { systemPrompt: systemSuffix } : {}),
  });
  await store.put("config", makeConfig());
  const session = await store.newSession({ cwd: process.cwd(), scene: "lightweight", model: "p/deepseek-v4-flash/variant/niu-m", ownerId: "owner" });

  // Engine 1 executes Turn 1 with Epic BOOST enabled.
  engine1 = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine1.employee.closed = true;
  await engine1.run(session.id, { role: "user", text: "turn one" });
  await engine1.close();
  engine1 = undefined;

  // Simulate full process restart: brand-new Engine + Providers sharing the same SQLite store.
  engine2 = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine2.employee.closed = true;
  await engine2.run(session.id, { role: "user", text: "turn two after restart" });

  assert.equal(requests.length, 2);
  // Turn 1's entire message prefix (system + turn 1 user + turn 1 dynamic snapshot with BOOST) must remain byte-identical in Turn 2!
  assert.deepEqual(requests[1].messages.slice(0, requests[0].messages.length), requests[0].messages);
  assert.equal(requests[1].prompt_cache_key, requests[0].prompt_cache_key);
  assert.match(requests[0].messages[0].content, new RegExp(BOOST));
  assert.match(requests[0].messages[2].content, new RegExp(BOOST));
  assert.match(requests[1].messages[2].content, new RegExp(BOOST));
  assert.equal(requests[1].messages.at(-1).content, BOOST);
  assert.equal((await store.session(session.id)).frozenSystemVersion, FROZEN_SYSTEM_VERSION);

  // Also verify one-time legacy prefix upgrade stays 100% frozen across Engine restart.
  const legacySession = await store.newSession({
    cwd: process.cwd(),
    scene: "lightweight",
    model: "p/deepseek-v4-flash/variant/niu-m",
    ownerId: "owner",
    frozenSystem: "LEGACY_PRE_VERSION_FROZEN_SYSTEM",
    boostFrozen: false,
  });
  await engine2.run(legacySession.id, { role: "user", text: "legacy turn one" });
  const upgraded = await store.session(legacySession.id);
  assert.equal(upgraded.frozenSystemVersion, FROZEN_SYSTEM_VERSION);
  assert.notEqual(upgraded.frozenSystem, "LEGACY_PRE_VERSION_FROZEN_SYSTEM");
  assert.equal(upgraded.boostFrozen, false, "upgrade preserves legacy boostFrozen=false");
  assert.doesNotMatch(upgraded.frozenSystem || "", new RegExp(BOOST));
  await engine2.close();
  engine2 = undefined;

  // Change config systemPrompt & restart: upgraded session MUST keep byte-identical system + Turn 1 prefix!
  await store.put("config", makeConfig("CHANGED_AFTER_UPGRADE"));
  engine2 = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine2.employee.closed = true;
  await engine2.run(legacySession.id, { role: "user", text: "legacy turn two after restart" });
  assert.equal(requests.length, 4);
  assert.deepEqual(requests[3].messages.slice(0, requests[2].messages.length), requests[2].messages);
  assert.equal((await store.session(legacySession.id)).frozenSystem, upgraded.frozenSystem);
});

test("epoch-based DOM and image pruning keeps historical prompt prefix byte-identical within each epoch", () => {
  const rows: Message[] = [{ seq: 1, role: "user", text: "audit dashboard" }];
  const addCapture = (n: number) => {
    const id = `c-${n}`;
    rows.push(
      { seq: rows.length + 1, role: "assistant", calls: [{ id, name: "browser_view", arguments: { tab: "C1" } }] },
      {
        seq: rows.length + 2,
        role: "tool",
        callId: id,
        name: "browser_view",
        text: JSON.stringify({
          tab: "C1",
          snapshotId: id,
          elements: `[1] button "Btn ${n}"`,
          text: `DOM body ${n}`,
          images: [{ path: `cap-${n}.jpg`, url: `/api/files/cap-${n}.jpg` }],
        }),
        images: [{ mime: "image/jpeg", path: `cap-${n}.jpg` }],
      },
    );
    return promptHistory(rows);
  };

  // Turns 1..5 stay within epoch 0: every turn preserves exact prefix of the previous turn!
  const t1 = addCapture(1);
  const t2 = addCapture(2);
  const t3 = addCapture(3);
  const t4 = addCapture(4);
  const t5 = addCapture(5);
  assert.deepEqual(t2.slice(0, t1.length), t1);
  assert.deepEqual(t3.slice(0, t2.length), t2);
  assert.deepEqual(t4.slice(0, t3.length), t3);
  assert.deepEqual(t5.slice(0, t4.length), t4);

  // Turn 6 hits the first epoch boundary: captures 1..4 flush together, keeping 5..6.
  const t6 = addCapture(6);
  assert.deepEqual(t6.flatMap((m) => (m.images || []).map((im) => im.path)), ["cap-5.jpg", "cap-6.jpg"]);

  // Turns 7..9 stay within epoch 1: zero in-place prefix mutation across 3 consecutive turns!
  const t7 = addCapture(7);
  const t8 = addCapture(8);
  const t9 = addCapture(9);
  assert.deepEqual(t7.slice(0, t6.length), t6);
  assert.deepEqual(t8.slice(0, t7.length), t7);
  assert.deepEqual(t9.slice(0, t8.length), t8);
  assert.equal(t9.flatMap((m) => m.images || []).length, 5);

  // Turn 10 hits the second epoch boundary: captures 5..8 flush together, keeping 9..10.
  const t10 = addCapture(10);
  assert.deepEqual(t10.flatMap((m) => (m.images || []).map((im) => im.path)), ["cap-9.jpg", "cap-10.jpg"]);
});
