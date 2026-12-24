import { createHash } from "node:crypto";
import { deliveryAnswer } from "../../shared/task-delivery.js";
import { scheduleRules, standingAnswer, updateStandingAnswer } from "../../shared/schedule-supplements";
import type { Task } from "./employee";

const digest = (answer: string) => createHash("sha256").update(JSON.stringify(answer)).digest("hex");

// Only the host may mark a scheduling suffix. Never remove user text by
// pattern matching, even when a user quotes one of the retry instructions.
export function reviewAnswer(task: Task): string {
  const answer = task.answer || "";
  const hint = task.reviewReminder;
  return hint && hint.digest === digest(answer) ? answer.slice(0, hint.start) : answer;
}
export function addReviewReminder(task: Task, text: string) {
  const start = reviewAnswer(task).length;
  task.answer = (task.answer ? task.answer + "\n" : "") + text;
  task.reviewReminder = { start, digest: digest(task.answer) };
}

// On resume, recognize only the exact template snapshot saved by the old
// scheduler. Never interpret arbitrary lines of a user reply as directives.
export function refreshStandingRules(task: Task, template: Task) {
  if (!task.scheduleTemplateId || task.scheduleTemplateId !== template.id || task.status !== "running") return;
  const entries = template.scheduleSupplements || [];
  const { active, archived } = scheduleRules(entries);
  if (!archived.length) return;
  const prior = reviewAnswer(task);
  const prefix = standingAnswer(entries);
  if (prior !== prefix && !prior.startsWith(prefix + "\n")) return;
  const reminder = task.answer!.slice(prior.length);
  task.answer = updateStandingAnswer(prior, entries, active);
  delete task.reviewReminder;
  if (reminder) addReviewReminder(task, reminder.slice(1));
}

// Handle only a standalone, explicit constraint on the reply. Per-item,
// conditional, quoted or superseded limits still need the full reviewer.
export function replyLimit(task: Task) {
  if (task.lastSupplement || reviewAnswer(task).trim() || /["“「『\x60]/u.test(task.text)) return;
  const limits = [...task.text.matchAll(/(?:^|[。！？；，,;\n])\s*(?:最终)?(?:回复|答复|回答)(?:正文|总计|总共)?\s*(?:不超过|最多|不得超过|控制在|≤)\s*([1-9]\d{0,5})\s*(?:个)?(?:字|字符)(?:以内|内)?(?=\s*(?:$|[。！？；，,;\n]))/gu)];
  if (limits.length !== 1 || /(?:取消|不限|放宽|改为|无需遵守)/u.test(task.text)) return;
  return Number(limits[0][1]);
}

// A short chat answer and the evidence used to check it are separate fields.
// Keep the evidence fallback for empty, status-only or unusable summaries.
export function replyBody(task: Task, summary: string, body: string, evidence: string) {
  if (body.trim()) return body;
  return replyLimit(task) && deliveryAnswer({ summary }).answer ? "" : evidence;
}

export function replyTarget(limit: number) {
  return Math.max(1, Math.floor(limit * 0.9));
}

// Allow additional edits while the reply is shrinking. Never trade a
// formatting attempt for another evidence review or an automatic approval.
export function nextReplyRepair(last: Task["replyRepair"], scope: string, count: number) {
  const prior = last?.scope === scope ? last : undefined;
  const attempts = (prior?.attempts ?? 0) + 1;
  const best = Math.min(prior?.best ?? Infinity, count);
  const stalled = prior && best === prior.best ? prior.stalled + 1 : 0;
  if (attempts < 6 && stalled < 2) return { scope, attempts, best, stalled };
}

export function replyLengthIssue(task: Task, reply: () => string) {
  const limit = replyLimit(task);
  if (!limit) return;
  const count = [...reply().trim()].length;
  if (count > limit) return { count, limit };
}
