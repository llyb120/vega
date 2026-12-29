<script setup vapor>
import { archivePage, dialogTimeline, dialogTint } from "./dialog-timeline.js";
import { ref, shallowRef, computed, watch, onMounted, onBeforeUnmount, nextTick } from "vue";
import { liveRead, retryRead } from "./live-read.js";
import { createChatTailProbe, classifyChatHead } from "./chat-tail.js";
import VegaControlCard from "./VegaControlCard.vue";
import ChatMessage from "./ChatMessage.vue";
import CredentialAssistForm from "./CredentialAssistForm.vue";
import EmployeeAvatar from "./EmployeeAvatar.vue";
import Icon from "./Icon.vue";
import {
  attachmentPayload,
  clearAttachments,
  isImage,
  isUploadAborted,
  readAttachments,
  removeAttachment,
  useAttachmentInput,
} from "./attachments.js";
import ComposerQuote from "./ComposerQuote.vue";
import ComposerTaskRefs from "./ComposerTaskRefs.vue";
import MentionTextarea from "./MentionTextarea.vue";
import { employeeChatMessages, continuesPrevious, chatCardVisibility, messageTaskId, taskAccentColor, taskDisplayTitle } from "./conversation";
import { createChatHistory, loadStepOutput, mergeMessages } from "./chat-history.js";
import { createChatCache } from "./chat-cache.js";
import { markSeen, seenSeq } from "./seen.js";
import { useOutbox, sharedOutboxStore } from "./use-outbox.js";
import { useStickBottom } from "./use-stick-bottom.js";
import { openImageLightbox } from "./image-lightbox.js";
import { isImeEvent, hasActionModifier, DEFAULT_SLASH_COMMANDS } from "./mention.js";
import { formatSleepScheduleRange } from "../../shared/sleep-schedule";
import { foldChatVersionCards } from "../../shared/chat-version-cards";

const props = defineProps({
  shared: Boolean, tag: String, hasHistory: Boolean,
  continuous: Boolean,
  compact: Boolean,
  api: Function,
  userId: String,
  employeeId: String,
  chatEpoch: Number,
  name: String,
  avatar: String,
  revision: Number,
  event: Object,
  composer: Object,
  readonly: Boolean,
  sleeping: Boolean,
  sleepSource: String,
  sleepSchedule: Object,
  canManage: Boolean,
  tasks: Array,
  taskById: Object,
  selectedTask: Object,
  summary: Object,
  remember: Function,
  active: { type: Boolean, default: true },
  onWake: [Function, Array],
});
const activeTag = ref(props.tag || "");
const canSetTag = computed(() => props.canManage && !props.readonly && !props.shared);
const slashCommands = computed(() => [
  ...DEFAULT_SLASH_COMMANDS,
  { id: "settings", name: "settings", command: "/settings", label: "/settings",
    description: "用对话调整 Vega 设置和工作原则", insert: "帮我调整 Vega 设置，" },
  {
    id: "tag", name: "tag", command: "/tag", label: "/tag",
    description: canSetTag.value ? "设置 Bot 共享的新任务标签，clear 清除" : "查看 Bot 原主人设置的新任务标签",
    insert: "/tag ",
  },
]);
watch(() => props.tag, value => { activeTag.value = value || ""; });
const emit = defineEmits(["received", "chat-session", "task", "exit-topic", "open-settings", "open-control", "wake", "credential-submitted","tag-changed"]);

const messages = shallowRef([]);
const olderReferences = shallowRef([]);
const hydrated = ref(false);
const running = ref(false);
const stopping = ref(false);
const waking = ref(false);
const hasMore = ref(false);
const loadingOlder = ref(false);
const error = ref("");
const notice = ref("");
const transcript = ref(null);
const listEl = ref(null);
const fileInput = ref(null);
const input = ref(null);
const moodWeather = ref("");

let errorTimer;
watch(error, (text) => {
  clearTimeout(errorTimer);
  if (text) errorTimer = setTimeout(() => { if (error.value === text) error.value = ""; }, 6000);
});
let noticeTimer;
function showNotice(text) {
  notice.value = text;
  clearTimeout(noticeTimer);
  if (text) noticeTimer = setTimeout(() => { if (notice.value === text) notice.value = ""; }, 3200);
}

const artifactSession = ref("");
const draft = computed({ get: () => activeComposer().text, set: (text) => { activeComposer().text = text; } });
const files = computed({ get: () => activeComposer().attachments, set: (items) => { activeComposer().attachments = items; } });
const quoted = computed({ get: () => activeComposer().quote, set: (quote) => { activeComposer().quote = quote; } });
const taskRefs = computed({ get: () => activeComposer().taskRefs || [], set: (items) => { activeComposer().taskRefs = items; } });

const viewMode = ref("main");
const topicState = ref({ taskId: "", messages: [], hasMore: false, loaded: false, lastSeq: 0, loading: false, olderError: "" });
const topicDrafts = ref({});
const selectedTopic = computed(() => (props.selectedTask?.taskId ? props.selectedTask : null));
const inTopic = computed(() => Boolean(selectedTopic.value && viewMode.value === "topic"));
const activeTopic = computed(() => (inTopic.value ? selectedTopic.value : null));
const activeTopicId = computed(() => activeTopic.value?.taskId || "");
const activeTopicArchive = computed(() =>
  activeTopicId.value ? { id: activeTopicId.value, employeeId: props.employeeId } : undefined,
);
const switchingTopic = computed(() => inTopic.value && topicState.value.taskId !== activeTopicId.value);
const activeMessages = computed(() => (inTopic.value ? (topicState.value.taskId === activeTopicId.value ? topicState.value.messages : []) : messages.value));
// Only the main transcript includes migrated messages. The live chat cache,
// sequence cursors and the task topic have their own independent histories.
const archivedRows = shallowRef([]);
const archiveMore = ref(true), archiveFailed = ref(false), archiveLoading = ref(false);
const hasArchivePage = computed(() => props.hasHistory && archiveMore.value);
const liveStart = computed(() => hasMore.value ? messages.value[0]?.at || 0 : 0);
const archiveNext = computed(() => hasArchivePage.value && (!archivedRows.value.length || !hasMore.value ||
  (archivedRows.value[0]?.at || 0) >= liveStart.value));
const activeHasMore = computed(() => inTopic.value
  ? topicState.value.taskId === activeTopicId.value && topicState.value.hasMore
  : hasMore.value || hasArchivePage.value);
function activeComposer() {
  const tid = activeTopicId.value;
  if (!tid) return props.composer;
  if (!topicDrafts.value[tid]) topicDrafts.value[tid] = { text: "", attachments: [], quote: undefined, taskRefs: [] };
  return topicDrafts.value[tid];
}

watch(() => props.composer?.focusTick, (v) => { if (v) void nextTick(() => input.value?.focus()); });
const sleepRangeLabel = computed(() =>
  props.sleepSource === "schedule" ? formatSleepScheduleRange(props.sleepSchedule) : "",
);
const sleepBannerText = computed(() => {
  if (props.sleepSource === "schedule") {
    const range = sleepRangeLabel.value;
    return range
      ? `当前处于定时睡眠模式（${range}），发送消息不会回复，定时任务已暂停。`
      : "当前处于定时睡眠模式，发送消息不会回复，定时任务已暂停。";
  }
  return "当前处于睡眠模式，发送消息不会回复，定时任务已暂停。";
});
let wakeTimer;
watch(() => props.sleeping, (isSleeping) => {
  if (!isSleeping) {
    clearTimeout(wakeTimer);
    waking.value = false;
  }
});
watch(running, (isRunning) => { if (!isRunning) stopping.value = false; });

function addTaskRef(task) {
  if (!task?.id) return;
  const list = [...taskRefs.value.filter((item) => item.id !== task.id), { id: task.id, title: task.text || task.title || task.id, status: task.status, chainId: task.chainId, chainSeq: task.chainSeq }];
  taskRefs.value = list.slice(-5);
}
function removeTaskRef(id) {
  taskRefs.value = taskRefs.value.filter((item) => item.id !== id);
}

const scrollKey = () => (props.employeeId ? `${props.userId || ""}:${props.employeeId}` : "");
const chatColumn = ref(null);
const stick = useStickBottom(transcript, { content: chatColumn, active: () => props.active !== false });

let disposed = false, turn = 0, tailDenied = false;
const replyPreview = ref("");
let previewEpoch = 0;
function clearReplyPreview() {
  previewEpoch++;
  replyPreview.value = "";
}
let dialogGeneration = 0, boundDialogSession = "", announcedDialogSession = "";
const mountedChatEpoch = props.chatEpoch;

// Ephemeral live playback for newly arrived multi-bubble casual replies (single message, 1..3 visual bubbles).
const bubblePlayback = ref(null);
let bubbleTimer = 0;
const playedBubbleKeys = new Set();

function bubbleRevealDelayMs(nextSegment) {
  const len = String(nextSegment || "").trim().length;
  return Math.max(520, Math.min(1250, 480 + len * 18));
}

function syncBubbleLayout() {
  void nextTick(() => {
    if (disposed) return;
    measureRenderedRows();
    if (stick.stickToBottom.value) {
      pinVirtualTail();
      void stick.scrollToBottom();
    }
  });
}

function stopBubblePlayback() {
  if (bubbleTimer) {
    clearTimeout(bubbleTimer);
    bubbleTimer = 0;
  }
  if (bubblePlayback.value) {
    bubblePlayback.value = null;
    syncBubbleLayout();
  }
}

function scheduleNextBubble(sessionId, seq, parts) {
  if (bubbleTimer) {
    clearTimeout(bubbleTimer);
    bubbleTimer = 0;
  }
  const cur = bubblePlayback.value;
  if (!cur || cur.session !== sessionId || cur.seq !== seq || cur.visibleCount >= parts.length) {
    bubblePlayback.value = null;
    return;
  }
  const delay = bubbleRevealDelayMs(parts[cur.visibleCount]);
  bubbleTimer = setTimeout(() => {
    bubbleTimer = 0;
    const live = bubblePlayback.value;
    if (disposed || !live || live.session !== sessionId || live.seq !== seq) return;
    const nextCount = live.visibleCount + 1;
    if (nextCount >= parts.length) {
      bubblePlayback.value = null;
    } else {
      bubblePlayback.value = { ...live, visibleCount: nextCount };
      scheduleNextBubble(sessionId, seq, parts);
    }
    syncBubbleLayout();
  }, delay);
}

function startBubblePlayback(sessionId, message) {
  if (!sessionId || !message || message.role !== "assistant" || !Number.isSafeInteger(message.seq)) return;
  const parts = Array.isArray(message.bubbleParts)
    ? message.bubbleParts.map((part) => String(part || "").trim()).filter(Boolean)
    : [];
  if (parts.length < 2 || parts.length > 3) return;
  if (typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const playKey = `${sessionId}:${message.seq}`;
  if (playedBubbleKeys.has(playKey)) return;
  playedBubbleKeys.add(playKey);
  if (playedBubbleKeys.size > 64) {
    const oldest = playedBubbleKeys.values().next().value;
    if (oldest !== undefined) playedBubbleKeys.delete(oldest);
  }
  stopBubblePlayback();
  bubblePlayback.value = { session: sessionId, seq: message.seq, visibleCount: 1, total: parts.length };
  scheduleNextBubble(sessionId, message.seq, parts);
}

// Uninterrupted target-scoped outbox persisted in sharedOutboxStore across tab switches/unmounts.
const outboxCtrl = useOutbox({
  key: () => {
    if (!props.employeeId) return "";
    return activeTopicId.value ? `emp:${props.employeeId}:topic:${activeTopicId.value}` : `emp:${props.employeeId}`;
  },
  store: sharedOutboxStore,
  readonly: () => props.readonly,
  messages: activeMessages,
  running,
  markUnconfirmedOnIdle: true,
  send: async (message) => {
    const employeeId = message._employeeId || props.employeeId;
    const result = await props.api(`/employees/${employeeId}/messages`, "POST", {
      text: message.text,
      images: message.images,
      files: message.files,
      clientMessageId: message.clientMessageId,
      ...(message.quote ? { quoteSeq: message.quote.seq } : {}),
      ...(message.taskRefs?.length ? { taskRefs: message.taskRefs.map(({ id, intent }) => ({ id, ...(intent ? { intent } : {}) })) } : {}),
      ...(message.topicTaskId ? { topicTaskId: message.topicTaskId } : {}),
      ...(message.matterReply ? { matterReply: message.matterReply } : {}),
    });
    if (result && typeof result.tag === "string" && employeeId===props.employeeId) {activeTag.value = result.tag;emit("tag-changed",employeeId,result.tag);}
    return result;
  },
  onSent: async (_message, _result, ctx) => {
    if (ctx.isCurrent() && !disposed) {
      // The POST accepts the input, not the future reply. Check its tail even
      // when the push channel appears open but this turn's events were missed.
      if (typeof tailProbe !== "undefined") tailProbe.kick();
      await refresh(undefined, true, undefined, true);
      if (stick.stickToBottom.value) {
        pinVirtualTail();
        await stick.scrollToBottom();
      }
    }
  },
});
const outbox = outboxCtrl.items;

const visible = computed(() => inTopic.value
  ? employeeChatMessages(topicState.value.taskId === activeTopicId.value ? topicState.value.messages : [])
  : employeeChatMessages(messages.value));
const serverTaskStatus = ref({});
const serverTaskMeta = ref({});
let taskFactSession = "";
const taskStatus = computed(() => {
  const merged = { ...serverTaskStatus.value };
  for (const task of props.tasks || []) {
    if (task?.id && task.status && merged[task.id] !== "deleted") merged[task.id] = task.status;
  }
  return merged;
});
const effectiveTaskById = computed(() => {
  if (props.taskById) return props.taskById;
  const map = new Map();
  for (const task of props.tasks || []) if (task?.id) map.set(task.id, task);
  return map;
});

function continuousTopic(id) {
  if (!props.continuous || !id) return false;
  const tasks = effectiveTaskById.value;
  return (tasks instanceof Map ? tasks.get(id) : tasks?.[id])?.continuousDelivery === true;
}
const continuousComposer = computed(() => props.continuous && (!inTopic.value || continuousTopic(activeTopicId.value)));
const credentialDockCollapsed = ref(false);
const credentialTask = computed(() => {
  if (!props.canManage || props.readonly) return null;
  if (inTopic.value && activeTopicId.value) {
    const topicTask = effectiveTaskById.value.get(activeTopicId.value);
    if (topicTask?.status === "waiting" && topicTask.waitingAssist?.kind === "credential") return topicTask;
  }
  const waitingCreds = (props.tasks || []).filter(
    (task) => task?.status === "waiting" && task.waitingAssist?.kind === "credential",
  );
  if (!waitingCreds.length) return null;
  waitingCreds.sort((a, b) => (b.waitingAssist?.capturedAt || b.createdAt || 0) - (a.waitingAssist?.capturedAt || a.createdAt || 0));
  return waitingCreds[0];
});
watch(() => credentialTask.value?.id || "", () => { credentialDockCollapsed.value = false; });

function onCredentialSubmitted(res) {
  notice.value = res?.mode === "skip"
    ? "已跳过凭据录入，正在继续任务"
    : res?.mode === "existing"
      ? `已选用密码本凭据「${res.name || ""}」，正在继续任务`
      : `凭据「${res?.name || ""}」已加密存入你的密码本，正在继续任务`;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { notice.value = ""; }, 4000);
  emit("credential-submitted", res);
  void refresh();
}

