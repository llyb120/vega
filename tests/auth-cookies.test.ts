import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import ts from "typescript";
import * as h3 from "h3";
import * as auth from "../server/core/auth";
import * as sharing from "../server/core/bot-sharing";
import {
  publicOrigin,
  publicSiteURL,
  sameOrigin,
  setLogin,
  clearLogin,
  bodyForm,
  isHtmlPreviewFormPost,
} from "../server/core/http-auth";
import { sendHtmlPreviewFormError } from "../server/core/previews";
function event(headers: Record<string, string> = {}, secure = false) {
  const values: Record<string, any> = {};
  const res = {
    setHeader: (k: string, v: any) => (values[k.toLowerCase()] = v),
    getHeader: (k: string) => values[k.toLowerCase()],
    removeHeader: (k: string) => delete values[k.toLowerCase()],
  };
  return {
    event: {
      node: {
        req: {
          headers: { host: "vega.test", ...headers },
          socket: { encrypted: secure },
        },
        res,
      },
      context: {},
    } as any,
    values,
  };
}
test("native extension requests reach their own device-credential authentication", async () => {
  const source = readFileSync("server/core/http-auth.ts", "utf8");
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} as any };
  new Function("require", "module", "exports", code)((name: string) => {
    if (name === "h3") return h3;
    if (name === "./auth") return auth;
    if (name === "./bot-sharing") return sharing;
    if (name === "./application") return { app: () => ({ auth: { authenticate: async () => undefined }, token: "fixture" }), authenticated: () => false };
    throw Error("Unexpected dependency " + name);
  }, module, module.exports);
  const request = event().event;
  request.method = "POST";
  await module.exports.gate(request, "/api/local-agent/extension");
  await assert.rejects(module.exports.gate(request, "/api/local-agent/other"), { statusCode: 401 });
});

test("login cookies are HttpOnly/SameSite Strict and Secure follows a pinned public HTTPS origin, not spoofed forwarded headers", () => {
  const previous = process.env.VEGA_PUBLIC_URL;
  try {
    delete process.env.VEGA_PUBLIC_URL;
    let v = event({ "x-forwarded-proto": "https", "x-forwarded-prefix": "/untrusted" });
    assert.equal(publicSiteURL(v.event), "http://vega.test");
    assert.equal(publicOrigin(v.event), "http://vega.test");
    setLogin(v.event, "cookie-fixture", Date.now() + 3600000);
    let cookie = String(v.values["set-cookie"]);
    assert(cookie.includes("HttpOnly"));
    assert(cookie.includes("SameSite=Strict"));
    assert(!cookie.includes("; Secure"));
    v = event({}, true);
    setLogin(v.event, "fixture", Date.now() + 3600000);
    assert(String(v.values["set-cookie"]).includes("Secure"));
    process.env.VEGA_PUBLIC_URL = "https://public.example";
    v = event({ host: "internal:8080", origin: "https://public.example" });
    sameOrigin(v.event);
    setLogin(v.event, "fixture", Date.now() + 3600000);
    assert(String(v.values["set-cookie"]).includes("Secure"));
    assert.throws(
      () => sameOrigin(event({ origin: "https://evil.example" }).event),
      { statusCode: 403 },
    );
    assert.throws(
      () => sameOrigin(event({ "sec-fetch-site": "cross-site" }).event),
      { statusCode: 403 },
    );
    process.env.VEGA_PUBLIC_URL = "https://public.example/apps/vega/";
    assert.equal(publicSiteURL(v.event), "https://public.example/apps/vega");
    assert.equal(publicOrigin(v.event), "https://public.example");
    sameOrigin(v.event);
    assert.throws(() => sameOrigin(event({ origin: "https://public.example/apps/vega" }).event), { statusCode: 403 });
    for (const path of ["/vega//team", "/vega/../team", "/%2e/vega", "/vega%2fteam", "/vega?", "/vega#"] ) {
      process.env.VEGA_PUBLIC_URL = `https://public.example${path}`;
      assert.throws(() => publicSiteURL(v.event), { statusCode: 500 });
    }
  } finally {
    if (previous === undefined) delete process.env.VEGA_PUBLIC_URL;
    else process.env.VEGA_PUBLIC_URL = previous;
  }
});

