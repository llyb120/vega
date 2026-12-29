import type { Task } from "./employee";
import {createHash} from "node:crypto";
import type { Message, Store } from "./store";
import { assert, id } from "./util";
import { BOT_SHARE,canUseHistoryDialog,historyPublicationGrant,type BotShare } from "./bot-sharing";
import { RETIRED_TASK_HISTORY } from "./retired-task-history";

/** Matter identity is display/business scope only: never execution, authorization,
 * evidence, planning, workspace or a continuation checkpoint. */
export type MatterScope = {
  employeeId:string; ownerId:string; actorId:string;
  kind:"dm"|"direct"|"group"; dialogId?:string; groupId?:string;
};
export type MatterRecord = {id:string;scope:MatterScope;rootTaskId:string;anchorTaskId?:string;createdAt?:number;title:string};
export type MatterReplyRef={matterId:string;anchorTaskId:string};
/** A renewal is deliberately not an ordinary task-reply capability. */
export type MatterReplyBinding=MatterReplyRef&{proof:string;purpose?:"rsi_regrant"|"rsi_cadence"|"rsi_control"};
export type MatterContext = {session:string;seq:number;attachTaskId?:string;reply?:MatterReplyBinding};
export type MatterMember = {taskId:string;scopeKey:string;binding?:string};
export const LEGACY_MATTER_EDGE="matter-legacy-source";
export type LegacyMatterEdge={employee:string;matter:string;member:string;binding:string;source:string};
type Member = MatterMember;
const recordKind=(employee:string)=>"matter:"+employee;
const memberKind=(employee:string,matter:string)=>"matter-members:"+employee+":"+matter;
const validId=(value:unknown):value is string=>typeof value==="string"&&/^mt[0-9a-f]{32}$/.test(value);
const actorOf=(task:Task,owner:string)=>task.creatorId||(task.group?.requester.kind==="user"?task.group.requester.id:owner);
export function scopeKey(scope:MatterScope) {
  return JSON.stringify([scope.employeeId,scope.ownerId,scope.actorId,scope.kind,scope.dialogId||null,scope.groupId||null]);
}
const sameScope=(a:MatterScope,b:MatterScope)=>scopeKey(a)===scopeKey(b);
function taskAt(task:Task) {
  return Number.isSafeInteger(task.createdAt)&&task.createdAt>=0?task.createdAt:0;
}
export function memberKey(task:Task) {
  return String(taskAt(task)).padStart(16,"0")+":"+task.id;
}
function validCursor(cursor:unknown):cursor is string {
  return typeof cursor==="string"&&/^\d{16}:.{1,128}$/u.test(cursor);
}

/** Resolve the original creator, not the BOT's execution account. Missing or
 * unprovable DM provenance is independent direct scope; never guess a dialog. */
export async function taskMatterScope(store:Store,employee:string,owner:string,task:Task,dialog=task.chatSource?.session):Promise<MatterScope|undefined> {
  const actorId=actorOf(task,owner);
  if(!owner||!actorId)return;
  const base={employeeId:employee,ownerId:owner,actorId};
  if(task.group)return {...base,kind:"group",groupId:task.group.groupId};
  if(dialog){
    const s=await store.session(dialog).catch(()=>undefined);
    if(s&&s.employeeId===employee&&s.ownerId===owner&&!s.taskId&&!s.groupId&&!s.phaseRole&&
      (s.botUserId||s.ownerId)===actorId)return {...base,kind:"dm",dialogId:dialog};
  }
  return {...base,kind:"direct"};
}

export function fitsTask(record:MatterRecord,employee:string,owner:string,task:Task) {
  return record.scope.employeeId===employee&&record.scope.ownerId===owner&&record.scope.actorId===actorOf(task,owner)&&
    (task.group ? record.scope.kind==="group"&&record.scope.groupId===task.group.groupId : record.scope.kind!=="group");
}
/** Both the live task and its membership index must agree with the scoped record. */
export async function registeredMatter(store:Store,employee:string,owner:string,task:Task) {
  if(!validId(task.matterId))return;
  const [record,member]=await Promise.all([
    store.object<MatterRecord>(recordKind(employee),task.matterId),
    store.object<Member>(memberKind(employee,task.matterId),memberKey(task)),
  ]);
  if(!record||record.id!==task.matterId||!record.scope||!fitsTask(record,employee,owner,task)||
      member?.taskId!==task.id||member.scopeKey!==scopeKey(record.scope))return;
  return record;
}