const mergedRows = computed(() => {
  const base = !inTopic.value && olderReferences.value.length
    ? mergeMessages(employeeChatMessages(olderReferences.value), visible.value)
    : visible.value;
  return outboxCtrl.merge(base);
});

const foldedRows = computed(() => foldChatVersionCards(mergedRows.value, {
  taskById: effectiveTaskById.value,
  reviewing: { topic: activeTopicId.value, session: artifactSession.value, userId: props.userId },
  taskStatus: taskStatus.value,
}));

const timeline = computed(() => inTopic.value || !props.hasHistory || !archivedRows.value.length
  ? foldedRows.value
  : dialogTimeline(foldedRows.value, foldChatVersionCards(archivedRows.value), liveStart.value, archiveMore.value && !archiveFailed.value, olderReferences.value));

// 「新」分界：进来时上次看到的位置之后是新的；来了新消息就收起（切出再进来也不会再出现）。
const newFrom = seenSeq(props.userId, props.employeeId);
const markGone = ref(false);
const newAt = computed(() => !inTopic.value && newFrom > 0 ? timeline.value.findIndex((message) => message.seq > newFrom) : -1);

const displayed = computed(() => {
  const rows = timeline.value;
  const firstWindowSeq = visible.value[0]?.seq ?? Infinity;
  const cards = chatCardVisibility(rows, taskStatus.value);
  const dividerIdx = newAt.value;
  const showTopicStripe = !inTopic.value && typeof buildTopicContext === "function";
  const continuedFlags = rows.map((message, index) => {
    if (index === 0 || (dividerIdx > 0 && index === dividerIdx)) return false;
    const previous = rows[index - 1];
    if (previous.archiveRow?.origin !== message.archiveRow?.origin) return false;
    const jumpedGap = previous && previous.seq < firstWindowSeq && message.seq >= firstWindowSeq && previous.seq !== message.seq - 1;
    return !jumpedGap && continuesPrevious(previous, message);
  });
  return rows.map((message, index) => {
    const continued = continuedFlags[index];
    const nextContinued = index + 1 < rows.length && continuedFlags[index + 1];
    const groupPos = message.notice
      ? ""
      : continued
        ? (nextContinued ? "middle" : "last")
        : (nextContinued ? "first" : "single");
    const key = message.archiveKey || String(message.clientMessageId || message.seq || message.liveKey || index);
    const topicContext = !message.archiveRow && showTopicStripe && (!props.continuous || message.tasks?.length || !continuousTopic(messageTaskId(message)))
      ? buildTopicContext(message) : undefined;
    return { message, index, key, continued, groupPos, cards: cards[index], topicContext };
  });
});

const lastSeq = computed(() => messages.value.at(-1)?.seq || 0);
let settled = false, baseSeq = 0;
watch(lastSeq, (seq) => { if (settled && seq > baseSeq) markGone.value = true; });
watch(visible, (rows) => { if (!inTopic.value) markSeen(props.userId, props.employeeId, rows.at(-1)?.seq); });
const typingContinued = computed(() => !displayed.value.at(-1)?.message.archiveRow && continuesPrevious(displayed.value.at(-1)?.message, { role: "assistant" }));

// Lightweight windowed virtualization for long chat histories (> 120 rows).
const VIRTUAL_THRESHOLD = 120;
const VIRTUAL_OVERSCAN = 20;
const VIRTUAL_INITIAL_TAIL = 60;
const VIRTUAL_DEFAULT_HEIGHT = 108;

const measuredHeights = new Map();
const heightVersion = ref(0);
const vStart = ref(0);
const vEnd = ref(0);
let virtualRaf = 0;
let adjustingVirtualScroll = false;

const virtualActive = computed(() => displayed.value.length > VIRTUAL_THRESHOLD);
const virtualLayout = computed(() => {
  if (!virtualActive.value) return null;
  void heightVersion.value;
  const rows = displayed.value;
  const offsets = new Float64Array(rows.length + 1);
  for (let i = 0; i < rows.length; i++) {
    offsets[i + 1] = offsets[i] + (measuredHeights.get(rows[i].key) || VIRTUAL_DEFAULT_HEIGHT);
  }
  return { offsets, totalHeight: offsets[rows.length] };
});
const virtualBounds = computed(() => {
  const len = displayed.value.length;
  if (!virtualActive.value) return { start: 0, end: len };
  let start = Math.max(0, Math.min(vStart.value, len));
  let end = Math.max(start, Math.min(vEnd.value, len));
  if (end <= start && len > 0) {
    end = len;
    start = Math.max(0, len - VIRTUAL_INITIAL_TAIL);
  }
  return { start, end };
});
const virtualTopHeight = computed(() => (virtualLayout.value ? virtualLayout.value.offsets[virtualBounds.value.start] : 0));
const virtualBottomHeight = computed(() => (virtualLayout.value ? Math.max(0, virtualLayout.value.totalHeight - virtualLayout.value.offsets[virtualBounds.value.end]) : 0));
const renderedRows = computed(() => (virtualActive.value ? displayed.value.slice(virtualBounds.value.start, virtualBounds.value.end) : displayed.value));

function pinVirtualTail() {
  const len = displayed.value.length;
  if (len <= VIRTUAL_THRESHOLD) return;
  const alreadyAtTail = vEnd.value >= len - VIRTUAL_OVERSCAN && (vEnd.value - vStart.value) >= VIRTUAL_OVERSCAN;
  vEnd.value = len;
  if (!alreadyAtTail) {
    vStart.value = Math.max(0, len - VIRTUAL_INITIAL_TAIL);
  }
}

function findOffsetIndex(offsets, target) {
  let lo = 0;
  let hi = offsets.length - 2;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (offsets[mid + 1] <= target) lo = mid + 1;
    else hi = mid;
  }
  return Math.max(0, Math.min(lo, offsets.length - 2));
}

function measureRenderedRows() {
  if (!virtualActive.value || !listEl.value || !transcript.value) return;
  const children = listEl.value.children;
  if (!children.length) return;
  const containerTop = transcript.value.getBoundingClientRect().top;
  let changed = false;
  let aboveDelta = 0;
  for (let i = 0; i < children.length; i++) {
    const el = children[i];
    const key = el.dataset?.vKey;
    if (!key) continue;
    const nextEl = children[i + 1];
    const rawH = nextEl ? (nextEl.offsetTop - el.offsetTop) : (el.offsetHeight + 18);
    const h = Math.max(24, Math.round(rawH));
    const prev = measuredHeights.get(key) || VIRTUAL_DEFAULT_HEIGHT;
    if (Math.abs(prev - h) >= 2) {
      if (!stick.stickToBottom.value && el.getBoundingClientRect().bottom < containerTop) {
        aboveDelta += h - prev;
      }
      measuredHeights.set(key, h);
      changed = true;
    }
  }
  if (changed) {
    heightVersion.value++;
    if (aboveDelta !== 0 && !stick.stickToBottom.value && transcript.value) {
      adjustingVirtualScroll = true;
      transcript.value.scrollTop += aboveDelta;
      adjustingVirtualScroll = false;
    }
  }
}

function syncVirtualWindow() {
  virtualRaf = 0;
  if (!virtualActive.value || !transcript.value || !virtualLayout.value) return;
  measureRenderedRows();
  if (stick.stickToBottom.value && stick.isSmoothScrolling?.()) return;
  const el = transcript.value;
  const len = displayed.value.length;
  const offsets = virtualLayout.value.offsets;
  const baseOffset = (listEl.value?.offsetTop ?? 0) - virtualTopHeight.value;
  const viewTop = Math.max(0, el.scrollTop - baseOffset);
  const viewBottom = Math.max(viewTop, el.scrollTop + el.clientHeight - baseOffset);
  const firstIdx = findOffsetIndex(offsets, viewTop);
  const lastIdx = findOffsetIndex(offsets, viewBottom);
  const nextStart = Math.max(0, firstIdx - VIRTUAL_OVERSCAN);
  const nextEnd = Math.min(len, lastIdx + 1 + VIRTUAL_OVERSCAN);
  const movedEnough = Math.abs(nextStart - vStart.value) >= 4
    || Math.abs(nextEnd - vEnd.value) >= 4
    || (nextStart === 0 && vStart.value !== 0)
    || (nextEnd === len && vEnd.value !== len)
    || vEnd.value === 0;
  if (movedEnough && (nextStart !== vStart.value || nextEnd !== vEnd.value)) {
    vStart.value = nextStart;
    vEnd.value = nextEnd;
  }
}

function scheduleVirtualSync() {
  if (!virtualActive.value || virtualRaf) return;
  if (typeof requestAnimationFrame === "function") {
    virtualRaf = requestAnimationFrame(syncVirtualWindow);
  } else {
    void nextTick(syncVirtualWindow);
  }
}

let prevDisplayedLen = 0;
let prevFirstDisplayedKey = "";
watch(displayed, (rows) => {
  const len = rows.length;
  if (len > VIRTUAL_THRESHOLD) {
    const prevFirst = prevFirstDisplayedKey;
    let prepended = 0;
    if (prevFirst && rows[0]?.key !== prevFirst) {
      const idx = rows.findIndex((r) => r.key === prevFirst);
      if (idx > 0) prepended = idx;
    }
    if (prepended > 0 && vEnd.value > 0) {
      vStart.value = Math.min(len, vStart.value + prepended);
      vEnd.value = Math.min(len, vEnd.value + prepended);
    } else if (stick.stickToBottom.value || vEnd.value === 0 || prevDisplayedLen <= VIRTUAL_THRESHOLD) {
      pinVirtualTail();
    } else {
      vEnd.value = Math.min(len, vEnd.value);
      vStart.value = Math.min(vStart.value, vEnd.value);
    }
    void nextTick(measureRenderedRows);
  } else {
    vStart.value = 0;
    vEnd.value = len;
  }
  prevDisplayedLen = len;
  prevFirstDisplayedKey = rows[0]?.key || "";
}, { flush: "sync" });

// 我发出的消息在私聊与只读经历中使用相同的头像色。
const selfTint = computed(() => dialogTint(props.avatar, props.employeeId));

function mergeServerTaskStatus(map) {
  if (!map || typeof map !== "object") return;
  const entries = Object.entries(map);
  if (!entries.length) return;
  const next = { ...serverTaskStatus.value };
  let meta;
  for (const [id,status] of entries) {
    if (next[id] !== "deleted") next[id] = status;
    if (status === "deleted" && serverTaskMeta.value[id]) {
      meta ||= { ...serverTaskMeta.value }; delete meta[id];
    }
  }
  if (meta) serverTaskMeta.value = meta;
  serverTaskStatus.value = next;
}

function clearTaskFacts() {
  taskFactSession = ""; serverTaskStatus.value = {}; serverTaskMeta.value = {};
}
function acceptTaskPage(page) {
  const session = page?.session?.id;
  if (!session || disposed || tailDenied) return;
  if (taskFactSession !== session) { clearTaskFacts(); taskFactSession = session; }
  mergeServerTaskStatus(page.taskStatus);
  mergeServerTaskMeta(page.taskMeta);
}
function mergeServerTaskMeta(map) {
  if (!map || typeof map !== "object") return;
  const entries = Object.entries(map).filter(([id]) => serverTaskStatus.value[id] !== "deleted");
  if (!entries.length) return;
  serverTaskMeta.value = { ...serverTaskMeta.value, ...Object.fromEntries(entries) };
}

