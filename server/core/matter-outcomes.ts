import {taskNoticeId} from "./task-notice-id";
import {decisionAttentionStamp,type AttentionScope} from "./matter-attention";
// A publication reference belongs to an authorized matter/task edge, never to
// a title, execution chain, or presumed one-to-one chat-message association.
import { createHash } from "node:crypto";
import { RSI_MATTER_GRANT, RSI_MATTER_WORK, hasRsiMatterEdge, readRsiMatterGrant, rsiPresentationOrigin, rsiMatterPublication, validRsiGrant, validRsiMatterWork, type RsiMatterGrant, type RsiMatterWork } from "./rsi-matter";
import {legacyDraftContinuation} from "./legacy-draft-continuation";
import {recoveryQuestionText,recoveryDecision} from "./recovery-decision";
import {partialTaskAssist, type TaskAssist} from "../../shared/task-assist";
import type { Store } from "./store";
import type { Task } from "./employee";
import {effectiveIntent as intent,intentId,validIntent,intentDetail} from "./matter-intent-projection";
import {currentWorkspaceIntent,ownerGrantIntentSlot} from "./bot-active-intents";
import {HistoryCatalog, projectedIntentKeyPattern,projectedArchiveKeyPattern,projectedActivityKeyPattern,type TimelineActivity,type MatterActivity} from "./historical-matters";
import {historyPublicationGrant,taskTagFields,type BotShare} from "./bot-sharing";
import {containsSensitiveEnvelope} from "./review-evidence-store";
import {modelHistoryMessage} from "./retired-task-history";
import { bindMatterReply, taskMatterScope, fitsTask, memberKey, scopeKey, registeredMatter, type MatterRecord, type MatterMember } from "./matters";
import { deliveryOwnerBinding, retiredContext, RETIRED_TASK_HISTORY } from "./retired-task-history";
import { isFinalDeliveryVersionStatus } from "../../shared/delivery-version-history";
import {exactTaskPreview} from "./previews";
import { stepOutputTitle } from "../../shared/step-output.js";
import { plainReportStatementUnits, exactReportStatementUnit } from "../../web/src/markdown.js";
import { isDeliveryStatusOnly } from "../../shared/task-delivery.js";
import {artifactKey,indexBotArtifact,validNativeArtifact,nativeArtifactIdentity,readArtifactCeiling,artifactCursor,readArtifactPointers,artifactIndexing,exactArtifactPointer,artifactNeighborRange,validArtifactKey,nativeArtifactFamilyHead,InvalidArtifactCursor,type NativeArtifactRef,type IndexedArtifactPointer} from "./bot-artifact-index";

import {savedMatterReportFamily,archiveArtifactReportKey,archiveWatermark,archiveIndexing,readArchivePointers,exactArchivePointer,archiveNeighborRange,archiveFamilyFor,historicalStepId,projectArchivePointers,validArchiveArtifactKey,type ArchiveArtifactCard} from "./bot-artifact-archive";

type Kind="step"|"report"|"intent"|"decision"|"clarification";
export type Lane="outcomes"|"intents"|"timeline";
export type AuthenticatedClarification={actor:string;revision:number;text:string;sourceDigest:string;source?:{session:string;seq:number};answerNotice?:string};
type Clarification={actor:string;revision:number;grant:string;dialog?:string;sourceDigest:string;text?:string;source?:{session:string;seq:number};answerNotice?:string};
type EventRef={ kind:Kind; task:string; src:string; at:number; seq:number; member:string; binding?:string; family?:string; older?:string; replaced?:number; privateIntent?:boolean;clarification?:Clarification; rsiGrant?:string };
const digest=(parts:unknown)=>createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const legal=(n:unknown):n is number=>Number.isSafeInteger(n)&&Number(n)>0;
const key=(at:number,seq:number)=>[at,seq].map(n=>String(n).padStart(16,"0")).join(":");
const validKey=(v:string)=>/^\d{16}:\d{16}$/.test(v);
const views=(k:Kind):Lane=>k==="intent"?"intents":"outcomes";
const ordinary=(t:Task)=>!!t.matterId&&!t.group&&!t.silent&&!t.schedule&&!t.scheduleTemplateId&&!t.spawnedFromScheduleTemplateId&&!t.rsi&&!t.novaVerify;
const isActive=(t:Task)=>!["done","failed","cancelled","stopped","sealed","deleted"].includes(t.status);
const text=(v:unknown)=>typeof v==="string"?v.trim():"";
const kindFor=(record:MatterRecord,lane:Lane)=>"matter-feed:"+record.id+":"+lane;
const memberKind=(employee:string,id:string)=>"matter-members:"+employee+":"+id;
// An owner's autonomous results can now live next to ordinary shared updates.
// Select shared rows before LIMIT so private activity cannot displace a public
// result or create an empty "more" page. The shared watermark is frozen until
// another ordinary event actually arrives; owner-only work cannot age it.
const audienceRows=(view:ReadView)=>view.mine?"":" AND JSON_EXTRACT(data,'$.rsiGrant') IS NULL";
async function audienceWater(store:Store,matter:string,view:ReadView){
 const shared=!view.mine?await store.object<number>("matter-shared-water",matter):undefined;
 return Number(shared??await store.object("matter-feed-water",matter))||0;
}

function decision(t:Task) {
 const question=text(t.status==="waiting"?t.waiting:t.status==="approval"?t.approval:"");
 return question&&legal(t.attentionSeq)?{question,src:digest([t.status,t.attentionSeq,t.revision??0,question])}:undefined;
}
type InlineDecision={binding:string;mode:"answer"|"approval";task:{id:string;status:string;attentionSeq?:number;waiting?:string;waitingAssist?:TaskAssist;recoveryOriginalQuestion?:string}};
/** Only presentation fields for this actor's current ordinary question. Credentials,
 * explicit partial acceptance and special file/browser flows stay at their native controls. */
async function inlineDecision(store:Store,employee:string,owner:string,t:Task, q:NonNullable<ReturnType<typeof decision>>, edge:unknown[], grant:string, actor:string):Promise<InlineDecision|undefined>{
 let projectedQuestion=q.question, recoveryOriginalQuestion:string|undefined;
 // Only the exact rare host recovery prompt needs the full task and its
 // current draft source. The ordinary compact feed remains unchanged.
 if(t.status==="waiting"&&recoveryQuestionText(t.waiting)){
  const entry=(await store.employeeTasksByIds([t.id])).get(t.id),full=entry?.task as Task|undefined;
  const offer=entry?.employee===employee&&full&&full.matterId===t.matterId&&decision(full)?.src===q.src
    ?await recoveryDecision(store,employee,owner,full):undefined;
  if(!offer||offer.actor!==actor)return;
  t=offer.task;projectedQuestion=offer.waiting;recoveryOriginalQuestion=offer.originalQuestion;
 }
 const a=t.waitingAssist;
 if(t.unverifiedDraftVersion||t.partialOfferVersion||partialTaskAssist(t)||t.pendingGitDivergence&&t.status!=="approval")return;
 if(t.status==="waiting"&&(t.pendingActionApproval || a&&(
   a.kind && !["choice","form","general"].includes(a.kind)||a.credential||a.browser||a.images?.length||a.settingsRoute||a.externalUrl||
   a.fields?.some(f=>f.type==="code") || containsSensitiveEnvelope(JSON.stringify(a)))))return;
 const task:InlineDecision["task"]={id:t.id,status:t.status,attentionSeq:t.attentionSeq};
 if(t.status==="waiting"){
  task.waiting=projectedQuestion;
  if(recoveryOriginalQuestion)task.recoveryOriginalQuestion=recoveryOriginalQuestion;
  if(a)task.waitingAssist={kind:a.kind,title:a.title,hint:a.hint,multiSelect:a.multiSelect,allowCustom:a.allowCustom,capturedAt:a.capturedAt,reviewDraft:a.reviewDraft,...(recoveryOriginalQuestion&&{recoveryDisplay:a.recoveryDisplay}),
    ...(a.options&&{options:a.options.map(({id,label,value,description,recommended,tone,needsDetail})=>({id,label,value,description,recommended,tone,needsDetail}))}),
    ...(a.fields&&{fields:a.fields.map(({key,label,type,placeholder,description,required,options,defaultValue})=>({key,label,type,placeholder,description,required,options,defaultValue}))}),
    ...(a.quickActions&&{quickActions:a.quickActions.map(({label,reply,tone})=>({label,reply,tone}))})};
 }
 if(t.closeoutDraft){
  // Only the rare persisted old host closeout needs the full plan. Do not
  // pull execution plans or recovery receipts for ordinary decision lists.
  const entry=(await store.employeeTasksByIds([t.id])).get(t.id),full=entry?.task as Task|undefined;
  const rescue=entry?.employee===employee&&full&&full.matterId===t.matterId&&decision(full)?.src===q.src
    ?await legacyDraftContinuation(store,employee,owner,full):undefined;
  if(rescue)task.waitingAssist=rescue.assist;
 }
 // Never trust the presentation payload as a capability. This proof is reconstructed
 // from the actual edge, active actor grant and exact original operation in the writer.
 return {mode:t.status==="approval"?"approval":"answer",task,binding:digest(["matter-decision-v1",edge,grant,q.src,task,
   t.pendingActionApproval??null,t.pendingGitDivergence??null,t.reviewHold??null,t.closeoutDraft??null])};
}
type Step=Record<string,any>;
const stepId=historicalStepId;

async function record(store:Store,employee:string,owner:string,t:Task,kind:Kind,src:string,at:number,family?:string,clarification?:Clarification,notify=true) {
 if(!ordinary(t)||!legal(at)||!Number.isFinite(new Date(at).getTime()))return;
 const matter=await registeredMatter(store,employee,owner,t);if(!matter)return;
 const m=await store.object<MatterMember>(memberKind(employee,matter.id),memberKey(t));
 if(!m||m.taskId!==t.id||m.scopeKey!==scopeKey(matter.scope))return;
 return recordMember(store,employee,t,matter,m,kind,src,at,family,undefined,clarification,notify);
}
// Shared index writer, reached only after ordinary membership or dedicated
// RSI grant/work/owner-recipient validation; never a generic attach operation.
async function recordMember(store:Store,employee:string,t:Task,matter:MatterRecord,m:MatterMember,kind:Kind,src:string,at:number,family?:string,rsiGrant?:string,clarification?:Clarification,notify=true){
 if(!legal(at)||!Number.isFinite(new Date(at).getTime()))return;
 const member=memberKey(t);
 // One concrete host step is a publication on a member incarnation. A later
 // retry after reassignment must not republish it on a different matter. This
 // is not a uniqueness restriction on the originating chat message.
 if(kind==="step"){
   const k=digest([employee,t.id,src]),origin=await store.object<{matter:string;binding?:string}>("matter-step-publication",k);
   if(origin&&(origin.matter!==matter.id||origin.binding!==m.binding))return;
   if(!origin)await store.save("matter-step-publication",k,{matter:matter.id,binding:m.binding});
 }
 const stream=kindFor(matter,views(kind)), edge=digest([employee,matter.id,t.id,m.binding??null,kind,src]);
 // Existing objects PK supplies both the range seek and exact dedupe. The
 // increment is an SQL writer lock, not a process-local clock. Caller holds tx.
 if(await store.object(stream+":source",edge))return;
 await store.run("INSERT OR IGNORE INTO objects(kind,id,data) VALUES(?,?,?)","matter-feed-water",matter.id,"0");
 await store.run("UPDATE objects SET data=data+1 WHERE kind=? AND id=?","matter-feed-water",matter.id);
 if(await store.object(stream+":source",edge))return;
 const seq=Number(await store.object("matter-feed-water",matter.id));if(!legal(seq))throw Error("Invalid matter event sequence");
 if(rsiGrant&&matter.rootTaskId!==rsiGrant){
   await store.run("INSERT OR IGNORE INTO objects(kind,id,data) VALUES(?,?,?)","matter-shared-water",matter.id,String(seq-1));
 }else if(!rsiGrant){
   await store.run("UPDATE objects SET data=? WHERE kind=? AND id=?",String(seq),"matter-shared-water",matter.id);
 }

 const k=key(at,seq),f=family?digest([employee,matter.id,t.id,m.binding??null,kind,family]):undefined;
 const head=f?await store.object<string>(stream+":family",f):undefined;
 const chain=f?"matter-family:"+f:"";
 const next=head&&head>k?await store.one("SELECT id FROM objects WHERE kind=? AND id>? ORDER BY id LIMIT 1",chain,k):undefined;
 const older=next?(await store.one("SELECT id FROM objects WHERE kind=? AND id<? ORDER BY id DESC LIMIT 1",chain,k))?.id:head;
 const event:EventRef={kind,task:t.id,src,at,seq,member,binding:m.binding,...(rsiGrant&&{rsiGrant}),...(f&&{family:f}),...(older&&{older}),...(next&&{replaced:seq}),...(kind==="intent"&&t.deliveryVersions?.at(-1)?.ownerOnly&&{privateIntent:true}),...(clarification&&{clarification})};
 if(older){const prev=await store.object<EventRef>(stream,older);if(prev)await store.save(stream,older,{...prev,replaced:Math.min(prev.replaced??seq,seq)});}
 if(next){const newer=await store.object<EventRef>(stream,next.id);if(newer)await store.save(stream,next.id,{...newer,older:k});}
 await store.save(stream,k,event);await store.save(stream+":source",edge,k);
 if(f){await store.save(chain,k,1);if(!next)await store.save(stream+":family",f,k);}
 // Only actual successful step/report publications enter the Bot-wide
 // ordered index; intent, planning, tool calls and ordinary progress do not.
 if(event.kind==="step"||event.kind==="report")await indexBotArtifact(store,employee,matter,k,event as NativeArtifactRef);
 if(notify)await indexWorkspaceUpdate(store,employee,matter,k,event,!!t.deliveryVersions?.at(-1)?.ownerOnly);

}

type RsiPublicationContext={plan:Task;instruction?:string;recipient:string;ownerSession:string;stillCurrent:()=>boolean};
// At the successful, transactional step publication only, never task progress.
// The RSI path is reached solely from the actual owner-notice append callback.
export async function indexMatterStep(store:Store,e:string,owner:string,t:Task,s:Step,rsi?:RsiPublicationContext){
 const src=stepId(s);if(!src)return;
 if(!rsi){await record(store,e,owner,t,"step",src,s.at,s.revisionFamily);return;}
 if(s.session!==t.workSession||s.runSeq!==t.runSeq||s.cycleBoundarySeq!==t.cycleBoundarySeq)return;
 const bound=await rsiMatterPublication(store,e,owner,t,rsi.plan,rsi.instruction,rsi.recipient,rsi.ownerSession,"step");
 const cut=await retiredContext(store,s.session);
 if(!bound||cut?.whole||cut?.generation!==s.generation||await store.object(RETIRED_TASK_HISTORY,t.id)||!rsi.stillCurrent())return;
 await recordMember(store,e,t,bound.matter,bound.member,"step",src,s.at,s.revisionFamily,bound.grant.plan);
}
/** Only the authenticated input capture boundary may call this. A user
 * clarification is historical, unlike a current model intent. The original
 * reader's grant is required; visibility of a shared report does not disclose
 * another actor's private instruction. */
