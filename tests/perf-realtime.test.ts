import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import fs from "node:fs";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import sharp from "sharp";
import { Auth, type Principal } from "../server/core/auth";
import { BrowserLive, jpegDimensions } from "../server/core/browser-live";
import type { Chrome } from "../server/core/chrome";
import { ClientSockets } from "../server/core/client-socket";
import { LocalAgents } from "../server/core/local-agent";
import { EventsSocket } from "../server/core/events-socket";
import { SseChannel, sseFrame, wire, type Request as LiveRequest, type Sink } from "../server/core/sse";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Store } from "../server/core/store";
import {
  PersistentPresenceWorker,
  closeWindowsPresenceWorker,
  resetWindowsShellCache,
  systemPresence,
  windowsShell,
} from "../server/core/presence";
import {
  MIN_BYTES,
  applyCompression,
  isCompressiblePreviewMime,
  default as compressPlugin,
} from "../server/plugins/compress";
import { createSpaHandler, etagMatches } from "../server/routes/[...]";
import { Mutex, sleep, type Obj } from "../server/core/util";

const cleanup: (() => any)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

function makeLane(onFrame?: (value: Obj) => void) {
  const messages: Obj[] = [];
  const raw: string[] = [];
  const state = { ended: 0, buffered: 0, close: undefined as (() => void) | undefined };
  const sink: Sink = {
    write(chunk) {
      raw.push(chunk);
      for (const block of chunk.split("\n\n")) {
        if (!block.startsWith("data: ")) continue;
        const value = JSON.parse(block.slice("data: ".length));
        messages.push(value);
        if (value.type === "frame") onFrame?.(value);
      }
      return true;
    },
    end() { state.ended++; },
    buffered: () => state.buffered,
    onclose(fn) { state.close = fn; },
  };
  return { sink, messages, raw, state };
}

function makeMockEvent(opts: {
  path: string;
  method?: string;
  headers?: Record<string, string>;
  statusCode?: number;
  responseHeaders?: Record<string, string>;
}) {
  const resHeaders = new Map<string, string | string[]>();
  for (const [k, v] of Object.entries(opts.responseHeaders || {})) {
    resHeaders.set(k.toLowerCase(), v);
  }
  const reqHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(opts.headers || {})) {
    reqHeaders[k.toLowerCase()] = v;
  }
  let endedBody: any = undefined;
  let ended = false;
  const res: any = {
    statusCode: opts.statusCode ?? 200,
    statusMessage: "",
    headersSent: false,
    destroyed: false,
    getHeader(name: string) { return resHeaders.get(name.toLowerCase()); },
    setHeader(name: string, value: string | string[]) { resHeaders.set(name.toLowerCase(), value); },
    removeHeader(name: string) { resHeaders.delete(name.toLowerCase()); },
    write() { return true; },
    end(chunk?: any, _enc?: any, cb?: any) {
      ended = true;
      res.headersSent = true;
      endedBody = chunk;
      if (typeof _enc === "function") _enc();
      else if (typeof cb === "function") cb();
      return res;
    },
  };
  const event: any = {
    path: opts.path,
    method: opts.method ?? "GET",
    node: {
      req: {
        url: opts.path,
        method: opts.method ?? "GET",
        headers: { host: "localhost", ...reqHeaders },
        socket: {},
      },
      res,
    },
  };
  return { event, res, resHeaders, get endedBody() { return endedBody; }, get ended() { return ended; } };
}

