<script setup vapor>
import { liveRead } from "./live-read.js";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import Icon from "./Icon.vue";
import EmployeeAvatar from "./EmployeeAvatar.vue";
import MoodWeather from "./MoodWeather.vue";
import ChatMessage from "./ChatMessage.vue";
import ComposerQuote from "./ComposerQuote.vue";
import ComposerTaskRefs from "./ComposerTaskRefs.vue";
import MentionTextarea from "./MentionTextarea.vue";
import {
  attachmentPayload,
  clearAttachments,
  isImage,
  isUploadAborted,
  readAttachments,
  removeAttachment,
  useAttachmentInput,
} from "./attachments.js";
import { loadStepOutput, mergeMessages } from "./chat-history.js";
import { chatCardVisibility, continuesPrevious, taskDisplayTitle } from "./conversation.js";
import { groupMembers } from "./group.js";
import { openImageLightbox } from "./image-lightbox.js";
import { commandTextForBot, hasActionModifier, isImeEvent } from "./mention.js";
import { taskLabel, taskTone, needsAttention, isEnded, shortTime } from "./task-status";
import { chainEdgeLabel, groupTasksByChain } from "../../shared/task-chain";
import { theme } from "./theme.js";
import {
  formatNpcRestBadge,
  formatNpcSleepPill,
  formatNpcSleepStatus,
  formatRelativeAge,
  formatShortTownDate,
  getActivityLabel,
  getRoleTitle,
  getZoneLabel,
  isSeriousContextText,
} from "./town-ui.js";
import { sharedOutboxStore, useOutbox } from "./use-outbox.js";
import { useStickBottom } from "./use-stick-bottom.js";
import { foldDeliveryVersionMessages } from "../../shared/delivery-version-history";

const ALLOWED_TABS = new Set(["chat", "tasks", "journal"]);
function normalizeDrawerTab(tab) {
  return ALLOWED_TABS.has(tab) ? tab : "chat";
}

const props = defineProps({
  api: Function,
  csrf: String,
  user: Object,
  group: Object,
  groupId: String,
  groupName: { type: String, default: "" },
  npc: { type: Object, required: true }, // TownNpcSnapshot or group employee record
  workMembers: { type: Array, default: () => [] },
  trophies: { type: Array, default: () => [] },
  groupMessages: { type: Array, default: () => [] },
  avatars: Object,
  taskStatus: Object,
  workTaskLookup: Object,
  employeeEvent: Object,
  initialTab: { type: String, default: "chat" }, // chat | tasks | journal
  initialDraft: { type: String, default: "" },
  readonly: Boolean,
  waking: Boolean,
});

const emit = defineEmits([
  "close",
  "fly-to",
  "open-task",
  "open-capabilities",
  "select-npc",
  "trophy-claimed",
  "group-message-sent",
  "wake-npc",
  "notice",
  "error",
  "employee-updated",
  "sheet-height-change",
]);

const drawerEl = ref(null);
const sheetExpanded = ref(false);
const sheetDragDelta = ref(0);
const isDraggingSheet = ref(false);
let sheetResizeObserver = null;
let sheetTransitionTimer = 0;
let lastEmittedSheetHeight = -1;
let grabPointerId = null;
let grabStartY = 0;
let grabMoved = false;
let suppressGrabberClick = false;

const MOBILE_SHEET_MAX_W = 767;
function isMobileSheetViewport() {
  return typeof window !== "undefined" && window.innerWidth <= MOBILE_SHEET_MAX_W;
}
function isCoarsePointerDevice() {
  return (
    typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(pointer: coarse)").matches
  );
}
function isCompactDrawerViewport() {
  if (typeof window === "undefined") return false;
  return window.innerWidth <= MOBILE_SHEET_MAX_W || window.innerHeight <= 500 || isCoarsePointerDevice();
}
const compactComposer = ref(isCompactDrawerViewport());
const composerPlaceholder = computed(() =>
  compactComposer.value
    ? `在群里 @${npcName.value} 发消息…`
    : `在群里 @${npcName.value} 说点什么，输入 # 引用任务，/new 开新任务…`,
);
function emitSheetHeight(forceZero = false) {
  let next = 0;
  if (!forceZero && isMobileSheetViewport() && drawerEl.value) {
    const rect = drawerEl.value.getBoundingClientRect();
    next = Math.max(0, Math.round(rect.height || 0));
  }
  if (next !== lastEmittedSheetHeight) {
    lastEmittedSheetHeight = next;
    emit("sheet-height-change", next);
  }
}
function scheduleSheetHeightEmit() {
  void nextTick(() => emitSheetHeight());
  clearTimeout(sheetTransitionTimer);
  sheetTransitionTimer = setTimeout(() => {
    if (!disposed) emitSheetHeight();
  }, 240);
}
const sheetDragStyle = computed(() => {
  if (!isDraggingSheet.value || !sheetDragDelta.value) return undefined;
  return { transform: `translateY(${Math.round(sheetDragDelta.value)}px)` };
});
function onGrabberPointerDown(e) {
  if (!isMobileSheetViewport()) return;
  if (e.pointerType === "mouse" && e.button !== 0) return;
  grabPointerId = e.pointerId;
  grabStartY = e.clientY;
  grabMoved = false;
  isDraggingSheet.value = true;
  sheetDragDelta.value = 0;
  try { e.currentTarget?.setPointerCapture?.(e.pointerId); } catch {}
}
function onGrabberPointerMove(e) {
  if (!isDraggingSheet.value || e.pointerId !== grabPointerId) return;
  const dy = e.clientY - grabStartY;
  if (Math.abs(dy) > 8) grabMoved = true;
  if (grabMoved) {
    const clamped = sheetExpanded.value
      ? Math.max(-24, Math.min(360, dy))
      : Math.max(-260, Math.min(260, dy));
    sheetDragDelta.value = clamped;
  }
}
function finishGrabberGesture(e, cancelled = false) {
  if (!isDraggingSheet.value || (grabPointerId !== null && e.pointerId !== grabPointerId)) return;
  const dy = e.clientY - grabStartY;
  const moved = grabMoved;
  isDraggingSheet.value = false;
  sheetDragDelta.value = 0;
  grabPointerId = null;
  grabMoved = false;
  try { e.currentTarget?.releasePointerCapture?.(e.pointerId); } catch {}
  if (cancelled || !moved) return;
  suppressGrabberClick = true;
  setTimeout(() => { suppressGrabberClick = false; }, 120);
  if (dy < -44) {
    sheetExpanded.value = true;
    scheduleSheetHeightEmit();
  } else if (dy > 48) {
    if (sheetExpanded.value) {
      sheetExpanded.value = false;
      scheduleSheetHeightEmit();
    } else if (dy > 76) {
      emit("close");
    }
  }
}
function onGrabberClick() {
  if (suppressGrabberClick) {
    suppressGrabberClick = false;
    return;
  }
  sheetExpanded.value = !sheetExpanded.value;
  scheduleSheetHeightEmit();
}

const activeTab = ref(normalizeDrawerTab(props.initialTab));
const dossier = shallowRef(null);
const dossierLoading = ref(false);
const sleepSaving = ref(false);
const localSleeping = ref(null);
const claimingIds = ref(new Set());
const stoppingReply = ref(false);
const errorMsg = ref("");

// In-group @-chat state for this colleague (never private DM!)
const serverMessages = shallowRef([]);
const olderReferences = shallowRef([]);
const serverTaskStatus = ref({});
const serverTaskMeta = ref({});
const messagesLoading = ref(false);
const messagesLoaded = ref(false);
const hasMoreMessages = ref(false);
const loadingOlder = ref(false);
const chatScroll = ref(null);
const composerInput = ref(null);
const fileInput = ref(null);

// Per-NPC group composer state so drafts/attachments survive tab & colleague switches
const composersByEmp = new Map();
function getComposerFor(empId) {
  const key = `${props.groupId || ""}:${empId || ""}`;
  let c = composersByEmp.get(key);
  if (!c) {
    c = ref({ text: "", attachments: [], quote: undefined, taskRefs: [], focusTick: 0 }).value;
    composersByEmp.set(key, c);
  }
  return c;
}

const employeeId = computed(() => props.npc?.employeeId || props.npc?.id || "");
const groupEmpMap = computed(() => new Map((props.group?.employees || []).map((e) => [e.id, e])));
const groupEmp = computed(() => groupEmpMap.value.get(employeeId.value) || null);
const npcName = computed(() => groupEmp.value?.name || props.npc?.name || "同事");
const npcAvatar = computed(() => groupEmp.value?.avatar || props.npc?.avatar || "");
const isMine = computed(() => Boolean(groupEmp.value?.mine ?? props.npc?.mine));
const isSleeping = computed(() => {
  if (localSleeping.value !== null) return localSleeping.value;
  return Boolean(groupEmp.value?.sleeping ?? props.npc?.sleeping);
});
const isRunningInGroup = computed(() => Boolean(props.group?.running?.includes(employeeId.value)));
const canStopReply = computed(() => !props.readonly && (isMine.value || Boolean(props.group?.canManage || props.group?.isCreator || props.group?.isAdmin)));
const canConfigureCapabilities = computed(() => {
  if (props.readonly) return false;
  if (groupEmp.value?.canConfigure !== undefined) return Boolean(groupEmp.value.canConfigure);
  const canManage = Boolean(props.group?.canManage || props.group?.isCreator || props.group?.isAdmin);
  return isMine.value || (canManage && groupEmp.value?.allowAdminEdit !== false);
});
let stoppingReplyTimer = 0;
function clearStoppingReply() {
  clearTimeout(stoppingReplyTimer);
  stoppingReplyTimer = 0;
  stoppingReply.value = false;
}
watch([isRunningInGroup, employeeId], ([active, id], [, prevId]) => {
  if (!active || id !== prevId) clearStoppingReply();
});

const restState = computed(() => {
  if (isSleeping.value) return "none";
  const raw = props.npc?.restState !== undefined ? props.npc.restState : dossier.value?.restState;
  return raw === "nap" || raw === "sleep" ? raw : "none";
});
const isScheduledResting = computed(() => restState.value === "nap" || restState.value === "sleep");
const activeBedId = computed(() => {
  if (!isScheduledResting.value) return null;
  const raw = props.npc?.bedId !== undefined ? props.npc.bedId : dossier.value?.bedId;
  return raw ? String(raw) : null;
});
const restBadgeText = computed(() =>
  formatNpcRestBadge({
    sleeping: isSleeping.value,
    restState: restState.value,
    bedId: activeBedId.value,
  }),
);
const wakeOverrideUntil = computed(() => {
  const raw = props.npc?.wakeOverrideUntil !== undefined ? props.npc.wakeOverrideUntil : dossier.value?.wakeOverrideUntil;
  return typeof raw === "number" && Number.isFinite(raw) ? raw : 0;
});
const sleepSource = computed(() => {
  if (!isSleeping.value) return undefined;
  return props.npc?.sleepSource ?? dossier.value?.sleepSource ?? groupEmp.value?.sleepSource;
});
const sleepSchedule = computed(() =>
  props.npc?.sleepSchedule ?? dossier.value?.sleepSchedule ?? groupEmp.value?.sleepSchedule ?? null,
);
const sleepBedId = computed(() => {
  const raw = props.npc?.bedId !== undefined ? props.npc.bedId : dossier.value?.bedId;
  return raw ? String(raw) : null;
});
const sleepStatusText = computed(() =>
  formatNpcSleepStatus({
    sleeping: isSleeping.value,
    zone: props.npc?.zone ?? dossier.value?.zone,
    bedId: sleepBedId.value,
    sleepSource: sleepSource.value,
    sleepSchedule: sleepSchedule.value,
  }),
);
const sleepPillText = computed(() =>
  formatNpcSleepPill({
    sleeping: isSleeping.value,
    sleepSource: sleepSource.value,
    sleepSchedule: sleepSchedule.value,
  }),
);
const isRecentlyWoken = computed(() => !isSleeping.value && !isScheduledResting.value && wakeOverrideUntil.value > Date.now());
const canWakeScheduledRest = computed(() => !props.readonly && !isSleeping.value && isScheduledResting.value);

watch(
  () => Boolean(groupEmp.value?.sleeping ?? props.npc?.sleeping),
  (serverVal) => {
    if (localSleeping.value !== null && localSleeping.value === serverVal) {
      localSleeping.value = null;
    }
  },
);

const currentComposer = computed(() => getComposerFor(employeeId.value));
const draft = computed({ get: () => currentComposer.value.text, set: (v) => { currentComposer.value.text = v; } });
const files = computed({ get: () => currentComposer.value.attachments, set: (v) => { currentComposer.value.attachments = v; } });
const quoted = computed({ get: () => currentComposer.value.quote, set: (v) => { currentComposer.value.quote = v; } });
const taskRefs = computed({ get: () => currentComposer.value.taskRefs || [], set: (v) => { currentComposer.value.taskRefs = v; } });