export async function indexMatterClarification(store:Store,e:string,owner:string,t:Task,c:AuthenticatedClarification){
 if(!ordinary(t))return;
 const matter=await registeredMatter(store,e,owner,t);if(!matter)return;
 const dialog=c.source?.session||matter.scope.dialogId,grant=await historyPublicationGrant(store,e,owner,c.actor,dialog);
 if(!grant)return;
 const visible=c.text.trim(),safe=visible.length<=800&&Array.from(visible).length<=400&&!containsSensitiveEnvelope(visible);
 const value:Clarification={actor:c.actor,revision:c.revision,grant:digest(grant),dialog,sourceDigest:c.sourceDigest,...(safe&&{text:visible}),...(c.source&&{source:c.source}),...(c.answerNotice&&{answerNotice:c.answerNotice})};
 await record(store,e,owner,t,"clarification",digest([c.actor,c.revision,c.sourceDigest,c.source]),Date.now(),undefined,value);
}
// Intent and live question transitions: no transcript scan, no extra LLM. Writes
// that do not touch these small fields perform no index DB work.
export async function indexMatterIntent(store:Store,e:string,owner:string|undefined,t:Task,previous?:Task,options?:{intentOnly?:boolean}){
 if(!ordinary(t)||!isActive(t))return;
 const v=intent(t),q=decision(t),pv=previous&&intent(previous),pq=previous&&decision(previous);
 if(v&&(!pv||intentId(v)!==intentId(pv)||previous?.matterId!==t.matterId))
   await record(store,e,owner??await store.archiveOwnerId(["employees",e])??"",t,"intent",intentId(v),
     previous&&previous.matterId!==t.matterId?Date.now():v.at,undefined,undefined,!options?.intentOnly);
 if(!options?.intentOnly&&q&&(q.src!==pq?.src||previous?.matterId!==t.matterId))
   await record(store,e,owner??await store.archiveOwnerId(["employees",e])??"",t,"decision",q.src,Date.now(),"current");
}
type Published={matter:string;binding?:string;employee:string;task:string;owner:string;family?:string;at:number;summary?:string;summaryForm?:"exact_statement"|"exact_overview";rsiGrant?:string;session:string;generation?:string};
/** Match the *published* membership incarnation, not just the task's current
 * matter. A reassignment (even away and back) cannot reattribute an old report.
 * A legacy snapshot without a release is historical only; this never backfills
 * a release or grants authority to inspect a report. */
export async function matterReportOrigin(store:Store,employee:string,matter:MatterRecord,t:Task,versionId:string) {
 const v=t.deliveryVersions?.at(-1);
 if(!ordinary(t)||t.status!=="done"||!v||v.id!==versionId||v.ownerOnly||!isFinalDeliveryVersionStatus(v.status))return "unbound" as const;
 const release=await store.object<Published>("matter-report-release",versionId);
 if(!release)return "unrecorded" as const;
 const [member,snaps]=await Promise.all([
   store.object<MatterMember>(memberKind(employee,matter.id),memberKey(t)),store.matterReportRefs([versionId])]);
 const snap=snaps.get(versionId);
 if(t.matterId!==matter.id||!fitsTask(matter,employee,matter.scope.ownerId,t)||
    !member||member.taskId!==t.id||member.scopeKey!==scopeKey(matter.scope)||!/^mb[0-9a-f]{32}$/.test(member.binding||"")||
    release.rsiGrant||release.matter!==matter.id||release.binding!==member.binding||release.employee!==employee||release.task!==t.id||
    release.owner!==deliveryOwnerBinding(t.owner?.token)||release.family!==v.revisionFamily||
    !snap||snap.employee!==employee||snap.task!==t.id||snap.owner!==release.owner||snap.groupId||
    snap.session!==release.session||snap.generation!==release.generation||snap.frame!==release.family)
   return "unbound" as const;
 return "same" as const;
}
export async function indexMatterReport(store:Store,e:string,owner:string,t:Task,id:string,publishedAt:number,noticeText:string,rsi?:RsiPublicationContext){
 if((!rsi&&(!ordinary(t)||await hasRsiMatterEdge(store,t.id)))||t.status!=="done")return;
 const v=t.deliveryVersions?.find(v=>v.id===id);if(!v||v.ownerOnly||!isFinalDeliveryVersionStatus(v.status))return;
 const snap=await store.object<any>("delivery-version",id);
 if(!snap||snap.employee!==e||snap.task!==t.id||snap.owner!==deliveryOwnerBinding(t.owner?.token)||snap.group||
   !snap.session||snap.session!==t.workSession||v.revisionFamily&&snap.frame!==v.revisionFamily)return;
 const rsiBound=rsi&&await rsiMatterPublication(store,e,owner,t,rsi.plan,rsi.instruction,rsi.recipient,rsi.ownerSession);
 if(rsi&&!rsiBound)return;
 if(rsiBound){const cut=await retiredContext(store,snap.session);if(cut?.whole||cut?.generation!==snap.generation||await store.object(RETIRED_TASK_HISTORY,t.id))return;}
 const matter=rsiBound?.matter||await registeredMatter(store,e,owner,t);if(!matter)return;
 const m=rsiBound?.member||await store.object<MatterMember>(memberKind(e,matter.id),memberKey(t));
 if(!m||m.taskId!==t.id||(!rsiBound&&m.scopeKey!==scopeKey(matter.scope)))return;
 const grant=rsiBound?.grant.plan;
 const old=await store.object<Published>("matter-report-release",id);
 if(old&&(old.employee!==e||old.task!==t.id||old.owner!==snap.owner||old.matter!==matter.id||old.binding!==m.binding||old.rsiGrant!==grant))return;
 const summary=text(t.summary);
 // The caller has removed ONLY an authenticated deterministic terminal
 // status marker. Require the entire remaining really published answer to
 // match the author's bounded summary. Neither a line/table cell within a
 // paragraph nor a first paragraph with an unknown trailing restriction
 // qualifies. Do not truncate a long claim before a qualification.
 const entire=!old&&!!summary&&noticeText===summary&&summary.length<=800&&
   Array.from(summary).length<=400&&!isDeliveryStatusOnly(summary);
 // A report's complete Markdown statement locator proves only a reading
 // surface, NOT that the surface is a standalone public conclusion.
 // Reuse it only AFTER the stronger whole-publication guard, solely to
 // choose whether the one-line overview can offer an exact citation.
 const whole=entire&&!/[\r\n]/.test(summary)&&
   !!exactReportStatementUnit(plainReportStatementUnits(summary),0,summary);
 const publication=old||{matter:matter.id,binding:m.binding,employee:e,task:t.id,owner:snap.owner,session:snap.session,generation:snap.generation,
   family:v.revisionFamily,at:publishedAt,...(grant&&{rsiGrant:grant}),...(entire&&{summary,summaryForm:whole?"exact_statement" as const:"exact_overview" as const})};
 if(rsi&&!rsi.stillCurrent())return;
 if(!old)await store.save("matter-report-release",id,publication);
 await recordMember(store,e,t,matter,m,"report",id,publication.at,v.revisionFamily,grant);
 return true;
}

export type ReadView={user:string;mine:boolean;writable:boolean;alignment:boolean;share?:BotShare;grant?:string};
type Card={requestStamp?:string;answerNotice?:string;sourceRef?:string;intentKey?:string;intentVersion?:number;decision?:InlineDecision;key:string;at:number;kind:Kind|"history_edge"|"archive_report"|"archive_step"|"activity"|"revision";activity?:MatterActivity;recordOnly?:true;title:string;tag?:string;text?:string;detail?:string;older?:string;newer?:string;previous?:{key:string;at:number;title:string;text?:string};task?:string;sourceTask?:string;stepSource?:string;version?:string;wholeSummary?:true;inspectSummary?:true;current?:boolean;previewUnavailable?:true;urls?:{name:string;url:string}[]};
function publicCard(card:Card){
 if(card.kind!=="intent")return card;
 const {task:_,...safe}=card;return safe;
}
// Do not expose filesystem paths, external URLs or other scopes as attachment links.
const safeFile=(store:Store,url:unknown,e:string,t:string)=>{if(typeof url!=="string")return false;
 const parts=store.files.parseUrl(url)?.parts;return parts?.[0]==="employees"&&parts[1]===e&&parts[2]===t;};
