// Read-only matter publication identity for genuinely authorized RSI grants.
// None of these records can authorize execution, dispatch, resume or a tool.
import { createHash } from "node:crypto";
import { RETIRED_TASK_HISTORY } from "./retired-task-history";
import type {Store} from "./store";
import type {Task} from "./employee";
import {currentRsiPlan,type Rsi} from "./rsi";
import {currentMatterReply,ensureTaskMatter,registeredMatter,memberKey,scopeKey,type MatterRecord,type MatterMember} from "./matters";

export const RSI_MATTER_GRANT="rsi-matter-grant";
export const RSI_MATTER_WORK="rsi-matter-work";
export async function hasRsiMatterEdge(store:Store,task:string){return !!await store.one("SELECT id FROM objects WHERE kind IN (?,?) AND id=? LIMIT 1",RSI_MATTER_GRANT,RSI_MATTER_WORK,task);}
type Edge={employee:string;owner:string;task:string;matter:string;member:string;binding:string;scope:string};
export type RsiMatterGrant=Edge&{source:"chat"|"principles";plan:string;authority:string;handoff?:Omit<NonNullable<Rsi["handoff"]>,"releasedVersion">};
export type RsiMatterWork=Edge&{plan:string;grantBinding:string;authority:string};
const source=(t:Task)=>t.rsi?.source;
const authority=(plan:Task)=>createHash("sha256").update(JSON.stringify([source(plan),plan.text,plan.chatSource?.session??null,plan.chatSource?.seq??null])).digest("hex");
function matchesOrigin(g:RsiMatterGrant,t:Task){
 const a=g.handoff,b=t.rsi?.handoff;
 return !a&&!b||!!a&&!!b&&a.anchorTaskId===b.anchorTaskId&&a.matterId===b.matterId&&a.proof===b.proof&&a.session===b.session&&a.sourceSeq===b.sourceSeq&&a.context?.scopeText===b.context?.scopeText&&a.context?.intervalMinutes===b.context?.intervalMinutes;
}
const owned=(employee:string,owner:string,t:Task)=>!!owner&&t.employeeId===employee&&t.creatorId===owner&&t.owner?.token===owner&&!t.group&&t.execution?.ownerId===owner;
export function validRsiGrant(g:RsiMatterGrant|undefined,record:MatterRecord|undefined,m:MatterMember|undefined,t:Task,employee:string,owner:string) {
 return !!g&&!!record&&!!m&&owned(employee,owner,t)&&t.rsi?.kind==="plan"&&t.rsi.planId===t.id&&g.plan===t.id&&matchesOrigin(g,t)&&g.source===source(t)&&g.authority===authority(t)&&
   g.employee===employee&&g.owner===owner&&g.task===t.id&&g.matter===record.id&&record.rootTaskId===t.id&&t.matterId===record.id&&
   record.scope.ownerId===owner&&record.scope.actorId===owner&&record.scope.employeeId===employee&&record.scope.kind!=="group"&&
   g.scope===scopeKey(record.scope)&&g.member===memberKey(t)&&g.binding===m.binding&&!!g.binding&&m.taskId===t.id&&m.scopeKey===g.scope&&t.status!=="deleted";
}
async function member(store:Store,employee:string,t:Task,owner:string) {
 const record=await registeredMatter(store,employee,owner,t);
 const m=record&&await store.object<MatterMember>("matter-members:"+employee+":"+record.id,memberKey(t));
 if(!record||!m?.binding||!owned(employee,owner,t)||record.scope.actorId!==owner)return;
 return {record,m,edge:{employee,owner,task:t.id,matter:record.id,member:memberKey(t),binding:m.binding,scope:scopeKey(record.scope)}};
}
export async function registerRsiMatterGrant(store:Store,employee:string,owner:string,plan:Task,instruction?:string) {
 // Called ONLY from creation of a new grant, while the original authority
 // and owner turn have already been checked by the existing RSI lifecycle.
 if(!owned(employee,owner,plan)||!currentRsiPlan(plan,plan,owner,instruction)||await store.object(RSI_MATTER_GRANT,plan.id))return;
 await ensureTaskMatter(store,employee,owner,plan,true);
 const bound=await member(store,employee,plan,owner);
 if(bound)await store.save(RSI_MATTER_GRANT,plan.id,{...bound.edge,plan:plan.id,source:source(plan),authority:authority(plan),...(plan.rsi?.handoff&&{handoff:{anchorTaskId:plan.rsi.handoff.anchorTaskId,matterId:plan.rsi.handoff.matterId,proof:plan.rsi.handoff.proof,session:plan.rsi.handoff.session,sourceSeq:plan.rsi.handoff.sourceSeq,...(plan.rsi.handoff.context&&{context:plan.rsi.handoff.context})}})});
}
export async function readRsiMatterGrant(store:Store,employee:string,owner:string,plan:Task){
 if(await store.object(RETIRED_TASK_HISTORY,plan.id))return;
 const bound=await member(store,employee,plan,owner),g=await store.object<RsiMatterGrant>(RSI_MATTER_GRANT,plan.id);
 return bound&&validRsiGrant(g,bound.record,bound.m,plan,employee,owner)?{grant:g!,matter:bound.record}:undefined;
}
/** The presentation origin is not an execution authority. Validate the original
 * owner, DM, target and current member incarnation even for historic reads. */
