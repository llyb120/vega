import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import type { Redactor } from "./util";

export type ReviewFile = {
  name: string; size: number; sha256: string;
  // Host-only. Never infer an identity from a basename or from the model's proposal.
  reviewPath?: string;
  text?: string; truncated?: boolean;
};

// Use the exact buffers already collected for delivery. Never reopen a model-supplied path.
export function reviewFiles(files: { name: string; data: Buffer; reviewPath?: string }[], redact: Redactor) {
  const reports = files.filter(f => /\.(?:md|markdown|txt|rst|csv|tsv)$/i.test(f.name) &&
    f.data.length && !f.data.includes(0) && isUtf8(f.data));
  let remaining = 12000, count = reports.length;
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

type Observation = { ref: string; ok: boolean; tool: string; readBackOf?: string; checksDelivery?: boolean };
export function isSource(proof: Observation) {
  return proof.ok && !proof.readBackOf && !proof.checksDelivery && proof.tool !== "write" && proof.tool !== "edit";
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
  for (const m of proposal.matchAll(/[$€¥￥]\d+(?:[.,]\d+)*|\d{1,3}(?:,\d{3})+|\d{1,12}(?:\.\d{1,12})?[×%]|\d{4}-\d\d-\d\d/g)) {
    if (m[0].length > 48) continue;
    terms.add(m[0]);
    if (terms.size >= 48) break;
  }
  for (const m of proposal.matchAll(quotes)) {
    terms.add(m[1]);
    if (terms.size >= 64) break;
  }
  const candidates: { proof: T; hits: string[]; excerpt: string }[] = [];
  const weights = new Map([...terms].map(t => [t, scope.includes(t) ? 6 : evidence.includes(t) ? 3 : 1]));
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
      if (value > score) { best = candidate; score = value; }
    }
    if (!best) break;
    matches.set(best.proof, { terms: best.hits, excerpt: best.excerpt });
    for (const hit of best.hits) covered.add(hit);
  }
  return { scope, matches };
}
