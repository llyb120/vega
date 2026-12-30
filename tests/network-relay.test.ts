import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { connect, createServer, type Socket } from "node:net";
import { once } from "node:events";
import { NetworkRelay, relayRules } from "../server/core/network-relay";
import { Store } from "../server/core/store";
import { LocalAgents } from "../server/core/local-agent";
import { encodeFrame, type SendOptions, type Wire } from "../server/core/sse";

const grant = { userId: "alice", clientId: "c".repeat(32), hash: "device-hash" };
/** 隧道下行是 SSE 消息对象：一帧一个 {type:"relay", data:<base64>}，走数据车道；上行帧由 incoming() 送回。 */
function tunnel(id: string, sink?: (frame: Buffer) => void) {
  const frames: any[] = [], closed: [number, string][] = [], dataLane: boolean[] = [];
  const wire: Wire & { frames: any[]; closed: [number, string][]; dataLane: boolean[] } = {
    id, request: { url: "http://localhost/api/local-agent/relay", headers: new Headers() },
    send: (value, options?: SendOptions) => { frames.push(value); dataLane.push(!!options?.data); sink?.(Buffer.from(String((value as any)?.data || ""), "base64")); },
    close: (code: number, reason: string) => { closed.push([code, reason]); }, buffered: 0, frames, closed, dataLane,
  };
  return wire;
}
const upstream = (bytes: Uint8Array | readonly number[]) => encodeFrame(Buffer.from(bytes));
async function fixture(t: TestContext) {
  const store = await Store.open(":memory:"), hub = new LocalAgents();
  const relay = new NetworkRelay(store, hub);
  let command: (job: any) => void = () => {};
  const transport = { send: (job: any) => command(job), close() {} };
  const details = { clientId: grant.clientId, instance: "a".repeat(32), platform: "windows", cwd: "C:\\work" };
  hub.connect(grant.userId, details, transport);
  t.after(async () => { hub.close(); await relay.close(); await store.close(); });
  const offline = () => hub.disconnect(grant.userId, details.instance), online = () => hub.connect(grant.userId, details, transport);
  return { store, hub, relay, transport, details, offline, online, onCommand: (handler: (job: any) => void) => { command = handler; } };
}
function read(socket: Socket, size: number): Promise<Buffer> {
  return new Promise((yes, no) => {
    const cleanup = () => { clearTimeout(timer); socket.off("readable", poll); socket.off("close", close); };
    const close = () => { cleanup(); no(Error("Connection closed")); };
    const poll = () => { const data = socket.read(size); if (data) { cleanup(); yes(data); } };
    const timer = setTimeout(() => { cleanup(); no(Error("Read timed out")); }, 3000);
    socket.on("readable", poll).once("close", close); poll();
  });
}
async function socks(proxy: string, host: string, port: number, t: TestContext) {
  const socket = connect(Number(new URL(proxy).port), "127.0.0.1");
  socket.on("error", () => {});
  t.after(() => socket.destroy());
  await once(socket, "connect");
  // Deliberately fragmented negotiation.
  socket.write(Buffer.from([5])); socket.write(Buffer.from([1, 0]));
  assert.deepEqual(await read(socket, 2), Buffer.from([5, 0]));
  const address = Buffer.from(host), request = Buffer.alloc(7 + address.length);
  request.set([5, 1, 0, 3, address.length]); address.copy(request, 5); request.writeUInt16BE(port, request.length - 2);
  socket.write(request);
  return socket;
}

test("relay rule validation is bounded and exact", () => {
  assert.deepEqual(relayRules(["Git.Internal:443", "git.internal:0443"]), ["git.internal:443"]);
  for (const value of [null, {}, [1], ["localhost:80"], ["127.0.0.1:80"], ["x.localhost:443"], ["*.internal:443"], ["bad..test:80"], ["good.test:0"], ["good.test:+80"], ["good.test:65536"], ["https://good.test"], Array(65).fill("a.test:80")]) assert.throws(() => relayRules(value));
});

