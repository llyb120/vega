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
  ref: string;
  evidence: string;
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
  /** Actual, associated and eligible result evidence (not semantic PASS). */
  evidenceCount: number;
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
export type HostRequirementSource = {
  factId:string;source:"main"|"expert";label:string;hasExcerpt?:true;evidenceText?:string;
};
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
