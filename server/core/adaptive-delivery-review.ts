/** Old persisted deferred review record, decoded only for safe retirement. */
import type { AdaptiveReviewCallBinding } from "./store";
import { partialDigest } from "./partial-delivery";
export type AdaptiveProposal = { summary: string; body: string; evidence: string; files: unknown[]; caveats?: string[]; waived: string[]; waivedStages?: string[]; prospectivePartial?: true; memoryCandidates?: unknown[] };
export const ADAPTIVE_REVIEW_KIND='adaptive-delivery-review';
export type PendingReviewPointer = {id:string; versionId:string; ownerId:string; revision:number; cycle:number; sessionId:string; lease?:{token:string; until:number}};
export type PendingDeliveryReview = {
  id: string; ownerId: string; employeeId: string; taskId: string; sessionId: string; revision: number; cycle: number;
  versionId: string; fence: string; authorCall: AdaptiveReviewCallBinding; proposalHash: string; proposal: AdaptiveProposal; rendered: string;
  summary: string; completion: string; deliverable: string; refs: number[]; review?: Record<string, unknown>[];
};

export function frozenProposalHash(p: Pick<PendingDeliveryReview,'proposal'|'rendered'|'summary'|'completion'|'deliverable'|'refs'|'review'|'authorCall'>) {
  return partialDigest([p.proposal,p.rendered,p.summary,p.completion,p.deliverable,p.refs,p.review,p.authorCall]);
}
