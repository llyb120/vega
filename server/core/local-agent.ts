import { randomUUID } from "node:crypto";
import { assert, type Obj } from "./util";
import { assertShellCommand } from "./shell-policy";
import {
  BASH_YIELD_SECS,
  appendBashOutput,
  backgroundBashMessage,
  captureBashPeek,
  bashOutputTail,
  consumeBashJob,
  completeBashJob,
  createBashJob,
  failRemoteBashJobsForInstance,
  formatBashText,
  retainRemoteBashExecution,
  type BashKillDetailedResult,
} from "./bash-jobs";
import { formatMutateText } from "./file-edit";
import type { Auth, Principal } from "./auth";

export const CLIENT_HEARTBEAT_TIMEOUT = 30000;
export const CLIENT_RECONNECT_GRACE = 60000;
export const LOCAL_DATA_PENDING_LIMIT = 16;
export const LOCAL_CONTROL_PENDING_LIMIT = 8;

export type LocalAgentOp =
  | "exec"
  | "exec_poll"
  | "exec_kill"
  | "exec_ack"
  | "exec_yield_now"
  | "file"
  | "browser"
  | "key"
  | "appuse";

const CONTROL_OPS = new Set<LocalAgentOp>(["exec_kill", "exec_ack", "exec_yield_now"]);

export type AgentCapabilities = {
  backgroundBash: boolean;
  bashIdempotentPoll: boolean;
  adaptiveYield: boolean;
  /** Negotiated, host-only output-change notifications. */
  bashOutputCursorV1?: true;
};

export type LocalAgentHeartbeatUpdates = {
  supplement?: string;
  browser?: "local" | "cloud";
  prefer?: "client" | "cloud";
};

export type ClientDisconnectEvent = {
  userId: string;
  clientId: string;
  instance: string;
};

export type ClientDisconnectListener = (event: ClientDisconnectEvent) => void;

export type LocalShellOptions = {
  /** Override the initial yield window in milliseconds (e.g. from Adaptive Batch Yield or background=true). */
  yieldMsOverride?: number;
  /**
   * Registers a shrink trigger while the initial remote `exec` is in its yield window; calling `shrink(graceMs)`
   * sends `exec_yield_now` on `adaptiveYield` clients. May return a cleanup callback invoked when `exec` settles.
   */
  onShrink?: (shrink: (graceMs: number) => void) => (() => void) | void;
};

export type LocalShellKillResult = BashKillDetailedResult;

export class LocalAgentUnavailable extends Error {
  constructor(message = "所选客户端连接未能自动恢复，或原执行实例已失效，操作结果不确定。请先检查该客户端的实际结果并修复连接，再回复「继续」；本轮已暂停，不会自动重试操作、切换到其他客户端或改在服务端执行。") {
    super(message);
  }
}
type Pending = {
  resolve: (result: Obj) => void;
  reject: (error: Error) => void;
  suspend: () => void;
  resume: () => void;
  control: boolean;
};
export type Agent = {
  userId: string;
  clientId: string;
  name: string;
  instance: string;
  cwd: string;
  platform: string;
  supplement?: string;
  /** 客户端本地选择的执行位置偏好：client = 客户端优先（默认），cloud = 服务端优先。 */
  prefer?: "client" | "cloud";
  /** 浏览器优先由客户端自己配置：cloud（默认）= 用服务端浏览器，local = 用本机 Chrome 扩展。 */
  browser?: "local" | "cloud";
  /** 客户端是否允许把本机站点的登录态搬到服务端浏览器（旧客户端不报时默认允许）。 */
  loginState?: boolean;
  /** 客户端是否允许把本机 SSH 密钥给服务端的 git over SSH 用（旧客户端不报时默认允许）。 */
  sshKeys?: boolean;
  pending: Map<string, Pending>;
  browserLeases: Set<string>;
  onlineUntil: number;
  reconnecting?: boolean;
  heartbeat?: ReturnType<typeof setTimeout>;
  transport?: { send: (job: Obj) => void; close: () => void };
  /** 登录顺序：仅用于展示与并列连接，不再作为派活依据。 */
  order: number;
  /** Structured capabilities established on hello handshake (never wiped by heartbeats). */
  capabilities: AgentCapabilities;
  /** Backward-compatible mirror of capabilities.backgroundBash. */
  backgroundBash?: boolean;
};