test("account policies persist offline, block conflicts and never fall back to direct or another device", async (t) => {
  const f = await fixture(t);
  await f.relay.configure(grant, ["git.internal:443"]);
  assert.equal((await f.relay.route("alice", "git.internal", 443))?.agent.clientId, grant.clientId);
  assert.equal(await f.relay.route("bob", "git.internal", 443), undefined);
  assert.equal(await f.relay.route("alice", "notgit.internal", 443), undefined);
  await assert.rejects(f.relay.route("alice", "git.internal", 80), /端口/);
  f.hub.suspend("alice", f.details.instance);
  await assert.rejects(f.relay.route("alice", "git.internal", 443), /离线/);
  const restarted = new NetworkRelay(f.store, new LocalAgents());
  await assert.rejects(restarted.route("alice", "git.internal", 443), /离线/);
  await restarted.close();
  await f.relay.configure({ ...grant, clientId: "d".repeat(32) }, ["git.internal:443"]);
  await assert.rejects(f.relay.route("alice", "git.internal", 443), /多个客户端/);
  await f.relay.configure({ ...grant, clientId: "d".repeat(32) }, []);
  await f.relay.configure(grant, []);
  assert.equal(await f.relay.route("alice", "git.internal", 443), undefined);
});

test("unmatched TCP traffic goes directly through the account proxy", async (t) => {
  const f = await fixture(t), server = createServer((s) => s.pipe(s));
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => server.close());
  const proxy = await f.relay.proxy("alice");
  assert.equal(await f.relay.proxy("alice"), proxy);
  assert.notEqual(await f.relay.proxy("bob"), proxy);
  const socket = await socks(proxy, "localhost", (server.address() as any).port, t);
  assert.equal((await read(socket, 10))[1], 0);
  socket.write("direct payload");
  assert.equal((await read(socket, 14)).toString(), "direct payload");
});

test("SOCKS routes binary streams through one authenticated device tunnel with bounded backpressure", async (t) => {
  const f = await fixture(t);
  await f.relay.configure(grant, ["git.internal:443"]);
  const outbound: Buffer[] = [];
  let peer: any, command: any;
  f.onCommand((job) => {
    command = job;
    peer = tunnel("tunnel", (frame) => outbound.push(frame));
    assert.throws(() => f.relay.open(peer, { ...grant, userId: "bob" }, job.id));
    assert.throws(() => f.relay.open(peer, { ...grant, hash: "wrong" }, job.id));
    f.relay.open(peer, grant, job.id);
    assert.throws(() => f.relay.open(tunnel("replay"), grant, job.id));
    f.relay.incoming(job.id, grant, upstream([2]));
  });
  const socket = await socks(await f.relay.proxy("alice"), "git.internal", 443, t);
  assert.equal((await read(socket, 10))[1], 0);
  assert.deepEqual(command.args, { host: "git.internal", port: 443 });
  assert(f.relay.inUse(grant.clientId));
  const payload = Buffer.alloc(70000, 171);
  socket.write(payload);
  const until = async (check: () => boolean) => { for (let i=0; i<200 && !check(); i++) await new Promise(r => setTimeout(r,5)); assert(check()); };
  await until(() => outbound.length === 1);
  assert(outbound[0].length <= (32 << 10) + 1);
  await new Promise(r => setTimeout(r,20));
  assert.equal(outbound.length, 1, "no second data frame before acknowledgement");
  const sent: Buffer[] = [];
  while (Buffer.concat(sent).length < payload.length) {
    await until(() => outbound.length > 0);
    const frame = outbound.shift()!; assert.equal(frame[0], 0); sent.push(frame.subarray(1));
    f.relay.incoming(command.id, grant, upstream([1]));
  }
  assert.deepEqual(Buffer.concat(sent), payload);
  assert(peer.dataLane.length > 0 && peer.dataLane.every(Boolean), "隧道帧走数据车道，不阻塞控制帧");
  f.relay.incoming(command.id, grant, upstream([0, 255, 0, 8]));
  assert.deepEqual(await read(socket, 3), Buffer.from([255, 0, 8]));
  await until(() => outbound.some(frame => frame.length === 1 && frame[0] === 1));
  const closed = once(socket, "close");
  f.relay.disconnect("alice", grant.clientId, f.transport);
  await closed;
  assert(!f.relay.inUse(grant.clientId));
  assert.throws(() => f.relay.open(peer, grant, command.id));
});

