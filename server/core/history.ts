import { CHROME_TOOLS, LEGACY_CHROME_TOOLS } from "./public-tools";
import type { Message } from "./store";
import { clip, type Obj } from "./util";

const isBrowserToolName = (name: string) => CHROME_TOOLS.has(name) || LEGACY_CHROME_TOOLS.has(name);
const isAppuseToolName = (name: string) => name.startsWith("appuse_") || name.startsWith("jianlai_");
const isUiPolishVisualToolName = (name: string) =>
  name === "ui_capture_element" || name === "ui_visual_diff" || name === "ui_sample_pixels";
/**
 * Quantized epoch stride for DOM & image pruning: historical messages are pruned in discrete
 * batches of `HISTORY_RETENTION_EPOCH` once the active window fills, keeping the historical
 * prompt prefix byte-identical across turns within an epoch for LLM prompt-cache hits.
 */
export const HISTORY_RETENTION_EPOCH = 4;
export const BROWSER_DOM_KEEP_MIN = 2;
export const BROWSER_IMAGE_KEEP_MIN = 2;
export const UI_VISUAL_IMAGE_KEEP_MIN = 3;
export const READ_IMAGE_KEEP_MIN = 3;
export const HISTORY_HYSTERESIS_HIGH_DEFAULT = 10;
export const HISTORY_HYSTERESIS_LOW_DEFAULT = 2;
export const HISTORY_MAX_TOTAL_IMAGES_DEFAULT = 10;

/**
 * Compute how many oldest items to prune so the cutoff only advances in discrete steps of `stride`,
 * keeping between `minKeep` and `minKeep + stride - 1` active items. When `tight` is true
 * (e.g. HTTP 413 / `no output budget` recovery), prunes immediately down to `minKeep`.
 */
export function epochPruneCount(
  total: number,
  minKeep: number,
  stride = HISTORY_RETENTION_EPOCH,
  tight = false,
): number {
  if (total <= minKeep) return 0;
  if (tight || stride <= 1) return total - minKeep;
  if (total < minKeep + stride) return 0;
  return Math.floor((total - minKeep) / stride) * stride;
}
export type Unit = { start: number; end: number; ref?: number; open: boolean };
export const refName = (seq: number) => "m" + String(seq).padStart(5, "0");
export function units(rows: Message[]): Unit[] {
  const out: Unit[] = [];
  let i = 0;
  const text = (m: Message) => m.role === "assistant" && !m.calls?.length;
  while (i < rows.length) {
    const m = rows[i];
    let end = i + 1,
      ref: number | undefined,
      open = false;
    if (m.role === "user") {
      ref = m.seq;
      while (end < rows.length && text(rows[end])) end++;
    } else if (m.role === "assistant" && m.calls?.length) {
      const ids = new Set(m.calls.map((c) => c.id)),
        seen = new Set<string>();
      while (end < rows.length && rows[end].role === "tool") {
        const r = rows[end];
        seen.add(r.callId!);
        ref ??= r.seq;
        end++;
      }
      open = [...ids].some((id) => !seen.has(id));
      if (!open) while (end < rows.length && text(rows[end])) end++;
    }
    out.push({
      start: m.seq ?? i + 1,
      end: rows[end - 1].seq ?? end,
      ref,
      open,
    });
    i = end;
  }
  return out;
}
export function protectedStart(rows: Message[]) {
  const all = units(rows),
    keep = Math.max(0, all.length - 2),
    open = all.findIndex((u) => u.open),
    at = open < 0 ? keep : Math.min(keep, open);
  return all[at]?.start ?? (rows.at(-1)?.seq ?? 0) + 1;
}
function resultBody(m: Message): { prefix: string; value: Obj } | undefined {
  const text = m.text || "",
    tag = /^\[m\d+\]\s*/.exec(text),
    prefix = tag?.[0] || "";
  try {
    return { prefix, value: JSON.parse(text.slice(prefix.length)) };
  } catch {
    return;
  }
}
const privateTools = new Set(["bash", "bash_poll", "read", "glob", "grep", "write", "edit", "mcp", "polaris", "recall", "search_context"]);
// Keep partial/uncertain outcomes even when the full result is archived before projection.
function receiptFields(value: Obj | undefined) {
  const fields: Obj = {};
  for (const k of [
    "status",
    "phaseSession",
    "executor",
    "verificationStatus",
    "restorePoint",
    "inputAttempted",
    "completedActions",
    "verification",
    "exitCode",
    "jobId",
    "error",
    "reason",
    "observationError",
  ]) {
    const v = value?.[k];
    if (typeof v === "boolean" || typeof v === "number" || typeof v === "string") {
      const cap = k === "restorePoint" ? 480 : 240;
      fields[k] = typeof v === "string" ? v.slice(0, cap) : v;
    }
  }
  if (Array.isArray(value?.unmetChecks)) {
    fields.unmetChecks = value.unmetChecks
      .filter((item: unknown): item is string => typeof item === "string")
      .slice(0, 12)
      .map((item: string) => item.slice(0, 120));
  }
  return fields;
}
/** Only the request view changes. Shared instructions, conclusions, plan and switch receipts stay verbatim. */
export function sceneHistory(rows: Message[], scene?: string): Message[] {
  const foreign = new Set<string>();
  return rows.map(row => {
    if (row.role === "tool") {
      if (!foreign.delete(row.callId!)) return row;
      const text = row.text || "";
      if (!row.images?.length && text.length <= 480) return row;
      const parsed = resultBody(row)?.value;
      const receipt = receiptFields(parsed);
      for (const k of ["tab", "tabTag", "documentPath", "archivePath"]) if (typeof parsed?.[k] === "string") receipt[k] = parsed[k];
      const parsedImages = Array.isArray(parsed?.images) ? parsed.images : [];
      const files = (parsedImages.length ? parsedImages : row.images || [])
        .slice(-8)
        .map((im: any) => im.url || im.path || im.blobId)
        .filter(Boolean);
      return { ...row, images: undefined, text: `[Scene receipt #${row.seq}; original: recall(positions:[${row.seq}]); do not replay] ` +
        JSON.stringify({ ...receipt, ...(files?.length ? { files } : {}), ...(row.error || !Object.keys(receipt).length ? { excerpt: text.slice(0, 180) } : {}) }) };
    }
    foreign.clear();
    if (!row.calls?.length) return row;
    const { toolScene, ...m } = row;
    if (!scene || toolScene === scene) return m;
    let changed = false;
    const calls = row.calls.map(c => {
      // Legacy batches have no provenance: Chrome alone unambiguously identifies its scene.
      if (!(toolScene ? privateTools.has(c.name) || isBrowserToolName(c.name) || c.name.startsWith("jianlai_") || c.name.startsWith("appuse_") : scene !== "computer" && isBrowserToolName(c.name))) return c;
      foreign.add(c.id);
      changed = true;
      if (JSON.stringify(c.arguments).length <= 320) return c;
      return { ...c, arguments: { archived: `see original batch #${row.seq}`, ...(typeof c.arguments.path === "string" ? { path: c.arguments.path.slice(0, 240) } : {}) } };
    });
    return changed ? { ...m, calls, thinking: undefined, opaque: undefined, signature: undefined } : m;
  });
}
export type HistoryEvictionState = {
  dom: Record<string, number>;
  images: Record<string, number>;
};

