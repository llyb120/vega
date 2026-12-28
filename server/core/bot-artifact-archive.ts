// Saved historical sources are not publications. A separate owner-only
// index records their exact identity/time, never their body or evidence.
// Shared audiences cannot seek its frontier or watermark.
import {createHash} from "node:crypto";
import type {Store} from "./store";
import type {Task} from "./employee";
import {HistoryCatalog} from "./historical-matters";
import {memberKey} from "./matters";
import {deliveryOwnerBinding,retiredContext,modelHistoryMessage} from "./retired-task-history";
import {isFinalDeliveryVersionStatus} from "../../shared/delivery-version-history";
import {exactTaskPreview} from "./previews";
import {stepOutputTitle} from "../../shared/step-output.js";
const digest=(v:unknown)=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
const order=(n:number)=>String(n).padStart(16,"0");
const legal=(n:unknown):n is number=>Number.isSafeInteger(n)&&Number(n)>0&&Number(n)<=8640000000000000;
const keyPattern=/^\d{16}:\d{16}:archive:\d{16}:[a-f0-9]{64}$/;
export const validArchiveArtifactKey=(v:string)=>keyPattern.test(v);
const maintenance="bot-artifact-archive-maintenance";
const indexKind=(e:string,anchor?:string)=>"bot-archive:"+e+(anchor?":anchor:"+anchor:"");
const familyKind=(e:string,f:string)=>"bot-archive-family:"+e+":"+f;
const headKind=(e:string)=>"bot-archive-head:"+e;
type Scope=NonNullable<Awaited<ReturnType<HistoryCatalog["archiveArtifactScope"]>>>;
type Source={kind:"report"|"step";src:string;at:number;rank:number;family?:string;identity:string;sourceReleased:boolean};
export type ArchivePointer=Omit<Source,"sourceReleased"> & {task:string;seq:number;anchor:string;scope:string;owner:string;binding?:string;ordinal:number;superseded?:number;frame?:string};
export type ArchiveEntry={key:string;pointer:ArchivePointer};
export type ArchiveArtifactCard={key:string;kind:"report"|"step";title:string;at:number;matter:{id:string;anchor:string;title:string};task:string;taskTitle?:string;tag?:string;current:boolean;archived:true;version?:string;stepSource?:string;detail?:string;urls?:{name:string;url:string}[];previewUnavailable?:true;older?:string;newer?:string};
type Projected={entry:ArchiveEntry;card:ArchiveArtifactCard;nativeFamily?:string;sourceReleased:boolean;nativeSource?:string};
const scopeDigest=(s:Scope)=>digest(s.scope);
const familyFor=(e:string,task:string,scope:Scope,kind:Source["kind"],frame?:string)=>frame?digest([e,task,scope.owner,scopeDigest(scope),kind,frame]):undefined;
export const archiveFamilyFor=familyFor;
const nativeFamilyFor=(e:string,task:Task,scope:Scope,kind:Source["kind"],frame?:string)=>scope.binding&&frame&&task.matterId===scope.entry.id?
 digest([e,scope.entry.id,task.id,scope.binding,kind,frame]):undefined;
export const historicalStepId=(s:any)=>legal(s.at)&&typeof s.session==="string"&&!!s.session&&typeof s.fingerprint==="string"&&!!s.fingerprint?
 digest([s.session,s.generation??null,s.at,s.ref??null,s.fingerprint,s.revisionFamily??null]):undefined;