/** A selected matter is a routing preference, not a new authority. Resolve
 * the actual current anchor, membership incarnation, private dialog and
 * grant. The digest is not a bearer token; every mutation rechecks it. */
export async function bindMatterReply(store:Store,employee:string,owner:string,actor:string,dialog:string,ref:MatterReplyRef):Promise<MatterReplyBinding|undefined>{
 if(!validId(ref?.matterId)||typeof ref.anchorTaskId!=="string"||!ref.anchorTaskId||ref.anchorTaskId.length>128||!dialog)return;
 const {anchorTaskId,matterId}=ref;
 const [found,session,grant]=await Promise.all([store.employeeTask(anchorTaskId),store.session(dialog).catch(()=>undefined),historyPublicationGrant(store,employee,owner,actor,dialog)]);
 const task=found?.task as Task|undefined;
 if(!task||found?.employee!==employee||task.id!==anchorTaskId||task.matterId!==matterId||task.status==="deleted"||task.group||task.rsi||task.silent||task.schedule||task.scheduleTemplateId||task.spawnedFromScheduleTemplateId||task.novaTaken||task.novaVerify||task.owner?.token||task.dutyId||task.fromDuty||
  !session||session.employeeId!==employee||session.ownerId!==owner||(session.botUserId||session.ownerId)!==actor||session.taskId||session.groupId||session.phaseRole||!grant||await store.object(RETIRED_TASK_HISTORY,anchorTaskId))return;
 const record=await registeredMatter(store,employee,owner,task);
 if(!record||record.id!==matterId||(record.anchorTaskId||record.rootTaskId)!==anchorTaskId||record.scope.kind!=="dm"||record.scope.dialogId!==dialog||record.scope.actorId!==actor||task.chatSource?.session&&task.chatSource.session!==dialog)return;
 const member=await store.object<MatterMember>(memberKind(employee,matterId),memberKey(task));
 if(!member?.binding||!/^mb[0-9a-f]{32}$/.test(member.binding))return;
 const proof=createHash("sha256").update(JSON.stringify([employee,owner,actor,dialog,matterId,anchorTaskId,member.binding,scopeKey(record.scope),grant])).digest("hex");
 return {matterId,anchorTaskId,proof};
}
export async function currentMatterReply(store:Store,employee:string,owner:string|undefined,actor:string,dialog:string,binding:MatterReplyBinding){
 if(!owner||binding.purpose)return false;
 const actual=await bindMatterReply(store,employee,owner,actor,dialog,binding);
 return !!actual&&actual.proof===binding.proof;
}

/** Remove only this task's real membership. Do not erase another task's record. */
export async function removeMatterMembership(store:Store,employee:string,task:Task) {
  if(!validId(task.matterId))return;
  const kind=memberKind(employee,task.matterId),key=memberKey(task);
  const member=await store.object<Member>(kind,key);
  if(member?.taskId!==task.id)return;
  await store.remove(kind,key);
  const historical=await store.object<LegacyMatterEdge>(LEGACY_MATTER_EDGE,task.id);
  if(historical?.employee===employee&&historical.matter===task.matterId&&historical.member===key&&historical.binding===member.binding)await store.remove(LEGACY_MATTER_EDGE,task.id);
  const remaining=await store.one("SELECT data FROM objects WHERE kind=? ORDER BY id LIMIT 1",kind);
  if(!remaining)await store.remove(recordKind(employee),task.matterId);
  else {
    const r=await store.object<MatterRecord>(recordKind(employee),task.matterId);
    const next=JSON.parse(remaining.data) as Member;
    if(r&&(r.anchorTaskId||r.rootTaskId)===task.id&&next?.scopeKey===scopeKey(r.scope))
      await store.save(recordKind(employee),r.id,{...r,anchorTaskId:next.taskId});
  }
}

async function assign(store:Store,employee:string,task:Task,record:MatterRecord) {
  if(task.matterId===record.id){
    const m=await store.object<Member>(memberKind(employee,record.id),memberKey(task));
    if(m?.taskId===task.id&&m.scopeKey===scopeKey(record.scope))return record;
  }else await removeMatterMembership(store,employee,task);
  task.matterId=record.id;
  await store.save(memberKind(employee,record.id),memberKey(task),{taskId:task.id,scopeKey:scopeKey(record.scope),binding:id("mb")});
  return record;
}
/** A host-authenticated old source existed before the real materialization.
 * Preserve only its lineage fingerprint, never execution authority, report
 * content, tool details or the source's owner token. */
