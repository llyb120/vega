/** User preference and public, host-generated delivery-review receipts. */
export type DeliveryReviewMode = "strict" | "auto" | "off";
export type DeliveryReviewStatus = "skipped_by_setting" | "program_validated" | "skipped_low_risk" | "pending_review" | "review_unavailable" | "review_gaps";
export const isDeliveryReviewMode = (value: unknown): value is DeliveryReviewMode => value === "strict" || value === "auto" || value === "off";
export function effectiveDeliveryReviewMode(source?: { deliveryReviewMode?: unknown; deliveryReviewEnabled?: unknown } | null): DeliveryReviewMode {
  if (isDeliveryReviewMode(source?.deliveryReviewMode)) return source.deliveryReviewMode;
  return source?.deliveryReviewEnabled === true ? "strict" : "off";
}
const LABELS: Record<DeliveryReviewStatus, string> = {
  skipped_by_setting: "未复核",
  program_validated: "程序校验 · 未调用 AI 复核",
  skipped_low_risk: "低风险 · 未进行 AI 复核",
  pending_review: "后台复核中 · 草稿未验收",
  review_unavailable: "复核异常 · 原稿保留",
  review_gaps: "待补证 · 原稿保留",
};
const REASONS: Record<string, string> = {
  program_proof: "程序已核验本次结果的确定性证据",
  low_risk_text: "低风险任务，无需独立模型复核",
  private_provisional: "先提供本版草稿，后台继续独立复核",
  required_review: "任务需要独立模型复核",
  unknown_evidence: "证据尚需核实",
  prior_objection: "已有复核异议，需要继续核实",
  manual_off: "按本次提交时的 Bot 设置跳过独立复核",
};
export function deliveryReviewLabel(status?: unknown): string {
  return typeof status === "string" && Object.hasOwn(LABELS, status) ? LABELS[status as DeliveryReviewStatus] : "";
}
export function deliveryReviewReasonText(codes?: unknown): string {
  if (!Array.isArray(codes)) return "";
  // Only known, neutral host reason codes are public. Never display an arbitrary payload or reviewer prompt here.
  return [...new Set(codes.flatMap(code => typeof code === "string" && Object.hasOwn(REASONS, code) ? [REASONS[code]] : []))].join("；");
}
export function isPendingDeliveryReview(task?: { status?: string; deliveryReviewStatus?: unknown; supplementPending?: unknown; deliveryVersions?: readonly {status?: string}[] } | null): boolean {
  return !!task && task.deliveryReviewStatus === "pending_review" && !task.supplementPending &&
    (task.status === "running" || task.status === "review_paused") &&
    (!task.deliveryVersions || task.deliveryVersions.at(-1)?.status === "reviewing");
}
