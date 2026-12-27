// A publication reference belongs to an authorized matter/task edge, never to
// a title, execution chain, or presumed one-to-one chat-message association.
import { createHash } from "node:crypto";
import type { Store } from "./store";
import type { Task } from "./employee";
import {effectiveIntent as intent,intentId,validIntent,intentDetail} from "./matter-intent-projection";
import {HistoryCatalog, projectedIntentKeyPattern} from "./historical-matters";
import type {BotShare} from "./bot-sharing";
import { fitsTask, memberKey, scopeKey, registeredMatter, type MatterRecord, type MatterMember } from "./matters";
import { deliveryOwnerBinding, RETIRED_TASK_HISTORY } from "./retired-task-history";
import { isFinalDeliveryVersionStatus } from "../../shared/delivery-version-history";
import { stepOutputTitle } from "../../shared/step-output.js";
import { plainReportStatementUnits, exactReportStatementUnit } from "../../web/src/markdown.js";
import { isDeliveryStatusOnly } from "../../shared/task-delivery.js";

type Kind="step"|"report"|"intent"|"decision";
export type Lane="outcomes"|"intents";
type EventRef={ kind:Kind; task:string; src:string; at:number; seq:number; member:string; binding?:string; family?:string; older?:string; replaced?:number; privateIntent?:boolean };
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
function decision(t:Task) {
 const question=text(t.status==="waiting"?t.waiting:t.status==="approval"?t.approval:"");
 return question&&legal(t.attentionSeq)?{question,src:digest([t.status,t.attentionSeq,t.revision??0,question])}:undefined;
}
type Step=Record<string,any>;
const stepId=(s:Step)=>legal(s.at)&&s.session&&s.fingerprint?digest([s.session,s.generation??null,s.at,s.ref??null,s.fingerprint,s.revisionFamily??null]):undefined;

async function record(store:Store,employee:string,owner:string,t:Task,kind:Kind,src:string,at:number,family?:string) {
 if(!ordinary(t)||!legal(at)||!Number.isFinite(new Date(at).getTime()))return;
 const matter=await registeredMatter(store,employee,owner,t);if(!matter)return;
 const member=memberKey(t),m=await store.object<MatterMember>(memberKind(employee,matter.id),member);
 if(!m||m.taskId!==t.id||m.scopeKey!==scopeKey(matter.scope))return;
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
 const k=key(at,seq),f=family?digest([employee,matter.id,t.id,m.binding??null,kind,family]):undefined;
 const head=f?await store.object<string>(stream+":family",f):undefined;
 const chain=f?"matter-family:"+f:"";
 const next=head&&head>k?await store.one("SELECT id FROM objects WHERE kind=? AND id>? ORDER BY id LIMIT 1",chain,k):undefined;
 const older=next?(await store.one("SELECT id FROM objects WHERE kind=? AND id<? ORDER BY id DESC LIMIT 1",chain,k))?.id:head;
 const event:EventRef={kind,task:t.id,src,at,seq,member,binding:m.binding,...(f&&{family:f}),...(older&&{older}),...(next&&{replaced:seq}),...(kind==="intent"&&t.deliveryVersions?.at(-1)?.ownerOnly&&{privateIntent:true})};
 if(older){const prev=await store.object<EventRef>(stream,older);if(prev)await store.save(stream,older,{...prev,replaced:Math.min(prev.replaced??seq,seq)});}
 if(next){const newer=await store.object<EventRef>(stream,next.id);if(newer)await store.save(stream,next.id,{...newer,older:k});}
 await store.save(stream,k,event);await store.save(stream+":source",edge,k);
 if(f){await store.save(chain,k,1);if(!next)await store.save(stream+":family",f,k);}

}

