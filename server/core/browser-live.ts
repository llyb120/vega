import sharp from "sharp";
import { randomBytes } from "node:crypto";
import type { Auth, Principal } from "./auth";
import type { Chrome } from "./chrome";
import { assertBrowserConnected, browserTarget, remoteKeys } from "./browser-preview";
import { normalizeAction } from "./browser-actions";
import { SseChannels, type Request, type Wire } from "./sse";
import { assert, httpURL, Mutex, sleep, type Obj } from "./util";

type Socket = Wire;
export type LiveCanCheck = (principal: Principal) => boolean | Promise<boolean>;
export type LiveTicketOptions = {
  canUse?: LiveCanCheck;
  canControl?: LiveCanCheck;
  protectTab?: boolean;
};
type Ticket = {
  hash: string;
  tabTag: string;
  until: number;
  canUse?: LiveCanCheck;
  canControl?: LiveCanCheck;
};
type Frame = {
  id: number;
  at: number;
  width: number;
  height: number;
  state: Obj;
  observation: Awaited<ReturnType<Chrome["observe"]>>;
};
const stateExpression =
  "({stamp:__novaWebview.stamp(),viewport:JSON.stringify([visualViewport?.scale,visualViewport?.offsetLeft,visualViewport?.offsetTop]),focus:__novaWebview.inputState(),width:innerWidth,height:innerHeight,url:location.href,title:document.title})";

// shortcut: JPEG snapshot stream (at most 10 fps); use screencast/WebRTC for video-grade motion.
// Frames are ephemeral and acknowledged one at a time; video must never fill SQLite or an input queue.
// An unchanged screen is sent as a tiny "same" frame (fresh state, no image), and a page that has been still
// for a while with no input is sampled at 2 fps instead of 10.
const ACTIVE_MS = 100, IDLE_MS = 500, IDLE_AFTER = 2000;
// Keep acknowledged frames long enough for local-agent CDP + WS + decode latency; page stamp still guards real changes.
const FRAME_HOLD_MS = 10000;
// Re-verify login/permission every 20s while logout/revoke events disconnect live sessions immediately.
const VALID_TTL_MS = 20000;
const MAX_FRAME_WIDTH = 1568, MAX_FRAME_HEIGHT = 1200, MAX_FRAME_PIXELS = 64000000;
const SOF_MARKERS = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

