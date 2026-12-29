import { createHash } from "node:crypto";
import { emptyHostRequirementCounts, isReportStatementSurface, isRichReportStatementSurface, type ReportStatementSurface, type HostAcceptance, type HostCoverageIssue, type HostCoverageIssues, type HostCausalEvent, type HostCausalIndex, type HostCausalEndpoint, type HostCausalProcessResult, type HostCoverageLink, type HostReportCitation, type HostRequirementSource, type HostRequirementClaim, type HostRequirementAssertions, type HostCitationState, type HostProofAvailability, type HostProofFact, type HostRequirementSummary } from "../../shared/host-delivery-proof";
import { reportCitationScopeAllowed, reportCitationSourceAllowed, isReportCitationGapReason, type HostReportCitationGap, type HostReportCitationGapReason } from "../../shared/host-delivery-proof";
import type { Task } from "./employee";
import type { Proof } from "./delivery-review";
import type { Message, Session, Store } from "./store";
import { scopedFramePhase } from "./frame-evidence";
import { currentReceiptSnapshot, deliveryOwnerBinding, retiredContext, RETIRED_TASK_HISTORY } from "./retired-task-history";
import { partialDigest } from "./partial-delivery";
import { buildCausalLedger } from "./task-causal-chain";
import { containsSensitiveEnvelope, isCounterEvidenceReceipt, openCounterEvidence, openReviewEvidence } from "./review-evidence-store";
import { isLegacyEvidencePreview, type EvidencePage, type EvidenceUnavailable } from "./review-evidence-query";
import { getShare, taskCreator } from "./bot-sharing";
import { Vault } from "./vault";
import { credentialValues } from "./credentials";
import { Redactor } from "./util";
import { sanitizeUserFacingPhaseAuditText } from "../../shared/phase-audit-display";
import { exactReportStatementUnit, plainReportStatementUnits, richReportStatementUnits, findRichReportStatement } from "../../web/src/markdown.js";
import { FINAL_COVERAGE_LIMIT, FINAL_PREMISE_LIMIT, validReportPremises } from "./coverage-submission";
import { BROWSER_EVAL_CONTEXT_POLICY, browserEvalQuoteStatus, exactRequirementExcerpt, requirementExcerptSource, type RequirementExcerptPointer, type RequirementAssertionInput, type ReportCitationInput, type ReportCitationGapInput } from "./task-requirements";

const hash = (text:string) => createHash("sha256").update(text).digest("hex");
const DIGEST = /^[a-f0-9]{64}$/;
const FACT_LIMIT = 48;
const PAGE_SIZE = 4096;
const CAUSAL_LIMIT = 48;
const COVERAGE_ISSUE_SUMMARY_LIMIT = 8;
const COVERAGE_ISSUE_DETAIL_LIMIT = 1024;
export type HostProofSource = {session:Session;rows:readonly Readonly<Message>[];after:number;retirement?:string};
type SourceBinding = {
  session:string; seq:number; authorSeq?:number; authorDigest?:string;
  canonical:string; proofRef:string; scope:string; currentScope:string; generation?:string;
  rowDigest:string; runDigest:string; sourceHash:string; archiveManifestHash?:string;
  availability:HostProofAvailability; negative:boolean; required:boolean; rawReadable:boolean;
  causal?:{state:string;kind:string;rowHash:string;relation?:string;after?:string;invalidatedBy?:string;tool?:string;processResult?:HostCausalProcessResult};
  /** A bounded diagnostic-only binding, never an additional acceptance or raw capability. */
  causalOnly?:true;
  /** New report-only link outside original observation/required scope. The
   * raw route checks it afresh; this does not add a delivery gate. */
  reportOnly?:true;
};
type FrameBinding = {
  session:string; scope:string; currentScope:string; generation?:string;
};
// The excerpt locator contains no raw statement. Only an existing granted
// receipt can be opened, and the optional report range discloses no text
// beyond the same already-authorized delivery body.
type FrozenRequirementExcerpt=Omit<RequirementExcerptPointer,"ref">&{factId:string;proofRef:string;bodyStart?:number;summaryStart?:number};
type FrozenRequirementCitation={factId:string;proofRef:string;kind:HostCitationState;notDisclosed?:true;freshness?:"at_observation"|"current_state_unconfirmed"};
type FrozenRequirementClaim={factId:string;part:"body"|"summary";start:number;chars:number;digest:string;surface?:ReportStatementSurface;visibleDigest?:string;inlineOmitted?:true;citationState:"unlinked"|HostCitationState};
type ReportLocation=Pick<FrozenRequirementClaim,"part"|"start"|"chars"|"digest">&{surface:ReportStatementSurface;visibleDigest?:string};
type FrozenAssertion=ReportLocation&{factId:string;binding?:{proofRef:string;kind:"native_observation"|"tool_output";excerpt:Omit<RequirementExcerptPointer,"ref">;published?:ReportLocation}};
type FrozenReportCitation=ReportLocation&{binding:NonNullable<FrozenAssertion["binding"]>;supplementary?:true};
type FrozenReportCitationGap=ReportLocation&{reason:HostReportCitationGapReason};
type FrozenAssertions={items:FrozenAssertion[];omitted:number};
type AssertionExcerpt={factId:string;claimId:string;text:string};
type HostProofPage=(EvidencePage&{assertionExcerpts?:AssertionExcerpt[]})|EvidenceUnavailable;
// Assertion display IDs depend on the final snapshot signature. Store the
// existing fact ID and its exact statement digest instead of a circular ID.
type FrozenStatementKey={factId:string;digest:string};
type FrozenPremiseGroup={target:FrozenStatementKey;premises:FrozenStatementKey[]};
type FrozenSummaryPrefix={chars:number;digest:string};
export type HostProofSummaryV1 = {
  version:1; acceptance:HostAcceptance; taskId:string; employeeId:string; sessionId:string; ownerId:string;
  creatorId:string; scopeDigest:string; frame:FrameBinding; generation?:string; revision:number;
  bodyDigest:string; requirementDigest?:string; taskFence:string; sources:SourceBinding[];
  /** Absent in older signed snapshots: their browser_eval enclosing context
   * used 2 KiB. Freeze the policy for later diagnostics; never reinterpret
   * an old unlinked claim or recalculate its proof under a newer rule. */
  browserEvalContextPolicy?:typeof BROWSER_EVAL_CONTEXT_POLICY;
  /** Only new snapshots know the actual eligible ledger denominator. */
  causalTotal?:number;
  /** Safe exact version-only issue index, never copied wholesale to chat. */
  coverageIssues?:HostCoverageIssues;
  requirementExcerpts?:FrozenRequirementExcerpt[];
  requirementCitations?:FrozenRequirementCitation[];
  requirementClaims?:FrozenRequirementClaim[];
  requirementAssertions?:FrozenAssertions;
  requirementPremises?:FrozenPremiseGroup[];
  /** No requirement ID; no raw grant and no acceptance/coverage semantics. */
  reportCitations?:FrozenReportCitation[];
  /** Exact authored, supplementary report statements with no frozen source. */
  reportCitationGaps?:FrozenReportCitationGap[];
  /** Valid submitted pairs whose exact visible publication unit was ambiguous or absent. */
  reportCitationLocationMisses?:number;
  /** Exact already-published leading summary within version.text, not
   * duplicated text; historical snapshots without it stay unmapped. */
  reportSummary?:FrozenSummaryPrefix;
};

const stableScope = (s:Session) => partialDigest([s.id,s.ownerId,s.taskId,s.employeeId,s.groupId,s.taskGroupId,s.botUserId,s.phaseParent,s.stageSource,s.phaseRole]);
const currentScope = (s:Session) => partialDigest([stableScope(s),s.checkpointSeq,s.phaseSeq,s.phaseCallId,s.phaseRuns]);
const rowDigest = (r:Readonly<Message>) => partialDigest([r.seq,r.role,r.name,r.callId,r.text,r.error,r.at,r.reviewEvidence,r.commandReceipt,r.images,r.files,r.backgroundJobs,r.agentPhase,r.phaseWork,r.phaseObservation,r.privateResultRef,r.historicalRead,r.retiredContextReceipt,r.skillReplayHash,r.codingGate]);
const taskFence = (t:Task) => partialDigest([t.id,t.workSession,t.revision||0,t.planRevision||0,t.runSeq,t.cycleBoundarySeq,t.cycleBoundaryAt,deliveryOwnerBinding(t.owner?.token),t.group?.groupId,t.creatorId,t.supplementPending,t.lastSupplement]);
const authorizationScope = (root:Session,t:Task) => partialDigest([stableScope(root),t.id,deliveryOwnerBinding(t.owner?.token),t.group?.groupId,taskCreator(t,root.ownerId||"")]);
const excluded = (r:Readonly<Message>) => !!(r.retiredContextReceipt||r.historicalRead||r.privateResultRef||r.skillReplayHash||r.codingGate);
function phaseRun(s:Session,seq:number) {
  const run=s.phaseRuns?.findLast(r=>(r.startMsgSeq||1)<=seq);
  return run ? [run.seq,run.callId,run.role,run.startMsgSeq] : [s.phaseSeq,s.phaseCallId,s.phaseRole];
}
function runDigest(s:Session,seq:number){return partialDigest(phaseRun(s,seq));}
function frameLinked(root:Session,source:Session,taskId:string) {
  return source.taskId===taskId && (source.id===root.id ? stableScope(source)===stableScope(root) : scopedFramePhase(root,source,true));
}
function validProofRef(value:unknown):value is string { return typeof value==="string"&&/^pr-[a-f0-9]{64}$/.test(value); }
function usable(availability:HostProofAvailability){return availability==="captured"||availability==="captured_partial"||availability==="inline";}
function safeLabel(v:string,redact:Redactor) {
  // No raw tool arguments or tool output are included in presentation facts.
  const clean=redact.text(v).replace(/[\x00-\x1f\x7f]/g," ");
  return containsSensitiveEnvelope(clean) ? "验收项（原文已隐藏）" : clean.slice(0,180);
}
function safeId(v:string) {return "f-"+hash(v);}
// Labels and relations are host enums, never model-authored text, paths, tabs,
// arguments, result bodies, or private expert/session identifiers.
const causalTools:Readonly<Record<string,string>>=Object.freeze({
  read:"读取文件",write:"写入文件",edit:"编辑文件",glob:"查找文件",grep:"检索内容",ls:"目录观察",list_files:"文件列表",
  browser_act:"浏览器操作",browser_view:"页面观察",browser_eval:"页面执行回执",browser_open:"打开页面",browser_navigate:"页面导航",
  bash:"命令进程",bash_poll:"进程观察",background_result:"后台进程结果",ui_inspect:"界面观察",ui_patch:"界面操作",ui_screenshot:"界面截图",
});
const causalLabels:Record<HostCausalEvent["kind"],string>={action:"操作回执",observation:"观察回执",process:"进程回执",action_observation:"操作与后续画面",unknown:"工具回执"};
const causalStates=new Set<HostCausalEvent["state"]>(["observed_at","invalidated","failure","unknown"]);
const causalRelations=new Set<NonNullable<HostCausalEvent["relation"]>>(["read_after_write","same_tab_observed_later","job_completed","check_launched_after_edit"]);
function causalTool(name:string){return Object.hasOwn(causalTools,name)?name:undefined;}
function processResult(event:{kind:string;result?:string}):HostCausalProcessResult|undefined{
  if(event.kind!=="process")return;
  if(event.result==="job_running")return {kind:"running"};
  const m=/^(?:current_workspace_process_)?exit=(-?\d+)$/.exec(event.result||"");
  const code=m&&Number(m[1]);
  return typeof code==="number"&&Number.isSafeInteger(code)?{kind:"exit",code}:undefined;
}
function validProcessResult(value:HostCausalProcessResult|undefined):HostCausalProcessResult|undefined{
  return value?.kind==="running"?{kind:"running"}:value?.kind==="exit"&&Number.isSafeInteger(value.code)?{kind:"exit",code:value.code}:undefined;
}

/** Pick only saved bindings; no current session/record reads or reconstructed
 * historical edges. A missing predecessor/invalidator stays explicitly absent. */
