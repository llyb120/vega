import { providerResponseReader } from "./provider-raw-tap";
import { randomUUID } from "node:crypto";
import { statSync, readFileSync } from "node:fs";
import { resolve, relative, isAbsolute, sep } from "node:path";
import { realpath, readFile, stat } from "node:fs/promises";
import { zip, type AsyncZipOptions, type AsyncZippable } from "fflate";
import { fetch as proxyFetch, type Dispatcher } from "undici";
import { dispatcher as proxyDispatcher } from "./proxy";
export type Obj = Record<string, any>;
export type HttpRequestInit = RequestInit & { dispatcher?: Dispatcher };
export const id = (prefix = "") => prefix + randomUUID().replaceAll("-", "");
export const clone = <T>(v: T): T => structuredClone(v);
/** Array.filter with an async predicate: checks run concurrently, order is kept. */
export async function filterAsync<T>(items: readonly T[], keep: (item: T) => boolean | Promise<boolean>) {
  const flags = await Promise.all(items.map(keep));
  return items.filter((_, i) => flags[i]);
}
export const object = (v: any): Obj =>
  v && typeof v === "object" && !Array.isArray(v) ? v : {};
export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw Error(message);
}
export const clip = (value: string, n = 32768) =>
  [...value].length > n
    ? [...value].slice(0, n).join("") +
      "\n[truncated]"
    : value;
export const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((yes, no) => {
    signal?.throwIfAborted();
    const timer = setTimeout(done, ms);
    function abort() {
      clearTimeout(timer);
      no(signal?.reason);
    }
    function done() {
      signal?.removeEventListener("abort", abort);
      yes();
    }
    signal?.addEventListener("abort", abort, { once: true });
  });
export const expand = (s: string) =>
  s.replace(
    /\{env:([\w]+)\}|\$\{([\w]+)\}/g,
    (_, a, b) => process.env[a || b] || "",
  );