// ============================================================================
// 1. BrowserLive (#6 P0-4)
// ============================================================================
test("BrowserLive: single resolveHash in ticket, 20s valid/canUse cache, tab enum once, JPEG passthrough vs sharp resize", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);

  const smallJpeg = await sharp({
    create: { width: 1280, height: 720, channels: 3, background: "#336699" },
  }).jpeg({ quality: 70 }).toBuffer();
  const largeJpeg = await sharp({
    create: { width: 2000, height: 1400, channels: 3, background: "#993333" },
  }).jpeg({ quality: 70 }).toBuffer();

  assert.deepEqual(jpegDimensions(smallJpeg), { width: 1280, height: 720 });
  assert.deepEqual(jpegDimensions(largeJpeg), { width: 2000, height: 1400 });
  assert.equal(jpegDimensions(Buffer.from("not-a-jpeg")), undefined);

  let currentShot = smallJpeg;
  let resolveCount = 0;
  let canUseCount = 0;
  let tabsCount = 0;
  const events = new EventEmitter();
  const principal: Principal = {
    hash: "live-hash",
    csrf: "csrf",
    expiresAt: now + 600_000,
    user: { id: "admin", username: "admin", role: "admin", disabled: false, createdAt: now, lastLogin: now },
  };
  const auth = {
    events,
    resolveHash: async (hash: string) => {
      resolveCount++;
      return hash === principal.hash ? principal : undefined;
    },
    authenticate: async (token: string) => (token === "tok" ? principal : undefined),
  } as unknown as Auth;

  const state = {
    stamp: "s1",
    viewport: "[1,0,0]",
    document: "doc",
    focus: { identity: 1, editable: true },
    width: 1280,
    height: 720,
    url: "https://example.test/",
    title: "Live Perf",
  };
  const tabGates = new Map<string, Mutex>();
  let shotCounter = 0;
  let injectTransientError = false;
  const chrome = {
    gate: new Mutex(),
    tabGate(tag: string) {
      let g = tabGates.get(tag);
      if (!g) tabGates.set(tag, (g = new Mutex()));
      return g;
    },
    observations: new Map(),
    bridge: {
      status: () => ({ connected: true }),
      request: async (op: string) => {
        if (op === "tabs") tabsCount++;
        return { tabs: [{ tag: "C1", controllable: true, url: state.url }] };
      },
    },
    observe: async () => ({
      tabTag: "C1",
      frames: [{ id: "root", context: 1 }],
      pages: [{ ...state }],
      images: [],
      captured: now,
    }),
    evaluate: async () => structuredClone(state),
    frameFocused: async () => false,
    cdp: async (_tag: string, method: string) => {
      if (method === "Page.captureScreenshot") {
        if (injectTransientError) {
          injectTransientError = false;
          throw Error("Unable to capture screenshot");
        }
        shotCounter++;
        return { data: currentShot.toString("base64") };
      }
      return {};
    },
  } as unknown as Chrome;

  const hub = new BrowserLive(chrome, auth, async (p) => {
    canUseCount++;
    return p.user.role === "admin";
  });
  cleanup.push(() => hub.close());

  // ticket() must call resolveHash ONCE (previously called twice).
  const { ticket } = await hub.ticket(principal, "C1");
  assert.equal(resolveCount, 1, "ticket() must call auth.resolveHash only once");
  assert.equal(canUseCount, 1, "ticket() must call canUse only once");
  assert.equal(tabsCount, 1, "ticket() verifies target tab once");

  const req: LiveRequest = {
    url: "http://localhost/api/chrome/live?ticket=" + ticket,
    headers: new Headers({ origin: "http://localhost", cookie: "vega_session=tok" }),
  };
  const { principal: who, ticket: granted } = await hub.authorize(req, true);
  const channel = hub.channels.create(who.hash, {
    lanes: 2,
    ongone: () => void hub.sessions.get(channel.id)?.close(1000, "closed"),
  });
  const lane = makeLane((frame) => {
    queueMicrotask(() => {
      void hub.messageByChannel(channel.id, who, { type: "frame_ack", frameId: frame.frameId }, true);
    });
  });
  channel.attach(0, lane.sink);
  const socket = wire(channel, req);

  // Reset counters right before opening live session.
  resolveCount = 0;
  canUseCount = 0;
  tabsCount = 0;
  await hub.open(socket, who, granted.tabTag);

  // Wait for at least 4 frames (~350ms).
  for (let i = 0; i < 200 && lane.messages.filter((m) => m.type === "frame").length < 4; i++) {
    await sleep(10);
  }
  const frames = lane.messages.filter((m) => m.type === "frame");
  assert(frames.length >= 4, `expected >=4 frames, got ${frames.length}`);

  // 1) Small JPEG (<=1568x1200) must pass through verbatim without sharp re-encoding.
  assert.equal(frames[0].width, 1280);
  assert.equal(frames[0].height, 720);
  assert.equal(frames[0].data, smallJpeg.toString("base64"), "in-bounds CDP JPEG should pass through unchanged");

  // 2) Within 20s TTL: run() + multiple verified frame_ack POSTs should hit resolveHash/canUse at most ONCE!
  assert.equal(resolveCount, 1, `expected 1 resolveHash within 20s window, got ${resolveCount}`);
  assert.equal(canUseCount, 1, `expected 1 canUse within 20s window, got ${canUseCount}`);

  // 3) capture() should have enumerated tabs ONLY on the first frame, not on frames 2..4!
  assert.equal(tabsCount, 1, `expected 1 tabs RPC across ${frames.length} frames, got ${tabsCount}`);

  // 4) Oversized JPEG (>1568x1200) must still be resized by sharp within bounds.
  currentShot = largeJpeg;
  const mark = lane.messages.length;
  for (let i = 0; i < 200 && !lane.messages.slice(mark).some((m) => m.type === "frame" && m.data); i++) {
    await sleep(10);
  }
  const resized = lane.messages.slice(mark).find((m) => m.type === "frame" && m.data)!;
  assert(resized, "expected resized frame");
  assert(resized.width <= 1568 && resized.height <= 1200, `resized frame out of bounds: ${resized.width}x${resized.height}`);
  assert.notEqual(resized.data, largeJpeg.toString("base64"), "oversized JPEG must be resized");

  // 5) On capture error, targetVerified resets so the next capture re-enumerates tabs once.
  injectTransientError = true;
  const tabsBeforeErr = tabsCount;
  for (let i = 0; i < 200 && tabsCount === tabsBeforeErr; i++) await sleep(10);
  assert.equal(tabsCount, tabsBeforeErr + 1, "capture error should trigger one tab re-enumeration");

  // 6) Advancing time past 20s triggers one re-validation check.
  const before20s = resolveCount;
  now += 20_001;
  for (let i = 0; i < 100 && resolveCount === before20s; i++) await sleep(15);
  assert.equal(resolveCount, before20s + 1, "should re-check resolveHash after 20s TTL");

  // 7) Logout event immediately closes live session even within the 20s cache window.
  events.emit("logout", principal.hash);
  await sleep(20);
  assert.equal(hub.sessions.size, 0, "logout event must close session immediately");
  assert(lane.messages.some((m) => m.type === "closed" && m.code === 4401));
});

