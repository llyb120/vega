import {rsiPausedWorkOffer} from "./rsi-status";
// Read-only catalogue of original task records. Nothing in this module writes
// membership or grants continuation, workspace, evidence, or RSI authority.
import {createHash} from "node:crypto";
import type {Store} from "./store";
import type {Task} from "./employee";
import {isPendingDeliveryReview} from "../../shared/delivery-review-mode";
import {isPartialDelivery} from "../../shared/task-delivery.js";
import {registeredMatter,scopeKey,taskMatterScope,fitsTask,memberKey,LEGACY_MATTER_EDGE,type LegacyMatterEdge,type MatterRecord,type MatterMember,type MatterScope} from "./matters";
import {canUseHistoryDialog,taskCreator,taskTagFields, type BotShare} from "./bot-sharing";
import {publishedHistory,type DeliveryVersion} from "./delivery-versions";
import {isFinalDeliveryVersionStatus} from "../../shared/delivery-version-history";
import {effectiveIntent,intentId,intentDetail} from "./matter-intent-projection";
import {RETIRED_TASK_HISTORY,deliveryOwnerBinding,retiredContext} from "./retired-task-history";
import {RSI_MATTER_GRANT,RSI_MATTER_WORK,rsiPresentationOrigin,validRsiGrant,validRsiMatterWork,type RsiMatterGrant,type RsiMatterWork} from "./rsi-matter";
import {attentionToken,decisionAttentionStamp,personalActiveMarks,personalMatterStates,setPersonalMatterMark,type AttentionScope,type AttentionRequest,type MatterAttention,type PersonalMatterMark} from "./matter-attention";
export type ArchiveView={employee:string;owner:string;user:string;mine:boolean;alignment?:boolean;share?:BotShare;attention?:AttentionScope};
type Item={id:string;anchor:string;title:string;tag?:string;createdAt?:number;historical?:true};
type Activity="working"|"waiting"|"queued"|"quiet"|"unknown";
type DirectoryItem=Item&{activity:Activity;attention?:MatterAttention;canReply?:boolean;recent?:{key:string;at:number;kind:string;title:string;text?:string}};
type DirectoryCursor={phase:"active";stamp:string;offset:number}|{phase:"quiet";stamp?:string;after?:string;skip?:string};
const directoryPageSize=30;
const activityTime=(item:DirectoryItem)=>item.recent?.at||item.createdAt||0;
// Only unresolved personal obligations can raise urgency. Legacy reading preferences are not BOT requests.
const attentionRank=(item:DirectoryItem)=>item.attention?.requests.length?1:0;
const byActiveProgress=(a:DirectoryItem,b:DirectoryItem)=>attentionRank(b)-attentionRank(a)||activityRank[b.activity]-activityRank[a.activity]||activityTime(b)-activityTime(a)||(a.id===b.id?0:a.id<b.id?-1:1);
const activityRank:Record<Activity,number>={unknown:0,quiet:1,queued:2,waiting:3,working:4};
function liveActivity(status:string):Activity{
 if(["running","recovering","in_progress"].includes(status))return "working";
 if(["queued","pending"].includes(status))return "queued";
 return activeHistory(status)?"waiting":"unknown";
}
type Shape=Task;
const integer=(v:unknown)=>Number.isSafeInteger(v)&&Number(v)>=0;
export const activeHistory=(s:string)=>["queued","running","recovering","deferred","waiting","approval","review_paused","review_pending","pending","in_progress","blocked","paused"].includes(s);
const dedicated=(t:Shape)=>!!(t.hasRsiGrant||t.hasRsiWork||t.hasRsiParentGrant);
const ordinary=(t:Shape)=>!dedicated(t)&&!t.silent&&!t.rsi&&!t.group&&!t.schedule&&!t.scheduleTemplateId&&!t.spawnedFromScheduleTemplateId&&!t.novaVerify&&!t.dutyId&&!t.fromDuty;
// Only fields that prove display lineage/identity (never progress or
// freshly updated requirement content). Compare the prior persisted source
// to the actual task being written, before inheriting a known matter.
export function legacySourceStamp(t:Task,metadata=false){
 return JSON.stringify([t.id,t.employeeId,t.creatorId,t.createdAt,t.chainId,t.chainSeq,t.parentId,t.origin,t.retryOf,t.edgeKind,t.businessParentId,
  metadata?t.actorSession:t.chatSource?.session,metadata?t.chatSeq:t.chatSource?.seq,
  metadata?t.ownerToken:t.owner?.token,metadata?t.confirmedBy:t.routing?.confirmedBy,
  Boolean(metadata?t.locked:t.routing?.locked),Boolean(metadata?t.split:t.dmDispatch?.split)]);
}
export const legacyDisplayEligible=ordinary;
export const legacySourceDigest=(t:Task,metadata=false)=>createHash("sha256").update(legacySourceStamp(t,metadata)).digest("hex");
const archiveId=(id:string)=>"old."+Buffer.from(id).toString("base64url");
const isNative=(v:string)=>/^mt[0-9a-f]{32}$/.test(v);
function decodeId(v:string){if(!/^old\.[\w-]{1,684}$/.test(v))return;const id=Buffer.from(v.slice(4),"base64url").toString();return id&&archiveId(id)===v?id:undefined;}
export function validCatalogId(v:string){return isNative(v)||!!decodeId(v);}
function title(t:Shape){return (typeof t.title==="string"&&t.title.trim())||(typeof t.text==="string"&&t.text.trim())||"未命名事项";}
const cut=(s:string)=>Array.from(s.replace(/\s+/g," ").slice(0,320)).slice(0,80).join("");
const fields=["id","employeeId","creatorId","title","tag","status","createdAt","finishedAt","matterId","chainId","chainSeq","businessParentId","parentId","retryOf","edgeKind","origin","group","creatorId","scheduleTemplateId","spawnedFromScheduleTemplateId","silent","dutyId","fromDuty","attentionSeq","revision"];
function shape(store:Store,withIntent=false,withActivity=false){
 const sqlite=store.db.dialect==="sqlite";
 const obj=[...new Set(fields)].map(k=>"'"+k+"',JSON_EXTRACT(data,'$."+k+"')");
 // Booleans here are existence tests; large configs, request texts, outputs
 // and report bodies must not be selected for directory navigation.
 for(const k of ["rsi","schedule","novaVerify"])obj.push("'"+k+"',CASE WHEN JSON_EXTRACT(data,'$."+k+"') IS NULL THEN 0 ELSE 1 END");
 // Two indexed existence gates identify dedicated RSI data even if its live
 // task fields were corrupted. These are not grants or executable routes.
 const plan=sqlite?"JSON_EXTRACT(employee_tasks.data,'$.rsi.planId')":"JSON_UNQUOTE(JSON_EXTRACT(employee_tasks.data,'$.rsi.planId'))";
 obj.push("'rsiKind',JSON_EXTRACT(data,'$.rsi.kind')","'rsiPlan',JSON_EXTRACT(data,'$.rsi.planId')",
  "'hasRsiGrant',EXISTS(SELECT 1 FROM objects edge WHERE edge.kind='"+RSI_MATTER_GRANT+"' AND edge.id=employee_tasks.id)",
  "'hasRsiWork',EXISTS(SELECT 1 FROM objects edge WHERE edge.kind='"+RSI_MATTER_WORK+"' AND edge.id=employee_tasks.id)",
  "'hasRsiParentGrant',EXISTS(SELECT 1 FROM objects edge WHERE edge.kind='"+RSI_MATTER_GRANT+"' AND edge.id="+plan+")");

 for(const [k,path] of [["actorSession","$.chatSource.session"],["confirmedBy","$.routing.confirmedBy"],["locked","$.routing.locked"],["ownerToken","$.owner.token"],["split","$.dmDispatch.split"],["chatSeq","$.chatSource.seq"]])obj.push("'"+k+"',JSON_EXTRACT(data,'"+path+"')");
 obj.push("'text',SUBSTR("+(sqlite?"JSON_EXTRACT(data,'$.text')":"JSON_UNQUOTE(JSON_EXTRACT(data,'$.text'))")+",1,160)");
 // Read only the existence of a genuine human-input prompt, never another
 // participant's question, approval contents or credential form.
 const scalar=(path:string)=>sqlite?"JSON_EXTRACT(data,'"+path+"')":"JSON_UNQUOTE(JSON_EXTRACT(data,'"+path+"'))";
 const type=(path:string)=>sqlite?"JSON_TYPE(data,'"+path+"')":"JSON_TYPE(JSON_EXTRACT(data,'"+path+"'))";
 const prompt=(path:string)=>"LOWER("+type(path)+") IN ('text','string') AND LENGTH(TRIM("+scalar(path)+"))>0";
 obj.push("'humanInput',CASE WHEN "+prompt("$.waiting")+" OR "+prompt("$.waitingAssist.title")+" THEN 1 ELSE 0 END",
  "'humanApproval',CASE WHEN "+prompt("$.approval")+" OR "+prompt("$.approval.action")+" OR "+prompt("$.approval.summary")+" THEN 1 ELSE 0 END",
  "'attentionPrivateOwner',"+scalar("$.deliveryVersions"+(sqlite?"[#-1]":"[last]")+".ownerOnly"),"'attentionApprovalId',"+scalar("$.pendingActionApproval.actionId"));

 if(withActivity){
  const last=sqlite?"[#-1]":"[last]";
  for(const k of ["deliveryQuality","hadApprovedPartial","deliveryReviewStatus","supplementPending"])obj.push("'"+k+"',JSON_EXTRACT(data,'$."+k+"')");
  obj.push("'deliveryVersions',CASE WHEN JSON_EXTRACT(data,'$.deliveryVersions') IS NULL THEN NULL ELSE JSON_ARRAY(JSON_OBJECT('status',JSON_EXTRACT(data,'$.deliveryVersions"+last+".status'),'ownerOnly',JSON_EXTRACT(data,'$.deliveryVersions"+last+".ownerOnly'))) END",
    "'lastProgressAt',"+scalar("$.progress"+last+".at"),
    "'caveats',JSON_ARRAY(CASE WHEN LENGTH(TRIM("+scalar("$.caveats[0]")+"))>0 THEN 'present' ELSE NULL END)");
  // The execution-status lane has no publication authority. Never extract
  // task.summary/result/completion or a saved draft body, even for the BOT's
  // owner. A completed task's mutable fields may already contain a later
  // unannounced draft. Real published text comes from the existing feed.
  const liveNote="("+scalar("$.status")+" IN ('queued','running','recovering','deferred','pending','in_progress','paused','blocked') AND "+scalar("$.deliveryVersions"+last+".ownerOnly")+" IS NULL)";
  for(const [field,path] of [["lastProgressText","$.progress"+last+".text"],["queueReason","$.queueReason"]])
   obj.push("'"+field+"',CASE WHEN "+liveNote+" THEN SUBSTR("+scalar(path)+",1,1200) ELSE NULL END");
 }
 if(withIntent){
  // Select only the latest effective-version candidate from each active
  // source. Do not load old history arrays, full drafts or tool transcripts.
  const last=sqlite?"[#-1]":"[last]";
  obj.push("'requirementHistory',JSON_ARRAY(JSON_EXTRACT(data,'$.requirementHistory"+last+"'))",
    "'intentOwnerOnly',JSON_EXTRACT(data,'$.deliveryVersions"+last+".ownerOnly')",
    "'revision',JSON_EXTRACT(data,'$.revision')","'supplementPending',JSON_EXTRACT(data,'$.supplementPending')");
 }
 return "JSON_OBJECT("+obj.join(",")+")";
}
function parse(row:any):Shape|undefined{
 if(!row)return;const t=typeof row.doc==="string"?JSON.parse(row.doc):row.doc;
 if(!t||t.id!==row.id||t.employeeId&&t.employeeId!==row.employee||t.status==="deleted")return;
 if(t.group&&(!t.group.groupId||!t.group.requester))return;
 if(t.actorSession)t.chatSource={session:t.actorSession,seq:t.chatSeq};
 return t;
}
function after(before?:string){if(before===undefined)return [];const m=/^(\d{1,16}):(\d{1,16})$/.exec(before);
 if(!m||!integer(+m[1])||!integer(+m[2]))throw Error("Invalid history cursor");return [+m[1],+m[2]];}