function selectCausalBindings(bindings:readonly SourceBinding[]) {
  return bindings.filter(b=>!!b.causal).slice().sort((a,b)=>
    Number(b.causal?.state==="failure")-Number(a.causal?.state==="failure")||
    Number(!!b.causal?.relation)-Number(!!a.causal?.relation)||Number(!!b.causal?.invalidatedBy)-Number(!!a.causal?.invalidatedBy)||
    Number(b.required)-Number(a.required)).slice(0,CAUSAL_LIMIT);
}
export function projectHostCausalIndex(proof:HostProofSummaryV1):HostCausalIndex|undefined {
  if(!validHostProofSummary(proof))return;
  return projectHostCausalIndexChecked(proof);
}
function projectHostCausalIndexChecked(proof:HostProofSummaryV1):HostCausalIndex|undefined {

  const selected=selectCausalBindings(proof.sources);
  // All accepted source bindings are signed by the frozen version. Do not
  // trust a raw/canonical endpoint printed in a report, or mint a new grant.
  const canonical=new Map<string,SourceBinding>(), ambiguous=new Set<string>();
  for(const b of selected){
    if(!Number.isSafeInteger(b.seq)||b.seq<=0||b.canonical!==(b.session===proof.sessionId?"main":b.session)+"#"+b.seq||!b.causal)continue;
    if(canonical.has(b.canonical)||ambiguous.has(b.canonical)){canonical.delete(b.canonical);ambiguous.add(b.canonical);continue;}
    canonical.set(b.canonical,b);
  }
  const ordered=[...canonical.values()].sort((a,b)=>Number(b.session===proof.sessionId)-Number(a.session===proof.sessionId)||a.session.localeCompare(b.session)||a.seq-b.seq);
  const ids=new Map(ordered.map(b=>[b.canonical,"c-"+partialDigest([proof.acceptance.digest,b.canonical,b.rowDigest])]));
  const grants=new Set(proof.acceptance.facts.flatMap(f=>validProofRef(f.proofRef)?[f.proofRef]:[]));
  const positions=new Map<string,number>();
  const events:HostCausalEvent[]=ordered.map(b=>{
    const c=b.causal!,kind=Object.hasOwn(causalLabels,c.kind)?c.kind as HostCausalEvent["kind"]:"unknown";
    const state=causalStates.has(c.state as HostCausalEvent["state"])?c.state as HostCausalEvent["state"]:"unknown";
    const sourceGroup="s-"+partialDigest([proof.acceptance.digest,b.session]),order=(positions.get(sourceGroup)||0)+1;
    positions.set(sourceGroup,order);
    const endpoint=(ref:string,later:boolean):HostCausalEndpoint=>{
      const other=canonical.get(ref),id=ids.get(ref);
      return other&&id&&other.session===b.session&&(later?other.seq>b.seq:other.seq<b.seq)?{id}:{unavailable:true};
    };
    const relation=causalRelations.has(c.relation as NonNullable<HostCausalEvent["relation"]>)?c.relation as NonNullable<HostCausalEvent["relation"]>:undefined;
    return {id:ids.get(b.canonical)!,label:c.tool&&Object.hasOwn(causalTools,c.tool)?causalTools[c.tool]!:causalLabels[kind],
      source:b.session===proof.sessionId?"main":"expert",sourceGroup,order,kind,state,
      ...(kind==="process"&&validProcessResult(c.processResult)&&{processResult:validProcessResult(c.processResult)}),
      ...(relation&&{relation,after:c.after?endpoint(c.after,false):{unavailable:true as const}}),
      ...(state==="invalidated"&&c.invalidatedBy&&{invalidatedBy:endpoint(c.invalidatedBy,true)}),
      ...(b.rawReadable&&!b.causalOnly&&grants.has(b.proofRef)&&{proofRef:b.proofRef})};
  });
  const total=Number.isSafeInteger(proof.causalTotal)&&proof.causalTotal!>=events.length?proof.causalTotal!:null;
  return {version:1,completeness:total===null?"recorded_subset":"bounded",total,omitted:total===null?null:total-events.length,events};
}
/** Safe selected-version source attribution, including when the bounded
 * causal index omitted its event. Never recover a missing historical link.
 * Only already-published report text may appear without a raw-source grant. */