test("tunnel bytes may only be posted back by the flow's own device grant", async (t) => {
  const f = await fixture(t);
  await f.relay.configure(grant, ["git.internal:443"]);
  let job: any, peer: any;
  f.onCommand((command) => {
    job = command;
    peer = tunnel(command.id);
    f.relay.open(peer, grant, command.id);
    f.relay.incoming(command.id, grant, upstream([2]));
    f.relay.incoming(command.id, grant, upstream([0, ...Buffer.from("hi")]));
  });
  const socket = await socks(await f.relay.proxy("alice"), "git.internal", 443, t);
  assert.equal((await read(socket, 10))[1], 0);
  assert.equal((await read(socket, 2)).toString(), "hi");
  // 别的设备凭据（同一个账号）不能往这条隧道里塞字节，未登记的 flow 也不存在。
  assert.throws(() => f.relay.incoming(job.id, { ...grant, clientId: "d".repeat(32) }, upstream([1])), /Invalid or expired relay connection/);
  assert.throws(() => f.relay.incoming("unknown-flow", grant, upstream([1])), /Invalid or expired relay connection/);
  const closed = once(socket, "close");
  f.relay.incoming(job.id, grant, upstream([9]));
  await closed;
  assert(!f.relay.inUse(grant.clientId), "非法帧只断这条隧道");
});

test("relay rejection logs the destination and reason without device credentials", async (t) => {
  const warn = t.mock.method(console, "warn", () => {}), f = await fixture(t);
  await f.relay.configure(grant, ["git.internal:443"]);
  const socket = await socks(await f.relay.proxy("alice"), "git.internal", 80, t);
  assert.equal((await read(socket, 10))[1], 1);
  const calls = warn.mock.calls.map(call => call.arguments);
  assert(calls.some(([label, details]) => label === "[Vega relay] SOCKS rejected" && details.userId === "alice" && /git\.internal:80:.*端口/.test(details.reason)));
  assert(!JSON.stringify(calls).includes(grant.hash));
});

test("a tunnel closing before readiness logs its stage once without replay", async (t) => {
  const warn = t.mock.method(console, "warn", () => {}), f = await fixture(t);
  await f.relay.configure(grant, ["git.internal:443"]);
  let opened!: (id: string) => void;
  const opening = new Promise<string>(resolve => { opened = resolve; });
  let commands = 0;
  f.onCommand((job) => {
    commands++;
    f.relay.open(tunnel(job.id), grant, job.id);
    opened(job.id);
  });
  const socket = await socks(await f.relay.proxy("alice"), "git.internal", 443, t);
  const peerId = await opening, closed = once(socket, "close");
  f.relay.closePeer(peerId);
  f.relay.closePeer(peerId);
  await closed;
  assert.equal(commands, 1);
  const calls = warn.mock.calls.map(call => call.arguments);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1].stage, "target_connect");
  assert.equal(calls[0][1].host, "git.internal");
  assert(!JSON.stringify(calls).includes(grant.hash));
});