type ProjectionRows={id:string;ref:EventRef}[];
type ProjectionGroup={record:MatterRecord;rows:ProjectionRows;grant?:RsiMatterGrant};
// Batch exact (matter kind, member key) pairs, never retrieve an entire
// matter's unrelated members merely to render a directory.
async function projectionMembers(store:Store,pairs:readonly (readonly [string,string])[]){
 const unique=[...new Map(pairs.map(pair=>[pair[0]+"\0"+pair[1],pair])).values()],out=new Map<string,MatterMember>();
 for(let i=0;i<unique.length;i+=150){
  const part=unique.slice(i,i+150),rows=await store.all("SELECT kind,id,data FROM objects WHERE (kind,id) IN ("+part.map(()=>"(?,?)").join(",")+")",...part.flat());
  for(const row of rows)out.set(row.kind+"\0"+row.id,JSON.parse(row.data));
 }
 return out;
}
// Keep #234's one batched ordinary projection. Read the extra execution
// owner and grant/work edges only for genuinely scoped owner RSI groups.
async function projectionInputs(store:Store,employee:string,groups:ProjectionGroup[],view:ReadView){
 // Only the grant owner may expand a private published event inside the
 // otherwise ordinary matter. Never read private work text for shared views.
 groups=groups.map(g=>({...g,rows:g.rows.filter(x=>!x.ref.rsiGrant||view.mine&&view.user===g.record.scope.ownerId)}));
 const linked=new Map<string,RsiMatterGrant>();
 const candidates=[...new Set(groups.flatMap(g=>g.rows.flatMap(x=>x.ref.rsiGrant&&x.ref.rsiGrant!==g.grant?.plan?[x.ref.rsiGrant]:[])))];
 if(candidates.length){
   const plans=await store.matterTasksByIds(candidates,["rsi"]);
   await Promise.all(candidates.map(async id=>{
     const p=plans.get(id);if(p?.employee!==employee||!p.task.rsi?.handoff)return;
     const g=await readRsiMatterGrant(store,employee,view.user,p.task);
     if(g?.grant.handoff&&await rsiPresentationOrigin(store,employee,view.user,g.grant))linked.set(id,g.grant);
   }));
 }

 const refs=groups.flatMap(g=>g.rows.map(r=>r.ref)),ids=refs.map(r=>r.task);
 const rsiIds=new Set(groups.flatMap(g=>g.rows.filter(({ref:r})=>r.rsiGrant&&(r.rsiGrant===g.grant?.plan||linked.get(r.rsiGrant)?.handoff?.matterId===g.record.id)).map(r=>r.ref.task)));
 const pairs=groups.filter(g=>!g.grant).flatMap(g=>g.rows.map(r=>[memberKind(employee,g.record.id),r.ref.member] as const));
 const tasksRead=async()=>{
  const ordinary=store.matterTasksByIds(ids.filter(id=>!rsiIds.has(id)),refs.filter(r=>!rsiIds.has(r.task)).map(r=>r.kind));
  const scoped=store.matterTasksByIds([...rsiIds],[...refs.filter(r=>rsiIds.has(r.task)).map(r=>r.kind),"rsi-owner"]);
  const [a,b]=await Promise.all([ordinary,scoped]);return new Map([...a,...b]);
 };
 const [tasks,members,retired,releases,snaps,work]=await Promise.all([
  tasksRead(),projectionMembers(store,pairs),store.objectsByIds(RETIRED_TASK_HISTORY,ids),
  store.objectsByIds<Published>("matter-report-release",refs.filter(r=>r.kind==="report").map(r=>r.src)),
  store.matterReportRefs(refs.filter(r=>r.kind==="report").map(r=>r.src)),
  store.objectsByIds<RsiMatterWork>(RSI_MATTER_WORK,[...rsiIds])]);
 const workRecords=await store.objectsByIds<MatterRecord>("matter:"+employee,[...work.values()].map(w=>w.matter));
 const workMembers=await projectionMembers(store,[...work.values()].filter(w=>workRecords.has(w.matter))
   .map(w=>[memberKind(employee,w.matter),w.member] as const));
 const sessions=new Set<string>();for(const {task:t} of tasks.values())for(const s of (t.stepOutputs||[]))if(s.session)sessions.add(s.session);
 for(const p of releases.values())sessions.add(p.session);
 const cuts=await store.objectsByIds<{generation?:string;whole?:boolean}>("retired-session-context",[...sessions]);
 return {tasks,members,retired,releases,snaps,cuts,work,workRecords,workMembers,linked,grants:new Map<string,string|undefined>()};
}
async function project(store:Store,employee:string,record:MatterRecord,view:ReadView,rows:ProjectionRows,full:boolean,timeline=false,grant?:RsiMatterGrant,prepared?:Awaited<ReturnType<typeof projectionInputs>>,intentRecords=false,overview=false) {
 const {tasks,members,retired,releases,snaps,cuts,work,workRecords,workMembers,linked,grants}=prepared||await projectionInputs(store,employee,[{record,rows,grant}],view);
 const out:(Card & {kind:Kind})[]=[];
 for(const {id,ref:r} of rows){
  const got=tasks.get(r.task),t=got?.task as Task|undefined,m=members.get(memberKind(employee,record.id)+"\0"+r.member);
  if(!t||got!.employee!==employee||t.id!==r.task||retired.has(t.id)||t.status==="deleted")continue;
  const candidate=r.rsiGrant?linked.get(r.rsiGrant):undefined;
  const eventGrant=r.rsiGrant===grant?.plan?grant:(candidate?.handoff?.matterId===record.id?candidate:undefined);
  if(eventGrant){
   const w=work.get(r.task),wm=w&&workMembers.get(memberKind(employee,w.matter)+"\0"+w.member);
   if((r.kind!=="report"&&r.kind!=="step")||r.rsiGrant!==eventGrant.plan||!w||w.member!==r.member||w.binding!==r.binding||!validRsiMatterWork(w,workRecords.get(w.matter),wm,t,eventGrant))continue;
  }else if(r.rsiGrant||!ordinary(t)||t.matterId!==record.id||
     !fitsTask(record,employee,record.scope.ownerId,t)||memberKey(t)!==r.member||!m||m.taskId!==t.id||m.binding!==r.binding||
     m.scopeKey!==scopeKey(record.scope))continue;
  const base={key:id,at:r.at,kind:r.kind,...taskTagFields(t,view.share),...(r.older&&{older:r.older})};
  if(intentRecords){
   // A separate read-only historical view, never an assignment or a capability.
   // Match an actual event indexed while the understanding was effective, at the
   // same immutable member incarnation. No unindexed drafts, default titles or fallbacks.
   if(r.kind!=="intent"||!view.alignment||r.rsiGrant||r.privateIntent||t.deliveryVersions?.at(-1)?.ownerOnly)continue;
   const matching=(t.requirementHistory||[]).filter(v=>validIntent(v)&&intentId(v)===r.src&&v.at===r.at);if(matching.length!==1)continue;
   const effective=isActive(t)&&intent(t);if(effective&&intentId(effective)===r.src)continue;
   const v=matching[0];out.push({key:id,kind:"intent",title:v.goal,text:v.acceptance,at:r.at,current:false,...(timeline&&{intentVersion:v.version}),...(full&&{detail:intentDetail(v)})});continue;
  }
  if(r.kind==="step"){
   const found=(t.stepOutputs||[]).filter((s:Step)=>stepId(s)===r.src);if(found.length!==1)continue;
   const s=found[0],c=cuts.get(s.session);if(c?.whole||c?.generation!==s.generation)continue;
   const urls=(s.files||[]).flatMap((f:any)=>safeFile(store,f.url,employee,t.id)?[{name:text(f.name),url:f.url}]:[]);
   const preview=full&&s.preview?await exactTaskPreview(store,employee,t.id,record.scope.ownerId,s.preview):undefined;
   if(preview)urls.push(preview);
   // Only the entire bounded original single statement, never a guessed
   // diff or truncated opening that may omit its qualification.
   const body=text(s.text),whole=timeline&&body.length<=800&&Array.from(body).length<=400&&!/[\r\n]/.test(body)&&!containsSensitiveEnvelope(body);
   out.push({...base,title:stepOutputTitle(s,"已发布产物"),...(whole&&{text:body}),...(full&&{task:t.id,stepSource:r.src,detail:body,urls,...(s.preview&&!preview&&{previewUnavailable:true as const})})});
  }else if(r.kind==="report"){
   const p=releases.get(r.src),s=snaps.get(r.src),v=t.deliveryVersions?.find(v=>v.id===r.src);
   if(!v||!s||!p||v.ownerOnly||!isFinalDeliveryVersionStatus(v.status)||p.task!==t.id||p.employee!==employee||
     p.matter!==record.id||p.rsiGrant!==r.rsiGrant||p.binding!==r.binding||p.owner!==deliveryOwnerBinding(t.owner?.token)||p.at!==r.at||p.family!==v.revisionFamily||
     s.employee!==employee||s.task!==t.id||s.owner!==p.owner||s.groupId||s.session!==p.session||s.generation!==p.generation||
     (p.family&&p.family!==s.frame)||cuts.get(p.session)?.whole||cuts.get(p.session)?.generation!==p.generation)continue;
   out.push({...base,title:"结论报告",task:t.id,version:v.id,...((p.summaryForm==="exact_statement"||p.summaryForm==="exact_overview")&&{text:p.summary}),...(p.summaryForm==="exact_statement"&&{wholeSummary:true as const,...(v.hostAcceptance?.digest&&{inspectSummary:true as const})})});
  }else if(r.kind==="clarification"){
   const c=r.clarification;if(!timeline||!c||c.actor!==view.user||c.text&&digest(c.text.replace(/\r\n?/g,"\n").trim())!==c.sourceDigest)continue;
   // A host-captured answer is retained as an exact historical record, not
   // a second progress milestone on the compact matter rail.
   if(overview&&c.answerNotice)continue;
   const gkey=digest([c.actor,c.dialog]);if(!grants.has(gkey))grants.set(gkey,await historyPublicationGrant(store,employee,record.scope.ownerId,c.actor,c.dialog));
   const grant=grants.get(gkey);if(!grant||digest(grant)!==c.grant)continue;
   let correction:string|undefined;
   if(c.source){
    const row=await modelHistoryMessage(store,c.source.session,c.source.seq);
    if(!row||row.role!=="user"||(row.actorId&&row.actorId!==c.actor)||(row.author&&(row.author.kind!=="user"||row.author.id!==c.actor))||row.actorId!==c.actor&&!(row.author?.kind==="user"&&row.author.id===c.actor)||
       row.privateResultRef||row.retiredContextReceipt||digest(typeof row.text==="string"?row.text.replace(/\r\n?/g,"\n").trim():"")!==c.sourceDigest)continue;
    // Summarize only the authenticated, displayable message. Keep the
    // precise original coordinates and full comments in its exact view.
    const a=row.intentAnnotation;
    if(c.text&&row.taskControlEcho&&a?.taskId===t.id&&Array.isArray(a.notes)&&a.notes.length&&
       a.notes.every(n=>n&&typeof n.comment==="string"&&n.comment&&c.text!.includes(n.comment))){
     correction=a.notes.map(n=>n.comment).join(" · ");
    }
    // Older host-generated reply echoes may predate answerNotice. Quoting
    // alone is not an answer receipt: an authenticated user can quote an
    // old question to add a new requirement. Retain that supplement and
    // explicit intent annotations, even when the original was answered.
    const quote=row.quote;
    if(overview&&!correction&&row.taskControlEcho===true&&quote?.seq&&quote.seq<c.source.seq&&(row.topicTaskId||quote.taskId)===t.id){
     const question=await modelHistoryMessage(store,c.source.session,quote.seq);
     if(question?.role==="assistant"&&question.taskNoticeId&&question.tasks?.length===1&&question.tasks[0].id===t.id&&
       ["waiting","approval"].includes(question.tasks[0].status||"")&&!question.privateResultRef&&!question.retiredContextReceipt)continue;
    }
   }
   out.push({...base,older:undefined,title:correction?"意图批注":"用户补充",...(c.answerNotice&&{answerNotice:c.answerNotice}),...(c.source&&{sourceRef:digest([c.source.session,c.source.seq])}),...(c.text&&{text:correction||c.text}),...(full&&c.text&&{detail:c.text})});
  }else{
   if(!isActive(t)||(!view.mine&&t.deliveryVersions?.at(-1)?.ownerOnly))continue;
   if(r.kind==="intent"){
    // Only versions that were effective AND actually indexed on this exact
    // incarnation are history here. A current pending/malformed/supplemented
    // intent must not revive a predecessor as valid. Old terminal tasks vanish.
    const active=intent(t);if(!view.alignment||!active||(!view.mine&&r.privateIntent))continue;
    const matching=(t.requirementHistory||[]).filter(v=>validIntent(v)&&intentId(v)===r.src&&v.version<=active.version&&v.revision<=active.revision);
    if(matching.length!==1)continue;const v=matching[0];
    const current=intentId(active)===r.src;
    out.push({...base,older:undefined,current,...(timeline&&{intentVersion:v.version}),task:t.id,title:v.goal,text:v.acceptance,...(full&&{detail:intentDetail(v)})});
   }else{
    if(!view.writable||record.scope.actorId!==view.user)continue;
    const scoped=await taskMatterScope(store,employee,record.scope.ownerId,t,t.chatSource?.session||(record.scope.kind==="dm"?record.scope.dialogId:undefined));
    if(!scoped||scopeKey(scoped)!==scopeKey(record.scope))continue;
    const currentGrant=await historyPublicationGrant(store,employee,record.scope.ownerId,view.user,record.scope.kind==="dm"?record.scope.dialogId:undefined);
    const q=decision(t);if(!currentGrant||!q||q.src!==r.src)continue;
    const action=timeline?await inlineDecision(store,employee,record.scope.ownerId,t,q,[employee,record.id,id,r.member,r.binding??null,scopeKey(record.scope),view.user],currentGrant,view.user):undefined;
    out.push({...base,older:undefined,title:"需要你决定",text:action?.task.waiting||q.question,task:t.id,
     requestStamp:decisionAttentionStamp(record.id,t.id,t.status==="approval"?"approval":"input",t.attentionSeq,t.revision,t.pendingActionApproval?.actionId),...(action&&{decision:action})});
   }
  }
 }
 return out;
}
type BotArtifactCard=Omit<Card,"older"|"previous"|"key"> & {
 key:string;nativeKey:string;matter:{id:string;anchor:string;title:string};task:string;taskTitle?:string;current:boolean;older?:string;newer?:string;
};
/** Batch the actual event refs and their existing scoped owner/membership
 * projections. Do not fan out GETs to each matter; the Bot index is a
 * pointer, and never confers authority or supplies report content itself. */
async function projectBotArtifactPointers(store:Store,employee:string,owner:string,view:ReadView,rows:IndexedArtifactPointer[],full=false,exact=false){
 const pairs=rows.map(x=>["matter-feed:"+x.pointer.matter+":outcomes",x.pointer.event] as const);
 const [records,events]=await Promise.all([
  store.objectsByIds<MatterRecord>("matter:"+employee,rows.map(x=>x.pointer.matter)),
  pairs.length?store.all("SELECT kind,id,data FROM objects WHERE (kind,id) IN ("+pairs.map(()=>"(?,?)").join(",")+")",...pairs.flat()):Promise.resolve([])
 ]);
 const byEvent=new Map(events.map(x=>[x.kind+"\0"+x.id,JSON.parse(x.data) as EventRef]));
 const candidates=rows.flatMap(entry=>{
  const p=entry.pointer,record=records.get(p.matter),ref=byEvent.get("matter-feed:"+p.matter+":outcomes\0"+p.event);
  if(!record||record.id!==p.matter||record.scope?.employeeId!==employee||record.scope.ownerId!==owner||record.scope.kind==="group"||
    !ref||!validNativeArtifact(record,p.event,ref)||nativeArtifactIdentity(ref)!==p.identity||ref.kind!==p.kind||ref.family!==p.family)return [];
  // During initial historical backfill the native successor can exist
  // before its global pointer. Never present that known obsolete artifact.
  if(!exact&&ref.replaced&&p.superseded===undefined)return [];
  return [{entry,p,record,ref}];
 });
 const unique=[...new Map(candidates.map(v=>[v.record.id,v.record])).values()];
 const roots=unique.map(r=>r.anchorTaskId||r.rootTaskId);
 const [rootTasks,grantRows,workRows]=await Promise.all([
  store.matterTasksByIds(roots),store.objectsByIds<RsiMatterGrant>(RSI_MATTER_GRANT,roots),store.objectsByIds(RSI_MATTER_WORK,roots)
 ]);
 const [rootMembers,retiredPlans,plans]=await Promise.all([
  projectionMembers(store,unique.flatMap(record=>{
   const anchor=record.anchorTaskId||record.rootTaskId,t=rootTasks.get(anchor);
   return t?.employee===employee?[[memberKind(employee,record.id),memberKey(t.task)] as const]:[];
  })),
  store.objectsByIds(RETIRED_TASK_HISTORY,roots),
  store.matterTasksByIds(view.mine&&view.user===owner?[...grantRows.keys()]:[],["rsi"])
 ]);
 const allowed=new Map<string,{record:MatterRecord;grant?:RsiMatterGrant}>();
 for(const record of unique){
  const anchor=record.anchorTaskId||record.rootTaskId,t=rootTasks.get(anchor),m=t&&rootMembers.get(memberKind(employee,record.id)+"\0"+memberKey(t.task));
  if(!t||t.employee!==employee||t.task.id!==anchor||retiredPlans.has(anchor)||t.task.status==="deleted"||t.task.matterId!==record.id||
     !fitsTask(record,employee,owner,t.task)||!m||m.taskId!==anchor||m.scopeKey!==scopeKey(record.scope))continue;
  const grant=grantRows.get(anchor);
  if(grant||workRows.has(anchor)||t.task.rsi){
   const plan=plans.get(anchor);
   if(view.mine&&view.user===owner&&grant&&plan?.employee===employee&&validRsiGrant(grant,record,m,plan.task,employee,owner))allowed.set(record.id,{record,grant});
  }else if(ordinary(t.task))allowed.set(record.id,{record});
 }
 const groups:ProjectionGroup[]=[...allowed.values()].map(x=>({...x,rows:candidates.filter(v=>v.record.id===x.record.id).map(v=>({id:v.p.event,ref:v.ref}))}));
 const prepared=await projectionInputs(store,employee,groups,view),out:BotArtifactCard[]=[];
 for(const group of groups){
  const projected=await project(store,employee,group.record,view,group.rows,full,true,group.grant,prepared);
  for(const c of projected){
   const found=candidates.find(v=>v.record.id===group.record.id&&v.p.event===c.key);
   if(!found||(c.kind!=="step"&&c.kind!=="report"))continue;
   const {key,older:_,previous:__,...safe}=c;
   out.push({...safe,key:found.entry.key,nativeKey:key,task:found.ref.task,taskTitle:Array.from(text(prepared.tasks.get(found.ref.task)?.task.title)).slice(0,80).join(""),current:!found.ref.replaced,
    matter:{id:group.record.id,anchor:group.record.anchorTaskId||group.record.rootTaskId,title:group.record.title}});
  }
 }
 return out.sort((a,b)=>a.key===b.key?0:a.key>b.key?-1:1);
}
// A meaningful unread index contains only newly and transactionally recorded
// user-visible sources. Backfill/recovery/drafts/progress never manufacture a
// fresh event. Each lane has its own monotonic, private host ordinal; the
// viewer sees only a boolean, and a receipt for an actually rendered head.
export const workspaceUpdateTabs=["intent","artifacts","intentions"] as const;
export type WorkspaceUpdateTab=typeof workspaceUpdateTabs[number];
type UpdatePointer={matter:string;event:string;kind:Kind;identity:string}|{matter:string;task:string;kind:"rsi-intent";identity:string};
const updateStream=(employee:string,tab:WorkspaceUpdateTab,mine:boolean)=>"workspace-update:"+employee+":"+(mine?"owner":"public")+":"+tab;
const updateIdentity=(r:EventRef)=>digest([r.kind,r.task,r.src,r.at,r.seq,r.member,r.binding??null,r.family??null,r.rsiGrant??null,r.privateIntent??false]);
async function indexWorkspaceUpdate(store:Store,e:string,matter:MatterRecord,event:string,r:EventRef,privateLatest:boolean){
 if(r.kind==="clarification"||r.replaced)return;
 const tabs:WorkspaceUpdateTab[]=r.kind==="intent"?["intent","intentions"]:r.kind==="decision"?["intent"]:["intent","artifacts"];
 const audiences=[true,...(!r.rsiGrant&&!r.privateIntent&&(!(r.kind==="intent"||r.kind==="decision")||!privateLatest)?[false]:[])];
 const pointer:UpdatePointer={matter:matter.id,event,kind:r.kind,identity:updateIdentity(r)};
 for(const mine of audiences)for(const tab of tabs)await appendWorkspaceUpdate(store,e,tab,mine,pointer);
}
async function appendWorkspaceUpdate(store:Store,e:string,tab:WorkspaceUpdateTab,mine:boolean,pointer:UpdatePointer){
 const stream=updateStream(e,tab,mine);
 await store.run("INSERT OR IGNORE INTO objects(kind,id,data) VALUES(?,?,?)","workspace-update-water",stream,"0");
 await store.run("UPDATE objects SET data=data+1 WHERE kind=? AND id=?","workspace-update-water",stream);
 const ordinal=Number(await store.object("workspace-update-water",stream));if(!legal(ordinal))throw Error("Invalid workspace update ordinal");
 await store.save(stream,String(ordinal).padStart(16,"0"),pointer);
}
/** Only called for a newly registered, owner-authorized chat grant. It is an
 * actual private current-intention card, not a fabricated outcome event.
 * On reads the exact live active projection still supplies all authority. */
