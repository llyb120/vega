// Current intentions are a live, read-only projection, not an immutable
// historical publication feed. Only the actual effective task version and
// actually accepted native history in that same scope/membership may appear.
import {createHash,createCipheriv,createDecipheriv,randomBytes} from "node:crypto";
import type {Store} from "./store";
import type {Task} from "./employee";
import {HistoryCatalog,activeHistory} from "./historical-matters";
import {effectiveIntent,validIntent,intentId,intentDetail,type RequirementVersion} from "./matter-intent-projection";
import {memberKey,currentMatterReply,registeredMatter,type MatterRecord} from "./matters";
import {readRsiMatterGrant,rsiPresentationOrigin,validRsiCadenceRevision,type RsiMatterGrant} from "./rsi-matter";
import {contextRsiInterval,currentRsiPlan} from "./rsi";
import {projectRsiStatus,type RsiStatus} from "./rsi-status";
import {taskTagFields,taskCreator,taskDialogSource,historyPublicationGrant,getShare} from "./bot-sharing";
import {modelHistoryMessage} from "./retired-task-history";
import {RETIRED_TASK_HISTORY} from "./retired-task-history";
import {alignmentEnabled} from "./requirement-alignment";
import type {ReadView} from "./matter-outcomes";
const digest=(x:unknown)=>createHash("sha256").update(JSON.stringify(x)).digest("hex");
const order=(n:number)=>String(n).padStart(16,"0");
const legal=(n:unknown):n is number=>Number.isSafeInteger(n)&&Number(n)>0&&Number(n)<=8640000000000000;
const statuses=["queued","running","recovering","deferred","waiting","approval","review_paused","review_pending","pending","in_progress","blocked","paused"];
const exactPattern=/^[A-Za-z0-9_-]{1,684}\.[a-f0-9]{64}$/;
type Position={at:number;seq:number};
type CandidateRow={id:string;seq:number;intent_at?:number};
type Ref={kind:string;task:string;src:string;member:string;binding?:string;at:number;seq:number;privateIntent?:boolean};
export type ActiveIntentCorrectionRef={key:string;slot:string;task:string;matterId:string;anchorTaskId:string;revision:number;fence:string};
type Card={key:string;slot:string;at:number;task:string;taskTitle:string;tag?:string;status:string;matter:{id:string;anchor:string;title:string};version:number;current:boolean;rsiGrant?:true;title:string;text:string;detail?:string;intentFields?:{label:string;value:string}[];older?:string;newer?:string;legacy?:true;rsiStatus?:RsiStatus};
type CatalogueScope=NonNullable<Awaited<ReturnType<HistoryCatalog["activeIntentScope"]>>>;
type Projected={current:Card;versions:Card[];pos:Position};
function keyFor(e:string,t:Task,s:CatalogueScope,v:RequirementVersion){
 // Task id is already part of its authorized display locator, but no raw
 // server-global row seq or neighboring private activity leaves this route.
 return Buffer.from(t.id).toString("base64url")+"."+digest([e,t.id,s.scope,s.binding??null,intentId(v)]);
}
function taskFromKey(key:string){
 if(!exactPattern.test(key))return;
 const encoded=key.split(".")[0],task=Buffer.from(encoded,"base64url").toString("utf8");return task&&Buffer.from(task).toString("base64url")===encoded?task:undefined;
}
function privateAllowed(t:Task,view:ReadView){const p=t.deliveryVersions?.at(-1)?.ownerOnly;return !p||view.mine&&p===view.user;}
function intentAt(store:Store){
 const sqlite=store.db.dialect==="sqlite",raw="JSON_EXTRACT(data,'$.requirementHistory"+(sqlite?"[#-1]":"[last]")+".at')";
 return "CAST("+(sqlite?raw:"JSON_UNQUOTE("+raw+")")+" AS "+(sqlite?"INTEGER":"SIGNED")+")";
}
async function candidateRows(store:Store,e:string,before:Position|undefined,size:number,view:ReadView):Promise<CandidateRow[]>{
 const native=intentAt(store);
 const field=(path:string)=>store.db.dialect==="sqlite"?"JSON_EXTRACT(data,'"+path+"')":"JSON_UNQUOTE(JSON_EXTRACT(data,'"+path+"'))";
 // No private grant text or original message is read on shared paths.
 const at=view.mine?"CASE WHEN "+field("$.rsi.kind")+"='plan' AND "+field("$.rsi.source")+"='chat' THEN created ELSE "+native+" END":native;
 // Only indexed live rows; no historical task, report body or transcript
 // scan. SQL sorts live candidate metadata; current authorization determines
 // the actual emitted page and sealed cursor, not a raw candidate frontier.
 const last=store.db.dialect==="sqlite"?"[#-1]":"[last]",privacy="JSON_EXTRACT(data,'$.deliveryVersions"+last+".ownerOnly')";
 const privateFilter=view.mine?"":" AND ("+privacy+" IS NULL OR "+(store.db.dialect==="sqlite"?"JSON_TYPE(data,'$.deliveryVersions"+last+".ownerOnly')='null'":"JSON_TYPE("+privacy+")='NULL'")+")";
 const where="employee=? AND active=1 AND status IN ("+statuses.map(()=>"?").join(",")+") AND is_silent=0 AND group_id IS NULL AND "+at+">0 AND "+at+"<=8640000000000000"+privateFilter;
 return await store.all("SELECT id,seq,"+at+" AS intent_at FROM employee_tasks WHERE "+where+
  (before?" AND ("+at+"<? OR ("+at+"=? AND seq<?))":"")+" ORDER BY intent_at DESC,seq DESC LIMIT ?",e,...statuses,...(before?[before.at,before.at,before.seq]:[]),size) as CandidateRow[];
}
function scope(store:Store,e:string,owner:string,view:ReadView){return new HistoryCatalog(store,{employee:e,owner,user:view.user,mine:view.mine,alignment:view.alignment,share:view.share});}
async function acceptedVersions(store:Store,e:string,t:Task,s:CatalogueScope,view:ReadView,current:RequirementVersion,full:boolean){
 if(!s.registered)return [current]; // a historical raw array does not prove accepted predecessors
 const stream="matter-feed:"+s.entry.id+":intents";
 const candidates=(full?t.requirementHistory||[]:[current]).filter(v=>validIntent(v)&&v.version<=current.version&&v.revision<=current.revision);
 const sourceKeys=new Map<string,RequirementVersion>();const duplicate=new Set<string>();
 for(const v of candidates){const src=intentId(v),k=digest([e,s.entry.id,t.id,s.binding??null,"intent",src]);if(sourceKeys.has(k))duplicate.add(k);else sourceKeys.set(k,v);}
 const refs=await store.objectsByIds<string>(stream+":source",[...sourceKeys.keys()]),events=await store.objectsByIds<Ref>(stream,[...refs.values()]);
 const out:RequirementVersion[]=[];
 for(const [k,v] of sourceKeys){if(duplicate.has(k))continue;const event=refs.get(k),r=event&&events.get(event);
  if(!r||r.kind!=="intent"||r.task!==t.id||r.member!==memberKey(t)||r.binding!==s.binding||r.src!==intentId(v)||
    !legal(r.at)||!legal(r.seq)||event!==order(r.at)+":"+order(r.seq)||!view.mine&&r.privateIntent)continue;
  out.push(v);
 }
 return out.sort((a,b)=>a.at-b.at||a.version-b.version||intentId(a).localeCompare(intentId(b)));
}
/** The private active card and unread registration share one immutable identity. */
export function ownerGrantIntentSlot(e:string,owner:string,task:string,grant:RsiMatterGrant,matter:string){
 return digest([e,owner,task,grant.binding,grant.authority,matter,grant.handoff?.proof??null]);
}
/** A dedicated owner projection. Neither an internal scan/work's model
 * interpretation nor a description in another task can create this card. */