export const validHistoryCursor=(v:string)=>{try{after(v);return true;}catch{return false;}};
function activityAfter(value:string|undefined){
 if(value===undefined)return [];
 const m=/^([01]):(\d{1,16}):(\d{1,16})$/.exec(value);
 if(!m||!integer(+m[2])||!integer(+m[3]))throw Error("Invalid matter activity cursor");
 return [+m[1],+m[2],+m[3]];
}
export const validMatterActivityCursor=(value:string)=>{try{activityAfter(value);return true;}catch{return false;}};
const boundedNote=(v:unknown)=>typeof v==="string"?Array.from(v.replace(/\s+/g," ").trim()).slice(0,260).join(""):undefined;
export type MatterActivity={task:string;title:string;status:string;at?:number;when:"finished"|"progress"|"created";partial?:boolean;tag?:string;noteKind?:"progress";note?:string;recordCount?:number};
// A current execution status is a read-only point on the matter timeline,
// distinct from an immutable publication. The internal version is used only
// to coalesce the exact terminal report, never as a report read capability.
export type TimelineActivity={key:string;activity:MatterActivity};
export const projectedActivityKeyPattern=/^\d{16}:\d{16}:p:[a-f0-9]{64}$/;


// A directory phase is distinct from an original-record cursor. The stamp
// is computed only from the currently authorized active matters; it is not
// a global task sequence, a grant, or a raw server-wide activity count.
function directoryCursor(v?:string):DirectoryCursor|undefined{
 if(v===undefined)return;
 const a=/^a:([a-f0-9]{64}):(\d{1,16})$/.exec(v);
 if(a&&Number.isSafeInteger(+a[2])&&+a[2]>0)return {phase:"active",stamp:a[1],offset:+a[2]};
 const q=/^q:([a-f0-9]{64}):(start|\d{1,16}:\d{1,16})(?::([a-f0-9]{64}))?$/.exec(v);
 if(q&&(q[2]==="start"||validHistoryCursor(q[2])))return {phase:"quiet",stamp:q[1],...(q[2]!=="start"&&{after:q[2]}),...(q[3]&&{skip:q[3]})};
 // An existing client may still have the old history keyset in memory.
 if(validHistoryCursor(v))return {phase:"quiet",after:v};
 throw Error("Invalid matter directory cursor");
}
export const validDirectoryCursor=(v:string)=>{try{directoryCursor(v);return true;}catch{return false;}};

export const projectedIntentKeyPattern=/^\d{16}:\d{16}:h:[a-f0-9]{64}$/;
export const projectedArchiveKeyPattern=/^\d{16}:\d{16}:[ar]:[a-f0-9]{64}$/;
const eventDigest=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
const validTime=(v:unknown):v is number=>Number.isSafeInteger(v)&&Number(v)>0&&Number(v)<=8640000000000000;
const archiveKey=(at:number,seq:number,k:"a"|"r",identity:unknown)=>order(at)+":"+order(seq)+":"+k+":"+eventDigest(identity);
export type ProjectedArchiveEvent={key:string;at:number;kind:"history_edge"|"archive_report";title:string;text?:string;detail?:string;task:string;sourceTask?:string;tag?:string;version?:string;older?:string;nativeFamily?:string;saveWitness?:true;archiveRank?:number};
type ArchiveTimelineScope={entry:Item;at:string;edge:string;where:string;args:any[]};
type ArchiveCandidate={id:string;seq:number;created:number;event_at:number;event_kind:"a"|"r"};
const order=(n:number)=>String(n).padStart(16,"0");
export type ProjectedIntent={task:string;at:number;title:string;tag?:string;goal:string;acceptance:string;detail:string;key:string};
export class HistoryCatalog {
 private cache=new Map<string,Shape|undefined>();
 private registered=new Map<string,Awaited<ReturnType<typeof registeredMatter>>>();
 private retired=new Map<string,boolean>();
 private scopes=new Map<string,string|undefined>();
 private entries=new Map<string,Item|undefined>();
 private rsiItems=new Map<string,Item|undefined>();
 private rsiGrants=new Map<string,{grant:RsiMatterGrant;item:Item}|undefined>();
 constructor(private store:Store,private v:ArchiveView){}
 private async task(id:string){
  if(!this.cache.has(id))this.cache.set(id,parse(await this.store.one("SELECT id,employee,"+shape(this.store)+" AS doc FROM employee_tasks WHERE employee=? AND id=?",this.v.employee,id)));
  return this.cache.get(id);
 }
 private async visible(t:Shape){
  if(!this.retired.has(t.id))this.retired.set(t.id,!!await this.store.object(RETIRED_TASK_HISTORY,t.id));
  if(this.retired.get(t.id))return false;
  if(this.v.mine)return true;
  // Historical group and autonomous records must not establish new rights:
  // match the surviving grant to that group's original migration/actor.
  const group=t.group;if(group)return this.v.share?.sources.includes(group.groupId)&&
   (group.requester?.kind==="user"&&group.requester.id===this.v.user||
    this.v.share.members.some(m=>m.userId===this.v.user&&m.access!=="revoked"&&m.migration?.groups.includes(group.groupId)));
  if(!ordinary(t))return t.creatorId===this.v.user;
  return true; // ordinary shared task titles already visible via the BOT's task list
 }
 private async reg(t:Shape){
  if(!this.registered.has(t.id))this.registered.set(t.id,t.matterId?await registeredMatter(this.store,this.v.employee,this.v.owner,t):undefined);
  return this.registered.get(t.id);
 }
 private async scoped(t:Shape){
  if(!this.scopes.has(t.id)){
   const s=await taskMatterScope(this.store,this.v.employee,this.v.owner,t);
   const ok=s&&(!t.actorSession||s.kind==="dm"&&s.dialogId===t.actorSession)&&
     (s.actorId===s.ownerId||s.kind==="dm"&&await canUseHistoryDialog(this.store,s.employeeId,s.actorId,s.dialogId));
   this.scopes.set(t.id,ok?scopeKey(s):undefined);
  }
  return this.scopes.get(t.id);
 }
 /** A grant's native timeline is the only new RSI matter. Batch owner
  * candidates by original plan id and recheck every live membership/owner
  * edge. Legacy rows with no dedicated records retain their old historical
  * display. Existing but mismatched records fail closed without fallback. */
 private async primeRsi(input:Shape[]){
  const tasks=input.filter(t=>dedicated(t)&&!this.rsiItems.has(t.id));
  if(!tasks.length)return;
  for(const t of tasks)this.rsiItems.set(t.id,undefined);
  if(!this.v.mine||this.v.user!==this.v.owner)return;
  const planRows=tasks.filter(t=>t.rsiKind==="plan"&&t.rsiPlan===t.id&&t.hasRsiGrant);
  const workRows=tasks.filter(t=>t.rsiKind==="work"&&t.hasRsiWork&&typeof t.rsiPlan==="string"&&!!t.rsiPlan);
  const plans=[...new Set([...planRows.map(t=>t.id),...workRows.map(t=>t.rsiPlan as string)])].filter(id=>!this.rsiGrants.has(id));
  const works=workRows.map(t=>t.id);
  const [planTasks,workTasks,grants,workEdges]=await Promise.all([
   this.store.matterTasksByIds(plans,["rsi"]),this.store.matterTasksByIds(works,["rsi-owner"]),
   this.store.objectsByIds<RsiMatterGrant>(RSI_MATTER_GRANT,plans),this.store.objectsByIds<RsiMatterWork>(RSI_MATTER_WORK,works),
  ]);
  const candidates=[...planTasks.values(),...workTasks.values()].filter(x=>x.employee===this.v.employee&&typeof x.task.matterId==="string"&&isNative(x.task.matterId));
  const e=this.v.employee,owner=this.v.owner;
  const [records,retired,members]=await Promise.all([
   this.store.objectsByIds<MatterRecord>("matter:"+e,candidates.map(x=>x.task.matterId)),
   this.store.objectsByIds(RETIRED_TASK_HISTORY,candidates.map(x=>x.task.id)),
   candidates.length?this.store.all("SELECT kind,id,data FROM objects WHERE (kind,id) IN ("+candidates.map(()=>"(?,?)").join(",")+")",
    ...candidates.flatMap(x=>["matter-members:"+e+":"+x.task.matterId,memberKey(x.task)])):Promise.resolve([]),
  ]);
  const byMember=new Map(members.map(x=>[JSON.stringify([x.kind,x.id]),JSON.parse(x.data) as MatterMember]));
  function bound(t:Task|undefined){
   if(!t?.matterId||retired.has(t.id))return;
   const r=records.get(t.matterId),m=byMember.get(JSON.stringify(["matter-members:"+e+":"+t.matterId,memberKey(t)]));
   return r&&m?{r,m}:undefined;
  }
  for(const id of plans){
   const stored=planTasks.get(id),g=grants.get(id),t=stored?.task,b=bound(t);
   if(!g||stored?.employee!==e||!b||!validRsiGrant(g,b.r,b.m,t,e,owner)){this.rsiGrants.set(id,undefined);continue;}
   const r=g.handoff?await rsiPresentationOrigin(this.store,e,owner,g):b.r;
   if(!r){this.rsiGrants.set(id,undefined);continue;}
   // A linked grant displays the authorized original matter, so its matter
   // tag must come from that same anchor (not a later private grant/work).
   const anchorId=r.anchorTaskId||r.rootTaskId;
   const anchor=g.handoff?await this.task(anchorId):t;
   if(!anchor||anchor.matterId!==r.id){this.rsiGrants.set(id,undefined);continue;}
   this.rsiGrants.set(id,{grant:g,item:{id:r.id,anchor:anchorId,title:cut(r.title||title(anchor)),...taskTagFields(anchor,this.v.share),...(integer(r.createdAt)&&{createdAt:r.createdAt})}});
  }
  for(const t of planRows){
   const target=this.rsiGrants.get(t.id);
   if(target)this.rsiItems.set(t.id,target.item);
  }
  for(const t of workRows){
   const target=this.rsiGrants.get(t.rsiPlan),stored=workTasks.get(t.id),actual=stored?.task,w=workEdges.get(t.id),b=bound(actual);
   if(target&&stored?.employee===e&&b&&validRsiMatterWork(w,b.r,b.m,actual,target.grant))
    this.rsiItems.set(t.id,target.item);
  }
 }
 private async source(t:Shape,displayRegistered=false){
  if(!ordinary(t)||t.matterId&&!displayRegistered||!t.creatorId||!t.chainId||!Number.isSafeInteger(t.chainSeq)||Number(t.chainSeq)<=1||t.locked)return;
  const target=t.businessParentId&&Number.isSafeInteger(t.confirmedBy)&&t.confirmedBy>0?t.businessParentId:
   t.edgeKind==="follow_up"||t.edgeKind==="subtask"?t.parentId:t.edgeKind==="retry"?t.retryOf:undefined;
  if(!target||target===t.id||(!t.businessParentId&&t.origin&&t.origin!==target))return;
  const p=await this.task(target);
  if(!p||!ordinary(p)||p.creatorId!==t.creatorId||p.chainId!==t.chainId||!Number.isSafeInteger(p.chainSeq)||Number(p.chainSeq)<1||Number(p.chainSeq)>=Number(t.chainSeq)||
   !integer(t.createdAt)||!integer(p.createdAt)||p.createdAt>t.createdAt||p.ownerToken!==t.ownerToken||
   t.actorSession!==p.actorSession||t.split&&p.chatSeq===t.chatSeq||!await this.visible(p))return;
  const s=await this.scoped(t);if(!s||s!==await this.scoped(p))return;
  const r=await this.reg(p);if(r&&scopeKey(r.scope)!==s)return;
  // A materialized historical row may keep its proven display lineage,
  // but only if the actual parent still resolves to the same registered
  // matter. This read never alters membership or execution authorization.
  if(t.matterId&&displayRegistered){
   const own=await this.reg(t);if(!own||scopeKey(own.scope)!==s||(await this.item(p))?.id!==own.id)return;
  }
  return p;
 }
 async item(t:Shape):Promise<Item|undefined>{
  if(this.entries.has(t.id))return this.entries.get(t.id);
  if(dedicated(t)){
   await this.primeRsi([t]);const item=this.rsiItems.get(t.id);
   this.entries.set(t.id,item);return item;
  }
  if(!await this.visible(t))return;
  let p=t;const path:Shape[]=[t];
  // Only validated edges with strictly decreasing positive sequence can be
  // followed. Memoize paths within this read: no artificial depth splits.
  for(;;){
   const prev=await this.source(p);if(!prev)break;
   const known=this.entries.get(prev.id);if(known){for(const x of path)this.entries.set(x.id,known);return known;}
   path.push(prev);p=prev;
  }
  const r=await this.reg(p);
  let row:Item;
  if(r){
   const anchor=await this.task(r.anchorTaskId||r.rootTaskId);
   if(anchor&&await this.visible(anchor)&&(await this.reg(anchor))?.id===r.id)row={id:r.id,anchor:anchor.id,title:cut(r.title||title(anchor)),...taskTagFields(anchor,this.v.share),...(integer(r.createdAt)&&{createdAt:r.createdAt}),...(!ordinary(anchor)&&{historical:true as const})};
   else row={id:archiveId(p.id),anchor:p.id,title:cut(title(p)),...taskTagFields(p,this.v.share),...(integer(p.createdAt)&&{createdAt:p.createdAt}),historical:true};
  }else row={id:archiveId(p.id),anchor:p.id,title:cut(title(p)),...taskTagFields(p,this.v.share),...(integer(p.createdAt)&&{createdAt:p.createdAt}),historical:true};
  for(const x of path)this.entries.set(x.id,row);return row;
 }
 // Called only from a real host write to an existing unregistered row.
 // Its *prior* genuine source must still match the task being changed.
 // New tasks, explicit different scope/routes and dangling IDs are not
 // candidates. Existing actual registrations always win over projection.
 async planLegacyWrite(current:Task,scope:MatterScope){
  if(current.matterId||!ordinary(current))return;
  const prior=await this.task(current.id);
  if(!prior||!ordinary(prior)||legacySourceStamp(prior,true)!==legacySourceStamp(current)||!await this.visible(prior))return;
  const expected=scopeKey(scope),old=await this.scoped(prior);
  if(!old||old!==expected)return;
  if(prior.matterId){
   // A sibling's materialization may have made this same root real during
   // the current bulk write. Do not create a second copy from a stale row.
   const r=await this.reg(prior);
   if(r&&scopeKey(r.scope)===expected)return {id:prior.id,stamp:legacySourceStamp(prior,true),matterId:r.id,self:true as const};
   return;
  }
  const parent=await this.source(prior);if(!parent)return;
  const item=await this.item(prior);
  if(!item||item.anchor===prior.id)return;
  const target=await this.task(item.anchor);
  if(!target||!ordinary(target)||await this.scoped(target)!==expected)return;
  const r=await this.reg(target);
  if(target.matterId&&(!r||r.id!==item.id||scopeKey(r.scope)!==expected))return;
  if(!target.matterId&&!item.historical)return;
  // Retain the already proved intermediate old path only for first
  // materialization. If the anchor becomes real before the lock read,
  // this lets the writer verify each actual intervening edge again.
  const path:{id:string;stamp:string}[]=[];
  if(!r){
   let next=parent;
   while(next.id!==target.id){
    path.push({id:next.id,stamp:legacySourceStamp(next,true)});
    const previous=await this.source(next);if(!previous)return;next=previous;
   }
  }
  return {id:target.id,stamp:legacySourceStamp(target,true),matterId:r?.id,self:false as const,path};
 }
 async byTask(id:string){const t=await this.task(id);return t&&this.item(t);}
 /** Owner-only historic source identity for the Bot artifact index. The
  * existing catalogue proves the original task/actor/dialog and its anchor;
  * a catalogue projection never creates a publication or execution grant. */
 async archiveArtifactScope(id:string){
  if(!this.v.mine||this.v.user!==this.v.owner)return;
  const t=await this.task(id);if(!t||!ordinary(t)||!await this.visible(t))return;
  const scope=await this.scoped(t),entry=scope&&await this.item(t);
  if(!scope||!entry)return;
  let binding:string|undefined;
  if(t.matterId){
   const record=await this.reg(t);
   const m=record&&await this.store.object<MatterMember>("matter-members:"+this.v.employee+":"+record.id,memberKey(t));
   if(!record||record.id!==entry.id||scopeKey(record.scope)!==scope||!m?.binding)return;
   binding=m.binding;
  }
  return {entry,scope,binding,owner:deliveryOwnerBinding(t.ownerToken),created:t.createdAt,taskTitle:cut(typeof t.title==="string"?t.title:""),...taskTagFields(t,this.v.share)};
 }

