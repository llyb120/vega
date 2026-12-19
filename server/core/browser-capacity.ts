import { readFile } from "node:fs/promises";
import { availableParallelism, cpus, freemem, loadavg } from "node:os";
import { performance } from "node:perf_hooks";
import { AbortableSlotQueue } from "./slot-queue";

// Shared by all new-scheduler tasks using one owner's server browser.
// Only running browser jobs keep a sampler alive. No page contents or command lines are collected.
export type BrowserSample = {
  at: number; hostCpuPct?: number; nodeCpuPct: number; nodeRssMiB: number; availableMiB: number;
  loopBusyPct: number; browserCpuPct?: number; browserRssMiB?: number; browserProcesses?: number;
  active: number; queued: number; limit: number;
};

/** A reservation distinguishes potential parallelism from overlapping phases for CDP diagnostics. */
export type BrowserLease = (() => void) & { overlapped?: () => boolean; bindStage?: (id: string) => void };

const mib = 1024 * 1024;
function availableMiB() {
  return Math.floor(Math.min(freemem(), process.availableMemory()) / mib);
}

function hostCounters() {
  let idle = 0, total = 0;
  for (const cpu of cpus()) {
    idle += cpu.times.idle;
    total += Object.values(cpu.times).reduce((a, b) => a + b, 0);
  }
  return { total, idle };
}

// Linux exposes CPU times in USER_HZ. Derive the tick rate from /proc/stat rather than
// assuming a particular kernel clock, and only visit the known Chromium subtree.
async function browserCounters(pid?: number) {
  if (process.platform !== "linux" || !pid) return;
  const stat = await readFile("/proc/stat", "utf8").catch(() => "");
  const ticks = stat.split("\n", 1)[0].trim().split(/\s+/).slice(1, 9).reduce((a, b) => a + Number(b), 0);
  const count = stat.match(/^cpu\d+ /gm)?.length;
  if (!ticks || !count) return;
  const procs = new Map<string, number>();
  let rssKiB = 0;
  const todo = new Set([pid]);
  while (todo.size && procs.size < 64) {
    const ids = [...todo].slice(0, 8);
    await Promise.all(ids.map(async id => {
      todo.delete(id);
      const path = "/proc/" + id;
      const [raw, children, status] = await Promise.all([
        readFile(path + "/stat", "utf8"), readFile(path + "/task/" + id + "/children", "utf8"),
        readFile(path + "/status", "utf8"),
      ]).catch(() => ["", "", ""]);
      if (!raw) return;
      const fields = raw.slice(raw.lastIndexOf(")") + 2).split(" ");
      procs.set(id + ":" + fields[19], Number(fields[11]) + Number(fields[12]));
      rssKiB += Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1] || 0);
      for (const n of children.trim().split(/\s+/)) if (Number(n) > 0) todo.add(Number(n));
    }));
  }
  return procs.size ? { procs, rssKiB, ticks: ticks / count } : undefined;
}

export function underPressure(s: Pick<BrowserSample, "availableMiB" | "hostCpuPct" | "loopBusyPct">) {
  return s.availableMiB < 768 || (s.hostCpuPct ?? 0) >= 85 || s.loopBusyPct >= 85;
}

export class BrowserCapacity {
  private slots = new AbortableSlotQueue(1);
  private timer?: NodeJS.Timeout;
  private coolingUntil = 0;
  private last?: ReturnType<typeof hostCounters>;
  private previousBrowser?: Awaited<ReturnType<typeof browserCounters>>;
  private cpu = process.cpuUsage();
  private loop = performance.eventLoopUtilization();
  private since = performance.now();
  private limit = 1;
  private ceilings = new Set<{ max: number }>();
  private running = new Set<{ overlap: boolean; stage?: string }>();
  private scopes = new Map<string, AbortableSlotQueue>();
  get activeCount() { return this.running.size; }
  awaitingTabs(owners: Set<string>) {
    let pending = 0;
    for (const r of this.running) if (!r.stage || !owners.has(r.stage)) pending++;
    return pending;
  }
  private sampling = false;
  latest?: BrowserSample;

  constructor(private pid: () => number | undefined, private onIdle: () => void) {}

