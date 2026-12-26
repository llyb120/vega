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
