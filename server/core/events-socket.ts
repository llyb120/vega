import { randomUUID } from "node:crypto";
import { AuthError, check, type Auth, type Principal } from "./auth";
import type { Engine } from "./engine";
import { eventAllowed } from "./http-auth";
import { SseChannels, WORLD_EPHEMERAL_HIGH_WATER, sseFrame, type Request, type SendOptions, type Wire } from "./sse";
import { assert, type Obj } from "./util";
import { TOWN_EPHEMERAL_EVENTS, isTownEventType } from "../../shared/town-types";
import { isUnreadAssistantMessage } from "./store";
import { redactSseEventForViewer } from "./user-config";

type Socket = Wire;
type Ticket = { hash: string; until: number };
type Entry = {
  seq: number;
  at: number;
  value: Obj;
  frameAdmin?: string;
  frameUser?: string;
  valueUser?: Obj;
};
export type EventsOptions = {
  /** Server heartbeat and dead-peer check interval. */
  heartbeatMs?: number;
  /** Window in which streamed deltas of one session are merged into one event. */
  coalesceMs?: number;
  /** Live connections per account; zombies are reaped by the heartbeat so honest tabs are not starved. */
  perUser?: number;
  /** Replay window for reconnects. */
  replayMs?: number;
  replayEvents?: number;
  /** Optional non-admin event redactor (defaults to opaque admin model redaction). */
  redactForNonAdmin?: (value: Obj) => Obj;
};
/** Only the conversation(s) a page shows need token streams and per-tool detail. */
const STREAM = new Set(["text_delta", "thinking_delta", "tool_start", "tool_parallel", "context_budget"]);
const DELTAS = new Set(["text_delta", "thinking_delta"]);
/** High-frequency living-town movement intents skip the 5000-msg replay buffer and shed first on backpressure. */
export const WORLD_EPHEMERAL = TOWN_EPHEMERAL_EVENTS;
const SOFT_BUFFER = 1 << 20,
  HARD_BUFFER = 8 << 20;

// Only the focused page may receive this small projection, never the shared replay log.
// Rich rows need HTTP for task metadata, viewer-specific rendering and attachment grants.
function liveRow(raw: Obj) {
  const group = raw.type === "group_changed";
  if (!group && (raw.taskId || !["user", "message_end", "steer"].includes(raw.type))) return;
  const m = group ? raw.data?.row : raw.data;
  const session = group ? raw.data?.chatSession : raw.session;
  if (!session || !m || !Number.isSafeInteger(m.seq) || m.seq < 1 || !Number.isSafeInteger(m.at)
    || !["user", "assistant"].includes(m.role) || typeof m.text !== "string" || m.text.length > 4096
    || m.calls?.length || m.tasks?.length || m.taskRefs?.length || m.images?.length || m.files?.length
    || m.quote || m.stepOutput || m.delivery || m.progress || m.notice || m.error || m.runtime
    || m.privateResultRef || m.topicTaskId || m.displayText || m.newTask || m.group
    || m.deliveryVersion || m.deliveryVersionHistory?.length || m.updatedAt) return;
  const { seq, at, role, text, clientMessageId, actorId, replyToSeq } = m;
  const author = m.author && { kind: m.author.kind, id: m.author.id, name: m.author.name };
  const row = { seq, at, role, text, clientMessageId, actorId, replyToSeq, author };
  if (Buffer.byteLength(JSON.stringify(row)) > 8192) return;
  return { key: group ? "g:" + raw.data.groupId : "s:" + session, session, row };
}