  private resize() {
    // Another BOT sharing the profile may need an exclusive browser. Never increase
    // concurrency above any live reservation, including a queued serial job.
    this.limit = Date.now() < this.coolingUntil || !this.ceilings.size
      ? 1 : Math.min(...Array.from(this.ceilings, r => r.max));
    this.slots.setLimit(this.limit);
  }

  throttle(ms = 30_000) {
    this.coolingUntil = Math.max(this.coolingUntil, Date.now() + ms);
    this.resize();
  }

  private async sample() {
    if (this.sampling) return;
    this.sampling = true;
    try {
      const browser = await browserCounters(this.pid());
      if (!this.timer) return;
      const host = hostCounters(), cpu = process.cpuUsage(), loop = performance.eventLoopUtilization(), now = performance.now();
      const elapsed = Math.max(now - this.since, 1);
      const previous = this.previousBrowser;
      let browserCpuPct: number | undefined;
      if (browser && previous && browser.ticks > previous.ticks) {
        let used = 0;
        for (const [id, ticks] of browser.procs) used += Math.max(0, ticks - (previous.procs.get(id) ?? ticks));
        browserCpuPct = Math.round(100 * used / (browser.ticks - previous.ticks));
      }
      const sample = {
        at: Date.now(),
        hostCpuPct: this.last && host.total > this.last.total
          ? Math.round(100 * (1 - (host.idle - this.last.idle) / (host.total - this.last.total))) : undefined,
        nodeCpuPct: Math.round((cpu.user + cpu.system - this.cpu.user - this.cpu.system) / (10 * elapsed)),
        nodeRssMiB: Math.round(process.memoryUsage.rss() / mib), availableMiB: availableMiB(),
        loopBusyPct: Math.round(performance.eventLoopUtilization(loop, this.loop).utilization * 100),
        browserCpuPct, browserProcesses: browser?.procs.size,
        browserRssMiB: browser ? Math.round(browser.rssKiB / 1024) : undefined,
        active: this.slots.activeCount, queued: this.slots.queuedCount,
      };
      if (underPressure(sample) || (sample.browserCpuPct ?? 0) + sample.nodeCpuPct >= 85 * availableParallelism()) this.throttle();
      else this.resize();
      this.latest = { ...sample, limit: this.limit };
      this.last = host; this.cpu = cpu; this.loop = loop; this.since = now; this.previousBrowser = browser;
    } finally { this.sampling = false; }
  }

  async enter(max: number, signal: AbortSignal, scope?: string): Promise<BrowserLease> {
    signal.throwIfAborted();
    const reservation = { max, overlap: false, stage: "" };
    this.ceilings.add(reservation);
    if (!this.timer) {
      this.last = hostCounters();
      this.timer = setInterval(() => { void this.sample().catch(() => this.throttle()); }, 5000);
      this.timer.unref();
      if (loadavg()[0] >= Math.max(1, cpus().length) * 0.9) this.throttle();
    }
    // A second request can arrive before the first sampler tick. A shared workflow
    // waits outside the profile slots, so independent work can still make progress.
    if (availableMiB() < 768) this.throttle();
    this.resize();
    const serial = scope ? this.scopes.get(scope) ?? new AbortableSlotQueue(1) : undefined;
    if (scope && serial) this.scopes.set(scope, serial);
    let held = false;
    const release = () => {
      if (!this.ceilings.delete(reservation)) return;
      if (this.running.delete(reservation)) this.slots.release();
      if (held) serial!.release();
      if (scope && serial && !serial.activeCount && !serial.queuedCount) this.scopes.delete(scope);
      this.resize();
      this.cleanup();
    };
    try {
      if (serial) { await serial.acquire(signal); held = true; }
      await this.slots.acquire(signal);
      for (const other of this.running) other.overlap = reservation.overlap = true;
      this.running.add(reservation);
      signal.throwIfAborted();
      return Object.assign(release, {
        overlapped: () => reservation.overlap,
        bindStage: (id: string) => { reservation.stage = id; },
      });
    } catch (error) {
      release();
      throw error;
    }
  }

  private cleanup() {
    if (this.ceilings.size || this.slots.activeCount || this.slots.queuedCount) return;
    clearInterval(this.timer);
    this.timer = undefined;
    this.onIdle();
  }
}
