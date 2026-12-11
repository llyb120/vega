import { randomBytes } from "node:crypto";
import * as filesystem from "node:fs/promises";
import http, { type IncomingMessage } from "node:http";
import https from "node:https";
import { connect as netConnect, type Socket } from "node:net";
import { basename, extname, join, resolve } from "node:path";
import { connect as tlsConnect } from "node:tls";
import type { XlsxByteSource } from "./xlsx";
import { assert, httpURL, sleep } from "./util";

export type BrowserCookie = {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  expires?: number;
  secure?: boolean;
};

export type RangeDownloadFs = Pick<
  typeof filesystem,
  "mkdir" | "stat" | "rename" | "rm" | "writeFile"
> &
  Partial<Pick<typeof filesystem, "open">>;

export type RangeDownloadOptions = {
  url: string;
  directory: string;
  filename?: string;
  cookies?: BrowserCookie[];
  referer?: string;
  userAgent?: string;
  proxy?: string;
  chunkBytes?: number;
  /** Bounded parallel chunk workers; clamped to 1..8 (default 4). */
  concurrency?: number;
  /** Refuse to download the whole body when the server does not support Range requests. */
  requireRange?: boolean;
  maxChunkRetries?: number;
  maxUrlRefreshes?: number;
  requestTimeoutMs?: number;
  maxBytes?: number;
  retryBaseMs?: number;
  signal?: AbortSignal;
  fs?: RangeDownloadFs;
};

export type RangeDownloadResult = {
  url: string;
  finalUrl: string;
  savedPath: string;
  bytesReceived: number;
  totalBytes: number;
  mime: string;
  chunkCount: number;
  chunkRetries: number;
  urlRefreshes: number;
  usedRange: boolean;
};

const DEFAULT_CHUNK_BYTES = 2 << 20; // 2 MiB
const DEFAULT_MAX_BYTES = 512 << 20; // 512 MiB (aligned with MAX_XLSX_FILE_BYTES in tools.ts)
const DEFAULT_CONCURRENCY = 4;
const MAX_CONCURRENCY = 8;
const DEFAULT_REMOTE_CHUNK_BYTES = 4 << 20; // 4 MiB
const DEFAULT_REMOTE_MAX_FETCH_BYTES = 160 << 20; // 160 MiB
const DEFAULT_MAX_CHUNK_RETRIES = 4;
const DEFAULT_MAX_URL_REFRESHES = 3;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_RETRY_BASE_MS = 300;
const MAX_REDIRECTS = 10;
/** Only small random-access reads are cached so a workbook scan cannot pin hundreds of MiB. */
const REMOTE_CACHE_SEGMENT_BYTES = 2 << 20;
const REMOTE_CACHE_TOTAL_BYTES = 32 << 20;

function clampConcurrency(value?: number): number {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n < 1) return DEFAULT_CONCURRENCY;
  return Math.min(MAX_CONCURRENCY, n);
}

/** True when the value is a usable absolute http(s) URL (guards against a bogus refresh result). */
function httpUrlSafe(value: unknown): value is string {
  if (typeof value !== "string" || !value) return false;
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

export function cookieHeaderForUrl(targetUrl: string, cookies: BrowserCookie[] = []): string {
  if (!cookies.length) return "";
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return "";
  }
  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname || "/";
  const isHttps = parsed.protocol === "https:";
  const nowSec = Date.now() / 1000;
  const matched: string[] = [];
  for (const c of cookies) {
    if (!c?.name) continue;
    if (c.secure && !isHttps) continue;
    if (typeof c.expires === "number" && c.expires > 0 && c.expires < nowSec) continue;
    const domain = String(c.domain || "").toLowerCase();
    if (domain) {
      if (domain.startsWith(".")) {
        const bare = domain.slice(1);
        if (host !== bare && !host.endsWith(domain)) continue;
      } else if (host !== domain) {
        continue;
      }
    }
    const cPath = c.path || "/";
    if (cPath !== "/") {
      const normalized = cPath.endsWith("/") ? cPath : cPath + "/";
      if (pathname !== cPath && !pathname.startsWith(normalized)) continue;
    }
    matched.push(`${c.name}=${c.value ?? ""}`);
  }
  return matched.join("; ");
}

function sanitizeFilename(raw: string): string {
  const cleaned = raw
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/\.\.+/g, ".")
    .trim();
  if (!cleaned || cleaned === "." || cleaned === "..") return "download.bin";
  return cleaned.slice(0, 180);
}

function parseContentDispositionFilename(header?: string): string | undefined {
  if (!header) return undefined;
  const star = /filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;]+)/i.exec(header);
  if (star?.[1]) {
    try {
      return sanitizeFilename(decodeURIComponent(star[1].trim().replace(/^["']|["']$/g, "")));
    } catch {}
  }
  const plain = /filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;\s]+)/i.exec(header);
  const raw = plain?.[1] || plain?.[2];
  return raw ? sanitizeFilename(raw.trim()) : undefined;
}

function filenameFromUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const base = basename(decodeURIComponent(parsed.pathname || ""));
    if (base && base !== "/" && base !== ".") return sanitizeFilename(base);
  } catch {}
  return "download.bin";
}

