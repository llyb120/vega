/**
 * Canonical display labels for synthetic/system background token-usage task IDs
 * (jobs that never correspond to a row in `employee_tasks` and must never fall back to "任务记录已删除").
 */
export const SYSTEM_USAGE_TASK_LABELS: Readonly<Record<string, string>> = Object.freeze({
  __memory_audit__: "长期记忆审计",
  __town_drama__: "工作室剧场（NPC 台词）",
  __narrator__: "群聊旁白路由",
  __trigger_script__: "触发器脚本生成",
  __thoughts__: "思绪（历史）",
});

export const USAGE_SCENE_LABELS: Readonly<Record<string, string>> = Object.freeze({
  lightweight: "沟通与任务起步",
  coding: "代码与工程",
  computer: "网页与桌面操作",
  ui_polish: "前端视觉精调",
  polaris: "代码探索",
  "memory-audit": "长期记忆审计",
  "town-drama": "工作室剧场",
  narrator: "群聊旁白",
  "vault-use": "密码本检索",
  "trigger-script": "触发器脚本",
  "acp-emergency": "上下文应急压缩",
  "legacy-thoughts": "思绪（历史）",
});

/** Human-readable label for a token-usage scene code. */
export function usageSceneLabel(scene: unknown): string {
  if (typeof scene !== "string" || !scene.trim()) return "未分类";
  const key = scene.trim();
  return Object.prototype.hasOwnProperty.call(USAGE_SCENE_LABELS, key)
    ? USAGE_SCENE_LABELS[key]
    : key;
}

/** True for synthetic host-owned usage task markers like `__memory_audit__` or `__town_drama__`. */
export function isSystemUsageTask(task: unknown): boolean {
  return typeof task === "string" && /^__[a-z0-9_]+__$/i.test(task);
}

/** Human-readable label for a system background usage task, or `""` for normal/real task IDs. */
export function systemUsageTaskLabel(task: unknown): string {
  if (typeof task !== "string" || !task) return "";
  if (Object.prototype.hasOwnProperty.call(SYSTEM_USAGE_TASK_LABELS, task)) {
    return SYSTEM_USAGE_TASK_LABELS[task];
  }
  return isSystemUsageTask(task) ? "系统后台作业" : "";
}
