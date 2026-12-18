import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import sharp from "sharp";
import { BrowserLive } from "../server/core/browser-live";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { Store } from "../server/core/store";
import { wire as streamWire, type Request as LiveRequest, type Sink } from "../server/core/sse";
import { sleep, type Obj } from "../server/core/util";
import type { Auth, Principal } from "../server/core/auth";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});

function lane(onFrame?: (value: Obj) => void) {
  const messages: Obj[] = [],
    state = { ended: 0, buffered: 0, close: undefined as (() => void) | undefined };
  const sink: Sink = {
    write(chunk) {
      for (const block of chunk.split("\n\n")) {
        if (!block.startsWith("data: ")) continue;
        const value = JSON.parse(block.slice("data: ".length));
        messages.push(value);
        if (value.type === "frame") onFrame?.(value);
      }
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
  return { sink, messages, state };
}

class PauseTestBridge extends ChromeBridge {
  tabs: Obj[] = [
    { tag: "C1", url: "https://app.test/login", title: "Login", controllable: true, active: true },
    { tag: "C2", url: "https://other.test/", title: "Other", controllable: true, active: false },
  ];
  cancelledTabs: string[] = [];
  actCalls: Obj[] = [];
  viewCalls: Obj[] = [];
  actGate?: { started: Promise<void>; markStarted: () => void; release: () => void };
  shotBase64 = "";
  pageUrl = "https://app.test/login";
  pageTitle = "Login";
  pageStamp = "stamp-1";

  override status() {
    return { ...super.status(), connected: true, browser: "Chromium" };
  }
  override async start() {}
  override hideCursor() {}
  override cancelTab(tabTag: string) {
    this.cancelledTabs.push(tabTag);
  }
  override async request(operation: string, args: Obj, signal?: AbortSignal): Promise<any> {
    signal?.throwIfAborted();
    if (operation === "tabs") {
      return { tabs: this.tabs.map((t) => ({ ...t })) };
    }
    if (operation === "view") {
      this.viewCalls.push(args);
      return {
        url: this.pageUrl,
        title: this.pageTitle,
        viewport: [800, 600],
        scroll: [0, 600],
        items: [{ id: 1, tag: "button", text: "Continue", rect: [10, 10, 80, 30] }],
        text: `Page: ${this.pageTitle} (${this.pageUrl})`,
        screenshotB64: this.shotBase64,
        observeMs: 10,
      };
    }
    if (operation === "act") {
      this.actCalls.push(args);
      if (this.actGate) {
        const gate = this.actGate;
        this.actGate = undefined;
        gate.markStarted();
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => reject(signal?.reason || Error("aborted"));
          if (signal?.aborted) return onAbort();
          signal?.addEventListener("abort", onAbort, { once: true });
          const timer = setInterval(() => {
            if (signal?.aborted) {
              clearInterval(timer);
              onAbort();
            }
          }, 5);
          const origRelease = gate.release;
          gate.release = () => {
            clearInterval(timer);
            signal?.removeEventListener("abort", onAbort);
            origRelease();
            resolve();
          };
        });
      }
      return {
        ok: true,
        completed: (args.steps || []).length,
        actions: ["clicked"],
        openedTabs: [],
        actionMs: 12,
        view: {
          url: this.pageUrl,
          title: this.pageTitle,
          viewport: [800, 600],
          scroll: [0, 600],
          items: [{ id: 1, tag: "button", text: "Done", rect: [10, 10, 80, 30] }],
          text: `After act: ${this.pageTitle}`,
          screenshotB64: this.shotBase64,
          observeMs: 10,
        },
      };
    }
    if (operation === "cdp") {
      const { method, params } = args;
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "root", url: this.pageUrl } } };
      if (method === "Target.getTargets") return { targetInfos: [] };
      if (method === "Page.createIsolatedWorld") return { executionContextId: 1 };
      if (method === "Page.captureScreenshot") return { data: this.shotBase64 };
      if (method === "Runtime.evaluate") {
        const state = {
          stamp: this.pageStamp,
          viewport: "[1,0,0]",
          document: "doc-1",
          focus: { identity: 1, editable: true },
          width: 800,
          height: 600,
          url: this.pageUrl,
          title: this.pageTitle,
        };
        const value = String(params?.expression || "").includes("__novaWebview.observe(")
          ? { ...state, items: [], viewport: { width: 800, height: 600 }, documentSize: { width: 800, height: 600 }, text: "" }
          : params?.expression === "__novaWebview.inputState()"
            ? state.focus
            : state;
        return { result: { value } };
      }
      if (method === "Input.dispatchMouseEvent" || method === "Input.insertText") return {};
    }
    return {};
  }
}

