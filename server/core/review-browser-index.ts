import { isSource } from "./delivery-evidence";
import type { Proof } from "./delivery-review";
import type { Redactor } from "./util";

type Entry = {
  proof: Proof; tab?: string; url?: string; snapshotId?: string; locale?: string;
  actions?: string[]; visible: string; controls: string;
};
const short = (v: unknown, max: number) => typeof v === "string" && v.length <= max ? v : undefined;
const tools = new Set(["browser_act", "browser_tabs", "browser_view", "browser_eval", "ui_capture_element"]);

// One row per observation, never one per URL. A language change or a modal
// can replace every label on a page without changing the URL or even the tab.
export function browserIndex(proofs: Proof[], raw: Map<Proof, string>, redact: Redactor) {
  const entries: Entry[] = [];
  for (const proof of proofs) {
    if (!tools.has(proof.tool) || !isSource(proof) || proof.navigationError) continue;
    const original = raw.get(proof);
    if (!original || original.length > 128000) continue;
    let page;
    try { page = JSON.parse(original); } catch { continue; }
    if (!page || page.viewError || page.observationError || page.contextCompacted || page.evidenceOmitted) continue;
    const capture = proof.tool === "ui_capture_element";
    const evaluated = proof.tool === "browser_eval";
    let value = page.value;
    if (evaluated && typeof value === "string" && value.trimStart().startsWith("{")) {
      try { value = JSON.parse(value); } catch { /* Keep the original text. */ }
    }
    const url = short(capture ? page.pageUrl : page.url ?? value?.url ?? proof.lastSeenUrl, 1024);
    const tab = short(capture ? page.tabTag : page.tab, 120);
    const snapshotId = short(capture && typeof page.url === "string" ? page.url.split("/").pop() : page.snapshotId, 128);
    const locale = short(value?.locale ?? value?.umi_locale ?? value?.ls?.umi_locale ?? value?.loc ?? page.locale, 48);
    let visible = typeof page.text === "string" ? page.text : "";
    if (evaluated) {
      if (value == null) continue;
      try { visible = JSON.stringify(value); } catch { continue; }
    }
    // Search rendered controls without coordinates, tool notes or other tabs.
    const controls = !evaluated && typeof page.elements === "string" ? page.elements.split("\n")
      .filter((line: string) => !/password|token|secret|密码/i.test(line))
      .map((line: string) => line.replace(/^\[\d+\] /, "").replace(/ @\(-?\d+,-?\d+\)$/, "")).join("\n") : "";
    const actions = Array.isArray(page.actions) ? page.actions.filter((s: unknown) => short(s, 96)).slice(-4) : undefined;
    if (visible || controls || snapshotId)
      entries.push({ proof, ...redact.value({ tab, url, snapshotId, locale, actions, visible, controls }) });
  }

  return (query: string, eligible: ReadonlySet<Proof>, limit = 10) => {
    const found = new Map<Proof, object>();
    if (!entries.length) return found;
    const terms = new Set<string>();
    const pairs = new Set<string>();
    let previous = "", end = 0;
    for (const hit of query.matchAll(/[「“"`‘]([^「」“”"`‘’\n]{2,96})[」”"`’]/gu)) {
      const phrase = hit[1].trim();
      if (phrase.length >= 2 && !/^R\d+$/.test(phrase)) terms.add(phrase);
      if (previous && phrase && hit.index - end <= 24 && !query.slice(end, hit.index).includes("\n"))
        pairs.add(previous + " " + phrase);
      previous = phrase;
      end = hit.index + hit[0].length;
      if (terms.size >= 64 || pairs.size >= 64) break;
    }
    // Match a visible HTTP error, never a number in a URL or screenshot ID.
    for (const hit of query.matchAll(/(?<![\w#./-])[45]\d\d(?![\w./-])/g)) {
      terms.add(hit[0]);
      if (terms.size >= 72) break;
    }
    for (const pair of pairs) terms.add(pair);
    const ids = new Set<string>();
    for (const hit of query.matchAll(/\b(?:ui-cap-)?([a-f\d]{32})\.(?:png|jpe?g)\b/gi)) {
      ids.add(hit[1]);
      if (ids.size === 64) break;
    }
    const navigation = /(?:导航|切换|跳转|持久|回落|navigation|switch|persist)/i.test(query);
    if (!terms.size && !ids.size && !navigation) return found;
    // Preserve the observations on either side of a cited capture. Never
    // transfer labels or a locale from one observation to another.
    const neighbors = new Set<Entry>();
    for (const [i, row] of entries.entries()) {
      if (!eligible.has(row.proof) || !row.url || !row.tab || !row.snapshotId ||
          row.proof.tool !== "ui_capture_element" || !query.includes(row.snapshotId)) continue;
      for (const other of [entries[i - 1], entries[i + 1]]) {
        if (other?.url === row.url && other.tab === row.tab && other.proof.ref.split("#")[0] === row.proof.ref.split("#")[0] &&
            other.proof.tool !== "ui_capture_element") neighbors.add(other);
      }
    }
    const statuses = new Map([...terms].filter(t => /^[45]\d\d$/.test(t))
      .map(t => [t, new RegExp("(?<![\\w./#-])" + t + "(?![\\w./-])")]));
    // Keep the action and its follow-up locale probe as independent receipts.
    // Never copy an inferred locale onto a screenshot or an earlier page.
    const paired = new Map<Entry, Entry>();
    const byTab = new Map<string, Entry>();
    for (const row of entries) {
      if (!row.tab) continue;
      const key = JSON.stringify([row.proof.ref.split("#")[0], row.tab]);
      const before = byTab.get(key);
      byTab.set(key, row);
      if (!before || !eligible.has(row.proof) || !eligible.has(before.proof) ||
          (before.url && row.url && before.url !== row.url)) continue;
      const probe = row.proof.tool === "browser_eval" && row.locale ? row :
        before.proof.tool === "browser_eval" && before.locale ? before : undefined;
      if (!probe) continue;
      const view = probe === row ? before : row;
      if (view.proof.tool === "browser_eval" || view.proof.tool === "ui_capture_element") continue;
      if (view === row && row.actions?.length) continue;
      paired.set(view, probe);
    }
    const candidates = [];
    const counts = new Map<string, number>();
    for (const row of entries) {
      if (!eligible.has(row.proof)) continue;
      const id = row.snapshotId?.match(/^(?:ui-cap-)?([a-f\d]{32})(?:\.(?:png|jpe?g))?$/i)?.[1];
      const capture = !!id && ids.has(id);
      const hits = [];
      for (const term of terms) {
        const status = statuses.get(term);
        if (status && row.proof.tool === "browser_eval") continue;
        const source = !status && row.controls.includes(term) ? row.controls : row.visible;
        const at = status ? source.search(status) : source.indexOf(term);
        if (at < 0) continue;
        hits.push({ term, at, source });
        counts.set(term, (counts.get(term) ?? 0) + 1);
      }
      const probe = paired.get(row);
      const action = navigation && !!probe && !!row.actions?.length && !!row.url && probe.url === row.url;
      if (capture || hits.length || neighbors.has(row) || action)
        candidates.push({ row, hits, capture, probe, action });
    }

    // Cover distinct rare terms first. Keep separate receipts for each state,
    // with only observed metadata. A snapshot ID proves capture, not pixels.
    const covered = new Set<string>();
    // A shared HTTP status can occur in both language states. Preserve a
    // short sample of the actual page chrome, without guessing its language.
    const coverageKey = (row: Entry, term: string) => {
      const state = row.locale || paired.get(row)?.locale || (statuses.has(term) ? row.visible.slice(0, 48) : "");
      return state ? JSON.stringify([term, row.url, state]) : term;
    };
    const weight = (term: string) => pairs.has(term) || statuses.has(term)
      ? 16 : Math.min(12, term.length) / counts.get(term)!;
    for (const item of candidates.reverse()) item.hits.sort((a, b) => weight(b.term) - weight(a.term));
    while (found.size < limit) {
      let best: typeof candidates[number] | undefined, score = 0;
      for (const item of candidates) {
        if (found.has(item.row.proof)) continue;
        const rank = item.hits.reduce((n, hit) => {
          if (covered.has(coverageKey(item.row, hit.term))) return n;
          return n + weight(hit.term);
        }, item.capture || neighbors.has(item.row) ? 20 : item.action ? 2 : item.probe && item.hits.some(h => statuses.has(h.term)) ? 1 : 0);
        if (rank > score) { best = item; score = rank; }
      }
      if (!best) break;
      const { proof, visible, controls, ...meta } = best.row;
      const excerpts: string[] = [];
      for (const { term, at, source } of best.hits) {
        if (covered.has(coverageKey(best.row, term)) || excerpts.some(s => s.includes(term))) continue;
        const start = Math.max(0, at - 100);
        excerpts.push(source.slice(start, start + 280));
        if (excerpts.length === 2) break;
      }
      if (neighbors.has(best.row) && visible) {
        // Include the state around the operation, not just a shared URL.
        const tail = visible.slice(-280);
        if (!excerpts.includes(tail)) excerpts.splice(1, 1, tail);
        const selected = controls.split("\n").find(line => /(?:checked|selected)=true/.test(line));
        if (selected) excerpts.push(selected.slice(0, 120));
      }
      if (visible && best.hits.some(h => statuses.has(h.term)) && !excerpts[0]?.startsWith(visible.slice(0, 60)))
        excerpts.push(visible.slice(0, 100));
      if (!excerpts.length && visible) excerpts.push(visible.slice(0, 280));
      for (const { term } of best.hits) if (excerpts.some(s => s.includes(term))) covered.add(coverageKey(best.row, term));
      found.set(proof, { ...meta, excerpts });
      if (best.probe && found.size < limit && !found.has(best.probe.proof)) {
        const { proof, visible, controls, ...meta } = best.probe;
        found.set(proof, { ...meta, excerpts: [visible.slice(0, 280)] });
      }
    }
    return found;
  };
}