export function httpURL(raw: string, originOnly = false) {
  const u = new URL(raw);
  assert(
    ["http:", "https:"].includes(u.protocol) && !u.username && !u.password,
    "HTTP(S) URL without credentials required",
  );
  if (originOnly)
    assert(!u.search && !u.hash && u.pathname === "/", "URL must be an origin");
  return u;
}
export async function bounded(
  response: Response,
  max = 32 * 1024 * 1024,
  signal?: AbortSignal,
  idleMs?: number,
) {
  assert(response.body, "Response body missing");
  const reader = providerResponseReader(response);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = signal || idleMs
        ? await readChunk(reader, signal, idleMs)
        : await reader.read();
      if (done) break;
      size += value.length;
      assert(size <= max, "Response exceeds byte limit");
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
export async function readPrefix(
  response: Response,
  max = 4096,
  signal?: AbortSignal,
  idleMs?: number,
) {
  if (signal?.aborted) {
    void response.body?.cancel().catch(() => {});
    signal.throwIfAborted();
  }
  if (!response.body || max <= 0) {
    await response.body?.cancel().catch(() => {});
    return Buffer.alloc(0);
  }
  const reader = providerResponseReader(response);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < max) {
      signal?.throwIfAborted();
      const { value, done } = signal || idleMs
        ? await readChunk(reader, signal, idleMs)
        : await reader.read();
      if (done) break;
      const remaining = max - size;
      if (value.length > remaining) {
        chunks.push(value.subarray(0, remaining));
        size = max;
        break;
      }
      chunks.push(value);
      size += value.length;
    }
    return Buffer.concat(chunks, size);
  } finally {
    if (signal?.aborted) {
      void reader.cancel().catch(() => {}).finally(() => {
        try { reader.releaseLock(); } catch {}
      });
    } else {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
}
export async function request(
  url: string,
  init: HttpRequestInit = {},
  timeout = 180000,
  headersTimeout = 180000,
): Promise<Response> {
  const dispatcher = init.dispatcher ?? (await proxyDispatcher());
  // Nova gives model streams 180s for response headers, then a fresh 180s idle budget per chunk.
  const controller = timeout === 0 ? new AbortController() : undefined;
  const timer = controller
    ? setTimeout(
        () => controller.abort(Error(`HTTP response headers timed out after ${headersTimeout / 1000}s`)),
        headersTimeout,
      )
    : undefined;
  try {
    return (await proxyFetch(url, {
      ...init,
      redirect: init.redirect || "manual",
      signal:
        timeout > 0
          ? AbortSignal.any([
              AbortSignal.timeout(timeout),
              ...(init.signal ? [init.signal] : []),
            ])
          : AbortSignal.any([
              controller!.signal,
              ...(init.signal ? [init.signal] : []),
            ]),
      dispatcher,
    } as any)) as unknown as Response;
  } finally {
    clearTimeout(timer);
  }
}
export async function jsonRequest(
  url: string,
  init: HttpRequestInit = {},
  timeout = 30000,
) {
  const r = await request(url, init, timeout);
  assert(r.ok, `HTTP ${r.status} from ${new URL(url).origin}`);
  return JSON.parse(
    (await bounded(r, 32 * 1024 * 1024, init.signal ?? undefined, timeout > 0 ? timeout : undefined)).toString("utf8"),
  );
}
export function nativeArguments(text: string, deferInvalid = false): Obj {
  try {
    let value: any = text ? JSON.parse(text) : {};
    for (let depth = 0; typeof value === "string" && depth < 3; depth++)
      value = JSON.parse(value);
    assert(
      value && typeof value === "object" && !Array.isArray(value),
      "Tool arguments must be a complete JSON object",
    );
    return value as Obj;
  } catch (error) {
    // Like Nova, conversation turns retain bad arguments for a failed tool receipt, never for execution.
    if (deferInvalid) return { __invalidJson: text };
    throw error;
  }
}
export function zipAsync(files: AsyncZippable, opts: AsyncZipOptions = {}): Promise<Buffer> {
  return new Promise((resolveZip, rejectZip) => {
    zip(files, opts, (err, data) => {
      if (err) rejectZip(err);
      else resolveZip(Buffer.from(data));
    });
  });
}
export function localJSON(file: string, optional = false, max = 4 << 20): Obj {
  try {
    const st = statSync(file);
    assert(
      st.isFile() && st.size <= max,
      "Credential/config file has invalid type or size",
    );
    return object(JSON.parse(readFileSync(file, "utf8")));
  } catch (e: any) {
    if (optional && e.code === "ENOENT") return {};
    throw e;
  }
}
export async function localJSONAsync(file: string, optional = false, max = 4 << 20): Promise<Obj> {
  try {
    const st = await stat(file);
    assert(
      st.isFile() && st.size <= max,
      "Credential/config file has invalid type or size",
    );
    return object(JSON.parse(await readFile(file, "utf8")));
  } catch (e: any) {
    if (optional && e.code === "ENOENT") return {};
    throw e;
  }
}
export function absoluteFilePath(path: string, windows = process.platform === "win32") {
  assert(typeof path === "string" && !path.includes("\0") && (windows ? /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/.test(path) : path.startsWith("/")), "文件和目录必须使用执行端的绝对路径");
  return path;
}
export function withinRoot(root: string, file: string) {
  const rel = relative(root, file);
  return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}
export async function workspaceFile(
  cwd: string,
  input: string,
  fs = { realpath, stat },
  extraRoots: string[] = [],
) {
  absoluteFilePath(input);
  const root = await fs.realpath(cwd),
    file = await fs.realpath(resolve(root, input));
  const roots = [root];
  for (const extra of extraRoots) {
    if (!extra) continue;
    try {
      const resolved = await fs.realpath(extra);
      if (!roots.includes(resolved)) roots.push(resolved);
    } catch {}
  }
  assert(
    roots.some((r) => withinRoot(r, file)) && (await fs.stat(file)).isFile(),
    "Only regular files within the working directory may be uploaded",
  );
  return file;
}
export class Mutex {
  private tail = Promise.resolve();
  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    let release!: () => void;
    const previous = this.tail;
    this.tail = new Promise<void>((yes) => (release = yes));
    if (signal) {
      let abort!: () => void;
      try {
        await Promise.race([previous, new Promise<never>((_, reject) => {
          abort = () => reject(signal.reason);
          signal.addEventListener("abort", abort, { once: true });
        })]);
      } catch (error) {
        // An abandoned waiter must not let the next caller bypass the current holder.
        void previous.then(release);
        throw error;
      } finally {
        signal.removeEventListener("abort", abort);
      }
    } else {
      await previous;
    }
    try {
      signal?.throwIfAborted();
      return await fn();
    } finally {
      release();
    }
  }
}
export class Redactor {
  values = new Set<string>();
  private sorted?: string[];
  add(s: string) {
    if (!s) return;
    const prevSize = this.values.size;
    this.values.add(s);
    for (const raw of s.split("\n")) {
      const line = raw.replace(/\r$/, "");
      const trimmed = line.trim();
      if (line.length < 4 || trimmed.length < 4) continue;
      // Ignore pure line-number prefixes (e.g. "101|") and pure punctuation/divider lines so SKILL.md never corrupts unrelated outputs.
      if (/^\d+\|\s*$/.test(trimmed)) continue;
      if (/^[\s\-_=*#|`~./\\,:;'"()[\]{}<>!?]+$/.test(trimmed)) continue;
      this.values.add(line);
    }
    if (this.values.size !== prevSize) this.sorted = undefined;
  }
  text(s: string) {
    if (!this.values.size) return s;
    const ordered = this.sorted ?? (this.sorted = [...this.values].sort((a, b) => b.length - a.length));
    for (const v of ordered) s = s.split(v).join("[credential redacted]");
    return s;
  }
  value<T>(v: T): T {
    const walk = (x: any): any =>
      typeof x === "string"
        ? this.text(x)
        : Array.isArray(x)
          ? x.map(walk)
          : x && typeof x === "object"
            ? Object.fromEntries(
                Object.entries(x).map(([k, v]) => [k, walk(v)]),
              )
            : x;
    return walk(v);
  }
}
export async function readChunk(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal?: AbortSignal,
  idleMs = 180000,
) {
  signal?.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    return await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        const cancel = (reason: unknown) => {
          reject(reason);
          void reader.cancel().catch(() => {});
        };
        timer = setTimeout(() => cancel(Error(`Stream idle for ${idleMs}ms`)), idleMs);
        abort = () => cancel(signal!.reason);
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) abort();
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (abort) signal?.removeEventListener("abort", abort);
  }
}
export async function* sse(
  response: Response,
  signal?: AbortSignal,
  idleMs = 180000,
  maxEventBytes = 8 << 20,
  limits?: SseLimits,
) {
  assert(response.body, "Missing stream");
  const contentType = limits?.contentType ?? (response.headers.get("content-type") || "text/event-stream").toLowerCase();
  yield* sseFromReader(providerResponseReader(response), [], signal, idleMs, maxEventBytes, {
    ...limits,
    contentType,
  });
}