async function createRealChromeFixture() {
  const store = await Store.open(":memory:");
  const aiSession = (await store.newSession({ title: "AI test session", ownerId: "u-owner" })).id;
  const aiOther = (await store.newSession({ title: "Other AI session", ownerId: "u-owner" })).id;
  const bridge = new PauseTestBridge();
  const img = await sharp({ create: { width: 800, height: 600, channels: 3, background: "#dce9ff" } }).jpeg().toBuffer();
  bridge.shotBase64 = img.toString("base64");
  const chrome = new Chrome(store, bridge, "");
  const events = new EventEmitter();
  const users = new Map<string, Principal>([
    [
      "owner-cookie",
      { hash: "owner-hash", csrf: "c1", expiresAt: Date.now() + 60_000, user: { id: "u-owner", username: "owner", role: "operator" } } as Principal,
    ],
    [
      "viewer-cookie",
      { hash: "viewer-hash", csrf: "c2", expiresAt: Date.now() + 60_000, user: { id: "u-viewer", username: "viewer", role: "viewer" } } as Principal,
    ],
    [
      "member-cookie",
      { hash: "member-hash", csrf: "c3", expiresAt: Date.now() + 60_000, user: { id: "u-member", username: "member", role: "operator" } } as Principal,
    ],
  ]);
  const auth = {
    events,
    resolveHash: (hash: string) => [...users.values()].find((p) => p.hash === hash),
    authenticate: (token: string) => users.get(token),
  } as unknown as Auth;
  const hub = new BrowserLive(chrome, auth, (p) => p.user.role !== "viewer" && p.user.id === "u-owner");
  cleanup.push(async () => {
    await hub.close();
    await store.close();
  });

  async function openFor(
    cookieKey: string,
    tabTag = "C1",
    options?: { canUse?: (p: Principal) => boolean; canControl?: (p: Principal) => boolean },
  ) {
    const p = users.get(cookieKey)!;
    const ticketRes = await hub.ticket(p, tabTag, options);
    const request: LiveRequest = {
      url: `http://localhost/api/chrome/live?ticket=${ticketRes.ticket}&employeeId=emp-1`,
      headers: new Headers({ origin: "http://localhost", cookie: `vega_session=${cookieKey}` }),
    };
    const { principal: who, ticket: granted } = await hub.authorize(request, true);
    let id = "";
    const channel = hub.channels.create(who.hash, {
      lanes: 3,
      ongone: () => void hub.sessions.get(id)?.close(1000, "连接已关闭"),
    });
    id = channel.id;
    const ctrl = lane((value) => {
      queueMicrotask(() => void hub.message(channel.id, { type: "frame_ack", frameId: value.frameId }));
    });
    channel.attach(0, ctrl.sink);
    const socket = streamWire(channel, request);
    socket.send({ type: "channel", channel: channel.id });
    await hub.open(socket, who, granted.tabTag, { canUse: granted.canUse, canControl: granted.canControl });
    const wait = async (type: string, pred: (m: Obj) => boolean = () => true) => {
      for (let i = 0; i < 300; i++) {
        const hit = ctrl.messages.find((m) => m.type === type && pred(m));
        if (hit) return hit;
        await sleep(5);
      }
      throw Error(`Timeout waiting for ${type}; got ${JSON.stringify(ctrl.messages.map((m) => ({ type: m.type, mode: m.mode, reason: m.reason })))}`);
    };
    return {
      ticketRes,
      channel,
      messages: ctrl.messages,
      send: (value: Obj) => hub.message(channel.id, value),
      wait,
      frame: () => ctrl.messages.filter((m) => m.type === "frame").at(-1)!,
      close: () => hub.sessions.get(channel.id)?.close(1000, "done"),
    };
  }

  return { store, bridge, chrome, hub, users, openFor, aiSession, aiOther };
}

