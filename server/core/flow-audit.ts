import { formatUserFacingPhaseAuditStep, sanitizeUserFacingPhaseAuditText } from "../../shared/phase-audit-display";
import { FLOW_MAX, readFlowCalls, type FlowCall } from "./flow-calls";
import { REVIEW_FAILURES, type ReviewAttempt } from "./review-requests";
import { parsePreviewText, parseReferenceText, parseReviewText } from "./review-text";
import type { Message, Session, Store } from "./store";
import { ADVISOR_HISTORY } from "./task-advisors";
import { redactModelForViewer, sanitizeOpaqueProviderError } from "./user-config";
import type { Model } from "./config";
import { clip, type Redactor } from "./util";
import { archiveAuditInput } from "./audit-input-archive";

export const flowAuditKind = (sessionId: string) => "flow-audit:" + sessionId;

export type AuditCallMode = "review" | "read_continuation" | "reference_repair" | "preview";

export type ParsedAuditReply =
  | { kind: "read_request"; command: string }
  | {
      kind: "verdict";
      passed: boolean;
      basis: "receipts" | "answer";
      refs: string[];
      missing: string[];
      excluded?: { id: string; quote: string }[];
      resolved?: { id: string; refs: string[] }[];
      interim?: { facts: { text: string; refs: string[] }[]; limits: { index: number; text: string }[] };
    }
  | {
      kind: "preview";
      safe: boolean;
      facts?: { text: string; refs: string[] }[];
      limits?: { index: number; text: string }[];
    }
  | { kind: "reference_repair"; groups: string[][] };

export type FlowAuditStored = {
  id: string;
  role: "audit";
  mode: AuditCallMode;
  at: number;
  endedAt?: number;
  status: "running" | "returned" | "failed" | "stopped";
  section?: number;
  totalSections?: number;
  sectionFile?: string;
  sectionFocus?: string;
  readStep?: number;
  retry?: boolean;
  backup?: boolean;
  emptyRecovery?: boolean;
  model?: string;
  providerScope?: "system" | "user";
  proposal?: {
    summary?: string;
    evidence?: string;
    body?: string;
    caveats?: string[];
    files?: { name: string; size?: number }[];
  };
  history?: { role: "user" | "assistant"; text: string }[];
  input?: string;
  recoveryHint?: string;
  /** New transport-visible input archive. Undefined on historical traces. */
  archiveCapture?: boolean;
  thinking?: string;
  reply?: string;
  parsedReply?: ParsedAuditReply;
  usage?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    totalTokens?: number;
  };
  userError?: string;
  adminError?: string;
};

export type FlowCallSummary = {
  verdict?: "passed" | "gaps" | "unavailable" | "read_request" | "reference_repair" | "preview" | "running" | "unknown";
  /** Only a verified historical submission receipt, never proximity. */
  reviewGroupId?: string;
  reviewGroupVerdict?: "passed" | "gaps" | "unavailable";
  mode?: AuditCallMode | "precheck" | "advisor";
  section?: number;
  totalSections?: number;
  readStep?: number;
  backup?: boolean;
  jumpSeq?: number;
  preview?: string;
};

function stripCodeFence(raw: string): string {
  return raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
}

export function parseAuditReplyBestEffort(rawReply: string | undefined, mode: AuditCallMode): ParsedAuditReply | undefined {
  const trimmed = String(rawReply || "").trim();
  if (!trimmed) return undefined;
  if (/^(?:READ|FIND)\b/.test(trimmed) && !trimmed.includes("\n")) {
    return { kind: "read_request", command: clip(trimmed, 240) };
  }
  if (mode === "preview") {
    try {
      const parsed = trimmed.startsWith("{") || trimmed.startsWith("```")
        ? JSON.parse(stripCodeFence(trimmed))
        : parsePreviewText(trimmed);
      if (typeof parsed?.safe === "boolean") {
        return {
          kind: "preview",
          safe: parsed.safe,
          ...(Array.isArray(parsed.facts) && parsed.facts.length ? { facts: parsed.facts.slice(0, 5) } : {}),
          ...(Array.isArray(parsed.limits) && parsed.limits.length ? { limits: parsed.limits.slice(0, 24) } : {}),
        };
      }
    } catch {}
    return undefined;
  }
  if (mode === "reference_repair") {
    try {
      const parsed = trimmed.startsWith("[") || trimmed.startsWith("{") || trimmed.startsWith("```")
        ? JSON.parse(stripCodeFence(trimmed))
        : parseReferenceText(trimmed);
      const groups = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.groups)
          ? parsed.groups
          : undefined;
      if (Array.isArray(groups)) {
        return {
          kind: "reference_repair",
          groups: groups
            .filter((g: unknown) => Array.isArray(g))
            .slice(0, 24)
            .map((g: unknown[]) => g.filter((x): x is string => typeof x === "string").slice(0, 24)),
        };
      }
    } catch {}
    return undefined;
  }
  try {
    const parsed = trimmed.startsWith("{") || trimmed.startsWith("```")
      ? JSON.parse(stripCodeFence(trimmed))
      : parseReviewText(trimmed);
    if (typeof parsed?.passed === "boolean" && (parsed.basis === "receipts" || parsed.basis === "answer")) {
      return {
        kind: "verdict",
        passed: parsed.passed,
        basis: parsed.basis,
        refs: Array.isArray(parsed.refs) ? parsed.refs.filter((r: unknown): r is string => typeof r === "string").slice(0, 32) : [],
        missing: Array.isArray(parsed.missing) ? parsed.missing.filter((m: unknown): m is string => typeof m === "string").map((m: string) => clip(m, 400)).slice(0, 32) : [],
        ...(Array.isArray(parsed.excluded) && parsed.excluded.length ? { excluded: parsed.excluded.slice(0, 24) } : {}),
        ...(Array.isArray(parsed.resolved) && parsed.resolved.length ? { resolved: parsed.resolved.slice(0, 24) } : {}),
        ...(parsed.interim && typeof parsed.interim === "object" ? { interim: parsed.interim } : {}),
      };
    }
  } catch {}
  return undefined;
}