export const DEFAULT_SSE_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
export const DEFAULT_SSE_MAX_THINKING_CHARS = 256 * 1024;

export type SseLimits = {
  maxTotalBytes?: number;
  maxThinkingChars?: number;
  contentType?: string;
};

export class StreamLimitError extends Error {
  readonly code = "STREAM_LIMIT";
  constructor(
    public readonly kind: "thinking_limit" | "byte_limit",
    public readonly limit: number,
    message: string,
  ) {
    super(message);
  }
}

function extractThinkingDeltaChars(rawData: string): number {
  if (!rawData || rawData === "[DONE]") return 0;
  if (!/reasoning|thinking/.test(rawData)) return 0;
  let d: any;
  try {
    d = JSON.parse(rawData);
  } catch {
    return 0;
  }
  if (!d || typeof d !== "object") return 0;
  let chars = 0;
  if (Array.isArray(d.choices)) {
    for (const choice of d.choices) {
      const delta = choice?.delta;
      if (!delta) continue;
      if (typeof delta.reasoning_content === "string") chars += delta.reasoning_content.length;
      if (typeof delta.reasoning === "string") chars += delta.reasoning.length;
    }
  }
  if (d.delta?.type === "thinking_delta" && typeof d.delta.thinking === "string") {
    chars += d.delta.thinking.length;
  }
  if (d.content_block?.type === "thinking" && typeof d.content_block.thinking === "string") {
    chars += d.content_block.thinking.length;
  }
  if (
    (d.type === "response.reasoning_summary_text.delta" || d.type === "response.reasoning_text.delta") &&
    typeof d.delta === "string"
  ) {
    chars += d.delta.length;
  }
  return chars;
}