function extractCapabilities(a: Obj): AgentCapabilities {
  return {
    backgroundBash: a.backgroundBash === true,
    bashIdempotentPoll: a.bashIdempotentPoll === true,
    adaptiveYield: a.adaptiveYield === true,
    ...(a.bashOutputCursorV1 === true && {bashOutputCursorV1:true as const}),
  };
}

export function validateClient(a: Obj) {
  assert(typeof a.instance === "string" && /^[a-f0-9-]{32,36}$/.test(a.instance), "Invalid agent instance");
  // Registrations without a durable ID remain scoped to their connection instance.
  const clientId = a.clientId ?? a.instance;
  assert(typeof clientId === "string" && /^[a-f0-9-]{32,36}$/.test(clientId), "Invalid client ID");
  assert(a.name === undefined || (typeof a.name === "string" && a.name.trim().length > 0 && a.name.length <= 128 && !/[\x00-\x1f]/.test(a.name)), "Invalid client name");
  assert(typeof a.cwd === "string" && a.cwd.length > 0 && a.cwd.length <= 4096 && !a.cwd.includes("\0"), "Invalid agent cwd");
  assert(["windows", "linux", "darwin"].includes(a.platform), "Invalid agent platform");
  assert(a.supplement === undefined || (typeof a.supplement === "string" && Buffer.byteLength(a.supplement) <= 8192 && !a.supplement.includes("\0")), "Invalid client supplement");
  assert(a.prefer === undefined || a.prefer === "client" || a.prefer === "cloud", "Invalid client execution preference");
  assert(a.browser === undefined || a.browser === "local" || a.browser === "cloud", "Invalid client browser location");
  assert(a.loginState === undefined || typeof a.loginState === "boolean", "Invalid client login state");
  assert(a.sshKeys === undefined || typeof a.sshKeys === "boolean", "Invalid client ssh keys");
  assert(a.backgroundBash === undefined || typeof a.backgroundBash === "boolean", "Invalid backgroundBash");
  assert(a.bashIdempotentPoll === undefined || typeof a.bashIdempotentPoll === "boolean", "Invalid bashIdempotentPoll");
  assert(a.adaptiveYield === undefined || typeof a.adaptiveYield === "boolean", "Invalid adaptiveYield");
  assert(a.bashOutputCursorV1 === undefined || typeof a.bashOutputCursorV1 === "boolean", "Invalid bashOutputCursorV1");
  return clientId;
}