function extractInputMetadata(rawInput: string, redact: Redactor, fallbackSection?: number) {
  let section = Number.isSafeInteger(fallbackSection) && (fallbackSection || 0) > 0 ? fallbackSection : undefined;
  let totalSections: number | undefined;
  let sectionFile: string | undefined;
  let sectionFocus: string | undefined;
  let proposal: FlowAuditStored["proposal"];
  const trimmed = rawInput.trim();
  if (trimmed.startsWith("{")) {
    try {
      const obj = JSON.parse(trimmed);
      if (obj?.section && typeof obj.section === "object") {
        if (Number.isSafeInteger(obj.section.index)) section = obj.section.index;
        if (Number.isSafeInteger(obj.section.total)) totalSections = obj.section.total;
        if (typeof obj.section.file === "string" && obj.section.file.trim()) sectionFile = clip(redact.text(obj.section.file.trim()), 200);
        if (typeof obj.section.focus === "string" && obj.section.focus.trim()) sectionFocus = clip(redact.text(obj.section.focus.trim()), 240);
      } else if (obj?.snapshot && Number.isSafeInteger(obj.snapshot.pages) && obj.snapshot.pages > 1) {
        totalSections = obj.snapshot.pages;
      }
      if (obj?.proposal && typeof obj.proposal === "object") {
        const p = obj.proposal;
        proposal = {
          ...(typeof p.summary === "string" && p.summary.trim() ? { summary: clip(redact.text(p.summary.trim()), 2000) } : {}),
          ...(typeof p.evidence === "string" && p.evidence.trim() ? { evidence: clip(redact.text(p.evidence.trim()), 4000) } : {}),
          ...(typeof p.body === "string" && p.body.trim() ? { body: clip(redact.text(p.body.trim()), 24000) } : {}),
          ...(Array.isArray(p.caveats) && p.caveats.length
            ? { caveats: p.caveats.filter((c: unknown): c is string => typeof c === "string" && Boolean(c.trim())).map((c: string) => formatUserFacingPhaseAuditStep(clip(redact.text(c.trim()), 400))).slice(0, 24) }
            : {}),
          ...(Array.isArray(p.files) && p.files.length
            ? {
                files: p.files
                  .filter((f: any) => f && typeof f.name === "string")
                  .slice(0, 24)
                  .map((f: any) => ({ name: clip(redact.text(f.name), 200), ...(Number.isFinite(f.size) ? { size: Number(f.size) } : {}) })),
              }
            : {}),
        };
        if (!Object.keys(proposal).length) proposal = undefined;
      }
    } catch {}
  } else {
    const secIdx = /(?:^|\n)section:\n(?: [^\n]+\n)*? index: (\d+)/.exec(trimmed);
    const secTotal = /(?:^|\n)section:\n(?: [^\n]+\n)*? total: (\d+)/.exec(trimmed);
    if (secIdx) section = Number(secIdx[1]);
    if (secTotal) totalSections = Number(secTotal[1]);
  }
  return { section, totalSections, sectionFile, sectionFocus, proposal };
}

function boundHistory(history: readonly Message[] | undefined, redact: Redactor): FlowAuditStored["history"] {
  if (!Array.isArray(history) || !history.length) return undefined;
  let budget = 36000;
  const out: { role: "user" | "assistant"; text: string }[] = [];
  for (const m of history.slice(-16)) {
    if (m.role !== "user" && m.role !== "assistant") continue;
    const raw = String(m.text || "").trim();
    if (!raw || budget <= 0) continue;
    const take = Math.min(budget, 12000);
    const text = clip(redact.text(raw), take);
    budget -= text.length;
    out.push({ role: m.role, text });
  }
  return out.length ? out : undefined;
}

export async function saveFlowAuditStart(
  store: Store,
  sessionId: string,
  callId: string | undefined,
  opts: {
    mode: AuditCallMode;
    section?: number;
    readStep?: number;
    retry?: boolean;
    backup?: boolean;
    recoveryHint?: string;
    judge: Model;
    input: string;
    history?: readonly Message[];
    /** The root used to construct the provider call; binds archival permission. */
    archiveRoot?: Session;
    redact: Redactor;
  },
): Promise<FlowAuditStored | undefined> {
  if (!callId) return undefined;
  try {
    const meta = extractInputMetadata(opts.input, opts.redact, opts.section);
    const archiveCapture = await archiveAuditInput(store, sessionId, callId, opts.input, opts.history, opts.recoveryHint, opts.redact, opts.archiveRoot);
    const record: FlowAuditStored = {
      id: callId,
      role: "audit",
      mode: opts.mode,
      at: Date.now(),
      status: "running",
      archiveCapture,
      ...(meta.section ? { section: meta.section } : {}),
      ...(meta.totalSections ? { totalSections: meta.totalSections } : {}),
      ...(meta.sectionFile ? { sectionFile: meta.sectionFile } : {}),
      ...(meta.sectionFocus ? { sectionFocus: meta.sectionFocus } : {}),
      ...(opts.readStep ? { readStep: opts.readStep } : {}),
      ...(opts.retry ? { retry: true } : {}),
      ...(opts.backup ? { backup: true } : {}),
      ...(opts.recoveryHint ? { emptyRecovery: true, recoveryHint: clip(opts.redact.text(opts.recoveryHint), 1200) } : {}),
      model: opts.judge.selection,
      providerScope: opts.judge.providerScope,
      ...(meta.proposal ? { proposal: meta.proposal } : {}),
      ...(boundHistory(opts.history, opts.redact) ? { history: boundHistory(opts.history, opts.redact) } : {}),
      input: clip(opts.redact.text(opts.input), 48000),
    };
    await store.save(flowAuditKind(sessionId), callId, record);
    return record;
  } catch {
    return undefined;
  }
}

