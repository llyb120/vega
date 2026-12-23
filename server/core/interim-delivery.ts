import { partialFence } from "./partial-delivery";
import { createHash } from "node:crypto";
import type { Task } from "./employee";
import { CODING_ADVISER_GATE_KIND, type Message, type Session, type Store } from "./store";

export type ConfirmedFact = { text: string; refs: string[] };
export type CheckedExcerpt = { facts: ConfirmedFact[]; limits: string[] };
export type InterimDelivery = CheckedExcerpt & { version: string; at: number; session: string; revision: number; cycle: number; plan: number; previewOnly?: true; proofSeq?: number; retainedFence?: string; retainedAfterFailure?: true };

// Previews are public-facing, narrow conclusions. Raw receipts, files and tool
// payloads never go in the notification. Treat links and commands as inert/unpublishable here.
export function interimLine(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.trim().length >= 2 && value.trim().length <= limit &&
    !/[\n\r\x00-\x1f\`<>{}\[\]@]|(?:https?|file|data|javascript):|(?:[/\\][\w.-]+){2}|\b(?:bearer|sk-[\w-]{12}|gh[pousr]_|github_pat_|AKIA[A-Z0-9]{16})|(?:password|token|secret|密码|密钥)\s*[:=：]/i.test(value);
}

// Optional only: malformed preview data must not disturb a valid audit verdict.
export function checkedExcerpt(raw: any, allowed: Set<string>, missing: string[]): CheckedExcerpt | undefined {
  if (!missing.length || !Array.isArray(raw?.facts) || !Array.isArray(raw?.limits) ||
      raw.limits.length !== missing.length) return;
  const limits = raw.limits.map((x: any, i: number) => x?.index === i + 1 && interimLine(x.text, 120) ? x.text.trim() : null);
  if (limits.some((s: string | null) => !s)) return;
  const facts = raw.facts.slice(0, 3).filter((f: any) => interimLine(f?.text, 140) && Array.isArray(f.refs) &&
    f.refs.length && f.refs.length <= 4 && f.refs.every((r: unknown) => typeof r === "string" && allowed.has(r)))
    .map((f: ConfirmedFact) => ({ text: f.text.trim(), refs: [...new Set(f.refs)].sort() }));
  return facts.length ? { facts, limits } : undefined;
}

// A missing section cannot silently disappear. When more than one section rejects,
// publish only explicitly corroborated facts and carry forward every section's gaps.
export function combinedExcerpt(results: { passed: boolean; interim?: CheckedExcerpt }[]): CheckedExcerpt | undefined {
  const rejected = results.filter(r => !r.passed);
  if (!rejected.length || rejected.some(r => !r.interim)) return;
  const first = rejected[0].interim!;
  const facts = first.facts.filter(f => rejected.every(r => r.interim!.facts.some(other =>
    other.text === f.text && other.refs.length === f.refs.length && f.refs.every(ref => other.refs.includes(ref)))));
  const limits = [...new Set(rejected.flatMap(r => r.interim!.limits))];
  return facts.length && limits.length ? { facts, limits } : undefined;
}
const digest = (s: unknown) => createHash("sha256").update(JSON.stringify(s)).digest("hex");
export function canOfferInterim(t: Task, previewOnly = false) {
  return !!t.workSession && t.deliveryVersions?.at(-1)?.status !== "reviewing" && !t.supplementPending && !t.pendingActionApproval && !t.pendingGitDivergence &&
    !t.partialDelivery && !t.schedule?.repeat &&
    (previewOnly || !t.blockedActions || !Object.keys(t.blockedActions).length) &&
    (t.status === "running" || ((t.status === "waiting" || t.status === "review_paused") && !!t.reviewHold?.repair));
}
// Never trust an old snapshot or a live admin switch to authorize a new delivery action.
function ownsInterim(t: Task, employee: string, s: Session | undefined) {
  return s?.asyncCoordinator === true && s.id === t.workSession && s.taskId === t.id &&
    s.employeeId === employee && !s.phaseRole && !s.phaseParent && !s.relayComputer;
}
export async function interimEnabled(store: Store, t: Task, employee: string) {
  if (!t.workSession) return false;
  return ownsInterim(t, employee, (await store.sessionsByIds([t.workSession])).get(t.workSession));
}
// A newer executable proposal invalidates the displayed snapshot even before
// its receipt arrives. Refused task_complete retries and audit bookkeeping do not.
const NON_WORK = new Set(["task_complete","task_wait","task_ask_user","memory_propose","context_budget","acp_status","recall","search_context"]);
export function codingInterimWatermark(rows: readonly Readonly<Message>[]) {
  return rows.findLast(r=>r.backgroundReceipt || r.phaseWork || r.coverageRecorded ||
    r.role==="assistant" && r.calls?.some(c=>!NON_WORK.has(c.name) && (c.name!=="task_progress" || c.arguments.stepOutput)))?.seq || 0;
}
async function isCodingInterim(store: Store, t: Task, s: Session | undefined) {
  if (!s?.asyncCoordinator || !s.codingDesignV2) return false;
  if (t.workKind==="coding") return true;
  const gate = await store.object<{kind?:string}>(CODING_ADVISER_GATE_KIND,s.id);
  return gate?.kind==="coding";
}
export async function codingInterimBound(store: Store, t: Task, s: Session, rows: readonly Readonly<Message>[]) {
  if (await isCodingInterim(store,t,s)) return codingInterimWatermark(rows);
}
export async function interimProofCurrent(store: Store, t: Task, d: InterimDelivery, s?: Session) {
  const sid = t.workSession;
  if (!sid) return false;
  const source = s ?? (await store.sessionsByIds([sid])).get(sid);
  if (!await isCodingInterim(store,t,source)) return d.proofSeq===undefined;
  // Old coding cards have no proof binding. Keep history, but don't let an
  // unbound card close a live task. Fetch only the indexed post-snapshot tail.
  if (d.proofSeq===undefined || d.proofSeq>0 && !await store.message(sid,d.proofSeq)) return false;
  return codingInterimWatermark((await store.messagePage(sid,{after:d.proofSeq})).messages)===0;
}
// Use on API projections only. Keep old notices, accepted results, and raw evidence intact;
// a stale card must no longer expose an accept button. One batched lookup, only for live cards.
export async function interimDisplay(store: Store, tasks: Task[]) {
  const sessions = await store.sessionsByIds(tasks.flatMap(t => currentInterim(t,true) ? [t.workSession!] : []));
  const valid = new Set(await Promise.all(tasks.map(async t=>{
    const d = currentInterim(t,true), s = t.workSession ? sessions.get(t.workSession) : undefined;
    if (!d || !s || !await interimProofCurrent(store,t,d,s)) return;
    if (heldAfterUnavailable(t) && (!d.retainedFence || !s.employeeId ||
        d.retainedFence !== await partialFence(store,s.employeeId,s.ownerId,t,"",[]))) return;
    return t.id;
  })));
  return (t: Task, employee: string): Task => {
    if (!t.interimDelivery) return t;
    if (valid.has(t.id) && ownsInterim(t,employee,sessions.get(t.workSession!))) {
      const { retainedFence: _private, ...card } = t.interimDelivery;
      return { ...t, interimDelivery: heldAfterUnavailable(t)
        ? { ...card, previewOnly: true, retainedAfterFailure: true } : card };
    }
    const { interimDelivery: _stale, ...rest } = t;
    return rest;
  };
}
export function makeInterim(t: Task, excerpt: CheckedExcerpt, at: number, previewOnly?: true, proofSeq?: number): InterimDelivery {
  const scope = { session: t.workSession!, revision: t.revision || 0, cycle: t.cycleBoundarySeq || 0, plan: t.planRevision || 0 };
  const version = digest([t.id, scope, excerpt, ...(previewOnly ? ["preview-only"] : []), ...(proofSeq===undefined ? [] : [proofSeq])]);
  return { ...scope, ...excerpt, at, version, ...(previewOnly && { previewOnly }), ...(proofSeq===undefined ? {} : {proofSeq}) };
}
function heldAfterUnavailable(t: Task) {
  return t.status === "waiting" && !!t.reviewHold && !t.reviewHold.repair &&
    t.reviewHold.session === t.workSession && t.reviewHold.revision === (t.revision || 0);
}
export function currentInterim(t: Task, displayHeld = false) {
  const d = t.interimDelivery;
  const eligible = canOfferInterim(t, d?.previewOnly) ||
    displayHeld && heldAfterUnavailable(t) && canOfferInterim({ ...t, status:"running" }, d?.previewOnly);
  return d && eligible && d.session === t.workSession && d.cycle === (t.cycleBoundarySeq || 0) &&
    d.plan === (t.planRevision || 0) && d.revision === (t.revision || 0) ? d : undefined;
}
export function interimText(d: CheckedExcerpt) {
  return "初步结论：" + d.facts.map(f => f.text).join("；") + "\n\n还没核实：" + d.limits.join("；");
}
