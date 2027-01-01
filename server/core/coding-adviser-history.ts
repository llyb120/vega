// Only stored gate records enter this adapter. Never decode a new model reply here.
import { CODING_ADVISER_GATE_KIND, type Store } from "./store";
import type { Criterion, Design } from "./coding-design";

type HistoricalGate = {
  design?: Design; legacyPlan?: unknown; verify?: unknown; plan?: string; kind?: string;
  designReview?: unknown; correctedReviewKey?: string; reviewRepair?: unknown;
  unreadableAdvice?: unknown; retryVerification?: string;
};

function text(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function historicalPlan(value: unknown, coding: boolean): Design | undefined {
  if (typeof value === "string") {
    const body = value.trim();
    if (!body || /^(?:待探查|无法规划|\[BLOCKED\])/.test(body)) return;
    if (/^(?:\{|\[\s*[{"\[]|`{3}(?:json\b|\s*[\[{]))/i.test(body)) {
      let decoded;
      try { decoded = JSON.parse(body.replace(/^`{3}(?:json)?\s*/i,"").replace(/\s*`{3}$/,"")); }
      catch { return; }
      if (!decoded || typeof decoded !== "object") return;
      value = decoded;
    } else value = {approach:body, criteria:[], format:"text"};
  }
  if (!value || typeof value !== "object") return;
  const d = value as Partial<Design>;
  const approach = text(d.approach);
  if (!approach || /^(?:待探查|无法规划|\[BLOCKED\])/.test(approach) || !Array.isArray(d.criteria) || (!d.criteria.length && d.format !== "text")) return;
  const revision = d.revision ?? 1;
  if (!Number.isSafeInteger(revision) || revision < 1) return;
  const lines = [approach];
  const criteria: Criterion[] = [
    {id:"D1",basis:"implementation",decision:"本轮用户要求",acceptance:"实现满足用户要求及明确约束。"},
  ];
  for (const item of d.criteria) {
    const decision = text(item?.decision), acceptance = text(item?.acceptance);
    const basis = item?.basis ?? "implementation";
    if (!decision || !acceptance || !["implementation","verification","browser","artifact"].includes(basis)) return;
    const commit = basis === "artifact" ? text(item.commit).toLowerCase() : "";
    if (basis === "artifact" && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) return;
    if (!approach.includes(decision) || !approach.includes(acceptance) || (commit && !approach.includes(commit)))
      lines.push(decision + "：" + acceptance + (commit ? "（" + commit + "）" : ""));
    // Checks stay separate from implementation advice and never become a model verdict.
    if (basis !== "implementation")
      criteria.push({id:"D"+(criteria.length+1),basis,decision,acceptance,...(commit && {commit})});
  }
  const research = d.advice === "research" || /^#*\s*调研方案/.test(approach) || (!coding && !d.criteria.length);
  return {revision,format:"text",advice:research ? "research" : "implementation",approach:lines.join("\n"),criteria};
}

export function upgradeStoredAdvice<T extends HistoricalGate>(state: T): T {
  const oldDesign = state.design && !(state.design.format === "text" && text(state.design.approach) &&
    Array.isArray(state.design.criteria) && state.design.criteria.length &&
    (state.design.advice === "implementation" || state.design.advice === "research"));
  if (!oldDesign && state.legacyPlan === undefined && state.verify === undefined) return state;
  const next = {...state};
  delete next.legacyPlan;
  delete next.verify;
  delete next.designReview;
  delete next.correctedReviewKey;
  delete next.reviewRepair;
  if (oldDesign || !state.design) {
    const saved = state.design ?? state.legacyPlan;
    const design = historicalPlan(saved,state.kind !== "general");
    if (design) next.design = design;
    else {
      // Never grant completion, promote a failed proposal, or lose the original bytes.
      next.unreadableAdvice = saved ?? true;
      delete next.plan;
      delete next.design;
      delete next.retryVerification;
    }
  }
  return next;
}

// A bounded pass before workers start also covers dormant tasks. Keep original
// sessions and messages immutable. A restart can safely repeat any completed page.
export async function migrateStoredAdvice(store: Store) {
  const marker = "migration:coding-advice-prose-v1";
  if (await store.get(marker,false)) return;
  let cursor = "";
  for (;;) {
    const rows = await store.all("SELECT id,data FROM objects WHERE kind=? AND id>? ORDER BY id LIMIT 100",CODING_ADVISER_GATE_KIND,cursor);
    if (!rows.length) break;
    await store.transaction(async()=>{
      for (const row of rows) {
        let state: HistoricalGate;
        try { state = JSON.parse(row.data); }
        catch { continue; } // A corrupt row must not block unrelated sessions at startup.
        if (!state || typeof state !== "object" || Array.isArray(state)) continue;
        const next = upgradeStoredAdvice(state);
        if (state !== next)
          await store.run("UPDATE objects SET data=? WHERE kind=? AND id=? AND data=?",JSON.stringify(next),CODING_ADVISER_GATE_KIND,row.id,row.data);
      }
    });
    cursor = rows.at(-1)!.id;
  }
  await store.put(marker,true);
}