// Employee detail is a projection, not a deletion feed: a finished periodic
// run leaves it normally. If a *known* row vanishes while chat stays mounted,
// recheck that chat's exact message window, without replacing scroll/history.
watch(() => props.tasks, async (list, previous) => {
  if (!Array.isArray(list) || !Array.isArray(previous) || !boundDialogSession || taskFactSession !== boundDialogSession || tailDenied) return;
  const remaining = new Set(list.map(t => t.id));
  const lost = new Set(previous.map(t => t.id).filter(id => !remaining.has(id)));
  if (!lost.size) return;
  const targets = [];
  for (const row of [...visible.value].reverse()) {
    if (!Number.isSafeInteger(row.seq) || row.seq < 1 || row.seq >= Number.MAX_SAFE_INTEGER) continue;
    const ids = [row.topicTaskId, ...(row.tasks || []).map(t => t.id)].filter(id => lost.delete(id));
    if (ids.length) targets.push({seq:row.seq,ids});
    if (!lost.size) break;
  }
  if (!targets.length) return;
  const statuses = {...serverTaskStatus.value}, meta = {...serverTaskMeta.value};
  for (const {ids} of targets) for (const id of ids) {
    if (statuses[id] !== "deleted") delete statuses[id];
    delete meta[id];
  }
  serverTaskStatus.value = statuses; serverTaskMeta.value = meta;
  const generation = dialogGeneration, session = boundDialogSession;
  const current = () => !disposed && !tailDenied && generation === dialogGeneration && boundDialogSession === session && taskFactSession === session;
  for (let i = 0; i < targets.length && current();) {
    const high = targets[i].seq, ids = new Set(); let low = high;
    while (i < targets.length && high - targets[i].seq < TOPIC_PAGE_SIZE) {
      low = targets[i].seq;
      for (const id of targets[i++].ids) ids.add(id);
    }
    try {
      const page = await props.api(`/employees/${props.employeeId}/chat?before=${high+1}&limit=${high-low+1}&stepSummaries=1`);
      if (!current() || page?.session?.id !== session) return;
      mergeServerTaskStatus(Object.fromEntries(Object.entries(page?.taskStatus || {}).filter(([id]) => ids.has(id))));
      mergeServerTaskMeta(Object.fromEntries(Object.entries(page?.taskMeta || {}).filter(([id]) => ids.has(id))));
    } catch (e) {
      if (current() && [401,403].includes(e?.status)) denyChatAccess(e);
      return; // not found / offline never implies deleted
    }
  }
});

const selectedTopicTitle = computed(() => {
  const tid = selectedTopic.value?.taskId;
  if (!tid) return "";
  const live = effectiveTaskById.value instanceof Map ? effectiveTaskById.value.get(tid) : effectiveTaskById.value?.[tid];
  const meta = serverTaskMeta.value[tid];
  return taskDisplayTitle(live || meta || selectedTopic.value?.title || tid);
});

function buildTopicContext(message) {
  const taskId = messageTaskId(message);
  if (!taskId) return undefined;
  const live = effectiveTaskById.value instanceof Map ? effectiveTaskById.value.get(taskId) : effectiveTaskById.value?.[taskId];
  const meta = serverTaskMeta.value[taskId] || live;
  const linked = message.tasks?.find((task) => task.id === taskId);
  const title = taskDisplayTitle(meta || linked || "");
  const status = taskStatus.value[taskId] ?? meta?.status ?? "unavailable";
  return { id: taskId, title: status === "deleted" ? "" : title, status, color: taskAccentColor(taskId) };
}

const TOPIC_PAGE_SIZE = 60;
const MAX_TOPIC_CACHE = 16;
const topicCache = new Map();
let topicLoadSeq = 0;
let topicEventTouch = 0;
let mainDirty = false;
let topicDirty = false;
function markMainDirty() { mainDirty = true; }
function markTopicDirty() { topicDirty = true; }
const topicScrollKey = (tid) => (tid && scrollKey() ? `${scrollKey()}:topic:${tid}` : scrollKey());
const currentScrollKey = () => (inTopic.value ? topicScrollKey(activeTopicId.value) : scrollKey());

function rememberTopicCache(taskId, entry) {
  if (!taskId) return;
  if (topicCache.has(taskId)) topicCache.delete(taskId);
  topicCache.set(taskId, entry);
  if (topicCache.size > MAX_TOPIC_CACHE) {
    const oldest = topicCache.keys().next().value;
    if (oldest !== undefined) topicCache.delete(oldest);
  }
}

function resetVirtualWindow() {
  measuredHeights.clear();
  vStart.value = 0;
  vEnd.value = 0;
  prevDisplayedLen = 0;
  prevFirstDisplayedKey = "";
  heightVersion.value++;
}

function handleInvalidTopic(taskId) {
  if (taskId) topicCache.delete(taskId);
  topicLoadSeq++;
  viewMode.value = "main";
  topicState.value = { taskId: "", messages: [], hasMore: false, loaded: false, lastSeq: 0, loading: false, olderError: "" };
  resetVirtualWindow();
  emit("exit-topic");
}

function topicChatPath(taskId, query) {
  return `/employees/${props.employeeId}/chat?topicTaskId=${encodeURIComponent(taskId)}&${query}&stepSummaries=1`;
}

function denyChatAccess(cause) {
  if (disposed || tailDenied) return;
  clearReplyPreview();
  tailDenied = true;
  dialogGeneration++; boundDialogSession = "";
  history.invalidateAccess();
  topicReads.cancel(); topicLoadSeq++; topicCache.clear();
  topicState.value = { taskId: "", messages: [], hasMore: false, loaded: false, lastSeq: 0, loading: false, olderError: "" };
  olderReferences.value = []; clearArchive(false);
  artifactSession.value = "";
  emit("chat-session", props.userId, props.employeeId, "", mountedChatEpoch);
  error.value = cause?.message || "没有此对话的读取权限";
}

function confirmChatSession(session, source = "main", reset = false) {
  if (disposed || tailDenied || typeof session !== "string" || !session) return;
  const previous = boundDialogSession || (source !== "main" && history.verified ? history.session : "");
  if (reset || (previous && previous !== session)) {
    clearReplyPreview();
    dialogGeneration++;
    // Scope local caches and late GETs to the authorized conversation, not
    // its numeric seq: a replacement DM may already have a higher seq.
    if (taskFactSession !== session) clearTaskFacts();
    topicCache.clear();
    olderReferences.value = [];
    clearArchive();
    if (source !== "main") { history.resetForDialog(session); mainDirty = true; }
    if (source !== "topic") {
      topicReads.cancel(); topicLoadSeq++;
      topicState.value = { taskId: "", messages: [], hasMore: false, loaded: false, lastSeq: 0, loading: false, olderError: "" };
      if (source === "main" && inTopic.value) void loadTopic(activeTopicId.value, { resetScroll: false, forceFull: true });
    }
  }
  boundDialogSession = session;
  artifactSession.value = session;
  if (props.active && (announcedDialogSession !== session || reset)) {
    announcedDialogSession = session;
    emit("chat-session", props.userId, props.employeeId, session, mountedChatEpoch, reset);
  }
}

async function loadTopic(taskId, { resetScroll = true, forceFull = false, apply, syncRunning = true } = {}) {
  if (!taskId || !props.employeeId || disposed || tailDenied) {
    apply?.([]);
    return;
  }
  const req = ++topicLoadSeq;
  const touch = topicEventTouch;
  let generation = dialogGeneration;
  const savedEntry = !forceFull ? topicCache.get(taskId) : undefined;
  const cached = savedEntry?.session && (!boundDialogSession || savedEntry.session === boundDialogSession) ? savedEntry : undefined;
  const isCurrent = () => !disposed && !tailDenied && generation === dialogGeneration && req === topicLoadSeq && inTopic.value && activeTopicId.value === taskId;
  if (cached) {
    topicState.value = {
      taskId,
      session: cached.session, verified: false,
      messages: cached.messages,
      hasMore: cached.hasMore,
      loaded: true,
      lastSeq: cached.lastSeq,
      updateRev: cached.updateRev || 0,
      loading: true,
      olderError: "",
    };
    if (resetScroll) {
      await nextTick();
      if (!isCurrent()) return;
      const saved = getEmployeeScroll(topicScrollKey(taskId));
      if (saved != null) await stick.restoreScrollPosition(saved);
      else {
        pinVirtualTail();
        await stick.scrollToBottom({ force: true });
      }
      if (virtualActive.value) scheduleVirtualSync();
    }
  } else {
    topicState.value = { taskId, messages: [], hasMore: false, loaded: false, lastSeq: 0, loading: true, olderError: "" };
  }
  const prevTop = transcript.value?.scrollTop ?? 0;
  const prevRunning = running.value;
  const prevVisibleCount = foldedRows.value.length;
  const last = cached?.lastSeq || 0;
  const prevUpdateRev = cached?.updateRev || 0;
  let usedIncremental = false;
  try {
    let res;
    if (last > 0) {
      usedIncremental = true;
      const revParam = prevUpdateRev > 0 ? `&updatedAfter=${prevUpdateRev}` : "";
      res = await props.api(topicChatPath(taskId, `after=${last}${revParam}`));
      if (!isCurrent()) return;
      if ((res?.session?.id && res.session.id !== cached?.session) ||
          (Number.isSafeInteger(res?.lastSeq) && res.lastSeq < last)) {
        usedIncremental = false;
        res = await props.api(topicChatPath(taskId, `limit=${TOPIC_PAGE_SIZE}`));
        if (!isCurrent()) return;
      }
    } else {
      res = await props.api(topicChatPath(taskId, `limit=${TOPIC_PAGE_SIZE}`));
      if (!isCurrent()) return;
    }
    const session = res?.session?.id || "";
    if (session) {
      confirmChatSession(session, "topic");
      generation = dialogGeneration;
      acceptTaskPage(res);
    }
    const incoming = res?.messages || [];
    const merged = usedIncremental
      ? (incoming.length ? mergeMessages(topicState.value.messages, incoming) : topicState.value.messages)
      : incoming;
    const nextHasMore = usedIncremental ? topicState.value.hasMore : Boolean(res?.hasMore);
    const serverLast = Number.isSafeInteger(res?.lastSeq) ? res.lastSeq : 0;
    const nextLastSeq = usedIncremental
      ? Math.max(merged.at(-1)?.seq || 0, serverLast, last)
      : Math.max(merged.at(-1)?.seq || 0, serverLast);
    const nextUpdateRev = Number.isSafeInteger(res?.updateRev) ? Math.max(usedIncremental ? prevUpdateRev : 0, res.updateRev) : (usedIncremental ? prevUpdateRev : 0);
    topicState.value = {
      taskId,
      session, verified: !!session,
      messages: merged,
      hasMore: nextHasMore,
      loaded: true,
      lastSeq: nextLastSeq,
      updateRev: nextUpdateRev,
      loading: false,
      olderError: "",
    };
    rememberTopicCache(taskId, { session, messages: merged, hasMore: nextHasMore, lastSeq: nextLastSeq, updateRev: nextUpdateRev });
    if (syncRunning && touch === topicEventTouch && typeof res?.running === "boolean") {
      running.value = res.running;
    }
    apply?.(incoming);
    ready = true;
    if (!cached && resetScroll) {
      await nextTick();
      if (!isCurrent()) return;
      const saved = getEmployeeScroll(topicScrollKey(taskId));
      if (saved != null) await stick.restoreScrollPosition(saved);
      else {
        pinVirtualTail();
        await stick.scrollToBottom({ force: true });
      }
      if (virtualActive.value) scheduleVirtualSync();
      await fillViewport();
    } else {
      const addedVisible = Math.max(0, foldedRows.value.length - prevVisibleCount);
      const grew = addedVisible > 0 || (incoming.some((m) => m.seq > last) && nextLastSeq > last) || (!prevRunning && running.value);
      const stayed = !transcript.value || transcript.value.scrollTop >= prevTop - 4;
      if (grew) {
        if (stick.stickToBottom.value && stayed) {
          pinVirtualTail();
          await stick.scrollToBottom();
        } else if (addedVisible > 0) {
          void stick.notifyNewMessages(addedVisible);
        }
      }
    }
    return true;
  } catch (e) {
    if (!isCurrent()) return false;
    topicState.value = { ...topicState.value, loading: false, loaded: true };
    if ([401, 403].includes(e?.status)) {
      denyChatAccess(e);
      return false;
    }
    if ([400, 404].includes(e?.status)) {
      handleInvalidTopic(taskId);
      if (typeof tailProbe !== "undefined") tailProbe.wake();
      apply?.([]);
      return false;
    }
    if (!e?.network) {
      error.value = e?.message || String(e);
      apply?.([]);
    }
    return false;
  }
}