export async function indexWorkspaceRsiIntent(store:Store,e:string,owner:string,t:Task){
 if(t.rsi?.source!=="chat"||t.rsi.kind!=="plan"||!t.chatSource)return;
 const bound=await readRsiMatterGrant(store,e,owner,t);if(!bound)return;
 const matter=bound.grant.handoff?await rsiPresentationOrigin(store,e,owner,bound.grant):bound.matter;
 if(!matter)return;
 const identity=ownerGrantIntentSlot(e,owner,t.id,bound.grant,matter.id);
 await appendWorkspaceUpdate(store,e,"intentions",true,{matter:matter.id,task:t.id,kind:"rsi-intent",identity});
}
type UpdateScope={id:string;stream:string;seen:string};
async function workspaceUpdateScope(store:Store,e:string,owner:string,view:ReadView,tab:WorkspaceUpdateTab):Promise<UpdateScope>{
 // Only this viewer's own current share incarnation participates; another
 // member's private updates or a change to their grant cannot alter it.
 const epoch=view.mine?null:await store.object<string>("bot-history-grant",e+":"+view.user);
 const grant=view.mine?null:view.share?.members.find(m=>m.userId===view.user);
 const id=digest(["workspace-update-v1",e,owner,view.user,view.mine,view.writable,view.grant??null,epoch??null,grant?.access??null,tab]);
 const seen=await store.object<string>("workspace-update-seen",id);
 return {id,stream:updateStream(e,tab,view.mine),seen:typeof seen==="string"&&/^\d{16}$/.test(seen)?seen:"0000000000000000"};
}
type UpdateHead={ordinal:string;receipt:string;matter:string;event:string;kind:Kind;artifact:string;intention?:string};
async function workspaceUpdateHead(store:Store,e:string,owner:string,view:ReadView,tab:WorkspaceUpdateTab,scope:UpdateScope):Promise<UpdateHead|undefined>{
 if(tab==="intentions"&&!view.alignment)return;
 const catalog=new HistoryCatalog(store,{employee:e,owner,user:view.user,mine:view.mine,alignment:view.alignment,share:view.share});
 // New pointers only, indexed PK seek. Do not traverse historical tasks or
 // use a raw global/private sequence as a visible signal. Removed, replaced,
 // terminal and no-longer-authorized candidates cannot keep a badge alive.
 let upper:string|undefined;
 while(true){
  const rows=await store.all("SELECT id,data FROM objects WHERE kind=? AND id>?"+(upper?" AND id<?":"")+" ORDER BY id DESC LIMIT 32",scope.stream,scope.seen,...(upper?[upper]:[]));
  for(const row of rows){
   const p=JSON.parse(row.data) as UpdatePointer;
   if(!p)continue;
   if(p.kind==="rsi-intent"){
    if(tab!=="intentions"||!view.mine||view.user!==owner||typeof p.task!=="string")continue;
    const current=await currentWorkspaceIntent(store,e,owner,view,p.task);
    if(current?.matter.id!==p.matter||current.slot!==p.identity)continue;
    return {ordinal:row.id,receipt:digest([scope.id,row.id,p.matter,p.task,p.identity]),matter:p.matter,event:current.key,kind:"intent",artifact:"",intention:current.key};
   }
   if(!validKey(p.event)||!["step","report","intent","decision"].includes(p.kind))continue;
   const record=await store.object<MatterRecord>("matter:"+e,p.matter);
   if(!record||record.id!==p.matter||record.scope.employeeId!==e||record.scope.ownerId!==owner||record.scope.kind==="group")continue;
   const r=await store.object<EventRef>(kindFor(record,views(p.kind)),p.event);
   if(!r||r.kind!==p.kind||r.replaced||p.identity!==updateIdentity(r)||!view.mine&&(r.privateIntent||r.rsiGrant))continue;
   let intention:string|undefined;
   if(r.kind==="intent"){
    // Same lightweight current-only accepted source and final fence as the
    // standalone intentions view, never complete requirement history.
    const current=await currentWorkspaceIntent(store,e,owner,view,r.task);
    intention=Buffer.from(r.task).toString("base64url")+"."+digest([e,r.task,scopeKey(record.scope),r.binding??null,r.src]);
    if(current?.matter.id!==record.id||current.key!==intention)continue;
   }else{
    if(!await catalog.exact(record.id))continue;
    let grant:RsiMatterGrant|undefined;
    // A dedicated RSI root needs its validated grant. For an ordinary
    // matter with private linked work, project() validates the referenced
    // exact linked grant/origin/work binding itself; the anchor is NOT a plan.
    if(r.rsiGrant&&record.rootTaskId===r.rsiGrant){
     const got=(await store.matterTasksByIds([record.anchorTaskId||record.rootTaskId],["rsi"])).get(record.anchorTaskId||record.rootTaskId);
     const bound=view.mine&&view.user===owner&&got?.employee===e?await readRsiMatterGrant(store,e,owner,got.task):undefined;
     if(bound?.matter.id!==record.id||bound.grant.plan!==r.rsiGrant)continue;
     grant=bound.grant;
    }
    if(!(await project(store,e,record,view,[{id:p.event,ref:r}],false,true,grant))[0])continue;
   }
   return {ordinal:row.id,receipt:digest([scope.id,row.id,p.matter,p.event,p.identity]),matter:p.matter,event:p.event,
    kind:p.kind,artifact:artifactKey(p.matter,p.event),...(intention&&{intention})};
  }
  if(rows.length<32)return;
  upper=rows.at(-1)!.id;
 }
}
export async function workspaceUpdateState(store:Store,e:string,owner:string,view:ReadView){
 const tabs={intent:false,artifacts:false,intentions:false};
 for(const tab of workspaceUpdateTabs){const scope=await workspaceUpdateScope(store,e,owner,view,tab);tabs[tab]=!!await workspaceUpdateHead(store,e,owner,view,tab,scope);}
 return {tabs};
}
type PresentedUpdate={matter:string;key:string};
/** Supply a receipt ONLY if the returned page actually includes the current
 * authorized indexed head, not merely because a tab has been selected. */
export async function pendingWorkspaceUpdate(store:Store,e:string,owner:string,view:ReadView,tab:WorkspaceUpdateTab){
 const scope=await workspaceUpdateScope(store,e,owner,view,tab);
 return workspaceUpdateHead(store,e,owner,view,tab,scope);
}
export function presentedWorkspaceUpdateReceipt(head:UpdateHead|undefined,tab:WorkspaceUpdateTab,presented:PresentedUpdate[]){
 if(!head)return;
 const target=tab==="intent"?head.event:tab==="artifacts"?head.artifact:head.intention;
 if(target&&presented.some(p=>p.matter===head.matter&&p.key===target))return head.receipt;
}
export async function workspaceUpdateReceipt(store:Store,e:string,owner:string,view:ReadView,tab:WorkspaceUpdateTab,presented:PresentedUpdate[]){
 if(!presented.length)return;
 return presentedWorkspaceUpdateReceipt(await pendingWorkspaceUpdate(store,e,owner,view,tab),tab,presented);
}
/** The authenticated caller owns only its own read watermark. The route
 * validates the live grant and stores this in the same transaction. A newer
 * concurrent publication is not consumed by an old rendered receipt. */
export async function acknowledgeWorkspaceUpdate(store:Store,e:string,owner:string,view:ReadView,tab:WorkspaceUpdateTab,receipt:string){
 const scope=await workspaceUpdateScope(store,e,owner,view,tab),head=await workspaceUpdateHead(store,e,owner,view,tab,scope);
 if(!head||head.receipt!==receipt)return false;
 await store.save("workspace-update-seen",scope.id,head.ordinal);
 return true;
}

