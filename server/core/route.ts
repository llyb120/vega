import { lookup as dnsLookup } from "node:dns";
import { isIP } from "node:net";
import { Agent, fetch as undiciFetch, type Dispatcher } from "undici";
import { bounded } from "./util";

export const ROUTE_CANDIDATES: readonly string[] = [
  "104.16.0.1",
  "104.17.0.1",
  "104.18.0.1",
  "104.19.0.1",
  "104.20.0.1",
  "104.21.0.1",
  "104.24.0.1",
  "104.25.0.1",
  "104.26.0.1",
  "172.66.0.1",
  "172.67.0.1",
  "188.114.96.1",
];

export const ROUTE_TTL_MS = 5 * 60 * 1000;
const PROBE_TIMEOUT_MS = 2_000;
const PROBE_MAX_BYTES = 16 * 1024;
const MAX_PINNED_AGENTS = 8;

type RouteChoice = {
  ip: string | null;
  expiresAt: number;
};

export type ProbeMeasureFn = (host: string, ip: string | null) => Promise<number | undefined>;

const routes = new Map<string, RouteChoice>();
const probing = new Set<string>();
const pinnedAgents = new Map<string, Agent>();
let directAgent: Agent | undefined;

let nowFn: () => number = () => Date.now();
let measureFn: ProbeMeasureFn = defaultMeasure;
let generation = 0;

export function routeTarget(rawUrl: string): { host: string; pinnable: boolean } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { host: "", pinnable: false };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { host: "", pinnable: false };
  }
  const rawHost = parsed.hostname.toLowerCase();
  const host = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
  const pinnable =
    parsed.protocol === "https:" &&
    (parsed.port === "" || parsed.port === "443") &&
    host.length > 0 &&
    isIP(host) === 0;
  return { host, pinnable };
}

export function pickRoute(measured: Iterable<readonly [string | null, number]>): string | null {
  let bestIp: string | null = null;
  let bestElapsed = Infinity;
  for (const [ip, elapsed] of measured) {
    if (!Number.isFinite(elapsed) || elapsed < 0) continue;
    if (elapsed < bestElapsed || (elapsed === bestElapsed && ip === null)) {
      bestElapsed = elapsed;
      bestIp = ip;
    }
  }
  return bestIp;
}

export function pinnedLookup(targetHost: string, ip: string) {
  const target = targetHost.toLowerCase();
  const family = isIP(ip) || 4;
  return (hostname: string, options: any, callback?: any): void => {
    const cb = typeof options === "function" ? options : callback;
    const opts = typeof options === "function" || !options ? {} : options;
    const normalized = String(hostname || "").toLowerCase();
    const bare = normalized.startsWith("[") && normalized.endsWith("]") ? normalized.slice(1, -1) : normalized;
    if (bare !== target) {
      dnsLookup(hostname, opts, cb);
      return;
    }
    if (opts.all) {
      cb(null, [{ address: ip, family }]);
    } else {
      cb(null, ip, family);
    }
  };
}

export function buildDirectAgent(host?: string, ip?: string | null): Agent {
  return new Agent({
    connect: {
      timeout: 10_000,
      keepAlive: true,
      keepAliveInitialDelay: 20_000,
      ...(host && ip ? { lookup: pinnedLookup(host, ip) as any } : {}),
    },
  });
}

function getDirectAgent(): Agent {
  return (directAgent ??= buildDirectAgent());
}

function getPinnedAgent(host: string, ip: string): Agent {
  const key = `${host}|${ip}`;
  const existing = pinnedAgents.get(key);
  if (existing) {
    pinnedAgents.delete(key);
    pinnedAgents.set(key, existing);
    return existing;
  }
  while (pinnedAgents.size >= MAX_PINNED_AGENTS) {
    const oldestKey = pinnedAgents.keys().next().value;
    if (oldestKey === undefined) break;
    const old = pinnedAgents.get(oldestKey);
    pinnedAgents.delete(oldestKey);
    void old?.close().catch(() => {});
  }
  const agent = buildDirectAgent(host, ip);
  pinnedAgents.set(key, agent);
  return agent;
}

export async function measureTraceEndpoint(
  url: string,
  host: string,
  ip: string | null,
  timeoutMs = PROBE_TIMEOUT_MS,
): Promise<number | undefined> {
  const agent = buildDirectAgent(host, ip);
  const signal = AbortSignal.timeout(timeoutMs);
  const started = performance.now();
  try {
    const response = await undiciFetch(url, {
      method: "GET",
      redirect: "manual",
      dispatcher: agent,
      signal,
    });
    if (response.status < 200 || response.status >= 300) {
      await response.body?.cancel().catch(() => {});
      return undefined;
    }
    const text = (await bounded(response as unknown as Response, PROBE_MAX_BYTES, signal)).toString("utf8");
    return text.includes("colo=") ? performance.now() - started : undefined;
  } catch {
    return undefined;
  } finally {
    void agent.close().catch(() => {});
  }
}

function defaultMeasure(host: string, ip: string | null): Promise<number | undefined> {
  return measureTraceEndpoint(`https://${host}/cdn-cgi/trace`, host, ip);
}

async function runProbe(host: string, gen: number): Promise<void> {
  const targets: (string | null)[] = [null, ...ROUTE_CANDIDATES];
  const results = await Promise.all(
    targets.map(async (ip) => {
      try {
        const elapsed = await measureFn(host, ip);
        return elapsed !== undefined ? ([ip, elapsed] as const) : undefined;
      } catch {
        return undefined;
      }
    }),
  );
  if (gen !== generation) return;
  const valid = results.filter((item): item is readonly [string | null, number] => item !== undefined);
  routes.set(host, {
    ip: pickRoute(valid),
    expiresAt: nowFn() + ROUTE_TTL_MS,
  });
}

function choiceFor(host: string): string | null {
  const now = nowFn();
  const cached = routes.get(host);
  const stale = !cached || now >= cached.expiresAt;
  if (stale && !probing.has(host)) {
    const gen = generation;
    probing.add(host);
    void runProbe(host, gen)
      .catch(() => {})
      .finally(() => {
        if (gen === generation) probing.delete(host);
      });
  }
  return cached ? cached.ip : null;
}

/**
 * Returns a proxy-bypassing `Dispatcher` when automatic optimal routing is active
 * (currently gated to `preset === "opendesign"` with `autoRoute === true`), or `undefined`
 * to keep the default proxy behavior.
 */
export function routeDispatcher(
  preset: string | undefined,
  autoRoute: unknown,
  url: string,
): Dispatcher | undefined {
  if (preset !== "opendesign" || autoRoute !== true) return undefined;
  const { host, pinnable } = routeTarget(url);
  if (!pinnable) return getDirectAgent();
  const ip = choiceFor(host);
  return ip ? getPinnedAgent(host, ip) : getDirectAgent();
}

export async function resetRoutesForTest(hooks?: {
  now?: () => number;
  measure?: ProbeMeasureFn;
}): Promise<void> {
  generation++;
  routes.clear();
  probing.clear();
  const closing: Promise<unknown>[] = [];
  for (const agent of pinnedAgents.values()) {
    closing.push(agent.close().catch(() => {}));
  }
  pinnedAgents.clear();
  if (directAgent) {
    closing.push(directAgent.close().catch(() => {}));
    directAgent = undefined;
  }
  nowFn = hooks?.now ?? (() => Date.now());
  measureFn = hooks?.measure ?? defaultMeasure;
  await Promise.all(closing);
}
