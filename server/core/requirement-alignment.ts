import { taskDialogSource } from "./bot-sharing";
import type { EmployeeProfile, Task } from "./employee";
import type { Message, Session, Store } from "./store";
import { modelHistoryMessage, modelHistoryRows } from "./retired-task-history";
import { assert, clip, type Obj } from "./util";

// A model interpretation is a versioned projection, never authority, evidence or a change
// to Task.revision. Only real user input can supersede that revision.
export type Understanding = {
  goal: string;
  constraints?: string;
  assumptions?: string;
  acceptance: string;
  counterexample: string;
  preview?: string;
  change?: string;
};
export type RequirementVersion = Understanding & {
  version: number;
  revision: number;
  at: number;
  question?: string;
};

export function alignmentEnabled(profile?: Pick<EmployeeProfile, "useNewScheduler" | "experimentalAlignment">) {
  return profile?.useNewScheduler === true && profile.experimentalAlignment === true;
}
export function requirementView<T extends Obj>(task: T, enabled: boolean, compact = false): T {
  if (!task.requirementHistory?.length) return task;
  if (enabled && !compact) return task;
  const copy = { ...task };
  if (enabled) Object.assign(copy, { requirementHistory: task.requirementHistory.slice(-1) });
  else delete copy.requirementHistory;
  return copy;
}
export function supportsAlignment(session?: Session) {
  return session?.asyncCoordinator === true && session.alignmentV1 === true && !!session.taskId &&
    !!session.employeeId && !session.phaseRole && !session.relayComputer && !session.novaChecks;
}
export function currentUnderstanding(task: Task) {
  const last = task.requirementHistory?.at(-1);
  return last && last.revision === (task.revision || 0) && !last.question ? last : undefined;
}

// Recheck the live settings for writes and for consumers running outside the main loop.
// A pinned V2 worker keeps its tools and cache prefix when the experiment is switched off.
export async function alignmentProfile(store: Store, session: Session, task: Task) {
  if (!supportsAlignment(session) || session.taskId !== task.id || task.workSession !== session.id ||
      task.employeeId !== session.employeeId) return;
  const profile = session.employeeId === "default"
    ? await store.get<EmployeeProfile | undefined>("employee", undefined)
    : await store.object<EmployeeProfile>("employee", session.employeeId!);
  if (profile && profile.ownerId === session.ownerId && alignmentEnabled(profile)) return profile;
}

// Resolve the actual user message again through the same retirement filter as the chat.
// Do not copy raw chat text, quoted history, credentials or another task's source into a card.
export async function originalRequest(store: Store, task: Task, profile: EmployeeProfile, completeSource = false) {
  let source: Readonly<Message> | undefined;
  if (task.group) {
    const seq = task.group.dispatch?.requestSeq;
    if (!seq) return;
    const group = await store.object<import("./groups").Group>("group", task.group.groupId);
    if (!group?.employees.some(member => member.id === task.employeeId)) return;
    source = await modelHistoryMessage(store, group.session, seq);
    if (source?.author?.kind !== "user") return;
  } else {
    const dialog = await taskDialogSource(store, profile, task);
    if (!dialog) return;
    const seq = task.chatSourceSeqs?.[0] || task.chatSource.seq;
    source = await modelHistoryMessage(store, dialog.session, seq);
    if (source?.actorId && source.actorId !== dialog.userId) return;
  }
  if (source?.role !== "user" || !source.text?.trim() || source.text.trim() === task.text.trim()) return;
  return completeSource ? source.text : boundedSource(source.text);
}

export function boundedSource(text: string) {
  return text.length <= 16000 ? text : text.slice(0, 8000) + "\n[中段省略，不能推定未展示的限制已满足]\n" + text.slice(-8000);
}

export const ALIGNMENT_GUIDE = [
  "[渐进式需求对齐] 简单明确的查询直接做。复杂任务先读原文、附件与现场，分清目标、举例、硬约束与推测。识别一个看似完成却会让用户失望的反例，据此修正验收标准。",
  "实施、咨询规划器或大范围调查前，用 task_progress.alignment 提交完整理解，可同拍登记计划和只读调查。目标写用户可感知的效果，推测单列，面向本次受众，不含私密数据。对齐记录不授予权限、不证明完成。",
  "可查的先查，低成本可逆选择说明假设后继续。只有查不清、选错会改变交付方向或导致大规模返工时，单独用 task_ask_user 并带 alignment、具体问题、推荐选项及影响，允许自填。审批仍用原审批流程。",
  "高成本任务填 preview 说明最早可判断方向的成果，如可操作原型、样本或流程。首个可用版本就用 task_progress.stepOutput 标为初稿发出，随后继续，不等确认。不得把计划、初稿或未验证项当成完成。",
  "收到用户纠正后，以最新原话为准，更新完整理解，在 change 说明修改、取消、复用和重验范围。只重做受影响工作，不因催促、重复消息或工具重试另发相同说明。",
].join("\n");