export async function saveFlowAuditEnd(
  store: Store,
  sessionId: string,
  initial: FlowAuditStored | undefined,
  opts: {
    status: "returned" | "failed" | "stopped";
    thinking?: string;
    reply?: string;
    usage?: Message["usage"];
    error?: unknown;
    judge: Model;
    redact: Redactor;
  },
): Promise<void> {
  if (!initial?.id) return;
  try {
    const thinking = opts.thinking?.trim() ? clip(opts.redact.text(opts.thinking.trim()), 32000) : undefined;
    const reply = opts.reply?.trim() ? clip(opts.redact.text(opts.reply.trim()), 32000) : undefined;
    const parsedReply = reply ? parseAuditReplyBestEffort(reply, initial.mode) : undefined;
    let userError: string | undefined;
    let adminError: string | undefined;
    if (opts.error !== undefined) {
      const emptyKind = (opts.error as any)?.emptyKind;
      if ((opts.error as any)?.kind === "empty") {
        const msg = emptyKind === "silent_thinking" || thinking
          ? "复核模型仅返回推理，未生成结论"
          : "复核模型未返回正文";
        userError = msg;
        adminError = msg;
      } else {
        userError = clip(opts.redact.text(sanitizeOpaqueProviderError(opts.error, opts.judge, false)), 600);
        adminError = clip(opts.redact.text(sanitizeOpaqueProviderError(opts.error, opts.judge, true)), 1200);
      }
    }
    const snapshot: FlowAuditStored = {
      ...initial,
      endedAt: Date.now(),
      status: opts.status,
      ...(thinking ? { thinking } : {}),
      ...(reply ? { reply } : {}),
      ...(parsedReply ? { parsedReply } : {}),
      ...(opts.usage ? { usage: opts.usage } : {}),
      ...(userError ? { userError } : {}),
      ...(adminError ? { adminError } : {}),
    };
    await store.save(flowAuditKind(sessionId), initial.id, snapshot);
    const ids = await store.all("SELECT id FROM objects WHERE kind=? ORDER BY id DESC LIMIT -1 OFFSET ?", flowAuditKind(sessionId), FLOW_MAX);
    if (ids.length) {
      for (const row of ids) {
        await store.run("DELETE FROM objects WHERE kind=? AND id=?", flowAuditKind(sessionId), row.id);
      }
    }
  } catch {
    // Telemetry write must never affect delivery audit execution.
  }
}

// A transport response is not a host verdict. New attempts carry the exact
// flow-call ID; older traced calls cannot be matched by order or anchor/time.
// Synthetic legacy receipt nodes already encode an exact message/attempt index.
type AuditAttempt = ReviewAttempt & {
  flowCallId?: string;
  precheck?: boolean;
  hostDecision?: { basis: "receipts" | "answer"; refCount: number; missingCount: number };
};
type AuditAttemptLocation = { seq: number; index: number; attempt: AuditAttempt };
export function indexAuditAttempts(rows: readonly { seq?: number; attempts?: readonly AuditAttempt[] }[]) {
  const byId = new Map<string, AuditAttemptLocation | undefined>();
  const add = (id: string, location: AuditAttemptLocation) => {
    byId.set(id, byId.has(id) ? undefined : location);
  };
  for (const row of rows) {
    if (!Number.isSafeInteger(row.seq) || !Array.isArray(row.attempts)) continue;
    for (const [index, attempt] of row.attempts.entries()) {
      if (!attempt || attempt.outcome === "reused") continue;
      const location = { seq: row.seq!, index, attempt };
      add("audit-receipt-" + row.seq + "-" + index, location);
      if (typeof attempt.flowCallId === "string" && attempt.flowCallId && !attempt.flowCallId.startsWith("audit-receipt-"))
        add(attempt.flowCallId, location);
    }
  }
  return byId;
}
export function exactAuditAttempt(call: FlowCall, index: ReturnType<typeof indexAuditAttempts>) {
  const match = index.get(call.id);
  if (!match || Boolean(match.attempt.precheck) !== (call.role === "precheck") ||
      Boolean(call.receipt) !== call.id.startsWith("audit-receipt-")) return undefined;
  return match;
}
export function hostAuditVerdict(call: FlowCall, attempt?: AuditAttempt, traceStatus?: FlowAuditStored["status"]): "passed" | "gaps" | "unavailable" | "unknown" {
  // A parsed provider answer may be internally well-formed while host
  // citation/scope/coverage validation rejects it. No record = unknown.
  if (call.status === "failed" || call.status === "stopped" || call.status === "no_result" || traceStatus === "failed" || traceStatus === "stopped") return "unavailable";
  if (call.status !== "returned" && !(call.receipt && call.status === "gaps")) return "unknown";
  if (!attempt) return "unknown";
  // Repair calls do not cast a vote. A failed/invalid attempt cannot pass.
  if (attempt.outcome !== "received" || attempt.failure) return "unavailable";
  if (attempt.referenceRepair) return "unknown";
  if (attempt.verdict === "passed" || attempt.verdict === "gaps") return attempt.verdict;
  return "unknown";
}

