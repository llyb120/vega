import type { Task } from "./employee";
import type { Redactor } from "./util";
import type { Session, Store } from "./store";
import { scopedFramePhase } from "./frame-evidence";
import { deliveryOwnerBinding, retiredContext, RETIRED_TASK_HISTORY } from "./retired-task-history";
import { deliveryFinalNoticeId, readHostProofSummary, reportFrame } from "./delivery-versions";
import { partialDigest } from "./partial-delivery";
import { containsSensitiveEnvelope } from "./review-evidence-store";
import { normalizeCompletionCoverage } from "./coverage-submission";
import { diagnoseFrozenCitation, frozenHostAssertionIndex, frozenReportCitationIndex, type HostProofSummaryV1 } from "./host-proof";
import { isFinalDeliveryVersionStatus } from "../../shared/delivery-version-history";

/**
 * On-demand aggregate only. This is not a trace export, a model request, or
 * a delivery-quality decision. Older telemetry lacks absolute start/end
 * boundaries; cumulative work can exceed elapsed wall time.
 */
const MAX_ROWS=12000, MAX_STAGES=48, MAX_RUNS=256, MAX_USAGE=12000;
type Range={session:Session;after:number;through:number;from:number;to:number;role:"main"|"browser"|"ui"|"coding"|"advisor"};
type Row=Record<string,unknown>;
type Span={start:number;end:number};
const number=(v:unknown):number|undefined=>{
  if(typeof v==="string"&&!/^\d+$/.test(v))return;
  if(typeof v!=="number"&&typeof v!=="string")return;
  const n=Number(v);return Number.isSafeInteger(n)&&n>=0?n:undefined;
};
const positive=(v:unknown)=>{const n=number(v);return n!==undefined&&n>0?n:undefined;};
const str=(v:unknown)=>typeof v==="string"&&v&&v!=="null"&&v.length<=512?v:undefined;
const bool=(v:unknown)=>v===true||v===1||v==="true"||v==="1";
const terminal=(s:string)=>["done","failed","stopped","cancelled","sealed"].includes(s);
const outRole=(s:Session):Range["role"]=>s.phaseRole==="browser_agent"?"browser":s.phaseRole==="ui_polish_agent"?"ui":
  s.phaseRole==="code_agent"?"coding":"advisor";
const usable=(r:Row)=>!bool(r.retired)&&!str(r.runtime);
function union(spans:Span[]) {
  let total=0,start:number|undefined,end=0;
  for(const s of spans.slice().sort((a,b)=>a.start-b.start||a.end-b.end)){
    if(start===undefined){start=s.start;end=s.end;}
    else if(s.start<=end)end=Math.max(end,s.end);
    else{total+=end-start;start=s.start;end=s.end;}
  }
  return total+(start===undefined?0:end-start);
}
function add(sum:number,n:number|undefined){return n===undefined?sum:Math.min(Number.MAX_SAFE_INTEGER,sum+n);}
export function performanceTaskFence(task:Task,ownerId:string) {
  // Internal only. No task contents or credential/token values are returned.
  return JSON.stringify([ownerId,task.id,task.workSession,task.computerSession,task.legacyWorkSession,task.previousSessions,
    task.revision||0,task.runSeq,task.cycleBoundarySeq,task.cycleBoundaryAt,task.createdAt,task.finishedAt,task.status,
    deliveryOwnerBinding(task.owner?.token),task.creatorId,task.group?.groupId,task.execution?.ownerId,
    task.deliveryVersions?.map(v=>[v.id,v.status,v.ownerOnly,v.revisionFamily,v.hostAcceptance?.digest])]);
}
function sessionFence(s:Session){
  return JSON.stringify([s.id,s.ownerId,s.employeeId,s.taskId,s.groupId,s.taskGroupId,s.botUserId,s.phaseParent,s.stageSource,s.phaseRole,
    s.checkpointSeq,s.phaseSeq,s.phaseCallId,s.createdAt,s.phaseRuns?.map(r=>[r.seq,r.callId,r.role,r.startMsgSeq,r.startedAt,r.endedAt])]);
}
function callKeys(row:Row) {
  const result:{id:string;name:string;index:number}[]=[];
  const count=number(row.callCount)??0;
  for(let i=0;i<Math.min(8,count);i++){
    const id=str(row["call"+i+"id"]),name=str(row["call"+i+"name"]);
    if(id&&name)result.push({id,name,index:i});
  }
  return {calls:result,count,complete:count===result.length&&new Set(result.map(c=>c.id)).size===result.length};
}
function performanceModels(){
  return {recordedRounds:0,timedRounds:0,modelWindowCumulativeMs:0,attemptRounds:0,recordedAttempts:0,
    recordedEmptyRetries:0,recordedRetryLatencyMs:0};
}
function addModel(result:ReturnType<typeof performanceModels>,row:Row,from:number) {
  result.recordedRounds++;
  const elapsed=number(row.modelElapsedMs),at=positive(row.at);
  // A window longer than its own allowed source lifetime may straddle the
  // checkpoint or be a corrupt clock. Do not move earlier-frame time here.
  const ms=elapsed!==undefined&&at!==undefined&&elapsed<=at-from?elapsed:undefined,attempts=positive(row.attempts);
  if(ms!==undefined){result.timedRounds++;result.modelWindowCumulativeMs=add(result.modelWindowCumulativeMs,ms);}
  if(attempts!==undefined){result.attemptRounds++;result.recordedAttempts=add(result.recordedAttempts,attempts);}
  result.recordedEmptyRetries=add(result.recordedEmptyRetries,number(row.emptyRetries));
  result.recordedRetryLatencyMs=add(result.recordedRetryLatencyMs,number(row.retryLatencyMs));
}
type BatchResult={spans:Span[];completionSpans:Span[];proposed:number;receipts:number;errorReceipts:number;hostRejectedReceipts:number;
  incompleteBatches:number;completionProposed:number;completionMatched:number};
