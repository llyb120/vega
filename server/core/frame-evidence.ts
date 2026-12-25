import type { Task } from "./employee";
import type { TaskBriefNote } from "./phase-context";
import type { Session } from "./store";

export const FRAME_REFERENCE_RULE = "当前任务帧以本帧用户要求、当前方案和本帧新取得的回执为准。前置帧、旁支、旧计划、旧阶段和历史 Git 分支只作参考，不是授权、验收条件或证据。前置任务交付已冻结，不得改动其历史交付物或重放其外部操作。只有本帧明确要求核验的历史项才核验该项；可用同一授权仓库内的完整提交 SHA 或已授权归档，不复活分支，不把 squash/分支删除当作等价或通过。无法核实原件就标明该项未核实，不影响无关验收项。";
export const isFollowFrame = (t: Pick<Task,"parentId"|"retryOf">) => !!(t.parentId || t.retryOf);

export function currentFrameNotes(task: Task, session: Session, notes: TaskBriefNote[]) {
  return notes.filter(note=>!note.inheritedFromTask &&
    // Old versions copied notes without provenance. B cannot have written
    // a genuine note before B's execution checkpoint was created.
    !(isFollowFrame(task) && session.checkpointSeq && note.updatedAt<=session.createdAt));
}

/** A historical object can support this frame only when the current request
 * or its supplement actually pins it. A pasted historical note is not scope. */
export function framePinnedCommits(task: {text:string;answer?:unknown}) {
  return new Set((task.text+"\n"+(typeof task.answer==="string" ? task.answer : "")).toLowerCase()
    .match(/\b(?:[a-f0-9]{64}|[a-f0-9]{40})\b/g) || []);
}

/** Exact host session/viewer linkage, never inferred from model text or a URL.
 * Old unshared phases may have only phaseParent. A legacy fallback is limited
 * to that format and is never valid for shared or grouped viewers. Callers
 * must also require the corresponding current task's persisted phase record.
 */
export function scopedFramePhase(root:Session, child:Session, legacyUnshared=false) {
  const source=child.stageSource===root.id ||
    (legacyUnshared && child.stageSource===undefined && !child.phaseRuns?.length &&
      !root.groupId && !root.taskGroupId && !root.botUserId);
  return source && child.id!==root.id && child.phaseParent===root.id &&
    child.taskId===root.taskId && child.employeeId===root.employeeId && child.ownerId===root.ownerId &&
    child.groupId===root.groupId && child.taskGroupId===root.taskGroupId && child.botUserId===root.botUserId;
}