type SubmissionCorrelation = {
  callRow?: Readonly<Message>;
  callArgs?: Record<string, any>;
  toolRow?: Readonly<Message>;
  matchedAttempt?: AuditAttempt;
  allAttempts: AuditAttempt[];
  attemptCallIds: (string | undefined)[];
};

function findAuditSubmission(
  call: FlowCall,
  allCalls: readonly FlowCall[],
  rows: readonly Readonly<Message>[],
  attemptIndex: ReturnType<typeof indexAuditAttempts>,
): SubmissionCorrelation {
  const exact = exactAuditAttempt(call, attemptIndex);
  let toolRow = exact ? rows.find(m => m.seq === exact.seq && m.role === "tool") : undefined;
  // Anchor proximity may help locate the *submission*, but does not establish
  // which call voted on it. Never use this navigation fallback for a verdict.
  if (!toolRow && !call.receipt) {
    const nextCompleteIdx = rows.findIndex(
      (m) => (m.seq || 0) >= Math.max(1, call.anchor) && m.role === "tool" && (m.name === "task_complete" || Boolean(m.diagnostics?.deliveryReview?.length)),
    );
    if (nextCompleteIdx >= 0) {
      const candidate = rows[nextCompleteIdx];
      const interveningAssistant = rows.some(
        (m) =>
          (m.seq || 0) > call.anchor &&
          (m.seq || 0) < (candidate.seq || 0) &&
          m.role === "assistant" &&
          m.calls?.some((c) => c.name === "task_complete"),
      );
      if (!interveningAssistant) toolRow = candidate;
    }
  }

  let callRow: Readonly<Message> | undefined;
  let callArgs: Record<string, any> | undefined;
  if (toolRow?.callId) {
    callRow = rows.findLast((m) => m.role === "assistant" && Boolean(m.calls?.some((c) => c.id === toolRow!.callId)));
    const matchedCall = callRow?.calls?.find((c) => c.id === toolRow!.callId);
    if (matchedCall?.arguments && typeof matchedCall.arguments === "object") callArgs = matchedCall.arguments;
  } else {
    callRow = rows.findLast(
      (m) => (m.seq || 0) <= call.anchor && m.role === "assistant" && Boolean(m.calls?.some((c) => c.name === "task_complete")),
    );
    const matchedCall = callRow?.calls?.findLast((c) => c.name === "task_complete");
    if (matchedCall?.arguments && typeof matchedCall.arguments === "object") callArgs = matchedCall.arguments;
  }

  const allAttempts: AuditAttempt[] = Array.isArray(toolRow?.diagnostics?.deliveryReview) ? toolRow!.diagnostics!.deliveryReview! : [];
  const attemptCallIds: (string | undefined)[] = new Array(allAttempts.length).fill(undefined);
  if (toolRow) {
    // Links also require a visible flow node, not just an arbitrary string in a receipt.
    for (const candidate of allCalls) {
      if (candidate.role !== "audit" && candidate.role !== "precheck") continue;
      const link = exactAuditAttempt(candidate, attemptIndex);
      if (link && link.seq === toolRow.seq) attemptCallIds[link.index] = "flow:" + candidate.id;
    }
  }
  return { callRow, callArgs, toolRow, matchedAttempt: exact?.attempt, allAttempts, attemptCallIds };
}

/** Pre-grouping history: a unique exact host attempt on a real task_complete
 * receipt and its unique earlier authored call are sufficient to group.
 * Never use findAuditSubmission's navigation-only anchor fallback. */
function legacyReviewGroup(call: FlowCall, stored: FlowAuditStored | undefined, rows: readonly Readonly<Message>[],
  index: ReturnType<typeof indexAuditAttempts>) {
  if (call.role !== "audit" || call.reviewGroupId || stored?.mode === "preview") return;
  const exact = exactAuditAttempt(call, index);
  const tool = exact && rows.find(m => m.seq === exact.seq && m.role === "tool" && m.name === "task_complete");
  if (!tool?.callId || tool.codingGate || tool.retiredContextReceipt) return;
  const authors = rows.filter(m => m.role === "assistant" && !m.error && !m.runtime && !m.retiredContextReceipt &&
    (m.seq || 0) > 0 && (m.seq || 0) < exact!.seq && m.calls?.some(c => c.id === tool.callId));
  if (authors.length !== 1) return;
  const matching = authors[0].calls!.filter(c => c.id === tool.callId);
  if (matching.length !== 1 || matching[0].name !== "task_complete") return;
  const verdict = parseSubmissionToolOutcome(tool)?.verdict;
  return { reviewGroupId: "legacy-review-" + exact!.seq,
    ...(verdict === "passed" || verdict === "gaps" || verdict === "unavailable" ? { reviewGroupVerdict: verdict } : {}) };
}

