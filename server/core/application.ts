import { timingSafeEqual, randomBytes } from "node:crypto";
import { Auth } from "./auth";
import { migrateBotGroups } from "./bot-sharing";
import { defaultDbPath, Store } from "./store";
import { Subscriptions } from "./subscriptions";
import { Catalog } from "./catalog";
import { ChromeBridge } from "./chrome-bridge";
import { Chrome } from "./chrome";
import { Engine } from "./engine";
import { HeadlessBrowser } from "./headless";
import { cloudEnabled } from "./cloud";
import { BrowserLive } from "./browser-live";
import { EventsSocket } from "./events-socket";
import { ClientSockets } from "./client-socket";
import { PreviewTokens } from "./previews";
import { startBackgroundTokenUsageCostBackfill } from "./token-usage-backfill";
import { closeAllForShutdown } from "./sse";

type SignalTarget = Pick<NodeJS.Process, "prependListener" | "off" | "listenerCount">;

export type PreShutdownResources = {
  engine: {
    beginDrain?: () => void;
    employee: { beginDrain?: () => void };
    close(): Promise<void>;
  };
  eventsSocket: { closeAll(): void };
  clientSockets: { closeAll(): void };
  browserLive: { close(): Promise<void> };
  employeeLives: Map<string, { close(): Promise<void> }>;
  headless: { close(): Promise<void> };
  store: { close(): Promise<void> };
  stopBackground?: () => void;
};

