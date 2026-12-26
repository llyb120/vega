/** Facts recorded from host observations, not a model verdict.  This is the
 * audience-facing DTO; never embed raw tool/session/credential metadata here. */
export type HostRequirementState = "pending" | "observed" | "condition_met" | "failed" | "unknown" | "waived";
export type HostProofAvailability = "captured" | "captured_partial" | "inline" | "preview_only" | "sensitive_omitted" | "archive_unavailable";
export type HostProofFact = {
  id: string;
  label: string;
  state: HostRequirementState;
  /** Opaque, version-scoped reference, never a raw session/seq or a path. */
  proofRef?: string;
  requirementId?: string;
  availability?: HostProofAvailability;
};
export type HostRequirementSummary = {
  scope: "closed" | "registered" | "unknown";
  /** Number of host-registered required items, not an inferred universe. */
  requiredCount: number;
  counts: Record<HostRequirementState, number>;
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
  facts: HostProofFact[];
  omittedCount: number;
  digest: string;
};
export function emptyHostRequirementCounts(): Record<HostRequirementState, number> {
  return {pending:0, observed:0, condition_met:0, failed:0, unknown:0, waived:0};
}

/** Read-only, selected delivery-version detail. Never attach to task/chat list
 * projections: this is an index of saved observations, not semantic proof. */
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