export type HistoryHysteresisOptions = {
  watermarks: HistoryEvictionState;
  /** Retain up to `high` un-evicted results per stream before batch-evicting down to `low` (default 10). */
  high?: number;
  /** Number of recent results retained per stream after a batch eviction (default 2). */
  low?: number;
  /** Number of recent visual results retained for `ui_capture_element`/`ui_visual_diff` after batch eviction (default 3). */
  uiLow?: number;
  /** Global cap on retained browser/appuse/uiVisual images across all streams (default 10). */
  maxTotalImages?: number;
  /** Called whenever any stream watermark advances so callers can persist eviction state. */
  onAdvance?: () => void;
};

export type HistoryProjectionOptions = {
  trimImages?: boolean;
  hysteresis?: HistoryHysteresisOptions;
  /** When true, messages were already projected (e.g. by Context.promptView) and must not be re-trimmed. */
  skipImageTrim?: boolean;
};

export function promptHistory(
  input: Message[],
  options: HistoryProjectionOptions = {},
): Message[] {
  const rows: Message[] = [],
    pending = new Map<string, string>();
  const close = () => {
    for (const [id, name] of pending)
      rows.push({
        role: "tool",
        callId: id,
        name,
        error: true,
        text: "Interrupted or missing tool result. It may have executed; inspect actual state, do not replay automatically.",
      });
    pending.clear();
  };
  for (const original of input) {
    const m = { ...original };
    if (m.runtime === "turn_aborted") m.role = "user";
    if (m.role === "tool") {
      if (!m.callId || !pending.has(m.callId)) continue;
      pending.delete(m.callId);
      rows.push(m);
      continue;
    }
    close();
    if (m.calls?.length) {
      const seen = new Set<string>();
      m.calls = m.calls.filter((c) => {
        if (!c.id || seen.has(c.id)) return false;
        seen.add(c.id);
        pending.set(c.id, c.name);
        return true;
      });
    }
    rows.push(m);
  }
  close();
  if (options.hysteresis) {
    return projectHysteresis(rows, options, true);
  }
  const domEntries = new Map<
    string,
    Array<{ idx: number; kind: "browser" | "appuse"; parsed: { prefix: string; value: Obj } }>
  >();
  for (let i = 0; i < rows.length; i++) {
    const m = rows[i];
    if (m.role !== "tool") continue;
    const browser = isBrowserToolName(m.name || ""),
      appuse = !browser && isAppuseToolName(m.name || "");
    if (!browser && !appuse) continue;
    const parsed = resultBody(m),
      value = parsed?.value;
    if (!value) continue;
    if (browser) {
      const tab = value.tabTag ?? value.tab;
      // An archived observation keeps documentPath; its preview stands in for pages / frameStream.
      const hasDom = Boolean(
        value.pages?.length ||
          value.frameStream?.length ||
          typeof value.elements === "string" ||
          typeof value.text === "string" ||
          (value.archivePath && value.documentPath && value.preview),
      );
      if (tab && hasDom) {
        const key = `browser:${tab}`;
        let list = domEntries.get(key);
        if (!list) domEntries.set(key, (list = []));
        list.push({ idx: i, kind: "browser", parsed: parsed! });
      }
    } else {
      const hasControls = Boolean(
        (Array.isArray(value.elements) && value.elements.length) ||
          typeof value.elements === "string" ||
          (Array.isArray(value.items) && value.items.length),
      );
      if (!hasControls) continue;
      const stream =
        value.images?.[0]?.frameStream ||
        value.images?.[0]?.imageId ||
        (value.windowId != null ? `win-${value.windowId}` : "desktop");
      const key = `appuse:${stream}`;
      let list = domEntries.get(key);
      if (!list) domEntries.set(key, (list = []));
      list.push({ idx: i, kind: "appuse", parsed: parsed! });
    }
  }
  const tight = Boolean(options.trimImages);
  for (const list of domEntries.values()) {
    const pruneCount = epochPruneCount(list.length, BROWSER_DOM_KEEP_MIN, HISTORY_RETENTION_EPOCH, tight);
    for (let pos = 0; pos < pruneCount; pos++) {
      const { idx, kind, parsed } = list[pos];
      const value = parsed.value;
      if (kind === "browser") {
        const { pages: _pages, frameStream: _frameStream, preview: _preview, elements: _elements, text: _text, ...rest } = value;
        rest.domOmitted = rest.documentPath
          ? `[DOM 已移出上下文：${rest.documentPath}，需要时用 read 分页读回]`
          : "该标签仅保留最近两次 DOM；旧观察正文已省略。";
        rows[idx] = { ...rows[idx], text: parsed.prefix + JSON.stringify(rest) };
      } else {
        const { elements: _elements, items: _items, ...rest } = value;
        rest.elementsOmitted = "仅保留最近两次桌面控件清单；旧控件列表已省略。";
        rows[idx] = { ...rows[idx], text: parsed.prefix + JSON.stringify(rest) };
      }
    }
  }
  return historyImages(rows, options);
}