// At the successful, transactional step publication only, never task progress.
export async function indexMatterStep(store:Store,e:string,owner:string,t:Task,s:Step){
 const src=stepId(s);if(src)await record(store,e,owner,t,"step",src,s.at,s.revisionFamily);
}
// Intent and live question transitions: no transcript scan, no extra LLM. Writes
// that do not touch these small fields perform no index DB work.
export async function indexMatterIntent(store:Store,e:string,owner:string|undefined,t:Task,previous?:Task,options?:{intentOnly?:boolean}){
 if(!ordinary(t)||!isActive(t))return;
 const v=intent(t),q=decision(t),pv=previous&&intent(previous),pq=previous&&decision(previous);
 if(v&&(!pv||intentId(v)!==intentId(pv)||previous?.matterId!==t.matterId))
   await record(store,e,owner??await store.archiveOwnerId(["employees",e])??"",t,"intent",intentId(v),
     previous&&previous.matterId!==t.matterId?Date.now():v.at);
 if(!options?.intentOnly&&q&&(q.src!==pq?.src||previous?.matterId!==t.matterId))
   await record(store,e,owner??await store.archiveOwnerId(["employees",e])??"",t,"decision",q.src,Date.now(),"current");
}
type Published={matter:string;binding?:string;employee:string;task:string;owner:string;family?:string;at:number;summary?:string;summaryForm?:"exact_statement"|"exact_overview";session:string;generation?:string};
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
    release.matter!==matter.id||release.binding!==member.binding||release.employee!==employee||release.task!==t.id||
    release.owner!==deliveryOwnerBinding(t.owner?.token)||release.family!==v.revisionFamily||
    !snap||snap.employee!==employee||snap.task!==t.id||snap.owner!==release.owner||snap.groupId||
    snap.session!==release.session||snap.generation!==release.generation||snap.frame!==release.family)
   return "unbound" as const;
 return "same" as const;
}
export async function indexMatterReport(store:Store,e:string,owner:string,t:Task,id:string,publishedAt:number,noticeText:string){
 if(!ordinary(t)||t.status!=="done")return;
 const v=t.deliveryVersions?.find(v=>v.id===id);if(!v||v.ownerOnly||!isFinalDeliveryVersionStatus(v.status))return;
 const snap=await store.object<any>("delivery-version",id);
 if(!snap||snap.employee!==e||snap.task!==t.id||snap.owner!==deliveryOwnerBinding(t.owner?.token)||snap.group||
   !snap.session||snap.session!==t.workSession||v.revisionFamily&&snap.frame!==v.revisionFamily)return;
 const matter=await registeredMatter(store,e,owner,t);if(!matter)return;
 const m=await store.object<MatterMember>(memberKind(e,matter.id),memberKey(t));if(!m||m.taskId!==t.id||m.scopeKey!==scopeKey(matter.scope))return;
 const old=await store.object<Published>("matter-report-release",id);
 if(old&&(old.employee!==e||old.task!==t.id||old.owner!==snap.owner||old.matter!==matter.id||old.binding!==m.binding))return;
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
   family:v.revisionFamily,at:publishedAt,...(entire&&{summary,summaryForm:whole?"exact_statement" as const:"exact_overview" as const})};
 if(!old)await store.save("matter-report-release",id,publication);
 await record(store,e,owner,t,"report",id,publication.at,v.revisionFamily);
}

export type ReadView={user:string;mine:boolean;writable:boolean;alignment:boolean;share?:BotShare};
type Card={key:string;at:number;kind:Kind;title:string;text?:string;detail?:string;older?:string;task?:string;version?:string;wholeSummary?:true;inspectSummary?:true;current?:boolean;urls?:{name:string;url:string}[]};
function publicCard(card:Card){
 if(card.kind!=="intent")return card;
 const {task:_,...safe}=card;return safe;
}
// Do not expose filesystem paths, external URLs or other scopes as attachment links.
const safeFile=(store:Store,url:unknown,e:string,t:string)=>{if(typeof url!=="string")return false;
 const parts=store.files.parseUrl(url)?.parts;return parts?.[0]==="employees"&&parts[1]===e&&parts[2]===t;};