test("http-auth gate allows non-admin GET /api/chrome/live and POST /api/chrome/live/input while keeping admin-only chrome routes blocked", () => {
  const src = readFileSync("server/core/http-auth.ts", "utf8");
  assert.match(src, /path === "\/api\/chrome\/live" && event\.method === "GET"/);
  assert.match(src, /path === "\/api\/chrome\/live\/input" && event\.method === "POST"/);
  // POST /api/chrome/live (global admin ticket) must NOT be opened for non-admins.
  assert.doesNotMatch(src, /path === "\/api\/chrome\/live" && \["GET", "POST"\]/);
});

test("scoped BrowserLive allows group member read-only viewing (including data lanes) while rejecting control attempts", async () => {
  const f = await createRealChromeFixture();
  let inGroup = true;
  const viewerSession = await f.openFor("member-cookie", "C1", {
    canUse: () => inGroup,
    canControl: () => false,
  });
  assert.equal(viewerSession.ticketRes.canControl, false);
  const ready = await viewerSession.wait("ready");
  assert.equal(ready.canControl, false);
  await viewerSession.wait("frame");

  // Extra data lane attaches cleanly using session-scoped identity check even though member is not the bot owner.
  const lanePrincipal = await f.hub.identity(
    {
      url: `http://localhost/api/chrome/live?channel=${viewerSession.channel.id}&lane=1&employeeId=emp-1`,
      headers: new Headers({ origin: "http://localhost", cookie: "vega_session=member-cookie" }),
    },
    viewerSession.channel.id,
  );
  assert.equal(lanePrincipal.user.id, "u-member");

  // Read-only viewer attempting to claim control is denied without locking the tab.
  await viewerSession.send({ type: "mode", mode: "control" });
  const denied = await viewerSession.wait("mode", (m) => m.mode === "view" && String(m.reason || "").includes("仅可查看"));
  assert.equal(denied.canControl, false);
  assert.equal(f.hub.controllers.size, 0);
  assert.equal(f.chrome.isHumanControlling("C1"), false);

  // Removing member from group revokes extra lane access and invalidates the session on next check.
  inGroup = false;
  await assert.rejects(() =>
    f.hub.identity(
      {
        url: `http://localhost/api/chrome/live?channel=${viewerSession.channel.id}&lane=2&employeeId=emp-1`,
        headers: new Headers({ origin: "http://localhost", cookie: "vega_session=member-cookie" }),
      },
      viewerSession.channel.id,
    ),
  );
});