function parseContentRange(header?: string): { start: number; end: number; total: number } | undefined {
  if (!header) return undefined;
  const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(header.trim());
  if (!m) return undefined;
  const start = Number(m[1]), end = Number(m[2]), total = m[3] === "*" ? -1 : Number(m[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return undefined;
  return { start, end, total };
}

function readSocketBytes(socket: Socket, length: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      socket.off("readable", read);
      socket.off("close", closed);
      socket.off("error", failed);
    };
    const failed = (err: Error) => {
      cleanup();
      reject(err);
    };
    const closed = () => failed(new Error("SOCKS5 proxy connection closed"));
    const read = () => {
      const data = socket.read(length);
      if (data) {
        cleanup();
        resolve(data);
      } else if (socket.destroyed || socket.readableEnded) {
        closed();
      }
    };
    socket.on("readable", read).once("close", closed).once("error", failed);
    read();
  });
}

async function connectSocks5(
  proxyUrl: string,
  targetHost: string,
  targetPort: number,
  isTls: boolean,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Socket> {
  const parsed = new URL(proxyUrl);
  assert(parsed.protocol === "socks5:", "Only socks5:// proxy is supported");
  const proxyHost = parsed.hostname;
  const proxyPort = Number(parsed.port);
  assert(proxyHost && Number.isInteger(proxyPort) && proxyPort > 0 && proxyPort <= 65535, "Invalid SOCKS5 proxy");

  const socket = netConnect({ host: proxyHost, port: proxyPort });
  const onAbort = () => socket.destroy(new Error("Download aborted"));
  signal?.addEventListener("abort", onAbort, { once: true });
  socket.setTimeout(timeoutMs, () => socket.destroy(new Error("SOCKS5 handshake timeout")));

  try {
    await new Promise<void>((res, rej) => {
      socket.once("connect", res);
      socket.once("error", rej);
    });
    socket.write(Buffer.from([5, 1, 0]));
    const greet = await readSocketBytes(socket, 2);
    assert(greet[0] === 5 && greet[1] === 0, "SOCKS5 authentication rejected");

    const hostBuf = Buffer.from(targetHost, "utf8");
    assert(hostBuf.length > 0 && hostBuf.length <= 255, "Invalid target hostname");
    const req = Buffer.alloc(7 + hostBuf.length);
    req.set([5, 1, 0, 3, hostBuf.length]);
    hostBuf.copy(req, 5);
    req.writeUInt16BE(targetPort, 5 + hostBuf.length);
    socket.write(req);

    const head = await readSocketBytes(socket, 4);
    assert(head[0] === 5 && head[1] === 0, `SOCKS5 CONNECT failed (code ${head[1]})`);
    if (head[3] === 1) await readSocketBytes(socket, 6);
    else if (head[3] === 4) await readSocketBytes(socket, 18);
    else if (head[3] === 3) {
      const len = (await readSocketBytes(socket, 1))[0];
      await readSocketBytes(socket, len + 2);
    } else {
      throw new Error("Unsupported SOCKS5 reply address type");
    }

    socket.setTimeout(0);
    if (!isTls) {
      signal?.removeEventListener("abort", onAbort);
      return socket;
    }

    const tlsSocket = tlsConnect({ socket, servername: targetHost });
    await new Promise<void>((res, rej) => {
      tlsSocket.once("secureConnect", res);
      tlsSocket.once("error", rej);
    });
    signal?.removeEventListener("abort", onAbort);
    return tlsSocket;
  } catch (err) {
    signal?.removeEventListener("abort", onAbort);
    socket.destroy();
    throw err;
  }
}

type HttpResponseData = {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
};

async function requestOnce(
  targetUrl: string,
  headers: Record<string, string>,
  opts: { proxy?: string; timeoutMs: number; maxBodyBytes: number; signal?: AbortSignal },
): Promise<HttpResponseData> {
  opts.signal?.throwIfAborted();
  const parsed = new URL(targetUrl);
  const isHttps = parsed.protocol === "https:";
  const port = Number(parsed.port) || (isHttps ? 443 : 80);

  let preconnected: Socket | undefined;
  if (opts.proxy) {
    preconnected = await connectSocks5(opts.proxy, parsed.hostname, port, isHttps, opts.timeoutMs, opts.signal);
  }

  return await new Promise<HttpResponseData>((resolvePromise, rejectPromise) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (err?: Error, res?: HttpResponseData) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      if (err) rejectPromise(err);
      else resolvePromise(res!);
    };

    const reqOptions: https.RequestOptions = {
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port,
      path: `${parsed.pathname}${parsed.search}`,
      method: "GET",
      headers,
      ...(preconnected
        ? {
            createConnection: () => preconnected!,
            agent: false,
          }
        : {}),
    };

    const req = (isHttps ? https : http).request(reqOptions, (res: IncomingMessage) => {
      const chunks: Buffer[] = [];
      let total = 0;
      const resetTimer = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          res.destroy(new Error("Download chunk read timeout"));
          finish(new Error("Download chunk read timeout"));
        }, opts.timeoutMs);
      };
      resetTimer();

      res.on("data", (chunk: Buffer) => {
        resetTimer();
        total += chunk.length;
        if (total > opts.maxBodyBytes) {
          res.destroy(new Error(`Download exceeded maximum allowed size (${opts.maxBodyBytes} bytes)`));
          finish(new Error(`Download exceeded maximum allowed size (${opts.maxBodyBytes} bytes)`));
          return;
        }
        chunks.push(chunk);
      });

      res.on("end", () => {
        if (!res.complete) {
          finish(new Error("Premature close before complete HTTP response"));
          return;
        }
        finish(undefined, {
          status: res.statusCode || 0,
          headers: res.headers,
          body: Buffer.concat(chunks, total),
        });
      });

      res.on("aborted", () => finish(new Error("HTTP response aborted by remote")));
      res.on("error", (err) => finish(err));
    });

    const onAbort = () => {
      req.destroy(new Error("Download aborted"));
      finish(new Error("Download aborted"));
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    timer = setTimeout(() => {
      req.destroy(new Error("Download request timeout"));
      finish(new Error("Download request timeout"));
    }, opts.timeoutMs);

    req.on("error", (err) => finish(err));
    req.end();
  });
}