function parseSubmissionToolOutcome(toolRow: Readonly<Message> | undefined) {
  if (!toolRow) return undefined;
  const raw = String(toolRow.text || "").trim();
  if (!raw) return undefined;
  if (toolRow.codingGate) {
    try {
      const parsed = JSON.parse(raw);
      return {
        verdict: "coding_gate" as const,
        code: typeof parsed?.code === "string" ? parsed.code : undefined,
        reason: typeof parsed?.reason === "string" ? sanitizeUserFacingPhaseAuditText(parsed.reason) : clip(raw, 400),
      };
    } catch {
      return { verdict: "coding_gate" as const, reason: clip(raw, 400) };
    }
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed?.code === "delivery_review_pending") return { verdict: "pending" as const, code: "delivery_review_pending" };
    if (parsed?.ok === true) {
      const review = parsed.review && typeof parsed.review === "object" ? parsed.review : undefined;
      // Completion/partial offers without an explicit independent review are not a passed audit.
      if (review?.basis !== "answer" && review?.basis !== "receipts") return {
        verdict: "not_reviewed" as const, pendingAcceptance: parsed.requiresAcceptance === true,
        reviewStatus: typeof review?.status === "string" ? review.status : undefined,
      };
      return {
        verdict: "passed" as const,
        deliveryQuality: parsed.deliveryQuality === "partial" ? ("partial" as const) : ("full" as const),
        basis: review?.basis === "answer" ? ("answer" as const) : review?.basis === "receipts" ? ("receipts" as const) : undefined,
        refs: Array.isArray(review?.refs) ? review.refs.filter((r: unknown): r is string => typeof r === "string") : [],
        ...(Array.isArray(review?.excluded) && review.excluded.length ? { excluded: review.excluded } : {}),
        ...(Array.isArray(review?.resolved) && review.resolved.length ? { resolved: review.resolved } : {}),
        ...(Array.isArray(parsed.caveats) && parsed.caveats.length
          ? { caveats: parsed.caveats.filter((c: unknown): c is string => typeof c === "string").map(formatUserFacingPhaseAuditStep) }
          : {}),
      };
    }
    if (parsed?.ok === false) {
      const isUnavailable = parsed.code === "delivery_review_unavailable";
      const missing = Array.isArray(parsed.missing)
        ? parsed.missing.filter((m: unknown): m is string => typeof m === "string" && Boolean(m.trim())).map((m: string) => sanitizeUserFacingPhaseAuditText(m.trim()))
        : typeof parsed.reason === "string" && parsed.reason.trim()
          ? [sanitizeUserFacingPhaseAuditText(parsed.reason.trim())]
          : [];
      return {
        verdict: isUnavailable ? ("unavailable" as const) : ("gaps" as const),
        code: typeof parsed.code === "string" ? parsed.code : undefined,
        missing,
        ...(parsed.reusedReview === true ? { reusedReview: true } : {}),
        ...(typeof parsed.next === "string" && parsed.next.trim() ? { next: sanitizeUserFacingPhaseAuditText(parsed.next.trim()) } : {}),
      };
    }
  } catch {}
  return undefined;
}

function resolveDeliverableFromArgs(
  callArgs: Record<string, any> | undefined,
  callRow: Readonly<Message> | undefined,
  rows: readonly Readonly<Message>[],
): string {
  if (typeof callArgs?.deliverable === "string" && callArgs.deliverable.trim()) {
    return callArgs.deliverable.trim();
  }
  const refs = Array.isArray(callArgs?.deliverableRef)
    ? callArgs!.deliverableRef
    : Number.isSafeInteger(callArgs?.deliverableRef)
      ? [callArgs!.deliverableRef]
      : [];
  if (refs.length) {
    const bySeq = new Map<number, Readonly<Message>>();
    for (const r of rows) if (Number.isSafeInteger(r.seq)) bySeq.set(r.seq!, r);
    const parts: string[] = [];
    for (const ref of refs) {
      const seq = typeof ref === "number" ? ref : typeof ref === "object" && ref ? Number((ref as any).seq) : NaN;
      if (!Number.isSafeInteger(seq)) continue;
      const hit = bySeq.get(seq);
      const txt = String(hit?.displayText || hit?.text || "").trim();
      if (txt) parts.push(txt);
    }
    if (parts.length) return parts.join("\n\n");
  }
  const inline = String(callRow?.displayText || callRow?.text || "").trim();
  return inline;
}

function sanitizeAttemptForViewer(
  attempt: ReviewAttempt,
  isAdmin: boolean,
  viewerCtx: { ownerId?: string; viewerId?: string },
  linkedFlowCallId?: string,
) {
  const { model, flowCallId: _flowCallId, hostDecision: _hostDecision, ...rest } = attempt as AuditAttempt;
  const safeModel = typeof model === "string"
    ? redactModelForViewer(model, isAdmin, viewerCtx)
    : undefined;
  return {
    ...rest,
    ...(safeModel ? { model: safeModel } : {}),
    ...(linkedFlowCallId ? { flowCallId: linkedFlowCallId } : {}),
  };
}

function phaseRoleDisplayLabel(role?: string): string {
  if (role === "code_agent") return "编码";
  if (role === "ui_polish_agent") return "UI 精调";
  if (role === "planner") return "规划器";
  if (role === "verifier") return "验证器";
  if (role === "browser_agent") return "浏览器";
  return "阶段";
}

