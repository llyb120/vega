import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { computed, nextTick, ref, watch } from "vue";
import { compileScript, compileStyle, compileTemplate, parse } from "vue/compiler-sfc";
import { Auth } from "../server/core/auth";
import { dialogRow } from "../server/core/bot-sharing";
import { Catalog } from "../server/core/catalog";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Engine } from "../server/core/engine";
import { EventsSocket } from "../server/core/events-socket";
import { buildHiddenToneHint } from "../server/core/soul";
import { stickerTurnKey } from "../server/core/sticker-proposal";
import { Store } from "../server/core/store";
import { Subscriptions } from "../server/core/subscriptions";
import { dialogMessage } from "../web/src/dialog-timeline.js";

test("ChatMessage.vue and EmployeeChat.vue compile cleanly as Vue 3.6 Vapor SFCs with multi-bubble support", () => {
  for (const filename of ["ChatMessage.vue", "EmployeeChat.vue", "GroupChat.vue", "App.vue"]) {
    const source = readFileSync(`web/src/${filename}`, "utf8");
    assert.match(source, /^<script setup vapor>/m, `${filename} must use <script setup vapor>`);
    const { descriptor, errors } = parse(source, { filename });
    assert.deepEqual(errors, [], `${filename} should parse cleanly`);
    const script = compileScript(descriptor, { id: `bubble-${filename}` });
    assert.ok(script.content.length > 0);
    const tpl = compileTemplate({
      source: descriptor.template!.content,
      filename,
      id: `bubble-${filename}`,
      vapor: true,
      compilerOptions: { bindingMetadata: script.bindings },
    });
    assert.deepEqual(tpl.errors, [], `${filename} Vapor template must compile cleanly`);
    for (const style of descriptor.styles) {
      const css = compileStyle({
        source: style.content,
        filename,
        id: `data-v-bubble-${filename}`,
        scoped: Boolean(style.scoped),
      });
      assert.deepEqual(css.errors, [], `${filename} CSS must compile cleanly`);
    }
  }
});