async function uniqueTargetPath(directory: string, desiredName: string, fs: RangeDownloadFs): Promise<string> {
  const safe = sanitizeFilename(desiredName);
  const ext = extname(safe);
  const stem = ext ? safe.slice(0, -ext.length) : safe;
  for (let i = 0; i < 1000; i++) {
    const candidate = join(directory, i === 0 ? safe : `${stem} (${i})${ext}`);
    try {
      await fs.stat(candidate);
    } catch {
      return candidate;
    }
  }
  return join(directory, `${stem}-${randomBytes(4).toString("hex")}${ext}`);
}

type ProbeResult = {
  finalUrl: string;
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  totalBytes: number;
  acceptsRanges: boolean;
  mime: string;
  suggestedName?: string;
};

async function probeWithRedirects(
  originalUrl: string,
  opts: {
    cookies?: BrowserCookie[];
    referer?: string;
    userAgent?: string;
    proxy?: string;
    timeoutMs: number;
    maxBytes: number;
    signal?: AbortSignal;
    rangeHeader?: string;
  },
): Promise<ProbeResult> {
  let currentUrl = httpURL(originalUrl).href;
  const initialOrigin = new URL(currentUrl).origin;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const headers: Record<string, string> = {
      Accept: "*/*",
      "Accept-Encoding": "identity",
      ...(opts.userAgent ? { "User-Agent": opts.userAgent } : {}),
      ...(opts.rangeHeader ? { Range: opts.rangeHeader } : {}),
    };
    const cookie = cookieHeaderForUrl(currentUrl, opts.cookies);
    if (cookie) headers.Cookie = cookie;
    if (opts.referer && (hop === 0 || new URL(currentUrl).origin === initialOrigin)) {
      headers.Referer = opts.referer;
    }

    const res = await requestOnce(currentUrl, headers, {
      proxy: opts.proxy,
      timeoutMs: opts.timeoutMs,
      maxBodyBytes: opts.maxBytes,
      signal: opts.signal,
    });

    if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.location) {
      const loc = Array.isArray(res.headers.location) ? res.headers.location[0] : res.headers.location;
      currentUrl = httpURL(new URL(loc, currentUrl).href).href;
      continue;
    }

    const contentType = String(res.headers["content-type"] || "application/octet-stream").split(";")[0].trim();
    const disp = Array.isArray(res.headers["content-disposition"])
      ? res.headers["content-disposition"][0]
      : res.headers["content-disposition"];
    const suggestedName = parseContentDispositionFilename(disp);
    const contentRange = parseContentRange(
      Array.isArray(res.headers["content-range"]) ? res.headers["content-range"][0] : res.headers["content-range"],
    );
    const contentLength = Number(res.headers["content-length"]);
    const acceptRanges = String(res.headers["accept-ranges"] || "").toLowerCase();

    let totalBytes = -1;
    if (res.status === 206 && contentRange && contentRange.total >= 0) {
      totalBytes = contentRange.total;
    } else if (res.status === 416) {
      const starMatch = /^bytes\s+\*\/(\d+)$/i.exec(String(res.headers["content-range"] || "").trim());
      if (starMatch) totalBytes = Number(starMatch[1]);
    } else if (Number.isSafeInteger(contentLength) && contentLength >= 0) {
      totalBytes = contentLength;
    }

    const acceptsRanges = res.status === 206 || acceptRanges.includes("bytes");
    return {
      finalUrl: currentUrl,
      status: res.status,
      headers: res.headers,
      body: res.body,
      totalBytes,
      acceptsRanges,
      mime: contentType || "application/octet-stream",
      suggestedName,
    };
  }
  throw new Error("Too many HTTP redirects while resolving download URL");
}

function isRetryableError(err: unknown): boolean {
  const msg = String((err as Error)?.message || err || "");
  if (/aborted/i.test(msg)) return false;
  if (/exceeded maximum allowed size/i.test(msg)) return false;
  // Deterministic failures: retrying burns the whole backoff budget (≈4.5s) for an outcome that cannot change.
  if (/Too many redirects/i.test(msg)) return false;
  if (/Unexpected HTTP 4\d\d/i.test(msg)) return false;
  if (/Signed URL refresh failed with HTTP 4\d\d/i.test(msg)) return false;
  if (/budget exceeded/i.test(msg)) return false;
  return true;
}

/** Thrown instead of silently streaming the whole body when `requireRange` is set. */
export class RangeNotSupportedError extends Error {
  constructor(message = "Remote server does not support HTTP Range requests") {
    super(message);
    this.name = "RangeNotSupportedError";
  }
}

