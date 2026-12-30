import {createHash} from "node:crypto";
import type {Task,PlanStep,EmployeeProfile} from "./employee";
import type {Store} from "./store";
import {registeredMatter,memberKey,type MatterMember} from "./matters";
import {readRsiMatterGrant,rsiPresentationOrigin,validRsiCadenceRevision,validRsiMatterWork,rsiMatterWorkBinding,RSI_MATTER_GRANT,RSI_MATTER_WORK,type RsiMatterGrant,type RsiMatterWork} from "./rsi-matter";
import {validRsiContext} from "./rsi-scope";
import {currentRsiPlan,contextRsiInterval,rsiPaused,rsiFull,scanOutcome,type RsiLastCheck} from "./rsi";
import {modelHistoryMessage,retiredContext,RETIRED_TASK_HISTORY} from "./retired-task-history";

const active=(t:Task)=>!["done","failed","stopped","cancelled","sealed","deleted"].includes(t.status);
const checkTime=(n:unknown):n is number=>Number.isSafeInteger(n)&&Number(n)>0;
const json=(store:Store,path:string)=>{const field="JSON_EXTRACT(data,'$."+path+"')";return store.db.dialect==="sqlite"?field:"JSON_UNQUOTE("+field+")";};
export type RsiPausedWorkOffer={plan:string;matter:string;task:string;title:string;at:number;token:string};
export type RsiStatus={
  plan:string;matter:string;direction:string;
  state:"waiting_origin"|"checking"|"working"|"waiting_scan"|"paused"|"needs_owner"|"stopped"|"authority_invalid"|"waiting_capacity"|"global_off";
  cadence:{kind:"adaptive"}|{kind:"fixed";minutes:number};
  goalGap?:string;progress?:{acceptance:string;state:string}[];
  nextCheckAt?:number;lastCheck?:RsiLastCheck;focus?:{observation:string;next:string};
  pausedWork?:RsiPausedWorkOffer[];
  controls?:{token:string;pause:boolean;resume:boolean;stop:boolean;supplement:boolean};
};
export function rsiControlToken(plan:Task,g:RsiMatterGrant){
 return createHash("sha256").update(JSON.stringify([g.employee,g.owner,g.plan,g.binding,g.authority,g.handoff?.proof??null,plan.rsi?.control?.revision??0,plan.rsi?.cadence?.revision??0,plan.status,...(plan.rsi?.amendment?[plan.rsi.amendment]:[])])).digest("hex");
}
export async function ownerRsiPresentation(store:Store,e:string,owner:string,t:Task){
 if(t.rsi?.kind!=="plan"||t.creatorId!==owner)return;
 const bound=await readRsiMatterGrant(store,e,owner,t);if(!bound)return;
 if(t.rsi.source==="chat"){
  const c=t.chatSource,source=c&&await modelHistoryMessage(store,c.session,c.seq);
  if(!source||source.role!=="user"||source.actorId!==owner||source.text?.trim()!==t.text||source.group||source.quote||source.notice||source.runtime||source.taskInput)return;
 }
 const h=t.rsi.handoff;
 if(h?.context&&!await validRsiContext(store,e,owner,t))return;
 const matter=bound.grant.handoff?await rsiPresentationOrigin(store,e,owner,bound.grant):bound.matter;
 if(!matter||!await validRsiCadenceRevision(store,e,owner,t,bound.grant))return;
 return {matter,grant:bound.grant};
}
/** A host-gaps pause is recoverable only by an explicit owner request.
 * Do not infer authority from a historical notice or clear a real decision,
 * blocked action, partial acceptance, retired review, or paused delegation. */
