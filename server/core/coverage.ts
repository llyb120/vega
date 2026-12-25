import { createHash } from "node:crypto";
import { isSuccessfulObservation } from "./agent-phase";
import type { Message } from "./store";
import { assert, type Obj } from "./util";

// Additional host observations for the opt-in scheduler. Keep the legacy source set stable.
const WORK_SOURCES = new Set([
  "edit", "write", "browser_tabs", "ui_capture_element", "ui_sample_pixels", "ui_visual_diff",
  "ui_inspect_styles", "ui_spec_check", "ui_snapshot_sandbox", "appuse_view", "appuse_elements",
]);
// A row represents a check (e.g. page + panel + role), not necessarily a URL.
export type CoverageItem = {
  id: string;
  status: "pending" | "verified" | "blocked" | "unconfirmed";
  optional?: true;
  reason?: string;
  lookup?: string;
  evidence?: string;
  seq?: number;
  /** Cross-phase anchors always include the host-validated stage, never a bare child seq. */
  ref?: string;
  receiptDigest?: string;
};
export type Coverage = {
  cycle: string;
  since: number;
  revision: number;
  items: CoverageItem[];
  review?: string;
};
export const COVERAGE_BATCH = 64;
const MAX_ITEMS = 1024;
export const REVIEW_LIMIT = 1200;
export const EVIDENCE_LIMIT = 640;
export function receiptDigest(row: Readonly<Message>) {
  return createHash("sha256").update(JSON.stringify([row.name, row.text, row.images?.map(i => i.url)])).digest("hex");
}
const SOURCES = new Set([
  "browser_view", "browser_act", "browser_eval", "browser_debug", "browser_download",
  "read", "polaris", "workspace_probe", "mcp", "bash", "bash_poll",
]);

function field(raw: unknown, max: number, name: string) {
  assert(typeof raw === "string" && raw.trim().length > 0 && raw.length <= max &&
    !/[\x00-\x1f]/.test(raw), `coverage.${name} 须为 1–${max} 字单行文本`);
  return raw.trim();
}

// Anchor a short excerpt to a successful observation in THIS phase. A single
// batch observation may legitimately cover many objects. No URL-count heuristic.
function observationLookup(rows: readonly Message[], since: number, extended: boolean) {
  const success = new Map<Message, boolean>();
  const eligible = (m: Message) => {
    if (m.role !== "tool" || (m.seq ?? 0) <= since || (!SOURCES.has(m.name || "") && !(extended && WORK_SOURCES.has(m.name || "")))) return false;
    if (extended && (m.privateResultRef || m.skillReplayHash || m.retiredContextReceipt || m.codingGate || m.historicalRead)) return false;
    if (extended && m.name === "ui_spec_check" && !/"mode"\s*:\s*"preflight"/.test(m.text || "") &&
      /"(?:failed|blocked|missing)"\s*:\s*[1-9]/.test(m.text || "")) return false;
    if (extended && (m.name?.startsWith("ui_") || m.name?.startsWith("browser_")) && m.text) {
      try {
        const data = JSON.parse(m.text);
        const pageUrl = typeof data?.pageUrl === "string" ? data.pageUrl : typeof data?.url === "string" ? data.url : "";
        if (pageUrl && /\/(?:ui-sandbox|s)\/sb-/i.test(pageUrl)) return false;
      } catch {}
    }
    if (!success.has(m)) success.set(m, isSuccessfulObservation(m, extended));
    return success.get(m);
  };
  return (quote: string, exact = false) => {
    // Use a verbatim anchor only. Never keep surrounding commentary as if the tool returned it.
    const anchors = [quote];
    if (extended && !exact) {
      for (const hit of quote.matchAll(/「([^「」]{8,240})」|“([^“”]{8,240})”|"([^"]{8,240})"|(?:^|\s)(\/api\/files\/[^\s，；）)」"']+)/gu)) {
        const literal = hit[1] || hit[2] || hit[3] || hit[4];
        if (literal.trim()) anchors.push(literal);
        if (anchors.length === 8) break;
      }
    }
    // Tie-break identical quoted labels using nearby row values. Still require
    // an exact quote in a successful receipt, never accept numbers alone.
    const amounts = /[$€¥￥]\d+(?:[.,]\d+)*|\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?%/g;
    const values = extended && anchors.length > 1 ? [...new Set(quote.match(amounts))].slice(0, 16) : [];
    for (const anchor of anchors) {
      const escaped = JSON.stringify(anchor).slice(1, -1);
      const matches = (m: Message) => (m.text?.includes(anchor) ||
        (escaped !== anchor && m.text?.includes(escaped)) || m.images?.some(image => image.url === anchor)) && eligible(m);
      let row = rows.findLast(matches);
      if (row && values.length && anchor !== quote) {
        let best = -1;
        for (let i = rows.length - 1; i >= 0; i--) {
          const candidate = rows[i];
          if (!matches(candidate)) continue;
          const text = candidate.text || "";
          const pos = Math.max(text.indexOf(anchor), text.indexOf(escaped));
          const context = text.slice(Math.max(0, pos - 500), pos + anchor.length + 700);
          const observed = new Set(context.match(amounts));
          const score = values.filter(v => observed.has(v)).length;
          if (score > best) { row = candidate; best = score; }
          if (best === values.length) break;
        }
      }
      if (row?.seq) return { seq: row.seq, evidence: anchor };
    }
  };
}

