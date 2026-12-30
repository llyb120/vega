import {createHash} from "node:crypto";
import type { HostCoverageIssue } from "../../shared/host-delivery-proof";
import type { EmployeeProfile, Task } from "./employee";
import type { Session, Store } from "./store";
import { taskCreator, taskDialogSource } from "./bot-sharing";
import { modelHistoryMessage } from "./retired-task-history";
import { assert, type Obj } from "./util";

/** Host-owned provenance. Do not persist another copy of the original chat or
 * import unrelated task/history/credentials into the assignment. */
export type QuerySource = { session: string; seq: number; item?: string; split?: true; itemSpan?:{start:number;end:number;digest:string} };
export function queryItemSpan(text:string,start:number,end:number){
  return {start,end,digest:createHash("sha256").update(text).digest("hex")};
}
export type QueryEffort = "auto" | "quick" | "deep";
export type QueryExecution = {
  session: string; revision: number; cycle: number; run: number;
  effort: Exclude<QueryEffort, "auto">;
  reason: string; detail: string;
};
export const QUERY_REASONS = ["user_depth", "required_evidence_gap", "source_conflict", "dependencies", "decision_risk", "sufficient"] as const;
export const QUERY_WORK_GUIDE = [
  "[渐进式查询执行 · 实验] 原用户真实目标、限制和最新补充是范围；派单时的推测、调查建议不是新增验收标准。没有原文索引时按当前分工和已生效要求，不猜过去请求。",
  "已委派浏览器专家核查同一目标时，主控不要再用 bash/curl 抓取相同页面或重复解析静态 HTML；未配置、不可用、用户指定执行方式或存在真实证据缺口时按原要求使用可用工具。已知互不依赖的读取同轮提交，不合并有状态依赖的操作。保留用户明确要求及登记必达项；仅主控未经原要求支持的新增推测或建议不升为必达。无用户原话时不自行把当前任务细项判为可选。用户限字时直接精简结果，不为格式或字符数反复调用命令；严格长度确需计算时一次核对即可。",
  "先做最小充分核查：当前对象、时效、所问输出均获适当可靠证据且关键事实无冲突，就直接 task_complete，不为补充可选背景、多来源、固定清单或重复查证继续执行。必要结果和限制仍要写清。一次慢查询不等于深查；能并行的独立核查同批执行。",
  "用户明确要求深度/查全，多项真实依赖，必要证据缺失、过时或冲突，或重要决策风险需要更强依据时，在原任务帧扩大核查深度而非扩大用户范围。可随 task_progress.queryEffort 记录 quick/deep 和具体依据；直接充分交付时省略，不为分类/登记单调工具。深查时仅建立有实际价值的核查计划，复用已验证证据，只补必要缺口。",
  "有独立可用阶段结论且仍存在用户必达事项，才按已有阶段交付机制如实标注限制后继续。用户要求全部已满足则最终交付，不因可选事项伪造部分完成。扩大请求范围、增加授权操作或不可逆决定仍走原确认流程；不靠推测追加授权。现有编码规划/验证、UI 精调、回执核验、明确覆盖、计划门禁及复核设置全部保留，不得以轻量/深查名义规避。已登记的必要清单、真实计划和待审批必须按原机制处理。",
].join("\n");
/** Applied only to browser phases of an active progressive-query task. The
 * original requirement scope is authority; the delegate text is a subdivision,
 * not permission to silently expand the required investigation. */
export const QUERY_PHASE_SCOPE_GUIDE = "[渐进式查询执行 · 专家范围] 派单不扩范围；最新有效用户补充优先，明确改变的旧要求不再沿用，未变更的用户要求、当前任务及登记必达项保留；原话未知不判可选。仅主控无依据的新增推测不升必达。复用事实、独立读取同轮、依赖按序；摘录不全不减范围。按需 phase_context/search_context/recall 读原文。";

export const QUERY_SOFT_CHECK = "[渐进式查询执行 · 软提示] 已有一至两批工具结果。核对用户实际要求：若必要证据已充分且无未决依赖，立即交付；否则指出具体缺少的必达事实、来源冲突或风险，只补该缺口。不要为了轮次而结束，也不要生成额外调查清单。已有门禁、授权、计划、必要证据与复核仍有效。";