test("saving a changed policy flushes pooled sockets; invalid rules preserve the policy", async (t) => {
  const f = await fixture(t);
  await f.relay.configure(grant, ["git.internal:443"]);
  f.onCommand((job) => { const peer = tunnel(job.id); f.relay.open(peer, grant, job.id); f.relay.incoming(job.id, grant, upstream([2])); });
  const socket = await socks(await f.relay.proxy("alice"), "git.internal", 443, t);
  await read(socket, 10);
  await assert.rejects(f.relay.configure(grant, ["*:443"]));
  assert(f.relay.inUse(grant.clientId));
  const closed = once(socket, "close");
  await f.relay.configure(grant, []);
  await closed;
  assert(!f.relay.inUse(grant.clientId));
});

test("a host the server can reach stays on the server even when the client has rules", async (t) => {
  const f = await fixture(t);
  let relayed = false;
  f.onCommand(() => { relayed = true; });
  await f.relay.configure(grant, ["git.internal:443"]);
  const server = createServer((s) => { s.write("ok"); s.end(); });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => server.close());
  const port = (server.address() as any).port;
  const socket = await socks(await f.relay.proxy("alice"), "localhost", port, t);
  assert.equal((await read(socket, 10))[1], 0);
  assert.equal((await read(socket, 2)).toString(), "ok");
  assert.equal(relayed, false, "直连成功时不动用客户端");
});

test("SOCKS CONNECT to an IP never matches domain relay rules nor the fallback", async (t) => {
  const f = await fixture(t);
  await f.relay.configure(grant, ["git.internal:443"], true);
  let routed: any;
  f.onCommand((job) => { routed = job; });
  const server = createServer((s) => { s.write("ip"); s.end(); });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => server.close());
  const port = (server.address() as any).port;
  // Craft an IPv4 ATYP CONNECT instead of a domain name.
  const proxy = await f.relay.proxy("alice");
  const socket = connect(Number(new URL(proxy).port), "127.0.0.1");
  socket.on("error", () => {});
  t.after(() => socket.destroy());
  await once(socket, "connect");
  socket.write(Buffer.from([5, 1, 0]));
  assert.deepEqual(await read(socket, 2), Buffer.from([5, 0]));
  const request = Buffer.from([5, 1, 0, 1, 127, 0, 0, 1, 0, 0]);
  request.writeUInt16BE(port, 8);
  socket.write(request);
  assert.equal((await read(socket, 10))[1], 0);
  assert.equal(routed, undefined, "domain rules must not claim IP CONNECT");
});

test("a failed direct dial falls back to the account client with no rule configured", async (t) => {
  const f = await fixture(t);
  await f.relay.configure(grant, [], true);
  let command: any, peer: any;
  const outbound: Buffer[] = [];
  f.onCommand((job) => {
    command = job;
    peer = tunnel(job.id, (frame) => outbound.push(frame));
    f.relay.open(peer, grant, job.id);
    f.relay.incoming(job.id, grant, upstream([2]));
  });
  assert.equal(await f.relay.enabled("alice"), true);
  const socket = await socks(await f.relay.proxy("alice"), "only-client.internal", 22, t);
  assert.equal((await read(socket, 10))[1], 0);
  assert.deepEqual(command.args, { host: "only-client.internal", port: 22, fallback: true });
  const until = async (check: () => boolean) => { for (let i = 0; i < 400 && !check(); i++) await new Promise((r) => setTimeout(r, 5)); assert(check()); };
  socket.write("ssh");
  await until(() => outbound.length > 0);
  assert.equal(outbound[0].subarray(1).toString(), "ssh");
  f.relay.incoming(command.id, grant, upstream(Buffer.concat([Buffer.from([0]), Buffer.from("SSH-2.0")])));
  assert.equal((await read(socket, 7)).toString(), "SSH-2.0");
});