async function project(store:Store,employee:string,record:MatterRecord,view:ReadView,rows:{id:string;ref:EventRef}[],full:boolean) {
 const refs=rows.map(r=>r.ref), ids=refs.map(r=>r.task);
 const [tasks,members,retired,releases,snaps]=await Promise.all([
  store.matterTasksByIds(ids,refs.map(r=>r.kind)),store.objectsByIds<MatterMember>(memberKind(employee,record.id),refs.map(r=>r.member)),
  store.objectsByIds(RETIRED_TASK_HISTORY,ids),store.objectsByIds<Published>("matter-report-release",refs.filter(r=>r.kind==="report").map(r=>r.src)),
  store.matterReportRefs(refs.filter(r=>r.kind==="report").map(r=>r.src))]);
 const sessions=new Set<string>();for(const {task:t} of tasks.values())for(const s of (t.stepOutputs||[]))if(s.session)sessions.add(s.session);
 for(const p of releases.values())sessions.add(p.session);
 const cuts=await store.objectsByIds<{generation?:string;whole?:boolean}>("retired-session-context",[...sessions]);
 const out:Card[]=[];
 for(const {id,ref:r} of rows){
  const got=tasks.get(r.task),t=got?.task as Task|undefined,m=members.get(r.member);
  if(!t||got!.employee!==employee||!ordinary(t)||t.id!==r.task||t.matterId!==record.id||
     !fitsTask(record,employee,record.scope.ownerId,t)||memberKey(t)!==r.member||!m||m.taskId!==t.id||m.binding!==r.binding||
     m.scopeKey!==scopeKey(record.scope)||retired.has(t.id)||t.status==="deleted")continue;
  const base={key:id,at:r.at,kind:r.kind,...(r.older&&{older:r.older})};
  if(r.kind==="step"){
   const found=(t.stepOutputs||[]).filter((s:Step)=>stepId(s)===r.src);if(found.length!==1)continue;
   const s=found[0],c=cuts.get(s.session);if(c?.whole||c?.generation!==s.generation)continue;
   const urls=(s.files||[]).flatMap((f:any)=>safeFile(store,f.url,employee,t.id)?[{name:text(f.name),url:f.url}]:[]);
   if(s.preview&&typeof s.preview.id==="string"&&s.preview.url==="/preview/"+s.preview.id+"/")urls.push({name:text(s.preview.title)||"打开预览",url:s.preview.url});
   out.push({...base,title:stepOutputTitle(s,"已发布产物"),...(full&&{detail:text(s.text),urls})});
  }else if(r.kind==="report"){
   const p=releases.get(r.src),s=snaps.get(r.src),v=t.deliveryVersions?.find(v=>v.id===r.src);
   if(!v||!s||!p||v.ownerOnly||!isFinalDeliveryVersionStatus(v.status)||p.task!==t.id||p.employee!==employee||
     p.matter!==record.id||p.binding!==r.binding||p.owner!==deliveryOwnerBinding(t.owner?.token)||p.at!==r.at||p.family!==v.revisionFamily||
     s.employee!==employee||s.task!==t.id||s.owner!==p.owner||s.groupId||s.session!==p.session||s.generation!==p.generation||
     (p.family&&p.family!==s.frame)||cuts.get(p.session)?.whole||cuts.get(p.session)?.generation!==p.generation)continue;
   out.push({...base,title:"结论报告",task:t.id,version:v.id,...((p.summaryForm==="exact_statement"||p.summaryForm==="exact_overview")&&{text:p.summary}),...(p.summaryForm==="exact_statement"&&{wholeSummary:true as const,...(v.hostAcceptance?.digest&&{inspectSummary:true as const})})});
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
    out.push({...base,older:undefined,current,task:t.id,title:v.goal,text:v.acceptance,...(full&&{detail:intentDetail(v)})});
   }else{
    const q=decision(t);if(!q||q.src!==r.src)continue;
    out.push({...base,older:undefined,title:"需要你决定",text:q.question,...(view.writable&&{task:t.id})});
   }
  }
 }
 return out;
}
export async function readMatterFeed(store:Store,e:string,owner:string,t:Task,view:ReadView,lane:Lane,limit:number,before?:string,exact?:string){
 if(!ordinary(t))return;
 const matter=await registeredMatter(store,e,owner,t);if(!matter)return;
 const stream=kindFor(matter,lane), scope=digest([e,matter.id,scopeKey(matter.scope),view.user,view.mine,view.writable,lane]).slice(0,24);
 const legacy=lane==="intents"&&view.alignment?new HistoryCatalog(store,{employee:e,owner,user:view.user,mine:view.mine,alignment:view.alignment,share:view.share}):null;
 if(exact){
  if(projectedIntentKeyPattern.test(exact)){
   if(lane!=="intents")throw Error("Invalid event reference");
   const card=legacy&&(await legacy.projectedIntents(matter.anchorTaskId||matter.rootTaskId,exact))
     .find(v=>v.key===exact);
   return card&&{matterId:matter.id,card:{key:card.key,at:card.at,kind:"intent",title:card.goal,text:card.acceptance,detail:card.detail,current:true}};
  }
  if(!validKey(exact))throw Error("Invalid event reference");
  const r=await store.object<EventRef>(stream,exact);
  const card=r&&(await project(store,e,matter,view,[{id:exact,ref:r}],true))[0];
  return card&&{matterId:matter.id,card:publicCard(card)};
 }
 const watermark=Number(await store.object("matter-feed-water",matter.id))||0;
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
  const raw=await store.all("SELECT id,data FROM objects WHERE kind=?"+(tail?" AND id<?":"")+" ORDER BY id DESC LIMIT ?",stream,...(tail?[tail]:[]),size);
  const rows=raw.flatMap(row=>{const r=JSON.parse(row.data) as EventRef;return r.seq<=ceiling&&(lane==="intents"||!r.replaced||r.replaced>ceiling)?[{id:row.id,ref:r}]:[];});
  cards.push(...await project(store,e,matter,view,rows,false));more=raw.length===size;
  frontier=raw.at(-1)?.id||frontier;
  if(!more||cards.length>=limit)break;
  tail=frontier;
 }
 const nativeCurrent=new Set(cards.filter(c=>c.kind==="intent"&&c.current).map(c=>c.task));
 cards.push(...projected.filter(v=>!nativeCurrent.has(v.task)&&(!more||v.key>frontier)).map(v=>({
  key:v.key,at:v.at,kind:"intent" as const,title:v.goal,text:v.acceptance,current:true
 })));
 cards.sort((a,b)=>a.key===b.key?0:a.key>b.key?-1:1);
 if(cards.length>limit){cards.length=limit;more=true;tail=cards.at(-1)!.key;}
 else if(more)tail=frontier;

 return {matterId:matter.id,title:matter.title,lane,cards:cards.map(publicCard),hasMore:more,...(more&&{before:scope+"."+ceiling+"."+tail})};
}