 /** Only a currently active, ordinary, actually scoped task can supply a
  * Bot-wide intention. The catalogue proves identity/lineage; standing
  * display relationships do not become new execution authority. */
 async activeIntentScope(id:string){
  const t=await this.task(id);if(!t||!ordinary(t)||!activeHistory(t.status)||!await this.visible(t))return;
  const scope=await this.scoped(t),entry=scope&&await this.item(t);
  if(!scope||!entry)return;
  let binding:string|undefined;
  if(t.matterId){
   const record=await this.reg(t),m=record&&await this.store.object<MatterMember>("matter-members:"+this.v.employee+":"+record.id,memberKey(t));
   if(!record||record.id!==entry.id||scopeKey(record.scope)!==scope||!m?.binding)return;
   binding=m.binding;
  }
  return {entry,scope,binding,title:cut(typeof t.title==="string"?t.title:""),...taskTagFields(t,this.v.share),registered:!!t.matterId};
 }

 async exact(id:string){
  const old=decodeId(id),r=!old&&isNative(id)?await this.store.object<any>("matter:"+this.v.employee,id):undefined;
  const anchor=old||r?.anchorTaskId||r?.rootTaskId;if(!anchor)return;
  const item=await this.byTask(anchor);return item?.id===id?item:undefined;
 }
 // Only SQL metadata for one keyset page at a time, never employee.state() or
 // full transcripts. Old/unknown IDs are anchored to the actual authorized row.
 private async scan(before:string|undefined,where:string,args:any[],n:number,withIntent=false){
  const bounds=after(before),sql="SELECT id,employee,created,seq,"+shape(this.store,withIntent)+" AS doc FROM employee_tasks WHERE employee=? "+where+
   (bounds.length?" AND (created<? OR (created=? AND seq<?))":"")+" ORDER BY created DESC,seq DESC LIMIT ?";
  const rows=await this.store.all(sql,this.v.employee,...args,...(bounds.length?[bounds[0],...bounds]:[]),n);
  return this.hydrate(rows);
 }
 private async hydrate(rows:any[]){
  const tasks:Shape[]=[];
  for(const r of rows){const t=parse(r);this.cache.set(r.id,t);if(t)tasks.push(t);}
  const registered=tasks.filter(t=>typeof t.matterId==="string"&&isNative(t.matterId));
  const [retired,records,members]=await Promise.all([
   this.store.objectsByIds(RETIRED_TASK_HISTORY,tasks.map(t=>t.id)),
   this.store.objectsByIds<MatterRecord>("matter:"+this.v.employee,registered.map(t=>t.matterId!)),
   registered.length?this.store.all("SELECT kind,id,data FROM objects WHERE (kind,id) IN ("+registered.map(()=>"(?,?)").join(",")+")",
    ...registered.flatMap(t=>["matter-members:"+this.v.employee+":"+t.matterId,memberKey(t)])):Promise.resolve([]),
  ]);
  const memberMap=new Map(members.map(m=>[m.kind+":"+m.id,JSON.parse(m.data) as MatterMember]));
  for(const t of tasks){
   this.retired.set(t.id,retired.has(t.id));
   const r=t.matterId&&records.get(t.matterId),m=memberMap.get("matter-members:"+this.v.employee+":"+t.matterId+":"+memberKey(t));
   this.registered.set(t.id,r&&r.id===t.matterId&&r.scope&&fitsTask(r,this.v.employee,this.v.owner,t)&&m?.taskId===t.id&&m.scopeKey===scopeKey(r.scope)?r:undefined);
  }
  await this.primeRsi(tasks);
  return rows;
 }
 /** Read the active index in small metadata batches, never traverse the
  * historical backlog to estimate activity. The same authorization and
  * registered/legacy/RSI identity projector supplies the canonical entry.
  * This replaces the old 128-row guess, which could hide an older running
  * child behind terminal history. */
 /** The registry/legacy source projector and current creator grant, not
  * simply status, decide whether a request belongs to this reader. */
 private async ownRequest(t:Shape,item:Item):Promise<AttentionRequest|undefined>{
  if(!this.v.attention?.writable||taskCreator(t,this.v.owner)!==this.v.user||t.group||
   t.attentionPrivateOwner&&t.attentionPrivateOwner!==this.v.user||!(ordinary(t)||dedicated(t)&&t.rsiKind==="work"&&this.v.mine))return;
  if(t.status==="review_paused"&&t.rsiKind==="work"&&this.v.mine&&this.v.user===this.v.owner){
   const entry=await this.store.employeeTask(t.id);
   const offer=entry?.employee===this.v.employee&&entry.task&&await rsiPausedWorkOffer(this.store,this.v.employee,this.v.owner,entry.task as Task);
   if(offer&&offer.matter===item.id)return {kind:"resume",task:t.id,title:cut(title(t)),stamp:offer.token};
   return;
  }
  const kind=t.status==="waiting"&&t.humanInput?"input":t.status==="approval"&&t.humanApproval?"approval":undefined;
  if(!kind)return;
  if(ordinary(t)){
   if(t.matterId){
    const record=await this.reg(t);if(!record||record.id!==item.id||record.scope.actorId!==this.v.user)return;
    if(record.scope.kind==="dm"){
     if(t.actorSession!=null){
      // An explicit source must agree; registry membership cannot override it.
      if(await this.scoped(t)!==scopeKey(record.scope))return;
     }else{
      // Host-authorized redispatch can inherit a genuine registered matter
      // without copying chatSource. Resolve that exact registered dialog,
      // not an inferred chain or current/default conversation, and require
      // the original actor's live grant (including the shared DM session).
      const scope=await taskMatterScope(this.store,this.v.employee,this.v.owner,t,record.scope.dialogId);
      if(!scope||scope.kind!=="dm"||scopeKey(scope)!==scopeKey(record.scope)||
       scope.actorId!==scope.ownerId&&!await canUseHistoryDialog(this.store,scope.employeeId,scope.actorId,scope.dialogId))return;
     }
    }else if(record.scope.kind==="direct"&&t.actorSession)return;
   }else if(!await this.scoped(t))return;
  }
  return {kind,task:t.id,title:cut(title(t)),stamp:decisionAttentionStamp(item.id,t.id,kind,t.attentionSeq,t.revision,t.attentionApprovalId)};
 }
 /** The actual actor's private conversation, even for an old task or
  * a dedicated RSI work edge. Do not derive authority from request text. */
 async privateDecisionTask(anchor:string,id:string,dialog:string){
  if(!this.v.attention?.writable||!dialog)return;
  const t=await this.task(id),a=await this.byTask(anchor),item=t&&await this.item(t);
  if(!t||!a||!item||a.anchor!==anchor||item.id!==a.id||taskCreator(t,this.v.owner)!==this.v.user||t.group||
   t.attentionPrivateOwner&&t.attentionPrivateOwner!==this.v.user||
   !(ordinary(t)||dedicated(t)&&t.rsiKind==="work"&&this.v.mine&&this.v.user===this.v.owner))return;
  if(ordinary(t)){
   const r=await this.reg(t);
   if(r&&(r.scope.actorId!==this.v.user||r.scope.kind==="dm"&&r.scope.dialogId!==dialog||r.scope.kind==="group"))return;
   if(t.actorSession&&t.actorSession!==dialog)return;
  }
  return {item,request:await this.ownRequest(t,item)};
 }
 /** Hydrate the bounded exact candidate metadata in batches. No worker
  * state or unrelated task history is loaded to authorize recent replies. */
 async privateDecisionTasks(anchor:string,ids:string[],dialog:string){
  if(!this.v.attention?.writable||!dialog)return new Map<string,NonNullable<Awaited<ReturnType<HistoryCatalog["privateDecisionTask"]>>>>();
  const unique=[...new Set(ids)],missing=unique.filter(id=>!this.cache.has(id));
  for(let i=0;i<missing.length;i+=64){
   const batch=missing.slice(i,i+64);
   await this.hydrate(await this.store.all("SELECT id,employee,"+shape(this.store)+" AS doc FROM employee_tasks WHERE employee=? AND id IN ("+batch.map(()=>"?").join(",")+")",this.v.employee,...batch));
   for(const id of batch)if(!this.cache.has(id))this.cache.set(id,undefined);
  }
  const authorized=new Map<string,NonNullable<Awaited<ReturnType<HistoryCatalog["privateDecisionTask"]>>>>();
  for(const id of unique){const task=await this.privateDecisionTask(anchor,id,dialog);if(task)authorized.set(id,task);}
  return authorized;
 }
 private async personalMarks(){
  const result=new Map<string,{item:Item;mark:PersonalMatterMark}>();if(!this.v.attention)return result;
  for(const mark of await personalActiveMarks(this.store,this.v.attention)){
   let item=await this.exact(mark.matter);
   // A mark on an original legacy root can follow only the genuine
   // materialization of that exact stored source. No title or content guess.
   if(!item&&mark.matter===archiveId(mark.anchor)&&mark.source){
    const edge=await this.store.object<LegacyMatterEdge>(LEGACY_MATTER_EDGE,mark.anchor),t=await this.task(mark.anchor);
    if(t?.matterId&&legacySourceDigest(t,true)===mark.source){
     const record=await this.reg(t);
     if(record?.rootTaskId===mark.anchor)item=await this.exact(record.id);
     else if(edge?.employee===this.v.employee&&edge.source===mark.source&&t.matterId===edge.matter){
      const member=await this.store.object<MatterMember>("matter-members:"+this.v.employee+":"+edge.matter,edge.member);
      if(member?.taskId===mark.anchor&&member.binding===edge.binding)item=await this.exact(edge.matter);
     }
    }
   }
   if(!item)continue;
   const prior=result.get(item.id);
   // Native marks take precedence over a migrated original; an old source
   // may never replace the current explicitly chosen membership.
   if(!prior||mark.matter===item.id)result.set(item.id,{item,mark});
  }
  return result;
 }
 /** A directory read is normal WAL metadata, not a writer lock. After
  * slower publication projection, re-read the exact attention sources and
  * private marks, so a completed/deleted/changed request cannot be returned
  * as a current action just because its earlier directory read was delayed. */
 async attentionCurrent(items:DirectoryItem[]){
  const scope=this.v.attention;if(!scope)return true;
  const fresh=new HistoryCatalog(this.store,this.v),marks=await fresh.personalMarks();
  const states=await personalMatterStates(this.store,scope,items.map(i=>i.id));
  for(const i of items){
   if(!i.attention)continue;
   const mark=marks.get(i.id)?.mark||states.get(i.id);
   if(i.attention.marked!==!!marks.get(i.id)||i.attention.token!==attentionToken(scope,i.id,mark))return false;
   for(const r of i.attention.requests){
    const t=await fresh.task(r.task),current=t&&await fresh.item(t);
    if(!t||current?.id!==i.id||(await fresh.ownRequest(t,current))?.stamp!==r.stamp)return false;
   }
  }
  return true;
 }
 async changeAttention(id:string,marked:boolean,token:string){
  const scope=this.v.attention,item=scope&&await this.exact(id);if(!scope||!item)return "missing" as const;
  const projected=(await this.personalMarks()).get(id)?.mark;
  const mark=projected||(await personalMatterStates(this.store,scope,[id])).get(id);
  const source=id===archiveId(item.anchor)?await this.task(item.anchor):undefined;
  return await setPersonalMatterMark(this.store,scope,id,item.anchor,source&&legacySourceDigest(source,true),mark,token,marked)?"ok" as const:"stale" as const;
 }
 /** Sidebar and chat share the directory's actual authorized personal
  * requests, once per matter. Only indexed unfinished wait candidates;
  * no publication bodies, history scan or manual preference reads. */
 async needsAttentionProjection(){
  const pending=new Set<string>(),attentionRequestIds:string[]=[],requests:{matter:string;request:AttentionRequest}[]=[];
  if(!this.v.attention?.writable)return {needsAttention:0,attentionRequestIds,requests};
  let cursor:string|undefined;
  // Shared readers can never own an RSI worker; their existing index scan
  // need not touch host-review pauses at all.
  const filter=this.v.mine&&this.v.user===this.v.owner?
   "AND active=1 AND status IN ('waiting','approval','review_paused')":"AND active=1 AND status IN ('waiting','approval')";
  for(;;){
   const rows=await this.scan(cursor,filter,[],64);
   for(const row of rows){
    const task=this.cache.get(row.id);
    if(!task||taskCreator(task,this.v.owner)!==this.v.user)continue;
    const item=await this.item(task);
    const request=item&&await this.ownRequest(task,item);
    if(item&&request){pending.add(item.id);attentionRequestIds.push(task.id);requests.push({matter:item.id,request});}
   }
   if(rows.length<64)break;
   const tail=rows.at(-1)!;cursor=tail.created+":"+tail.seq;
  }
  return {needsAttention:pending.size,attentionRequestIds,requests};
 }
 /** A delayed count read must not retain an answered, moved, deleted or
  * replaced human action from the earlier index page. Same request stamp
  * and exact canonical matter identity, without reading legacy preferences. */
 async attentionProjectionCurrent(rows:{matter:string;request:AttentionRequest}[]){
  const fresh=new HistoryCatalog(this.store,this.v);
  for(const {matter,request:r} of rows){
   const task=await fresh.task(r.task),item=task&&await fresh.item(task);
   if(!task||item?.id!==matter||(await fresh.ownRequest(task,item))?.stamp!==r.stamp)return false;
  }
  return true;
 }
 private async activeDirectory(){
  const items=new Map<string,DirectoryItem>();let cursor:string|undefined;
  for(;;){
   const rows=await this.scan(cursor,"AND active=1",[],64);
   for(const row of rows){
    const t=this.cache.get(row.id);if(!t||!activeHistory(t.status))continue;
    const item=await this.item(t);if(!item)continue;
    const state=liveActivity(t.status),prior=items.get(item.id);
    const entry=prior||{...item,activity:state};
    if(!prior||activityRank[state]>activityRank[entry.activity])entry.activity=state;
    if(this.v.attention){
     const request=await this.ownRequest(t,item);
     if(request){entry.attention??={marked:false,requests:[],token:""};entry.attention.requests.push(request);}
    }
    items.set(item.id,entry);
   }
   if(rows.length<64)break;
   const tail=rows.at(-1)!;cursor=tail.created+":"+tail.seq;
  }
  return items;
 }
 private async quietDirectory(active:Map<string,DirectoryItem>,cap:number,start?:string,skip?:string){
  const items:DirectoryItem[]=[];let cursor=start,more=false,firstVisible:Item|undefined;
  // The persisted status/active metadata are maintained together by
  // putEmployeeTask. Retain old/unknown status rows rather than assigning
  // them an invented active state. Still verify all canonical memberships.
  const relevant="AND (active=0 OR status IS NULL OR status NOT IN ('queued','running','recovering','deferred','waiting','approval','review_paused','review_pending','pending','in_progress','blocked','paused'))";
  for(let i=0;i<4;i++){
   const rows=await this.scan(cursor,relevant,[],32);
   for(let k=0;k<rows.length;k++){
    const r=rows[k],item=await this.byTask(r.id);
    if(item&&!active.has(item.id)&&(!skip||eventDigest(item.anchor)!==skip)){
     firstVisible??=item;
     if(item.anchor===r.id)items.push({...item,activity:"quiet"});
    }
    cursor=r.created+":"+r.seq;more=k+1<rows.length||rows.length===32;
    if(items.length===cap)break;
   }
   if(rows.length<32&&items.length!==cap)more=false;
   if(!more||items.length===cap)break;
  }
  // A sparse page at the beginning of an old chain may contain only its
  // children; keep the proved original visible, without manufacturing a new
  // entry or borrowing a currently active matter into the terminal phase.
  if(!start&&!items.length&&firstVisible&&more){items.push({...firstVisible,activity:"quiet"});
   // The original root may be on a later keyset page. Its real stable
   // anchor already occupied a row in this continuation, so do not emit
   // that same thing again when the scanner reaches the root.
   skip=eventDigest(firstVisible.anchor);
  }
  return {items,...(more&&cursor&&{before:cursor}),...(skip&&{skip})};
 }
 async list(before?:string,focus?:string,source?:string,decorate:(items:DirectoryItem[])=>Promise<DirectoryItem[]>=async items=>items){
  const active=await this.activeDirectory(),scope=this.v.attention,marks=await this.personalMarks();
  // Keep old marks on their ordinary/focused directory item, never promote historic work into attention.
  const stamp=eventDigest([this.v.employee,this.v.owner,this.v.user,this.v.mine,scope?.id,[...active.values()]
    .map(i=>[i.id,i.activity,i.attention?.requests.map(r=>[r.kind,r.task,r.stamp]).sort()]).sort((a,b)=>String(a[0])<String(b[0])?-1:String(a[0])>String(b[0])?1:0)]);
  const originalDecorate=decorate;
  decorate=async items=>{
   const result=await originalDecorate(items);
   if(!scope)return result;
   const states=await personalMatterStates(this.store,scope,result.map(i=>i.id));
   return result.map(i=>{const mark=marks.get(i.id)?.mark||states.get(i.id);
    return {...i,attention:{marked:!!marks.get(i.id),requests:i.attention?.requests||[],token:attentionToken(scope,i.id,mark)}};
   });
  };
  const prior=directoryCursor(before);let phase=prior?.phase||"active",reset=false,items:DirectoryItem[]=[],next:string|undefined;
  // A terminal-page continuation only needs the current authorized active
  // identity set. Do not repeatedly fetch all active publication summaries
  // just to page through older finished work.
  if(prior?.phase==="quiet"&&prior.stamp&&prior.stamp!==stamp){phase="active";reset=true;}
  let activeWithProgress:DirectoryItem[]=[];
  if(phase==="active"){
   const all=[...active.values()];
   for(let i=0;i<all.length;i+=directoryPageSize)activeWithProgress.push(...await decorate(all.slice(i,i+directoryPageSize)));
   activeWithProgress.sort(byActiveProgress);
   const orderStamp=eventDigest([stamp,activeWithProgress.map(i=>[i.id,i.activity,i.recent?.key||null,activityTime(i)])]);
   let offset=0;
   if(prior?.phase==="active"){
    if(prior.stamp===orderStamp&&prior.offset<activeWithProgress.length)offset=prior.offset;
    else reset=true;
   }
   items=activeWithProgress.slice(offset,offset+directoryPageSize);
   if(offset+items.length<activeWithProgress.length)next="a:"+orderStamp+":"+(offset+items.length);
  }
  if(!next){
   const quietStart=phase==="quiet"&&!reset&&prior?.phase==="quiet"?prior.after:undefined;
   const skip=phase==="quiet"&&!reset&&prior?.phase==="quiet"?prior.skip:undefined;
   const room=directoryPageSize-items.length;
   if(room){
    const page=await this.quietDirectory(active,room,quietStart,skip);
    items.push(...await decorate(page.items));
    if(page.before)next="q:"+stamp+":"+page.before+(page.skip?":"+page.skip:"");
   }else{
    // This active page ends exactly at the boundary. Another page exists
    // only if the bounded history probe found a row or an unscanned tail.
    const probe=await this.quietDirectory(active,1,quietStart,skip);
    if(probe.items.length||probe.before)next="q:"+stamp+":"+(quietStart||"start")+(skip?":"+skip:"");
   }
  }
  const focused=focus?await this.exact(focus):source?await this.byTask(source):undefined;
  const state=focused&&(items.find(i=>i.id===focused.id)||activeWithProgress.find(i=>i.id===focused.id)||((await decorate([active.get(focused.id)||{...focused,activity:"quiet"}]))[0]));
  return {items,...(next&&{before:next}),...(reset&&{reset:true as const}),...(focus||source?{focused:state||null}:{})};
 }
 // Ordinary registered versions keep the existing recorded timeline. These
 // are exclusively present-tense projections of original unregistered tasks
 // with a proved current display association; they never write an event or
 // promote a historic edge into an execution permission.
 async projectedIntents(id:string,exact?:string):Promise<ProjectedIntent[]>{
  if(!this.v.alignment)return [];
  const entry=await this.byTask(id);
  if(!entry||entry.anchor!==id)return [];
  const native=isNative(entry.id),anchor=await this.task(id);
  if(!anchor||dedicated(anchor))return [];
  let where="AND active=1",args:any[]=[];
  if(native){
   const p=this.store.db.dialect==="sqlite"?"JSON_EXTRACT(data,'$.matterId')":"JSON_UNQUOTE(JSON_EXTRACT(data,'$.matterId'))";
   // Use the active-row index, and only inspect genuinely unbound candidates.
   // Do not scan the registered matter's old terminal execution history.
   where+=" AND ("+p+" IS NULL OR "+p+"='' OR "+p+"='null')";
  }else if(anchor.chainId){where+=" AND chain_id=?";args.push(anchor.chainId);}
  else{where+=" AND id=?";args.push(id);}
  if(exact){if(!projectedIntentKeyPattern.test(exact))return [];where+=" AND seq=?";args.push(Number(exact.slice(17,33)));}
  const result:ProjectedIntent[]=[];let cursor:string|undefined;
  for(;;){
   const rows=await this.scan(cursor,where,args,32,true);
   for(const r of rows){
    const t=this.cache.get(r.id);
    if(!t||!ordinary(t)||native&&t.matterId||!activeHistory(t.status)||
       t.intentOwnerOnly&&(!this.v.mine||t.intentOwnerOnly!==this.v.user)||!integer(Number(r.seq))||Number(r.seq)<=0)continue;
    const v=effectiveIntent(t);if(!v||(await this.item(t))?.id!==entry.id)continue;
    // Both the original-row sequence and effective-version digest are
    // stable. Revalidate every exact lookup; stale versions do not revive.
    const key=order(v.at)+":"+order(Number(r.seq))+":h:"+intentId(v);
    if(exact&&key!==exact)continue;
    result.push({task:t.id,at:v.at,title:cut(title(t)),...taskTagFields(t,this.v.share),goal:v.goal,acceptance:v.acceptance,detail:intentDetail(v),key});
   }
   if(rows.length<32||exact)break;
   const last=rows.at(-1)!;cursor=last.created+":"+last.seq;
  }
  return result.sort((a,b)=>a.key===b.key?0:a.key>b.key?-1:1);
 }
 // The timeline's additional live projection is a current matter read,
 // not the global task sequence. Narrow SQL candidates by the actual
 // registered scope and viewer, then require the existing exact edge
 // resolver before selecting a ceiling or a visible card.
 private async legacyTimelineScope(id:string){
  if(!this.v.alignment)return;
  const entry=await this.byTask(id),anchor=await this.task(id);
  if(!entry||entry.anchor!==id||!anchor)return;
  const native=isNative(entry.id),sqlite=this.store.db.dialect==="sqlite",last=sqlite?"[#-1]":"[last]";
  const expr=(path:string,column="data")=>{const raw="JSON_EXTRACT("+column+",'"+path+"')";return sqlite?raw:"JSON_UNQUOTE("+raw+")";};
  const absent=(p:string)=>"("+p+" IS NULL OR "+p+"='' OR "+p+"='null')";
  // Preserve genuinely falsy historical flags without allowing a string
  // such as "false" to masquerade as an unprotected ownerOnly marker.
  const falsy=(path:string)=>{
   const v=expr(path),type=sqlite?"JSON_TYPE(data,'"+path+"')":"JSON_TYPE(JSON_EXTRACT(data,'"+path+"'))";
   return "("+v+" IS NULL OR "+type+" IN ('null','NULL') OR ("+type+" IN ('text','STRING') AND "+v+"='') OR "+
    (sqlite?type+"='false'":"("+type+"='BOOLEAN' AND "+v+"='false')")+" OR ("+type+" IN ('integer','real','INTEGER','DOUBLE','DECIMAL') AND "+v+"=0))";
  };
  const at="CAST("+expr("$.requirementHistory"+last+".at")+" AS "+(sqlite?"INTEGER":"SIGNED")+")";
  const p=expr("$.matterId"),privatePath="$.deliveryVersions"+last+".ownerOnly",priv=expr(privatePath);
  let where="AND active=1 AND "+at+">0 AND "+at+"<=8640000000000000",args:any[]=[];
  // A private current intent must not even determine a shared reader's
  // raw projection frontier or ceiling. This mirrors the JS ACL check.
  where+=" AND ("+falsy(privatePath)+(this.v.mine?" OR "+priv+"=?":"")+")";
  if(this.v.mine)args.push(this.v.user);
  where+=" AND is_silent=0 AND "+["rsi","schedule","novaVerify"].map(k=>absent(expr("$."+k))).concat(["group","scheduleTemplateId","spawnedFromScheduleTemplateId","dutyId","fromDuty"].map(k=>falsy("$."+k))).join(" AND ");
  where+=" AND NOT EXISTS (SELECT 1 FROM objects retired WHERE retired.kind=? AND retired.id=employee_tasks.id)";args.push(RETIRED_TASK_HISTORY);
  if(native){
   const real=await this.reg(anchor);if(!real||real.id!==entry.id)return;
   where+=" AND "+absent(p)+" AND "+expr("$.creatorId")+"=?";args.push(real.scope.actorId);
   const dialog=expr("$.chatSource.session");
   if(real.scope.kind==="dm"){where+=" AND "+dialog+"=?";args.push(real.scope.dialogId);}
   else where+=" AND "+falsy("$.chatSource.session");
   // A proved old edge always follows the same underlying chain as its
   // registered ancestor. Exclude unrelated chains before reading any
   // payload; the actual historical edge resolver still checks every row.
   where+=" AND chain_id IS NOT NULL AND EXISTS (SELECT 1 FROM employee_tasks linked WHERE linked.employee=? AND linked.chain_id=employee_tasks.chain_id AND "+expr("$.matterId","linked.data")+"=?)";
   args.push(this.v.employee,entry.id);
  }else if(anchor.chainId){where+=" AND chain_id=?";args.push(anchor.chainId);}
  else{where+=" AND id=?";args.push(id);}
  return {entry,native,at,where,args};
 }
 private async legacyTimelineCard(row:any,source:{entry:Item;native:boolean}):Promise<ProjectedIntent|undefined>{
  const a=Number(row.intent_at),seq=Number(row.seq),t=this.cache.get(row.id),v=t&&effectiveIntent(t);
  if(!Number.isSafeInteger(a)||!Number.isSafeInteger(seq))throw Error("Invalid projected intent position");
  if(!t||!v||!ordinary(t)||source.native&&t.matterId||!activeHistory(t.status)||v.at!==a||
     t.intentOwnerOnly&&(!this.v.mine||t.intentOwnerOnly!==this.v.user)||(await this.item(t))?.id!==source.entry.id)return;
  const key=order(a)+":"+order(seq)+":h:"+intentId(v);
  return {task:t.id,at:v.at,title:cut(title(t)),...taskTagFields(t,this.v.share),goal:v.goal,acceptance:v.acceptance,detail:intentDetail(v),key};
 }
 /** Highest *actually visible* current legacy source for this exact matter.
  * Candidates are scoped/indexed active rows only, in small descending
  * sequence pages; stop on the first authorized effective record. A hidden
  * row in this BOT or another BOT cannot change the reader's ceiling. */
 async projectedIntentTimelineCeiling(id:string){
  const scope=await this.legacyTimelineScope(id);if(!scope)return 0;
  let before:number|undefined;
  for(;;){
   const rows=await this.hydrate(await this.store.all("SELECT id,employee,created,seq,"+scope.at+" AS intent_at,"+shape(this.store,true)+" AS doc FROM employee_tasks WHERE employee=? "+scope.where+(before===undefined?"":" AND seq<?")+" ORDER BY seq DESC LIMIT ?",this.v.employee,...scope.args,...(before===undefined?[]:[before]),32));
   for(const row of rows)if(await this.legacyTimelineCard(row,scope))return Number(row.seq);
   if(rows.length<32)return 0;
   before=Number(rows.at(-1)!.seq);
  }
 }
 /** Current-only legacy intent projection in the same key order as the
  * native feed. Consume at most one bounded candidate range at a time;
  * rejected scope/status rows nevertheless advance a non-content frontier. */
 async projectedIntentTimelinePage(id:string,ceiling:number,before:string,size:number){
  const empty={cards:[] as ProjectedIntent[],frontier:"",more:false};
  if(!ceiling)return empty;
  const scope=await this.legacyTimelineScope(id);if(!scope)return empty;
  const {at}=scope;let where=scope.where+" AND seq<=?",args=[...scope.args,ceiling];
  if(before){const a=Number(before.slice(0,16)),seq=Number(before.slice(17,33));where+=" AND ("+at+"<? OR ("+at+"=? AND seq"+(["p","r"].includes(before[34])?"<=":"<")+"?))";args.push(a,a,seq);}
  const rows=await this.hydrate(await this.store.all("SELECT id,employee,created,seq,"+at+" AS intent_at,"+shape(this.store,true)+" AS doc FROM employee_tasks WHERE employee=? "+where+" ORDER BY intent_at DESC,seq DESC LIMIT ?",this.v.employee,...args,size));
  const cards:ProjectedIntent[]=[];let frontier="";
  for(const row of rows){
   const card=await this.legacyTimelineCard(row,scope);
   // Rejected candidate ranges need a monotonic boundary, not an identifier
   // or fingerprint derived from that candidate's private text.
   frontier=card?.key??order(Number(row.intent_at))+":"+order(Number(row.seq))+":h:"+"0".repeat(64);
   if(card)cards.push(card);
  }
  return {cards,frontier,more:rows.length===size};
 }
 // Archived milestones are a read-only projection of proved source
 // records. Unlike the live intent lane, their existence is independent of
 // alignment or task active status. No historical publication is fabricated.
 private async archiveTimelineScope(id:string):Promise<ArchiveTimelineScope|undefined>{
  const entry=await this.byTask(id),anchor=await this.task(id);
  if(!entry||entry.anchor!==id||!anchor||!ordinary(anchor))return;
  const sqlite=this.store.db.dialect==="sqlite",last=sqlite?"[#-1]":"[last]";
  const expr=(path:string,column="data")=>{const raw="JSON_EXTRACT("+column+",'"+path+"')";return sqlite?raw:"JSON_UNQUOTE("+raw+")";};
  const absent=(v:string)=>"("+v+" IS NULL OR "+v+"='' OR "+v+"='null')";
  // Preserve genuinely falsy historical flags without allowing a string
  // such as "false" to masquerade as an unprotected ownerOnly marker.
  const falsy=(path:string)=>{
   const v=expr(path),type=sqlite?"JSON_TYPE(data,'"+path+"')":"JSON_TYPE(JSON_EXTRACT(data,'"+path+"'))";
   return "("+v+" IS NULL OR "+type+" IN ('null','NULL') OR ("+type+" IN ('text','STRING') AND "+v+"='') OR "+
    (sqlite?type+"='false'":"("+type+"='BOOLEAN' AND "+v+"='false')")+" OR ("+type+" IN ('integer','real','INTEGER','DOUBLE','DECIMAL') AND "+v+"=0))";
  };
  const at="CAST("+expr("$.deliveryVersions"+last+".at")+" AS "+(sqlite?"INTEGER":"SIGNED")+")";
  const native=isNative(entry.id),p=expr("$.matterId"),dialog=expr("$.chatSource.session");
  let where="AND is_silent=0 AND "+["rsi","schedule","novaVerify"].map(k=>absent(expr("$."+k))).concat(["group","scheduleTemplateId","spawnedFromScheduleTemplateId","dutyId","fromDuty"].map(k=>falsy("$."+k))).join(" AND "),args:any[]=[];
  where+=" AND NOT EXISTS (SELECT 1 FROM objects retired WHERE retired.kind=? AND retired.id=employee_tasks.id)";args.push(RETIRED_TASK_HISTORY);
  const privatePath="$.deliveryVersions"+last+".ownerOnly",privateVersion=expr(privatePath);
  where+=" AND ("+falsy(privatePath)+(this.v.mine?" OR "+privateVersion+"=?":"")+")";
  if(this.v.mine)args.push(this.v.user);
  if(native){
   const r=await this.reg(anchor);if(!r||r.id!==entry.id)return;
   where+=" AND ("+p+"=? OR ("+absent(p)+" AND chain_id IS NOT NULL AND EXISTS (SELECT 1 FROM employee_tasks linked WHERE linked.employee=? AND linked.chain_id=employee_tasks.chain_id AND "+expr("$.matterId","linked.data")+"=?)))";
   args.push(entry.id,this.v.employee,entry.id);
   where+=" AND (id=? OR "+expr("$.creatorId")+"=?)";args.push(id,r.scope.actorId);
   if(r.scope.kind==="dm"){where+=" AND (id=? OR "+dialog+"=?)";args.push(id,r.scope.dialogId);}
   else where+=" AND "+absent(dialog);
  }else if(anchor.chainId&&anchor.creatorId){
   where+=" AND chain_id=? AND "+expr("$.creatorId")+"=?";args.push(anchor.chainId,anchor.creatorId);
   if(anchor.actorSession){where+=" AND "+dialog+"=?";args.push(anchor.actorSession);}
   else where+=" AND "+absent(dialog);
  }else{where+=" AND id=?";args.push(id);}
  // Seek actual possible legacy-business edges, not every historical
  // execution/done record on a long matter.
  const edge="(chain_id IS NOT NULL AND ("+expr("$.edgeKind")+" IN ('follow_up','retry') OR (NOT "+absent(expr("$.businessParentId"))+" AND CAST("+expr("$.routing.confirmedBy")+" AS "+(sqlite?"INTEGER":"SIGNED")+")>0)) AND ("+absent(p)+" OR EXISTS (SELECT 1 FROM objects historical WHERE historical.kind='"+LEGACY_MATTER_EDGE+"' AND historical.id=employee_tasks.id)))";
  return {entry,at,edge,where,args};
 }
 private async archivedVersion(task:Task,v:DeliveryVersion){
  if(!validTime(v.at)||v.ownerOnly||!isFinalDeliveryVersionStatus(v.status)||!v.revisionFamily||
     await this.store.object("matter-report-release",v.id))return false;
  const bound=(await this.store.matterReportRefs([v.id])).get(v.id);
  if(!bound||bound.employee!==this.v.employee||bound.task!==task.id||bound.owner!==deliveryOwnerBinding(task.owner?.token)||
    bound.groupId||bound.frame!==v.revisionFamily||!bound.session)return false;
  const c=await retiredContext(this.store,bound.session);
  return !c?.whole&&c?.generation===bound.generation?bound:undefined;
 }
 private async archiveTimelineCard(row:ArchiveCandidate,scope:ArchiveTimelineScope,exact?:string):Promise<ProjectedArchiveEvent|undefined>{
  const t=this.cache.get(row.id),n=Number(row.seq),when=Number(row.event_at);
  if(!t||!ordinary(t)||!validTime(n)||!validTime(when)||(await this.item(t))?.id!==scope.entry.id)return;
  // All edges still use the same scope/creator/chain/time resolver that
  // made the historic directory association valid in the first place.
  const p=await this.source(t,true);
  if(row.event_kind==="a"){
   // Do not turn an ordinary registered execution into user-facing
   // historical progress. The old first-write transaction alone may retain
   // a source fingerprint; no creation-date/title guesses for other rows.
   if(t.matterId){
    const [marker,member]=await Promise.all([
      this.store.object<LegacyMatterEdge>(LEGACY_MATTER_EDGE,t.id),
      this.store.object<MatterMember>("matter-members:"+this.v.employee+":"+t.matterId,memberKey(t))
    ]);
    if(!marker||!member||marker.employee!==this.v.employee||marker.matter!==t.matterId||marker.member!==memberKey(t)||
       !member.binding||marker.binding!==member.binding||marker.source!==legacySourceDigest(t,true))return;
   }
   if(!p||t.id===scope.entry.anchor||t.createdAt!==when||Number(row.created)!==when||
      (t.edgeKind!=="follow_up"&&t.edgeKind!=="retry"&&!(t.businessParentId&&Number(t.confirmedBy)>0)))return;
   const label=t.edgeKind==="retry"?"重新处理":"继续处理",key=archiveKey(when,n,"a",[t.id,p.id,legacySourceStamp(t,true)]);
   if(exact&&exact!==key)return;
   return {key,at:when,kind:"history_edge",title:label+"："+cut(title(t)),text:"基于："+cut(title(p)),detail:cut(title(t))+"；来源："+cut(title(p)),task:t.id,...taskTagFields(t,this.v.share),sourceTask:p.id};
  }
  // The bounded original metadata identifies a saved version, not a
  // successful publication. Read only exact snapshot header and version
  // references (never the body, proof or archived program output).
  const stored=(await this.store.matterTasksByIds([t.id],["report"])).get(t.id),full=stored?.employee===this.v.employee?stored.task as Task:undefined;
  if(!full||full.id!==t.id||!ordinary(full)||!["done","sealed","stopped","cancelled","failed"].includes(full.status)||
     (full.matterId??null)!==(t.matterId??null)||full.creatorId!==t.creatorId||full.createdAt!==t.createdAt)return;
  const vs=full.deliveryVersions||[],last=vs.at(-1);
  if(!last||last.ownerOnly||!isFinalDeliveryVersionStatus(last.status))return;
  const versionKey=(v:DeliveryVersion)=>archiveKey(v.at,n,"r",[full.id,v.id,v.revisionFamily]);
  const v=exact?vs.find(v=>validTime(v.at)&&versionKey(v)===exact):last;
  if(!v||v.at!==when||v.revisionFamily!==last.revisionFamily)return;
  const snapshot=await this.archivedVersion(full,v);if(!snapshot)return;
  const older=vs.slice(0,vs.indexOf(v)).reverse().find(x=>x.revisionFamily===v.revisionFamily&&!x.ownerOnly&&
     isFinalDeliveryVersionStatus(x.status)&&validTime(x.at));
  const previous=older&&await this.archivedVersion(full,older)?versionKey(older):undefined;
  // A saved report and a genuine release may occupy the SAME registered
  // frame only when the current member binding agrees. This internal
  // identity is for the unified rail's dedupe, not an archive grant.
  let nativeFamily:string|undefined,saveWitness=false;
  if((snapshot.savedMatter!==undefined||snapshot.savedMember!==undefined)&&t.matterId!==scope.entry.id)return;
  if(t.matterId===scope.entry.id&&isNative(scope.entry.id)){
   const r=await this.reg(t),m=r&&await this.store.object<MatterMember>("matter-members:"+this.v.employee+":"+r.id,memberKey(t));
   if(r?.id===scope.entry.id&&m?.binding&&m.taskId===t.id&&m.scopeKey===scopeKey(r.scope)){
    // An explicitly witnessed original save cannot be relabeled after an
    // unrelated matter assignment or a remove-and-attach incarnation.
    if(snapshot.savedMatter!==undefined||snapshot.savedMember!==undefined){
     if(snapshot.savedMatter!==r.id||snapshot.savedMember!==m.binding)return;
     const original=await this.store.one("SELECT employee,task,owner FROM sessions WHERE id=?",snapshot.session);
     if(original?.employee!==this.v.employee||original.task!==t.id||original.owner!==this.v.owner)return;
     // The owner archive projector also verifies the original actor's
     // current dialog scope. If that cannot be proved, preserve the old
     // archive entry instead of hiding a version behind a dead locator.
     saveWitness=await this.scoped(t)===scopeKey(r.scope);
    }
    nativeFamily=eventDigest([this.v.employee,r.id,t.id,m.binding,"report",v.revisionFamily]);
   }
  }
  return {key:versionKey(v),at:v.at,kind:"archive_report",title:"归档报告："+cut(title(t)),text:p?"基于："+cut(title(p)):"原记录保存的报告",
    detail:"这是当时保存的报告，未将归档时间视为另一次发布。",task:t.id,...taskTagFields(t,this.v.share),version:v.id,...(p&&{sourceTask:p.id}),...(previous&&{older:previous}),...(nativeFamily&&{nativeFamily,archiveRank:v.number}),...(saveWitness&&{saveWitness:true})};
 }
 /** Exact visible frontier from bounded candidates of THIS matter only, not
  * a BOT-wide/global sequence that can disclose unrelated private activity. */
 async projectedArchiveTimelineCeiling(id:string,cutoff:number){
  const scope=await this.archiveTimelineScope(id);if(!scope)return 0;
  let next:number|undefined;
  for(;;){
   const rows=await this.hydrate(await this.store.all("SELECT id,employee,created,seq,"+scope.at+" AS version_at,"+shape(this.store)+" AS doc FROM employee_tasks WHERE employee=? "+scope.where+
     (next===undefined?"":" AND seq<?")+" AND (("+scope.edge+" AND id<>?) OR (status IN ('done','sealed','stopped','cancelled','failed') AND "+scope.at+">0 AND "+scope.at+"<=?)) ORDER BY seq DESC LIMIT ?",
     this.v.employee,...scope.args,...(next===undefined?[]:[next]),id,cutoff,32));
   for(const r of rows){
    if(await this.archiveTimelineCard({...r,event_kind:"a",event_at:Number(r.created)},scope)||
      Number(r.version_at)<=cutoff&&await this.archiveTimelineCard({...r,event_kind:"r",event_at:Number(r.version_at)},scope))
      return Number(r.seq);
   }
   if(rows.length<32)return 0;
   next=Number(rows.at(-1)!.seq);
  }
 }
 /** Bounded SQL seeks in both archived milestone streams; their combined
  * frontier is in the same stable at/seq/type order as the native feed. */
 async projectedArchiveTimelinePage(id:string,ceiling:number,cutoff:number,before:string,size:number){
  const empty={cards:[] as ProjectedArchiveEvent[],frontier:"",more:false};
  if(!ceiling)return empty;
  const scope=await this.archiveTimelineScope(id);if(!scope)return empty;
  const seek=async(kind:"a"|"r")=>{
   const at=kind==="a"?"created":scope.at;
   let where=scope.where+" AND seq<=? AND "+at+">0 AND "+at+"<=8640000000000000",args:any[]=[...scope.args,ceiling];
   if(kind==="a"){where+=" AND "+scope.edge+" AND id<>?";args.push(id);}
   else{where+=" AND status IN ('done','sealed','stopped','cancelled','failed') AND "+at+"<=?";args.push(cutoff);}
   if(before){
    const a=Number(before.slice(0,16)),seq=Number(before.slice(17,33)),equal=before[34]&&kind<before[34];
    where+=" AND ("+at+"<? OR ("+at+"=? AND seq"+(equal?"<=":"<")+"?))";args.push(a,a,seq);
   }
   return await this.store.all("SELECT id,employee,created,seq,"+at+" AS event_at,'"+kind+"' AS event_kind,"+shape(this.store)+" AS doc FROM employee_tasks WHERE employee=? "+where+" ORDER BY event_at DESC,seq DESC LIMIT ?",this.v.employee,...args,size);
  };
  const [edges,reports]=await Promise.all([seek("a"),seek("r")]);
  const raw=[...edges,...reports].sort((a,b)=>Number(b.event_at)-Number(a.event_at)||Number(b.seq)-Number(a.seq)||b.event_kind.localeCompare(a.event_kind));
  const rows=await this.hydrate(raw.slice(0,size)),cards:ProjectedArchiveEvent[]=[];let frontier="";
  for(const row of rows){
   const card=await this.archiveTimelineCard(row,scope);
   frontier=card?.key??order(Number(row.event_at))+":"+order(Number(row.seq))+":"+row.event_kind+":"+"0".repeat(64);
   if(card)cards.push(card);
  }
  return {cards,frontier,more:raw.length>size||edges.length===size||reports.length===size};
 }
 async projectedArchiveExact(id:string,k:string):Promise<ProjectedArchiveEvent|undefined>{
  if(!projectedArchiveKeyPattern.test(k))return;
  const scope=await this.archiveTimelineScope(id);if(!scope)return;
  const seq=Number(k.slice(17,33)),when=Number(k.slice(0,16)),kind=k[34] as "a"|"r";
  const rows=await this.hydrate(await this.store.all("SELECT id,employee,created,seq,"+shape(this.store)+" AS doc FROM employee_tasks WHERE employee=? "+scope.where+" AND seq=? LIMIT 1",this.v.employee,...scope.args,seq));
  return rows[0]?await this.archiveTimelineCard({...rows[0],event_kind:kind,event_at:when},scope,k):undefined;
 }
 /** This lane describes executions, not deliverables. Read only bounded
  * metadata of the selected matter, ordered by recorded activity globally.
  * The cursor covers scanned rows even when retired or unrelated legacy
  * candidates were rejected; an empty filtered page can still have more. */
 private activityProjection(t:Shape,r:{activity_at?:number}):MatterActivity|undefined{
   // A dedicated RSI plan is a delegation, not a completed execution;
   // scans/quiet checks never masquerade as new work.
   if(dedicated(t)&&t.rsiKind!=="work"||t.rsiKind==="scan"||t.silent&&t.status==="done")return;
   const status=isPendingDeliveryReview(t)?"review_pending":t.status;
   const done=["done","completed","failed","stopped","cancelled","sealed"].includes(status);
   const value=Number(r.activity_at),at=Number.isSafeInteger(value)&&value>0&&value<=8640000000000000?value:undefined;
   const when=done&&integer(t.finishedAt)&&Number(t.finishedAt)>0?"finished":Number(t.lastProgressAt)>0?"progress":"created";
   // Real progress of this exact assigned work may be explained, but
   // terminal results require a publication receipt. Even the owner cannot
   // derive one from mutable completion fields or an owner-only draft.
   const privateOwner=t.deliveryVersions?.at(-1)?.ownerOnly;
   const mayReadNote=!done&&taskCreator(t,this.v.owner)===this.v.user&&!privateOwner&&
     !["approval","waiting","review_pending","review_paused"].includes(status);
   const note=mayReadNote&&(boundedNote(t.lastProgressText)||boundedNote(t.queueReason));
   return {task:t.id,title:cut(title(t)),status,...(at&&{at}),when,
    ...(isPartialDelivery(t)&&{partial:true}),...taskTagFields(t,this.v.share),...(note&&{note,noteKind:"progress" as const})};
 }
 private async activitySource(id:string,exactTasks?:string[]){
  const anchor=await this.task(id),entry=anchor&&await this.item(anchor);
  if(!anchor||!entry||entry.anchor!==id)return;
  const sqlite=this.store.db.dialect==="sqlite",scalar=(column:string,path:string)=>sqlite?"JSON_EXTRACT("+column+",'"+path+"')":"JSON_UNQUOTE(JSON_EXTRACT("+column+",'"+path+"'))";
  const num=(path:string)=>"CAST("+scalar("data",path)+" AS "+(sqlite?"INTEGER":"SIGNED")+")";
  const status=scalar("data","$.status"),terminal="("+status+" IN ('done','completed','failed','stopped','cancelled','sealed','deleted'))";
  const last=sqlite?"[#-1]":"[last]";
  const atSql="CASE WHEN "+terminal+" AND "+num("$.finishedAt")+">0 THEN "+num("$.finishedAt")+" WHEN "+num("$.progress"+last+".at")+">0 THEN "+num("$.progress"+last+".at")+" ELSE created END";
  const activeSql="CASE WHEN "+terminal+" THEN 0 ELSE 1 END";
  let where="",args:any[]=[];
  if(exactTasks?.length){where="AND id IN ("+exactTasks.map(()=>"?").join(",")+")";args=[...exactTasks];}
  else if(!isNative(entry.id)){
   where=anchor.chainId?"AND chain_id=?":"AND id=?";args=[anchor.chainId||id];
  }else{
   // Use the authoritative member-kind index and task/chain index to
   // form the candidate set before ranking it. This is not an employee-wide
   // history fetch or a search across unrelated matter IDs.
   const memberKind="matter-members:"+this.v.employee+":"+entry.id;
   const members="SELECT "+scalar("data","$.taskId")+" FROM objects WHERE kind=?";
   where="AND id IN ("+members+" UNION SELECT id FROM employee_tasks WHERE employee=? AND chain_id IN (SELECT chain_id FROM employee_tasks WHERE employee=? AND id IN ("+members+") AND chain_id IS NOT NULL)";
   args=[memberKind,this.v.employee,this.v.employee,memberKind];
   if(this.v.mine&&this.v.owner===this.v.user){
    // The origin scope can also own exact handoff work. This merely selects
    // candidates from recorded work and grant edges, never trusts them:
    // primeRsi validates grant+work+member+owner before presentation.
    where+=" UNION SELECT id FROM objects WHERE kind=? AND "+scalar("data","$.employee")+"=? AND "+scalar("data","$.owner")+"=? AND "+scalar("data","$.plan")+" IN (SELECT id FROM objects WHERE kind=? AND "+scalar("data","$.employee")+"=? AND "+scalar("data","$.owner")+"=? AND (id=? OR "+scalar("data","$.handoff.matterId")+"=?))";
    args.push(RSI_MATTER_WORK,this.v.employee,this.v.owner,RSI_MATTER_GRANT,this.v.employee,this.v.owner,anchor.id,entry.id);
   }
   where+=")";
  }
  const from=" FROM employee_tasks WHERE employee=? "+where;
  return {entry,base:"SELECT id,employee,created,seq,"+shape(this.store,false,true)+" AS doc,"+activeSql+" AS activity_active,"+atSql+" AS activity_at"+from,taskIds:"SELECT id"+from,args};
 }
 /** Recent notices and replies must not depend on the currently loaded
  * activity page. Candidate IDs use the same matter/chain/RSI edge index;
  * the caller still proves each exact actor and item before presenting it. */
 async recentPrivateDecisions(anchor:string,dialog:string){
  if(!this.v.attention?.writable||!dialog)return [];
  const source=await this.activitySource(anchor);if(!source)return [];
  return this.store.matterDecisionMessages(dialog,[],{sql:source.taskIds,args:[this.v.employee,...source.args]});
 }
 private async timelineActivityRecord(row:any,entry:Item):Promise<TimelineActivity|undefined>{
  const seq=Number(row.seq),at=Number(row.activity_at),t=this.cache.get(row.id);
  if(!t||!validTime(at)||!Number.isSafeInteger(seq)||seq<0||(await this.item(t))?.id!==entry.id)return;
  const activity=this.activityProjection(t,row);if(!activity)return;
  return {key:order(at)+":"+order(seq)+":p:"+eventDigest(t.id),activity};
 }
 /** The greatest authorized activity creation sequence, not a BOT-wide task
  * count. An unrelated/private record must not move another user's cursor. */
 async activityTimelineCeiling(id:string,cutoff:number){
  const src=await this.activitySource(id);if(!src)return 0;
  let cursor:number|undefined;
  for(;;){
   const rows=await this.hydrate(await this.store.all("SELECT * FROM ("+src.base+") AS activity WHERE activity_at<=?"+(cursor===undefined?"":" AND seq<?")+" ORDER BY seq DESC LIMIT 32",this.v.employee,...src.args,cutoff,...(cursor===undefined?[]:[cursor])));
   for(const row of rows)if(await this.timelineActivityRecord(row,src.entry))return Number(row.seq);
   if(rows.length<32)return 0;cursor=Number(rows.at(-1)!.seq);
  }
 }
 /** Order by actual timestamp, never by active status. A bounded seek shares
  * the same order-key space and frontier as publication and intent pages. */
 async activityTimelinePage(id:string,ceiling:number,cutoff:number,before:string,size:number){
  const empty={cards:[] as TimelineActivity[],frontier:"",more:false};
  if(!ceiling)return empty;
  const src=await this.activitySource(id);if(!src)return empty;
  let bounds=" WHERE activity_at<=? AND seq<=?",args:any[]=[cutoff,ceiling];
  if(before){const at=Number(before.slice(0,16)),seq=Number(before.slice(17,33));
   // Native keys end after the sequence; suffixes are ordered a,h,p,r.
   // Only r sorts after an activity with the same timestamp and sequence.
   bounds+=" AND (activity_at<? OR (activity_at=? AND seq"+(before[34]==="r"?"<=":"<")+"?))";args.push(at,at,seq);}
  const rows=await this.hydrate(await this.store.all("SELECT * FROM ("+src.base+") AS activity"+bounds+" ORDER BY activity_at DESC,seq DESC LIMIT ?",this.v.employee,...src.args,...args,size));
  const cards:TimelineActivity[]=[];let frontier="";
  for(const row of rows){
   const card=await this.timelineActivityRecord(row,src.entry);
   // Rejected ranges advance with no identity derived from private content.
   frontier=card?.key??order(Number(row.activity_at))+":"+order(Number(row.seq))+":p:"+"0".repeat(64);
   if(card)cards.push(card);
  }
  return {cards,frontier,more:rows.length===size};
 }
 /** Exact same visible status for a batch of already authorized publications;
  * the item() resolver is still the membership and recipient gate. */
 async activityTimelineTasks(id:string,tasks:string[]){
  if(!tasks.length)return [];
  const src=await this.activitySource(id,[...new Set(tasks)]);if(!src)return [];
  const rows=await this.hydrate(await this.store.all(src.base,this.v.employee,...src.args));
  const cards:TimelineActivity[]=[];
  for(const row of rows){const card=await this.timelineActivityRecord(row,src.entry);if(card)cards.push(card);}
  return cards;
 }
 /** Only the prefix a reader has actually crossed, plus executions whose
  * published result was crossed first. The latter can have an older activity
  * timestamp. Indexed original matter membership and live reader proof are
  * the same as for ordinary activity pages. Never scan the unread backlog
  * merely to seal the first page. */
 async activityTimelinePrefix(id:string,ceiling:number,cutoff:number,tail:string,reportStream:string,reportCeiling:number){
  const src=ceiling?await this.activitySource(id):undefined,cards:TimelineActivity[]=[];if(!src)return cards;
  const sqlite=this.store.db.dialect==="sqlite",scalar=(path:string)=>sqlite?"JSON_EXTRACT(data,'"+path+"')":"JSON_UNQUOTE(JSON_EXTRACT(data,'"+path+"'))";
  const at=Number(tail.slice(0,16)),seq=Number(tail.slice(17,33));
  // An equal native key sorts before suffix p. A suffix a/h likewise
  // precedes p; only r sorts after it.
  let range="(activity_at>? OR (activity_at=? AND seq"+(tail[34]==="r"?">":">=")+"?)",args:any[]=[at,at,seq];
  if(reportStream){
   range+=" OR id IN (SELECT "+scalar("$.task")+" FROM objects WHERE kind=? AND id>=? AND "+scalar("$.kind")+"='report' AND CAST("+scalar("$.seq")+" AS "+(sqlite?"INTEGER":"SIGNED")+")<=?"+(this.v.mine?"":" AND JSON_EXTRACT(data,'$.rsiGrant') IS NULL")+")";
   args.push(reportStream,tail,reportCeiling);
  }
  range+=")";
  let cursor:number|undefined;
  for(;;){
   const rows=await this.hydrate(await this.store.all("SELECT * FROM ("+src.base+") AS activity WHERE activity_at<=? AND seq<=? AND "+range+(cursor===undefined?"":" AND seq<?")+" ORDER BY seq DESC LIMIT 64",this.v.employee,...src.args,cutoff,ceiling,...args,...(cursor===undefined?[]:[cursor])));
   for(const row of rows){const c=await this.timelineActivityRecord(row,src.entry);if(c)cards.push(c);}
   if(rows.length<64)break;cursor=Number(rows.at(-1)!.seq);
  }
  return cards;
 }
 async activity(id:string,before?:string,exactTask?:string){
  const src=await this.activitySource(id,exactTask?[exactTask]:undefined);if(!src)return;
  const records:MatterActivity[]=[];let cursor=before,more=false;
  for(let i=0;i<3;i++){
   const bounds=activityAfter(cursor);
   const base=src.base;
   const rows=await this.hydrate(await this.store.all("SELECT * FROM ("+base+") AS activity"+(bounds.length?" WHERE (activity_active<? OR (activity_active=? AND (activity_at<? OR (activity_at=? AND seq<?))))":"")+" ORDER BY activity_active DESC,activity_at DESC,seq DESC LIMIT ?",this.v.employee,...src.args,...(bounds.length?[bounds[0],bounds[0],bounds[1],bounds[1],bounds[2]]:[]),20));
   for(let k=0;k<rows.length;k++){
    const r=rows[k],t=this.cache.get(r.id),m=t&&await this.item(t);
    if(t&&m?.id===src.entry.id){const value=this.activityProjection(t,r);if(value)records.push(value);}
    cursor=r.activity_active+":"+r.activity_at+":"+r.seq;more=k+1<rows.length||rows.length===20;if(records.length===15)break;
   }
   if(rows.length<20&&records.length!==15)more=false;
   if(exactTask||!more||records.length===15)break;
  }
  return {id:src.entry.id,records,...(!exactTask&&more&&{before:cursor})};
 }
 async records(id:string,before?:string,intents=false,includeOriginalVersion=true){
  const anchor=await this.task(id),entry=anchor&&await this.item(anchor);
  if(!anchor||!entry||entry.anchor!==id)return;
  if(dedicated(anchor))return {id:entry.id,records:[]};
  if(intents){
   const bounds=after(before);
   const eligible=(await this.projectedIntents(id)).filter(v=>!bounds.length||v.at<bounds[0]||v.at===bounds[0]&&Number(v.key.slice(17,33))<bounds[1]);
   const records=eligible.slice(0,15),tail=records.at(-1);
   return {id:entry.id,records:records.map(({detail:_,...r})=>r),...(eligible.length>15&&tail&&{before:tail.at+":"+Number(tail.key.slice(17,33))})};
  }
  let where="",args:any[]=[];
  if(!isNative(entry.id)){
   if(anchor.chainId){where="AND chain_id=?";args=[anchor.chainId];}
   else{where="AND id=?";args=[id];}
  }else{
   // All registered members (even when they span execution chains), plus
   // unbound rows on those chains. Resolver still validates every edge.
   const p=this.store.db.dialect==="sqlite"?"JSON_EXTRACT(data,'$.matterId')":"JSON_UNQUOTE(JSON_EXTRACT(data,'$.matterId'))";
   where="AND ("+p+"=? OR chain_id IN (SELECT DISTINCT chain_id FROM employee_tasks WHERE employee=? AND chain_id IS NOT NULL AND "+p+"=?))";args=[entry.id,this.v.employee,entry.id];
  }
  const records:{task:string;at?:number;title:string;version?:string;goal?:string;acceptance?:string}[]=[];let cursor=before,more=false;
  for(let i=0;i<3;i++){
   const rows=await this.scan(cursor,where,args,20);
   for(let k=0;k<rows.length;k++){
    const r=rows[k],t=this.cache.get(r.id),m=t&&await this.item(t);
    if(t&&m?.id===entry.id){
     const base={task:t.id,...(integer(t.createdAt)&&{at:t.createdAt}),title:cut(title(t))};
     if(includeOriginalVersion&&ordinary(t)&&t.status==="done"){
      const full=(await this.store.employeeTask(t.id))?.task as Task|undefined;
      const saved=full&&await publishedHistory(this.store,this.v.employee,full);
      // An immutable archive establishes that this report can be read. It
      // does not establish a complete public conclusion summary. Keep an
      // exact original pointer, never present a truncated opening as proof.
      records.push({...base,...(saved&&{version:saved.version})});
     }else records.push(base);
    }
    cursor=r.created+":"+r.seq;more=k+1<rows.length||rows.length===20;if(records.length===15)break;
   }
   if(rows.length<20&&records.length!==15)more=false;
   if(!more||records.length===15)break;
  }
  return {id:entry.id,records,...(more&&{before:cursor})};
 }
}
