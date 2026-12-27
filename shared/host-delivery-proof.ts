/** Facts recorded from host observations, not a model verdict.  This is the
 * audience-facing DTO; never embed raw tool/session/credential metadata here. */
export type HostRequirementState = "pending" | "observed" | "condition_met" | "failed" | "unknown" | "waived" | "not_disclosed";
export type HostProofAvailability = "captured" | "captured_partial" | "inline" | "preview_only" | "sensitive_omitted" | "archive_unavailable";
export type HostProofFact = {
  id: string;
  label: string;
  state: HostRequirementState;
  /** Opaque, version-scoped reference, never a raw session/seq or a path. */
  proofRef?: string;
  requirementId?: string;
  /** An explicit user source is not the same as a model-authored registration. */
  requirementSource?: "user_explicit" | "model_registered";
  evidenceState?: "linked" | "unconfirmed" | "none";
  investigated?: boolean;
  availability?: HostProofAvailability;
};
/** Optional compact final evidence association. Host checks provenance and
 * exact returned excerpt; the model's interpretation is never a verdict. */
export type HostCoverageLink = {
  id: string;
  /** Exact paired receipt reference and excerpt; optional for claim-only. */
  ref?: string;
  evidence?: string;
  /** Verbatim statement from this completion's published summary or body. */
  claim?: string;
  /** Other verbatim submitted claims explicitly used as premises. Display only. */
  basedOn?: string[];
  requirementQuote?: string;
  outcome?: "observed" | "unconfirmed" | "not_disclosed";
};
/** Only actual requirement-level unresolved items, never execution noise. */
export type HostCoverageIssue = {
  id:string;
  label:string;
  state:"failed"|"not_disclosed"|"unknown"|"pending";
  reason:"missing_result"|"ambiguous_result"|"invalidated"|"self_produced"|"condition_mismatch"|"source_not_disclosed";
};
export type HostCoverageIssues = {
  total:number;
  items:HostCoverageIssue[];
  omitted:number;
  /** Explicit required count without named objects; do not invent labels. */
  unnamedCount?:number;
};
/** Two independent ratios, using only the saved, host-checked denominator.
 * Null/zero is not 100%; registered describes the registered scope only. */
export type HostCoverageMetrics = {
  version: 1;
  denominator: number | null;
  /** Mechanical, eligible result evidence for new metrics; older snapshots
   * without sourceAssociationCount retain their historical meaning. Never
   * infer open-topic semantic coverage from this number. */
  evidenceCount: number;
  /** Actual original/native source associations, not semantic coverage. */
  sourceAssociationCount?:number;
  /** Exact linked tool execution output (e.g. JS), not source truth. May
   * overlap a native association on the same requirement; never sum them. */
  toolOutputAssociationCount?:number;
  /** Deterministically satisfied explicit conditions only. */
  programVerifiedCount: number;
  investigatedCount: number;
  notDisclosedCount: number;
  /** Bounded communication summary. Full items live in exact version detail. */
  issues?: HostCoverageIssues;
};
export type HostRequirementSummary = {
  scope: "closed" | "registered" | "unknown";
  /** Number of host-registered required items, not an inferred universe. */
  requiredCount: number;
  counts: Record<HostRequirementState, number>;
  coverage?: HostCoverageMetrics;
  facts: HostProofFact[];
  revision: number;
  digest: string;
};
export type HostAcceptance = {
  kind: "host_checked" | "host_partial" | "host_gaps";
  semantic: "not_performed";
  factsVersion: 1;
  scope: HostRequirementSummary["scope"];
  requiredCount: number;
  counts: Record<HostRequirementState, number>;
  coverage?: HostCoverageMetrics;
  facts: HostProofFact[];
  omittedCount: number;
  digest: string;
};
export function emptyHostRequirementCounts(): Record<HostRequirementState, number> {
  return {pending:0, observed:0, condition_met:0, failed:0, unknown:0, waived:0, not_disclosed:0};
}

/** Read-only, selected delivery-version detail. Never attach to task/chat list
 * projections: this is an index of saved observations, not semantic proof. */
/** Exact-version-only safe source description. Evidence text here is
 * already present verbatim in that version's frozen report body, never
 * privately retrieved raw receipt text. */
export type HostCitationState = "tool_output"|"native_observation"|"typed_condition"|"typed_mismatch";
export type HostRequirementSource = {
  factId:string;source:"main"|"expert";label:string;hasExcerpt?:true;evidenceText?:string;
  /** An actual tool output is not necessarily independent source truth. */
  citationState?:HostCitationState;
  /** The selected native receipt explicitly declares non-disclosure for this item. */
  notDisclosed?:true;
  /** A point-in-time record survives; its current state may not be established. */
  freshness?:"at_observation"|"current_state_unconfirmed";
};
/** The author's exact already-published claim, not a program verdict.
 * A citation is shown only if explicitly paired with this same statement. */