async function markLegacyEdge(store:Store,employee:string,task:Task,source:string){
  if(!validId(task.matterId))return;
  const record=await store.object<MatterRecord>(recordKind(employee),task.matterId);
  const key=memberKey(task),member=await store.object<MatterMember>(memberKind(employee,task.matterId),key);
  if(!record||!member||member.taskId!==task.id||!member.binding||member.scopeKey!==scopeKey(record.scope))throw Error("Historical membership changed during materialization");
  const edge:LegacyMatterEdge={employee,matter:record.id,member:key,binding:member.binding,source};
  await store.save(LEGACY_MATTER_EDGE,task.id,edge);
}
async function standalone(store:Store,employee:string,task:Task,scope:MatterScope) {
  const title=String(task.title||task.text||"").replace(/\s+/g," ").trim();
  const record:MatterRecord={id:id("mt"),scope,rootTaskId:task.id,...(Number.isSafeInteger(task.createdAt)&&task.createdAt>=0&&{createdAt:task.createdAt}),title:Array.from(title.slice(0,240)).slice(0,80).join("")};
  await store.save(recordKind(employee),record.id,record);
  return assign(store,employee,task,record);
}

/** New task or first real legacy mutation. A cloned matterId is not an
 * instruction: a new task must have its own membership or gets a new matter.
 * Existing normal writes need no additional SQL. All callers hold the task
 * writer transaction. */
// The read plan can precede a concurrent first real write of the exact old
// root. A MySQL snapshot may not see its new registry rows even when the
// anchor locking read already sees the new ID. Re-read the real membership
// and authority with the same current-read lock, never invent an alias or
// change an already assigned root. Only a same-root materialization may be
// adopted in this exceptional decision-to-lock window.
async function currentMaterializedRoot(store:Store,employee:string,owner:string,task:Task,target:Task,scope:MatterScope,path:{id:string;stamp:string}[],sourceStamp:(t:Task)=>string,eligible:(t:Task)=>boolean){
 if(!validId(target.matterId)||target.status==="deleted")return;
 const lock=store.db.dialect==="mysql"?" FOR UPDATE":"";
 const raw=async(kind:string,key:string)=>store.one("SELECT data FROM objects WHERE kind=? AND id=?"+lock,kind,key);
 const read=async<T>(kind:string,key:string):Promise<T|undefined>=>{
  const row=await raw(kind,key);if(!row)return;
  try{return JSON.parse(row.data) as T;}catch{return;}
 };
 const record=await read<MatterRecord>(recordKind(employee),target.matterId);
 if(!record||record.id!==target.matterId||record.rootTaskId!==target.id||(record.anchorTaskId||record.rootTaskId)!==target.id||
    !record.scope||!sameScope(record.scope,scope)||!fitsTask(record,employee,owner,target)||!fitsTask(record,employee,owner,task))return;
 const currentBinding=async(t:Task)=>{
  const member=await read<MatterMember>(memberKind(employee,record.id),memberKey(t));
  return member?.taskId===t.id&&member.scopeKey===scopeKey(record.scope)&&/^mb[0-9a-f]{32}$/.test(member.binding||"");
 };
 if(!await currentBinding(target))return;
 if(await raw(RETIRED_TASK_HISTORY,target.id)||await raw(RETIRED_TASK_HISTORY,task.id))return;
 const profile=employee==="default"?
  await store.one("SELECT value AS data FROM settings WHERE name=?"+lock,"employee"):
  await raw("employee",employee);
 if(!profile)return;
 try{if(JSON.parse(profile.data).ownerId!==owner)return;}catch{return;}
 if(scope.actorId!==owner){
  if(scope.kind!=="dm"||!scope.dialogId)return;
  const share=await read<BotShare>(BOT_SHARE,employee),user=await store.one("SELECT role,disabled FROM web_users WHERE id=?"+lock,scope.actorId);
  const grant=share?.ownerId===owner&&share.employeeId===employee&&Array.isArray(share.members)&&share.members.find(m=>m.userId===scope.actorId);
  if(!grant||grant.access!=="use"||grant.session!==scope.dialogId||!user||user.disabled||user.role==="viewer")return;
 }
 const readTask=async(id:string)=>{
  const row=await store.one("SELECT data,active FROM employee_tasks WHERE employee=? AND id=?"+lock,employee,id);
  if(!row)return;
  try{return JSON.parse(row.data) as Task;}catch{return;}
 };
 // The actual root is already locked. Follow the previously proved path
 // rootward→leafward, rejecting a changed edge, retired intermediate, or
 // explicit assignment outside this same real scope. No fresh title/chain
 // guessing from a newly visible unrelated row.
 for(const source of [...path].reverse()){
  const middle=await readTask(source.id);
  if(!middle||middle.status==="deleted"||!eligible(middle)||sourceStamp(middle)!==source.stamp||await raw(RETIRED_TASK_HISTORY,middle.id))return;
  if(middle.matterId&&(middle.matterId!==record.id||!fitsTask(record,employee,owner,middle)||!await currentBinding(middle)))return;
 }
 // Do not overwrite a genuine same-row assignment made by a concurrent
 // write. The old work object's missing matterId is not proof of absence.
 const now=await readTask(task.id);
 if(!now||now.status==="deleted"||!eligible(now)||sourceStamp(now)!==sourceStamp(task))
  throw Error("Historical task changed during current binding check");
 if(now.matterId){
  if(now.matterId!==record.id||!await currentBinding(now))throw Error("Historical task has a different current binding");
  return {record,existing:true};
 }
 return {record,existing:false};
}