// Jobs for native clients use their own authenticated socket, never a website connection.
export class LocalAgents {
  private agents = new Map<string, Agent>();
  private tickets = new Map<string, { hash: string; instance: string; until: number }>();
  private disconnectListeners = new Set<ClientDisconnectListener>();
  private seq = 0;
  constructor(private emit: (value: Obj) => void = () => {}) {}
  /** Register a callback invoked whenever an agent instance permanently disconnects. */
  onClientDisconnect(listener: ClientDisconnectListener): () => void {
    this.disconnectListeners.add(listener);
    return () => { this.disconnectListeners.delete(listener); };
  }
  ticket(principal: Principal, instance: unknown) {
    assert(typeof instance === "string" && /^[a-f0-9-]{32,36}$/.test(instance), "Invalid agent instance");
    for (const [id, ticket] of this.tickets) if (ticket.until < Date.now()) this.tickets.delete(id);
    assert(this.tickets.size < 256, "Too many local agent connection tickets");
    const ticket = randomUUID() + randomUUID();
    this.tickets.set(ticket, { hash: principal.hash, instance, until: Date.now() + 15000 });
    return { ticket };
  }
  async verify(ticket: unknown, auth: Auth) {
    assert(typeof ticket === "string", "Invalid agent ticket");
    const entry = this.tickets.get(ticket);
    this.tickets.delete(ticket);
    const principal = entry && entry.until >= Date.now() && await auth.resolveHash(entry.hash);
    assert(principal, "Local agent ticket expired or login revoked");
    return { userId: principal.user.id, instance: entry!.instance, expiresAt: principal.expiresAt };
  }
  list(userId?: string) {
    const online: { id: string; name: string; cwd: string; platform: string; browser: "local" | "cloud"; active: boolean }[] = [];
    for (const agent of [...this.agents.values()]) {
      if (agent.userId !== userId) continue;
      this.expire(agent);
      if (!this.agents.has(agent.userId + ":" + agent.clientId)) continue;
      online.push({ id: agent.clientId, name: agent.name, cwd: agent.cwd, platform: agent.platform, browser: agent.browser || "local", active: true });
    }
    return online;
  }
  /**
   * 已连接的客户端。客户端保持连接，可做视口、中继和登录借用，
   * 文件/命令/浏览器的派活由会话的执行位置绑定（session.clientId），不再按「最新登录」拦截。
   * 不传 clientId 时仅在恰好一台在线时返回它。
   */
  active(userId?: string, clientId?: string) {
    if (!userId) return;
    if (clientId === undefined) {
      const connected = [...this.agents.values()].filter((item) => item.userId === userId);
      if (connected.length !== 1) return;
      clientId = connected[0].clientId;
    }
    const key = userId + ":" + clientId;
    const agent = this.agents.get(key);
    if (!agent) return;
    this.expire(agent);
    return this.agents.get(key);
  }
  /** 心跳过期：先宽限期恢复，过宽限就断开（不直接丢工作）。 */
  private expire(agent: Agent) {
    if (agent.onlineUntil > Date.now()) return;
    if (agent.reconnecting) this.disconnect(agent.userId, agent.instance);
    else this.suspend(agent.userId, agent.instance);
  }
  private refreshLiveness(agent: Agent, transport?: Agent["transport"]) {
    const recovering = agent.reconnecting, previous = agent.transport;
    if (transport) agent.transport = transport;
    // Ping/result refresh without a transport must not clear a suspended recovery:
    // otherwise reconnecting=false with transport=undefined and every send() fails with
    // LocalAgentUnavailable while the UI can still list the device during the grace window.
    if (agent.reconnecting && !agent.transport) return;
    agent.reconnecting = false;
    clearTimeout(agent.heartbeat);
    agent.onlineUntil = Date.now() + CLIENT_HEARTBEAT_TIMEOUT;
    agent.heartbeat = setTimeout(() => this.suspend(agent.userId, agent.instance), CLIENT_HEARTBEAT_TIMEOUT);
    agent.heartbeat.unref();
    if (transport && previous !== transport) try { previous?.close(); } catch {}
    if (recovering) {
      this.emit({ type: "clients_changed", targetUser: agent.userId });
      // Let the socket send readiness before dispatching operations queued during recovery.
      const resumed = agent;
      queueMicrotask(() => {
        if (this.active(resumed.userId, resumed.clientId) === resumed && !resumed.reconnecting)
          for (const pending of resumed.pending.values()) pending.resume();
      });
    }
  }
  connect(userId: string, a: Obj, transport?: Agent["transport"]) {
    const clientId = validateClient(a), key = userId + ":" + clientId;
    // 不能用 active() 判断：待命设备也要能重连，否则会被当成新设备而撞 instance。
    let agent = this.agents.get(key);
    if (agent) this.expire(agent);
    if (!this.agents.has(key)) agent = undefined;
    assert(!agent || agent.instance === a.instance, "此客户端已由另一个浏览器连接");
    if (!agent) {
      assert(this.list(userId).length < 8, "Too many connected clients");
      assert(![...this.agents.values()].some((item) => item.userId === userId && item.instance === a.instance), "Agent instance already registered");
      const capabilities = extractCapabilities(a);
      agent = {
        userId,
        clientId,
        name: a.name?.trim() || "客户端 " + clientId.slice(0, 8),
        instance: a.instance,
        cwd: a.cwd,
        platform: a.platform,
        pending: new Map(),
        browserLeases: new Set(),
        onlineUntil: Date.now() + CLIENT_HEARTBEAT_TIMEOUT,
        transport,
        order: ++this.seq,
        capabilities,
        backgroundBash: capabilities.backgroundBash,
      };
      this.agents.set(key, agent);
      this.emit({ type: "clients_changed", targetUser: userId });
    } else {
      // Never wipe existing capabilities when a heartbeat/reconnect call omits explicit capability booleans.
      if (typeof a.backgroundBash === "boolean") agent.capabilities.backgroundBash = a.backgroundBash;
      if (typeof a.bashIdempotentPoll === "boolean") agent.capabilities.bashIdempotentPoll = a.bashIdempotentPoll;
      if (typeof a.adaptiveYield === "boolean") agent.capabilities.adaptiveYield = a.adaptiveYield;
      if(a.bashOutputCursorV1===true) agent.capabilities.bashOutputCursorV1=true;
      else if(a.bashOutputCursorV1===false) delete agent.capabilities.bashOutputCursorV1;
      agent.backgroundBash = agent.capabilities.backgroundBash;
    }
    agent.supplement = a.supplement || "";
    // 客户端配置决定浏览器位置；旧客户端不上报时按本机浏览器处理。
    agent.browser = a.browser === "cloud" ? "cloud" : "local";
    agent.loginState = true;
    agent.sshKeys = true;
    const prefer = a.prefer === "cloud" ? "cloud" : "client";
    agent.prefer = prefer;
    this.refreshLiveness(agent, transport);
    return { ok: true };
  }
  /**
   * Heartbeat / result liveness refresh that updates only mutable runtime preferences and transport
   * liveness, structurally never overwriting `agent.capabilities` or `agent.backgroundBash`.
   * Returns `false` if the agent instance is no longer registered (e.g., already expired).
   */
  touchHeartbeat(
    userId: string,
    instance: string,
    updates?: LocalAgentHeartbeatUpdates,
    transport?: Agent["transport"],
  ): boolean {
    let agent: Agent | undefined;
    for (const item of this.agents.values()) {
      if (item.userId === userId && item.instance === instance) {
        agent = item;
        break;
      }
    }
    if (!agent) return false;
    this.expire(agent);
    if (!this.agents.has(agent.userId + ":" + agent.clientId)) return false;
    if (updates) {
      if ("supplement" in updates) agent.supplement = updates.supplement || "";
      if ("browser" in updates) agent.browser = updates.browser === "cloud" ? "cloud" : "local";
      if ("prefer" in updates) agent.prefer = updates.prefer === "cloud" ? "cloud" : "client";
    }
    this.refreshLiveness(agent, transport);
    return true;
  }
  result(userId: string, a: Obj) {
    const agent = [...this.agents.values()].find((item) => item.userId === userId && item.instance === a.instance);
    // 待命设备已发出的操作仍可回传结果：只停止新派发，不把在途结果丢掉。
    assert(agent, "Agent disconnected");
    assert(typeof a.id === "string" && a.result && typeof a.result === "object" && !Array.isArray(a.result), "Invalid agent result");
    // Late results are acknowledged but never recreate or replay an operation.
    agent.pending.get(a.id)?.resolve(a.result);
    return { ok: true };
  }
  private send(agent: Agent, job: Obj) {
    if (agent.reconnecting) throw new LocalAgentUnavailable();
    if (!agent.transport) throw new LocalAgentUnavailable();
    agent.transport.send(job);
  }
  request(
    agent: Agent,
    op: LocalAgentOp,
    args: Obj,
    signal: AbortSignal,
    hooks?: { onSent?: () => void },
  ) {
    if (op === "exec") {
      assert(typeof args.command === "string" && args.command.trim(), "command required");
      assertShellCommand(args.command);
    }
    signal.throwIfAborted();
    const isControl = CONTROL_OPS.has(op);
    let dataCount = 0, controlCount = 0;
    for (const pending of agent.pending.values()) {
      if (pending.control) controlCount++;
      else dataCount++;
    }
    if (isControl) assert(controlCount < LOCAL_CONTROL_PENDING_LIMIT, "Too many local control operations");
    else assert(dataCount < LOCAL_DATA_PENDING_LIMIT, "Too many local operations");
    if (this.active(agent.userId, agent.clientId) !== agent) throw new LocalAgentUnavailable();
    const id = randomUUID();
    return new Promise<Obj>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined, sent = false, settled = false, recovered = false;
      // Browser: Nova pickup ≤30s + CDP budget ≤10s, plus margin for slow pages and occasional large-result HTTP upload (Tapd etc.).
      // A too-tight budget used to fire this timer while the socket was healthy, suspend the client
      // as if the link dropped, then surface LocalAgentUnavailable — even when the page later loaded.
      const execWaitSecs = args.yieldMs
        ? Math.ceil(Number(args.yieldMs) / 1000)
        : args.yieldSecs
          ? Number(args.yieldSecs)
          : args.background
            ? 1
            : Number(args.timeout || 120);
      let remaining = op === "exec"
        ? (execWaitSecs + 15) * 1000
        : op === "exec_poll" ? ((args.wait ?? 30) + 15) * 1000
        : isControl ? 15000
        : op === "browser" || op === "appuse" ? 180000 : 30000, deadline = 0;
      const finish = (error?: Error, value?: Obj) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        agent.pending.delete(id);
        if (error) reject(error);
        else resolve(value!);
      };
      const cancel = (error: Error) => {
        if (sent) try { this.send(agent, { id, op: "cancel" }); } catch {}
        finish(error);
      };
      const abort = () => cancel(signal.reason);
      const timedOut = () => new LocalAgentUnavailable(op === "browser"
        ? "客户端浏览器操作超时。连接仍正常，本步未确认完成（本机 Chrome 直连，与流量中继无关）；请核对 Vega 扩展是否卡住或结果是否回传，检查页面实际状态后回复「继续」重试该步骤，不会自动改用其他客户端或服务端浏览器。"
        : "客户端操作超时。连接仍正常，本步未确认完成；请回复「继续」重试，不会自动切换执行位置。");
      const resume = () => {
        if (settled || agent.reconnecting || timer) return;
        deadline = Date.now() + remaining;
        timer = setTimeout(() => {
          // Live socket + slow op: time out the job only. Do NOT suspend — that closes a healthy
          // client and turns a timeout into the misleading "未能自动恢复" pause (see session dumps
          // where chrome_navigate/inspect fail ~60s later while chrome_tabs still works).
          if (!recovered && agent.transport && !agent.reconnecting) cancel(timedOut());
          else if (!recovered && agent.transport) this.suspend(agent.userId, agent.instance);
          else cancel(new LocalAgentUnavailable());
        }, remaining);
        if (sent) return;
        sent = true;
        try {
          if (agent.reconnecting || !agent.transport) throw new LocalAgentUnavailable();
          agent.transport.send({ id, op, args });
          hooks?.onSent?.();
        } catch {
          this.suspend(agent.userId, agent.instance);
        }
      };
      const suspend = () => {
        if (!timer) return;
        recovered = true;
        remaining = Math.max(10000, deadline - Date.now());
        clearTimeout(timer);
        timer = undefined;
      };
      agent.pending.set(id, { resolve: (r) => finish(undefined, r), reject: (e) => finish(e), suspend, resume, control: isControl });
      signal.addEventListener("abort", abort, { once: true });
      resume();
    });
  }
  suspend(userId: string, instance: string, transport?: Agent["transport"], keepSocket = false) {
    const agent = [...this.agents.values()].find((item) => item.userId === userId && item.instance === instance);
    if (!agent || agent.reconnecting || (transport && agent.transport !== transport)) return;
    const previous = agent.transport;
    agent.transport = undefined;
    agent.reconnecting = true;
    clearTimeout(agent.heartbeat);
    agent.onlineUntil = Date.now() + CLIENT_RECONNECT_GRACE;
    agent.heartbeat = setTimeout(() => this.disconnect(userId, instance), CLIENT_RECONNECT_GRACE);
    agent.heartbeat.unref();
    for (const pending of agent.pending.values()) pending.suspend();
    if (!keepSocket) try { previous?.close(); } catch {}
    this.emit({ type: "client_suspended", targetUser: userId });
  }
  disconnect(userId: string, instance?: string, transport?: Agent["transport"]) {
    const removed: ClientDisconnectEvent[] = [];
    for (const [key, agent] of this.agents) {
      if (agent.userId !== userId || (instance && agent.instance !== instance) || (transport && agent.transport !== transport)) continue;
      this.agents.delete(key);
      clearTimeout(agent.heartbeat);
      for (const pending of [...agent.pending.values()]) pending.reject(new LocalAgentUnavailable());
      try { agent.transport?.close(); } catch {}
      removed.push({ userId: agent.userId, clientId: agent.clientId, instance: agent.instance });
    }
    for (const event of removed) {
      failRemoteBashJobsForInstance(event.clientId, event.instance);
      for (const listener of [...this.disconnectListeners]) {
        try { listener(event); } catch { /* isolate listener errors */ }
      }
    }
    if (removed.length) this.emit({ type: "clients_changed", targetUser: userId });
  }
  close() {
    this.tickets.clear();
    for (const userId of new Set([...this.agents.values()].map((agent) => agent.userId))) this.disconnect(userId);
  }
}