/**
 * Resilient HTTP Range chunked downloader with browser Cookie/Referer forwarding,
 * per-chunk exponential backoff retry, 302 signed-URL refresh on 403/410, and atomic .part -> target commit.
 */
export async function rangeDownload(options: RangeDownloadOptions): Promise<RangeDownloadResult> {
  const originalUrl = httpURL(options.url).href;
  const fs = options.fs || filesystem;
  const directory = resolve(options.directory);
  const chunkBytes = Math.max(4096, options.chunkBytes ?? DEFAULT_CHUNK_BYTES);
  const maxChunkRetries = Math.max(0, options.maxChunkRetries ?? DEFAULT_MAX_CHUNK_RETRIES);
  const maxUrlRefreshes = Math.max(0, options.maxUrlRefreshes ?? DEFAULT_MAX_URL_REFRESHES);
  const timeoutMs = Math.max(1000, options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
  const maxBytes = Math.max(chunkBytes, options.maxBytes ?? DEFAULT_MAX_BYTES);
  const retryBaseMs = Math.max(10, options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS);

  await fs.mkdir(directory, { recursive: true });

  // Step 1: Probe with Range: bytes=0-0 (uses GET so COS/S3 GET-only signed URLs work cleanly).
  let probe!: ProbeResult;
  let chunkRetries = 0;
  for (let attempt = 0; ; attempt++) {
    try {
      probe = await probeWithRedirects(originalUrl, {
        cookies: options.cookies,
        referer: options.referer,
        userAgent: options.userAgent,
        proxy: options.proxy,
        timeoutMs,
        maxBytes,
        signal: options.signal,
        rangeHeader: "bytes=0-0",
      });
      if (RETRYABLE_HTTP_STATUSES.has(probe.status) && attempt < maxChunkRetries) {
        chunkRetries++;
        await sleep(retryBaseMs * (1 << attempt), options.signal);
        continue;
      }
      break;
    } catch (err) {
      if (attempt >= maxChunkRetries || !isRetryableError(err)) throw err;
      chunkRetries++;
      await sleep(retryBaseMs * (1 << attempt), options.signal);
    }
  }

  if (probe.status === 416 && probe.totalBytes === 0) {
    const targetName = options.filename || probe.suggestedName || filenameFromUrl(probe.finalUrl);
    const savedPath = await uniqueTargetPath(directory, targetName, fs);
    const partPath = `${savedPath}.part.${randomBytes(4).toString("hex")}`;
    try {
      await fs.writeFile(partPath, Buffer.alloc(0));
      await fs.rename(partPath, savedPath);
    } catch (err) {
      await fs.rm(partPath, { force: true }).catch(() => {});
      throw err;
    }
    return {
      url: originalUrl,
      finalUrl: probe.finalUrl,
      savedPath,
      bytesReceived: 0,
      totalBytes: 0,
      mime: probe.mime,
      chunkCount: 0,
      chunkRetries,
      urlRefreshes: 0,
      usedRange: true,
    };
  }

  if (probe.status !== 206 && probe.status !== 200) {
    throw new Error(`Range probe failed with HTTP ${probe.status}`);
  }

  const targetName = options.filename || probe.suggestedName || filenameFromUrl(probe.finalUrl);
  const savedPath = await uniqueTargetPath(directory, targetName, fs);
  const partPath = `${savedPath}.part.${randomBytes(4).toString("hex")}`;

  // Case A: Server does not support Range (returned full 200 OK on probe).
  if (probe.status === 200 || !probe.acceptsRanges || probe.totalBytes <= 0) {
    // Callers that must not stream the whole body (slow downloads we only want to peek at) bail out here.
    if (options.requireRange) {
      throw new RangeNotSupportedError(
        probe.status === 200
          ? "Remote server answered the Range probe with 200 (full body), so ranged downloading is unavailable"
          : "Remote server did not report a usable byte range for ranged downloading",
      );
    }
    let body = probe.body;
    const expected = probe.totalBytes;
    if (expected > 0 && body.length !== expected) {
      // Retry plain GET if truncated.
      let ok = false;
      for (let attempt = 0; attempt < maxChunkRetries; attempt++) {
        chunkRetries++;
        await sleep(retryBaseMs * (1 << attempt), options.signal);
        try {
          const retryRes = await probeWithRedirects(originalUrl, {
            cookies: options.cookies,
            referer: options.referer,
            userAgent: options.userAgent,
            proxy: options.proxy,
            timeoutMs,
            maxBytes,
            signal: options.signal,
          });
          if (retryRes.status === 200 && (retryRes.totalBytes <= 0 || retryRes.body.length === retryRes.totalBytes)) {
            body = retryRes.body;
            ok = true;
            break;
          }
        } catch {}
      }
      if (!ok && body.length !== expected) {
        throw new Error(`Incomplete non-range download (${body.length}/${expected} bytes)`);
      }
    }
    try {
      await fs.writeFile(partPath, body);
      await fs.rename(partPath, savedPath);
    } catch (err) {
      await fs.rm(partPath, { force: true }).catch(() => {});
      throw err;
    }
    return {
      url: originalUrl,
      finalUrl: probe.finalUrl,
      savedPath,
      bytesReceived: body.length,
      totalBytes: body.length,
      mime: probe.mime,
      chunkCount: 1,
      chunkRetries,
      urlRefreshes: 0,
      usedRange: false,
    };
  }

  // Case B: Server supports Range (206 with known totalBytes).
  const totalBytes = probe.totalBytes;
  assert(totalBytes <= maxBytes, `File exceeds maximum downloadable size (${totalBytes} > ${maxBytes})`);

  let activeUrl = probe.finalUrl;
  let urlRefreshes = 0;
  let chunkCount = 0;
  let written = 0;
  const collectedChunks: Buffer[] = [];
  let handle: filesystem.FileHandle | undefined;
  // One shared refresh promise so a 403 signature expiry is re-resolved exactly once for all workers.
  let refreshPromise: Promise<void> | undefined;
  const control = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, control.signal]) : control.signal;

  const writeAt = async (buf: Buffer, offset: number) => {
    if (!handle) return;
    let pos = 0;
    while (pos < buf.length) {
      const res = await handle.write(buf, pos, buf.length - pos, offset + pos);
      pos += res.bytesWritten;
    }
  };

  const refreshActiveUrl = async (failedUrl: string): Promise<string> => {
    if (activeUrl !== failedUrl) return activeUrl;
    if (urlRefreshes >= maxUrlRefreshes) return activeUrl;
    refreshPromise ||= (async () => {
      const refreshed = await probeWithRedirects(originalUrl, {
        cookies: options.cookies,
        referer: options.referer,
        userAgent: options.userAgent,
        proxy: options.proxy,
        timeoutMs,
        maxBytes: chunkBytes + 65536,
        signal,
        rangeHeader: "bytes=0-0",
      });
      // Only a real success may replace the working URL; a failed re-resolve (e.g. the origin is 403 too) must
      // keep the old one so the caller reports the actual HTTP status instead of retrying a bogus URL.
      if ((refreshed.status === 206 || refreshed.status === 200) && httpUrlSafe(refreshed.finalUrl)) {
        activeUrl = refreshed.finalUrl;
        urlRefreshes++;
        return;
      }
      throw new Error(`Signed URL refresh failed with HTTP ${refreshed.status}`);
    })().finally(() => {
      refreshPromise = undefined;
    });
    await refreshPromise;
    return activeUrl;
  };

  try {
    if (typeof fs.open === "function") {
      handle = await fs.open(partPath, "w");
    }

    // Reuse bytes already received from the 0-0 probe.
    let headBytes = 0;
    if (probe.body.length > 0) {
      const usable = probe.body.subarray(0, Math.min(probe.body.length, totalBytes));
      await writeAt(usable, 0);
      if (!handle) collectedChunks.push(usable);
      headBytes = usable.length;
      written += usable.length;
      chunkCount++;
    }

    type ChunkTask = { index: number; start: number; end: number };
    const tasks: ChunkTask[] = [];
    for (let start = headBytes; start < totalBytes; start += chunkBytes) {
      tasks.push({ index: tasks.length, start, end: Math.min(totalBytes - 1, start + chunkBytes - 1) });
    }
    const orderedChunks: Buffer[] = new Array(tasks.length);

    const fetchChunk = async (task: ChunkTask): Promise<Buffer> => {
      const { start, end } = task;
      const expectedLen = end - start + 1;
      let lastErr: Error | undefined;
      // Per-chunk redirect budget: `attempt--` below must not turn a redirect loop into an infinite loop.
      let redirects = 0;
      for (let attempt = 0; attempt <= maxChunkRetries; attempt++) {
        signal.throwIfAborted();
        try {
          const headers: Record<string, string> = {
            Accept: "*/*",
            "Accept-Encoding": "identity",
            Range: `bytes=${start}-${end}`,
            ...(options.userAgent ? { "User-Agent": options.userAgent } : {}),
          };
          const cookie = cookieHeaderForUrl(activeUrl, options.cookies);
          if (cookie) headers.Cookie = cookie;
          if (options.referer && new URL(activeUrl).origin === new URL(originalUrl).origin) {
            headers.Referer = options.referer;
          }

          const res = await requestOnce(activeUrl, headers, {
            proxy: options.proxy,
            timeoutMs,
            maxBodyBytes: expectedLen + 65536,
            signal,
          });

          // Handle 302 redirect on a chunk request.
          if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.location) {
            if (++redirects > MAX_REDIRECTS) throw new Error("Too many redirects during range request");
            const loc = Array.isArray(res.headers.location) ? res.headers.location[0] : res.headers.location;
            activeUrl = httpURL(new URL(loc, activeUrl).href).href;
            attempt--; // Follow redirect without burning a retry
            continue;
          }

          // Handle expired temporary signed URL (403 / 410) by re-resolving the original URL for a fresh 302
          // Location. Concurrent workers share one refresh: only the first failure re-resolves and increments.
          if (res.status === 403 || res.status === 410) {
            if (activeUrl === originalUrl) {
              throw new Error(`Unexpected HTTP ${res.status} on chunk ${start}-${end}`);
            }
            const failedUrl = activeUrl;
            const refreshedUrl = await refreshActiveUrl(failedUrl);
            if (refreshedUrl !== failedUrl) {
              chunkRetries++;
              continue;
            }
            lastErr = new Error(`Signed URL refresh failed after HTTP ${res.status}`);
            break;
          }

          if (res.status === 206) {
            const cr = parseContentRange(
              Array.isArray(res.headers["content-range"]) ? res.headers["content-range"][0] : res.headers["content-range"],
            );
            if (cr && (cr.start !== start || (cr.total >= 0 && cr.total !== totalBytes))) {
              throw new Error(`Content-Range mismatch: expected start=${start}/${totalBytes}, got ${cr.start}/${cr.total}`);
            }
            if (res.body.length !== expectedLen) {
              throw new Error(`Short chunk read: got ${res.body.length}/${expectedLen} bytes`);
            }
            return res.body;
          }

          if (!RETRYABLE_HTTP_STATUSES.has(res.status)) {
            throw new Error(`Unexpected HTTP ${res.status} on chunk ${start}-${end}`);
          }
          lastErr = new Error(`HTTP ${res.status} on chunk ${start}-${end}`);
        } catch (err: any) {
          if (control.signal.aborted) throw err;
          lastErr = err instanceof Error ? err : new Error(String(err));
          if (!isRetryableError(lastErr)) throw lastErr;
        }

        if (attempt < maxChunkRetries) {
          chunkRetries++;
          await sleep(retryBaseMs * (1 << attempt), signal);
        }
      }
      throw lastErr || new Error(`Failed to download chunk ${start}-${end}`);
    };

    let cursor = 0;
    const worker = async () => {
      while (cursor < tasks.length) {
        const task = tasks[cursor++];
        const buf = await fetchChunk(task);
        await writeAt(buf, task.start);
        if (!handle) orderedChunks[task.index] = buf;
        written += buf.length;
        chunkCount++;
      }
    };

    // Any unrecoverable chunk failure cancels its siblings and removes the partial file.
    try {
      await Promise.all(
        Array.from({ length: Math.min(clampConcurrency(options.concurrency), Math.max(1, tasks.length)) }, worker),
      );
    } catch (err) {
      control.abort();
      throw err;
    }

    assert(written === totalBytes, `Download size mismatch (${written}/${totalBytes})`);
    if (handle) {
      await handle.close();
      handle = undefined;
    } else {
      await fs.writeFile(partPath, Buffer.concat([...collectedChunks, ...orderedChunks.filter(Boolean)], written));
    }
    await fs.rename(partPath, savedPath);

    return {
      url: originalUrl,
      finalUrl: activeUrl,
      savedPath,
      bytesReceived: written,
      totalBytes,
      mime: probe.mime,
      chunkCount,
      chunkRetries,
      urlRefreshes,
      usedRange: true,
    };
  } catch (err) {
    if (handle) await handle.close().catch(() => {});
    await fs.rm(partPath, { force: true }).catch(() => {});
    throw err;
  }
}