const topicReads = liveRead((signal, apply, syncRunning) => refreshTopic(apply, syncRunning, signal));
async function refreshTopic(apply, syncRunning = true, signal) {
  const taskId = activeTopicId.value;
  if (!taskId || disposed || tailDenied) {
    apply?.([]);
    return;
  }
  mainDirty = true;
  if (topicState.value.taskId !== taskId || !topicState.value.loaded) {
    return loadTopic(taskId, { resetScroll: false, apply, syncRunning });
  }
  const req = ++topicLoadSeq;
  const touch = topicEventTouch;
  let generation = dialogGeneration;
  const expectedSession = topicState.value.session;
  const isCurrent = () => !disposed && !tailDenied && generation === dialogGeneration && req === topicLoadSeq && inTopic.value && activeTopicId.value === taskId;
  const last = topicState.value.lastSeq || 0;
  const prevUpdateRev = topicState.value.updateRev || 0;
  const prevTop = transcript.value?.scrollTop ?? 0;
  const prevRunning = running.value;
  const prevVisibleCount = foldedRows.value.length;
  let usedIncremental = last > 0;
  try {
    const revParam = prevUpdateRev > 0 ? `&updatedAfter=${prevUpdateRev}` : "";
    let res = await props.api(topicChatPath(taskId, usedIncremental ? `after=${last}${revParam}` : `limit=${TOPIC_PAGE_SIZE}`), "GET", undefined, { signal });
    if (!isCurrent()) return;
    if (usedIncremental && ((res?.session?.id && res.session.id !== expectedSession) ||
        (Number.isSafeInteger(res?.lastSeq) && res.lastSeq < last))) {
      usedIncremental = false;
      res = await props.api(topicChatPath(taskId, `limit=${TOPIC_PAGE_SIZE}`));
      if (!isCurrent()) return;
    }
    const session = res?.session?.id || "";
    if (session) {
      confirmChatSession(session, "topic");
      generation = dialogGeneration;
      acceptTaskPage(res);
    }
    const incoming = res?.messages || [];
    const merged = usedIncremental
      ? (incoming.length ? mergeMessages(topicState.value.messages, incoming) : topicState.value.messages)
      : incoming;
    const nextHasMore = usedIncremental ? topicState.value.hasMore : Boolean(res?.hasMore);
    const serverLast = Number.isSafeInteger(res?.lastSeq) ? res.lastSeq : 0;
    const nextLastSeq = usedIncremental
      ? Math.max(merged.at(-1)?.seq || 0, serverLast, last)
      : Math.max(merged.at(-1)?.seq || 0, serverLast);
    const nextUpdateRev = Number.isSafeInteger(res?.updateRev) ? Math.max(usedIncremental ? prevUpdateRev : 0, res.updateRev) : (usedIncremental ? prevUpdateRev : 0);
    topicState.value = {
      taskId,
      session, verified: !!session,
      messages: merged,
      hasMore: nextHasMore,
      loaded: true,
      lastSeq: nextLastSeq,
      updateRev: nextUpdateRev,
      loading: false,
      olderError: "",
    };
    rememberTopicCache(taskId, { session, messages: merged, hasMore: nextHasMore, lastSeq: nextLastSeq, updateRev: nextUpdateRev });
    if (syncRunning && touch === topicEventTouch && typeof res?.running === "boolean") {
      running.value = res.running;
    }
    apply?.(incoming);
    const addedVisible = Math.max(0, foldedRows.value.length - prevVisibleCount);
    const grew = addedVisible > 0 || (incoming.some((m) => m.seq > last) && nextLastSeq > last) || (!prevRunning && running.value);
    const stayed = !transcript.value || transcript.value.scrollTop >= prevTop - 4;
    if (grew) {
      if (stick.stickToBottom.value && stayed) {
        pinVirtualTail();
        await stick.scrollToBottom();
      } else if (addedVisible > 0) {
        void stick.notifyNewMessages(addedVisible);
      }
    }
    return true;
  } catch (e) {
    if (!isCurrent()) return false;
    if ([401, 403].includes(e?.status)) {
      denyChatAccess(e);
      return false;
    }
    if ([400, 404].includes(e?.status)) {
      handleInvalidTopic(taskId);
      if (typeof tailProbe !== "undefined") tailProbe.wake();
      apply?.([]);
      return false;
    }
    if (!e?.network) {
      error.value = e?.message || String(e);
      apply?.([]);
    }
    return false;
  }
}

async function chooseView(nextMode) {
  const target = nextMode === "topic" && selectedTopic.value ? "topic" : "main";
  if (viewMode.value === target) return;
  stopBubblePlayback();
  saveEmployeeScroll(currentScrollKey(), stick.saveScrollPosition());
  viewMode.value = target;
  history.touch();
  resetVirtualWindow();
  if (target === "topic" && selectedTopic.value?.taskId) {
    topicDirty = false;
    await loadTopic(selectedTopic.value.taskId, { resetScroll: true });
    return;
  }
  topicLoadSeq++;
  topicReads.cancel();
  if (topicState.value.loading) topicState.value = { ...topicState.value, loading: false };
  await nextTick();
  if (disposed || viewMode.value !== "main") return;
  const saved = getEmployeeScroll(scrollKey());
  if (saved != null) await stick.restoreScrollPosition(saved);
  else {
    pinVirtualTail();
    await stick.scrollToBottom({ force: true });
  }
  if (virtualActive.value) scheduleVirtualSync();
  if (mainDirty) {
    mainDirty = false;
    await refresh();
  }
}

function openMessageTask(taskId, target) {
  if (!taskId) return;
  if (selectedTopic.value?.taskId === taskId) {
    if (viewMode.value !== "topic") void chooseView("topic");
    if (!target?.view) return;
  }
  if (target?.view) emit("task", taskId, target);
  else emit("task", taskId);
}

function exitTopic() {
  if (inTopic.value) saveEmployeeScroll(topicScrollKey(activeTopicId.value), stick.saveScrollPosition());
  emit("exit-topic");
}

const history = createChatHistory({
  api: (path, ...args) => props.api(path + "&stepSummaries=1", ...args),
  // Only consume metadata after the history generation, session and cursor accepted the page.
  onVerifiedPage: page => {
    acceptTaskPage(page);
    if (typeof page?.taskTag === "string") activeTag.value = page.taskTag;
  },
  onReset: clearTaskFacts,
  onDenied: denyChatAccess,
  path: () => `/employees/${props.employeeId}/chat`,
  messages,
  running,
  hasMore,
  moodWeather,
  cache: createChatCache(props.userId, props.employeeId),
  needsTaskMeta: rows => rows.some(m => (m.topicTaskId && !taskStatus.value[m.topicTaskId]) ||
    m.tasks?.some(t => t?.id && !taskStatus.value[t.id])),
});

const retryTail = retryRead(() => void refresh(), () => props.active && !disposed && !document.hidden);
let observedTail = "";
const tailEligible = () => props.active && !disposed && !tailDenied && hydrated.value &&
  !document.hidden && navigator.onLine !== false;
function verifiedWatermark() {
  const state = topicState.value;
  const session = boundDialogSession || (history.verified ? history.session : "") || (state.verified ? state.session : "");
  const main = history.verified && history.session === session;
  const topic = state.verified && state.session === session;
  return { session, lastSeq: Math.max(main ? history.lastSeq() : 0, topic ? state.lastSeq || 0 : 0),
    updateRev: Math.max(main ? history.updateRev : 0, topic ? state.updateRev || 0 : 0) };
}
const tailProbe = createChatTailProbe({
  eligible: tailEligible,
  busy: () => running.value || outboxCtrl.hasPending.value,
  async probe(signal) {
    const topic = activeTopicId.value, target = props.employeeId, before = verifiedWatermark();
    let generation = dialogGeneration;
    const current = () => !signal.aborted && tailEligible() && generation === dialogGeneration && props.employeeId === target && activeTopicId.value === topic;
    let head;
    try {
      head = await props.api(`/employees/${encodeURIComponent(target)}/chat?tail=1`, "GET", undefined,
        { signal, timeout: 8000, priority: "low" });
    } catch (e) {
      // Revocation may also arrive while push is unavailable. Immediately
      // invalidate pending reads and both main/topic caches, even if the user
      // is currently viewing a topic. A network failure only backs off.
      if (current() && [401, 403, 404].includes(e?.status)) denyChatAccess(e);
      return false;
    }
    if (!current() || !head?.session?.id || !Number.isSafeInteger(head.lastSeq) ||
        !Number.isSafeInteger(head.updateRev) || typeof head.running !== "boolean") return false;
    const exact = JSON.stringify([head.session.id, head.lastSeq, head.updateRev]);
    const relation = classifyChatHead(before, verifiedWatermark(), head);
    if (relation === "stale") return undefined;
    if (relation === "reset") {
      confirmChatSession(head.session.id, "probe", true);
      generation = dialogGeneration;
      observedTail = "";
    }
    const mainHasHead = !topic && history.verified && history.session === head.session.id &&
      history.lastSeq() === head.lastSeq && history.updateRev === head.updateRev;
    const known = (mainHasHead || observedTail === exact) && head.running === running.value;
    if (known) { observedTail = exact; return undefined; }
    // A lightweight probe is only an invalidation: never advance the real
    // message/update or read-receipt cursors to the probe's raw maximum.
    // Queue a fresh read even if an earlier GET is still in flight.
    const synced = await refresh(undefined, true, undefined, true);
    if (!current() || synced !== true) return false;
    observedTail = exact;
    return true;
  },
});
watch([() => props.active, () => props.employeeId, activeTopicId, hydrated], () => {
  tailProbe.pause();
  observedTail = "";
  if (tailEligible()) tailProbe.start();
}, { flush: "post" });
watch(running, value => { if (value && tailEligible()) tailProbe.kick(); });
function confirmedTailSeq() {
  if (!inTopic.value) return history.verified ? history.lastSeq() : 0;
  const state = topicState.value;
  if (!state.verified || !state.session || state.taskId !== activeTopicId.value) return 0;
  return Math.max(state.lastSeq || 0, history.verified && history.session === state.session ? history.lastSeq() : 0);
}
function confirmTail() {
  if (disposed || tailDenied || !props.active || document.hidden) return;
  const session = inTopic.value ? (topicState.value.verified && topicState.value.session) : (history.verified && history.session);
  if (!session || session !== boundDialogSession) return;
  const seq = confirmedTailSeq();
  if (seq > 0) emit("received", props.employeeId, session, seq, mountedChatEpoch);
}
watch(
  () => [props.active, inTopic.value, lastSeq.value, topicState.value.loaded, topicState.value.lastSeq, artifactSession.value],
  confirmTail,
  { flush: "post" },
);
watch(
  () => [props.active, props.summary?.lastSeq || 0, props.summary?.unread || 0],
  ([isActive, summaryLast, summaryUnread]) => {
    if (disposed || !isActive || document.hidden) return;
    const tail = confirmedTailSeq();
    if (summaryLast > tail) {
      pendingRevisionRefresh = false;
      void refresh(undefined, true, undefined, true);
    } else if (summaryUnread > 0 && tail > 0) {
      confirmTail();
    }
  },
  { flush: "post" },
);
function onChatVisible() {
  if (document.hidden || navigator.onLine === false) {
    tailProbe.pause();
    stopBubblePlayback();
    return;
  }
  if (props.active) {
    confirmTail();
    void refresh(undefined, true, undefined, true);
    tailProbe.start();
  }
}
function onChatFocus() {
  if (!document.hidden && props.active) {
    confirmTail();
    if (pendingRevisionRefresh || (props.summary?.lastSeq || 0) > confirmedTailSeq()) {
      pendingRevisionRefresh = false;
      void refresh();
    }
  }
}
onMounted(() => {
  document.addEventListener("visibilitychange", onChatVisible);
  window.addEventListener("pageshow", onChatVisible);
  window.addEventListener("focus", onChatFocus);
  window.addEventListener("online", onChatVisible);
  window.addEventListener("offline", onChatVisible);
});
onBeforeUnmount(() => {
  tailProbe.pause();
  retryTail.reset();
  document.removeEventListener("visibilitychange", onChatVisible);
  window.removeEventListener("pageshow", onChatVisible);
  window.removeEventListener("focus", onChatFocus);
  window.removeEventListener("online", onChatVisible);
  window.removeEventListener("offline", onChatVisible);
});

function onLoadTask(taskId, {signal}={}) {
  if (!props.api || !props.employeeId || !taskId) return Promise.resolve(null);
  return props.api(`/employees/${encodeURIComponent(props.employeeId)}/tasks/${encodeURIComponent(taskId)}`,"GET",undefined,{signal});
}

// 天气小图标固定在热心市民最后一次发言所在气泡组的头像旁。
const lastBotAvatarIndex = computed(() => {
  const rows = displayed.value;
  let idx = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    const m = rows[i].message;
    if (!m.archiveRow && !m.notice && m.role !== "user") { idx = i; break; }
  }
  while (idx > 0 && rows[idx].continued) idx--;
  return idx;
});

function onLoadStepOutput(seq, message) {
  return loadStepOutput(props.api, `/employees/${props.employeeId}/chat`, seq, artifactSession.value, message);
}

async function onRemember(message) {
  if (!props.remember || !message?.text) return false;
  const claim = String(message.displayText || message.text).replace(/\s+/g, " ").trim();
  const short = [...claim].slice(0, 200).join("");
  try {
    const res = await props.remember({ claim: short, memoryKind: "preference", memoryScene: "chat", source: "ui" });
    if (res === false) return false;
    showNotice("已保存到长期记忆");
    return true;
  } catch (e) {
    error.value = e?.message || String(e);
    return false;
  }
}

function quoteMessage(quote) {
  quoted.value = quote;
  input.value?.focus();
}

function refillMessage(message) {
  if (props.readonly || !message) return;
  const text = String(message.displayText || message.text || "");
  if (text) draft.value = draft.value ? `${draft.value}\n${text}` : text;
  if (message.quote && !quoted.value) quoted.value = message.quote;
  if (message.taskRefs?.length) {
    for (const refItem of message.taskRefs) addTaskRef(refItem);
  }
  void nextTick(() => input.value?.focus());
}

const findMessageEl = (seq) => transcript.value?.querySelector(`[data-message-seq="${seq}"]`) || null;
const MAX_JUMP_PAGES = 3;

