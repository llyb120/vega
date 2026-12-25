import { activeBotMember, BOT_ARCHIVE } from "./bot-sharing";
import {
  getCookie,
  getHeader,
  setCookie,
  deleteCookie,
  createError,
  type H3Event,
} from "h3";
import { app, authenticated } from "./application";
import { AuthError, check, equal, type Principal, type User } from "./auth";
const TOWN_EVENT_TYPES = new Set([
  "npc_intent",
  "npc_bubble",
  "npc_encounter_script",
  "board_reactions",
  "town_event",
  "town_chronicle",
  "town_side_quest",
  "town_trophy",
]);
export const COOKIE = "vega_session";
export const HTML_PREVIEW_FORM_MAX_BYTES = 48 << 20;
export function isHtmlPreviewFormPost(event: H3Event, path: string) {
  if (path !== "/api/previews/html" || event.method !== "POST") return false;
  const mime = (getHeader(event, "content-type") || "").split(";")[0].trim().toLowerCase();
  return mime === "application/x-www-form-urlencoded";
}
export async function readBodyText(event: H3Event, max: number) {
  const length = Number(event.node.req.headers["content-length"] || 0);
  check(!length || length <= max, 413, "Request body too large");
  const direct = (event.node.req as any).body,
    chunks: Buffer[] = direct == null ? [] : [Buffer.from(direct)];
  let bytes = chunks[0]?.length || 0;
  check(bytes <= max, 413, "Request body too large");
  // shortcut: Nitro localFetch exposes body directly; remove when mock requests support async iteration.
  // Body-less requests (e.g. realtime-channel POSTs without data) carry neither length nor chunked encoding;
  // Nitro's mock request cannot be async-iterated, so treat them as empty instead of a 500.
  const bodyless = direct == null && !length && !event.node.req.headers["transfer-encoding"];
  if (direct == null && !bodyless)
    for await (const c of event.node.req) {
      bytes += c.length;
      check(bytes <= max, 413, "Request body too large");
      chunks.push(Buffer.from(c));
    }
  return Buffer.concat(chunks).toString("utf8");
}
export async function bodyForm(event: H3Event, max: number) {
  if (event.context._parsedFormBody) {
    return event.context._parsedFormBody as Record<string, string>;
  }
  const raw = await readBodyText(event, max);
  const params = new URLSearchParams(raw);
  const data: Record<string, string> = Object.create(null);
  params.forEach((value, key) => {
    if (!(key in data)) data[key] = value;
  });
  event.context._parsedFormBody = data;
  return data;
}
export function publicSiteURL(event: H3Event) {
  const configured = process.env.VEGA_PUBLIC_URL;
  if (configured) {
    const match = /^(https?:\/\/[^/?#\\\s]+)(\/[^?#\\\s]*)?$/i.exec(configured);
    const path = (match?.[2] || "").replace(/\/$/, "");
    const message = "VEGA_PUBLIC_URL must be an HTTP(S) site URL with an optional directory";
    check(match && !match[1].includes("@") && (!path || path.slice(1).split("/").every(
      (part) => /^[A-Za-z0-9._~-]+$/.test(part) && part !== "." && part !== "..",
    )), 500, message);
    let url: URL;
    try { url = new URL(match[1]); }
    catch { throw new AuthError(500, message); }
    return url.origin + path;
  }
  const host = getHeader(event, "host");
  check(host && !/[\\/\s]/.test(host), 400, "Valid Host header required");
  return new URL(
    ((event.node.req.socket as any).encrypted ? "https://" : "http://") + host,
  ).origin;
}
export function publicOrigin(event: H3Event) {
  return new URL(publicSiteURL(event)).origin;
}
export function sameOrigin(event: H3Event, opts?: { allowNullOrigin?: boolean }) {
  const origin = getHeader(event, "origin");
  if (origin && !(opts?.allowNullOrigin && origin === "null"))
    check(
      origin === publicOrigin(event),
      403,
      "Cross-origin API access denied",
    );
  check(
    !["cross-site", "same-site"].includes(
      getHeader(event, "sec-fetch-site") || "",
    ),
    403,
    "Cross-site API access denied",
  );
}
export function principal(event: H3Event) {
  return event.context.principal as Principal;
}
function cookieOptions(event: H3Event) {
  return {
    httpOnly: true,
    sameSite: "strict" as const,
    secure: publicOrigin(event).startsWith("https:"),
    path: "/",
  };
}
export function setLogin(event: H3Event, token: string, expiresAt: number) {
  setCookie(event, COOKIE, token, {
    ...cookieOptions(event),
    maxAge: Math.max(0, Math.floor((expiresAt - Date.now()) / 1000)),
  });
}
export function clearLogin(event: H3Event) {
  deleteCookie(event, COOKIE, cookieOptions(event));
}
export async function gate(event: H3Event, path: string) {
  const { auth, token } = app();
  if ((path === "/api/local-agent/verify" || path === "/api/local-agent/device/start" || path === "/api/local-agent/device/token") && event.method === "POST") return;
  if ((path === "/api/local-agent/socket" || path === "/api/local-agent/relay") && ["GET", "POST"].includes(event.method)) return;
  // These native endpoints authenticate the device credential themselves (no website cookie).
  if ((path === "/api/local-agent/result" || path === "/api/local-agent/extension") && event.method === "POST") return;
  // 蝴蝶面板的聊天接口：同样只认设备凭据（原生客户端不带 Origin、不带 cookie）。
  if (path.startsWith("/api/local-agent/chat/") && event.method === "POST") return;
  // External provider redirects are top-level GETs without a first-party session.
  // This one handler can stage a one-time code, never exchange it or grant access.
  if (path === "/api/mcp/oauth/callback" && event.method === "GET") return;
  // 对外 MCP：Cursor / Claude 等只带该配置自己的令牌。不走网站 cookie、CSRF 或同源限制，令牌也不能用于其它 API。
  if (/^\/api\/mcp\/[^/]+$/.test(path)) return;
  sameOrigin(event, { allowNullOrigin: isHtmlPreviewFormPost(event, path) });
  check(
    event.method === "GET" || event.method === "POST",
    405,
    "Only GET and POST requests are allowed",
  );
  if (path === "/api/health") {
    check(
      event.method === "GET" &&
        authenticated(
          (getHeader(event, "authorization") || "").replace(/^Bearer /, ""),
          token,
        ),
      401,
      "Health token required",
    );
    return;
  }
  if (path === "/api/auth/me" && event.method === "GET") return;
  if (
    ["/api/auth/login", "/api/auth/setup"].includes(path) &&
    event.method === "POST"
  )
    return;
  const session = await auth.authenticate(getCookie(event, COOKIE));
  check(session, 401, "Please sign in");
  event.context.principal = session;
  if (event.method !== "GET") {
    let csrfToken = getHeader(event, "x-csrf-token") || "";
    if (!csrfToken && isHtmlPreviewFormPost(event, path)) {
      const form = await bodyForm(event, HTML_PREVIEW_FORM_MAX_BYTES);
      csrfToken = typeof form._csrf === "string" ? form._csrf : "";
    }
    check(
      equal(csrfToken, session.csrf),
      403,
      "Invalid CSRF token; reload and sign in again",
    );
  }
  if (path.startsWith("/api/auth/")) return;
  if (/^\/api\/local-agent\/(ticket|revoke)$/.test(path) && event.method === "POST") return;
  if (/^\/api\/clients\/[^/]+$/.test(path) && event.method === "GET") return;
  if ((path === "/api/local-agent/device/request" && event.method === "GET") || (path === "/api/local-agent/device/decision" && event.method === "POST")) return;
  const role = session.user.role;
  if (role === "admin") return;
  if (path === "/api/employees/copy-targets") {
    check(role !== "viewer", 403, "只读账号不能复制热心市民");
    return;
  }
  if (/^\/api\/employees(?:\/|$)/.test(path) && (role === "operator" || event.method === "GET")) return;
  if (/^\/api\/employees\/[^/]+\/(?:alerts|sharing)$/.test(path) && event.method === "POST") return;
  if (path === "/api/usage" && event.method === "GET") return;
  if (path === "/api/experiences" && event.method === "GET") return;
  if (
    (path === "/api/bootstrap" && event.method === "GET") ||
    (/^\/api\/events(?:\/|$)/.test(path) && ["GET", "POST"].includes(event.method))
  )
    return;
  // 实时浏览器画面（SSE 下行与上行控制/frame_ack）：非管理员由路由按票据、通道归属及热心市民/群任务权限精细鉴权；
  // 全局管理员的 POST /api/chrome/live 等接口仍仅限管理员。
  if (
    (path === "/api/chrome/live" && event.method === "GET") ||
    (path === "/api/chrome/live/input" && event.method === "POST")
  )
    return;
  if (/^\/api\/blobs\/[^/]+$/.test(path) && event.method === "GET") return;
  if (/^\/api\/files\/.+/.test(path) && event.method === "GET") return;
  if (role === "operator" && path === "/api/uploads" && event.method === "POST") return;
  if (path === "/api/previews/html" && event.method === "POST") return;
  // Living-town routes under groups: authenticated members may read and report viewport; mutations require operator/admin (membership verified in groupRoute).
  if (/^\/api\/groups\/[^/]+\/town(?:\/|$)/.test(path)) {
    const viewerAllowed = event.method === "GET" || (/^\/api\/groups\/[^/]+\/town\/viewport$/.test(path) && event.method === "POST");
    check(role !== "viewer" || viewerAllowed, 403, "只读账号不能修改小镇状态或触发剧场消耗");
    return;
  }
  // Group chats check membership (and read-only accounts) themselves; everyone has an avatar of their own.
  if (/^\/api\/groups(?:\/|$)/.test(path)) return;
  // 本人的密码本及个人工作原则：属于账号，不要求管理员权限。
  if (/^\/api\/me\/vault(?:\/|$)/.test(path)) return;
  if (path === "/api/me/work-principles" && ["GET", "POST"].includes(event.method)) return;
  // 每人自己的对外 MCP：任何已登录账号都能管理自己的配置，管不了别人的，也不因此获得管理权限。
  if (/^\/api\/me\/external-mcp(?:\/|$)/.test(path)) return;
  // 每人自己的工作区文件：非只读账号可读写，只读账号仅允许浏览、预览、下载与打包导出。
  if (
    /^\/api\/me\/workspace(?:\/|$)/.test(path) &&
    (role === "operator" ||
      event.method === "GET" ||
      (path === "/api/me/workspace/zip" && event.method === "POST"))
  )
    return;
  if (role === "operator" && /^\/api\/me\/triggers(?:\/|$)/.test(path)) return;
  if (path === "/api/me/avatar" && event.method === "POST") return;
  if (/^\/api\/avatars\/users\/[^/]+$/.test(path) && event.method === "GET") return;
  if (/^\/api\/sessions\//.test(path) && event.method === "GET") return;
  if (
    role === "operator" &&
    ((path === "/api/sessions" && event.method === "POST") ||
      (/^\/api\/sessions\//.test(path) && event.method === "POST"))
  )
    return;
  if (
    role === "operator" &&
    (
      (path === "/api/me/config" && ["GET", "POST"].includes(event.method)) ||
      (path === "/api/me/providers/discover" && event.method === "POST") ||
      (path === "/api/me/providers/models" && event.method === "GET") ||
      (path === "/api/providers/presets" && event.method === "GET")
    )
  )
    return;
  throw new AuthError(403, "Administrator permission required");
}
export async function eventAllowed(user: User, value: any) {
  if (value.targetUser) {
    if (value.targetUser !== user.id) return false;
    // A client may replay notifications from before a revocation.
    if (value.type === "task_notice" && value.data?.employeeId) {
      if (value.data.groupId) return !!(await app().engine.groups.get(value.data.groupId))?.users.includes(user.id);
      if (await activeBotMember(app().store, value.data.employeeId, user.id)) return true;
      return (await app().engine.employee.for(value.data.employeeId)).accessible(user);
    }
    return true;
  }
  const { auth } = app();
  if (value.session) {
    try {
      return await auth.canRead(user, await app().store.session(value.session));
    } catch {
      return false;
    }
  }
  if (TOWN_EVENT_TYPES.has(value.type) && typeof value.data?.groupId === "string") {
    try {
      if (await app().store.object(BOT_ARCHIVE, value.data.groupId)) return false;
      const group = await app().engine.groups.get(value.data.groupId);
      return !!group && group.users.includes(user.id);
    } catch {
      return false;
    }
  }
  if (value.data?.employeeId) {
    if (value.data.deleted) return value.data.ownerId === user.id;
    if (value.type === "employee_changed" && await activeBotMember(app().store, value.data.employeeId, user.id)) return true;
    try { return await (await app().engine.employee.for(value.data.employeeId)).accessible(user); }
    catch { return false; }
  }
  return (
    user.role === "admin" ||
    value.type === "config_changed" ||
    value.type === "bot_policy_changed" ||
    value.type === "token_budget_changed"
  );
}
export function httpError(error: any): never {
  if (error?.statusCode)
    throw createError({
      statusCode: error.statusCode,
      statusMessage: error.message || error.statusMessage,
      ...(error.data !== undefined ? { data: error.data } : {}),
    });
  throw createError({ statusCode: 400, statusMessage: "Invalid request" });
}