export async function readBotArtifactFeed(store:Store,employee:string,owner:string,view:ReadView,limit:number,before?:string,exact?:string,matter?:string){
 const shared=!view.mine,canArchive=view.mine&&view.user===owner;
 const archiveCatalog=canArchive?new HistoryCatalog(store,{employee,owner,user:view.user,mine:true}):undefined;
 let archiveAnchor:string|undefined,nativeFocus=matter;
 if(matter?.startsWith("old.")){
  const entry=await archiveCatalog?.exact(matter);if(!entry)return;
  archiveAnchor=entry.anchor;nativeFocus=undefined;
 }else if(matter){
  const record=await store.object<MatterRecord>("matter:"+employee,matter);
  if(!record||record.id!==matter||record.scope.employeeId!==employee||record.scope.ownerId!==owner||record.scope.kind==="group")return;
  const root=record.anchorTaskId||record.rootTaskId,stored=(await store.matterTasksByIds([root])).get(root),t=stored?.employee===employee?stored.task as Task:undefined;
  // Focused lookup must not become an existence oracle for an inaccessible
  // owner grant, even when the authorized artifact set is empty. Inspect
  // minimal root metadata before any dedicated owner-grant content.
  if(!t||t.id!==root||t.status==="deleted"||await store.object(RETIRED_TASK_HISTORY,root)||
    (await registeredMatter(store,employee,owner,t))?.id!==matter)return;
  if(t.rsi||await hasRsiMatterEdge(store,root)){
   if(shared||view.user!==owner)return;
   const full=await store.employeeTask(root);
   if(full?.employee!==employee||(await readRsiMatterGrant(store,employee,owner,full.task))?.matter.id!==matter)return;
  }else if(!ordinary(t))return;
  else archiveAnchor=canArchive?root:undefined;
 }
 const scope=digest([employee,owner,view.user,view.mine,view.writable,view.mine?null:view.share,view.grant??null,matter??null,"bot-artifact-feed-v2"]);
 async function visibleNativeHead(family:string|undefined,water=Infinity){
  if(!family)return;
  const head=await nativeArtifactFamilyHead(store,employee,family,shared);
  if(!head)return;
  const belongs=(p:IndexedArtifactPointer)=>p.pointer.ordinal<=water&&(!p.pointer.superseded||p.pointer.superseded>water);
  if(belongs(head))return (await projectBotArtifactPointers(store,employee,owner,view,[head],false,true))[0]?head:undefined;
  // A newer publication after this cursor must not resurrect a previously
  // hidden archive family beside the native head that belonged to its page.
  let tail=head.key;
  for(;;){
   const p=await artifactNeighborRange(store,employee,head,"older",tail,shared);
   const eligible=p.refs.find(belongs);
   if(eligible)return (await projectBotArtifactPointers(store,employee,owner,view,[eligible],false,true))[0]?eligible:undefined;
   if(!p.more||p.frontier===tail)return;tail=p.frontier;
  }
 }
 // Original historic versions do not get a second position once a real
 // native publication in the exact same frame is present.
 async function archiveNeighbor(family:string|undefined,direction:"older"|"newer",initial:string,nativeFamily?:string){
  if(!canArchive||!family)return;
  let tail=initial;
  for(;;){
   const p=await archiveNeighborRange(store,employee,family,direction,tail);
   const visible=(await projectArchivePointers(store,employee,owner,p.refs)).filter(x=>!x.sourceReleased&&(!nativeFamily||x.nativeFamily===nativeFamily));
   if(visible.length)return visible[0].card.key;
   if(!p.more||p.frontier===tail)return;tail=p.frontier;
  }
 }
 // Both indices use the same stable time/tie key; choose the nearest
 // currently authorized neighbor from either side, never a head from the
 // opposite direction. Native publications remain the canonical main slot.
 const closest=(a:string|undefined,b:string|undefined,direction:"older"|"newer")=>a&&b?(direction==="older"?(a>b?a:b):(a<b?a:b)):a||b;
 async function nativeNeighbor(entry:IndexedArtifactPointer|undefined,direction:"older"|"newer",initial:string,exclude?:{task:string;kind:string;src:string}){
  if(!entry?.pointer.family)return;
  let tail=initial;
  for(;;){
   const p=await artifactNeighborRange(store,employee,entry,direction,tail,shared);
   let refs=p.refs;
   // A saved archive may later have the exact same source published.
   // That alias remains a readable original link, not a second revision.
   if(exclude){
    const kept:IndexedArtifactPointer[]=[];
    for(const v of refs){
     const r=await store.object<EventRef>("matter-feed:"+v.pointer.matter+":outcomes",v.pointer.event);
     if(!r||r.task!==exclude.task||r.kind!==exclude.kind||r.src!==exclude.src)kept.push(v);
    }
    refs=kept;
   }
   const visible=await projectBotArtifactPointers(store,employee,owner,view,refs,false,true),first=direction==="older"?visible[0]:visible.at(-1);
   if(first)return first.key;
   if(!p.more||p.frontier===tail)return;tail=p.frontier;
  }
 }
 if(exact&&validArchiveArtifactKey(exact)){
  if(!canArchive)return;
  const ptr=await exactArchivePointer(store,employee,exact);
  if(!ptr){
   // A final may be durably saved after the old archive migration and
   // before (or without) publication. Resolve only its exact task sequence,
   // frozen save witness and same currently accessible native family. No
   // index mutation, no new list position, no guessed cross-task history.
   if(matter?.startsWith("old."))return;
   const taskId=(await store.one("SELECT id FROM employee_tasks WHERE employee=? AND seq=?",employee,Number(exact.slice(17,33))))?.id;
   const got=taskId&&(await store.matterTasksByIds([taskId],["report"])).get(taskId);
   const target=got&&got.employee===employee?got.task as Task:undefined;
   if(!target?.matterId||matter&&target.matterId!==matter)return;
   const live=await savedMatterReportFamily(store,employee,owner,target.matterId,taskId,{around:exact,exact});
   if(!live?.exact)return;
   const head=await nativeArtifactFamilyHead(store,employee,live.nativeFamily,false);
   if(!head)return;
   const [oldNative,newNative]=await Promise.all([nativeNeighbor(head,"older",exact),nativeNeighbor(head,"newer",exact)]);
   if(!oldNative&&!newNative)return; // must be a real accessible publication family
   const card=live.exact;
   for(const direction of ["older","newer"] as const){
    const archive=await archiveNeighbor(live.archiveFamily,direction,exact,live.nativeFamily);
    const native=direction==="older"?oldNative:newNative;
    const saved=live.cards.find(x=>direction==="older"?x.key<exact:x.key>exact)?.key;
    const near=closest(closest(archive,native,direction),saved,direction);if(near)card[direction]=near;
   }
   return {card};
  }
  if(matter&&ptr.pointer.anchor!==archiveAnchor)return;
  const p=(await projectArchivePointers(store,employee,owner,[ptr],true))[0];
  if(!p||matter&&p.card.matter.id!==matter)return;
  const card=p.card,head=p.nativeFamily?await nativeArtifactFamilyHead(store,employee,p.nativeFamily,false):undefined;
  const visibleHead=await visibleNativeHead(p.nativeFamily);
  card.current=!visibleHead&&!ptr.pointer.superseded&&!p.sourceReleased;
  const live=visibleHead&&p.nativeFamily&&card.kind==="report"&&card.version&&!card.matter.id.startsWith("old.")?
    await savedMatterReportFamily(store,employee,owner,card.matter.id,card.task,{around:exact,version:card.version,nativeFamily:p.nativeFamily}):undefined;
  for(const direction of ["older","newer"] as const){
   const [archive,native]=await Promise.all([
    archiveNeighbor(ptr.pointer.family,direction,exact),
    nativeNeighbor(head,direction,exact,p.sourceReleased?{task:ptr.pointer.task,kind:ptr.pointer.kind,src:ptr.pointer.src}:undefined)
   ]);
   const saved=live?.cards.find(x=>direction==="older"?x.key<exact:x.key>exact)?.key;
   const near=closest(closest(archive,native,direction),saved,direction);if(near)card[direction]=near;
  }
  return {card};
 }
 if(exact){
  if(!validArtifactKey(exact))throw new InvalidArtifactCursor();
  if(matter?.startsWith("old."))return;
  const ptr=await exactArtifactPointer(store,employee,exact,shared);if(!ptr||matter&&ptr.pointer.matter!==matter)return;
  const card=(await projectBotArtifactPointers(store,employee,owner,view,[ptr],true,true))[0];if(!card)return;
  let family:string|undefined,live:Awaited<ReturnType<typeof savedMatterReportFamily>>;
  if(canArchive&&ptr.pointer.family&&archiveCatalog){
   const ref=await store.object<EventRef>("matter-feed:"+ptr.pointer.matter+":outcomes",ptr.pointer.event);
   if(ref){
    const got=(await store.matterTasksByIds([ref.task],[ref.kind])).get(ref.task),t=got?.employee===employee?got.task:undefined;
    const s=await archiveCatalog.archiveArtifactScope(ref.task);
    const source=ref.kind==="report"?t?.deliveryVersions?.find((v:any)=>v.id===ref.src):t?.stepOutputs?.find((v:any)=>stepId(v)===ref.src);
    if(s&&source?.revisionFamily&&ref.family===digest([employee,ptr.pointer.matter,ref.task,s.binding??null,ref.kind,source.revisionFamily])){
     family=archiveFamilyFor(employee,ref.task,s,ref.kind as "step"|"report",source.revisionFamily);
     if(ref.kind==="report"&&ref.family)live=await savedMatterReportFamily(store,employee,owner,ptr.pointer.matter,ref.task,{around:exact,nativeFamily:ref.family});
    }
   }
  }
  for(const direction of ["older","newer"] as const){
   const [archive,native]=await Promise.all([
    archiveNeighbor(family,direction,exact,ptr.pointer.family),
    nativeNeighbor(ptr,direction,exact)
   ]);
   const saved=live?.cards.find(x=>direction==="older"?x.key<exact:x.key>exact)?.key;
   const near=closest(closest(archive,native,direction),saved,direction);if(near)card[direction]=near;
  }
  return {card};
 }
 const aWater=canArchive?await archiveWatermark(store,employee):0;
 const page=await readArtifactCeiling(store,employee,scope,before,shared,aWater),size=Math.max(16,Math.min(64,limit+1));
 // Both streams use the same lexical time/tie key and cursor tail. Read
 // only enough authorized heads from each to merge; never crawl matters.
 const native:BotArtifactCard[]=[],archives:ArchiveArtifactCard[]=[];
 if(!matter?.startsWith("old.")){
  let tail=page.tail;
  for(;;){
   const p=await readArtifactPointers(store,employee,nativeFocus,tail,size,page.water,shared);
   native.push(...await projectBotArtifactPointers(store,employee,owner,view,p.valid));
   if(native.length>limit||!p.more||p.frontier===tail)break;tail=p.frontier;
  }
 }
 if(canArchive&&page.archiveWater){
  let tail=page.tail;
  for(;;){
   const p=await readArchivePointers(store,employee,archiveAnchor,tail,size,page.archiveWater);
   for(const x of await projectArchivePointers(store,employee,owner,p.refs)){
    if(matter&&x.card.matter.id!==matter||x.sourceReleased||await visibleNativeHead(x.nativeFamily,page.water))continue;
    archives.push(x.card);
   }
   if(archives.length>limit||!p.more||p.frontier===tail)break;tail=p.frontier;
  }
 }
 const cards=[...native,...archives].sort((a,b)=>a.key===b.key?0:a.key>b.key?-1:1),more=cards.length>limit;
 cards.length=Math.min(cards.length,limit);
 return {cards,hasMore:more,indexing:await artifactIndexing(store)||canArchive&&await archiveIndexing(store),...(more&&{before:await artifactCursor(store,{scope,water:page.water,archiveWater:page.archiveWater,tail:cards.at(-1)!.key})})};
}
export async function matterDirectoryProgress(store:Store,employee:string,owner:string,view:ReadView,dialog:string|undefined,entries:{id:string;anchor:string;historical?:boolean}[]){
 const allowed=[...new Map(entries.filter(e=>!e.historical&&/^mt[0-9a-f]{32}$/.test(e.id)).map(e=>[e.id,e])).values()].slice(0,31);
 const records=await store.objectsByIds<MatterRecord>("matter:"+employee,allowed.map(e=>e.id));
 const actual=allowed.flatMap(e=>{const record=records.get(e.id);return record?.id===e.id&&record.scope?.employeeId===employee&&record.scope.ownerId===owner&&(record.anchorTaskId||record.rootTaskId)===e.anchor?[record]:[];});
 const roots=actual.map(record=>record.anchorTaskId||record.rootTaskId);
 const [rootTasks,grantEdges]=await Promise.all([
  store.matterTasksByIds(roots),
  view.mine&&view.user===owner?store.objectsByIds<RsiMatterGrant>(RSI_MATTER_GRANT,roots):Promise.resolve(new Map<string,RsiMatterGrant>())
 ]);
 // Need the actual grant text/owner only when an already-authorized native
 // owner plan has a dedicated persisted edge. No per-matter transcript reads.
 const planIds=roots.filter(id=>rootTasks.get(id)?.task.rsi?.kind==="plan"&&grantEdges.has(id));
 const [plans,retiredPlans,planMembers]=await Promise.all([
  store.matterTasksByIds(planIds,["rsi"]),store.objectsByIds(RETIRED_TASK_HISTORY,planIds),
  projectionMembers(store,actual.flatMap(record=>{const g=grantEdges.get(record.anchorTaskId||record.rootTaskId);
    return g&&planIds.includes(g.plan)?[[memberKind(employee,record.id),g.member] as const]:[];}))
 ]);
 const directoryGrants=new Map<string,RsiMatterGrant>();
 for(const record of actual){
  const id=record.anchorTaskId||record.rootTaskId,g=grantEdges.get(id),p=plans.get(id);
  const m=g&&planMembers.get(memberKind(employee,record.id)+"\0"+g.member);
  if(g&&p?.employee===employee&&!retiredPlans.has(id)&&validRsiGrant(g,record,m,p.task,employee,owner))directoryGrants.set(record.id,g);
 }
 const streams=actual.flatMap(record=>[kindFor(record,"outcomes"),...(view.alignment&&!directoryGrants.has(record.id)?[kindFor(record,"intents")]:[])]);
 const rows=streams.length?await store.all(streams.map((_,i)=>"SELECT * FROM (SELECT kind,id,data FROM objects WHERE kind=?"+audienceRows(view)+" ORDER BY id DESC LIMIT 8) AS r"+i).join(" UNION ALL "),...streams):[];
 const byStream=new Map<string,ProjectionRows>();
 for(const row of rows){const r=JSON.parse(row.data) as EventRef;if(r.kind!=="intent"&&r.replaced)continue;
  const bucket=byStream.get(row.kind)||[];bucket.push({id:row.id,ref:r});byStream.set(row.kind,bucket);}
 const groups=actual.map(record=>({record,grant:directoryGrants.get(record.id),rows:[...(byStream.get(kindFor(record,"outcomes"))||[]),...(byStream.get(kindFor(record,"intents"))||[]) ]}));
 const prepared=await projectionInputs(store,employee,groups,view);
 const result=new Map<string,{createdAt?:number;canReply:boolean;recent?:{key:string;at:number;kind:Kind;title:string;text?:string}}>();
 for(const {record,rows,grant} of groups){
  const cards=(await project(store,employee,record,view,rows,false,true,grant,prepared)).filter(c=>c.kind!=="intent"||c.current).sort(newestFirst);
  const recent=cards[0],anchor=record.anchorTaskId||record.rootTaskId,root=rootTasks.get(anchor);
  // Whole already-authenticated short publication/clarification, never a
  // partial claim or private task summary. Long/compound statements use a
  // neutral meaningful event description in the UI; originals remain exact.
  const short=recent?.text&&Array.from(recent.text).length<=70&&!/[\r\n]/.test(recent.text)?recent.text:undefined;
  result.set(record.id,{...(legal(record.createdAt)&&{createdAt:record.createdAt}),
   canReply:Boolean(root?.employee===employee&&root.task.matterId===record.id&&view.writable&&view.grant&&dialog&&record.scope.kind==="dm"&&record.scope.dialogId===dialog&&record.scope.actorId===view.user&&
     (!grant&&!grantEdges.has(anchor)&&ordinary(root.task)||grant&&view.mine&&grant.source==="chat"&&!grant.handoff&&!["done","failed","cancelled","sealed","deleted"].includes(root.task.status))),
   ...(recent&&{recent:{key:recent.key,at:recent.at,kind:recent.kind,title:recent.title,...(short&&{text:short})}})});
 }
 return result;
}
const newestFirst=(a:{key:string},b:{key:string})=>a.key===b.key?0:a.key>b.key?-1:1;
export class MatterTimelineChanged extends Error {}
const timelineKey=(v:string)=>validKey(v)||projectedIntentKeyPattern.test(v)||projectedArchiveKeyPattern.test(v);
// A saved-but-unpublished newer candidate must not replace the last
// published report. Match the newest actual indexed release of this
// execution and never attach a report older than its latest completion.
async function foldedActivityReports(store:Store,e:string,matter:MatterRecord,view:ReadView,rows:TimelineActivity[],ceiling:number,grant?:RsiMatterGrant){
 const eligible=rows.filter(r=>["done","completed"].includes(r.activity.status)&&r.activity.at!==undefined),result=new Map<string,string>();
 if(!eligible.length)return result;
 const tasks=await store.matterTasksByIds(eligible.map(r=>r.activity.task),["report"]);
 const candidates=eligible.flatMap(r=>{
  const task=tasks.get(r.activity.task);if(task?.employee!==e)return [];
  return (task.task.deliveryVersions||[]).filter((v:NonNullable<Task["deliveryVersions"]>[number])=>v.id&&!v.ownerOnly&&isFinalDeliveryVersionStatus(v.status)).map((v:NonNullable<Task["deliveryVersions"]>[number])=>({r,version:v.id}));
 });
 const releases=await store.objectsByIds<Published>("matter-report-release",candidates.map(r=>r.version)),stream=kindFor(matter,"outcomes");
 const edges=candidates.flatMap(({r,version})=>{const release=releases.get(version);return release&&release.matter===matter.id&&release.employee===e&&release.task===r.activity.task&&release.at>=r.activity.at!
  ?[{r,edge:digest([e,matter.id,r.activity.task,release.binding??null,"report",version])}]:[];});
 const indexes=await store.objectsByIds<string>(stream+":source",edges.map(r=>r.edge));
 const refs=await store.objectsByIds<EventRef>(stream,[...indexes.values()]);
 const latest=new Map<string,{key:string;ref:EventRef}>();
 for(const {r,edge} of edges){const key=indexes.get(edge),ref=key&&refs.get(key);
  if(!key||!ref||ref.kind!=="report"||ref.seq>ceiling||ref.replaced&&ref.replaced<=ceiling)continue;
  const prior=latest.get(r.key);if(!prior||key>prior.key)latest.set(r.key,{key,ref});
 }
 const visible=await project(store,e,matter,view,[...latest.values()].map(({key,ref})=>({id:key,ref})),false,true,grant);
 const authorized=new Set(visible.map(c=>c.key));
 for(const [id,{key}] of latest)if(authorized.has(key))result.set(id,key);
 return result;
}
// A second exact locator is needed only for a saved original indexed by
// the existing owner-only artifact archive. It is deliberately not a page
// cursor, and its live matter/owner/member permission is rechecked by the
// same artifact source projector before a card is returned.
function matterRevisionKey(matterId:string,k?:string){
 if(!k)return;
 if(validArtifactKey(k)&&k.endsWith(":"+matterId))return k.slice(0,33);
 if(validArchiveArtifactKey(k))return k;
}
function applyMatterNeighbors(card:Card,matterId:string,source:{older?:string;newer?:string}){
 delete card.older;delete card.newer;
 const older=matterRevisionKey(matterId,source.older),newer=matterRevisionKey(matterId,source.newer);
 if(older)card.older=older;if(newer)card.newer=newer;
}
async function exactMatterArtifact(store:Store,e:string,owner:string,view:ReadView,matterId:string,k:string){
 const result=await readBotArtifactFeed(store,e,owner,view,1,undefined,k,matterId);
 return result&&"card" in result?result.card:undefined;
}
/** Merge genuine accessible neighbors using the SAME stable global key
 * comparison as the artifact resolver, then emit exact per-matter keys. */