async function revealSeqInDom(seq) {
  const idx = displayed.value.findIndex((row) => row.message.seq === seq || row.message.foldedSeqs?.includes(seq));
  if (idx < 0) return null;
  if (virtualActive.value) {
    vStart.value = Math.max(0, idx - VIRTUAL_OVERSCAN);
    vEnd.value = Math.min(displayed.value.length, idx + VIRTUAL_OVERSCAN + 20);
  }
  await nextTick();
  return findMessageEl(displayed.value[idx]?.message.seq ?? seq);
}

async function jumpTo(seq, fromTopic = false) {
  if (tailDenied || !Number.isSafeInteger(seq) || seq < 1 || seq === Number.MAX_SAFE_INTEGER) return;
  const generation = dialogGeneration, session = boundDialogSession;
  const currentQuote = () => !disposed && !tailDenied && generation === dialogGeneration && session === boundDialogSession;
  await nextTick();
  let target = await revealSeqInDom(seq);
  // Page linearly at most 3 pages; older quotes are fetched directly by seq anchor.
  let pages = 0;
  while (currentQuote() && !target && pages < MAX_JUMP_PAGES && (inTopic.value ? activeHasMore.value : hasMore.value) && (activeMessages.value[0]?.seq ?? Infinity) > seq && !disposed) {
    const first = activeMessages.value[0]?.seq;
    await loadOlder(true);
    pages++;
    target = await revealSeqInDom(seq);
    if (activeMessages.value[0]?.seq === first) break;
  }
  if (!currentQuote()) return;
  if (!target && inTopic.value && !fromTopic && !disposed) {
    await chooseView("main");
    if (!currentQuote()) return;
    return jumpTo(seq, true);
  }
  if (!target && !inTopic.value && !disposed) {
    try {
      const page = await props.api(`/employees/${props.employeeId}/chat?before=${seq + 1}&limit=1&stepSummaries=1`);
      if (!currentQuote() || !session || page?.session?.id !== session) return;
      acceptTaskPage(page);
      const source = page?.messages?.find((row) => row.seq === seq);
      if (source) {
        olderReferences.value = mergeMessages(olderReferences.value, [source]);
        target = await revealSeqInDom(seq);
      }
    } catch (e) {
      if (!disposed && !e?.network) error.value = e?.message || String(e);
      return;
    }
  }
  if (!currentQuote()) return;
  if (!target) { error.value = "原消息暂不可见或已不存在"; return; }
  stick.unlock();
  target.dispatchEvent(new CustomEvent("vega-select-version", { detail: { seq } }));
  target.scrollIntoView({ block: "center", behavior: "instant" });
  target.focus({ preventScroll: true });
  scheduleVirtualSync();
}

function jumpToBottom() {
  pinVirtualTail();
  void nextTick(() => {
    void stick.jumpToBottom("smooth");
  });
}

let archiveRequest;
function clearArchive(canLoad = true) {
  archiveRequest?.abort();
  archiveRequest = undefined;
  archiveLoading.value = false;
  archivedRows.value = [];
  archiveMore.value = canLoad;
  archiveFailed.value = false;
}
async function loadArchive() {
  if (disposed || tailDenied || inTopic.value || archiveRequest || !hasArchivePage.value) return;
  const controller = archiveRequest = new AbortController();
  archiveLoading.value = true;
  archiveFailed.value = false;
  const offset = archivedRows.value.length;
  try {
    const page = await props.api(`/employees/${props.employeeId}/legacy?timeline=1&offset=${offset}`,
      "GET", undefined, { signal: controller.signal, priority: "low" });
    if (disposed || controller.signal.aborted || !props.hasHistory) return;
    const added = archivePage(page.messages, offset);
    const apply = () => {
      if (disposed || tailDenied || controller.signal.aborted) return;
      archiveMore.value = !!added.length && (page.hasMore ?? offset + added.length < page.total);
      archivedRows.value = added.concat(archivedRows.value);
    };
    // Fetch outside the position lock: a slow archive must not block sending,
    // following new messages or switching to a task topic.
    if (inTopic.value || !props.active) apply();
    else if (stick.stickToBottom.value) {
      apply();
      pinVirtualTail();
      // Paging only needs the updated DOM height. The scroll follows on the
      // next paint, which can be suspended while the tab is in the background.
      void stick.scrollToBottom();
      await nextTick();
    } else await stick.preservePosition(apply);
  } catch (e) {
    if (disposed || controller.signal.aborted) return;
    if ([401, 403, 404].includes(e.status)) clearArchive(false);
    else archiveFailed.value = true;
  } finally {
    if (archiveRequest === controller) {
      archiveRequest = undefined;
      archiveLoading.value = false;
    }
  }
}

async function applyOlderPage(apply) {
  if (!props.active) {
    apply();
    return;
  }
  if (stick.stickToBottom.value) {
    apply();
    pinVirtualTail();
    void stick.scrollToBottom();
    await nextTick();
  } else {
    await stick.preservePosition(apply);
  }
}

/** Prepend one older page while keeping the message under the reader's eyes exactly where it was. */
async function loadOlder(liveOnly = false) {
  if (loadingOlder.value || !activeHasMore.value || disposed || tailDenied) return;
  if (inTopic.value) {
    const taskId = activeTopicId.value;
    const first = topicState.value.messages[0]?.seq, session = topicState.value.session, generation = dialogGeneration;
    if (!taskId || !first || !session || topicState.value.taskId !== taskId) return;
    loadingOlder.value = true;
    topicState.value = { ...topicState.value, olderError: "" };
    try {
      const res = await props.api(topicChatPath(taskId, `before=${first}&limit=${TOPIC_PAGE_SIZE}`));
      if (disposed || tailDenied || generation !== dialogGeneration || !inTopic.value || activeTopicId.value !== taskId || topicState.value.messages[0]?.seq !== first) return;
      if (res?.session?.id !== session) {
        if (res?.session?.id) {
          confirmChatSession(res.session.id, "probe", true);
          void loadTopic(taskId, { resetScroll: false, forceFull: true });
        }
        return;
      }
      acceptTaskPage(res);
      await applyOlderPage(() => {
        if (disposed || tailDenied || generation !== dialogGeneration || topicState.value.session !== session) return;
        const merged = mergeMessages(res?.messages || [], topicState.value.messages);
        const nextHasMore = (res?.messages?.length || 0) > 0 && Boolean(res?.hasMore);
        const nextLastSeq = Math.max(topicState.value.lastSeq || 0, merged.at(-1)?.seq || 0);
        topicState.value = { ...topicState.value, messages: merged, hasMore: nextHasMore, lastSeq: nextLastSeq };
        rememberTopicCache(taskId, { session, messages: merged, hasMore: nextHasMore, lastSeq: nextLastSeq, updateRev: topicState.value.updateRev });
      });
    } catch (e) {
      if (!disposed && !tailDenied && generation === dialogGeneration &&
          inTopic.value && activeTopicId.value === taskId && topicState.value.session === session && !e?.network) {
        if ([401, 403].includes(e?.status)) denyChatAccess(e);
        else if ([400, 404].includes(e?.status)) {
          handleInvalidTopic(taskId);
          tailProbe.wake();
        } else {
          topicState.value = { ...topicState.value, olderError: e?.message || String(e) };
          error.value = e?.message || String(e);
        }
      }
    } finally {
      loadingOlder.value = false;
    }
    return;
  }
  if (!liveOnly && archiveNext.value && !archiveFailed.value) return loadArchive();
  if (!hasMore.value) return;
  loadingOlder.value = true;
  try {
    await history.older(applyOlderPage);
  } catch (e) { if (!disposed && !e.network) error.value = e.message; }
  finally { loadingOlder.value = false; }
}

const OLDER_THRESHOLD = 600;
async function retryOlder() {
  if (!inTopic.value && archiveFailed.value) await loadArchive();
  else await loadOlder();
  if (!disposed && props.active && !inTopic.value) await fillViewport();
}
function pageStart() {
  return inTopic.value ? activeMessages.value[0]?.seq : messages.value[0]?.seq + ":" + archivedRows.value.length;
}
async function fillViewport() {
  // A page of raw messages may hold few visible bubbles (tool calls are hidden); keep paging until the view can scroll.
  for (let guard = 0; guard < 20 && activeHasMore.value && !disposed; guard++) {
    const el = transcript.value;
    if (el && el.scrollHeight > el.clientHeight + OLDER_THRESHOLD) break;
    if (!inTopic.value && (archiveLoading.value || (archiveFailed.value && !hasMore.value))) break;
    const first = pageStart();
    await loadOlder();
    if (pageStart() === first) break;
  }
}

let ready = false;
function onScroll() {
  if (adjustingVirtualScroll) return;
  const el = transcript.value;
  if (!el) return;
  // Remember the last genuinely visible viewport. A standalone tab may hide
  // this DOM before the active-prop watcher runs; a zero-sized hidden page
  // must never overwrite the actual reading position.
  if(props.active&&el.clientHeight>0){
    const key=currentScrollKey();queueMicrotask(()=>{if(!disposed&&props.active&&key===currentScrollKey()&&transcript.value===el&&el.clientHeight>0)saveEmployeeScroll(key,stick.saveScrollPosition());});
  }
  if (virtualActive.value) scheduleVirtualSync();
  if (!ready || el.scrollTop >= OLDER_THRESHOLD || !activeHasMore.value || loadingOlder.value) return;
  if (inTopic.value ? topicState.value.olderError : archiveLoading.value || (archiveFailed.value && !hasMore.value)) return;
  const first = pageStart();
  void loadOlder().then(() => { if (!disposed && pageStart() !== first) onScroll(); });
}

watch([() => props.hasHistory, () => props.active, inTopic, hydrated], async ([enabled, active, topic, loaded]) => {
  if (!enabled) return clearArchive();
  if (!active || topic || !loaded || archivedRows.value.length || !archiveMore.value || archiveFailed.value) return;
  await loadArchive();
  if (!disposed && props.active && !inTopic.value) await fillViewport();
});

async function load() {
  if (selectedTopic.value?.taskId) {
    viewMode.value = "topic";
    ready = true;
    hydrated.value = true;
    mainDirty = true;
    void loadTopic(selectedTopic.value.taskId, { resetScroll: true });
    void history.load().then(() => {
      if (!disposed) {
        if (history.verified) confirmChatSession(history.session);
        settled = true;
        baseSeq = lastSeq.value;
        void nextTick(confirmTail);
      }
    }).catch(() => {});
    return;
  }
  let cached = false, cachedTop = 0;
  const savedScroll = getEmployeeScroll(scrollKey());
  try {
    await history.load(async () => {
      cached = true;
      hydrated.value = true;
      artifactSession.value = history.session;
      ready = true;
      if (inTopic.value) return;
      if (savedScroll != null) {
        await stick.restoreScrollPosition(savedScroll);
      } else {
        pinVirtualTail();
        await stick.scrollToBottom({ force: true });
      }
      cachedTop = transcript.value?.scrollTop ?? 0;
      if (virtualActive.value) scheduleVirtualSync();
    });
    if (history.verified) confirmChatSession(history.session);
    void nextTick(confirmTail);
    hydrated.value = true;
    if (disposed) return;
    if (!inTopic.value) {
      if (savedScroll != null && !cached) {
        await stick.restoreScrollPosition(savedScroll);
        if (virtualActive.value) scheduleVirtualSync();
      } else if (savedScroll == null) {
        const stayedAtBottom = !transcript.value || transcript.value.scrollTop >= cachedTop - 4;
        if (!cached || (stick.stickToBottom.value && stayedAtBottom)) {
          pinVirtualTail();
          await stick.scrollToBottom({ force: !cached });
        }
      }
    }
    ready = true;
    settled = true; baseSeq = lastSeq.value;
    if (!inTopic.value) await fillViewport();
  } catch (e) {
    hydrated.value = true;
    if (!disposed) retryTail.failed(e);
    if (!disposed && !e.network && !e.aborted) error.value = e.message;
  }
}

