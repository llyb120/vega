import { createHash } from "node:crypto";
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

// Handle only a standalone, explicit constraint on the reply. Per-item,
// conditional, quoted or superseded limits still need the full reviewer.
export function replyLengthIssue(task: Task, reply: () => string) {
  if (task.lastSupplement || reviewAnswer(task).trim() || /["“「『\x60]/u.test(task.text)) return;
  const limits = [...task.text.matchAll(/(?:^|[。！？；，,;\n])\s*(?:最终)?(?:回复|答复|回答)(?:正文|总计|总共)?\s*(?:不超过|最多|不得超过|控制在|≤)\s*([1-9]\d{0,5})\s*(?:个)?(?:字|字符)(?:以内|内)?(?=\s*(?:$|[。！？；，,;\n]))/gu)];
  if (limits.length !== 1 || /(?:取消|不限|放宽|改为|无需遵守)/u.test(task.text)) return;
  const limit = Number(limits[0][1]);
  const count = [...reply().trim()].length;
  if (count > limit) return { count, limit };
}
