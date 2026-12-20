import { computed, ref } from "vue";

const NOTIFY_KEY = "vega:browser-notifications";

function notificationApi(win = globalThis.window) {
  const api = win?.Notification ?? globalThis.Notification;
  return typeof api === "function" ? api : null;
}

export function isNotificationSupported(win = globalThis.window) {
  if (!notificationApi(win)) return false;
  if (win && win.isSecureContext === false) return false;
  return true;
}

function readPermission(win = globalThis.window) {
  const api = notificationApi(win);
  return api?.permission || "default";
}

function readPreference(storage = globalThis.localStorage) {
  try {
    return storage?.getItem?.(NOTIFY_KEY) === "on";
  } catch {
    return false;
  }
}

function writePreference(enabled, storage = globalThis.localStorage) {
  try {
    storage?.setItem?.(NOTIFY_KEY, enabled ? "on" : "off");
  } catch {}
}

export const notificationSupported = ref(isNotificationSupported());
export const notificationPermission = ref(readPermission());
export const notificationPreference = ref(readPreference());
export const notificationsActive = computed(
  () => notificationSupported.value && notificationPreference.value && notificationPermission.value === "granted",
);

export function syncNotificationState(win = globalThis.window, storage = globalThis.localStorage) {
  notificationSupported.value = isNotificationSupported(win);
  notificationPermission.value = readPermission(win);
  notificationPreference.value = readPreference(storage);
}

/**
 * Toggle browser system notifications from a user click gesture.
 * Returns `{ active, permission, message }` so the caller can show a brief toast if helpful.
 */
export async function toggleBrowserNotifications({ win = globalThis.window, storage = globalThis.localStorage } = {}) {
  const supported = isNotificationSupported(win);
  notificationSupported.value = supported;
  if (!supported) {
    return { active: false, permission: "unsupported", message: "当前浏览器或非 HTTPS 环境不支持系统通知" };
  }
  const api = notificationApi(win);
  const currentPerm = api.permission || "default";
  notificationPermission.value = currentPerm;

  if (notificationPreference.value && currentPerm === "granted") {
    notificationPreference.value = false;
    writePreference(false, storage);
    return { active: false, permission: currentPerm, message: "已关闭浏览器系统通知" };
  }

  if (currentPerm === "denied") {
    notificationPreference.value = false;
    writePreference(false, storage);
    return { active: false, permission: "denied", message: "浏览器已屏蔽通知，请在地址栏网站权限中允许通知" };
  }

  let nextPerm = currentPerm;
  if (nextPerm !== "granted") {
    try {
      nextPerm = await api.requestPermission();
    } catch {
      nextPerm = api.permission || "denied";
    }
    notificationPermission.value = nextPerm;
  }

  if (nextPerm !== "granted") {
    notificationPreference.value = false;
    writePreference(false, storage);
    return {
      active: false,
      permission: nextPerm,
      message: nextPerm === "denied" ? "浏览器已屏蔽通知，请在地址栏网站权限中允许通知" : "未授予浏览器通知权限",
    };
  }

  notificationPreference.value = true;
  writePreference(true, storage);
  return { active: true, permission: "granted", message: "已开启系统通知（任务完成或需要协助时提醒）" };
}

function compactText(value, limit = 120) {
  const clean = String(value || "").replace(/\s+/g, " ").trim();
  return clean.length > limit ? clean.slice(0, limit - 1) + "…" : clean;
}

/**
 * Format a `task_notice` or `employee_takeover` payload into `{ title, body, tag, requireInteraction }`.
 */
export function formatTaskNotification(payload) {
  if (!payload || typeof payload !== "object") return null;
  const isGroup = payload.scope === "group" && Boolean(payload.groupId);
  const actor = compactText(payload.employeeName || "热心市民", 32);
  const groupPrefix = isGroup ? `群聊「${compactText(payload.groupName || "群聊", 28)}」· ` : "";
  const status = String(payload.status || "");

  let actionLabel = "";
  let bodyPrefix = "";
  let requireInteraction = false;

  if (status === "done") {
    actionLabel = payload.partial ? "有部分结果，仍有待确认项" : "完成了任务";
  } else if (status === "failed") {
    actionLabel = "的任务执行失败";
  } else if (status === "approval") {
    actionLabel = "需要你确认";
    bodyPrefix = "待确认：";
    requireInteraction = true;
  } else if (status === "waiting") {
    actionLabel = "需要你的协助";
    bodyPrefix = "待补充：";
    requireInteraction = true;
  } else if (status === "takeover") {
    actionLabel = "请求你接管电脑";
    bodyPrefix = "需要接管：";
    requireInteraction = true;
  } else {
    return null;
  }

  const title = `${groupPrefix}${actor}${actionLabel}`;
  const summary = compactText(payload.title || "", 60);
  const detail = compactText(payload.detail || "", 110);
  const parts = [];
  if (detail) parts.push(detail);
  if (summary && detail !== summary) parts.push(summary);
  const body = (bodyPrefix + (parts.join(" · ") || "点击查看详情")).slice(0, 160);
  const tag = `vega-task-${payload.taskId || payload.id || payload.employeeId || "notice"}`;

  return { title, body, tag, requireInteraction };
}

/**
 * Decide whether a notification should be shown given current tab visibility and active view.
 * Always notifies when the tab is hidden; when visible, suppresses only if the user is already
 * looking directly at that exact private bot or group chat.
 */
export function shouldNotifyTaskEvent(payload, context = {}) {
  if (!payload || typeof payload !== "object") return false;
  if (context.hidden) return true;
  if (payload.scope === "group" && payload.groupId) {
    return !(context.view === "group" && context.selectedGroup === payload.groupId);
  }
  if (payload.employeeId) {
    return !(context.view === "employee" && !context.creatingEmployee && context.selectedEmployee === payload.employeeId);
  }
  return true;
}

/**
 * Emit a browser system notification for a task completion or assistance event.
 * Returns the created Notification instance or null if suppressed/unavailable.
 * @param {object} payload
 * @param {{context?: object, onClick?: (value: any) => void, win?: Window, doc?: Document, force?: boolean}} [options]
 */
export function notifyBrowserTaskEvent(
  payload,
  {
    context = {},
    onClick,
    win = globalThis.window,
    doc = globalThis.document,
    force = false,
  } = {},
) {
  if (!force && !notificationsActive.value) return null;
  if (!isNotificationSupported(win)) return null;
  const api = notificationApi(win);
  if (!api || api.permission !== "granted") return null;

  const hidden = typeof context.hidden === "boolean" ? context.hidden : Boolean(doc?.hidden);
  if (!shouldNotifyTaskEvent(payload, { ...context, hidden })) return null;

  const formatted = formatTaskNotification(payload);
  if (!formatted) return null;

  try {
    const notice = new api(formatted.title, {
      body: formatted.body,
      tag: formatted.tag,
      requireInteraction: formatted.requireInteraction,
    });
    notice.onclick = () => {
      try { win?.focus?.(); } catch {}
      try { notice.close?.(); } catch {}
      try { onClick?.(payload); } catch {}
    };
    return notice;
  } catch {
    return null;
  }
}