test("one unreachable address is probed once, then reused until borrowing is unavailable", async (t) => {
  const warn = t.mock.method(console, "warn", () => {}), f = await fixture(t);
  await f.relay.configure(grant, [], true);
  let jobs = 0;
  f.onCommand((job) => {
    jobs++;
    const peer = tunnel(job.id);
    f.relay.open(peer, grant, job.id);
    f.relay.incoming(job.id, grant, upstream([2]));
  });
  const proxy = await f.relay.proxy("alice"), probes = () => warn.mock.calls.map((call) => String(call.arguments[0]))
    .filter((label) => label.startsWith("[Vega relay] Direct")).length;
  for (let i = 0; i < 2; i++) {
    const socket = await socks(proxy, "only-client.internal", 22, t);
    assert.equal((await read(socket, 10))[1], 0);
    socket.destroy();
  }
  assert.equal(jobs, 2, "两个连接都由客户端承载");
  assert.equal(probes(), 1, "第二个连接直接复用记住的客户端路由，不再探测直连");
  // 客户端离线（不可借云端出口）：记住的客户端路由作废，直连失败就报错，不再找客户端。
  f.offline();
  const socket = await socks(proxy, "only-client.internal", 22, t);
  assert.equal((await read(socket, 10))[1], 4, "不可借后不再记着客户端路由");
  assert.equal(jobs, 2);
});

test("without a borrowable client a failed direct dial reports the SOCKS error instead of stalling", async (t) => {
  t.mock.method(console, "warn", () => {});
  const f = await fixture(t);
  let jobs = 0;
  f.onCommand(() => { jobs++; });
  await f.relay.configure(grant, [], false);
  assert.equal(await f.relay.enabled("alice"), true, "开关字段已取消：上报过配置且客户端在线就允许兜底借用");
  f.offline();
  assert.equal(await f.relay.enabled("alice"), false, "客户端离线时不借云端出口");
  const socket = await socks(await f.relay.proxy("alice"), "only-client.internal", 22, t);
  assert.equal((await read(socket, 10))[1], 4);
  assert.equal(jobs, 0);
});

test("matched domain rules still send the client a relay job with the hostname", async (t) => {
  const f = await fixture(t);
  await f.relay.configure(grant, ["databrain-test.intlgame.com:443"]);
  let command: any;
  f.onCommand((job) => {
    command = job;
    const peer = tunnel(job.id);
    f.relay.open(peer, grant, job.id);
    f.relay.incoming(job.id, grant, upstream([2]));
  });
  const socket = await socks(await f.relay.proxy("alice"), "databrain-test.intlgame.com", 443, t);
  assert.equal((await read(socket, 10))[1], 0);
  assert.deepEqual(command.args, { host: "databrain-test.intlgame.com", port: 443 });
});

test("browserProxy strictly isolates accounts and stays direct (undefined) unless this account has an online client or explicit rules", async (t) => {
  const f = await fixture(t);
  const changed: string[] = [];
  f.relay.onChange = (userId) => changed.push(userId);
  // Before Alice configures relay, neither Alice nor Bob should trigger a browser proxy.
  assert.equal(await f.relay.browserProxy("alice"), undefined);
  assert.equal(await f.relay.browserProxy("bob"), undefined);
  // Bob connects an online relay client -> ONLY Bob gets a browser proxy; Alice stays pure direct!
  const bobGrant = { userId: "bob", clientId: "b".repeat(32), hash: "bob-hash" };
  const bobDetails = { clientId: bobGrant.clientId, instance: "b".repeat(32), platform: "windows", cwd: "C:\\bob" };
  f.hub.connect("bob", bobDetails, { send() {}, close() {} });
  await f.relay.configure(bobGrant, [], true);
  assert.equal(await f.relay.browserProxy("alice"), undefined, "another account's online client must NEVER enable SOCKS for alice");
  const bobProxy = await f.relay.browserProxy("bob");
  assert(bobProxy && bobProxy.startsWith("socks5://127.0.0.1:"), "bob's own online client enables bob's SOCKS gateway");
  // Alice registers her own online client with empty rules -> Alice gets her own distinct proxy.
  await f.relay.configure(grant, [], true);
  assert(changed.includes("alice"));
  const aliceProxy = await f.relay.browserProxy("alice");
  assert(aliceProxy && aliceProxy.startsWith("socks5://127.0.0.1:") && aliceProxy !== bobProxy);
  // Alice goes offline with no explicit rules -> Alice returns to pure direct (undefined).
  f.offline();
  assert.equal(await f.relay.browserProxy("alice"), undefined, "offline account without explicit rules returns to direct mode");
  // Alice configures an explicit protected domain rule while offline -> proxy stays active to block silent public fallback.
  await f.relay.configure(grant, ["git.internal:443"], true);
  assert.equal(await f.relay.browserProxy("alice"), aliceProxy, "explicit offline rules keep proxy active to prevent leakage");
});