const roleTitle = computed(() => getRoleTitle(npcAvatar.value, employeeId.value));
const groupMentionMembers = computed(() => groupMembers(props.group, props.user?.id));
const resolvedAvatars = computed(() => {
  if (props.avatars) return props.avatars;
  return new Map([
    ...(props.group?.users || []).map((u) => [u.id, u.avatar || ""]),
    ...(props.group?.employees || []).map((e) => [e.id, e.avatar || ""]),
  ]);
});

const empTasks = computed(() => {
  const member = (props.workMembers || []).find((m) => m.id === employeeId.value);
  const rows = (member?.tasks || []).map((t) => ({
    ...t,
    employeeId: employeeId.value,
    displayTitle: taskDisplayTitle(t),
  }));
  const rank = (t) => (needsAttention(t.status) ? 0 : !isEnded(t.status) ? 1 : 2);
  return rows.sort((a, b) => rank(a) - rank(b) || (b.finishedAt || b.createdAt || 0) - (a.finishedAt || a.createdAt || 0));
});

const groupedEmpTasks = computed(() => groupTasksByChain(empTasks.value));
const toggledTaskChains = ref(new Map());
function isTaskChainExpanded(group) {
  return toggledTaskChains.value.has(group.chainId)
    ? toggledTaskChains.value.get(group.chainId)
    : (group.hasActive || group.hasAttention);
}
function toggleTaskChain(chainId, current) {
  const next = new Map(toggledTaskChains.value);
  next.set(chainId, !current);
  toggledTaskChains.value = next;
}
function taskChainEdgeText(node) {
  const label = chainEdgeLabel(node.edgeKind);
  if (!label) return "";
  return node.retryOfSeq ? `${label} #${node.retryOfSeq}` : label;
}
function taskPreviewNote(task) {
  if (!task) return "";
  if (task.status === "waiting") return task.waiting || "";
  if (task.status === "approval") return task.approval || "";
  return task.summary || task.progress?.at(-1)?.text || task.queueReason || "";
}

const groupTasks = computed(() => {
  const out = [];
  const seen = new Set();
  for (const t of empTasks.value) {
    if (!t?.id || seen.has(t.id)) continue;
    seen.add(t.id);
    out.push({ ...t, employeeName: npcName.value });
  }
  for (const m of props.workMembers || []) {
    if (m.id === employeeId.value) continue;
    for (const t of m.tasks || []) {
      if (!t?.id || seen.has(t.id)) continue;
      seen.add(t.id);
      out.push({ ...t, employeeId: m.id, employeeName: m.name || "" });
    }
  }
  return out;
});

const effectiveTaskMap = computed(() => {
  const map = new Map();
  if (props.workTaskLookup instanceof Map) {
    for (const [k, v] of props.workTaskLookup.entries()) map.set(k, v);
  }
  for (const [k, v] of Object.entries(serverTaskMeta.value || {})) {
    if (k && !map.has(k)) map.set(k, v);
  }
  for (const t of empTasks.value) {
    if (t?.id) map.set(t.id, t);
  }
  return map;
});

const mergedTaskStatus = computed(() => ({
  ...(serverTaskStatus.value || {}),
  ...(props.taskStatus || {}),
}));

const claimedTaskIds = computed(() => new Set((props.trophies || []).map((t) => t.taskId).filter(Boolean)));
const urgentCount = computed(() => empTasks.value.filter((t) => needsAttention(t.status)).length);

// Calm listening lock: pause quirky animations when user is dealing with urgent/error/serious work or sleeping!
const seriousWorkLock = computed(() => {
  if (isSleeping.value || isScheduledResting.value) return true;
  if (urgentCount.value > 0) return true;
  if (isSeriousContextText(currentComposer.value?.text)) return true;
  if (isSeriousContextText(props.npc?.task?.title)) return true;
  return false;
});
const portraitAnimate = computed(() => !seriousWorkLock.value);

const latestEpisodic = computed(() => dossier.value?.episodicHighlights?.[0]?.summary || "");
const activeLifeBeat = computed(() => String(dossier.value?.lifeBeat || props.npc?.lifeBeat || "").trim());
const activeLifeArcTitle = computed(() => String(dossier.value?.lifeArcTitle || props.npc?.lifeArcTitle || "").trim());
const activeZoneLabel = computed(
  () => (props.npc?.zone ? getZoneLabel(props.npc.zone) : "") || dossier.value?.zoneLabel || props.groupName || props.group?.name || "办公区",
);
const activeActivityLabel = computed(() => (props.npc?.activity ? getActivityLabel(props.npc.activity) : "") || dossier.value?.activityLabel || getActivityLabel("idle"));
const moodWeather = computed(() => dossier.value?.moodWeather || props.npc?.moodWeather || "");

const tabs = computed(() => [
  { id: "chat", label: "对话", badge: 0 },
  { id: "tasks", label: "委托", badge: urgentCount.value || empTasks.value.filter((t) => !isEnded(t.status)).length },
  { id: "journal", label: "手记与关系", badge: 0 },
]);

const stick = useStickBottom(chatScroll, { reattachThreshold: 24, detachDelta: 4 });
let disposed = false;

// Shared group-bot outbox (same bucket key as GroupChat classic bot view so drafts/in-flight sends never duplicate)
const outboxCtrl = useOutbox({
  key: () => (props.groupId && employeeId.value ? `group:${props.groupId}:bot:${employeeId.value}` : ""),
  store: sharedOutboxStore,
  readonly: () => props.readonly,
  messages: serverMessages,
  markUnconfirmedOnIdle: false,
  send: async (message) => {
    const gid = message._groupId || props.groupId;
    const res = await props.api(`/groups/${encodeURIComponent(gid)}/messages`, "POST", {
      text: message.text,
      images: message.images,
      files: message.files,
      ...(message.quote?.seq ? { quoteSeq: message.quote.seq } : {}),
      clientMessageId: message.clientMessageId,
      ...(message.taskRefs?.length ? { taskRefs: message.taskRefs.map(({ id: refId, intent }) => ({ id: refId, ...(intent ? { intent } : {}) })) } : {}),
    });
    if (res && Number.isSafeInteger(res.seq)) message._confirmedSeq = res.seq;
    return res;
  },
  onSent: async (_message, _result, ctx) => {
    if (!disposed) {
      emit("group-message-sent", _message.text);
      if (ctx.isCurrent()) {
        await refreshGroupMessages(true);
        if (stick.stickToBottom.value) {
          await stick.scrollToBottom();
        }
      }
    }
  },
  onError: (err, _message, ctx) => {
    if (!disposed && ctx.isCurrent() && err && !err.aborted) {
      const msg = err.message || "发送失败";
      errorMsg.value = msg;
      emit("error", msg);
    }
  },
});

const outbox = outboxCtrl.items;
function reconcileFallbackOutbox(rows) {
  if (!outbox.value.length || !rows?.length) return;
  const seqSet = new Set(rows.map((m) => m.seq));
  const viewerId = props.user?.id;
  for (const item of [...outbox.value]) {
    if (item.sendStatus !== "sent") continue;
    if (item._confirmedSeq && seqSet.has(item._confirmedSeq)) {
      outboxCtrl.remove(item);
      continue;
    }
    const matched = rows.some((row) =>
      row.role === "user"
      && (!viewerId || row.author?.id === viewerId || row.actorId === viewerId)
      && (Number(row.seq) || 0) > (Number(item.afterSeq) || 0)
      && String(row.text || "") === String(item.text || ""),
    );
    if (matched) outboxCtrl.remove(item);
  }
}

const mergedMessages = computed(() => {
  const base = olderReferences.value.length
    ? mergeMessages(olderReferences.value, serverMessages.value)
    : serverMessages.value;
  return outboxCtrl.merge(base);
});

const foldedMessages = computed(() => foldDeliveryVersionMessages(mergedMessages.value || [], {
  taskById: effectiveTaskMap.value,
  taskStatus: mergedTaskStatus.value,
}));

const shownRows = computed(() => {
  const list = foldedMessages.value;
  const cards = chatCardVisibility(list, mergedTaskStatus.value);
  return list.map((message, index) => {
    const prev = index > 0 ? list[index - 1] : null;
    const next = index + 1 < list.length ? list[index + 1] : null;
    const continued = !message.notice && continuesPrevious(prev, message);
    const continuedNext = !message.notice && next && !next.notice && continuesPrevious(message, next);
    const groupPos = message.notice
      ? ""
      : continued && continuedNext
        ? "middle"
        : continued
          ? "last"
          : continuedNext
            ? "first"
            : "single";
    return {
      message,
      key: message.clientMessageId || (message.seq != null ? `s-${message.seq}` : `i-${index}`),
      continued,
      groupPos,
      cards: cards[index],
    };
  });
});

const lastServerSeq = computed(() => serverMessages.value.at(-1)?.seq || 0);
const groupMessagesSignal = computed(() => {
  const list = props.groupMessages || [];
  const tail = list.at(-1);
  return `${list.length}:${tail?.seq || 0}:${tail?.at || 0}`;
});

function canSwitchAuthor(author) {
  return author?.kind === "employee" && author.id !== employeeId.value && groupEmpMap.value.has(author.id);
}

function canRememberAuthor(author) {
  return author?.kind === "employee" && Boolean(groupEmpMap.value.get(author.id)?.mine);
}

function onLoadStepOutput(seq, message) {
  return loadStepOutput(props.api, `/groups/${encodeURIComponent(props.groupId)}/messages`, seq, "", message);
}

function quoteMessage(quote) {
  quoted.value = quote;
  void nextTick(() => composerInput.value?.focus());
}

function refillMessage(message) {
  if (props.readonly || !message) return;
  const text = String(message.displayText || message.text || "");
  if (text) draft.value = draft.value ? `${draft.value}\n${text}` : text;
  if (message.quote && !quoted.value) quoted.value = message.quote;
  if (message.taskRefs?.length) {
    for (const refItem of message.taskRefs) addTaskRef(refItem);
  }
  void nextTick(() => composerInput.value?.focus());
}

function mentionMember(name) {
  if (!props.readonly && name) composerInput.value?.mention(name);
}

function addTaskRef(task) {
  if (!task?.id) return;
  const list = [
    ...taskRefs.value.filter((item) => item.id !== task.id),
    {
      id: task.id,
      title: task.text || task.title || task.id,
      status: task.status,
      chainId: task.chainId,
      chainSeq: task.chainSeq,
      employeeId: task.employeeId,
    },
  ];
  taskRefs.value = list.slice(-5);
}

function removeTaskRef(id) {
  taskRefs.value = taskRefs.value.filter((item) => item.id !== id);
}

function openRefTask(refItem) {
  if (!refItem?.id) return;
  const ownerId = refItem.employeeId || findTaskOwner(refItem.id) || employeeId.value;
  emit("open-task", { employeeId: ownerId, taskId: refItem.id, title: refItem.title });
}

function findTaskOwner(taskId) {
  for (const m of props.workMembers || []) {
    if ((m.tasks || []).some((t) => t.id === taskId)) return m.id;
  }
  return "";
}

function openMessageTask(message, taskId, target) {
  const ownerId = findTaskOwner(taskId) || (message?.author?.kind === "employee" ? message.author.id : "") || employeeId.value;
  const card = (message?.tasks || []).find((t) => t.id === taskId) || (message?.taskRefs || []).find((t) => t.id === taskId);
  emit("open-task", { employeeId: ownerId, taskId, title: card?.title || "", ...(target?.view ? { target } : {}) });
}

async function rememberGroupMessage(message) {
  const empId = message?.author?.kind === "employee" ? message.author.id : "";
  if (props.readonly || !empId || !canRememberAuthor(message.author) || !message?.text) return false;
  const claim = String(message.displayText || message.text).replace(/\s+/g, " ").trim();
  const short = [...claim].slice(0, 200).join("");
  try {
    await props.api(`/employees/${encodeURIComponent(empId)}`, "POST", {
      action: "memory_propose",
      claim: short,
      memoryKind: "preference",
      memoryScene: "group",
      source: "ui",
    });
    emit("notice", `已保存到「${message.author?.name || "热心市民"}」的记忆`);
    return true;
  } catch (e) {
    errorMsg.value = e?.message || "保存记忆失败";
    return false;
  }
}

