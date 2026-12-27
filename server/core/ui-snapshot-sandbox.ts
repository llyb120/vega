// Full P2 Offline DOM + CSS + Assets Snapshot Sandbox (`ui_snapshot_sandbox`).
// Captures a heavy live webpage's rendered DOM, ancestor wrapper chain, stylesheets (including
// adoptedStyleSheets & cross-origin <link> CSS), images, fonts, and frozen <canvas> frames into a
// self-contained zero-JS static bundle served via both a fast loopback HTTP server and Vega's
// tokenized `/ui-sandbox/<id>/_t/<token>/` route for 100ms CSS iteration without CDP timeouts.
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import * as filesystem from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { ProxyAgent } from "undici";
import type { Chrome, TabHooks } from "./chrome";
import { PREVIEW_MIME } from "./previews";
import type { Session } from "./store";
import { compileStylesheetFile, resolveUiTab, sendCdp, withUiTab, type StylePatchCompileEnv } from "./ui-polish";
import { assert, clip, id, withinRoot, type Obj } from "./util";

export const SANDBOX_ID_RE = /^sb-[a-f\d]{16,32}$/;
const MAX_SINGLE_ASSET_BYTES = 5 << 20; // 5 MiB per font/image/stylesheet
const MAX_TOTAL_ASSET_BYTES = 32 << 20; // 32 MiB per snapshot bundle
const MAX_ASSET_COUNT = 220;
const ASSET_FETCH_TIMEOUT_MS = 8000;
const SANDBOX_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

export type SnapshotCookie = {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  secure?: boolean;
};

export type SnapshotStats = {
  stylesheets: number;
  crossOriginStylesheets: number;
  assetsInlined: number;
  assetsFailed: number;
  canvasesFrozen: number;
  scriptsStripped: number;
  totalBytes: number;
};

export type SnapshotRecord = {
  id: string;
  token: string;
  sessionId: string;
  scopeKey: string;
  name: string;
  sourceUrl: string;
  sourceTitle: string;
  selector?: string;
  viewport: { width: number; height: number; dpr: number };
  dir: string;
  localUrl: string;
  serverPath: string;
  publicUrl?: string;
  sandboxTabTag?: string;
  stats: SnapshotStats;
  warnings: string[];
  createdAt: number;
  expiresAt: number;
};

export type RawCapturedSheet = {
  kind: "inline" | "external";
  href: string;
  media?: string;
  text?: string;
};

export type RawTaintedCanvas = {
  id: string;
  index: number;
  selector: string;
  rect: { x: number; y: number; width: number; height: number };
  docRect: { x: number; y: number; width: number; height: number };
  className?: string;
  style?: string;
  display?: string;
  idAttr?: string;
};

export type RawDomCapturePayload = {
  url: string;
  title: string;
  charset: string;
  viewport: { width: number; height: number; dpr: number };
  htmlAttrs: Record<string, string>;
  bodyAttrs: Record<string, string>;
  rootCssVars: string;
  bodyHtml: string;
  sheets: RawCapturedSheet[];
  assetUrls: string[];
  canvasesFrozen: number;
  taintedCanvases?: RawTaintedCanvas[];
  scriptsStripped: number;
  warnings: string[];
};

const MIME_TO_EXT: Record<string, string> = {
  "text/css": ".css",
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/svg+xml": ".svg",
  "image/x-icon": ".ico",
  "image/vnd.microsoft.icon": ".ico",
  "image/avif": ".avif",
  "font/woff2": ".woff2",
  "font/woff": ".woff",
  "font/ttf": ".ttf",
  "font/otf": ".otf",
  "application/font-woff": ".woff",
  "application/font-woff2": ".woff2",
  "application/x-font-ttf": ".ttf",
  "application/x-font-opentype": ".otf",
  "application/vnd.ms-fontobject": ".eot",
  "application/octet-stream": "",
};

function guessAssetExt(url: string, contentType?: string): string {
  const ct = String(contentType || "").split(";")[0].trim().toLowerCase();
  if (ct && MIME_TO_EXT[ct]) return MIME_TO_EXT[ct];
  try {
    const pathname = new URL(url).pathname;
    const ext = extname(pathname).toLowerCase();
    if (ext && /^[a-z0-9.]{2,8}$/.test(ext) && ext in PREVIEW_MIME) return ext;
  } catch {}
  return ".bin";
}

function cookieHeaderForUrl(targetUrl: string, cookies: readonly SnapshotCookie[]): string {
  if (!cookies.length) return "";
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return "";
  }
  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname || "/";
  const isHttps = parsed.protocol === "https:";
  const matched: string[] = [];
  for (const c of cookies) {
    if (!c?.name) continue;
    if (c.secure && !isHttps) continue;
    const dom = String(c.domain || "").toLowerCase().replace(/^\./, "");
    if (dom && host !== dom && !host.endsWith("." + dom)) continue;
    const cp = c.path || "/";
    if (!path.startsWith(cp)) continue;
    matched.push(`${c.name}=${c.value}`);
  }
  return matched.join("; ");
}

function escapeHtmlAttr(v: string): string {
  return v.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function renderAttrs(attrs: Record<string, string>): string {
  const out: string[] = [];
  for (const [k, v] of Object.entries(attrs || {})) {
    if (!/^[a-zA-Z_:][a-zA-Z0-9_.:-]*$/.test(k)) continue;
    if (/^on/i.test(k)) continue;
    out.push(`${k}="${escapeHtmlAttr(String(v))}"`);
  }
  return out.length ? " " + out.join(" ") : "";
}

/** Extract all external http(s) URLs from CSS `url(...)` and `@import` statements and rewrite them via `replacer`. */
export function rewriteCssUrls(
  cssText: string,
  baseUrl: string,
  onUrl: (resolvedUrl: string) => string | undefined,
): string {
  return cssText.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]+))\s*\)/gi, (full, d, s, u) => {
    const raw = (d ?? s ?? u ?? "").trim();
    if (!raw || raw.startsWith("data:") || raw.startsWith("#") || raw.startsWith("blob:") || raw.startsWith("about:")) {
      return full;
    }
    let resolved: string;
    try {
      resolved = new URL(raw, baseUrl).href;
    } catch {
      return full;
    }
    if (!/^https?:\/\//i.test(resolved)) return full;
    const replacement = onUrl(resolved);
    return replacement ? `url("${replacement}")` : full;
  });
}