function mergeMatterNeighbors(card:Card,matterId:string,origin:string,keys:(string|undefined)[]){
 const global=(k?:string)=>!k?undefined:validArchiveArtifactKey(k)||validArtifactKey(k)?k:validKey(k)?artifactKey(matterId,k):undefined;
 const center=global(origin);if(!center)return;
 for(const k of keys){
  const candidate=global(k),local=candidate&&matterRevisionKey(matterId,candidate);
  if(!candidate||!local||candidate===center)continue;
  const dir=candidate<center?"older":"newer",old=global(card[dir]);
  if(!old||(dir==="older"?candidate>old:candidate<old))card[dir]=local;
 }
}
async function currentNativeReportFamily(store:Store,e:string,matter:MatterRecord,view:ReadView,family:string){
 const stream=kindFor(matter,"outcomes"),head=await store.object<string>(stream+":family",family);
 const r=head&&await store.object<EventRef>(stream,head);
 if(!head||!r||r.family!==family||r.kind!=="report")return;
 if((await project(store,e,matter,view,[{id:head,ref:r}],false,true))[0])return r;
 // A pruned head does not invalidate another still-authorized genuine
 // release in the same incarnation (e.g. an old exact timeline cursor).
 const older=await nativeMatterNeighbor(store,e,matter,view,r,head,"older");
 return older?await store.object<EventRef>(stream,older.key):undefined;
}
async function indexedMatterArchiveNeighbor(store:Store,e:string,owner:string,family:string,nativeFamily:string,direction:"older"|"newer",origin:string){
 let tail=origin;
 for(;;){
  const p=await archiveNeighborRange(store,e,family,direction,tail);
  const visible=(await projectArchivePointers(store,e,owner,p.refs)).filter(x=>!x.sourceReleased&&x.nativeFamily===nativeFamily);
  if(visible[0])return visible[0].card.key;
  if(!p.more||p.frontier===tail)return;tail=p.frontier;
 }
}
async function nativeMatterNeighbor(store:Store,e:string,matter:MatterRecord,view:ReadView,head:EventRef,k:string,direction:"older"|"newer",grant?:RsiMatterGrant,water=Infinity){
 if(!head.family)return;
 const stream=kindFor(matter,"outcomes"),chain="matter-family:"+head.family,older=direction==="older";
 let first=true,tail=validArchiveArtifactKey(k)?k.slice(0,33):k;
 for(;;){
  // Full native and archive global locators share the same ordering.
  // On an identical time/sequence prefix 'archive' sorts before 'mt'.
  const inclusive=first&&!older&&validArchiveArtifactKey(k);first=false;
  const rows=await store.all("SELECT id FROM objects WHERE kind=? AND id"+(older?"<? ORDER BY id DESC":inclusive?">=? ORDER BY id ASC":">? ORDER BY id ASC")+" LIMIT 16",chain,tail);
  const refs=await store.objectsByIds<EventRef>(stream,rows.map(r=>r.id));
  const eligible=rows.flatMap(row=>{const r=refs.get(row.id);return r&&r.family===head.family&&r.kind===head.kind&&r.task===head.task&&r.member===head.member&&r.binding===head.binding&&r.rsiGrant===head.rsiGrant&&r.seq<=water?[{id:row.id,ref:r}]:[];});
  const cards=await project(store,e,matter,view,eligible,false,true,grant);
  if(cards[0])return cards[0];
  if(rows.length<16||rows.at(-1)?.id===tail)return;tail=rows.at(-1)!.id;
 }
}
/** A saved archive head may follow the current genuine publication in
 * clock order, but it must not occupy a second main slot. Only compare
 * current bound native families, and only as of the rail's existing water. */
async function hiddenArchiveFamilies(store:Store,e:string,matter:MatterRecord,view:ReadView,families:string[],ceiling:number,grant?:RsiMatterGrant){
 const stream=kindFor(matter,"outcomes"),heads=await store.objectsByIds<string>(stream+":family",families);
 const refs=await store.objectsByIds<EventRef>(stream,[...heads.values()]);
 const candidates:ProjectionRows=[];
 for(const [family,head] of heads){
  let k=head,r=refs.get(k);if(!r||r.family!==family||r.kind!=="report")continue;
  if(r.seq>ceiling){
   const prior=await store.one("SELECT id FROM objects WHERE kind=? AND id<? AND SUBSTR(id,18,16)<=? ORDER BY id DESC LIMIT 1","matter-family:"+family,k,String(ceiling).padStart(16,"0"));
   if(!prior)continue;k=prior.id;r=await store.object<EventRef>(stream,k);
  }
  if(r&&r.family===family&&r.kind==="report"&&r.seq<=ceiling)candidates.push({id:k,ref:r});
 }
 const visible=new Set((await project(store,e,matter,view,candidates,false,true,grant)).map(c=>c.key));
 return new Set(candidates.filter(c=>visible.has(c.id)).map(c=>c.ref.family!));
}
/** One exact source-ordered page. Both native streams use one writer water
 * sequence; a bounded current-only legacy projection participates at its real
 * order key. Do not independently paginate two displayed lists. */
async function readTimeline(store:Store,e:string,owner:string,matter:MatterRecord|undefined,view:ReadView,limit:number,before?:string,exact?:string,grant?:RsiMatterGrant,archived?:{id:string;anchor:string;title:string},unified=false){
 const matterId=matter?.id||archived!.id,name=matter?.title||archived!.title,anchor=matter?.anchorTaskId||matter?.rootTaskId||archived!.anchor;
 const outcomes=matter?kindFor(matter,"outcomes"):"",intents=matter?kindFor(matter,"intents"):"";
 const scope=(water:number,legacyWater:number,archiveWater:number,cutoff:number,activityWater=0,activityStamp="")=>digest([e,matterId,matter?scopeKey(matter.scope):["archive",anchor,owner],view.user,view.mine,view.writable,view.alignment,view.mine?null:view.share,view.grant??null,"timeline",water,legacyWater,archiveWater,cutoff,...(unified?["unified-revisions",activityWater,activityStamp]:[]),...(grant?["rsi",grant.binding,grant.authority]:[])]).slice(0,24);
 const historyView={employee:e,owner,user:view.user,mine:view.mine,alignment:view.alignment,share:view.share};
 const legacy=!grant&&view.alignment?new HistoryCatalog(store,historyView):null;
 // Independent caches prevent parallel archive and intent projections from
 // replacing each other's bounded metadata.
 const archives=!grant?new HistoryCatalog(store,historyView):null;
 const activities=unified?new HistoryCatalog(store,historyView):null;
 // Old intent records from terminated work are readable only under the
 // original private actor/grant, just like the dedicated intent-records lane.
 const includeHistory=!!(unified&&matter&&!grant&&view.alignment&&view.grant&&view.writable&&matter.scope.kind==="dm"&&
  matter.scope.actorId===view.user&&matter.scope.dialogId&&await bindMatterReply(store,e,owner,view.user,matter.scope.dialogId,{matterId,anchorTaskId:anchor}));
 if(exact){
  if(validArchiveArtifactKey(exact)){
   // The original, owner-only archive authorization is not widened by
   // exposing this additional exact navigation entry point.
   if(!view.mine||view.user!==owner)return;
   const indexed=await exactMatterArtifact(store,e,owner,view,matterId,exact);
   let a=indexed&&"archived" in indexed&&indexed.archived&&indexed.matter.id===matterId?indexed:undefined;
   // A new saved final may not have existed at the archive migration
   // cutoff. Resolve its exact task sequence and immutable original save
   // witness; this does not create a global pointer or publish anything.
   const taskId=a?.task||(!a&&matter?(await store.one("SELECT id FROM employee_tasks WHERE employee=? AND seq=?",e,Number(exact.slice(17,33))))?.id:undefined);
   const live=!grant&&matter&&taskId&&(!a||a.kind==="report")?await savedMatterReportFamily(store,e,owner,matterId,taskId,a?.version?{around:exact,version:a.version}:{around:exact,exact}):undefined;
   const native=live&&matter&&await currentNativeReportFamily(store,e,matter,view,live.nativeFamily);
   if(!a){if(!native||!live?.exact)return;a=live.exact;}
   const card:Card={key:exact,at:a.at,kind:a.kind==="report"?"archive_report":"archive_step",title:a.title,task:a.task,...(a.tag&&{tag:a.tag}),
     ...(a.version&&{version:a.version}),...(a.stepSource&&{stepSource:a.stepSource}),...(a.detail!==undefined&&{detail:a.detail}),...(a.urls&&{urls:a.urls}),...(a.previewUnavailable&&{previewUnavailable:true})};
   applyMatterNeighbors(card,matterId,a);
   if(live&&native&&matter){
    const [older,newer,archiveOlder,archiveNewer]=await Promise.all([
     nativeMatterNeighbor(store,e,matter,view,native,exact,"older"),nativeMatterNeighbor(store,e,matter,view,native,exact,"newer"),
     indexedMatterArchiveNeighbor(store,e,owner,live.archiveFamily,live.nativeFamily,"older",exact),indexedMatterArchiveNeighbor(store,e,owner,live.archiveFamily,live.nativeFamily,"newer",exact)]);
    mergeMatterNeighbors(card,matterId,exact,[older?.key,newer?.key,archiveOlder,archiveNewer,...live.cards.map(c=>c.key)]);
   }
   return {matterId,card};
  }
  if(!timelineKey(exact))throw Error("Invalid event reference");
  if(projectedArchiveKeyPattern.test(exact)){
   const projected=await archives?.projectedArchiveExact(anchor,exact);if(!projected)return;
   const {nativeFamily:_,archiveRank:__,saveWitness:___,...card}=projected;
   // Preserve the established historical exact URL. The owner can also
   // navigate using the shared exact artifact-family resolver, when the
   // original archive index really contains this immutable version.
   if(card.kind==="archive_report"&&card.version&&view.mine&&view.user===owner){
    const got=(await store.matterTasksByIds([card.task],["report"])).get(card.task);
    const version=got?.employee===e&&(got.task as Task).deliveryVersions?.find(v=>v.id===card.version);
    const k=version?archiveArtifactReportKey(card.task,Number(exact.slice(17,33)),version):undefined;
    if(k){
     const bridged=await readTimeline(store,e,owner,matter,view,limit,undefined,k,grant,archived);
     const a=bridged&&"card" in bridged?bridged.card as Card|undefined:undefined;
     if(a?.kind==="archive_report"&&a.task===card.task&&a.version===card.version){delete card.older;mergeMatterNeighbors(card,matterId,k,[a.older,a.newer]);}
    }
   }
   return {matterId,card};
  }
  if(projectedIntentKeyPattern.test(exact)){
   const p=legacy&&(await legacy.projectedIntents(anchor,exact)).find(v=>v.key===exact);
   return p&&{matterId,card:{key:p.key,at:p.at,kind:"intent",title:p.goal,...(p.tag&&{tag:p.tag}),text:p.acceptance,detail:p.detail,current:true}};
  }
  if(!matter)return;
  const refs=(await Promise.all([store.object<EventRef>(outcomes,exact),store.object<EventRef>(intents,exact)])).filter((r):r is EventRef=>!!r);
  if(refs.length!==1)return;
  const ref=refs[0];let card=(await project(store,e,matter,view,[{id:exact,ref}],true,true,grant))[0] as Card|undefined;
  if(!card&&includeHistory&&ref.kind==="intent"){
   const historical=(await project(store,e,matter,view,[{id:exact,ref}],true,true,undefined,undefined,true))[0];
   if(historical)card={...historical,recordOnly:true};
  }
  if(card?.kind==="intent"&&card.current&&view.writable&&matter.scope.actorId===view.user){
   // Navigation only; the exact active-intent route owns edit authority.
   const live=await currentWorkspaceIntent(store,e,owner,view,ref.task);
   const key=Buffer.from(ref.task).toString("base64url")+"."+digest([e,ref.task,scopeKey(matter.scope),ref.binding??null,ref.src]);
   // Bind the navigable key to this exact source without adding a raw task ID to the matter card.
   if(live&&!live.legacy&&live.key===key&&live.task===ref.task&&live.matter.id===matterId)card.intentKey=key;
  }
  if(card&&ref.family&&(ref.kind==="step"||ref.kind==="report")){
   // Both user-facing surfaces share the established exact authorized
   // family resolver, including old saved sources and sparse prior refs.
   const a=await exactMatterArtifact(store,e,owner,view,matterId,artifactKey(matterId,exact));
   const valid=a&&a.task===ref.task&&a.kind===ref.kind&&a.version===card.version&&a.matter.id===matterId;
   if(valid)applyMatterNeighbors(card,matterId,a);
   if(!valid){delete card.older;delete card.newer;}
   if(!grant&&ref.kind==="report"&&view.mine&&view.user===owner){
    const live=await savedMatterReportFamily(store,e,owner,matterId,ref.task,{nativeFamily:ref.family,around:artifactKey(matterId,exact)});
    if(live)mergeMatterNeighbors(card,matterId,exact,live.cards.map(c=>c.key));
   }
   if(!valid||await artifactIndexing(store)){
    // A migration can still be in progress, including a valid head whose
    // older pointer is not indexed yet. Do not let the second index hide
    // native history; merge only proved nearest original keys.
    const [older,newer]=await Promise.all([nativeMatterNeighbor(store,e,matter,view,ref,exact,"older",grant),nativeMatterNeighbor(store,e,matter,view,ref,exact,"newer",grant)]);
    const choose=(direction:"older"|"newer",native?:Card)=>{
     if(!native)return;
     const existing=card[direction],a=existing&&(validArchiveArtifactKey(existing)?existing:artifactKey(matterId,existing)),b=artifactKey(matterId,native.key);
     if(!a||(direction==="older"?b>a:b<a))card[direction]=native.key;
    };
    choose("older",older);choose("newer",newer);
   }
  }
  return card&&{matterId,card:publicCard(card)};
 }
 const current=matter?await audienceWater(store,matter.id,view):0;
 let ceiling=current,legacyCeiling=0,archiveCeiling=0,activityCeiling=0,activityStamp="",cutoff=Date.now(),tail="";
 const prefixStamp=(rows:TimelineActivity[])=>digest([...rows].sort(newestFirst).map(c=>[c.key,c.activity]));
 let priorActivity:TimelineActivity[]=[],priorTail="";
 // The cursor covers only source points already traversed, not a full
 // snapshot of the matter's unread history. A result can precede its
 // execution's older terminal point; include that exact folded source.
 const activityPrefix=async(bound:string)=>{
  if(!activities||!activityCeiling||!bound)return [];
  const history=new HistoryCatalog(store,historyView);
  const candidates=await history.activityTimelinePrefix(anchor,activityCeiling,cutoff,bound,outcomes,ceiling);
  const earlier=candidates.filter(c=>c.key<bound),folded=matter?await foldedActivityReports(store,e,matter,view,earlier,ceiling,grant):new Map<string,string>();
  return candidates.filter(c=>c.key>=bound||!!folded.get(c.key)&&folded.get(c.key)!>=bound);
 };
 if(before){
  const m=(unified?/^([a-f0-9]{24})\.(\d{1,16})\.(\d{1,16})\.(\d{1,16})\.(\d{1,16})\.(\d{1,16})\.([a-f0-9]{64})\.(.+)$/:/^([a-f0-9]{24})\.(\d{1,16})\.(\d{1,16})\.(\d{1,16})\.(\d{1,16})\.(.+)$/).exec(before);
  const event=m?.[unified?8:6],activity=unified?Number(m?.[6]):0,stamp=unified?m?.[7]||"":"";
  if(!m||![m[2],m[3],m[4],m[5],activity].every(n=>Number.isSafeInteger(Number(n)))||Number(m[2])>current||
    m[1]!==scope(Number(m[2]),Number(m[3]),Number(m[4]),Number(m[5]),activity,stamp)||!event||
    !(timelineKey(event)||unified&&projectedActivityKeyPattern.test(event)))throw Error("Invalid matter cursor");
  // Keep new old-dated inserted records and newer archive save times out
  // of the same source-ordered page.
  ceiling=Number(m[2]);legacyCeiling=Number(m[3]);archiveCeiling=Number(m[4]);cutoff=Number(m[5]);activityCeiling=activity;activityStamp=stamp;tail=event;priorTail=event;
  if(activities){
   priorActivity=await activityPrefix(tail);
   if(prefixStamp(priorActivity)!==activityStamp)throw new MatterTimelineChanged();
  }
 }else{
  const [l,a,p]=await Promise.all([legacy?.projectedIntentTimelineCeiling(anchor),archives?.projectedArchiveTimelineCeiling(anchor,cutoff),activities?.activityTimelineCeiling(anchor,cutoff)]);
  legacyCeiling=l||0;archiveCeiling=a||0;activityCeiling=p||0;
 }
 const size=Math.max(16,Math.min(64,limit+1)),cards:Card[]=[],eventRefs=new Map<string,EventRef>(),observedActivity=new Map(priorActivity.map(c=>[c.key,c]));
 let more=false;
 for(let page=0;page<4;page++){
  // Exclude explicitly indexed answers before pagination, not after
  // consuming a display slot. Exact and non-unified history remain intact.
  const seek=(stream:string)=>stream?store.all("SELECT id,data FROM objects WHERE kind=?"+audienceRows(view)+
   (unified&&stream===outcomes?" AND JSON_EXTRACT(data,'$.clarification.answerNotice') IS NULL":"")+
   (tail?" AND id<?":"")+" ORDER BY id DESC LIMIT ?",stream,...(tail?[tail]:[]),size):Promise.resolve([]);
  const [a,b,l,h,p]=await Promise.all([seek(outcomes),seek(intents),legacy?legacy.projectedIntentTimelinePage(anchor,legacyCeiling,tail,size):Promise.resolve({cards:[],frontier:"",more:false}),
   archives?archives.projectedArchiveTimelinePage(anchor,archiveCeiling,cutoff,tail,size):Promise.resolve({cards:[],frontier:"",more:false}),activities?activities.activityTimelinePage(anchor,activityCeiling,cutoff,tail,size):Promise.resolve({cards:[] as TimelineActivity[],frontier:"",more:false})]);
  for(const c of p.cards)observedActivity.set(c.key,c);
  const raw=[...a,...b].sort((x,y)=>x.id===y.id?0:x.id>y.id?-1:1),native=raw.slice(0,size);
  const nativeMore=raw.length>size||a.length===size||b.length===size;
  const refs=native.flatMap(row=>{
   const r=JSON.parse(row.data) as EventRef;
   const publication=unified&&(r.kind==="step"||r.kind==="report");
   return r.seq<=ceiling&&(publication||r.kind==="intent"||!r.replaced||r.replaced>ceiling)?[{id:row.id,ref:r}]:[];
  });
  for(const x of refs)eventRefs.set(x.id,x.ref);
  const nativeCards:Card[]=matter?await project(store,e,matter,view,refs,false,true,grant,undefined,false,unified):[],nativeCurrent=new Set(nativeCards.filter(c=>c.kind==="intent"&&c.current).map(c=>c.task));
  if(includeHistory&&matter){
   const seen=new Set(nativeCards.map(c=>c.key));
   const old=await project(store,e,matter,view,refs.filter(r=>r.ref.kind==="intent"&&!seen.has(r.id)),false,true,undefined,undefined,true);
   nativeCards.push(...old.map(c=>({...c,recordOnly:true as const})));
  }
  // A superseded publication keeps its own place in time. Only after
  // projecting it with the same access checks as an exact read, reduce
  // it to a link. Never copy current status, summary or files onto it.
  if(unified)for(const [i,card] of nativeCards.entries()){
   const replaced=eventRefs.get(card.key)?.replaced;
   if(replaced&&replaced<=ceiling&&(card.kind==="report"||card.kind==="step")){
    nativeCards[i]={kind:"revision",key:card.key,at:card.at,title:card.kind==="report"?"结论报告":card.title};
   }
  }
  const folded=matter&&p.cards.length?await foldedActivityReports(store,e,matter,view,p.cards,ceiling,grant):new Map<string,string>();
  const executionCards:Card[]=p.cards.filter(r=>!folded.has(r.key)).map(({key,activity})=>({key,at:activity.at!,kind:"activity",title:activity.title,activity,task:activity.task,...(activity.tag&&{tag:activity.tag})}));
  const projected=l.cards.filter(c=>!nativeCurrent.has(c.task)).map(c=>({key:c.key,at:c.at,kind:"intent" as const,title:c.goal,...(c.tag&&{tag:c.tag}),text:c.acceptance,current:true}));
  // A stream that still has candidates defines the lower safe boundary.
  // Do not emit a visible row past an unsearched range in another stream.
  const frontiers=[...(nativeMore?[native.at(-1)!.id]:[]),...(l.more?[l.frontier]:[]),...(h.more?[h.frontier]:[]),...(p.more?[p.frontier]:[])].sort().reverse();
  more=frontiers.length>0;
  const frontier=frontiers[0]||"";
  const families=[...new Set(h.cards.flatMap(c=>c.nativeFamily?[c.nativeFamily]:[]))];
  const covered=matter&&families.length?await hiddenArchiveFamilies(store,e,matter,view,families,ceiling,grant):new Set<string>();
  const archivedCards:Card[]=[];
  for(const source of h.cards){
   const {nativeFamily,archiveRank,saveWitness,...c}=source;
   if(nativeFamily&&covered.has(nativeFamily)){
    // Only hide a saved original when its exact history is retrievable,
    // either by its new immutable witness or the existing archive index.
    // Unbound preexisting originals retain their clearly archived entry.
    if(saveWitness)continue;
    if(view.mine&&view.user===owner&&c.version&&archiveRank){
     const locator=archiveArtifactReportKey(c.task,Number(c.key.slice(17,33)),{id:c.version,at:c.at,number:archiveRank});
     const ptr=locator&&await exactArchivePointer(store,e,locator);
     const entry=ptr&&(await projectArchivePointers(store,e,owner,[ptr]))[0];
     if(entry&&entry.nativeFamily===nativeFamily&&entry.card.version===c.version)continue;
    }
   }
   archivedCards.push(c);
  }
  const portion=[...nativeCards,...projected,...archivedCards,...executionCards].filter(c=>!more||c.key>=frontier).sort(newestFirst);
  cards.push(...portion);
  if(cards.length>limit){cards.length=limit;tail=cards.at(-1)!.key;more=true;break;}
  if(!more)break;
  tail=frontier;
  if(cards.length===limit)break;
 }
 // Resolve predecessors at this page's actual watermark. Late backdated
 // insertions may update a surviving row's current older pointer, but cannot
 // insert themselves into an earlier pagination snapshot.
 const revisionCards=cards.filter(c=>c.older&&["step","report"].includes(c.kind));
 const prior=await store.objectsByIds<EventRef>(outcomes,revisionCards.map(c=>c.older!));
 for(const c of revisionCards){
  const head=eventRefs.get(c.key),p=prior.get(c.older!);
  if(!head?.family||!p||p.family!==head.family||p.kind!==c.kind){delete c.older;continue;}
  if(p.seq<=ceiling)continue;
  const priorAt=await store.one("SELECT id FROM objects WHERE kind=? AND id<? AND SUBSTR(id,18,16)<=? ORDER BY id DESC LIMIT 1","matter-family:"+head.family,c.key,String(ceiling).padStart(16,"0"));
  const old=priorAt&&await store.object<EventRef>(outcomes,priorAt.id);
  if(!old||old.family!==head.family||old.kind!==head.kind||old.seq>ceiling){delete c.older;continue;}
  c.older=priorAt.id;prior.set(priorAt.id,old);
 }
 const selectedPrior=new Set(revisionCards.map(c=>c.older).filter(Boolean));
 const priorCards=matter?await project(store,e,matter,view,[...prior].filter(([id])=>selectedPrior.has(id)).map(([id,ref])=>({id,ref})),false,true,grant):[];
 const byKey=new Map(priorCards.map(c=>[c.key,c]));
 for(const c of revisionCards){
  const p=c.older&&byKey.get(c.older);
  if(p&&p.kind===c.kind)c.previous={key:p.key,at:p.at,title:p.title,...(p.text&&{text:p.text})};
  else delete c.older;
 }
 if(activities){
  const published=cards.filter(c=>c.kind==="report"&&c.task);
  const statuses=(await activities.activityTimelineTasks(anchor,published.map(c=>c.task!))).filter(r=>r.activity.at!<=cutoff&&Number(r.key.slice(17,33))<=activityCeiling);
  const matches=matter?await foldedActivityReports(store,e,matter,view,statuses,ceiling,grant):new Map<string,string>();
  for(const c of published){const status=statuses.find(r=>matches.get(r.key)===c.key);if(status){c.activity=status.activity;observedActivity.set(status.key,status);}}
 }
 if(activities&&more){
  const sealed=await activityPrefix(tail);
  // Verify the prefix again when constructing the next cursor. A mutation
  // between the seek and seal cannot be hidden behind a new cursor stamp.
  const expected=new Map([...observedActivity].filter(([k])=>k>=tail));
  for(const c of priorActivity)expected.set(c.key,c);
  for(const c of cards)if(c.activity&&c.kind==="report"){
   const point=[...observedActivity.values()].find(p=>p.activity.task===c.task&&p.activity.at===c.activity!.at);
   if(point)expected.set(point.key,point);
  }
  for(const c of cards)if(c.kind==="activity"&&c.activity&&c.key>=tail)expected.set(c.key,{key:c.key,activity:c.activity});
  if(prefixStamp(sealed)!==prefixStamp([...expected.values()]))throw new MatterTimelineChanged();
  activityStamp=prefixStamp(sealed);
 }else if(activities&&priorTail&&prefixStamp(await activityPrefix(priorTail))!==activityStamp){
  // A last page still cannot append to an earlier source which changed
  // between the initial cursor verification and the final read.
  throw new MatterTimelineChanged();
 }
 if(activities){
  const identities=new Map<string,string>();
  for(const c of observedActivity.values()){
   const old=identities.get(c.activity.task);if(old&&old!==c.key)throw new MatterTimelineChanged();identities.set(c.activity.task,c.key);
  }
 }
 return {matterId,title:name,lane:"timeline",cards:cards.map(publicCard),hasMore:more,...(more&&{before:scope(ceiling,legacyCeiling,archiveCeiling,cutoff,activityCeiling,activityStamp)+"."+ceiling+"."+legacyCeiling+"."+archiveCeiling+"."+cutoff+"."+(unified?activityCeiling+"."+activityStamp+".":"")+tail})};
}
/** Actual private conversation decision history, not an inferred approval.
 * Live controls use the sidebar's exact current request and original writer. */
