// Constructed exclusively from host-owned frames, actual persisted calls and
// active task/actor state. No credentials, URLs or prompt text enter the ledger.
import type {Call,Message,Session,Store} from "./store";
import type {Work} from "./async-coordinator";
import type {Task} from "./employee";
import {captureVerificationSource} from "./verification-media";
import {taskConversationUser} from "./bot-sharing";
import {ServerTabPool,tabScope,type RuntimeTabKey} from "./server-tab-pool";

export function runtimeTabKey(profile:string,source:NonNullable<Awaited<ReturnType<typeof captureVerificationSource>>>,task:Task,actor:string,seq:number,call:Call):RuntimeTabKey {
  return {owner:profile,profile,scope:tabScope("runtime-v2",source.frame,source.source,source.sourceGeneration||"",
    String(source.phaseSeq??""),source.phaseCallId||"",String(task.createdAt),String(task.revision??""),String(task.planRevision??""),
    task.lastSupplement||"",taskConversationUser(task,source.owner)||"",actor,String(seq)),
    request:call.id,signature:tabScope(call.name,JSON.stringify(call.arguments))};
}
// A worker's queued tab is not a free-standing instruction. Only a live
// acceptance tied to its original ordinary, server-side parent delegation can
// transfer the old intent into the new coordinator. Reuse the same test when
// deciding whether to defer the generic interruption marker.
export function recoveryDelegate(work:Work|undefined,row:Readonly<Message>|undefined):{call:Call;more:boolean}|undefined {
  if(!work || work.phase.name!=="browser_agent" || work.coverage || work.sharedChecks || work.gapBatch ||
    work.stage || work.questionId || work.target==="client" || work.clientId ||
    !row || row.role!=="assistant" || row.seq!==work.phase.seq)return;
  const calls=row.calls?.filter(c=>c.id===work.phase.callId);
  if(calls?.length!==1)return;
  const original=calls[0],a=original.arguments;
  if(original.name!=="delegate" || a?.scene!=="computer" || typeof a.task!=="string" || !a.task.trim() ||
    a._after!==undefined || a.contextRefs!==undefined || a.clientId || a.target!==work.target ||
    (typeof a.scope==="string"?a.scope.trim():undefined)!==work.scope ||
    (typeof a.cwd==="string"?a.cwd.trim():undefined)!==work.cwd)return;
  return {call:{id:original.id,name:"browser_agent",arguments:{task:a.task,target:work.target,cwd:work.cwd,readOnly:work.readOnly}},more:a.continueWork===true};
}
export type QueuedOriginal={stage:string;seq:number;call:Call;identity:RuntimeTabKey};
// Intentionally support exactly one explicit page-open in the last native
// assistant message, never a partially-completed parallel batch, old/retired
// stage or an inferred implicit navigation. Scope and signature must already
// exist in the private broker's persisted, definitely-unsent queue.
export async function originalTabCandidate(store:Store,session:Session,profile:string,known?:ServerTabPool):Promise<QueuedOriginal|undefined>{
  if(session.phaseRole!=="browser_agent"||!session.turnInProgress||!session.asyncCoordinator||
      session.localBrowser||session.localAgent||!session.taskId||!session.ownerId||!session.employeeId)return;
  const [row,source,record]=await Promise.all([
    store.lastMessage(session.id),captureVerificationSource(store,session),store.employeeTask(session.taskId)
  ]);
  if(!source||record?.employee!==session.employeeId||row?.role!=="assistant"||!row.seq||row.calls?.length!==1 || !row.toolScene || row.toolScene!=="computer")return;
  const call=row.calls[0],args=call.arguments,task=record.task,actor=taskConversationUser(task,session.ownerId);
  if(!actor||task.status!=="running"||task.supplementPending||task.pendingGitDivergence||task.pendingActionApproval||
      task.backgroundWait||task.novaVerify||task.execution?.localBrowser||call.name!=="browser_tabs"||!args||args.action!=="open"||
      !Object.keys(args).every(k=>["action","url","view"].includes(k))||
      (args.url!==undefined && (typeof args.url!=="string"||!/^https?:\/\//i.test(args.url)))||
      (args.view!==undefined && typeof args.view!=="boolean"))return;
  const identity=runtimeTabKey(profile,source,task,actor,row.seq,call);
  if(known&&!await known.knownUnsent(identity))return;
  const rows=(await store.sharedMessages(session.id)).rows;
  const from=1+rows.findLastIndex(m=>m.newSession);
  const outstanding=new Map<string,number>();
  for(let i=from;i<rows.length;i++){
    const m=rows[i];
    for(const c of m.calls||[]){
      if(outstanding.has(c.id))return; // ambiguous original; do not choose a copy
      outstanding.set(c.id,m.seq||0);
    }
    if(m.role==="tool"&&m.callId)outstanding.delete(m.callId);
  }
  return outstanding.size===1&&outstanding.get(call.id)===row.seq?{stage:session.id,seq:row.seq,call,identity}:undefined;
}

export async function queuedOriginalTab(store:Store,pool:ServerTabPool,session:Session,profile:string):Promise<QueuedOriginal|undefined>{
  return originalTabCandidate(store,session,profile,pool);
}