/** Shared, replayable metadata. A live chat projection is attached separately on authorized channels. */
export function publicEvent(e: Obj): Obj | undefined {
  if (e.type === "group_changed" && e.data?.row) {
    const { row, chatSession, ...data } = e.data;
    return { ...e, data };
  }
  if (e.type === "tool_progress") return;
  if (e.type === "tool_end")
    return { ...e, data: { call: { id: e.data?.call?.id, name: e.data?.call?.name }, outcome: { error: !!e.data?.outcome?.error } } };
  // Keep the replay buffer independent of message size and viewer permissions.
  if (e.type === "message_end" || e.type === "user" || e.type === "steer") {
    const { data, ...rest } = e;
    if (e.type === "message_end" && data && typeof data === "object") {
      const msgSeq = typeof data.seq === "number" && Number.isSafeInteger(data.seq) && data.seq > 0 ? data.seq : undefined;
      const updated = typeof data.updatedAt === "number" && Number.isSafeInteger(data.updatedAt) && data.updatedAt > 0;
      return {
        ...rest,
        unreadEligible: !updated && isUnreadAssistantMessage(data),
        ...(msgSeq !== undefined ? { messageSeq: msgSeq } : {}),
        ...(updated ? { messageUpdated: true } : {}),
      };
    }
    return rest;
  }
  return e;
}

