import type { Task } from "./employee";
import type { Message, Store } from "./store";
import { assert, id } from "./util";
import { canUseHistoryDialog } from "./bot-sharing";

/** Matter identity is display/business scope only: never execution, authorization,
 * evidence, planning, workspace or a continuation checkpoint. */
export type MatterScope = {
  employeeId:string; ownerId:string; actorId:string;
  kind:"dm"|"direct"|"group"; dialogId?:string; groupId?:string;
};
export type MatterRecord = {id:string;scope:MatterScope;rootTaskId:string;anchorTaskId?:string;createdAt?:number;title:string};
export type MatterContext = {session:string;seq:number;attachTaskId?:string};
export type MatterMember = {taskId:string;scopeKey:string;binding?:string};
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

/** Remove only this task's real membership. Do not erase another task's record. */
export async function removeMatterMembership(store:Store,employee:string,task:Task) {
  if(!validId(task.matterId))return;
  const kind=memberKind(employee,task.matterId),key=memberKey(task);
  const member=await store.object<Member>(kind,key);
  if(member?.taskId!==task.id)return;
  await store.remove(kind,key);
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
export async function ensureTaskMatter(store:Store,employee:string,owner:string,task:Task,newRow=false,scope?:MatterScope) {
  if(task.matterId&&!newRow)return;
  if(task.matterId&&await registeredMatter(store,employee,owner,task))return;
  const bound=scope||await taskMatterScope(store,employee,owner,task);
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