// A current, genuine historical edge may become a display membership on the
// real first host mutation, *not* via a GET or an invented execution grant.
// If a child is the first row touched, make its known historical root real
// in that same transaction; an old root's other fields and archived data
// remain intact. No new-row path or already registered row is regrouped.
async function materializeLegacyDisplayMatter(store:Store,employee:string,owner:string,task:Task,scope:MatterScope){
 const {HistoryCatalog,legacySourceStamp,legacySourceDigest,legacyDisplayEligible,activeHistory}=await import("./historical-matters");
 const plan=await new HistoryCatalog(store,{employee,owner,user:owner,mine:true}).planLegacyWrite(task,scope);
 if(!plan)return false;
 // SQLite's existing task write transaction owns the writer. MySQL holds
 // the actual anchor row lock while touching its display membership. A
 // concurrent explicit change cannot be overwritten by a stale projection.
 const row=await store.one("SELECT data,active FROM employee_tasks WHERE employee=? AND id=?"+(store.db.dialect==="mysql"?" FOR UPDATE":""),employee,plan.id);
 if(!row)return false;
 const target=JSON.parse(row.data) as Task;
 if(!legacyDisplayEligible(target)||target.status==="deleted"||legacySourceStamp(target)!==plan.stamp)return false;
 const targetScope=await taskMatterScope(store,employee,owner,target);
 if(!targetScope||!sameScope(targetScope,scope)||scope.kind==="dm"&&scope.actorId!==scope.ownerId&&!await canUseHistoryDialog(store,employee,scope.actorId,scope.dialogId))return false;
 if((target.matterId||undefined)!==plan.matterId){
  // A previous genuinely assigned identity or an explicitly different
  // root is not this race. A new same-root, same-scope membership is.
  if(plan.matterId||plan.self||!target.matterId)return false;
  const real=await currentMaterializedRoot(store,employee,owner,task,target,scope,plan.path,legacySourceStamp,legacyDisplayEligible);
  if(!real)return false;
  if(real.existing)task.matterId=real.record.id;else {await assign(store,employee,task,real.record);await markLegacyEdge(store,employee,task,legacySourceDigest(task));}
  return true;
 }
 if(plan.matterId){
  const existing=await registeredMatter(store,employee,owner,target);
  if(!existing||existing.id!==plan.matterId||!sameScope(existing.scope,scope))return false;
 }
 if(plan.self){task.matterId=plan.matterId;return true;}
 const had=target.matterId;
 const conflict=Error("Legacy display anchor changed during materialization");
 try{
  await store.transaction(async()=>{
   if(!await attachMatter(store,employee,owner,task,target,scope))throw conflict;
   await markLegacyEdge(store,employee,task,legacySourceDigest(task));
   if(had)return;
   // Keep all other bytes of the old record's logical content, including
   // original task/source identity, status, versions and attachment refs.
   // Do not rederive active/chain/status columns or expose a new execution.
   const save=await store.run("UPDATE employee_tasks SET data=? WHERE employee=? AND id=? AND data=?",JSON.stringify(target),employee,target.id,row.data);
   if(save.changes!==1)throw conflict;
   // Only a genuinely effective present-tense intent on the newly bound
   // active root may get an event. No past publication/decision is replayed.
   if(Number(row.active)===1&&activeHistory(target.status)){
    const {indexMatterIntent}=await import("./matter-outcomes");
    await indexMatterIntent(store,employee,owner,target,JSON.parse(row.data),{intentOnly:true});
   }
  });
  return true;
 }catch(e){
  delete task.matterId;
  if(e!==conflict)throw e;
  return false;
 }
}

