import { createHash, randomBytes } from "node:crypto";
import { Auth, digest, equal, type Principal } from "./auth";
import type { Store } from "./store";
import { CLIENT_HEARTBEAT_TIMEOUT, LocalAgents, validateClient, type Agent } from "./local-agent";
import { hasActiveRemoteJobsForClient } from "./bash-jobs";
import { SseChannels, type Request, type Wire } from "./sse";
import { assert, type Obj } from "./util";
import type { NetworkRelay } from "./network-relay";

/** Large results are posted over HTTP (up to CLIENT_BODY_LIMIT); socket messages stay small so heartbeats never queue behind them. */
export const CLIENT_BODY_LIMIT = 48 << 20, CLIENT_SOCKET_LIMIT = 1 << 20;
const GRANT_VALID_TTL_MS = 5000;
/** Node-level compatibility gate: this deployment refuses older clients instead of failing mid-job. */
// 与客户端兼容版本同步：新功能仍兼容已授权的旧客户端时无需提高门槛。环境变量可覆盖；设成空串表示不限制。
// 0.5.0：下线改为软交接，服务端需先交接再断开连接，旧客户端会立即拆连接所以必须拒绝。
// 0.5.6：增加只读控件树与受保护的屏幕坐标输入，旧客户端不能执行新协议。
export const MIN_CLIENT_VERSION = "0.5.6";
export const minClientVersion = () => process.env.VEGA_MIN_CLIENT_VERSION ?? MIN_CLIENT_VERSION;
const triple = (value?: string) => (/^\d{1,9}\.\d{1,9}\.\d{1,9}$/.test(value || "") ? value!.split(".").map(Number) : undefined);
/** Clients that never reported a version predate the gate, so they count as outdated. */
export function clientOutdated(minimum: string, actual?: string) {
  const floor = triple(minimum);
  assert(!minimum || floor, "VEGA_MIN_CLIENT_VERSION must be x.y.z");
  if (!floor) return false;
  const version = triple(actual);
  if (!version) return true;
  for (let i = 0; i < 3; i++) if (version[i] !== floor[i]) return version[i] < floor[i];
  return false;
}
type Socket = Wire;
type Grant = { hash: string; userId: string; clientId: string; createdAt: number; deviceRequest?: string };
type DeviceRequest = { clientId: string; challenge: string; name: string; platform: string; source: string; until: number; status: "pending" | "approved" | "denied"; userId?: string; sessionHash?: string; tokenHash?: string };
type Connection = { socket: Socket; grant: Grant; lastAt: number; details?: Obj; transport?: Agent["transport"]; updating?: boolean; tail?: Promise<void> };
const GRANT_CACHE_MAX = 512;
/** Control operations always ride SSE Lane 0 so kill/ack/yield never queue behind congested data lanes. */
const CONTROL_LANE_OPS = new Set(["cancel", "exec_kill", "exec_ack", "exec_yield_now"]);

