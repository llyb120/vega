import { createHash } from "node:crypto";
import { taskDialogSource } from "./bot-sharing";
import type { EmployeeProfile, Task } from "./employee";
import type { Message, Session, Store } from "./store";
import { modelHistoryMessage, modelHistoryRows } from "./retired-task-history";
import { assert, clip, type Obj } from "./util";
import {intentId} from "./matter-intent-projection";
import {preservesUnannotatedBlocks} from "../../shared/intent-annotations";
import { alignmentEnabled } from "../../shared/requirement-alignment";
export { alignmentEnabled };

// A model interpretation is a versioned projection, never authority, evidence or a change
// to Task.revision. Only real user input can supersede that revision.
export type Understanding = {
  goal: string;
  finding?: string;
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
  // The shared source describes several independent jobs. Replaying it in the
  // planner or audit would expand each job to include its siblings.
  if (task.dmDispatch?.split) return;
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
  "[渐进式需求对齐] 简单查询直接做。复杂任务可先用 task_progress 登记计划，不填 alignment。先看原话和实际材料。需求在网页、附件或仓库里时，先读取或委派探查，等相关结果回来。拿不到就说明缺口，不拿链接、调查计划或旧资料代替需求。",
  "有事实后，在咨询规划器、实施或交付前用 task_progress.alignment 记录完整理解。goal 写用户要改变的行为。acceptance 写具体场景和预期结果，多项用短列表分开。counterexample 写看似达标却仍会失败的情形。例如跳转不报错却去了错误的对象。推测单列，约束留在 constraints。",
  "只有发现能让用户判断方向、纠正误解的新信息才填 finding，简述从哪个现象得出什么判断。没有新判断就省略，完整意图首次成立或实质变化会单独显示，finding 不是发布条件。不要复述派单、选项、分支、编译或交付流程。所有字段面向任务受众，不含私密信息。",
  "用户决定或纠正后更新完整理解。change 只写决定对结果、范围或重验的实际影响。未变字段沿用原文。只换链接时先读新内容并更新过时的任务标题。没有实质变化不重复通知。",
  "可查的先查，可逆选择按合理假设继续。只有查不清且选错会改变方向或造成大量返工时才用 task_ask_user，给出推荐项和影响，允许自填。审批仍走原流程。高成本任务用 preview 说明最早可判断方向的样本，首个可用初稿用 task_progress.stepOutput 发出后继续，不等确认。理解不授予权限，初稿和未验证项不算完成。",
].join("\n");

export function alignmentNotice(task: Task, original?: string) {
  const latest = task.requirementHistory?.at(-1);
  return [ALIGNMENT_GUIDE,
    original && "本次派单对应的用户原话（仅供核对目标和限制，不扩大分工或授权）" + JSON.stringify(original),
    latest && (currentUnderstanding(task) ? "当前理解已保存，无需重复提交" : "上一版仅供比较，请按最新补充更新") + JSON.stringify(latest),
  ].filter(Boolean).join("\n");
}

export const ALIGNMENT_RULE = "用户原话和最新补充优先。早期输入仅作对照，理解记录是模型判断，不授予权限、不证明完成、不能豁免范围。结合现场核对预期行为能否排除反例，指出遗漏或矛盾，勿把举例当全部范围或把假设当硬性要求。";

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
  const fields = ["goal", "finding", "constraints", "assumptions", "acceptance", "counterexample", "preview", "change"] as const;
  const data = Object.fromEntries(fields.flatMap(k => value[k]?.trim() ? [[k, value[k]!.trim()]] : [])) as Understanding;
  const mark=task.intentAnnotationBasis;
  const pinned=mark&&mark.taskId===task.id&&mark.revision===revision?mark:undefined;
  if(pinned){
    const base=task.requirementHistory?.find(v=>intentId(v)===pinned.source);
    assert(base,"这次批注对应的原意图已变化，请重新核对当前版本。");
    for(const k of ["goal","constraints","assumptions","acceptance","counterexample","preview","finding","change"] as const){
      const ranges=pinned.ranges.filter(n=>n.field===k);
      if(!ranges.length){
        if(base[k]===undefined)delete data[k];else (data as Record<string,string>)[k]=base[k]!;
      }else if(base[k]!==data[k]){
        assert(preservesUnannotatedBlocks(base[k]||"",data[k]||"",ranges),"请只更正批注对应的段落，保留"+({goal:"目标",constraints:"限制条件",assumptions:"前提假设",acceptance:"验收标准",counterexample:"反例",preview:"预览",finding:"新发现",change:"本次调整"}[k])+"中其他段落原文。");
      }
    }
  }
  assert(data.goal && data.acceptance && data.counterexample, "需求理解须包含目标、可观察的验收方式和反例");
  if (data.finding && [data.goal, data.change, data.acceptance, data.counterexample].includes(data.finding)) delete data.finding;
  const next = { ...data, ...(question && { question: clip(question, 400) }), version: (previous?.version || 0) + 1, at: Date.now(), revision };
  if (!pinned && previous && previous.question === next.question && fields.every(k => previous[k] === next[k] || (k === "change" && !next.change))) {
    // A reminder or unrelated answer can advance the host revision without changing scope.
    previous.revision = revision;
    return;
  }
  // Keep this bounded on the task row, independent of the lifetime of the worker transcript.
  task.requirementHistory = [...(task.requirementHistory || []).slice(-19), next];
  if(mark&&(!pinned||!question))delete task.intentAnnotationBasis;
  return next;
}

