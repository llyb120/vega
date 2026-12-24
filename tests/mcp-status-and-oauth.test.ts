import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { buildMcpConfig, validateMcpServer } from "../shared/mcp-config";
import { maskedConfig, mergeSecrets } from "../server/core/config";
import { Store } from "../server/core/store";
import { Engine } from "../server/core/engine";
import { Catalog } from "../server/core/catalog";
import { Subscriptions } from "../server/core/subscriptions";
import { Chrome } from "../server/core/chrome";
import { ChromeBridge } from "../server/core/chrome-bridge";
import { employeeCapabilities } from "../server/core/employee-capabilities";
import { MCP_OAUTH_TTL_MS, mcpOAuthKind } from "../server/core/mcp-oauth";

const alice = { id: "alice", role: "operator" };

async function makeFixture() {
  const store = await Store.open(":memory:");
  const engine = await Engine.create(store, new Catalog(store, new Subscriptions(store, "")), new Chrome(store, new ChromeBridge(), ""));
  engine.employee.closed = true;
  const a = await engine.employee.for((await engine.employee.create({ name: "A" }, alice.id)).id);
  const opts = {
    origin: "https://vega.test/vega",
    sessionHash: "fixture-session-a",
    oauth: engine.mcpOAuth,
    onMcpChanged: (employeeId: string) => engine.invalidateEmployeeMcp(employeeId),
  };
  return { store, engine, a, opts };
}

test("buildMcpConfig unwraps mcpServers even when service name is already filled, and validates oauth config", () => {
  const wrapped = JSON.stringify({
    mcpServers: {
      figma: {
        command: "npx",
        args: ["-y", "figma-developer-mcp", "--stdio"],
        env: { FIGMA_API_KEY: "test-key" },
      },
    },
  });
  assert.deepEqual(buildMcpConfig([{ name: "figma", json: wrapped }]), {
    figma: {
      command: "npx",
      args: ["-y", "figma-developer-mcp", "--stdio"],
      env: { FIGMA_API_KEY: "test-key" },
    },
  });

  // Also preserves custom user name for single-entry wrapped JSON and unpacks multi-entry wrapped JSON.
  assert.deepEqual(buildMcpConfig([{ name: "my-figma", json: wrapped }]), {
    "my-figma": {
      command: "npx",
      args: ["-y", "figma-developer-mcp", "--stdio"],
      env: { FIGMA_API_KEY: "test-key" },
    },
  });

  const multi = JSON.stringify({
    mcpServers: {
      one: { url: "https://one.example/mcp", oauth: true },
      two: { url: "https://two.example/mcp", oauth: { clientId: "cid", clientSecret: "csec", scope: "mcp:connect" } },
    },
  });
  assert.deepEqual(buildMcpConfig([{ name: "ignored-placeholder", json: multi }]), {
    one: { url: "https://one.example/mcp", oauth: true },
    two: { url: "https://two.example/mcp", oauth: { clientId: "cid", clientSecret: "csec", scope: "mcp:connect" } },
  });

  // OAuth validation rejects stdio servers and malformed oauth objects.
  assert.throws(() => validateMcpServer({ command: "node", oauth: true }, "bad-stdio"), /HTTP\(S\)/);
  assert.throws(() => validateMcpServer({ url: "https://a.example/mcp", oauth: { clientId: "" } }, "bad-cid"), /clientId/);
  assert.throws(() => validateMcpServer({ url: "https://a.example/mcp", oauth: "yes" }, "bad-type"), /oauth/);

  // oauth.clientSecret is masked and merged like other secrets.
  const original = {
    model: "",
    provider: {},
    mcp: { figma: { url: "https://mcp.figma.com/mcp", oauth: { clientId: "cid-1", clientSecret: "super-secret" } } },
  };
  const masked = maskedConfig(original);
  assert.equal(masked.mcp!.figma.oauth.clientId, "cid-1");
  assert.equal(masked.mcp!.figma.oauth.clientSecret, "__stored_secret__");
  const merged = structuredClone(masked.mcp);
  mergeSecrets(merged, original.mcp);
  assert.equal(merged!.figma.oauth.clientSecret, "super-secret");
});