async function jumpTo(seq) {
  const root = chatScroll.value;
  const gid = props.groupId;
  const eid = employeeId.value;
  if (!root || !gid || !eid || !Number.isSafeInteger(seq) || seq < 1) return;
  const findDrawerTarget = (targetSeq) => {
    const matched = shownRows.value.find((row) => row.message.seq === targetSeq || row.message.foldedSeqs?.includes(targetSeq));
    return root.querySelector(`[data-message-seq="${matched?.message.seq ?? targetSeq}"]`);
  };
  let target = findDrawerTarget(seq);
  if (!target) {
    try {
      const res = await props.api(
        `/groups/${encodeURIComponent(gid)}/messages?before=${seq + 1}&limit=1&employeeId=${encodeURIComponent(eid)}&stepSummaries=1`,
      );
      if (disposed || props.groupId !== gid || employeeId.value !== eid) return;
      const source = (res?.messages || []).find((row) => row.seq === seq);
      if (source) {
        olderReferences.value = mergeMessages(olderReferences.value, [source]);
        if (res.taskStatus) serverTaskStatus.value = { ...serverTaskStatus.value, ...res.taskStatus };
        if (res.taskMeta) serverTaskMeta.value = { ...serverTaskMeta.value, ...res.taskMeta };
        await nextTick();
        target = findDrawerTarget(seq);
      }
    } catch {}
  }
  if (!target) {
    errorMsg.value = "原消息暂不可见或已不存在";
    return;
  }
  stick.unlock();
  target.scrollIntoView({ block: "center", behavior: "instant" });
  target.focus({ preventScroll: true });
}

let msgToken = 0;
let serverUpdateRev = 0;
async function loadGroupMessages(scrollToEnd = true) {
  const gid = props.groupId;
  const eid = employeeId.value;
  if (!gid || !eid || !props.api) return;
  const token = ++msgToken;
  messagesLoading.value = true;
  try {
    const res = await props.api(
      `/groups/${encodeURIComponent(gid)}/messages?limit=80&employeeId=${encodeURIComponent(eid)}&stepSummaries=1`,
    );
    if (disposed || token !== msgToken || props.groupId !== gid || employeeId.value !== eid) return;
    const rows = Array.isArray(res?.messages) ? res.messages : [];
    serverUpdateRev = Number.isSafeInteger(res?.updateRev) ? Math.max(0, res.updateRev) : 0;
    serverMessages.value = rows;
    hasMoreMessages.value = Boolean(res?.hasMore);
    serverTaskStatus.value = res?.taskStatus || {};
    serverTaskMeta.value = res?.taskMeta || {};
    reconcileFallbackOutbox(rows);
    messagesLoaded.value = true;
    if (scrollToEnd) {
      await nextTick();
      if (!disposed && token === msgToken) await stick.scrollToBottom({ force: true });
    }
  } catch (e) {
    if (!disposed && token === msgToken) {
      messagesLoaded.value = true;
      errorMsg.value = e?.message || "加载群聊消息失败";
    }
  } finally {
    if (!disposed && token === msgToken) messagesLoading.value = false;
  }
}

function refreshGroupMessages(forceScroll = false) {
  return drawerReads(JSON.stringify([props.groupId, employeeId.value]), forceScroll);
}
const drawerReads = liveRead(readGroupMessages);
async function readGroupMessages(signal, forceScroll) {
  const gid = props.groupId;
  const eid = employeeId.value;
  if (!gid || !eid || !props.api) return;
  if (!messagesLoaded.value) {
    await loadGroupMessages(true);
    return;
  }
  const after = lastServerSeq.value;
  const prevCount = foldedMessages.value.length;
  const token = msgToken;
  try {
    const revParam = serverUpdateRev > 0 ? `&updatedAfter=${serverUpdateRev}` : "";
    const query = after > 0
      ? `after=${after}${revParam}&employeeId=${encodeURIComponent(eid)}&stepSummaries=1`
      : `limit=80&employeeId=${encodeURIComponent(eid)}&stepSummaries=1`;
    const res = await props.api(`/groups/${encodeURIComponent(gid)}/messages?${query}`, "GET", undefined, { signal });
    if (disposed || token !== msgToken || props.groupId !== gid || employeeId.value !== eid) return;
    const incoming = Array.isArray(res?.messages) ? res.messages : [];
    if (Number.isSafeInteger(res?.updateRev)) serverUpdateRev = Math.max(serverUpdateRev, res.updateRev);
    if (res?.taskStatus) serverTaskStatus.value = { ...serverTaskStatus.value, ...res.taskStatus };
    if (res?.taskMeta) serverTaskMeta.value = { ...serverTaskMeta.value, ...res.taskMeta };
    if (incoming.length) {
      const merged = after > 0 ? mergeMessages(serverMessages.value, incoming) : incoming;
      serverMessages.value = merged;
      reconcileFallbackOutbox(merged);
      const added = Math.max(0, foldedMessages.value.length - prevCount);
      if (forceScroll || (added > 0 && stick.stickToBottom.value)) {
        await nextTick();
        if (!disposed && token === msgToken) await stick.scrollToBottom({ force: forceScroll });
      } else if (added > 0) {
        void stick.notifyNewMessages(added);
      }
    } else if (after === 0) {
      reconcileFallbackOutbox(serverMessages.value);
    }
  } catch (e) {
    if (!disposed && token === msgToken && !e?.aborted) errorMsg.value = e?.message || "同步消息失败";
  }
}

async function loadOlderMessages() {
  const gid = props.groupId;
  const eid = employeeId.value;
  const oldest = serverMessages.value[0]?.seq;
  if (!gid || !eid || !oldest || loadingOlder.value || !hasMoreMessages.value) return;
  loadingOlder.value = true;
  const token = msgToken;
  try {
    await stick.preservePosition(async () => {
      const res = await props.api(
        `/groups/${encodeURIComponent(gid)}/messages?before=${oldest}&limit=80&employeeId=${encodeURIComponent(eid)}&stepSummaries=1`,
      );
      if (disposed || token !== msgToken || props.groupId !== gid || employeeId.value !== eid) return;
      const incoming = Array.isArray(res?.messages) ? res.messages : [];
      serverMessages.value = mergeMessages(incoming, serverMessages.value);
      hasMoreMessages.value = Boolean(res?.hasMore);
      if (res?.taskStatus) serverTaskStatus.value = { ...serverTaskStatus.value, ...res.taskStatus };
      if (res?.taskMeta) serverTaskMeta.value = { ...serverTaskMeta.value, ...res.taskMeta };
    });
  } catch (e) {
    if (!disposed) errorMsg.value = e?.message || "加载更早消息失败";
  } finally {
    if (!disposed) loadingOlder.value = false;
  }
}

let loadToken = 0;
async function loadDossier() {
  const id = employeeId.value;
  if (!id || !props.api || !props.groupId) return;
  const token = ++loadToken;
  dossierLoading.value = true;
  errorMsg.value = "";
  try {
    const res = await props.api(`/groups/${encodeURIComponent(props.groupId)}/town/npcs/${encodeURIComponent(id)}/dossier`);
    if (token === loadToken) dossier.value = res;
  } catch {}
  if (token === loadToken) dossierLoading.value = false;
}

function applyInitialDraft(text) {
  const clean = String(text || "").trim();
  if (!clean || !employeeId.value) return;
  const c = getComposerFor(employeeId.value);
  c.text = clean;
  c.focusTick = (c.focusTick || 0) + 1;
  activeTab.value = "chat";
}

watch(() => currentComposer.value?.focusTick, (v) => {
  if (v) void nextTick(() => composerInput.value?.focus());
});

watch(employeeId, () => {
  sheetExpanded.value = false;
  activeTab.value = normalizeDrawerTab(activeTab.value);
  dossier.value = null;
  localSleeping.value = null;
  stoppingReply.value = false;
  serverMessages.value = [];
  olderReferences.value = [];
  serverTaskStatus.value = {};
  serverTaskMeta.value = {};
  hasMoreMessages.value = false;
  messagesLoaded.value = false;
  void loadDossier();
  void loadGroupMessages(true);
}, { immediate: true });

watch(groupMessagesSignal, () => {
  if (messagesLoaded.value && employeeId.value) {
    void refreshGroupMessages(false);
  }
});

watch(isRunningInGroup, (running, prev) => {
  if (!running) stoppingReply.value = false;
  if (prev && !running && employeeId.value) {
    void refreshGroupMessages(false);
  }
});

watch(() => props.initialDraft, (val) => {
  if (val) applyInitialDraft(val);
}, { immediate: true });

watch(() => props.initialTab, (val) => {
  if (val) activeTab.value = normalizeDrawerTab(val);
});

watch(activeTab, (tab) => {
  if (tab === "chat" && employeeId.value) {
    void nextTick(() => {
      if (stick.stickToBottom.value) void stick.scrollToBottom({ force: true });
    });
  }
});

const {
  uploading,
  progress: uploadProgress,
  queuedCount: uploadQueuedCount,
  dragging,
  upload,
  paste,
  dragenter,
  dragover,
  dragleave,
  drop,
  cancelUpload,
} = useAttachmentInput(async (picked, ctx) => {
  const eid = employeeId.value;
  const target = currentComposer.value;
  errorMsg.value = "";
  try {
    const items = await readAttachments(picked, target.attachments, {
      csrf: props.csrf,
      signal: ctx.signal,
      onProgress: ctx.onProgress,
    });
    if (employeeId.value === eid) target.attachments.push(...items);
  } catch (e) {
    if (!isUploadAborted(e)) errorMsg.value = e?.message || String(e);
  }
});

function attachmentThumbSrc(file) {
  if (!file) return "";
  return file.previewUrl || file.url || (file.data ? `data:${file.mime};base64,${file.data}` : "");
}

function previewAttachment(file, event) {
  if (!isImage(file)) return;
  const imageItems = files.value
    .filter(isImage)
    .map((item) => ({ src: attachmentThumbSrc(item), alt: item.name || "附件图片" }))
    .filter((item) => item.src);
  const src = attachmentThumbSrc(file);
  const idx = Math.max(0, imageItems.findIndex((item) => item.src === src));
  openImageLightbox({ src, alt: file.name || "附件图片", items: imageItems, index: idx, trigger: event?.currentTarget });
}

function removeComposerFile(index) {
  removeAttachment(files.value, index);
}

async function sendGroupMessage() {
  const target = currentComposer.value;
  const gid = props.groupId;
  const rawText = String(target.text || "").trim();
  const items = [...(target.attachments || [])];
  const quote = target.quote;
  const refs = [...(target.taskRefs || [])];
  if ((!rawText && !items.length) || props.readonly || uploading.value || !gid) return;
  errorMsg.value = "";
  const text = commandTextForBot(rawText, npcName.value, items.length > 0);
  const payload = attachmentPayload(items);
  const draftMsg = {
    role: "user",
    text,
    ...payload,
    quote,
    ...(refs.length ? { taskRefs: refs } : {}),
    ...(props.user
      ? {
          author: {
            kind: "user",
            id: props.user.id,
            name: props.user.name || props.user.username || "我",
            avatar: props.user.avatar || "",
          },
        }
      : {}),
    afterSeq: lastServerSeq.value,
    _groupId: gid,
  };
  try {
    const promise = outboxCtrl.enqueue(draftMsg);
    target.text = "";
    clearAttachments(target.attachments);
    target.quote = undefined;
    target.taskRefs = [];
    void stick.scrollToBottom({ force: true });
    void nextTick(() => composerInput.value?.focus());
    return promise;
  } catch (e) {
    errorMsg.value = e?.message || "发送失败";
  }
}

function retryMessage(message) {
  return outboxCtrl.retry(message);
}

function onComposerKeydown(e) {
  if (isImeEvent(e) || hasActionModifier(e)) return;
  if (e.key === "Enter" && !e.shiftKey && !isCoarsePointerDevice()) {
    e.preventDefault();
    void sendGroupMessage();
  }
}

function startQuickWork() {
  void nextTick(() => composerInput.value?.focus());
}

async function stopGroupReply() {
  if (!canStopReply.value || stoppingReply.value || !props.groupId || !employeeId.value) return;
  stoppingReply.value = true;
  errorMsg.value = "";
  clearTimeout(stoppingReplyTimer);
  stoppingReplyTimer = setTimeout(() => {
    clearStoppingReply();
  }, 10000);
  try {
    await props.api(`/groups/${encodeURIComponent(props.groupId)}/cancel`, "POST", {
      employeeId: employeeId.value,
    });
    if (!isRunningInGroup.value) clearStoppingReply();
  } catch (e) {
    clearStoppingReply();
    if (!e?.aborted) errorMsg.value = e?.message || "停止回复失败";
  }
}

async function toggleSleep(next) {
  if (!isMine.value || sleepSaving.value || !employeeId.value) return;
  const wasScheduled = sleepSource.value === "schedule";
  sleepSaving.value = true;
  errorMsg.value = "";
  try {
    await props.api(`/employees/${encodeURIComponent(employeeId.value)}/control`, "POST", {
      action: "settings",
      sleeping: Boolean(next),
    });
    localSleeping.value = Boolean(next);
    emit("employee-updated", employeeId.value);
    if (next) {
      emit("notice", "已开启睡眠模式，成员已前往卧室安睡");
    } else if (wasScheduled) {
      emit("notice", "已一键叫醒成员，本时段内不再自动休眠");
    } else {
      emit("notice", "已一键叫醒成员，返回工作室继续协作");
    }
  } catch (e) {
    errorMsg.value = e?.message || "切换睡眠状态失败";
  } finally {
    sleepSaving.value = false;
  }
}