// ============================================================================
// 2. Auth & ClientSockets hot-path caching (#6 P1-7)
// ============================================================================
test("Auth.resolveHash caches within TTL, coalesces concurrent reads, and invalidates immediately on logout/revoke/update", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const store = await Store.open(":memory:");
  cleanup.push(() => store.close());
  const auth = new Auth(store, "perf-auth-setup-token");
  const admin = await auth.setup({
    setupToken: "perf-auth-setup-token",
    username: "admin",
    password: "a-very-strong-password-1",
  });
  const secondLogin = await auth.login({ username: "admin", password: "a-very-strong-password-1" });
  const otherUser = await auth.add({ username: "bob", password: "a-very-strong-password-2", role: "operator" });
  const bobLogin = await auth.issue(otherUser);

  let dbReads = 0;
  const origOne = store.one.bind(store);
  store.one = ((sql: string, ...params: unknown[]) => {
    if (sql.includes("FROM web_sessions")) dbReads++;
    return origOne(sql, ...params);
  }) as typeof store.one;

  // 10 concurrent + 10 sequential calls for same hash -> 1 DB read total.
  const concurrent = await Promise.all(Array.from({ length: 10 }, () => auth.resolveHash(admin.principal.hash)));
  assert.equal(concurrent.length, 10);
  assert(concurrent.every((p) => p?.user.id === admin.principal.user.id));
  for (let i = 0; i < 10; i++) {
    const p = await auth.resolveHash(admin.principal.hash);
    assert.equal(p?.user.username, "admin");
  }
  assert.equal(dbReads, 1, "concurrent + repeated resolveHash within TTL must hit DB once");

  // Mutating returned principal must not poison cache.
  const copy = (await auth.resolveHash(admin.principal.hash))!;
  copy.user.role = "viewer";
  assert.equal((await auth.resolveHash(admin.principal.hash))?.user.role, "admin");
  assert.equal(dbReads, 1);

  // Warm secondLogin and bobLogin caches too.
  await auth.resolveHash(secondLogin.principal.hash);
  await auth.resolveHash(bobLogin.principal.hash);
  assert.equal(dbReads, 3);

  // logout(admin.hash) invalidates ONLY admin.hash; secondLogin and bobLogin stay cached.
  await auth.logout(admin.principal.hash);
  assert.equal(await auth.resolveHash(admin.principal.hash), undefined);
  assert.equal(dbReads, 4, "logged-out hash must bypass cache and query DB");
  assert.equal((await auth.resolveHash(secondLogin.principal.hash))?.user.id, admin.principal.user.id);
  assert.equal((await auth.resolveHash(bobLogin.principal.hash))?.user.id, otherUser.id);
  assert.equal(dbReads, 4, "unrelated sessions must remain cached after single-session logout");

  // revoke / update(bob) invalidates bob immediately while admin's secondLogin stays cached.
  await auth.update(otherUser.id, { role: "viewer" });
  assert.equal(await auth.resolveHash(bobLogin.principal.hash), undefined);
  assert.equal((await auth.resolveHash(secondLogin.principal.hash))?.user.id, admin.principal.user.id);
  const readsBeforeExpire = dbReads;

  // Advancing past 8s TTL triggers fresh DB read.
  now += 9000;
  assert.equal((await auth.resolveHash(secondLogin.principal.hash))?.user.id, admin.principal.user.id);
  assert.equal(dbReads, readsBeforeExpire + 1, "TTL expiry must re-query DB");
});

test("ClientSockets.valid caches within TTL and invalidates immediately on revoke or user update", async (t) => {
  const prevMin = process.env.VEGA_MIN_CLIENT_VERSION;
  process.env.VEGA_MIN_CLIENT_VERSION = "";
  cleanup.push(() => {
    if (prevMin === undefined) delete process.env.VEGA_MIN_CLIENT_VERSION;
    else process.env.VEGA_MIN_CLIENT_VERSION = prevMin;
  });

  const store = await Store.open(":memory:");
  const auth = new Auth(store, "client-cache-setup-token");
  const hub = new LocalAgents();
  const sockets = new ClientSockets(store, auth, hub, () => false);
  cleanup.push(async () => {
    sockets.closeAll();
    hub.close();
    await store.close();
  });

  const login = await auth.setup({
    setupToken: "client-cache-setup-token",
    username: "admin",
    password: "a-very-strong-client-password",
  });
  const details = {
    clientId: "a".repeat(32),
    instance: "b".repeat(32),
    name: "TestPC",
    cwd: "C:\\work",
    platform: "windows",
  };
  const ticket = hub.ticket(login.principal, details.instance).ticket;
  const paired = await sockets.pair({ ticket, clientId: details.clientId });
  const sent: any[] = [];
  const closed: [number, string][] = [];
  const sock = {
    id: "dev-1",
    request: {
      url: "http://localhost/api/local-agent/socket",
      headers: new Headers({ authorization: "Bearer " + paired.deviceToken }),
    },
    send: (v: unknown) => sent.push(v),
    close: (code: number, reason: string) => closed.push([code, reason]),
    buffered: 0,
  };

  let tokenReads = 0;
  let userReads = 0;
  const origObject = store.object.bind(store);
  const origUser = auth.user.bind(auth);
  store.object = (async (kind: string, id: string) => {
    if (kind === "client-token") tokenReads++;
    return origObject(kind, id);
  }) as typeof store.object;
  auth.user = (async (id: string) => {
    userReads++;
    return origUser(id);
  }) as typeof auth.user;

  await sockets.open(sock);
  await sockets.message(sock.id, { type: "hello", ...details });
  for (let i = 0; i < 10; i++) {
    await sockets.message(sock.id, { type: "ping" });
  }
  assert.equal(sent.filter((m) => m.type === "pong").length, 10);
  // First open/authorize queried DB once; hello + 10 pings must all hit the valid() cache!
  assert.equal(userReads, 1, `expected 1 auth.user query across open+hello+10 pings, got ${userReads}`);
  assert(tokenReads <= 2, `expected <=2 client-token reads (initial record+valid), got ${tokenReads}`);

  // Revoke invalidates immediately.
  await sockets.revoke(login.principal.user.id, details.clientId);
  assert.equal(closed.length, 1);
  await assert.rejects(() => sockets.authorize(sock.request), /invalid or revoked/i);
});