test("MCP connection test endpoint reports connected, disabled, auth_required, and command_not_found statuses", async () => {
  const { store, engine, a, opts } = await makeFixture();
  const server = createServer(async (req, res) => {
    if (req.url === "/auth-only") {
      res.writeHead(401, { "WWW-Authenticate": 'Bearer error="invalid_token"' }).end("Unauthorized");
      return;
    }
    if (req.method !== "POST") { res.writeHead(405).end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const q = JSON.parse(Buffer.concat(chunks).toString());
    if (q.id === undefined) { res.writeHead(202).end(); return; }
    const result = q.method === "initialize"
      ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
      : { tools: [{ name: "get_figma_data", inputSchema: { type: "object" } }, { name: "download_figma_images", inputSchema: { type: "object" } }] };
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: q.id, result }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    await employeeCapabilities(a, alice, "POST", ["mcp"], {
      mcp: {
        ok: { url: base + "/mcp" },
        needAuth: { url: base + "/auth-only" },
        off: { url: base + "/mcp", enabled: false },
        missingBin: { command: "vega_nonexistent_mcp_cmd_98765", args: [] },
      },
    }, opts);

    const all = await employeeCapabilities(a, alice, "POST", ["mcp", "test"], {}, opts) as any;
    assert.equal(all.results.ok.status, "connected");
    assert.equal(all.results.ok.toolCount, 2);
    assert.deepEqual(all.results.ok.tools, ["get_figma_data", "download_figma_images"]);
    assert.equal(all.results.needAuth.status, "auth_required");
    assert.equal(all.results.needAuth.httpStatus, 401);
    assert.equal(all.results.off.status, "disabled");
    assert.equal(all.results.missingBin.status, "failed");
    assert(["command_not_found", "connection_lost"].includes(all.results.missingBin.kind));
    assert.match(all.results.missingBin.message, /找不到命令|命令无法启动/);

    const single = await employeeCapabilities(a, alice, "POST", ["mcp", "test"], { name: "ok" }, opts) as any;
    assert.deepEqual(Object.keys(single.results), ["ok"]);
    assert.equal(single.results.ok.status, "connected");
  } finally {
    await engine.close();
    await store.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("MCP OAuth 2.1 full lifecycle: discovery, DCR, PKCE callback, runtime auth, refresh rotation, secret redaction, revoke and cleanup", async () => {
  const { store, engine, a, opts } = await makeFixture();

  const registeredClients = new Map<string, { client_id: string; redirect_uris: string[] }>();
  const authCodes = new Map<string, { codeChallenge: string; redirectUri: string; clientId: string }>();
  const accessToken1 = "oauth_access_token_first_secret_111";
  const accessToken2 = "oauth_access_token_refreshed_secret_222";
  const refreshToken1 = "oauth_refresh_token_secret_333";
  let validAccessToken = accessToken1;
  let refreshCount = 0;

  let base = "";
  const server = createServer(async (req, res) => {
    const reqUrl = new URL(req.url || "/", base);
    if (req.method === "GET" && reqUrl.pathname === "/.well-known/oauth-protected-resource") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
        resource: `${base}/mcp`,
        authorization_servers: [base],
        scopes_supported: ["mcp:connect"],
      }));
      return;
    }
    if (req.method === "GET" && reqUrl.pathname === "/.well-known/oauth-authorization-server") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
        issuer: base,
        authorization_endpoint: `${base}/oauth/authorize`,
        token_endpoint: `${base}/oauth/token`,
        registration_endpoint: `${base}/oauth/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      }));
      return;
    }
    if (req.method === "POST" && reqUrl.pathname === "/oauth/register") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const clientId = "dyn_client_" + (registeredClients.size + 1);
      registeredClients.set(clientId, { client_id: clientId, redirect_uris: body.redirect_uris });
      res.writeHead(201, { "Content-Type": "application/json" }).end(JSON.stringify({
        client_id: clientId,
        redirect_uris: body.redirect_uris,
        token_endpoint_auth_method: "none",
      }));
      return;
    }
    if (req.method === "POST" && reqUrl.pathname === "/oauth/token") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const form = new URLSearchParams(Buffer.concat(chunks).toString());
      const grantType = form.get("grant_type");
      if (grantType === "authorization_code") {
        const code = form.get("code") || "";
        const verifier = form.get("code_verifier") || "";
        const record = authCodes.get(code);
        assert(record, "expected valid auth code");
        const computed = createHash("sha256").update(verifier).digest("base64url");
        assert.equal(computed, record.codeChallenge, "PKCE S256 verifier must match challenge");
        assert.equal(form.get("client_id"), record.clientId);
        authCodes.delete(code);
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
          access_token: accessToken1,
          refresh_token: refreshToken1,
          token_type: "Bearer",
          expires_in: 3600,
          scope: "mcp:connect",
        }));
        return;
      }
      if (grantType === "refresh_token") {
        assert.equal(form.get("refresh_token"), refreshToken1);
        refreshCount++;
        validAccessToken = accessToken2;
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
          access_token: accessToken2,
          refresh_token: refreshToken1,
          token_type: "Bearer",
          expires_in: 3600,
          scope: "mcp:connect",
        }));
        return;
      }
      res.writeHead(400).end();
      return;
    }
    if (reqUrl.pathname === "/mcp") {
      const authHeader = req.headers.authorization;
      if (authHeader !== `Bearer ${validAccessToken}`) {
        res.writeHead(401, {
          "WWW-Authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource", scope="mcp:connect"`,
        }).end("Unauthorized");
        return;
      }
      if (req.method !== "POST") { res.writeHead(405).end(); return; }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const q = JSON.parse(Buffer.concat(chunks).toString());
      if (q.id === undefined) { res.writeHead(202).end(); return; }
      const result = q.method === "initialize"
        ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "figma-mock", version: "1" } }
        : q.method === "tools/list"
          ? { tools: [{ name: "get_design", description: "Reads Figma node", inputSchema: { type: "object" } }] }
          : { content: [{ type: "text", text: `echo ${validAccessToken} ${refreshToken1}` }] };
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: q.id, result }));
      return;
    }
    res.writeHead(404).end();
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    // 1. Save remote OAuth MCP server
    await employeeCapabilities(a, alice, "POST", ["mcp"], {
      mcp: { figma: { url: `${base}/mcp`, oauth: true } },
    }, opts);

    // 2. Test before authorization -> auth_required
    const before = await employeeCapabilities(a, alice, "POST", ["mcp", "test"], { name: "figma" }, opts) as any;
    assert.equal(before.results.figma.status, "auth_required");

    // 3. Start OAuth flow -> returns authorizationUrl with PKCE challenge & state
    const started = await employeeCapabilities(a, alice, "POST", ["mcp", "oauth", "start"], { name: "figma" }, opts) as any;
    assert.equal(started.status, "redirect");
    assert(started.state);
    const authUrl = new URL(started.authorizationUrl);
    assert.equal(authUrl.origin + authUrl.pathname, `${base}/oauth/authorize`);
    assert.equal(authUrl.searchParams.get("state"), started.state);
    assert.equal(authUrl.searchParams.get("redirect_uri"), "https://vega.test/vega/api/mcp/oauth/callback");
    assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
    assert.equal(authUrl.searchParams.get("scope"), "mcp:connect");
    const clientId = authUrl.searchParams.get("client_id")!;
    assert(registeredClients.has(clientId));

    // Pending status check
    const pendingStatus = await employeeCapabilities(a, alice, "GET", ["mcp", "oauth", "status", started.state], {}, opts) as any;
    assert.equal(pendingStatus.status, "pending");

    // 4. Simulate user approval & OAuth callback with code
    const code = "auth_code_xyz";
    authCodes.set(code, {
      codeChallenge: authUrl.searchParams.get("code_challenge")!,
      redirectUri: authUrl.searchParams.get("redirect_uri")!,
      clientId,
    });
    const receive = (state: string, code: string) => engine.mcpOAuth.receiveCallback(state, { code }, opts.origin)!;
    const finish = (state: string, proof: string) => employeeCapabilities(a, alice, "POST", ["mcp", "oauth", "finish"], { name: "figma", state, proof }, opts);
    const cfg = { url: base + "/mcp", oauth: true };
    assert.throws(() => receive("nonexistent", code));
    assert.throws(() => engine.mcpOAuth.receiveCallback(started.state, { code }, "https://other-vega.test"));
    const proof = receive(started.state, code);
    assert.match(proof, /^[0-9A-F]{12}$/);
    assert.throws(() => receive(started.state, code));
    assert.throws(() => engine.mcpOAuth.receiveCallback(started.state, { denied: true }, opts.origin));
    assert.deepEqual(engine.mcpOAuth.getFlowStatus(started.state, a.employeeId, alice.id), { status: "awaiting_confirmation" });
    assert.deepEqual(engine.mcpOAuth.getFlowStatus(started.state, a.employeeId, "other"), { status: "expired" });
    assert.equal(authCodes.size, 1, "anonymous callback must not exchange tokens");
    const attempt = { state: started.state, proof, employeeId: a.employeeId, ownerId: alice.id, sessionHash: opts.sessionHash, server: "figma", config: cfg };
    for (const wrong of [{ ownerId: "other" }, { employeeId: "other-bot" }, { sessionHash: "other-session" },
      { server: "other" }, { proof: "incorrect" }, { config: { url: base + "/different" } }]) {
      await assert.rejects(engine.mcpOAuth.finish({ ...attempt, ...wrong }));
    }
    assert.equal(authCodes.size, 1, "invalid confirmation must not exchange anything");
    const race = await Promise.allSettled([finish(started.state, proof), finish(started.state, proof)]);
    assert.equal(race.filter(result => result.status === "fulfilled").length, 1);
    assert.equal(authCodes.size, 0);
    await assert.rejects(finish(started.state, proof));

    const completedStatus = await employeeCapabilities(a, alice, "GET", ["mcp", "oauth", "status", started.state], {}, opts) as any;
    assert.equal(completedStatus.status, "completed");

    // Capabilities response exposes safe OAuth summary without raw tokens
    const caps = await employeeCapabilities(a, alice, "GET", ["capabilities"], {}, opts) as any;
    assert.equal(caps.mcp[0].oauth.authorized, true);
    assert.equal(caps.mcp[0].oauth.hasRefreshToken, true);
    assert.equal(caps.mcp[0].oauth.scope, "mcp:connect");
    assert(!JSON.stringify(caps).includes(accessToken1));
    assert(!JSON.stringify(caps).includes(refreshToken1));

    // 5. Connection test now succeeds!
    const after = await employeeCapabilities(a, alice, "POST", ["mcp", "test"], { name: "figma" }, opts) as any;
    assert.equal(after.results.figma.status, "connected");
    assert.deepEqual(after.results.figma.tools, ["get_design"]);

    // 6. Simulate expired access token -> runtime MCP automatically refreshes token & redacts secrets
    validAccessToken = "expired_on_server";
    const session = await store.newSession({ employeeId: a.employeeId, ownerId: alice.id, cwd: process.cwd() });
    const runtimeMcp = await engine.mcpFor(session, await engine.config(session));
    const listed = await runtimeMcp.execute({ op: "list", server: "figma" });
    assert.equal(refreshCount, 1, "runtime MCP must refresh expired access token automatically");
    assert.equal(listed.tools[0].name, "get_design");
    const callRes = await runtimeMcp.execute({
      op: "call",
      server: "figma",
      tool: "get_design",
      definitionRef: listed.tools[0].definitionRef,
      arguments: {},
    });
    const callJson = JSON.stringify(callRes);
    assert(!callJson.includes(accessToken2) && !callJson.includes(refreshToken1), "OAuth tokens must be redacted from tool outputs");
    assert.match(callJson, /credential redacted/);

    // 7. Revoking OAuth clears stored credentials and returns to auth_required
    await employeeCapabilities(a, alice, "POST", ["mcp", "oauth", "revoke"], { name: "figma" }, opts);
    assert.equal(await store.object(mcpOAuthKind(a.employeeId), "figma"), undefined);
    const afterRevoke = await employeeCapabilities(a, alice, "POST", ["mcp", "test"], { name: "figma" }, opts) as any;
    assert.equal(afterRevoke.results.figma.status, "auth_required");

    // 8. Re-authorize then verify deleting employee cleans up mcp-oauth records
    const reStart = await employeeCapabilities(a, alice, "POST", ["mcp", "oauth", "start"], { name: "figma" }, opts) as any;
    const reUrl = new URL(reStart.authorizationUrl);
    authCodes.set("code_2", {
      codeChallenge: reUrl.searchParams.get("code_challenge")!,
      redirectUri: reUrl.searchParams.get("redirect_uri")!,
      clientId: reUrl.searchParams.get("client_id")!,
    });
    const code2proof = receive(reStart.state, "code_2");
    await finish(reStart.state, code2proof);
    assert(await store.object(mcpOAuthKind(a.employeeId), "figma"));
    // Terminal denial and explicit TTL are honored even if the cleanup timer has not fired yet.
    const start = () => employeeCapabilities(a, alice, "POST", ["mcp", "oauth", "start"], { name: "figma", force: true }, opts) as Promise<any>;
    const denied = await start();
    assert.equal(engine.mcpOAuth.receiveCallback(denied.state, { denied: true }, opts.origin), undefined);
    assert.deepEqual(engine.mcpOAuth.getFlowStatus(denied.state, a.employeeId, alice.id), { status: "failed", error: "授权已取消或被拒绝" });
    assert.throws(() => receive(denied.state, "code_3"));
    const limited = await start(), limitedProof = receive(limited.state, "never-exchanged");
    for (let i = 0; i < 5; i++) await assert.rejects(finish(limited.state, "invalid"));
    await assert.rejects(finish(limited.state, limitedProof));
    const stale = await start(), staleProof = receive(stale.state, "superseded");
    const unconfirmed = await start();
    await assert.rejects(finish(stale.state, staleProof));
    const shortProof = receive(unconfirmed.state, "never-exchanged");
    const now = Date.now;
    try {
      const afterExpiry = now() + MCP_OAUTH_TTL_MS + 1;
      Date.now = () => afterExpiry;
      assert.throws(() => engine.mcpOAuth.receiveCallback(unconfirmed.state, { denied: true }, opts.origin));
      await assert.rejects(finish(unconfirmed.state, shortProof));
    } finally { Date.now = now; }
    const unreturned = await start();
    try {
      const afterExpiry = now() + MCP_OAUTH_TTL_MS + 1;
      Date.now = () => afterExpiry;
      assert.throws(() => receive(unreturned.state, "expired"));
    } finally { Date.now = now; }
    a.deleting = true;
    await a.forget();
    assert.equal((await store.objects(mcpOAuthKind(a.employeeId))).length, 0);
  } finally {
    await engine.close();
    await store.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
