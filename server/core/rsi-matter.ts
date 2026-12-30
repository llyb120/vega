// Read-only matter publication identity for genuinely authorized RSI grants.
// None of these records can authorize execution, dispatch, resume or a tool.
import { createHash } from "node:crypto";
import { RETIRED_TASK_HISTORY,modelHistoryMessage } from "./retired-task-history";
import {historyPublicationGrant} from "./bot-sharing";
import type {Store} from "./store";
import type {Task} from "./employee";
import {rsiTurnDecision,rsiNaturalSource,rsiNaturalTurnKey,RSI_NATURAL_TURN,type RsiNaturalReceipt} from "./rsi-natural-control";
import {currentRsiPlan,sameExplicitRsiScope,cleanRsiCadenceSource,rsiCadenceChange,type Rsi,type RsiCadenceRevision} from "./rsi";
import {currentMatterReply,ensureTaskMatter,registeredMatter,memberKey,scopeKey,type MatterRecord,type MatterMember,type MatterReplyRef,type MatterReplyBinding} from "./matters";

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
 return !a&&!b||!!a&&!!b&&a.anchorTaskId===b.anchorTaskId&&a.matterId===b.matterId&&a.proof===b.proof&&a.session===b.session&&a.sourceSeq===b.sourceSeq&&a.purpose===b.purpose&&a.context?.scopeText===b.context?.scopeText&&a.context?.scopeMode===b.context?.scopeMode&&a.context?.intervalMinutes===b.context?.intervalMinutes;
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
 if(bound)await store.save(RSI_MATTER_GRANT,plan.id,{...bound.edge,plan:plan.id,source:source(plan),authority:authority(plan),...(plan.rsi?.handoff&&{handoff:{anchorTaskId:plan.rsi.handoff.anchorTaskId,matterId:plan.rsi.handoff.matterId,proof:plan.rsi.handoff.proof,session:plan.rsi.handoff.session,sourceSeq:plan.rsi.handoff.sourceSeq,...(plan.rsi.handoff.purpose&&{purpose:plan.rsi.handoff.purpose}),...(plan.rsi.handoff.context&&{context:plan.rsi.handoff.context})}})});
}
export async function readRsiMatterGrant(store:Store,employee:string,owner:string,plan:Task){
 if(await store.object(RETIRED_TASK_HISTORY,plan.id))return;
 const bound=await member(store,employee,plan,owner),g=await store.object<RsiMatterGrant>(RSI_MATTER_GRANT,plan.id);
 return bound&&validRsiGrant(g,bound.record,bound.m,plan,employee,owner)?{grant:g!,matter:bound.record}:undefined;
}
export function rsiCadenceTurnKey(employee:string,owner:string,session:string,seq:number){
 return createHash("sha256").update(JSON.stringify([owner,JSON.stringify([employee,session,seq])])).digest("hex");
}
export type RsiCadenceTurn={planId:string;revision:number;proof:string;intervalMinutes:number};
/** A timing receipt is independent of the immutable grant and must match its
 * live identity and actual prior owner message. A projection never writes. */
export async function validRsiCadenceRevision(store:Store,employee:string,owner:string|undefined,plan:Task,knownGrant?:RsiMatterGrant){
 const cadence=plan.rsi?.cadence,stored=await store.object<RsiCadenceRevision>("rsi-cadence-current",plan.id);
 if(!cadence)return stored===undefined;
 if(!owner||!stored||(["revision","intervalMinutes","session","seq","at","proof","grantBinding","authority"] as const).some(k=>stored[k]!==cadence[k])||!Number.isSafeInteger(cadence.revision)||cadence.revision<1||
   !Number.isSafeInteger(cadence.seq)||!Number.isSafeInteger(cadence.at)||cadence.at<1||cadence.session!==plan.chatSource?.session||
   cadence.seq<=plan.chatSource.seq||plan.schedule?.repeat?.kind!=="interval"||plan.schedule.repeat.everyMinutes!==cadence.intervalMinutes)return false;
 const grant=knownGrant||(await readRsiMatterGrant(store,employee,owner,plan))?.grant;
 if(!grant||grant.binding!==cadence.grantBinding||grant.authority!==cadence.authority)return false;
 const source=await modelHistoryMessage(store,cadence.session,cadence.seq),turn=await store.object<RsiCadenceTurn>("rsi-cadence-turn",rsiCadenceTurnKey(employee,owner,cadence.session,cadence.seq));
 return !!source&&cleanRsiCadenceSource(source,owner)&&rsiCadenceChange(source.text||"")?.intervalMinutes===cadence.intervalMinutes&&
   (!source.matterReply||source.matterReply.purpose!=="rsi_cadence"||source.matterReply.proof===cadence.proof)&&
   turn?.planId===plan.id&&turn.revision===cadence.revision&&turn.proof===cadence.proof&&turn.intervalMinutes===cadence.intervalMinutes;
}
// An audit ring is useful history, not an immutable authorization receipt.
// Preserve only the original control identity, no user text or worker data.
const RSI_OWNER_STOP="rsi-owner-stop";
type RsiOwnerStop={employee:string;owner:string;plan:string;matter:string;grantBinding:string;authority:string;
 at:number;source:"ui_control"|"ui_schedule"|"model_chat"|"chat_intake";actorId:string;sessionId?:string;natural?:{seq:number;source:string}};