test("direct multi-IP Happy Eyeballs skips a refused first address and connects cleanly to a healthy second address", async (t) => {
  const f = await fixture(t);
  const server = createServer((s) => s.pipe(s));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = (server.address() as any).port;
  // First resolved address fails (::1 has no listener on this IPv4-only port), second address (127.0.0.1) succeeds.
  let lookups = 0;
  f.relay.resolveHost = async (host) => {
    assert.equal(host, "multi-ip.example");
    lookups++;
    return [
      { address: "::1", family: 6 },
      { address: "127.0.0.1", family: 4 },
    ];
  };
  const socket = await socks(await f.relay.proxy("alice"), "multi-ip.example", port, t);
  assert.equal((await read(socket, 10))[1], 0, "multi-IP failover must succeed instead of failing on the first dead IP");
  socket.write("happy-eyeballs");
  assert.equal((await read(socket, 14)).toString(), "happy-eyeballs");
  assert.equal(lookups, 1);
});

test("same-account multiple online clients fall back to the newest same-account device and never cross accounts", async (t) => {
  const f = await fixture(t);
  await f.relay.configure(grant, [], true);
  const aliceSecond = { userId: "alice", clientId: "d".repeat(32), hash: "alice-hash-2" };
  f.hub.connect("alice", { clientId: aliceSecond.clientId, instance: "d".repeat(32), platform: "darwin", cwd: "/Users/alice" }, { send() {}, close() {} });
  await f.relay.configure(aliceSecond, [], true);
  const bobGrant = { userId: "bob", clientId: "e".repeat(32), hash: "bob-hash" };
  f.hub.connect("bob", { clientId: bobGrant.clientId, instance: "e".repeat(32), platform: "linux", cwd: "/home/bob" }, { send() {}, close() {} });
  await f.relay.configure(bobGrant, [], true);
  const pickedAlice = await f.relay.fallback("alice");
  assert.equal(pickedAlice?.record.userId, "alice");
  assert.equal(pickedAlice?.record.clientId, aliceSecond.clientId, "picks newest online client of the same account");
  const pickedBob = await f.relay.fallback("bob");
  assert.equal(pickedBob?.record.userId, "bob");
  assert.equal(pickedBob?.record.clientId, bobGrant.clientId);
  assert.equal(await f.relay.fallback("charlie"), undefined, "never borrows another account's client");
});

test("deterministic ENOTFOUND direct dial falls back to same-account client, caches route, and returns code 4 when offline", async (t) => {
  t.mock.method(console, "warn", () => {});
  const f = await fixture(t);
  f.relay.resolveHost = async () => { throw Object.assign(Error("ENOTFOUND"), { code: "ENOTFOUND" }); };
  await f.relay.configure(grant, [], true);
  let jobs = 0, lastArgs: any;
  f.onCommand((job) => {
    jobs++;
    lastArgs = job.args;
    const peer = tunnel(job.id);
    f.relay.open(peer, grant, job.id);
    f.relay.incoming(job.id, grant, upstream([2]));
  });
  const proxy = await f.relay.proxy("alice");
  const s1 = await socks(proxy, "intranet.local.test", 443, t);
  assert.equal((await read(s1, 10))[1], 0);
  assert.deepEqual(lastArgs, { host: "intranet.local.test", port: 443, fallback: true });
  s1.destroy();
  const s2 = await socks(proxy, "intranet.local.test", 443, t);
  assert.equal((await read(s2, 10))[1], 0);
  assert.equal(jobs, 2);
  s2.destroy();
  f.offline();
  const s3 = await socks(proxy, "intranet.local.test", 443, t);
  assert.equal((await read(s3, 10))[1], 4);
  assert.equal(jobs, 2);
});