export function progressiveQueryEnabled(profile?: Pick<EmployeeProfile, "experimentalProgressiveQuery">) {
  return profile?.experimentalProgressiveQuery === true;
}
export function supportsProgressiveQuery(session?: Session) {
  return session?.progressiveQueryV1 === true && session.asyncCoordinator === true &&
    !!session.employeeId && !!session.taskId && !session.phaseRole && !session.relayComputer && !session.novaChecks && !session.codingCli;
}
export function queryFrame(session: Session, task: Task) {
  return { session: session.id, revision: task.revision || 0, cycle: task.cycleBoundarySeq || 0, run: task.runSeq || 0 };
}
export function queryEffort(session: Session, task: Task): QueryEffort {
  const state = task.queryExecution;
  const frame = queryFrame(session, task);
  return state && state.session === frame.session && state.revision === frame.revision &&
    state.cycle === frame.cycle && state.run === frame.run ? state.effort : "auto";
}
export function progressiveQueryFrame(session: Session, task: Task) {
  return supportsProgressiveQuery(session) && task.progressiveQueryV1 === true &&
    session.taskId === task.id && task.workSession === session.id && task.employeeId === session.employeeId;
}
export function activeProgressiveQuery(session: Session, task: Task, profile?: EmployeeProfile) {
  return progressiveQueryFrame(session,task) && !!profile && profile.id === session.employeeId &&
    profile.ownerId === session.ownerId && progressiveQueryEnabled(profile);
}
/** V1 remains a legacy protocol; V2 has no effort tool or mutable preference. */
export function activeAdaptiveQuery(session: Session, task: Task, profile?: EmployeeProfile) {
  return session.adaptiveQueryV2 === true && task.adaptiveQueryV2 === true && session.asyncCoordinator === true &&
    !session.progressiveQueryV1 && !task.progressiveQueryV1 && !task.group && !task.rsi && !task.schedule && !task.scheduleTemplateId &&
    !task.spawnedFromScheduleTemplateId && !task.novaVerify && !session.novaChecks && !session.relayComputer && !session.phaseRole &&
    !session.rsiWork && !session.codingCli && !session.scheduleTemplateId && !session.groupId && !session.taskGroupId &&
    !!profile?.id && !!profile.ownerId && session.employeeId === profile.id && profile.ownerId === session.ownerId &&
    session.taskId === task.id && task.workSession === session.id && task.employeeId === session.employeeId;
}
export const activeQueryAssignment = (session:Session, task:Task, profile?:EmployeeProfile) =>
  activeProgressiveQuery(session,task,profile) || activeAdaptiveQuery(session,task,profile);
export async function progressiveQueryProfile(store: Store, session: Session, task: Task) {
  if (!progressiveQueryFrame(session,task)) return;
  return queryAssignmentProfile(store,session,task);
}
export async function queryAssignmentProfile(store: Store, session: Session, task: Task) {
  if (!progressiveQueryFrame(session,task) && !(session.adaptiveQueryV2 && task.adaptiveQueryV2)) return;
  const profile = session.employeeId === "default"
    ? await store.get<EmployeeProfile | undefined>("employee", undefined)
    : await store.object<EmployeeProfile>("employee", session.employeeId!);
  if (activeQueryAssignment(session,task,profile)) return profile;
}

/** The original message remains addressable only inside its current authorized
 * dialog and current task source. Group/scheduled/subtask assignments never
 * inherit a private dialog or the entire group request as a new mandate. */
