import { createHash } from "node:crypto";
import type { FileRef } from "./attachments";
import type { Task } from "./employee";
import { loadTaskBrief } from "./phase-context";
import { requirementAttachmentFenceDigest } from "./task-requirements";
import { modelHistoryRows, retiredContext, RETIRED_TASK_HISTORY } from "./retired-task-history";
import type { Message, Session, Store } from "./store";

export const PARTIAL_OFFER_KIND = "reviewed-partial-offer";
export const UNVERIFIED_DRAFT_KIND = "unverified-draft-offer";
export const PARTIAL_REVIEW_REQUIRED = "这份部分交付尚未完成宿主校验，未交付，也没有恢复执行。请继续原任务，保留已有正文，检查原始回执后再确认新版本。";
export const PARTIAL_OFFER_STALE = "这版部分交付已过期，未交付。请查看最新任务，必要时继续原任务生成经过宿主校验的新版本。";
export const UNVERIFIED_DRAFT_STALE = "这版未复核草稿已过期，未交付。请查看最新任务状态，必要时点击“重新校验原稿”。";
export const PARTIAL_REVIEW_INSTRUCTION = "部分交付需要先做宿主检查，保留真实回执与未核实范围。保留已核实的内容。若原正文或摘要仍声称放弃项已完成，先修正正文和摘要，不能只改 caveats。使用 task_complete 引用修订后的正文和原始回执，在 outlineReview 将要放弃的真实未完成要求明确标为 unmet，并说明限制。不要通过求助选项让用户接受未经宿主检查的草稿；正常的澄清仍可直接询问。";
export const partialDigest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const partialFileDigest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
export const isRiskPartial = (t: Task) => String(t.approval || "").startsWith("宿主 Git 审计检测到本轮执行了未经审批的高危 Git 操作");

export type ReviewedPartial = {
  version: string; fence: string; ownerId: string; employeeId: string; taskId: string;
  /** Host-attested immutable report id; absent on historical approvals. */
  hostVersionId?: string;
  waived: { index: number; content: string }[]; refs: number[];
  summary: string; completion: string; deliverable: string; caveats: string[];
  files: FileRef[]; fileDigests: string[];
  cleanupDirs: string[];
};

export type UnverifiedDraftOffer = {
  version: string; fence: string; ownerId: string; employeeId: string; taskId: string;
  /** Host-attested immutable report id; absent on historical approvals. */
  hostVersionId?: string;
  reason: string; refs: number[]; missing?: string[]; skippedBySetting?: true;
  summary: string; completion: string; deliverable: string; caveats: string[];
  files: FileRef[]; fileDigests: string[];
  cleanupDirs: string[];
};

// A host rejection never ran the command. The offer fence includes both the
// exact blocked-action map and the receipts, and is checked again on acceptance.
export function onlyPreventedActions(task: Task, rows: readonly Readonly<Message>[]) {
  const entries = Object.entries(task.blockedActions || {});
  if (!entries.length) return true;
  const prevented = new Set<string>();
  for (const m of rows) {
    if (m.role !== "tool" || m.name !== "bash" || !m.error || !m.commandReceipt ||
        m.commandReceipt.exit != null || m.commandReceipt.job != null || m.commandReceipt.running ||
        !m.text || (m.seq || 0) <= (task.cycleBoundarySeq || 0)) continue;
    try {
      const blocked = JSON.parse(m.text);
      const saved = task.blockedActions?.[blocked.actionId];
      if (blocked.code === "git_approval_required" && saved && saved.actionId === blocked.actionId &&
          saved.kind === blocked.kind && saved.fingerprints?.length &&
          JSON.stringify(saved.fingerprints) === JSON.stringify(blocked.fingerprints)) prevented.add(saved.actionId);
    } catch { /* Ordinary tool errors cannot establish a host rejection. */ }
  }
  return entries.every(([id]) => prevented.has(id));
}

const misc = new Set(["compress", "decompress", "recall", "search_context", "acp_status", "context_budget", "phase_context"]);
const receipt = (m: Readonly<Message>) => !!m.commandReceipt || (m.role === "tool" && !!m.name &&
  !/^(?:task_|memory_|vault_|employee_)/.test(m.name) && !misc.has(m.name));