function taskBatches(rows:Row[],from:number,to:number):BatchResult {
  const result:BatchResult={spans:[],completionSpans:[],proposed:0,receipts:0,errorReceipts:0,hostRejectedReceipts:0,
    incompleteBatches:0,completionProposed:0,completionMatched:0};
  // Tools are correlated only to the exact preceding assistant batch in
  // the same session; user/expert notices cannot create a batch or receipt.
  let batch:{row:Row;keys:ReturnType<typeof callKeys>;found:Map<string,Row>;ambiguous:boolean}|undefined;
  const finish=()=>{
    if(!batch)return;
    const {row,keys,found,ambiguous}=batch;
    const hasComplete=keys.calls.some(c=>c.name==="task_complete");
    if(keys.count>0){
      const start=positive(row.at),ends=[...found.values()].map(r=>positive(r.at));
      if(!ambiguous&&keys.complete&&found.size===keys.count&&start!==undefined&&start>=from&&ends.every(v=>v!==undefined&&v>=start&&v<=to)){
        const span={start,end:Math.max(start,...ends as number[])};
        result.spans.push(span);
        if(hasComplete){result.completionSpans.push(span);result.completionMatched++;}
      }else result.incompleteBatches++;
    }
    batch=undefined;
  };
  for(const row of rows){
    if(!usable(row))continue;
    if(row.role==="assistant"){
      finish();
      const keys=callKeys(row);
      result.proposed+=keys.count;
      result.completionProposed+=keys.calls.filter(c=>c.name==="task_complete").length;
      if(keys.count)batch={row,keys,found:new Map(),ambiguous:false};
    }else if(row.role==="tool"){
      result.receipts++;
      if(bool(row.error))result.errorReceipts++;
      if(bool(row.codingGate))result.hostRejectedReceipts++;
      const id=str(row.callId);
      if(batch&&id&&batch.keys.calls.some(c=>c.id===id&&c.name===row.name)){
        if(batch.found.has(id))batch.ambiguous=true;
        else batch.found.set(id,row);
      }
    }
  }
  finish();return result;
}

/** Optional, closed numeric breakdown computed from the same bounded
 * current-frame assistant/tool joins. No transcript, identifiers, arbitrary
 * names, or argument values leave this function. */
const toolKinds=["tabs_open","tabs_open_query_supplied","tabs_goto","tabs_goto_query_supplied","tabs_reload","tabs_list","tabs_close","tabs_other",
  "view_query_supplied","view_other","browser_eval","browser_act","browser_debug","browser_download","browser_experience",
  "brief_coverage","brief_evidence","brief_set","brief_read","brief_other","phase_context","delegate","send_message","task_complete","read","other"] as const;
type ToolKind=typeof toolKinds[number];
const toolKindSet=new Set<string>(toolKinds);
function toolKind(name:string,row:Row,index:number):ToolKind{
  const category=row["call"+index+"category"];
  if(typeof category==="string"&&toolKindSet.has(category)&&
    (name==="browser_tabs"&&category.startsWith("tabs_")||name==="browser_view"&&category.startsWith("view_")||
      name==="task_brief"&&category.startsWith("brief_")))return category as ToolKind;
  if(name==="browser_tabs")return "tabs_other";
  if(name==="browser_view")return "view_other";
  if(name==="task_brief")return "brief_other";
  return ["browser_eval","browser_act","browser_debug","browser_download","browser_experience","phase_context","delegate","send_message","task_complete","read"].includes(name)
    ?name as ToolKind:"other";
}
type ToolCounter={proposed:number;matchedReceipts:number;errorReceipts:number;hostRejectedReceipts:number};
const newCounter=():ToolCounter=>({proposed:0,matchedReceipts:0,errorReceipts:0,hostRejectedReceipts:0});
type ToolBreakdown={counter:ToolCounter;singleCallBatches:number;multiCallBatches:number;matchedBatches:number;unpairedBatches:number;
  spans:Span[];families:Map<ToolKind,ToolCounter>;limited:boolean};
const makeBreakdown=():ToolBreakdown=>({counter:newCounter(),singleCallBatches:0,multiCallBatches:0,matchedBatches:0,
  unpairedBatches:0,spans:[],families:new Map(),limited:false});