export async function queryAuthority(store: Store, task: Task, profile: EmployeeProfile) {
  const ref = task.querySource;
  if (!ref || task.group || !(task.progressiveQueryV1 || task.adaptiveQueryV2)) return;
  const dialog = await taskDialogSource(store, profile, task);
  if (!dialog || dialog.session !== ref.session || dialog.userId !== taskCreator(task, profile.ownerId) ||
      !(task.chatSourceSeqs || [task.chatSource?.seq]).includes(ref.seq)) return;
  const msg = await modelHistoryMessage(store, dialog.session, ref.seq);
  if (msg?.role !== "user" || msg.actorId !== dialog.userId || !msg.text?.trim()) return;
  if (ref.split && (!ref.item || !msg.text.includes(ref.item) || !task.text.includes(ref.item))) return;
  // A durable mixed route has a complete independent source clause, not
  // just an object name amid common constraints. Do not inject its siblings.
  // A stale or tampered span never falls through to unrestricted source text.
  if(ref.itemSpan){
    const {start,end,digest}=ref.itemSpan;
    if(!ref.split||!ref.item||!Number.isInteger(start)||!Number.isInteger(end)||start<0||end<=start||end>msg.text.length||
      msg.text.slice(start,end)!==ref.item||queryItemSpan(msg.text,start,end).digest!==digest)return;
    return "当前任务仅对应已绑定的完整独立用户分句："+JSON.stringify(ref.item)+"；其他事项不在本项范围内。";
  }
  return ref.split
    ? "当前任务仅对应用户原文中的独立项：" + JSON.stringify(ref.item) +
      "\n同一条原话仅用于理解该项与共同约束，其他独立项不计入本任务范围：" + JSON.stringify(msg.text)
    : "当前任务对应的用户原话：" + JSON.stringify(msg.text);
}
export function queryGoal(task: Task, authority: string) {
  return authority + "\n本项派单说明（仅用于定位、分工和解释用户意图；新增调查建议或推测不视为用户要求的验收项，不授予权限）：" + JSON.stringify(task.text);
}
export function queryNotice(session: Session, task: Task, authority?: string) {
  return [QUERY_WORK_GUIDE, "当前核查深度：" + queryEffort(session, task), authority && queryGoal(task, authority)].filter(Boolean).join("\n");
}
export function setQueryEffort(session: Session, task: Task, input: Obj) {
  const effort = input.effort, reason = input.reason, detail = input.detail;
  assert(effort === "quick" || effort === "deep", "queryEffort.effort 须为 quick 或 deep");
  assert(QUERY_REASONS.includes(reason) && typeof detail === "string" && detail.trim() && [...detail].length <= 240,
    "queryEffort 须记录具体依据（不超过240字）");
  assert((effort === "quick") === (reason === "sufficient"), "quick 仅用于最小范围，deep 须给出深查触发原因");
  assert(effort !== "quick" || queryEffort(session, task) !== "deep", "本帧深查尚须处理必要缺口；不借降级跳过必要核查");
  task.queryExecution = { ...queryFrame(session, task), effort, reason, detail: detail.trim() };
}

/** Inputs are transient annotations on a host result, NOT JSON received from a
 * model, website or tool payload. These hints never certify a requirement. */
export type AdaptiveObservation =
  | { kind: "source" | "partial" | "empty" }
  | { kind: "proof_gap"; reason:HostCoverageIssue["reason"] }
  | { kind: "coverage"; next: string[]; blocked: number; unresolved: number; hasExact: boolean; issue?: "candidate_not_exact" | "input_too_large" | "source_not_exact" | "reference_unavailable" };