async function projectOwnerGrant(store:Store,e:string,owner:string,view:ReadView,row:{id:string;seq:number},full:boolean):Promise<Projected|undefined>{
 if(!view.mine||view.user!==owner)return;
 const found=(await store.matterTasksByIds([row.id],["rsi"])).get(row.id),t=found?.task as Task|undefined;
 if(found?.employee!==e||!t||!t.rsi||t.rsi.source!=="chat"||t.rsi.kind!=="plan"||!t.chatSource||!activeHistory(t.status)||!legal(t.createdAt))return;
 const profile=e==="default"?await store.get<any>("employee",null):await store.object<any>("employee",e);
 if(!profile||profile.ownerId!==owner||profile.chatSession!==t.chatSource.session||!currentRsiPlan(t,t,owner))return;
 const release=await readRsiMatterGrant(store,e,owner,t);if(!release)return;
 const source=await modelHistoryMessage(store,t.chatSource.session,t.chatSource.seq);
 if(source?.role!=="user"||source.actorId!==owner||!source.text||source.text.trim()!==t.text||source.group||source.quote||source.notice||source.runtime||source.taskInput)return;
 let matter=release.matter;
 const origin=t.rsi.handoff;
 if(origin){
  if(origin.purpose!=="rsi_regrant"&&!await currentMatterReply(store,e,owner,owner,t.chatSource.session,origin))return;
  if(origin.context){
   const source=await modelHistoryMessage(store,origin.session,origin.sourceSeq);
   if(source?.role!=="user"||source.actorId!==owner||source.text?.trim()!==origin.context.scopeText)return;
  }
  const previous=origin.purpose==="rsi_regrant"?await rsiPresentationOrigin(store,e,owner,release.grant):
    await store.object<MatterRecord>("matter:"+e,origin.matterId);
  if(!previous)return;matter=previous;
 }
 if(!await validRsiCadenceRevision(store,e,owner,t,release.grant))return;
 const slot=ownerGrantIntentSlot(e,owner,t.id,release.grant,matter.id);
 const rsiStatus=await projectRsiStatus(store,e,owner,t,profile,view.writable);if(!rsiStatus||rsiStatus.matter!==matter.id)return;
 const cadence=t.rsi.cadence,interval=contextRsiInterval(t);
 const key=Buffer.from(t.id).toString("base64url")+"."+(cadence?digest([slot,cadence.revision]):slot);
 const card:Card={key,slot,at:t.createdAt,task:t.id,taskTitle:matter.title,...taskTagFields(t,view.share),status:t.status,matter:{id:matter.id,anchor:matter.anchorTaskId||matter.rootTaskId,title:matter.title},
  rsiStatus,version:1+(cadence?.revision??0),current:true,rsiGrant:true,title:t.text,text:interval?"每批完成后，等 "+interval+" 分钟再检查":"由你委托，持续跟进",...(full&&{detail:t.text,...(interval&&{intentFields:[{label:"当前复扫周期",value:interval+" 分钟"}]})})};
 return {current:card,versions:[card],pos:{at:t.createdAt,seq:Number(row.seq)}};
}
async function projectTask(store:Store,e:string,owner:string,view:ReadView,catalog:HistoryCatalog,row:{id:string;seq:number},t:Task,full:boolean):Promise<Projected|undefined>{
 if(t.rsi)return t.rsi.kind==="plan"?projectOwnerGrant(store,e,owner,view,row,full):undefined;
 if(!activeHistory(t.status)||!privateAllowed(t,view)||!legal(Number(row.seq))||await store.object(RETIRED_TASK_HISTORY,t.id))return;
 const current=effectiveIntent(t);if(!current)return;
 const s=await catalog.activeIntentScope(t.id);if(!s)return;
 const accepted=await acceptedVersions(store,e,t,s,view,current,full);
 const vid=intentId(current);if(accepted.filter(v=>intentId(v)===vid).length!==1)return;
 const slot=digest([e,owner,t.id,s.scope,s.binding??null]),make=(v:RequirementVersion):Card=>({
  key:keyFor(e,t,s,v),slot,at:v.at,task:t.id,taskTitle:s.title,...(s.tag&&{tag:s.tag}),status:t.status,matter:{id:s.entry.id,anchor:s.entry.anchor,title:s.entry.title},
  version:v.version,current:intentId(v)===vid,title:v.goal,text:v.acceptance,...(full&&{detail:intentDetail(v),intentFields:[
   ["验收标准",v.acceptance],["限制条件",v.constraints],["前提假设",v.assumptions],["反例（不应这样做）",v.counterexample],["本次调整",v.change]
  ].flatMap(([label,value])=>typeof value==="string"&&value.trim()?[{label:label as string,value}]:[])}),...(!s.registered&&{legacy:true as const})
 });
 const versions=full?accepted.map(make):[make(current)],head=versions.find(v=>v.current)!;
 if(full)for(let i=0;i<versions.length;i++){const v=versions[i];if(i) v.older=versions[i-1].key;if(i+1<versions.length)v.newer=versions[i+1].key;}
 return {current:head,versions,pos:{at:current.at,seq:Number(row.seq)}};
}
async function projections(store:Store,e:string,owner:string,view:ReadView,rows:CandidateRow[],full=false){
 const found=await store.matterTasksByIds(rows.map(r=>r.id),[full?"intent":"intent-current"]),catalog=scope(store,e,owner,view),out:Projected[]=[];
 for(const row of rows){
  const got=found.get(row.id);if(!got||got.employee!==e||got.task.id!==row.id)continue;
  const p=await projectTask(store,e,owner,view,catalog,row,got.task,full);
  if(p&&row.intent_at!==undefined&&Number(row.intent_at)!==p.pos.at)throw new ActiveIntentChanged();
  if(p)out.push(p);
 }
 return out;
}
async function freshRows(store:Store,e:string,ids:string[]):Promise<CandidateRow[]>{
 if(!ids.length)return [];
 return await store.all("SELECT id,seq FROM employee_tasks WHERE employee=? AND active=1 AND id IN ("+ids.map(()=>"?").join(",")+")",e,...ids) as CandidateRow[];
}
// Last check is intentionally lightweight: it happens after all accepted
// source and event reads, with only current head and membership. The short
// database transaction is the linearization point; no old history lookup,
// unbounded scan, or model invocation happens while held.
async function fence(store:Store,e:string,owner:string,view:ReadView,found:Projected[],readOnly=false){
 const rows=await freshRows(store,e,found.map(p=>p.current.task));
 const verify=async()=>{
  const tasks=await store.matterTasksByIds(rows.map(r=>r.id),["intent-current"]),catalog=scope(store,e,owner,view);
  const seqs=new Map(rows.map(r=>[r.id,Number(r.seq)])),valid:Projected[]=[];
  let changed=false;
  for(const p of found){
   const v=tasks.get(p.current.task),t=v?.task as Task|undefined;
   if(!t||v?.employee!==e||!activeHistory(t.status)||!privateAllowed(t,view))continue;
   if(t.rsi){
    const seq=seqs.get(t.id);if(!seq)continue;
    const grant=await projectOwnerGrant(store,e,owner,view,{id:t.id,seq},false);
    if(!grant)continue;
    if(grant.current.key!==p.current.key||seq!==p.pos.seq){changed=true;continue;}
    valid.push({...p,current:{...p.current,status:t.status,rsiStatus:grant.current.rsiStatus}});continue;
   }
   const current=effectiveIntent(t);if(!current||await store.object(RETIRED_TASK_HISTORY,t.id))continue;
   const s=await catalog.activeIntentScope(t.id);if(!s)continue;
   if(keyFor(e,t,s,current)!==p.current.key||seqs.get(t.id)!==p.pos.seq){changed=true;continue;}
   valid.push({...p,current:{...p.current,status:t.status}});
  }
  return {valid,changed};
 };
 return readOnly?verify():store.transaction(verify);
}
/** Read only the genuine current accepted intent used by the active view.
 * Unread detection must not load full historical intent/version arrays or
 * grant authority to a stale pointer. */