export function createShutdownLifecycle(
  resources: PreShutdownResources,
  opts?: {
    retryMs?: number;
    signals?: string[];
    disabled?: boolean;
    target?: SignalTarget;
    rethrowSignal?: (signal: NodeJS.Signals) => void;
    closeGlobalStreams?: (retryMs: number) => void;
  },
) {
  const retryMs = opts?.retryMs ?? 2000;
  const target: SignalTarget = opts?.target ?? process;
  const signals = (
    opts?.signals ??
    (process.env.NITRO_SHUTDOWN_SIGNALS || "SIGTERM SIGINT").split(/\s+/).filter(Boolean)
  ) as NodeJS.Signals[];
  const disabled = opts?.disabled ?? Boolean(process.env.NITRO_SHUTDOWN_DISABLED);
  const closeStreams = opts?.closeGlobalStreams ?? ((ms) => closeAllForShutdown(ms));

  let streamsClosed = false;
  let liveCloses: Promise<void>[] = [];
  let closePromise: Promise<void> | undefined;
  let detached = false;

  const preShutdown = () => {
    if (streamsClosed) return;
    streamsClosed = true;
    // Pause new turns/tasks immediately while HTTP sockets drain before Nitro's close hook runs.
    try { resources.stopBackground?.(); } catch {}
    try { resources.engine.beginDrain?.(); } catch {}
    try { resources.engine.employee.beginDrain?.(); } catch {}
    // Emit `retry:` and end every active SSE response BEFORE Nitro's http-graceful-shutdown
    // blocks inside waitForReadyToShutDown() skipping `res.headersSent === true` streams.
    try { closeStreams(retryMs); } catch {}
    try { resources.eventsSocket.closeAll(); } catch {}
    try { resources.clientSockets.closeAll(); } catch {}
    liveCloses = [
      Promise.resolve().then(() => resources.browserLive.close()).catch(() => {}),
      ...[...resources.employeeLives.values()].map((live) =>
        Promise.resolve().then(() => live.close()).catch(() => {}),
      ),
    ];
  };

  const listeners = new Map<NodeJS.Signals, () => void>();
  const detachSignals = () => {
    if (detached) return;
    detached = true;
    for (const [signal, listener] of listeners) {
      target.off(signal, listener);
    }
    listeners.clear();
  };

  if (!disabled) {
    for (const signal of signals) {
      const listener = () => {
        preShutdown();
        // If no other listener (e.g., Nitro's GracefulShutdown) is installed on this signal,
        // avoid swallowing termination: remove our listener and re-raise the signal.
        if (target.listenerCount(signal) <= 1) {
          detachSignals();
          if (opts?.rethrowSignal) opts.rethrowSignal(signal);
          else {
            try { process.kill(process.pid, signal); } catch {}
          }
        }
      };
      listeners.set(signal, listener);
      target.prependListener(signal, listener);
    }
  }

  const closeAll = () => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      detachSignals();
      preShutdown();
      await Promise.allSettled(liveCloses);
      await resources.headless.close();
      await resources.engine.close();
      await resources.store.close();
    })();
    return closePromise;
  };

  return { preShutdown, closeAll, detachSignals };
}
export type Application = {
  store: Store;
  engine: Engine;
  token: string;
  auth: Auth;
  browserLive: BrowserLive;
  employeeLives: Map<string, BrowserLive>;
  eventsSocket: EventsSocket;
  clientSockets: ClientSockets;
  headless: HeadlessBrowser;
  previewTokens: PreviewTokens;
  lockLost: boolean;
  lockLostReason?: string;
  stopBackground?: () => void;
};
let application: Application | undefined;
export function shouldExitOnLockLost(env = process.env): boolean {
  const raw = env.VEGA_EXIT_ON_LOCK_LOST?.trim().toLowerCase();
  return raw === "1" || raw === "true";
}
export function handleLockLost(
  target: {
    lockLost: boolean;
    lockLostReason?: string;
    engine: { employee: { close(reason?: string): void } };
  },
  reason: string,
  opts?: { env?: NodeJS.ProcessEnv; exit?: () => void },
) {
  target.lockLost = true;
  target.lockLostReason = reason;
  console.error("[Vega] 数据库单活锁已丢失，已停止本实例任务调度以防止与新实例冲突：", reason);
  target.engine.employee.close(reason ? `Server shutting down (${reason})` : "Server shutting down");
  if (shouldExitOnLockLost(opts?.env)) {
    console.error("[Vega] VEGA_EXIT_ON_LOCK_LOST=1，触发优雅退出以便编排器重启恢复。");
    if (opts?.exit) {
      opts.exit();
    } else {
      try {
        process.kill(process.pid, "SIGTERM");
      } catch {
        process.exit(1);
      }
      const fallback = setTimeout(() => process.exit(1), 15_000);
      fallback.unref?.();
    }
  }
}
export function app() {
  if (!application) throw Error("Vega is not initialized");
  return application;
}
export async function initialize(pageScript: string, livePageScript: string) {
  if (application) return application;
  const store = await Store.open();
  await migrateBotGroups(store);
  const subscriptions = new Subscriptions(store),
    catalog = new Catalog(store, subscriptions),
    bridge = new ChromeBridge(false, pageScript),
    chrome = new Chrome(store, bridge, pageScript, "experience", livePageScript),
    engine = await Engine.create(store, catalog, chrome);
  const backgroundAbort = new AbortController();
  const lockState: {
    lockLost: boolean;
    lockLostReason?: string;
    engine: Engine;
  } = { lockLost: false, engine };
  store.db.onLockLost = (reason) => {
    backgroundAbort.abort();
    handleLockLost(lockState, reason);
    if (application) {
      application.lockLost = true;
      application.lockLostReason = reason;
    }
  };
  catalog.refreshPrices = true;
  void catalog.modelMetadata(true);
  const token = process.env.VEGA_TOKEN || randomBytes(32).toString("base64url");
  if (token.length < 16)
    throw Error("VEGA_TOKEN must be at least16 characters");
  const auth = new Auth(store, token);
  auth.events.on("revoke", (id) => engine.localAgents.disconnect(id));
  if (!await auth.hasUsers())
    console.info(
      "[Vega] Create the first administrator using the setup token" +
        (process.env.VEGA_TOKEN ? " configured in VEGA_TOKEN." : ": " + token),
    );
  application = {
    store,
    engine,
    token,
    auth,
    browserLive: new BrowserLive(chrome, auth),
    employeeLives: new Map(),
    eventsSocket: new EventsSocket(engine, auth),
    clientSockets: new ClientSockets(store, auth, engine.localAgents, async (clientId) => await engine.clientInUse(clientId), engine.relay, (session, reason) => {
      // Esc 叫停：客户端上报“用户亲手按了 Esc”，服务端停掉占用桌面的那个会话。
      engine.cancel(session, reason);
      return engine.active.has(session);
    }, async (userId, clientId) => await engine.taskStatusFor(userId, clientId), async (userId, clientId) => await engine.handoffs.offline(clientId, userId)),
    headless: new HeadlessBrowser(),
    previewTokens: new PreviewTokens(),
    lockLost: lockState.lockLost,
    lockLostReason: lockState.lockLostReason,
    stopBackground: () => backgroundAbort.abort(),
  };
  const dbPath = defaultDbPath();
  if (!cloudEnabled()) {
    await application.headless.start(dbPath);
    await bridge.start();
  }
  await engine.restoreDmRoutes();
  await engine.employee.start();
  await engine.taskTabs.restore();
  engine.statusPush = (userId, clientId) => void application!.clientSockets.pushStatus(userId, clientId);
  engine.runtimePush = (userId) => void application!.clientSockets.pushRuntime(userId);
  engine.isBrowserLiveActive = (profileKey) => {
    const live = application?.employeeLives.get(profileKey);
    if (!live) return false;
    if (live.sessions.size > 0) return true;
    const now = Date.now();
    for (const t of live.tickets.values()) {
      if (t.until >= now) return true;
    }
    return false;
  };
  application.clientSockets.runtime = {
    view: (userId) => engine.clientsView(userId),
  };
  void import("./matter-outcomes").then(({backfillMatterOutcomes})=>backfillMatterOutcomes(store,backgroundAbort.signal)).catch(err=>{
    if(!backgroundAbort.signal.aborted)console.warn("事项历史引用索引暂未完成；下次启动将继续",err instanceof Error?err.name:"error");
  });
  void import("./bot-artifact-index").then(({backfillBotArtifacts})=>backfillBotArtifacts(store,backgroundAbort.signal)).catch(err=>{
    if(!backgroundAbort.signal.aborted)console.warn("产物历史索引暂未完成；下次启动将继续",err instanceof Error?err.name:"error");
  });
  void import("./bot-artifact-archive").then(({backfillArchivedBotArtifacts})=>backfillArchivedBotArtifacts(store,backgroundAbort.signal)).catch(err=>{
    if(!backgroundAbort.signal.aborted)console.warn("旧归档产物索引暂未完成；下次启动将继续",err instanceof Error?err.name:"error");
  });
  const backfill = startBackgroundTokenUsageCostBackfill(store, catalog, {
    signal: backgroundAbort.signal,
    shouldStop: () => lockState.lockLost,
    tokenBudget: engine.tokenBudget,
    resolveConfiguredPrice: (parsed) => engine.configuredPriceForUsage(parsed),
  });
  catalog.onMetadataUpdated = () => backfill.trigger();
  engine.onPricingConfigChanged = () => backfill.trigger();
  return application;
}
export async function employeeLive(employeeId?: string) {
  const application = app();
  if (!employeeId) return application.browserLive;
  const employee = await application.engine.employee.for(employeeId);
  const ownerId = (await employee.profile()).ownerId;
  const profileKey = application.engine.browserProfileKey(ownerId);
  const chrome = application.engine.browsers.peek(profileKey);
  if (!chrome) throw Error("热心市民的浏览器尚未启动");
  // One live session per owner profile; employees of the same user share it.
  let live = application.employeeLives.get(profileKey);
  if (live && live.chrome !== chrome) {
    await live.close().catch(() => {});
    application.employeeLives.delete(profileKey);
    live = undefined;
  }
  if (!live) {
    live = new BrowserLive(
      chrome,
      application.auth,
      (principal) => principal.user.role !== "viewer" && principal.user.id === ownerId,
    );
    application.employeeLives.set(profileKey, live);
  }
  return live;
}
/** Fast lookup for live browser input POSTs: locates an already-active employee hub by channel id without DB lookups. */
export async function employeeLiveForChannel(channelId: string, employeeId?: string) {
  const application = app();
  if (!employeeId) return application.browserLive;
  for (const live of application.employeeLives.values()) {
    if (live.channels.has(channelId) || live.sessions.has(channelId)) return live;
  }
  return await employeeLive(employeeId);
}
export function authenticated(value: string, token: string) {
  const a = Buffer.from(value),
    b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}