function summarizeAuditCall(
  call: FlowCall,
  stored: FlowAuditStored | undefined,
  corr: SubmissionCorrelation,
): FlowCallSummary {
  const jumpSeq = corr.toolRow?.seq || corr.callRow?.seq || (Number.isFinite(call.anchor) && call.anchor > 0 ? call.anchor : undefined);
  const section = stored?.section || corr.matchedAttempt?.section || call.section;
  const totalSections = stored?.totalSections;
  const readStep = stored?.readStep || corr.matchedAttempt?.read;
  const backup = Boolean(stored?.backup || corr.matchedAttempt?.backup);
  const secTag = section ? (totalSections && totalSections > 1 ? `第 ${section}/${totalSections} 段` : `第 ${section} 段`) : "";
  const att = corr.matchedAttempt;
  const verdict = hostAuditVerdict(call, att, stored?.status);
  const meta = {
    mode: stored?.mode || (call.role === "precheck" ? "precheck" as const : "review" as const),
    ...(section ? { section } : {}),
    ...(totalSections ? { totalSections } : {}),
    ...(readStep ? { readStep } : {}),
    ...(backup ? { backup: true } : {}),
    ...(jumpSeq ? { jumpSeq } : {}),
  };
  const summary = (v: FlowCallSummary["verdict"], note: string): FlowCallSummary =>
    ({ ...meta, verdict: v, preview: [secTag, backup && "备用模型", note].filter(Boolean).join(" · ") });

  if (call.status === "running") {
    const modeNote = stored?.mode === "reference_repair" ? "引用修复中"
      : stored?.mode === "preview" ? "阶段摘录复核中"
      : readStep ? `第 ${readStep} 次补读续审中` : "正在核对交付材料";
    return summary("running", modeNote);
  }

  // A returned transport can still be rejected by the host parser or scope gate.
  if (verdict === "unavailable") {
    const reason = stored?.userError || (att?.failure && REVIEW_FAILURES[att.failure]) || "复核调用未完成";
    return summary("unavailable", reason);
  }
  if (stored?.mode === "reference_repair" || att?.referenceRepair)
    return { ...summary("reference_repair", "引用编号整理修复"), mode: "reference_repair" };

  if (stored?.mode === "preview") {
    const p = stored.parsedReply?.kind === "preview" ? stored.parsedReply : undefined;
    const label = p ? (p.safe ? "模型建议展示阶段摘录（宿主验收未归档）" : "模型不建议展示阶段摘录") : "编码阶段摘录复核";
    return { ...summary("preview", label), mode: "preview" };
  }
  if (stored?.parsedReply?.kind === "read_request")
    return summary("read_request", `只读补查 ${stored.parsedReply.command}`);

  if (verdict === "passed") {
    const d = att?.hostDecision;
    const n = Number.isSafeInteger(d?.refCount) && d!.refCount >= 0 ? d!.refCount : 0;
    const note = d?.basis === "answer" ? "正文直接满足" : n ? `核实回执 ${n} 条` : "";
    return summary("passed", [totalSections && totalSections > 1 ? "宿主接受本段判定" : "宿主接受审计通过判定", note].filter(Boolean).join(" · "));
  }
  if (verdict === "gaps") {
    const count = att?.hostDecision?.missingCount;
    return summary("gaps", Number.isSafeInteger(count) && count! > 0 ? `宿主判定 ${count} 项缺口` : "宿主判定证据缺口");
  }
  const v = stored?.parsedReply;
  const modelNote = v?.kind === "verdict" ? (v.passed ? "模型返回通过" : "模型返回退回") : "调用已返回";
  return summary("unknown", modelNote + " · 无确切宿主判定");
}

export async function buildFlowCallSummaries(
  store: Store,
  rootSession: Session,
  calls: readonly FlowCall[],
): Promise<Record<string, FlowCallSummary>> {
  if (!calls.length) return {};
  const rootId = rootSession.id;
  const [auditRows, shared] = await Promise.all([
    store.all("SELECT id, data FROM objects WHERE kind=?", flowAuditKind(rootId)).catch(() => [] as { id: string; data: string }[]),
    store.sharedMessages(rootId).catch(() => ({ rows: [] as Readonly<Message>[] })),
  ]);
  const storedById = new Map<string, FlowAuditStored>();
  for (const row of auditRows) {
    try {
      const saved = JSON.parse(row.data) as FlowAuditStored;
      if (saved.id === row.id && saved.role === "audit") storedById.set(row.id, saved);
    } catch {}
  }
  const rows = shared.rows;
  const out: Record<string, FlowCallSummary> = {};
  const attemptIndex = indexAuditAttempts(rows.filter(m => m.role === "tool").map(m => ({ seq: m.seq, attempts: m.diagnostics?.deliveryReview })));
  for (const call of calls) {
    if (call.role === "audit" || call.role === "precheck") {
      const stored = storedById.get(call.id);
      const corr = findAuditSubmission(call, calls, rows, attemptIndex);
      const legacyGroup = legacyReviewGroup(call, stored, rows, attemptIndex);
      out[call.id] = { ...summarizeAuditCall(call, stored, corr), ...legacyGroup };
    } else if ((call.role === "planner" || call.role === "verifier") && !call.sessionId) {
      const hit = rows.find(
        (m) =>
          m.codingAdvice?.role === call.role &&
          Number.isFinite(m.seq) &&
          (m.seq || 0) >= call.anchor &&
          (m.seq || 0) <= call.anchor + 6,
      );
      if (hit) {
        const cleanText = String(hit.displayText || hit.text || "").replace(/\s+/g, " ").trim();
        out[call.id] = {
          mode: "advisor",
          jumpSeq: hit.seq,
          verdict: hit.codingAdvice?.status === "gaps" ? "gaps" : hit.codingAdvice?.status === "unavailable" ? "unavailable" : "passed",
          ...(cleanText ? { preview: clip(cleanText, 180) } : {}),
        };
      }
    }
  }
  return out;
}