/** Fetch only messages after the newest one we hold; `apply` runs in the same tick as the merge. */
async function refresh(apply, syncRunning = true, event, fresh = false) {
  if (tailDenied) return false;
  const generation = dialogGeneration, historyEpoch = history.historyEpoch;
  if (inTopic.value && typeof refreshTopic === "function") {
    return topicReads(activeTopicId.value, apply, syncRunning);
  }
  const prevTop = transcript.value?.scrollTop ?? 0;
  const prevRunning = running.value;
  const prevVisibleCount = foldedRows.value.length;
  const prevLastSeq = history.lastSeq();
  const liveTurnUpdate = event?.type === "message_end" || (prevRunning && typeof apply === "function");
  const maybeArmLiveBubbles = (incoming) => {
    if (disposed || !Array.isArray(incoming) || !incoming.length) return;
    if (bubblePlayback.value && incoming.some((m) => Number.isSafeInteger(m?.seq) && m.seq > bubblePlayback.value.seq)) {
      stopBubblePlayback();
    }
    if (
      !liveTurnUpdate ||
      props.active === false ||
      inTopic.value ||
      !settled ||
      (typeof document !== "undefined" && document.hidden) ||
      incoming.length !== 1
    ) {
      return;
    }
    const msg = incoming[0];
    const sid = history.session || event?.session || "";
    if (!sid || !msg || msg.role !== "assistant" || !Number.isSafeInteger(msg.seq) || msg.seq <= prevLastSeq) return;
    startBubblePlayback(sid, msg);
  };
  try {
    const appended = event?.chatRow && !event.chatRow.deliveryVersion && !event.chatRow.requirementNoticeVersion && history.append(event.session, event.chatRow);
    let added;
    if (appended) {
      artifactSession.value = history.session;
      added = event.chatRow.seq > prevLastSeq ? [event.chatRow] : [];
      maybeArmLiveBubbles(added);
      apply?.(added);
    } else if (liveTurnUpdate) {
      added = await history.newer((incoming) => {
        artifactSession.value = history.session;
        maybeArmLiveBubbles(incoming);
        apply?.(incoming);
      }, syncRunning, fresh);
    } else {
      added = await history.newer(apply, syncRunning, fresh);
      if (bubblePlayback.value && added?.some((m) => Number.isSafeInteger(m?.seq) && m.seq > bubblePlayback.value.seq)) {
        stopBubblePlayback();
      }
    }
    if (disposed || tailDenied || generation !== dialogGeneration) return false;
    if (typeof retryTail !== "undefined") { retryTail.reset(); void nextTick(confirmTail); }
    artifactSession.value = history.session;
    if (history.verified) confirmChatSession(history.session, "main", historyEpoch !== history.historyEpoch);
    if (inTopic.value) return true; // never move the topic viewport for a late main-chat read
    if (typeof markTopicDirty === "function" && added?.length) markTopicDirty();
    const addedVisible = Math.max(0, foldedRows.value.length - prevVisibleCount);
    const grew = addedVisible > 0 || (added?.length > 0 && history.lastSeq() > prevLastSeq) || (!prevRunning && running.value);
    const stayed = !transcript.value || transcript.value.scrollTop >= prevTop - 4;
    if (grew) {
      if (stick.stickToBottom.value && stayed) {
        pinVirtualTail();
        await stick.scrollToBottom();
      } else if (addedVisible > 0) {
        void stick.notifyNewMessages(addedVisible);
      }
    }
    return true;
  } catch (e) {
    if (!disposed && !props.active) pendingRevisionRefresh = true;
    if (!disposed && typeof retryTail !== "undefined") retryTail.failed(e);
    if (!disposed && !e.network && !e.aborted) { error.value = e.message; apply?.([]); }
    return false;
  }
}

/**
 * The turn is over. Keep the typing row on screen until the reply is in hand, then swap them in one tick:
 * merge the reply and clear `running` together so no frame shows neither.
 */
function finishTurn() {
  const current = turn;
  return refresh(() => {
    if (current !== turn) return; // a new turn already started; it owns the typing row now
    clearReplyPreview();
    running.value = false;
  });
}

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
  const composer = activeComposer();
  error.value = "";
  try {
    const items = await readAttachments(picked, composer.attachments, { signal: ctx.signal, onProgress: ctx.onProgress });
    composer.attachments.push(...items);
  } catch (e) {
    if (!isUploadAborted(e)) error.value = e.message;
  }
});

const extras = ref(null);
watch([() => files.value?.length || 0, () => taskRefs.value.length, quoted, uploading], ([count, refs, quote, busy], [oldCount, oldRefs, oldQuote, wasBusy]) => {
  if (!props.compact || !extras.value || busy) return;
  if (count > oldCount || (wasBusy && count)) extras.value.scrollLeft = extras.value.scrollWidth;
  else if (refs > oldRefs || (quote && quote !== oldQuote)) {
    const item = extras.value.querySelector(quote !== oldQuote ? ".composer-quote" : ".task-ref-chip:last-child");
    if (item) extras.value.scrollLeft += item.getBoundingClientRect().left - extras.value.getBoundingClientRect().left;
  }
}, { flush: "post" });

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

async function send() {
  if (tailDenied || props.readonly || uploading.value || switchingTopic.value || (!draft.value.trim() && !files.value.length)) return;
  stopBubblePlayback();
  error.value = "";
  const items = [...files.value];
  const refs = [...taskRefs.value];
  const payload = attachmentPayload(items);
  const tid = activeTopicId.value;
  const draftMsg = {
    role: "user",
    text: draft.value,
    ...payload,
    quote: quoted.value,
    ...(refs.length ? { taskRefs: refs } : {}),
    ...(tid ? { topicTaskId: tid } : {}),
    afterSeq: tid ? (topicState.value.lastSeq || 0) : history.lastSeq(),
    _employeeId: props.employeeId,
  };
  try {
    const sendingPromise = outboxCtrl.enqueue(draftMsg);
    if (tid && typeof markMainDirty === "function") markMainDirty();
    else if (!tid && typeof markTopicDirty === "function") markTopicDirty();
    draft.value = "";
    clearAttachments(files.value);
    files.value = [];
    quoted.value = undefined;
    taskRefs.value = [];
    pinVirtualTail();
    void stick.scrollToBottom({ force: true });
    return sendingPromise;
  } catch (e) {
    error.value = e?.message || String(e);
  }
}

function retry(message) {
  return outboxCtrl.retry(message);
}

async function stop() {
  if (stopping.value) return;
  stopping.value = true;
  try { await props.api(`/employees/${props.employeeId}/cancel`, "POST", {}); }
  catch (e) { error.value = e.message; stopping.value = false; }
  finally {
    if (!running.value) stopping.value = false;
  }
}

async function wakeEmployee() {
  if (waking.value || props.readonly || !props.canManage) return;
  if (props.onWake) {
    waking.value = true;
    emit("wake");
    clearTimeout(wakeTimer);
    wakeTimer = setTimeout(() => { if (!disposed) waking.value = false; }, 2500);
    return;
  }
  waking.value = true;
  error.value = "";
  try {
    if (props.api && props.employeeId) {
      await props.api(`/employees/${props.employeeId}/control`, "POST", { action: "settings", sleeping: false });
      showNotice("已一键叫醒热心市民");
    } else {
      emit("open-settings");
    }
  } catch (e) {
    error.value = e?.message || String(e);
  } finally {
    waking.value = false;
  }
}

function keydown(event) {
  if (isImeEvent(event) || hasActionModifier(event)) return;
  if (event.key === "Enter" && !event.shiftKey && !matchMedia("(pointer: coarse)").matches) {
    event.preventDefault();
    void send();
  }
}

function handleEvent(event) {
  if (!event) return;
  if (event.type === "text_delta" || event.type === "thinking_delta") {
    if (event.chatPreview && (event.session !== history.session || !running.value)) return;
    history.touch();
    running.value = true;
    if (event.type === "text_delta" && event.chatPreview && typeof event.data === "string" &&
        !disposed && !tailDenied && props.active && !inTopic.value && history.verified &&
        replyPreview.value.length < 8192) {
      replyPreview.value += event.data.slice(0, 8192 - replyPreview.value.length);
      if (stick.stickToBottom.value) void stick.scrollToBottom();
    }
    return;
  }
  history.touch();
  switch (event.type) {
    case "started":
      clearReplyPreview();
      turn++;
      running.value = true;
      error.value = "";
      break;
    case "message_start":
      clearReplyPreview();
      running.value = true;
      break;
    case "error":
      clearReplyPreview();
      error.value = typeof event.data === "string" ? event.data : event.data?.message;
      break;
    case "done":
      void finishTurn();
      break;
    case "message_end": {
      // Swap the temporary text for the persisted row. A late history read
      // from a previous tool round must not clear the next answer.
      const epoch = previewEpoch;
      const clear = () => { if (epoch === previewEpoch) clearReplyPreview(); };
      void refresh(clear, false, event).finally(clear);
      break;
    }
    case "compacted":
    case "user":
    case "steer":
      void refresh(undefined, false, event);
      break;
  }
}

let pendingRevisionRefresh = false;
watch(() => props.revision, () => {
  if (!props.active) {
    pendingRevisionRefresh = true;
    return;
  }
  void refresh(undefined, true, undefined, true);
});

watch(() => props.active, async (isActive, wasActive) => {
  if (wasActive && !isActive) {
    clearReplyPreview();
    stopBubblePlayback();
    if(transcript.value?.clientHeight>0)saveEmployeeScroll(currentScrollKey(), stick.saveScrollPosition());
    return;
  }
  if (isActive && wasActive === false) {
    if (inTopic.value && topicState.value.verified) confirmChatSession(topicState.value.session, "topic");
    else if (history.verified) confirmChatSession(history.session);
    const saved = getEmployeeScroll(currentScrollKey());
    if (saved != null) {
      await stick.restoreScrollPosition(saved);
    } else {
      pinVirtualTail();
      await stick.scrollToBottom({ force: true });
    }
    if (virtualActive.value) scheduleVirtualSync();
    if (pendingRevisionRefresh || (props.summary?.lastSeq || 0) > confirmedTailSeq()) {
      pendingRevisionRefresh = false;
      void refresh();
    } else if ((props.summary?.unread || 0) > 0) {
      confirmTail();
    }
  }
});

watch(
  [() => props.selectedTask?.taskId || "", () => props.selectedTask?.openTick || 0],
  async ([nextId, nextTickVal], [prevId, prevTickVal]) => {
    if (nextId) {
      clearReplyPreview();
      if (nextId === prevId && (nextTickVal === prevTickVal || (viewMode.value === "topic" && topicState.value.taskId === nextId))) return;
      stopBubblePlayback();
      saveEmployeeScroll(currentScrollKey(), stick.saveScrollPosition());
      viewMode.value = "topic";
      history.touch();
      resetVirtualWindow();
      await loadTopic(nextId, { resetScroll: true });
      return;
    }
    if (prevId) {
      const wasInTopic = viewMode.value === "topic";
      if (wasInTopic) saveEmployeeScroll(topicScrollKey(prevId), stick.saveScrollPosition());
      topicLoadSeq++;
      history.touch();
      topicReads.cancel();
      viewMode.value = "main";
      topicState.value = { taskId: "", messages: [], hasMore: false, loaded: false, lastSeq: 0, loading: false, olderError: "" };
      if (wasInTopic) {
        resetVirtualWindow();
        await nextTick();
        if (disposed || viewMode.value !== "main") return;
        const saved = getEmployeeScroll(scrollKey());
        if (saved != null) await stick.restoreScrollPosition(saved);
        else {
          pinVirtualTail();
          await stick.scrollToBottom({ force: true });
        }
        if (virtualActive.value) scheduleVirtualSync();
        if (mainDirty) {
          mainDirty = false;
          await refresh();
        }
      }
    }
  },
);

// `message_end` and `done` arrive in the same tick through one shared ref; a pre-flush watcher would only see
// the last of them, so every event is handled synchronously as it is assigned.
watch(() => props.event, () => { topicEventTouch++; }, { flush: "sync" });
watch(() => props.event, handleEvent, { flush: "sync" });
onMounted(load);
onBeforeUnmount(() => {
  stopBubblePlayback();
  if(transcript.value?.clientHeight>0)saveEmployeeScroll(currentScrollKey(), stick.saveScrollPosition());
  disposed = true;
  clearTimeout(errorTimer);
  clearTimeout(noticeTimer);
  clearTimeout(wakeTimer);
  if (virtualRaf && typeof cancelAnimationFrame === "function") cancelAnimationFrame(virtualRaf);
  topicReads.cancel();
  clearArchive();
  history.dispose();
});
</script>
<script>
const MAX_EMPLOYEE_SCROLL_MEMORY = 64;
const employeeScrollMemory = new Map();

function saveEmployeeScroll(key, pos) {
  if (!key) return;
  if (employeeScrollMemory.has(key)) employeeScrollMemory.delete(key);
  employeeScrollMemory.set(key, pos);
  if (employeeScrollMemory.size > MAX_EMPLOYEE_SCROLL_MEMORY) {
    const oldest = employeeScrollMemory.keys().next().value;
    if (oldest !== undefined) employeeScrollMemory.delete(oldest);
  }
}

