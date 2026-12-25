import { verificationVideoAnchors } from "../../shared/verification-media";
import type { Task } from './employee';
import type { Message, AdaptiveReviewCallBinding } from './store';
import type { DeliveryReviewMode, DeliveryReviewStatus } from '../../shared/delivery-review-mode';
import { partialDigest } from './partial-delivery';
import { parseTree } from 'jsonc-parser';
import { isWorkReceipt, type DeliveryReview } from './delivery-review';

/** No learned classification or model-authored confidence: unknowns stay on the normal gate. */
export type AdaptiveReviewDecision = { route: 'strict' | 'deferred' | 'host'; reasons: string[]; status?: DeliveryReviewStatus };
export type AdaptiveProposal = { summary: string; body: string; evidence: string; files: unknown[]; caveats?: string[]; waived: string[]; waivedStages?: string[]; prospectivePartial?: true; memoryCandidates?: unknown[] };
export const ADAPTIVE_REVIEW_KIND='adaptive-delivery-review';
export type PendingReviewPointer = {id:string; versionId:string; ownerId:string; revision:number; cycle:number; sessionId:string; lease?:{token:string; until:number}};
export type PendingDeliveryReview = {
  id: string; ownerId: string; employeeId: string; taskId: string; sessionId: string; revision: number; cycle: number;
  versionId: string; fence: string; authorCall: AdaptiveReviewCallBinding; proposalHash: string; proposal: Parameters<DeliveryReview['check']>[2]; rendered: string;
  summary: string; completion: string; deliverable: string; refs: number[]; review?: Record<string, unknown>[];
};

const blocked = (t: Task, p: AdaptiveProposal) => t.workKind === 'coding' || !!t.novaVerify || !!t.novaTaken ||
  !!t.pendingActionApproval || !!t.pendingGitDivergence || !!Object.keys(t.blockedActions || {}).length ||
  !!t.approvedPartial || !!t.hadApprovedPartial || !!t.approvedActions?.length || !!t.deliveryObjection || !!t.reviewFailures ||
  !!t.supplementPending || !!t.lastSupplement || !!t.owner?.token || !!t.silent || !!t.attachments?.images?.length ||
  !!t.attachments?.files?.length || !!p.files.length || !!p.waived.length || !!p.waivedStages?.length ||
  !!p.prospectivePartial || !!p.caveats?.length || !!p.memoryCandidates?.length;

// These are host tools whose bounded output is a read observation. Nothing else (especially generic
// shell/MCP/agent calls, browser actions, vault reads, and prompts) qualifies as safe for deferred review.
const quiet = new Set(['task_progress','task_complete','task_brief','context_budget','acp_status']);
const readTools = new Set(['read','glob','grep','ls','list_files']);
function parseUniqueObject(text:string) {
  const errors:import('jsonc-parser').ParseError[]=[];
  const node=parseTree(text,errors,{disallowComments:true,allowTrailingComma:false});
  if(errors.length||node?.type!=='object')return;
  const keys=node.children?.map(p=>p.children?.[0]?.value)||[];
  return keys.length===new Set(keys).size?node:undefined;
}
const inFrame = (task: Task, rows: readonly Readonly<Message>[]) => rows.filter(r => (r.seq || 0) > (task.cycleBoundarySeq || 0));
function observations(task: Task, rows: readonly Readonly<Message>[]) {
  const calls = new Map<string, NonNullable<Message['calls']>[number]>();
  const results: Readonly<Message>[] = [];
  for (const r of inFrame(task,rows)) {
    // Compressed or private historical material cannot establish either a no-effect task or new facts.
    if (r.phaseWork || r.phaseObservation || r.commandReceipt || r.skillReplayHash || r.privateResultRef || r.historicalRead || r.retiredContextReceipt || r.images?.length || r.files?.length || r.codingGate) return;
    for (const c of r.calls || []) {
      if (quiet.has(c.name)) continue;
      if (!readTools.has(c.name) || calls.has(c.id)) return;
      if (c.name === 'read' && (typeof c.arguments?.path !== 'string' || /^(?:sqlite:|https?:|\/api\/|~)/i.test(c.arguments.path))) return;
      calls.set(c.id,c);
    }
    if (r.role === 'tool' && !quiet.has(r.name || '')) {
      const c = r.callId && calls.get(r.callId);
      if (!c || c.name !== r.name || !isWorkReceipt(r)) return;
      results.push(r);
    }
  }
  if ([...calls.keys()].some(callId => results.filter(r=>r.callId===callId).length !== 1)) return;
  return {calls, results};
}