export type HostReportPremise = {factId:string;claimId?:string};
export type HostRequirementClaim = {factId:string;text:string;surface?:ReportStatementSurface;raw?:string;inlineOmitted?:true;basedOn?:HostReportPremise[];citationState:"unlinked"|HostCitationState};
/** Exact complete visible publication unit, never a coverage or evidence grade. */
export type ReportStatementSurface="line"|"table_cell"|"list_item"|"rich_line"|"rich_list_item"|"table_row";
export function isRichReportStatementSurface(s:unknown):s is "rich_line"|"rich_list_item"|"table_row" {
  return s==="rich_line"||s==="rich_list_item"||s==="table_row";
}
export function isReportStatementSurface(s:unknown):s is ReportStatementSurface {
  return s==="line"||s==="table_cell"||s==="list_item"||isRichReportStatementSurface(s);
}
export type HostRequirementAssertion={factId:string;claimId:string;text:string;surface:ReportStatementSurface;raw?:string;citationState:"unlinked"|"native_observation"|"tool_output";
  basedOn?:HostReportPremise[];proofRef?:string;evidenceText?:string;freshness?:"at_observation"|"current_state_unconfirmed"};
/** Report-only provenance; the signed supplementary marker permits an extra
 * publication citation independently of fixed requirement coverage. */
export type HostReportCitation=Omit<HostRequirementAssertion,"factId"|"citationState"|"proofRef"|"basedOn">&{
  citationState:"native_observation"|"tool_output";proofRef:string;supplementary?:true};
/** Optional, exact publication statements without a frozen source. No raw
 * reference, coverage fact, semantic verdict, or evidence capability. */
export const reportCitationGapLabels={
  no_source:"本版没有提供可核对的直接出处。",
  unmatched:"未能在本版关联到可追溯的原始依据。",
  ambiguous:"提交的引用对应关系不唯一，未显示出处。",
  not_confirmed:"报告本身标为未确认或未披露，尚无可靠依据。",
} as const;
export type HostReportCitationGapReason=keyof typeof reportCitationGapLabels;
export type HostReportCitationGap={claimId:string;text:string;surface:ReportStatementSurface;raw?:string;reason:HostReportCitationGapReason};
export function isReportCitationGapReason(value:unknown):value is HostReportCitationGapReason {
  return typeof value==="string"&&Object.hasOwn(reportCitationGapLabels,value);
}
export function validReportCitationGap(gap:unknown):gap is HostReportCitationGap {
  if(!gap||typeof gap!=="object")return false;
  const g=gap as HostReportCitationGap;
  return typeof g.claimId==="string"&&/^g-[a-f0-9]{64}$/.test(g.claimId)&&typeof g.text==="string"&&!!g.text.trim()&&g.text.length<=320&&
    isReportStatementSurface(g.surface)&&g.surface!=="table_cell"&&isReportCitationGapReason(g.reason)&&
    (!isRichReportStatementSurface(g.surface)||typeof g.raw==="string"&&g.raw.length<=320)&&
    !("proofRef" in g)&&!("ref" in g)&&!("evidenceText" in g);
}
/** Legacy unknown-scope snapshots remain unchanged. Extra registered-report
 * citations must bear the new signed marker and still have a real grant. */
export function reportCitationScopeAllowed(a:Pick<HostAcceptance,"scope"|"requiredCount"|"coverage">,supplementary=false){
  return a.scope==="unknown"&&a.requiredCount===0&&a.coverage?.denominator===null||
    supplementary&&(a.scope==="closed"||a.scope==="registered")&&a.requiredCount>0;
}
export function reportCitationSourceAllowed(a:HostAcceptance,proofRef:string,supplementary=false){
  return reportCitationScopeAllowed(a,supplementary)&&a.facts.some(f=>f.proofRef===proofRef&&f.state!=="failed"&&
    (!f.requirementId||supplementary&&(a.scope==="closed"||a.scope==="registered")));
}
export type HostRequirementAssertions={items:HostRequirementAssertion[];omitted:number};
export type HostCausalProcessResult = {kind:"running"}|{kind:"exit";code:number};
export type HostCausalEndpoint = {id:string} | {unavailable:true};
export type HostCausalEvent = {
  id:string;
  label:string;
  source:"main"|"expert";
  /** Opaque within this snapshot; order is local to this group, not global. */
  sourceGroup:string;
  order:number;
  kind:"action"|"observation"|"process"|"action_observation"|"unknown";
  state:"observed_at"|"invalidated"|"failure"|"unknown";
  /** Actual typed process state, not a test/functional correctness verdict. */
  processResult?:HostCausalProcessResult;
  relation?:"read_after_write"|"same_tab_observed_later"|"job_completed"|"check_launched_after_edit";
  after?:HostCausalEndpoint;
  invalidatedBy?:HostCausalEndpoint;
  /** Only when already granted by the corresponding frozen acceptance fact. */
  proofRef?:string;
};
export type HostCausalIndex = {
  version:1;
  completeness:"bounded"|"recorded_subset";
  /** Old snapshots never claimed a full causal denominator. */
  total:number|null;
  omitted:number|null;
  events:HostCausalEvent[];
};