// Events-only channel: API calls use HTTP. Every event carries a process-wide seq so a reconnect can replay what a
// page missed instead of reloading everything; outside the replay window the page is told to reset.
export class EventsSocket {
  sessions = new Map<string, ReturnType<EventsSocket["session"]>>();
  /** Channels that extra lanes (bulk token deltas) may attach to. */
  channels = new SseChannels();
  tickets = new Map<string, Ticket>();
  epoch = randomUUID().slice(0, 8);
  seq = 0;
  log: Entry[] = [];
  private pending = new Map<string, Obj>();
  private flushTimer?: ReturnType<typeof setTimeout>;
  private heartbeat: ReturnType<typeof setInterval>;
  private options: Required<EventsOptions>;
  constructor(
    public engine: Pick<Engine, "events">,
    public auth: Auth,
    public allow: (...args: Parameters<typeof eventAllowed>) => boolean | Promise<boolean> = eventAllowed,
    options: EventsOptions = {},
  ) {
    this.options = {
      heartbeatMs: 20000,
      coalesceMs: 40,
      perUser: 12,
      replayMs: 120000,
      replayEvents: 5000,
      redactForNonAdmin: (value: Obj) => redactSseEventForViewer(value, false),
      ...options,
    };
    engine.events.on("event", this.ingest);
    this.heartbeat = setInterval(async () => await this.beat(), this.options.heartbeatMs);
    this.heartbeat.unref?.();
  }
  async ticket(principal: Principal, verified = false) {
    assert(verified || await this.auth.resolveHash(principal.hash), "登录已失效");
    for (const [id, ticket] of this.tickets)
      if (ticket.until < Date.now()) this.tickets.delete(id);
    assert(this.tickets.size < 256, "实时连接票据过多");
    const id = randomUUID() + randomUUID();
    this.tickets.set(id, { hash: principal.hash, until: Date.now() + 15000 });
    return { ticket: id };
  }
  async identity(request: Request, verified?: Principal) {
    const url = new URL(request.url),
      origin = process.env.VEGA_PUBLIC_URL
        ? new URL(process.env.VEGA_PUBLIC_URL).origin
        : url.origin,
      // 浏览器对同源 GET 不发 Origin（事件流就是一条 GET），所以没有 Origin 不算跨站；
      // 跨站请求仍被自己的 sec-fetch-site 和「响应不带 CORS 头」挡住。
      sent = request.headers.get("origin");
    assert(
      (!sent || sent === origin) &&
        !["cross-site", "same-site"].includes(request.headers.get("sec-fetch-site") || ""),
      "不允许跨站连接",
    );
    if (verified) return verified;
    const token = (request.headers.get("cookie") || "")
      .split(";")
      .map((v) => v.trim())
      .find((v) => v.startsWith("vega_session="))
      ?.slice("vega_session=".length);
    const principal = await this.auth.authenticate(token);
    assert(principal, "登录已失效");
    return principal;
  }
  async authorize(request: Request, consume = false, verified?: Principal) {
    const principal = await this.identity(request, verified),
      id = new URL(request.url).searchParams.get("ticket") || "",
      ticket = this.tickets.get(id);
    assert(principal && ticket?.hash === principal.hash, "连接票据已失效");
    assert(ticket.until >= Date.now(), "连接票据已过期");
    if (consume) this.tickets.delete(id);
    return { principal };
  }
  async open(socket: Socket, principal: Principal) {
    const mine = [...this.sessions.values()].filter((s) => s.principal.user.id === principal.user.id);
    if (mine.length >= this.options.perUser) {
      socket.close(4429, "实时连接过多，请关闭部分页面");
      return;
    }
    assert(this.sessions.size < 4096, "实时连接过多");
    const url = new URL(socket.request.url);
    const session = this.session(socket, principal);
    this.sessions.set(socket.id, session);
    this.auth.events.on("logout", session.logout);
    this.auth.events.on("revoke", session.revoke);
    session.subscribe((url.searchParams.get("sessions") || "").split(",").filter(Boolean));
    session.subscribeChat(url.searchParams.get("chat"));
    session.subscribeTown(url.searchParams.get("town"));
    const [epoch, since] = (url.searchParams.get("since") || "").split(":"),
      from = Number(since),
      first = this.log[0]?.seq ?? this.seq + 1,
      replay = epoch === this.epoch && Number.isSafeInteger(from) && from >= first - 1 && from <= this.seq;
    if (replay) for (const entry of this.log) if (entry.seq > from) session.deliver(entry);
    const ready = { type: "ready", epoch: this.epoch, seq: this.seq, replayed: replay };
    session.ordered(() => session.send(ready));
  }
  session(socket: Socket, principal: Principal) {
    let tail: Promise<unknown> = Promise.resolve();
    let chat = "";
    const subscribeChat = (key: unknown) => { chat = typeof key === "string" && /^[sg]:[\w-]{1,100}$/.test(key) ? key : ""; };
    const subscribed = new Set<string>(),
      townGroups = new Set<string>(),
      allowed = new Map<string, { ok: boolean; until: number }>(),
      close = (code = 1000, reason = "连接已关闭") => {
        if (!this.sessions.has(socket.id)) return;
        this.close(socket.id);
        try { socket.close(code, reason); } catch {}
      },
      send = (value: Obj, options?: SendOptions) => {
        if (this.sessions.has(socket.id)) socket.send(value, options);
      },
      cacheAllowed = (key: string, ok: boolean) => {
        if (allowed.size > 256) allowed.clear();
        allowed.set(key, { ok, until: Date.now() + 5000 });
      },
      permitted = async (value: Obj) => {
        // A downgrade or revocation invalidates already subscribed dialogs before
        // later messages are delivered, even within the five-second cache window.
        if (value.type === "bot_share_changed" && value.targetUser === principal.user.id) allowed.clear();
        // Session, employee and town group events dominate; their permission is stable for a few seconds.
        const key = value.targetUser ? ""
          : typeof value.session === "string" ? "s:" + value.session
          : typeof value.data?.groupId === "string" && isTownEventType(value.type) ? "g:" + value.data.groupId
          : typeof value.data?.employeeId === "string" && !value.data.deleted ? (value.type === "employee_changed" ? "summary:" : "e:") + value.data.employeeId
          : "";
        const hit = key && allowed.get(key);
        if (hit && hit.until > Date.now()) return hit.ok;
        const ok = await this.allow(principal.user, value);
        if (key) cacheAllowed(key, ok);
        return ok;
      },
      // Permission checks may read the database; one chain per socket keeps events in order.
      ordered = (fn: () => unknown) => { tail = tail.then(fn).catch(() => {}); },
      deliver = (entry: Entry, live?: ReturnType<typeof liveRow>) => ordered(async () => {
        if (!this.sessions.has(socket.id)) return;
        const ephemeral = WORLD_EPHEMERAL.has(entry.value.type);
        if (ephemeral) {
          if (townMode === "none") return;
          const gid = entry.value.data?.groupId;
          if (townMode === "groups" && (!gid || !townGroups.has(gid))) return;
        }
        const data = STREAM.has(entry.value.type);
        if (data && !subscribed.has(entry.value.session)) return;
        if (!(await permitted(entry.value))) return;
        const buffered = socket.buffered;
        if (buffered > HARD_BUFFER) return close(4408, "网络拥堵，实时连接已重置");
        // High-frequency world intents shed first before token streams; reliable town drama stays on lane 0.
        if (ephemeral && buffered > WORLD_EPHEMERAL_HIGH_WATER) return;
        // A slow link sheds token streams first; message_end/done still arrive and trigger a refresh.
        if (buffered > SOFT_BUFFER && data) return;
        const isAdmin = principal.user.role === "admin";
        let payload: Obj;
        let frame: string;
        if (isAdmin) {
          payload = entry.value;
          frame = (entry.frameAdmin ??= sseFrame(entry.value));
        } else {
          payload = (entry.valueUser ??= this.options.redactForNonAdmin(entry.value));
          frame = (entry.frameUser ??= payload === entry.value
            ? (entry.frameAdmin ??= sseFrame(entry.value))
            : sseFrame(payload));
        }
        // A group notification targets a user, but its content still needs a fresh session check.
        if (live && chat === live.key && buffered < SOFT_BUFFER) {
          const mayRead = await this.allow(principal.user, { type: "subscribe", session: live.session });
          if (!this.sessions.has(socket.id)) return;
          if (mayRead && chat === live.key) {
            payload = { ...payload, chatRow: live.row };
            frame = sseFrame(payload);
          }
        }
        socket.send(
          payload,
          ephemeral ? { ephemeral: true, frame } : data ? { data: true, key: entry.value.session, frame } : { frame },
        );
      }),
      subscribe = (ids: unknown) => {
        subscribed.clear();
        if (Array.isArray(ids))
          for (const id of ids.slice(0, 16))
            if (typeof id === "string" && /^[\w-]{1,80}$/.test(id)) subscribed.add(id);
      },
      subscribeTown = (raw: unknown) => {
        townGroups.clear();
        if (raw === null || raw === undefined || raw === "" || raw === "all") {
          townMode = "all";
          return;
        }
        if (raw === "none" || raw === "0" || raw === "off" || raw === false) {
          townMode = "none";
          return;
        }
        const list = Array.isArray(raw) ? raw : String(raw).split(",");
        for (const item of list.slice(0, 16)) {
          const id = String(item || "").trim();
          if (/^[\w-]{1,80}$/.test(id)) townGroups.add(id);
        }
        townMode = townGroups.size > 0 ? "groups" : "none";
      },
      logout = (hash: string) => {
        if (hash === principal.hash) close(4401, "登录已失效");
      },
      revoke = (userId: string) => {
        if (userId === principal.user.id) close(4401, "账号权限已变化");
      };
    let townMode: "all" | "groups" | "none" = "all";
    return { close, send, deliver, ordered, subscribe, subscribeChat, subscribeTown, cacheAllowed, logout, revoke, principal, subscribed, townGroups, get buffered() { return socket.buffered; } };
  }
  /** In-place subscription update for an active SSE channel (verifies channel ownership and per-session read permission). */
  async subscribeByChannel(channelId: string, principal: Principal, ids: unknown, town?: unknown, chat?: unknown): Promise<string[]> {
    check(typeof channelId === "string" && channelId.length > 0 && channelId.length <= 128, 400, "Invalid realtime channel");
    check(Array.isArray(ids), 400, "Invalid sessions list");
    check(ids.length <= 32, 400, "Too many subscribed sessions");
    const session = this.sessions.get(channelId);
    check(session, 404, "实时连接已失效，请重新连接");
    check(
      session.principal.hash === principal.hash && session.principal.user.id === principal.user.id,
      403,
      "无权操作此实时连接",
    );
    if (this.channels.has(channelId)) {
      try {
        this.channels.owned(channelId, principal.hash);
      } catch {
        throw new AuthError(403, "无权操作此实时连接");
      }
    }
    const unique: string[] = [];
    const seen = new Set<string>();
    let inlineTown: string[] | "none" | undefined;
    for (const id of ids) {
      check(typeof id === "string" && /^[\w-]{1,80}$/.test(id), 400, "Invalid session id");
      if (id === "town_none") {
        inlineTown = "none";
        continue;
      }
      if (id.startsWith("town_")) {
        if (inlineTown !== "none") {
          inlineTown = inlineTown || [];
          inlineTown.push(id.slice("town_".length));
        }
        continue;
      }
      if (!seen.has(id) && unique.length < 16) {
        seen.add(id);
        unique.push(id);
      }
    }
    const allowedIds = (
      await Promise.all(
        unique.map(async (id) => {
          let ok = false;
          try {
            ok = !!(await this.allow(principal.user, { type: "subscribe", session: id }));
          } catch {
            ok = false;
          }
          session.cacheAllowed("s:" + id, ok);
          return ok ? id : undefined;
        }),
      )
    ).filter((id): id is string => typeof id === "string");
    const live = this.sessions.get(channelId);
    check(live && live === session && live.principal.hash === principal.hash, 404, "实时连接已失效，请重新连接");
    live.subscribe(allowedIds);
    if (chat !== undefined) live.subscribeChat(chat);
    if (town !== undefined) live.subscribeTown(town);
    else if (inlineTown !== undefined) live.subscribeTown(inlineTown);
    return allowedIds;
  }
  /** Engine event intake: merge token deltas briefly, keep per-session order, number and fan out. */
  ingest = (raw: Obj) => {
    const value = publicEvent(raw);
    if (!value) return;
    if (DELTAS.has(value.type) && typeof value.data === "string" && value.session) {
      const key = value.session + "\0" + value.type,
        held = this.pending.get(key);
      if (held) held.data += value.data;
      else this.pending.set(key, { ...value });
      this.flushTimer ??= setTimeout(() => this.flush(), this.options.coalesceMs);
      return;
    }
    if (value.session) this.flush(value.session);
    this.publish(value, liveRow(raw));
  };
  flush(session?: string) {
    for (const [key, value] of this.pending) {
      if (session && value.session !== session) continue;
      this.pending.delete(key);
      this.publish(value);
    }
    if (!this.pending.size && this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
  }
  private publish(value: Obj, live?: ReturnType<typeof liveRow>) {
    // High-frequency ephemeral world movement intents skip the 5000-msg replay buffer and global seq counter.
    if (WORLD_EPHEMERAL.has(value.type)) {
      const entry: Entry = { seq: 0, at: Date.now(), value };
      for (const session of [...this.sessions.values()]) session.deliver(entry);
      return;
    }
    const seq = ++this.seq,
      entry: Entry = { seq, at: Date.now(), value: { ...value, seq } };
    this.log.push(entry);
    const horizon = Date.now() - this.options.replayMs;
    let drop = 0;
    while (drop < this.log.length && (this.log.length - drop > this.options.replayEvents || this.log[drop].at < horizon)) drop++;
    if (drop) this.log.splice(0, drop);
    for (const session of [...this.sessions.values()]) session.deliver(entry, live);
  }
  /** Re-check logins, drop peers that stopped reading, and give every page a cursor when nothing it may see happened. */
  async beat() {
    const sessions = [...this.sessions.values()];
    if (!sessions.length) return;
    // Deduplicate by unique login hash and validate concurrently instead of serially per connection.
    const uniqueHashes = [...new Set(sessions.map((s) => s.principal.hash))];
    const validity = new Map<string, boolean>();
    await Promise.all(
      uniqueHashes.map(async (hash) => {
        try {
          validity.set(hash, !!(await this.auth.resolveHash(hash)));
        } catch {
          validity.set(hash, false);
        }
      }),
    );
    const heartbeat = { type: "heartbeat", epoch: this.epoch, seq: this.seq };
    const frame = sseFrame(heartbeat);
    for (const session of sessions) {
      if (!validity.get(session.principal.hash)) {
        session.close(4401, "登录已失效");
        continue;
      }
      if (session.buffered > HARD_BUFFER) {
        session.close(4408, "网络拥堵，实时连接已重置");
        continue;
      }
      session.send(heartbeat, { frame });
    }
  }
  close(id: string) {
    const session = this.sessions.get(id);
    if (!session) return;
    this.sessions.delete(id);
    this.auth.events.off("logout", session.logout);
    this.auth.events.off("revoke", session.revoke);
  }
  closeAll() {
    clearInterval(this.heartbeat);
    this.flush();
    this.engine.events.off("event", this.ingest);
    this.tickets.clear();
    for (const session of [...this.sessions.values()]) session.close(1001, "服务停止");
  }
}