function getEmployeeScroll(key) {
  if (!key || !employeeScrollMemory.has(key)) return undefined;
  const val = employeeScrollMemory.get(key);
  employeeScrollMemory.delete(key);
  employeeScrollMemory.set(key, val);
  return val;
}
</script>
<template>
  <section
    class="employee-chat"
    :class="{ 'is-dragging': dragging && !readonly }"
    @dragenter="!readonly && dragenter($event)"
    @dragover="!readonly && dragover($event)"
    @dragleave="!readonly && dragleave($event)"
    @drop="!readonly && drop($event)"
  >
    <div class="chat-context">
      <div class="bot-context" v-if="shared||activeTag">
        <span v-if="shared">仅你和原主人可查看此私聊 · 任务共享</span>
        <strong v-if="activeTag" :title="canSetTag ? '发送 /tag clear 清除共享标签' : '由 Bot 原主人设置，所有新任务共享'"># {{ activeTag }}</strong>
        <span v-if="shared" class="tag-policy">{{ activeTag ? '新任务共享标签' : '新任务未设置共享标签' }} · 仅原主人可修改</span>
      </div>
      <p v-if="error" class="banner error" role="alert"><span>{{ error }}</span><button type="button" class="icon" aria-label="关闭" @click="error = ''"><Icon name="close" :size="14" /></button></p>
      <p v-if="notice" class="banner notice" role="status"><span>{{ notice }}</span><button type="button" class="icon" aria-label="关闭" @click="notice = ''"><Icon name="close" :size="14" /></button></p>
      <p v-if="sleeping" class="sleep-strip" role="status">
        <span>{{ sleepBannerText }}</span>
        <button v-if="canManage && !readonly" type="button" class="sm primary wake-btn" :disabled="waking" :aria-busy="waking" @click="wakeEmployee"><Icon name="sun" :size="13" />{{ waking ? '正在叫醒…' : '一键叫醒' }}</button>
        <button v-if="canManage" type="button" class="link sm" @click="emit('open-settings')">前往设置</button>
      </p>
      <nav v-if="selectedTopic" class="chat-topic-tabs" aria-label="对话视图">
        <button type="button" :aria-pressed="!inTopic" @click="chooseView('main')">全部对话</button>
        <button type="button" class="topic-tab" :aria-pressed="inTopic" :aria-busy="topicState.loading && inTopic" :title="selectedTopicTitle" @click="chooseView('topic')">
          <span>{{ topicState.loading && switchingTopic ? '加载话题…' : continuousTopic(selectedTopic.taskId) ? '当前对话' : '话题' }}</span>
          <span v-if="selectedTopicTitle" class="topic-title">{{ selectedTopicTitle }}</span>
        </button>
        <button type="button" class="icon sm topic-close" aria-label="退出任务话题" title="返回全部对话并关闭任务详情" @click="exitTopic"><Icon name="close" :size="13" /></button>
      </nav>
    </div>
    <div class="chat-stage">
      <div ref="transcript" class="chat-scroll" aria-live="polite" :aria-busy="inTopic && topicState.loading && !topicState.loaded" @scroll.passive="onScroll">
        <div ref="chatColumn" class="chat-column">
          <div v-if="activeHasMore" class="chat-older" :aria-busy="loadingOlder || (!inTopic && archiveLoading)">
            <span v-if="loadingOlder || (!inTopic && archiveLoading)" class="spinner" aria-label="正在加载更早的消息"></span>
            <button v-else-if="inTopic ? topicState.olderError : archiveFailed" type="button" class="ghost sm" @click="retryOlder">加载失败，点击重试</button>
            <span v-else>上滑查看更早的消息</span>
          </div>
          <div v-if="!inTopic && hydrated && !messages.length && !archivedRows.length && !hasArchivePage && !outbox.length && !running" class="chat-welcome">
            <h3>今天，想交给{{ name }}什么？</h3>
            <p>直接告诉我目标。我会安排任务、跟进结果，需要你决定时再回来找你。</p>
            <div v-if="!readonly" class="welcome-prompts">
              <button type="button" @click="draft = '帮我处理一项工作：'; input?.focus()"><Icon name="plus" :size="15" />交代新工作</button>
              <button type="button" @click="draft = '目前有哪些任务需要我处理？'; input?.focus()"><Icon name="tasks" :size="15" />看看工作进度</button>
              <button type="button" @click="draft = '我可以直接在对话里调整哪些 Vega 设置？'; input?.focus()"><Icon name="settings" :size="15" />调整 Vega 设置</button>
            </div>
          </div>
          <p v-if="inTopic && topicState.loaded && !switchingTopic && !displayed.length && !outbox.length && !running" class="chat-notice topic-empty">还没有关联对话，可以直接在此围绕该任务讨论或补充。</p>
          <div v-if="virtualTopHeight > 0" class="virtual-spacer" :style="{ height: virtualTopHeight + 'px' }" aria-hidden="true"></div>
          <div ref="listEl" class="chat-list">
            <div v-for="row in renderedRows" :key="row.key" class="chat-row" :data-v-key="row.key">
              <p v-if="newAt > 0 && row.index === newAt" :class="markGone ? 'chat-new gone' : 'chat-new'" role="separator" aria-label="新消息"><span>新</span></p>
              <VegaControlCard v-if="row.message.vegaControl && !row.message.archiveRow" :api="api" :employee-id="employeeId" :message="row.message"
                :readonly="readonly || row.message.vegaControl.actor !== userId || row.message.vegaControl.session !== artifactSession"
                @open="emit('open-control', $event)" @changed="refresh(undefined, true, undefined, true)" />
              <p v-else-if="row.message.notice" class="chat-notice" :data-message-seq="row.message.seq">{{ row.message.text }}</p>
              <ChatMessage
                v-else-if="row.message.archiveRow"
                :message="row.message"
                :name="name"
                :employee-id="employeeId"
                :avatar="avatar"
                :self-tint="selfTint"
                :continued="row.continued"
                :group-pos="row.groupPos"
              />
              <ChatMessage
                v-else
                :message="row.message"
                :continued="row.continued"
                :group-pos="row.groupPos"
                :visible-bubble-count="bubblePlayback && bubblePlayback.session === artifactSession && bubblePlayback.seq === row.message.seq ? bubblePlayback.visibleCount : 0"
                :mood-weather="row.index === lastBotAvatarIndex ? moodWeather : ''"
                :hidden-task-ids="row.cards?.hiddenTaskIds"
                :hide-step-output="row.cards?.hideStepOutput"
                :topic-context="row.topicContext"
                :archive-task="activeTopicArchive"
                :name="name"
                :avatar="avatar"
                :self-tint="selfTint"
                :employee-id="employeeId"
                :viewer-id="userId"
                :report-api="readonly ? undefined : api"
                :publication-api="readonly ? api : undefined"
                :can-accept-interim="(canManage || shared) && !readonly"
                :can-answer="(canManage || shared) && !readonly"
                :task-status="taskStatus"
                :tasks="tasks"
                :task-by-id="effectiveTaskById"
                :load-step-output="onLoadStepOutput"
                :load-task="onLoadTask"
                :quotable="!readonly"
                :rememberable="!readonly && !!remember"
                :remember-action="!readonly && remember ? onRemember : undefined"
                @quote="quoteMessage"
                @refill="refillMessage"
                @jump="jumpTo"
                @task="openMessageTask"
                @retry="retry"
              />
            </div>
          </div>
          <div v-if="virtualBottomHeight > 0" class="virtual-spacer" :style="{ height: virtualBottomHeight + 'px' }" aria-hidden="true"></div>
          <article v-if="running" class="chat-message assistant chat-typing" :class="{ continued: typingContinued }" role="status" aria-label="正在输入中">
            <span v-if="typingContinued" class="chat-avatar spacer" aria-hidden="true"></span>
            <span v-else class="chat-avatar" aria-hidden="true"><EmployeeAvatar :employee-id="employeeId" :name="name" :avatar="avatar" /></span>
            <div class="chat-content">
              <div class="chat-heading"><strong v-if="!typingContinued">{{ name }}</strong><span>正在输入中</span></div>
              <div v-if="replyPreview && !inTopic" class="chat-bubble reply-preview">{{ replyPreview }}</div>
              <div v-else class="chat-bubble"><span class="typing-dots" aria-hidden="true"><i></i><i></i><i></i></span></div>
            </div>
          </article>
        </div>
      </div>
      <button v-if="stick.showJumpButton.value" type="button" class="jump-bottom-btn" :aria-label="stick.unreadCount.value > 0 ? `${stick.unreadCount.value} 条新消息，回到底部` : '回到底部'" @click="jumpToBottom">
        <Icon name="down" :size="14" />
        <span>{{ stick.unreadCount.value > 0 ? `${stick.unreadCount.value} 条新消息` : '回到底部' }}</span>
      </button>
      <div v-if="dragging && !readonly" class="drop-overlay" aria-hidden="true">
        <div class="drop-overlay-card"><Icon name="upload" :size="24" /><span>松开鼠标添加附件</span></div>
      </div>
    </div>
    <section v-if="credentialTask && canManage && !readonly" class="chat-cred-dock" aria-label="安全凭据录入">
      <header class="chat-cred-head">
        <div class="chat-cred-title">
          <Icon name="lock" :size="14" />
          <strong>{{ credentialTask.waitingAssist?.title || '需要安全录入凭据' }}</strong>
          <button type="button" class="link sm chat-cred-task" @click="openMessageTask(credentialTask.id)">{{ taskDisplayTitle(credentialTask) }}</button>
        </div>
        <button type="button" class="ghost sm" @click="credentialDockCollapsed = !credentialDockCollapsed">
          <Icon :name="credentialDockCollapsed ? 'arrow-up' : 'down'" :size="13" />
          {{ credentialDockCollapsed ? '展开录入框' : '收起' }}
        </button>
      </header>
      <div v-if="!credentialDockCollapsed" class="chat-cred-body">
        <p v-if="credentialTask.waiting" class="chat-cred-q">{{ credentialTask.waiting }}</p>
        <CredentialAssistForm
          :api="api"
          :task="credentialTask"
          :employee-id="employeeId"
          :employee-name="name"
          :can-submit="true"
          :compact="true"
          @submitted="onCredentialSubmitted"
          @open-settings="emit('open-settings', $event)"
        />
      </div>
    </section>
    <p v-if="readonly" class="readonly-note"><Icon name="lock" :size="14" />当前账号只能查看这位热心市民的对话和任务。</p>
    <form v-else class="chat-composer" :class="{ dragging }" @paste="paste" @submit.prevent="send">
      <div ref="extras" class="composer-extras">
        <ComposerTaskRefs :refs="taskRefs" @open="openMessageTask" @remove="removeTaskRef" />
        <ComposerQuote v-if="quoted" :quote="quoted" :name="name" @jump="jumpTo" @remove="quoted = undefined" />
        <div v-if="uploading" class="upload-bar" role="status" aria-live="polite">
          <span class="spinner mini-spinner" aria-hidden="true"></span>
          <span class="upload-label">正在读取/上传附件{{ uploadQueuedCount > 1 ? `（${uploadQueuedCount} 个）` : '' }}… {{ uploadProgress }}%</span>
          <div class="upload-track" aria-hidden="true"><div class="upload-fill" :style="{ width: uploadProgress + '%' }"></div></div>
          <button type="button" class="ghost sm upload-cancel" @click="cancelUpload">取消</button>
        </div>
        <div v-if="files.length" class="attachments">
          <div v-for="(file, index) in files" :key="(file.previewUrl || file.name || '') + '-' + index" class="attachment-chip" :class="{ 'has-thumb': isImage(file) && attachmentThumbSrc(file) }">
            <button v-if="isImage(file) && attachmentThumbSrc(file)" type="button" class="attach-thumb-btn" :title="'预览 ' + file.name" @click="previewAttachment(file, $event)">
              <img :src="attachmentThumbSrc(file)" :alt="file.name" class="attach-thumb" />
            </button>
            <span v-else class="attach-file-icon" aria-hidden="true"><Icon :name="isImage(file) ? 'image' : 'file'" :size="12" /></span>
            <span class="attach-name truncate" :title="file.name">{{ file.name }}</span>
            <button type="button" class="attach-remove" :aria-label="'移除 ' + file.name" :title="'移除 ' + file.name" @click="removeComposerFile(index)"><Icon name="close" :size="12" /></button>
          </div>
        </div>
      </div>
      <div class="composer-row">
        <input ref="fileInput" type="file" hidden multiple @change="upload" />
        <button type="button" class="icon attach" aria-label="添加附件" title="附件（支持拖拽或粘贴任意文件）" :disabled="uploading" @click="fileInput.click()"><Icon name="paperclip" /><span v-if="compact && files.length" class="file-count">{{ files.length }}</span></button>
        <MentionTextarea ref="input" v-model="draft" class="composer-input" :tasks="tasks || []" :commands="slashCommands" :auto-grow="true" rows="1" aria-label="发给热心市民的消息" :placeholder="compact ? (inTopic ? '回复当前话题…' : tasks?.length ? '发消息，# 引用任务' : '发消息，/ 查看命令') : continuousComposer ? '继续提问、补充要求或告诉我下一步…' : inTopic ? '回复当前任务话题，输入 # 可引用任务…' : '告诉我目标，输入 # 可引用任务，/ 查看命令…'" @keydown="keydown" @pick-task="addTaskRef" />
        <button v-if="running" type="button" class="stop" :disabled="stopping" :aria-busy="stopping" title="停止本轮" @click="stop"><Icon name="stop" :size="14" /><span>{{ stopping ? '停止中…' : '停止本轮' }}</span></button>
        <button class="primary send" :disabled="uploading || switchingTopic || (!draft.trim() && !files.length)" :aria-label="uploading ? '正在上传附件' : '发送'" :title="uploading ? '正在上传附件，请稍候…' : '发送'"><span v-if="uploading" class="spinner send-spinner" aria-hidden="true"></span><Icon v-else name="send" :size="18" /></button>
      </div>
      <p v-if="continuousComposer" class="composer-hint">直接发送即可继续对话 · # 引用历史交付 · /new 独立执行</p>
      <p v-else class="composer-hint">{{ inTopic ? '发送到当前任务话题，同步显示在全部对话 · # 引用任务 · /new 用新任务执行 · Enter 发送 · Shift + Enter 换行' : `# 引用任务 · /tag ${canSetTag ? '设置共享标签' : '查询共享标签'} · /new 用新任务执行（保留当前对话上下文） · 支持拖拽/粘贴附件 · Enter 发送 · Shift + Enter 换行` }}</p>
    </form>
  </section>
