import type { Task } from "./employee";

export const WAIT_REASONS = ["missing_info", "user_action", "decision", "next_instruction"] as const;
export type TaskExecution = {
  executionDepth?: "light" | "full";
  autonomy?: "auto" | "guided";
  waitReason?: typeof WAIT_REASONS[number];
  /** Last revision reached by answering a narrow question without changing the goal. */
  lightRevision?: number;
};

export function initialExecution(depth: unknown, autonomy: unknown, coding: boolean, defaultLight = false): TaskExecution {
  if (!depth && !autonomy && !defaultLight) return {};
  return {
    executionDepth: coding || depth === "full" ? "full" : "light",
    autonomy: autonomy === "guided" ? "guided" : "auto",
  };
}

export function requireFullPlan(t: Task) {
  if (t.executionDepth === "light") {
    t.executionDepth = "full";
    delete t.lightRevision;
  }
}

/** Older tasks retain their original single-step eligibility. No route can undo a plan or recovery. */
export function canSkipPlan(t: Task) {
  return t.executionDepth !== "full" && !t.plan?.length && !t.baselinePlan?.length &&
    !t.outlineReviewRequired && !t.recovery?.attempts && !t.hadRecovery &&
    (t.revision || 0) === (t.lightRevision ?? t.cycleBaselineRevision ?? 0);
}

export function isGuidedWait(t: Task) {
  return t.status === "waiting" && t.waitReason === "next_instruction";
}

/** Always invalidate stale delivery snapshots. Only a reply to a known, narrow wait can
 * carry forward lightweight eligibility. Ordinary supplements remain conservative. */
export function recordTaskReply(t: Task, reply: { autonomy?: string; replyKind?: string }) {
  const guidedStep = isGuidedWait(t);
  const input = t.status === "waiting" && t.waitReason === "missing_info" && reply.replyKind === "input";
  const narrow = (guidedStep && reply.replyKind === "step") || input;
  const keepLight = narrow && t.executionDepth === "light" && canSkipPlan(t);
  t.revision = (t.revision || 0) + 1;
  if (keepLight) t.lightRevision = t.revision;
  else requireFullPlan(t);
  if (!t.schedule?.repeat && !t.scheduleTemplateId && !t.spawnedFromScheduleTemplateId &&
    (reply.autonomy === "guided" || reply.autonomy === "auto")) t.autonomy = reply.autonomy;
  delete t.waitReason;
  // Giving the next instruction cannot confirm unrelated plan gates via revision > armedRevision.
  if (guidedStep || input || reply.replyKind === "step" || reply.replyKind === "change" || reply.autonomy === "guided") {
    for (const gate of Object.values(t.gateProgress || {})) gate.armedRevision = t.revision;
    return false;
  }
  return true;
}

export function executionGuidance(t: Task) {
  const depth = t.executionDepth === "light" && canSkipPlan(t)
    ? "只做当前明确的动作，按实际回执做最小核验。补齐参数或逐步指导无需建计划。发现多目标、持续跟进、跨阶段验证或风险扩大时，在原任务用 task_progress 提交完整计划并保留已有证据。"
    : t.executionDepth === "full" ? "保留完整证据链，按最新目标提交并核验计划后才能交付。" : "";
  const boundary = t.autonomy === "guided"
    ? "用户正在逐步指导。只执行本次指示，委派时也限定范围。完成本步核验后立即用 task_ask_user(waitReason=next_instruction, question=本步结果与依据) 交还控制，不推进下一步、不调用 task_complete。需要用户亲自操作时只讲当前一步。审批仍须单独申请。"
    : t.autonomy === "auto" ? "在用户明确的目标和授权范围内自主完成。核验后用 task_complete，summary 简短作答，evidence 保留依据。" : "";
  return depth || boundary ? "\n[当前执行范围] " + depth + boundary : "";
}

export function compactTaskReply(t: Task) {
  if (isGuidedWait(t)) return !t.waitingAssist?.options?.length && !t.waitingAssist?.fields?.length;
  return t.status === "done" && t.executionDepth === "light" && canSkipPlan(t) &&
    !t.deliverable?.trim() && !t.deliverableFiles?.length && !t.preview && !t.stepOutputs?.length &&
    !t.caveats?.length && t.deliveryQuality !== "partial" && !t.schedule && !t.scheduleTemplateId &&
    [...String(t.summary || t.result || "")].length <= 400;
}