/** A genuine registered-matter directory. Choosing an archived matter does not
 * depend on which page of employee.tasks happened to be loaded by the sidebar. */
export async function listRegisteredMatters(store:Store,e:string,owner:string,limit:number,before?:string,focus?:string){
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
   return t&&t.employee===e&&ordinary(t.task)&&t.task.matterId===r.id&&fitsTask(r,e,owner,t.task)&&t.task.status!=="deleted"?[{r,t:t.task as Task}]:[];});
 // The membership index is keyed by matter kind and exact member key. Batch
 // the pairs; never issue one read per matter, never trust the registry alone.
 const members=entries.length?await store.all("SELECT kind,id,data FROM objects WHERE (kind,id) IN ("+
   entries.map(()=>"(?,?)").join(",")+")",...entries.flatMap(({r,t})=>[memberKind(e,r.id),memberKey(t)])):[];
 const checked=new Map(members.map(m=>[JSON.stringify([m.kind,m.id]),JSON.parse(m.data) as MatterMember]));
 const projected=entries.flatMap(({r,t})=>{const m=checked.get(JSON.stringify([memberKind(e,r.id),memberKey(t)]));
 return m?.taskId===t.id&&m.scopeKey===scopeKey(r.scope)?[{id:r.id,anchor:t.id,title:r.title}]:[];});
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
    const v=isActive(t)&&intent(t);if(v)await record(store,row.employee,owner,t,"intent",intentId(v),v.at);
   }
   const pos=Number(batch.at(-1)?.seq??end),done=pos>=end;
   await store.save("matter-maintenance",cursorKey,{pos,end,done});return !done;
  });
  if(!next||signal.aborted)return;
  await new Promise<void>(resolve=>{const timer=setTimeout(resolve,100);timer.unref();});
 }
}