test("HTML preview form POST validates _csrf in body only on /api/previews/html, caches parsed fields, and renders mobile HTML errors", async () => {
  const source = readFileSync("server/core/http-auth.ts", "utf8");
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const mod = { exports: {} as any };
  const fakePrincipal = {
    user: { id: "u1", username: "viewer", role: "viewer", disabled: false },
    csrf: "csrf-form-secret",
    hash: "sess-hash",
    expiresAt: Date.now() + 60_000,
  };
  new Function("require", "module", "exports", code)((name: string) => {
    if (name === "h3") return h3;
    if (name === "./auth") return auth;
    if (name === "./bot-sharing") return sharing;
    if (name === "./application") {
      return {
        app: () => ({ auth: { authenticate: async (c: string) => (c === "valid-cookie" ? fakePrincipal : undefined) }, token: "fixture" }),
        authenticated: () => false,
      };
    }
    throw Error("Unexpected dependency " + name);
  }, mod, mod.exports);

  const makeFormEvent = (bodyText: string, extraHeaders: Record<string, string> = {}) => {
    let readCount = 0;
    const chunks = [Buffer.from(bodyText, "utf8")];
    const req: any = {
      method: "POST",
      headers: {
        host: "vega.test",
        origin: "http://vega.test",
        "sec-fetch-site": "same-origin",
        cookie: "vega_session=valid-cookie",
        "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
        "content-length": String(Buffer.byteLength(bodyText, "utf8")),
        ...extraHeaders,
      },
      socket: { encrypted: false },
      async *[Symbol.asyncIterator]() {
        readCount++;
        for (const chunk of chunks) yield chunk;
      },
    };
    const resHeaders: Record<string, any> = {};
    let statusCode = 200;
    let sentBody: Buffer | string = "";
    const res: any = {
      get statusCode() { return statusCode; },
      set statusCode(v: number) { statusCode = v; },
      setHeader(k: string, v: any) { resHeaders[k.toLowerCase()] = v; },
      getHeader(k: string) { return resHeaders[k.toLowerCase()]; },
      removeHeader(k: string) { delete resHeaders[k.toLowerCase()]; },
      end(chunk?: any) { sentBody = chunk ?? ""; },
    };
    return {
      event: { method: "POST", node: { req, res }, context: {} } as any,
      getReadCount: () => readCount,
      getStatus: () => statusCode,
      getHeaders: () => resHeaders,
      getBody: () => (Buffer.isBuffer(sentBody) ? sentBody.toString("utf8") : String(sentBody)),
    };
  };

  // 1. Valid same-origin form POST to /api/previews/html passes gate() and caches form fields for route handler.
  const okBody = new URLSearchParams({ _csrf: "csrf-form-secret", title: "测试预览", html: "<h1>你好</h1>", taskId: "t1" }).toString();
  const ok = makeFormEvent(okBody);
  assert.equal(isHtmlPreviewFormPost(ok.event, "/api/previews/html"), true);
  assert.equal(isHtmlPreviewFormPost(ok.event, "/api/employees"), false);
  await mod.exports.gate(ok.event, "/api/previews/html");
  assert.equal(ok.getReadCount(), 1);
  const parsedAgain = await bodyForm(ok.event, 1024 * 1024);
  assert.equal(ok.getReadCount(), 1, "subsequent bodyForm() reuses cached parsed body without re-reading stream");
  assert.equal(parsedAgain.title, "测试预览");
  assert.equal(parsedAgain.html, "<h1>你好</h1>");
  assert.equal(parsedAgain.taskId, "t1");

  // 1b. Same-origin form POST from a Referrer-Policy: no-referrer page sends Origin: null with Sec-Fetch-Site: same-origin.
  const nullOriginOk = makeFormEvent(okBody, { origin: "null", "sec-fetch-site": "same-origin" });
  await mod.exports.gate(nullOriginOk.event, "/api/previews/html");

  // 1c. Origin: null with cross-site Sec-Fetch-Site is still rejected with 403.
  const nullOriginCross = makeFormEvent(okBody, { origin: "null", "sec-fetch-site": "cross-site" });
  await assert.rejects(mod.exports.gate(nullOriginCross.event, "/api/previews/html"), { statusCode: 403 });

  // 1d. Origin: null is never accepted for JSON POSTs or other routes.
  const nullOriginJson = makeFormEvent(JSON.stringify({ html: "<h1>x</h1>" }), {
    origin: "null",
    "content-type": "application/json",
    "x-csrf-token": "csrf-form-secret",
  });
  await assert.rejects(mod.exports.gate(nullOriginJson.event, "/api/previews/html"), { statusCode: 403 });

  // 2. Wrong _csrf fails with 403.
  const badCsrf = makeFormEvent(new URLSearchParams({ _csrf: "wrong", html: "<h1>x</h1>" }).toString());
  await assert.rejects(mod.exports.gate(badCsrf.event, "/api/previews/html"), { statusCode: 403 });

  // 3. Cross-origin Origin fails with 403 even with valid _csrf.
  const crossOrigin = makeFormEvent(okBody, { origin: "https://evil.example" });
  await assert.rejects(mod.exports.gate(crossOrigin.event, "/api/previews/html"), { statusCode: 403 });

  // 4. Form-body _csrf is NOT accepted on other API routes.
  const otherRoute = makeFormEvent(okBody);
  await assert.rejects(mod.exports.gate(otherRoute.event, "/api/employees"), { statusCode: 403 });

  // 5. sendHtmlPreviewFormError renders responsive HTML cards and hides internal 500 error details.
  const err403 = makeFormEvent("");
  await sendHtmlPreviewFormError(err403.event, new auth.AuthError(403, "Invalid CSRF token"));
  assert.equal(err403.getStatus(), 403);
  assert.equal(err403.getHeaders()["content-type"], "text/html; charset=utf-8");
  assert.match(err403.getBody(), /<meta name="viewport" content="width=device-width,initial-scale=1">/);
  assert.match(err403.getBody(), /页面验证已过期/);

  const err500 = makeFormEvent("");
  await sendHtmlPreviewFormError(err500.event, Error("internal-secret-stack-leak"));
  assert.equal(err500.getStatus(), 500);
  assert.doesNotMatch(err500.getBody(), /internal-secret-stack-leak/);
  assert.match(err500.getBody(), /服务端暂时无法生成预览/);
});

