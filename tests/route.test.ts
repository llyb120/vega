import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns";
import http from "node:http";
import net from "node:net";
import { syncBuiltinESMExports } from "node:module";
import { fetch as undiciFetch } from "undici";
import {
  ROUTE_CANDIDATES,
  ROUTE_TTL_MS,
  buildDirectAgent,
  measureTraceEndpoint,
  pickRoute,
  pinnedLookup,
  resetRoutesForTest,
  routeDispatcher,
  routeTarget,
} from "../server/core/route";
import { resolveModel, validateConfig, wireOptions, type Config } from "../server/core/config";
import { saveUserConfig } from "../server/core/user-config";
import { Store } from "../server/core/store";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Providers, bodyFor } from "../server/core/provider";

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
  await resetRoutesForTest();
});

test("routeTarget allows pinning only on HTTPS port 443 domain hostnames", () => {
  assert.deepEqual(routeTarget("https://amr-link.open-design.ai/v1"), {
    host: "amr-link.open-design.ai",
    pinnable: true,
  });
  assert.deepEqual(routeTarget("https://AMR-LINK.OPEN-DESIGN.AI:443/v1/models"), {
    host: "amr-link.open-design.ai",
    pinnable: true,
  });
  assert.equal(routeTarget("http://amr-link.open-design.ai/v1").pinnable, false);
  assert.equal(routeTarget("https://amr-link.open-design.ai:8443/v1").pinnable, false);
  assert.equal(routeTarget("https://104.18.0.1/v1").pinnable, false);
  assert.deepEqual(routeTarget("https://[::1]/v1"), { host: "::1", pinnable: false });
  assert.deepEqual(routeTarget("not-a-valid-url"), { host: "", pinnable: false });
});

test("pickRoute selects the fastest valid candidate and prefers unpinned direct on faster baseline or ties", () => {
  assert.equal(
    pickRoute([
      [null, 240],
      ["104.16.0.1", 150],
      ["104.18.0.1", 85],
    ]),
    "104.18.0.1",
  );
  assert.equal(
    pickRoute([
      [null, 70],
      ["104.18.0.1", 120],
    ]),
    null,
  );
  assert.equal(
    pickRoute([
      ["104.18.0.1", 100],
      [null, 100],
    ]),
    null,
  );
  assert.equal(pickRoute([]), null);
});

test("routeDispatcher activates exclusively for opendesign with boolean autoRoute === true", async () => {
  let probes = 0;
  await resetRoutesForTest({
    measure: async () => {
      probes++;
      return 50;
    },
  });
  const url = "https://amr-link.open-design.ai/v1";
  assert.equal(routeDispatcher(undefined, true, url), undefined);
  assert.equal(routeDispatcher("openai-compatible", true, url), undefined);
  assert.equal(routeDispatcher("deepseek", true, url), undefined);
  assert.equal(routeDispatcher("opendesign", undefined, url), undefined);
  assert.equal(routeDispatcher("opendesign", false, url), undefined);
  assert.equal(routeDispatcher("opendesign", "true", url), undefined);
  assert.equal(routeDispatcher("opendesign", 1, url), undefined);
  assert.equal(routeDispatcher("opendesign", null, url), undefined);
  assert.equal(probes, 0);

  // Non-pinnable OpenDesign URLs still return a direct dispatcher without probing Cloudflare IPs.
  const nonPinnable = routeDispatcher("opendesign", true, "https://amr-link.open-design.ai:8443/v1");
  assert.ok(nonPinnable);
  assert.equal(probes, 0);
});