export class ClientSockets {
  private connections = new Map<string, Connection>();
  private deviceRequests = new Map<string, DeviceRequest>();
  /** Channels that extra lanes (queued jobs) may attach to. */
  channels = new SseChannels();
  private timer: ReturnType<typeof setInterval>;
  /** 正在做下线交接的连接：同一条连接只交接一次。 */
  private goingOffline = new Set<string>();
  /** Unified bounded LRU + short-lived (5s TTL) grant validation cache, invalidated synchronously on revoke/user changes. */
  private validGrants = new Map<string, { grant: Grant; until: number }>();
  private grantEpoch = 0;
  /** 账户下在线客户端节点视图：由 application 注入，供 ready/pong 下发。 */
  runtime?: {
    view: (userId: string) => Promise<Obj>;
  };
  private onRevoke = async (userId: string) => {
    this.invalidateGrantCache(userId);
    await this.revoke(userId);
  };
  constructor(private store: Store, private auth: Auth, private hub: LocalAgents, private clientInUse: (clientId: string) => boolean | Promise<boolean>, private relay?: NetworkRelay, private userStop?: (session: string, reason: string) => boolean, private statusFor?: (userId: string, clientId: string) => Promise<Obj>, private offlineHandoff?: (userId: string, clientId: string) => Promise<Obj>) {
    auth.events.on("revoke", this.onRevoke);
    this.timer = setInterval(() => {
      void this.checkConnections();
    }, 5000);
    this.timer.unref();
  }
  private invalidateGrantCache(userId?: string, clientId?: string) {
    this.grantEpoch++;
    if (!userId) {
      this.validGrants.clear();
      return;
    }
    for (const [hash, entry] of this.validGrants) {
      if (entry.grant.userId === userId && (!clientId || entry.grant.clientId === clientId)) {
        this.validGrants.delete(hash);
      }
    }
  }
  private async checkConnections() {
    const entries = [...this.connections.entries()];
    if (!entries.length) return;
    await Promise.all(
      entries.map(async ([id, connection]) => {
        const ok = await this.valid(connection.grant, { bypassCache: true });
        if (this.connections.get(id) !== connection) return;
        if (!ok) this.close(id, true);
        else if (Date.now() - connection.lastAt > CLIENT_HEARTBEAT_TIMEOUT) this.close(id);
      }),
    );
  }
  /** The native client holds the verifier; the browser receives only this unguessable request ID. */
  deviceStart(a: Obj, source: string) {
    assert(typeof a.clientId === "string" && /^[a-f0-9]{32}$/.test(a.clientId), "Invalid client ID");
    assert(typeof a.challenge === "string" && /^[A-Za-z0-9_-]{43}$/.test(a.challenge), "Invalid verifier challenge");
    assert(typeof a.name === "string" && a.name.trim() && a.name.length <= 128 && !/[\x00-\x1f]/.test(a.name), "Invalid client name");
    assert(["windows", "linux", "darwin"].includes(a.platform), "Invalid client platform");
    const now = Date.now();
    for (const [key, request] of this.deviceRequests) if (request.until <= now) this.deviceRequests.delete(key);
    assert(this.deviceRequests.size < 256 && [...this.deviceRequests.values()].filter((request) => request.source === source).length < 32, "Too many pending device authorizations");
    const requestId = randomBytes(32).toString("base64url"), until = now + 10 * 60 * 1000;
    this.deviceRequests.set(requestId, { clientId: a.clientId, challenge: a.challenge, name: a.name.trim(), platform: a.platform, source, until, status: "pending" });
    return { requestId, expiresAt: until };
  }
  private deviceRequest(id: unknown) {
    assert(typeof id === "string" && /^[A-Za-z0-9_-]{43}$/.test(id), "Invalid device request");
    const request = this.deviceRequests.get(id);
    if (request && request.until <= Date.now()) this.deviceRequests.delete(id);
    assert(request && request.until > Date.now(), "Device authorization expired or not found");
    return request;
  }
  deviceInfo(id: unknown) {
    const request = this.deviceRequest(id);
    return { name: request.name, platform: request.platform, clientId: request.clientId.slice(-6), expiresAt: request.until, status: request.status };
  }
  async deviceDecision(principal: Principal, a: Obj) {
    assert(typeof a.approved === "boolean", "Approval decision required");
    const current = await this.auth.resolveHash(principal.hash);
    assert(current && current.user.id === principal.user.id && current.user.role !== "viewer", "Device authorization requires execution permission");
    const request = this.deviceRequest(a.requestId);
    assert(request.status === "pending", "Device request already decided");
    request.status = a.approved ? "approved" : "denied";
    if (a.approved) { request.userId = current.user.id; request.sessionHash = current.hash; }
    return { status: request.status };
  }
  /** The client creates its credential; retrying the same proof after a lost response is idempotent. */
  async deviceToken(a: Obj) {
    const request = this.deviceRequest(a.requestId);
    assert(typeof a.verifier === "string" && /^[A-Za-z0-9_-]{43}$/.test(a.verifier) && equal(createHash("sha256").update(a.verifier).digest("base64url"), request.challenge), "Invalid device proof");
    assert(a.clientId === request.clientId, "Client identity mismatch");
    assert(typeof a.deviceToken === "string" && /^[A-Za-z0-9_-]{43}$/.test(a.deviceToken) && a.deviceToken !== a.verifier, "Invalid device credential");
    if (request.status !== "approved") return { status: request.status };
    const tokenHash = digest(a.deviceToken);
    return await this.store.transaction(async () => {
      assert(this.deviceRequests.get(a.requestId) === request && request.until > Date.now(), "Device authorization expired");
      if (request.tokenHash) {
        const grant = await this.record(a.deviceToken);
        assert(request.tokenHash === tokenHash && grant && grant.userId === request.userId && grant.clientId === request.clientId, "Device authorization already claimed");
        return { status: "authorized", userId: request.userId, clientId: request.clientId };
      }
      const principal = request.sessionHash && await this.auth.resolveHash(request.sessionHash);
      assert(principal && principal.user.id === request.userId && principal.user.role !== "viewer", "Authorization login expired or revoked");
      const grants = (await this.store.objects<Grant>("client-token")).filter((item) => item.userId === request.userId);
      assert(grants.filter((item) => item.clientId !== request.clientId).length < 8, "Too many authorized clients");
      assert(!await this.store.object<Grant>("client-token", tokenHash), "Device credential already exists");
      await this.revoke(request.userId!, request.clientId);
      await this.store.save("client-token", tokenHash, { hash: tokenHash, userId: request.userId!, clientId: request.clientId, createdAt: Date.now(), deviceRequest: a.requestId } satisfies Grant);
      this.store.afterCommit(() => { request.tokenHash = tokenHash; });
      return { status: "authorized", userId: request.userId, clientId: request.clientId };
    });
  }
  async pair(a: Obj) {
    assert(typeof a.clientId === "string" && /^[a-f0-9]{32}$/.test(a.clientId), "Invalid client ID");
    const proof = await this.hub.verify(a.ticket, this.auth), user = await this.auth.user(proof.userId);
    assert(user && !user.disabled && user.role !== "viewer", "Client pairing requires execution permission");
    const existing = typeof a.deviceToken === "string" ? await this.record(a.deviceToken) : undefined;
    if (existing && existing.userId === user.id && existing.clientId === a.clientId)
      return { ...proof, clientId: a.clientId, deviceToken: a.deviceToken };
    const grants = (await this.store.objects<Grant>("client-token")).filter((item) => item.userId === user.id);
    assert(grants.filter((item) => item.clientId !== a.clientId).length < 8, "Too many authorized clients");
    await this.revoke(user.id, a.clientId);
    const deviceToken = randomBytes(32).toString("base64url"), hash = digest(deviceToken);
    await this.store.save("client-token", hash, { hash, userId: user.id, clientId: a.clientId, createdAt: Date.now() } satisfies Grant);
    return { ...proof, clientId: a.clientId, deviceToken };
  }
  private async record(token: string) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return;
    const hash = digest(token);
    const now = Date.now();
    const hit = this.validGrants.get(hash);
    if (hit && hit.until > now) {
      this.validGrants.delete(hash);
      this.validGrants.set(hash, hit);
      return hit.grant;
    }
    if (hit) this.validGrants.delete(hash);
    const grant = await this.store.object<Grant>("client-token", hash);
    return grant && await this.valid(grant, { bypassCache: true }) ? grant : undefined;
  }
  private async valid(grant: Grant, opts?: { bypassCache?: boolean }) {
    const now = Date.now();
    if (!opts?.bypassCache) {
      const hit = this.validGrants.get(grant.hash);
      if (hit && hit.until > now && hit.grant.clientId === grant.clientId && hit.grant.userId === grant.userId) {
        this.validGrants.delete(grant.hash);
        this.validGrants.set(grant.hash, hit);
        return true;
      }
      if (hit) this.validGrants.delete(grant.hash);
    }
    const epoch = this.grantEpoch;
    const [stored, user] = await Promise.all([
      this.store.object<Grant>("client-token", grant.hash),
      this.auth.user(grant.userId),
    ]);
    const ok = !!stored && stored.clientId === grant.clientId && stored.userId === grant.userId && !!user && !user.disabled && user.role !== "viewer";
    if (ok) {
      if (this.grantEpoch === epoch) {
        this.validGrants.delete(grant.hash);
        if (this.validGrants.size >= GRANT_CACHE_MAX) {
          const oldest = this.validGrants.keys().next().value;
          if (oldest !== undefined) this.validGrants.delete(oldest);
        }
        this.validGrants.set(grant.hash, { grant: stored, until: Date.now() + GRANT_VALID_TTL_MS });
      }
    } else {
      this.validGrants.delete(grant.hash);
    }
    return ok;
  }
  async authorize(request: Request) {
    // Native client requests carry no Origin and no cookie; a stream adds only lane/channel query parameters.
    assert(!request.headers.get("origin"), "Native client connection required");
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.get("authorization") || "")?.[1];
    const grant = token && await this.record(token);
    assert(grant, "Client credential invalid or revoked");
    return grant;
  }
  async open(socket: Socket, grant?: Grant) {
    // The upgrade hook supplies its verified grant so an immediate hello cannot outrun registration.
    grant ||= await this.authorize(socket.request);
    assert(this.connections.size < 128, "Too many native client connections");
    // Once the native credential is in use, the browser authorization cannot be redeemed again.
    if (grant.deviceRequest) this.deviceRequests.delete(grant.deviceRequest);
    this.connections.set(socket.id, { socket, grant, lastAt: Date.now() });
  }
  /** One upstream message posted by the device; the channel must belong to the same device grant. */
  async messageByChannel(id: string, grant: Grant, value: Obj) {
    this.channels.owned(id, grant.hash);
    return await this.message(id, value);
  }
  /** Messages of one connection are handled one after another, except job results after handshake which bypass ping DB waits. */
  message(socketId: string, value: Obj) {
    const connection = this.connections.get(socketId);
    if (!connection) return;
    if (connection.details && value && typeof value === "object" && !Array.isArray(value) && value.type === "result") {
      return this.handleResult(socketId, value);
    }
    return (connection.tail = (connection.tail || Promise.resolve()).then(() => this.handle(socketId, value)));
  }
  private async handleResult(socketId: string, value: Obj) {
    const connection = this.connections.get(socketId);
    if (!connection || !connection.details) return;
    let accepted = false;
    try {
      assert(await this.valid(connection.grant), "Client authorization revoked");
      if (this.connections.get(socketId) !== connection) return;
      connection.lastAt = Date.now();
      const { grant } = connection;
      this.hub.result(grant.userId, { id: value.id, result: value.result, instance: connection.details.instance });
      // Results also prove the control channel is alive; refresh the agent heartbeat without touching capabilities
      // so a burst of results without an interleaved ping cannot expire the LocalAgents timer or wipe backgroundBash.
      if (!connection.updating) {
        const live = this.liveTransport(grant.userId, connection);
        if (!this.hub.touchHeartbeat(grant.userId, connection.details.instance, undefined, live)) {
          this.hub.connect(grant.userId, connection.details, live);
        }
      }
      accepted = true;
      if (connection.details.resume) connection.socket.send({ type: "ack", id: value.id });
    } catch { this.close(socketId, !accepted); }
  }
  private async handle(socketId: string, value: Obj) {
    const connection = this.connections.get(socketId);
    if (!connection) return;
    let accepted = false;
    try {
      assert(await this.valid(connection.grant), "Client authorization revoked");
      if (this.connections.get(socketId) !== connection) return;
      assert(value && typeof value === "object" && !Array.isArray(value), "Invalid client message");
      connection.lastAt = Date.now();
      const { grant } = connection;
      if (!connection.details) {
        assert(value.type === "hello" && value.clientId === grant.clientId, "Client identity mismatch");
        validateClient(value);
        assert(value.version === undefined || (typeof value.version === "string" && /^\d{1,9}\.\d{1,9}\.\d{1,9}$/.test(value.version)), "Invalid client version");
        const minimum = minClientVersion();
        if (clientOutdated(minimum, value.version)) {
          // Say why before closing: a bare socket close only looks like a network fault on the client.
          connection.socket.send({ type: "error", code: "client_outdated", message: `本节点要求客户端 ${minimum} 或更新，当前为 ${value.version || "未知版本"}，请到「资源」页下载并安装新客户端。` });
          this.close(socketId, true);
          return;
        }
        if (value.relay !== undefined) await this.relay?.configure(grant, value.relay, value.relayOn);
        // Read before connecting, so nothing awaits between connect and "ready" (queued jobs follow "ready").
        const wantBusy = value.autoUpdate === true && value.resume === true && !!value.version;
        const [inUse, runtime] = await Promise.all([
          wantBusy ? this.clientInUse(grant.clientId) : Promise.resolve(false),
          this.runtimePayload(grant.userId),
        ]);
        if (this.connections.get(socketId) !== connection) return;
        const busy = wantBusy ? (inUse || hasActiveRemoteJobsForClient(grant.clientId)) : false;
        const previous = this.hub.active(grant.userId, grant.clientId);
        if (previous && previous.instance !== value.instance) this.hub.disconnect(grant.userId, previous.instance);
        connection.transport = {
          send: (job) => connection.socket.send(job, CONTROL_LANE_OPS.has(String(job?.op || "")) ? undefined : { data: true, key: job.id }),
          close: () => this.close(socketId),
        };
        this.hub.connect(grant.userId, value, connection.transport);
        connection.details = {
          instance: value.instance,
          clientId: value.clientId,
          name: value.name,
          cwd: value.cwd,
          platform: value.platform,
          version: value.version,
          arch: value.arch,
          supplement: value.supplement,
          browser: value.browser,
          loginState: value.loginState,
          sshKeys: value.sshKeys,
          prefer: value.prefer,
          resume: value.resume === true,
          autoUpdate: value.autoUpdate === true && value.resume === true && !!value.version,
          backgroundBash: value.backgroundBash === true,
          bashIdempotentPoll: value.bashIdempotentPoll === true,
          adaptiveYield: value.adaptiveYield === true,
          ...(typeof value.bashOutputCursorV1 === "boolean" && { bashOutputCursorV1: value.bashOutputCursorV1 }),
        };
        const agent = this.hub.active(grant.userId, grant.clientId)!;
        accepted = true;
        connection.socket.send({ type: "ready", userId: grant.userId, clientId: grant.clientId, ...(connection.details.autoUpdate ? { autoUpdate: true, sessionIdle: true, busy } : {}), ...(value.resume === true ? { resume: true, pending: [...agent.pending.keys()], leases: [...agent.browserLeases] } : {}), ...runtime });
        void this.pushStatus(grant.userId, grant.clientId);
        return;
      }
      if (value.type === "update_prepare") {
        assert(connection.details.autoUpdate && !connection.updating, "Client update not negotiated");
        const inUse = await this.clientInUse(grant.clientId) || hasActiveRemoteJobsForClient(grant.clientId);
        if (this.connections.get(socketId) !== connection) return;
        const agent = this.hub.active(grant.userId, grant.clientId);
        const idle = agent && agent.transport === connection.transport && !agent.reconnecting && !agent.pending.size && !agent.browserLeases.size && !inUse;
        if (idle) {
          connection.updating = true;
          // Reserve the same instance; new operations wait instead of racing the restart.
          this.hub.suspend(grant.userId, agent.instance, connection.transport, true);
        }
        accepted = true;
        connection.socket.send({ type: idle ? "update_ready" : "update_busy" });
      } else if (value.type === "offline" && !connection.updating) {
        // 客户端主动下线：趁连接还在先做软交接（现读工作区与登录态），交接完才断开。
        // 不在这里等：心跳还要照常回 pong，否则客户端读超时会把这条连接拆掉，交接就被截断。
        accepted = true;
        void this.offline(socketId, connection);
        return;
      } else if (value.type === "ping") {
        if (value.relay !== undefined) await this.relay?.configure(grant, value.relay, value.relayOn);
        if (this.connections.get(socketId) !== connection) return;
        if ("supplement" in value) {
          validateClient({ ...connection.details, supplement: value.supplement });
          connection.details.supplement = value.supplement;
        }
        if ("browser" in value) {
          validateClient({ ...connection.details, browser: value.browser });
          connection.details.browser = value.browser;
        }
        if ("loginState" in value) {
          validateClient({ ...connection.details, loginState: value.loginState });
          connection.details.loginState = value.loginState;
        }
        if ("sshKeys" in value) {
          validateClient({ ...connection.details, sshKeys: value.sshKeys });
          connection.details.sshKeys = value.sshKeys;
        }
        if ("prefer" in value) {
          validateClient({ ...connection.details, prefer: value.prefer });
          connection.details.prefer = value.prefer;
        }
        if (!connection.updating) {
          const live = this.liveTransport(grant.userId, connection);
          if (!this.hub.touchHeartbeat(grant.userId, connection.details.instance, {
            supplement: connection.details.supplement,
            browser: connection.details.browser,
            prefer: connection.details.prefer,
          }, live)) {
            this.hub.connect(grant.userId, connection.details, live);
          }
        }
        const [inUse, runtime] = await Promise.all([
          connection.details.autoUpdate ? this.clientInUse(grant.clientId) : Promise.resolve(undefined),
          this.runtimePayload(grant.userId),
        ]);
        if (this.connections.get(socketId) !== connection) return;
        const busy = connection.details.autoUpdate ? (Boolean(inUse) || hasActiveRemoteJobsForClient(grant.clientId)) : undefined;
        accepted = true;
        connection.socket.send({ type: "pong", ...(connection.details.autoUpdate ? { busy } : {}), ...runtime });
        void this.pushStatus(grant.userId, grant.clientId);
      } else if (value.type === "user_stop") {
        // 用户在自己电脑上按了 Esc：只停他正在看得到的那个会话，不接受停止任意会话。
        assert(typeof value.session === "string" && value.session, "user_stop requires a session");
        const stopped = this.userStop?.(value.session, typeof value.reason === "string" && value.reason ? value.reason.slice(0, 200) : "用户在自己电脑上按了 Esc 叫停") === true;
        accepted = true;
        connection.socket.send({ type: "user_stop", session: value.session, stopped });
      } else {
        assert(value.type === "result", "Client may only send heartbeats, job results and user stops");
        this.hub.result(grant.userId, { id: value.id, result: value.result, instance: connection.details.instance });
        // Results also prove the control channel is alive; refresh the agent heartbeat without touching capabilities
        // so a burst of results without an interleaved ping cannot expire the LocalAgents timer or wipe backgroundBash.
        if (!connection.updating) {
          const live = this.liveTransport(grant.userId, connection);
          if (!this.hub.touchHeartbeat(grant.userId, connection.details.instance, undefined, live)) {
            this.hub.connect(grant.userId, connection.details, live);
          }
        }
        accepted = true;
        if (connection.details.resume) connection.socket.send({ type: "ack", id: value.id });
      }
    } catch { this.close(socketId, !accepted); }
  }
  /**
   * 心跳/结果证明这条 socket 还活着：设备当前没有 transport（心跳过期被挂起、更新预留没收尾）时用它
   * 接回来，否则设备一直显示在线，而每个操作都抛出「所选客户端连接未能自动恢复」。已有 transport
   * （另一条连接的活）时不抢，交给那条连接。
   */
  private liveTransport(userId: string, connection: Connection) {
    return this.hub.active(userId, connection.grant.clientId)?.transport ? undefined : connection.transport;
  }

  /**
   * 下线交接：客户端还连着时由它现读工作区与登录态交接到服务端，交接完（或失败）才断开这条连接。
   * 连接已经不在时 offline() 会按服务端还原点硬交接，这里只负责收尾。
   */
  private async offline(socketId: string, connection: Connection) {
    if (this.goingOffline.has(socketId)) return;
    this.goingOffline.add(socketId);
    const { userId, clientId } = connection.grant;
    try {
      const result = await this.offlineHandoff?.(userId, clientId) || {};
      connection.socket.send({ type: "offline_ready", ...result });
    } catch (error: any) {
      connection.socket.send({ type: "offline_ready", error: String(error?.message || error).slice(0, 300) });
    }
    this.goingOffline.delete(socketId);
    this.close(socketId, true);
  }

  /** A result posted over HTTP; the response is its acknowledgement. */
  async upload(request: Request, value: Obj) {
    const grant = await this.authorize(request), instance = request.headers.get("x-vega-instance");
    assert(await this.valid(grant), "Client authorization revoked");
    assert(value && typeof value === "object" && value.type === "result", "Invalid client result");
    assert(this.hub.active(grant.userId, grant.clientId)?.instance === instance, "Agent disconnected");
    return this.hub.result(grant.userId, { id: value.id, result: value.result, instance });
  }
  async revoke(userId: string, clientId?: string) {
    this.invalidateGrantCache(userId, clientId);
    for (const grant of await this.store.objects<Grant>("client-token")) {
      if (grant.userId === userId && (!clientId || grant.clientId === clientId)) await this.store.remove("client-token", grant.hash);
    }
    this.invalidateGrantCache(userId, clientId);
    for (const [id, connection] of this.connections) {
      if (connection.grant.userId === userId && (!clientId || connection.grant.clientId === clientId)) this.close(id, true);
    }
    const agent = clientId ? this.hub.active(userId, clientId) : undefined;
    if (agent) this.hub.disconnect(userId, agent.instance);
    else if (!clientId) this.hub.disconnect(userId);
  }
  close(id: string, permanent = false) {
    const connection = this.connections.get(id);
    if (!connection) return;
    this.connections.delete(id);
    if (connection.details) {
      this.relay?.disconnect(connection.grant.userId, connection.grant.clientId, connection.transport);
      if (permanent) this.hub.disconnect(connection.grant.userId, connection.details.instance, connection.transport);
      else this.hub.suspend(connection.grant.userId, connection.details.instance, connection.transport);
    }
    connection.socket.close(1000, "Client connection closed");
  }

  /** 任务栏状态推送：engine 任务/会话状态一变就调，把五档算好的 Status 下发给这台客户端。 */
  async pushStatus(userId: string, clientId?: string) {
    if (!this.statusFor) return;
    for (const connection of this.connections.values()) {
      if (connection.grant.userId !== userId || (clientId && connection.grant.clientId !== clientId)) continue;
      const status = await this.statusFor(connection.grant.userId, connection.grant.clientId).catch(() => undefined);
      if (status) connection.socket.send({ type: "task_status", status });
    }
  }
  private async runtimePayload(userId: string) {
    const view = await this.runtime?.view(userId).catch(() => undefined);
    return view ? { runtime: view } : {};
  }
  /** 把最新的主从视图推给该账户下所有仍连着的客户端。 */
  async pushRuntime(userId: string) {
    const view = await this.runtime?.view(userId).catch(() => undefined);
    if (!view) return;
    for (const connection of this.connections.values()) {
      if (connection.grant.userId !== userId || !connection.details) continue;
      connection.socket.send({ type: "runtime", ...view });
    }
  }

  closeAll() {
    clearInterval(this.timer);
    this.auth.events.off("revoke", this.onRevoke);
    this.deviceRequests.clear();
    this.invalidateGrantCache();
    for (const id of this.connections.keys()) this.close(id, true);
  }
}