async function claimTaskTrophy(task) {
  if (props.readonly || claimedTaskIds.value.has(task.id) || claimingIds.value.has(task.id)) return;
  const next = new Set(claimingIds.value);
  next.add(task.id);
  claimingIds.value = next;
  try {
    const trophy = await props.api(`/groups/${encodeURIComponent(props.groupId)}/town/trophies`, "POST", {
      taskId: task.id,
    });
    emit("trophy-claimed", trophy);
    emit("notice", `🏆 已将「${trophy.title}」摆上工作室纪念架`);
  } catch (e) {
    errorMsg.value = e?.message || "留念失败";
  } finally {
    const after = new Set(claimingIds.value);
    after.delete(task.id);
    claimingIds.value = after;
  }
}

function onKeydown(e) {
  if (e.key === "Escape") {
    if (typeof document !== "undefined" && document.querySelector(".town-task-backdrop, .vega-lightbox")) return;
    e.preventDefault();
    e.stopPropagation();
    emit("close");
  }
}

function onWindowResize() {
  compactComposer.value = isCompactDrawerViewport();
  if (!isMobileSheetViewport() && sheetExpanded.value) {
    sheetExpanded.value = false;
  }
  emitSheetHeight();
}

onMounted(() => {
  compactComposer.value = isCompactDrawerViewport();
  window.addEventListener("keydown", onKeydown, true);
  window.addEventListener("resize", onWindowResize, { passive: true });
  if (typeof ResizeObserver === "function" && drawerEl.value) {
    sheetResizeObserver = new ResizeObserver(() => {
      if (!disposed) emitSheetHeight();
    });
    sheetResizeObserver.observe(drawerEl.value);
  }
  scheduleSheetHeightEmit();
});
onBeforeUnmount(() => {
  drawerReads.cancel();
  disposed = true;
  clearStoppingReply();
  clearTimeout(sheetTransitionTimer);
  if (sheetResizeObserver) {
    try { sheetResizeObserver.disconnect(); } catch {}
    sheetResizeObserver = null;
  }
  if (lastEmittedSheetHeight !== 0) {
    lastEmittedSheetHeight = 0;
    emit("sheet-height-change", 0);
  }
  for (const c of composersByEmp.values()) clearAttachments(c.attachments);
  window.removeEventListener("keydown", onKeydown, true);
  window.removeEventListener("resize", onWindowResize);
});
</script>