export async function ensureTaskMatter(store:Store,employee:string,owner:string,task:Task,newRow=false,scope?:MatterScope) {
  if(task.matterId&&!newRow)return;
  if(task.matterId&&await registeredMatter(store,employee,owner,task))return;
  const bound=scope||await taskMatterScope(store,employee,owner,task);
  if(bound&&(!newRow&&!task.matterId&&await materializeLegacyDisplayMatter(store,employee,owner,task,bound)))return;
 if(bound)await standalone(store,employee,task,bound);
}

/** Explicit attachment by a validated current user selection or a confirmed
 * current-frame business association. No implicit chain/schedule inheritance. */
export async function attachMatter(store:Store,employee:string,owner:string,task:Task,target:Task,scope:MatterScope) {
  if(task.id===target.id||task.group||target.group||task.schedule||target.schedule||task.scheduleTemplateId||target.scheduleTemplateId||task.rsi||target.rsi)return false;
  let record=await registeredMatter(store,employee,owner,target);
  if(!record){
    // Legacy without a registered identity can be materialized by a genuine
    // authorized attachment, but never repair/reuse a dangling ID by guessing.
    if(target.matterId)return false;
    const oldScope=await taskMatterScope(store,employee,owner,target);
    if(!oldScope||!sameScope(oldScope,scope))return false;
    record=await standalone(store,employee,target,oldScope);
  }
  if(!sameScope(record.scope,scope)||!fitsTask(record,employee,owner,task))return false;
  await assign(store,employee,task,record);
  return true;
}

async function currentDmScope(store:Store,employee:string,owner:string,task:Task,context:MatterContext) {
  const scope=await taskMatterScope(store,employee,owner,task,context.session);
  if(scope?.kind!=="dm"||scope.dialogId!==context.session)return;
  const row:Message|undefined=await store.message(context.session,context.seq);
  if(!row||row.role!=="user"||row.actorId!==scope.actorId||row.group||row.notice||row.backgroundReceipt||
    row.taskInput||row.delivery||row.privateResultRef||row.taskControlEcho)return;
  return scope;
}
/** Called during task creation, before the new row is committed. Only host
 * context from the actual user turn can specify a matter attachment. */
export async function matterForNewTask(store:Store,employee:string,owner:string,task:Task,context?:MatterContext,target?:Task) {
  const scope=context?await currentDmScope(store,employee,owner,task,context):await taskMatterScope(store,employee,owner,task);
  if(context?.reply){
    const reply=context.reply,row=await store.message(context.session,context.seq);
    assert(scope&&scope.kind==="dm"&&row?.matterReply?.proof===reply.proof&&row.matterReply.matterId===reply.matterId&&
      row.matterReply.anchorTaskId===reply.anchorTaskId&&context.attachTaskId===reply.anchorTaskId&&target?.id===reply.anchorTaskId&&
      await currentMatterReply(store,employee,owner,scope.actorId,context.session,reply)&&await attachMatter(store,employee,owner,task,target,scope)&&task.matterId===reply.matterId,
      "事项已变化或当前无权继续，未派出任务。请刷新事项。");
    return;
  }
  if(!scope){await ensureTaskMatter(store,employee,owner,task,true);return;}
  if(context&&scope.kind==="dm"&&scope.actorId!==scope.ownerId)
    assert(await canUseHistoryDialog(store,employee,scope.actorId,scope.dialogId),"共享权限已变更");
  if(context?.attachTaskId&&context.attachTaskId===target?.id&&await attachMatter(store,employee,owner,task,target,scope))return;
  await ensureTaskMatter(store,employee,owner,task,true,scope);
}

/** An explicit same-creator UI redispatch can keep the source matter scope;
 * another participant's legitimate control operation cannot join that scope. */
