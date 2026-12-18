import { isSource } from "./delivery-evidence";
import type { Proof } from "./delivery-review";

const uuid = /\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b/gi;

// Look up literal citations, not keywords. A screenshot URL identifies the
// capture, not its pixels. Keep the preceding control state under its own ref.
export function browserCitations(report: string, proofs: Proof[], raw: Map<Proof, string>) {
  const ids = new Set((report.match(uuid) || []).slice(0, 64));
  const captures = new Set(report.match(/\/api\/files\/[^\s)"'<>\]]+/g)?.slice(0, 64));
  const excerpts = new Map<Proof, object>();
  if (!ids.size && !captures.size) return excerpts;
  const pages = new Map<string, { proof: Proof; tab: string; url: string; controls: string[] }>();
  const found = new Set<string>();
  let budget = 4 * 1024 * 1024;
  for (const proof of proofs) {
    if (excerpts.size >= 48 || budget <= 0) break;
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
        .slice(-8).map((line: string) => line.slice(0, 160));
      pages.set(source, { proof, url: page.url, tab: page.tab, controls });
    }
    const hits = page.url.match(uuid)?.filter((id: string) => ids.has(id) && !found.has(source + id));
    if (!hits?.length) continue;
    for (const id of hits) found.add(source + id);
    excerpts.set(proof, { tab: page.tab, url: page.url,
      ...(typeof page.text === "string" && { text: page.text.slice(0, 320) }) });
  }
  return excerpts;
}