// ============================================================================
// 3. SSE broadcast optimization + in-place subscribe (#6 P1-6, P1-7)
// ============================================================================
test("EventsSocket.publish serializes once across N channels, beat deduplicates hashes, and subscribeByChannel updates in-place with permission checks", async (t) => {
  const principals: Record<string, Principal> = {
    alice: {
      hash: "hash-alice",
      csrf: "csrf-a",
      expiresAt: Date.now() + 60_000,
      user: { id: "u-alice", username: "alice", role: "operator", disabled: false, createdAt: 0, lastLogin: 0 },
    },
    bob: {
      hash: "hash-bob",
      csrf: "csrf-b",
      expiresAt: Date.now() + 60_000,
      user: { id: "u-bob", username: "bob", role: "operator", disabled: false, createdAt: 0, lastLogin: 0 },
    },
  };
  let resolveCalls = 0;
  let inFlightResolves = 0;
  let maxConcurrentResolves = 0;
  const auth = {
    events: new EventEmitter(),
    resolveHash: async (hash: string) => {
      resolveCalls++;
      inFlightResolves++;
      maxConcurrentResolves = Math.max(maxConcurrentResolves, inFlightResolves);
      await sleep(10);
      inFlightResolves--;
      return Object.values(principals).find((p) => p.hash === hash);
    },
    authenticate: async (tok: string) => principals[tok],
  } as unknown as Auth;

  const engine = { events: new EventEmitter() };
  const allow = async (user: Principal["user"], event: Obj) => {
    if (event.public === true) return true;
    if (event.session === "sess-alice-1" || event.session === "sess-alice-2") return user.id === "u-alice";
    if (event.session === "sess-bob-1") return user.id === "u-bob";
    return false;
  };
  const hub = new EventsSocket(engine as any, auth, allow, { heartbeatMs: 3600_000, coalesceMs: 5, perUser: 10 });
  cleanup.push(() => hub.closeAll());

  const openClient = async (who: Principal, query = "") => {
    const channel = hub.channels.create(who.hash, { lanes: 2, ongone: () => hub.close(channel.id) });
    const lane = makeLane();
    channel.attach(0, lane.sink);
    const req: LiveRequest = {
      url: "http://local/api/events" + query,
      headers: new Headers({ origin: "http://local" }),
    };
    const socket = wire(channel, req);
    await hub.open(socket, who);
    return { channel, lane, socket };
  };

  // Open 4 tabs for Alice + 2 tabs for Bob = 6 live connections across 2 unique hashes.
  const clients = await Promise.all([
    openClient(principals.alice, "?sessions=sess-alice-1"),
    openClient(principals.alice),
    openClient(principals.alice),
    openClient(principals.alice),
    openClient(principals.bob, "?sessions=sess-bob-1"),
    openClient(principals.bob),
  ]);
  await sleep(20);

  // A) Publish broadcast to all 6 clients must JSON.stringify the event payload ONLY ONCE.
  let broadcastStringifies = 0;
  const origStringify = JSON.stringify;
  t.mock.method(JSON, "stringify", ((value: any, ...rest: any[]) => {
    if (value && typeof value === "object" && value.type === "broadcast_perf") {
      broadcastStringifies++;
    }
    return (origStringify as any)(value, ...rest);
  }) as typeof JSON.stringify);

  engine.events.emit("event", { type: "broadcast_perf", public: true, payload: "hello-fanout" });
  await sleep(30);
  for (const c of clients) {
    assert(c.lane.messages.some((m) => m.type === "broadcast_perf"), "every client must receive broadcast");
  }
  assert.equal(broadcastStringifies, 1, `expected exactly 1 JSON.stringify for 6-way fan-out, got ${broadcastStringifies}`);

  // Direct SseChannel pre-serialized frame test.
  const rawCh = new SseChannel({ lanes: 1 });
  const rawLane = makeLane();
  rawCh.attach(0, rawLane.sink);
  const pre = sseFrame({ type: "pre_serialized", ok: true });
  rawCh.controlFrame(pre);
  assert.deepEqual(rawLane.messages, [{ type: "pre_serialized", ok: true }]);
  assert.equal(rawLane.raw[0], pre);
  rawCh.close(1000, "done");

  // B) beat() must deduplicate by unique hash (2 calls instead of 6) and run concurrently.
  resolveCalls = 0;
  maxConcurrentResolves = 0;
  let hbStringifies = 0;
  t.mock.method(JSON, "stringify", ((value: any, ...rest: any[]) => {
    if (value && typeof value === "object" && value.type === "heartbeat") hbStringifies++;
    return (origStringify as any)(value, ...rest);
  }) as typeof JSON.stringify);

  await hub.beat();
  assert.equal(resolveCalls, 2, `beat() must deduplicate 6 connections into 2 unique hash checks, got ${resolveCalls}`);
  assert.equal(maxConcurrentResolves, 2, "beat() must validate unique hashes concurrently");
  assert.equal(hbStringifies, 1, "beat() must serialize heartbeat frame once across all clients");
  for (const c of clients) {
    assert.equal(c.lane.messages.at(-1)?.type, "heartbeat");
  }

  // C) In-place subscribeByChannel(): 0 reconnects, ownership check, per-session permission filter.
  const aliceTab = clients[0];
  // Foreign user attempting to update Alice's channel -> 403.
  await assert.rejects(
    () => hub.subscribeByChannel(aliceTab.channel.id, principals.bob, ["sess-bob-1"]),
    { statusCode: 403 },
  );
  // Unknown channel -> 404.
  await assert.rejects(
    () => hub.subscribeByChannel("nonexistent-channel-id", principals.alice, ["sess-alice-1"]),
    { statusCode: 404 },
  );
  // Invalid session id format -> 400.
  await assert.rejects(
    () => hub.subscribeByChannel(aliceTab.channel.id, principals.alice, ["bad session id!"]),
    { statusCode: 400 },
  );
  // Alice subscribes to sess-alice-2 + tries to sneak in Bob's sess-bob-1 + duplicate sess-alice-2.
  const accepted = await hub.subscribeByChannel(
    aliceTab.channel.id,
    principals.alice,
    ["sess-alice-2", "sess-bob-1", "sess-alice-2"],
  );
  assert.deepEqual(accepted, ["sess-alice-2"], "unauthorized sessions must be filtered out and duplicates collapsed");
  assert.equal(aliceTab.channel.open, true, "in-place subscribe must keep SSE channel open with 0 reconnects");

  // Verify token streams now follow sess-alice-2 and NOT sess-alice-1 or sess-bob-1.
  engine.events.emit("event", { type: "text_delta", session: "sess-alice-1", data: "old-session" });
  engine.events.emit("event", { type: "text_delta", session: "sess-alice-2", data: "new-session" });
  engine.events.emit("event", { type: "text_delta", session: "sess-bob-1", data: "foreign-session" });
  await sleep(30);
  const aliceDeltas = aliceTab.lane.messages.filter((m) => m.type === "text_delta");
  assert.deepEqual(aliceDeltas.map((d) => [d.session, d.data]), [["sess-alice-2", "new-session"]]);

  // Empty array clears all subscriptions cleanly.
  assert.deepEqual(await hub.subscribeByChannel(aliceTab.channel.id, principals.alice, []), []);
});