test("human starting control immediately interrupts in-flight AI browser_act, holds AI paused, and resumes with fresh post-human view on exit", async () => {
  const f = await createRealChromeFixture();
  const s = await f.openFor("owner-cookie", "C1");
  await s.wait("frame");

  // Prime AI observation on C1 before human takes over.
  await f.chrome.execute(f.aiSession, process.cwd(), { operation: "browser_view", tab: "C1" });

  // Start an in-flight AI browser_act that blocks in bridge.request("act").
  let markStarted!: () => void;
  const started = new Promise<void>((yes) => { markStarted = yes; });
  f.bridge.actGate = { started, markStarted, release: () => {} };
  const aiPromise = f.chrome.execute(f.aiSession, process.cwd(), {
    operation: "browser_act",
    tab: "C1",
    steps: [{ op: "click", id: 1 }],
  });
  await started;
  assert.equal(f.bridge.actCalls.length, 1);

  // Human clicks "开始操作" while AI is mid-act.
  await s.send({ type: "mode", mode: "control" });
  const modeMsg = await s.wait("mode", (m) => m.mode === "control");
  assert.match(String(modeMsg.reason || ""), /已暂停 AI 操作/);
  assert.ok(f.bridge.cancelledTabs.includes("C1"), "extension should receive cancelTab for C1");
  assert.equal(f.chrome.isHumanControlling("C1"), true);

  // Confirm AI stays paused while human is operating.
  let aiSettled = false;
  void aiPromise.then(() => { aiSettled = true; });
  await sleep(40);
  assert.equal(aiSettled, false, "AI must stay paused while human holds control");

  // Simulate human interacting and navigating page to logged-in dashboard.
  f.bridge.pageUrl = "https://app.test/dashboard";
  f.bridge.pageTitle = "Dashboard After Human Login";
  await s.send({
    type: "input",
    seq: 1,
    frameId: s.frame().frameId,
    action: { action: "click_at", x: 100, y: 100 },
  });
  assert.equal((await s.wait("input_result", (m) => m.seq === 1)).status, "executed");

  // Human clicks "退出操作".
  await s.send({ type: "mode", mode: "view" });
  await s.wait("mode", (m) => m.mode === "view");

  // AI resumes automatically with needs_review + fresh dashboard view, without replaying the interrupted act.
  const aiResult = await aiPromise;
  assert.equal(aiResult.status, "needs_review");
  assert.equal(aiResult.reason, "human_takeover");
  assert.equal(aiResult.interruptedByHuman, true);
  assert.equal(aiResult.pausedByHuman, true);
  assert.equal(aiResult.url, "https://app.test/dashboard");
  assert.equal(aiResult.title, "Dashboard After Human Login");
  assert.equal(f.bridge.actCalls.length, 1, "interrupted act must NOT be replayed after human exits");
  assert.ok(Array.isArray(aiResult.images) && aiResult.images.length > 0, "fresh post-human screenshot must be attached");
});

test("AI browser_act called while human holds control waits until release and returns fresh view without running stale click", async () => {
  const f = await createRealChromeFixture();
  const s = await f.openFor("owner-cookie", "C1");
  await s.wait("frame");

  // Human claims control first.
  await s.send({ type: "mode", mode: "control" });
  await s.wait("mode", (m) => m.mode === "control");

  // AI tries to act while human holds control.
  const aiPromise = f.chrome.execute(f.aiSession, process.cwd(), {
    operation: "browser_act",
    tab: "C1",
    steps: [{ op: "click", id: 1 }],
  });

  // Human receives notification that AI tried to operate and is paused waiting.
  await s.wait("mode", (m) => m.mode === "control" && String(m.reason || "").includes("AI 尝试操作此页面"));
  assert.equal(f.bridge.actCalls.length, 0, "AI act must NOT hit Chrome while human controls");

  // Unrelated AI session operating tab C2 runs immediately without being blocked by C1.
  const otherResult = await f.chrome.execute(f.aiOther, process.cwd(), {
    operation: "browser_view",
    tab: "C2",
  });
  assert.equal(otherResult.tab, "C2");

  // Human finishes and exits control.
  f.bridge.pageUrl = "https://app.test/after-manual";
  f.bridge.pageTitle = "After Manual";
  await s.send({ type: "mode", mode: "view" });
  await s.wait("mode", (m) => m.mode === "view");

  const aiResult = await aiPromise;
  assert.equal(aiResult.status, "not_executed");
  assert.equal(aiResult.executed, false);
  assert.equal(aiResult.pausedByHuman, true);
  assert.equal(aiResult.url, "https://app.test/after-manual");
  assert.equal(f.bridge.actCalls.length, 0, "stale act queued during human control must NOT execute");

  // Once AI has received the fresh view, its subsequent act runs normally.
  const followUp = await f.chrome.execute(f.aiSession, process.cwd(), {
    operation: "browser_act",
    tab: "C1",
    steps: [{ op: "click", id: 1 }],
  });
  assert.equal(followUp.ok, true);
  assert.equal(f.bridge.actCalls.length, 1);
});