test("Engine.run persists single-message bubbleParts + sticker on casual private DM, strips markers from history, and blocks work/group splits", async (t) => {
  const store = await Store.open(":memory:");
  await store.put("config", {
    providers: { fixture: { apiKey: "k", baseURL: "http://127.0.0.1:1" } },
    scenes: { lightweight: ["fixture/chat"] },
  });
  const catalog = new Catalog(store, new Subscriptions(store));
  catalog.resolve = async (_config, selection) => ({
    id: "chat",
    name: "Chat",
    provider: "fixture",
    api: "openai",
    baseURL: "http://127.0.0.1:1",
    apiKey: "k",
    headers: {},
    supportsImages: false,
    options: {},
    contextWindow: 128000,
    maxOutputTokens: 4096,
    selection: selection || "fixture/chat",
  });
  const engine = await Engine.create(store, catalog, new Chrome(store, new ChromeBridge(false, ""), ""));
  engine.employee.closed = true;
  t.after(async () => {
    await engine.close();
    await store.close();
  });

  const empSummary = await engine.employee.create({ name: "阿橙", avatar: "pixel:coder:orange" }, "u_alice");
  const emp = await engine.employee.for(empSummary.id);
  const chat = await emp.chat("u_alice");

  const tone = await buildHiddenToneHint(store, {
    employeeId: empSummary.id,
    ownerId: "u_alice",
    userId: "u_alice",
    channel: "private",
    userText: "今天终于下班啦",
  });
  assert.match(tone, /区分正事与闲聊/);
  assert.doesNotMatch(tone, /\d+/);

  const seenHistoryTexts: string[][] = [];
  let replyGenerator: (userSeq: number, ephemeralTail?: string) => any = (userSeq) => {
    const turnKey = stickerTurnKey(chat.id, "u_alice", userSeq);
    return {
      role: "assistant",
      text: `辛苦啦……\n[[bubble:${turnKey}]]\n今天又忙了一整天？\n[[rx:${turnKey}:comfort]]`,
      model: "fixture/chat",
    };
  };

  engine.providers.chat = async (_model, _system, messages, _defs, _signal, stream, _key, _cacheKey, _allowStream, _usage, _scene, _hist, _cal, ephemeralTail) => {
    seenHistoryTexts.push(
      messages
        .filter((m) => m.runtime !== "dynamic")
        .map((m) => `${m.role}:${m.text || ""}:${"bubbleParts" in m ? "HAS_BUBBLE_FIELD" : "clean"}`),
    );
    const lastUser = [...messages].reverse().find((m) => m.role === "user" && m.runtime !== "dynamic");
    const built = replyGenerator(lastUser?.seq || 1, ephemeralTail);
    if (stream && typeof built.text === "string" && !built.calls?.length) {
      for (const ch of built.text) stream("text_delta", ch);
    }
    return built;
  };

  const emittedEnds: any[] = [];
  engine.events.on("event", (ev: any) => {
    if (ev.type === "message_end" && ev.session === chat.id) emittedEnds.push(ev);
  });

  // Turn 1: Casual private chat -> 1 assistant message, 2 bubbleParts, 1 sticker, clean text without markers
  await engine.run(chat.id, { role: "user", text: "今天好累，终于忙完了", actorId: "u_alice" });

  const rows1 = await store.messages(chat.id);
  const assistantRows1 = rows1.filter((m) => m.role === "assistant");
  assert.equal(assistantRows1.length, 1, "multi-bubble reply must remain a single persisted assistant message");
  const saved1 = assistantRows1[0];
  assert.equal(saved1.text, "辛苦啦……\n今天又忙了一整天？");
  assert.deepEqual(saved1.bubbleParts, ["辛苦啦……", "今天又忙了一整天？"]);
  assert.ok(saved1.sticker, "sticker and bubbleParts can coexist on the same turn");
  assert.equal(saved1.sticker?.variant, "comfort");
  assert.deepEqual(emittedEnds.at(-1)?.data?.bubbleParts, ["辛苦啦……", "今天又忙了一整天？"]);
  assert.ok(emittedEnds.at(-1)?.data?.sticker);

  // Turn 2: Next turn's prompt history must NOT contain [[bubble:...]] or bubbleParts field,
  // and if the turn calls a tool (e.g. employee_status), bubbleParts must NOT be persisted.
  let toolRound = 0;
  replyGenerator = (userSeq) => {
    const turnKey = stickerTurnKey(chat.id, "u_alice", userSeq);
    toolRound++;
    if (toolRound === 1) {
      return {
        role: "assistant",
        text: "",
        calls: [{ id: "c1", name: "employee_status", arguments: {} }],
        model: "fixture/chat",
      };
    }
    return {
      role: "assistant",
      text: `目前没有进行中的任务。\n[[bubble:${turnKey}]]\n需要我做什么随时说。`,
      model: "fixture/chat",
    };
  };

  await engine.run(chat.id, { role: "user", text: "看看现在有任务吗", actorId: "u_alice" });
  assert.equal(toolRound, 2, "must execute employee_status tool call and follow-up model reply");
  const latestHistorySnapshot = seenHistoryTexts.at(-1) || [];
  assert.ok(
    latestHistorySnapshot.some((line) => line === "assistant:辛苦啦……\n今天又忙了一整天？:clean"),
    `previous multi-bubble reply must project clean canonical text to model without bubbleParts: ${JSON.stringify(latestHistorySnapshot)}`,
  );
  const postToolAssistants = (await store.messages(chat.id)).filter((m) => m.role === "assistant");
  const toolTurnFinalReply = postToolAssistants.at(-1)!;
  assert.equal(toolTurnFinalReply.bubbleParts, undefined, "post-tool assistant reply must never persist bubbleParts");
  assert.equal(toolTurnFinalReply.text, "目前没有进行中的任务。\n需要我做什么随时说。");
  assert.ok(!toolTurnFinalReply.text?.includes("[[bubble:"), "post-tool control line must be stripped cleanly");

  // Also test serious/technical correction user message: reactionKey is withheld so forged markers don't produce bubbleParts
  replyGenerator = (userSeq, ephemeralTail) => {
    assert.equal(ephemeralTail, undefined, "serious correction turn must not inject casual bubble/sticker hint");
    const guessedKey = stickerTurnKey(chat.id, "u_alice", userSeq);
    return {
      role: "assistant",
      text: `收到，我马上按你的意思调整。\n[[bubble:${guessedKey}]]\n不会再搞错了。`,
      model: "fixture/chat",
    };
  };
  await engine.run(chat.id, { role: "user", text: "这里报错失败了，很紧急", actorId: "u_alice" });
  const lastSaved = (await store.messages(chat.id)).filter((m) => m.role === "assistant").at(-1)!;
  assert.equal(lastSaved.bubbleParts, undefined, "serious/error turn must never split into casual bubbles");
  assert.ok(!lastSaved.text?.includes("[[bubble:"), "control line is still stripped cleanly");
});

