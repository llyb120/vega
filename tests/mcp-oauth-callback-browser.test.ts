import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";
import { createApp, toNodeListener, defineEventHandler, getRequestURL } from "h3";
import { initialize } from "../server/core/application";
import authMiddleware from "../server/middleware/auth";
import apiHandler from "../server/routes/api/[...path]";
import callbackHandler from "../server/routes/api/mcp/oauth/callback.get";

async function eventually(fn: () => Promise<any>, message: string, timeout = 10000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    try { const result = await fn(); if (result) return result; } catch {}
    await sleep(75);
  }
  throw Error(message);
}
async function listen(server: Server) {
  await new Promise<void>(yes => server.listen(0, "127.0.0.1", yes));
  return (server.address() as { port: number }).port;
}
async function closeServer(server: Server) {
  server.closeAllConnections();
  await new Promise<void>(yes => server.close(() => yes()));
}
async function stopChild(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  const terminated = await Promise.race([exited.then(() => true), sleep(2000).then(() => false)]);
  if (!terminated) { child.kill("SIGKILL"); await exited; }
}
async function openBrowser(dir: string) {
  const browser = spawn(process.env.VEGA_CHROME_PATH || "google-chrome", [
    "--headless=new", "--no-sandbox", "--no-first-run", "--no-default-browser-check", "--disable-gpu",
    "--remote-debugging-port=0", "--user-data-dir=" + dir, "about:blank",
  ], { stdio: "ignore", windowsHide: true });
  const connections: WebSocket[] = [];
  async function close() {
    for (const socket of connections) socket.terminate();
    await stopChild(browser);
  }
  try {
    const port = await eventually(async () => (await readFile(join(dir, "DevToolsActivePort"), "utf8")).split("\n")[0], "Chrome did not start");
    async function tab() {
      const target = await (await fetch("http://127.0.0.1:" + port + "/json/new?about:blank", { method: "PUT" })).json() as any;
      const ws = new WebSocket(target.webSocketDebuggerUrl);
      connections.push(ws);
      await once(ws, "open");
      let count = 0;
      const pending = new Map<number, (message: any) => void>();
      const network: { method: string; params: any }[] = [];
      ws.on("message", buffer => {
        const m = JSON.parse(buffer.toString());
        if (m.id) { pending.get(m.id)?.(m); pending.delete(m.id); }
        else if (m.method?.startsWith("Network.")) network.push(m);
      });
      const call = (method: string, params: any = {}) => new Promise<any>((yes, no) => {
        const id = ++count;
        const timer = setTimeout(() => { pending.delete(id); no(Error(method + " timed out")); }, 10000);
        pending.set(id, m => { clearTimeout(timer); m.error ? no(Error(method + " failed")) : yes(m.result); });
        ws.send(JSON.stringify({ id, method, params }));
      });
      async function evaluate(expression: string) {
        const result = await call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
        if (result.exceptionDetails) throw Error("browser script failed");
        return result.result.value;
      }
      async function navigate(url: string) {
        await call("Page.navigate", { url });
        await eventually(() => evaluate("location.href.startsWith(" + JSON.stringify(url) + ") && document.readyState === 'complete'"), "navigation did not finish");
      }
      await call("Network.enable");
      return { evaluate, navigate, network };
    }
    return { tab, close };
  } catch (error) { await close(); throw error; }
}
const browserEnabled = process.env.VEGA_TEST_CHROME === "1";
test(browserEnabled
  ? "HTTP MCP OAuth cross-site callback completes with the original Vega panel, including an independent browser"
  : "HTTP MCP OAuth callback with synthetic cross-site headers and no cookies requires authenticated proof", {
  timeout: 90000,
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), "vega-mcp-callback-"));
  const setupToken = randomBytes(32).toString("hex");
  const fixtureToken = "local-access-token-fixture-123";
  let tokenCalls = 0;
  const codes = new Map<string, { challenge: string; redirectUri: string; clientId: string }>();
  let issuer = "";
  let fixtureId = 0;
  const provider = createServer(async (request, response) => {
    try {
      const url = new URL(request.url || "/", issuer);
      const json = (value: unknown, status = 200) => response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value));
      if (url.pathname === "/.well-known/oauth-protected-resource" || url.pathname === "/.well-known/oauth-protected-resource/mcp") {
        json({ resource: issuer + "/mcp", authorization_servers: [issuer], scopes_supported: ["fixture:read"] });
      } else if (url.pathname === "/.well-known/oauth-authorization-server") {
        json({ issuer, authorization_endpoint: issuer + "/authorize", token_endpoint: issuer + "/token", registration_endpoint: issuer + "/register", response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"] });
      } else if (url.pathname === "/register") {
        const data = JSON.parse(await readRequest(request));
        json({ client_id: "client-fixture", redirect_uris: data.redirect_uris, token_endpoint_auth_method: "none" }, 201);
      } else if (url.pathname === "/authorize") {
        const get = (key: string) => url.searchParams.get(key) || "";
        const code = "fixture-auth-code-" + (++fixtureId);
        codes.set(code, { challenge: get("code_challenge"), redirectUri: get("redirect_uri"), clientId: get("client_id") });
        const callback = new URL(get("redirect_uri"));
        callback.searchParams.set("state", get("state")); callback.searchParams.set("code", code);
        response.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" })
          .end("<!doctype html><title>Local OAuth consent fixture</title><a id=consent href=\"" + callback.href.replaceAll("&", "&amp;").replaceAll('"', "&quot;") + "\">Approve test grant</a>");
      } else if (url.pathname === "/token") {
        tokenCalls++;
        const form = new URLSearchParams(await readRequest(request)), code = form.get("code") || "";
        const record = codes.get(code);
        if (!record ||
            createHash("sha256").update(form.get("code_verifier") || "").digest("base64url") !== record.challenge ||
            form.get("redirect_uri") !== record.redirectUri || form.get("client_id") !== record.clientId) {
          json({ error: "invalid_grant" }, 400);
        } else {
          codes.delete(code);
          json({ access_token: fixtureToken, token_type: "Bearer", expires_in: 3600, scope: "fixture:read" });
        }
      } else if (url.pathname === "/mcp") {
        if (request.headers.authorization !== "Bearer " + fixtureToken)
          response.writeHead(401, { "WWW-Authenticate": 'Bearer resource_metadata="' + issuer + '/.well-known/oauth-protected-resource", scope="fixture:read"' }).end();
        else {
          if (request.method !== "POST") { response.writeHead(405).end(); return; }
          const req = JSON.parse(await readRequest(request));
          if (req.id === undefined) { response.writeHead(202).end(); return; }
          json({ jsonrpc: "2.0", id: req.id, result: req.method === "initialize"
            ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "OAuth fixture", version: "1" } }
            : { tools: [] } });
        }
      } else response.writeHead(404).end();
    } catch { response.writeHead(500).end(); }
  });
  let vega: ChildProcess | undefined;
  let http: Server | undefined;
  let application: Awaited<ReturnType<typeof initialize>> | undefined;
  const previousEnv = { ...process.env };
  const envForRestore = { VEGA_TOKEN: true, VEGA_DB: true, VEGA_WORKSPACE_ROOT: true, VEGA_SKILL_CACHE: true, VEGA_CHROMIUM_EXTERNAL: true, VEGA_PUBLIC_URL: true };
  const browsers: Awaited<ReturnType<typeof openBrowser>>[] = [];
  try {
    // Different loopback names are distinct browser sites. No real OAuth service is contacted.
    issuer = "http://localhost:" + await listen(provider);
    let site: string;
    const workspace = join(dir, "workspace");
    await mkdir(workspace);
    const env = { VEGA_TOKEN: setupToken, VEGA_DB: join(dir, "fixture.db"), VEGA_WORKSPACE_ROOT: workspace,
      VEGA_SKILL_CACHE: join(dir, "skills"), VEGA_CHROMIUM_EXTERNAL: "1" };
    if (process.env.VEGA_TEST_DEPLOYED === "1") {
      // Optional check of the actual bundled Nitro artifact, if already built.
      const reserve = createServer();
      const port = await listen(reserve);
      await closeServer(reserve);
      site = "http://127.0.0.1:" + port;
      const entry = resolve(".output/server/index.mjs");
      await readFile(entry);
      vega = spawn(process.execPath, [entry], {
        cwd: process.cwd(), stdio: "ignore", windowsHide: true,
        env: { ...process.env, ...env, NITRO_HOST: "127.0.0.1", NITRO_PORT: String(port), VEGA_PUBLIC_URL: site },
      });
    } else {
      // Same production middleware and exact route handlers as Nitro, directly hosted
      // via h3 for the PR regression so it doesn't require a second bundled build.
      Object.assign(process.env, env);
      const h3App = createApp();
      h3App.use(authMiddleware);
      h3App.use(defineEventHandler(async event => {
        const path = getRequestURL(event).pathname;
        if (event.method === "GET" && path === "/api/mcp/oauth/callback") return callbackHandler(event);
        if (path === "/") return "<!doctype html><title>Vega OAuth panel fixture</title>";
      }));
      h3App.use("/api", apiHandler);
      http = createServer(toNodeListener(h3App));
      site = "http://127.0.0.1:" + await listen(http);
      process.env.VEGA_PUBLIC_URL = site;
      application = await initialize("", "");
      application.engine.employee.closed = true;
      await application.store.put("models.dev", { at: Date.now(), data: {} });
    }
    await eventually(async () => (await fetch(site + "/api/health", { headers: { Authorization: "Bearer " + setupToken }, signal: AbortSignal.timeout(500) })).ok, "Vega HTTP server did not start", 20000);
    const api = async (path: string, data?: object, headers: Record<string, string> = {}) =>
      fetch(site + "/api" + path, { method: data ? "POST" : "GET", headers: { ...(data ? { "Content-Type": "application/json" } : {}), ...headers }, body: data ? JSON.stringify(data) : undefined });
    const setup = await api("/auth/setup", { setupToken, username: "admin", password: "local-fixture-password-123" });
    assert.equal(setup.status, 200);
    const loginCookie = setup.headers.get("set-cookie")!;
    assert.match(loginCookie, /SameSite=Strict/i);
    const auth = { Cookie: loginCookie.split(";")[0], "X-CSRF-Token": (await setup.json()).csrfToken };
    async function authed(path: string, data?: object) {
      const response = await api(path, data, auth);
      assert.equal(response.status, 200, path);
      return response.json() as Promise<any>;
    }
    const employee = await authed("/employees", { name: "OAuth fixture", cwd: dir });
    const base = "/employees/" + employee.id;
    await authed(base + "/mcp", { mcp: { fixture: { url: issuer + "/mcp", oauth: true } } });
    // Only the callback GET may bypass session and cross-site restrictions.
    assert.equal((await api(base + "/mcp/oauth/start", { name: "fixture" })).status, 401);
    assert.equal((await api(base + "/mcp/oauth/revoke", { name: "fixture" })).status, 401);
    assert.equal((await api(base + "/mcp/oauth/finish", { name: "fixture", state: "invalid", proof: "AAAAAAAAAAAA" })).status, 401);
    assert.equal((await api(base + "/mcp/oauth/status/invalid")).status, 401);
    assert.equal((await api("/bootstrap")).status, 401);
    assert.equal((await api("/mcp/oauth/callback", { state: "invalid" })).status, 401);
    if (!browserEnabled) {
      const started = await authed(base + "/mcp/oauth/start", { name: "fixture" });
      const consentHtml = await (await fetch(started.authorizationUrl)).text();
      const callbackUrl = consentHtml.match(/id=consent href="([^"]+)"/)?.[1].replaceAll("&amp;", "&");
      assert(callbackUrl);
      const returned = await fetch(callbackUrl, { headers: { "Sec-Fetch-Site": "cross-site" } });
      assert.equal(returned.status, 200);
      assert.equal(returned.headers.get("cache-control"), "no-store");
      assert.equal(returned.headers.get("referrer-policy"), "no-referrer");
      assert.match(returned.headers.get("content-security-policy") || "", /frame-ancestors 'none'/);
      const html = await returned.text();
      const proof = html.match(/id="proof">([A-F0-9]{12})</)?.[1];
      assert(proof);
      assert(!html.includes(started.state) && !html.includes("fixture-auth-code-") && !html.includes(fixtureToken));
      const waiting = await authed(base + "/mcp/oauth/status/" + started.state);
      assert.equal(waiting.status, "awaiting_confirmation");
      assert(!JSON.stringify(waiting).includes(proof));
      assert.equal(tokenCalls, 0);
      const finish = { name: "fixture", state: started.state, proof };
      const subPath = base + "/mcp/oauth/finish";
      assert.equal((await api(subPath, finish)).status, 401);
      assert.equal((await api(subPath, finish, { Cookie: auth.Cookie })).status, 403);
      assert.equal((await api(subPath, finish, { ...auth, Origin: issuer, "Sec-Fetch-Site": "cross-site" })).status, 403);
      const secondLogin = await api("/auth/login", { username: "admin", password: "local-fixture-password-123" });
      assert.equal(secondLogin.status, 200);
      const otherAuth = { Cookie: secondLogin.headers.get("set-cookie")!.split(";")[0], "X-CSRF-Token": (await secondLogin.json()).csrfToken };
      assert.equal((await api(subPath, finish, otherAuth)).status, 400);
      const wrongProof = proof.slice(0, -1) + (proof.endsWith("0") ? "1" : "0");
      assert.equal((await api(subPath, { ...finish, proof: wrongProof }, auth)).status, 400);
      assert.equal(tokenCalls, 0);
      const results = await Promise.all([api(subPath, finish, auth), api(subPath, finish, auth)]);
      assert.equal(results.filter(r => r.ok).length, 1);
      assert.equal(tokenCalls, 1);
      assert.equal((await authed(base + "/mcp/oauth/status/" + started.state)).status, "completed");
      assert.equal((await fetch(callbackUrl, { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 400);
      assert.equal(tokenCalls, 1);
      assert(!JSON.stringify(await authed(base + "/capabilities")).includes(fixtureToken));
      return;
    }
    const browser = await openBrowser(join(dir, "browser")); browsers.push(browser);
    const panel = await browser.tab();
    await panel.navigate(site + "/");
    // Sign in through the actual deployed auth route, preserving its real cookie attributes.
    const csrf = await panel.evaluate(`(async () => {
      const r = await fetch('/api/auth/login', { method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify({username:'admin',password:'local-fixture-password-123'}) });
      return (await r.json()).csrfToken;
    })()`);
    assert.equal(typeof csrf, "string");
    const panelPost = (suffix: string, data: object) => panel.evaluate(
      `(async () => { const r=await fetch(${JSON.stringify("/api" + base + "/mcp/oauth/" + suffix)}, {method:'POST', headers:{'content-type':'application/json','x-csrf-token':${JSON.stringify(csrf)}},body:JSON.stringify(${JSON.stringify(data)})}); return {status:r.status,body:await r.json()}; })()`);
    const panelGet = (state: string) => panel.evaluate(`fetch(${JSON.stringify("/api" + base + "/mcp/oauth/status/" + state)}).then(r=>r.json())`);
    const first = await panelPost("start", { name: "fixture", force: false });
    assert.equal(first.status, 200);
    const state = first.body.state;
    const url = new URL(first.body.authorizationUrl);
    assert.equal(url.searchParams.get("state"), state);
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    assert.equal(url.searchParams.get("redirect_uri"), site + "/api/mcp/oauth/callback");
    // Receiver fixture follows the same BroadcastChannel/finish contract as the Vega MCP panel.
    await panel.evaluate(`window.callbackResult=null; window.oauthChannel = new BroadcastChannel(${JSON.stringify("vega-mcp-oauth:" + state)});
      window.oauthChannel.onmessage=async e => { const r=await fetch(${JSON.stringify("/api" + base + "/mcp/oauth/finish")}, {method:'POST',headers:{'content-type':'application/json','x-csrf-token':${JSON.stringify(csrf)}}, body:JSON.stringify({name:'fixture',state:${JSON.stringify(state)}, proof:e.data.proof})}); window.callbackResult={status:r.status}; }; true`);
    const callbackTab = await browser.tab();
    await callbackTab.navigate(first.body.authorizationUrl);
    await callbackTab.evaluate("document.querySelector('#consent').click(); true");
    await eventually(() => panel.evaluate("window.callbackResult"), "same-profile callback did not reach original panel");
    assert.equal((await panel.evaluate("window.callbackResult")).status, 200);
    assert.equal((await panelGet(state)).status, "completed");
    assert.equal(tokenCalls, 1);
    // The actual browser withheld the Strict session cookie during cross-site callback navigation.
    const callbackRequest = callbackTab.network.find(e => e.method === "Network.requestWillBeSent" && e.params.request.url.startsWith(site + "/api/mcp/oauth/callback"));
    assert(callbackRequest);
    const headersEvent = callbackTab.network.find(e => e.method === "Network.requestWillBeSentExtraInfo" && e.params.requestId === callbackRequest.params.requestId);
    assert(headersEvent);
    const sentHeaders = Object.fromEntries(Object.entries(headersEvent.params.headers).map(([key, value]) => [key.toLowerCase(), value]));
    assert.equal(sentHeaders["sec-fetch-site"], "cross-site");
    assert(!String(sentHeaders.cookie || "").includes("vega_session="));
    assert.match(headersEvent.params.associatedCookies?.find((entry: any) => entry.cookie.name === "vega_session")?.blockedReasons.join(",") || "", /SameSiteStrict/);
    const callbackPage = await callbackTab.evaluate("({search:location.search, body:document.body.innerText})");
    assert.equal(callbackPage.search, "");
    assert(!callbackPage.body.includes(fixtureToken));
    assert(!callbackPage.body.includes("fixture-auth-code-"));
    await panel.evaluate("window.oauthChannel.close(); true");

    await panelPost("revoke", { name: "fixture" });
    const second = await panelPost("start", { name: "fixture" });
    const separate = await openBrowser(join(dir, "external-browser")); browsers.push(separate);
    const external = await separate.tab();
    await external.navigate(second.body.authorizationUrl);
    await external.evaluate("document.querySelector('#consent').click(); true");
    const proof = await eventually(() => external.evaluate("document.querySelector('#proof')?.textContent?.trim()"), "external browser did not receive confirmation proof");
    assert.match(proof, /^[A-F0-9]{12}$/);
    const waiting = await panelGet(second.body.state);
    assert.equal(waiting.status, "awaiting_confirmation");
    assert(!JSON.stringify(waiting).includes(proof));
    assert.equal(tokenCalls, 1, "callback alone never exchanges tokens");
    assert.equal((await api(base + "/mcp/oauth/finish", { name: "fixture", state: second.body.state, proof }, { Cookie: auth.Cookie, "X-CSRF-Token": auth["X-CSRF-Token"], Origin: issuer, "Sec-Fetch-Site": "cross-site" })).status, 403);
    assert.equal((await api(base + "/mcp/oauth/finish", { name: "fixture", state: second.body.state, proof }, { Cookie: auth.Cookie })).status, 403, "CSRF token required");
    assert.equal((await api(base + "/mcp/oauth/finish", { name: "fixture", state: second.body.state, proof }, auth)).status, 400, "another login session must not finish");
    const wrongProof = proof.slice(0, -1) + (proof.endsWith("0") ? "1" : "0");
    assert.equal((await panelPost("finish", { name: "fixture", state: second.body.state, proof: wrongProof })).status, 400);
    assert.equal(tokenCalls, 1);
    assert.equal((await panelGet(second.body.state)).status, "awaiting_confirmation");
    const complete = await panelPost("finish", { name: "fixture", state: second.body.state, proof });
    assert.equal(complete.status, 200);
    assert.equal((await panelGet(second.body.state)).status, "completed");
    assert.equal(tokenCalls, 2);
    await panelPost("finish", { name: "fixture", state: second.body.state, proof });
    assert.equal(tokenCalls, 2, "replayed completion never exchanges again");
    assert(!JSON.stringify(await panelGet(second.body.state)).includes(fixtureToken));
    assert(!JSON.stringify(await authed(base + "/capabilities")).includes(fixtureToken));
  } finally {
    for (const browser of browsers.reverse()) await browser.close();
    if (vega) await stopChild(vega);
    if (http) await closeServer(http);
    if (application) {
      application.eventsSocket.closeAll();
      application.clientSockets.closeAll();
      await application.engine.close();
      await application.store.close();
      for (const key of Object.keys(envForRestore)) {
        if (previousEnv[key] === undefined) delete process.env[key]; else process.env[key] = previousEnv[key];
      }
    }
    await closeServer(provider);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
async function readRequest(request: import("node:http").IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}