export type HttpRangeByteSourceOptions = {
  url: string;
  cookies?: BrowserCookie[];
  referer?: string;
  userAgent?: string;
  proxy?: string;
  chunkBytes?: number;
  concurrency?: number;
  maxChunkRetries?: number;
  maxUrlRefreshes?: number;
  requestTimeoutMs?: number;
  maxBytes?: number;
  /** Total bytes this source may pull over the wire before refusing (protects against scanning a whole workbook). */
  maxTotalFetchedBytes?: number;
  retryBaseMs?: number;
  signal?: AbortSignal;
};

export type HttpRangeByteSourceResult = {
  source: XlsxByteSource;
  url: string;
  finalUrl: string;
  totalBytes: number;
  mime: string;
  suggestedName?: string;
  usedRange: boolean;
  stats: { requests: number; bytesFetched: number; cacheHits: number; chunkRetries: number; urlRefreshes: number };
};

/**
 * Generic random-access byte source over HTTP: probes with `Range: bytes=0-3`, then serves `read(offset, length)`
 * from ranged GETs with caching, bounded concurrency, retries, redirects and shared 302 signature refresh.
 * Falls back to an in-memory source when the server ignores Range and the whole body fits the fetch budget.
 */
export async function createHttpRangeByteSource(
  options: HttpRangeByteSourceOptions,
): Promise<HttpRangeByteSourceResult> {
  const originalUrl = httpURL(options.url).href;
  const chunkBytes = Math.max(4096, options.chunkBytes ?? DEFAULT_REMOTE_CHUNK_BYTES);
  const concurrency = clampConcurrency(options.concurrency);
  const maxChunkRetries = Math.max(0, options.maxChunkRetries ?? DEFAULT_MAX_CHUNK_RETRIES);
  const maxUrlRefreshes = Math.max(0, options.maxUrlRefreshes ?? DEFAULT_MAX_URL_REFRESHES);
  const timeoutMs = Math.max(1000, options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
  const maxBytes = Math.max(chunkBytes, options.maxBytes ?? DEFAULT_MAX_BYTES);
  const maxTotalFetchedBytes = Math.max(chunkBytes, options.maxTotalFetchedBytes ?? DEFAULT_REMOTE_MAX_FETCH_BYTES);
  const retryBaseMs = Math.max(10, options.retryBaseMs ?? DEFAULT_RETRY_BASE_MS);
  const stats = { requests: 0, bytesFetched: 0, cacheHits: 0, chunkRetries: 0, urlRefreshes: 0 };

  let activeUrl = originalUrl;
  let refreshPromise: Promise<void> | undefined;
  let probe!: ProbeResult;
  for (let attempt = 0; ; attempt++) {
    try {
      probe = await probeWithRedirects(originalUrl, {
        cookies: options.cookies,
        referer: options.referer,
        userAgent: options.userAgent,
        proxy: options.proxy,
        timeoutMs,
        maxBytes: Math.min(maxBytes, maxTotalFetchedBytes),
        signal: options.signal,
        rangeHeader: "bytes=0-3",
      });
      activeUrl = probe.finalUrl;
      stats.requests++;
      if (RETRYABLE_HTTP_STATUSES.has(probe.status) && attempt < maxChunkRetries) {
        stats.chunkRetries++;
        await sleep(retryBaseMs * (1 << attempt), options.signal);
        continue;
      }
      break;
    } catch (err) {
      if (attempt >= maxChunkRetries || !isRetryableError(err)) throw err;
      stats.chunkRetries++;
      await sleep(retryBaseMs * (1 << attempt), options.signal);
    }
  }

  if (probe.status === 416 && probe.totalBytes === 0) throw new Error("Remote file is empty");

  // Range support: 206 with a real total size. Small tail-friendly head bytes come with the probe for free.
  if (probe.status === 206 && probe.acceptsRanges && probe.totalBytes > 0) {
    const totalBytes = probe.totalBytes;
    assert(totalBytes <= maxBytes, `Remote file exceeds maximum readable size (${totalBytes} > ${maxBytes})`);
    const cache: Array<{ start: number; data: Uint8Array }> = [];
    let cacheBytes = 0;
    const head = probe.body.subarray(0, Math.min(probe.body.length, totalBytes));
    if (head.length) {
      cache.push({ start: 0, data: head });
      cacheBytes += head.length;
    }
    stats.bytesFetched += head.length;

    const refreshActiveUrl = async (failedUrl: string): Promise<string> => {
      if (activeUrl !== failedUrl || stats.urlRefreshes >= maxUrlRefreshes) return activeUrl;
      refreshPromise ||= (async () => {
        const refreshed = await probeWithRedirects(originalUrl, {
          cookies: options.cookies,
          referer: options.referer,
          userAgent: options.userAgent,
          proxy: options.proxy,
          timeoutMs,
          maxBytes: chunkBytes + 65536,
          signal: options.signal,
          rangeHeader: "bytes=0-0",
        });
        stats.requests++;
        // Only a genuine success replaces the working URL, otherwise the caller reports the real HTTP status.
        if ((refreshed.status === 206 || refreshed.status === 200) && httpUrlSafe(refreshed.finalUrl)) {
          activeUrl = refreshed.finalUrl;
          stats.urlRefreshes++;
          return;
        }
        throw new Error(`Signed URL refresh failed with HTTP ${refreshed.status}`);
      })().finally(() => {
        refreshPromise = undefined;
      });
      await refreshPromise;
      return activeUrl;
    };

    // Bytes already promised to in-flight requests, so concurrent reads cannot jointly overshoot the budget.
    let inFlightBytes = 0;

    const fetchRange = async (start: number, end: number, abort?: AbortSignal): Promise<Buffer> => {
      const expectedLen = end - start + 1;
      const sig = abort && options.signal ? AbortSignal.any([options.signal, abort]) : (abort || options.signal);
      if (stats.bytesFetched + inFlightBytes + expectedLen > maxTotalFetchedBytes) {
        throw new Error(
          `Remote range read budget exceeded (${stats.bytesFetched + inFlightBytes + expectedLen} > ${maxTotalFetchedBytes} bytes); pass a narrower sheet selection`,
        );
      }
      inFlightBytes += expectedLen;
      let lastErr: Error | undefined;
      try {
      // Per-range redirect budget: `attempt--` below must not turn a redirect loop into an infinite loop.
      let redirects = 0;
      for (let attempt = 0; attempt <= maxChunkRetries; attempt++) {
        sig?.throwIfAborted();
        try {
          const headers: Record<string, string> = {
            Accept: "*/*",
            "Accept-Encoding": "identity",
            Range: `bytes=${start}-${end}`,
            ...(options.userAgent ? { "User-Agent": options.userAgent } : {}),
          };
          const cookie = cookieHeaderForUrl(activeUrl, options.cookies);
          if (cookie) headers.Cookie = cookie;
          if (options.referer && new URL(activeUrl).origin === new URL(originalUrl).origin) {
            headers.Referer = options.referer;
          }
          const res = await requestOnce(activeUrl, headers, {
            proxy: options.proxy,
            timeoutMs,
            maxBodyBytes: expectedLen + 65536,
            signal: sig,
          });
          stats.requests++;

          if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.location) {
            if (++redirects > MAX_REDIRECTS) throw new Error("Too many redirects during range request");
            const loc = Array.isArray(res.headers.location) ? res.headers.location[0] : res.headers.location;
            activeUrl = httpURL(new URL(loc, activeUrl).href).href;
            attempt--;
            continue;
          }
          if (res.status === 403 || res.status === 410) {
            if (activeUrl === originalUrl) throw new Error(`Unexpected HTTP ${res.status} on bytes ${start}-${end}`);
            const failedUrl = activeUrl;
            const refreshedUrl = await refreshActiveUrl(failedUrl);
            if (refreshedUrl !== failedUrl) {
              stats.chunkRetries++;
              continue;
            }
            lastErr = new Error(`Signed URL refresh failed after HTTP ${res.status}`);
            break;
          }
          if (res.status === 206) {
            const cr = parseContentRange(
              Array.isArray(res.headers["content-range"]) ? res.headers["content-range"][0] : res.headers["content-range"],
            );
            if (cr && (cr.start !== start || (cr.total >= 0 && cr.total !== totalBytes))) {
              throw new Error(`Content-Range mismatch: expected start=${start}/${totalBytes}, got ${cr.start}/${cr.total}`);
            }
            if (res.body.length !== expectedLen) {
              throw new Error(`Short range read: got ${res.body.length}/${expectedLen} bytes`);
            }
            stats.bytesFetched += res.body.length;
            return res.body;
          }
          if (!RETRYABLE_HTTP_STATUSES.has(res.status)) {
            throw new Error(`Unexpected HTTP ${res.status} on bytes ${start}-${end}`);
          }
          lastErr = new Error(`HTTP ${res.status} on bytes ${start}-${end}`);
        } catch (err: any) {
          lastErr = err instanceof Error ? err : new Error(String(err));
          if (!isRetryableError(lastErr)) throw lastErr;
        }
        if (attempt < maxChunkRetries) {
          stats.chunkRetries++;
          await sleep(retryBaseMs * (1 << attempt), sig);
        }
      }
      throw lastErr || new Error(`Failed to read bytes ${start}-${end}`);
      } finally {
        inFlightBytes -= expectedLen;
      }
    };

    const rememberSegment = (chunk: Buffer, start: number) => {
      if (chunk.length > REMOTE_CACHE_SEGMENT_BYTES) return;
      cache.push({ start, data: chunk });
      cacheBytes += chunk.length;
      // Oldest-first eviction (FIFO) keeps the cache bounded while favoring recent zip directory / sheet reads.
      while (cacheBytes > REMOTE_CACHE_TOTAL_BYTES && cache.length > 1) {
        const dropped = cache.shift()!;
        cacheBytes -= dropped.data.length;
      }
    };

    const source: XlsxByteSource = {
      size: totalBytes,
      async read(offset: number, length: number): Promise<Uint8Array> {
        const start = Math.max(0, Math.min(totalBytes, Math.floor(offset)));
        const end = Math.max(start, Math.min(totalBytes, start + Math.max(0, Math.floor(length))));
        if (end <= start) return new Uint8Array(0);
        for (const segment of cache) {
          const segEnd = segment.start + segment.data.length;
          if (segment.start <= start && segEnd >= end) {
            stats.cacheHits++;
            return segment.data.subarray(start - segment.start, end - segment.start);
          }
        }
        const expectedLen = end - start;
        if (expectedLen <= chunkBytes) {
          const buf = await fetchRange(start, end - 1);
          rememberSegment(buf, start);
          return buf;
        }
        const parts: Buffer[] = [];
        const spans: Array<{ index: number; start: number; end: number }> = [];
        for (let s = start; s < end; s += chunkBytes) {
          spans.push({ index: spans.length, start: s, end: Math.min(end, s + chunkBytes) });
        }
        let cursor = 0;
        // One failed span cancels its in-flight siblings instead of letting them finish a doomed read.
        const batch = new AbortController();
        try {
          await Promise.all(
            Array.from({ length: Math.min(concurrency, spans.length) }, async () => {
              while (cursor < spans.length) {
                const span = spans[cursor++];
                const buf = await fetchRange(span.start, span.end - 1, batch.signal);
                rememberSegment(buf, span.start);
                parts[span.index] = buf;
              }
            }),
          );
        } catch (err) {
          batch.abort();
          throw err;
        }
        return Buffer.concat(parts.filter(Boolean), expectedLen);
      },
    };

    return {
      source,
      url: originalUrl,
      finalUrl: activeUrl,
      totalBytes,
      mime: probe.mime,
      ...(probe.suggestedName ? { suggestedName: probe.suggestedName } : {}),
      usedRange: true,
      stats,
    };
  }

  // Server ignored Range (200 with the full body already in hand) — use it in memory when it fits the budget.
  if (probe.status === 200) {
    const body = probe.body;
    stats.bytesFetched += body.length;
    const declared = probe.totalBytes > 0 ? probe.totalBytes : body.length;
    const budget = Math.min(maxBytes, maxTotalFetchedBytes);
    assert(
      Math.max(declared, body.length) <= budget,
      `Remote server ignored HTTP Range and the full body (${Math.max(declared, body.length)} bytes) exceeds the fetch budget (${budget} bytes)`,
    );
    if (declared > body.length) throw new Error(`Incomplete non-range read (${body.length}/${declared} bytes)`);
    const buffer = Buffer.from(body);
    return {
      source: {
        size: buffer.length,
        async read(offset: number, length: number): Promise<Uint8Array> {
          const start = Math.max(0, Math.min(buffer.length, Math.floor(offset)));
          const end = Math.max(start, Math.min(buffer.length, start + Math.max(0, Math.floor(length))));
          return buffer.subarray(start, end);
        },
      },
      url: originalUrl,
      finalUrl: activeUrl,
      totalBytes: buffer.length,
      mime: probe.mime,
      ...(probe.suggestedName ? { suggestedName: probe.suggestedName } : {}),
      usedRange: false,
      stats,
    };
  }

  throw new Error(`Remote range probe failed with HTTP ${probe.status}`);
}