test("negotiated fast relay supports sliding window and 256KiB frames in FIFO order", async (t) => {
  const f = await fixture(t);
  await f.relay.configure(grant, ["spa.internal:443"]);
  const outbound: Buffer[] = [];
  let command: any;
  f.onCommand((job) => {
    command = job;
    const peer = tunnel(job.id, (frame) => outbound.push(frame));
    f.relay.open(peer, grant, job.id);
    f.relay.incoming(job.id, grant, upstream([2, 1]));
  });
  const socket = await socks(await f.relay.proxy("alice"), "spa.internal", 443, t);
  assert.equal((await read(socket, 10))[1], 0);
  const until = async (check: () => boolean) => { for (let i = 0; i < 400 && !check(); i++) await new Promise(r => setTimeout(r, 5)); assert(check()); };

  // Send (WINDOW + 2) full 256KiB chunks: first WINDOW frames pipeline immediately without waiting for ACKs.
  const totalChunks = NetworkRelay.WINDOW + 2;
  const payload = Buffer.alloc(totalChunks * NetworkRelay.FAST_FRAME, 0x5a);
  for (let i = 0; i < totalChunks; i++) payload[i * NetworkRelay.FAST_FRAME] = i & 0xff;
  socket.write(payload);

  await until(() => outbound.length === NetworkRelay.WINDOW);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(outbound.length, NetworkRelay.WINDOW, "window bounds in-flight frames without stalling at 1");
  assert(outbound.some((fr) => fr.length > (32 << 10) + 1 && fr.length <= NetworkRelay.FAST_FRAME + 1), "fast relay sends frames above the legacy 32KiB cap up to 256KiB");

  const sent: Buffer[] = [];
  while (Buffer.concat(sent).length < payload.length) {
    await until(() => outbound.length > 0);
    const frame = outbound.shift()!;
    assert.equal(frame[0], 0);
    sent.push(frame.subarray(1));
    f.relay.incoming(command.id, grant, upstream([1]));
  }
  assert.deepEqual(Buffer.concat(sent), payload);

  // Pipelined incoming frames are written in strict FIFO order and ACKed one by one.
  const downstreamA = Buffer.alloc(NetworkRelay.FAST_FRAME, 0x31);
  const downstreamB = Buffer.alloc(64 << 10, 0x32);
  f.relay.incoming(command.id, grant, upstream(Buffer.concat([Buffer.from([0]), downstreamA])));
  f.relay.incoming(command.id, grant, upstream(Buffer.concat([Buffer.from([0]), downstreamB])));
  const gotA = await read(socket, downstreamA.length);
  const gotB = await read(socket, downstreamB.length);
  assert.deepEqual(gotA, downstreamA);
  assert.deepEqual(gotB, downstreamB);
  await until(() => outbound.filter((fr) => fr.length === 1 && fr[0] === 1).length === 2);
});

