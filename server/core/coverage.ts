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
  status: "pending" | "verified" | "blocked";
  evidence?: string;
  seq?: number;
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
  return (quote: string) => {
    const escaped = JSON.stringify(quote).slice(1, -1);
    return rows.findLast(m => {
      if (m.role !== "tool" || (m.seq ?? 0) <= since || (!SOURCES.has(m.name || "") && !(extended && WORK_SOURCES.has(m.name || "")))) return false;
      if (extended && (m.skillReplayHash || (m.name === "ui_spec_check" && /"(?:failed|blocked|missing)"\s*:\s*[1-9]/.test(m.text || "")))) return false;
      if (!m.text?.includes(quote) && !(escaped !== quote && m.text?.includes(escaped)) &&
          !m.images?.some(image => image.url === quote)) return false;
      if (!success.has(m)) success.set(m, isSuccessfulObservation(m, extended));
      return success.get(m);
    })?.seq;
  };
}

// Apply one atomic delta. Rediscovering an id without a status is idempotent.
// Explicit pending reopens a check, e.g. after discovering a hidden panel.
export function mergeCoverage(current: Coverage, delta: Obj, rows: readonly Message[], extended = false): Coverage {
  const batch = delta.items ?? [];
  assert(Array.isArray(batch) && batch.length <= COVERAGE_BATCH, `coverage.items 每批最多 ${COVERAGE_BATCH} 项`);
  const items = new Map(current.items.map(i => [i.id, i]));
  const source = observationLookup(rows, current.since, extended);
  const seen = new Set<string>();
  let changed = false;
  for (const item of batch) {
    const id = field(item?.id, 120, "id");
    assert(!seen.has(id), `同一批次重复 id ${id}`);
    seen.add(id);
    const old = items.get(id);
    if (old && item.status == null) continue;
    const status = item.status ?? "pending";
    assert(status === "pending" || status === "verified" || status === "blocked", "coverage.status 无效");
    const evidence = status === "pending" ? undefined : field(item.evidence, 240, "evidence");
    if (old?.status === status && old?.evidence === evidence && (!extended || status !== "verified")) continue;
    const seq = status === "verified" ? source(evidence!) : undefined;
    assert(status !== "verified" || seq, `${id} 缺少本阶段成功工具回执中的原文；请引用短原文或截图 URL，无法确认则保留 pending`);
    if (old?.seq === seq && old?.status === status && old?.evidence === evidence) continue;
    items.set(id, { id, status, ...(evidence && { evidence }), ...(seq && { seq }) });
    changed = true;
  }
  assert(items.size <= MAX_ITEMS, `清单最多 ${MAX_ITEMS} 个对象，请按模块合并检查范围，勿截断后宣称查全`);
  const review = delta.review != null ? field(delta.review, 300, "review") : changed ? undefined : current.review;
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
  return {
    total: state.items.length, verified: state.items.length - pending.length - blocked.length,
    pending: pending.length, blocked: blocked.length, reviewed: !!state.review,
    next: pending.slice(0, 8).map(item => item.id),
    obstacles: blocked.slice(0, 3).map(item => ({ id: item.id, reason: item.evidence })),
  };
}
export type CoverageSummary = ReturnType<typeof buildCoverageSummary>;