test("AI emitting a stale browser_act after human already operated and exited gets fresh view first", async () => {
  const f = await createRealChromeFixture();
  const s = await f.openFor("owner-cookie", "C1");
  await s.wait("frame");

  // AI observes C1 before human acts.
  await f.chrome.execute(f.aiSession, process.cwd(), { operation: "browser_view", tab: "C1" });

  // While AI is "thinking", human takes control, clicks, and exits control.
  await s.send({ type: "mode", mode: "control" });
  await s.wait("mode", (m) => m.mode === "control");
  f.bridge.pageUrl = "https://app.test/step-2";
  f.bridge.pageTitle = "Step 2";
  await s.send({
    type: "input",
    seq: 1,
    frameId: s.frame().frameId,
    action: { action: "click_at", x: 50, y: 50 },
  });
  assert.equal((await s.wait("input_result", (m) => m.seq === 1)).status, "executed");
  await s.send({ type: "mode", mode: "view" });
  await s.wait("mode", (m) => m.mode === "view");

  // Now AI finishes thinking and tries to click based on pre-human observation.
  const staleRes = await f.chrome.execute(f.aiSession, process.cwd(), {
    operation: "browser_act",
    tab: "C1",
    steps: [{ op: "click", id: 1 }],
  });
  assert.equal(staleRes.status, "not_executed");
  assert.equal(staleRes.reason, "human_takeover");
  assert.equal(staleRes.url, "https://app.test/step-2");
  assert.equal(f.bridge.actCalls.length, 0, "stale pre-human click must not execute");

  // Next AI act after receiving the updated view executes cleanly.
  const freshAct = await f.chrome.execute(f.aiSession, process.cwd(), {
    operation: "browser_act",
    tab: "C1",
    steps: [{ op: "click", id: 1 }],
  });
  assert.equal(freshAct.ok, true);
  assert.equal(f.bridge.actCalls.length, 1);
});

test("read-only AI browser_view pauses during human control and completes on fresh page afterwards", async () => {
  const f = await createRealChromeFixture();
  const s = await f.openFor("owner-cookie", "C1");
  await s.wait("frame");

  await s.send({ type: "mode", mode: "control" });
  await s.wait("mode", (m) => m.mode === "control");

  const viewPromise = f.chrome.execute(f.aiSession, process.cwd(), {
    operation: "browser_view",
    tab: "C1",
  });
  await sleep(30);
  assert.equal(f.bridge.viewCalls.length, 0, "browser_view waits while human holds control");

  f.bridge.pageUrl = "https://app.test/fresh-view";
  f.bridge.pageTitle = "Fresh View";
  await s.send({ type: "mode", mode: "view" });
  await s.wait("mode", (m) => m.mode === "view");

  const viewRes = await viewPromise;
  assert.equal(viewRes.pausedByHuman, true);
  assert.equal(viewRes.url, "https://app.test/fresh-view");
  assert.equal(f.bridge.viewCalls.length, 1);
});

test("aborting AI task signal while paused waiting for human exits immediately without leaking", async () => {
  const f = await createRealChromeFixture();
  const s = await f.openFor("owner-cookie", "C1");
  await s.wait("frame");

  await s.send({ type: "mode", mode: "control" });
  await s.wait("mode", (m) => m.mode === "control");

  const taskAbort = new AbortController();
  const aiPromise = f.chrome.execute(
    f.aiSession,
    process.cwd(),
    { operation: "browser_act", tab: "C1", steps: [{ op: "click", id: 1 }] },
    taskAbort.signal,
  );
  await sleep(25);
  taskAbort.abort(Error("Task stopped by user"));
  await assert.rejects(aiPromise, /Task stopped by user/);
  assert.equal(f.chrome.isHumanControlling("C1"), true, "human still retains control");
});