/** Explicit user-authored data contract for fixed report templates. The main model cannot elect it.
 * `VEGA_REPORT_V1 {"path":"metrics.json","fields":["count","latency_ms"]}`
 * One complete JSON receipt, exact object and requested fields, no derived assertions. Generic shell
 * success or mentioning a field in a receipt never passes. Missing/oversized/truncated/conflicting evidence escalates. */
export function typedReceiptReport(userText: string, task: Task, rows: readonly Readonly<Message>[]) {
  if (!userText.startsWith('VEGA_REPORT_V1 ') || userText !== task.text.trim()) return;
  let spec: any;
  const specText=userText.slice('VEGA_REPORT_V1 '.length);
  if(!parseUniqueObject(specText))return;
  try { spec=JSON.parse(specText); } catch { return; }
  if (!spec || Object.keys(spec).sort().join(',')!=='fields,path' || typeof spec.path!=='string' ||
      !/^[\p{L}\p{N}_.\/-]{1,200}\.json$/u.test(spec.path) || spec.path.split('/').some((p:string,i:number)=>p==='..'||(!p&&i!==0)) ||
      !Array.isArray(spec.fields) || !spec.fields.length || spec.fields.length>24 ||
      !spec.fields.every((x:unknown)=>typeof x==='string' && /^[\p{L}\p{N}_-]{1,64}$/u.test(x)) || new Set(spec.fields).size!==spec.fields.length) return;
  const observed=observations(task,rows);
  if (!observed || observed.calls.size!==1 || observed.results.length!==1) return;
  const receipt=observed.results[0], call=observed.calls.get(receipt.callId!)!;
  if (call.name!=='read' || call.arguments.path!==spec.path || Object.keys(call.arguments).some(k=>k!=='path') || !receipt.seq || !receipt.text) return;
  const lines=receipt.text.split('\n');
  if (receipt.text.length>48000 || !lines.every((line,i)=>line.startsWith(`${i+1}|`))) return;
  let data: any;
  const raw=lines.map((line,i)=>line.slice(String(i+1).length+1)).join('\n');
  const objectNode=parseUniqueObject(raw);
  if(!objectNode)return;
  try { data=JSON.parse(raw); } catch { return; }
  if (!data || Array.isArray(data) || typeof data!=='object' || Object.keys(data).length!==spec.fields.length ||
      spec.fields.some((key:string)=>!Object.hasOwn(data,key) || !(typeof data[key]==='number' && Number.isFinite(data[key]) || typeof data[key]==='boolean' || data[key]===null || typeof data[key]==='string' && data[key].length<=240 && !/[\r\n<>]/.test(data[key])))) return;
  // A number must render exactly as the source token, not as a rounded JS Number.
  // Reject non-canonical spellings, underflow/overflow, negative zero and unsafe
  // integers instead of letting a normalized or lossy value masquerade as proof.
  // No numerical derivation is authorized by this report contract.
  for(const property of objectNode.children||[]) {
    const [key,node]=property.children||[];
    if(!key || !node)return;
    if(node.type==='number') {
      const value=data[key.value];
      if(typeof value!=='number' || !Number.isFinite(value) || Object.is(value,-0) ||
        Number.isInteger(value) && !Number.isSafeInteger(value) ||
        raw.slice(node.offset,node.offset+node.length)!==JSON.stringify(value))return;
    }
  }
  return { text: spec.fields.map((key:string)=>`${key}: ${JSON.stringify(data[key])}`).join('\n'), evidence: `main#${receipt.seq}` };
}

