import {createHash} from "node:crypto";
import type {Task} from "./employee";
export function taskNoticeId(employeeId: string, task: Partial<Task>, kind: "delivery" | "waiting" | "approval" | "step" | "adviser_failure" | "alignment", step?: { step: number; fingerprint: string; label?: string }) {
  const event = step ? (step.label !== undefined ? [task.revision || 0, step.step, step.fingerprint, step.label] : [task.revision || 0, step.step, step.fingerprint])
    : kind === "adviser_failure" ? [task.revision || 0,task.finishedAt]
    : kind === "delivery" ? task.completedRevision ?? task.revision ?? 0
    : [task.attentionSeq || 0, task.pendingActionApproval?.actionId];
  return createHash("sha256").update(JSON.stringify([
    employeeId, task.id, task.runSeq, task.cycleBoundaryAt, task.cycleBoundarySeq, kind, event,
  ])).digest("hex");
}