// ============================================================================
// 4. Catalog model directory (#6 P0-1)
// ============================================================================
test("Catalog: list() runs providers concurrently, models() checks 60s memory cache before DB, codebuddy uses SWR without blocking", async () => {
  const store = await Store.open(":memory:");
  cleanup.push(() => store.close());

  let codebuddyHits = 0;
  let codebuddyVersion = "v1";
  let codebuddyDelayMs = 0;
  let openaiDelayMs = 120;
  const server = createServer(async (req, res) => {
    if (req.url === "/v3/config") {
      codebuddyHits++;
      if (codebuddyDelayMs) await sleep(codebuddyDelayMs);
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          code: 0,
          data: {
            models: [{ id: `cb-${codebuddyVersion}`, name: `CB ${codebuddyVersion}` }],
            agents: [{ name: "cli", models: [`cb-${codebuddyVersion}`] }],
          },
        }),
      );
      return;
    }
    if (req.url?.endsWith("/models")) {
      await sleep(openaiDelayMs);
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ data: [{ id: "m-" + (req.headers["x-tag"] || "1"), name: "M" }] }));
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((yes) => server.listen(0, "127.0.0.1", yes));
  cleanup.push(
    () =>
      new Promise<void>((yes) => {
        server.closeAllConnections();
        server.close(() => yes());
      }),
  );
  const baseURL = `http://127.0.0.1:${(server.address() as any).port}`;

  const catalog = new Catalog(store, new Subscriptions(store, ""));

  // A) Catalog.list() must run 3 slow providers concurrently (~120ms, not 360ms+) and preserve order.
  const t0 = performance.now();
  const rows = await catalog.list({
    model: "p1/m-1",
    provider: {
      p1: { api: "openai-completions", options: { baseURL, apiKey: "k1", headers: { "x-tag": "1" } }, models: {} },
      p2: { api: "openai-completions", options: { baseURL, apiKey: "k2", headers: { "x-tag": "2" } }, models: {} },
      p3: { api: "openai-completions", options: { baseURL, apiKey: "k3", headers: { "x-tag": "3" } }, models: {} },
    },
  });
  const elapsed = performance.now() - t0;
  assert.deepEqual(rows.map((r) => r.id), ["p1/m-1", "p2/m-2", "p3/m-3"]);
  assert(elapsed < 300, `Catalog.list() should run 3 x 120ms providers concurrently, took ${Math.round(elapsed)}ms`);

  // B) Memory cache hit (< 60s) must NOT query DB model-cache at all.
  let modelCacheDbReads = 0;
  const origObject = store.object.bind(store);
  store.object = (async (kind: string, id: string) => {
    if (kind === "model-cache") modelCacheDbReads++;
    return origObject(kind, id);
  }) as typeof store.object;

  const p1 = await catalog.provider(
    { api: "openai-completions", options: { baseURL, apiKey: "k1", headers: { "x-tag": "1" } }, models: {} },
    { model: "p1/m-1", provider: {} },
  );
  await catalog.models(p1, false);
  assert.equal(modelCacheDbReads, 0, "fresh 60s memory cache hit must skip DB model-cache query");

  // C) codebuddy persistent cache + stale-while-revalidate background refresh.
  const cbProvider = {
    api: "codebuddy",
    options: { baseURL, apiKey: "cb-key", codebuddySource: "codebuddy" },
  };
  const firstCb = await catalog.models(cbProvider, false);
  assert(firstCb.models["cb-v1"]);
  assert.equal(codebuddyHits, 1);

  // Simulate restart + >60s old persisted cache + slow upstream (300ms): must return stale immediately!
  const id = catalog.identity(cbProvider);
  const persisted = await origObject("model-cache", id);
  await store.save("model-cache", id, { ...persisted, at: Date.now() - 120_000 });
  codebuddyVersion = "v2";
  codebuddyDelayMs = 250;

  const restartedCatalog = new Catalog(store, new Subscriptions(store, ""));
  const t1 = performance.now();
  const swr = await restartedCatalog.models(cbProvider, false);
  const swrMs = performance.now() - t1;
  assert(swr.models["cb-v1"], "SWR must return persisted v1 immediately");
  assert(swrMs < 150, `SWR must not block on 250ms upstream refresh (took ${Math.round(swrMs)}ms)`);

  // Wait for background refresh to finish and verify cache updated to v2.
  for (let i = 0; i < 40 && !restartedCatalog.cache.get(id)?.models?.["cb-v2"]; i++) {
    await sleep(25);
  }
  assert(restartedCatalog.cache.get(id)?.models?.["cb-v2"], "background refresh must populate v2 into cache");
  assert.equal(codebuddyHits, 2);

});