/** Positive, deliberately narrow user intents. An arbitrary title/subject or
 * referenced material can hide consequential advice; "private draft" is not
 * evidence that it is low risk. Unknown scope remains on the strict path. */
const explicitFiction = /^(?:请)?(?:写|创作|生成)(?:一段|一篇|一首|一个|一则)(?:纯虚构|完全虚构|虚构)(?:故事|诗歌|童话|小说|对话|段子)[。！!]?$/u;
const explicitDraft = /^(?:请)?(?:撰写|写|生成)(?:一份|一篇|一段|一个)?(?:仅供我自己参考|仅供我阅读|仅供我本人阅读|仅供内部讨论|仅供讨论|仅供参考)(?:的)?(?:草稿|初稿|本地文本草稿|文字改写草稿)[。！!]?$/u;
export function classifyAdaptiveReview(input: {mode:DeliveryReviewMode; task:Task; proposal:AdaptiveProposal; rows:readonly Readonly<Message>[]; userText?:string; privateOwner:boolean; codingDesign:boolean; canDefer:boolean; preview?:boolean; priorRisk?:boolean}): AdaptiveReviewDecision {
  const {mode,task,proposal,rows,userText,privateOwner}=input;
  if (mode==='off') return {route:'host',status:'skipped_by_setting',reasons:['manual_off']};
  const strict=(reason:string):AdaptiveReviewDecision=>({route:'strict',reasons:[reason]});
  if (mode==='strict') return strict('required_review');
  // Even if a producer has not materialized attachment bytes yet, a video
  // anchor is not a plain-text draft. Keep adaptive AUTO on synchronous review.
  // Manual OFF still runs the host's existing provenance/file preflight.
  if (verificationVideoAnchors([proposal.summary,proposal.body].filter(Boolean).join("\n")).length) return strict('required_review');
  if (blocked(task,proposal) || input.codingDesign || input.preview || input.priorRisk || !userText || !privateOwner || /决策|要不要|是否应|验收|证明|审批|授权|发布|提交|买入|卖出|付款|执行|安全|合规|诊断|风险|\b(?:approve|verify|submit|publish|recommend|decide|execute|diagnose|authorize)\b/iu.test(userText+"\n"+task.text)) return strict(task.deliveryObjection?'prior_objection':'required_review');
  const observed=observations(task,rows);
  if (!observed) return strict('unknown_evidence');
  const report=typedReceiptReport(userText,task,rows);
  if (report && (proposal.body===report.text && (!proposal.summary || proposal.summary===report.text) || !proposal.body && proposal.summary===report.text) && proposal.evidence===report.evidence)
    return {route:'host',status:'program_validated',reasons:['program_proof']};
  const exactLocalTextIntent=userText.trim()===task.text.trim()&&!observed.calls.size&&
    !task.schedule&&!task.scheduleTemplateId&&!task.spawnedFromScheduleTemplateId&&(proposal.body||proposal.summary).trim();
  if (exactLocalTextIntent && explicitFiction.test(userText.trim())) return {route:'host',status:'skipped_low_risk',reasons:['low_risk_text']};
  if (input.canDefer && exactLocalTextIntent && explicitDraft.test(userText.trim())) return {route:'deferred',reasons:['private_provisional']};
  return strict('unknown_evidence');
}
export function frozenProposalHash(p: Pick<PendingDeliveryReview,'proposal'|'rendered'|'summary'|'completion'|'deliverable'|'refs'|'review'|'authorCall'>) {
  return partialDigest([p.proposal,p.rendered,p.summary,p.completion,p.deliverable,p.refs,p.review,p.authorCall]);
}