export async function rsiPausedWorkOffer(store:Store,e:string,owner:string,t:Task,
    profile?:EmployeeProfile,plan?:Task):Promise<RsiPausedWorkOffer|undefined>{
 const r=t.rsi,h=t.reviewHold;
 if(t.status!=="review_paused"||r?.kind!=="work"||!t.workSession||t.deliveryReviewStatus!=="host_gaps"||
   !h?.repair||h.verifier||h.decision||h.replyTooLong||h.session!==t.workSession||h.revision!==(t.revision||0)||
   (t.planRevision||0)!==(t.revision||0)||!t.reviewFailures||t.reviewFailures.count<3||!t.waiting||
   t.group||t.schedule||t.scheduleTemplateId||t.novaVerify||t.side==="computer"||t.profile==="computer"||
   t.supplementPending||t.settlePreferred||t.pendingActionApproval||t.pendingGitDivergence||t.pendingDeliveryReview||
   t.unverifiedDraftVersion||t.partialOfferVersion||t.partialDelivery||t.approvedPartial||t.interimDelivery||
   t.backgroundWait||t.recovery?.exhausted||Object.keys(t.blockedActions||{}).length||
   t.plan?.some((s:PlanStep)=>["blocked","failed"].includes(s.status)||s.gate&&!["completed","cancelled"].includes(s.status))||
   (r.watch&&r.watch.status!=="passed")||t.waitingAssist?.credential||t.waitingAssist?.kind||
   t.waitingAssist?.browser||t.waitingAssist?.externalUrl||t.waitingAssist?.settingsRoute||
   t.waitingAssist?.fields?.length||t.waitingAssist?.options?.length||t.waitingAssist?.images?.length)return;
 profile??=e==="default"?await store.get<EmployeeProfile|undefined>("employee",undefined):await store.object<EmployeeProfile>("employee",e);
 if(!profile||profile.ownerId!==owner||!profile.rsiEnabled||profile.sleeping||!profile.chatSession||
   !await store.one("SELECT 1 AS ok FROM web_users WHERE id=? AND role IN ('admin','operator') AND disabled=0",owner))return;
 if(!plan){const entry=await store.employeeTask(r.planId);if(entry?.employee===e)plan=entry.task as Task;}
 if(!plan||rsiPaused(plan)||!currentRsiPlan(plan,t,owner,profile.instruction)||
   plan.rsi?.handoff&&plan.rsi.handoff.purpose!=="rsi_regrant"&&!plan.rsi.handoff.releasedVersion)return;
 const release=await ownerRsiPresentation(store,e,owner,plan);
 if(!release||plan.rsi?.authorityInvalid||plan.rsi?.source==="chat"&&plan.chatSource?.session!==profile.chatSession)return;
 const handoff=plan.rsi?.handoff;
 if(handoff?.releasedVersion&&handoff.purpose!=="rsi_regrant"){
   const receipt=await store.object<{proof:string;version:string}>("rsi-handoff-released",plan.id);
   if(receipt?.proof!==handoff.proof||receipt?.version!==handoff.releasedVersion)return;
 }
 const bound=await rsiMatterWorkBinding(store,e,owner,t,plan,profile.instruction,profile.chatSession,profile.chatSession);
 if(!bound||bound.matter.id!==release.matter.id||await store.object(RETIRED_TASK_HISTORY,t.id))return;
 const session=await store.session(t.workSession).catch(()=>undefined),cut=await retiredContext(store,t.workSession);
 if(!session?.asyncCoordinator||cut?.whole)return;
 const at=t.progress?.at(-1)?.at||t.createdAt;
 const last=await store.lastSeq(t.workSession);
 const token=createHash("sha256").update(JSON.stringify(["rsi-paused-work-v1",rsiControlToken(plan,release.grant),bound.work,
   t.id,t.workSession,t.revision||0,t.planRevision||0,t.cycleBoundarySeq||0,t.attentionSeq||0,t.reviewFailures,t.waiting,h,t.plan,at,last,session.checkpointSeq||0,cut?.generation])).digest("hex");
 return {plan:plan.id,matter:release.matter.id,task:t.id,title:t.title||t.text.slice(0,80),at,token};
}
/** Bounded active scheduler rows, not the archive or an inferred matter tree. */
async function currentRsiTasks(store:Store,e:string){
 const rows=await store.all("SELECT id FROM employee_tasks WHERE employee=? AND active=1 AND JSON_EXTRACT(data,'$.rsi.kind') IS NOT NULL",e);
 return [...(await store.matterTasksByIds(rows.map(r=>r.id),["rsi"])).values()].filter(r=>r.employee===e).map(r=>r.task as Task);
}
export async function projectRsiStatus(store:Store,e:string,owner:string,t:Task,profile:EmployeeProfile,writable:boolean,known?:Task[]):Promise<RsiStatus|undefined>{
 if(profile.ownerId!==owner||t.creatorId!==owner)return;
 const release=await ownerRsiPresentation(store,e,owner,t);if(!release)return;
 const {matter,grant}=release,interval=contextRsiInterval(t),r=t.rsi!;
 if(r.source==="chat"&&profile.chatSession!==t.chatSource?.session)return;
 const authorized=!!(await store.one("SELECT 1 AS ok FROM web_users WHERE id=? AND role IN ('admin','operator') AND disabled=0",owner));
 const h=r.handoff,releaseReceipt=h?.releasedVersion&&h.purpose!=="rsi_regrant"?await store.object<{proof:string;version:string}>("rsi-handoff-released",t.id):undefined;
 const releasedValid=!h||h.purpose==="rsi_regrant"||!h.releasedVersion||releaseReceipt?.proof===h.proof&&releaseReceipt?.version===h.releasedVersion;
 const valid=authorized&&releasedValid&&currentRsiPlan(t,t,owner,profile.instruction);
 const tasks=known??await currentRsiTasks(store,e);
 const work=tasks.filter(x=>x.rsi?.planId===t.id&&x.rsi.kind==="work"&&active(x));
 const scan=tasks.find(x=>x.id===t.scheduleStats?.activeRunId&&x.rsi?.planId===t.id&&x.rsi.kind==="scan"&&active(x));
 const origin=!!r.handoff&&r.handoff.purpose!=="rsi_regrant"&&!r.handoff.releasedVersion;
 const needs=[...work,...(scan?[scan]:[])].some(x=>["waiting","approval","review_paused"].includes(x.status));
 let state:RsiStatus["state"];
 if(r.authorityInvalid||active(t)&&!valid)state="authority_invalid";
 else if(!active(t))state="stopped";
 else if(rsiPaused(t))state="paused";
 else if(!profile.rsiEnabled||profile.sleeping)state="global_off";
 else if(origin)state="waiting_origin";
 else if(needs)state="needs_owner";
 else if(scan)state="checking";
 else if(work.length)state="working";
 else if(r.capacityWait||rsiFull(tasks))state="waiting_capacity";
 else state="waiting_scan";
 // Legacy plans have no trusted nextScanAt. A pristine initial schedule is
 // known; other polling deadlines cannot be relabelled as promises.
 const initial=!r.lastScan&&!t.scheduleStats?.totalRuns&&!r.handoff&&t.schedule?.dueAt===t.createdAt?t.createdAt:undefined;
 const due=r.nextScanAt??initial;
 const next=state==="waiting_scan"&&checkTime(due)&&due===t.schedule?.dueAt?due:undefined;
 const check=r.lastCheck, note=r.journal?.at(-1);
 const pausedWork:RsiPausedWorkOffer[]=[];
 if(writable&&state==="needs_owner")for(const w of work.filter(w=>w.status==="review_paused")){
   const entry=await store.employeeTask(w.id);
   if(entry?.employee!==e||!entry.task)continue;
   const offer=await rsiPausedWorkOffer(store,e,owner,entry.task as Task,profile,t);
   if(offer)pausedWork.push(offer);
 }
 const focus=valid&&note&&note.scanId===check?.scanId?{observation:note.observation,next:note.next}:undefined;
 const progress=valid ? work.filter(x=>x.creatorId===owner && !x.group && x.rsi?.objective)
   .sort((a,b)=>(a.rsi?.objective?.priority??2)-(b.rsi?.objective?.priority??2)).map(x=>{
     const {objective,watch,reviewGaps}=x.rsi!;
     const waiting=objective?.dependsOn?.some(id=>work.some(other=>other.id===id));
     const label=["waiting","approval","review_paused"].includes(x.status)?"需要你处理":
       reviewGaps?"验收还有 "+reviewGaps+" 处缺口":watch?.note || (waiting?"等待前置结果":x.status==="running"?"处理中":x.status==="deferred"?"等待恢复":"等待调度");
     return {acceptance:objective!.acceptance,state:label};
   }) : [];
 return {plan:t.id,matter:matter.id,direction:r.handoff?.context?.scopeText??t.text,state,cadence:interval?{kind:"fixed",minutes:interval}:{kind:"adaptive"},
   ...(pausedWork.length&&{pausedWork}),
   ...(valid&&r.focus&&{goalGap:r.focus}),...(progress.length&&{progress}),
   ...(focus&&{focus}),...(next&&{nextCheckAt:next}),...(check&&{lastCheck:check}),
   ...(writable&&valid&&active(t)&&{controls:{token:rsiControlToken(t,grant),pause:!rsiPaused(t),resume:rsiPaused(t)&&!!profile.rsiEnabled,stop:true,supplement:!rsiPaused(t)&&!!profile.rsiEnabled&&!profile.sleeping}})};
}
export async function readMatterRsiStatuses(store:Store,e:string,owner:string,matter:string,profile:EmployeeProfile,writable:boolean){
 if(profile.ownerId!==owner)return [];
 const rows=await store.all("SELECT id FROM objects WHERE kind=? AND "+json(store,"employee")+"=? AND "+json(store,"owner")+"=? AND ("+json(store,"matter")+"=? OR "+json(store,"handoff.matterId")+"=?)",RSI_MATTER_GRANT,e,owner,matter,matter);
 if(!rows.length)return [];
 const actual=await store.matterTasksByIds(rows.map(r=>r.id),["rsi"]),tasks=await currentRsiTasks(store,e),result:RsiStatus[]=[];
 for(const row of [...actual.values()].sort((a,b)=>a.task.createdAt-b.task.createdAt)){
  if(row.employee!==e)continue;
  const status=await projectRsiStatus(store,e,owner,row.task,profile,writable,tasks);
  if(status?.matter===matter)result.push(status);
 }
 // A renewed grant supersedes its historical predecessor in this compact
 // status area. Historic versions and reports remain on the timeline.
 const ongoing=result.filter(s=>s.state!=="stopped"&&s.state!=="authority_invalid");
 return ongoing.length?ongoing:result.slice(-1);
}
/** Persist only real terminal scan observations. The count comes from actual
 * bound work, not the text or a duplicate dispatch key. Called under the
 * same scheduler writer; never adds a model call or an owner chat message. */
