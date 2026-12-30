import {createHash} from "node:crypto";
import type {Task} from "./employee";
import type {Store} from "./store";
import {LEGACY_SETTLE_CHOICE,RECOVERY_WAIT_SUFFIX,type TaskAssist} from "../../shared/task-assist";
import {modelHistoryRows} from "./retired-task-history";

export const RECOVERY_REVIEW="核对现有结果并交付";
export const RECOVERY_CONTINUE="说明仍需继续的具体步骤";
export {RECOVERY_WAIT_SUFFIX};
const prefix="自动恢复已达上限（";
const digest=(x:unknown)=>createHash("sha256").update(JSON.stringify(x)).digest("hex");

// A recovery reply is not a partial-delivery acceptance capability. Keep
// all separate approval/hold/requester gates on their original routes.
export function recoveryDecisionScope(t:Task){
 return !t.group&&!t.owner?.token&&!t.novaVerify&&!t.silent&&!t.schedule?.repeat&&!t.scheduleTemplateId&&!t.spawnedFromScheduleTemplateId&&
   !t.reviewHold&&!t.unverifiedReport&&!t.unverifiedDraftVersion&&!t.partialOfferVersion&&!t.partialDelivery&&!t.pendingActionApproval&&
   !t.pendingGitDivergence&&!t.supplementPending&&!t.backgroundWait&&!Object.keys(t.blockedActions||{}).length&&!(t.rsi?.kind==="work"&&t.rsi.repair);
}
export function recoveryQuestionText(waiting:unknown):waiting is string{
 return typeof waiting==="string"&&waiting.startsWith(prefix)&&(waiting.endsWith(LEGACY_SETTLE_CHOICE)||waiting.endsWith(RECOVERY_WAIT_SUFFIX));
}
export function recoveryDecisionTask(t:Task){
 return t.status==="waiting"&&t.recovery?.exhausted===true&&t.settlePreferred===true&&recoveryDecisionScope(t)&&recoveryQuestionText(t.waiting)&&
   (!t.waitingAssist||t.waitingAssist.kind==="choice"&&!t.waitingAssist.credential&&!t.waitingAssist.fields?.length&&!t.waitingAssist.browser&&
     !t.waitingAssist.images?.length&&!t.waitingAssist.settingsRoute&&!t.waitingAssist.externalUrl);
}
export function recoveryAssistBase():TaskAssist{
 return {kind:"choice",title:"恢复原任务",options:[{label:RECOVERY_CONTINUE,needsDetail:true,id:"recovery-continue"}],allowCustom:true};
}
export function recoveryQuestion(waiting:string,hasReport:boolean){
 const suffix=waiting.endsWith(LEGACY_SETTLE_CHOICE)?LEGACY_SETTLE_CHOICE:RECOVERY_WAIT_SUFFIX;
 const facts=waiting.endsWith(suffix)?waiting.slice(0,-suffix.length).trimEnd():waiting;
 const instruction=hasReport
   ?"已有可核对的报告。可选择核对现有结果并交付（通过校验后才交付），或说明仍需继续的具体步骤。回复前不会自动恢复执行。"
   :"暂无可核对的报告，不能直接交付。请说明仍需继续的具体步骤；收到回复前不会自动恢复执行。";
 return instruction+"\n\n"+facts;
}

/** Read only this exact persisted task's current work frame; the offer is
 * re-derived by the control writer, not stored in the browser as authority.
 * Reuse the same source-selection rules as the normal delivery path. */