export async function matterForRedispatch(store:Store,employee:string,owner:string,task:Task,target:Task,actor:string|undefined) {
  if(!actor||actor!==actorOf(target,owner)||actor!==actorOf(task,owner)||target.group||target.rsi||target.schedule||target.scheduleTemplateId)return;
  const source=await registeredMatter(store,employee,owner,target);
  const scope=source?.scope||(!target.matterId?await taskMatterScope(store,employee,owner,target):undefined);
  if(scope&&scope.actorId===actor&&
    (scope.kind!=="dm"||scope.actorId===scope.ownerId||await canUseHistoryDialog(store,employee,scope.actorId,scope.dialogId)))
    await attachMatter(store,employee,owner,task,target,scope);
}

export async function detachTaskMatter(store:Store,employee:string,owner:string,task:Task) {
  const record=await registeredMatter(store,employee,owner,task);
  if(record)await standalone(store,employee,task,record.scope);
}

/** Existing composite objects(kind,id) index is the keyset index. Read-only,
 * bounded even if stale rows are present, and no schema migration/JSON scan. */
export async function matterPage(store:Store,employee:string,owner:string,anchor:Task,opts:{limit?:number;before?:string;activeOnly?:boolean}={}) {
  const record=await registeredMatter(store,employee,owner,anchor);
  if(!record){
    // A read never registers an old singleton or repairs a dangling registration.
    const visible=!opts.activeOnly||(!anchor.matterId&&!(anchor.schedule?.repeat&&!anchor.scheduleTemplateId)&&
      !!await store.one("SELECT 1 AS ok FROM employee_tasks WHERE employee=? AND id=? AND active=1",employee,anchor.id));
    return {record:undefined,tasks:visible?[anchor]:[],hasMore:false,nextBefore:undefined};
  }
  const limit=Math.max(1,Math.min(50,Math.trunc(opts.limit||30)));
  if(opts.before!==undefined&&!validCursor(opts.before))throw Error("Invalid matter cursor");
  const kind=memberKind(employee,record.id);
  if(opts.activeOnly){
    // Qualify against active rows before LIMIT; continue past bad/stale
    // membership records without treating them as results or page boundaries.
    const found:{key:string;task:Task}[]=[],scope=scopeKey(record.scope);
    let cursor=opts.before;
    while(found.length<=limit){
      const take=limit+1-found.length;
      const rows=await store.activeMatterMembers(employee,kind,take,cursor);
      for(const row of rows){
        let m:Member,t:Task;
        try{m=JSON.parse(row.member);t=JSON.parse(row.task);}catch{continue;}
        if(m?.taskId!==row.taskId||m.scopeKey!==scope||t?.id!==row.taskId||t.matterId!==record.id||
           !fitsTask(record,employee,owner,t)||memberKey(t)!==row.id||(t.schedule?.repeat&&!t.scheduleTemplateId))continue;
        found.push({key:row.id,task:t});
      }
      if(rows.length<take)break;
      cursor=rows.at(-1)!.id;
    }
    const hasMore=found.length>limit,page=found.slice(0,limit);
    return {record,tasks:page.map(row=>row.task),hasMore,nextBefore:hasMore?page.at(-1)?.key:undefined};
  }
  const raw=await store.all(`SELECT id,data FROM objects WHERE kind=?${opts.before?" AND id<?":""} ORDER BY id DESC LIMIT ?`,
    ...(opts.before?[kind,opts.before,limit+1]:[kind,limit+1])) as {id:string;data:string}[];
  const hasMore=raw.length>limit,slice=raw.slice(0,limit);
  const members=slice.flatMap(row=>{
    try{const m=JSON.parse(row.data) as Member;return m.scopeKey===scopeKey(record.scope)&&typeof m.taskId==="string"?[{row,m}]:[];}
    catch{return [];}
  });
  const actual=await store.employeeTasksByIds(members.map(x=>x.m.taskId));
  const tasks:Task[]=members.flatMap(({row,m})=>{
    const entry=actual.get(m.taskId),t=entry?.task as Task|undefined;
    return entry?.employee===employee&&t&&t.matterId===record.id&&memberKey(t)===row.id&&fitsTask(record,employee,owner,t)?[t]:[];
  });
  return {record,tasks,hasMore,nextBefore:hasMore?slice.at(-1)?.id:undefined};
}