export async function rsiPresentationOrigin(store:Store,employee:string,owner:string,g:RsiMatterGrant){
 const h=g.handoff;
 if(!h||g.owner!==owner||g.employee!==employee||g.source!=="chat"||!await currentMatterReply(store,employee,owner,owner,h.session,h))return;
 const target=await store.object<MatterRecord>("matter:"+employee,h.matterId);
 return target?.id===h.matterId&&target.scope.kind==="dm"&&target.scope.dialogId===h.session&&target.scope.actorId===owner?target:undefined;
}
export function validRsiMatterWork(w:RsiMatterWork|undefined,record:MatterRecord|undefined,m:MatterMember|undefined,t:Task,g:RsiMatterGrant) {
 return !!w&&!!record&&!!m&&owned(g.employee,g.owner,t)&&t.rsi?.kind==="work"&&t.rsi.planId===g.plan&&source(t)===g.source&&
  w.employee===g.employee&&w.owner===g.owner&&w.plan===g.plan&&w.grantBinding===g.binding&&w.authority===g.authority&&w.task===t.id&&w.matter===record.id&&
  t.matterId===record.id&&record.rootTaskId===t.id&&record.scope.actorId===g.owner&&record.scope.ownerId===g.owner&&record.scope.employeeId===g.employee&&record.scope.kind!=="group"&&
  scopeKey(record.scope)===w.scope&&w.member===memberKey(t)&&w.binding===m.binding&&!!w.binding&&m.taskId===t.id&&m.scopeKey===w.scope&&t.status!=="deleted";
}
export async function bindRsiMatterWork(store:Store,employee:string,owner:string,task:Task,plan:Task,scan:Task,instruction?:string) {
 if(task.rsi?.kind!=="work"||scan.rsi?.kind!=="scan"||scan.status!=="running"||!owned(employee,owner,scan)||
   !currentRsiPlan(plan,task,owner,instruction)||!currentRsiPlan(plan,scan,owner,instruction)||await store.object(RSI_MATTER_WORK,task.id))return;
 const session=scan.workSession&&await store.session(scan.workSession).catch(()=>undefined);
 if(!session||session.employeeId!==employee||session.ownerId!==owner||session.taskId!==scan.id||session.rsiGrant!==plan.id||session.phaseRole||session.readOnly)return;
 const bound=await member(store,employee,task,owner),target=await readRsiMatterGrant(store,employee,owner,plan);
 if(bound&&target)await store.save(RSI_MATTER_WORK,task.id,{...bound.edge,plan:plan.id,grantBinding:target.grant.binding,authority:target.grant.authority});
}
export async function rsiMatterPublication(store:Store,employee:string,owner:string,task:Task,plan:Task,instruction:string|undefined,recipient:string,ownerSession:string,kind:"report"|"step"="report") {
 if(task.status!==(kind==="report"?"done":"running")||task.rsi?.kind!=="work"||recipient!==ownerSession||!currentRsiPlan(plan,task,owner,instruction))return;
 const chat=await store.session(recipient).catch(()=>undefined),root=task.workSession&&await store.session(task.workSession).catch(()=>undefined);
 if(!chat||chat.employeeId!==employee||chat.ownerId!==owner||(chat.botUserId||chat.ownerId)!==owner||chat.taskId||chat.groupId||chat.phaseRole||
   !root||root.employeeId!==employee||root.ownerId!==owner||root.taskId!==task.id||root.rsiGrant!==plan.id||root.groupId||root.relayComputer||root.readOnly||root.phaseRole)return;
 const target=await readRsiMatterGrant(store,employee,owner,plan),bound=await member(store,employee,task,owner);
 const work=await store.object<RsiMatterWork>(RSI_MATTER_WORK,task.id);
 if(!target||!bound||!validRsiMatterWork(work,bound.record,bound.m,task,target.grant))return;
 const matter=target.grant.handoff?await rsiPresentationOrigin(store,employee,owner,target.grant):target.matter;
 return matter?{...target,matter,member:bound.m,work:work!}:undefined;
}