function validStopControl(stop:{at?:number;source?:string;actorId?:string;sessionId?:string},owner:string,dialog:string){
 return typeof stop.at==="number"&&Number.isSafeInteger(stop.at)&&stop.at>0&&stop.actorId===owner&&
  (stop.source==="ui_control"||stop.source==="ui_schedule"||stop.source==="model_chat"&&stop.sessionId===dialog);
}
async function ownerStopReceipt(store:Store,employee:string,owner:string,plan:Task,grant:RsiMatterGrant,freeze=false):Promise<RsiOwnerStop|undefined>{
 if(plan.status!=="stopped"||plan.rsi?.source!=="chat"||plan.rsi.kind!=="plan"||plan.rsi.handoff||!plan.chatSource)return;
 const dialog=plan.chatSource.session;
 const saved=await store.object<RsiOwnerStop>(RSI_OWNER_STOP,plan.id);
 if(saved!==undefined){
  if(!saved||typeof saved!=="object"||saved.employee!==employee||saved.owner!==owner||saved.plan!==plan.id||saved.matter!==grant.matter||
    saved.grantBinding!==grant.binding||saved.authority!==grant.authority)return;
  if(saved.source!=="chat_intake")return validStopControl(saved,owner,dialog)?saved:undefined;
  // A natural stop is not a generic chat-intake audit entry. Only the
  // exact immutable, already consumed owner turn can prove this stop.
  const n=saved.natural;
  if(!n||saved.actorId!==owner||saved.sessionId!==dialog||plan.rsi.control?.at!==saved.at||plan.rsi.control?.action!=="stop")return;
  const message=await modelHistoryMessage(store,dialog,n.seq);
  const turn=await store.object<RsiNaturalReceipt>(RSI_NATURAL_TURN,rsiNaturalTurnKey(employee,owner,dialog,n.seq));
  const parsed=message&&rsiTurnDecision(message.text||"");
  return message?.actorId===owner&&parsed?.kind==="control"&&parsed.action==="stop"&&rsiNaturalSource(message)===n.source&&
    turn?.acted&&turn.planId===plan.id&&turn.action==="stop"&&turn.source===n.source?saved:undefined;
 }
 // Legacy grants may have the real owner-stop receipt only in the bounded
 // schedule audit. Adopt it only during a writer transaction that already
 // validated this exact stopped grant. An automatic fence never qualifies.
 const event=plan.scheduleAudit?.find(e=>e.action==="pause"&&e.after?.status==="stopped"&&
   !!e.before?.status&&!["done","stopped","sealed","failed","cancelled","deleted"].includes(e.before.status)&&
   validStopControl(e,owner,dialog));
 if(!event)return;
 const receipt:RsiOwnerStop={employee,owner,plan:plan.id,matter:grant.matter,grantBinding:grant.binding,authority:grant.authority,
  at:event.at,source:event.source as RsiOwnerStop["source"],actorId:owner,...(event.sessionId&&{sessionId:event.sessionId})};
 if(freeze)await store.save(RSI_OWNER_STOP,plan.id,receipt);
 return receipt;
}
/** Called only by the authenticated explicit stop writer or the new grant
 * writer inside the same Store transaction, never by a GET. */
export async function freezeRsiOwnerStop(store:Store,employee:string,owner:string,plan:Task,natural?:{session:string;seq:number}){
 if(plan.status!=="stopped"||plan.rsi?.kind!=="plan"||plan.rsi.source!=="chat"||plan.rsi.handoff)return;
 const grant=await readRsiMatterGrant(store,employee,owner,plan);
 if(!grant)return;
 if(!natural)return ownerStopReceipt(store,employee,owner,plan,grant.grant,true);
 // Called only by the already-fenced natural control writer, never by a
 // schedule audit or a GET. Its consumption receipt commits atomically.
 if(natural.session!==plan.chatSource?.session||plan.rsi.control?.action!=="stop"||await store.object(RSI_OWNER_STOP,plan.id))return;
 const source=await modelHistoryMessage(store,natural.session,natural.seq),parsed=source&&rsiTurnDecision(source.text||"");
 if(!source||source.actorId!==owner||parsed?.kind!=="control"||parsed.action!=="stop")return;
 const saved:RsiOwnerStop={employee,owner,plan:plan.id,matter:grant.grant.matter,grantBinding:grant.grant.binding,authority:grant.grant.authority,
  at:plan.rsi.control.at,source:"chat_intake",actorId:owner,sessionId:natural.session,natural:{seq:natural.seq,source:rsiNaturalSource(source)}};
 await store.save(RSI_OWNER_STOP,plan.id,saved);return saved;
}
/** Resolve the old, genuinely published owner grant and its private matter.
 * This is a *new* explicit grant route only for a stopped native chat plan;
 * never a capability to resume the old execution or a generic matter reply. */
