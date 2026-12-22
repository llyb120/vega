import { dirname, join, resolve } from "node:path";
import { rm } from "node:fs/promises";
import { defaultDbPath, type Store } from "./store";
import { Chrome } from "./chrome";
import { ChromeBridge } from "./chrome-bridge";
import { HeadlessBrowser } from "./headless";
import { privateDownloadReceipt } from "./private-downloads";
import { assert, sleep, workspaceFile } from "./util";
import type { CloudRuntime } from "./cloud";

type StartFailure = { count: number; error: string; at: number; retryAt: number };
export type BrowserInUseContext = {
  now: number;
  lastUsedAt: number;
  chrome: Chrome;
};
type BrowserEntry = {
  chrome: Chrome;
  browser: HeadlessBrowser;
  cloud?: CloudRuntime;
  profile?: string;
  starting?: Promise<Chrome>;
  stopping?: boolean;
  probedAt?: number;
  lastUsedAt?: number;
  failure?: StartFailure;
  proxyTarget?: string;
  proxySynced?: boolean;
  proxyGen?: number;
  proxySync?: Promise<void>;
};

function parseSocksProxy(proxy?: string) {
  if (!proxy) return null;
  const parsed = new URL(proxy);
  const port = Number(parsed.port);
  assert(parsed.protocol === "socks5:" && parsed.hostname && Number.isInteger(port) && port > 0 && port <= 65535, "Invalid SOCKS5 proxy URL");
  return { scheme: "socks5", host: parsed.hostname, port, bypassList: ["127.0.0.1", "localhost", "[::1]"] };
}

function defaultIdleReclaimMs() {
  const raw = Number(process.env.VEGA_BROWSER_IDLE_MS);
  return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : EmployeeBrowsers.IDLE_RECLAIM_MS;
}