test("parallel direct probes immediately fail over when a sibling probe fails over to client", async (t) => {
  t.mock.method(console, "warn", () => {});
  const f = await fixture(t);
  await f.relay.configure(grant, [], true);
  let rejectFirstLookup!: (reason: Error) => void;
  let resolveSlowLookup!: (value: { address: string; family: number }[]) => void;
  let lookupCalls = 0;
  f.relay.resolveHost = async () => {
    lookupCalls++;
    if (lookupCalls === 1) return await new Promise((_, reject) => { rejectFirstLookup = reject; });
    return await new Promise((resolve) => { resolveSlowLookup = resolve; });
  };
  const until = async (check: () => boolean) => {
    for (let i = 0; i < 200 && !check(); i++) await new Promise(r => setTimeout(r, 5));
    assert(check(), "both real socket probes must enter DNS before either finishes");
  };
  let jobs = 0;
  f.onCommand((job) => {
    jobs++;
    const peer = tunnel(job.id);
    f.relay.open(peer, grant, job.id);
    f.relay.incoming(job.id, grant, upstream([2, 1]));
  });
  const proxy = await f.relay.proxy("alice");
  try {
    // Hold the first DNS failure until a second real socket is also pending.
    // Otherwise the first request can cache the client route before the second
    // even starts DNS, making the test race rather than test two parallel probes.
    const s1 = await socks(proxy, "parallel.internal", 443, t);
    await until(() => typeof rejectFirstLookup === "function");
    const s2 = await socks(proxy, "parallel.internal", 443, t);
    await until(() => typeof resolveSlowLookup === "function");
    assert.equal(lookupCalls, 2);
    rejectFirstLookup(Object.assign(Error("ENOTFOUND"), { code: "ENOTFOUND" }));
    assert.equal((await read(s1, 10))[1], 0);
    const started = Date.now();
    resolveSlowLookup([{ address: "192.0.2.1", family: 4 }]);
    assert.equal((await read(s2, 10))[1], 0);
    assert(Date.now() - started < 500, "sibling probe must fail over immediately via cached route");
    assert.equal(jobs, 2);
  } finally {
    rejectFirstLookup?.(Error("fixture cleanup"));
    resolveSlowLookup?.([]);
  }
});

test("upstream relay frames with monotonic seq deduplicate retries and evict failed fallback route cache", async (t) => {
  t.mock.method(console, "warn", () => {});
  const f = await fixture(t);
  await f.relay.configure(grant, [], true);
  let directLookups = 0;
  f.relay.resolveHost = async () => {
    directLookups++;
    throw Object.assign(Error("ENOTFOUND"), { code: "ENOTFOUND" });
  };
  let command: any, peer: any;
  f.onCommand((job) => {
    command = job;
    peer = tunnel(job.id);
    f.relay.open(peer, grant, job.id);
    // seq=1 readiness frame, sent twice to simulate client retry after proxy 502/EOF.
    f.relay.incoming(job.id, grant, upstream([2, 1]), 1);
    f.relay.incoming(job.id, grant, upstream([2, 1]), 1);
  });

  const proxy = await f.relay.proxy("alice");
  const s1 = await socks(proxy, "flaky.cdn.example", 443, t);
  assert.equal((await read(s1, 10))[1], 0);
  assert.equal(directLookups, 1);

  // seq=2 data frame delivered once even if retried twice by the client.
  const chunk = Buffer.from("HELLO-SEQ");
  f.relay.incoming(command.id, grant, upstream(Buffer.concat([Buffer.from([0]), chunk])), 2);
  f.relay.incoming(command.id, grant, upstream(Buffer.concat([Buffer.from([0]), chunk])), 2);
  assert.equal((await read(s1, chunk.length)).toString(), "HELLO-SEQ");

  // Out-of-order sequence gap terminates the flow cleanly and evicts the fallback route cache.
  const closed = once(s1, "close");
  assert.throws(() => f.relay.incoming(command.id, grant, upstream([0, 65]), 9), /sequence gap/i);
  await closed;

  // Next connection to the same domain must re-probe direct instead of staying pinned to client relay.
  const s2 = await socks(proxy, "flaky.cdn.example", 443, t);
  assert.equal((await read(s2, 10))[1], 0);
  assert.equal(directLookups, 2, "failed fallback tunnel must evict cached route so direct is re-probed");
});