export async function readFlowCallDetail(
  store: Store,
  rootSession: Session,
  rawCallId: string,
  viewer: { id: string; role: string },
) {
  const callId = String(rawCallId || "").trim().replace(/^flow:/, "");
  if (!callId) return undefined;
  const rootId = rootSession.id;
  const isAdmin = viewer.role === "admin";
  const viewerCtx = { ownerId: rootSession.ownerId, viewerId: viewer.id };

  const [flow, candidateStored, shared, siblings, empTask] = await Promise.all([
    readFlowCalls(store, rootId),
    store.object<FlowAuditStored>(flowAuditKind(rootId), callId).catch(() => undefined),
    store.sharedMessages(rootId).catch(() => ({ rows: [] as Readonly<Message>[] })),
    store.sessionsByStageSource(rootId).catch(() => [] as Session[]),
    rootSession.taskId ? store.employeeTask(rootSession.taskId).catch(() => undefined) : Promise.resolve(undefined),
  ]);

  const call = flow.calls.find((c) => c.id === callId);
  if (!call) return undefined;
  const stored = candidateStored?.id === call.id && candidateStored.role === "audit" ? candidateStored : undefined;

  const rows = shared.rows;

  // Legacy planner/verifier flowCall (without a dedicated child session)
  if (call.role === "planner" || call.role === "verifier") {
    const adviceRow = rows.find(
      (m) =>
        m.codingAdvice?.role === call.role &&
        Number.isFinite(m.seq) &&
        (m.seq || 0) >= call.anchor &&
        (m.seq || 0) <= call.anchor + 6,
    );
    const advisorThreads = await store.object<{ key: string; turns: Message[] }[]>(ADVISOR_HISTORY, rootId).catch(() => undefined);
    const latestTurns = advisorThreads?.at(-1)?.turns;
    return {
      call: {
        id: call.id,
        flowCallId: "flow:" + call.id,
        role: call.role,
        status: call.status,
        at: call.at,
        endedAt: call.endedAt,
        anchor: call.anchor,
        retry: Boolean(call.retry),
        receipt: Boolean(call.receipt),
      },
      rootSessionId: rootId,
      mode: "advisor" as const,
      jumpSeq: adviceRow?.seq || (call.anchor > 0 ? call.anchor : undefined),
      advisor: {
        status: adviceRow?.codingAdvice?.status || call.status,
        designRevision: adviceRow?.codingAdvice?.designRevision,
        planArchive: adviceRow?.codingAdvice?.planArchive,
        findings: adviceRow?.codingAdvice?.findings,
        text: adviceRow ? String(adviceRow.displayText || adviceRow.text || "") : "",
      },
      transcript: {
        historicalOnly: !latestTurns?.length,
        ...(latestTurns?.length
          ? {
              history: latestTurns.slice(-8).map((t) => ({
                role: t.role === "assistant" ? ("assistant" as const) : ("user" as const),
                text: clip(String(t.text || ""), 16000),
              })),
            }
          : {}),
      },
    };
  }

  // Delivery audit / precheck flowCall
  const attemptIndex = indexAuditAttempts(rows.filter(m => m.role === "tool").map(m => ({ seq: m.seq, attempts: m.diagnostics?.deliveryReview })));
  const corr = findAuditSubmission(call, flow.calls, rows, attemptIndex);
  // Overall submission outcome is separate from this call's decision.
  const outcome = corr.matchedAttempt ? parseSubmissionToolOutcome(corr.toolRow) : undefined;
  const summaryMeta = summarizeAuditCall(call, stored, corr);

  const stageById = new Map(siblings.filter((s) => s.phaseRole).map((s) => [s.id, s]));
  const rowBySeq = new Map<number, Readonly<Message>>();
  for (const r of rows) if (Number.isSafeInteger(r.seq)) rowBySeq.set(r.seq!, r);

  const resolveRefMeta = (ref: string): { ref: string; label: string; sessionId?: string; seq?: number; tool?: string } => {
    const [source, seqRaw] = String(ref || "").split("#");
    const seq = Number(seqRaw);
    if (source === "main" && Number.isSafeInteger(seq) && seq > 0) {
      const m = rowBySeq.get(seq);
      return {
        ref,
        sessionId: rootId,
        seq,
        label: `主控 #${seq}`,
        ...(m?.name ? { tool: m.name } : {}),
      };
    }
    const stage = stageById.get(source);
    if (stage && Number.isSafeInteger(seq) && seq > 0) {
      const roleLabel = phaseRoleDisplayLabel(stage.phaseRole);
      const stageTag = Number.isFinite(stage.phaseSeq) ? `${roleLabel} #${stage.phaseSeq}` : roleLabel;
      return {
        ref,
        sessionId: stage.id,
        seq,
        label: `${stageTag} · #${seq}`,
      };
    }
    return { ref, label: ref };
  };

  const deliverableBody = stored?.proposal?.body || resolveDeliverableFromArgs(corr.callArgs, corr.callRow, rows);
  const proposalSummary = stored?.proposal?.summary || (typeof corr.callArgs?.summary === "string" ? corr.callArgs.summary.trim() : "");
  const proposalEvidence = stored?.proposal?.evidence || (typeof corr.callArgs?.evidence === "string" ? corr.callArgs.evidence.trim() : "");
  const rawCaveats = stored?.proposal?.caveats
    || (outcome?.verdict === "passed" && outcome.caveats?.length ? outcome.caveats : undefined)
    || (Array.isArray(corr.callArgs?.caveats)
      ? corr.callArgs!.caveats.filter((c: unknown): c is string => typeof c === "string" && Boolean(c.trim())).map(formatUserFacingPhaseAuditStep)
      : undefined);

  const taskFiles = Array.isArray(empTask?.task?.deliverableFiles) ? empTask!.task.deliverableFiles : [];
  const argFiles = Array.isArray(corr.callArgs?.files) ? corr.callArgs!.files : [];
  const baseFiles = stored?.proposal?.files?.length
    ? stored.proposal.files
    : argFiles
        .map((f: any) => (typeof f === "string" ? { name: f.split(/[\\/]/).at(-1) || f } : f && typeof f.name === "string" ? { name: f.name, size: f.size } : null))
        .filter(Boolean) as { name: string; size?: number }[];
  const mergedFiles = (baseFiles.length ? baseFiles : taskFiles).map((f: any) => {
    const matched = taskFiles.find((tf: any) => tf?.name === f.name);
    return matched
      ? { name: matched.name, size: matched.size, mime: matched.mime, url: matched.url }
      : { name: f.name, ...(Number.isFinite(f.size) ? { size: Number(f.size) } : {}) };
  });

  const rawModel = stored?.model || corr.matchedAttempt?.model;
  const safeModel = typeof rawModel === "string" ? redactModelForViewer(rawModel, isAdmin, viewerCtx) : undefined;
  const safeAttempt = corr.matchedAttempt
    ? sanitizeAttemptForViewer(corr.matchedAttempt, isAdmin, viewerCtx, "flow:" + call.id)
    : undefined;
  const safeAttempts = corr.allAttempts.map((a, idx) =>
    sanitizeAttemptForViewer(a, isAdmin, viewerCtx, corr.attemptCallIds[idx]),
  );

  const host = corr.matchedAttempt?.hostDecision;
  const section = stored?.section || corr.matchedAttempt?.section || call.section;
  const totalSections = stored?.totalSections;
  const readStep = stored?.readStep || corr.matchedAttempt?.read;
  const backup = Boolean(stored?.backup || corr.matchedAttempt?.backup);
  const mode: AuditCallMode | "precheck" = call.role === "precheck"
    ? "precheck"
    : stored?.mode
      || (corr.matchedAttempt?.referenceRepair ? "reference_repair" : outcome?.verdict === "coding_gate" ? "preview" : readStep ? "read_continuation" : "review");

  const jumpSeq = corr.toolRow?.seq || corr.callRow?.seq || (Number.isFinite(call.anchor) && call.anchor > 0 ? call.anchor : undefined);

  const finalOutcome = outcome?.verdict === "passed" ? { ...outcome, refs: outcome.refs.map(resolveRefMeta) } : outcome;
  const resolvedOutcome = summaryMeta.verdict === "passed" || summaryMeta.verdict === "gaps"
    ? { verdict: summaryMeta.verdict, ...(host ? { basis: host.basis } : {}), refs: [] as ReturnType<typeof resolveRefMeta>[], missing: [] as string[],
        ...(summaryMeta.verdict === "passed" && Number.isSafeInteger(host?.refCount) && host!.refCount >= 0 ? { refCount: host!.refCount } : {}),
        ...(summaryMeta.verdict === "gaps" && Number.isSafeInteger(host?.missingCount) && host!.missingCount >= 0 ? { missingCount: host!.missingCount } : {}) }
    : summaryMeta.verdict === "unavailable" && corr.matchedAttempt?.failure
      ? { verdict: "unavailable" as const, refs: [], missing: [REVIEW_FAILURES[corr.matchedAttempt.failure] || "宿主未接受本次判定"] }
      : undefined;

  return {
    call: {
      id: call.id,
      flowCallId: "flow:" + call.id,
      ...(call.reviewGroupId && { reviewGroupId: call.reviewGroupId }),
      role: call.role,
      status: call.status,
      at: call.at,
      endedAt: stored?.endedAt || call.endedAt,
      anchor: call.anchor,
      retry: Boolean(stored?.retry ?? call.retry),
      receipt: Boolean(call.receipt),
      ...(section ? { section } : {}),
      ...(totalSections ? { totalSections } : {}),
      ...(stored?.sectionFile ? { sectionFile: stored.sectionFile } : {}),
      ...(stored?.sectionFocus ? { sectionFocus: stored.sectionFocus } : {}),
    },
    rootSessionId: rootId,
    mode,
    verdict: summaryMeta.verdict || (call.status === "running" ? "running" : "unavailable"),
    summaryText: summaryMeta.preview || "",
    ...(safeModel ? { model: safeModel } : {}),
    backup,
    emptyRecovery: Boolean(stored?.emptyRecovery || corr.matchedAttempt?.emptyRecovery),
    ...(readStep ? { readStep } : {}),
    ...(jumpSeq ? { jumpSeq } : {}),
    submission: {
      ...(corr.callRow?.seq ? { callSeq: corr.callRow.seq } : {}),
      ...(corr.toolRow?.seq ? { resultSeq: corr.toolRow.seq } : {}),
      ...(proposalSummary ? { summary: proposalSummary } : {}),
      ...(proposalEvidence ? { evidence: proposalEvidence } : {}),
      ...(deliverableBody ? { deliverable: clip(deliverableBody, 48000) } : {}),
      ...(rawCaveats?.length ? { caveats: rawCaveats } : {}),
      ...(mergedFiles.length ? { files: mergedFiles } : {}),
      outcome: resolvedOutcome,
      ...(finalOutcome ? { finalOutcome } : {}),
    },
    ...(safeAttempt ? { attempt: safeAttempt } : {}),
    ...(safeAttempts.length ? { attempts: safeAttempts } : {}),
    transcript: {
      historicalOnly: !stored,
      // Only the authorized debug route can expand the independently retained archive.
      ...(isAdmin && { inputArchiveAvailable: true }),
      ...(stored?.parsedReply ? { parsedReply: stored.parsedReply } : {}),
      ...(stored?.thinking ? { thinking: stored.thinking } : {}),
      ...(stored?.reply ? { reply: stored.reply } : {}),
      ...(stored?.history?.length ? { history: stored.history } : {}),
      ...(stored?.input ? { input: stored.input } : {}),
      ...(stored?.recoveryHint ? { recoveryHint: stored.recoveryHint } : {}),
      ...(stored?.usage ? { usage: stored.usage } : {}),
      ...(isAdmin ? (stored?.adminError ? { error: stored.adminError } : stored?.userError ? { error: stored.userError } : {}) : (stored?.userError ? { error: stored.userError } : {})),
    },
  };
}