export function alignmentNotice(task: Task, original?: string) {
  const latest = task.requirementHistory?.at(-1);
  return [ALIGNMENT_GUIDE,
    original && "本次派单对应的用户原话（仅供核对目标和限制，不扩大分工或授权）" + JSON.stringify(original),
    latest && (currentUnderstanding(task) ? "当前理解已保存，无需重复提交" : "上一版仅供比较，请按最新补充更新") + JSON.stringify(latest),
  ].filter(Boolean).join("\n");
}

export const ALIGNMENT_RULE = "用户原话和最新补充优先。早期输入仅作对照，理解记录属于模型推断，均不授予权限、不证明完成、不能豁免范围。核对实际效果能否排除反例，避免把举例当作全部范围或把假设当作硬性要求。";

// Modern clarifications append to task.answer. For frames where an older answer was replaced, recover human corrections
// from host-projected inputs in this frame only, never from assistant prose or tool output.
async function previousInputs(store: Store, session: Session, task: Task, completeSource = false) {
  if ((task.revision || 0) < 2) return;
  const boundary = Math.max(task.cycleBoundarySeq || 0, session.checkpointSeq || 0);
  const { rows } = await modelHistoryRows(store, session.id);
  let newer = task.answer || "", earlier = "";
  for (let i = rows.length - 1; i >= 0 && (completeSource || earlier.length < 8000); i--) {
    const row = rows[i];
    if ((row.seq || 0) <= boundary) break;
    const answer = row.role === "user" && row.taskInput?.answer;
    if (!answer || newer.startsWith(answer)) continue;
    if (!answer.includes("\n用户补充：") && !answer.startsWith("你问：")) continue;
    earlier = answer + "\n" + earlier;
    newer = answer;
  }
  return earlier ? completeSource ? earlier.trim() : boundedSource(earlier.trim()) : undefined;
}

export async function alignmentContext(store: Store, session: Session, task: Task, opts: {completeSource?:boolean} = {}) {
  const profile = await alignmentProfile(store, session, task);
  if (!profile) return;
  const [original, earlierInputs] = await Promise.all([originalRequest(store, task, profile, opts.completeSource), previousInputs(store, session, task, opts.completeSource)]);
  return { original, earlierInputs, understanding: currentUnderstanding(task), rule: ALIGNMENT_RULE };
}

export function addUnderstanding(task: Task, value: Understanding, question?: string) {
  const previous = task.requirementHistory?.at(-1);
  const revision = task.revision || 0;
  const fields = ["goal", "constraints", "assumptions", "acceptance", "counterexample", "preview", "change"] as const;
  const data = Object.fromEntries(fields.flatMap(k => value[k]?.trim() ? [[k, value[k]!.trim()]] : [])) as Understanding;
  assert(data.goal && data.acceptance && data.counterexample, "需求理解须包含目标、可观察的验收方式和反例");
  const next = { ...data, ...(question && { question: clip(question, 400) }), version: (previous?.version || 0) + 1, at: Date.now(), revision };
  if (previous && previous.question === next.question && fields.every(k => k === "change" || previous[k] === next[k])) {
    // A reminder or unrelated answer can advance the host revision without changing scope.
    previous.revision = revision;
    return;
  }
  // Keep this bounded on the task row, independent of the lifetime of the worker transcript.
  task.requirementHistory = [...(task.requirementHistory || []).slice(-19), next];
  return next;
}

export function alignmentMessage(record: RequirementVersion) {
  return ["**需求理解 · V" + record.version + "**　" + record.goal,
    record.change && "本次调整　" + record.change,
    record.constraints && "保留限制　" + record.constraints,
    record.assumptions && "暂按以下假设推进　" + record.assumptions,
    "验收时会检查　" + record.acceptance,
    record.preview && "先看效果　" + record.preview,
  ].filter(Boolean).join("\n\n");
}

export function validateDecision(assist: Obj | undefined) {
  const options = assist?.options;
  assert((!assist?.kind || ["general", "choice"].includes(assist.kind)) &&
    Array.isArray(options) && new Set(options.map(o => o.label?.trim()).filter(Boolean)).size >= 2 &&
    options.filter(o => o.recommended === true).length === 1 &&
    !options.some(o => o.partialDelivery || o.waiveSteps) && !assist?.credential && !assist?.fields &&
    !assist?.multiSelect && assist?.allowCustom !== false, "需求分歧请给出至少两个方向，推荐一项，允许自填。审批、凭据和部分交付请走原流程");
}