test("routeDispatcher returns unpinned direct immediately, deduplicates probes, caches for 5 minutes, and revalidates in background", async () => {
  let now = 1_000_000;
  let probeRounds = 0;
  let pendingResolvers: (() => void)[] = [];
  let latencyByIp: Record<string, number | undefined> = {
    __direct__: 220,
    "104.18.0.1": 65,
    "104.16.0.1": 140,
  };

  await resetRoutesForTest({
    now: () => now,
    measure: async (_host, ip) => {
      if (ip === null) probeRounds++;
      await new Promise<void>((resolve) => pendingResolvers.push(resolve));
      const key = ip ?? "__direct__";
      return latencyByIp[key];
    },
  });

  const url = "https://amr-link.open-design.ai/v1/chat/completions";
  const directRef = routeDispatcher("opendesign", true, "https://127.0.0.1/v1");
  assert.ok(directRef);

  // 1. First request does not wait for probe; concurrent requests share singleflight probe.
  const first = routeDispatcher("opendesign", true, url);
  const second = routeDispatcher("opendesign", true, url);
  assert.equal(first, directRef);
  assert.equal(second, directRef);
  assert.equal(probeRounds, 1);
  assert.equal(pendingResolvers.length, 1 + ROUTE_CANDIDATES.length);

  for (const resolve of pendingResolvers.splice(0)) resolve();
  await new Promise((r) => setImmediate(r));

  // 2. Subsequent requests within 5-minute TTL reuse the winning pinned Agent without re-probing.
  const pinned = routeDispatcher("opendesign", true, url);
  assert.ok(pinned && pinned !== directRef);
  now += ROUTE_TTL_MS - 1;
  assert.equal(routeDispatcher("opendesign", true, url), pinned);
  assert.equal(probeRounds, 1);

  // 3. After TTL expiry, immediate call serves previous pinned Agent while background re-probe runs.
  latencyByIp = {}; // Simulate all probes failing on re-probe
  now += 2;
  const staleServed = routeDispatcher("opendesign", true, url);
  assert.equal(staleServed, pinned);
  assert.equal(probeRounds, 2);
  // Concurrent request during re-probe still does not start a 3rd round.
  assert.equal(routeDispatcher("opendesign", true, url), pinned);
  assert.equal(probeRounds, 2);

  for (const resolve of pendingResolvers.splice(0)) resolve();
  await new Promise((r) => setImmediate(r));

  // 4. All-failed probe caches null (unpinned direct) for 5 minutes without re-probing on every call.
  const fallback = routeDispatcher("opendesign", true, url);
  assert.equal(fallback, directRef);
  now += 60_000;
  assert.equal(routeDispatcher("opendesign", true, url), directRef);
  assert.equal(probeRounds, 2);

  // 5. Pinned Agent pool stays bounded (max 8): recent entries are reused while oldest entries are evicted.
  const createdAgents = [];
  for (let i = 0; i < 10; i++) {
    const h = `edge-${i}.open-design.ai`;
    latencyByIp = { [ROUTE_CANDIDATES[i % ROUTE_CANDIDATES.length]]: 20 };
    routeDispatcher("opendesign", true, `https://${h}/v1`);
    for (const resolve of pendingResolvers.splice(0)) resolve();
    await new Promise((r) => setImmediate(r));
    const agent = routeDispatcher("opendesign", true, `https://${h}/v1`);
    assert.ok(agent && agent !== directRef);
    createdAgents.push(agent);
  }
  assert.equal(
    routeDispatcher("opendesign", true, "https://edge-9.open-design.ai/v1"),
    createdAgents[9],
    "recently used pinned Agent must remain cached",
  );
  assert.equal(
    routeDispatcher("opendesign", true, "https://edge-2.open-design.ai/v1"),
    createdAgents[2],
    "entry within the 8-slot window must remain cached",
  );
  const recreatedOldest = routeDispatcher("opendesign", true, "https://edge-0.open-design.ai/v1");
  assert.ok(recreatedOldest && recreatedOldest !== directRef);
  assert.notEqual(recreatedOldest, createdAgents[0], "evicted oldest pinned Agent must be recreated");
});

test("pinnedLookup supports Node 24 all/single callback contracts, falls back for other hosts, and preserves Host header", async () => {
  const lookup = pinnedLookup("amr-link.open-design.ai", "127.0.0.1");

  const allRes = await new Promise<any>((resolve, reject) => {
    lookup("AMR-LINK.OPEN-DESIGN.AI", { all: true }, (err: Error | null, res: any) => (err ? reject(err) : resolve(res)));
  });
  assert.deepEqual(allRes, [{ address: "127.0.0.1", family: 4 }]);

  const singleRes = await new Promise<{ address: string; family: number }>((resolve, reject) => {
    lookup("amr-link.open-design.ai", {}, (err: Error | null, address: string, family: number) =>
      err ? reject(err) : resolve({ address, family }),
    );
  });
  assert.deepEqual(singleRes, { address: "127.0.0.1", family: 4 });

  const fnOnlyRes = await new Promise<{ address: string; family: number }>((resolve, reject) => {
    lookup("amr-link.open-design.ai", (err: Error | null, address: string, family: number) =>
      err ? reject(err) : resolve({ address, family }),
    );
  });
  assert.deepEqual(fnOnlyRes, { address: "127.0.0.1", family: 4 });

  const otherHost = await new Promise<any>((resolve, reject) => {
    lookup("localhost", { all: true }, (err: Error | null, res: any) => (err ? reject(err) : resolve(res)));
  });
  assert.ok(Array.isArray(otherHost) && otherHost.length > 0);

  let observedHost = "";
  const server = http.createServer((req, res) => {
    observedHost = req.headers.host || "";
    res.end("pinned-ok");
  });
  await new Promise<void>((yes) => server.listen(0, "127.0.0.1", yes));
  cleanup.push(() => new Promise<void>((yes) => { server.closeAllConnections(); server.close(() => yes()); }));
  const port = (server.address() as any).port;

  const agent = buildDirectAgent("amr-link.open-design.ai", "127.0.0.1");
  cleanup.push(() => agent.close().catch(() => {}));
  const res = await undiciFetch(`http://amr-link.open-design.ai:${port}/ping`, { dispatcher: agent });
  assert.equal(await res.text(), "pinned-ok");
  assert.equal(observedHost, `amr-link.open-design.ai:${port}`);
});