export async function bindStoppedRsiRegrant(store:Store,employee:string,owner:string|undefined,actor:string,dialog:string,ref:MatterReplyRef,text?:string):Promise<MatterReplyBinding|undefined>{
 if(!owner||actor!==owner||!dialog||typeof ref?.anchorTaskId!=="string"||!ref.anchorTaskId||ref.anchorTaskId.length>128||
   typeof ref.matterId!=="string"||!/^mt[0-9a-f]{32}$/u.test(ref.matterId))return;
 const found=await store.employeeTask(ref.anchorTaskId),plan=found?.task as Task|undefined;
 if(found?.employee!==employee||!plan||plan.id!==ref.anchorTaskId||plan.matterId!==ref.matterId||plan.status!=="stopped"||
   plan.rsi?.kind!=="plan"||plan.rsi.source!=="chat"||plan.rsi.handoff||!plan.chatSource||plan.chatSource.session!==dialog)return;
 const session=await store.session(dialog).catch(()=>undefined);
 if(!session||session.employeeId!==employee||session.ownerId!==owner||session.botUserId||session.taskId||session.groupId||session.phaseRole)return;
 const previous=await modelHistoryMessage(store,dialog,plan.chatSource.seq);
 if(previous?.role!=="user"||previous.actorId!==owner||previous.group||previous.quote||previous.text?.trim()!==plan.text||
   (text!==undefined&&!sameExplicitRsiScope(plan.text,text)))return;
 const bound=await readRsiMatterGrant(store,employee,owner,plan),access=await historyPublicationGrant(store,employee,owner,owner,dialog);
 if(!bound||!access||bound.grant.handoff||bound.matter.id!==ref.matterId||bound.matter.scope.kind!=="dm"||
   bound.matter.scope.dialogId!==dialog||bound.matter.scope.actorId!==owner||(bound.matter.anchorTaskId||bound.matter.rootTaskId)!==plan.id)return;
 const stop=await ownerStopReceipt(store,employee,owner,plan,bound.grant);if(!stop)return;
 const proof=createHash("sha256").update(JSON.stringify(["stopped-rsi-regrant",employee,owner,dialog,plan.id,ref.matterId,bound.grant.binding,bound.grant.authority,stop.at,stop.source,stop.actorId,stop.sessionId??null,access,...(stop.natural?[stop.natural]:[])])).digest("hex");
 return {matterId:ref.matterId,anchorTaskId:plan.id,proof,purpose:"rsi_regrant"};
}
export async function currentStoppedRsiRegrant(store:Store,employee:string,owner:string|undefined,actor:string,dialog:string,binding:MatterReplyBinding,text?:string){
 if(binding.purpose!=="rsi_regrant")return false;
 const actual=await bindStoppedRsiRegrant(store,employee,owner,actor,dialog,binding,text);
 return !!actual&&actual.proof===binding.proof;
}
/** The presentation origin is not an execution authority. Validate the original
 * owner, DM, target and current member incarnation even for historic reads. */
export async function rsiPresentationOrigin(store:Store,employee:string,owner:string,g:RsiMatterGrant){
 const h=g.handoff;
 if(!h||g.owner!==owner||g.employee!==employee||g.source!=="chat")return;
 if(!(h.purpose==="rsi_regrant"?await currentStoppedRsiRegrant(store,employee,owner,owner,h.session,h):
      await currentMatterReply(store,employee,owner,owner,h.session,h)))return;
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
 if(task.status!==(kind==="report"?"done":"running"))return;
 return rsiMatterWorkBinding(store,employee,owner,task,plan,instruction,recipient,ownerSession);
}
/** The same exact owner grant, work edge and root session identity used by
 * publication. Identity alone is never dispatch or publication authority. */
export async function rsiMatterWorkBinding(store:Store,employee:string,owner:string,task:Task,plan:Task,instruction:string|undefined,recipient:string,ownerSession:string){
 if(task.rsi?.kind!=="work"||recipient!==ownerSession||!currentRsiPlan(plan,task,owner,instruction))return;
 const chat=await store.session(recipient).catch(()=>undefined),root=task.workSession&&await store.session(task.workSession).catch(()=>undefined);
 if(!chat||chat.employeeId!==employee||chat.ownerId!==owner||(chat.botUserId||chat.ownerId)!==owner||chat.taskId||chat.groupId||chat.phaseRole||
   !root||root.employeeId!==employee||root.ownerId!==owner||root.taskId!==task.id||root.rsiGrant!==plan.id||root.groupId||root.relayComputer||root.readOnly||root.phaseRole)return;
 const target=await readRsiMatterGrant(store,employee,owner,plan),bound=await member(store,employee,task,owner);
 const work=await store.object<RsiMatterWork>(RSI_MATTER_WORK,task.id);
 if(!target||!bound||!validRsiMatterWork(work,bound.record,bound.m,task,target.grant))return;
 const matter=target.grant.handoff?await rsiPresentationOrigin(store,employee,owner,target.grant):target.matter;
 return matter?{...target,matter,member:bound.m,work:work!}:undefined;
}