// Apply one atomic delta. Rediscovering an id without a status is idempotent.
// Explicit pending reopens a check, e.g. after discovering a hidden panel.
export function mergeCoverage(current: Coverage, delta: Obj, rows: readonly Message[], extended = false,
  options: { shared?: ReadonlyMap<string, Readonly<Message>>; research?: boolean } = {}): Coverage {
  const batch = delta.items ?? [];
  assert(Array.isArray(batch) && batch.length <= COVERAGE_BATCH, `coverage.items 每批最多 ${COVERAGE_BATCH} 项`);
  const items = new Map(current.items.map(i => [i.id, i]));
  const source = observationLookup(rows, current.since, extended);
  const seen = new Set<string>();
  let changed = false, unmatched = false;
  for (const item of batch) {
    const id = field(item?.id, 120, "id");
    assert(!seen.has(id), `同一批次重复 id ${id}`);
    seen.add(id);
    const old = items.get(id);
    const lookup = item.lookup != null ? field(item.lookup, 1200, "lookup") : old?.lookup;
    if (item.lookup != null) assert(extended && options.shared && (!old || lookup === old.lookup),
      "lookup 仅在主控首次登记独立浏览器调查项时填写");
    const optional = old ? old.optional : item.optional === true ? true : undefined;
    if (item.optional != null) assert(typeof item.optional === "boolean" && (!item.optional ||
      (extended && options.research && optional)), "仅普通调查可在首次登记时标记扩展问题，不能降低已有要求");
    if (old && item.status == null) continue;
    const status = item.status ?? "pending";
    const uncertain = status === "unconfirmed";
    const needsReceipt = status === "verified" || uncertain;
    assert(status === "pending" || needsReceipt || status === "blocked", "coverage.status 无效");
    if (uncertain) assert(extended && options.research && optional && old?.status !== "verified",
      "只有自行扩展且尚未证实的非必要问题可提交 unconfirmed，不能豁免用户要求或核心事实");
    const reason = uncertain ? field(item.reason, 300, "reason") : undefined;
    let evidence = status === "pending" ? undefined : field(
      extended && typeof item.evidence === "string" ? item.evidence.replace(/[\r\n\t]+/g, " ") : item.evidence,
      extended ? EVIDENCE_LIMIT : 240, "evidence");
    if (old?.status === status && old?.evidence === evidence && (!extended || !needsReceipt)) continue;
    const ref = item.ref == null ? undefined : field(item.ref, 160, "ref");
    const receipt = ref && options.shared?.get(ref);
    if (ref) assert(extended && receipt && needsReceipt, id + " 引用的回执不属于当前有效任务范围");
    // Never fall back to matching a local row when an explicit child ref was supplied.
    const anchor = needsReceipt
      ? (receipt ? observationLookup([receipt], 0, true) : source)(evidence!, !!receipt || uncertain) : undefined;
    const seq = anchor?.seq;
    if (anchor) evidence = anchor.evidence;
    if (extended && batch.length > 1 && needsReceipt && !seq) {
      // Keep the other receipts in the batch. Unsupported claims can never close the phase.
      unmatched = true;
      if (old?.status !== "pending") {
        items.set(id, { id, status: "pending", ...(optional && { optional }), ...(lookup && { lookup }) });
        changed = true;
      }
      continue;
    }
    assert(!needsReceipt || seq, `${id} 缺少本阶段成功工具回执中的原文；请引用短原文或截图 URL，无法确认则保留 pending`);
    const original = receipt || (extended && seq ? rows.find(r=>r.seq===seq && r.role==="tool") : undefined);
    const fingerprint = original ? receiptDigest(original) : undefined;
    if (old && old.seq === seq && old.status === status && old.evidence === evidence && old.ref === ref &&
        old.receiptDigest === fingerprint && old.reason === reason) continue;
    items.set(id, { id, status, ...(evidence && { evidence }), ...(seq && { seq }),
      ...(lookup && { lookup }),
      ...(optional && { optional }), ...(reason && { reason }),
      ...(ref && { ref }), ...(fingerprint && { receiptDigest:fingerprint }) });
    changed = true;
  }
  assert(items.size <= MAX_ITEMS, `清单最多 ${MAX_ITEMS} 个对象，请按模块合并检查范围，勿截断后宣称查全`);
  const raw = extended && typeof delta.review === "string" ? delta.review.replace(/\s+/g, " ") : delta.review;
  let review = raw != null ? field(raw, extended ? REVIEW_LIMIT : 300, "review") : changed ? undefined : current.review;
  // An early review cannot attest to work that has not happened. Keep the inventory, not the claim.
  if (extended && (unmatched || !delta.result) && [...items.values()].some(i => i.status === "pending")) review = undefined;
  if (review) assert(items.size && ![...items.values()].some(i => i.status === "pending"),
    "请先处理待查项，再提交反向查漏依据");
  if (!changed && review === current.review) return current;
  return { ...current, items: [...items.values()], revision: current.revision + 1, review };
}

export function getPendingItems(state: Coverage) {
  return state.items.filter(item => item.status === "pending");
}

export function buildCoverageSummary(state: Coverage) {
  const pending = getPendingItems(state);
  const blocked = state.items.filter(item => item.status === "blocked");
  const unconfirmed = state.items.filter(item => item.status === "unconfirmed");
  return {
    total: state.items.length, verified: state.items.length - pending.length - blocked.length - unconfirmed.length,
    ...(unconfirmed.length && { unconfirmed: unconfirmed.length,
      limits: unconfirmed.map(({ id, reason }) => ({ id, reason })) }),
    pending: pending.length, blocked: blocked.length, reviewed: !!state.review,
    next: pending.slice(0, 8).map(item => item.id),
    obstacles: blocked.slice(0, 3).map(item => ({ id: item.id, reason: item.evidence })),
  };
}
export type CoverageSummary = ReturnType<typeof buildCoverageSummary>;
