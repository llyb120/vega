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
export type CoverageAnchor = { evidence?: string; seq: number; ref?: string; receiptDigest?: string };
export type CoverageIssue = { id: string; code: "candidate_not_exact" | "input_too_large" | "source_not_exact" | "reference_unavailable"; message: string; matches?: CoverageAnchor[]; unmatched?: number };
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
  /** Extra independently matched originals, never a model-authored composite. */
  additionalEvidence?: CoverageAnchor[];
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
// Shortness is guidance, not a proof condition. Large resource limits protect
// storage and matching work; the original quote must still be established.
export const REVIEW_LIMIT = 8000;
export const EVIDENCE_LIMIT = 16000;
export const EVIDENCE_GUIDE = 640;
export const COVERAGE_SOURCE_LIMIT = 32;
const COVERAGE_INPUT_BUDGET = 256 * 1024;
const COVERAGE_REASON_LIMIT = 1000;
export function coverageAnchors(item: CoverageItem): CoverageAnchor[] {
  return item.seq ? [{ seq: item.seq, evidence: item.evidence, ref: item.ref, receiptDigest: item.receiptDigest },
    ...(item.additionalEvidence || [])] : [];
}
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

function textField(raw: unknown, max: number, name: string, id?: string) {
  const label = id ? `coverage.items[${id}].${name}` : `coverage.${name}`;
  assert(typeof raw === "string" && raw.trim() && !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(raw), label + " 需要非空文本");
  assert(raw.length <= max * 2 && [...raw].length <= max, label + " 超出资源上限，请提交真实原文引用，不必精确计字");
  return raw;
}
function normalizeText(raw: string) { return raw.replace(/[\r\n\t]+/g, " ").trim(); }
function sameAnchors(left: CoverageAnchor[] | undefined, right: CoverageAnchor[] | undefined) {
  return JSON.stringify(left || []) === JSON.stringify(right || []);
}

// Anchor a short excerpt to a successful observation in THIS phase. A single
// batch observation may legitimately cover many objects. No URL-count heuristic.
export function coverageObservation(row: Readonly<Message>, since: number, extended: boolean) {
  const m=row;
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
  return isSuccessfulObservation(m, extended);
}
/** Canonical main references are local identities, not an expanded shared
 * receipt whitelist. Existing locally confirmed non-browser tools and actual
 * completed shell observations may retain their original local eligibility. */
