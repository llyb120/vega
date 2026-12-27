import { isEnded, shortTime } from "./task-status.js";

const time = value => Number.isFinite(value) && value > 0 && Number.isFinite(new Date(value).getTime()) ? value : 0;

/** Latest recorded event used for the row's timestamp and its position. */
export function taskActivityTime(task) {
  const finished = isEnded(task) && time(task?.finishedAt);
  if (finished) return { value: finished, label: "结束" };
  const progress = time(task?.progress?.at(-1)?.at);
  if (progress) return { value: progress, label: "进展" };
  const created = time(task?.createdAt);
  return created ? { value: created, label: "创建" } : null;
}

export function activityTimeText(task) {
  const event = taskActivityTime(task);
  return event ? `${event.label} ${shortTime(event.value)}` : "";
}

/** Display order only: never changes scheduler, task membership or evidence. */
export function recentTaskActivity(a, b) {
  return (taskActivityTime(b)?.value || 0) - (taskActivityTime(a)?.value || 0) ||
    (time(b.createdAt) - time(a.createdAt)) || String(a.id).localeCompare(String(b.id));
}

// The caller still controls which task records are visible. Missing parents
// are not visible tasks and their IDs must not leak into the flat display.
export function activityNodes(nodes) {
  return (nodes || []).filter(node => !node.missing && node.task).sort((a, b) => recentTaskActivity(a.task, b.task));
}