<template>
  <div class="npc-drawer-host" :data-town-theme="theme === 'ink-dark' ? 'dark' : 'light'">
    <div class="npc-sheet-backdrop" aria-hidden="true" @click="emit('close')"></div>
    <aside
      ref="drawerEl"
      class="npc-drawer"
      :class="{ 'is-expanded': sheetExpanded, 'is-dragging-sheet': isDraggingSheet }"
      :style="sheetDragStyle"
      :data-town-theme="theme === 'ink-dark' ? 'dark' : 'light'"
      role="dialog"
      aria-modal="false"
      :aria-label="`${npcName} 成员抽屉`"
    >
      <!-- Mobile Bottom-Sheet Drag/Tap Grabber -->
      <button
        type="button"
        class="sheet-grabber"
        :aria-expanded="sheetExpanded"
        :aria-label="sheetExpanded ? '收起成员抽屉' : '展开成员抽屉'"
        @click="onGrabberClick"
        @pointerdown="onGrabberPointerDown"
        @pointermove="onGrabberPointerMove"
        @pointerup="finishGrabberGesture($event, false)"
        @pointercancel="finishGrabberGesture($event, true)"
      >
        <span class="sheet-grabber-bar" aria-hidden="true"></span>
      </button>

      <!-- Refined Modern Glass Colleague Header -->
    <header class="drawer-header">
      <div class="portrait-frame" :class="{ calm: seriousWorkLock }">
        <EmployeeAvatar :employee-id="employeeId" :avatar="npcAvatar" :name="npcName" :animate="portraitAnimate" />
        <span v-if="seriousWorkLock && !isSleeping && !isScheduledResting" class="calm-badge" title="正在处理严肃事务，立绘已切换为专注倾听态">专注</span>
        <span v-else-if="isSleeping" class="calm-badge sleep" :title="sleepStatusText || '正在卧室安睡'">🌙</span>
        <span v-else-if="isScheduledResting" class="calm-badge rest" :title="restBadgeText">{{ restState === "nap" ? "😴" : "🌙" }}</span>
      </div>

      <div class="drawer-meta">
        <div class="name-row">
          <h2>{{ npcName }}</h2>
          <span class="role-pill">{{ roleTitle }}</span>
          <MoodWeather v-if="moodWeather" :weather="moodWeather" />
        </div>

        <div class="status-pills">
          <span class="zone-pill">📍 {{ activeZoneLabel }}</span>
          <span class="act-pill">{{ activeActivityLabel }}</span>
          <span v-if="isSleeping" class="manual-sleep-pill" :title="sleepStatusText">{{ sleepPillText }}</span>
          <span v-else-if="isRecentlyWoken" class="woken-pill">⏰ 已叫醒 · 暂不自动休息</span>
          <span v-if="dossier?.relationshipTitle" class="rel-pill">✦ {{ dossier.relationshipTitle }}</span>
        </div>

        <p v-if="latestEpisodic" class="episodic-quote" :title="latestEpisodic">
          「{{ latestEpisodic }}」
        </p>
      </div>

      <div class="header-controls">
        <button
          v-if="canConfigureCapabilities"
          type="button"
          class="mini-glass-btn"
          title="工作原则 / 技能 / MCP 配置"
          aria-label="工作原则、技能与 MCP 配置"
          @click="emit('open-capabilities', groupEmp || { id: employeeId, name: npcName, avatar: npcAvatar, mine: isMine })"
        >
          <Icon name="settings" :size="14" />
        </button>
        <button type="button" class="mini-glass-btn" title="镜头定位到该同事" aria-label="定位同事" @click="emit('fly-to', employeeId)">
          🎯
        </button>
        <button type="button" class="mini-glass-btn" title="关闭抽屉 (Esc)" aria-label="关闭抽屉" @click="emit('close')">
          <Icon name="close" :size="14" />
        </button>
      </div>
    </header>

    <!-- Hard Sleep Mode Status & Owner One-Click Wake Bar (mutually exclusive with scheduled town rest) -->
    <div v-if="isSleeping" class="drawer-sleep-strip" role="status">
      <div class="drawer-sleep-info">
        <span class="drawer-sleep-title">{{ sleepStatusText }}</span>
        <span class="drawer-sleep-sub">{{ npcName }} 当前处于睡眠模式，暂不响应群内消息</span>
      </div>
      <button v-if="isMine && !readonly" type="button" class="sleep-wake-btn" :disabled="sleepSaving" @click="toggleSleep(false)">
        <Icon name="sun" :size="13" />
        <span>{{ sleepSaving ? "叫醒中…" : "一键叫醒" }}</span>
      </button>
    </div>

    <!-- Cozy Scheduled-Rest Status & Wake-Up Bar (hidden during hibernation or normal work) -->
    <div v-else-if="isScheduledResting" class="rest-status-bar" role="status">
      <span class="rest-status-pill">{{ restBadgeText }}</span>
      <div v-if="canWakeScheduledRest" class="rest-wake-actions">
        <button
          type="button"
          class="wake-primary-btn"
          :disabled="waking"
          @click="emit('wake-npc', { employeeId, destination: 'desk' })"
        >
          {{ waking ? "叫醒中…" : "叫醒干活" }}
        </button>
        <button
          type="button"
          class="wake-coffee-btn"
          :disabled="waking"
          title="叫醒并请 TA 先去咖啡吧喝杯咖啡提神"
          @click="emit('wake-npc', { employeeId, destination: 'coffee' })"
        >
          ☕ 叫醒喝杯咖啡
        </button>
      </div>
    </div>

    <!-- 3 Compact Tabs: 对话 | 委托 | 手记与关系 -->
    <nav class="drawer-tabs" role="tablist" aria-label="成员页签">
      <button
        v-for="tab in tabs"
        :key="tab.id"
        type="button"
        class="d-tab"
        :class="{ active: activeTab === tab.id }"
        @click="activeTab = tab.id"
      >
        <span>{{ tab.label }}</span>
        <span v-if="tab.badge > 0" class="d-badge" :class="{ urgent: tab.id === 'tasks' && urgentCount > 0 }">{{ tab.badge }}</span>
      </button>
    </nav>

    <p v-if="errorMsg" class="drawer-error" role="alert">{{ errorMsg }}</p>

    <!-- TAB 1: IN-GROUP @-MENTION CHAT (never private DM!) -->
    <div
      v-if="activeTab === 'chat'"
      class="drawer-pane chat-pane"
      :class="{ 'is-dragging': dragging && !readonly }"
      @dragenter="!readonly && dragenter($event)"
      @dragover="!readonly && dragover($event)"
      @dragleave="!readonly && dragleave($event)"
      @drop="!readonly && drop($event)"
    >
      <div class="group-chat-strip">
        <span class="group-at-badge">群聊 @{{ npcName }}</span>
        <span class="group-at-tip">发往「{{ group?.name || "当前群聊" }}」并自动 @，非私聊</span>
        <span v-if="!isMine" class="guest-tag">其他成员邀请</span>
      </div>

      <div class="drawer-chat-stage">
        <div ref="chatScroll" class="drawer-chat-scroll" aria-live="polite" :aria-busy="messagesLoading && !messagesLoaded">
          <div v-if="hasMoreMessages" class="drawer-older-wrap">
            <button type="button" class="glass-sm-btn" :disabled="loadingOlder" @click="loadOlderMessages">
              {{ loadingOlder ? "正在加载更早消息…" : "加载更早消息" }}
            </button>
          </div>

          <div v-if="messagesLoading && !messagesLoaded && !shownRows.length" class="drawer-loading">
            正在读取群内对话记录…
          </div>

          <div v-else-if="messagesLoaded && !shownRows.length && !isRunningInGroup" class="drawer-chat-empty">
            <strong>在群里 @{{ npcName }} 开始协作</strong>
            <p>直接在这里发消息会自动发送到「{{ group?.name || "当前群聊" }}」并 @{{ npcName }}，群成员同步可见。</p>
            <div class="empty-quick-actions">
              <button v-if="!readonly" type="button" class="glass-sm-btn" @click="startQuickWork">+ 交代新工作</button>
              <button type="button" class="glass-sm-btn" @click="activeTab = 'tasks'">≡ 查看工作进度</button>
            </div>
          </div>

          <div v-else class="drawer-msg-list">
            <div v-for="row in shownRows" :key="row.key" class="drawer-msg-row">
              <p v-if="row.message.notice" class="drawer-notice" :data-message-seq="row.message.seq">{{ row.message.text }}</p>
              <ChatMessage
                v-else
                :message="row.message"
                :continued="row.continued"
                :group-pos="row.groupPos"
                :avatars="resolvedAvatars"
                :hidden-task-ids="row.cards?.hiddenTaskIds"
                :hide-step-output="row.cards?.hideStepOutput"
                :hide-delivery-versions="readonly && !canRememberAuthor(row.message.author)"
                :viewer-id="user?.id"
                :group-id="groupId"
                :report-api="readonly ? undefined : api"
                :task-status="mergedTaskStatus"
                :task-by-id="effectiveTaskMap"
                :load-step-output="onLoadStepOutput"
                :open-author="canSwitchAuthor(row.message.author)"
                :mention-author="!readonly"
                :employee-id="row.message.author?.id"
                :name="row.message.author?.name"
                :quotable="!readonly"
                :rememberable="!readonly && canRememberAuthor(row.message.author)"
                :remember-action="rememberGroupMessage"
                @quote="quoteMessage"
                @refill="refillMessage"
                @jump="jumpTo"
                @task="(id, target) => openMessageTask(row.message, id, target)"
                @retry="retryMessage"
                @author="emit('select-npc', $event)"
                @mention="mentionMember"
              />
            </div>

            <article v-if="isRunningInGroup" class="drawer-typing" role="status" :aria-label="npcName + ' 正在群里回复'">
              <span class="drawer-typing-ava" aria-hidden="true">
                <EmployeeAvatar :employee-id="employeeId" :name="npcName" :avatar="npcAvatar" />
              </span>
              <div class="drawer-typing-body">
                <div class="drawer-typing-head">
                  <strong>{{ npcName }}</strong>
                  <span>正在群里回复</span>
                  <button
                    v-if="canStopReply"
                    type="button"
                    class="glass-sm-btn danger-stop"
                    :disabled="stoppingReply"
                    @click="stopGroupReply"
                  >
                    {{ stoppingReply ? "停止中…" : "停止" }}
                  </button>
                </div>
                <div class="drawer-typing-dots"><span class="typing-dots" aria-hidden="true"><i></i><i></i><i></i></span></div>
              </div>
            </article>
          </div>
        </div>

        <button
          v-if="stick.showJumpButton.value"
          type="button"
          class="drawer-jump-bottom"
          :aria-label="stick.unreadCount.value > 0 ? `${stick.unreadCount.value} 条新消息，回到底部` : '回到底部'"
          @click="stick.jumpToBottom('smooth')"
        >
          <Icon name="down" :size="13" />
          <span>{{ stick.unreadCount.value > 0 ? `${stick.unreadCount.value} 条新消息` : "回到底部" }}</span>
        </button>

        <div v-if="dragging && !readonly" class="drawer-drop-overlay" aria-hidden="true">
          <span>松开鼠标添加附件</span>
        </div>
      </div>

      <p v-if="readonly" class="drawer-readonly-note">
        <Icon name="lock" :size="13" />
        <span>只读账号只能查看群内对话。</span>
      </p>

      <form v-else class="drawer-composer" :class="{ dragging }" @paste="paste" @submit.prevent="sendGroupMessage">
        <ComposerTaskRefs :refs="taskRefs" @open="openRefTask" @remove="removeTaskRef" />
        <ComposerQuote v-if="quoted" :quote="quoted" @jump="jumpTo" @remove="quoted = undefined" />
        <div v-if="uploading" class="drawer-upload-bar" role="status" aria-live="polite">
          <span>正在上传附件{{ uploadQueuedCount > 1 ? `（${uploadQueuedCount} 个）` : "" }}… {{ uploadProgress }}%</span>
          <button type="button" class="glass-sm-btn" @click="cancelUpload">取消</button>
        </div>
        <div v-if="files.length" class="drawer-attachments">
          <div v-for="(file, index) in files" :key="(file.previewUrl || file.name || '') + '-' + index" class="attachment-chip" :class="{ 'has-thumb': isImage(file) && attachmentThumbSrc(file) }">
            <button v-if="isImage(file) && attachmentThumbSrc(file)" type="button" class="attach-thumb-btn" :title="'预览 ' + file.name" @click="previewAttachment(file, $event)">
              <img :src="attachmentThumbSrc(file)" :alt="file.name" class="attach-thumb" />
            </button>
            <span v-else class="attach-file-icon" aria-hidden="true"><Icon :name="isImage(file) ? 'image' : 'file'" :size="12" /></span>
            <span class="attach-name truncate" :title="file.name">{{ file.name }}</span>
            <button type="button" class="attach-remove" :aria-label="'移除 ' + file.name" :title="'移除 ' + file.name" @click="removeComposerFile(index)"><Icon name="close" :size="12" /></button>
          </div>
        </div>
        <div class="drawer-composer-row">
          <input ref="fileInput" type="file" hidden multiple @change="upload" />
          <button type="button" class="icon attach" aria-label="添加附件" title="附件（支持拖拽或粘贴任意文件）" :disabled="uploading" @click="fileInput.click()">
            <Icon name="paperclip" :size="16" />
          </button>
          <MentionTextarea
            ref="composerInput"
            v-model="draft"
            class="composer-input"
            :members="groupMentionMembers"
            :tasks="groupTasks"
            :auto-grow="true"
            rows="1"
            maxlength="20000"
            :placeholder="composerPlaceholder"
            @keydown="onComposerKeydown"
            @pick-task="addTaskRef"
          />
          <button
            type="submit"
            class="primary drawer-send-btn"
            :disabled="(!draft.trim() && !files.length) || uploading"
            :aria-label="uploading ? '正在上传附件' : `在群里 @${npcName} 发送`"
            :title="`发送到当前群聊并 @${npcName}`"
          >
            <Icon name="send" :size="16" />
          </button>
        </div>
        <p class="drawer-composer-hint">发送到群聊并自动 @{{ npcName }} · # 引用任务 · /new 开新任务 · Enter 发送</p>
      </form>
    </div>

    <!-- TAB 2: TASKS & TROPHY CLAIM -->
    <div v-else-if="activeTab === 'tasks'" class="drawer-pane scroll-pane">
      <div v-if="!empTasks.length" class="drawer-empty-card">
        <span>📋</span>
        <strong>{{ npcName }} 当前还没有接单记录</strong>
        <p>前往任务看板发布新需求，或在对话中直接 @{{ npcName }} 安排工作即可。</p>
      </div>
      <div v-else class="drawer-task-list">
        <template v-for="group in groupedEmpTasks" :key="group.kind === 'single' ? group.task.id : 'chain-' + group.chainId">
          <article
            v-if="group.kind === 'single'"
            class="drawer-task-card"
            :class="{ urgent: needsAttention(group.task.status) }"
          >
            <div class="dt-top" @click="emit('open-task', { employeeId, taskId: group.task.id, title: group.task.displayTitle })">
              <span class="dt-status" :class="'tone-' + taskTone(group.task.status)">
                <template v-if="needsAttention(group.task.status)">[!] </template>{{ taskLabel(group.task.status) }}
              </span>
              <time :title="formatRelativeAge(group.task.finishedAt || group.task.createdAt)">{{ shortTime(group.task.finishedAt || group.task.createdAt) }}</time>
            </div>
            <button
              type="button"
              class="dt-title-btn"
              :title="group.task.displayTitle"
              @click="emit('open-task', { employeeId, taskId: group.task.id, title: group.task.displayTitle })"
            >
              <span class="dt-title-text">{{ group.task.displayTitle }}</span>
            </button>
            <p v-if="taskPreviewNote(group.task)" class="dt-note" :title="taskPreviewNote(group.task)">{{ taskPreviewNote(group.task) }}</p>
            <div class="dt-actions">
              <button
                type="button"
                class="glass-sm-btn"
                @click="emit('open-task', { employeeId, taskId: group.task.id, title: group.task.displayTitle })"
              >
                {{ needsAttention(group.task.status) ? "立即处理 →" : "查看任务详情" }}
              </button>
              <button
                v-if="(group.task.status === 'done' || group.task.status === 'sealed') && !readonly"
                type="button"
                class="amber-sm-btn"
                :disabled="claimedTaskIds.has(group.task.id) || claimingIds.has(group.task.id)"
                @click="claimTaskTrophy(group.task)"
              >
                {{ claimedTaskIds.has(group.task.id) ? "🏆 已入纪念架" : claimingIds.has(group.task.id) ? "镌刻中…" : "🏆 留念入架" }}
              </button>
            </div>
          </article>
          <article
            v-else
            class="drawer-task-card drawer-chain-card"
            :class="{ urgent: group.hasAttention }"
          >
            <button
              type="button"
              class="dt-chain-head"
              :aria-expanded="isTaskChainExpanded(group)"
              @click="toggleTaskChain(group.chainId, isTaskChainExpanded(group))"
            >
              <div class="dt-top">
                <span class="dt-status" :class="'tone-' + taskTone(group.headTask.status)">
                  <template v-if="group.hasAttention">[!] </template>{{ taskLabel(group.headTask.status) }}
                </span>
                <span class="dt-chain-meta">
                  <span class="dt-chain-pill">任务链 · {{ group.count }} 节点</span>
                  <time>{{ shortTime(group.headTask.finishedAt || group.headTask.createdAt) }}</time>
                  <Icon :name="isTaskChainExpanded(group) ? 'down' : 'right'" :size="13" />
                </span>
              </div>
              <span class="dt-title-text" :title="group.chainTitle || group.headTask.displayTitle">{{ group.chainTitle || group.headTask.displayTitle }}</span>
            </button>
            <div v-if="isTaskChainExpanded(group)" class="dt-chain-nodes">
              <div v-for="node in group.nodes" :key="node.id" class="dt-chain-node-row">
                <template v-if="!node.missing && node.task">
                  <button
                    type="button"
                    class="dt-chain-node-btn"
                    :title="node.task.displayTitle"
                    @click="emit('open-task', { employeeId, taskId: node.task.id, title: node.task.displayTitle })"
                  >
                    <span v-if="node.task.chainSeq" class="dt-chain-seq">#{{ node.task.chainSeq }}</span>
                    <span v-if="taskChainEdgeText(node)" class="dt-chain-edge">{{ taskChainEdgeText(node) }}</span>
                    <span class="dt-chain-node-title">{{ node.task.displayTitle }}</span>
                    <span class="dt-chain-node-status" :class="'tone-' + taskTone(node.task.status)">{{ taskLabel(node.task.status) }}</span>
                  </button>
                  <button
                    v-if="(node.task.status === 'done' || node.task.status === 'sealed') && !readonly"
                    type="button"
                    class="amber-sm-btn dt-node-trophy"
                    :disabled="claimedTaskIds.has(node.task.id) || claimingIds.has(node.task.id)"
                    :title="claimedTaskIds.has(node.task.id) ? '已入纪念架' : '留念入架'"
                    @click="claimTaskTrophy(node.task)"
                  >
                    {{ claimedTaskIds.has(node.task.id) ? "🏆" : "🏆 留念" }}
                  </button>
                </template>
                <span v-else class="dt-chain-missing">已删除的前置任务</span>
              </div>
            </div>
          </article>
        </template>
      </div>
    </div>

    <!-- TAB 3: ZERO-NUMBER CO-OP JOURNAL, PERSONAL LIFE BEAT & ASYMMETRIC COLLEAGUE BONDS -->
    <div v-else-if="activeTab === 'journal'" class="drawer-pane scroll-pane">
      <div v-if="dossierLoading && !dossier" class="drawer-loading">正在翻阅手记与团队印象…</div>

      <section v-if="activeLifeBeat" class="life-beat-card" aria-label="近期生活">
        <div class="life-beat-head">
          <span class="life-beat-kicker">🌿 近期生活</span>
          <span v-if="activeLifeArcTitle" class="life-arc-pill">{{ activeLifeArcTitle }}</span>
        </div>
        <p class="life-beat-text">近期生活：{{ activeLifeBeat }}</p>
      </section>

      <section class="journal-section">
        <h3>📖 共事印记</h3>
        <p v-if="!dossier?.coopJournal?.length" class="drawer-empty">你们的协作故事才刚刚起笔，一起完成交付或闲聊后会自然添上印记。</p>
        <ul v-else class="coop-timeline">
          <li v-for="entry in dossier.coopJournal" :key="entry.id">
            <span class="tl-dot" aria-hidden="true"></span>
            <div class="tl-body">
              <div class="tl-head">
                <strong>{{ entry.title }}</strong>
                <time v-if="entry.at">{{ formatShortTownDate(entry.at) }}</time>
              </div>
              <p>{{ entry.detail }}</p>
            </div>
          </li>
        </ul>
      </section>

      <section class="journal-section">
        <h3>🤝 团队关系网</h3>
        <p v-if="!dossier?.npcRelations?.length" class="drawer-empty">还没和其他同事在茶水间或休闲区深聊，稍后再来看看吧。</p>
        <div v-else class="relations-grid">
          <article v-for="rel in dossier.npcRelations" :key="rel.peerId" class="rel-card">
            <div class="rel-top">
              <span class="rel-ava">
                <EmployeeAvatar :employee-id="rel.peerId" :name="rel.peerName" :avatar="rel.peerAvatar" />
              </span>
              <strong>{{ rel.peerName }}</strong>
              <span class="rel-tag">{{ rel.tag }}</span>
            </div>
            <div class="rel-views">
              <p><span class="view-who">{{ npcName }} 眼里的 TA：</span>{{ rel.myImpression }}</p>
              <p><span class="view-who">{{ rel.peerName }} 眼里的 TA：</span>{{ rel.theirImpression }}</p>
            </div>
            <ul v-if="rel.sharedMoments?.length" class="rel-moments">
              <li v-for="(m, i) in rel.sharedMoments" :key="i">✦ {{ m }}</li>
            </ul>
          </article>
        </div>
      </section>

      <section v-if="dossier?.episodicHighlights?.length" class="journal-section">
        <h3>🪶 近期工作室见闻</h3>
        <ul class="episodic-list">
          <li v-for="ep in dossier.episodicHighlights" :key="ep.id">
            <span class="ep-zone">{{ ep.zone ? getZoneLabel(ep.zone) : (groupName || group?.name || "办公区") }}</span>
            <span class="ep-text">{{ ep.summary }}</span>
            <time>{{ formatRelativeAge(ep.at) }}</time>
          </li>
        </ul>
      </section>
    </div>
    </aside>
  </div>
</template>