export const TOOL_OUTPUT_CONTEXT_MAX_BYTES = 32 * 1024;
/** Polaris assembles disk-verified multi-file source; match Nova Lyra's 3 MiB budget instead of truncating at 32 KiB. */
export const POLARIS_OUTPUT_MAX_BYTES = 3 * 1024 * 1024;

function truncateUtf8Head(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let end = Math.max(0, maxBytes);
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString("utf8");
}

function truncateUtf8Tail(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let start = Math.max(0, buf.length - maxBytes);
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
  return buf.subarray(start).toString("utf8");
}

/** Govern oversized plain-text tool output (Nova Lyra parity: 60% head + 40% tail + archive path). */
export function governToolText(raw: string, maxBytes: number, archivePath?: string, warning?: string): string {
  const originalBytes = Buffer.byteLength(raw, "utf8");
  if (originalBytes <= maxBytes) return raw;
  const location = archivePath
    ? ` archived at ${archivePath}; use read with offset/limit to inspect it`
    : "";
  const warn = warning ? `; ${warning}` : "";
  const notice = `\n\n…[elided tool result — ${originalBytes} bytes${location}${warn}]\n\n`;
  const budget = Math.max(0, maxBytes - Buffer.byteLength(notice, "utf8"));
  const headBudget = Math.floor((budget * 3) / 5);
  const tailBudget = Math.max(0, budget - headBudget);
  return `${truncateUtf8Head(raw, headBudget)}${notice}${truncateUtf8Tail(raw, tailBudget)}`;
}

const COMPACT_FALLBACK_KEYS = [
  "status", "ok", "tab", "url", "title", "snapshotId", "basedOnSnapshotId", "documentPath",
  "archivePath", "archivedToolOutput", "archiveWarning", "truncated", "images", "coordinateSpace",
  "tabTag", "browserId", "completed", "completedActions", "actions", "verification", "vision",
  "steps", "altairRun", "overlay", "scrollHint", "reason", "inputAttempted", "error", "observationError",
  "nextCall", "nextArguments", "nextTool",
] as const;

function boundBrowserValue(value: any, limit: number, key: string): any {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    if (key === "elements" && value.length > limit) {
      let kept = "";
      for (const line of value.split("\n")) {
        if (kept && kept.length + line.length + 1 > limit) break;
        kept += (kept ? "\n" : "") + line;
        if (kept.length >= limit) break;
      }
      return `${kept}\n…[compacted]`;
    }
    if (["text", "name", "region", "action", "evidence"].includes(key) && value.length > limit) {
      return `${value.slice(0, limit)}…[compacted]`;
    }
    return value;
  }
  if (Array.isArray(value)) {
    const count =
      key === "items" || key === "headings" || key === "canvases"
        ? Math.max(1, Math.floor(limit / 100))
        : key === "rows"
          ? Math.max(1, Math.floor(limit / 400))
          : value.length;
    const childKey = key === "rows" ? "cells" : key;
    return value.slice(0, count).map((v) => boundBrowserValue(v, limit, childKey));
  }
  if (typeof value === "object") {
    const out: Obj = {};
    let inlineTruncated = false;
    for (const [k, v] of Object.entries(value)) {
      const next = boundBrowserValue(v, limit, k);
      out[k] = next;
      if (["items", "text", "headings", "elements"].includes(k) && next !== v) {
        if (Array.isArray(v) && Array.isArray(next) ? next.length < v.length : JSON.stringify(next) !== JSON.stringify(v)) {
          inlineTruncated = true;
        }
      }
    }
    if (Array.isArray(value.rows) && Array.isArray(out.rows) && value.rows.length > out.rows.length) {
      out.returnedRows = out.rows.length;
      out.previewTruncated = true;
    }
    if (inlineTruncated) out.inlineTruncated = true;
    return out;
  }
  return value;
}

/**
 * Structured browser/desktop result compaction (Nova tools.rs::compact_browser_result parity):
 * keeps valid JSON under `maxBytes`, progressively shrinking DOM text/items/rows before metadata/IDs/decisions.
 */
export function compactBrowserResult(
  value: Obj,
  maxBytes = TOOL_OUTPUT_CONTEXT_MAX_BYTES,
  archivePath?: string,
  warning?: string,
): string {
  const nextRead =
    "Bounded preview: missing targets or rows are not absent. Use browser_view(query=...), appuse_view, documentPath or archivePath with read(offset/limit) for exact evidence.";
  let limit = 4000;
  for (;;) {
    const compact: Obj = boundBrowserValue(value, limit, "");
    compact.contextCompacted = true;
    compact.truncated = true;
    if (archivePath) {
      compact.archivePath = archivePath;
      compact.archivedToolOutput = archivePath;
    }
    if (warning) compact.archiveWarning = warning;
    compact.nextRead = nextRead;
    const text = JSON.stringify(compact);
    if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
    if (limit <= 125) {
      const fallback: Obj = {
        contextCompacted: true,
        evidenceOmitted: true,
        truncated: true,
        ...(archivePath ? { archivePath, archivedToolOutput: archivePath } : {}),
        ...(warning ? { archiveWarning: warning } : {}),
        nextRead: "Read archivePath/documentPath before judging task completion.",
      };
      for (const k of COMPACT_FALLBACK_KEYS) {
        if (compact[k] !== undefined) fallback[k] = compact[k];
      }
      return JSON.stringify(fallback);
    }
    limit = Math.floor(limit / 2);
  }
}

function safeSliceEnd(text: string, end: number): number {
  if (end <= 0) return 0;
  if (end >= text.length) return text.length;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) return end - 1;
  return end;
}