test("measureTraceEndpoint accepts only fast 2xx responses containing colo= without following redirects", async () => {
  let mode = "ok";
  let redirectedHit = false;
  const server = http.createServer((req, res) => {
    if (req.url === "/redirected") {
      redirectedHit = true;
      res.end("colo=HKG");
      return;
    }
    if (mode === "ok") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("fl=12f3\nh=amr-link.open-design.ai\ncolo=HKG\n");
      return;
    }
    if (mode === "403-1034") {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("error code: 1034\ncolo=FRA\n");
      return;
    }
    if (mode === "no-colo") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("healthy\n");
      return;
    }
    if (mode === "redirect") {
      res.writeHead(302, { Location: "/redirected" });
      res.end();
      return;
    }
    if (mode === "oversized") {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("x".repeat(20 * 1024) + "\ncolo=HKG\n");
      return;
    }
    if (mode === "slow") {
      setTimeout(() => {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end("colo=HKG\n");
      }, 250);
    }
  });
  await new Promise<void>((yes) => server.listen(0, "127.0.0.1", yes));
  cleanup.push(() => new Promise<void>((yes) => { server.closeAllConnections(); server.close(() => yes()); }));
  const port = (server.address() as any).port;
  const traceUrl = `http://amr-link.open-design.ai:${port}/cdn-cgi/trace`;

  mode = "ok";
  const elapsed = await measureTraceEndpoint(traceUrl, "amr-link.open-design.ai", "127.0.0.1");
  assert.equal(typeof elapsed, "number");
  assert.ok(elapsed! >= 0);

  mode = "403-1034";
  assert.equal(await measureTraceEndpoint(traceUrl, "amr-link.open-design.ai", "127.0.0.1"), undefined);

  mode = "no-colo";
  assert.equal(await measureTraceEndpoint(traceUrl, "amr-link.open-design.ai", "127.0.0.1"), undefined);

  mode = "redirect";
  assert.equal(await measureTraceEndpoint(traceUrl, "amr-link.open-design.ai", "127.0.0.1"), undefined);
  assert.equal(redirectedHit, false);

  mode = "oversized";
  assert.equal(await measureTraceEndpoint(traceUrl, "amr-link.open-design.ai", "127.0.0.1"), undefined);

  mode = "slow";
  assert.equal(await measureTraceEndpoint(traceUrl, "amr-link.open-design.ai", "127.0.0.1", 60), undefined);
});