function accumulateBreakdown(rows:Row[],from:number,to:number,out:ToolBreakdown):boolean{
  const restricted=(r:Row)=>bool(r.privateReceipt)||bool(r.replayedReceipt);
  // Withhold the entire optional detail rather than disclose protected
  // record presence or counts by omitting individual private receipts.
  if(rows.some(r=>restricted(r)||bool(r.retired)||bool(r.historicalRead)||number(r.privateReceipt)===undefined||
    number(r.replayedReceipt)===undefined||r.role==="assistant"&&(number(r.callCount)??0)>8))return false;
  // A recycled/ambiguous call identifier must not attribute a later
  // receipt to a different action. Only exact one-to-one row metadata.
  const authors=new Map<string,number>(),returns=new Map<string,number>();
  for(const row of rows)if(usable(row)){
    if(row.role==="assistant")for(const key of callKeys(row).calls)authors.set(key.id,(authors.get(key.id)||0)+1);
    if(row.role==="tool"){const id=str(row.callId);if(id)returns.set(id,(returns.get(id)||0)+1);}
  }
  let batch:{row:Row;keys:ReturnType<typeof callKeys>;found:Map<string,Row>;ambiguous:boolean}|undefined;
  const finish=()=>{
    if(!batch)return;
    const {row,keys,found,ambiguous}=batch;
    batch=undefined;
    if(!keys.count)return;
    if(!keys.complete){out.unpairedBatches++;out.limited=true;return;}
    if(keys.count===1)out.singleCallBatches++;else out.multiCallBatches++;
    for(const key of keys.calls){
      const kind=toolKind(key.name,row,key.index),counts=out.families.get(kind)||newCounter();
      counts.proposed++;out.counter.proposed++;
      out.families.set(kind,counts);
    }
    const start=positive(row.at),ends=[...found.values()].map(r=>positive(r.at));
    if(ambiguous||found.size!==keys.count||!keys.calls.every(key=>authors.get(key.id)===1&&returns.get(key.id)===1)||start===undefined||start<from||
      ends.some(v=>v===undefined||v<start||v>to)){
      out.unpairedBatches++;out.limited=true;return;
    }
    out.matchedBatches++;out.spans.push({start,end:Math.max(start,...ends as number[])});
    for(const key of keys.calls){
      const returned=found.get(key.id)!,counts=out.families.get(toolKind(key.name,row,key.index))!;
      counts.matchedReceipts++;out.counter.matchedReceipts++;
      if(bool(returned.error)){counts.errorReceipts++;out.counter.errorReceipts++;}
      if(bool(returned.codingGate)){counts.hostRejectedReceipts++;out.counter.hostRejectedReceipts++;}
    }
  };
  for(const row of rows){
    if(!usable(row))continue;
    if(row.role==="assistant"){
      finish();
      const keys=callKeys(row);
      if(keys.count)batch={row,keys,found:new Map(),ambiguous:false};
    }else if(row.role==="tool"){
      const id=str(row.callId);
      if(batch&&id&&batch.keys.calls.some(k=>k.id===id&&k.name===row.name)){
        if(batch.found.has(id))batch.ambiguous=true;
        batch.found.set(id,row);
      }else out.limited=true;
    }
  }
  finish();return true;
}
function summarizeBreakdown(b:ToolBreakdown){
  return {...b.counter,singleCallBatches:b.singleCallBatches,multiCallBatches:b.multiCallBatches,matchedBatches:b.matchedBatches,
    unpairedBatches:b.unpairedBatches,matchedBatchWallUpperBoundMs:b.spans.length?union(b.spans):null,
    families:Object.fromEntries(toolKinds.flatMap(kind=>b.families.has(kind)?[[kind,b.families.get(kind)!]]:[]))};
}

type CompletionClaimFields={coverageItems:number;claimFields:number;nonemptyStringClaimFields:number};
type FrozenCompletionClaim={digest:string;chars:number;paired:boolean};
type FrozenCompletionCounts={claimCount:number;pairedClaimCount:number;fragmentCount?:number;pairedFragmentCount?:number;unpairedFragmentCount?:number;omittedFragmentCount?:number;reportCitationCount?:number};
/** One index for both metrics and diagnostics, ordered as existing frozen
 * single statements followed by frozen report fragments. These are
 * statement counts, not requirement counts or semantic acceptance. */
function frozenCompletionClaimIndex(proof:HostProofSummaryV1){
  const single=(proof.requirementClaims||[]).map(c=>({digest:c.digest,chars:c.chars,paired:c.citationState!=="unlinked"}));
  const fragments=frozenHostAssertionIndex(proof);
  if(proof.requirementAssertions&&!fragments)return;
  const reportCitations=frozenReportCitationIndex(proof);
  if(proof.reportCitations&&!reportCitations?.length)return;
  const claims=[...single,...(fragments?.items||[]),...(reportCitations||[])];
  const version:FrozenCompletionCounts={claimCount:claims.length,pairedClaimCount:claims.filter(c=>c.paired).length};
  if(reportCitations?.length)version.reportCitationCount=reportCitations.length;
  if(fragments){
    const paired=fragments.items.filter(c=>c.paired).length;
    Object.assign(version,{fragmentCount:fragments.items.length,pairedFragmentCount:paired,
      unpairedFragmentCount:fragments.items.length-paired,omittedFragmentCount:fragments.omitted});
  }
  return {claims,version};
}

/** Inspect only owner-created final matched submissions when explicitly
 * requested. Every status describes an observed field/literal, not a guessed
 * rejection reason. Indices are frozen claim ordinals, never internal IDs. */
async function completionCitationDiagnostics(store:Store,task:Task,root:Session,proof:HostProofSummaryV1,
  viewerId:string,call:{seq:number;id:string;index:number;receiptSeq:number},claims:readonly FrozenCompletionClaim[],authorize:()=>Promise<boolean>,sourceRedactor?:(sessionId:string)=>Redactor|undefined){
  if(viewerId!==proof.ownerId||viewerId!==proof.creatorId||!await authorize())return null;
  if(claims.length>(proof.requirementAssertions?64:48))return null;
  if(claims.every(c=>c.paired))return [];
  const raw=await store.performanceCompletionCoverage(root.id,call.seq,call.index,call.id);
  if(!raw||containsSensitiveEnvelope(JSON.stringify(raw)))return null;
  const normalized=normalizeCompletionCoverage(raw)||[];
  const claimMatches=(value:unknown,digest:string,chars:number):value is Record<string,unknown>=>
    !!value&&typeof value==="object"&&!Array.isArray(value)&&typeof (value as Row).claim==="string"&&
    ((value as Row).claim as string).length===chars&&partialDigest((value as Row).claim)===digest;
  const diagnostics=[];
  for(const [index,c] of claims.entries()){
    if(c.paired)continue;
    const base={claimOrdinal:index+1};
    const matches=raw.filter(v=>claimMatches(v,c.digest,c.chars));
    if(claims.filter(v=>v.digest===c.digest&&v.chars===c.chars).length!==1||matches.length>1){
      diagnostics.push({...base,sourceStatus:"unknown_submission" as const});continue;
    }
    if(matches.length!==1){diagnostics.push({...base,sourceStatus:"unknown_submission" as const});continue;}
    const m=matches[0] as Row;
    if(m.ref===undefined&&m.evidence===undefined){
      diagnostics.push({...base,sourceStatus:"not_submitted" as const});continue;
    }
    const links=normalized.filter(v=>claimMatches(v,c.digest,c.chars));
    if(links.length!==1||!links[0]?.ref||!links[0]?.evidence){
      diagnostics.push({...base,sourceStatus:"not_normalized" as const});continue;
    }
    const link=links[0];
    const diagnostic=await diagnoseFrozenCitation(store,proof,task,root,viewerId,link.ref!,link.evidence!,authorize,sourceRedactor);
    diagnostics.push({...base,...diagnostic});
  }
  // Do not return classifications computed across a changing saved
  // submission or receipt. The original args digest was not frozen in
  // older versions; this is a consistent read of saved fields only.
  const current=await store.performanceCompletionCoverage(root.id,call.seq,call.index,call.id);
  if(!current||partialDigest(current)!==partialDigest(raw)||
    await store.performanceCompletionDigestMatch(root.id,call.receiptSeq,call.id,proof.acceptance.digest)!=="matched")return null;
  return await authorize()?diagnostics:null;
}
/** Missing frozen claims do not prove what the upstream model omitted or
 * why a presentation link was rejected. Match the exact saved completion
 * only through its unique host receipt and signed selected-version digest. */