export type MatterDecisionView=ReadView&{attention:AttentionScope;dialog:string};
type ConversationDecisionCard={requestStamp?:string;kind:"decision"|"decision_reply";key:string;at:number;conversationOrder:number;task:string;title:string;text:string;current:boolean;decision?:InlineDecision;answerNotice?:string;sourceRef?:string};
const decisionDisplay=(v:unknown,fallback:string,limit=800)=>{
 const value=text(v);return value&&value.length<=limit*2&&Array.from(value).length<=limit&&!containsSensitiveEnvelope(value)?value:fallback;
};
export async function readMatterConversationDecisions(store:Store,e:string,owner:string,anchor:Task,ids:string[],view:MatterDecisionView,recent=false,currentOnly=false){
 if(!view.writable||!view.grant||!view.dialog||!view.attention.writable)return;
 const catalog=new HistoryCatalog(store,{employee:e,owner,user:view.user,mine:view.mine,share:view.share,alignment:view.alignment,attention:view.attention});
 const entry=await catalog.byTask(anchor.id);if(!entry||entry.anchor!==anchor.id)return;
 const recentRows=recent&&!currentOnly?await catalog.recentPrivateDecisions(anchor.id,view.dialog):[];
 const recentIds=new Set(recentRows.flatMap(m=>{
  const id=m.role==="assistant"&&m.tasks?.length===1?m.tasks[0].id:m.role==="user"?(m.topicTaskId||m.quote?.taskId):undefined;return id?[id]:[];
 }));
 const requested=[...new Set(ids)].slice(0,32),candidates=[...new Set([...requested,...recentIds])];
 const sourcesByTask=await catalog.privateDecisionTasks(anchor.id,candidates,view.dialog);
 for(const [id,source] of sourcesByTask)if(source.item.id!==entry.id)sourcesByTask.delete(id);
 const authorized=new Map<string,{task:Task;request:NonNullable<Awaited<ReturnType<HistoryCatalog["privateDecisionTask"]>>>}>();
 const rows=await store.employeeTasksByIds([...sourcesByTask.keys()]);
 for(const [id,source] of sourcesByTask){
  const row=rows.get(id);if(row?.employee===e&&row.task)authorized.set(id,{task:row.task as Task,request:source});
 }
 // Do not rescan a complete recent matter result merely because the
 // current UI page named the same tasks. Only a saturated bounded result
 // needs the requested older task fallback. Exact action reads remain
 // restricted to their nominated task, independent of other history.
 // The compact rail requests just its current blockers. Their exact host
 // notices are recovered below by indexed client identity, not a history scan.
 const explicit=currentOnly?[]:await store.matterDecisionMessages(view.dialog,requested.filter(id=>authorized.has(id)&&(!recent||recentRows.length===256&&!recentIds.has(id))));
 const messages=[...new Map([...recentRows,...explicit].map(m=>[m.seq,m])).values()];
 // A quiet current question can predate arbitrarily many recent replies.
 // Recover its exact host-issued notice by the indexed client identity, not
 // by enlarging the history scan. Recover only explicitly quoted source
 // rows of the bounded page, never inferred context from other dialogs.
 const seen=new Set(messages.map(m=>m.seq)),seenNotices=new Set(messages.filter(m=>m.role==="assistant").map(m=>m.taskNoticeId));
 const sources=messages.flatMap(m=>m.role==="user"&&m.quote?.seq&&!seen.has(m.quote.seq)?[m.quote.seq]:[]);
 for(const message of await store.messagesBySeqs(view.dialog,sources)){
  if(!seen.has(message.seq)&&message.role==="assistant"){messages.push(message);seen.add(message.seq);seenNotices.add(message.taskNoticeId);}
 }
 for(const {task,request} of authorized.values()){
  if(!request.request||request.request.kind==="resume"||!decision(task))continue;
  const notice=taskNoticeId(e,task,task.status==="approval"?"approval":"waiting");
  if(seenNotices.has(notice))continue;
  const message=await store.clientMessage(view.dialog,"$task-notice",notice);
  if(message&&!seen.has(message.seq))messages.push(message);
 }
 const notices=new Map<number,{card:ConversationDecisionCard;message:typeof messages[number]}>();
 for(const message of messages){
  const taskId=message.tasks?.length===1?message.tasks[0].id:undefined,source=taskId&&authorized.get(taskId);
  if(!taskId||!source||!message.seq||!legal(message.at)||message.role!=="assistant"||!message.taskNoticeId||
    !["waiting","approval"].includes(message.tasks![0].status||"")||message.privateResultRef||message.retiredContextReceipt)continue;
  const t=source.task,q=decision(t),kind=t.status==="approval"?"approval":"waiting";
  const current=!!q&&!!source.request.request&&source.request.request.kind!=="resume"&&
    message.taskNoticeId===taskNoticeId(e,t,kind)&&
    (kind!=="waiting"||message.decisionSeq===undefined||message.decisionSeq===t.attentionSeq);
  const reference="q."+digest([view.dialog,message.seq,taskId,message.taskNoticeId]);
  const oldText=text(message.text).replace(/^\*\*需要你?处理\*\*\s*/,"");
  const currentQuestion=current?decisionDisplay(q!.question,"",4000):"";
  let card:ConversationDecisionCard={kind:"decision",key:reference,at:message.at,conversationOrder:message.seq,task:taskId,title:current?"需要你决定":"原问题",
    text:current?(currentQuestion||"请查看原问题"):decisionDisplay(oldText,"原问题详情保留在原对话"),current,...(current&&{requestStamp:source.request.request!.stamp})};
  if(current){
   const indexed=await currentMatterDecisionKey(store,e,owner,entry.id,t);
   if(indexed){
    const native=await readMatterFeed(store,e,owner,anchor,view,"timeline",1,undefined,indexed);
    if(native&&"card" in native&&native.card?.kind==="decision"&&"task" in native.card&&native.card.task===t.id){
     const action=currentQuestion&&"decision" in native.card?native.card.decision:undefined;
     card={...card,key:native.card.key,decision:action,
       ...(action?.task.waitingAssist?.recoveryDisplay&&action.task.waiting&&{text:action.task.waiting})};
    }
   }else if(q&&currentQuestion){
    card.decision=await inlineDecision(store,e,owner,t,q,[e,entry.id,anchor.id,t.id,reference,view.attention.id,source.request.request!.stamp],view.grant,view.user);
    if(card.decision?.task.waiting)card.text=card.decision.task.waiting;
   }
  }
  notices.set(message.seq,{card,message});
 }
 const cards=[...notices.values()].map(x=>x.card);
 for(const message of messages){
  if(message.role!=="user"||!message.seq||!legal(message.at)||!message.quote?.seq||message.privateResultRef||message.retiredContextReceipt)continue;
  const original=notices.get(message.quote.seq);
  if(!original||message.seq<=original.message.seq!||(message.topicTaskId||message.quote.taskId)!==original.card.task||
    !message.taskControlEcho&&message.actorId!==view.user)continue;
  cards.push({kind:"decision_reply",key:"r."+digest([view.dialog,message.seq,original.card.task]),at:message.at,conversationOrder:message.seq,task:original.card.task,
    title:message.taskControlEcho?"已回复原问题":"你回复了提问",text:decisionDisplay(message.displayText||message.text,"回复详情保留在原对话"),
    ...(message.taskControlEcho&&{answerNotice:original.message.taskNoticeId}),sourceRef:digest([view.dialog,message.seq]),current:false});
 }
 for(const card of cards.filter(c=>c.current)){
  const previous=authorized.get(card.task),row=await store.employeeTask(card.task);
  if(!row||row.employee!==e||!previous||decision(row.task as Task)?.src!==decision(previous.task)?.src){
   card.current=false;card.title="原问题";delete card.decision;delete card.requestStamp;
  }
 }
 return {matterId:entry.id,cards:cards.filter(c=>!currentOnly||c.current).sort((a,b)=>b.at-a.at||b.conversationOrder-a.conversationOrder||b.key.localeCompare(a.key))};
}