function key(p:Pick<ArchivePointer,"at"|"seq"|"task"|"kind"|"src"|"rank">){return order(p.at)+":"+order(p.seq)+":archive:"+order(p.rank)+":"+digest([p.task,p.kind,p.src]);}
// The existing read-only historical report locator can enter this exact
// index; constructing a key does not create a pointer or grant access.
export function archiveArtifactReportKey(task:string,seq:number,v:{at:number;number:number;id:string}){
 return legal(seq)&&legal(v.at)&&legal(v.number)?key({task,seq,at:v.at,rank:v.number,src:v.id,kind:"report"}):undefined;
}
function validPointer(k:string,p:any):p is ArchivePointer{
 return keyPattern.test(k)&&p&&legal(p.at)&&legal(p.seq)&&legal(p.rank)&&legal(p.ordinal)&&typeof p.task==="string"&&typeof p.src==="string"&&
  typeof p.anchor==="string"&&typeof p.scope==="string"&&typeof p.owner==="string"&&typeof p.identity==="string"&&
  ["step","report"].includes(p.kind)&&k===key(p);
}
function simple(v:unknown){return typeof v==="string"?v:"";}
function safeURLs(store:Store,e:string,t:string,s:any){
 const out:{name:string;url:string}[]=[];for(const f of s.files||[]){
  const parts=typeof f.url==="string"&&store.files.parseUrl(f.url)?.parts;
  if(parts&&parts[0]==="employees"&&parts[1]===e&&parts[2]===t)out.push({name:simple(f.name),url:f.url});
 }
 return out;
}
async function sources(store:Store,e:string,owner:string,t:Task,scope:Scope,cutoff=Infinity,exact?:ArchivePointer){
 if(deliveryOwnerBinding(t.owner?.token)!==scope.owner)return [];
 const out:{source:Source;frame?:string;step?:any;version?:string}[]=[];
 const vs=(t.deliveryVersions||[]).filter(v=>(!exact||exact.kind==="report"&&v.id===exact.src)&&legal(v.at)&&legal(v.number)&&v.at<=cutoff&&!v.ownerOnly&&isFinalDeliveryVersionStatus(v.status)&&typeof v.revisionFamily==="string"&&!!v.revisionFamily);
 const snaps=await store.matterReportRefs(vs.map(v=>v.id));
 for(const v of vs){
  const s=snaps.get(v.id);if(!s||s.employee!==e||s.task!==t.id||s.owner!==scope.owner||s.groupId||s.frame!==v.revisionFamily||!s.session)continue;
  if((s.savedMatter!==undefined||s.savedMember!==undefined)&&(s.savedMatter!==scope.entry.id||s.savedMember!==scope.binding))continue;
  const original=await store.one("SELECT employee,task,owner FROM sessions WHERE id=?",s.session);
  if(original?.employee!==e||original.task!==t.id||original.owner!==owner)continue;
  const c=await retiredContext(store,s.session);if(c?.whole||c?.generation!==s.generation)continue;
  const release=await store.object<any>("matter-report-release",v.id);
  const identity=digest([v.id,v.at,v.number,v.status,v.revisionFamily,s.employee,s.task,s.owner,s.session,s.generation??null]);
  out.push({source:{kind:"report",src:v.id,at:v.at,rank:v.number,family:familyFor(e,t.id,scope,"report",v.revisionFamily),identity,sourceReleased:!!release},frame:v.revisionFamily,version:v.id});
 }
 for(const s of t.stepOutputs||[]){
  const src=historicalStepId(s);
  if(!src||exact&&(exact.kind!=="step"||exact.src!==src)||s.at>cutoff||!/^([a-f0-9]{64})$/.test(s.fingerprint)||!legal(s.ref))continue;
  // Require an actual matching original work session/ref; no guessed
  // source from a label, title, current task text or standalone payload.
  const session=await store.one("SELECT employee,task,owner FROM sessions WHERE id=?",s.session);
  if(session?.employee!==e||session.task!==t.id||session.owner!==owner)continue;
  const c=await retiredContext(store,s.session);if(c?.whole||c?.generation!==s.generation)continue;
  const row=await modelHistoryMessage(store,s.session,s.ref);
  if(!row||row.role!=="assistant"||row.retiredContextReceipt||row.privateResultRef)continue;
  const release=await store.object("matter-step-publication",digest([e,t.id,src]));
  const frame=typeof s.revisionFamily==="string"&&s.revisionFamily||undefined;
  out.push({source:{kind:"step",src,at:s.at,rank:s.ref,family:familyFor(e,t.id,scope,"step",frame),identity:digest([src,s.text,s.files??null,s.preview??null]),sourceReleased:!!release},frame,step:s});
 }
 return out;
}
/** The one-time archive index cannot cover saves made after its cutoff.
 * Read only the original versions of the exact current registered task,
 * and only when the original immutable save witnessed this member/frame.
 * This is an owner-only locator, not an index writer or publication. */