function fitPhaseResultJson(
  base: Obj,
  rawResult: string | undefined,
  archivePath: string,
  maxBytes: number,
): string | undefined {
  if (rawResult === undefined) {
    const out = JSON.stringify(base);
    return Buffer.byteLength(out, "utf8") <= maxBytes ? out : undefined;
  }
  const emptyObj: Obj = { ...base, result: "" };
  const emptyJson = JSON.stringify(emptyObj);
  if (Buffer.byteLength(emptyJson, "utf8") > maxBytes) return undefined;

  const fullSuffix = `\n\n…[阶段正文已截断归档，完整内容见 ${archivePath}，可用 read 按 offset/limit 或 phase_context(op="read_phase") 读取]`;
  const shortSuffix = "\n…[archived]";
  const suffix =
    Buffer.byteLength(JSON.stringify({ ...base, result: fullSuffix }), "utf8") <= maxBytes
      ? fullSuffix
      : Buffer.byteLength(JSON.stringify({ ...base, result: shortSuffix }), "utf8") <= maxBytes
        ? shortSuffix
        : "";

  let lo = 0;
  let hi = rawResult.length;
  let best = JSON.stringify({ ...base, result: suffix });
  while (lo <= hi) {
    const mid = safeSliceEnd(rawResult, (lo + hi) >> 1);
    const candidate = JSON.stringify({ ...base, result: rawResult.slice(0, mid) + suffix });
    if (Buffer.byteLength(candidate, "utf8") <= maxBytes) {
      best = candidate;
      const nextLo = mid + 1;
      lo = nextLo > (lo + hi) >> 1 ? nextLo : ((lo + hi) >> 1) + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

function trimEvidenceForBudget(evidence: Obj, keep: number, strCap: number): Obj {
  const out: Obj = {};
  for (const [k, v] of Object.entries(evidence)) {
    if (Array.isArray(v)) {
      const sliced = keep <= 0 ? [] : v.slice(-keep);
      out[k] = sliced.map((item) => {
        if (typeof item === "string") return item.length > strCap ? item.slice(0, strCap) + "…" : item;
        if (item && typeof item === "object") {
          const copy: Obj = {};
          for (const [ik, iv] of Object.entries(item)) {
            copy[ik] = typeof iv === "string" && iv.length > strCap ? iv.slice(0, strCap) + "…" : iv;
          }
          return copy;
        }
        return item;
      });
    } else if (typeof v === "string") {
      out[k] = v.length > strCap ? v.slice(0, strCap) + "…" : v;
    } else {
      out[k] = v;
    }
  }
  return out;
}

const SACRED_PHASE_KEYS = [
  "phaseSession",
  "executor",
  "status",
  "verificationStatus",
  "unmetChecks",
  "restorePoint",
  "checkpointed",
  "executionTarget",
  "resumed",
  "diagnostics",
  "resultArchived",
  "resultArchivePath",
  "truncated",
  "archiveWarning",
] as const;

/**
 * Compact an oversized phase receipt (> maxBytes) while preserving top-level structural
 * metadata (`phaseSession`, `executor`, `status`, `verificationStatus`, `unmetChecks`,
 * `restorePoint`, `evidence`, `cliActivity`, `diagnostics`, etc.) and truncating `result`
 * to fit strictly within `maxBytes` UTF-8 bytes.
 */
export function compactPhaseResult(
  raw: string,
  archivePath: string,
  maxBytes = TOOL_OUTPUT_CONTEXT_MAX_BYTES,
  warning?: string,
): string | undefined {
  if (typeof raw !== "string" || Buffer.byteLength(raw, "utf8") <= maxBytes) return undefined;
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    typeof parsed.phaseSession !== "string" ||
    !parsed.phaseSession
  ) {
    return undefined;
  }

  const rawResult = typeof parsed.result === "string" ? parsed.result : undefined;
  const compacted: Obj = { ...parsed };
  delete compacted.result;
  compacted.resultArchived = true;
  compacted.resultArchivePath = archivePath;
  compacted.truncated = true;
  if (warning) compacted.archiveWarning = warning;

  const tryFit = (obj: Obj) => fitPhaseResultJson(obj, rawResult, archivePath, maxBytes);

  let fitted = tryFit(compacted);
  if (fitted) return fitted;

  // Step A: drop redundant crash digest if present.
  if ("digest" in compacted) {
    delete compacted.digest;
    fitted = tryFit(compacted);
    if (fitted) return fitted;
  }

  // Step B: progressively trim cliActivity.steps while keeping omitted count accurate.
  if (compacted.cliActivity && typeof compacted.cliActivity === "object" && Array.isArray(compacted.cliActivity.steps)) {
    const origSteps = compacted.cliActivity.steps as any[];
    const origOmitted = Number(compacted.cliActivity.omitted) || 0;
    for (const keep of [Math.floor(origSteps.length / 2), 16, 8, 4, 0]) {
      if (keep >= origSteps.length) continue;
      compacted.cliActivity = {
        steps: keep > 0 ? origSteps.slice(-keep) : [],
        omitted: origOmitted + (origSteps.length - keep),
      };
      fitted = tryFit(compacted);
      if (fitted) return fitted;
    }
  }

  // Step C: conservatively trim evidence arrays/strings while preserving core structure.
  if (compacted.evidence && typeof compacted.evidence === "object" && !Array.isArray(compacted.evidence)) {
    const origEvidence = compacted.evidence as Obj;
    for (const [keep, strCap] of [
      [12, 240],
      [6, 160],
      [3, 120],
      [1, 80],
      [0, 60],
    ] as const) {
      compacted.evidence = trimEvidenceForBudget(origEvidence, keep, strCap);
      fitted = tryFit(compacted);
      if (fitted) return fitted;
    }
  }

  // Step D: trim `next` and drop non-sacred keys while still preserving sacred phase fields.
  if (typeof compacted.next === "string" && compacted.next.length > 200) {
    compacted.next = compacted.next.slice(0, 200) + "…";
    fitted = tryFit(compacted);
    if (fitted) return fitted;
  }

  const minimal: Obj = {};
  for (const k of SACRED_PHASE_KEYS) {
    if (compacted[k] !== undefined) minimal[k] = compacted[k];
  }
  fitted = tryFit(minimal);
  if (fitted) return fitted;

  // Step E: extreme budget fallback — keep sacred identifiers even if maxBytes is tiny.
  const core: Obj = {
    phaseSession: compacted.phaseSession,
    ...(compacted.executor !== undefined ? { executor: compacted.executor } : {}),
    ...(compacted.status !== undefined ? { status: compacted.status } : {}),
    ...(compacted.verificationStatus !== undefined ? { verificationStatus: compacted.verificationStatus } : {}),
    ...(compacted.unmetChecks !== undefined ? { unmetChecks: compacted.unmetChecks } : {}),
    ...(compacted.restorePoint !== undefined ? { restorePoint: compacted.restorePoint } : {}),
    resultArchived: true,
    resultArchivePath: archivePath,
    truncated: true,
  };
  const coreFitted = tryFit(core);
  if (coreFitted) return coreFitted;
  if (typeof core.restorePoint === "string") {
    core.restorePoint = core.restorePoint.slice(0, 120);
  }
  return tryFit(core) ?? JSON.stringify(rawResult !== undefined ? { ...core, result: "" } : core);
}

/** Text kept in context for an oversized JSON result. Browser/desktop results use structured compaction. */
export function archivedResult(name: string, value: Obj, raw: string, archivePath: string, warning?: string) {
  if ((isBrowserToolName(name) || isAppuseToolName(name)) && value && typeof value === "object") {
    return compactBrowserResult(value, TOOL_OUTPUT_CONTEXT_MAX_BYTES, archivePath, warning);
  }
  if (value && typeof value === "object" && typeof value.phaseSession === "string" && value.phaseSession) {
    const compacted = compactPhaseResult(raw, archivePath, TOOL_OUTPUT_CONTEXT_MAX_BYTES, warning);
    if (compacted) return compacted;
  }
  const tail = { archivePath, truncated: true, ...(warning ? { archiveWarning: warning } : {}), next: "完整结果已保存于 archivePath，用 read 按 offset/limit 分页读，hasMore 时从 nextOffset 继续" };
  return JSON.stringify({ ...receiptFields(value), preview: clip(raw, 32000), ...tail });
}

/**
 * Chrome & appuse images show a page/desktop state that later operations make stale: per stream only the image pixels of
 * the latest two image-bearing results stay on the wire (all images of one result together, duplicate frames counted once)
 * to keep request payloads small; compact evidence references (url/path/snapshotId) remain in tool JSON so earlier
 * screenshots stay citable as evidence, and pixels remain readable with read. Other tools' images may stay useful and are
 * only trimmed beyond two when trimImages is set.
 */
function compactImageRef(im: unknown): Obj | undefined {
  if (!im || typeof im !== "object") return undefined;
  const src = im as Obj;
  const ref: Obj = {};
  if (typeof src.imageId === "string" && src.imageId) ref.imageId = src.imageId;
  if (typeof src.snapshotId === "string" && src.snapshotId) ref.snapshotId = src.snapshotId;
  if (typeof src.url === "string" && src.url) ref.url = src.url;
  if (typeof src.path === "string" && src.path) ref.path = src.path;
  if (typeof src.tile === "number") ref.tile = src.tile;
  return Object.keys(ref).length ? ref : undefined;
}

type ImageKind = "chrome" | "appuse" | "uiVisual" | "read" | "other";

function omitRowImages(
  m: Message,
  keep: boolean[],
  kind: ImageKind,
  parsed: { prefix: string; value: Obj } | undefined,
): Message {
  const valueImages = Array.isArray(parsed?.value.images) ? parsed.value.images : undefined;
  const omitted = m.images!
    .map((image, j) => {
      if (keep[j]) return undefined;
      if (typeof valueImages?.[j]?.path === "string" && valueImages[j].path) return valueImages[j].path;
      if (image.path) return image.path;
      if (kind === "read") {
        return image.url || (image.blobId ? `sqlite:blob/${image.blobId}` : undefined);
      }
      return undefined;
    })
    .filter((path, j, all): path is string => Boolean(path) && all.indexOf(path) === j);
  const notice =
    kind === "chrome"
      ? `[截图已移出上下文：${omitted.join("，")}，保留的 images 引用仍可直接用于证据交付；需回看画面用 read 读回，看页面现状请重新截图]`
      : kind === "appuse"
        ? `[桌面截图已移出上下文：${omitted.join("，")}，保留的 images 引用仍可直接用于证据交付；需回看画面用 read 或 appuse_recall 读回，看桌面现状请重新观察]`
        : kind === "read"
          ? omitted.length
            ? `[imagesOmitted: 读取图片已移出上下文（${omitted.join("，")}），原始文件保留，需要时可用 read 重新查看]`
            : "[imagesOmitted: Older read images omitted from model view; original images/metadata remain archived.]"
          : "Older tool images omitted from model view; original images/metadata remain archived.";
  const preservedImages = keep.some(Boolean)
    ? valueImages
    : valueImages?.map(compactImageRef).filter((ref): ref is Obj => Boolean(ref));
  return {
    ...m,
    images: m.images!.filter((_, j) => keep[j]),
    text: parsed
      // Pixels leave the request payload, while compact evidence refs (url/path/snapshotId) remain citable in tool JSON.
      ? parsed.prefix + JSON.stringify({ ...parsed.value, images: preservedImages?.length ? preservedImages : undefined, imagesOmitted: notice })
      : (m.text || "") + "\n" + (notice.startsWith("[") ? notice : "[" + notice + "]"),
  };
}

type DomHysteresisItem = {
  index: number;
  seq: number;
  kind: "browser" | "appuse";
  parsed: { prefix: string; value: Obj };
};

type ImageHysteresisItem = {
  index: number;
  seq: number;
  key: string;
  kind: ImageKind;
  parsed: { prefix: string; value: Obj } | undefined;
  imageCount: number;
};

function appuseStreamKey(value: Obj | undefined, rowImages?: Message["images"]): string {
  const stream =
    value?.images?.[0]?.frameStream ||
    (rowImages?.[0] as Obj | undefined)?.frameStream ||
    value?.images?.[0]?.imageId ||
    (value?.windowId != null ? `win-${value.windowId}` : "desktop");
  return `appuse:${String(stream)}`;
}

function advanceStreamWatermark(
  wm: Record<string, number>,
  key: string,
  items: Array<{ seq: number }>,
  keepCount: number,
): boolean {
  const cut = wm[key] ?? 0;
  const active = items.filter((it) => it.seq > cut);
  if (active.length <= keepCount) return false;
  const nextCut = active[active.length - keepCount - 1].seq;
  if (nextCut <= cut) return false;
  wm[key] = nextCut;
  return true;
}

function resolveHysteresisBounds(options: HistoryProjectionOptions) {
  const h = options.hysteresis!;
  const low = Math.max(1, h.low ?? HISTORY_HYSTERESIS_LOW_DEFAULT);
  const uiLow = Math.max(1, h.uiLow ?? UI_VISUAL_IMAGE_KEEP_MIN);
  const readLow = options.trimImages ? Math.min(2, READ_IMAGE_KEEP_MIN) : READ_IMAGE_KEEP_MIN;
  const rawHigh = h.high ?? HISTORY_HYSTERESIS_HIGH_DEFAULT;
  const high = options.trimImages ? low : Math.max(low, rawHigh);
  const uiHigh = options.trimImages ? uiLow : Math.max(uiLow, rawHigh);
  const readHigh = options.trimImages ? readLow : Math.max(readLow, rawHigh);
  const rawMaxTotal = h.maxTotalImages ?? Math.max(HISTORY_MAX_TOTAL_IMAGES_DEFAULT, high);
  const maxTotalImages = options.trimImages ? low : Math.max(low, rawMaxTotal);
  return { low, uiLow, readLow, high, uiHigh, readHigh, maxTotalImages };
}

/**
 * Stepped hysteresis projection with lockstep DOM/image watermark co-advancement.
 * Whenever a stream's DOM count, its image count, or the global retained image cap crosses `high`,
 * both `watermarks.dom` and `watermarks.images` advance monotonically down to `low` on the same turn
 * so mid-history prefix mutations coalesce instead of firing out of phase on back-to-back turns.
 */
function projectHysteresis(
  rows: Message[],
  options: HistoryProjectionOptions,
  includeDom: boolean,
): Message[] {
  const bounds = resolveHysteresisBounds(options);
  const domWm = options.hysteresis!.watermarks.dom;
  const imgWm = options.hysteresis!.watermarks.images;
  const includeImages = !options.skipImageTrim;

  const domStreams = includeDom ? new Map<string, DomHysteresisItem[]>() : undefined;
  const imageStreams = includeImages ? new Map<string, ImageHysteresisItem[]>() : undefined;
  const mediaIndices: number[] = [];
  const otherIndices: number[] = [];

  for (let i = 0; i < rows.length; i++) {
    const m = rows[i];
    if (m.role !== "tool") continue;
    const name = m.name || "";
    const browser = isBrowserToolName(name);
    const appuse = !browser && isAppuseToolName(name);
    const uiVisual = !browser && !appuse && isUiPolishVisualToolName(name);
    const isRead = !browser && !appuse && !uiVisual && name === "read";
    const hasImages = Boolean(m.images?.length);
    const seq = m.seq ?? (i + 1);

    let parsed: { prefix: string; value: Obj } | undefined;
    let parsedReady = false;
    const getParsed = () => {
      if (!parsedReady) {
        parsed = resultBody(m);
        parsedReady = true;
      }
      return parsed;
    };

    if (domStreams && (browser || appuse)) {
      const p = getParsed();
      const value = p?.value;
      if (value) {
        if (browser) {
          const tab = value.tabTag ?? value.tab;
          const hasDom = Boolean(
            value.pages?.length ||
              value.frameStream?.length ||
              typeof value.elements === "string" ||
              typeof value.text === "string" ||
              (value.archivePath && value.documentPath && value.preview),
          );
          if (tab && hasDom) {
            const key = `browser:${tab}`;
            let list = domStreams.get(key);
            if (!list) domStreams.set(key, (list = []));
            list.push({ index: i, seq, kind: "browser", parsed: p! });
          }
        } else {
          const hasControls = Boolean(
            (Array.isArray(value.elements) && value.elements.length) ||
              typeof value.elements === "string" ||
              (Array.isArray(value.items) && value.items.length),
          );
          if (hasControls) {
            const key = appuseStreamKey(value, m.images);
            let list = domStreams.get(key);
            if (!list) domStreams.set(key, (list = []));
            list.push({ index: i, seq, kind: "appuse", parsed: p! });
          }
        }
      }
    }

    if (imageStreams && hasImages) {
      if (!browser && !appuse && !uiVisual && !isRead) {
        otherIndices.push(i);
        continue;
      }
      const kind: ImageKind = browser
        ? "chrome"
        : appuse
          ? "appuse"
          : uiVisual
            ? "uiVisual"
            : "read";
      const p = getParsed();
      const mediaUrl =
        browser && p?.value?.mediaReady && typeof p.value.url === "string"
          ? p.value.url.trim().replace(/#.*$/, "")
          : "";
      if (mediaUrl) {
        mediaIndices.push(i);
        continue;
      }
      const key = browser
        ? `browser:${String(p?.value.tabTag ?? p?.value.tab ?? "")}`
        : uiVisual
          ? `ui:${m.name}`
          : isRead
            ? "read"
            : appuseStreamKey(p?.value, m.images);
      let list = imageStreams.get(key);
      if (!list) imageStreams.set(key, (list = []));
      list.push({
        index: i,
        seq,
        key,
        kind,
        parsed: p,
        imageCount: m.images!.length,
      });
    }
  }

  let advanced = false;
  const triggeredStreams = new Set<string>();
  let globalImageTriggered = false;

  // 1. Per-stream DOM hysteresis: retain up to `high`, batch-evict down to `low`.
  if (domStreams) {
    for (const [key, items] of domStreams) {
      const cut = domWm[key] ?? 0;
      const active = items.filter((it) => it.seq > cut);
      if (active.length > bounds.high) {
        if (advanceStreamWatermark(domWm, key, items, bounds.low)) {
          advanced = true;
          triggeredStreams.add(key);
        }
      }
    }
  }

  if (imageStreams) {
    // 2. Per-stream image hysteresis + lockstep co-advancement for streams whose DOM just triggered.
    for (const [key, items] of imageStreams) {
      const kind = items[0].kind;
      const streamLow = kind === "uiVisual" ? bounds.uiLow : kind === "read" ? bounds.readLow : bounds.low;
      const streamHigh = kind === "uiVisual" ? bounds.uiHigh : kind === "read" ? bounds.readHigh : bounds.high;
      const cut = imgWm[key] ?? 0;
      const active = items.filter((it) => it.seq > cut);
      const crossedHigh = active.length > streamHigh;
      if (crossedHigh || triggeredStreams.has(key)) {
        if (advanceStreamWatermark(imgWm, key, items, streamLow)) {
          advanced = true;
          if (crossedHigh) triggeredStreams.add(key);
        }
      }
    }

    // 3. Global retained image cap across browser/appuse/uiVisual streams: batch-evict oldest surviving results when total > maxTotalImages.
    const surviving: ImageHysteresisItem[] = [];
    for (const items of imageStreams.values()) {
      for (const it of items) {
        if (it.kind === "read") continue;
        if (it.seq > (imgWm[it.key] ?? 0)) surviving.push(it);
      }
    }
    surviving.sort((a, b) => a.seq - b.seq || a.index - b.index);
    let totalImages = surviving.reduce((sum, it) => sum + it.imageCount, 0);
    if (totalImages > bounds.maxTotalImages) {
      const targetImages = Math.min(bounds.low, bounds.maxTotalImages);
      for (let k = 0; k < surviving.length - 1 && totalImages > targetImages; k++) {
        const it = surviving[k];
        if (it.seq > (imgWm[it.key] ?? 0)) {
          imgWm[it.key] = it.seq;
          advanced = true;
          globalImageTriggered = true;
          triggeredStreams.add(it.key);
        }
        totalImages -= it.imageCount;
      }
    }
  }

  // 4. Lockstep DOM co-advancement whenever a stream's images crossed `high` or the global image cap evicted.
  if (domStreams) {
    for (const [key, items] of domStreams) {
      if (!globalImageTriggered && !triggeredStreams.has(key)) continue;
      if (advanceStreamWatermark(domWm, key, items, bounds.low)) {
        advanced = true;
      }
    }
  }

  if (advanced) options.hysteresis!.onAdvance?.();

  // 5. Apply DOM omission for all items at or below their stream's monotonic DOM watermark.
  const domOmittedIndices = new Set<number>();
  if (domStreams) {
    for (const [key, items] of domStreams) {
      const cut = domWm[key] ?? 0;
      if (cut <= 0) continue;
      for (const it of items) {
        if (it.seq > cut) continue;
        const m = rows[it.index];
        const value = it.parsed.value;
        if (it.kind === "browser") {
          const { pages: _pages, frameStream: _frameStream, preview: _preview, elements: _elements, text: _text, ...rest } = value;
          rest.domOmitted = rest.documentPath
            ? `[DOM 已移出上下文：${rest.documentPath}，需要时用 read 分页读回]`
            : "该标签仅保留最近两次 DOM；旧观察正文已省略。";
          rows[it.index] = { ...m, text: it.parsed.prefix + JSON.stringify(rest) };
        } else {
          const { elements: _elements, items: _items, ...rest } = value;
          rest.elementsOmitted = "仅保留最近两次桌面控件清单；旧控件列表已省略。";
          rows[it.index] = { ...m, text: it.parsed.prefix + JSON.stringify(rest) };
        }
        domOmittedIndices.add(it.index);
      }
    }
  }

  if (imageStreams) {
    // 6. Apply image omission for all items at or below their stream's monotonic image watermark.
    for (const items of imageStreams.values()) {
      for (const it of items) {
        if (it.seq > (imgWm[it.key] ?? 0)) continue;
        const m = rows[it.index];
        const freshParsed = domOmittedIndices.has(it.index) ? resultBody(m) : it.parsed;
        rows[it.index] = omitRowImages(
          m,
          m.images!.map(() => false),
          it.kind,
          freshParsed,
        );
      }
    }

    // 7. Preserve standalone mediaReady docs (up to 6 distinct URLs per tab).
    if (mediaIndices.length) {
      const mediaTabs = new Map<string, { paths: Set<string>; mediaUrls: Set<string> }>();
      for (let k = mediaIndices.length - 1; k >= 0; k--) {
        const idx = mediaIndices[k];
        const m = rows[idx];
        const parsed = resultBody(m);
        const key = `browser:${String(parsed?.value.tabTag ?? parsed?.value.tab ?? "")}`;
        let tab = mediaTabs.get(key);
        if (!tab) mediaTabs.set(key, (tab = { paths: new Set(), mediaUrls: new Set() }));
        const mediaUrl = String(parsed?.value.url || "").trim().replace(/#.*$/, "");
        const allowMedia = !tab.mediaUrls.has(mediaUrl) && tab.mediaUrls.size < 6;
        const keep = m.images!.map((image) => allowMedia && !(image.path && tab.paths.has(image.path)));
        m.images!.forEach((image, j) => {
          if (keep[j] && image.path) tab.paths.add(image.path);
        });
        if (keep.some(Boolean)) tab.mediaUrls.add(mediaUrl);
        if (!keep.every(Boolean)) rows[idx] = omitRowImages(m, keep, "chrome", parsed);
      }
    }

    // 8. Trim non-browser/appuse/uiVisual/read tool images only when trimImages is active.
    if (options.trimImages && otherIndices.length > 2) {
      for (let k = 0; k < otherIndices.length - 2; k++) {
        const idx = otherIndices[k];
        const m = rows[idx];
        rows[idx] = omitRowImages(m, m.images!.map(() => false), "other", undefined);
      }
    }
  }

  return rows;
}

export function historyImages(
  input: Message[],
  options: HistoryProjectionOptions = {},
): Message[] {
  if (options.skipImageTrim) return input;
  const rows = [...input];
  if (options.hysteresis) {
    return projectHysteresis(rows, options, false);
  }
  type Entry = {
    idx: number;
    kind: ImageKind;
    parsed?: { prefix: string; value: Obj };
    keep: boolean[];
    mediaUrl?: string;
  };
  const tight = Boolean(options.trimImages);
  const streams = new Map<string, { minKeep: number; dedupPaths: boolean; entries: Entry[] }>();
  const mediaStreams = new Map<string, Entry[]>();
  const otherEntries: Entry[] = [];
  const allEntries: Entry[] = [];

  for (let i = 0; i < rows.length; i++) {
    const m = rows[i];
    if (m.role !== "tool" || !m.images?.length) continue;
    const chrome = isBrowserToolName(m.name || ""),
      appuse = !chrome && isAppuseToolName(m.name || ""),
      uiVisual = !chrome && !appuse && isUiPolishVisualToolName(m.name || ""),
      isRead = !chrome && !appuse && !uiVisual && m.name === "read";
    const kind: ImageKind = chrome
      ? "chrome"
      : appuse
        ? "appuse"
        : uiVisual
          ? "uiVisual"
          : isRead
            ? "read"
            : "other";
    const parsed = chrome || appuse || uiVisual || isRead ? resultBody(m) : undefined;
    const entry: Entry = { idx: i, kind, parsed, keep: m.images.map(() => true) };
    allEntries.push(entry);

    if (chrome || appuse || uiVisual) {
      const key = chrome
        ? `browser:${String(parsed?.value.tabTag ?? parsed?.value.tab ?? "")}`
        : uiVisual
          ? `ui:${m.name}`
          : `appuse:${String(
              parsed?.value.images?.[0]?.frameStream ??
                (m.images[0] as Obj)?.frameStream ??
                parsed?.value.images?.[0]?.imageId ??
                (parsed?.value.windowId != null ? `win-${parsed.value.windowId}` : "desktop"),
            )}`;
      const mediaUrl =
        chrome && parsed?.value?.mediaReady && typeof parsed.value.url === "string"
          ? parsed.value.url.trim().replace(/#.*$/, "")
          : "";
      if (mediaUrl) {
        entry.mediaUrl = mediaUrl;
        let list = mediaStreams.get(key);
        if (!list) mediaStreams.set(key, (list = []));
        list.push(entry);
      } else {
        const minKeep = uiVisual ? (tight ? 2 : UI_VISUAL_IMAGE_KEEP_MIN) : BROWSER_IMAGE_KEEP_MIN;
        let stream = streams.get(key);
        if (!stream) streams.set(key, (stream = { minKeep, dedupPaths: true, entries: [] }));
        stream.entries.push(entry);
      }
    } else if (isRead) {
      const minKeep = tight ? 2 : READ_IMAGE_KEEP_MIN;
      let stream = streams.get("read");
      if (!stream) streams.set("read", (stream = { minKeep, dedupPaths: false, entries: [] }));
      stream.entries.push(entry);
    } else {
      otherEntries.push(entry);
    }
  }

  // Standalone media docs (e.g. multiple attached PNG URLs viewed in one tab) keep up to 6 distinct URLs without stealing webpage budget.
  for (const entries of mediaStreams.values()) {
    const mediaUrls = new Set<string>();
    const paths = new Set<string>();
    for (let pos = entries.length - 1; pos >= 0; pos--) {
      const entry = entries[pos];
      const m = rows[entry.idx];
      const allowMedia = !mediaUrls.has(entry.mediaUrl!) && mediaUrls.size < 6;
      m.images!.forEach((image, j) => {
        entry.keep[j] = allowMedia && !(image.path && paths.has(image.path));
      });
      m.images!.forEach((image, j) => {
        if (entry.keep[j] && image.path) paths.add(image.path);
      });
      if (entry.keep.some(Boolean)) mediaUrls.add(entry.mediaUrl!);
    }
  }

  // Quantized epoch pruning per stream: keeps prefix immutable across turns within an epoch
  // and deduplicates repeated frames forward so earlier active messages stay unmutated.
  for (const stream of streams.values()) {
    let candidates = stream.entries;
    if (stream.dedupPaths) {
      // Collapse consecutive unchanged frames so identical repeats do not consume epoch budget
      // or shift the cutoff (dropping the newer duplicate keeps the earlier message immutable).
      const unique: Entry[] = [];
      let prevPaths: Set<string> | undefined;
      for (const entry of stream.entries) {
        const imgs = rows[entry.idx].images!;
        const paths = imgs.map((im) => im.path).filter((p): p is string => Boolean(p));
        if (prevPaths && paths.length === imgs.length && paths.every((p) => prevPaths!.has(p))) {
          entry.keep.fill(false);
          continue;
        }
        unique.push(entry);
        prevPaths = paths.length ? new Set(paths) : undefined;
      }
      candidates = unique;
    }
    const pruneCount = epochPruneCount(candidates.length, stream.minKeep, HISTORY_RETENTION_EPOCH, tight);
    for (let pos = 0; pos < pruneCount; pos++) {
      candidates[pos].keep.fill(false);
    }
    if (stream.dedupPaths) {
      const activePaths = new Set<string>();
      for (let pos = pruneCount; pos < candidates.length; pos++) {
        const entry = candidates[pos];
        const m = rows[entry.idx];
        m.images!.forEach((image, j) => {
          entry.keep[j] = !(image.path && activePaths.has(image.path));
        });
        m.images!.forEach((image, j) => {
          if (entry.keep[j] && image.path) activePaths.add(image.path);
        });
      }
    }
  }

  if (tight && otherEntries.length > 2) {
    for (let pos = 0; pos < otherEntries.length - 2; pos++) {
      otherEntries[pos].keep.fill(false);
    }
  }

  for (const entry of allEntries) {
    if (entry.keep.every(Boolean)) continue;
    rows[entry.idx] = omitRowImages(rows[entry.idx], entry.keep, entry.kind, entry.parsed);
  }
  return rows;
}