// ============================================================================
// 5. Compression & SPA fallback (#6 P1-8)
// ============================================================================
test("compress.ts avoids double JSON.stringify on small API responses and compresses /preview/** text assets", async () => {
  // Small API response (< MIN_BYTES): serialize ONCE and reuse string in response.body.
  let toJsonCalls = 0;
  const smallBody = {
    ok: true,
    value: {
      toJSON() {
        toJsonCalls++;
        return "small";
      },
    },
  };
  const small = makeMockEvent({ path: "/api/ping", headers: { "accept-encoding": "br, gzip" } });
  const smallResp: { body?: unknown } = { body: smallBody };
  await applyCompression(small.event, smallResp);
  assert.equal(toJsonCalls, 1, "small API JSON must be stringified once");
  assert.equal(typeof smallResp.body, "string", "small API response.body must reuse serialized JSON string");
  assert.equal(smallResp.body, '{"ok":true,"value":"small"}');
  assert.equal(small.resHeaders.get("content-type"), "application/json; charset=utf-8");
  assert.equal(small.resHeaders.get("content-encoding"), undefined);

  // Large API response (>= MIN_BYTES): Brotli compressed.
  const largeObj = { items: Array.from({ length: 120 }, (_, i) => ({ id: i, text: "hello world payload" })) };
  const large = makeMockEvent({ path: "/api/sessions/1", headers: { "accept-encoding": "br, gzip" } });
  const largeResp: { body?: unknown } = { body: largeObj };
  await applyCompression(large.event, largeResp);
  assert(Buffer.isBuffer(largeResp.body));
  assert.equal(large.resHeaders.get("content-encoding"), "br");
  assert.equal(large.resHeaders.get("vary"), "Accept-Encoding");
  assert.deepEqual(JSON.parse(brotliDecompressSync(largeResp.body as Buffer).toString("utf8")), largeObj);

  // Preview MIME helper checks.
  assert.equal(isCompressiblePreviewMime("text/html; charset=utf-8", "/preview/pv-1/index.html"), true);
  assert.equal(isCompressiblePreviewMime("application/javascript", "/preview/pv-1/app.js"), true);
  assert.equal(isCompressiblePreviewMime("text/css; charset=utf-8", "/preview/pv-1/styles.css"), true);
  assert.equal(isCompressiblePreviewMime("application/json", "/preview/pv-1/data.json"), true);
  assert.equal(isCompressiblePreviewMime("image/svg+xml", "/preview/pv-1/icon.svg"), true);
  assert.equal(isCompressiblePreviewMime("image/png", "/preview/pv-1/pic.png"), false);

  // Preview compressible Buffer (>= MIN_BYTES) via beforeResponse.
  const htmlBuf = Buffer.from("<!doctype html><html><body>" + "<p>preview content</p>".repeat(200) + "</body></html>");
  assert(htmlBuf.byteLength >= MIN_BYTES);
  const preview = makeMockEvent({
    path: "/preview/pv-abc/_t/tok/index.html",
    headers: { "accept-encoding": "gzip" },
    responseHeaders: { "content-type": "text/html; charset=utf-8" },
  });
  const previewResp: { body?: unknown } = { body: htmlBuf };
  await applyCompression(preview.event, previewResp);
  assert(Buffer.isBuffer(previewResp.body));
  assert.equal(preview.resHeaders.get("content-encoding"), "gzip");
  assert.equal(gunzipSync(previewResp.body as Buffer).toString("utf8"), htmlBuf.toString("utf8"));

  // Preview binary PNG Buffer must NOT be compressed.
  const pngBuf = Buffer.alloc(MIN_BYTES + 512, 0x89);
  const pngEvent = makeMockEvent({
    path: "/preview/pv-abc/_t/tok/logo.png",
    headers: { "accept-encoding": "br, gzip" },
    responseHeaders: { "content-type": "image/png" },
  });
  const pngResp: { body?: unknown } = { body: pngBuf };
  await applyCompression(pngEvent.event, pngResp);
  assert.equal(pngEvent.resHeaders.get("content-encoding"), undefined);
  assert.equal(pngResp.body, pngBuf);

  // Nitro plugin request-hook res.end compression for send(event, buffer) preview responses.
  const hooks = new Map<string, (...args: any[]) => any>();
  compressPlugin({ hooks: { hook: (name: string, fn: any) => hooks.set(name, fn) } } as any);
  const sendPreview = makeMockEvent({
    path: "/preview/pv-abc/_t/tok/app.js",
    headers: { "accept-encoding": "br" },
    responseHeaders: { "content-type": "application/javascript; charset=utf-8" },
  });
  hooks.get("request")!(sendPreview.event);
  const jsBuf = Buffer.from("console.log('hello preview');\n".repeat(150));
  const endDone = new Promise<void>((yes) => sendPreview.res.end(jsBuf, yes));
  assert.equal((sendPreview.event as any)._handled, true, "async res.end compression must mark h3 event handled synchronously to prevent 204 blank responses");
  await endDone;
  assert.equal(sendPreview.resHeaders.get("content-encoding"), "br");
  assert(Buffer.isBuffer(sendPreview.endedBody));
  assert.equal(brotliDecompressSync(sendPreview.endedBody).toString("utf8"), jsBuf.toString("utf8"));
});