/** Fast zero-decode JPEG dimension reader from SOF marker; returns undefined if not a valid JPEG. */
export function jpegDimensions(buf: Buffer): { width: number; height: number } | undefined {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return;
  let offset = 2;
  while (offset + 1 < buf.length) {
    if (buf[offset] !== 0xff) return;
    while (offset < buf.length && buf[offset] === 0xff) offset++;
    if (offset >= buf.length) return;
    const marker = buf[offset++];
    if (marker === 0xd9 || marker === 0xda) return; // EOI or SOS before SOF
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (offset + 2 > buf.length) return;
    const length = buf.readUInt16BE(offset);
    if (length < 2 || offset + length > buf.length) return;
    if (SOF_MARKERS.has(marker)) {
      if (length < 7) return;
      const height = buf.readUInt16BE(offset + 3);
      const width = buf.readUInt16BE(offset + 5);
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
    offset += length;
  }
}
export class BrowserLive {
  tickets = new Map<string, Ticket>();
  sessions = new Map<string, LiveSession>();
  /** Stream channels, so extra lanes can attach to the same session. */
  channels = new SseChannels();
  controllers = new Map<string, LiveSession>();
  controllerOf(tag: string) {
    return this.controllers.get(tag);
  }
  constructor(
    public chrome: Chrome,
    public auth: Auth,
    public canUse: (principal: Principal) => boolean | Promise<boolean> = (principal) => principal.user.role === "admin",
  ) {
    auth.events.on("logout", this.logout);
    auth.events.on("revoke", this.revoke);
  }
  private logout = (hash: string) => {
    for (const s of this.sessions.values())
      if (s.principal.hash === hash) void s.close(4401, "登录已失效");
  };
  private revoke = (userId: string) => {
    for (const s of this.sessions.values())
      if (s.principal.user.id === userId) void s.close(4401, "账号权限已变化");
  };
  async ticket(principal: Principal, tabTag: unknown, options?: LiveTicketOptions) {
    const current = await this.auth.resolveHash(principal.hash);
    const canUse = options?.canUse || this.canUse;
    const canControl = options?.canControl || canUse;
    assert(
      current && await canUse(current),
      "无权查看此浏览器",
    );
    const allowedControl = Boolean(await canControl(current));
    const tab = await this.chrome
      .tabGate(String(tabTag))
      .run(async () => {
        const tab = await browserTarget(this.chrome, tabTag);
        if (options?.protectTab !== false && allowedControl) {
          await this.chrome.protectTab?.(tab.tag);
        }
        return tab;
      });
    for (const [id, t] of this.tickets)
      if (t.until < Date.now()) this.tickets.delete(id);
    assert(this.tickets.size < 64, "实时浏览器连接过多");
    const ticket = randomBytes(32).toString("base64url");
    this.tickets.set(ticket, {
      hash: principal.hash,
      tabTag: tab.tag,
      until: Date.now() + 15000,
      ...(options?.canUse ? { canUse: options.canUse } : {}),
      ...(options?.canControl ? { canControl: options.canControl } : {}),
    });
    return { ticket, canControl: allowedControl };
  }
  private async authenticateRequest(request: Request) {
    const url = new URL(request.url),
      origin = process.env.VEGA_PUBLIC_URL
        ? new URL(process.env.VEGA_PUBLIC_URL).origin
        : url.origin,
      // 浏览器对同源 GET 不发 Origin（实时画面同样是一条 GET）；跨站请求仍被 sec-fetch-site 与无 CORS 头挡住。
      sent = request.headers.get("origin");
    assert(
      (!sent || sent === origin) &&
        !["cross-site", "same-site"].includes(
          request.headers.get("sec-fetch-site") || "",
        ),
      "不允许跨站连接",
    );
    const token = (request.headers.get("cookie") || "")
      .split(";")
      .map((v) => v.trim())
      .find((v) => v.startsWith("vega_session="))
      ?.slice("vega_session=".length);
    const principal = await this.auth.authenticate(token);
    assert(principal, "连接已过期，请重新连接浏览器");
    return principal;
  }
  /** Origin + login only: a `?channel=`/`?lane=` request re-uses the stream's identity without a ticket. */
  async identity(request: Request, channelId?: string) {
    const principal = await this.authenticateRequest(request);
    if (channelId) {
      const session = this.sessions.get(channelId);
      assert(
        session &&
          session.principal.hash === principal.hash &&
          await session.canStillView(principal),
        "连接已过期，请重新连接浏览器",
      );
      return principal;
    }
    assert(await this.canUse(principal), "连接已过期，请重新连接浏览器");
    return principal;
  }
  async authorize(request: Request, consume = false) {
    const principal = await this.authenticateRequest(request);
    const id = new URL(request.url).searchParams.get("ticket") || "",
      ticket = this.tickets.get(id);
    assert(
      ticket &&
        ticket.hash === principal.hash &&
        ticket.until >= Date.now(),
      "连接已过期，请重新连接浏览器",
    );
    const canUse = ticket.canUse || this.canUse;
    assert(await canUse(principal), "连接已过期，请重新连接浏览器");
    if (consume) this.tickets.delete(id);
    return { principal, ticket };
  }
  async open(
    socket: Socket,
    principal: Principal,
    tabTag: string,
    options?: { canUse?: LiveCanCheck; canControl?: LiveCanCheck },
  ) {
    assert(this.sessions.size < 16, "实时浏览器连接过多");
    for (const session of this.sessions.values())
      if (session.principal.hash === principal.hash)
        void session.close(1000, "已在新窗口连接");
    const session = new LiveSession(
      this,
      socket,
      principal,
      tabTag,
      options?.canUse,
      options?.canControl,
    );
    this.sessions.set(socket.id, session);
    void session.run();
  }
  async message(socketId: string, value: Obj, verifiedPrincipal?: Principal) {
    const session = this.sessions.get(socketId);
    if (!session) return;
    // Messages are handled one at a time in arrival order, even though each check awaits storage.
    const handle = async () => {
      try {
        await session.message(value, verifiedPrincipal);
      } catch {
        void session.close(4400, "实时操作消息无效，请重新连接");
      }
    };
    await (session.inbox = session.inbox.then(handle));
  }
  /** One upstream message posted by the viewer; the channel must belong to the same login. */
  async messageByChannel(id: string, principal: Principal, value: Obj, verified = false) {
    this.channels.owned(id, principal.hash);
    return await this.message(id, value, verified ? principal : undefined);
  }
  async close() {
    this.auth.events.off("logout", this.logout);
    this.auth.events.off("revoke", this.revoke);
    this.tickets.clear();
    await Promise.all(
      [...this.sessions.values()].map((s) => s.close(1001, "服务停止")),
    );
  }
}
class LiveSession {
  active = true;
  locked = false;
  wantsControl = false;
  stopping = false;
  claimTask?: Promise<void>;
  inbox = Promise.resolve();
  release?: () => void;
  io = new Mutex();
  observation?: Awaited<ReturnType<Chrome["observe"]>>;
  presented?: Frame;
  acknowledged = new Map<number, Frame>();
  pendingFrame?: Frame;
  frameNumber = 0;
  sequence = 0;
  completedInput = 0;
  pointerPending?: Obj;
  pointerTask = false;
  pointerReleasing = false;
  inputPending = false;
  lastInput = Date.now();
  lastChange = Date.now();
  lastCapture = -Infinity;
  lastShot = "";
  lastSize?: { width: number; height: number };
  mouse?: { x: number; y: number; button: string; frame: Frame; seq: number };
  private humanControlToken?: symbol;
  private humanOperated = false;
  private humanInterruptedAi = false;
  private validUntil = 0;
  private canUseOk = false;
  private canUseUntil = 0;
  private canControlOk = false;
  private canControlUntil = 0;
  private claiming = false;
  private targetVerified = false;
  private canUseCheck: LiveCanCheck;
  private canControlCheck: LiveCanCheck;
  constructor(
    public hub: BrowserLive,
    public socket: Socket,
    public principal: Principal,
    public tabTag: string,
    canUseCheck?: LiveCanCheck,
    canControlCheck?: LiveCanCheck,
  ) {
    this.canUseCheck = canUseCheck || ((p) => hub.canUse(p));
    this.canControlCheck = canControlCheck || this.canUseCheck;
  }
  async canStillView(principal: Principal) {
    return Boolean(await this.canUseCheck(principal));
  }
  async checkCanControl(principal: Principal, force = false) {
    const now = Date.now();
    if (!force && this.canControlOk && now < this.canControlUntil) return true;
    const ok = Boolean(await this.canControlCheck(principal));
    this.canControlOk = ok;
    this.canControlUntil = ok ? Date.now() + VALID_TTL_MS : 0;
    return ok;
  }
  send(value: Obj) {
    if (!this.active) return;
    // The picture is the bulky payload and may take an extra lane; control must stay ordered and immediate.
    this.socket.send(value, value.type === "frame" ? { data: true } : undefined);
  }
  private notExpired(principal: Principal, now: number) {
    return typeof principal.expiresAt !== "number" || principal.expiresAt > now;
  }
  async valid(force = false) {
    if (!this.active) return false;
    const now = Date.now();
    if (!this.notExpired(this.principal, now)) return false;
    if (!force && now < this.validUntil && this.canUseOk && now < this.canUseUntil)
      return true;
    const current = await this.hub.auth.resolveHash(this.principal.hash);
    if (!current || !this.notExpired(current, now)) return false;
    this.principal = current;
    const ok = Boolean(await this.canUseCheck(current));
    this.canUseOk = ok;
    if (!ok) return false;
    if (this.wantsControl || this.locked) {
      const controllable = await this.checkCanControl(current, force);
      if (!controllable) this.releaseControl("操作权限已变更，已切换为查看模式");
    }
    const until = Date.now() + VALID_TTL_MS;
    this.validUntil = until;
    this.canUseUntil = until;
    return true;
  }
  async validFor(verifiedPrincipal: Principal) {
    if (!this.active) return false;
    const now = Date.now();
    if (!this.notExpired(verifiedPrincipal, now)) return false;
    this.principal = verifiedPrincipal;
    if (this.canUseOk && now < this.canUseUntil) {
      if (this.validUntil < this.canUseUntil) this.validUntil = this.canUseUntil;
      return true;
    }
    const ok = Boolean(await this.canUseCheck(verifiedPrincipal));
    this.canUseOk = ok;
    if (!ok) return false;
    if (this.wantsControl || this.locked) {
      const controllable = await this.checkCanControl(verifiedPrincipal, true);
      if (!controllable) this.releaseControl("操作权限已变更，已切换为查看模式");
    }
    const until = Date.now() + VALID_TTL_MS;
    this.canUseUntil = until;
    this.validUntil = until;
    return true;
  }
  async run() {
    try {
      const canControl = await this.checkCanControl(this.principal, true);
      this.send({ type: "ready", tabTag: this.tabTag, mode: "view", canControl });
      let captureFailedAt = 0;
      while (this.active) {
        assert(await this.valid(), "登录已失效");
        if (this.wantsControl && Date.now() - this.lastInput > 30000)
          this.releaseControl("闲置已退出远程操作");
        if (this.pendingFrame) {
          assert(
            Date.now() - this.pendingFrame.at < 10000,
            "画面传输超时，请重新连接",
          );
        } else if (!this.stopping && (!this.wantsControl || this.locked) && performance.now() - this.lastCapture >= this.interval()) {
          const capture = () => this.io.run(async () => {
            if (this.inputPending || this.pointerTask) return;
            this.lastCapture = performance.now(); // monotonic: pacing must not depend on wall-clock jumps
            try {
              await this.capture();
              captureFailedAt = 0;
            } catch (e: any) {
              // Navigation may destroy the context or surface; retry only these read-only captures.
              if (!/Cannot find (?:context with specified id|default execution context)|Execution context was destroyed|Inspected target navigated or closed|No frame for given id found|Unable to capture screenshot|Page not ready/i.test(e.message))
                throw e;
              captureFailedAt ||= Date.now();
              if (Date.now() - captureFailedAt >= 5000) throw e;
              this.observation = undefined;
            }
          });
          if (this.locked) await capture();
          else
            await this.hub.chrome.tabGate(this.tabTag).run(async () => {
              if (this.active && !this.wantsControl) await capture();
            });
        }
        await sleep(ACTIVE_MS);
      }
    } catch (e: any) {
      this.send({ type: "error", reason: e.message });
      await this.close(1011, "实时浏览器连接已停止");
    }
  }
  interval() {
    const now = Date.now();
    return now - this.lastChange > IDLE_AFTER && now - this.lastInput > IDLE_AFTER ? IDLE_MS : ACTIVE_MS;
  }
  async pageState() {
    const chrome = this.hub.chrome;
    if (!this.observation)
      this.observation = await chrome.observe(this.tabTag, "viewport");
    const o = this.observation;
    try {
      const state = await chrome.evaluate(
        this.tabTag,
        o.frames[0],
        stateExpression,
      );
      assert(
        /^(https?:\/\/|about:blank$)/i.test(state.url),
        "此页面不能远程控制",
      );
      state.document = o.pages[0].document;
      if (!state.focus.editable)
        for (let i = 1; i < o.frames.length; i++) {
          if (await chrome.frameFocused(o, i)) {
            const focus = await chrome.evaluate(
              this.tabTag,
              o.frames[i],
              "__novaWebview.inputState()",
            );
            if (focus.editable) {
              state.focus = { ...focus, frame: i };
              break;
            }
          }
        }
      return state as Obj;
    } catch (error) {
      this.observation = undefined;
      throw error;
    }
  }
  async capture() {
    if (!this.active || this.stopping) return;
    const chrome = this.hub.chrome;
    // Enumerate browser tabs only on first capture or after an error; bridge connectedness is still checked each frame.
    if (!this.targetVerified) {
      await browserTarget(chrome, this.tabTag);
      this.targetVerified = true;
    } else {
      assertBrowserConnected(chrome, this.tabTag);
    }
    try {
      const before = await this.pageState();
      const shot = await chrome.cdp(this.tabTag, "Page.captureScreenshot", {
        format: "jpeg",
        quality: 70,
        fromSurface: true,
        captureBeyondViewport: false,
      });
      const after = await this.pageState();
      if (before.stamp !== after.stamp || before.document !== after.document)
        return;
      // Identical capture bytes mean an identical picture: skip the re-encode and the image payload.
      const same = shot.data === this.lastShot && !!this.lastSize;
      let encoded: string | undefined;
      if (!same) {
        const raw = Buffer.from(shot.data, "base64");
        const dims = jpegDimensions(raw);
        if (
          dims &&
          dims.width <= MAX_FRAME_WIDTH &&
          dims.height <= MAX_FRAME_HEIGHT &&
          dims.width * dims.height <= MAX_FRAME_PIXELS
        ) {
          // Fast path: CDP already encoded JPEG within bounds; pass through directly without sharp decode/re-encode.
          encoded = /\s/.test(shot.data) ? raw.toString("base64") : shot.data;
          this.lastSize = dims;
        } else {
          const out = await sharp(raw, {
            limitInputPixels: MAX_FRAME_PIXELS,
          })
            .resize({
              width: MAX_FRAME_WIDTH,
              height: MAX_FRAME_HEIGHT,
              fit: "inside",
              withoutEnlargement: true,
            })
            .jpeg({ quality: 70 })
            .toBuffer({ resolveWithObject: true });
          encoded = out.data.toString("base64");
          this.lastSize = { width: out.info.width, height: out.info.height };
        }
        this.lastShot = shot.data;
        this.lastChange = Date.now();
      }
      if (!this.active) return;
      const frame: Frame = {
        id: ++this.frameNumber,
        at: Date.now(),
        width: this.lastSize!.width,
        height: this.lastSize!.height,
        state: after,
        observation: this.observation!,
      };
      this.pendingFrame = frame;
      this.send({
        type: "frame",
        frameId: frame.id,
        inputSeq: this.completedInput,
        capturedAt: frame.at,
        tabTag: this.tabTag,
        title: after.title,
        url: after.url,
        editable: after.focus.editable,
        width: frame.width,
        height: frame.height,
        ...(encoded ? { data: encoded } : { same: true }),
      });
    } catch (error) {
      this.targetVerified = false;
      throw error;
    }
  }
  async message(message: Obj, verifiedPrincipal?: Principal) {
    assert(
      verifiedPrincipal ? await this.validFor(verifiedPrincipal) : await this.valid(),
      "登录已失效",
    );
    assert(
      message && typeof message === "object" && !Array.isArray(message),
      "消息无效",
    );
    if (message.type === "ping") {
      this.send({ type: "pong" });
      return;
    }
    if (message.type === "frame_ack") {
      // The viewer could not show its last image; the next frame carries a full picture again.
      if (message.resend === true) this.lastShot = "";
      if (this.pendingFrame && this.pendingFrame.id === message.frameId) {
        this.presented = this.pendingFrame;
        this.acknowledged.set(this.presented.id, this.presented);
        // Keep starting frames through a touch hold, within the input freshness window.
        for (const [id, frame] of this.acknowledged)
          if (this.acknowledged.size > 32 || Date.now() - frame.at > FRAME_HOLD_MS)
            this.acknowledged.delete(id);
        this.pendingFrame = undefined;
      }
      return;
    }
    if (message.type === "mode") {
      assert(["view", "control"].includes(message.mode), "控制模式无效");
      if (message.mode === "view") this.releaseControl();
      else await this.claim();
      return;
    }
    assert(
      ["input", "pointer"].includes(message.type) &&
        Number.isSafeInteger(message.seq) &&
        message.seq > this.sequence,
      "不能重复发送操作",
    );
    this.sequence = message.seq;
    if (message.type === "pointer") {
      const mouse = this.mouse, action = message.action;
      assert(this.locked && this.wantsControl && mouse && !this.pointerReleasing &&
        message.dragSeq === mouse.seq && message.frameId === mouse.frame.id &&
        action?.action === "pointer" && ["move", "up"].includes(action.phase) &&
        Object.keys(action).every(key => ["action", "phase", "x", "y"].includes(key)), "拖动状态已失效");
      this.point(mouse.frame, mouse.frame.state, action.x, action.y);
      this.pointerPending = message;
      this.pointerReleasing = action.phase === "up";
      this.lastInput = Date.now();
      if (!this.pointerTask) {
        this.pointerTask = true;
        void this.io.run(async () => {
          while (this.pointerPending) {
            const next = this.pointerPending;
            this.pointerPending = undefined;
            await this.input(next);
            if (!this.mouse) this.pointerPending = undefined;
          }
        }).finally(() => {
          this.pointerTask = false;
          this.pointerReleasing = false;
        });
      }
      return;
    }
    assert(this.locked && !this.inputPending && !this.pointerTask, "请等待操作完成后再输入");
    this.inputPending = true;
    this.lastInput = Date.now();
    void this.io
      .run(() => this.input(message))
      .finally(() => {
        this.inputPending = false;
      });
  }
  private finishHumanControl() {
    const token = this.humanControlToken;
    if (!token) return;
    this.humanControlToken = undefined;
    const operated = this.humanOperated;
    const interrupted = this.humanInterruptedAi;
    this.humanOperated = false;
    this.humanInterruptedAi = false;
    this.hub.chrome.endHumanControl?.(this.tabTag, token, { operated, interrupted });
  }
  async claim() {
    if (this.wantsControl || this.claiming) return;
    if (this.claimTask) {
      this.send({
        type: "mode",
        mode: "view",
        reason: "正在释放控制权，请稍后重试",
      });
      return;
    }
    this.claiming = true;
    let allowed = false;
    try {
      allowed = await this.checkCanControl(this.principal, true);
    } finally {
      this.claiming = false;
    }
    if (!this.active || this.wantsControl || this.claimTask) return;
    if (!allowed) {
      this.send({
        type: "mode",
        mode: "view",
        canControl: false,
        reason: "当前仅可查看；仅任务发起人、热心市民归属用户、群主或管理员可操作此浏览器",
      });
      return;
    }
    const current = this.hub.controllers.get(this.tabTag);
    if (current && current !== this) {
      this.send({
        type: "mode",
        mode: "view",
        reason: "另一位成员正在操作此标签页",
      });
      return;
    }
    this.hub.controllers.set(this.tabTag, this);
    this.wantsControl = true;
    this.lastInput = Date.now();
    this.humanOperated = false;
    const grant = this.hub.chrome.beginHumanControl?.(this.tabTag, () => {
      this.humanInterruptedAi = true;
      if (this.active && this.wantsControl) {
        this.send({
          type: "mode",
          mode: this.locked ? "control" : "waiting",
          reason: "AI 尝试操作此页面，已为你暂停等待；退出操作后 AI 将基于最新画面继续",
        });
      }
    });
    this.humanControlToken = grant?.token;
    this.humanInterruptedAi = Boolean(grant?.pausedAI);
    this.send({
      type: "mode",
      mode: "waiting",
      ...(this.humanInterruptedAi ? { reason: "正在暂停 AI 操作并获取控制权…" } : {}),
    });
    this.claimTask = this.hub.chrome
      .tabGate(this.tabTag)
      .run(async () => {
        if (!this.active || !this.wantsControl) return;
        this.locked = true;
        const released = new Promise<void>((yes) => {
          this.release = yes;
        });
        this.send({
          type: "mode",
          mode: "control",
          ...(this.humanInterruptedAi
            ? { reason: "已暂停 AI 操作，退出操作后 AI 将基于最新画面继续" }
            : {}),
        });
        await released;
        await this.io.run(() => this.releaseMouse());
        this.locked = false;
      })
      .catch(() => {
        void this.close(1011, "浏览器操作锁已释放");
      })
      .finally(() => {
        this.claimTask = undefined;
        this.stopping = false;
        if (this.hub.controllers.get(this.tabTag) === this)
          this.hub.controllers.delete(this.tabTag);
        this.finishHumanControl();
      });
  }
  releaseControl(reason?: string) {
    const hadClaim = !!this.claimTask;
    this.stopping = hadClaim;
    this.wantsControl = false;
    this.pointerPending = undefined;
    this.release?.();
    this.release = undefined;
    if (this.hub.controllers.get(this.tabTag) === this && !this.locked)
      this.hub.controllers.delete(this.tabTag);
    if (!hadClaim) this.finishHumanControl();
    this.send({ type: "mode", mode: "view", reason });
  }
  invalidate() {
    for (const [key, o] of this.hub.chrome.observations)
      if (o.tabTag === this.tabTag) this.hub.chrome.observations.delete(key);
  }
  async releaseMouse() {
    const mouse = this.mouse;
    this.mouse = undefined;
    if (mouse)
      await this.hub.chrome
        .cdp(this.tabTag, "Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: mouse.x,
          y: mouse.y,
          button: mouse.button,
          buttons: 0,
          clickCount: 1,
        })
        .catch(() => {});
  }
  async input(message: Obj) {
    let attempted = false;
    try {
      assert(
        await this.valid() && this.locked && this.wantsControl,
        "远程控制已停止",
      );
      const chrome = this.hub.chrome,
        raw = message.action;
      assert(raw && typeof raw === "object" && !Array.isArray(raw), "操作无效");
      const drag =
        raw.action === "pointer" && ["move", "up"].includes(raw.phase)
          ? this.mouse
          : undefined;
      const frame = drag?.frame || this.acknowledged.get(message.frameId);
      assert(
        frame &&
          frame.id === message.frameId &&
          (drag || Date.now() - frame.at < FRAME_HOLD_MS),
        "画面已过期，请等待实时画面更新",
      );
      const state = await this.pageState();
      // A held drag may scroll its own page; only new inputs require an unchanged, fresh frame.
      assert(
        frame.state.document === state.document &&
          (drag
            ? frame.state.url === state.url &&
              frame.state.width === state.width &&
              frame.state.height === state.height &&
              frame.state.viewport === state.viewport
            : frame.state.stamp === state.stamp),
        "网页或视口已变化，请等待实时画面更新",
      );
      if (raw.action === "pointer") {
        assert(
          Object.keys(raw).every((key) =>
            ["action", "phase", "x", "y"].includes(key),
          ) && ["down", "move", "up"].includes(raw.phase),
          "鼠标操作无效",
        );
        const { x, y } = this.point(frame, state, raw.x, raw.y);
        assert(
          (raw.phase === "down" && !this.mouse) ||
            (raw.phase !== "down" && this.mouse),
          "拖动状态已失效",
        );
        attempted = true;
        this.humanOperated = true;
        this.invalidate();
        this.mouse = { x, y, button: "left", frame, seq: this.mouse?.seq ?? message.seq };
        if (raw.phase === "up" && drag && (drag.x !== x || drag.y !== y))
          await chrome.cdp(this.tabTag, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "left", buttons: 1 });
        await chrome.cdp(this.tabTag, "Input.dispatchMouseEvent", {
          type:
            raw.phase === "down"
              ? "mousePressed"
              : raw.phase === "up"
                ? "mouseReleased"
                : "mouseMoved",
          x,
          y,
          button: "left",
          buttons: raw.phase === "up" ? 0 : 1,
          clickCount: 1,
        });
        if (raw.phase === "up") this.mouse = undefined;
      } else if (["goto", "back", "forward", "reload"].includes(raw.action)) {
        assert(
          Object.keys(raw).every((key) =>
            ["action", ...(raw.action === "goto" ? ["url"] : [])].includes(key),
          ),
          "导航参数无效",
        );
        const url =
          raw.action === "goto"
            ? (assert(
                typeof raw.url === "string" && raw.url.length <= 8192,
                "网址无效",
              ),
              httpURL(raw.url).href)
            : undefined;
        attempted = true;
        this.humanOperated = true;
        this.invalidate();
        await this.releaseMouse();
        await chrome.bridge.request(raw.action, {
          tabTag: this.tabTag,
          ...(url ? { url } : {}),
        });
        this.observation = undefined;
      } else {
        const action = normalizeAction(raw);
        assert(
          ["click_at", "scroll_at", "type", "press"].includes(action.action),
          "不支持的实时操作",
        );
        if (action.action === "press")
          assert(remoteKeys.includes(action.key), "不支持此按键");
        if (action.action === "type" || action.action === "press") {
          const now = await chrome.evaluate(
            this.tabTag,
            this.observation!.frames[state.focus.frame || 0],
            "__novaWebview.inputState()",
          );
          assert(
            now.identity === frame.state.focus.identity &&
              (state.focus.frame || 0) === (frame.state.focus.frame || 0),
            "焦点已变化，请重新点击网页输入框",
          );
          if (action.action === "type")
            assert(now.editable, "请先点击网页中的输入框");
          attempted = true;
          this.humanOperated = true;
          this.invalidate();
          if (action.action === "type")
            await chrome.cdp(this.tabTag, "Input.insertText", {
              text: action.text,
            });
          else await chrome.key(this.tabTag, action.key);
        } else {
          const { x, y } = this.point(frame, state, action.x, action.y);
          attempted = true;
          this.humanOperated = true;
          this.invalidate();
          if (action.action === "scroll_at")
            await chrome.cdp(this.tabTag, "Input.dispatchMouseEvent", {
              type: "mouseWheel",
              x,
              y,
              deltaY: action.delta,
              deltaX: action.delta_x || 0,
            });
          else {
            await chrome.cdp(this.tabTag, "Input.dispatchMouseEvent", {
              type: "mouseMoved",
              x,
              y,
            });
            await chrome.mouse(
              this.tabTag,
              { x, y },
              action.button || "left",
              action.click_count || 1,
            );
          }
        }
      }
      this.completedInput = message.seq;
      this.send({ type: message.type === "pointer" ? "pointer_result" : "input_result", seq: message.seq, dragSeq: message.dragSeq, status: "executed" });
    } catch (e: any) {
      await this.releaseMouse();
      this.completedInput = message.seq;
      this.send({
        type: message.type === "pointer" ? "pointer_result" : "input_result",
        dragSeq: message.dragSeq,
        seq: message.seq,
        status: attempted ? "needs_review" : "not_executed",
        reason: e.message,
      });
      if (attempted)
        this.releaseControl("结果不确定，已退出操作；请核对网页，勿重复提交");
    }
  }
  point(frame: Frame, state: Obj, x: unknown, y: unknown) {
    assert(
      typeof x === "number" &&
        typeof y === "number" &&
        Number.isFinite(x) &&
        Number.isFinite(y) &&
        x >= 0 &&
        y >= 0 &&
        x < frame.width &&
        y < frame.height,
      "坐标超出画面",
    );
    return {
      x: (x * state.width) / frame.width,
      y: (y * state.height) / frame.height,
    };
  }
  async close(code = 1000, reason = "连接已关闭") {
    if (!this.active) return;
    this.active = false;
    this.releaseControl();
    this.hub.sessions.delete(this.socket.id);
    this.socket.close(code, reason);
  }
}