// One persistent Chromium + profile per owner (user_*). An owner's employees share it so tabs/logins stay in that user's profile only.
export class EmployeeBrowsers {
  entries = new Map<string, BrowserEntry>();
  static PROBE_TTL_MS = 3000;
  // Reclaim idle per-user Chromium processes after 15 minutes of inactivity; profile stays on disk so logins survive.
  static IDLE_RECLAIM_MS = 15 * 60 * 1000;
  static IDLE_SWEEP_MS = 60 * 1000;
  // After the 2nd consecutive failed launch, wait before respawning so each chrome_* call does not relaunch a dying Chromium.
  static BACKOFF_MS = [5000, 15000, 60000];
  idleReclaimMs = defaultIdleReclaimMs();
  inUse?: (id: string, ctx: BrowserInUseContext) => boolean | Promise<boolean>;
  private sweepTimer?: ReturnType<typeof setInterval>;
  closed = false;
  removed = new Set<string>();
  constructor(
    public store: Store,
    public pageScript: string,
    private networkProxy?: (id: string) => Promise<string | undefined>,
    private isolation?: (id: string) => Promise<CloudRuntime | undefined>,
    private onPoll?: () => void,
    private dynamicProxy?: (id: string) => Promise<string | undefined>,
    private livePageScript?: string,
  ) {}
  profile(id: string) {
    assert(/^(default|e[a-zA-Z0-9_-]+|user_[a-zA-Z0-9_-]+)$/.test(id), "Invalid browser profile ID");
    return join(dirname(resolve(defaultDbPath())), "employee-browsers", id);
  }
  peek(id: string) { return this.entries.get(id)?.chrome; }
  touch(id: string, now = Date.now()) {
    const entry = this.entries.get(id);
    if (entry) entry.lastUsedAt = now;
  }
  private ensureSweep() {
    if (this.sweepTimer || this.closed) return;
    this.sweepTimer = setInterval(() => {
      void this.reclaimIdle().catch(() => {});
    }, EmployeeBrowsers.IDLE_SWEEP_MS);
    this.sweepTimer.unref?.();
  }
  /** Reclaim Chromium processes whose owner has been idle past idleReclaimMs without active tabs, pending commands, or live sessions. */
  async reclaimIdle(now = Date.now()): Promise<string[]> {
    if (this.closed || this.idleReclaimMs <= 0) return [];
    const reclaimed: string[] = [];
    for (const [id, entry] of [...this.entries]) {
      if (this.closed) break;
      if (!entry.browser.child || entry.starting || entry.stopping) continue;
      if (entry.chrome.tabOwners.size > 0 || entry.chrome.bridge.pending.size > 0) continue;
      const last = entry.lastUsedAt;
      if (last === undefined || now - last < this.idleReclaimMs) continue;
      try {
        if (await this.inUse?.(id, { now, lastUsedAt: last, chrome: entry.chrome })) continue;
      } catch {
        continue;
      }
      // Re-check after awaiting inUse so a concurrent get()/touch()/command cannot race with reclaim.
      if (
        this.closed ||
        this.entries.get(id) !== entry ||
        !entry.browser.child ||
        entry.starting ||
        entry.stopping ||
        entry.chrome.tabOwners.size > 0 ||
        entry.chrome.bridge.pending.size > 0 ||
        entry.lastUsedAt !== last
      ) {
        continue;
      }
      await this.stop(id).catch(() => {});
      reclaimed.push(id);
    }
    return reclaimed;
  }
  /** Last failed private-browser launch (cleared on success), for chrome_connection status. */
  failure(id: string) {
    const failure = this.entries.get(id)?.failure;
    return failure && { error: failure.error, failures: failure.count, at: new Date(failure.at).toISOString(), retryAfterSeconds: Math.max(0, Math.ceil((failure.retryAt - Date.now()) / 1000)) };
  }
  /** Live-sync this owner's private browser between direct mode and its own account SOCKS5 gateway without restarting Chromium. */
  async syncProxy(id: string): Promise<void> {
    if (!this.dynamicProxy || this.closed) return;
    const entry = this.entries.get(id);
    if (!entry || entry.stopping) return;
    entry.proxySynced = false;
    entry.proxyGen = (entry.proxyGen || 0) + 1;
    if (!entry.browser.child || !entry.chrome.bridge.status().connected) return;
    await this.applyDynamicProxy(id, entry);
  }
  private applyDynamicProxy(id: string, entry: BrowserEntry): Promise<void> {
    if (!this.dynamicProxy) return Promise.resolve();
    const run = async () => {
      if (this.closed || entry.stopping || !entry.browser.child || !entry.chrome.bridge.status().connected) return;
      const gen = (entry.proxyGen = (entry.proxyGen || 0) + 1);
      const desired = await this.dynamicProxy!(id);
      if (this.closed || entry.stopping || !entry.browser.child || gen !== entry.proxyGen) return;
      if (entry.proxySynced && entry.proxyTarget === desired) return;
      const proxy = parseSocksProxy(desired);
      await entry.chrome.bridge.request("set_proxy", { proxy });
      if (gen === entry.proxyGen) {
        entry.proxyTarget = desired;
        entry.proxySynced = true;
      }
    };
    const next = (entry.proxySync || Promise.resolve()).then(run, run);
    entry.proxySync = next.catch(() => {});
    return next;
  }
  async get(id: string): Promise<Chrome> {
    assert(!this.closed && !this.removed.has(id), "Browser manager stopped or employee deleted");
    let entry = this.entries.get(id);
    if (!entry) {
      this.profile(id);
      const bridge = new ChromeBridge(true, this.pageScript);
      bridge.onPoll = this.onPoll;
      bridge.onActivity = () => this.touch(id);
      entry = { chrome: new Chrome(this.store, bridge, this.pageScript, "experience:" + id, this.livePageScript), browser: new HeadlessBrowser() };
      this.entries.set(id, entry);
    } else if (!entry.chrome.bridge.onActivity) {
      entry.chrome.bridge.onActivity = () => this.touch(id);
    }
    assert(!entry.stopping, "Employee browser is stopping");
    entry.lastUsedAt = Date.now();
    this.ensureSweep();
    if (
      entry.browser.child &&
      entry.chrome.bridge.status().connected &&
      entry.probedAt &&
      Date.now() - entry.probedAt < EmployeeBrowsers.PROBE_TTL_MS &&
      (!this.dynamicProxy || entry.proxySynced) &&
      !entry.starting
    ) {
      return entry.chrome;
    }
    if (entry.starting) return entry.starting;
    const current = entry;
    current.starting = (async () => {
      if (!current.browser.child) {
        const failure = current.failure;
        if (failure && failure.retryAt > Date.now())
          throw Error(`${failure.error}；已连续失败 ${failure.count} 次，${Math.ceil((failure.retryAt - Date.now()) / 1000)} 秒后才会再次尝试启动`);
        current.chrome.observations.clear();
        current.chrome.snapshots.clear();
        current.chrome.bridge.close();
        current.probedAt = undefined;
        current.proxySynced = false;
        current.proxyTarget = undefined;
        assert(!this.closed && !current.stopping, "Browser manager stopped");
        try {
          current.cloud = await this.isolation?.(id);
          const ident = current.cloud ? await current.cloud.identity() : undefined;
          current.profile = ident ? join(ident.home, "browsers", id) : this.profile(id);
          if (current.cloud) current.chrome.workspaceFile = (cwd, file) => workspaceFile(cwd, file, current.cloud!.fs, [ident!.cwd, ident!.home, ident!.tmp]);
          await current.chrome.bridge.start();
          await current.browser.start(defaultDbPath(), {
            profile: current.profile, port: current.chrome.bridge.port, token: current.chrome.bridge.token, proxy: await this.networkProxy?.(id),
          }, current.cloud);
          const directory = current.browser.downloadDirectory;
          if (directory) {
            current.chrome.downloadReceipt = (result, id) => privateDownloadReceipt(result, id, directory, current.cloud?.fs);
            current.chrome.downloadTarget = {
              directory,
              fs: current.cloud?.fs,
              proxy: () => (this.dynamicProxy ? this.dynamicProxy(id) : this.networkProxy ? this.networkProxy(id) : Promise.resolve(undefined)),
            };
          }
        } catch (error) {
          if (this.closed || current.stopping) throw error;
          const message = error instanceof Error ? error.message : String(error);
          const count = (failure?.count || 0) + 1, delays = EmployeeBrowsers.BACKOFF_MS;
          const wait = count < 2 ? 0 : delays[Math.min(count - 2, delays.length - 1)];
          current.failure = { count, at: Date.now(), retryAt: Date.now() + wait,
            error: message.startsWith("热心市民") ? message : "热心市民的浏览器启动失败：" + message };
          throw Error(current.failure.error + (wait ? `；已连续失败 ${count} 次，${wait / 1000} 秒后才会再次尝试启动` : ""));
        }
        current.failure = undefined;
      }
      const deadline = Date.now() + 30000;
      let failure = "扩展未连接";
      while (Date.now() < deadline) {
        assert(!this.closed && !current.stopping && current.browser.child, "Employee browser exited before connecting");
        if (current.chrome.bridge.status().connected) {
          try {
            // A cached heartbeat is not readiness; only this read-only probe may be retried.
            await current.chrome.bridge.request("status", {});
            assert(!this.closed && !current.stopping && current.browser.child, "Employee browser stopped while connecting");
            if (this.dynamicProxy && !current.proxySynced) {
              await this.applyDynamicProxy(id, current);
              assert(!this.closed && !current.stopping && current.browser.child, "Employee browser stopped while syncing proxy");
            }
            current.probedAt = Date.now();
            current.lastUsedAt = Date.now();
            return current.chrome;
          } catch (error) {
            current.probedAt = undefined;
            failure = error instanceof Error ? error.message : String(error);
          }
        } else current.probedAt = undefined;
        await sleep(100);
      }
      throw Error(`热心市民的浏览器暂时无法连接：${failure}；已保留浏览器和页面，下次使用会继续恢复，不会重放页面操作`);
    })().finally(() => { current.starting = undefined; });
    return current.starting;
  }
  async stop(id: string) {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.stopping = true;
    await entry.starting?.catch(() => {});
    await entry.proxySync?.catch(() => {});
    await entry.browser.close();
    entry.chrome.bridge.close();
    entry.chrome.observations.clear();
    entry.chrome.snapshots.clear();
    entry.chrome.activeTabs.clear();
    entry.probedAt = undefined;
    entry.lastUsedAt = undefined;
    entry.proxySynced = false;
    entry.proxyTarget = undefined;
    entry.failure = undefined;
    entry.stopping = false;
  }
  async remove(id: string) {
    this.removed.add(id);
    try {
      await this.stop(id);
      const cloud = this.entries.get(id)?.cloud || await this.isolation?.(id);
      const profile = cloud ? join((await cloud.identity()).home, "browsers", id) : this.profile(id);
      await (cloud?.fs || { rm }).rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      this.entries.delete(id);
    } catch (error) { this.removed.delete(id); throw error; }
  }
  async close() {
    this.closed = true;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    await Promise.all([...this.entries.keys()].map((id) => this.stop(id)));
  }
}
