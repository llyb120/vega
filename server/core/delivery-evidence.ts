import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import type { Redactor } from "./util";

const SECTION_CHARS = 16000;

// Preserve the conclusion (often the last table) as well as the opening. The
// original remains available in the phase transcript if the handoff is large.
export function phaseResult(text: string) {
  if (text.length <= SECTION_CHARS) return text;
  const chars = Array.from(text);
  if (chars.length <= SECTION_CHARS) return text;
  return chars.slice(0, 7800).join("") + "\n[…中段已省略，按需用 phase_context 核对原文…]\n" +
    chars.slice(-8100).join("");
}
export const MAX_REVIEW_SECTIONS = 8;
export const textReport = (name: string) => /\.(?:md|markdown|txt|rst)$/i.test(name);

export type ReviewFile = {
  name: string; size: number; sha256: string;
  // Host-only. Never infer an identity from a basename or from the model's proposal.
  reviewPath?: string;
  // Host only. Send the redacted report in sections, never as a second inline preview.
  report?: string;
  text?: string; truncated?: boolean;
};

// Use the exact buffers already collected for delivery. Never reopen a model-supplied path.
export function reviewFiles(files: { name: string; data: Buffer; reviewPath?: string }[], redact: Redactor) {
  const reports = files.filter(f => /\.(?:md|markdown|txt|rst|csv|tsv)$/i.test(f.name) &&
    f.data.length && !f.data.includes(0) && isUtf8(f.data));
  let remaining = 12000, count = reports.length, reportBudget = MAX_REVIEW_SECTIONS * SECTION_CHARS;
  const out: ReviewFile[] = [];
  for (const file of files) {
    const { name, data } = file;
    const info: ReviewFile = { name, size: data.length, sha256: createHash("sha256").update(data).digest("hex") };
    if (reports.includes(file)) {
      const limit = Math.floor(remaining / count--);
      // Do not decode a multi-megabyte export to obtain a short preview.
      const large = data.length > limit * 4;
      const raw = large ? data.subarray(0, limit * 2).toString() + "…" + data.subarray(-limit * 2).toString() : data.toString();
      const text = redact.text(raw);
      if (large || text.length > limit) {
        const half = Math.floor((limit - 1) / 2);
        info.text = text.slice(0, half) + "…" + text.slice(-half);
        info.truncated = true;
        if (textReport(name) && data.length <= reportBudget * 4) {
          const full = large ? redact.text(data.toString()) : text;
          if (full.length <= reportBudget) {
            info.report = full;
            reportBudget -= full.length;
          }
        }
      } else {
        info.text = text;
        info.reviewPath = file.reviewPath;
      }
      remaining -= info.text.length;
    }
    out.push(info);
  }
  return out;
}

type Observation = { ref: string; ok: boolean; tool: string; readBackOf?: string; checksDelivery?: boolean; completedFor?: string[] };
export function isSource(proof: Observation) {
  return proof.ok && !proof.readBackOf && !proof.checksDelivery && proof.tool !== "write" && proof.tool !== "edit";
}

