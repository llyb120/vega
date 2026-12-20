import { createHash } from "node:crypto";
import type { Task } from "./employee";
import type { Session, Store } from "./store";

export type ConfirmedFact = { text: string; refs: string[] };
export type CheckedExcerpt = { facts: ConfirmedFact[]; limits: string[] };
export type InterimDelivery = CheckedExcerpt & { version: string; at: number; session: string; revision: number; cycle: number; plan: number };

// Previews are public-facing, narrow conclusions. Raw receipts, files and tool
// payloads never go in the notification. Treat links and commands as inert/unpublishable here.
function line(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.trim().length >= 2 && value.trim().length <= limit &&
    !/[\n\r\x00-\x1f\`<>{}\[\]@]|(?:https?|file|data|javascript):|(?:[/\\][\w.-]+){2}|\b(?:bearer|sk-[\w-]{12}|gh[pousr]_|github_pat_|AKIA[A-Z0-9]{16})|(?:password|token|secret|密码|密钥)\s*[:=：]/i.test(value);
}

// Optional only: malformed preview data must not disturb a valid audit verdict.
export function checkedExcerpt(raw: any, allowed: Set<string>, missing: string[]): CheckedExcerpt | undefined {
  if (!missing.length || !Array.isArray(raw?.facts) || !Array.isArray(raw?.limits) ||
      raw.limits.length !== missing.length || missing.length > 4) return;
  const limits = raw.limits.map((x: any, i: number) => x?.index === i + 1 && line(x.text, 120) ? x.text.trim() : null);
  if (limits.some((s: string | null) => !s)) return;
  const facts = raw.facts.slice(0, 3).filter((f: any) => line(f?.text, 140) && Array.isArray(f.refs) &&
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
  return facts.length && limits.length && limits.length <= 4 ? { facts, limits } : undefined;
}
const digest = (s: unknown) => createHash("sha256").update(JSON.stringify(s)).digest("hex");
export function canOfferInterim(t: Task) {
  return !!t.workSession && !t.supplementPending && !t.pendingActionApproval && !t.pendingGitDivergence &&
    !t.partialDelivery && !t.schedule?.repeat &&
    (!t.blockedActions || !Object.keys(t.blockedActions).length) &&
    (t.status === "running" || (t.status === "waiting" && !!t.reviewHold?.repair));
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
// Use on API projections only. Keep old notices, accepted results, and raw evidence intact;
// a stale card must no longer expose an accept button. One batched lookup, only for live cards.
export async function interimDisplay(store: Store, tasks: Task[]) {
  const sessions = await store.sessionsByIds(tasks.flatMap(t => currentInterim(t) ? [t.workSession!] : []));
  return (t: Task, employee: string): Task => {
    if (!t.interimDelivery || (currentInterim(t) && ownsInterim(t, employee, sessions.get(t.workSession!)))) return t;
    const { interimDelivery: _stale, ...rest } = t;
    return rest;
  };
}
export function makeInterim(t: Task, excerpt: CheckedExcerpt, at: number): InterimDelivery {
  const scope = { session: t.workSession!, revision: t.revision || 0, cycle: t.cycleBoundarySeq || 0, plan: t.planRevision || 0 };
  const version = digest([t.id, scope, excerpt]);
  return { ...scope, ...excerpt, at, version };
}
export function currentInterim(t: Task) {
  const d = t.interimDelivery;
  return d && canOfferInterim(t) && d.session === t.workSession && d.cycle === (t.cycleBoundarySeq || 0) &&
    d.plan === (t.planRevision || 0) && d.revision === (t.revision || 0) ? d : undefined;
}
export function interimText(d: CheckedExcerpt) {
  return "初步结论：" + d.facts.map(f => f.text).join("；") + "\n\n还没核实：" + d.limits.join("；");
}
