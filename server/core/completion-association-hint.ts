import { isWorkReceipt } from "./delivery-review";
import { queryFrame } from "./progressive-query";
import { requirementExcerptSource } from "./task-requirements";
import type { EmployeeProfile, Task } from "./employee";
import type { Call, Message, Session } from "./store";
import type { Outcome } from "./tools";

export const COMPLETION_SOURCE_HINT = "已有可用取证结果。收尾时在同一次 task_complete.coverage 配对关键结论、真实 ref 和该回执的连续原文。claim 复制本版唯一、完整且可见的纯文本句子或表格单元（含条件、单位）；已有登记项用原 id；额外关键结论用 report:<自定ID>（不带 requirementQuote），有出处填配对，无出处仅填本版确切 claim，不计入覆盖率。需独立报告时，已存正文用其消息号；新增长正文可写在同轮回复并省略 deliverableRefs。简答放 summary，evidence 只写核查依据。保留用户要求的链接、代码和格式；没有可安全配对的原句就省略，不为此补查或重试。";

export const EXPLICIT_REPORT_SOURCE_HINT = COMPLETION_SOURCE_HINT.replace("新增长正文可写在同轮回复", "新增正文可直接填 reportBody；较长正文仍可写在同轮回复");

/** Optional writing hint only. Never an authorization, a fixed requirement or a grading rule. */
export function completionAssociationFrame(s: Session, t: Task | undefined, p: EmployeeProfile | undefined, generation?: string, effectiveCoding = false) {
  if (!t || !p?.id || !p.ownerId || s.ownerId !== p.ownerId || s.employeeId !== p.id || t.employeeId !== p.id ||
      s.taskId !== t.id || t.workSession !== s.id || t.status !== "running" || !s.asyncCoordinator || s.phaseRole ||
      s.novaChecks || s.readOnly || s.codingCli || s.relayComputer || s.rsiWork || t.rsi || t.novaVerify || t.workKind === "coding" || t.profile === "coding" || effectiveCoding) return;
  return JSON.stringify([queryFrame(s, t), t.planRevision || 0, generation || ""]);
}

// bash_poll may contain just the last chunk of an incremental background job, even on exit 0.
// The normal delivery code can still accept any explicitly submitted valid excerpt.
const candidatableTools = new Set(["bash", "read", "browser_view", "browser_act", "browser_tabs", "browser_eval"]);

/** A conservative signal from a committed current tool row plus host outcome. False negatives
 * are fine: this only times a generic instruction. No receipt data is included in the hint. */
export function completionCitationCandidate(row: Readonly<Message>, call: Call, o: Outcome) {
  if (!row.name || !candidatableTools.has(row.name) || row.name !== call.name || !row.callId || row.callId !== call.id ||
      !row.text || o.secret || o.error || o.background || row.reviewEvidence || !isWorkReceipt(row)) return false;
  const v = o.value;
  if (!v || typeof v !== "object" || v.partial || v.truncated || v.previewTruncated || v.inlineTruncated || v.hasMore ||
      v.dryRun || v.dry_run || v.archivePath || v.archiveWarning || v.firstLineExceedsLimit || v.error || v.viewError ||
      v.loadingHint || v.ok === false || v.executed === false || (o.adaptiveObservation && o.adaptiveObservation.kind !== "source")) return false;
  if (row.name === "bash")
    return v.exitCode === 0 && !v.running && !v.killed && typeof v.output === "string" && !!v.output.trim() &&
      v.output.trim() !== "(no output)" && row.text === v.output && !row.text.includes("[output truncated]") &&
      !!requirementExcerptSource(row, "raw");
  if (row.name === "read")
    return (call.arguments?.offset ?? 1) === 1 && !call.arguments?.ranges && typeof v.totalLines === "number" &&
      !!v.text && !!requirementExcerptSource(row, "read")?.trim();
  if (row.name === "browser_eval")
    return typeof v.value === "string" && !!v.value.trim() && !!requirementExcerptSource(row, "raw");
  const q = v.queryText;
  return !q?.scanLimited && !q?.outputLimited && !q?.unsupported && !q?.textDisabled && !q?.framesOmitted &&
    !!requirementExcerptSource(row, "page")?.trim();
}