/** Rewrite external http(s) URLs inside captured HTML attributes (`src`, `srcset`, `href`, `poster`, `style`). */
export function rewriteHtmlAssetUrls(
  html: string,
  baseUrl: string,
  assetMap: ReadonlyMap<string, string>,
): string {
  const resolveLocal = (raw: string): string | undefined => {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("data:") || trimmed.startsWith("#") || trimmed.startsWith("./")) return undefined;
    try {
      const abs = new URL(trimmed, baseUrl).href;
      return assetMap.get(abs);
    } catch {
      return undefined;
    }
  };

  let out = html.replace(/\b(src|poster|xlink:href|href)=(["'])([^"']+)\2/gi, (full, attr, q, val) => {
    // Only rewrite href on SVG <image>/<use>, never rewrite <a href> navigation links.
    if (attr.toLowerCase() === "href" && !/\.(?:png|jpe?g|webp|gif|svg|ico|avif|woff2?|ttf|otf)(?:[?#]|$)/i.test(val)) {
      return full;
    }
    const local = resolveLocal(val);
    return local ? `${attr}=${q}${local}${q}` : full;
  });

  out = out.replace(/\bsrcset=(["'])([^"']+)\1/gi, (_full, q, val) => {
    const rebuilt = String(val)
      .split(",")
      .map((entry: string) => {
        const parts = entry.trim().split(/\s+/);
        if (!parts[0]) return entry;
        const local = resolveLocal(parts[0]);
        if (local) parts[0] = local;
        return parts.join(" ");
      })
      .join(", ");
    return `srcset=${q}${rebuilt}${q}`;
  });

  out = out.replace(/\bstyle=(["'])([^"']*url\([^"']*)\1/gi, (_full, q, val) => {
    const next = rewriteCssUrls(val, baseUrl, (abs) => assetMap.get(abs));
    return `style=${q}${next}${q}`;
  });

  return out;
}

/** Build the in-page DOM + CSS + canvas freezing collector script. */
export function buildSnapshotCaptureExpression(opts: {
  selector?: string;
  stripHeavy?: boolean;
  freezeCanvases?: boolean;
}): string {
  return `(() => {
    const selector = ${JSON.stringify(opts.selector || "")};
    const stripHeavy = ${opts.stripHeavy !== false ? "true" : "false"};
    const freezeCanvases = ${opts.freezeCanvases !== false ? "true" : "false"};
    const warnings = [];
    let canvasesFrozen = 0;
    const taintedCanvases = [];
    let scriptsStripped = 0;
    const assetUrls = new Set();

    const canvasCssPath = (el, idx) => {
      if (!el || el.nodeType !== 1) return "canvas[" + idx + "]";
      if (el.id) return "canvas#" + el.id;
      const cls = typeof el.className === "string"
        ? el.className.trim().split(/\\s+/).filter(Boolean).slice(0, 2).map((c) => "." + c).join("")
        : "";
      return "canvas" + cls + "[" + idx + "]";
    };

    const addUrl = (raw) => {
      if (!raw || typeof raw !== "string") return;
      const t = raw.trim();
      if (!t || t.startsWith("data:") || t.startsWith("blob:") || t.startsWith("#")) return;
      try {
        const u = new URL(t, document.baseURI).href;
        if (/^https?:\\/\\//i.test(u)) assetUrls.add(u);
      } catch {}
    };

    const collectCssUrls = (text, base) => {
      if (!text) return;
      const re = /url\\(\\s*(?:"([^"]*)"|'([^']*)'|([^)"'\\s]+))\\s*\\)/gi;
      let m;
      while ((m = re.exec(text)) !== null) {
        const raw = (m[1] || m[2] || m[3] || "").trim();
        if (!raw || raw.startsWith("data:") || raw.startsWith("#") || raw.startsWith("blob:")) continue;
        try {
          const u = new URL(raw, base || document.baseURI).href;
          if (/^https?:\\/\\//i.test(u)) assetUrls.add(u);
        } catch {}
      }
    };

    const attrsOf = (el) => {
      const map = {};
      if (!el || !el.attributes) return map;
      for (const a of el.attributes) {
        if (/^on/i.test(a.name)) continue;
        map[a.name] = a.value;
      }
      return map;
    };

    // Clone node cleanly: strip scripts/trackers, freeze canvases, sync input values, preserve visual assets.
    const cloneSanitized = (sourceEl) => {
      const clone = sourceEl.cloneNode(true);
      const srcCanvases = sourceEl.matches && sourceEl.matches("canvas")
        ? [sourceEl]
        : Array.from(sourceEl.querySelectorAll("canvas"));
      const dstCanvases = clone.matches && clone.matches("canvas")
        ? [clone]
        : Array.from(clone.querySelectorAll("canvas"));

      if (freezeCanvases && srcCanvases.length && srcCanvases.length === dstCanvases.length) {
        for (let i = 0; i < srcCanvases.length; i++) {
          const sc = srcCanvases[i];
          const dc = dstCanvases[i];
          const r = sc.getBoundingClientRect();
          try {
            const dataUrl = sc.toDataURL("image/png");
            const img = document.createElement("img");
            img.src = dataUrl;
            img.setAttribute("data-vega-frozen-canvas", "1");
            if (sc.className) img.className = sc.className;
            if (sc.getAttribute("style")) img.setAttribute("style", sc.getAttribute("style"));
            if (!img.style.width && r.width > 0) img.style.width = r.width + "px";
            if (!img.style.height && r.height > 0) img.style.height = r.height + "px";
            img.style.display = getComputedStyle(sc).display;
            dc.replaceWith(img);
            canvasesFrozen++;
          } catch {
            dc.innerHTML = "";
            dc.setAttribute("data-vega-canvas-tainted", "1");
            if (r.width > 0 && r.height > 0 && taintedCanvases.length < 24) {
              const cid = "vega-tc-" + taintedCanvases.length;
              dc.setAttribute("data-vega-tainted-id", cid);
              const scrollX = window.scrollX || 0;
              const scrollY = window.scrollY || 0;
              taintedCanvases.push({
                id: cid,
                index: i,
                selector: canvasCssPath(sc, i),
                rect: {
                  x: Math.round(r.left * 100) / 100,
                  y: Math.round(r.top * 100) / 100,
                  width: Math.round(r.width * 100) / 100,
                  height: Math.round(r.height * 100) / 100,
                },
                docRect: {
                  x: Math.round((r.left + scrollX) * 100) / 100,
                  y: Math.round((r.top + scrollY) * 100) / 100,
                  width: Math.round(r.width * 100) / 100,
                  height: Math.round(r.height * 100) / 100,
                },
                className: typeof sc.className === "string" ? sc.className : "",
                style: sc.getAttribute("style") || "",
                display: getComputedStyle(sc).display || "",
                idAttr: sc.id || "",
              });
            }
          }
        }
      }

      // Sync live form values into HTML attributes so inputs/textareas/checkboxes render identically.
      const srcInputs = Array.from(sourceEl.querySelectorAll("input, textarea, select"));
      const dstInputs = Array.from(clone.querySelectorAll("input, textarea, select"));
      if (srcInputs.length === dstInputs.length) {
        for (let i = 0; i < srcInputs.length; i++) {
          const s = srcInputs[i], d = dstInputs[i];
          if (s.tagName === "INPUT") {
            if (s.type === "checkbox" || s.type === "radio") {
              if (s.checked) d.setAttribute("checked", "");
              else d.removeAttribute("checked");
            } else if (s.type !== "password") {
              d.setAttribute("value", s.value || "");
            }
          } else if (s.tagName === "TEXTAREA") {
            d.textContent = s.value || "";
          } else if (s.tagName === "SELECT") {
            const opts = d.querySelectorAll("option");
            Array.from(s.options).forEach((so, idx) => {
              if (opts[idx]) {
                if (so.selected) opts[idx].setAttribute("selected", "");
                else opts[idx].removeAttribute("selected");
              }
            });
          }
        }
      }

      if (stripHeavy) {
        for (const el of Array.from(clone.querySelectorAll("script, noscript, link[rel=modulepreload], link[rel=preload][as=script]"))) {
          el.remove();
          scriptsStripped++;
        }
        for (const iframe of Array.from(clone.querySelectorAll("iframe"))) {
          const ph = document.createElement("div");
          ph.setAttribute("data-vega-stripped-iframe", iframe.getAttribute("src") || "");
          if (iframe.className) ph.className = iframe.className;
          if (iframe.getAttribute("style")) ph.setAttribute("style", iframe.getAttribute("style"));
          iframe.replaceWith(ph);
        }
      }

      // Strip inline event handlers and collect asset URLs.
      const all = [clone, ...Array.from(clone.querySelectorAll("*"))];
      for (const el of all) {
        if (!el.attributes) continue;
        for (const a of Array.from(el.attributes)) {
          if (/^on/i.test(a.name)) el.removeAttribute(a.name);
        }
        const tag = el.tagName ? el.tagName.toLowerCase() : "";
        if (tag === "img") {
          addUrl(el.getAttribute("src"));
          const srcset = el.getAttribute("srcset");
          if (srcset) srcset.split(",").forEach((part) => addUrl(part.trim().split(/\\s+/)[0]));
        } else if (tag === "image") {
          addUrl(el.getAttribute("href") || el.getAttribute("xlink:href"));
        } else if (tag === "video") {
          addUrl(el.getAttribute("poster"));
        }
        const st = el.getAttribute("style");
        if (st && st.includes("url(")) collectCssUrls(st, document.baseURI);
      }

      // Remove Vega's own injected live patch tags so the sandbox starts from the true baseline CSS.
      for (const el of Array.from(clone.querySelectorAll("style[data-vega-ui-patch]"))) {
        el.remove();
      }

      return clone;
    };

    let bodyHtml = "";
    if (selector) {
      const matched = Array.from(document.querySelectorAll(selector));
      const target = matched.find((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      }) || matched[0] || null;
      if (!target) {
        return { error: "未找到目标元素：" + selector };
      }
      let node = cloneSanitized(target);
      // Wrap cloned subtree in exact ancestor element shells up to <body> so descendant CSS selectors keep matching!
      let parent = target.parentElement;
      while (parent && parent !== document.body && parent !== document.documentElement) {
        const wrapper = document.createElement(parent.tagName);
        for (const [k, v] of Object.entries(attrsOf(parent))) {
          try { wrapper.setAttribute(k, v); } catch {}
        }
        wrapper.appendChild(node);
        node = wrapper;
        parent = parent.parentElement;
      }
      bodyHtml = node.outerHTML;
    } else {
      const clonedBody = cloneSanitized(document.body);
      bodyHtml = clonedBody.innerHTML;
    }

    // Collect all active stylesheets in cascade order (including CSS-in-JS & adoptedStyleSheets).
    const sheets = [];
    const seenHref = new Set();
    for (const sheet of Array.from(document.styleSheets || [])) {
      const owner = sheet.ownerNode;
      if (owner && owner.getAttribute && owner.getAttribute("data-vega-ui-patch")) continue;
      if (sheet.disabled) continue;
      const href = sheet.href || document.baseURI;
      const media = sheet.media && sheet.media.mediaText ? sheet.media.mediaText : "";
      try {
        const rules = Array.from(sheet.cssRules || []);
        const text = rules.map((r) => r.cssText).join("\\n");
        if (text.trim()) {
          collectCssUrls(text, href);
          sheets.push({ kind: "inline", href, media, text });
        }
      } catch {
        // Cross-origin stylesheet blocked by CORS in JS -> host will fetch it with cookies!
        if (sheet.href && !seenHref.has(sheet.href)) {
          seenHref.add(sheet.href);
          sheets.push({ kind: "external", href: sheet.href, media });
        }
      }
    }
    if (Array.isArray(document.adoptedStyleSheets)) {
      for (const sheet of document.adoptedStyleSheets) {
        try {
          const text = Array.from(sheet.cssRules || []).map((r) => r.cssText).join("\\n");
          if (text.trim()) {
            collectCssUrls(text, document.baseURI);
            sheets.push({ kind: "inline", href: document.baseURI, text });
          }
        } catch {}
      }
    }

    // Capture :root custom properties so theme tokens survive even if a stylesheet failed.
    const rootStyle = getComputedStyle(document.documentElement);
    const rootVars = [];
    for (let i = 0; i < rootStyle.length; i++) {
      const prop = rootStyle[i];
      if (prop && prop.startsWith("--")) {
        const val = rootStyle.getPropertyValue(prop).trim();
        if (val) rootVars.push("  " + prop + ": " + val + ";");
      }
    }

    return {
      url: location.href,
      title: document.title || "",
      charset: document.characterSet || "utf-8",
      viewport: {
        width: window.innerWidth || 1280,
        height: window.innerHeight || 800,
        dpr: window.devicePixelRatio || 1,
      },
      htmlAttrs: attrsOf(document.documentElement),
      bodyAttrs: attrsOf(document.body),
      rootCssVars: rootVars.length ? ":root {\\n" + rootVars.join("\\n") + "\\n}" : "",
      bodyHtml,
      sheets,
      assetUrls: Array.from(assetUrls).slice(0, 260),
      canvasesFrozen,
      taintedCanvases,
      scriptsStripped,
      warnings,
    };
  })()`;
}

export type SnapshotFetchOptions = {
  cookies?: readonly SnapshotCookie[];
  referer?: string;
  proxy?: string;
  signal?: AbortSignal;
  fetcher?: (url: string, init?: RequestInit) => Promise<Response>;
  taintedCanvasImages?: ReadonlyMap<string, Buffer>;
};

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildFrozenCanvasImgTag(tc: RawTaintedCanvas, src: string): string {
  const attrs: Record<string, string> = {
    src,
    "data-vega-frozen-canvas": "1",
    "data-vega-canvas-cdp": "1",
  };
  if (tc.idAttr) attrs.id = tc.idAttr;
  if (tc.className) attrs.class = tc.className;
  const styleParts: string[] = [];
  const rawStyle = String(tc.style || "").trim();
  if (rawStyle) styleParts.push(rawStyle.replace(/;+$/, ""));
  if (!/(?:^|;)\s*width\s*:/i.test(rawStyle) && tc.rect.width > 0) {
    styleParts.push(`width:${tc.rect.width}px`);
  }
  if (!/(?:^|;)\s*height\s*:/i.test(rawStyle) && tc.rect.height > 0) {
    styleParts.push(`height:${tc.rect.height}px`);
  }
  if (tc.display && !/(?:^|;)\s*display\s*:/i.test(rawStyle)) {
    styleParts.push(`display:${tc.display}`);
  }
  if (styleParts.length) attrs.style = styleParts.join(";");
  return `<img${renderAttrs(attrs)}>`;
}

async function fetchAssetBuffer(
  url: string,
  opts: SnapshotFetchOptions,
): Promise<{ data: Buffer; contentType: string } | undefined> {
  opts.signal?.throwIfAborted();
  const headers: Record<string, string> = {
    Accept: "*/*",
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36",
  };
  if (opts.referer) headers.Referer = opts.referer;
  const cookie = cookieHeaderForUrl(url, opts.cookies || []);
  if (cookie) headers.Cookie = cookie;

  const timeoutSig = AbortSignal.timeout(ASSET_FETCH_TIMEOUT_MS);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSig]) : timeoutSig;

  const doFetch = opts.fetcher || fetch;
  const init: any = { headers, redirect: "follow", signal };
  let dispatcher: ProxyAgent | undefined;
  if (!opts.fetcher && opts.proxy) {
    dispatcher = new ProxyAgent(opts.proxy);
    init.dispatcher = dispatcher;
  }

  try {
    const res = await doFetch(url, init);
    const len = Number(res.headers.get("content-length") || 0);
    if (!res.ok || len > MAX_SINGLE_ASSET_BYTES) {
      await res.body?.cancel().catch(() => {});
      return undefined;
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (res.body) {
      const reader = res.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          signal.throwIfAborted();
          size += value.byteLength;
          if (size > MAX_SINGLE_ASSET_BYTES) return undefined;
          chunks.push(value);
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
    }
    const data = Buffer.concat(chunks, size);
    return { data, contentType: res.headers.get("content-type") || "" };
  } catch {
    return undefined;
  } finally {
    await dispatcher?.close().catch(() => {});
  }
}

/**
 * Materialize a raw DOM+CSS capture payload into a self-contained static directory on disk:
 * downloads cross-origin stylesheets, fonts, and images, rewrites all URLs to local `./assets/...`,
 * and writes `index.html`, `styles.css`, `patch.css`, and `meta.json`.
 */
export async function materializeSnapshotBundle(
  targetDir: string,
  payload: RawDomCapturePayload,
  fetchOpts: SnapshotFetchOptions = {},
): Promise<{ stats: SnapshotStats; warnings: string[] }> {
  const { signal } = fetchOpts;
  signal?.throwIfAborted();
  const warnings = [...(payload.warnings || [])];
  const assetsDir = join(targetDir, "assets");
  await filesystem.mkdir(assetsDir, { recursive: true, mode: 0o700 });

  const discoveredUrls = new Set<string>(payload.assetUrls || []);
  const resolvedSheets: { href: string; media?: string; text: string }[] = [];
  let crossOriginCount = 0;

  // Download unique sheets concurrently, then reconstruct the cascade in DOM order, including repeats.
  const hrefs = [...new Set((payload.sheets || []).flatMap(sheet =>
    sheet.kind === "external" && sheet.href ? [sheet.href] : []))];
  const externalCss = new Map<string, string>();
  let sheetBytes = 0;
  let sheetCursor = 0;
  const downloadSheets = async () => {
    while (!signal?.aborted && sheetCursor < hrefs.length && sheetBytes < MAX_TOTAL_ASSET_BYTES) {
      const href = hrefs[sheetCursor++];
      const fetched = await fetchAssetBuffer(href, { ...fetchOpts, referer: payload.url });
      if (!fetched || signal?.aborted || sheetBytes + fetched.data.length > MAX_TOTAL_ASSET_BYTES) continue;
      sheetBytes += fetched.data.length;
      externalCss.set(href, fetched.data.toString("utf8"));
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, hrefs.length) }, downloadSheets));
  signal?.throwIfAborted();
  for (const sheet of payload.sheets || []) {
    if (sheet.kind === "inline" && typeof sheet.text === "string") {
      resolvedSheets.push({ href: sheet.href || payload.url, media: sheet.media, text: sheet.text });
      continue;
    }
    if (sheet.kind === "external" && sheet.href) {
      const cssText = externalCss.get(sheet.href);
      if (cssText !== undefined) {
        crossOriginCount++;
        rewriteCssUrls(cssText, sheet.href, (abs) => {
          discoveredUrls.add(abs);
          return undefined;
        });
        resolvedSheets.push({ href: sheet.href, media: sheet.media, text: cssText });
      } else {
        warnings.push(`跨域样式表抓取失败（已保留外链回退）：${clip(sheet.href, 140)}`);
      }
    }
  }

  // 2. Fetch unique external assets (images, fonts, SVG backgrounds) with bounded concurrency & size budget.
  const queue = [...discoveredUrls].slice(0, MAX_ASSET_COUNT);
  const assetMap = new Map<string, string>(); // absoluteUrl -> "./assets/<hash>.<ext>"
  let totalAssetBytes = 0;
  let assetsInlined = 0;
  let assetsFailed = 0;

  const workerCount = Math.min(8, Math.max(1, queue.length));
  let cursor = 0;
  const runWorker = async () => {
    while (!signal?.aborted && cursor < queue.length) {
      const idx = cursor++;
      const url = queue[idx];
      if (!url || totalAssetBytes >= MAX_TOTAL_ASSET_BYTES) break;
      const fetched = await fetchAssetBuffer(url, { ...fetchOpts, referer: payload.url });
      if (signal?.aborted) break;
      if (!fetched || !fetched.data.length) {
        assetsFailed++;
        continue;
      }
      if (totalAssetBytes + fetched.data.length > MAX_TOTAL_ASSET_BYTES) {
        warnings.push(`静态资源总量达到 ${Math.round(MAX_TOTAL_ASSET_BYTES / (1 << 20))}MiB 上限，部分图片/字体跳过离线内联`);
        break;
      }
      const ext = guessAssetExt(url, fetched.contentType);
      const hash = createHash("sha1").update(url).digest("hex").slice(0, 16);
      const fileName = `${hash}${ext}`;
      // Reserve before yielding to the next worker.
      totalAssetBytes += fetched.data.length;
      await filesystem.writeFile(join(assetsDir, fileName), fetched.data, { mode: 0o600, signal });
      assetsInlined++;
      assetMap.set(url, `./assets/${fileName}`);
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

  signal?.throwIfAborted();
  // 3. Rewrite CSS URLs and assemble `styles.css`.
  const cssParts: string[] = [];
  if (payload.rootCssVars) {
    cssParts.push("/* Captured :root CSS custom properties */\n" + payload.rootCssVars);
  }
  for (const sheet of resolvedSheets) {
    const rewritten = rewriteCssUrls(sheet.text, sheet.href, (abs) => assetMap.get(abs));
    const body = sheet.media && sheet.media !== "all" ? `@media ${sheet.media} {\n${rewritten}\n}` : rewritten;
    cssParts.push(`/* Source: ${sheet.href} */\n${body}`);
  }
  const stylesCss = cssParts.join("\n\n");

  // 4. Rewrite HTML asset URLs, replace any CDP-captured tainted canvases, and assemble clean, script-free `index.html`.
  let canvasesFrozen = payload.canvasesFrozen || 0;
  let rewrittenBody = rewriteHtmlAssetUrls(payload.bodyHtml || "", payload.url, assetMap);

  if (fetchOpts.taintedCanvasImages?.size && Array.isArray(payload.taintedCanvases)) {
    for (const tc of payload.taintedCanvases) {
      if (!tc?.id) continue;
      const pngBuf = fetchOpts.taintedCanvasImages.get(tc.id);
      if (!pngBuf || !pngBuf.length) continue;
      if (totalAssetBytes + pngBuf.length > MAX_TOTAL_ASSET_BYTES) {
        warnings.push(`静态资源总量达到 ${Math.round(MAX_TOTAL_ASSET_BYTES / (1 << 20))}MiB 上限，跨域 Canvas(${tc.selector}) 跳过内联`);
        continue;
      }
      const safeFile = tc.id.replace(/[^a-zA-Z0-9_-]/g, "_") + ".png";
      await filesystem.writeFile(join(assetsDir, safeFile), pngBuf, { mode: 0o600, signal });
      totalAssetBytes += pngBuf.length;
      assetsInlined++;
      const imgTag = buildFrozenCanvasImgTag(tc, `./assets/${safeFile}`);
      const pattern = new RegExp(
        `<canvas\\b[^>]*\\bdata-vega-tainted-id=(["'])${escapeRegExp(tc.id)}\\1[^>]*>[\\s\\S]*?<\\/canvas>`,
        "i",
      );
      if (pattern.test(rewrittenBody)) {
        rewrittenBody = rewrittenBody.replace(pattern, () => imgTag);
        canvasesFrozen++;
      }
    }
  }
  const indexHtml = [
    "<!doctype html>",
    `<html${renderAttrs(payload.htmlAttrs)}>`,
    "<head>",
    `  <meta charset="${escapeHtmlAttr(payload.charset || "utf-8")}">`,
    `  <meta name="viewport" content="width=device-width, initial-scale=1">`,
    `  <title>${escapeHtmlAttr(payload.title || "Vega UI Snapshot Sandbox")}</title>`,
    `  <link rel="stylesheet" href="./styles.css">`,
    `  <link id="vega-sandbox-patch-link" rel="stylesheet" href="./patch.css">`,
    "</head>",
    `<body${renderAttrs(payload.bodyAttrs)}>`,
    rewrittenBody,
    "</body>",
    "</html>",
  ].join("\n");

  const patchCss = "/* Vega UI Snapshot Sandbox live patch stylesheet */\n";
  await Promise.all([
    filesystem.writeFile(join(targetDir, "index.html"), indexHtml, { mode: 0o600, signal }),
    filesystem.writeFile(join(targetDir, "styles.css"), stylesCss, { mode: 0o600, signal }),
    filesystem.writeFile(join(targetDir, "patch.css"), patchCss, { mode: 0o600, signal }),
  ]);

  const totalBytes =
    totalAssetBytes +
    Buffer.byteLength(indexHtml, "utf8") +
    Buffer.byteLength(stylesCss, "utf8") +
    Buffer.byteLength(patchCss, "utf8");

  const stats: SnapshotStats = {
    stylesheets: resolvedSheets.length,
    crossOriginStylesheets: crossOriginCount,
    assetsInlined,
    assetsFailed,
    canvasesFrozen,
    scriptsStripped: payload.scriptsStripped || 0,
    totalBytes,
  };

  await filesystem.writeFile(
    join(targetDir, "meta.json"),
    JSON.stringify({ url: payload.url, title: payload.title, viewport: payload.viewport, stats, warnings, capturedAt: Date.now() }, null, 2),
    { mode: 0o600, signal },
  );

  signal?.throwIfAborted();
  return { stats, warnings };
}

export type SandboxHttpResponse = {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
};

/**
 * Manages live offline UI snapshot bundles, serving them over both a fast ephemeral loopback
 * HTTP server (`127.0.0.1:0`) and Vega's tokenized `/ui-sandbox/<id>/_t/<token>/...` route.
 */
export class UiSnapshotManager {
  private records = new Map<string, SnapshotRecord>();
  private server?: Server;
  private serverPort = 0;
  private starting?: Promise<number>;
  private closed = false;

  private pruneExpired() {
    const now = Date.now();
    for (const [k, rec] of this.records) {
      if (rec.expiresAt <= now) {
        this.records.delete(k);
      }
    }
  }

  /** Lazily start the loopback HTTP server on 127.0.0.1:0 for zero-latency local/cloud Chrome access. */
  async ensureLoopbackServer(): Promise<number> {
    assert(!this.closed, "UI snapshot manager closed");
    if (this.server && this.serverPort > 0) return this.serverPort;
    if (this.starting) return this.starting;
    this.starting = new Promise<number>((resolvePort, rejectPort) => {
      const srv = createServer((req, res) => {
        void this.handleLoopbackHttp(req, res);
      });
      srv.on("error", rejectPort);
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address();
        if (!addr || typeof addr === "string") {
          srv.close();
          rejectPort(Error("无法绑定 UI 快照沙箱本地端口"));
          return;
        }
        this.server = srv;
        this.serverPort = addr.port;
        srv.unref();
        resolvePort(addr.port);
      });
    });
    try {
      return await this.starting;
    } finally {
      this.starting = undefined;
    }
  }

  private async handleLoopbackHttp(req: IncomingMessage, res: ServerResponse) {
    const urlPath = (req.url || "/").split("?")[0];
    // Loopback path format: /s/<snapshotId>/<token>/<relPath...>
    const parts = urlPath.replace(/^\/+/, "").split("/");
    if (parts[0] !== "s" || parts.length < 3) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Snapshot not found");
      return;
    }
    const resp = await this.serveAsset(req.method || "GET", parts[1], parts[2], parts.slice(3));
    res.writeHead(resp.status, resp.headers);
    res.end(req.method === "HEAD" ? undefined : resp.body);
  }

  /** Handle Vega Nitro route `/ui-sandbox/<snapshotId>/_t/<token>/<relPath...>`. */
  async handleServerRoute(req: { method: string; pathname: string }): Promise<SandboxHttpResponse> {
    if (!req.pathname.startsWith("/ui-sandbox/")) {
      return { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" }, body: Buffer.from("Not found") };
    }
    const parts = req.pathname.slice("/ui-sandbox/".length).split("/");
    if (parts.length < 3 || parts[1] !== "_t") {
      return { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" }, body: Buffer.from("Not found") };
    }
    return await this.serveAsset(req.method, parts[0], parts[2], parts.slice(3));
  }

  async serveAsset(method: string, snapshotId: string, token: string, relParts: string[]): Promise<SandboxHttpResponse> {
    const plain = (status: number, text: string): SandboxHttpResponse => ({
      status,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
      },
      body: Buffer.from(text, "utf8"),
    });
    if (!["GET", "HEAD"].includes(method.toUpperCase())) return plain(405, "Method Not Allowed");
    this.pruneExpired();
    if (!SANDBOX_ID_RE.test(snapshotId)) return plain(404, "Snapshot not found");
    const rec = this.records.get(snapshotId);
    if (!rec || rec.token !== token) return plain(404, "Snapshot not found");

    const cleanParts: string[] = [];
    for (const raw of relParts) {
      if (!raw) continue;
      let seg: string;
      try { seg = decodeURIComponent(raw); } catch { return plain(400, "Invalid path"); }
      if (seg === "." || seg === ".." || seg.includes("\0") || seg.includes("/") || seg.includes("\\")) {
        return plain(403, "Invalid path");
      }
      cleanParts.push(seg);
    }

    const baseReal = await filesystem.realpath(rec.dir).catch(() => "");
    if (!baseReal) return plain(404, "Snapshot files missing");
    const target = cleanParts.length ? resolve(baseReal, ...cleanParts) : resolve(baseReal, "index.html");
    const targetReal = await filesystem.realpath(target).catch(() => "");
    if (!targetReal || !withinRoot(baseReal, targetReal)) return plain(404, "File not found");

    const st = await filesystem.stat(targetReal).catch(() => undefined);
    if (!st?.isFile()) return plain(404, "File not found");

    const ext = extname(targetReal).toLowerCase();
    const mime = PREVIEW_MIME[ext] || "application/octet-stream";
    const body = method.toUpperCase() === "HEAD" ? Buffer.alloc(0) : await filesystem.readFile(targetReal);
    return {
      status: 200,
      headers: {
        "Content-Type": mime,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
        "Access-Control-Allow-Origin": "*",
        "Cross-Origin-Resource-Policy": "cross-origin",
      },
      body,
    };
  }

  register(record: SnapshotRecord) {
    assert(!this.closed, "UI snapshot manager closed");
    this.pruneExpired();
    this.records.set(record.id, record);
  }

  get(snapshotId: string, scopeKey?: string): SnapshotRecord | undefined {
    this.pruneExpired();
    const rec = this.records.get(snapshotId);
    if (!rec) return undefined;
    if (scopeKey && rec.scopeKey !== scopeKey) return undefined;
    return rec;
  }

  list(scopeKey: string): SnapshotRecord[] {
    this.pruneExpired();
    return [...this.records.values()]
      .filter((r) => r.scopeKey === scopeKey)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  async delete(snapshotId: string, scopeKey: string): Promise<boolean> {
    const rec = this.get(snapshotId, scopeKey);
    if (!rec) return false;
    this.records.delete(snapshotId);
    await filesystem.rm(rec.dir, { recursive: true, force: true }).catch(() => {});
    return true;
  }

  async close() {
    this.closed = true;
    await this.starting?.catch(() => {});
    if (this.server) {
      await new Promise<void>((res) => this.server!.close(() => res())).catch(() => {});
      this.server = undefined;
      this.serverPort = 0;
    }
  }
}

function snapshotScopeKey(session: Session): string {
  return session.employeeId && session.taskId
    ? `task:${session.employeeId}:${session.taskId}`
    : `session:${session.phaseParent || session.id}`;
}

export async function runSnapshotSandbox(
  manager: UiSnapshotManager,
  chrome: Chrome,
  session: Session,
  args: Obj,
  compileEnv: StylePatchCompileEnv,
  signal: AbortSignal,
  hooks?: TabHooks,
  proxyResolver?: () => Promise<string | undefined>,
): Promise<Obj> {
  signal.throwIfAborted();
  const op = String(args.op || "capture").trim();
  const scopeKey = snapshotScopeKey(session);

  if (op === "list") {
    const items = manager.list(scopeKey);
    return {
      op: "list",
      count: items.length,
      snapshots: items.map((r) => ({
        snapshotId: r.id,
        name: r.name,
        sourceUrl: r.sourceUrl,
        selector: r.selector,
        url: r.publicUrl || r.localUrl,
        localUrl: r.localUrl,
        serverPath: r.serverPath,
        sandboxTabTag: r.sandboxTabTag,
        viewport: r.viewport,
        stats: r.stats,
        createdAt: r.createdAt,
      })),
    };
  }

  if (op === "delete") {
    const snapshotId = String(args.snapshotId || "").trim();
    assert(snapshotId, "op=\"delete\" 需要提供 snapshotId");
    const removed = await manager.delete(snapshotId, scopeKey);
    return { op: "delete", snapshotId, removed };
  }

  if (op === "patch") {
    const snapshotId = String(args.snapshotId || "").trim();
    assert(snapshotId, "op=\"patch\" 需要提供 snapshotId");
    const rec = manager.get(snapshotId, scopeKey);
    assert(rec, `未找到当前任务/会话的快照沙箱：${snapshotId}`);

    const hasCss = typeof args.css === "string";
    const hasScssPath = typeof args.scssPath === "string" && args.scssPath.trim().length > 0;
    assert(hasCss || hasScssPath, "op=\"patch\" 需要传入 css 字符串或 scssPath 文件路径");

    let css = "";
    let compiledFrom: "inline" | "css" | "sass" = "inline";
    if (hasScssPath) {
      const compiled = await compileStylesheetFile(
        String(args.scssPath).trim(),
        compileEnv,
        Array.isArray(args.loadPaths) ? args.loadPaths.map(String) : [],
      );
      css = compiled.css;
      compiledFrom = compiled.compiledFrom;
      if (hasCss && args.css) css += "\n" + String(args.css);
    } else {
      css = String(args.css || "");
    }
    assert(Buffer.byteLength(css, "utf8") <= 2 << 20, "沙箱补丁 CSS 超过 2MiB 上限");

    signal.throwIfAborted();
    await filesystem.writeFile(join(rec.dir, "patch.css"), css, { mode: 0o600, signal });
    const version = Date.now();
    const targetTab = (typeof args.tab === "string" && args.tab.trim()) || rec.sandboxTabTag;
    let liveRefreshed = false;
    if (targetTab) {
      try {
        const result = await withUiTab(chrome, targetTab, signal, () => chrome.cdp(
          targetTab,
          "Runtime.evaluate",
          {
            expression: `(() => {
              const link = document.getElementById("vega-sandbox-patch-link");
              if (link) { link.setAttribute("href", "./patch.css?v=${version}"); return true; }
              return false;
            })()`,
            returnByValue: true,
            timeout: 3000,
          },
          undefined,
          signal,
        ));
        liveRefreshed = result?.result?.value === true;
      } catch {
        signal.throwIfAborted();
      }
    }

    return {
      op: "patch",
      ok: true,
      snapshotId: rec.id,
      compiledFrom,
      cssBytes: Buffer.byteLength(css, "utf8"),
      cssHash: createHash("sha1").update(css).digest("hex").slice(0, 12),
      url: rec.publicUrl || rec.localUrl,
      ...(targetTab ? { sandboxTabTag: targetTab, liveRefreshed } : {}),
    };
  }

  const openSnapshotTab = async (rec: SnapshotRecord, matchViewport = true) => {
    signal.throwIfAborted();
    const targetUrl = session.localBrowser && rec.publicUrl ? rec.publicUrl : rec.localUrl;
    // Only the native new page is a resource acquisition; capture, patch and
    // viewport work remain outside the global quota and existing page locks.
    const opened=hooks?.runtimeAdmission
      ? await hooks.runtimeAdmission(signal,async fence=>{
          assert(manager.get(rec.id,scopeKey)===rec,"快照已删除或不再属于当前任务");
          const r=await fence(()=>chrome.bridge.request("open",{url:targetUrl,active:true},signal,undefined,{managedTabAdmission:true}),
            ()=>assert(manager.get(rec.id,scopeKey)===rec,"快照已删除或不再属于当前任务"));
          return {...r,tabTag:String(r?.tabTag||r?.tab?.tag||"")};
        })
      : await chrome.bridge.request("open",{url:targetUrl,active:true},signal);
    const sandboxTabTag = String(opened?.tabTag || opened?.tab?.tag || "");
    assert(sandboxTabTag, "打开沙箱标签页失败");
    signal.throwIfAborted();
    await chrome.claimTab(session.id, sandboxTabTag, hooks?.exclusive, hooks);
    chrome.activeTabs.set(session.id, sandboxTabTag);
    await hooks?.opened(sandboxTabTag).catch(() => {});
    if (matchViewport && rec.viewport.width > 0 && rec.viewport.height > 0) {
      await chrome
        .cdp(
          sandboxTabTag,
          "Emulation.setDeviceMetricsOverride",
          {
            width: Math.round(rec.viewport.width),
            height: Math.round(rec.viewport.height),
            deviceScaleFactor: 0,
            mobile: false,
          },
          undefined,
          signal,
        )
        .catch(() => {});
    }
    signal.throwIfAborted();
    rec.sandboxTabTag = sandboxTabTag;
    return { sandboxTabTag, url: targetUrl };
  };

  if (op === "open") {
    const snapshotId = String(args.snapshotId || "").trim();
    assert(snapshotId, "op=\"open\" 需要提供 snapshotId");
    const rec = manager.get(snapshotId, scopeKey);
    assert(rec, `未找到当前任务/会话的快照沙箱：${snapshotId}`);
    const opened = await openSnapshotTab(rec, args.matchViewport !== false);
    return {
      op: "open",
      ok: true,
      snapshotId: rec.id,
      name: rec.name,
      url: opened.url,
      localUrl: rec.localUrl,
      serverPath: rec.serverPath,
      sandboxTabTag: opened.sandboxTabTag,
      viewport: rec.viewport,
    };
  }

  assert(op === "capture", `不支持的 ui_snapshot_sandbox op：${op}（支持 capture、open、patch、list、delete）`);
  const selector = typeof args.selector === "string" && args.selector.trim() ? args.selector.trim() : undefined;
  const name = typeof args.name === "string" && args.name.trim() ? args.name.trim().slice(0, 80) : (selector ? `snapshot:${selector.slice(0, 40)}` : "page-snapshot");
  const stripHeavy = args.stripHeavy !== false;
  const freezeCanvases = args.freezeCanvases !== false;
  const openAfter = args.open !== false;

  const tab = await resolveUiTab(chrome, session.id, args.tab, signal, hooks);

  const { payload, taintedCanvasImages } = await withUiTab(chrome, tab.tabTag, signal, async () => {
    // Capture raw DOM + stylesheets + frozen canvas data from the live tab (honoring 15s CDP timeout).
    const evalRes = await sendCdp(
      chrome,
      tab.tabTag,
      "Runtime.evaluate",
      {
        expression: buildSnapshotCaptureExpression({ selector, stripHeavy, freezeCanvases }),
        returnByValue: true,
        awaitPromise: false,
        timeout: 15000,
      },
      signal,
      15000,
    );
    assert(!evalRes?.exceptionDetails, evalRes?.exceptionDetails?.exception?.description || "抓取页面快照失败");
    const payload = evalRes?.result?.value as (RawDomCapturePayload & { error?: string }) | undefined;
    assert(payload && typeof payload === "object", "页面快照返回为空");
    assert(!payload.error, payload.error || "页面快照抓取失败");

    // Capture any cross-origin tainted canvases host-side via CDP Page.captureScreenshot (immune to SecurityError).
    const taintedCanvasImages = new Map<string, Buffer>();
    if (freezeCanvases && Array.isArray(payload.taintedCanvases) && payload.taintedCanvases.length > 0) {
      const runTaintedCaptures = async () => {
        chrome.bridge?.hideCursor?.();
        const baseDpr = Math.min(2, Math.max(1, Number(payload.viewport?.dpr) || 1));
        for (const tc of payload.taintedCanvases || []) {
          signal.throwIfAborted();
          const rw = Math.ceil(Number(tc?.rect?.width) || 0);
          const rh = Math.ceil(Number(tc?.rect?.height) || 0);
          if (!tc?.id || rw <= 0 || rh <= 0) continue;
          const maxEdge = Math.max(rw, rh);
          const scale = maxEdge * baseDpr > 8192 ? Math.max(1, Math.floor((8192 / maxEdge) * 100) / 100) : baseDpr;
          const clipX = Math.max(0, Math.floor(Number(tc.docRect?.x ?? tc.rect.x) || 0));
          const clipY = Math.max(0, Math.floor(Number(tc.docRect?.y ?? tc.rect.y) || 0));
          try {
            const shot = await sendCdp(
              chrome,
              tab.tabTag,
              "Page.captureScreenshot",
              {
                format: "png",
                fromSurface: true,
                captureBeyondViewport: true,
                clip: { x: clipX, y: clipY, width: rw, height: rh, scale },
              },
              signal,
              10000,
            );
            if (typeof shot?.data === "string" && shot.data.length > 0) {
              taintedCanvasImages.set(tc.id, Buffer.from(shot.data, "base64"));
            } else {
              payload.warnings = [...(payload.warnings || []), `跨域 Canvas(${tc.selector}) CDP 截屏返回为空`];
            }
          } catch (err: any) {
            signal.throwIfAborted();
            payload.warnings = [...(payload.warnings || []), `跨域 Canvas(${tc.selector}) CDP 兜底截取失败：${clip(String(err?.message || err), 160)}`];
          }
        }
      };
      if (chrome.visualGate?.run) {
        await chrome.visualGate.run(runTaintedCaptures, signal);
      } else {
        await runTaintedCaptures();
      }
    }
    return { payload, taintedCanvasImages };
  });
  signal.throwIfAborted();

  // Export browser cookies so authenticated cross-origin stylesheets/fonts/images download cleanly.
  const [cookieRes, proxy] = await Promise.all([
    chrome.bridge
      .request("cookies_export", {}, AbortSignal.any([AbortSignal.timeout(4000), signal]))
      .catch(() => ({ cookies: [] as SnapshotCookie[] })),
    proxyResolver ? proxyResolver().catch(() => undefined) : Promise.resolve(undefined),
  ]);
  const cookies: SnapshotCookie[] = Array.isArray(cookieRes?.cookies) ? cookieRes.cookies : [];

  const snapshotId = "sb-" + id().slice(0, 24);
  const token = randomBytes(18).toString("base64url");
  const dir = join(chrome.store.files.dir(session), "ui-sandboxes", snapshotId);

  const { stats, warnings } = await materializeSnapshotBundle(dir, payload, {
    cookies,
    referer: payload.url,
    proxy,
    signal,
    taintedCanvasImages,
  });

  signal.throwIfAborted();
  const port = await manager.ensureLoopbackServer();
  signal.throwIfAborted();
  const localUrl = `http://127.0.0.1:${port}/s/${snapshotId}/${token}/index.html`;
  const serverPath = `/ui-sandbox/${snapshotId}/_t/${token}/index.html`;
  const publicBase = (process.env.VEGA_PUBLIC_URL || "").trim().replace(/\/+$/, "");
  const publicUrl = publicBase ? `${publicBase}${serverPath}` : undefined;
  if (session.localBrowser && !publicUrl) {
    warnings.push("当前使用远端/本机 Chrome 且未配置 VEGA_PUBLIC_URL：若 Vega 服务端不在同一台机器，127.0.0.1 回环地址可能无法从本机 Chrome 直接打开，建议配置 VEGA_PUBLIC_URL 启用 /ui-sandbox/... 访问。");
  }

  const rec: SnapshotRecord = {
    id: snapshotId,
    token,
    sessionId: session.id,
    scopeKey,
    name,
    sourceUrl: payload.url || tab.url,
    sourceTitle: payload.title || tab.title,
    ...(selector ? { selector } : {}),
    viewport: payload.viewport || { width: 1280, height: 800, dpr: 1 },
    dir,
    localUrl,
    serverPath,
    ...(publicUrl ? { publicUrl } : {}),
    stats,
    warnings,
    createdAt: Date.now(),
    expiresAt: Date.now() + SANDBOX_TTL_MS,
  };
  manager.register(rec);

  let sandboxTabTag: string | undefined;
  let openUrl = publicUrl || localUrl;
  if (openAfter) {
    try {
      const opened = await openSnapshotTab(rec, args.matchViewport !== false);
      sandboxTabTag = opened.sandboxTabTag;
      openUrl = opened.url;
    } catch (e: any) {
      signal.throwIfAborted();
      warnings.push(`离线快照已生成，但自动新开标签失败：${String(e?.message || e)}；可手动调 ui_snapshot_sandbox(op="open", snapshotId="${snapshotId}") 或 browser_tabs 打开 url`);
    }
  }

  return {
    op: "capture",
    ok: true,
    snapshotId,
    name,
    sourceTabTag: tab.tabTag,
    sourceUrl: rec.sourceUrl,
    ...(selector ? { selector } : {}),
    url: openUrl,
    localUrl,
    serverPath,
    ...(publicUrl ? { publicUrl } : {}),
    dir,
    ...(sandboxTabTag ? { sandboxTabTag } : {}),
    viewport: rec.viewport,
    stats,
    ...(warnings.length ? { warnings } : {}),
    next: sandboxTabTag
      ? `离线零阻塞沙箱已在标签 ${sandboxTabTag} 打开；现在可用 ui_snapshot_sandbox(op="patch", snapshotId="${snapshotId}", scssPath=...) 或 ui_style_patch(tab="${sandboxTabTag}") 以 100ms 速度迭代像素，全部调平后切回原 dev 标签 ${tab.tabTag} 做最终复测。`
      : `离线快照已保存至 ${dir}，可用 ui_snapshot_sandbox(op="open", snapshotId="${snapshotId}") 打开沙箱标签进行高速调优。`,
  };
}