test("POST /users/:id/login switches cookie to target user, revokes old admin session, and blocks non-admins", async () => {
  const { Store } = await import("../server/core/store");
  const store = await Store.open(":memory:");
  try {
    const authSvc = new auth.Auth(store, "setup-token-at-least-16-chars");
    const adminLogin = await authSvc.setup({
      setupToken: "setup-token-at-least-16-chars",
      username: "admin",
      password: "valid-admin-password-123",
    });
    const alice = await authSvc.add({
      username: "alice",
      password: "valid-alice-password-123",
      role: "operator",
    });
    const aliceLogin = await authSvc.login({
      username: "alice",
      password: "valid-alice-password-123",
    });
    const routeSource = readFileSync("server/core/http-auth-routes.ts", "utf8");
    const routeCode = ts.transpileModule(routeSource, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const httpAuth = await import("../server/core/http-auth");
    const botPolicy = await import("../server/core/bot-policy");
    const sharedBotPolicy = await import("../shared/bot-policy");
    const routeMod = { exports: {} as any };
    new Function("require", "module", "exports", routeCode)((name: string) => {
      if (name === "h3") return h3;
      if (name === "./application") return { app: () => ({ auth: authSvc, store, engine: {} }) };
      if (name === "./auth") return auth;
    if (name === "./bot-sharing") return sharing;
      if (name === "./http-auth") return httpAuth;
      if (name === "./bot-policy") return botPolicy;
      if (name === "../../shared/bot-policy") return sharedBotPolicy;
      throw Error("Unexpected dependency " + name);
    }, routeMod, routeMod.exports);

    // Non-admin is forbidden.
    const nonAdminReq = event();
    nonAdminReq.event.method = "POST";
    nonAdminReq.event.context.principal = aliceLogin.principal;
    await assert.rejects(
      () => routeMod.exports.authRoute(nonAdminReq.event, ["users", adminLogin.principal.user.id, "login"]),
      { statusCode: 403 },
    );

    // Admin switches to alice: cookie is updated, Cache-Control is no-store, old admin token is invalidated.
    const adminReq = event();
    adminReq.event.method = "POST";
    adminReq.event.context.principal = adminLogin.principal;
    const out = await routeMod.exports.authRoute(adminReq.event, ["users", alice.id, "login"]);
    assert.equal(out.user.id, alice.id);
    assert.equal(out.user.username, "alice");
    assert.equal(adminReq.values["cache-control"], "no-store");
    const setCookie = String(adminReq.values["set-cookie"] || "");
    const tokenMatch = /vega_session=([^;]+)/.exec(setCookie);
    assert(tokenMatch?.[1], "new session cookie must be issued");
    assert.equal((await authSvc.authenticate(tokenMatch[1]))?.user.id, alice.id);
    assert.equal(await authSvc.authenticate(adminLogin.token), undefined);
  } finally {
    await store.close();
  }
});