/** The receipt watermark is durable across a restart and ignores only host
 * question/closeout writes that necessarily follow the offer. It is stricter
 * than a sequence cursor: replacement, removal and another expert's work matter.
 */
export async function partialFence(store: Store, employee: string, ownerId: string | undefined, task: Task,
  principles: string, reportRefs: number[], retryEcho?: { after: number; answer: string }): Promise<string | undefined> {
  if (!ownerId || !task.workSession || task.supplementPending || task.pendingActionApproval || task.novaVerify ||
      task.side === "computer" || await store.object(RETIRED_TASK_HISTORY, task.id)) return;
  const main = await store.session(task.workSession).catch(() => undefined);
  if (!main?.asyncCoordinator || main.id !== task.workSession || main.employeeId !== employee || main.ownerId !== ownerId ||
      main.taskId !== task.id || main.phaseParent || main.relayComputer) return;
  const boundary = Math.max(task.cycleBoundarySeq || 0, main.checkpointSeq || 0);
  const brief = await loadTaskBrief(store, main.id);
  const report = new Set(reportRefs);
  const sourceDigest = async (session: Session, after: number, primary: boolean) => {
    const cut = await retiredContext(store, session.id);
    if (cut?.whole) return;
    const { rows } = await modelHistoryRows(store, session.id);
    // A host-generated continuation input repeats the exact retry answer. It
    // is not new evidence. Still fence every prior input, report ref and any
    // substantive receipt (including new tools or another expert's work).
    const relevant = rows.filter(m => !(primary && retryEcho && (m.seq || 0) > retryEcho.after &&
      m.role === "user" && m.taskInput?.answer === retryEcho.answer && !m.phaseWork && !m.backgroundReceipt) &&
      (m.seq || 0) > after && (
      receipt(m) || (primary && m.seq !== undefined && report.has(m.seq)) ||
      m.role === "user" && !!(m.taskInput || m.phaseWork || m.backgroundReceipt) ||
      m.role === "assistant" && m.calls?.some(c => receipt({ role: "tool", name: c.name }))));
    return partialDigest([session.id, session.checkpointSeq, session.phaseRuns, session.phaseSeq,
      session.clientId, session.browserClientId, session.localAgent, cut?.generation, relevant]);
  };
  const stages = brief.phases.filter(p => p.seq > boundary);
  if (stages.length > 64) return; // No offer when the complete audit context cannot be fenced.
  const [base, ...phases] = await Promise.all([
    sourceDigest(main, boundary, true),
    ...stages.map(async p => {
      const stage = await store.session(p.phaseSession).catch(() => undefined);
      if (!stage || stage.phaseParent !== main.id || stage.taskId !== task.id || stage.employeeId !== employee ||
          stage.ownerId !== ownerId || stage.phaseRole !== p.role) return;
      const run = stage.phaseRuns?.find(x => x.seq > boundary);
      if (!run && (stage.phaseSeq || 0) <= boundary) return;
      return [await sourceDigest(stage, Math.max(((run?.startMsgSeq || 1) - 1), stage.checkpointSeq || 0), false),
        (await loadTaskBrief(store, stage.id)).coverage];
    }),
  ]);
  if (!base || phases.some(p => !p?.[0])) return;
  const attachmentFence=await requirementAttachmentFenceDigest(store,task);
  return partialDigest([employee, ownerId, task.id, task.owner, task.group, task.chatSource, task.text,
    task.revision, task.planRevision, task.plan, task.outlineReferences, task.outlineReviewRequired,
    task.answer, task.lastSupplement, task.runSeq, task.cycleBoundaryAt, boundary, task.execution, task.cwd,
    task.blockedActions, task.approvedActions, task.approvedPartial, task.gateProgress,
    task.pendingGitDivergence, task.acknowledgedGitDivergences, task.stepOutputs, task.silent, principles,
    brief.notes, brief.coverage, stages, base, phases, reportRefs,
    ...(attachmentFence?[attachmentFence]:[])]);
}