export async function recordRsiLastCheck(store:Store,e:string,owner:string|undefined,tasks:Task[]){
 if(!owner)return;
 for(const plan of tasks){
  const r=plan.rsi;
  if(r?.kind!=="plan"||!r.lastScan||r.lastCheck?.scanId===plan.scheduleStats?.latestRunId||!active(plan))continue;
  const scan=tasks.find(t=>t.id===plan.scheduleStats?.latestRunId);
  if(!scan||scan.rsi?.kind!=="scan"||scan.rsi.planId!==plan.id||scan.creatorId!==owner||scan.owner?.token!==owner||
    scan.employeeId!==e||scan.scheduleTemplateId!==plan.id||!["done","failed"].includes(scan.status)||!scan._statsCounted)continue;
  const bound=await readRsiMatterGrant(store,e,owner,plan);if(!bound)continue;
  if(scan.status==="done"){
   const root=scan.workSession&&await store.session(scan.workSession).catch(()=>undefined);
   if(!root||root.taskId!==scan.id||root.rsiGrant!==plan.id||root.employeeId!==e||root.ownerId!==owner||root.phaseRole||root.readOnly)continue;
  }
  const rows=await store.all("SELECT id FROM employee_tasks WHERE employee=? AND "+json(store,"origin")+"=? AND "+json(store,"rsi.planId")+"=?",e,scan.id,plan.id);
  const current=new Map(tasks.filter(t=>t.rsi?.kind==="work"&&t.rsi.planId===plan.id&&t.origin===scan.id).map(t=>[t.id,t]));
  const missing=rows.map(x=>x.id).filter(id=>!current.has(id));
  for(const row of (await store.matterTasksByIds(missing,["rsi-owner"])).values())if(row.employee===e)current.set(row.task.id,row.task);
  const edges=await store.objectsByIds<RsiMatterWork>(RSI_MATTER_WORK,[...current.keys()]);
  let count=0;
  for(const t of current.values()){
   const record=await registeredMatter(store,e,owner,t);
   const m=record&&await store.object<MatterMember>("matter-members:"+e+":"+record.id,memberKey(t));
   if(validRsiMatterWork(edges.get(t.id),record,m,t,bound.grant))count++;
  }
  r.lastCheck={at:r.lastScan,scanId:scan.id,count,outcome:scanOutcome(scan,count>0)};
 }
}