export async function recoveryDecision(store:Store,employee:string,owner:string,task:Task){
 if(!recoveryDecisionTask(task)||!Number.isSafeInteger(task.attentionSeq)||(task.attentionSeq||0)<=0||!owner)return;
 const actor=task.creatorId||owner;
 if(!actor)return;
 let refs:number[]|undefined,bodyDigest:string|undefined;
 if(task.execution?.ownerId&&task.execution.ownerId!==owner)return;
 const ids=[...new Set([task.workSession,task.computerSession].filter((v):v is string=>typeof v==="string"&&!!v))];
 const sessions=await store.sessionsByIds(ids);
 // Match the worker's existing continuation identity checks, including
 // computer sessions, without granting a new route. A truly lost session
 // may be recreated by the worker; an existing foreign/phase session may not.
 for(const [id,session] of sessions){
  if(session.id!==id||session.taskId!==task.id||(session.employeeId&&session.employeeId!==employee)||
    (session.ownerId&&session.ownerId!==owner)||session.phaseRole||session.phaseParent||session.groupId||
    session.taskGroupId||session.scheduleTemplateId||session.novaChecks||
    id===task.workSession&&(session.relayComputer||session.readOnly))return;
 }
 if(task.workSession){
  const session=sessions.get(task.workSession);
  // An offer to recheck an existing report requires stronger exact source
  // identity than a continuation of a genuinely lost/legacy work context.
  if(session?.asyncCoordinator&&session.employeeId===employee&&session.ownerId===owner){
   const {rows:active}=await modelHistoryRows(store,session.id);
   const rows=active.filter(m=>(m.seq||0)>(session.checkpointSeq||0));
   const since=Math.max(task.deliveries?.at(-1)?.finishedAt||0,task.cycleBoundaryAt||0),sinceSeq=task.cycleBoundarySeq||0;
   const last=rows.findLast(m=>m.role==="assistant"&&!m.error&&(m.seq||0)>sinceSeq&&(!since||(m.at||0)>since)&&m.calls?.some(c=>c.name==="task_complete"));
   const closeout=task.closeoutDraft?.session===session.id&&task.closeoutDraft.revision===(task.revision||0)?task.closeoutDraft:undefined;
   const mentioned=task.waiting?.match(/正文\s*[#＃](\d+)/)?.[1];
   const declared=closeout?[closeout.seq]:last?.calls?.find(c=>c.name==="task_complete")?.arguments?.deliverableRefs??mentioned;
   const outputs=(task.stepOutputs as {session:string;ref:number;text?:string}[]||[]).filter(o=>o.session===session.id);
   const {resolveDeliverable}=await import("./employee");
   const opts={since,sinceSeq,exactRefs:true,excludeAuto:outputs.map(o=>o.ref),stepOutputs:outputs};
   let report=resolveDeliverable(rows,declared,opts);
   if(report.error&&!closeout)report=resolveDeliverable(rows,undefined,opts);
   if(!report.error&&(!closeout||report.refs[0]===closeout.seq)&&report.refs.length&&report.texts.length&&report.texts.some(x=>x.trim())){
    refs=report.refs;bodyDigest=digest([report.refs,report.texts]);
   }
  }
 }
 const boundary=digest(["recovery-decision-v1",employee,owner,actor,task.id,task.attentionSeq,task.revision||0,
   task.workSession||"",task.computerSession||"",task.cycleBoundarySeq||0,task.waiting,task.recovery?.lastAt??null]);
 const assist=recoveryAssistBase();
 assist.capturedAt=task.waitingAssist?.capturedAt;
 assist.options![0].id="recovery-continue:"+boundary;
 const hasReport=!!(refs?.length&&bodyDigest);
 assist.recoveryDisplay=hasReport?"review_available":"continue_only";
 if(hasReport){
  assist.options!.unshift({id:"recovery-review:"+digest([boundary,refs,bodyDigest]),label:RECOVERY_REVIEW,
    value:RECOVERY_REVIEW,recommended:true,description:"复用原会话中的已有正文。首先核查材料和证据，不直接接受或跳过检查。"});
 }
 // Only the current recovery prompt is replaced for display. Its original
 // notice/attention identity and the raw archived question stay unchanged.
 const originalQuestion=task.waiting!,waiting=recoveryQuestion(originalQuestion,hasReport);
 return {actor,refs,bodyDigest,waiting,originalQuestion,assist,task:{...task,
   waiting,waitingAssist:assist,recoveryOriginalQuestion:originalQuestion,partialReviewRequired:false}};
}
