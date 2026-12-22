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
