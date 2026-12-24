import { createHash } from "node:crypto";
import { defineEventHandler, getRequestURL, setHeader, setResponseStatus } from "h3";
import { app } from "../../../../core/application";
import { publicSiteURL } from "../../../../core/http-auth";

// No requests, remote assets, opener access, or persistent browser storage. The
// provider's code never enters the document or a message. Separate browser profiles
// can transfer ONLY the short confirmation proof to the initiating Vega settings.
const script = `const q = new URLSearchParams(location.search);
history.replaceState(null, "", location.pathname);
const el = document.getElementById("proof");
if (el && typeof BroadcastChannel === "function") {
  const ch = new BroadcastChannel("vega-mcp-oauth:" + q.get("state"));
  ch.onmessage = e => {
    if (e.data?.completed !== true) return;
    document.getElementById("title").textContent = "MCP 授权成功";
    document.getElementById("info").textContent = "已完成连接，可以关闭此页。";
    ch.close();
  };
  ch.postMessage({ proof: el.textContent });
}`;
const hash = createHash("sha256").update(script).digest("base64");
function page(title: string, body: string) {
  // Only fixed strings and a server-generated hex proof may be inserted here.
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>MCP 授权</title><main><h1 id="title">${title}</h1><p id="info">${body}</p></main><script>${script}</script></html>`;
}
export default defineEventHandler((event) => {
  setHeader(event, "Cache-Control", "no-store");
  setHeader(event, "Referrer-Policy", "no-referrer");
  setHeader(event, "Content-Type", "text/html; charset=utf-8");
  setHeader(event, "Content-Security-Policy",
    `default-src 'none'; script-src 'sha256-${hash}'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'`);
  const q = getRequestURL(event).searchParams;
  try {
    const states = q.getAll("state"), codes = q.getAll("code"), errors = q.getAll("error");
    if (states.length !== 1 || !/^[A-Za-z0-9_-]{32}$/.test(states[0]) ||
      !((codes.length === 1 && !!codes[0] && !errors.length) || (!codes.length && errors.length === 1 && !!errors[0]))) throw Error();
    const proof = app().engine.mcpOAuth.receiveCallback(states[0], errors.length ? { denied: true } : { code: codes[0] }, publicSiteURL(event));
    if (proof) return page("授权结果已收到", `请回到发起授权的 Vega 页面。若未自动连接，只在自己的 Vega 页面输入确认码：<code id="proof">${proof}</code>。请勿把此码发给他人。`);
    setResponseStatus(event, 400);
    return page("授权已取消或被拒绝", "未连接此服务。请返回 Vega 重新发起授权。");
  } catch {
    setResponseStatus(event, 400);
    return page("授权链接无效、已过期或已使用", "请返回 Vega 查看授权状态；如仍未连接，重新发起授权。");
  }
});