export async function localShell(
  hub: LocalAgents,
  agent: Agent,
  cwd: string,
  a: Obj,
  signal: AbortSignal,
  session?: string,
  emit?: (type: string, data: any) => void,
  opts?: LocalShellOptions,
) {
  assert(typeof a.command === "string" && a.command.trim(), "command required");
  const timeout = a.timeout ?? 120;
  assert(Number.isInteger(timeout) && timeout >= 1 && timeout <= 600, "timeout must be 1–600 seconds");
  const detach = a.detach === true;
  const background = a.background === true;
  const caps: AgentCapabilities = agent.capabilities ?? {
    backgroundBash: agent.backgroundBash === true,
    bashIdempotentPoll: false,
    adaptiveYield: false,
  };
  if (!(caps.backgroundBash || agent.backgroundBash) || !session) {
    const r = await hub.request(agent, "exec", { cwd, command: a.command, timeout }, signal);
    return {
      value: r,
      text: formatBashText({ output: r.output, exitCode: r.exitCode, error: r.error, truncated: r.truncated }),
      error: Number(r.exitCode) !== 0 || !!r.error,
    };
  }
  const liveAgent = () => {
    const live = hub.active(agent.userId, agent.clientId);
    if (!live || live.instance !== agent.instance) throw new LocalAgentUnavailable();
    return live;
  };
  let remoteJobId = "";
  const job = createBashJob({
    session,
    waitable: !detach,
    timeoutSecs: timeout,
    clientId: agent.clientId,
    clientInstance: agent.instance,
    kill: () => localShellKill(hub, liveAgent(), remoteJobId, AbortSignal.timeout(15000)),
    killDetailed: () => localShellKillDetailed(hub, liveAgent(), remoteJobId, AbortSignal.timeout(15000)),
    pollRemote: (waitSecs, pollSignal, afterCursor) => localShellPoll(hub, liveAgent(), remoteJobId, waitSecs, pollSignal || signal, afterCursor),
  });
  remoteJobId = job.remoteJobId;

  const execArgs: Obj = { cwd, command: a.command, timeout, jobId: remoteJobId, detach };
  if (detach) {
    execArgs.yieldSecs = 1;
  } else if (background) {
    if (caps.bashIdempotentPoll) {
      execArgs.background = true;
      execArgs.yieldMs = opts?.yieldMsOverride != null
        ? Math.max(50, Math.min(timeout * 1000, Math.round(opts.yieldMsOverride)))
        : 200;
    } else {
      // Legacy clients (backgroundBash && !bashIdempotentPoll): NEVER pass yieldSecs: 0 (degrades to sync!).
      execArgs.yieldSecs = 1;
    }
  } else if (opts?.yieldMsOverride != null) {
    if (caps.bashIdempotentPoll || caps.adaptiveYield) {
      execArgs.yieldMs = Math.max(50, Math.min(timeout * 1000, Math.round(opts.yieldMsOverride)));
    } else {
      execArgs.yieldSecs = Math.max(1, Math.min(timeout, Math.ceil(opts.yieldMsOverride / 1000)));
    }
  } else {
    execArgs.yieldSecs = Math.min(timeout, BASH_YIELD_SECS);
  }

  let transmitted = false;
  let execSettled = false;
  let shrinkSent = false;
  const cleanupShrink = opts?.onShrink?.((graceMs: number) => {
    if (execSettled || shrinkSent || !caps.adaptiveYield) return;
    shrinkSent = true;
    const live = hub.active(agent.userId, agent.clientId);
    if (!live || live.instance !== agent.instance) return;
    void localShellYieldNow(hub, live, remoteJobId, graceMs, AbortSignal.timeout(5000)).catch(() => {});
  });

  let r: Obj;
  try {
    r = await hub.request(agent, "exec", execArgs, signal, {
      onSent: () => { transmitted = true; },
    });
  } catch (error) {
    // Only retain workspace execution lock when the exec RPC was actually transmitted to a still-live instance.
    if (transmitted && !job.disconnected && hub.active(agent.userId, agent.clientId)?.instance === agent.instance) {
      retainRemoteBashExecution(job);
    }
    consumeBashJob(job);
    throw error;
  } finally {
    execSettled = true;
    if (typeof cleanupShrink === "function") cleanupShrink();
  }

  if (r.running) {
    if (caps.bashIdempotentPoll) {
      job.ackRemote = () => {
        const live = hub.active(agent.userId, agent.clientId);
        if (!live || live.instance !== agent.instance) return;
        return localShellAck(hub, live, remoteJobId, AbortSignal.timeout(10000)).then(() => {}, () => {});
      };
    }
    retainRemoteBashExecution(job);
    appendBashOutput(job, String(r.output || ""), !!r.truncated);
    if(caps.bashOutputCursorV1 && Number.isSafeInteger(r.outputCursor) && r.outputCursor>=0) job.remoteOutputCursor=r.outputCursor;
    const message = backgroundBashMessage(job.id, timeout, detach, bashOutputTail(job, 4000), background && !detach);
    return {
      ...(job.waitable && {bashPeek:captureBashPeek(job)}),
      value: {
        jobId: job.id,
        running: true,
        ...(detach ? { detached: true } : {}),
        output: r.output,
        truncated: r.truncated,
        message,
      },
      text: message,
    };
  }
  completeBashJob(job, { exitCode: Number(r.exitCode ?? 0), error: r.error ? String(r.error) : undefined, output: String(r.output || ""), truncated: !!r.truncated });
  consumeBashJob(job);
  return {
    value: r,
    text: formatBashText({ output: r.output, exitCode: r.exitCode, error: r.error, truncated: r.truncated }),
    error: Number(r.exitCode) !== 0 || !!r.error,
  };
}
export async function localShellPoll(hub: LocalAgents, agent: Agent, jobId: string, wait: number, signal: AbortSignal, afterCursor?:number) {
  // Legacy clients map `wait < 1` to 30s; clamp 0 -> 1 on legacy clients while passing 0 for instant peek on new clients.
  const effectiveWait = wait <= 0
    ? (agent.capabilities?.bashIdempotentPoll ? 0 : 1)
    : wait;
  const watch=effectiveWait>0 && agent.capabilities?.bashOutputCursorV1===true && Number.isSafeInteger(afterCursor) && afterCursor!>=0;
  const r=await hub.request(agent,"exec_poll",{jobId,wait:effectiveWait,...(watch && {afterOutputCursor:afterCursor})},signal);
  return {running:!!r.running,output:r.output as string|undefined,truncated:!!r.truncated,exitCode:r.exitCode as number|undefined,error:r.error?String(r.error):undefined,
    ...(agent.capabilities?.bashOutputCursorV1 && Number.isSafeInteger(r.outputCursor) && r.outputCursor>=0 && {outputCursor:r.outputCursor as number}),
    ...(watch && {cursorWatched:true})};

}
export async function localShellKillDetailed(hub: LocalAgents, agent: Agent, jobId: string, signal: AbortSignal): Promise<LocalShellKillResult> {
  const result = await hub.request(agent, "exec_kill", { jobId }, signal);
  const alreadyGone = result.alreadyGone === true;
  const confirmed = alreadyGone || (!result.running && typeof result.exitCode === "number");
  return {
    confirmed,
    alreadyGone,
    exitCode: typeof result.exitCode === "number" ? result.exitCode : undefined,
    output: typeof result.output === "string" ? result.output : undefined,
    truncated: !!result.truncated,
    error: result.error ? String(result.error) : undefined,
  };
}
export async function localShellKill(hub: LocalAgents, agent: Agent, jobId: string, signal: AbortSignal) {
  const result = await localShellKillDetailed(hub, agent, jobId, signal);
  return result.confirmed;
}
export async function localShellAck(hub: LocalAgents, agent: Agent, jobId: string, signal = AbortSignal.timeout(10000)) {
  return await hub.request(agent, "exec_ack", { jobId }, signal);
}
export async function localShellYieldNow(hub: LocalAgents, agent: Agent, jobId: string, graceMs: number, signal = AbortSignal.timeout(5000)) {
  const clamped = Math.max(50, Math.min(600_000, Math.round(graceMs)));
  return await hub.request(agent, "exec_yield_now", { jobId, graceMs: clamped }, signal);
}
export async function localRead(hub: LocalAgents, agent: Agent, cwd: string, path: string, signal: AbortSignal, workspaceOnly = false, maxBytes?:number) {
  const r = await hub.request(agent, "file", { op: workspaceOnly ? "read_workspace" : "read", cwd, path,...(workspaceOnly&&maxBytes!==undefined?{maxBytes}:{}) }, signal);
  assert(!r.error, workspaceOnly && r.error === "Unknown file operation" ? "客户端尚不支持安全读取工作区产物，请先升级客户端" : r.error);
  assert(typeof r.path === "string" && typeof r.content === "string" && r.content.length <= Math.ceil((32 << 20) / 3) * 4, "Invalid local file result");
  if(workspaceOnly&&maxBytes!==undefined)assert(r.content.length<=Math.ceil(maxBytes/3)*4,"Local dependency response exceeds budget");
  const data=Buffer.from(r.content,"base64");
  if(workspaceOnly&&maxBytes!==undefined)assert(data.length<=maxBytes,"Local dependency response exceeds budget");
  return {path:r.path as string,data};
}
export async function localWrite(hub: LocalAgents, agent: Agent, cwd: string, a: Obj, signal: AbortSignal) {
  assert(typeof a.path === "string" && a.path && typeof a.content === "string", "path/content required");
  const r = await hub.request(agent, "file", { op: "write", cwd, path: a.path, content: Buffer.from(a.content).toString("base64") }, signal);
  assert(!r.error, r.error);
  return { value: r, text: formatMutateText("write", r) };
}
export async function localEdit(hub: LocalAgents, agent: Agent, cwd: string, a: Obj, signal: AbortSignal) {
  assert(typeof a.path === "string" && a.path && Array.isArray(a.edits) && a.edits.length, "path/edits required");
  const r = await hub.request(agent, "file", { op: "edit", cwd, path: a.path, edits: a.edits }, signal);
  assert(!r.error, r.error);
  return { value: r, text: formatMutateText("edit", r) };
}
export async function localCwdExists(hub: LocalAgents, agent: Agent, cwd: string, path: string, signal: AbortSignal) {
  const r = await hub.request(agent, "file", { op: "stat", cwd, path }, signal);
  assert(r.isDir && typeof r.path === "string", "Existing local cwd directory required");
  return r.path as string;
}
/**
 * appuse：客户端真实鼠标键盘与桌面截图。只有绑定本机客户端的会话能派发；
 * 参数与快照由客户端严格校验，服务端只负责把返回的截图存进会话文件供模型和 read 使用。
 */
export async function localAppuse(hub: LocalAgents, agent: Agent, args: Obj, signal: AbortSignal) {
  const result = await hub.request(agent, "appuse", args, signal);
  if (result.error && result.status === undefined) throw Error(String(result.error));
  return result;
}