export function looksLikeSsePrefix(text: string): boolean {
  const trimmed = text.replace(/^\uFEFF/, "").replace(/^[ \t\r\n]+/, "");
  if (!trimmed) return false;
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) return false;
  return /^(?:data:|event:|id:|retry:|:)/i.test(trimmed);
}

async function* sseFromReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  prefixChunks: Uint8Array[],
  signal?: AbortSignal,
  idleMs = 180000,
  maxEventBytes = 8 << 20,
  limits?: SseLimits,
) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const maxTotalBytes = limits?.maxTotalBytes ?? DEFAULT_SSE_MAX_TOTAL_BYTES;
  const maxThinkingChars = limits?.maxThinkingChars ?? DEFAULT_SSE_MAX_THINKING_CHARS;
  const contentType = limits?.contentType || "text/event-stream";
  const head: Uint8Array[] = [];
  let headSize = 0;
  let totalBytes = 0;
  let thinkingChars = 0;
  let buffer = "";
  let prefixIndex = 0;
  const previewText = () =>
    Buffer.concat(head, headSize)
      .subarray(0, 240)
      .toString("utf8")
      .replace(/\s+/g, " ")
      .trim();
  try {
    while (true) {
      signal?.throwIfAborted();
      let value: Uint8Array | undefined;
      let done = false;
      if (prefixIndex < prefixChunks.length) {
        value = prefixChunks[prefixIndex++];
      } else {
        ({ value, done } = await readChunk(reader, signal, idleMs));
      }
      if (value?.length) {
        if (headSize < 512) {
          const take = Math.min(value.length, 512 - headSize);
          head.push(value.subarray(0, take));
          headSize += take;
        }
        totalBytes += value.length;
        if (maxTotalBytes > 0 && totalBytes > maxTotalBytes) {
          throw new ResponseByteLimitError(maxTotalBytes, contentType, previewText());
        }
      }
      buffer = (buffer + decoder.decode(value, { stream: !done })).replaceAll(
        "\r\n",
        "\n",
      );
      assert(buffer.length <= maxEventBytes, "SSE event exceeds budget");
      let end;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const lines = block.split("\n");
        const data = lines
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).replace(/^ /, ""))
          .join("\n");
        if (data) {
          if (maxThinkingChars > 0) {
            thinkingChars += extractThinkingDeltaChars(data);
            if (thinkingChars > maxThinkingChars) {
              throw new StreamLimitError(
                "thinking_limit",
                maxThinkingChars,
                `SSE thinking output exceeds limit (${thinkingChars} > ${maxThinkingChars} chars)`,
              );
            }
          }
          yield {
            event: lines
              .find((l) => l.startsWith("event:"))
              ?.slice(6)
              .trim(),
            data,
          };
        } else yield { event: "activity", data: "" };
      }
      if (done) {
        if (buffer.trim()) throw Error("Truncated SSE event");
        break;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export class ResponseByteLimitError extends Error {
  readonly code = "RESPONSE_BYTE_LIMIT";
  constructor(
    public readonly limitBytes: number,
    public readonly contentType: string,
    public readonly preview: string,
  ) {
    super(
      `Response exceeds byte limit (${Math.round(limitBytes / (1024 * 1024))}MiB, content-type=${contentType || "unknown"})`,
    );
  }
}

/**
 * Classify a provider HTTP response as SSE or buffered JSON.
 * Handles case-insensitive `text/event-stream` and sniffs the first non-whitespace chunk
 * so gateways/proxies that drop or mislabel `Content-Type` on SSE streams still enter
 * incremental SSE parsing (with RepetitionGuard and idle timeouts) instead of buffering 32MiB.
 */
export async function classifyProviderResponse(
  response: Response,
  signal?: AbortSignal,
  idleMs = 180000,
  maxJsonBytes = 32 * 1024 * 1024,
  maxEventBytes = 8 << 20,
  limits?: SseLimits,
): Promise<
  | { kind: "sse"; stream: AsyncGenerator<{ event?: string; data: string }> }
  | { kind: "json"; body: Buffer }
> {
  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  const sseLimits: SseLimits = {
    maxTotalBytes: limits?.maxTotalBytes ?? maxJsonBytes,
    maxThinkingChars: limits?.maxThinkingChars,
    contentType: limits?.contentType ?? (contentType || "text/event-stream"),
  };
  if (contentType.includes("text/event-stream")) {
    return { kind: "sse", stream: sse(response, signal, idleMs, maxEventBytes, sseLimits) };
  }
  assert(response.body, "Response body missing");
  const reader = providerResponseReader(response);
  const chunks: Uint8Array[] = [];
  const head: Uint8Array[] = [];
  let headSize = 0;
  let size = 0;
  let sniffed = false;
  let handedOff = false;
  const previewText = () =>
    Buffer.concat(head, headSize)
      .subarray(0, 240)
      .toString("utf8")
      .replace(/\s+/g, " ")
      .trim();
  try {
    while (true) {
      signal?.throwIfAborted();
      const { value, done } = await readChunk(reader, signal, idleMs);
      if (done) break;
      if (!value?.length) continue;
      if (headSize < 512) {
        const take = Math.min(value.length, 512 - headSize);
        head.push(value.subarray(0, take));
        headSize += take;
      }
      size += value.length;
      if (size > maxJsonBytes) {
        throw new ResponseByteLimitError(maxJsonBytes, contentType, previewText());
      }
      chunks.push(value);
      if (!sniffed) {
        const sample = Buffer.concat(chunks, Math.min(size, 4096)).toString("utf8");
        const trimmed = sample.replace(/^\uFEFF/, "").replace(/^[ \t\r\n]+/, "");
        // Wait until we have either a clear JSON opener, a complete SSE field prefix, or enough bytes.
        if (trimmed.length >= 6 || trimmed.startsWith("{") || trimmed.startsWith("[") || trimmed.startsWith(":") || trimmed.includes("\n") || size >= 4096) {
          sniffed = true;
          if (looksLikeSsePrefix(sample)) {
            handedOff = true;
            return {
              kind: "sse",
              stream: sseFromReader(reader, chunks, signal, idleMs, maxEventBytes, sseLimits),
            };
          }
        }
      }
    }
    if (!sniffed && size > 0) {
      const sample = Buffer.concat(chunks, Math.min(size, 4096)).toString("utf8");
      if (looksLikeSsePrefix(sample)) {
        handedOff = true;
        return {
          kind: "sse",
          stream: sseFromReader(reader, chunks, signal, idleMs, maxEventBytes, sseLimits),
        };
      }
    }
    return { kind: "json", body: Buffer.concat(chunks, size) };
  } finally {
    if (!handedOff) {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
}