test("SPA fallback caches index.html + ETag, returns 304 on If-None-Match, compresses body, and 404s non-SPA paths", async () => {
  assert.equal(etagMatches('W/"abc"', 'W/"abc"'), true);
  assert.equal(etagMatches('"abc"', 'W/"abc"'), true);
  assert.equal(etagMatches('"other", W/"abc"', 'W/"abc"'), true);
  assert.equal(etagMatches("*", 'W/"abc"'), true);
  assert.equal(etagMatches('"nope"', 'W/"abc"'), false);

  let loads = 0;
  const html = "<!doctype html><html><head><title>Vega</title></head><body>" + "x".repeat(1024) + "</body></html>";
  const handler = createSpaHandler(async () => {
    loads++;
    await sleep(10);
    return html;
  });

  // Non-SPA path throws 404 without loading index.html.
  const missing = makeMockEvent({ path: "/not-a-spa-route" });
  await assert.rejects(() => handler(missing.event), { statusCode: 404 });
  assert.equal(loads, 0);

  // Concurrent first hits deduplicate into a single load.
  const first = makeMockEvent({ path: "/employees/e1", headers: { "accept-encoding": "br" } });
  const second = makeMockEvent({ path: "/groups/g1", headers: { "accept-encoding": "gzip" } });
  const [body1, body2] = await Promise.all([handler(first.event), handler(second.event)]);
  assert.equal(loads, 1, "index.html must be fetched once and cached");
  const etag = String(first.resHeaders.get("etag") || "");
  assert.match(etag, /^W\/"[A-Za-z0-9_-]+"$/);
  assert.equal(first.resHeaders.get("cache-control"), "no-cache");
  assert.equal(first.resHeaders.get("content-encoding"), "br");
  assert.equal(brotliDecompressSync(body1 as Buffer).toString("utf8"), html);
  assert.equal(second.resHeaders.get("content-encoding"), "gzip");
  assert.equal(gunzipSync(body2 as Buffer).toString("utf8"), html);

  // Matching If-None-Match returns 304 Not Modified with null body.
  const revalidated = makeMockEvent({
    path: "/settings/scenes",
    headers: { "if-none-match": etag, "accept-encoding": "br" },
  });
  const body304 = await handler(revalidated.event);
  assert.equal(revalidated.res.statusCode, 304);
  assert.equal(body304, null);
  assert.equal(revalidated.resHeaders.get("etag"), etag);
  assert.equal(loads, 1);

  // HEAD request returns empty body with headers.
  const head = makeMockEvent({ path: "/resources", method: "HEAD" });
  assert.equal(await handler(head.event), "");
  assert.equal(head.resHeaders.get("etag"), etag);
});