function exactPublishedSummary(proof:HostProofSummaryV1,versionText?:string){
  const s=proof.reportSummary;
  if(!s||typeof versionText!=="string"||!Number.isSafeInteger(s.chars)||s.chars<=0||s.chars>512*1024||s.chars>versionText.length)return;
  const text=versionText.slice(0,s.chars);
  return partialDigest(text)===s.digest&&(versionText.length===s.chars||versionText[s.chars]==="\n")?text:undefined;
}
// GFM also permits tables without outer pipes. Recognize those only when
// a contiguous row group has a real header delimiter.
function inMarkdownTable(text:string,lineStart:number,lineEnd:number) {
  const delimiter=(row:string)=>{
    const cells=row.trim().replace(/^\||\|$/g,"").split("|");
    return cells.length>1&&cells.every(cell=>/^:?-+:?$/.test(cell.trim()));
  };
  const next=lineEnd+1;
  if(next<text.length){
    const end=text.indexOf("\n",next);
    if(delimiter(text.slice(next,end===-1?text.length:end)))return true;
  }
  for(let end=lineStart-1;end>=0;){
    const start=end?text.lastIndexOf("\n",end-1)+1:0;
    const row=text.slice(start,end);
    if(!row.includes("|"))break;
    if(delimiter(row))return true;
    end=start-1;
  }
  return false;
}
// A source label identifies the quoted text as a separate part of the
// same report item. A bare pipe or parenthesis in prose has no such meaning.
const sourceLabel=/(?:(?:逐字)?(?:英文|中文)?原文|(?:source[ \t]+)?quote)[ \t]*[:：][ \t]*/iu;
const sourceLabelBefore=new RegExp("(?:^\\s*|[。！？!?｜|（(，,；;]\\s*|\\.\\s+)"+sourceLabel.source+"$","iu");
const labeledSource=new RegExp("^"+sourceLabel.source+"\\S","iu");
function sourceSuffix(right:string){
  // A comma or semicolon on its own can introduce a condition. Only
  // accept it when it introduces a separate, explicitly labelled quote.
  if(/^[|｜，,；;]/.test(right))return labeledSource.test(right.slice(1).trimStart());
  const close=right.startsWith("（")?"）":right.startsWith("(")?")":undefined;
  return !!close&&right.endsWith(close)&&labeledSource.test(right.slice(1,-1).trim());
}
// A normal Markdown line wrap remains in the same paragraph. Otherwise
// e.g. wrapping a line just after "not" could manufacture a positive claim.
function reportLineBoundary(text:string,newline:number) {
  if(newline<0||newline>=text.length-1)return true;
  const start=newline?text.lastIndexOf("\n",newline-1)+1:0,next=text.indexOf("\n",newline+1);
  const previous=text.slice(start,newline),following=text.slice(newline+1,next<0?text.length:next);
  return !previous.trim()||!following.trim()||/(?: {2,}|\\)\r?$/.test(previous)||
    /[。！？.!?]["”」']?$/.test(previous.trimEnd())||
    /^\s*(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|>|\||```|~~~)/.test(following)||
    /^\s*(?:#{1,6}\s|\||```|~~~)/.test(previous);
}
// A signed offset proves which bytes were published. Check the surrounding
// statement too, including when reading locators frozen by previous versions.
function completePublishedStatement(text:string,start:number,quote:string,sourceQuote=false) {
  const end=start+quote.length;
  if(sourceQuote&&((text[start-1]==="“"&&text[end]==="”")||(text[start-1]==="「"&&text[end]==="」")||
    (text[start-1]==='"'&&text[end]==='"')))return true;
  const lineStart=start?text.lastIndexOf("\n",start-1)+1:0;
  const newline=text.indexOf("\n",end);
  let before=text.slice(lineStart,start),after=text.slice(end,newline<0?text.length:newline);
  if(sourceQuote&&before.endsWith("`")&&after.startsWith("`")&&sourceLabelBefore.test(before.slice(0,-1)))return true;
  // Bold or italic styling is transparent only when it wraps the whole
  // statement. Retain all ordinary words, negations and qualifications.
  const emphasis=["**","__","*","_"].find(marker=>before.endsWith(marker)&&after.startsWith(marker));
  if(emphasis){before=before.slice(0,-emphasis.length);after=after.slice(emphasis.length);}
  const left=before.trimEnd(),right=after.trimStart();
  const leftPipe=/(?<!\\)\|$/.test(left),rightPipe=right.startsWith("|");
  const table=(leftPipe||rightPipe)&&(before.trimStart().startsWith("|")||after.trimEnd().endsWith("|")||
    inMarkdownTable(text,lineStart,newline<0?text.length:newline));
  // A numbered item can identify its source with a short literal path.
  // No arbitrary prose before a colon establishes a new claim boundary.
  const pathLabel=before.length<=120&&/^\s*(?:(?:[-*+]|\d+[.)])\s+)?(?:\/[a-z0-9_-]+){1,4}\s*[:：]\s*$/i.test(before);
  const listPrefix=!!left&&/^\s*(?:>\s*)*(?:(?:#{1,6}|[-*+]|\d+[.)])\s+)?$/.test(before);
  const leftEdge=!left&&(table||reportLineBoundary(text,lineStart-1))||pathLabel||table&&leftPipe||listPrefix;
  const rightEdge=!right&&(table||reportLineBoundary(text,newline))||table&&rightPipe||sourceSuffix(right);
  const sentenceLeft=/[。！？!?]$/.test(left)||/\.\s+$/.test(before);
  const sentenceRight=/[。！？!?]$/.test(quote)||quote.endsWith(".")&&/^\s/.test(after);
  // A claim may omit its terminal full stop. A following digit/word
  // after an ASCII dot is part of the same number/identifier.
  const terminalStop=after.startsWith("。")||/^\.(?:\s|$)/.test(after);
  return (leftEdge||sentenceLeft||sourceQuote&&sourceLabelBefore.test(before))&&(rightEdge||sentenceRight||terminalStop);
}
function publishedRange(text:string|undefined,quote:string,sourceQuote=false) {
  if(!text)return;
  const start=text.indexOf(quote);
  return start>=0&&text.indexOf(quote,start+1)<0&&completePublishedStatement(text,start,quote,sourceQuote)?start:undefined;
}
function publishedExcerpt(text:string|undefined,locator:Pick<RequirementExcerptPointer,"chars"|"digest">,start:number|undefined,sourceQuote=false) {
  if(!text||start===undefined)return;
  const quote=exactRequirementExcerpt(text,{...locator,start});
  return quote&&completePublishedStatement(text,start,quote,sourceQuote)?quote:undefined;
}
const citationKinds=new Set<HostCitationState>(["tool_output","native_observation","typed_condition","typed_mismatch"]);
function exactCitation(proof:HostProofSummaryV1,f:HostProofFact){
  if(!f.proofRef||proof.sources.filter(s=>s.proofRef===f.proofRef&&s.rawReadable&&!s.causalOnly).length!==1)return;
  const matches=(proof.requirementCitations||[]).filter(c=>c.factId===f.id&&c.proofRef===f.proofRef&&citationKinds.has(c.kind));
  if(matches.length!==1)return;
  const c=matches[0]!;
  return {citationState:c.kind,...(c.kind==="native_observation"&&c.notDisclosed===true&&{notDisclosed:true as const}),...((c.freshness==="at_observation"||c.freshness==="current_state_unconfirmed")&&{freshness:c.freshness})};
}
export function projectHostRequirementSources(proof:HostProofSummaryV1,body?:string,versionText?:string):HostRequirementSource[]|undefined{
  if(!validHostProofSummary(proof))return;
  return projectHostRequirementSourcesChecked(proof,body,versionText);
}
function projectHostRequirementSourcesChecked(proof:HostProofSummaryV1,body?:string,versionText?:string):HostRequirementSource[]|undefined{

  const bindings=new Map<string,SourceBinding>(),ambiguous=new Set<string>();
  for(const b of proof.sources){
    if(!b.rawReadable||b.causalOnly||!validProofRef(b.proofRef))continue;
    if(bindings.has(b.proofRef)||ambiguous.has(b.proofRef)){bindings.delete(b.proofRef);ambiguous.add(b.proofRef);continue;}
    bindings.set(b.proofRef,b);
  }
  const bodyValid=body!==undefined&&partialDigest(body)===proof.bodyDigest,summary=exactPublishedSummary(proof,versionText);
  const sources=proof.acceptance.facts.slice(0,FACT_LIMIT).flatMap(f=>{
    if(!f.requirementId||!f.proofRef)return [];
    const b=bindings.get(f.proofRef);
    if(!b)return [];
    const observations=proof.acceptance.facts.filter(o=>!o.requirementId&&o.proofRef===f.proofRef);
    const kind=b.causal?.tool&&Object.hasOwn(causalTools,b.causal.tool)?causalTools[b.causal.tool]:undefined;
    const label=kind|| (observations.length===1?observations[0]!.label:"已留存原始回执");
    const excerpts=(proof.requirementExcerpts||[]).filter(e=>e.factId===f.id&&e.proofRef===f.proofRef);
    const excerpt=excerpts.length===1?excerpts[0]:undefined;
    const evidenceText=excerpt&&(publishedExcerpt(bodyValid?body:undefined,excerpt,excerpt.bodyStart,true)??
      publishedExcerpt(summary,excerpt,excerpt.summaryStart,true));
    return [{factId:f.id,source:b.session===proof.sessionId?"main":"expert",label,...exactCitation(proof,f),...(excerpt&&{hasExcerpt:true as const}),...(evidenceText&&{evidenceText})} satisfies HostRequirementSource];
  });
  return sources.length?sources:undefined;
}
/** A reported claim is the author's exact published statement. It is
 * independent of evidence/coverage and can exist without any citation. */
function projectClaims(proof:HostProofSummaryV1,body?:string,versionText?:string):HostRequirementClaim[]|undefined{
  if(!validHostProofSummary(proof))return;
  return projectClaimsChecked(proof,body,versionText);
}
function projectClaimsChecked(proof:HostProofSummaryV1,body?:string,versionText?:string):HostRequirementClaim[]|undefined{
  if(!proof.requirementClaims?.length)return;
  const summary=exactPublishedSummary(proof,versionText),bodyValid=body!==undefined&&partialDigest(body)===proof.bodyDigest;
  const facts=new Map(proof.acceptance.facts.filter(f=>f.requirementId).map(f=>[f.id,f]));
  const result:HostRequirementClaim[]=[];
  const richReader=proof.requirementClaims.some(c=>isRichReportStatementSurface(c.surface))?reportLocationReader(proof,body,versionText):undefined;
  const seen=new Set<string>(),ambiguous=new Set<string>();
  for(const c of proof.requirementClaims.slice(0,FACT_LIMIT)) {
    if(seen.has(c.factId))ambiguous.add(c.factId);
    seen.add(c.factId);
  }
  for(const c of proof.requirementClaims.slice(0,FACT_LIMIT)){
    const f=facts.get(c.factId);
    if(!f||ambiguous.has(c.factId))continue;
    const part=c.part==="body"&&bodyValid?body:c.part==="summary"?summary:undefined;
    const rich=isRichReportStatementSurface(c.surface)?richReader?.({...c,surface:c.surface}):undefined;
    const text=isRichReportStatementSurface(c.surface)?rich?.text:publishedExcerpt(part,c,c.start);
    if(!text)continue;
    const citation=exactCitation(proof,f),citationState=citation?.citationState===c.citationState?c.citationState:"unlinked";
    result.push({factId:c.factId,text,citationState,...(rich?.raw&&{raw:rich.raw,surface:c.surface}),...(c.inlineOmitted===true&&{inlineOmitted:true as const})});
  }
  return result.length?result:undefined;
}
function reportUnitAt(text:string|undefined,excerpt:string,units:ReturnType<typeof plainReportStatementUnits>){
  if(!text)return;
  const at=publishedRange(text,excerpt);
  if(at===undefined)return;
  return exactReportStatementUnit(units,at,excerpt)?.surface;
}
function assertionClaimId(proof:HostProofSummaryV1,c:FrozenAssertion){
  return "a-"+partialDigest([proof.acceptance.digest,c.factId,c.part,c.start,c.chars,c.digest]);
}
// Shared by the selected-version display and owner-only completion
// diagnostics. A fragment may use only a unique, already exposed source.
function exactAssertionBinding(proof:HostProofSummaryV1,c:Pick<FrozenAssertion,"binding">,grants:ReadonlySet<string>){
  const link=c.binding,bindings=link&&grants.has(link.proofRef)&&validProofRef(link.proofRef)
    ?proof.sources.filter(s=>s.proofRef===link.proofRef):[];
  const source=bindings.length===1?bindings[0]:undefined;
  return link&&source&&!source.negative&&!source.causalOnly&&source.rawReadable&&
    (link.kind==="native_observation"||link.kind==="tool_output")?{link,source}:undefined;
}
/** Same preexisting signed/readable source; no independent raw access. */
function frozenReportLinks(proof:HostProofSummaryV1){
  if(!Array.isArray(proof.reportCitations)||!proof.reportCitations.length||proof.reportCitations.length>FACT_LIMIT||!validHostProofSummary(proof))return;
  return frozenReportLinksChecked(proof);
}
function frozenReportLinksChecked(proof:HostProofSummaryV1){
  const items=proof.reportCitations;
  if(!Array.isArray(items)||!items.length||items.length>FACT_LIMIT)return;
  const grants=new Set(proof.acceptance.facts.flatMap(f=>f.proofRef?[f.proofRef]:[]));
  return items.flatMap(c=>{
    if(!c||!isReportStatementSurface(c.surface)||!DIGEST.test(c.digest)||!Number.isSafeInteger(c.chars)||c.chars<1||c.chars>320)return [];
    const bound=exactAssertionBinding(proof,c,grants);
    return bound&&(!c.supplementary||!bound.source.reportOnly)&&
      reportCitationSourceAllowed(proof.acceptance,bound.link.proofRef,c.supplementary===true)
      ?[{c,...bound,claimId:"r-"+partialDigest([proof.acceptance.digest,c.part,c.start,c.chars,c.digest])}]:[];
  });
}
export function frozenReportCitationIndex(proof:HostProofSummaryV1){
  return frozenReportLinks(proof)?.map(({c})=>({digest:c.digest,chars:c.chars,paired:true}));
}
type ReportUnitProjection={text:string;raw?:string};
function reportLocationReader(proof:HostProofSummaryV1,body?:string,versionText?:string){
  const summary=exactPublishedSummary(proof,versionText),published=versionText??body,units=plainReportStatementUnits(published);
  const bodyValid=body!==undefined&&partialDigest(body)===proof.bodyDigest;
  const cache=new Map<string,ReturnType<typeof richReportStatementUnits>>();
  const rich=(value:string|undefined)=>{
    if(!value)return;
    if(!cache.has(value))cache.set(value,richReportStatementUnits(value));
    return cache.get(value)!;
  };
  return (p:ReportLocation):ReportUnitProjection|undefined=>{
    const full=p.part==="body"&&bodyValid?body:p.part==="summary"?summary:undefined;
    const text=exactRequirementExcerpt(full,p);
    if(!text)return;
    if(isRichReportStatementSurface(p.surface)){
      const original=rich(full)?.get(p.start);
      if(!original||original.raw!==text||original.chars!==p.chars||original.surface!==p.surface||!original.check()||
         !DIGEST.test(p.visibleDigest||"")||partialDigest(original.text)!==p.visibleDigest)return;
      const projected=rich(published);
      const unit=projected&&findRichReportStatement(projected,original.text,original.raw,p.surface);
      if(!unit)return;
      return {text:original.text,raw:text};
    }
    return reportUnitAt(published,text,units)===p.surface?{text}:undefined;
  };
}
export function projectHostReportCitations(proof:HostProofSummaryV1,body?:string,versionText?:string):HostReportCitation[]|undefined{
  if(!Array.isArray(proof.reportCitations)||!proof.reportCitations.length||proof.reportCitations.length>FACT_LIMIT||!validHostProofSummary(proof))return;
  return projectHostReportCitationsChecked(proof,body,versionText);
}
function projectHostReportCitationsChecked(proof:HostProofSummaryV1,body?:string,versionText?:string):HostReportCitation[]|undefined{
  const links=frozenReportLinksChecked(proof);
  if(!links?.length||body!==undefined&&partialDigest(body)!==proof.bodyDigest)return;
  const textAt=reportLocationReader(proof,body,versionText),result:HostReportCitation[]=[];
  for(const {c,claimId,link} of links){
    const unit=textAt(c);if(!unit)continue;
    const evidenceText=link.published&&textAt(link.published)?.text;
    result.push({claimId,...unit,surface:c.surface,citationState:link.kind,proofRef:link.proofRef,...(c.supplementary&&{supplementary:true as const}),...(evidenceText&&{evidenceText})});
  }
  return result.length?result:undefined;
}
/** Selected version only. No new source access, no facts, no raw reference.
 * Older snapshots never gain a gap list by rereading the current task. */
export function projectHostReportCitationGaps(proof:HostProofSummaryV1,body?:string,versionText?:string):HostReportCitationGap[]|undefined{
  if(!validHostProofSummary(proof))return;
  return projectHostReportCitationGapsChecked(proof,body,versionText);
}
function projectHostReportCitationGapsChecked(proof:HostProofSummaryV1,body?:string,versionText?:string):HostReportCitationGap[]|undefined{
  const gaps=proof.reportCitationGaps;
  if(!reportCitationScopeAllowed(proof.acceptance,true)||!Array.isArray(gaps)||!gaps.length||gaps.length>FINAL_COVERAGE_LIMIT||
     body!==undefined&&partialDigest(body)!==proof.bodyDigest)return;
  const textAt=reportLocationReader(proof,body,versionText),result:HostReportCitationGap[]=[];
  for(const g of gaps){
    if(!g||!isReportCitationGapReason(g.reason)||!isReportStatementSurface(g.surface)||g.surface==="table_cell"||
       !DIGEST.test(g.digest)||!Number.isSafeInteger(g.chars)||g.chars<1||g.chars>320)continue;
    const unit=textAt(g);if(!unit)continue;
    result.push({claimId:"g-"+partialDigest([proof.acceptance.digest,g.part,g.start,g.chars,g.digest]),...unit,surface:g.surface,reason:g.reason});
  }
  return result.length?result:undefined;
}
/** Frozen statement ordinals only: no report/receipt bytes, refs, or guessed omissions. */
export function frozenHostAssertionIndex(proof:HostProofSummaryV1){
  const a=proof.requirementAssertions;
  if(!a||!validHostProofSummary(proof)||!Array.isArray(a.items)||a.items.length>FACT_LIMIT||
    !Number.isSafeInteger(a.omitted)||a.omitted<0||a.omitted>64)return;
  const facts=proof.acceptance.facts,grants=new Set(facts.flatMap(f=>f.proofRef?[f.proofRef]:[]));
  if(a.items.some(c=>!facts.some(f=>f.id===c.factId&&f.requirementId)||
    !isReportStatementSurface(c.surface)||!DIGEST.test(c.digest)||
    !Number.isSafeInteger(c.chars)||c.chars<1||c.chars>320))return;
  return {items:a.items.map(c=>({digest:c.digest,chars:c.chars,paired:!!exactAssertionBinding(proof,c,grants)})),omitted:a.omitted};
}
/** Exact signed report fragments: never borrow the parent's source or
 * reconstruct multi-fragment bindings for historical versions. */
function projectAssertions(proof:HostProofSummaryV1,body?:string,versionText?:string):HostRequirementAssertions|undefined{
  if(!proof.requirementAssertions||!validHostProofSummary(proof))return;
  return projectAssertionsChecked(proof,body,versionText);
}
function projectAssertionsChecked(proof:HostProofSummaryV1,body?:string,versionText?:string):HostRequirementAssertions|undefined{
  if(!proof.requirementAssertions)return;
  const {items,omitted}=proof.requirementAssertions;
  if(!Array.isArray(items)||items.length>FACT_LIMIT||!Number.isSafeInteger(omitted)||omitted<0||omitted>64)return;
  if(body!==undefined&&partialDigest(body)!==proof.bodyDigest)return;
  const textAt=reportLocationReader(proof,body,versionText);
  const facts=proof.acceptance.facts,grants=new Set(facts.flatMap(f=>f.proofRef?[f.proofRef]:[]));
  const result:HostRequirementAssertions["items"]=[];
  for(const c of items){
    const unit=textAt(c);if(!unit||!isReportStatementSurface(c.surface)||!facts.some(f=>f.id===c.factId&&f.requirementId))continue;
    const claimId=assertionClaimId(proof,c);
    const binding=exactAssertionBinding(proof,c,grants);
    if(!binding){
      result.push({factId:c.factId,claimId,...unit,surface:c.surface,citationState:"unlinked"});continue;
    }
    const {link,source:b}=binding;
    const evidenceText=link.published&&isReportStatementSurface(link.published.surface)?textAt(link.published)?.text:undefined;
    result.push({factId:c.factId,claimId,...unit,surface:c.surface,citationState:link.kind,proofRef:b.proofRef,
      ...(evidenceText&&{evidenceText}),...(link.kind==="native_observation"&&
        {freshness:b.causal?.state==="invalidated"||b.causal?.state==="unknown"?"current_state_unconfirmed":"at_observation"})});
  }
  return result.length||omitted?{items:result,omitted}:undefined;
}
/** Resolve only against statements independently exposed by this exact version.
 * A missing or ambiguous endpoint hides the entire authored group. */
export function projectHostReportStatements(proof:HostProofSummaryV1,body?:string,versionText?:string){
  if(!validHostProofSummary(proof))return {claims:undefined,assertions:undefined};
  return projectHostReportStatementsChecked(proof,body,versionText);
}
function projectHostReportStatementsChecked(proof:HostProofSummaryV1,body?:string,versionText?:string){
  const claims=projectClaimsChecked(proof,body,versionText);
  const assertions=projectAssertionsChecked(proof,body,versionText);
  const groups=proof.requirementPremises;
  const validKey=(key:FrozenStatementKey)=>key&&typeof key.factId==="string"&&/^f-[a-f0-9]{64}$/.test(key.factId)&&DIGEST.test(key.digest);
  if(Array.isArray(groups)&&groups.length&&groups.length<=FINAL_COVERAGE_LIMIT&&(claims?.length||assertions?.items.length)&&
      groups.every(g=>g&&validKey(g.target)&&Array.isArray(g.premises)&&g.premises.length>=1&&
        g.premises.length<=FINAL_PREMISE_LIMIT&&g.premises.every(validKey))){
    const published=versionText??body,units=plainReportStatementUnits(published);
    const statements:Array<HostRequirementClaim&{claimId?:string}>=[...(claims||[]),...(assertions?.items||[])];
    const visible=new Map<string,typeof statements[number]|null>();
    for(const item of statements){
      const digest=partialDigest(item.text);
      if(reportUnitAt(published,item.text,units))visible.set(digest,visible.has(digest)?null:item);
    }
    const resolve=(key:FrozenStatementKey)=>{
      const item=visible.get(key.digest);return item?.factId===key.factId?item:undefined;
    };
    const targets=new Set(groups.map(g=>g.target.digest));
    for(const group of groups){
      const target=resolve(group.target),premises=group.premises;
      if(!target||groups.filter(g=>g.target.digest===group.target.digest).length!==1||
        new Set(premises.map(p=>p.digest)).size!==premises.length||premises.some(p=>targets.has(p.digest)))continue;
      const refs=premises.flatMap(p=>{
        const item=resolve(p);
        return item&&item.citationState!=="unlinked"?[{factId:item.factId,...(item.claimId&&{claimId:item.claimId})}]:[];
      });
      if(refs.length===premises.length)target.basedOn=refs;
    }
  }
  return {claims,assertions};
}
export function projectHostRequirementClaims(proof:HostProofSummaryV1,body?:string,versionText?:string){
  return proof.requirementPremises?.length?projectHostReportStatements(proof,body,versionText).claims:projectClaims(proof,body,versionText);
}
export function projectHostRequirementAssertions(proof:HostProofSummaryV1,body?:string,versionText?:string){
  return proof.requirementPremises?.length?projectHostReportStatements(proof,body,versionText).assertions:projectAssertions(proof,body,versionText);
}
/** Exact selected-version safe issue detail; no later rows, labels or
 * coverage are recovered, and no model or raw session identifier is exposed. */
export function projectHostCoverageIssues(proof:HostProofSummaryV1):HostCoverageIssues|undefined {
  if(!validHostProofSummary(proof))return;
  return projectHostCoverageIssuesChecked(proof);
}
function projectHostCoverageIssuesChecked(proof:HostProofSummaryV1):HostCoverageIssues|undefined {
  const value=proof.coverageIssues,summary=proof.acceptance.coverage?.issues;
  if(!value||!summary||!Number.isSafeInteger(value.total)||value.total<0||
      !Array.isArray(value.items)||value.items.length>COVERAGE_ISSUE_DETAIL_LIMIT||value.omitted!==value.total-value.items.length||value.omitted<0||
      summary.total!==value.total||value.total>proof.acceptance.requiredCount||
      (value.unnamedCount!==undefined&&(!Number.isSafeInteger(value.unnamedCount)||value.unnamedCount<0||value.unnamedCount+value.total>proof.acceptance.requiredCount)))return;
  const states=new Set(["failed","not_disclosed","unknown","pending"]),reasons=new Set(["missing_result","ambiguous_result","invalidated","self_produced","condition_mismatch","source_not_disclosed"]);
  if(value.items.some(i=>!i||typeof i.id!=="string"||!/^f-[a-f0-9]{64}$/.test(i.id)||typeof i.label!=="string"||i.label.length>180||
      !states.has(i.state)||!reasons.has(i.reason)))return;
  return {total:value.total,items:value.items.map(({id,label,state,reason})=>({id,label,state,reason})),omitted:value.omitted,
    ...(value.unnamedCount!==undefined&&{unnamedCount:value.unnamedCount})};
}
/** Project one exact signed value synchronously. The published payload is
 * request-local, with no await, mutation, raw grant or cache across versions.
 * Verify its signature once here, and retain all individual field checks.
 * Standalone projections keep their own full signature validation. */
export function projectHostProofPresentation(proof:HostProofSummaryV1,body?:string,versionText?:string,renderedText?:string){
  if(!validHostProofSummary(proof))return {};
  const {claims:hostRequirementClaims,assertions:hostRequirementAssertions}=projectHostReportStatementsChecked(proof,body,versionText);
  return {
    hostCausalIndex:projectHostCausalIndexChecked(proof),
    hostCoverageIssues:projectHostCoverageIssuesChecked(proof),
    hostRequirementSources:projectHostRequirementSourcesChecked(proof,body,versionText),
    hostRequirementClaims,hostRequirementAssertions,
    hostReportCitations:projectHostReportCitationsChecked(proof,body,versionText),
    hostReportCitationGaps:projectHostReportCitationGapsChecked(proof,body,renderedText??versionText),
  };
}
function eligibleRawTool(name:string) {
  // Actual bounded data/operation results, never credentials, provider or
  // scheduler internals.  Generic MCP outputs/private advisor streams are not
  // granted new raw access by a report.
  return /^(?:read|glob|grep|ls|list_files|workspace_probe|polaris|write|edit|bash|bash_poll|browser_(?:view|act|eval|debug|tabs|download|navigate|open)|ui_(?:inspect|review|patch|screenshot))$/.test(name);
}
function proofSignature(p:HostProofSummaryV1) {
  const {digest:_,...acceptance}=p.acceptance;
  return partialDigest({...p,acceptance});
}
export function validHostProofSummary(p:HostProofSummaryV1|undefined):p is HostProofSummaryV1 {
  return !!p&&p.version===1&&p.acceptance?.factsVersion===1&&p.acceptance.semantic==="not_performed"&&
    ["host_checked","host_partial","host_gaps"].includes(p.acceptance.kind)&&DIGEST.test(p.acceptance.digest)&&
    DIGEST.test(p.bodyDigest)&&p.acceptance.digest===proofSignature(p)&&Array.isArray(p.sources);
}

/** Index only the source rows already supplied by this delivery frame.
 * A call ID is ambiguous if it is authored twice (even in one message),
 * or a tool result is repeated (including an excluded/retired result).
 * Neither a duplicate nor an excluded author can create raw access. */
function freezeSourceIndex(rows:readonly Readonly<Message>[]) {
  const bySeq=new Map<number,Readonly<Message>>(),authors=new Map<string,{row:Readonly<Message>;name:string}|undefined>();
  const returns=new Map<string,number>();
  for(const m of rows){
    // Match the original first exact row selection, even for malformed
    // duplicate seqs. Persisted bytes must still match that selected row.
    if(m.seq!==undefined&&!bySeq.has(m.seq))bySeq.set(m.seq,m);
    if(m.role==="tool"&&m.callId)returns.set(m.callId,(returns.get(m.callId)||0)+1);
    if(m.role!=="assistant"||m.error||excluded(m))continue;
    for(const c of m.calls||[])if(c.id)
      authors.set(c.id,authors.has(c.id)?undefined:{row:m,name:c.name});
  }
  return {bySeq,authors,returns};
}
function freezeAuthorCandidate(index:ReturnType<typeof freezeSourceIndex>,row:Readonly<Message>) {
  if(row.role!=="tool"||!row.callId||!row.seq||index.returns.get(row.callId)!==1)return;
  const issue=index.authors.get(row.callId);
  if(!issue||!Number.isSafeInteger(issue.row.seq)||issue.row.seq!<1||issue.row.seq!>=row.seq||issue.name!==row.name)return;
  return issue.row;
}
function exactFreezeAuthor(source:Session,row:Readonly<Message>,issue:Readonly<Message>|undefined,saved:Message|undefined,digestAuthor:(m:Readonly<Message>)=>string) {
  if(!issue?.seq||!saved||saved.role!=="assistant"||saved.error||excluded(saved)||
      runDigest(source,issue.seq)!==runDigest(source,row.seq!))return;
  const authorDigest=digestAuthor(issue);
  if(digestAuthor(saved)!==authorDigest)return;
  return {authorSeq:issue.seq,authorDigest};
}

async function archiveIdentity(store:Store,source:Session,row:Readonly<Message>,signal:AbortSignal) {
  if(row.reviewEvidence?.state==="sensitive_omitted")return {availability:"sensitive_omitted" as const,sourceHash:row.reviewEvidence.digest};
  if(row.reviewEvidence){
    const arch=await (isCounterEvidenceReceipt(row)?openCounterEvidence:openReviewEvidence)(store,source,row,signal).catch(()=>undefined);
    signal.throwIfAborted();
    if(!arch)return {availability:"archive_unavailable" as const,sourceHash:row.reviewEvidence.digest};
    return {availability:arch.partial?"captured_partial" as const:"captured" as const,sourceHash:arch.digest,archiveManifestHash:arch.manifestHash};
  }
  return inlineIdentity(row);
}
function inlineIdentity(row:Readonly<Message>):Pick<SourceBinding,"availability"|"sourceHash"|"archiveManifestHash"> {
  const raw=row.text||"";
  return {availability:containsSensitiveEnvelope(raw)?"sensitive_omitted" as const:isLegacyEvidencePreview(raw)?"preview_only" as const:"inline" as const,sourceHash:hash(raw)};
}

/** Build from the gate's already frame-filtered, host-obtained receipt set.
 * This is a frozen observation manifest, not a second decision engine. */
export async function buildHostProofSummary(store:Store,root:Session,task:Task,input:{
  disposition:HostAcceptance["kind"];bodyDigest:string;requirements?:HostRequirementSummary;
  requirementEvidence?:Readonly<Record<string,readonly string[]>>;reportEvidence?:Readonly<Record<string,readonly string[]>>;
  reportExcerpts?:Readonly<Record<string,readonly RequirementExcerptPointer[]>>;reportBody?:string;reportSummary?:string;
  reportClaims?:Readonly<Record<string,string>>;
  reportAssertions?:readonly RequirementAssertionInput[];
  reportSubmission?:readonly HostCoverageLink[];
  reportCitations?:readonly ReportCitationInput[];
  reportCitationGaps?:readonly ReportCitationGapInput[];
  reportClaimRefs?:Readonly<Record<string,readonly string[]>>;
  reportEvidenceKinds?:Readonly<Record<string,Readonly<Record<string,HostCitationState>>>>;
  reportNotDisclosedRefs?:Readonly<Record<string,readonly string[]>>;
  reportIssueReasons?:Readonly<Record<string,"self_produced">>;sources:readonly HostProofSource[];
  proofs:readonly Proof[];checks?:readonly {ref:string;subject:string;detail:string}[];
},redact:Redactor,signal:AbortSignal):Promise<HostProofSummaryV1|undefined> {
  signal.throwIfAborted();
  if(!root.ownerId||!root.employeeId||root.id!==task.workSession||root.taskId!==task.id||
     task.novaVerify||!DIGEST.test(input.bodyDigest)||task.supplementPending||await store.object(RETIRED_TASK_HISTORY,task.id))return;
  const live=await store.session(root.id).catch(()=>undefined),cut=await retiredContext(store,root.id);
  if(!live||currentScope(live)!==currentScope(root)||cut?.whole||
     await store.archiveOwnerId(["employees",root.employeeId])!==root.ownerId)return;
  if(input.requirements){
    const r=input.requirements, counts=Object.keys(emptyHostRequirementCounts()).map(k=>r.counts[k as keyof typeof r.counts]??(k==="not_disclosed"&&!r.coverage?0:undefined));
    if(r.revision!==(task.revision||0)||!DIGEST.test(r.digest)||!["closed","registered","unknown"].includes(r.scope)||
        !Number.isSafeInteger(r.requiredCount)||r.requiredCount<0||counts.some(n=>!Number.isSafeInteger(n)||n!<0)||
        counts.reduce<number>((a,b)=>a+b!,0)!==r.requiredCount)return;
    if(r.coverage){
      const c=r.coverage, numbers=[c.evidenceCount,c.programVerifiedCount,c.investigatedCount,c.notDisclosedCount];
      if(c.version!==1||c.denominator!==(r.scope==="unknown"||!r.requiredCount?null:r.requiredCount)||
          numbers.some(n=>!Number.isSafeInteger(n)||n<0||n>r.requiredCount)||c.programVerifiedCount!==r.counts.condition_met||
          c.notDisclosedCount!==r.counts.not_disclosed||c.programVerifiedCount>c.evidenceCount||c.evidenceCount>c.investigatedCount)return;
      if(c.sourceAssociationCount!==undefined||c.toolOutputAssociationCount!==undefined){
        const source=c.sourceAssociationCount,output=c.toolOutputAssociationCount;
        if(source===undefined||output===undefined||!Number.isSafeInteger(source)||!Number.isSafeInteger(output)||
          source<0||output<0||c.evidenceCount>source||source>c.investigatedCount||output>c.investigatedCount||c.notDisclosedCount>source)return;
      }
    }
  }
  const sources=input.sources.filter(s=>frameLinked(root,s.session,task.id)&&s.session.phaseRole!=="planner"&&s.session.phaseRole!=="verifier");
  if(new Set(sources.map(s=>s.session.id)).size!==sources.length)return;
  const sourceMap=new Map(sources.map(s=>[s.session.id===root.id?"main":s.session.id,s]));
  const scopeDigest=authorizationScope(root,task),frame={session:root.id,scope:stableScope(root),currentScope:currentScope(root),generation:cut?.generation};
  const proofMap=new Map<string,Proof>(),ambiguous=new Set<string>();
  for(const p of input.proofs){
    if(proofMap.has(p.ref)||ambiguous.has(p.ref)){proofMap.delete(p.ref);ambiguous.add(p.ref);continue;}
    if(!p.temporaryStylePatch&&!p.offlineSandbox)proofMap.set(p.ref,p);
  }
  const required=new Set(Object.values(input.requirementEvidence||{}).flat());
  const reportBody=input.reportBody!==undefined&&input.reportBody.length<=512*1024&&partialDigest(input.reportBody)===input.bodyDigest?input.reportBody:undefined;
  // versionText starts with the final authored summary when it is not
  // already at the head of the report. Check that exact prefix on read.
  const summary=input.reportSummary!==undefined&&input.reportSummary.length<=512*1024?sanitizeUserFacingPhaseAuditText(input.reportSummary.trim()):undefined;
  let richComposition:string|undefined;
  const projectedComposition=()=>richComposition??=sanitizeUserFacingPhaseAuditText([
    summary&&reportBody?.trim()!==summary&&!reportBody?.trim().startsWith(summary+"\n")?summary:"",
    reportBody?.trim()||""].filter(Boolean).join("\n\n"));
  const richInputs=new Map<string,ReturnType<typeof richReportStatementUnits>>();
  const plainInputs=new Map<string,ReturnType<typeof plainReportStatementUnits>>();
  const cachedPlain=(full:string|undefined)=>{
    if(!full)return new Map();
    if(!plainInputs.has(full))plainInputs.set(full,plainReportStatementUnits(full));
    return plainInputs.get(full)!;
  };
  const richIndex=(full:string|undefined)=>{
    if(!full||!/(?:[|`]|\*\S[^\r\n]*\*)/.test(full))return;
    if(!richInputs.has(full))richInputs.set(full,richReportStatementUnits(full));
    return richInputs.get(full)!;
  };
  const richCandidate=(full:string|undefined,claim:string,raw?:string,surface?:ReportStatementSurface)=>{
    const units=richIndex(full);return units&&findRichReportStatement(units,claim,raw,surface);
  };
  // If the same literal could also identify a formatted unit, an ambiguous
  // failed V2 lookup must not silently downgrade to a V1 location.
  const richPotential=(claim:string)=>[...richIndex(reportBody)?.values()||[],...richIndex(summary)?.values()||[]]
    .some(u=>u.raw===claim||u.text===claim);
  const richLocation=(claim:string):ReportLocation|undefined=>{
    const b=richCandidate(reportBody,claim),s=richCandidate(summary,claim),unit=b||s;
    if(!unit||b&&s&&!reportBody?.startsWith(summary!))return;
    if(containsSensitiveEnvelope(unit.raw)||containsSensitiveEnvelope(unit.text)||
       redact.text(unit.raw)!==unit.raw||redact.text(unit.text)!==unit.text||
       !richCandidate(projectedComposition(),unit.text,unit.raw,unit.surface as ReportStatementSurface))return;
    return {part:b?"body":"summary",start:unit.start,chars:unit.chars,digest:partialDigest(unit.raw),
      surface:unit.surface as ReportStatementSurface,visibleDigest:partialDigest(unit.text)};
  };
  // Keep the existing genuinely self-contained plain prose cell surface.
  // New associations to a lone number, unit or field value require the whole
  // row instead; historical signed cell locators are read without rewriting.
  const standaloneCell=(text:string)=>text.length>=8&&/[。！？.!?]$/.test(text)&&/\p{L}{2}/u.test(text);
  const visibleRequirements=(input.requirements?.facts||[]).slice(0,FACT_LIMIT);
  const publishedClaims=new Map<string,Omit<FrozenRequirementClaim,"factId"|"citationState">>(),preferredClaimRefs=new Map<string,string>();
  for(const f of visibleRequirements){
    const id=f.requirementId||f.id,claim=input.reportClaims?.[id];
    if(typeof claim!=="string"||!claim.trim()||claim.length>320||containsSensitiveEnvelope(claim)||redact.text(claim)!==claim)continue;
    const rich=richLocation(claim);
    if(rich)publishedClaims.set(id,rich);
    else{
      // A registered requirement's V1 statement and source have their own
      // preexisting contract: a complete field value or a separately labelled
      // statement need not be a whole report row or end in punctuation.
      // Preserve the original locator/claim and preferred source selection.
      const bodyStart=publishedRange(reportBody,claim),summaryStart=publishedRange(summary,claim);
      const part=bodyStart!==undefined?"body":summaryStart!==undefined?"summary":undefined,start=bodyStart??summaryStart;
      if(!part||start===undefined)continue;
      const full=part==="body"?reportBody:summary;
      let omitInline=richPotential(claim);
      // A new registered V1 cell alone has no row/header context. Keep
      // the signed original field and its source but do not imply a
      // standalone inline conclusion (irrespective of units or language).
      // A complete V2 row is already handled above. Historical signed V1
      // locators without this flag retain their original reading behavior.
      if(!omitInline){
        const lineStart=start?full!.lastIndexOf("\n",start-1)+1:0,lineEnd=full!.indexOf("\n",start+claim.length);
        const end=lineEnd<0?full!.length:lineEnd;
        omitInline=full!.slice(lineStart,end).includes("|")&&(
          exactReportStatementUnit(cachedPlain(full),start,claim)?.surface==="table_cell"||
          inMarkdownTable(full!,lineStart,end));
      }
      publishedClaims.set(id,{part,start,chars:claim.length,digest:partialDigest(claim),...(omitInline&&{inlineOmitted:true as const})});
    }
    const refs=input.reportClaimRefs?.[id],ref=refs?.length===1?refs[0]:undefined;
    // The exact final statement may explicitly cite a different source from
    // an earlier saved coverage link. Prefer only its unique validated source;
    // neither a claim-only statement nor multiple candidate refs choose one.
    const kind=ref?input.reportEvidenceKinds?.[id]?.[ref]:undefined,actual=ref?proofMap.get(ref):undefined;
    if(ref&&kind&&citationKinds.has(kind)&&input.reportEvidence?.[id]?.includes(ref)&&actual?.ok&&actual.navigationError===undefined)
      preferredClaimRefs.set(id,ref);
  }
  // Only first-page reported links need detail bindings. Prefer the exact
  // final paired source without growing the bounded per-item lookup budget.
  // All mechanical required sources keep their original acceptance guards.
  const reported=new Set(visibleRequirements.flatMap(f=>{
    const id=f.requirementId||f.id,preferred=preferredClaimRefs.get(id);
    return preferred?[preferred]:(input.reportEvidence?.[id]||[]).slice(0,1);
  }));
  const ledger=buildCausalLedger(root,task,task.cycleBoundarySeq||0,input.bodyDigest,cut?.generation,sources,[...proofMap.values()],{
    canQuery:p=>proofMap.get(p.ref)===p,
    describe:p=>({ref:p.ref,tool:p.tool,completeness:"inline"}), // descriptive only; exact manifest below
  },input.checks||[]);
  const causalByRef=new Map(ledger.events.map(e=>[e.ref,e]));
  const bindings=new Map<string,SourceBinding>(), observationFacts:HostProofFact[]=[];
  let omittedObservations=0;
  // Prefer required sources and counterevidence without letting successes
  // erase previous failures.  The display limit is separate from source guards.
  const originalOrder=[...proofMap.values()].sort((a,b)=>Number(required.has(b.ref))-Number(required.has(a.ref))||Number(a.ok)-Number(b.ok));
  const originalWindow=new Set(originalOrder.slice(0,FACT_LIMIT).map(p=>p.ref));
  // Preserve priority of actual counterevidence. Additional report links
  // may be retained beyond the ordinary window, never displace failures.
  const ordered=originalOrder.slice().sort((a,b)=>Number(required.has(b.ref))-Number(required.has(a.ref))||Number(a.ok)-Number(b.ok)||Number(reported.has(b.ref))-Number(reported.has(a.ref)));
  const indices=new Map<string,ReturnType<typeof freezeSourceIndex>>();
  const resolve=(p:Proof)=>{
    const m=/^(.+)#([1-9]\d*)$/.exec(p.ref);
    if(!m)return;
    const s=sourceMap.get(m[1]!);if(!s)return;
    const seq=Number(m[2]),floor=Math.max(s.after,s.session.checkpointSeq||0,s.session.id===root.id?(task.cycleBoundarySeq||0):0);
    if(!Number.isSafeInteger(seq)||seq<=floor)return;
    let index=indices.get(s.session.id);
    if(!index){index=freezeSourceIndex(s.rows);indices.set(s.session.id,index);}
    const row=index.bySeq.get(seq);
    if(!row||excluded(row)||row.role!=="tool"&&!(row.role==="user"&&row.backgroundJobs?.length))return;
    return {p,s,seq,row,issue:freezeAuthorCandidate(index,row)};
  };
  const important=(p:Proof)=>required.has(p.ref)||reported.has(p.ref);
  for(let cursor=0;cursor<ordered.length;){
    const p=ordered[cursor++]!;
    signal.throwIfAborted();
    // Only the bounded display projection plus all required/report anchors
    // need store I/O. Preserve priority and omissions of the existing loop.
    if(observationFacts.length>=FACT_LIMIT&&!important(p)){omittedObservations++;continue;}
    const first=resolve(p);if(!first)continue;
    const batch=[first];
    // Do not preload beyond the display window just because references exist.
    // Conservative headroom counts even a not-yet-validated observation;
    // later invalid rows yield space to further candidates in the main loop.
    // Archived evidence keeps its original per-binding byte checks and order.
    if(!first.row.reviewEvidence)while(cursor<ordered.length&&batch.length<32){
      const next=ordered[cursor]!;
      if(observationFacts.length+batch.length>=FACT_LIMIT&&!important(next))break;
      const prefix=first.s.session.id===root.id?"main":first.s.session.id;
      if(next.ref.slice(0,next.ref.lastIndexOf("#"))!==prefix)break;
      const candidate=resolve(next);
      if(!candidate){cursor++;continue;}
      if(candidate.s!==first.s||candidate.row.reviewEvidence)break;
      batch.push(candidate);cursor++;
    }
    const snapshot=await currentReceiptSnapshot(store,first.s.session.id,batch.flatMap(c=>c.issue?.seq?[c.seq,c.issue.seq]:[c.seq]));
    signal.throwIfAborted();
    if(!snapshot)continue;
    const {source,cut:sourceCut,rows}=snapshot,liveScope=currentScope(source);
    if(liveScope!==currentScope(first.s.session)||sourceCut?.whole||sourceCut?.generation!==first.s.retirement)continue;
    const liveStableScope=stableScope(source);
    // Several receipts can refer to the same assistant call batch. Digest
    // that exact immutable row once per snapshot, never by seq alone and
    // never across a subsequent live recheck.
    const authorDigests=new WeakMap<Readonly<Message>,string>();
    const digestAuthor=(m:Readonly<Message>)=>{
      let digest=authorDigests.get(m);if(digest===undefined){digest=partialDigest([m.seq,m.at,m.calls]);authorDigests.set(m,digest);}
      return digest;
    };
    // The snapshot is a read-only exact capture, not a successful verdict.
    // Missing returns are omitted; missing or ambiguous authors may retain a
    // bounded diagnostic observation but cannot back raw or required proof.
    for(const {p,seq,row,issue} of batch){
      signal.throwIfAborted();
      if(observationFacts.length>=FACT_LIMIT&&!important(p)){omittedObservations++;continue;}
      const saved=rows.get(seq);if(!saved)continue;
      const observedDigest=rowDigest(row);
      if(rowDigest(saved)!==observedDigest)continue;
      const author=exactFreezeAuthor(source,row,issue,issue?.seq?rows.get(issue.seq):undefined,digestAuthor);
      const negative=isCounterEvidenceReceipt(row)||p.navigationError!==undefined;
      // A host-returned error may be linked, never promoted by a matching string.
      if(required.has(p.ref)&&(!p.ok||negative||row.role==="tool"&&!author))return;
      const identity=row.reviewEvidence?await archiveIdentity(store,source,row,signal):inlineIdentity(row);
      const labelTool=row.name&&/^[a-z][a-z0-9_]{0,48}$/.test(row.name)?row.name:row.backgroundJobs?.length?"后台进程":"工具";
      const causal=causalByRef.get(p.ref);
      const state=negative?"failed":row.commandReceipt?.running?"pending":p.ok&&(!causal||causal.state==="observed_at"||causal.state==="invalidated")?"observed":"unknown";
      const proofRef="pr-"+partialDigest([scopeDigest,root.id,p.ref,observedDigest,identity.sourceHash,identity.archiveManifestHash]);
      const rawReadable=!!(author&&row.name&&eligibleRawTool(row.name)&&row.text&&usable(identity.availability)&&
        !containsSensitiveEnvelope(row.text)&&redact.text(row.text)===row.text);
      const binding:SourceBinding={session:source.id,seq,canonical:p.ref,proofRef,scope:liveStableScope,currentScope:liveScope,
        generation:sourceCut?.generation,rowDigest:observedDigest,runDigest:runDigest(source,seq),...identity,negative,required:required.has(p.ref),rawReadable,...author,
        ...(!required.has(p.ref)&&reported.has(p.ref)&&!originalWindow.has(p.ref)&&{reportOnly:true as const}),
        ...(causal&&{causal:{state:causal.state,kind:causal.kind,rowHash:causal.rowHash,relation:causal.relation,after:causal.after,invalidatedBy:causal.invalidatedBy,tool:causalTool(causal.tool),...(processResult(causal)&&{processResult:processResult(causal)})}})};
      bindings.set(p.ref,binding);
      let detail=state==="failed"?"失败或未完成":state==="pending"?"仍在运行":state==="observed"?"已记录实际回执":"结果尚未确定";
      if(Number.isInteger(row.commandReceipt?.exit))detail="进程退出码 "+row.commandReceipt!.exit+(state==="failed"?"（失败）":"（仅证明退出状态）");
      else if(causal?.state==="invalidated")detail="曾观测到；后续状态可能变化，不能证明最终状态";
      else if(state==="observed"&&causal?.relation==="read_after_write")detail="局部写入后的同路径读取（不证明最终内容）";
      else if(state==="observed"&&causal?.relation==="same_tab_observed_later")detail="同一已绑定标签页的后续观察（不证明原因）";
      else if(state==="observed"&&causal?.relation==="job_completed")detail="对应后台进程实际结束";
      else if(p.pinnedGit&&p.ok&&row.commandReceipt?.git?.commit===p.pinnedGit.commit&&row.commandReceipt.git.tree===p.pinnedGit.tree)
        detail="观察到指定本地 Git 对象（不证明合并或部署）";
      observationFacts.push({id:safeId("observation:"+p.ref),label:safeLabel(labelTool+" · "+detail,redact),state,
        availability:identity.availability,...(rawReadable&&{proofRef})});
    }
  }
  // An authoritative requirement may never point at an absent/unresolved
  // source or one with a failed/pending receipt.
  for(const ref of required)if(!bindings.has(ref)||bindings.get(ref)?.negative)return;
  const requirements=input.requirements,requirementFacts=(requirements?.facts||[]).map(f=>{
    const requirementId=f.requirementId||f.id;
    const preferred=bindings.get(preferredClaimRefs.get(requirementId)||"");
    const binding=preferred?.rawReadable&&!preferred.negative?preferred:
      [...(input.requirementEvidence?.[requirementId]||[]),...(input.reportEvidence?.[requirementId]||[])].map(ref=>bindings.get(ref)).find(Boolean);
    return {id:safeId("requirement:"+f.id),label:safeLabel(f.label,redact),state:f.state,requirementId,
      ...(f.requirementSource&&{requirementSource:f.requirementSource}),...(f.evidenceState&&{evidenceState:f.evidenceState}),
      ...(f.investigated!==undefined&&{investigated:f.investigated}),
      ...(binding&&{availability:binding.availability,...(binding.rawReadable&&{proofRef:binding.proofRef})})} satisfies HostProofFact;
  });
  const issueRows:HostCoverageIssue[]=requirements?.coverage?requirementFacts.slice().sort((a,b)=>
    Number(b.requirementSource==="user_explicit")-Number(a.requirementSource==="user_explicit")||
    Number(["failed","not_disclosed"].includes(b.state))-Number(["failed","not_disclosed"].includes(a.state))).flatMap(f=>{
      if(!["failed","not_disclosed","unknown","pending"].includes(f.state)&&!(f.state==="observed"&&f.evidenceState!=="linked"))return [];
      const state=f.state==="observed"?"unknown":f.state as HostCoverageIssue["state"];
      // The exact original causal relation is a reason, not a claim of
      // semantic satisfaction. Do not include raw quotes or tool errors.
      const links=(input.reportEvidence?.[f.requirementId]||[]).map(ref=>causalByRef.get(ref));
      const kinds=Object.values(input.reportEvidenceKinds?.[f.requirementId]||{});
      // A historical native observation or actual tool return does not
      // disappear when a tab/file's current state becomes uncertain.
      const historical=kinds.includes("native_observation")||kinds.includes("tool_output");
      const reason:HostCoverageIssue["reason"]=state==="failed"?"condition_mismatch":state==="not_disclosed"?"source_not_disclosed":
        input.reportIssueReasons?.[f.requirementId]==="self_produced"||links.some(c=>c?.selfProduced||c?.relation==="read_after_write")?"self_produced":
        !historical&&links.some(c=>c?.state==="invalidated")?"invalidated":
        f.investigated?"ambiguous_result":"missing_result";
      return [{id:f.id,label:f.label,state,reason}];
    }):[];
  const coverageIssues:HostCoverageIssues|undefined=requirements?.coverage?{total:issueRows.length,items:issueRows.slice(0,COVERAGE_ISSUE_DETAIL_LIMIT),
    omitted:Math.max(0,issueRows.length-COVERAGE_ISSUE_DETAIL_LIMIT),
    ...(requirements.requiredCount>requirementFacts.length&&{unnamedCount:requirements.requiredCount-requirementFacts.length})}:undefined;
  const coverage=coverageIssues&&requirements?.coverage?{...requirements.coverage,issues:{...coverageIssues,items:coverageIssues.items.slice(0,COVERAGE_ISSUE_SUMMARY_LIMIT),
    omitted:coverageIssues.total-Math.min(COVERAGE_ISSUE_SUMMARY_LIMIT,coverageIssues.items.length)}}:undefined;
  const allFacts=[...requirementFacts,...observationFacts], facts=allFacts.slice(0,FACT_LIMIT);
  // Retain all required and all published source identities; omitted diagnostic
  // observations can be inspected in the ordinary historical record.
  const exposed=new Set(facts.flatMap(f=>f.proofRef?[f.proofRef]:[]));
  const savedCausal=new Set(selectCausalBindings([...bindings.values()]).map(b=>b.canonical));
  // Retain existing acceptance capabilities plus a bounded diagnostic index.
  // The extra rows have already passed the same exact host row/source checks
  // above. No extra evidence acquisition; they cannot introduce a raw grant.
  const frozenSources=[...bindings.values()].flatMap(b=>b.required||exposed.has(b.proofRef)?[b]:savedCausal.has(b.canonical)?[{...b,causalOnly:true as const,rawReadable:false}]:[]);
  // Retain small locators for visible, genuinely linked requirements only.
  // Check against the same exact source row already bound above; at most
  // one normalized source read in memory per reference/format, no I/O or model.
  const requirementExcerpts:FrozenRequirementExcerpt[]=[],requirementCitations:FrozenRequirementCitation[]=[],requirementClaims:FrozenRequirementClaim[]=[],normalized=new Map<string,string|undefined>();
  for(const f of facts){
    if(!f.requirementId)continue;
    const b=f.proofRef?frozenSources.find(x=>x.proofRef===f.proofRef&&x.rawReadable&&!x.causalOnly):undefined;
    const kind=b?input.reportEvidenceKinds?.[f.requirementId]?.[b.canonical]:undefined;
    const citation=b&&kind&&citationKinds.has(kind)?{factId:f.id,proofRef:b.proofRef,kind,
      ...(kind==="native_observation"&&input.reportNotDisclosedRefs?.[f.requirementId]?.includes(b.canonical)&&{notDisclosed:true as const}),
      ...(kind==="native_observation"&&{freshness:b.causal?.state==="invalidated"||b.causal?.state==="unknown"?"current_state_unconfirmed" as const:"at_observation" as const})} satisfies FrozenRequirementCitation:undefined;
    if(citation)requirementCitations.push(citation);
    const claim=publishedClaims.get(f.requirementId);
    if(claim){
      // Independent earlier coverage can still be displayed, but may never be
      // attributed to a final statement whose own source was absent/ambiguous.
      const citationState=citation&&b&&!b.negative&&preferredClaimRefs.get(f.requirementId)===b.canonical?citation.kind:"unlinked";
      requirementClaims.push({factId:f.id,...claim,citationState});
    }
    if(!f.proofRef||f.evidenceState!=="linked"&&citation?.kind!=="tool_output")continue;
    const candidate=b&&input.reportExcerpts?.[f.requirementId]?.find(e=>e.ref===b.canonical);
    if(!b||!candidate)continue;
    const m=/^(.+)#([1-9]\d*)$/.exec(b.canonical),row=m&&sourceMap.get(m[1]!)?.rows.find(r=>r.seq===Number(m[2]));
    if(!row||rowDigest(row)!==b.rowDigest)continue;
    const key=b.proofRef+":"+candidate.format;
    if(!normalized.has(key))normalized.set(key,requirementExcerptSource(row,candidate.format));
    const text=exactRequirementExcerpt(normalized.get(key),candidate);
    if(!text||redact.text(text)!==text)continue;
    // A public excerpt is only a verbatim part of the same published body.
    // No raw text is copied into acceptance/task/chat or the snapshot.
    const at=publishedRange(reportBody,text,true),summaryStart=publishedRange(summary,text,true);
    requirementExcerpts.push({factId:f.id,proofRef:f.proofRef,format:candidate.format,start:candidate.start,chars:candidate.chars,digest:candidate.digest,
      ...(at!==undefined&&{bodyStart:at}),...(summaryStart!==undefined&&{summaryStart})});
  }
  // New sidecar only: never add a binding, change its role, or choose which
  // facts survive the original window. Only bounded actual report units.
  const indexed=new Map<"body"|"summary",ReturnType<typeof plainReportStatementUnits>>();
  const displayBody=reportBody?.trim()||"",lead=summary||"";
  const submission=input.reportSubmission||[],hasPremises=submission.length<=FINAL_COVERAGE_LIMIT&&submission.some(link=>link.basedOn?.length);
  const reportOnlyInput=requirements?(input.reportCitations||[]).slice(0,64).filter(c=>reportCitationScopeAllowed(requirements,c.supplementary===true)):[];
  const reportGapInput=requirements&&reportCitationScopeAllowed(requirements,true)?(input.reportCitationGaps||[]).slice(0,FINAL_COVERAGE_LIMIT):[];
  const projectedText=input.reportAssertions?.length||hasPremises||reportOnlyInput.length||reportGapInput.length?sanitizeUserFacingPhaseAuditText([
    lead&&displayBody!==lead&&!displayBody.startsWith(lead+"\n")?lead:"",displayBody].filter(Boolean).join("\n\n")):undefined;
  const projectedUnits=projectedText?plainReportStatementUnits(projectedText):new Map();
  function location(text:string,allowRich=true):ReportLocation|undefined {
    if(!text.trim()||text.length>320||containsSensitiveEnvelope(text)||redact.text(text)!==text)return;
    if(allowRich){const rich=richLocation(text);if(rich)return rich;if(richPotential(text))return;}
    const inBody=reportBody?.includes(text),inSummary=summary?.includes(text),part=inBody?"body":"summary";
    if(inBody&&inSummary&&!reportBody?.startsWith(summary!))return;
    const full=part==="body"?reportBody:summary,start=publishedRange(full,text);
    if(start===undefined)return;
    if(!indexed.has(part))indexed.set(part,full===projectedText?projectedUnits:plainReportStatementUnits(full));
    const unit=exactReportStatementUnit(indexed.get(part)!,start,text);
    if(!unit||!isReportStatementSurface(unit.surface)||allowRich&&unit.surface==="table_cell"&&!standaloneCell(text)||
      reportUnitAt(projectedText,text,projectedUnits)!==unit.surface)return;
    return {part,start,chars:text.length,digest:partialDigest(text),surface:unit.surface};
  }
  const candidates:{fact:HostProofFact;entry:RequirementAssertionInput;loc:ReportLocation}[]=[];
  const displayedFacts=new Set(facts.map(f=>f.id));
  for(const entry of (input.reportAssertions||[]).slice(0,64)){
    const fact=requirementFacts.find(f=>f.requirementId===entry.id),loc=typeof entry.claim==="string"&&location(entry.claim);
    if(!fact||!loc||input.reportClaims?.[entry.id])continue;
    candidates.push({fact,loc,entry});
  }
  const requirementAssertions:FrozenAssertions={items:[],omitted:0},perFact=new Map<string,number>();
  const overlaps=(a:Pick<FrozenRequirementClaim,"part"|"start"|"chars">,b:Pick<FrozenRequirementClaim,"part"|"start"|"chars">)=>
    (a.part===b.part||!!summary&&reportBody?.startsWith(summary))&&a.start<b.start+b.chars&&b.start<a.start+a.chars;
  for(const {fact,loc,entry} of candidates){
    if(candidates.some(c=>c.entry!==entry&&overlaps(c.loc,loc))||requirementClaims.some(c=>overlaps(c,loc)))continue;
    const count=perFact.get(fact.id)||0;
    if(!displayedFacts.has(fact.id)||count>=8||requirementAssertions.items.length>=FACT_LIMIT){requirementAssertions.omitted++;continue;}
    perFact.set(fact.id,count+1);
    const a:FrozenAssertion={factId:fact.id,...loc},ptr=entry.pointer,kind=entry.kind;
    requirementAssertions.items.push(a);
    if(!ptr||(kind!=="native_observation"&&kind!=="tool_output")||input.reportEvidenceKinds?.[entry.id]?.[ptr.ref]!==kind||
      !input.reportEvidence?.[entry.id]?.includes(ptr.ref)||!proofMap.get(ptr.ref)?.ok)continue;
    const eligible=frozenSources.filter(s=>s.canonical===ptr.ref);
    const b=eligible.length===1?eligible[0]:undefined;
    if(!b||b.negative||b.causalOnly||!b.rawReadable||!exposed.has(b.proofRef))continue;
    const source=sourceMap.get(b.session===root.id?"main":b.session),row=source?.rows.find(r=>r.seq===b.seq);
    if(!row||rowDigest(row)!==b.rowDigest)continue;
    const key=b.proofRef+":"+ptr.format;
    if(!normalized.has(key))normalized.set(key,requirementExcerptSource(row,ptr.format));
    const quote=exactRequirementExcerpt(normalized.get(key),ptr);
    if(!quote||redact.text(quote)!==quote||containsSensitiveEnvelope(quote))continue;
    const visibleQuote=location(quote,false);
    const published=visibleQuote&&!candidates.some(c=>c.entry!==entry&&overlaps(c.loc,visibleQuote))&&
      !requirementClaims.some(c=>overlaps(c,visibleQuote))?visibleQuote:undefined;
    a.binding={proofRef:b.proofRef,kind,excerpt:{format:ptr.format,start:ptr.start,chars:ptr.chars,digest:ptr.digest},...(published&&{published})};
  }
  // Author-declared edges can use only the current submission. Claims (also
  // registered aliases) and assertions already came from these same rows.
  // Ignore repeated claim spellings regardless of which ID or ref they used.
  const requirementPremises:FrozenPremiseGroup[]=[];
  if(hasPremises){
    const authored=new Map<string,HostCoverageLink|null>();
    for(const link of submission)if(link.claim)authored.set(link.claim,authored.has(link.claim)?null:link);
    type Statement={key:FrozenStatementKey;direct:boolean};
    const statements=new Map<string,Statement|null>();
    const add=(c:FrozenStatementKey&Pick<ReportLocation,"part"|"start"|"chars">,proofRef?:string)=>{
      const text=(c.part==="body"?reportBody:summary)?.slice(c.start,c.start+c.chars);
      if(!text||!authored.get(text)||!location(text,false))return;
      const bindings=proofRef?frozenSources.filter(b=>b.proofRef===proofRef):[],b=bindings.length===1?bindings[0]:undefined;
      const direct=!!b&&!b.negative&&!b.causalOnly&&b.rawReadable&&exposed.has(b.proofRef)&&b.canonical===authored.get(text)!.ref;
      statements.set(text,statements.has(text)?null:{key:{factId:c.factId,digest:c.digest},direct});
    };
    for(const c of requirementClaims){
      const excerpts=requirementExcerpts.filter(e=>e.factId===c.factId);
      add(c,c.citationState!=="unlinked"&&excerpts.length===1?excerpts[0]!.proofRef:undefined);
    }
    for(const a of requirementAssertions.items)add(a,a.binding?.proofRef);
    for(const [claim,link] of authored){
      const target=statements.get(claim);
      if(!target||!validReportPremises(link?.basedOn))continue;
      const premises=link.basedOn.flatMap(text=>{
        const item=statements.get(text);
        return item?.direct&&!authored.get(text)?.basedOn?[item.key]:[];
      });
      if(premises.length===link.basedOn.length)requirementPremises.push({target:target.key,premises});
    }
  }
  // Selection happens after final grants and requirements are frozen. Never
  // add a reported/required source, resolve aliases, or acquire more data.
  const reportCitations:FrozenReportCitation[]=[];
  const locations=reportOnlyInput.map(entry=>({entry,loc:location(entry.claim)}));
  let reportCitationLocationMisses=0;
  for(const {entry,loc} of locations){
    if(!loc||locations.some(x=>x.entry!==entry&&x.loc&&overlaps(x.loc,loc))||
      entry.supplementary&&(requirementClaims.some(c=>overlaps(c,loc))||requirementAssertions.items.some(c=>overlaps(c,loc)))){reportCitationLocationMisses++;continue;}
    if(reportCitations.length>=FACT_LIMIT)continue;
    const ptr=entry.pointer,receipt=proofMap.get(ptr.ref);
    if(!receipt?.ok||receipt.navigationError!==undefined)continue;
    const [b,duplicate]=frozenSources.filter(s=>s.canonical===ptr.ref);
    if(!b||duplicate||b.negative||b.causalOnly||b.reportOnly||!b.rawReadable||!validProofRef(b.proofRef)||!exposed.has(b.proofRef)||
      b.availability!=="inline"&&b.availability!=="captured"||b.causal?.state==="invalidated"||b.causal?.state==="failure")continue;
    if(entry.supplementary&&!facts.some(f=>f.proofRef===b.proofRef&&f.state!=="failed"))continue;
    const row=sourceMap.get(b.session===root.id?"main":b.session)?.rows.find(r=>r.seq===b.seq);
    // A full archived original must match the model-visible row, not an
    // arbitrary preview of a different payload. No new archive reads.
    if(!row?.text||rowDigest(row)!==b.rowDigest||b.archiveManifestHash&&hash(row.text)!==b.sourceHash)continue;
    const key=b.proofRef+":"+ptr.format;
    if(!normalized.has(key))normalized.set(key,requirementExcerptSource(row,ptr.format));
    const quote=exactRequirementExcerpt(normalized.get(key),ptr);
    if(!quote||redact.text(quote)!==quote||containsSensitiveEnvelope(quote))continue;
    const published=location(quote,false);
    reportCitations.push({...loc,...(entry.supplementary&&{supplementary:true as const}),binding:{proofRef:b.proofRef,kind:entry.kind,
      excerpt:{format:ptr.format,start:ptr.start,chars:ptr.chars,digest:ptr.digest},
      ...(published&&!locations.some(x=>x.entry!==entry&&x.loc&&overlaps(x.loc,published))&&{published})}});
  }
  // A gap may only describe an explicit, unique complete publication unit.
  // A positive source or a registered statement already owns that location;
  // never reclassify it, guess a partial table cell, or disclose a raw ref.
  const reportCitationGaps:FrozenReportCitationGap[]=[];
  const gapLocations=reportGapInput.map(entry=>({entry,loc:location(entry.claim)}));
  for(const {entry,loc} of gapLocations){
    if(!loc||loc.surface==="table_cell"||!isReportCitationGapReason(entry.reason)||
      gapLocations.some(x=>x.entry!==entry&&x.loc&&overlaps(x.loc,loc))||
      requirementClaims.some(x=>overlaps(x,loc))||requirementAssertions.items.some(x=>overlaps(x,loc))||
      reportCitations.some(x=>overlaps(x,loc)))continue;
    reportCitationGaps.push({...loc,reason:entry.reason});
  }
  const result:HostProofSummaryV1={version:1,taskId:task.id,employeeId:root.employeeId,sessionId:root.id,ownerId:root.ownerId,
    creatorId:taskCreator(task,root.ownerId),scopeDigest,frame,generation:cut?.generation,revision:task.revision||0,bodyDigest:input.bodyDigest,
    requirementDigest:requirements?.digest,taskFence:taskFence(task),sources:frozenSources,browserEvalContextPolicy:BROWSER_EVAL_CONTEXT_POLICY,causalTotal:ledger.events.length,...(coverageIssues&&{coverageIssues}),...(requirementExcerpts.length&&{requirementExcerpts}),
    ...(requirementCitations.length&&{requirementCitations}),...(requirementClaims.length&&{requirementClaims}),
    ...(reportCitations.length&&{reportCitations}),...(reportCitationLocationMisses&&{reportCitationLocationMisses}),
    ...(reportCitationGaps.length&&{reportCitationGaps}),
    ...((requirementAssertions.items.length||requirementAssertions.omitted)&&{requirementAssertions}),
    ...(requirementPremises.length&&{requirementPremises}),
    ...(summary&& (requirementClaims.some(c=>c.part==="summary")||requirementExcerpts.some(e=>e.summaryStart!==undefined)||reportCitations.some(a=>a.part==="summary"||a.binding.published?.part==="summary")||requirementAssertions.items.some(a=>a.part==="summary"||a.binding?.published?.part==="summary")||reportCitationGaps.some(g=>g.part==="summary"))&&
      {reportSummary:{chars:summary.length,digest:partialDigest(summary)}}),
    acceptance:{kind:input.disposition,semantic:"not_performed",factsVersion:1,scope:requirements?.scope||"unknown",
      requiredCount:requirements?.requiredCount||0,counts:requirements?.counts||emptyHostRequirementCounts(),...(coverage&&{coverage}),facts,
      omittedCount:allFacts.length-facts.length+omittedObservations,digest:""}};
  result.acceptance.digest=proofSignature(result);
  return await hostProofCurrent(store,result,task,redact,signal)?result:undefined;
}

function exactSourceScope(p:HostProofSummaryV1,b:SourceBinding,root:Session,source:Session,cut:Awaited<ReturnType<typeof retiredContext>>,strict:boolean) {
  return frameLinked(root,source,p.taskId)&&stableScope(source)===b.scope&&(!strict||currentScope(source)===b.currentScope)&&
      !cut?.whole&&cut?.generation===b.generation&&runDigest(source,b.seq)===b.runDigest;
}
function exactSourceRows(b:SourceBinding,row:Message|undefined,author:Message|undefined):row is Message {
  if(!row||excluded(row)||rowDigest(row)!==b.rowDigest)return false;
  if(b.authorSeq!==undefined&&(!author||author.role!=="assistant"||author.error||excluded(author)||
      partialDigest([author.seq,author.at,author.calls])!==b.authorDigest))return false;
  return true;
}
async function sourceRow(store:Store,p:HostProofSummaryV1,b:SourceBinding,root:Session,strict:boolean) {
  const source=await store.session(b.session).catch(()=>undefined),cut=await retiredContext(store,b.session);
  if(!source||!exactSourceScope(p,b,root,source,cut,strict))return;
  // Read the signed call and its receipt at the same database instant.
  // This is a fresh, source-local PK lookup on every guard, not a cache
  // across phases, versions, users, or calls to the commit guard.
  const pair=b.authorSeq===undefined?undefined:await store.messagesBySeqs(b.session,[b.authorSeq,b.seq]);
  const row=pair?pair.find(m=>m.seq===b.seq):await store.message(b.session,b.seq);
  if(!exactSourceRows(b,row,pair?.find(m=>m.seq===b.authorSeq)))return;
  return {source,row};
}

/** Commit guard; unlike a historical reader it checks the live task revision,
 * checkpoint and phase-run fence.  Only required sources need full bytes. */
export async function hostProofCurrent(store:Store,p:HostProofSummaryV1,task:Task,redact:Redactor,signal:AbortSignal) {
  signal.throwIfAborted();
  if(!validHostProofSummary(p)||taskFence(task)!==p.taskFence||task.workSession!==p.sessionId||task.id!==p.taskId||
      await store.object(RETIRED_TASK_HISTORY,p.taskId))return false;
  const root=await store.session(p.sessionId).catch(()=>undefined),cut=await retiredContext(store,p.sessionId);
  if(!root||currentScope(root)!==p.frame.currentScope||cut?.whole||cut?.generation!==p.generation||
      authorizationScope(root,task)!==p.scopeDigest||await store.archiveOwnerId(["employees",p.employeeId])!==p.ownerId)return false;
  for(let index=0;index<p.sources.length;){
    const b=p.sources[index++]!;
    signal.throwIfAborted();
    // Diagnostic-only observations were exact-checked when captured and are
    // immutable point-in-time records, not delivery acceptance capabilities.
    // Losing an optional later row/archive must not introduce a new gate.
    // The global task/frame/owner cut above and every original requirement
    // and published raw-source fence remain unchanged.
    if(b.causalOnly){
      if(b.required||b.rawReadable||p.acceptance.facts.some(f=>f.proofRef===b.proofRef))return false;
      continue;
    }
    if(b.reportOnly){
      if(b.required)return false;
      continue;
    }
    // Ordinary exact receipt bindings from one source can be checked at a
    // single read instant, including their frame and retirement cut. Never
    // cache between guards: the final commit still reads current DB state.
    // Bound each batch independently of total history or delivery size.
    if(!b.archiveManifestHash){
      const batch=[b];
      while(index<p.sources.length&&batch.length<32){
        const next=p.sources[index]!;
        if(next.session!==b.session||next.causalOnly||next.reportOnly||next.archiveManifestHash)break;
        batch.push(next);index++;
      }
      const snapshot=await currentReceiptSnapshot(store,b.session,batch.flatMap(c=>c.authorSeq===undefined?[c.seq]:[c.seq,c.authorSeq]));
      signal.throwIfAborted();
      if(!snapshot)return false;
      for(const item of batch){
        const row=snapshot.rows.get(item.seq),author=item.authorSeq===undefined?undefined:snapshot.rows.get(item.authorSeq);
        if(!exactSourceScope(p,item,root,snapshot.source,snapshot.cut,true)||!exactSourceRows(item,row,author))return false;
        if(item.required&&(item.negative||!usable(item.availability)||redact.text(row.text||"")!==(row.text||"")))return false;
      }
      continue;
    }
    // Archives may read bytes and independently recheck the live source.
    // Keep those stronger per-binding checks and their original ordering.
    const actual=await sourceRow(store,p,b,root,true);if(!actual)return false;
    const {source,row}=actual;
    if(b.required&&b.negative)return false;
    if(b.archiveManifestHash){
      try{
        const archive=await (isCounterEvidenceReceipt(row)?openCounterEvidence:openReviewEvidence)(store,source,row,signal);
        if(!archive||archive.manifestHash!==b.archiveManifestHash||archive.digest!==b.sourceHash)return false;
        if(b.required&&!await archive.verifyAll(redact.values.size?redact:undefined))return false;
      }catch{signal.throwIfAborted();return false;}
    }
    if(b.required&&(!usable(b.availability)||redact.text(row.text||"")!==(row.text||"")))return false;
  }
  // The final asynchronous read/verification may itself overlap cancellation.
  signal.throwIfAborted();
  return true;
}

/** Current credentials are only used as an in-memory rejection guard.  On
 * failure/missing keys do not reveal an allegedly original slice. */
async function readGuard(store:Store,p:HostProofSummaryV1,source:Session,redact?:Redactor) {
  const guard=new Redactor();for(const v of redact?.values||[])guard.add(v);
  const ids=await store.proofVaultCallIds([p.sessionId,source.id]);
  if(ids.size){
    const vault=new Vault(store).scoped(p.employeeId,async()=>p.ownerId);
    const values=await vault.redactionContents(ids);if(values.length!==ids.size)return;
    for(const value of values){guard.add(value);for(const c of credentialValues(value))guard.add(c);}
  }
  // A JSON-escaped secret may be invisible to literal substitution.
  for(const v of [...guard.values])guard.add(JSON.stringify(v).slice(1,-1));
  return guard;
}

/** Only a frozen version manifest may supply a proof token; never a path or
 * arbitrary session selector.  Caller must provide live task/version ACL. */
export async function readHostProofSlice(store:Store,p:HostProofSummaryV1,task:Task,proofRef:string,offset:number,
  viewerId:string,authorize:()=>Promise<boolean>,redact?:Redactor,signal:AbortSignal=new AbortController().signal,sourceRedactor?:(sessionId:string)=>Redactor|undefined):Promise<HostProofPage|undefined>{
  signal.throwIfAborted();
  if(!validHostProofSummary(p)||!validProofRef(proofRef)||!Number.isSafeInteger(offset)||offset<0||!viewerId||
      task.novaVerify||task.id!==p.taskId||!await authorize()||await store.object(RETIRED_TASK_HISTORY,p.taskId))return;
  const b=p.sources.find(s=>s.proofRef===proofRef&&s.rawReadable&&!s.causalOnly);
  if(!b||!p.acceptance.facts.some(f=>f.proofRef===proofRef))return;
  const root=await store.session(p.sessionId).catch(()=>undefined),cut=await retiredContext(store,p.sessionId);
  if(!root||stableScope(root)!==p.frame.scope||cut?.whole||cut?.generation!==p.generation||
      authorizationScope(root,task)!==p.scopeDigest||await store.archiveOwnerId(["employees",p.employeeId])!==p.ownerId)return;
  // A shared viewer may see the version facts without obtaining another
  // member's raw work session. Only the original requestor, with live
  // authority for this exact audience-scoped session can request its raw slice.
  const access=async()=>viewerId===p.creatorId&&(viewerId===p.ownerId||
    !!task.group && (root.taskGroupId===task.group.groupId||root.groupId===task.group.groupId)||
    root.botUserId===viewerId&&!!(await getShare(store,{id:p.employeeId,ownerId:p.ownerId}))?.members.some(m=>m.userId===viewerId&&m.access==="use"));
  if(!await access())return;
  const actual=await sourceRow(store,p,b,root,false);if(!actual)return {unavailable:"archive_unavailable"};
  const {source,row}=actual;let page:HostProofPage|undefined;
  const liveRedact=()=>{
    const combined=new Redactor();
    for(const r of [redact,sourceRedactor?.(p.sessionId),sourceRedactor?.(source.id)])for(const v of r?.values||[])combined.add(v);
    return combined;
  };
  const redactionEpoch=partialDigest([...liveRedact().values].sort());
  try{
    let guard=await readGuard(store,p,source,liveRedact());if(!guard)return {unavailable:"sensitive_omitted"};
    const assertions=offset===0&&Array.isArray(p.requirementAssertions?.items)&&p.requirementAssertions.items.length<=FACT_LIMIT?
      p.requirementAssertions.items.filter(c=>c.binding?.proofRef===proofRef):[];
    let originalForAssertions=true;
    if(b.archiveManifestHash){
      const archive=await (isCounterEvidenceReceipt(row)?openCounterEvidence:openReviewEvidence)(store,source,row,signal);
      if(!archive||archive.digest!==b.sourceHash||archive.manifestHash!==b.archiveManifestHash)return {unavailable:"archive_unavailable"};
      if(offset>=archive.chars)return;
      if(guard.values.size&&!await archive.verifyAll(guard))return {unavailable:"sensitive_omitted"};
      const result=await archive.read(offset,PAGE_SIZE);
      page={...result,sourceHash:b.sourceHash,sourceChars:archive.chars,sourceCoverage:archive.partial?"host_received_partial":"host_received_complete"};
      guard=await readGuard(store,p,source,liveRedact());
      if(!guard||guard.values.size&&!await archive.verifyAll(guard)||!await archive.current(true))return {unavailable:"sensitive_omitted"};
      // Frozen offsets describe the stored row. A compacted preview cannot
      // supply a quote for a different original. Check any out-of-page bytes
      // used by an assertion against the complete archive before releasing it.
      originalForAssertions=assertions.length>0&&!archive.partial&&hash(row.text||"")===b.sourceHash;
      if(originalForAssertions&&result.next!==undefined&&!guard.values.size){
        originalForAssertions=await archive.verifyAll().catch(()=>false);
        signal.throwIfAborted();
      }
    }else{
      const raw=row.text||"";
      if(hash(raw)!==b.sourceHash||!usable(b.availability)||isLegacyEvidencePreview(raw))return {unavailable:"not_captured"};
      if(containsSensitiveEnvelope(raw)||guard.text(raw)!==raw)return {unavailable:"sensitive_omitted"};
      if(offset>=raw.length)return;
      let start=offset,end=Math.min(raw.length,start+PAGE_SIZE);
      if(start>0&&/[\uDC00-\uDFFF]/.test(raw[start]!))start--;
      if(end<raw.length&&/[\uD800-\uDBFF]/.test(raw[end-1]!))end--;
      const result=raw.slice(start,end);page={start,result,...(end<raw.length&&{next:end}),rangeHash:hash(result),sourceHash:b.sourceHash,sourceChars:raw.length};
    }
    if(!page||!("result" in page)||containsSensitiveEnvelope(page.result)||guard.text(page.result)!==page.result)return {unavailable:"sensitive_omitted"};
    if(offset===0&&(p.requirementExcerpts?.length||assertions.length)){
      const requirements=p.acceptance.facts.filter(f=>f.requirementId);
      const visible=new Set(requirements.filter(f=>f.proofRef===proofRef).map(f=>f.id));
      const normalized=new Map<string,string|undefined>();
      const readExcerpt=(e:Omit<RequirementExcerptPointer,"ref">)=>{
        if(!normalized.has(e.format))normalized.set(e.format,requirementExcerptSource(row,e.format));
        const text=exactRequirementExcerpt(normalized.get(e.format),e);
        return text&&guard.text(text)===text?text:undefined;
      };
      const seen=new Set<string>(),requirementExcerpts:{factId:string;text:string}[]=[];
      for(const e of (p.requirementExcerpts||[]).slice(0,FACT_LIMIT)){
        if(!visible.has(e.factId)||e.proofRef!==proofRef||seen.has(e.factId))continue;
        seen.add(e.factId);
        const text=readExcerpt(e);
        if(text)requirementExcerpts.push({factId:e.factId,text});
      }
      if(requirementExcerpts.length)page={...page,requirementExcerpts};
      const assertionExcerpts:AssertionExcerpt[]=[],grant=new Set([proofRef]);
      for(const c of originalForAssertions?assertions:[]){
        if(!requirements.some(f=>f.id===c.factId))continue;
        const binding=exactAssertionBinding(p,c,grant);
        if(!binding||binding.source!==b)continue;
        const text=readExcerpt(binding.link.excerpt);
        if(text)assertionExcerpts.push({factId:c.factId,claimId:assertionClaimId(p,c),text});
      }
      if(assertionExcerpts.length)page={...page,assertionExcerpts};
    }
    // Only under the existing per-receipt creator/read/redaction guards.
    // Shared version projections include only text already published there.
    if(offset===0&&p.reportCitations&&"result" in page){
      const excerpts:{claimId:string;text:string}[]=[],texts=new Map<string,string|undefined>();
      for(const {claimId,link} of frozenReportLinks(p)||[]){
        if(link.proofRef!==proofRef)continue;
        const ptr=link.excerpt;
        if(!texts.has(ptr.format))texts.set(ptr.format,requirementExcerptSource(row,ptr.format));
        const text=exactRequirementExcerpt(texts.get(ptr.format),ptr);
        if(text&&guard.text(text)===text&&!containsSensitiveEnvelope(text))excerpts.push({claimId,text});
      }
      if(excerpts.length)page={...page,reportCitationExcerpts:excerpts};
    }
  }catch{signal.throwIfAborted();return {unavailable:"archive_unavailable"};}
  if(!await authorize()||!await access()||await store.object(RETIRED_TASK_HISTORY,p.taskId)||
     !await sourceRow(store,p,b,root,false))return;
  const live=await store.session(p.sessionId).catch(()=>undefined),latestCut=await retiredContext(store,p.sessionId);
  if(!live||stableScope(live)!==p.frame.scope||latestCut?.whole||latestCut?.generation!==p.generation||
      await store.archiveOwnerId(["employees",p.employeeId])!==p.ownerId)return;
  if(redactionEpoch!==partialDigest([...liveRedact().values].sort()))return {unavailable:"sensitive_omitted"};
  return page;
}


/** Inspect only complete, individually readable inline receipts. Never
 * infer an association from a preview, a redacted result or an archive. */
async function diagnosticRow(store:Store,p:HostProofSummaryV1,task:Task,root:Session,viewerId:string,b:SourceBinding,
  authorize:()=>Promise<boolean>,sourceRedactor?: (sessionId:string)=>Redactor|undefined){
  if(!b.rawReadable||b.causalOnly||b.negative)return;
  const actual=await sourceRow(store,p,b,root,true);
  if(!actual)return;
  // Deliberately support only exact complete inline bodies; an archive may
  // differ from the originally passed receipt.text used by citation matching.
  if(!actual.row.text||actual.row.text.length>PAGE_SIZE||b.archiveManifestHash)return;
  const redactionFence=()=>partialDigest([p.sessionId,actual.source.id].map(id=>[...sourceRedactor?.(id)?.values||[]].sort()));
  const before=redactionFence();
  const page=await readHostProofSlice(store,p,task,b.proofRef,0,viewerId,authorize,
    sourceRedactor?.(p.sessionId),undefined,sourceRedactor);
  if(!page||!("result" in page)||page.next!==undefined||page.sourceCoverage==="host_received_partial"||
    page.sourceChars!==actual.row.text.length||page.result!==actual.row.text||
    !await sourceRow(store,p,b,root,true)||!await authorize()||redactionFence()!==before)return;
  return actual.row;
}

/** The batch hint is optional owner-only troubleshooting. It cannot change
 * acceptance or grant a raw source. Require every call in the exact saved
 * main read batch to be present and authorized before claiming uniqueness. */
export async function diagnoseFrozenCitation(store:Store,p:HostProofSummaryV1,task:Task,
  root:Session,viewerId:string,ref:string,evidence:string,authorize:()=>Promise<boolean>,sourceRedactor?:(sessionId:string)=>Redactor|undefined){
  const unavailable={sourceStatus:"source_unavailable" as const};
  if(viewerId!==p.creatorId||viewerId!==p.ownerId||p.sessionId!==root.id||
    currentScope(root)!==p.frame.currentScope||!validHostProofSummary(p))return unavailable;
  const b=p.sources.find(s=>s.canonical===ref&&s.rawReadable&&!s.causalOnly&&!s.negative);
  if(!b)return {sourceStatus:"source_not_bound" as const};
  const row=await diagnosticRow(store,p,task,root,viewerId,b,authorize,sourceRedactor);
  if(!row)return unavailable;
  if(row.name==="browser_eval"){
    if(p.browserEvalContextPolicy!==undefined&&p.browserEvalContextPolicy!==BROWSER_EVAL_CONTEXT_POLICY)return unavailable;
    return {sourceStatus:browserEvalQuoteStatus(row,evidence,p.browserEvalContextPolicy??"complete_value_2k")};
  }
  if(row.name!=="read"||b.session!==root.id||!b.authorSeq)return {sourceStatus:"source_not_supported" as const};
  if(evidence.length<3||evidence.length>2048||containsSensitiveEnvelope(evidence))return {sourceStatus:"quote_outside_limits" as const};
  const body=requirementExcerptSource(row,"read");
  if(!body)return unavailable;
  const at=body.indexOf(evidence);
  if(at>=0)return {sourceStatus:body.indexOf(evidence,at+1)>=0?"quote_repeated" as const:"literal_in_read" as const};
  const absent={sourceStatus:"quote_absent" as const};
  const author=await store.message(root.id,b.authorSeq),calls=author?.calls;
  if(!calls||calls.length<2||calls.length>8||calls.some(c=>c.name!=="read"))return absent;
  const batch=p.sources.filter(s=>s.session===root.id&&s.authorSeq===b.authorSeq&&s.authorDigest===b.authorDigest);
  const ids=new Set(calls.map(c=>c.id));
  if(batch.length!==calls.length||ids.size!==calls.length)return absent;
  const fence=()=>partialDigest([...(sourceRedactor?.(root.id)?.values||[])].sort());
  const before=fence();
  let match:string|undefined,repeated=false;
  for(const candidate of batch){
    const current=candidate===b?row:await diagnosticRow(store,p,task,root,viewerId,candidate,authorize,sourceRedactor);
    if(!current?.callId||!ids.delete(current.callId)||candidate.canonical!=="main#"+candidate.seq)return absent;
    const text=requirementExcerptSource(current,"read");
    if(!text)return absent;
    const index=text.indexOf(evidence);
    if(index<0)continue;
    if(match||text.indexOf(evidence,index+1)>=0)repeated=true;
    match=candidate.canonical;
  }
  for(const candidate of batch)if(!await sourceRow(store,p,candidate,root,true))return unavailable;
  if(!await authorize()||before!==fence())return unavailable;
  if(repeated)return {sourceStatus:"batch_quote_ambiguous" as const};
  return match?{sourceStatus:"batch_quote_unique" as const,suggestedRef:match}:absent;
}

export async function diagnoseFrozenBrowserEvalQuote(store:Store,p:HostProofSummaryV1,task:Task,
  root:Session,viewerId:string,ref:string,evidence:string,authorize:()=>Promise<boolean>,sourceRedactor?:(sessionId:string)=>Redactor|undefined){
  return (await diagnoseFrozenCitation(store,p,task,root,viewerId,ref,evidence,authorize,sourceRedactor)).sourceStatus;
}
