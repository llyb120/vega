import { isEnded } from "./task-status";

/**
 * Reconcile optimistic task status overrides against a fresh server task list.
 * - Never wipes an override while its task id is still in `busyTaskIds`.
 * - Only clears an override once the server task list reflects the expected status
 *   (or any ended status when the optimistic target is `"stopped"`).
 */
export function reconcileOptimisticStatus(currentMap, rawTasks, busyTaskIds) {
  if (!currentMap || !currentMap.size) return currentMap;
  const byId = new Map();
  for (const task of rawTasks || []) {
    if (task?.id) byId.set(task.id, task);
  }
  let changed = false;
  const next = new Map();
  for (const [id, expected] of currentMap.entries()) {
    if (busyTaskIds?.has?.(id)) {
      next.set(id, expected);
      continue;
    }
    const serverTask = byId.get(id);
    const matched = Boolean(
      serverTask &&
      (serverTask.status === expected || (expected === "stopped" && isEnded(serverTask.status))),
    );
    if (matched) {
      changed = true;
    } else {
      next.set(id, expected);
    }
  }
  return changed ? next : currentMap;
}

/** User-facing toast message for a task stop control response. */
export function stopTaskFeedbackMessage(result) {
  if (result && result.executionStopped === false) {
    return "停止请求已发送，正在终止后台执行…";
  }
  return "任务已停止";
}