async function completionAssociations(store:Store,employeeId:string,ownerId:string,task:Task,root:Session,rows:Row[],
  completeRows:boolean,viewerId:string,authorizeDiagnostics?:()=>Promise<boolean>,sourceRedactor?:(sessionId:string)=>Redactor|undefined){
  const calls:{seq:number;id:string;index:number}[]=[],allIds=new Map<string,number>();
  let complete=completeRows;
  for(const row of rows){
    if(row.role!=="assistant"||!usable(row))continue;
    const seq=positive(row.seq),keys=callKeys(row);
    if(!seq||!keys.complete)complete=false;
    for(const call of keys.calls){
      allIds.set(call.id,(allIds.get(call.id)||0)+1);
      if(call.name==="task_complete"&&seq)calls.push({seq,id:call.id,index:call.index});
    }
  }
  const counted=new Map<string,CompletionClaimFields>(),totals={coverageItems:0,claimFields:0,nonemptyStringClaimFields:0};
  const MAX_COMPLETIONS=64;
  if(calls.length>MAX_COMPLETIONS)complete=false;
  for(const call of calls.slice(0,MAX_COMPLETIONS)){
    const fields=await store.performanceCompletionClaimFields(root.id,call.seq,call.index,call.id).catch(()=>undefined);
    if(!fields){complete=false;continue;}
    counted.set(JSON.stringify([call.seq,call.index]),fields);
    for(const k of Object.keys(totals) as (keyof CompletionClaimFields)[])totals[k]=add(totals[k],fields[k]);
  }
  const currentFrame={savedCompletionCalls:calls.length,countedCalls:counted.size,
    fieldCounts:counted.size||(!calls.length&&complete)?totals:null,complete};
  let frozenVersion:FrozenCompletionCounts|null=null,matchedSubmission:CompletionClaimFields|null=null;
  let citationDiagnostics:Awaited<ReturnType<typeof completionCitationDiagnostics>>|null=null;
  let matchStatus:"no_current_frozen_version"|"unavailable"|"ambiguous"|"matched"="no_current_frozen_version";
  const version=task.deliveryVersions?.at(-1);
  if(version&&isFinalDeliveryVersionStatus(version.status)&&version.revisionFamily===reportFrame(employeeId,task)&&
      (!version.ownerOnly||version.ownerOnly===viewerId)){
    const proof=await readHostProofSummary(store,employeeId,task,version.id,viewerId).catch(()=>undefined);
    if(proof&&proof.sessionId===root.id&&proof.ownerId===ownerId&&proof.revision===(task.revision||0)&&proof.generation===undefined){
      const claimIndex=frozenCompletionClaimIndex(proof);
      frozenVersion=claimIndex?.version??null;
      matchStatus="unavailable";
      if(completeRows&&calls.length<=MAX_COMPLETIONS&&rows.filter(r=>r.role==="assistant"&&usable(r)).every(r=>callKeys(r).complete)){
        const receipts=rows.filter(r=>r.role==="tool"&&usable(r)&&r.name==="task_complete"&&!bool(r.error)&&
          !bool(r.historicalRead)&&!bool(r.codingGate));
        const matching:Row[]=[];
        let incompleteReceipt=false;
        for(const receipt of receipts.slice(0,MAX_COMPLETIONS+1)){
          const seq=positive(receipt.seq),id=str(receipt.callId);
          if(!seq||!id){incompleteReceipt=true;continue;}
          const status=await store.performanceCompletionDigestMatch(root.id,seq,id,proof.acceptance.digest).catch(()=>"unavailable");
          if(status==="matched")matching.push(receipt);
          else if(status==="unavailable")incompleteReceipt=true;
        }
        if(matching.length>1)matchStatus="ambiguous";
        else if(receipts.length<=MAX_COMPLETIONS&&!incompleteReceipt&&matching.length===1){
          const receipt=matching[0],id=str(receipt.callId),seq=positive(receipt.seq)!;
          const authors=calls.filter(c=>c.id===id&&c.seq<seq),returns=rows.filter(r=>r.role==="tool"&&usable(r)&&r.callId===id);
          if(!id||allIds.get(id)!==1||returns.length!==1||authors.length!==1)matchStatus="ambiguous";
          else{
            const c=authors[0]!;
            matchedSubmission=counted.get(JSON.stringify([c.seq,c.index]))||null;
            if(matchedSubmission){
              matchStatus="matched";
              if(authorizeDiagnostics&&claimIndex)citationDiagnostics=await completionCitationDiagnostics(store,task,root,proof,viewerId,{...c,receiptSeq:seq},claimIndex.claims,authorizeDiagnostics,sourceRedactor).catch(()=>null);
            }
          }
        }
      }
    }
  }
  return {currentFrame,frozenVersion,matchedSubmission,matchStatus,...(authorizeDiagnostics&&{citationDiagnostics})};
}

