import { isSource } from "./delivery-evidence";
import type { Proof } from "./delivery-review";

const uuid = /\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/gi;

// Chrome returns overlapping history windows, including records from other
// tabs. Emit the first observation and any later changes under their real refs.
// A local id and a page UUID are different keys. Never join them by position.
function eventCitations(report: string, proofs: Proof[], raw: Map<Proof, string>) {
  const events = new Map<Proof, object>();
  const mention = /download|下载|导出/i;
  const downloads = mention.test(report);
  // Don't match an unrelated historical download just because its id
  // happens to occur in a timestamp, a URL, a UUID or a tool reference.
  const claims = report.replace(uuid, "").replace(/https?:\/\/[^\s|)]+/gi, "");
  const numbers = new Set(claims.match(/\b[1-5]\d{2}\b/g));
  const downloadNumbers = new Set<string>();
  if (downloads) for (const line of claims.split("\n")) {
    if (!mention.test(line) && !line.includes("|")) continue;
    for (const n of line.replace(/(\d),(?=\d{3}\b)/g, "$1").match(/(?<![\w#.:/-])\d{1,16}(?![\w:/-]|\.\d)/g) || [])
      downloadNumbers.add(n);
  }
  const seen = new Map<string, string>();
  let budget = 4 * 1024 * 1024, remaining = 48;
  for (const p of proofs) {
    if (!remaining || budget <= 0) break;
    if (!isSource(p) || (p.tool !== "browser_eval" && !(downloads && p.tool === "browser_debug"))) continue;
    const text = raw.get(p);
    if (!text || text.length > 128000) continue;
    budget -= text.length;
    let page;
    try { page = JSON.parse(text); } catch { continue; }
    if (!page || page.viewError || page.observationError) continue;
    if (p.tool === "browser_eval") {
      const value = page.value;
      const status = value?.httpStatus ?? value?.status;
      if (!/^[1-5]\d{2}$/.test(String(status)) || !numbers.has(String(status)) ||
          (!value.url && !value.origin && !p.lastSeenUrl)) continue;
      // Keep the actual response, including error status, separate per origin.
      if (text.length <= 1600) { events.set(p, page); remaining--; }
      continue;
    }
    if (!Array.isArray(page.downloads)) continue;
    const records = [];
    for (const d of page.downloads) {
      if (!remaining) break;
      if (!d || !/^\d{1,16}$/.test(String(d.id)) || typeof d.state !== "string") continue;
      const file = typeof d.path === "string" ? d.path.split(/[/\\]/).at(-1)?.slice(-180) : undefined;
      if (!downloadNumbers.has(String(d.id)) && !(file && report.includes(file)) &&
          !(d.totalBytes >= 1024 && downloadNumbers.has(String(d.totalBytes)))) continue;
      const origin = typeof d.url === "string" && URL.canParse(d.url) ? new URL(d.url).origin : undefined;
      const record = { id: d.id, file, origin, state: d.state, bytesReceived: d.bytesReceived,
        totalBytes: d.totalBytes, startTime: d.startTime, endTime: d.endTime, exists: d.exists };
      const key = JSON.stringify([d.id, d.startTime, d.url, !(d.startTime && d.url) && p.ref.split("#")[0]]);
      const snapshot = JSON.stringify(record);
      if (seen.get(key) === snapshot || snapshot.length > 768) continue;
      seen.set(key, snapshot);
      records.push(record);
      remaining--;
    }
    if (records.length) events.set(p, { downloads: records });
  }
  return events;
}

// Look up literal citations, not keywords. A screenshot URL identifies the
// capture, not its pixels. Keep the preceding control state under its own ref.
export function browserCitations(report: string, proofs: Proof[], raw: Map<Proof, string>) {
  const ids = new Set((report.match(uuid) || []).slice(0, 64));
  const captures = new Set(report.match(/\/api\/files\/[^\s)"'<>\]]+/g)?.slice(0, 64));
  const excerpts = eventCitations(report, proofs, raw);
  if (!ids.size && !captures.size) return excerpts;
  const limit = excerpts.size + 48;
  const pages = new Map<string, { proof: Proof; tab: string; url: string; controls: string[] }>();
  const found = new Set<string>();
  let budget = 4 * 1024 * 1024;
  for (const proof of proofs) {
    if (excerpts.size >= limit || budget <= 0) break;
    if (!["browser_view", "browser_tabs", "browser_act", "browser_eval", "ui_capture_element"].includes(proof.tool)) continue;
    const text = raw.get(proof);
    const source = proof.ref.split("#")[0];
    if (!text || !isSource(proof) || text.length > 64000) {
      pages.delete(source);
      continue;
    }
    budget -= text.length;
    let page;
    try { page = JSON.parse(text); } catch { pages.delete(source); continue; }
    if (proof.tool === "ui_capture_element") {
      if (!captures.has(page?.url) || page.url.length > 1024 || typeof page.pageUrl !== "string" ||
          page.pageUrl.length > 1024 || typeof page.tabTag !== "string" || page.tabTag.length > 120) continue;
      const previous = pages.get(source);
      const same = previous && previous.url === page.pageUrl && previous.controls.length > 0 && previous.tab === page.tabTag;
      if (same) excerpts.set(previous.proof, { ...excerpts.get(previous.proof), tab: previous.tab, url: previous.url, controls: previous.controls });
      excerpts.set(proof, { url: page.url, tabTag: page.tabTag,
        ...(same ? { priorObservation: previous.proof.ref } : { pageUrl: page.pageUrl }) });
      continue;
    }
    if (!page || page.viewError || page.observationError || typeof page.tab !== "string" || page.tab.length > 120) {
      pages.delete(source);
      continue;
    }
    if (proof.tool === "browser_eval" && page.tab === pages.get(source)?.tab &&
        (!page.url || page.url === pages.get(source)?.url)) continue;
    pages.delete(source);
    if (typeof page.url !== "string" || !/^https?:\/\//i.test(page.url) || page.url.length > 1024) continue;
    if (typeof page.elements === "string") {
      const controls = page.elements.split("\n")
        .filter((line: string) => /\bval="[^"]+"|\b(?:checked|selected)=true\b/.test(line) &&
          !/password|secret|token|密码/i.test(line))
        .slice(-8).map((line: string) => line.replace(/^\[\d+\] /, "")
          .replace(/(?: editable)?(?: \[overlay\])? @\(-?\d+,-?\d+\)$/, "").slice(0, 160));
      pages.set(source, { proof, url: page.url, tab: page.tab, controls });
    }
    const hits = page.url.match(uuid)?.filter((id: string) => ids.has(id) && !found.has(source + id));
    if (!hits?.length) continue;
    for (const id of hits) found.add(source + id);
    excerpts.set(proof, { ...excerpts.get(proof), tab: page.tab, url: page.url,
      ...(typeof page.text === "string" && { text: page.text.slice(0, 320) }) });
  }
  return excerpts;
}