// Only resolve against the host's current-cycle observations. A bare #n in
// evidence needs an unambiguous namespace. Markdown headings are not citations.
export function citedSources<T extends Observation>(selected: T[], evidence: string, body: string) {
  const index = new Map<string, T>();
  for (const p of selected) if (isSource(p)) {
    index.set(p.ref, p);
    // Follow an actual job completion. Its own ref is the only citable receipt.
    for (const start of p.completedFor || []) index.set(start, p);
  }
  const stages = new Set(selected.map(p => p.ref.split("#")[0]));
  const named = [...stages].filter(id => id !== "main" && evidence.includes(id));
  const implicit = named.length === 1 ? named[0] : stages.size === 1 ? [...stages][0] : undefined;
  const cites = new Set<T>();
  for (const [text, fallback] of [[evidence, implicit], [body, undefined]] as const) {
    // Context labels such as [m00042] are message seqs in the main session.
    // They never identify a similarly numbered expert or a nearby message.
    for (const hit of text.matchAll(/(?<![\w#-])m(\d{5,10})(?!\w)/g)) {
      const proof = index.get("main#" + Number(hit[1]));
      if (proof) cites.add(proof);
      if (cites.size >= 32) return cites;
    }
    for (const hit of text.matchAll(/(?<![\w#.-])([\w-]+)?(…|\.{3})?#([1-9]\d{0,9})(?!\w)/g)) {
      let source = hit[1] || fallback;
      if (hit[2]) {
        // A printed short session ID must resolve uniquely before looking up
        // the row. Never fall back to another expert with the same row number.
        if (!hit[1] || hit[1].length < 4) continue;
        const candidates = [...stages].filter(id => id !== "main" && id.startsWith(hit[1]));
        if (candidates.length !== 1) continue;
        source = candidates[0];
      }
      if (!source || (!hit[1] && /(?:正文|报告|交付物)\s*$/.test(text.slice(Math.max(0, hit.index - 10), hit.index)))) continue;
      const proof = index.get(source + "#" + hit[3]);
      if (proof) cites.add(proof);
      if (cites.size >= 32) return cites;
    }
  }
  return cites;
}

// Split without losing newlines, the tail, or half of a Unicode code point.
export function reportSections(body: string, files: ReviewFile[]) {
  const parts: { body: string; file?: string }[] = [];
  const add = (text: string, file?: string) => {
    for (let start = 0; start < text.length && parts.length <= MAX_REVIEW_SECTIONS;) {
      let end = Math.min(start + SECTION_CHARS, text.length);
      if (end < text.length) {
        const line = text.lastIndexOf("\n", end - 1);
        if (line >= start + 12000) end = line + 1;
        if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--;
      }
      parts.push({ body: text.slice(start, end), file });
      start = end;
    }
  };
  add(body);
  for (const file of files) if (file.report) add(file.report, file.name);
  if (!parts.length) parts.push({ body: "" });
  return parts;
}
const quotes = /[「“"`]([^「」“”"`\n]{4,96})[」”"`]/gu;

// These are retrieval hints only. A string match never marks a coverage item verified.
function scopeTerms(goal: string) {
  const terms = new Set<string>();
  for (const m of goal.matchAll(/\b(?:[\w-]+\.)+[a-zA-Z][\w-]*|(?:\/[\w.-]+){2,}/g)) terms.add(m[0]);
  if (terms.size < 2) for (const m of goal.matchAll(quotes)) terms.add(m[1]);
  if (terms.size < 2) {
    for (const m of goal.matchAll(/(?:^|[：:\s（(])([\p{L}\d_-]{2,24}(?:、[\p{L}\d_-]{2,24})+)/gu))
      for (const part of m[1].split("、")) terms.add(part);
  }
  return [...terms].filter(t => t.length <= 96).slice(0, 12);
}

// Avoid locating $60 inside $600 or 4% inside 24%.
function locate(text: string, term: string) {
  let pos = text.indexOf(term);
  if (!/^[\d$€¥￥]/.test(term)) return pos;
  while (pos >= 0) {
    const end = pos + term.length;
    if (!(pos && /\d/.test(term[0]) && /\d/.test(text[pos - 1])) &&
        !/^\d|^[.,]\d/.test(text.slice(end, end + 2))) return pos;
    pos = text.indexOf(term, end);
  }
  return -1;
}

// Prefer distinct matches in the original observations. Keep both sides of a match
// so an auditor can see row boundaries, units and qualifications, even for old results.
export function linkEvidence<T extends Observation>(
  goal: string, evidence: string, report: string, selected: T[], raw: Map<T, string>,
) {
  const scope = scopeTerms(goal);
  const terms = new Set(scope);
  const proposal = evidence + "\n" + report;
  for (const m of proposal.matchAll(/[$€¥￥]\d+(?:[.,]\d+)*|\d{1,3}(?:,\d{3})+|\d{1,12}(?:\.\d{1,12})?[×%]|\d{4}-\d\d-\d\d|[A-Z][a-z]{2,8} \d{1,2}, \d{4}/g)) {
    if (m[0].length > 48) continue;
    terms.add(m[0]);
    if (terms.size >= 48) break;
  }
  for (const m of proposal.matchAll(quotes)) {
    terms.add(m[1]);
    if (terms.size >= 64) break;
  }
  const candidates: { proof: T; hits: string[]; excerpt: string }[] = [];
  const weights = new Map([...terms].map(t => [t, scope.includes(t) ? 6 : evidence.includes(t) ? t.length >= 12 ? 9 : 3 : 1]));
  let budget = 1024 * 1024;
  if (terms.size) for (const proof of selected) {
    if (!isSource(proof)) continue;
    const text = raw.get(proof)?.slice(0, Math.min(budget, 24000));
    if (!text) continue;
    budget -= text.length;
    const hits: { term: string; pos: number }[] = [];
    for (const term of terms) {
      const pos = locate(text, term);
      if (pos >= 0) hits.push({ term, pos });
    }
    hits.sort((a, b) => a.pos - b.pos);
    for (let i = 0; i < hits.length;) {
      const start = Math.max(0, hits[i].pos - 150);
      const excerpt = text.slice(start, start + 520);
      const group: string[] = [];
      while (i < hits.length && hits[i].pos + hits[i].term.length <= start + excerpt.length)
        group.push(hits[i++].term);
      candidates.push({ proof, hits: group, excerpt });
    }
    if (!budget) break;
  }
  const matches = new Map<T, { terms: string[]; excerpt: string }>();
  const covered = new Set<string>();
  while (matches.size < 10) {
    let best: typeof candidates[number] | undefined, score = 0;
    for (const candidate of candidates) {
      if (matches.has(candidate.proof)) continue;
      let value = 0;
      for (const hit of candidate.hits) if (!covered.has(hit)) value += weights.get(hit)!;
      if (candidate.proof.tool === "browser_eval") value *= 1.25;
      if (value > score) { best = candidate; score = value; }
    }
    if (!best) break;
    matches.set(best.proof, { terms: best.hits, excerpt: best.excerpt });
    for (const hit of best.hits) covered.add(hit);
  }
  // Repeated values can belong to different rows or pages. Reserve a few
  // independent, dense extracts even if a broad page already hit those terms.
  const ranked = candidates.filter(c => c.proof.tool === "browser_eval")
    .map(c => ({ ...c, score: c.hits.reduce((sum, t) => sum + weights.get(t)!, 0) }))
    .sort((a, b) => b.score - a.score);
  for (const c of ranked) {
    if (matches.size >= 15) break;
    if (!matches.has(c.proof) && c.score >= 6) matches.set(c.proof, { terms: c.hits, excerpt: c.excerpt });
  }
  return { scope, matches };
}

// A coverage anchor can be just a screenshot URL. Pair it with an exact
// passage of the rendered page, never the agent's description of the image.
export function renderedPage(tool: string, text: string) {
  if ((tool !== "browser_view" && tool !== "browser_act" && tool !== "browser_tabs") || text.length > 64000) return;
  try {
    const page = JSON.parse(text);
    if (typeof page.url !== "string" || !/^https?:\/\//i.test(page.url) || page.viewError || page.observationError ||
        typeof page.text !== "string" || !page.text.trim()) return;
    return { url: page.url.slice(0, 320) as string, title: typeof page.title === "string" ? page.title.slice(0, 160) : undefined,
      text: page.text.slice(0, 24000) as string };
  } catch { return; }
}

export function pageExcerpt(tool: string, text: string, query: string) {
  const page = renderedPage(tool, text);
  if (page) return { ...page, text: focusedExcerpt(query)(page.text).text };
}

// Prefer a complete visible row including model variants and surrounding
// qualifications. Never match numbers in DOM element IDs or screen coordinates.
export function focusedExcerpt(query: string) {
  const terms = new Set<string>();
  for (const hit of query.matchAll(quotes)) {
    terms.add(hit[1]);
    if (terms.size >= 32) break;
  }
  for (const hit of query.matchAll(/[\p{L}\d][\p{L}._\d-]{3,64}/gu)) {
    terms.add(hit[0]);
    if (terms.size >= 80) break;
  }
  return (visible: string) => {
    const hits: { pos: number; weight: number }[] = [];
    for (const term of terms) {
      const pos = locate(visible, term);
      if (pos >= 0) hits.push({ pos, weight: Math.min(term.length, 48) });
    }
    let score = 0, start = 0;
    for (const hit of hits) {
      const left = Math.max(0, hit.pos - 180);
      let value = 0;
      for (const h of hits) if (h.pos >= left && h.pos < left + 540) value += h.weight;
      if (value > score) { score = value; start = left; }
    }
    return { score, text: visible.slice(start, start + 640) };
  };
}