export async function readTaskPerformance(store:Store,employeeId:string,ownerId:string,task:Task,
  viewer:{id:string;chatSession?:string;authorizeAssociationDiagnostics?:()=>Promise<boolean>;authorizeToolDiagnostics?:()=>Promise<boolean>;sourceRedactor?:(sessionId:string)=>Redactor|undefined},observedAt=Date.now()){
  const created=positive(task.createdAt),finished=terminal(task.status)?positive(task.finishedAt):undefined;
  const until=finished!==undefined&&finished<=observedAt?finished:observedAt;
  const reasons=new Set<string>();
  const taskWallMs=created&&created<=until?until-created:null;
  const base={schema:"vega.task-performance" as const,version:1 as const,scope:"current_execution_frame" as const,observedAt,
    taskWallMs,taskWallFinal:finished!==undefined&&finished<=observedAt};
  // No fabricated 0 measurements for an unbound, retired or legacy frame.
  const unavailable=(reason:string)=>({...base,state:"unavailable" as const,limitations:[reason],model:null,experts:null,tools:null,
    usage:null,run:null,notice:null,completionAssociations:null,...(viewer.authorizeToolDiagnostics&&{toolDiagnostics:null})});
  if(!task.workSession||task.group||task.novaVerify||await store.object(RETIRED_TASK_HISTORY,task.id))return unavailable("no_authorized_current_frame");
  const root=await store.session(task.workSession).catch(()=>undefined);
  if(!root||root.employeeId!==employeeId||root.ownerId!==ownerId||root.taskId!==task.id||root.phaseParent||root.stageSource||
    root.groupId||root.taskGroupId||await retiredContext(store,root.id))return unavailable("no_authorized_current_frame");
  const fence=sessionFence(root);
  const frameStart=Math.max(created??0,positive(root.createdAt)??0,number(task.cycleBoundaryAt)??0);
  if(!frameStart||frameStart>until)return unavailable("invalid_frame_time");
  const floor=Math.max(number(root.checkpointSeq)??0,number(task.cycleBoundarySeq)??0);
  if(task.legacyWorkSession||task.previousSessions?.length||task.computerSession&&task.computerSession!==root.id)
    reasons.add("other_execution_sessions_not_included");
  if(!base.taskWallFinal)reasons.add("task_not_final");
  const candidates=await store.performanceStageSessions(root.id,MAX_STAGES+1);
  if(candidates.length>MAX_STAGES)reasons.add("stage_limit");
  const children=candidates.slice(0,MAX_STAGES).filter(s=>scopedFramePhase(root,s)&&!!s.phaseRole);
  if(children.length!==Math.min(candidates.length,MAX_STAGES))reasons.add("unbound_stage");
  const cuts=await store.lastSeqs([root.id,...children.map(c=>c.id)]);
  const rootThrough=cuts.get(root.id)??0;
  const diagnosticRequested=!!viewer.authorizeToolDiagnostics;
  const toolAuthorized=async()=>{try{return !!await viewer.authorizeToolDiagnostics?.();}catch{return false;}};
  const diagnosticVersion=task.deliveryVersions?.at(-1);
  const detail=diagnosticRequested&&base.taskWallFinal&&task.status==="done"&&viewer.id===ownerId&&
    !!diagnosticVersion&&isFinalDeliveryVersionStatus(diagnosticVersion.status)&&
    diagnosticVersion.revisionFamily===reportFrame(employeeId,task)&&!!diagnosticVersion.hostAcceptance?.digest&&
    (!diagnosticVersion.ownerOnly||diagnosticVersion.ownerOnly===viewer.id)&&await toolAuthorized();
  let optionalProjection=detail;
  const readRows=async(id:string,after:number,through:number,limit:number)=>{
    if(optionalProjection){
      try{return await store.performanceRows(id,after,through,limit,true);}
      catch{optionalProjection=false;} // unsupported/failed opt-in SQL never breaks ordinary statistics
    }
    return store.performanceRows(id,after,through,limit);
  };
  const ranges:Range[]=[{session:root,after:floor,through:rootThrough,from:frameStart,to:until,role:"main"}];
  const rawRoot=await readRows(root.id,floor,rootThrough,MAX_ROWS+1) as Row[];
  const diagnosticFences=optionalProjection?[{id:root.id,after:floor,through:rootThrough,limit:MAX_ROWS+1,digest:partialDigest(rawRoot)}]:undefined;
  if(rawRoot.length>MAX_ROWS)reasons.add("row_limit");
  const rootRows=rawRoot.slice(0,MAX_ROWS).filter(r=>(positive(r.at)??0)>=frameStart&&(positive(r.at)??Infinity)<=until);
  const issued=new Map<number,ReturnType<typeof callKeys>>(),issuedAt=new Map<number,number>();
  for(const row of rootRows)if(row.role==="assistant"&&usable(row)){issued.set(number(row.seq)??-1,callKeys(row));
    const at=positive(row.at);if(at!==undefined)issuedAt.set(number(row.seq)??-1,at);}
  const workKey=(row:Row)=>{
    const seq=positive(row.phaseSeq),id=str(row.phaseCallId),work=str(row.workId);
    return seq&&id&&work&&seq>floor&&seq<=rootThrough&&issued.get(seq)?.calls.some(c=>c.id===id&&["delegate","send_message"].includes(c.name))
      ? JSON.stringify([seq,id,work]):undefined;
  };
  const accepted=new Set<string>();
  for(const row of rootRows)if(row.role==="tool"&&usable(row)&&str(row.callId)===str(row.phaseCallId)&&!bool(row.error)){
    const key=workKey(row);if(key)accepted.add(key);
  }
  const acceptedCalls=new Set([...accepted].map(key=>{const [seq,id]=JSON.parse(key);return JSON.stringify([seq,id]);}));
  const events=new Map<string,Row>();
  const duplicateEvents=new Set<string>();
  for(const row of rootRows)if(row.role==="user"&&usable(row)){
    const key=workKey(row);
    if(key&&accepted.has(key)){
      if(events.has(key))duplicateEvents.add(key);
      else events.set(key,row);
    }
  }
  const scopedChildren=new Map(children.map(s=>[s.id,s]));
  const advisor=children.some(s=>s.phaseRole==="planner"||s.phaseRole==="verifier")
    ? await store.performanceAdvisorLinks(root.id,MAX_RUNS+1) as Row[]:[];
  if(advisor.length>MAX_RUNS)reasons.add("advisor_limit");
  const runBindings=new Set<string>(),childFences=new Map<string,string>();
  for(const child of children){
    if(await retiredContext(store,child.id)){reasons.add("retired_stage");continue;}
    const runs=child.phaseRuns;
    if(!runs?.length||runs.length>MAX_RUNS){reasons.add("missing_stage_boundaries");continue;}
    const through=cuts.get(child.id)??0;
    const ordered=[...runs].sort((a,b)=>(a.startMsgSeq??0)-(b.startMsgSeq??0));
    if(ordered.some((run,i)=>!positive(run.startMsgSeq)||i>0&&(run.startMsgSeq??0)<=(ordered[i-1].startMsgSeq??0))){reasons.add("missing_stage_boundaries");continue;}
    let included=false;
    for(const [i,run] of ordered.entries()){
      const start=positive(run.startMsgSeq)!, parent=positive(run.seq),startAt=positive(run.startedAt);
      if(!parent||parent<=floor||parent>rootThrough||!startAt||startAt<frameStart||startAt>until)continue;
      const isAdvisor=outRole(child)==="advisor";
      const direct=run.callId&&issued.get(parent)?.calls.some(c=>c.id===run.callId&&
        ["delegate","send_message","code_agent","browser_agent","ui_polish_agent"].includes(c.name));
      const traced=isAdvisor&&advisor.slice(0,MAX_RUNS).some(a=>a.sessionId===child.id&&number(a.startMsgSeq)===start&&
        (a.role===(run.role||child.phaseRole))&&(positive(a.anchor)??0)>=parent&&(positive(a.anchor)??Infinity)<=rootThrough);
      // Same root and phase start identity, never a matching title or URL.
      if(!(isAdvisor?traced:direct&&(acceptedCalls.has(JSON.stringify([parent,run.callId]))||
        issued.get(parent)?.calls.some(c=>c.id===run.callId&&c.name===child.phaseRole)))){reasons.add("unbound_stage_run");continue;}
      if(ranges.length>=MAX_RUNS){reasons.add("range_limit");break;}
      if(!isAdvisor&&run.callId)runBindings.add(JSON.stringify([child.id,parent,run.callId]));
      const after=Math.max(start-1,number(child.checkpointSeq)??0);
      const end=Math.min(through,(ordered[i+1]?.startMsgSeq??Infinity)-1);
      const to=Math.min(until,positive(ordered[i+1]?.startedAt)??until);
      if(end>=after&&to>=startAt)ranges.push({session:child,after,through:end,from:startAt,to,role:outRole(child)});
      included=true;
    }
    if(included)childFences.set(child.id,sessionFence(child));
  }
  const models=performanceModels(),byRole={main:performanceModels(),browser:performanceModels(),ui:performanceModels(),coding:performanceModels(),advisor:performanceModels()};
  const tool={proposed:0,receipts:0,errorReceipts:0,hostRejectedReceipts:0,incompleteBatches:0,completionProposed:0,completionMatched:0};
  const spans:Span[]=[],completionSpans:Span[]=[];
  const toolDetails=optionalProjection?new Map<Range["role"],ToolBreakdown>():undefined;
  let detailAllowed=optionalProjection&&rawRoot.every(r=>(positive(r.at)??0)>=frameStart&&(positive(r.at)??Infinity)<=until&&positive(r.seq)!==undefined);
  let left=MAX_ROWS;
  for(const range of ranges){
    if(left<=0){reasons.add("row_limit");break;}
    const limit=left+1;
    const raw=range.session.id===root.id?rootRows:await readRows(range.session.id,range.after,range.through,limit) as Row[];
    if(diagnosticFences&&range.session.id!==root.id)diagnosticFences.push({id:range.session.id,after:range.after,through:range.through,limit,digest:partialDigest(raw)});
    if(!optionalProjection)detailAllowed=false;
    if(detailAllowed&&raw.some(r=>(positive(r.at)??0)<range.from||(positive(r.at)??Infinity)>range.to||
      (positive(r.seq)??0)<=range.after||(positive(r.seq)??Infinity)>range.through))detailAllowed=false;
    if(raw.length>left)reasons.add("row_limit");
    const rows=raw.slice(0,left).filter(r=>(positive(r.at)??0)>=range.from&&(positive(r.at)??Infinity)<=range.to);
    left-=Math.min(left,raw.length);
    for(const row of rows)if(row.role==="assistant"&&usable(row)&&
      (bool(row.hasModel)||number(row.modelElapsedMs)!==undefined||positive(row.attempts)!==undefined)){
      addModel(models,row,range.from);addModel(byRole[range.role],row,range.from);
    }
    if(toolDetails&&detailAllowed){
      const b=toolDetails.get(range.role)||makeBreakdown();
      if(!accumulateBreakdown(rows,range.from,range.to,b))detailAllowed=false;
      else toolDetails.set(range.role,b);
    }
    const batches=taskBatches(rows,range.from,range.to);
    for(const k of Object.keys(tool) as (keyof typeof tool)[]){
      if(range.role!=="main"&&(k==="completionProposed"||k==="completionMatched"))continue;
      tool[k]=add(tool[k],batches[k]);
    }
    spans.push(...batches.spans);
    if(range.role==="main")completionSpans.push(...batches.completionSpans);
  }
  if(models.timedRounds<models.recordedRounds||models.attemptRounds<models.recordedRounds)reasons.add("missing_model_timing");
  if(tool.incompleteBatches)reasons.add("unpaired_tool_batches");
  let queue=0,runTime=0,measured=0;
  for(const [key,row] of events){
    if(duplicateEvents.has(key))continue;
    const stage=str(row.stage);
    if(stage&&(!scopedChildren.has(stage)||!runBindings.has(JSON.stringify([stage,number(row.phaseSeq),str(row.phaseCallId)]))))continue;
    const q=number(row.queueMs),r=number(row.runMs);
    const issuedTime=issuedAt.get(number(row.phaseSeq)??-1),recordedAt=positive(row.at);
    if(q===undefined||r===undefined||issuedTime===undefined||recordedAt===undefined||q+r>recordedAt-issuedTime)continue;
    queue=add(queue,q);runTime=add(runTime,r);measured++;
  }
  if(measured<accepted.size)reasons.add("missing_expert_timing");
  const expert={acceptedDispatches:accepted.size,measuredRuns:measured,
    queueCumulativeMs:measured?queue:null,runCumulativeMs:measured?runTime:null,parallelUnionMs:null};
  // The record retention cap may hide old worker invocations. These are
  // retained windows, not necessarily the full execution lifetime.
  const r=await store.performanceRuns(employeeId,task.id,root.id,MAX_RUNS+1) as Row[];
  if(r.length>MAX_RUNS)reasons.add("run_limit");
  const runs=r.slice(0,MAX_RUNS).filter(row=>(positive(row.at)??0)>=frameStart&&(positive(row.at)??Infinity)<=until);
  const closed:Span[]=runs.flatMap(x=>{
    const start=positive(x.at),end=positive(x.ended);
    return start&&end&&start<=end&&end<=until?[{start,end}]:[];
  });
  const first=runs.length?Math.min(...runs.map(x=>positive(x.at)!)):undefined;
  const run={recordedWindows:runs.length,closedWindows:closed.length,
    recordedWindowUnionMs:closed.length?union(closed):null,
    creationToFirstRecordedRunMs:created&&first&&first>=created?first-created:null,
    completeHistory:false};
  const uniqSessions=[...new Set(ranges.map(range=>range.session.id))];
  let usage:Record<string,unknown>|null=null;
  // Existing RequestMeter receipts may settle asynchronously or be absent
  // after a crash. No data is not zero requests. No side effects to refresh.
  try{
    const rows=await store.performanceUsage(ownerId,employeeId,task.id,uniqSessions,frameStart,until,MAX_USAGE+1) as Row[];
    if(rows.length>MAX_USAGE)reasons.add("usage_limit");
    const scoped=rows.slice(0,MAX_USAGE).filter(x=>ranges.some(range=>x.session===range.session.id&&
      (positive(x.at)??0)>=range.from&&(positive(x.at)??Infinity)<=range.to));
    const seen=new Set<string>(),dup=new Set<string>();
    for(const row of scoped){const id=str(row.requestId);if(id){if(seen.has(id))dup.add(id);seen.add(id);}}
    if(dup.size)reasons.add("duplicate_usage_records");
    const unique=scoped.filter(x=>str(x.requestId)&&!dup.has(str(x.requestId)!));
    const complete=unique.filter(x=>bool(x.usageComplete)&&[x.input,x.output,x.cacheRead,x.cacheWrite,x.total].every(v=>number(v)!==undefined)&&
      number(x.input)!+number(x.output)!+number(x.cacheRead)!+number(x.cacheWrite)! === number(x.total));
    if(unique.length){
      usage={recordedRequests:unique.length,completed:unique.filter(x=>x.outcome==="completed").length,
        failed:unique.filter(x=>x.outcome==="failed").length,interrupted:unique.filter(x=>x.outcome==="interrupted").length,
        completeUsageRequests:complete.length,knownTokens:complete.length?Object.fromEntries(["input","output","cacheRead","cacheWrite","total"].map(k=>[k,complete.reduce((n,x)=>add(n,number(x[k])),0)])):null};
      if(complete.length<unique.length)reasons.add("missing_request_usage");
      if(unique.length>models.recordedAttempts)reasons.add("transport_requests_outside_recorded_turn_attempts");
    }else reasons.add("no_request_usage");
  }catch{reasons.add("request_usage_unavailable");}
  const associations=await completionAssociations(store,employeeId,ownerId,task,root,rootRows,rawRoot.length<=MAX_ROWS&&rawRoot.every(r=>positive(r.at)!==undefined),viewer.id,base.taskWallFinal?viewer.authorizeAssociationDiagnostics:undefined,viewer.sourceRedactor);
  // Only the viewer's own previously authorized dialog. Upserts preserve
  // the first row's at, so updatedAt is a current persisted version update,
  // never evidence of first notification, client arrival or reading.
  let notice:{currentRecordAt:number;kind:"created"|"updated";afterTaskFinishedMs:number|null;clientDeliveryMs:null}|null=null;
  let noticeFence:string|undefined;
  const version=task.deliveryVersions?.at(-1);
  if(viewer.chatSession&&version&&isFinalDeliveryVersionStatus(version.status)&&
      (!version.ownerOnly||version.ownerOnly===viewer.id)&&version.revisionFamily===reportFrame(employeeId,task)){
    const chat=await store.session(viewer.chatSession).catch(()=>undefined);
    if(chat&&chat.employeeId===employeeId&&chat.ownerId===ownerId&&!chat.taskId&&!chat.groupId&&!chat.phaseParent&&!chat.stageSource&&
      (viewer.id===ownerId?!chat.botUserId||chat.botUserId===ownerId:chat.botUserId===viewer.id)&&!await retiredContext(store,chat.id)){
      const row=await store.performanceNotice(chat.id,deliveryFinalNoticeId(employeeId,task,version.deliverableId,version.revisionFamily));
      const at=positive(row?.updatedAt)??positive(row?.at);
      if(row?.taskId===task.id&&row.versionId===version.id&&bool(row.delivery)&&at&&at<=observedAt)
        {notice={currentRecordAt:at,kind:positive(row.updatedAt)?"updated":"created",
          afterTaskFinishedMs:finished!==undefined&&at>=finished?at-finished:null,clientDeliveryMs:null};noticeFence=sessionFence(chat);}
    }
  }
  if(await retiredContext(store,root.id)||sessionFence(await store.session(root.id))!==fence||
      await store.object(RETIRED_TASK_HISTORY,task.id))return unavailable("frame_changed");
  for(const [id,old] of childFences){
    const live=await store.session(id).catch(()=>undefined);
    if(!live||await retiredContext(store,id)||sessionFence(live)!==old)return unavailable("frame_changed");
  }
  if(notice&&viewer.chatSession){
    const live=await store.session(viewer.chatSession).catch(()=>undefined);
    if(!live||await retiredContext(store,live.id)||sessionFence(live)!==noticeFence)notice=null;
  }
  if(associations.citationDiagnostics){
    const finalProof=version&&await readHostProofSummary(store,employeeId,task,version.id,viewer.id).catch(()=>undefined);
    if(!finalProof||finalProof.acceptance.digest!==version?.hostAcceptance?.digest||
        await store.lastSeq(root.id)!==rootThrough||!await viewer.authorizeAssociationDiagnostics?.())
      associations.citationDiagnostics=null;
  }
  let diagnostic:null|{complete:boolean;receiptOutcome:"recorded_flags_only";queryClassification:"bounded_nonblank_request_field_only";byRole:Record<string,ReturnType<typeof summarizeBreakdown>>}=null;
  const unsafeScope=[...reasons].some(reason=>reason.endsWith("_limit")||
    ["other_execution_sessions_not_included","unbound_stage","unbound_stage_run","retired_stage","missing_stage_boundaries"].includes(reason));
  try{
    if(toolDetails&&diagnosticFences&&detailAllowed&&optionalProjection&&!unsafeScope&&associations.matchStatus==="matched"&&version&&await toolAuthorized()){
      const ids=[...new Set(ranges.map(range=>range.session.id))];
      const liveCuts=await store.lastSeqs(ids);
      const stable=ids.every(id=>liveCuts.get(id)===cuts.get(id));
      const finalProof=stable&&await readHostProofSummary(store,employeeId,task,version.id,viewer.id).catch(()=>undefined);
      if(finalProof&&finalProof.acceptance.digest===version.hostAcceptance?.digest&&await toolAuthorized()&&
        !await retiredContext(store,root.id)&&sessionFence(await store.session(root.id))===fence){
        let stableChildren=true;
        for(const [id,old] of childFences){
          const live=await store.session(id).catch(()=>undefined);
          if(!live||await retiredContext(store,id)||sessionFence(live)!==old){stableChildren=false;break;}
        }
        // Existing row watermarks alone cannot detect an in-place mutation
        // of protected flags or action metadata. Re-check only the exact
        // same bounded, closed SQL projections, never underlying payload.
        // This work exists only in the affirmative opt-in terminal request.
        if(stableChildren){
          for(const f of diagnosticFences){
            if(!await toolAuthorized()){stableChildren=false;break;}
            const current=await store.performanceRows(f.id,f.after,f.through,f.limit,true);
            if(partialDigest(current)!==f.digest){stableChildren=false;break;}
          }
        }
        const finalCuts=stableChildren?await store.lastSeqs(ids):undefined;
        if(finalCuts&&ids.every(id=>finalCuts.get(id)===cuts.get(id))&&await toolAuthorized()&&
          !await retiredContext(store,root.id)&&sessionFence(await store.session(root.id))===fence){
          for(const [id,old] of childFences){
            const live=await store.session(id).catch(()=>undefined);
            if(!live||await retiredContext(store,id)||sessionFence(live)!==old){stableChildren=false;break;}
          }
          const finalStageIds=stableChildren?await store.performanceStageIds(root.id,MAX_STAGES+1):undefined;
          const finalAdvisorLinks=stableChildren?(children.some(s=>s.phaseRole==="planner"||s.phaseRole==="verifier")?await store.performanceAdvisorLinks(root.id,MAX_RUNS+1):[]):undefined;
          if(stableChildren&&finalStageIds&&partialDigest(finalStageIds)===partialDigest(candidates.map(s=>s.id))&&
            finalAdvisorLinks&&partialDigest(finalAdvisorLinks)===partialDigest(advisor)&&await toolAuthorized())
            diagnostic={complete:[...toolDetails.values()].every(b=>!b.limited),receiptOutcome:"recorded_flags_only",
              queryClassification:"bounded_nonblank_request_field_only",byRole:Object.fromEntries([...toolDetails].map(([role,b])=>[role,summarizeBreakdown(b)]))};
        }
      }
    }
  }catch{diagnostic=null;} // only optional diagnostics fail closed
  return {...base,state:reasons.size?"partial" as const:"recorded" as const,limitations:[...reasons],
    model:{...models,modelWindowCumulativeMs:models.timedRounds?models.modelWindowCumulativeMs:null,
      modelWindowUnionMs:null,byRole:Object.fromEntries(Object.entries(byRole).map(([k,v])=>[k,{...v,modelWindowCumulativeMs:v.timedRounds?v.modelWindowCumulativeMs:null}]))},
    experts:expert,tools:{...tool,matchedBatchWindows:spans.length,matchedBatchWallUpperBoundMs:spans.length?union(spans):null,
      matchedCompletionBatches:completionSpans.length,matchedCompletionWallUpperBoundMs:completionSpans.length?union(completionSpans):null,
      completionWallUpperBoundMs:completionSpans.length&&tool.completionMatched===tool.completionProposed&&!reasons.has("row_limit")?union(completionSpans):null,
      lastMatchedCompletionUpperBoundMs:completionSpans.length?completionSpans.at(-1)!.end-completionSpans.at(-1)!.start:null},
    usage,run,notice,completionAssociations:associations,...(diagnosticRequested&&{toolDiagnostics:diagnostic})};
}