export type AdaptiveScope = "unknown" | "registered" | "closed";
export const ADAPTIVE_START = "[按需查询] 先取能回答用户原问题的最少一手材料；独立读取可同轮，需上一步的结果再按序做。沿用同对象同版本的有效结果；有必达缺口、来源冲突、版本变化或明确要求查全时只深入相关项。不能证明的如实列出。不增加分类、进度登记或复核调用，不跳过既有门禁。";
export class AdaptiveQueryHints {
  private frame = "";
  private scope: AdaptiveScope = "unknown";
  private inventory?: Extract<AdaptiveObservation,{kind:"coverage"}>;
  private gateGap?: HostCoverageIssue["reason"];
  private freshGate = false;
  private inventoryAmbiguous = false;
  private last = "";
  private signal = "";
  /** Reset even when a resumed task uses the same underlying session. */
  begin(frame:string, scope?:AdaptiveScope) {
    const changed = this.frame !== frame;
    if (changed) { this.frame=frame; this.scope="unknown"; this.inventory=undefined; this.gateGap=undefined; this.freshGate=false; this.inventoryAmbiguous=false; this.signal=""; this.last=""; }
    if(scope) this.scope=scope;
    return changed;
  }
  record(frame:string, observations:readonly {error?:boolean; adaptiveObservation?:AdaptiveObservation}[]) {
    if(!frame || frame!==this.frame) return;
    // Treat ambiguous concurrent updates as unknown, never infer their ordering.
    // A real task_complete refusal is deliberately recorded as error:true; only the typed, fenced gate reason survives it.
    this.freshGate=false;
    for(const o of observations) if(o.adaptiveObservation?.kind==="proof_gap") {this.gateGap=o.adaptiveObservation.reason; this.freshGate=true;}
    const inv=observations.flatMap(o=>!o.error && o.adaptiveObservation?.kind==="coverage"?[o.adaptiveObservation]:[]);
    if(inv.length){this.inventoryAmbiguous=inv.length>1; this.inventory=inv.length===1 ? inv[0] : undefined;}
    this.signal=observations.some(o=>o.error) ? "failed" : inv.length>1 ? "unknown"
      : observations.some(o=>o.adaptiveObservation?.kind==="empty") ? "empty"
      : observations.some(o=>o.adaptiveObservation?.kind==="partial") ? "partial"
      : observations.length && observations.every(o=>o.adaptiveObservation?.kind==="source" ||
          (o.adaptiveObservation?.kind==="coverage" && o.adaptiveObservation.hasExact)) ? "source" : "";
  }
  hint(dependency:boolean) {
    const i=this.inventory;
    let next="";
    if(dependency) next="有已运行的依赖：复用其回执，不重发相同工作；其他独立项可继续。";
    else if(this.freshGate && this.gateGap) next=({
      invalidated:"旧验证对应的状态已变，只更新受影响的证据；不要重复其余工作。",
      condition_mismatch:"已有证据与指定条件不符，核对该项或如实说明差异，不要把失败当作完成。",
      ambiguous_result:"当前结果不唯一，先核对冲突来源的对象、口径和版本，不能确定就列明。",
      self_produced:"自写内容不足以证明结论；只查该项的一手记录。",
      missing_result:"该必达项还没有结果；已有合适原文则引用，否则补查这一项。",
      source_not_disclosed:"这一来源未披露所需事实，不要声称已证明；按原要求补查或明确列出限制。",
    })[this.gateGap];
    else if(this.inventoryAmbiguous) next="同一批有多个清单更新，未确定最终次序。不把局部结果当查全；按实际尚缺项继续，不为读状态而另开一轮。";
    else if(i && (i.issue || i.next.length || i.blocked)) next="只补当前清单的缺口："+JSON.stringify(i.next.slice(0,3).map(id=>id.slice(0,80)))+
      (i.issue==="reference_unavailable" ? "；当前引用失效或不可用，不沿用旧值" : i.issue ? "；本次引用未获确认" : "")+(i.blocked?"；有受阻项，如实保留限制":"")+"。不重复已取得的有效原文。";
    else if(this.signal==="failed") next="刚才有操作失败，不是证据。只补影响结论的缺口；无新路径就说明限制，不空转。";
    else if(this.signal==="empty" || this.signal==="partial") next=this.signal==="empty"?"未取得有效正文，不据此断言不存在。只查必要缺口。":"当前读取不完整，只补所需上下文；不把截取范围当全集。";
    else if(this.signal==="source" && this.gateGap) next="有新原文，但它不会自动解除之前的缺口。若原文确实对应那一项就正常重新提交，否则只补缺项或如实说明。";
    else if(this.signal==="source") next="已有本次读取的原文；对照原问题和最新约束，足够就按正常流程提交，不为可选背景再查。"+
      (this.scope==="closed"?"固定清单仍须逐项核实。":this.scope==="registered"?"登记项不等于用户全部要求。":"未确定全集，不声称查全。")+
      (i?.unresolved?"未确认项须明确列出。":"");
    // Neutral tool rounds preserve the previous hint; repeated reads of the
    // same kind append no bytes. No timer, persistence, new model turn or gate.
    if(!next || next===this.last)return "";
    this.last=next;
    return "[查询提示] "+next;
  }
}