test("EventsSocket liveRow and shared dialogRow forward bubbleParts + sticker for private assistant replies only", async (t) => {
  const store = await Store.open(":memory:");
  const auth = new Auth(store, "setup-token-1234567890");
  const { token } = await auth.setup({
    setupToken: "setup-token-1234567890",
    username: "admin",
    password: "password123456",
  });
  const events = { on() {}, off() {} };
  const hub = new EventsSocket({ events } as any, auth, async () => true);
  t.after(async () => {
    hub.closeAll();
    await store.close();
  });

  const { ticket } = await hub.ticket((await auth.authenticate(token))!);
  const sent: any[] = [];
  await hub.open(
    {
      id: "w1",
      request: {
        url: `http://127.0.0.1:8080/api/events?ticket=${ticket}&chat=s:dm1`,
        headers: new Headers({ cookie: `vega_session=${token}` }),
      },
      buffered: 0,
      send(value: any) {
        sent.push(value);
      },
      close() {},
    },
    (await auth.authenticate(token))!,
  );

  const at = Date.now();
  hub.ingest({
    type: "message_end",
    session: "dm1",
    data: {
      seq: 4,
      at,
      role: "assistant",
      text: "第一句\n第二句",
      bubbleParts: ["第一句", "第二句"],
      sticker: { role: "coder", kind: "cozy", variant: "comfort" },
    },
  });
  await new Promise((r) => setTimeout(r, 20));

  const endEv = sent.find((e) => e.type === "message_end");
  assert.ok(endEv?.chatRow);
  assert.deepEqual(endEv.chatRow.bubbleParts, ["第一句", "第二句"]);
  assert.deepEqual(endEv.chatRow.sticker, { role: "coder", kind: "cozy", variant: "comfort" });

  // Archived/shared dialog projection preserves bubbleParts cleanly
  const projected = dialogRow(
    {
      seq: 4,
      at,
      role: "assistant",
      text: "第一句\n第二句",
      bubbleParts: ["第一句", "第二句"],
      sticker: { role: "coder", kind: "cozy", variant: "comfort" },
    } as any,
    "私聊",
  );
  assert.equal(projected.length, 1);
  assert.deepEqual(projected[0].bubbleParts, ["第一句", "第二句"]);
  const uiMsg = dialogMessage(projected[0]);
  assert.deepEqual(uiMsg.bubbleParts, ["第一句", "第二句"]);
});

test("EmployeeChat live playback reveals bubbles sequentially once, flushes immediately on user interrupt, and skips replay on history/duplicate events", async () => {
  const empChatSrc = readFileSync("web/src/EmployeeChat.vue", "utf8").replaceAll("\r\n", "\n");
  const start = empChatSrc.indexOf("// Ephemeral live playback for newly arrived multi-bubble casual replies");
  const blockEnd = empChatSrc.indexOf("\n// Uninterrupted target-scoped outbox", start);
  assert.ok(start > 0 && blockEnd > start, "found bubble playback controller in EmployeeChat.vue");
  const snippet = empChatSrc.slice(start, blockEnd);

  const timers = new Map<number, { fn: () => void; delay: number }>();
  let nextTimerId = 1;
  let measureCalls = 0;
  let scrollCalls = 0;
  const stickToBottom = ref(true);

  const ctx = vm.runInNewContext(
    `let disposed = false;\n${snippet}\n({
      bubblePlayback,
      startBubblePlayback,
      stopBubblePlayback,
      setDisposed: (v) => { disposed = v; },
    })`,
    {
      ref,
      nextTick,
      Math,
      Number,
      String,
      Array,
      Set,
      matchMedia: () => ({ matches: false }),
      setTimeout: (fn: () => void, delay: number) => {
        const id = nextTimerId++;
        timers.set(id, { fn, delay });
        return id;
      },
      clearTimeout: (id: number) => {
        timers.delete(id);
      },
      measureRenderedRows: () => {
        measureCalls++;
      },
      pinVirtualTail: () => {},
      stick: {
        stickToBottom,
        scrollToBottom: () => {
          scrollCalls++;
        },
      },
    },
  );

  const msg = {
    seq: 12,
    role: "assistant",
    text: "辛苦啦……\n今天又忙了一整天？\n早点休息呀",
    bubbleParts: ["辛苦啦……", "今天又忙了一整天？", "早点休息呀"],
  };

  // 1. Live arrival immediately shows bubble 1 (zero flash) and schedules timer for bubble 2
  ctx.startBubblePlayback("s1", msg);
  assert.deepEqual({ ...ctx.bubblePlayback.value }, { session: "s1", seq: 12, visibleCount: 1, total: 3 });
  assert.equal(timers.size, 1);

  // 2. First timer fires -> reveals bubble 2, schedules bubble 3, updates virtual height & scroll
  const firstTimer = [...timers.values()][0];
  assert.ok(firstTimer.delay >= 520 && firstTimer.delay <= 1250);
  timers.clear();
  firstTimer.fn();
  await nextTick();
  assert.deepEqual({ ...ctx.bubblePlayback.value }, { session: "s1", seq: 12, visibleCount: 2, total: 3 });
  assert.equal(measureCalls, 1);
  assert.equal(scrollCalls, 1);
  assert.equal(timers.size, 1);

  // 3. Duplicate event for the exact same session + seq is ignored (never restarts from 1!)
  ctx.startBubblePlayback("s1", msg);
  assert.equal(ctx.bubblePlayback.value.visibleCount, 2);

  // 4. User scrolled up -> final bubble reveal measures row height WITHOUT yanking scroll to bottom
  stickToBottom.value = false;
  const secondTimer = [...timers.values()][0];
  timers.clear();
  secondTimer.fn();
  await nextTick();
  assert.equal(ctx.bubblePlayback.value, null, "playback completes cleanly on final bubble");
  assert.equal(measureCalls, 2);
  assert.equal(scrollCalls, 1, "must not force-scroll when user scrolled up");

  // 5. Re-arriving message s1:12 after completion never replays
  ctx.startBubblePlayback("s1", msg);
  assert.equal(ctx.bubblePlayback.value, null);
  assert.equal(timers.size, 0);

  // 6. User interrupts mid-playback (send() / switch employee / unmount calls stopBubblePlayback) -> immediate full reveal
  stickToBottom.value = true;
  const msg2 = {
    seq: 14,
    role: "assistant",
    text: "第一句\n第二句",
    bubbleParts: ["第一句", "第二句"],
  };
  ctx.startBubblePlayback("s1", msg2);
  assert.equal(ctx.bubblePlayback.value.visibleCount, 1);
  assert.equal(timers.size, 1);
  ctx.stopBubblePlayback();
  await nextTick();
  assert.equal(ctx.bubblePlayback.value, null, "interrupt reveals all remaining bubbles immediately");
  assert.equal(timers.size, 0, "interrupt cancels pending timer");
});