test("config validation, provider-level precedence, and wire body isolation enforce autoRoute boundaries", async () => {
  const baseModels = {
    m: {
      limit: { context: 128000, output: 8192 },
      modalities: { input: ["text"] },
      options: { autoRoute: true },
      variants: { high: { reasoningEffort: "high", autoRoute: true } },
    },
  };

  // 1. System config validation accepts boolean and rejects non-boolean options.autoRoute.
  for (const valid of [true, false, undefined]) {
    const cfg: Config = {
      model: "od/m",
      provider: {
        od: {
          preset: "opendesign",
          api: "openai-completions",
          options: { baseURL: "https://amr-link.open-design.ai/v1", ...(valid !== undefined ? { autoRoute: valid } : {}) },
          models: baseModels,
        },
      },
    };
    assert.doesNotThrow(() => validateConfig(cfg));
  }
  for (const invalid of ["true", 1, null, {}, []]) {
    const cfg: Config = {
      model: "od/m",
      provider: {
        od: {
          preset: "opendesign",
          api: "openai-completions",
          options: { baseURL: "https://amr-link.open-design.ai/v1", autoRoute: invalid },
          models: baseModels,
        },
      },
    };
    assert.throws(() => validateConfig(cfg), /autoRoute must be a boolean/);
  }

  // 2. Model or variant options cannot enable provider-level autoRoute, and non-opendesign presets never enable it.
  const modelOnlyOd = resolveModel({
    model: "od/m/variant/high",
    provider: {
      od: {
        preset: "opendesign",
        api: "openai-completions",
        options: { baseURL: "https://amr-link.open-design.ai/v1" },
        models: baseModels,
      },
    },
  });
  assert.equal(modelOnlyOd.autoRoute, undefined);

  const nonOd = resolveModel({
    model: "other/m",
    provider: {
      other: {
        preset: "openai-compatible",
        api: "openai-completions",
        options: { baseURL: "https://example.test/v1", autoRoute: true },
        models: baseModels,
      },
    },
  });
  assert.equal(nonOd.autoRoute, undefined);

  const activeOd = resolveModel({
    model: "od/m/variant/high",
    provider: {
      od: {
        preset: "opendesign",
        api: "openai-completions",
        options: { baseURL: "https://amr-link.open-design.ai/v1", autoRoute: true },
        models: baseModels,
      },
    },
  });
  assert.equal(activeOd.autoRoute, true);

  // 3. wireOptions and bodyFor strip autoRoute across all wire protocols.
  for (const api of ["openai-completions", "openai-responses", "anthropic-messages"] as const) {
    const m = { ...activeOd, api, options: { ...activeOd.options, autoRoute: true } };
    assert.equal("autoRoute" in wireOptions(m), false);
    const { body } = await bodyFor(m, "sys", [{ role: "user", text: "hi" }], []);
    assert.equal("autoRoute" in body, false);
    assert.ok(!JSON.stringify(body).includes("autoRoute"));
  }

  // 4. Personal config validation enforces boolean autoRoute and resolves user-scoped OpenDesign models.
  const store = await Store.open(":memory:");
  cleanup.push(() => store.close());
  await store.run(
    "INSERT INTO web_users(id,username,password,role,disabled,createdAt,lastLogin) VALUES(?,?,?,?,0,?,0)",
    "u-route",
    "routeuser",
    "hash",
    "operator",
    Date.now(),
  );
  await assert.rejects(
    () =>
      saveUserConfig(store, "u-route", {
        reuseAdmin: true,
        provider: {
          od: {
            preset: "opendesign",
            api: "openai-completions",
            options: { baseURL: "https://amr-link.open-design.ai/v1", apiKey: "sk-1", autoRoute: "yes" as any },
          },
        },
      }),
    /autoRoute must be a boolean/,
  );
  const savedView = await saveUserConfig(store, "u-route", {
    reuseAdmin: true,
    provider: {
      od: {
        preset: "opendesign",
        api: "openai-completions",
        options: { baseURL: "https://amr-link.open-design.ai/v1", apiKey: "sk-1", autoRoute: true },
        models: { m: { limit: { context: 128000, output: 8192 }, modalities: { input: ["text"] } } },
      },
    },
  });
  assert.equal(savedView.provider.od.options.autoRoute, true);
  const userResolved = resolveModel(
    {
      model: "",
      provider: {},
      _userId: "u-route",
      _userProviders: {
        od: {
          preset: "opendesign",
          api: "openai-completions",
          options: { baseURL: "https://amr-link.open-design.ai/v1", apiKey: "sk-1", autoRoute: true },
          models: { m: { limit: { context: 128000, output: 8192 }, modalities: { input: ["text"] } } },
        },
      },
    },
    "user:od/m",
    { allowEnvExpand: false, allowLocalAuth: false },
  );
  assert.equal(userResolved.autoRoute, true);
});