export async function savedMatterReportFamily(store:Store,e:string,owner:string,matter:string,taskId:string,options:{around:string;nativeFamily?:string;exact?:string;version?:string}){
 const catalog=new HistoryCatalog(store,{employee:e,owner,user:owner,mine:true});
 const [scope,got,row]=await Promise.all([catalog.archiveArtifactScope(taskId),store.matterTasksByIds([taskId],["report"]),store.one("SELECT seq FROM employee_tasks WHERE employee=? AND id=?",e,taskId)]);
 const t=got.get(taskId)?.employee===e?got.get(taskId)!.task as Task:undefined,seq=Number(row?.seq);
 if(!t||t.id!==taskId||t.matterId!==matter||scope?.entry.id!==matter||!scope.binding||!legal(seq)||deliveryOwnerBinding(t.owner?.token)!==scope.owner)return;
 const sourceVersion=options.version?t.deliveryVersions?.find(v=>v.id===options.version):undefined;
 if(options.version&&!sourceVersion||!options.nativeFamily&&!options.exact&&!options.version)return;
 const eligible=(t.deliveryVersions||[]).flatMap(v=>{
  const k=archiveArtifactReportKey(taskId,seq,v),frame=v.revisionFamily;
  return k&&frame&&!v.ownerOnly&&isFinalDeliveryVersionStatus(v.status)&&(!options.nativeFamily||nativeFamilyFor(e,t,scope,"report",frame)===options.nativeFamily)&&
    (!sourceVersion||sourceVersion.revisionFamily===frame)?[{v,k,frame}]:[];
 });
 const exactSource=options.exact?eligible.find(x=>x.k===options.exact):undefined;
 if(options.exact&&!exactSource)return;
 const frame=exactSource?.frame||sourceVersion?.revisionFamily||eligible[0]?.frame;
 const nativeFamily=frame&&nativeFamilyFor(e,t,scope,"report",frame),archiveFamily=frame&&archiveFamilyFor(e,taskId,scope,"report",frame);
 if(!nativeFamily||!archiveFamily||options.nativeFamily&&nativeFamily!==options.nativeFamily)return;
 const candidates=eligible.filter(x=>x.frame===frame).sort((a,b)=>a.k<b.k?-1:a.k>b.k?1:0);
 const sessions=new Map<string,Promise<boolean>>();
 // Only bounded snapshot-header/release batches for nearest neighbors.
 // The original task's metadata is enough to seek their ordering; do not
 // read whole reports, transcripts, or all headers in a long family.
 async function firstValid(rows:typeof candidates):Promise<ArchiveArtifactCard|undefined>{
  for(let i=0;i<rows.length;i+=16){
   const batch=rows.slice(i,i+16),ids=batch.map(x=>x.v.id);
   const [snaps,releases]=await Promise.all([store.matterReportRefs(ids),store.objectsByIds("matter-report-release",ids)]);
   for(const x of batch){
    const {v,k,frame}=x,snap=snaps.get(v.id);
    if(releases.has(v.id)||!snap?.session||snap.employee!==e||snap.task!==taskId||snap.owner!==scope!.owner||snap.groupId||snap.frame!==frame||
      snap.savedMatter!==matter||snap.savedMember!==scope!.binding)continue;
    const sessionKey=JSON.stringify([snap.session,snap.generation]);
    if(!sessions.has(sessionKey))sessions.set(sessionKey,(async()=>{
     const [original,cut]=await Promise.all([store.one("SELECT employee,task,owner FROM sessions WHERE id=?",snap.session),retiredContext(store,snap.session)]);
     return original?.employee===e&&original.task===taskId&&original.owner===owner&&!cut?.whole&&cut?.generation===snap.generation;
    })());
    if(!await sessions.get(sessionKey))continue;
    return {key:k,kind:"report",title:"归档报告",archived:true,current:false,at:v.at,task:taskId,version:v.id,matter:{id:matter,anchor:scope!.entry.anchor,title:scope!.entry.title},taskTitle:scope!.taskTitle,...(scope!.tag&&{tag:scope!.tag})};
   }
  }
 }
 const exact=exactSource?await firstValid([exactSource]):undefined;
 if(options.exact&&!exact)return;
 const [older,newer]=await Promise.all([firstValid(candidates.filter(x=>x.k<options.around).reverse()),firstValid(candidates.filter(x=>x.k>options.around))]);
 const cards=[older,newer].filter((c):c is ArchiveArtifactCard=>!!c);
 return {cards,exact,nativeFamily,archiveFamily};
}
export async function archiveWatermark(store:Store,e:string){return Number(await store.object("bot-archive-water",e))||0;}
async function savePointer(store:Store,e:string,k:string,p:ArchivePointer){
 await store.save(indexKind(e),k,p);await store.save(indexKind(e,p.anchor),k,p);
}
async function addPointer(store:Store,e:string,scope:Scope,task:string,seq:number,s:Source,frame?:string){
 if(s.sourceReleased)return;
 const {sourceReleased:_,...source}=s;
 const basis={...source,task,seq,anchor:scope.entry.anchor,scope:scopeDigest(scope),owner:scope.owner,frame,...(scope.binding&&{binding:scope.binding})},k=key(basis);
 if(await store.object(indexKind(e),k))return;
 await store.run("INSERT OR IGNORE INTO objects(kind,id,data) VALUES(?,?,?)","bot-archive-water",e,"0");
 await store.run("UPDATE objects SET data=data+1 WHERE kind=? AND id=?","bot-archive-water",e);
 if(await store.object(indexKind(e),k))return;
 const ordinal=await archiveWatermark(store,e);if(!legal(ordinal))throw Error("Invalid archive ordinal");
 const p:ArchivePointer={...basis,ordinal};
 if(p.family){
  const head=await store.object<string>(headKind(e),p.family);
  if(head&&head>k)p.superseded=ordinal;
  else if(head&&head<k){
   const prev=await store.object<ArchivePointer>(indexKind(e),head);
   if(validPointer(head,prev)&&prev.family===p.family&&!prev.superseded)await savePointer(store,e,head,{...prev,superseded:ordinal});
  }
  if(!head||head<k)await store.save(headKind(e),p.family,k);
  await store.save(familyKind(e,p.family),k,1);
 }
 await savePointer(store,e,k,p);
}
type Migration={limit:number;cutoff:number;after:number;done?:boolean};
export async function archiveIndexing(store:Store){return !(await store.object<Migration>(maintenance,"old-v1"))?.done;}
/** One-time bounded historic scan, outside GET and startup critical path.
 * A fixed pre-migration row/time ceiling prevents normal newly authored
 * drafts or tasks from entering the historical archive index. */