export async function currentWorkspaceIntent(store:Store,e:string,owner:string,view:ReadView,task:string){
 if(!view.alignment)return;
 const first=(await projections(store,e,owner,view,await freshRows(store,e,[task])))[0];
 if(!first)return;
 // A badge/receipt candidate is not the active page's authority. It must
 // remain a WAL reader even when shown in the matter directory; the actual
 // active page retains its original transaction fence, and ACK revalidates
 // within the caller's explicit write transaction.
 const final=await fence(store,e,owner,view,[first],true);
 return final.valid[0]?.current;
}
/** Corrections belong to the *source task* of the exact accepted intent, not
 * the matter's canonical anchor (which may already be completed). Do not
 * grant an operation from the read-side card or from a matching title. */
export async function intentCorrectionAudience(store:Store,e:string,owner:string,actor:string,dialog:string){
 const profile=e==="default"?await store.get<any>("employee",null):await store.object<any>("employee",e);
 if(!profile||profile.ownerId!==owner||!alignmentEnabled(profile))return;
 const share=await getShare(store,profile),mine=owner===actor;
 if((mine?profile.chatSession:share?.members.find(x=>x.userId===actor&&x.access==="use")?.session)!==dialog)return;
 const session=await store.session(dialog).catch(()=>undefined);
 if(!session||session.employeeId!==e||session.ownerId!==owner||(session.botUserId||session.ownerId)!==actor||session.taskId||session.groupId||session.phaseRole)return;
 const grant=await historyPublicationGrant(store,e,owner,actor,dialog);
 if(!grant)return;
 return {profile,view:{user:actor,mine,writable:true,alignment:true,share,grant} satisfies ReadView};
}
export async function currentIntentCorrection(store:Store,e:string,owner:string,actor:string,dialog:string,ref:Omit<ActiveIntentCorrectionRef,"revision"|"fence">&{revision?:number;fence?:string}){
 const audience=await intentCorrectionAudience(store,e,owner,actor,dialog);
 if(!audience)return;
 const found=await store.employeeTask(ref.task),t=found?.task as Task|undefined;
 if(!t||found?.employee!==e||taskCreator(t,owner)!==actor||t.rsi||t.group||t.silent||t.schedule||t.scheduleTemplateId||t.spawnedFromScheduleTemplateId||t.novaTaken||t.novaVerify||t.owner?.token||t.dutyId||t.fromDuty||t.waitingAssist||t.reviewHold||t.approval||
    !["queued","running","recovering","deferred","waiting"].includes(t.status)||t.supplementPending||ref.revision!==undefined&&ref.revision!==(t.revision||0))return;
 if(t.status==="running"&&!t.workSession)return;
 if(t.workSession){
  const work=await store.session(t.workSession).catch(()=>undefined);
  if(!work||work.employeeId!==e||work.ownerId!==owner||work.taskId!==t.id||work.phaseRole||work.phaseParent)return;
 }
 const origin=await taskDialogSource(store,audience.profile,t);
 if(origin?.session!==dialog||origin.userId!==actor)return;
 const matter=await registeredMatter(store,e,owner,t);
 if(matter?.id!==ref.matterId||matter.scope.kind!=="dm"||matter.scope.actorId!==actor||matter.scope.dialogId!==dialog||(matter.anchorTaskId||matter.rootTaskId)!==ref.anchorTaskId)return;
 const card=await currentWorkspaceIntent(store,e,owner,audience.view,t.id);
 if(!card||card.legacy||card.key!==ref.key||card.slot!==ref.slot||card.matter.id!==ref.matterId||card.matter.anchor!==ref.anchorTaskId)return;
 // The displayed key identifies the accepted understanding; add a separate
 // fence for a work-session replacement, same-version revision bump, or
 // revoked/re-created DM grant. An out-of-date client must reselect.
 const fence=digest([e,owner,actor,dialog,card.key,card.slot,t.revision||0,t.workSession||null,audience.view.grant]);
 if(ref.fence!==undefined&&ref.fence!==fence)return;
 return {revision:t.revision||0,fence};
}
export class ActiveIntentChanged extends Error{constructor(){super("Active intent changed; refresh");}}
export class InvalidActiveIntentCursor extends Error{constructor(){super("Invalid active intent cursor");}}
async function secret(store:Store){
 const value=await store.object<string>("bot-artifact-maintenance","cursor-secret");
 return typeof value==="string"&&/^[a-f0-9]{64}$/.test(value)?Buffer.from(value,"hex"):undefined;
}
async function unseal(store:Store,token:string|undefined,scope:string):Promise<Position|undefined>{
 if(!token)return;
 if(token.length>768||!(/^[A-Za-z0-9_-]+$/).test(token))throw new InvalidActiveIntentCursor();
 try{const key=await secret(store);if(!key)throw Error();const bytes=Buffer.from(token,"base64url"),d=createDecipheriv("aes-256-gcm",key,bytes.subarray(0,12));d.setAuthTag(bytes.subarray(12,28));
  const p=JSON.parse(Buffer.concat([d.update(bytes.subarray(28)),d.final()]).toString());if(p.scope!==scope||!legal(p.at)||!legal(p.seq))throw Error();
  return {at:p.at,seq:p.seq};
 }catch{throw new InvalidActiveIntentCursor();}
}
async function seal(store:Store,scope:string,p:Position){
 const key=await secret(store);if(!key)throw new InvalidActiveIntentCursor();
 const iv=randomBytes(12),c=createCipheriv("aes-256-gcm",key,iv),bytes=Buffer.concat([c.update(JSON.stringify({scope,...p}),"utf8"),c.final()]);
 return Buffer.concat([iv,c.getAuthTag(),bytes]).toString("base64url");
}
export async function readBotActiveIntents(store:Store,e:string,owner:string,view:ReadView,limit:number,before?:string,exact?:string){
 if(!view.alignment)return exact?undefined:{cards:[],hasMore:false};
 const scopeKey=digest(["active-intent-v1",e,owner,view.user,view.mine,view.writable,view.grant??null,view.mine?null:view.share]);
 if(exact){
  const task=taskFromKey(exact);if(!task)throw new InvalidActiveIntentCursor();
  const first=(await projections(store,e,owner,view,await freshRows(store,e,[task]),true))[0];
  if(!first?.versions.some(v=>v.key===exact))return;
  const final=await fence(store,e,owner,view,[first]);if(!final.valid.length)return;
  const card=first.versions.find(v=>v.key===exact);return card?{card:{...card,status:final.valid[0].current.status,...(final.valid[0].current.rsiStatus&&{rsiStatus:final.valid[0].current.rsiStatus})}}:undefined;
 }
 const start=await unseal(store,before,scopeKey),size=Math.max(16,Math.min(64,limit+1));
 let frontier=start,exhausted=false,found:Projected[]=[];
 // A finite revalidation budget avoids an endless moving-page retry. A
 // changed currently visible head can move across the sort frontier, so
 // restart from the caller's cursor rather than silently omit it.
 for(let attempt=0;attempt<5;attempt++){
  try{while(found.length<=limit&&!exhausted){
   const rows=await candidateRows(store,e,frontier,size,view);
   const next=await projections(store,e,owner,view,rows);
   found=[...new Map([...found,...next].map(p=>[p.current.slot,p])).values()];
   const last=rows.at(-1);if(last)frontier={at:Number(last.intent_at),seq:Number(last.seq)};
   exhausted=rows.length<size;
  }}catch(err){if(!(err instanceof ActiveIntentChanged))throw err;frontier=start;found=[];exhausted=false;continue;}
  const final=await fence(store,e,owner,view,found);
  if(final.changed){frontier=start;found=[];exhausted=false;continue;}
  found=final.valid;
  if(found.length>limit||exhausted){
   const page=found.slice(0,limit),hasMore=found.length>limit;
   return {cards:page.map(p=>p.current),hasMore,...(hasMore&&{before:await seal(store,scopeKey,page.at(-1)!.pos)})};
  }
 }
 throw new ActiveIntentChanged();
}