test("Catalog discovery and Providers.chat bypass proxy only when opendesign autoRoute is enabled", async () => {
  const proxyUpstreamPorts = new Set<number>();
  const requestLog: { url: string; viaProxy: boolean }[] = [];

  const targetServer = http.createServer((req, res) => {
    const viaProxy =
      req.headers["x-test-via-proxy"] === "1" ||
      (typeof req.socket.remotePort === "number" && proxyUpstreamPorts.has(req.socket.remotePort));
    requestLog.push({ url: req.url || "", viaProxy });
    if (req.url?.startsWith("/v1/models")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "od-model", name: "OD Model" }] }));
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end('data: {"choices":[{"delta":{"content":"direct-reply"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
  });
  await new Promise<void>((yes) => targetServer.listen(0, "127.0.0.1", yes));
  cleanup.push(() => new Promise<void>((yes) => { targetServer.closeAllConnections(); targetServer.close(() => yes()); }));
  const targetPort = (targetServer.address() as any).port;

  const proxyServer = http.createServer((req, res) => {
    const parsed = new URL(req.url!);
    const upstream = http.request(
      {
        hostname: "127.0.0.1",
        port: Number(parsed.port) || targetPort,
        path: parsed.pathname + parsed.search,
        method: req.method,
        headers: { ...req.headers, "x-test-via-proxy": "1" },
      },
      (upRes) => {
        res.writeHead(upRes.statusCode || 502, upRes.headers);
        upRes.pipe(res);
      },
    );
    req.pipe(upstream);
  });
  proxyServer.on("connect", (_req, clientSocket, head) => {
    const upstream = net.connect(targetPort, "127.0.0.1", () => {
      if (typeof upstream.localPort === "number") proxyUpstreamPorts.add(upstream.localPort);
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => upstream.destroy());
  });
  await new Promise<void>((yes) => proxyServer.listen(0, "127.0.0.1", yes));
  cleanup.push(() => new Promise<void>((yes) => { proxyServer.closeAllConnections(); proxyServer.close(() => yes()); }));
  const proxyPort = (proxyServer.address() as any).port;

  const envKeys = ["http_proxy", "HTTP_PROXY", "https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY", "no_proxy", "NO_PROXY"];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  const origLookup = dns.lookup;
  cleanup.push(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    dns.lookup = origLookup;
    syncBuiltinESMExports();
  });

  for (const k of envKeys) delete process.env[k];
  process.env.HTTP_PROXY = `http://127.0.0.1:${proxyPort}`;
  process.env.HTTPS_PROXY = `http://127.0.0.1:${proxyPort}`;
  dns.lookup = ((hostname: string, options: any, callback?: any) => {
    const cb = typeof options === "function" ? options : callback;
    const opts = typeof options === "function" || !options ? {} : options;
    if (String(hostname).toLowerCase() === "opendesign.fixture.test") {
      if (opts.all) cb(null, [{ address: "127.0.0.1", family: 4 }]);
      else cb(null, "127.0.0.1", 4);
      return;
    }
    return origLookup(hostname, options, callback);
  }) as any;
  syncBuiltinESMExports();

  const store = await Store.open(":memory:");
  cleanup.push(() => store.close());
  await store.put("models.dev", { at: Date.now(), data: {} });
  const catalog = new Catalog(store, new Subscriptions(store));
  const providers = new Providers();
  const baseURL = `http://opendesign.fixture.test:${targetPort}/v1`;

  // 1. OpenDesign with autoRoute off uses system/env proxy.
  await catalog.discoverModels({ preset: "opendesign", api: "openai-completions", options: { baseURL, apiKey: "k" } });
  assert.deepEqual(requestLog.at(-1), { url: "/v1/models", viaProxy: true });

  const offModel = resolveModel({
    model: "od/od-model",
    provider: {
      od: {
        preset: "opendesign",
        api: "openai-completions",
        options: { baseURL, apiKey: "k", autoRoute: false },
        models: { "od-model": { limit: { context: 128000, output: 4096 }, modalities: { input: ["text"] } } },
      },
    },
  });
  await providers.chat(offModel, "sys", [{ role: "user", text: "hi" }], [], AbortSignal.timeout(5000));
  assert.deepEqual(requestLog.at(-1), { url: "/v1/chat/completions", viaProxy: true });

  // 2. Non-OpenDesign with autoRoute: true still uses system/env proxy.
  await catalog.discoverModels({ preset: "openai-compatible", api: "openai-completions", options: { baseURL, apiKey: "k", autoRoute: true } });
  assert.deepEqual(requestLog.at(-1), { url: "/v1/models", viaProxy: true });

  // 3. OpenDesign with autoRoute: true bypasses proxy for both catalog discovery and model chat.
  await catalog.discoverModels({ preset: "opendesign", api: "openai-completions", options: { baseURL, apiKey: "k", autoRoute: true } });
  assert.deepEqual(requestLog.at(-1), { url: "/v1/models", viaProxy: false });

  const onModel = resolveModel({
    model: "od/od-model",
    provider: {
      od: {
        preset: "opendesign",
        api: "openai-completions",
        options: { baseURL, apiKey: "k", autoRoute: true },
        models: { "od-model": { limit: { context: 128000, output: 4096 }, modalities: { input: ["text"] } } },
      },
    },
  });
  const reply = await providers.chat(onModel, "sys", [{ role: "user", text: "hi" }], [], AbortSignal.timeout(5000));
  assert.equal(reply.text, "direct-reply");
  assert.deepEqual(requestLog.at(-1), { url: "/v1/chat/completions", viaProxy: false });

  // 4. Turning autoRoute back off immediately restores system/env proxy without restart.
  await providers.chat(offModel, "sys", [{ role: "user", text: "hi" }], [], AbortSignal.timeout(5000));
  assert.deepEqual(requestLog.at(-1), { url: "/v1/chat/completions", viaProxy: true });
  assert.equal(requestLog.length, 6);
});