export async function backfillArchivedBotArtifacts(store:Store,signal:AbortSignal){
 await store.transaction(async()=>{
  if(!await store.object(maintenance,"old-v1"))await store.save(maintenance,"old-v1",{limit:Number((await store.one("SELECT MAX(seq) AS n FROM employee_tasks"))?.n)||0,cutoff:Date.now(),after:0});
 });
 while(!signal.aborted){
  const more=await store.transaction(async()=>{
   const c=await store.object<Migration>(maintenance,"old-v1");if(!c||c.done)return false;
   const rows=await store.all("SELECT seq,id,employee FROM employee_tasks WHERE seq>? AND seq<=? ORDER BY seq LIMIT 8",c.after,c.limit);
   const tasks=await store.matterTasksByIds(rows.map(r=>r.id),["step","report"]);
   const cats=new Map<string,{owner:string;catalog:HistoryCatalog}>();
   for(const r of rows){
    const t=tasks.get(r.id);if(!t||t.employee!==r.employee)continue;
    let cat=cats.get(r.employee);if(!cat){const owner=await store.archiveOwnerId(["employees",r.employee]);if(!owner)continue;cat={owner,catalog:new HistoryCatalog(store,{employee:r.employee,owner,user:owner,mine:true})};cats.set(r.employee,cat);}
    const scope=await cat.catalog.archiveArtifactScope(r.id);if(!scope)continue;
    for(const s of await sources(store,r.employee,cat.owner,t.task,scope,c.cutoff))await addPointer(store,r.employee,scope,r.id,Number(r.seq),s.source,s.frame);
   }
   await store.save(maintenance,"old-v1",{...c,after:Number(rows.at(-1)?.seq)||c.after,...(rows.length<8&&{done:true})});
   return rows.length===8;
  });
  if(!more)return;
  await new Promise<void>(r=>setTimeout(r,1));
 }
}
export async function readArchivePointers(store:Store,e:string,anchor:string|undefined,before:string,size:number,water:number){
 const rows=await store.all("SELECT id,data FROM objects WHERE kind=?"+(before?" AND id<?":"")+" ORDER BY id DESC LIMIT ?",indexKind(e,anchor),...(before?[before]:[]),size);
 const refs:ArchiveEntry[]=rows.flatMap(r=>{const p=JSON.parse(r.data);return validPointer(r.id,p)&&(!anchor||p.anchor===anchor)&&p.ordinal<=water&&(!p.superseded||p.superseded>water)?[{key:r.id,pointer:p}]:[]});
 return {refs,frontier:rows.at(-1)?.id||before,more:rows.length===size};
}
export async function exactArchivePointer(store:Store,e:string,k:string):Promise<ArchiveEntry|undefined>{
 if(!keyPattern.test(k))return;
 const p=await store.object(indexKind(e),k);return validPointer(k,p)?{key:k,pointer:p}:undefined;
}
export async function archiveNeighborRange(store:Store,e:string,family:string,direction:"older"|"newer",tail:string){
 const rows=await store.all("SELECT id FROM objects WHERE kind=? AND id"+(direction==="older"?"<? ORDER BY id DESC":">? ORDER BY id ASC")+" LIMIT 16",familyKind(e,family),tail);
 const all=await store.objectsByIds<ArchivePointer>(indexKind(e),rows.map(r=>r.id));
 const refs=rows.flatMap(r=>{const p=all.get(r.id);return validPointer(r.id,p)&&p.family===family?[{key:r.id,pointer:p}]:[]});
 return {refs,frontier:rows.at(-1)?.id||tail,more:rows.length===16};
}
export async function projectArchivePointers(store:Store,e:string,owner:string,entries:ArchiveEntry[],full=false):Promise<Projected[]>{
 const catalog=new HistoryCatalog(store,{employee:e,owner,user:owner,mine:true});
 const tasks=await store.matterTasksByIds(entries.map(x=>x.pointer.task),["step","report"]);
 const out:Projected[]=[];
 for(const entry of entries){
  const p=entry.pointer,found=tasks.get(p.task);if(found?.employee!==e||found.task.id!==p.task)continue;
  const scope=await catalog.archiveArtifactScope(p.task);
  if(!scope||scope.owner!==p.owner||scope.entry.anchor!==p.anchor||scopeDigest(scope)!==p.scope||p.binding&&scope.binding!==p.binding)continue;
  const row=await store.one("SELECT seq FROM employee_tasks WHERE employee=? AND id=?",e,p.task);if(Number(row?.seq)!==p.seq)continue;
  const matching=(await sources(store,e,owner,found.task,scope,Infinity,p)).filter(s=>s.source.identity===p.identity&&s.source.at===p.at&&s.source.rank===p.rank&&s.source.family===p.family&&s.frame===p.frame);
  if(matching.length!==1)continue;
  const s=matching[0],nativeFamily=nativeFamilyFor(e,found.task,scope,p.kind,p.frame);
  const preview=full&&s.step?.preview?await exactTaskPreview(store,e,p.task,owner,s.step.preview):undefined;
  const card:ArchiveArtifactCard={key:entry.key,kind:p.kind,archived:true,title:p.kind==="report"?"归档报告":stepOutputTitle(s.step,"归档产物"),at:p.at,task:p.task,taskTitle:scope.taskTitle,...(scope.tag&&{tag:scope.tag}),current:!p.superseded,matter:{id:scope.entry.id,anchor:scope.entry.anchor,title:scope.entry.title},...(s.version&&{version:s.version}),...(full&&s.step&&{stepSource:p.src,detail:simple(s.step.text),urls:[...safeURLs(store,e,p.task,s.step),...(preview?[preview]:[])],...(s.step.preview&&!preview&&{previewUnavailable:true as const})})};
  out.push({entry,card,nativeFamily,sourceReleased:s.source.sourceReleased});
 }
 return out;
}
