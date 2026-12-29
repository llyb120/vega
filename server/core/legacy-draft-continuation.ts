import {createHash} from "node:crypto";
import type {Task,PlanStep} from "./employee";
import type {Store} from "./store";
import {historyPublicationGrant,taskConversationUser} from "./bot-sharing";
import {registeredMatter,scopeKey,taskMatterScope} from "./matters";
import {modelHistoryMessage} from "./retired-task-history";
import {protocolOnly} from "./assistant-output-protocol";
import {formatUserFacingPhaseAuditStep} from "../../shared/phase-audit-display";

export const CONTINUE_DRAFT = "继续完成剩余工作";
export const CLOSEOUT_QUESTION_PREFIX = "已保存报告草稿，尚未完成交付核验。可沿用已有结果继续核验，或补充具体要求。";
const previousReview="核对现有结果并交付";
const digest=(x:unknown)=>createHash("sha256").update(JSON.stringify(x)).digest("hex");

/** This is a persisted pre-fix host closeout, not a model decision or a
 * general resume capability. It is an offer only; reads never wake tasks. */
export async function legacyDraftContinuation(store:Store,employee:string,owner:string,t:Task){
 const d=t.closeoutDraft,a=t.waitingAssist;
 if(t.status!=="waiting"||!d||!t.workSession||d.session!==t.workSession||d.revision!==(t.revision||0)||
   (t.planRevision||0)!==(t.revision||0)||t.settlePreferred||t.supplementPending||t.reviewHold||t.unverifiedDraftVersion||
   t.unverifiedReport||t.partialOfferVersion||t.partialDelivery||t.partialReviewRequired||t.pendingActionApproval||
   t.pendingGitDivergence||Object.keys(t.blockedActions||{}).length||t.backgroundWait||t.recovery?.exhausted||
   t.group||t.schedule||t.scheduleTemplateId||t.spawnedFromScheduleTemplateId||t.rsi||t.novaVerify||t.silent||
   t.side==="computer"||t.profile==="computer"||!t.waiting?.startsWith(CLOSEOUT_QUESTION_PREFIX)||a?.title!=="核对报告草稿"||
   !a.reviewDraft||a.kind||a.credential||a.fields?.length||a.options?.length||a.images?.length||a.browser||
   a.settingsRoute||a.externalUrl||a.quickActions?.length!==1||a.quickActions[0].label!==previousReview||
   a.quickActions[0].reply!==previousReview||!Number.isSafeInteger(t.attentionSeq)||!Number.isSafeInteger(d.seq)||d.seq<=0||
   !Number.isSafeInteger(t.planRevision||0)||!Array.isArray(t.plan)||!t.plan.length)return;
 const plan=t.plan as PlanStep[];
 // Do not silently bypass a failed/blocked/authorization/external gate, even
 // when another independent step happens to be runnable. This rescue is
 // deliberately narrower than the ordinary run() recovery path.
 if(plan.some(s=>!s||!(["completed","cancelled","pending","in_progress"].includes(s.status))||
    (s.gate&&s.status!=="completed"&&s.status!=="cancelled")))return;
 const steps=plan.flatMap((s,i)=>["pending","in_progress"].includes(s.status)&&!s.gate&&
   (s.dependsOn||[]).every(n=>Number.isSafeInteger(n)&&plan[n-1]?.status==="completed")?
   [`${i+1}. ${formatUserFacingPhaseAuditStep(s.content)}`]:[]);
 if(!steps.length)return;
 const actor=taskConversationUser(t,owner),record=await registeredMatter(store,employee,owner,t);
 if(!actor||!record||record.scope.actorId!==actor)return;
 const scope=await taskMatterScope(store,employee,owner,t,t.chatSource?.session||(record.scope.kind==="dm"?record.scope.dialogId:undefined));
 if(!scope||scopeKey(scope)!==scopeKey(record.scope))return;
 const grant=await historyPublicationGrant(store,employee,owner,actor,record.scope.kind==="dm"?record.scope.dialogId:undefined);
 if(!grant)return;
 const session=await store.session(d.session).catch(()=>undefined);
 if(!session?.asyncCoordinator||session.taskId!==t.id||session.employeeId!==employee||session.ownerId!==owner||session.phaseParent||
   d.seq<=(t.cycleBoundarySeq||0)||d.seq<=(session.checkpointSeq||0))return;
 const row=await modelHistoryMessage(store,d.session,d.seq);
 if(row?.role!=="assistant"||!row.model||row.error||row.calls?.length||!row.text||protocolOnly(row.text))return;
 const proof=digest(["legacy-draft-continuation-v1",employee,owner,actor,grant,record.id,scopeKey(record.scope),
   t.id,t.attentionSeq,t.waiting,t.revision||0,t.planRevision||0,plan,d,t.cycleBoundarySeq||0,session.checkpointSeq||0,digest(row.text)]);
 const reply=CONTINUE_DRAFT+":"+proof;
 return {actor,reply,steps,assist:{...a,title:"继续原任务",quickActions:[{label:CONTINUE_DRAFT,reply,tone:"primary" as const}]}};
}
