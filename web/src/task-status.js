import { isPendingDeliveryReview } from "../../shared/delivery-review-mode";

// 任务状态的统一文案与色调，供任务列表、详情、工作面板共用。
export const TASK_LABELS = {
  queued: "排队中",
  running: "执行中",
  recovering: "自动恢复中",
  deferred: "等待外部结果",
  waiting: "待补充信息",
  review_paused: "核查暂停",
  review_pending: "历史稿未验收",
  approval: "待你确认",
  done: "已完成",
  failed: "失败",
  stopped: "已停止",
  cancelled: "已取消",
  sealed: "已封存",
  deleted: "已删除",
  unavailable: "状态待确认",
  pending: "待执行",
  in_progress: "进行中",
  completed: "已完成",
  blocked: "受阻",
};
const TONES = {
  running: "info", recovering: "info", in_progress: "info", review_pending: "warn",
  waiting: "warn", approval: "warn", blocked: "warn",
  done: "ok", completed: "ok",
  failed: "danger",
};
// UI-only status; never mutate the persisted scheduler state or send this value to an action API.
export const taskDisplayStatus = (task) => typeof task === "string" ? task : isPendingDeliveryReview(task) ? "review_pending" : task?.status;
export const taskTone = (task) => TONES[taskDisplayStatus(task)] || "neutral";
export const taskLabel = (task) => TASK_LABELS[taskDisplayStatus(task)] || taskDisplayStatus(task) || "";
/** Actively being worked on right now: the statuses the shared mapping shows in the "info" tone. */
export const isInProgress = (status) => taskTone(status) === "info";
export const isEnded = (status) => ["done", "failed", "cancelled", "stopped", "sealed"].includes(taskDisplayStatus(status));
export const needsAttention = (status) => ["waiting", "approval"].includes(taskDisplayStatus(status));
export const isRunningTask = (status) => ["running", "recovering"].includes(taskDisplayStatus(status));
export const isWaitingTask = (status) => !isEnded(status) && !needsAttention(status) && !isRunningTask(status);
export function taskFilterOf(status) {
  if (isEnded(status)) return "history";
  if (needsAttention(status)) return "attention";
  if (isRunningTask(status)) return "active";
  return "waiting";
}
export function planProgress(plan) {
  if (!plan?.length) return null;
  const done = plan.filter((step) => step.status === "completed").length;
  return { done, total: plan.length, percent: Math.round((done / plan.length) * 100) };
}
const pad = (n) => String(n).padStart(2, "0");
/** 紧凑的北京时间：今天只显示时刻，今年显示月日，否则显示完整日期。 */
export function shortTime(at, now = Date.now()) {
  if (!at) return "";
  const offset = 8 * 3600000, d = new Date(at + offset), n = new Date(now + offset);
  const hm = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  if (d.getUTCFullYear() === n.getUTCFullYear() && d.getUTCMonth() === n.getUTCMonth() && d.getUTCDate() === n.getUTCDate()) return hm;
  if (d.getUTCFullYear() === n.getUTCFullYear()) return `${d.getUTCMonth() + 1}月${d.getUTCDate()}日 ${hm}`;
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

/** True for recurring schedule template parent tasks (Option B). */
export const isScheduleTemplate = (task) => Boolean(task?.schedule?.repeat && !task?.scheduleTemplateId);
/** True for per-run independent child tasks spawned from a recurring schedule template. */
export const isScheduleRun = (task) => Boolean(task?.scheduleTemplateId);
/** True for silent/no-op child runs that completed without user-facing delivery. */
export const isSilentScheduleRun = (task) => Boolean(task?.scheduleTemplateId && task?.silent && task?.status === "done");

export function scheduleTemplateStatusLabel(task, activeRun) {
  const activeStatus = taskDisplayStatus(activeRun) || task?.scheduleStats?.activeRunStatus;
  if (activeStatus && !isEnded(activeStatus)) {
    if (needsAttention(activeStatus)) return taskLabel(activeStatus);
    if (activeStatus === "review_pending") return taskLabel(activeStatus);
    if (isRunningTask(activeStatus)) return "执行中";
    if (activeStatus === "queued") return "准备执行";
    if (activeStatus === "deferred") return "本轮等待外部结果";
  }
  if (task?.status === "deferred") return "待触发";
  if (task?.status === "stopped") return "已暂停";
  return taskLabel(task);
}

export function scheduleTemplateStatusTone(task, activeRun) {
  const activeStatus = taskDisplayStatus(activeRun) || task?.scheduleStats?.activeRunStatus;
  if (activeStatus && !isEnded(activeStatus)) {
    return taskTone(activeStatus);
  }
  if (task?.status === "deferred") return "info";
  if (task?.status === "stopped") return "neutral";
  return taskTone(task);
}

export function scheduleRunStatusLabel(task) {
  if (task?.silent && task?.status === "done") return "静默完成";
  if (task?.delivered && task?.status === "done") return "已交付";
  return taskLabel(task);
}

export function scheduleRunStatusTone(task) {
  if (task?.silent && task?.status === "done") return "neutral";
  return taskTone(task);
}

export function formatScheduleStatsSummary(stats) {
  if (!stats || !stats.totalRuns) return "尚未执行";
  const parts = [`共 ${stats.totalRuns} 次`];
  if (stats.deliveredRuns > 0) parts.push(`${stats.deliveredRuns} 次交付`);
  if (stats.failedRuns > 0) parts.push(`${stats.failedRuns} 次失败`);
  if (stats.silentRuns > 0 && !stats.deliveredRuns && !stats.failedRuns) {
    parts.push("均无异常");
  } else if (stats.silentRuns > 0) {
    parts.push(`${stats.silentRuns} 次静默`);
  }
  return parts.join(" · ");
}

export const SCHEDULE_AUDIT_SOURCE_LABELS = {
  ui_schedule: "日程表",
  ui_control: "任务操作",
  chat_intake: "对话识别",
  model_chat: "对话工具",
  model_task: "任务工具",
  system: "系统调度",
};

export const SCHEDULE_AUDIT_ACTION_LABELS = {
  create: "创建规则",
  update_rule: "修改规则",
  pause: "暂停定时",
  resume: "恢复定时",
  reschedule: "调整时间",
  supplement: "补充指令",
  run_now: "立即触发",
  chat_overwrite_blocked: "拦截对话覆盖",
  exhausted: "周期结束",
  wake_skip: "唤醒顺延",
};

export const scheduleAuditSourceLabel = (source) => SCHEDULE_AUDIT_SOURCE_LABELS[source] || source || "未知来源";
export const scheduleAuditActionLabel = (action) => SCHEDULE_AUDIT_ACTION_LABELS[action] || action || "变更";

export { isPartialDelivery } from "../../shared/task-delivery.js";
export const deliveryQualityLabel = (quality) => (quality === "partial" ? "部分交付" : "");

export const PLAN_STEP_GATE_LABELS = {
  clarify: "需澄清",
  approval: "需审批",
  verify: "需核验",
  confirm: "需确认",
  user_confirm: "需用户确认",
  external_wait: "等外部回应",
  review: "需复核",
  handoff: "需交接",
};

export function planStepGateLabel(gate) {
  if (!gate) return "";
  if (typeof gate === "string") {
    const key = gate.trim();
    return key ? (PLAN_STEP_GATE_LABELS[key] || key) : "";
  }
  if (typeof gate === "object") {
    const raw = gate.label || gate.kind || gate.type || "";
    if (typeof raw === "string" && raw.trim()) {
      const key = raw.trim();
      return PLAN_STEP_GATE_LABELS[key] || key;
    }
  }
  return gate === true ? "门禁" : "";
}