/** Point lookup for a current decision outside the visible timeline page. Its
 * source index is not authorization; the normal exact feed projection still runs. */
export async function currentMatterDecisionKey(store:Store,e:string,owner:string,matterId:string,t:Task){
 const q=decision(t),record=q&&await registeredMatter(store,e,owner,t);
 if(!q||!record||record.id!==matterId||!ordinary(t))return;
 const member=await store.object<MatterMember>(memberKind(e,record.id),memberKey(t));
 if(!member||member.taskId!==t.id||member.scopeKey!==scopeKey(record.scope))return;
 return await store.object<string>(kindFor(record,"outcomes")+":source",digest([e,record.id,t.id,member.binding??null,"decision",q.src]));
}
export async function readMatterFeed(store:Store,e:string,owner:string,t:Task,view:ReadView,lane:Lane|"intent-records",limit:number,before?:string,exact?:string,unified=false){
 const rsi=t.rsi?.kind==="plan"&&view.mine&&view.user===owner?await readRsiMatterGrant(store,e,owner,t):undefined;
 if(!rsi&&await hasRsiMatterEdge(store,t.id))return;
 const matter=rsi?.matter||await registeredMatter(store,e,owner,t);
 if(!matter){
  if(lane!=="timeline")return;
  const history=new HistoryCatalog(store,{employee:e,owner,user:view.user,mine:view.mine,alignment:view.alignment,share:view.share});
  const entry=await history.byTask(t.id);
  if(!entry||!entry.historical||!entry.id.startsWith("old.")||entry.anchor!==t.id)return;
  return readTimeline(store,e,owner,undefined,view,limit,before,exact,undefined,entry,unified);
 }
 if(!rsi&&!ordinary(t))return;
 if(lane==="timeline")return readTimeline(store,e,owner,matter,view,limit,before,exact,rsi?.grant,undefined,unified);
 const records=lane==="intent-records";
 // This optional archive is for the same original private conversation only.
 // It is independent of the current-intent list, and never publishes or revives an intent.
 if(records&&(rsi||exact||!view.alignment||!view.grant||!view.writable||matter.scope.kind!=="dm"||matter.scope.actorId!==view.user||!matter.scope.dialogId||
  !await bindMatterReply(store,e,owner,view.user,matter.scope.dialogId,{matterId:matter.id,anchorTaskId:t.id})))return;
 const stream=kindFor(matter,records?"intents":lane), scope=digest([e,matter.id,scopeKey(matter.scope),view.user,view.mine,view.writable,lane]).slice(0,24);
 const legacy=!rsi&&lane==="intents"&&view.alignment?new HistoryCatalog(store,{employee:e,owner,user:view.user,mine:view.mine,alignment:view.alignment,share:view.share}):null;
 if(exact){
  if(projectedIntentKeyPattern.test(exact)){
   if(lane!=="intents")throw Error("Invalid event reference");
   const card=legacy&&(await legacy.projectedIntents(matter.anchorTaskId||matter.rootTaskId,exact))
     .find(v=>v.key===exact);
   return card&&{matterId:matter.id,card:{key:card.key,at:card.at,kind:"intent",title:card.goal,...(card.tag&&{tag:card.tag}),text:card.acceptance,detail:card.detail,current:true}};
  }
  if(!validKey(exact))throw Error("Invalid event reference");
  const r=await store.object<EventRef>(stream,exact);
  const card=r&&(await project(store,e,matter,view,[{id:exact,ref:r}],true,false,rsi?.grant))[0];
  return card&&{matterId:matter.id,card:publicCard(card)};
 }
 const watermark=await audienceWater(store,matter.id,view);
 let ceiling=watermark,tail="";
 if(before){
  const m=/^([a-f0-9]{24})\.(\d{1,16})\.(.+)$/.exec(before);
  if(!m||m[1]!==scope||!Number.isSafeInteger(Number(m[2]))||Number(m[2])>watermark||
     !(validKey(m[3])||lane==="intents"&&projectedIntentKeyPattern.test(m[3])))throw Error("Invalid matter cursor");
  ceiling=Number(m[2]);tail=m[3];
 }
 const after=tail,size=Math.max(16,Math.min(64,limit+1)),cards:Card[]=[];
 const projected=(await legacy?.projectedIntents(matter.anchorTaskId||matter.rootTaskId)||[])
    .filter(v=>!after||v.key<after);
 let more=false,frontier=tail;
 // Only consume projected events in the actually searched official range.
 // This preserves ordering when a large sparse native stream requires another
 // cursor and avoids falling past an unseen, more recent registered intent.
 for(let page=0;page<4;page++){
  const raw=await store.all("SELECT id,data FROM objects WHERE kind=?"+audienceRows(view)+(tail?" AND id<?":"")+" ORDER BY id DESC LIMIT ?",stream,...(tail?[tail]:[]),size);
  const rows=raw.flatMap(row=>{const r=JSON.parse(row.data) as EventRef;return r.seq<=ceiling&&(records||lane==="intents"||!r.replaced||r.replaced>ceiling)?[{id:row.id,ref:r}]:[];});
  cards.push(...await project(store,e,matter,view,rows,false,false,rsi?.grant,undefined,records));more=raw.length===size;
  frontier=raw.at(-1)?.id||frontier;
  if(!more||cards.length>=limit)break;
  tail=frontier;
 }
 const nativeCurrent=new Set(cards.filter(c=>c.kind==="intent"&&c.current).map(c=>c.task));
 cards.push(...projected.filter(v=>!nativeCurrent.has(v.task)&&(!more||v.key>frontier)).map(v=>({
  key:v.key,at:v.at,kind:"intent" as const,title:v.goal,...(v.tag&&{tag:v.tag}),text:v.acceptance,current:true
 })));
 cards.sort((a,b)=>a.key===b.key?0:a.key>b.key?-1:1);
 if(cards.length>limit){cards.length=limit;more=true;tail=cards.at(-1)!.key;}
 else if(more)tail=frontier;

 return {matterId:matter.id,title:matter.title,lane,cards:cards.map(publicCard),hasMore:more,...(more&&{before:scope+"."+ceiling+"."+tail})};
}

/** A genuine registered-matter directory. Choosing an archived matter does not
 * depend on which page of employee.tasks happened to be loaded by the sidebar. */
export async function listRegisteredMatters(store:Store,e:string,owner:string,limit:number,before?:string,focus?:string,ownerViewer?:string){
 if(before!==undefined&&!/^mt[0-9a-f]{32}$/.test(before)||focus!==undefined&&!/^mt[0-9a-f]{32}$/.test(focus))throw Error("Invalid matter cursor");
 const raw=await store.all("SELECT id,data FROM objects WHERE kind=?"+(before?" AND id<?":"")+" ORDER BY id DESC LIMIT ?","matter:"+e,...(before?[before]:[]),limit+1);
 const page=raw.slice(0,limit);
 if(focus&&!page.some(r=>r.id===focus)){
   const exact=await store.one("SELECT id,data FROM objects WHERE kind=? AND id=?","matter:"+e,focus);
   if(exact)page.push(exact);
 }
 const rows=page.flatMap(x=>{const r=JSON.parse(x.data) as MatterRecord;
 return r?.id===x.id&&r.scope?.employeeId===e&&r.scope.ownerId===owner&&r.scope.kind!=="group"?[r]:[];});
 const tasks=await store.matterTasksByIds(rows.map(r=>r.anchorTaskId||r.rootTaskId));
 const entries=rows.flatMap(r=>{const t=tasks.get(r.anchorTaskId||r.rootTaskId);
   return t&&t.employee===e&&(ordinary(t.task)||ownerViewer===owner&&t.task.rsi?.kind==="plan")&&t.task.matterId===r.id&&fitsTask(r,e,owner,t.task)&&t.task.status!=="deleted"?[{r,t:t.task as Task}]:[];});
 // The membership index is keyed by matter kind and exact member key. Batch
 // the pairs; never issue one read per matter, never trust the registry alone.
 const members=entries.length?await store.all("SELECT kind,id,data FROM objects WHERE (kind,id) IN ("+
   entries.map(()=>"(?,?)").join(",")+")",...entries.flatMap(({r,t})=>[memberKind(e,r.id),memberKey(t)])):[];
 const checked=new Map(members.map(m=>[JSON.stringify([m.kind,m.id]),JSON.parse(m.data) as MatterMember]));
 // Only authorized plan candidates need their original grant text and
 // owner metadata; never read that field for ordinary matter list entries.
 const planIds=ownerViewer===owner?entries.filter(({t})=>t.rsi?.kind==="plan").map(({t})=>t.id):[];
 const [grants,plans]=await Promise.all([store.objectsByIds<RsiMatterGrant>(RSI_MATTER_GRANT,planIds),store.matterTasksByIds(planIds,["rsi"])]);
 const retiredGrants=await store.objectsByIds(RETIRED_TASK_HISTORY,[...grants.keys()]);
 // A corrupt task that lost its RSI tag is not a new ordinary matter.
 // This old directory endpoint remains compatible but cannot bypass
 // the dedicated grant's owner/identity checks.
 const potential=entries.filter(({t})=>ordinary(t)).map(({t})=>t.id);
 const dedicated=new Set((potential.length?await store.all("SELECT id FROM objects WHERE kind IN (?,?) AND id IN ("+potential.map(()=>"?").join(",")+")",RSI_MATTER_GRANT,RSI_MATTER_WORK,...potential):[]).map(row=>row.id));
 const projected=entries.flatMap(({r,t})=>{const m=checked.get(JSON.stringify([memberKind(e,r.id),memberKey(t)]));
 return m?.taskId===t.id&&m.scopeKey===scopeKey(r.scope)&&(!t.rsi?!dedicated.has(t.id):!grants.get(t.id)?.handoff&&!retiredGrants.has(t.id)&&plans.get(t.id)?.employee===e&&validRsiGrant(grants.get(t.id),r,m,plans.get(t.id)!.task,e,owner))?[{id:r.id,anchor:t.id,title:r.title}]:[];});
 const ids=new Set(raw.slice(0,limit).map(row=>row.id));
 return {items:projected.filter(row=>ids.has(row.id)),...(focus&&{focused:projected.find(row=>row.id===focus)??null}),
 ...(raw.length>limit&&{before:raw[limit-1].id})};
}

/** Migrate only source records that carry a true host timestamp/identity. Do
 * not promote old private drafts, invent a decision time, or infer families.
 * The small cursor is advanced in the same transaction; GET never repairs it. */
export async function backfillMatterOutcomes(store:Store,signal:AbortSignal){
 const cursorKey="matter-active-intent-backfill-v1";
 for(;;){
  if(signal.aborted)return;
  const next=await store.transaction(async()=>{
   const cursor=await store.object<{pos:number;end:number;done?:boolean}>("matter-maintenance",cursorKey);
   if(cursor?.done)return false;
   const end=cursor?.end??Number((await store.one("SELECT MAX(seq) AS n FROM employee_tasks"))?.n??0);
   const batch=await store.all("SELECT seq,employee,data FROM employee_tasks WHERE active=1 AND seq>? AND seq<=? ORDER BY seq LIMIT 4",cursor?.pos??0,end);
   for(const row of batch){
    if(signal.aborted)return false;
    const t=JSON.parse(row.data) as Task;if(!ordinary(t))continue;
    const owner=await store.archiveOwnerId(["employees",row.employee]);if(!owner||!await registeredMatter(store,row.employee,owner,t))continue;
    // We can verify a currently active intent against the live edge. In contrast,
    // an old step/notice timestamp proves the task published something, NOT its
    // matter membership at that instant. Never retrofit publications/decisions.
    const v=isActive(t)&&intent(t);if(v)await record(store,row.employee,owner,t,"intent",intentId(v),v.at,undefined,undefined,false);
   }
   const pos=Number(batch.at(-1)?.seq??end),done=pos>=end;
   await store.save("matter-maintenance",cursorKey,{pos,end,done});return !done;
  });
  if(!next||signal.aborted)return;
  await new Promise<void>(resolve=>{const timer=setTimeout(resolve,100);timer.unref();});
 }
}