<style scoped>
.npc-drawer-host {
  position: absolute;
  inset: 0;
  z-index: 42;
  pointer-events: none;
}
.npc-sheet-backdrop {
  display: none;
}
.npc-drawer {
  position: absolute;
  top: 12px;
  right: 12px;
  bottom: 12px;
  z-index: 42;
  display: flex;
  flex-direction: column;
  width: min(480px, calc(100% - 24px));
  overflow: hidden;
  border: 1px solid rgba(15, 23, 42, 0.1);
  border-radius: 18px;
  background: rgba(255, 255, 255, 0.94);
  color: #15181e;
  box-shadow: -12px 16px 48px rgba(15, 23, 42, 0.18), 0 2px 10px rgba(15, 23, 42, 0.06);
  backdrop-filter: blur(14px) saturate(140%);
  pointer-events: auto;
}
.sheet-grabber {
  display: none;
}
.drawer-header {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 14px 16px;
  border-bottom: 1px solid rgba(15, 23, 42, 0.08);
  background: rgba(248, 250, 252, 0.86);
}
.portrait-frame {
  position: relative;
  width: 76px;
  height: 76px;
  flex: none;
  border: 1px solid rgba(15, 23, 42, 0.1);
  border-radius: 14px;
  background: linear-gradient(145deg, #f8fafc 0%, #e9eff8 100%);
  box-shadow: 0 4px 12px rgba(15, 23, 42, 0.08);
  overflow: hidden;
}
.portrait-frame.calm {
  border-color: rgba(40, 96, 225, 0.34);
}
.calm-badge {
  position: absolute;
  right: 4px;
  bottom: 4px;
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(40, 96, 225, 0.9);
  color: #ffffff;
  font-size: 9.5px;
  font-weight: 600;
  line-height: 1.4;
}
.calm-badge.sleep {
  background: rgba(51, 65, 85, 0.88);
}
.calm-badge.rest {
  background: rgba(79, 70, 229, 0.88);
}
.woken-pill {
  padding: 1px 7px;
  border: 1px solid rgba(217, 119, 6, 0.24);
  border-radius: 999px;
  background: rgba(254, 243, 199, 0.78);
  color: #92400e;
  font-size: 10.5px;
  font-weight: 600;
}
.manual-sleep-pill {
  padding: 1px 7px;
  border-radius: 999px;
  background: rgba(51, 65, 85, 0.1);
  color: #475569;
  font-size: 10.5px;
  font-weight: 600;
}
.rest-status-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  padding: 8px 14px;
  border-bottom: 1px solid rgba(99, 102, 241, 0.14);
  background: linear-gradient(90deg, rgba(238, 242, 255, 0.88) 0%, rgba(254, 243, 199, 0.52) 100%);
}
.rest-status-pill {
  font-size: 11.5px;
  font-weight: 600;
  color: #3730a3;
}
.rest-wake-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.wake-primary-btn {
  height: 26px;
  min-height: 26px;
  padding: 0 11px;
  border: 1px solid rgba(217, 119, 6, 0.36);
  border-radius: 999px;
  background: #f59e0b;
  color: #ffffff;
  font-size: 11.5px;
  font-weight: 700;
  cursor: pointer;
  transition: background 0.14s ease, transform 0.12s ease;
}
.wake-primary-btn:hover:not(:disabled) {
  background: #d97706;
  transform: translateY(-0.5px);
}
.wake-coffee-btn {
  height: 26px;
  min-height: 26px;
  padding: 0 9px;
  border: 1px solid rgba(15, 23, 42, 0.12);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.86);
  color: #475569;
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
  transition: background 0.14s ease, border-color 0.14s ease;
}
.wake-coffee-btn:hover:not(:disabled) {
  background: #ffffff;
  border-color: rgba(180, 83, 9, 0.34);
  color: #92400e;
}
.wake-primary-btn:disabled,
.wake-coffee-btn:disabled {
  opacity: 0.58;
  cursor: not-allowed;
}
.drawer-meta {
  flex: 1;
  min-width: 0;
  display: grid;
  gap: 5px;
}
.name-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.name-row h2 {
  margin: 0;
  font-size: 15.5px;
  font-weight: 700;
  letter-spacing: -0.01em;
  color: #15181e;
}
.role-pill {
  padding: 2px 8px;
  border: 1px solid rgba(40, 96, 225, 0.22);
  border-radius: 999px;
  background: rgba(40, 96, 225, 0.09);
  color: #1c4cbc;
  font-size: 10.5px;
  font-weight: 600;
}
.status-pills {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
  font-size: 11px;
}
.zone-pill {
  padding: 1px 7px;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.05);
  color: #475569;
  font-weight: 500;
}
.act-pill {
  color: #64748b;
  font-weight: 500;
}
.rel-pill {
  padding: 1px 7px;
  border-radius: 999px;
  background: rgba(217, 119, 6, 0.11);
  color: #b45309;
  font-weight: 600;
}
.episodic-quote {
  margin: 0;
  font-size: 11.5px;
  color: #64748b;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.header-controls {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: none;
}
.mini-glass-btn {
  display: inline-grid;
  place-items: center;
  width: 28px;
  height: 28px;
  min-height: 28px;
  padding: 0;
  border: 1px solid rgba(15, 23, 42, 0.1);
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.85);
  color: #475569;
  font-size: 12px;
}
.mini-glass-btn:hover {
  background: #ffffff;
  border-color: rgba(40, 96, 225, 0.3);
  color: #15181e;
}
.drawer-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 7px 12px;
  border-bottom: 1px solid rgba(15, 23, 42, 0.08);
  background: rgba(248, 250, 252, 0.65);
  overflow-x: auto;
}
.d-tab {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
  min-height: 28px;
  padding: 0 10px;
  border: 1px solid transparent;
  border-radius: 999px;
  background: transparent;
  color: #525b6d;
  font-size: 12px;
  font-weight: 600;
}
.d-tab:hover {
  background: rgba(15, 23, 42, 0.04);
  color: #15181e;
}
.d-tab.active {
  border-color: rgba(15, 23, 42, 0.08);
  background: #ffffff;
  color: #1c4cbc;
  box-shadow: 0 1px 4px rgba(15, 23, 42, 0.09);
}
.d-badge {
  padding: 0 5px;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.08);
  color: #475569;
  font-size: 10px;
}
.d-badge.urgent {
  background: #dc2626;
  color: #ffffff;
}
.drawer-error {
  margin: 8px 14px 0;
  padding: 7px 11px;
  border: 1px solid rgba(220, 38, 38, 0.3);
  border-radius: 10px;
  background: rgba(254, 242, 242, 0.92);
  color: #b91c1c;
  font-size: 12px;
}
.drawer-pane {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.chat-pane {
  position: relative;
  background: var(--surface, #ffffff);
}
.group-chat-strip {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-wrap: wrap;
  padding: 7px 14px;
  border-bottom: 1px solid rgba(15, 23, 42, 0.07);
  background: rgba(248, 250, 252, 0.78);
  font-size: 11.5px;
  flex: none;
}
.group-at-badge {
  padding: 2px 8px;
  border-radius: 999px;
  background: rgba(40, 96, 225, 0.11);
  color: #1c4cbc;
  font-weight: 700;
}
.group-at-tip {
  color: #64748b;
  flex: 1;
  min-width: 0;
}
.guest-tag {
  padding: 1px 7px;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.06);
  color: #475569;
  font-size: 10.5px;
  font-weight: 600;
}
.drawer-sleep-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 9px 14px;
  border-bottom: 1px solid rgba(79, 70, 229, 0.16);
  background: linear-gradient(90deg, rgba(238, 242, 255, 0.92) 0%, rgba(241, 245, 249, 0.92) 100%);
  color: #334155;
  font-size: 11.5px;
  flex: none;
}
.drawer-sleep-info {
  display: grid;
  gap: 2px;
  min-width: 0;
  flex: 1 1 200px;
}
.drawer-sleep-title {
  color: #312e81;
  font-size: 12px;
  font-weight: 600;
}
.drawer-sleep-sub {
  color: #64748b;
  font-size: 11px;
}
.sleep-wake-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 28px;
  padding: 0 12px;
  border: 1px solid rgba(40, 96, 225, 0.45);
  border-radius: 999px;
  background: #2860e1;
  color: #ffffff;
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
  flex: none;
  transition: background 0.14s ease, transform 0.12s ease;
}
.sleep-wake-btn:hover:not(:disabled) {
  background: #1f51c4;
  transform: translateY(-0.5px);
}
.sleep-wake-btn:disabled {
  opacity: 0.58;
  cursor: not-allowed;
}
.drawer-chat-stage {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.drawer-chat-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 12px 14px 16px;
}
.drawer-older-wrap {
  display: flex;
  justify-content: center;
  margin-bottom: 10px;
}
.drawer-chat-empty {
  display: grid;
  justify-items: start;
  gap: 8px;
  padding: 28px 14px 18px;
}
.drawer-chat-empty strong {
  font-size: 18px;
  font-weight: 700;
  color: #15181e;
}
.drawer-chat-empty p {
  margin: 0;
  font-size: 13px;
  line-height: 1.55;
  color: #64748b;
}
.empty-quick-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 6px;
}
.drawer-msg-list {
  display: grid;
  gap: 2px;
}
.drawer-notice {
  margin: 8px auto;
  text-align: center;
  font-size: 11px;
  color: #64748b;
}
.drawer-typing {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 8px 0 4px;
}
.drawer-typing-ava {
  width: 30px;
  height: 30px;
  border-radius: 50%;
  overflow: hidden;
  flex: none;
}
.drawer-typing-body {
  display: grid;
  gap: 4px;
}
.drawer-typing-head {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: #64748b;
}
.drawer-typing-head strong {
  color: #15181e;
}
.danger-stop {
  color: #b91c1c;
  border-color: rgba(220, 38, 38, 0.28);
}
.drawer-jump-bottom {
  position: absolute;
  right: 14px;
  bottom: 10px;
  z-index: 4;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 28px;
  padding: 0 11px;
  border: 1px solid rgba(15, 23, 42, 0.12);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.94);
  color: #334155;
  font-size: 11.5px;
  font-weight: 600;
  box-shadow: 0 4px 14px rgba(15, 23, 42, 0.14);
}
.drawer-drop-overlay {
  position: absolute;
  inset: 8px;
  z-index: 8;
  display: grid;
  place-items: center;
  border: 2px dashed rgba(40, 96, 225, 0.5);
  border-radius: 14px;
  background: rgba(239, 246, 255, 0.88);
  color: #1c4cbc;
  font-size: 13px;
  font-weight: 600;
  pointer-events: none;
}
.drawer-readonly-note {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0;
  padding: 10px 14px;
  border-top: 1px solid rgba(15, 23, 42, 0.08);
  color: #64748b;
  font-size: 12px;
}
.drawer-composer {
  display: grid;
  gap: 6px;
  padding: 10px 12px 10px;
  border-top: 1px solid rgba(15, 23, 42, 0.08);
  background: rgba(248, 250, 252, 0.9);
  flex: none;
}
.drawer-upload-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 11.5px;
  color: #475569;
}
.drawer-attachments {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.drawer-composer-row {
  display: flex;
  align-items: flex-end;
  gap: 6px;
  padding: 6px 8px;
  border: 1px solid rgba(15, 23, 42, 0.13);
  border-radius: 14px;
  background: #ffffff;
}
.drawer-composer-row .composer-input,
.drawer-composer-row :deep(.mention-wrap) {
  flex: 1;
  min-width: 0;
}
.drawer-composer-row :deep(textarea) {
  width: 100%;
  border: 0;
  background: transparent;
  box-shadow: none;
  padding: 5px 4px;
  font-size: 13px;
  resize: none;
}
.drawer-send-btn {
  display: inline-grid;
  place-items: center;
  width: 32px;
  height: 32px;
  min-height: 32px;
  padding: 0;
  border-radius: 50%;
  flex: none;
}
.drawer-composer-hint {
  margin: 0;
  padding: 0 2px;
  font-size: 11px;
  color: #64748b;
}
.scroll-pane {
  min-width: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 14px 16px 18px;
  gap: 16px;
}
.drawer-loading {
  padding: 24px;
  text-align: center;
  color: #64748b;
  font-size: 12.5px;
}
.drawer-empty {
  color: #64748b;
  font-size: 12px;
  line-height: 1.55;
}
.drawer-empty-card {
  display: grid;
  justify-items: center;
  gap: 6px;
  padding: 28px 16px;
  border: 1px dashed rgba(15, 23, 42, 0.16);
  border-radius: 13px;
  background: rgba(248, 250, 252, 0.72);
  text-align: center;
}
.drawer-empty-card span {
  font-size: 26px;
}
.drawer-empty-card p {
  font-size: 12px;
  color: #64748b;
}
.drawer-task-list {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 10px;
  min-width: 0;
}
.drawer-task-card {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 8px;
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  padding: 12px 13px;
  border: 1px solid rgba(15, 23, 42, 0.09);
  border-radius: 12px;
  background: #ffffff;
  box-shadow: 0 2px 8px rgba(15, 23, 42, 0.04);
}
.drawer-task-card.urgent {
  border-color: rgba(220, 38, 38, 0.34);
  background: rgba(254, 242, 242, 0.65);
}
.dt-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
  font-size: 11px;
  color: #64748b;
  cursor: pointer;
}
.dt-top time {
  flex: none;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.dt-status {
  flex: none;
  white-space: nowrap;
  padding: 2px 8px;
  border-radius: 999px;
  font-weight: 600;
  background: rgba(15, 23, 42, 0.06);
  color: #475569;
}
.dt-status.tone-warn { background: #dc2626; color: #ffffff; }
.dt-status.tone-info { background: rgba(40, 96, 225, 0.12); color: #1c4cbc; }
.dt-status.tone-ok { background: rgba(22, 131, 74, 0.12); color: #15803d; }
.dt-status.tone-danger { background: rgba(220, 38, 38, 0.12); color: #b91c1c; }
.dt-title-btn {
  display: block;
  width: 100%;
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  padding: 0;
  border: 0;
  background: transparent;
  min-height: 0;
  color: #15181e;
  font-size: 13px;
  font-weight: 600;
  text-align: left;
  white-space: normal;
  line-height: 1.45;
}
.dt-title-text {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  min-width: 0;
  overflow-wrap: anywhere;
  word-break: break-word;
  line-height: 1.45;
}
.dt-note {
  margin: 0;
  min-width: 0;
  font-size: 11.5px;
  color: #64748b;
  line-height: 1.4;
  display: -webkit-box;
  -webkit-line-clamp: 1;
  -webkit-box-orient: vertical;
  overflow: hidden;
  overflow-wrap: anywhere;
  word-break: break-word;
}
.dt-chain-head {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 7px;
  width: 100%;
  min-width: 0;
  padding: 0;
  border: 0;
  background: transparent;
  color: #15181e;
  font-size: 13px;
  font-weight: 600;
  text-align: left;
  white-space: normal;
}
.dt-chain-head:hover:not(:disabled) {
  background: transparent;
}
.dt-chain-meta {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
  color: #64748b;
  font-size: 11px;
  font-weight: 500;
}
.dt-chain-pill {
  padding: 1px 7px;
  border-radius: 999px;
  background: rgba(40, 96, 225, 0.1);
  color: #1c4cbc;
  font-size: 10.5px;
  font-weight: 600;
  white-space: nowrap;
}
.dt-chain-nodes {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 5px;
  min-width: 0;
  padding-top: 8px;
  border-top: 1px solid rgba(15, 23, 42, 0.08);
}
.dt-chain-node-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.dt-chain-node-btn {
  display: flex;
  align-items: center;
  gap: 5px;
  flex: 1 1 0%;
  min-width: 0;
  min-height: 26px;
  padding: 3px 6px;
  border: 0;
  border-radius: 7px;
  background: rgba(248, 250, 252, 0.9);
  color: #1e293b;
  font-size: 12px;
  font-weight: 500;
  justify-content: flex-start;
  overflow: hidden;
}
.dt-chain-node-btn:hover:not(:disabled) {
  background: rgba(40, 96, 225, 0.09);
  color: #15181e;
}
.dt-chain-seq {
  flex: none;
  color: #64748b;
  font-size: 10.5px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}
.dt-chain-edge {
  flex: none;
  padding: 0 5px;
  border-radius: 4px;
  background: rgba(15, 23, 42, 0.06);
  color: #475569;
  font-size: 10px;
  font-weight: 600;
}
.dt-chain-node-title {
  flex: 1 1 0%;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: left;
}
.dt-chain-node-status {
  flex: none;
  font-size: 10.5px;
  color: #64748b;
  white-space: nowrap;
}
.dt-chain-node-status.tone-ok { color: #15803d; }
.dt-chain-node-status.tone-warn { color: #dc2626; }
.dt-chain-node-status.tone-info { color: #1c4cbc; }
.dt-chain-node-status.tone-danger { color: #b91c1c; }
.dt-node-trophy {
  flex: none;
  min-height: 24px;
  padding: 0 7px;
  font-size: 10.5px;
}
.dt-chain-missing {
  font-size: 11px;
  color: #94a3b8;
  font-style: italic;
  padding: 2px 6px;
}
.dt-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.glass-sm-btn {
  min-height: 26px;
  padding: 0 10px;
  border: 1px solid rgba(15, 23, 42, 0.12);
  border-radius: 8px;
  background: rgba(248, 250, 252, 0.9);
  color: #334155;
  font-size: 11.5px;
  font-weight: 500;
}
.amber-sm-btn {
  min-height: 26px;
  padding: 0 10px;
  border: 1px solid rgba(217, 119, 6, 0.28);
  border-radius: 8px;
  background: rgba(254, 243, 199, 0.72);
  color: #92400e;
  font-size: 11.5px;
  font-weight: 600;
}
.journal-section {
  display: grid;
  gap: 8px;
}
.journal-section h3 {
  margin: 0;
  font-size: 12.5px;
  font-weight: 700;
  color: #475569;
}
.coop-timeline {
  display: grid;
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.coop-timeline li {
  display: flex;
  gap: 10px;
  padding: 10px 12px;
  border: 1px solid rgba(15, 23, 42, 0.08);
  border-radius: 11px;
  background: #ffffff;
}
.tl-dot {
  width: 7px;
  height: 7px;
  margin-top: 6px;
  border-radius: 50%;
  background: #2860e1;
  flex: none;
}
.tl-body {
  flex: 1;
  min-width: 0;
}
.tl-head {
  display: flex;
  justify-content: space-between;
  gap: 6px;
  font-size: 12.5px;
  color: #15181e;
}
.tl-head time {
  font-family: var(--mono);
  font-size: 10.5px;
  color: #64748b;
}
.tl-body p {
  margin: 3px 0 0;
  font-size: 12px;
  color: #475569;
  line-height: 1.5;
}
.relations-grid {
  display: grid;
  gap: 8px;
}
.rel-card {
  display: grid;
  gap: 7px;
  padding: 11px 12px;
  border: 1px solid rgba(15, 23, 42, 0.09);
  border-radius: 12px;
  background: #ffffff;
}
.rel-top {
  display: flex;
  align-items: center;
  gap: 8px;
}
.rel-ava {
  display: inline-grid;
  width: 24px;
  height: 24px;
  border-radius: 7px;
  overflow: hidden;
  border: 1px solid rgba(15, 23, 42, 0.1);
}
.rel-tag {
  margin-left: auto;
  padding: 2px 8px;
  border-radius: 999px;
  background: rgba(225, 29, 72, 0.09);
  color: #be123c;
  font-size: 10.5px;
  font-weight: 600;
}
.rel-views {
  display: grid;
  gap: 3px;
  font-size: 12px;
  color: #475569;
}
.view-who {
  font-weight: 600;
  color: #15181e;
}
.rel-moments {
  margin: 0;
  padding: 6px 0 0;
  border-top: 1px solid rgba(15, 23, 42, 0.06);
  list-style: none;
  font-size: 11.5px;
  color: #64748b;
  display: grid;
  gap: 2px;
}
.episodic-list {
  display: grid;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.episodic-list li {
  display: flex;
  align-items: baseline;
  gap: 8px;
  padding: 8px 11px;
  border: 1px solid rgba(15, 23, 42, 0.07);
  border-radius: 10px;
  background: #ffffff;
  font-size: 12px;
}
.ep-zone {
  flex: none;
  padding: 1px 7px;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.05);
  color: #475569;
  font-size: 10.5px;
  font-weight: 600;
}
.ep-text {
  flex: 1;
  color: #15181e;
}
.episodic-list time {
  flex: none;
  font-family: var(--mono);
  font-size: 10.5px;
  color: #64748b;
}
.life-beat-card {
  display: grid;
  gap: 5px;
  padding: 11px 13px;
  border: 1px solid rgba(22, 131, 74, 0.2);
  border-radius: 12px;
  background: linear-gradient(135deg, rgba(240, 253, 244, 0.92) 0%, rgba(248, 250, 252, 0.96) 100%);
}
.life-beat-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.life-beat-kicker {
  font-size: 11px;
  font-weight: 700;
  color: #15803d;
}
.life-arc-pill {
  padding: 1px 8px;
  border-radius: 999px;
  background: rgba(22, 131, 74, 0.1);
  color: #166534;
  font-size: 10.5px;
  font-weight: 600;
}
.life-beat-text {
  margin: 0;
  font-size: 12.5px;
  color: #1e293b;
  line-height: 1.5;
}

/* Dark Glass Theme (ink-dark) */
.npc-drawer[data-town-theme="dark"] {
  background: rgba(18, 24, 41, 0.94);
  color: #eef2ff;
  border-color: rgba(148, 174, 240, 0.18);
  box-shadow: -14px 20px 56px rgba(2, 5, 14, 0.68), inset 0 1px 0 rgba(255, 255, 255, 0.05);
}
[data-town-theme="dark"] .drawer-header {
  background: rgba(14, 19, 34, 0.88);
  border-bottom-color: rgba(148, 174, 240, 0.13);
}
[data-town-theme="dark"] .portrait-frame {
  border-color: rgba(148, 174, 240, 0.2);
  background: linear-gradient(145deg, rgba(30, 41, 70, 0.9) 0%, rgba(18, 24, 42, 0.95) 100%);
}
[data-town-theme="dark"] .role-pill,
[data-town-theme="dark"] .group-at-badge {
  border-color: rgba(122, 162, 255, 0.32);
  background: rgba(122, 162, 255, 0.16);
  color: #a9c4ff;
}
[data-town-theme="dark"] .rel-pill {
  background: rgba(245, 196, 105, 0.16);
  color: #fde68a;
}
[data-town-theme="dark"] .name-row h2,
[data-town-theme="dark"] .dt-title-btn,
[data-town-theme="dark"] .dt-chain-head,
[data-town-theme="dark"] .tl-head,
[data-town-theme="dark"] .ep-text,
[data-town-theme="dark"] .view-who,
[data-town-theme="dark"] .drawer-chat-empty strong,
[data-town-theme="dark"] .drawer-typing-head strong {
  color: #eef2ff;
}
[data-town-theme="dark"] .dt-note,
[data-town-theme="dark"] .dt-chain-meta,
[data-town-theme="dark"] .dt-chain-seq {
  color: #94a3c4;
}
[data-town-theme="dark"] .dt-chain-pill {
  background: rgba(122, 162, 255, 0.18);
  color: #a9c4ff;
}
[data-town-theme="dark"] .dt-chain-nodes {
  border-top-color: rgba(148, 174, 240, 0.14);
}
[data-town-theme="dark"] .dt-chain-node-btn {
  background: rgba(15, 20, 36, 0.72);
  color: #dce5fa;
}
[data-town-theme="dark"] .dt-chain-node-btn:hover:not(:disabled) {
  background: rgba(122, 162, 255, 0.16);
  color: #ffffff;
}
[data-town-theme="dark"] .dt-chain-edge {
  background: rgba(148, 174, 240, 0.14);
  color: #cbd5f0;
}
[data-town-theme="dark"] .life-beat-card {
  border-color: rgba(74, 222, 128, 0.24);
  background: linear-gradient(135deg, rgba(20, 48, 36, 0.56) 0%, rgba(22, 30, 50, 0.8) 100%);
}
[data-town-theme="dark"] .life-beat-kicker {
  color: #86efac;
}
[data-town-theme="dark"] .life-arc-pill {
  background: rgba(74, 222, 128, 0.16);
  color: #bbf7d0;
}
[data-town-theme="dark"] .life-beat-text {
  color: #e2e8f0;
}
[data-town-theme="dark"] .drawer-tabs,
[data-town-theme="dark"] .group-chat-strip,
[data-town-theme="dark"] .drawer-composer {
  background: rgba(14, 19, 34, 0.8);
  border-color: rgba(148, 174, 240, 0.12);
}
[data-town-theme="dark"] .drawer-sleep-strip {
  background: linear-gradient(90deg, rgba(49, 46, 129, 0.46) 0%, rgba(30, 41, 59, 0.8) 100%);
  border-bottom-color: rgba(129, 140, 248, 0.24);
  color: #cbd5e1;
}
[data-town-theme="dark"] .drawer-sleep-title {
  color: #e0e7ff;
}
[data-town-theme="dark"] .drawer-sleep-sub {
  color: #94a3c4;
}
[data-town-theme="dark"] .sleep-wake-btn {
  border-color: rgba(122, 162, 255, 0.48);
  background: #3b72f6;
  color: #ffffff;
}
[data-town-theme="dark"] .sleep-wake-btn:hover:not(:disabled) {
  background: #2860e1;
}
[data-town-theme="dark"] .drawer-composer-row {
  background: rgba(18, 24, 41, 0.92);
  border-color: rgba(148, 174, 240, 0.18);
}
[data-town-theme="dark"] .drawer-jump-bottom {
  background: rgba(24, 32, 54, 0.94);
  border-color: rgba(148, 174, 240, 0.22);
  color: #dce7ff;
}
[data-town-theme="dark"] .drawer-drop-overlay {
  background: rgba(20, 32, 62, 0.88);
  border-color: rgba(122, 162, 255, 0.56);
  color: #c7d9ff;
}
[data-town-theme="dark"] .d-tab,
[data-town-theme="dark"] .glass-sm-btn {
  color: #9aa6c4;
}
[data-town-theme="dark"] .glass-sm-btn {
  background: rgba(255, 255, 255, 0.05);
  border-color: rgba(148, 174, 240, 0.16);
  color: #cbd5f0;
}
[data-town-theme="dark"] .d-tab.active {
  background: rgba(122, 162, 255, 0.2);
  border-color: rgba(122, 162, 255, 0.38);
  color: #dce7ff;
}
[data-town-theme="dark"] .drawer-task-card,
[data-town-theme="dark"] .coop-timeline li,
[data-town-theme="dark"] .rel-card,
[data-town-theme="dark"] .episodic-list li,
[data-town-theme="dark"] .drawer-empty-card {
  background: rgba(26, 34, 56, 0.78);
  border-color: rgba(148, 174, 240, 0.14);
  color: #eef2ff;
}
[data-town-theme="dark"] .journal-section h3 {
  color: #b4c3e6;
}
[data-town-theme="dark"] .tl-dot {
  background: #7aa2ff;
}
[data-town-theme="dark"] .tl-body p,
[data-town-theme="dark"] .rel-views,
[data-town-theme="dark"] .act-pill,
[data-town-theme="dark"] .episodic-quote,
[data-town-theme="dark"] .drawer-empty,
[data-town-theme="dark"] .drawer-chat-empty p,
[data-town-theme="dark"] .group-at-tip,
[data-town-theme="dark"] .drawer-composer-hint,
[data-town-theme="dark"] .rel-moments {
  color: #94a3c4;
}
[data-town-theme="dark"] .ep-zone,
[data-town-theme="dark"] .zone-pill,
[data-town-theme="dark"] .guest-tag {
  background: rgba(148, 174, 240, 0.12);
  color: #cbd5f0;
}
[data-town-theme="dark"] .rel-tag {
  background: rgba(251, 113, 133, 0.16);
  color: #fda4af;
}
[data-town-theme="dark"] .amber-sm-btn {
  background: rgba(245, 196, 105, 0.16);
  border-color: rgba(245, 196, 105, 0.34);
  color: #fde68a;
}
[data-town-theme="dark"] .rest-status-bar {
  border-bottom-color: rgba(129, 140, 248, 0.22);
  background: linear-gradient(90deg, rgba(49, 46, 129, 0.42) 0%, rgba(120, 53, 15, 0.24) 100%);
}
[data-town-theme="dark"] .rest-status-pill {
  color: #e0e7ff;
}
[data-town-theme="dark"] .wake-primary-btn {
  background: rgba(245, 158, 11, 0.9);
  border-color: rgba(253, 230, 138, 0.4);
  color: #111827;
}
[data-town-theme="dark"] .wake-primary-btn:hover:not(:disabled) {
  background: #fbbf24;
}
[data-town-theme="dark"] .wake-coffee-btn {
  background: rgba(255, 255, 255, 0.08);
  border-color: rgba(148, 174, 240, 0.22);
  color: #e2e8f0;
}
[data-town-theme="dark"] .wake-coffee-btn:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.14);
  border-color: rgba(251, 191, 36, 0.42);
  color: #fde68a;
}
[data-town-theme="dark"] .woken-pill {
  background: rgba(245, 158, 11, 0.16);
  border-color: rgba(251, 191, 36, 0.34);
  color: #fde68a;
}
[data-town-theme="dark"] .manual-sleep-pill {
  background: rgba(148, 163, 184, 0.14);
  color: #cbd5e1;
}
[data-town-theme="dark"] .mini-glass-btn {
  background: rgba(255, 255, 255, 0.05);
  border-color: rgba(148, 174, 240, 0.16);
  color: #cbd5f0;
}
[data-town-theme="dark"] .mini-glass-btn:hover {
  background: rgba(148, 174, 240, 0.14);
  color: #ffffff;
}
[data-town-theme="dark"] .rel-moments {
  border-color: rgba(148, 174, 240, 0.12);
}

@media (max-width: 767px) {
  .npc-sheet-backdrop {
    display: block;
    position: absolute;
    inset: 0;
    z-index: 41;
    pointer-events: auto;
    background: linear-gradient(
      180deg,
      rgba(15, 23, 42, 0.03) 0%,
      rgba(15, 23, 42, 0.16) 52%,
      rgba(15, 23, 42, 0.28) 100%
    );
  }
  [data-town-theme="dark"] .npc-sheet-backdrop {
    background: linear-gradient(
      180deg,
      rgba(2, 6, 18, 0.06) 0%,
      rgba(2, 6, 18, 0.28) 52%,
      rgba(2, 6, 18, 0.44) 100%
    );
  }
  .npc-drawer {
    top: auto;
    left: 0;
    right: 0;
    bottom: 0;
    width: 100%;
    height: 58dvh;
    height: min(58dvh, calc(var(--app-height, 100dvh) * 0.58));
    max-height: calc(var(--app-height, 100dvh) - max(12px, env(safe-area-inset-top, 0px)));
    border-radius: 18px 18px 0 0;
    border-left: 0;
    border-right: 0;
    border-bottom: 0;
    transition: height 0.2s cubic-bezier(0.22, 1, 0.36, 1);
  }
  .npc-drawer.is-expanded {
    height: 88dvh;
    height: min(88dvh, calc(var(--app-height, 100dvh) * 0.88));
  }
  .npc-drawer.is-dragging-sheet {
    transition: none;
    will-change: transform;
  }
  .sheet-grabber {
    display: flex;
    align-items: center;
    justify-content: center;
    flex: none;
    width: 100%;
    min-height: 36px;
    height: 36px;
    padding: 12px 0 8px;
    border: 0;
    border-radius: 18px 18px 0 0;
    background: rgba(248, 250, 252, 0.86);
    touch-action: none;
    cursor: grab;
  }
  .sheet-grabber:hover:not(:disabled),
  .sheet-grabber:active:not(:disabled) {
    background: rgba(248, 250, 252, 0.94);
  }
  [data-town-theme="dark"] .sheet-grabber {
    background: rgba(14, 19, 34, 0.88);
  }
  .sheet-grabber-bar {
    width: 40px;
    height: 4px;
    border-radius: 999px;
    background: rgba(100, 116, 139, 0.42);
  }
  [data-town-theme="dark"] .sheet-grabber-bar {
    background: rgba(148, 174, 240, 0.38);
  }
  .drawer-header {
    align-items: center;
    gap: 10px;
    padding: 4px max(12px, env(safe-area-inset-right, 0px)) 10px max(12px, env(safe-area-inset-left, 0px));
  }
  .portrait-frame {
    width: 48px;
    height: 48px;
    border-radius: 11px;
  }
  .drawer-meta {
    gap: 3px;
  }
  .name-row {
    flex-wrap: nowrap;
    min-width: 0;
  }
  .name-row h2 {
    font-size: 15px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .status-pills {
    flex-wrap: nowrap;
    overflow: hidden;
    white-space: nowrap;
  }
  .act-pill {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }
  .episodic-quote {
    display: none;
  }
  .header-controls {
    gap: 6px;
  }
  .mini-glass-btn {
    width: 40px;
    height: 40px;
    min-height: 40px;
    border-radius: 10px;
  }
  .drawer-tabs {
    padding: 4px max(12px, env(safe-area-inset-right, 0px)) 4px max(12px, env(safe-area-inset-left, 0px));
  }
  .group-chat-strip {
    padding: 5px max(12px, env(safe-area-inset-right, 0px)) 5px max(12px, env(safe-area-inset-left, 0px));
  }
  .group-at-tip {
    display: none;
  }
  .drawer-chat-scroll {
    padding: 10px max(12px, env(safe-area-inset-right, 0px)) 12px max(12px, env(safe-area-inset-left, 0px));
  }
  .drawer-composer {
    padding: 8px max(12px, env(safe-area-inset-right, 0px)) max(10px, env(safe-area-inset-bottom, 0px)) max(12px, env(safe-area-inset-left, 0px));
  }
  .drawer-readonly-note {
    padding: 10px max(12px, env(safe-area-inset-right, 0px)) max(10px, env(safe-area-inset-bottom, 0px)) max(12px, env(safe-area-inset-left, 0px));
  }
  .drawer-composer-row :deep(textarea) {
    font-size: 16px;
    line-height: 1.45;
  }
  .drawer-composer-row .attach,
  .drawer-send-btn {
    width: 40px;
    height: 40px;
    min-height: 40px;
    flex: none;
  }
  .drawer-composer-hint {
    display: none;
  }
  .scroll-pane {
    padding: 12px max(12px, env(safe-area-inset-right, 0px)) max(16px, env(safe-area-inset-bottom, 0px)) max(12px, env(safe-area-inset-left, 0px));
  }
}

@media (pointer: coarse) {
  .mini-glass-btn {
    width: 40px;
    height: 40px;
    min-height: 40px;
  }
  .d-tab {
    min-height: 40px;
    padding: 0 12px;
  }
  .wake-primary-btn,
  .wake-coffee-btn,
  .sleep-wake-btn,
  .glass-sm-btn,
  .amber-sm-btn {
    min-height: 40px;
    height: auto;
    padding: 0 12px;
  }
  .drawer-composer-row .attach,
  .drawer-send-btn {
    width: 40px;
    height: 40px;
    min-height: 40px;
    flex: none;
  }
  .drawer-composer-row :deep(textarea) {
    font-size: 16px;
    resize: none;
  }
  .drawer-composer-hint {
    display: none;
  }
}

@media (max-height: 500px) {
  .npc-drawer {
    top: max(6px, env(safe-area-inset-top, 0px));
    right: max(6px, env(safe-area-inset-right, 0px));
    bottom: max(6px, env(safe-area-inset-bottom, 0px));
    max-height: calc(var(--app-height, 100dvh) - max(12px, env(safe-area-inset-top, 0px)) - env(safe-area-inset-bottom, 0px));
  }
  .drawer-header {
    align-items: center;
    gap: 8px;
    padding: 4px max(10px, env(safe-area-inset-right, 0px)) 4px max(10px, env(safe-area-inset-left, 0px));
  }
  .portrait-frame {
    width: 34px;
    height: 34px;
    border-radius: 8px;
  }
  .status-pills,
  .episodic-quote,
  .group-chat-strip,
  .drawer-composer-hint {
    display: none;
  }
  .name-row h2 {
    font-size: 14px;
  }
  .mini-glass-btn {
    width: 36px;
    height: 36px;
    min-height: 36px;
  }
  .rest-status-bar {
    flex-wrap: nowrap;
    gap: 6px;
    padding: 4px max(10px, env(safe-area-inset-right, 0px)) 4px max(10px, env(safe-area-inset-left, 0px));
  }
  .rest-status-pill {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 11px;
  }
  .rest-wake-actions {
    flex: none;
    gap: 4px;
  }
  .wake-primary-btn,
  .wake-coffee-btn {
    height: 30px;
    min-height: 30px;
    padding: 0 9px;
    font-size: 11px;
    white-space: nowrap;
  }
  .drawer-tabs {
    padding: 2px max(10px, env(safe-area-inset-right, 0px)) 2px max(10px, env(safe-area-inset-left, 0px));
  }
  .d-tab {
    min-height: 32px;
    padding: 0 10px;
  }
  .drawer-chat-scroll {
    padding: 6px max(10px, env(safe-area-inset-right, 0px)) 8px max(10px, env(safe-area-inset-left, 0px));
  }
  .drawer-composer {
    gap: 4px;
    padding: 4px max(10px, env(safe-area-inset-right, 0px)) max(4px, env(safe-area-inset-bottom, 0px)) max(10px, env(safe-area-inset-left, 0px));
  }
  .drawer-composer-row {
    padding: 3px 6px;
  }
  .drawer-composer-row :deep(textarea) {
    min-height: 30px;
    max-height: 68px;
    line-height: 1.35;
    padding: 4px 4px;
  }
  .drawer-composer-row .attach,
  .drawer-send-btn {
    width: 36px;
    height: 36px;
    min-height: 36px;
  }
}

@media (max-width: 767px) and (max-height: 500px) {
  .npc-drawer {
    top: auto;
    left: 0;
    right: 0;
    bottom: 0;
    height: min(92dvh, calc(var(--app-height, 100dvh) - max(8px, env(safe-area-inset-top, 0px))));
  }
}
</style>