export function localCoverageReference(row: Readonly<Message>, since: number, confirmed = false) {
  const shell=row.name==="bash" || row.name==="bash_poll";
  return (shell || confirmed) && coverageObservation(row,since,true) &&
    (!shell || (!row.commandReceipt?.running && (row.commandReceipt?.exit===undefined || row.commandReceipt.exit===0)));
}
export function canonicalMainSeq(ref: unknown) {
  if(typeof ref!=="string" || !/^main#[1-9]\d*$/.test(ref))return;
  const seq=Number(ref.slice(5));
  return Number.isSafeInteger(seq)?seq:undefined;
}
function observationLookup(rows: readonly Message[], since: number, extended: boolean) {
  const success = new Map<Message, boolean>();
  const eligible = (m: Message) => {
    if (!success.has(m)) success.set(m, coverageObservation(m,since,extended));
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
  options: { shared?: ReadonlyMap<string, Readonly<Message>>; localRefs?: ReadonlyMap<string, Readonly<Message>>; research?: boolean; issues?: CoverageIssue[];
    requiredIds?:ReadonlySet<string>; requirementCheck?:(id:string,anchors:readonly CoverageAnchor[])=>boolean|undefined } = {}): Coverage {
  const batch = delta.items ?? [];
  assert(Array.isArray(batch) && batch.length <= COVERAGE_BATCH, `coverage.items 每批最多 ${COVERAGE_BATCH} 项`);
  if (extended) {
    const units = batch.reduce((n: number, item: Obj) => n + (typeof item?.evidence === "string" ? item.evidence.length : 0) +
      (Array.isArray(item?.sources) ? item.sources.slice(0,COVERAGE_SOURCE_LIMIT+1).reduce((x: number, q: Obj) =>
        x + (typeof q?.evidence === "string" ? q.evidence.length : 0), 0) : 0), 0);
    assert(units <= COVERAGE_INPUT_BUDGET, "coverage.items 原文输入过大，请分批引用已有原始回执");
  }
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
    const fixed=options.requiredIds?.has(id)===true;
    if(fixed)assert(item.optional!==true&&item.status!=="unconfirmed","宿主固定的必查项不能由主控降级为可选或未确认交付");
    const optional = fixed ? undefined : old ? old.optional : item.optional === true ? true : undefined;
    if (item.optional != null) assert(typeof item.optional === "boolean" && (!item.optional ||
      (extended && options.research && optional)), "仅普通调查可在首次登记时标记扩展问题，不能降低已有要求");
    if (old && item.status == null) {
      if(fixed&&old.optional){items.set(id,{id,status:"pending",...(lookup&&{lookup})});changed=true;}
      continue;
    }
    const status = item.status ?? "pending";
    const uncertain = status === "unconfirmed";
    const needsReceipt = status === "verified" || uncertain;
    assert(status === "pending" || needsReceipt || status === "blocked", "coverage.status 无效");
    if (uncertain) assert(extended && options.research && optional && old?.status !== "verified",
      "只有自行扩展且尚未证实的非必要问题可提交 unconfirmed，不能豁免用户要求或核心事实");
    const reason = uncertain ? (extended ? normalizeText(textField(item.reason, COVERAGE_REASON_LIMIT, "reason", id)) :
      field(item.reason, 300, "reason")) : undefined;
    const refs = item.sources;
    if (refs != null) assert(extended && status === "verified" && Array.isArray(refs) &&
      refs.length > 0 && refs.length <= COVERAGE_SOURCE_LIMIT, `coverage.items[${id}].sources 仅 verified 可提交多个精确原文`);
    const overLimit = (v: unknown) => typeof v === "string" && (v.length > EVIDENCE_LIMIT * 2 || [...v].length > EVIDENCE_LIMIT);
    if (extended && needsReceipt && (overLimit(item.evidence) || (refs || []).some((q:Obj)=>overLimit(q?.evidence)))) {
      unmatched = true;
      options.issues?.push({id,code:"input_too_large",message:"原文超过存储资源上限；请直接按已有原始回执分组引用。未删减、未核实。"});
      if (old?.status !== "pending") {
        items.set(id,{id,status:"pending",...(optional&&{optional}),...(lookup&&{lookup})});changed=true;
      }
      continue;
    }
    const rawValue = status === "pending" || (refs && item.evidence == null) ? undefined :
      (extended ? textField(item.evidence, EVIDENCE_LIMIT, "evidence", id) : field(item.evidence, 240, "evidence"));
    // Legacy short evidence kept its trim behavior; a long/multiline exact
    // match should retain all original whitespace that the source actually has.
    const raw = rawValue !== undefined && rawValue.length <= EVIDENCE_GUIDE && !/[\r\n]/.test(rawValue) ? rawValue.trim() : rawValue;
    if (refs && raw == null) assert(item.ref == null, `coverage.items[${id}].ref 必须对应 evidence；或放在 sources 内`);
    let evidence = raw === undefined ? undefined : extended ? normalizeText(raw) : raw;
    if (status === "blocked" && extended) evidence = raw?.trim(); // Do not turn a clipped explanation into proof.
    if (old?.status === status && old?.evidence === evidence && (!extended || !needsReceipt)) continue;

    const clearPending = (issue?: CoverageIssue) => {
      unmatched = true;
      if (issue) options.issues?.push(issue);
      if (old?.status !== "pending" || fixed&&old?.optional) {
        items.set(id, { id, status: "pending", ...(optional && { optional }), ...(lookup && { lookup }) });
        changed = true;
      }
    };
    let badReference=false;
    const locate = (literal: string, explicitRef: unknown, exact: boolean, allowLines: boolean): CoverageAnchor[] | undefined => {
      const ref = explicitRef == null ? undefined : field(explicitRef, 160, "ref");
      const sharedReceipt=ref && options.shared?.get(ref);
      const localReceipt=ref && !sharedReceipt && options.localRefs?.get(ref);
      const receipt=sharedReceipt || localReceipt;
      if (ref && !(extended && receipt && needsReceipt)) {
        badReference = true;
        if(extended && needsReceipt && (exact || batch.length>1))return;
        assert(false, id + " 引用的回执不属于当前有效任务范围");
      }
      const search = receipt ? observationLookup([receipt], localReceipt ? current.since : 0, true) : source;
      const find = (q: string, requireExact: boolean) => {
        const got = search(q, requireExact || !!receipt || uncertain);
        if (!got) return;
        const original = receipt || (extended && rows.find(r=>r.seq===got.seq && r.role==="tool"));
        return { seq: got.seq, evidence: got.evidence, ...(ref && !localReceipt && {ref}),
          ...(original && {receiptDigest:receiptDigest(original)}) };
      };
      // Accept the entire literal first, including actual newlines and JSON
      // escapes. Normalize pasted whitespace only if that exact result exists.
      const normalized = extended ? normalizeText(literal) : literal;
      const trimmed=literal.trim();
      const whole = find(literal, true) || (trimmed!==literal && find(trimmed,true)) || (normalized !== trimmed && find(normalized, true));
      if (whole) return [whole];
      // Distinct lines can be distinct originals, but ALL must match. This is
      // never a semantic summarizer; no residual prose, omitted line or one
      // incidental hit can certify a composite long candidate.
      if (allowLines && !uncertain) {
        const lines = literal.split(/[\r\n]+/).map(l=>l.trim()).filter(Boolean);
        if (lines.length > 1 && lines.length <= COVERAGE_SOURCE_LIMIT) {
          const found = lines.map(line => find(line, true) || find(line.replace(/^[-*]\s+/, ""), true));
          if (found.every(a=>a!==undefined)) return found as CoverageAnchor[];
        }
      }
      if (!exact) { const matched = find(normalized, false); if(matched)return [matched]; }
    };
    let anchors: CoverageAnchor[] = [];
    if (needsReceipt) {
      const composite = extended && raw !== undefined && (raw.length > EVIDENCE_GUIDE || /[\r\n]/.test(raw));
      const strictCandidate = composite || !!refs;
      const attempts: {evidence:string;ref?:unknown}[] = [...(raw !== undefined ? [{ evidence: raw, ref: item.ref }] : []),
        ...(refs || []).map((q: Obj) => ({ evidence: textField(q?.evidence, EVIDENCE_LIMIT, "sources.evidence", id), ref: q?.ref }))];
      const missing: typeof attempts = [];
      for (const request of attempts) {
        const matched = locate(request.evidence, request.ref, strictCandidate, composite && !refs);
        if (matched) anchors.push(...matched); else missing.push(request);
      }
      if (missing.length || !anchors.length) {
        if (badReference) {
          clearPending({id,code:"reference_unavailable",message:"此项包含不属于当前有效任务、阶段或权限范围的 ref。未使用其他回执替代该引用；请选用本轮已授权的真实回执。",
            ...(anchors.length&&{matches:anchors}),unmatched:missing.length});
          continue;
        }
        if (strictCandidate) {
          // Provide exact original leads for the next update; they are NOT
          // accepted coverage or claimed verification of the rest of the text.
          const matches = [...anchors]; let unmatchedQuotes=missing.length, examined=0;
          for (const request of missing) {
            // Exact leads stay within the supplied source when one is given.
            const lines = request.evidence.split(/[\r\n]+/).map(l=>l.trim()).filter(Boolean);
            for (const line of lines.length>1 ? lines : []) {
              if (examined++>=64 || matches.length>=COVERAGE_SOURCE_LIMIT) break;
              const found=locate(line,request.ref,true,false);
              if(found)matches.push(...found);
            }
            const literals = request.evidence.matchAll(/「([^「」]{8,240})」|“([^“”]{8,240})”|"([^"]{8,240})"|(?:^|\s)(\/api\/files\/[^\s，；）)」"']+)/gu);
            for (const hit of literals) {
              if (examined++ >= 64 || matches.length >= COVERAGE_SOURCE_LIMIT) break;
              const quote = hit[1] || hit[2] || hit[3] || hit[4];
              const found = locate(quote, request.ref, true, false);
              if (found) matches.push(...found); else unmatchedQuotes++;
            }
          }
          const unique = [...new Map(matches.map(a=>[JSON.stringify([a.ref,a.seq,a.evidence]),a])).values()];
          clearPending({id,code:refs ? "source_not_exact" : "candidate_not_exact",
            message:"整段候选并非已返回的连续原文，或部分引用未命中；保留待核实。以下仅是命中的原文线索，不代表整段核实。使用连续原文、截图URL，或 sources 逐条引用现有原文并核对其余事实，无须按字数重写或重跑已获得的观察。",
            ...(unique.length && {matches:unique.slice(0,COVERAGE_SOURCE_LIMIT)}),unmatched:unmatchedQuotes});
          continue;
        }
        if (extended && batch.length > 1) { clearPending(); continue; }
        assert(false, `${id} 缺少本阶段成功工具回执中的原文；请引用短原文或截图 URL，无法确认则保留 pending`);
      }
      anchors = [...new Map(anchors.map(a=>[JSON.stringify([a.ref,a.seq,a.evidence]),a])).values()];
      if(options.requirementCheck?.(id,anchors)===false){
        clearPending({id,code:"source_not_exact",message:"此固定核查项必须匹配自己的真实对象、字段及明确验收条件。已有原文引用尚不足以证明此项，不得用其他对象的原文填补。"});
        continue;
      }
      assert(anchors.length <= COVERAGE_SOURCE_LIMIT, `coverage.items[${id}].sources 过多，请分为独立核查项`);
      evidence = anchors[0].evidence;
    } else if (item.ref != null) {
      // A control or blocked record cannot grant a receipt.
      assert(false, id + " 引用的回执不属于当前有效任务范围");
    }
    const primary=anchors[0];
    const seq=primary?.seq, ref=primary?.ref, fingerprint=primary?.receiptDigest;
    const additionalEvidence=anchors.length>1 ? anchors.slice(1) : undefined;
    if (old && old.seq === seq && old.status === status && old.evidence === evidence && old.ref === ref &&
        old.receiptDigest === fingerprint && old.reason === reason && sameAnchors(old.additionalEvidence,additionalEvidence)) continue;
    items.set(id, { id, status, ...(evidence && { evidence }), ...(seq && { seq }),
      ...(lookup && { lookup }),
      ...(optional && { optional }), ...(reason && { reason }),
      ...(ref && { ref }), ...(fingerprint && { receiptDigest:fingerprint }),
      ...(additionalEvidence && {additionalEvidence}) });
    changed = true;
  }
  assert(items.size <= MAX_ITEMS, `清单最多 ${MAX_ITEMS} 个对象，请按模块合并检查范围，勿截断后宣称查全`);
  const raw = extended && typeof delta.review === "string" ? delta.review.replace(/\s+/g, " ") : delta.review;
  let review = raw != null ? (extended ? textField(raw, REVIEW_LIMIT, "review").trim() : field(raw,300,"review")) : changed ? undefined : current.review;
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
export type CoverageSummary = ReturnType<typeof buildCoverageSummary> & {
  /** Host-only, live closure of a browser pool's actually assigned IDs.
   * This is not a model review, semantic verdict or task-wide completeness. */
  assignedItemsSettled?: true;
};