test("ChatMessage multi-bubble computed segments gate sticker visibility on final bubble and exclude group/delivery/attachment cards", () => {
  const chatMsgSrc = readFileSync("web/src/ChatMessage.vue", "utf8").replaceAll("\r\n", "\n");
  const start = chatMsgSrc.indexOf("const bubbleSegments = computed(");
  const end = chatMsgSrc.indexOf("\nasync function openStep()", start);
  assert.ok(start > 0 && end > start, "found bubbleSegments computed block in ChatMessage.vue");

  const propsState = ref<any>({
    groupId: "",
    visibleBubbleCount: 0,
    message: {
      role: "assistant",
      text: "辛苦啦……\n今天又忙了一整天？",
      bubbleParts: ["辛苦啦……", "今天又忙了一整天？"],
    },
  });
  const flags = {
    isHistoryVersionCard: ref(false),
    ordinaryTailHidden: ref(false),
    naturalChoice: ref(undefined),
    legacyOutput: ref(undefined),
    receipt: ref(null),
    stepOutput: ref(undefined),
    hasBubbleLinks: ref(false),
    choiceTask: ref(undefined),
    canReviewDraft: ref(false),
    offered: ref(false),
    archiveRow: ref(undefined),
  };
  const proxyProps = new Proxy(
    {},
    {
      get(_t, key) {
        return propsState.value[key];
      },
    },
  );
  const vmMsg = vm.runInNewContext(
    `${chatMsgSrc.slice(start, end)}\n({ bubbleSegments, shownBubbleSegments, allBubblesShown, segmentPosClass })`,
    {
      props: proxyProps,
      computed,
      Array,
      String,
      Math,
      Boolean,
      ...flags,
    },
  );

  // Full display (history / reload / completed playback)
  assert.deepEqual(vmMsg.shownBubbleSegments.value, ["辛苦啦……", "今天又忙了一整天？"]);
  assert.equal(vmMsg.allBubblesShown.value, true);
  assert.equal(vmMsg.segmentPosClass(0, 2), "seg-first");
  assert.equal(vmMsg.segmentPosClass(1, 2), "seg-last");
  assert.equal(vmMsg.segmentPosClass(1, 3), "seg-middle");

  // Mid-playback (only first bubble shown -> sticker waits because allBubblesShown is false)
  propsState.value = { ...propsState.value, visibleBubbleCount: 1 };
  assert.deepEqual(vmMsg.shownBubbleSegments.value, ["辛苦啦……"]);
  assert.equal(vmMsg.allBubblesShown.value, false);

  // Group chats and delivery/attachment messages never split into casual bubbles
  propsState.value = { ...propsState.value, groupId: "g1", visibleBubbleCount: 0 };
  assert.equal(vmMsg.shownBubbleSegments.value, null);
  assert.equal(vmMsg.allBubblesShown.value, true);

  propsState.value = {
    groupId: "",
    visibleBubbleCount: 0,
    message: {
      role: "assistant",
      delivery: true,
      text: "交付完成",
      bubbleParts: ["交付", "完成"],
    },
  };
  assert.equal(vmMsg.shownBubbleSegments.value, null);
});