</template>
<style scoped>
.employee-chat { position: relative; display: flex; flex-direction: column; flex: 1; min-width: 0; min-height: 0; background: var(--chat-surface, var(--surface)); }
.chat-context { display: contents; }
.chat-context > .banner { flex: none; }
.sleep-strip { display: flex; align-items: center; justify-content: center; gap: 10px; flex-wrap: wrap; flex: none; padding: 8px 16px; border-bottom: 1px solid var(--border); background: var(--surface-2); color: var(--text-2); font-size: 12px; }
.wake-btn { gap: 5px; }
.chat-topic-tabs { display: flex; flex: none; align-items: center; gap: 6px; padding: 6px 12px; border-bottom: 1px solid var(--border); background: var(--chat-surface, var(--surface)); }
.chat-topic-tabs button { min-height: 28px; padding: 0 8px; border-color: transparent; background: transparent; font-size: 12px; }
.chat-topic-tabs button[aria-pressed="true"] { background: var(--accent-soft); color: var(--accent-text); }
.topic-tab { display: inline-flex; align-items: center; gap: 6px; justify-content: start; min-width: 0; max-width: 42rem; }
.topic-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 400; }
.topic-close { margin-left: auto; flex: none; color: var(--muted); }
.topic-empty { padding: 24px 0 8px; }
.chat-stage { position: relative; display: flex; flex-direction: column; flex: 1; min-height: 0; min-width: 0; }
.chat-scroll { flex: 1; min-height: 0; overflow-x: hidden; overflow-y: auto; overflow-anchor: none; scrollbar-width: thin; }
.chat-column { max-width: 820px; margin: 0 auto; padding: 16px 24px 8px; }
.chat-list { display: block; }
.chat-row { display: block; }
.chat-list > .chat-row:first-child :deep(.chat-message.continued) { margin-top: 0; }
.virtual-spacer { width: 100%; pointer-events: none; }
.chat-welcome { display: grid; gap: 8px; padding: 32px 0 24px; }
.chat-welcome h3 { font-size: 20px; background: var(--hero-title-bg, none); -webkit-background-clip: text; background-clip: text; color: var(--hero-title-color, inherit); }
.chat-welcome p { color: var(--text-2); }
.welcome-prompts { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 8px; }
.welcome-prompts .icon-svg { color: var(--accent); }
.chat-older { display: grid; place-items: center; height: 32px; color: var(--faint); font-size: 11px; }
.chat-older .spinner { width: 14px; height: 14px; }
.jump-bottom-btn { position: absolute; left: 50%; bottom: 12px; z-index: 12; transform: translateX(-50%); display: inline-flex; align-items: center; gap: 5px; min-height: 30px; padding: 0 13px; border: 1px solid var(--border-light, var(--border-strong)); border-radius: 999px; background: var(--bg-float, var(--surface)); color: var(--accent-text); box-shadow: var(--sh-lg); font-size: 12px; font-weight: 500; animation: rise-in .15s ease; }
.jump-bottom-btn:hover:not(:disabled) { border-color: var(--accent); background: var(--accent-softer); color: var(--accent); }
.drop-overlay { position: absolute; inset: 8px; z-index: 25; display: grid; place-items: center; border: 2px dashed var(--accent); border-radius: var(--r-lg); background: color-mix(in srgb, var(--accent-soft) 72%, transparent); pointer-events: none; }
.drop-overlay-card { display: inline-flex; align-items: center; gap: 8px; padding: 10px 16px; border-radius: var(--r-md); background: var(--bg-float, var(--surface)); color: var(--accent-text); box-shadow: var(--sh-sm); font-size: 13px; font-weight: 600; }
/* The typing row mirrors ChatMessage's assistant row (same avatar slot, heading and bubble) so the reply replaces it in place. */
.chat-typing { display: flex; align-items: flex-start; gap: var(--chat-gap); margin: 0 0 18px; min-width: 0; }
.chat-typing.continued { margin-top: -12px; }
.chat-typing .chat-avatar.spacer { height: 0; background: none; }
.chat-typing .chat-avatar { display: grid; place-items: center; flex: none; width: var(--chat-avatar); height: var(--chat-avatar); border-radius: 12px; background: var(--accent-soft); }
.chat-typing .chat-content { display: grid; gap: 4px; min-width: 0; max-width: min(100% - var(--chat-avatar) - var(--chat-gap), 76%, 580px); }
.chat-typing .chat-heading { display: flex; align-items: center; gap: 8px; min-height: 20px; color: var(--muted); font-size: 11px; }
.chat-typing .chat-heading strong { color: var(--text-2); font-size: 12px; font-weight: 600; }
.chat-typing .chat-bubble { justify-self: start; padding: 9px 13px; border-radius: 4px 14px 14px 14px; background: var(--assistant-bubble-bg, var(--surface-2)); box-shadow: var(--assistant-bubble-shadow, none); line-height: 1.65; }
.chat-typing .reply-preview { white-space: pre-wrap; overflow-wrap: anywhere; min-width: 0; max-width: 100%; }
.typing-dots { display: flex; align-items: center; gap: 4px; height: 23px; }
.typing-dots i { width: 6px; height: 6px; border-radius: 50%; background: var(--muted); animation: typing 1.2s ease-in-out infinite; }
.typing-dots i:nth-child(2) { animation-delay: .15s; }
.typing-dots i:nth-child(3) { animation-delay: .3s; }
@media (prefers-reduced-motion: reduce) { .typing-dots i { animation: none; opacity: .7; } }
@keyframes typing { 0%, 60%, 100% { opacity: .3; transform: translateY(0); } 30% { opacity: 1; transform: translateY(-2px); } }
.readonly-note { display: flex; align-items: center; justify-content: center; gap: 6px; flex: none; padding: 12px; border-top: 1px solid var(--border); color: var(--muted); font-size: 12px; }
.chat-cred-dock { flex: none; width: calc(100% - clamp(16px, 5%, 48px)); max-width: 772px; min-width: 0; margin: 0 auto 8px; padding: 10px 12px; border: 1px solid var(--warn-border); border-radius: var(--r-lg); background: var(--warn-soft); box-shadow: var(--sh-sm); display: flex; flex-direction: column; gap: 8px; max-height: min(68vh, 600px); overflow: hidden; }
.chat-cred-head { flex: none; display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; min-width: 0; }
.chat-cred-head > button { flex: none; }
.chat-cred-title { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 8px; flex: 1 1 0; min-width: 0; color: var(--warn); font-size: 12.5px; line-height: 1.4; }
.chat-cred-title :deep(.icon-svg) { flex: none; }
.chat-cred-title strong { min-width: 0; overflow-wrap: anywhere; word-break: break-word; }
.chat-cred-task { display: block; min-width: 0; max-width: min(320px, 100%); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: left; font-size: 12px; }
.chat-cred-body { flex: 1 1 auto; min-height: 0; min-width: 0; overflow-y: auto; overflow-x: hidden; display: flex; flex-direction: column; gap: 8px; }
.chat-cred-q { flex: none; margin: 0; padding: 0 2px; color: var(--text-2); font-size: 12px; line-height: 18px; white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word; max-height: 90px; overflow-y: auto; }
.chat-composer { position: relative; flex: none; width: calc(100% - 48px); max-width: 772px; margin: 0 auto 12px; padding: 6px; border: 1px solid var(--border-light, var(--border-strong)); border-radius: var(--composer-radius, 14px); background: var(--composer-veil, var(--surface)); box-shadow: var(--composer-shadow, var(--sh-sm)); }
.chat-composer::before { content: ""; position: absolute; inset: -1px; border-radius: inherit; pointer-events: none; background: var(--composer-hairline, none); }
.chat-composer:focus-within { border-color: var(--composer-focus-border, var(--accent)); box-shadow: var(--composer-focus-shadow, 0 0 0 3px var(--accent-ring)); }
.chat-composer.dragging { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-ring); }
.upload-bar { display: flex; align-items: center; gap: 8px; padding: 4px 8px 6px; font-size: 11.5px; color: var(--text-2); }
.upload-label { white-space: nowrap; }
.upload-track { flex: 1; min-width: 60px; height: 4px; overflow: hidden; border-radius: 999px; background: var(--surface-3); }
.upload-fill { height: 100%; border-radius: inherit; background: var(--accent); transition: width .12s linear; }
.upload-cancel { min-height: 22px; padding: 0 6px; font-size: 11px; color: var(--danger); }
.mini-spinner { width: 12px; height: 12px; border-width: 1.5px; }
.send-spinner { width: 14px; height: 14px; border-width: 2px; border-color: rgb(255 255 255 / 35%); border-top-color: #fff; }
.composer-row { display: flex; align-items: flex-end; gap: 4px; }
.composer-input { flex: 1; min-width: 0; }
.composer-row :deep(textarea) { flex: 1; min-height: 36px; padding: 8px 4px; border: 0; background: transparent; box-shadow: none; resize: none; font-size: 14px; line-height: 1.45; }
.composer-row :deep(textarea:focus), .composer-row :deep(textarea:focus-visible) { box-shadow: none; outline: none; }
.attach { width: 36px; min-height: 36px; color: var(--muted); }
.send { width: 36px; min-height: 36px; padding: 0; border-radius: 10px; }
.stop { min-height: 36px; padding: 0 10px; border-color: var(--border); color: var(--danger); font-size: 12px; }
.chat-notice { margin: 4px auto 14px; max-width: 80%; color: var(--muted); font-size: 11px; text-align: center; }
.composer-hint { padding: 0 8px 0 44px; color: var(--faint); font-size: 11px; }
.attachments { display: flex; flex-wrap: wrap; gap: 6px; padding: 2px 4px 6px; }
.attachment-chip { display: inline-flex; align-items: center; gap: 5px; max-width: 220px; min-height: 28px; padding: 2px 4px 2px 6px; border: 1px solid var(--border); border-radius: 8px; background: var(--surface-2); font-size: 11.5px; color: var(--text-2); }
.attachment-chip.has-thumb { padding-left: 3px; }
.attach-thumb-btn { display: inline-flex; flex: none; padding: 0; min-height: 0; border: 0; border-radius: 5px; overflow: hidden; background: transparent; cursor: zoom-in; }
.attach-thumb { display: block; width: 26px; height: 26px; object-fit: cover; border-radius: 5px; }
.attach-file-icon { display: inline-flex; flex: none; color: var(--muted); }
.attach-name { min-width: 0; max-width: 140px; }
.attach-remove { display: inline-flex; align-items: center; justify-content: center; flex: none; width: 20px; min-height: 20px; padding: 0; border: 0; border-radius: 5px; background: transparent; color: var(--muted); }
.attach-remove:hover:not(:disabled) { background: var(--surface-3); color: var(--danger); }
@media (max-width: 767px) {
  .chat-column { padding: 10px var(--mobile-gutter) 4px; }
  .chat-welcome { padding: 16px 0; }
  .chat-welcome h3 { font-size: 18px; }
  .welcome-prompts { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; }
  .welcome-prompts button { flex-direction: column; gap: 4px; padding: 8px 2px; border-radius: var(--mobile-radius); font-size: 12px; white-space: normal; }
  .chat-typing { margin-bottom: 12px; }
  .chat-typing .chat-avatar { border-radius: var(--mobile-radius); }
  .chat-typing .chat-heading { min-height: 26px; }
  .chat-context { display: block; min-height: 0; max-height: 36%; overflow-y: auto; overscroll-behavior: contain; }
  .chat-topic-tabs { gap: 4px; padding: 2px var(--mobile-gutter); }
  .chat-topic-tabs button { min-height: var(--mobile-segment); }
  .chat-topic-tabs .topic-close { width: var(--mobile-segment); min-height: var(--mobile-segment); }
  .jump-bottom-btn { min-height: var(--mobile-control); }
  .chat-composer { width: calc(100% - 2 * var(--mobile-gutter)); margin: 0 var(--mobile-gutter) max(8px, env(safe-area-inset-bottom, 0px)); padding: 2px; border-radius: 16px; }
  /* Keep both the input and submit button reachable as the visual viewport shrinks. */
  .composer-extras { display: flex; align-items: center; gap: 6px; padding: 0 4px; overflow-x: auto; overscroll-behavior-x: contain; }
  .composer-extras .attachments, .composer-extras :deep(.composer-task-refs) { display: contents; }
  .composer-extras :deep(.composer-quote) { flex: none; width: 86%; margin: 0; }
  .composer-extras:has(.upload-bar) > :not(.upload-bar) { display: none; }
  .upload-bar { flex: none; width: 100%; }
  .attachment-chip { flex: none; max-width: min(82%, 220px); margin-top: 4px; border-radius: var(--mobile-radius); }
  .attach-remove { width: 32px; min-height: 32px; }
  .attach-thumb { width: 32px; height: 32px; }
  .upload-label { white-space: normal; overflow-wrap: anywhere; }
  .upload-cancel { min-height: 36px; }
  .chat-cred-dock { flex-shrink: 1; min-height: 0; width: calc(100% - 16px); margin: 0 8px 6px; max-height: min(56%, 420px); overflow-y: auto; }
  .chat-cred-body { overflow: visible; }
  .composer-row { gap: 2px; }
  .composer-row :deep(textarea.chat-draft) { min-height: 44px; max-height: clamp(44px, calc(var(--app-height, 100dvh) * .23), 160px); font-size: 16px; padding: 10px 2px; }
  .composer-row .attach, .composer-row .send { flex: none; width: 44px; min-height: 44px; border-radius: 14px; }
  .composer-row .send { border: 4px solid transparent; background-clip: padding-box; box-shadow: none; }
  .composer-row .attach { position: relative; }
  .file-count { position: absolute; top: 0; right: 0; padding: 0 4px; border-radius: 10px; background: var(--accent); color: var(--on-accent, white); font-size: 11px; line-height: 16px; }
  .composer-row .attach :deep(svg), .composer-row .send :deep(svg) { width: 19px; height: 19px; }
  .stop span { display: none; }
  .stop { flex: none; width: 44px; min-height: 44px; padding: 0; }
  .composer-hint { display: none; }
}
@media (pointer: coarse) { .composer-hint { display: none; } }
@media (max-height: 560px) { .chat-welcome p { display: none; } }
</style>

<style scoped>
.bot-context { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 6px 14px; color: var(--muted); font-size: 12px; border-bottom: 1px solid var(--border); }
.bot-context strong { color: var(--accent); overflow-wrap: anywhere; }
@media (max-width: 767px) {
  .bot-context { gap: 2px 8px; padding: 4px 10px; max-height: 60px; flex-shrink: 0; overflow-y: auto; }
}
</style>