// ============================================================================
// 6. Windows Presence persistent process reuse (#6 P1-5)
// ============================================================================
test("windowsShell caches PATH lookup and responds to VEGA_POWERSHELL / PATH updates", (t) => {
  const prevPs = process.env.VEGA_POWERSHELL;
  const prevPath = process.env.PATH;
  cleanup.push(() => {
    if (prevPs === undefined) delete process.env.VEGA_POWERSHELL;
    else process.env.VEGA_POWERSHELL = prevPs;
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    resetWindowsShellCache();
  });

  delete process.env.VEGA_POWERSHELL;
  process.env.PATH = "C:\\fake-bin-1;C:\\fake-bin-2";
  resetWindowsShellCache();

  let existsCalls = 0;
  t.mock.method(fs, "existsSync", (p: fs.PathLike) => {
    existsCalls++;
    return String(p).toLowerCase().includes("fake-bin-2");
  });

  const first = windowsShell();
  assert(first.toLowerCase().includes("fake-bin-2") && first.toLowerCase().endsWith("pwsh.exe"));
  const callsAfterFirst = existsCalls;
  assert.equal(callsAfterFirst, 2);

  // Repeated lookups with identical PATH hit cache (0 fs.existsSync calls).
  for (let i = 0; i < 10; i++) assert.equal(windowsShell(), first);
  assert.equal(existsCalls, callsAfterFirst, "windowsShell() must cache PATH lookup");

  // Explicit VEGA_POWERSHELL env override bypasses PATH scan.
  process.env.VEGA_POWERSHELL = "C:\\custom\\pwsh.exe";
  assert.equal(windowsShell(), "C:\\custom\\pwsh.exe");
  assert.equal(existsCalls, callsAfterFirst);
});

test("PersistentPresenceWorker reuses one resident process, coalesces concurrent queries, and auto-restarts on crash", async () => {
  const workerScript = `
    const rl = require("node:readline").createInterface({ input: process.stdin });
    let count = 0;
    rl.on("line", (line) => {
      if (line === "quit") process.exit(0);
      count++;
      process.stdout.write(JSON.stringify({
        id: line,
        sampledAt: Date.now(),
        available: true,
        locked: false,
        idleMs: process.pid * 10 + count,
        source: "mock-win32"
      }) + "\\n");
    });
  `;
  const worker = new PersistentPresenceWorker({
    command: () => process.execPath,
    args: ["-e", workerScript],
    startupTimeoutMs: 4000,
    queryTimeoutMs: 2000,
    idleShutdownMs: 60_000,
  });
  cleanup.push(() => worker.close());

  const r1 = await worker.query();
  const pid1 = worker.pid;
  assert.equal(r1.available, true);
  assert.equal(r1.locked, false);
  assert.equal(r1.source, "mock-win32");
  assert.equal(worker.spawns, 1);
  assert(pid1);

  // Sequential queries reuse the exact same child process (0 extra spawns).
  const r2 = await worker.query();
  const r3 = await worker.query();
  assert.equal(worker.spawns, 1, "sequential queries must reuse single resident worker");
  assert.equal(worker.pid, pid1);
  assert.equal(r2.idleMs, pid1 * 10 + 2);
  assert.equal(r3.idleMs, pid1 * 10 + 3);

  // Concurrent queries coalesce cleanly.
  const [c1, c2] = await Promise.all([worker.query(), worker.query()]);
  assert.deepEqual(c1, c2);
  assert.equal(worker.spawns, 1);

  // Simulate unexpected crash of resident worker -> next query auto-restarts and succeeds!
  process.kill(pid1!);
  await sleep(50);
  const recovered = await worker.query();
  assert.equal(recovered.available, true);
  assert.equal(worker.spawns, 2, "crashed resident worker must auto-restart on next query");
  assert.notEqual(worker.pid, pid1);
});

test("PersistentPresenceWorker fails closed cleanly on malformed output or timeout", async () => {
  const broken = new PersistentPresenceWorker({
    command: () => process.execPath,
    args: ["-e", "process.stdin.on('data', () => process.stdout.write('{not-json\\n'));"],
    startupTimeoutMs: 2000,
    queryTimeoutMs: 1000,
  });
  cleanup.push(() => broken.close());
  await assert.rejects(() => broken.query(), /Invalid system presence JSON/);

  const hanging = new PersistentPresenceWorker({
    command: () => process.execPath,
    args: ["-e", "setInterval(() => {}, 10000);"],
    startupTimeoutMs: 250,
    queryTimeoutMs: 250,
  });
  cleanup.push(() => hanging.close());
  await assert.rejects(() => hanging.query(), /timed out/);
});

test(
  "real Windows systemPresence reuses resident PowerShell process for fast subsequent queries",
  { skip: process.platform !== "win32", timeout: 15000 },
  async () => {
    cleanup.push(() => closeWindowsPresenceWorker());
    const first = await systemPresence();
    assert.equal(first.available, true, JSON.stringify(first));
    assert.equal(first.source, "win32");
    assert.equal(typeof first.locked, "boolean");
    assert(first.idleMs >= 0);

    const t0 = performance.now();
    const second = await systemPresence();
    const third = await systemPresence();
    const warmMs = performance.now() - t0;
    assert.equal(second.available, true);
    assert.equal(third.available, true);
    assert.equal(second.source, "win32");
    assert(warmMs < 500, `two warm Windows presence queries should be fast via resident PowerShell, took ${Math.round(warmMs)}ms`);
  },
);