// Keep the full snapshot for the planner and audit. Chat only needs new decisions
// and observable differences, never the entire operational checklist.
export function alignmentMessage(record: RequirementVersion, previous?: RequirementVersion) {
  if (record.question) return "";
  // Never let a preview, progress sentence, change blurb or formatting by
  // itself create another user notification. A same-frame paraphrase of the
  // goal alone needs either a human revision or a concrete declared change.
  const clean=(s?:string)=>(s||"").trim().replace(/\r\n/g,"\n").replace(/。$/u,"");
  const diff=(k:keyof Understanding)=>clean(record[k])!==clean(previous?.[k]);
  const labels={goal:"目标",finding:"判断",acceptance:"验收方式",counterexample:"容易漏掉",constraints:"限制",assumptions:"待确认假设"} as const;
  const keys=(Object.keys(labels) as (keyof typeof labels)[]).filter(diff);
  if(!keys.length || (previous&&keys.length===1&&keys[0]==="goal"&&record.revision===previous.revision&&!diff("change")))return "";
  const summary=keys.filter(k=>previous||k!=="constraints"&&k!=="assumptions").map(k=>
    record[k] ? "**"+labels[k]+"**　"+record[k] : "已移除上版的"+labels[k]);
  return ["**需求理解 · V"+record.version+"**",diff("change")&&record.change,...summary].filter(Boolean).join("\n\n");
}

export function validateDecision(assist: Obj | undefined) {
  const options = assist?.options;
  assert((!assist?.kind || ["general", "choice"].includes(assist.kind)) &&
    Array.isArray(options) && new Set(options.map(o => o.label?.trim()).filter(Boolean)).size >= 2 &&
    options.filter(o => o.recommended === true).length === 1 &&
    !options.some(o => o.partialDelivery || o.waiveSteps) && !assist?.credential && !assist?.fields &&
    !assist?.multiSelect && assist?.allowCustom !== false, "需求分歧请给出至少两个方向，推荐一项，允许自填。审批、凭据和部分交付请走原流程");
}

/** Pure host identity; excludes mutable user revision so a supplement can update
 * the existing understanding, but binds the execution frame and retired generation. */
export function requirementNoticeVersion(employee:string, task:Task, version:RequirementVersion, generation?:string) {
  const family=createHash("sha256").update(JSON.stringify([employee,task.id,task.owner?.token,task.group?.groupId,
    task.workSession,generation,task.runSeq,task.cycleBoundaryAt,task.cycleBoundarySeq,"requirement-notice"])).digest("hex");
  const text=version.question ? undefined : [
    "**需求理解 · V"+version.version+"**",
    version.goal && "**目标**　"+version.goal,
    version.finding && "**判断**　"+version.finding,
    version.constraints && "**限制**　"+version.constraints,
    version.assumptions && "**待确认假设**　"+version.assumptions,
    version.acceptance && "**验收方式**　"+version.acceptance,
    version.counterexample && "**容易漏掉**　"+version.counterexample,
    version.change && "**本次调整**　"+version.change,
    version.preview && "**先交付**　"+version.preview,
  ].filter(Boolean).join("\n\n");
  return {family,number:version.version,id:family+":"+version.version,...(text&&{text})};
}
/** Historical notices can be recognized by their exact original host fingerprint,
 * never by a markdown heading or a version number by itself. */
export function legacyUnderstandingNoticeId(employee:string,task:Task,version:RequirementVersion){
  return createHash("sha256").update(JSON.stringify([employee,task.id,task.runSeq,task.cycleBoundaryAt,task.cycleBoundarySeq,
    "alignment",[version.revision,version.version,"understanding"]])).digest("hex");
}
