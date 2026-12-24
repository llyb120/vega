<script setup vapor>
import { openGroupChoices } from "../../shared/group-choice";
import { computed, defineVaporAsyncComponent, nextTick, onBeforeUnmount, onMounted, provide, ref, shallowReactive, shallowRef, watch } from "vue";
import { liveRead, retryRead } from "./live-read.js";
import PageHeader from "./PageHeader.vue";
import ChatMessage from "./ChatMessage.vue";
import CredentialAssistForm from "./CredentialAssistForm.vue";
import EmployeeAvatar from "./EmployeeAvatar.vue";
import UserAvatar from "./UserAvatar.vue";
import GroupAvatar from "./GroupAvatar.vue";
import MentionTextarea from "./MentionTextarea.vue";
import Icon from "./Icon.vue";
import GroupWork from "./GroupWork.vue";
import { continuesPrevious, chatCardVisibility, messageTaskId, taskAccentColor, taskDisplayTitle } from "./conversation";
import { CHAT_PAGE_SIZE, loadStepOutput, mergeMessages } from "./chat-history.js";
import { createChatCache, groupCacheKey } from "./chat-cache.js";
import { groupMembers, groupMentionPeople } from "./group.js";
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
import { markSeen, seenSeq } from "./seen.js";
import PressMention from "./PressMention.vue";
import { getGroupDrafts, persistGroupDraftsSoon } from "./group-drafts.js";
import { createGroupMapModeController, groupMapUserKey } from "./group-map-pref.js";
import {
  createGroupStageModeController,
  createOfficeStyleController,
  loadTownStripCollapsed,
  saveTownStripCollapsed,
} from "./town-stage-pref.js";
import { theme } from "./theme.js";
import { chainTasks } from "../../shared/task-chain";
import { needsAttention } from "./task-status";
import { stopTaskFeedbackMessage } from "./stop-task-state.js";
import { useOutbox, sharedOutboxStore } from "./use-outbox.js";
import { useStickBottom } from "./use-stick-bottom.js";
import { mentionSignature } from "./markdown.js";
import { openImageLightbox } from "./image-lightbox.js";
import { commandTextForBot, isImeEvent, hasActionModifier } from "./mention.js";
import { foldDeliveryVersionMessages } from "../../shared/delivery-version-history";

const GroupPixelTown = defineVaporAsyncComponent(() => import("./GroupPixelTown.vue"));
const TownStreetStrip = defineVaporAsyncComponent(() => import("./TownStreetStrip.vue"));
const TaskDetail = defineVaporAsyncComponent(() => import("./TaskDetail.vue"));
const EmployeeCapabilities = defineVaporAsyncComponent(() => import("./EmployeeCapabilities.vue"));

// One group chat (or, without groupId, the form that creates one). Live updates arrive as `revision` bumps.
const props = defineProps({
  api: Function,
  csrf: String,
  user: Object,
  canExecute: { type: Boolean, default: true },
  groupId: String,
  groupSummary: Object,
  messageEvent: Object,
  selectedTask: Object,
  myEmployees: Array,
  revision: Number,
  townEvent: Object,
  employeeEvent: Object,
  active: { type: Boolean, default: true },
});
const emit = defineEmits(["changed", "created", "closed", "open-employee", "open-task", "inspect", "cancel", "read", "task-change", "open-browser", "open-settings", "town-subscribe", "employee-created"]);

// Work panel: side-by-side from 768px (GroupWork stops overlaying); drawers stay closed until opened.
const roomy = () => typeof matchMedia === "function" && matchMedia("(min-width: 768px)").matches;
const group = ref(null);
const matchedGroupSummary = computed(() =>
  props.groupId && props.groupSummary?.id === props.groupId ? props.groupSummary : null,
);
const displayGroup = computed(() => group.value || matchedGroupSummary.value);
const groupDisplayName = computed(() => String(displayGroup.value?.name || "").trim());
const error = ref("");
const notice = ref("");
const hydrated = ref(false);
const panel = ref(false);
const mapModePref = createGroupMapModeController(props.user);
const work = ref(roomy());
const workMode = ref(mapModePref.getMode());
const mapFullscreen = ref(false);
const workMembers = shallowRef([]);
const workLoading = ref(false);
const transcript = ref(null);
const listEl = ref(null);
const input = ref(null);
const fileInput = ref(null);

// Busy flags for action double-click protection and localized feedback.
const creating = ref(false);
const savingInfo = ref(false);
const invitingUsers = ref(false);
const invitingEmployees = ref(false);
const leaving = ref(false);
const dissolving = ref(false);
const removingUserIds = ref(new Set());
const updatingAdminIds = ref(new Set());
const togglingAdminEditIds = ref(new Set());
const removingEmployeeIds = ref(new Set());
const stoppingIds = ref(new Set());
const stoppingTimers = new Map();
function clearStoppingId(id) {
  const timer = stoppingTimers.get(id);
  if (timer) {
    clearTimeout(timer);
    stoppingTimers.delete(id);
  }
  if (stoppingIds.value.has(id)) {
    const after = new Set(stoppingIds.value);
    after.delete(id);
    stoppingIds.value = after;
  }
}
function clearAllStoppingIds() {
  for (const timer of stoppingTimers.values()) clearTimeout(timer);
  stoppingTimers.clear();
  if (stoppingIds.value.size) stoppingIds.value = new Set();
}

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

const topic = computed(() => props.selectedTask);
const topicTitle = ref("");
const focusedBotId = ref("");
const viewMode = ref("main");
const history = shallowRef(null);
const messages = shallowRef([]);
const pendingChoices = computed(() => new Set(openGroupChoices(messages.value, props.user?.id).map(m => m.seq)));
const historyLoading = ref(false);

const focusedBot = computed(() => (group.value?.employees || []).find((e) => e.id === focusedBotId.value) || null);
const requestedTopic = computed(() => viewMode.value === "topic" ? topic.value : null);
const requestedBotId = computed(() => viewMode.value === "bot" && focusedBotId.value ? focusedBotId.value : "");
const historyKey = computed(() => requestedTopic.value?.taskId ? `topic:${requestedTopic.value.taskId}` : requestedBotId.value ? `bot:${requestedBotId.value}` : "");
const activeTopic = computed(() => history.value?.topic || null);
const activeBotId = computed(() => history.value?.botId || "");
const activeBot = computed(() => (group.value?.employees || []).find((e) => e.id === activeBotId.value) || null);
const activeKey = computed(() => activeTopic.value?.taskId ? `topic:${activeTopic.value.taskId}` : activeBotId.value ? `bot:${activeBotId.value}` : "");
const switching = computed(() => historyKey.value !== activeKey.value);
const mapMode = computed(() => work.value && workMode.value !== "list" && !!group.value && !topic.value && !panel.value);

const workTaskLookup = computed(() => {
  const map = new Map();
  for (const member of workMembers.value || [])
    for (const task of member.tasks || [])
      map.set(task.id, { id: task.id, title: task.text, text: task.text, status: task.status, employeeId: member.id, employeeName: member.name,
        deliveryVersions: task.deliveryVersions, supplementPending: task.supplementPending, chainId: task.chainId, chainSeq: task.chainSeq, edgeKind: task.edgeKind,
        ...(task.status === "waiting" && task.canApprove && task.waitingAssist?.kind === "choice" && {
          canApprove: true, attentionSeq: task.attentionSeq, waitingAssist: task.waitingAssist,
        }) });
  return map;
});
const taskStatus = computed(() => {
  const base = history.value?.taskStatus || {};
  if (!workTaskLookup.value.size) return base;
  const merged = { ...base };
  for (const [id, info] of workTaskLookup.value) {
    if (info?.status) merged[id] = info.status;
  }
  return merged;
});
const taskMeta = computed(() => history.value?.taskMeta || {});
const chatTaskLookup = computed(() => {
  const base = workTaskLookup.value;
  const entries = Object.entries(taskMeta.value);
  if (!entries.length) return base;
  const map = new Map(base);
  for (const [id, info] of entries) {
    if (!map.has(id) && info) map.set(id, info);
  }
  return map;
});
const activeTopicArchive = computed(() =>
  activeTopic.value?.taskId
    ? { id: activeTopic.value.taskId, employeeId: activeTopic.value.employeeId }
    : undefined,
);
const taskFocus = computed(() => topic.value ? { member: topic.value.employeeId, task: topic.value.taskId } : null);

function chooseView(mode) {
  if (viewMode.value !== mode) viewMode.value = mode;
  else if (switching.value && !historyLoading.value) void run(() => load(false, { forceFull: false }));
}

// Persistent drafts per group (module-level Map + debounced sessionStorage).
const draftBucket = computed(() => getGroupDrafts(props.groupId, props.user?.id));
const composer = computed(() => {
  const bucket = draftBucket.value;
  if (activeTopic.value?.taskId) return bucket.getTopic(activeTopic.value.taskId);
  if (activeBotId.value) return bucket.getBot(activeBotId.value);
  return bucket.main;
});
function touchDraftPersist() {
  if (props.groupId) persistGroupDraftsSoon(props.groupId, props.user?.id);
}
const draft = computed({
  get: () => composer.value.text,
  set: (text) => { composer.value.text = text; touchDraftPersist(); },
});
const files = computed(() => composer.value.attachments);
const quoted = computed({
  get: () => composer.value.quote,
  set: (quote) => { composer.value.quote = quote; touchDraftPersist(); },
});
const taskRefs = computed({
  get: () => composer.value.taskRefs || [],
  set: (items) => { composer.value.taskRefs = items; touchDraftPersist(); },
});

const groupTasks = computed(() => {
  const names = new Map((group.value?.employees || []).map((e) => [e.id, e.name]));
  return (workMembers.value || []).flatMap((member) =>
    (member.tasks || []).map((task) => ({ ...task, employeeId: member.id, employeeName: member.name || names.get(member.id) || "" })),
  );
});
function addTaskRef(task, intent) {
  if (!task?.id) return;
  const list = [...taskRefs.value.filter((item) => item.id !== task.id), { id: task.id, title: task.text || task.title || task.id, status: task.status, chainId: task.chainId, chainSeq: task.chainSeq, ...(intent ? { intent } : {}) }];
  taskRefs.value = list.slice(-5);
}
function removeTaskRef(id) {
  taskRefs.value = taskRefs.value.filter((item) => item.id !== id);
}
function quoteTask({ task, intent, memberId, annotated }) {
  if (annotated && !roomy()) work.value = false;
  addTaskRef({ ...task, employeeId: memberId || task.employeeId }, intent);
  void nextTick(() => input.value?.focus());
}
function openRefTask(taskId) {
  const found = groupTasks.value.find((t) => t.id === taskId);
  if (found) selectTopic({ employeeId: found.employeeId, taskId: found.id, title: found.text });
}

const directory = ref([]);
const form = ref({ name: "", bulletin: "", users: [], employees: [] });
const edit = ref({ name: "", bulletin: "", manualOnlyEmployeeIds: [] });
const editDirty = ref(false);
const inviteSelected = ref([]);
const bringSelected = ref([]);
const readonly = computed(() => props.user?.role === "viewer");
const members = computed(() => groupMembers(group.value, props.user?.id));

function syncEditFromGroup(force = false) {
  if (!group.value) return;
  if (!force && editDirty.value) return;
  edit.value = { name: group.value.name || "", bulletin: group.value.bulletin || "", manualOnlyEmployeeIds: [...(group.value.manualOnlyEmployeeIds || [])] };
  editDirty.value = false;
}
function resetEditInfo() {
  syncEditFromGroup(true);
}

// Stable mentions array reference keyed by mentionSignature so routine SSE refreshes never recompute Markdown.
let lastMentionSig = "";
let lastMentionList = [];
const mentionPeople = computed(() => {
  const next = groupMentionPeople(group.value);
  const sig = mentionSignature(next);
  if (sig === lastMentionSig) return lastMentionList;
  lastMentionSig = sig;
  lastMentionList = next;
  return next;
});
const pixelTownRef = ref(null);
provide("mentions", { people: mentionPeople, open: (id) => openGroupMemberChat(id) });

// Authors carry ids and names; avatars Map is passed directly to ChatMessage without shallow-copying message rows.
const avatars = computed(() => new Map([...(group.value?.users || []), ...(group.value?.employees || [])].map((p) => [p.id, p.avatar || ""])));
const weatherByEmployee = computed(() => new Map((group.value?.employees || []).map((p) => [p.id, p.moodWeather || ""])));

const stick = useStickBottom(transcript, { reattachThreshold: 24, detachDelta: 4 });
let unmounted = false;

// Optimistic target-scoped outbox keyed by group + scope (main / topic / bot).
const outboxCtrl = useOutbox({
  key: () => (props.groupId ? `group:${props.groupId}:${activeKey.value || "main"}` : ""),
  store: sharedOutboxStore,
  readonly: () => readonly.value,
  messages,
  markUnconfirmedOnIdle: false,
  send: async (message) => {
    const id = message._groupId || props.groupId;
    const res = await props.api(`/groups/${id}/messages`, "POST", {
      text: message.text,
      images: message.images,
      files: message.files,
      quoteSeq: message.quote?.seq,
      topicTaskId: message.topicTaskId,
      clientMessageId: message.clientMessageId,
      ...(message.taskRefs?.length ? { taskRefs: message.taskRefs.map(({ id: refId, intent }) => ({ id: refId, ...(intent ? { intent } : {}) })) } : {}),
    });
    if (res && Number.isSafeInteger(res.seq)) message._confirmedSeq = res.seq;
    return res;
  },
  onSent: async (_message, _result, ctx) => {
    if (ctx.isCurrent() && !unmounted) {
      await run(() => load(false, { incremental: true }));
      if (stick.stickToBottom.value) {
        pinVirtualTail();
        await stick.scrollToBottom();
      }
    }
  },
  onError: (err, _message, ctx) => {
    if (!unmounted && ctx.isCurrent() && err && !err.aborted) {
      error.value = err.message || String(err);
    }
  },
});
const outbox = outboxCtrl.items;

// Fallback reconciliation for fixtures/mocks that echo sent messages without clientMessageId.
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
      row.seq > (Number(item.afterSeq) || 0)
      && !row.clientMessageId
      && row.role === "user"
      && row.text === item.text
      && (!row.author?.id || !viewerId || row.author.id === viewerId),
    );
    if (matched) outboxCtrl.remove(item);
  }
}

const mergedRows = computed(() => {
  const base = mergeMessages(history.value?.olderReferences || [], messages.value)
    .filter((m) => m.notice || m.text?.trim() || m.tasks?.length || m.images?.length || m.files?.length);
  return outboxCtrl.merge(base);
});

const foldedRows = computed(() => foldDeliveryVersionMessages(mergedRows.value, {
  taskById: chatTaskLookup.value,
  reviewing: { group: true, botId: activeBotId.value, topic: activeTopic.value?.taskId },
  taskStatus: taskStatus.value,
}));

// 「新」分界：进来时上次看到的位置之后是新的；来了新消息就收起（切出再进来也不会再出现）。
const newFrom = ref(seenSeq(props.user?.id, props.groupId));
const markGone = ref(false);
const newAt = computed(() => !activeTopic.value && !activeBotId.value && newFrom.value > 0 ? foldedRows.value.findIndex((message) => message.seq > newFrom.value) : -1);

const shown = computed(() => {
  const rows = foldedRows.value;
  const cards = chatCardVisibility(rows, taskStatus.value);
  const firstWindowSeq = messages.value[0]?.seq ?? Infinity;
  const inTopic = !!activeTopic.value;
  const dividerIdx = newAt.value;
  const continuedFlags = rows.map((message, index) => {
    if (index === 0 || (dividerIdx > 0 && index === dividerIdx)) return false;
    const previous = rows[index - 1];
    const jumpedGap = previous && previous.seq < firstWindowSeq && message.seq >= firstWindowSeq && previous.seq !== message.seq - 1;
    return !jumpedGap && continuesPrevious(previous, message);
  });
  return rows.map((message, index) => {
    const taskId = !inTopic ? messageTaskId(message) : "";
    let topicContext;
    if (taskId) {
      const meta = taskMeta.value[taskId] || workTaskLookup.value.get(taskId);
      const linked = message.tasks?.find((task) => task.id === taskId);
      const title = meta?.title || linked?.title || "";
      const status = taskStatus.value[taskId] ?? meta?.status ?? linked?.status;
      topicContext = { id: taskId, title, status, color: taskAccentColor(taskId), ...(meta?.employeeId ? { employeeId: meta.employeeId } : {}) };
    }
    const continued = continuedFlags[index];
    const nextContinued = index + 1 < rows.length && continuedFlags[index + 1];
    const groupPos = message.notice
      ? ""
      : continued
        ? (nextContinued ? "middle" : "last")
        : (nextContinued ? "first" : "single");
    const key = String(message.clientMessageId || message.seq || index);
    return { message, index, key, continued, groupPos, cards: cards[index], topicContext };
  });
});

// 每位热心市民只在自己最后一次发言的头像旁展示当前天气小图标。
const lastBotAvatarIndexById = computed(() => {
  const rows = shown.value, map = new Map();
  for (let i = rows.length - 1; i >= 0; i--) {
    const m = rows[i].message;
    if (m.notice || m.author?.kind !== "employee" || map.has(m.author.id)) continue;
    let head = i;
    while (head > 0 && rows[head].continued) head--;
    map.set(m.author.id, head);
  }
  return map;
});

// Lightweight windowed virtualization when shown message count exceeds 120.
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

const virtualActive = computed(() => shown.value.length > VIRTUAL_THRESHOLD);
const virtualLayout = computed(() => {
  if (!virtualActive.value) return null;
  void heightVersion.value;
  const rows = shown.value;
  const offsets = new Float64Array(rows.length + 1);
  for (let i = 0; i < rows.length; i++) {
    offsets[i + 1] = offsets[i] + (measuredHeights.get(rows[i].key) || VIRTUAL_DEFAULT_HEIGHT);
  }
  return { offsets, totalHeight: offsets[rows.length] };
});
const virtualBounds = computed(() => {
  const len = shown.value.length;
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
const renderedRows = computed(() => (virtualActive.value ? shown.value.slice(virtualBounds.value.start, virtualBounds.value.end) : shown.value));

function resetVirtualWindow() {
  measuredHeights.clear();
  vStart.value = 0;
  vEnd.value = 0;
  heightVersion.value++;
}

function pinVirtualTail() {
  const len = shown.value.length;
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
  const len = shown.value.length;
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

let prevShownLen = 0;
let prevFirstShownKey = "";
watch(shown, (rows) => {
  const len = rows.length;
  if (len > VIRTUAL_THRESHOLD) {
    const prevFirst = prevFirstShownKey;
    let prepended = 0;
    if (prevFirst && rows[0]?.key !== prevFirst) {
      const idx = rows.findIndex((r) => r.key === prevFirst);
      if (idx > 0) prepended = idx;
    }
    if (prepended > 0 && vEnd.value > 0) {
      vStart.value = Math.min(len, vStart.value + prepended);
      vEnd.value = Math.min(len, vEnd.value + prepended);
    } else if (stick.stickToBottom.value || vEnd.value === 0 || prevShownLen <= VIRTUAL_THRESHOLD) {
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
  prevShownLen = len;
  prevFirstShownKey = rows[0]?.key || "";
}, { flush: "sync" });

const lastSeq = computed(() => messages.value.at(-1)?.seq || 0);
let settled = false, baseSeq = 0;
watch(lastSeq, (seq) => { if (!activeTopic.value && !activeBotId.value && settled && seq > baseSeq) markGone.value = true; });
watch(shown, (rows) => { if (props.groupId && !activeTopic.value && !activeBotId.value) markSeen(props.user?.id, props.groupId, rows.at(-1)?.message.seq); });

const runningMembers = computed(() => (group.value?.employees || []).filter((e) => group.value.running?.includes(e.id) && (!activeTopic.value || activeTopic.value.employeeId === e.id) && (!activeBotId.value || activeBotId.value === e.id)));
watch(runningMembers, (list) => {
  if (!stoppingIds.value.size) return;
  const activeIds = new Set((list || []).map((e) => e.id));
  for (const id of [...stoppingIds.value]) {
    if (!activeIds.has(id)) clearStoppingId(id);
  }
});
const stoppableRunningMembers = computed(() => runningMembers.value.filter((e) => canStop(e) && !readonly.value));
const available = computed(() => (props.myEmployees || []).filter((e) => !group.value?.employees.some((m) => m.id === e.id)));
const invitable = computed(() => directory.value.filter((u) => !group.value?.users.some((m) => m.id === u.id)));

// Prune selections if members joined concurrently via SSE.
watch(invitable, (list) => {
  const valid = new Set(list.map((u) => u.id));
  if (inviteSelected.value.some((id) => !valid.has(id))) {
    inviteSelected.value = inviteSelected.value.filter((id) => valid.has(id));
  }
});
watch(available, (list) => {
  const valid = new Set(list.map((e) => e.id));
  if (bringSelected.value.some((id) => !valid.has(id))) {
    bringSelected.value = bringSelected.value.filter((id) => valid.has(id));
  }
});

// Both add sections always show, so users find them; when empty they say why.
const noUsersHint = computed(() => props.user?.role === "admin" ? "没有可邀请的用户（在左下角「账号与安全」→ 成员里新建账号）" : "没有可邀请的用户（请管理员在「账号与安全」里新建账号）");
const noEmployeesHint = computed(() => props.myEmployees?.length ? "你名下的热心市民都已在群里" : "你还没有热心市民，可在左侧「热心市民」里创建一位");
// Memory write is owner-only; in-group @-chat is available for every employee in this group.
const canOpen = (author) => author?.kind === "employee" && !!group.value?.employees.find((e) => e.id === author.id)?.mine;
const canChatMember = (author) => author?.kind === "employee" && !!group.value?.employees.some((e) => e.id === author.id);
const canManageGroup = computed(() => Boolean(group.value?.canManage || group.value?.isCreator || group.value?.isAdmin));
const isGroupAdmin = (userId) => Boolean(group.value?.adminIds?.includes(userId));
const canConfigureBot = (e) => !readonly.value && Boolean(e?.canConfigure ?? (e?.mine || (canManageGroup.value && e?.allowAdminEdit !== false)));
const canStop = (e) => e.mine || canManageGroup.value;
// Long-press a member's avatar: "@name " goes into the composer (the same mention the picker inserts).
function mentionMember(name) { if (!readonly.value && name) input.value?.mention(name); }

function onLoadStepOutput(seq, message) {
  return loadStepOutput(props.api, `/groups/${props.groupId}/messages`, seq, "", message);
}

async function run(fn) {
  error.value = "";
  try { return await fn(); } catch (e) { error.value = e.message; }
}

let historyRequest = 0, scrollTop = 0;
const groupPage = (id, query, scope = {}, signal) => {
  const extra = scope.taskId
    ? `&topicTaskId=${encodeURIComponent(scope.taskId)}`
    : scope.employeeId
      ? `&employeeId=${encodeURIComponent(scope.employeeId)}`
      : "";
  return props.api(`/groups/${id}/messages?${query}${extra}&stepSummaries=1`, "GET", undefined, { signal });
};

// shortcut: keep the main chat, last loaded topic, and last loaded bot capital view.
let mainHistory, topicHistory, botHistory;
function setPageMessages(page, nextMessages) {
  page.messages = nextMessages;
  if (history.value === page) messages.value = nextMessages;
}
function showHistory(page) {
  const previous = history.value, el = transcript.value;
  if (previous === page) {
    messages.value = page?.messages || [];
    return false;
  }
  if (previous && el) previous.top = stick.saveScrollPosition();
  history.value = page;
  messages.value = page?.messages || [];
  resetVirtualWindow();
  return true;
}

async function restoreScroll(current, top) {
  if (top == null) {
    pinVirtualTail();
    await nextTick();
    if (!current()) return;
    await stick.scrollToBottom({ force: true });
    scrollTop = transcript.value?.scrollTop ?? 0;
    if (virtualActive.value) scheduleVirtualSync();
    return;
  }
  await stick.restoreScrollPosition(top);
  if (!current()) return;
  scrollTop = transcript.value?.scrollTop ?? 0;
  if (virtualActive.value) scheduleVirtualSync();
}

function getCacheHandle(groupId, scopeKey) {
  const userId = props.user?.id;
  const cacheKey = groupCacheKey(groupId, scopeKey);
  if (!userId || !cacheKey) return null;
  return createChatCache(userId, cacheKey);
}

const historyReads = liveRead(fetchHistory);
const retryHistory = retryRead(() => void run(() => load(false)),
  () => !unmounted && props.active && !document.hidden);
function load(scroll = false, options = {}) {
  return historyReads(JSON.stringify([props.groupId, historyKey.value]), scroll, options);
}
async function fetchHistory(signal, scroll, options) {
  if (!props.groupId) return;
  const id = props.groupId, selection = requestedTopic.value, botId = requestedBotId.value, key = historyKey.value, request = ++historyRequest;
  const scope = selection?.taskId ? { taskId: selection.taskId } : botId ? { employeeId: botId } : {};
  const current = () => props.groupId === id && historyKey.value === key && historyRequest === request && !signal.aborted;
  let page = selection?.taskId
    ? (topicHistory?.topic?.taskId === selection.taskId ? topicHistory : undefined)
    : botId
      ? (botHistory?.botId === botId ? botHistory : undefined)
      : mainHistory;
  const showing = () => props.groupId === id && historyKey.value === key && history.value === page;
  const cache = getCacheHandle(id, key);
  const cacheSessionId = groupCacheKey(id, key) || `group:${id}`;
  historyLoading.value = true;
  try {
    // Hydrate instantly from IndexedDB cache when switching into an uncached view.
    if (!page && cache) {
      const saved = await cache.read(undefined, CHAT_PAGE_SIZE);
      if (!current()) return;
      if (saved?.messages?.length) {
        page = shallowReactive({
          topic: selection,
          botId,
          messages: saved.messages,
          taskStatus: saved.meta?.taskStatus || {},
          taskMeta: saved.meta?.taskMeta || {},
          olderReferences: [],
          hasMore: saved.messages[0]?.seq > 1,
          loadingOlder: false,
          olderError: "",
          top: undefined,
          updateRev: 0,
        });
        if (selection?.taskId) topicHistory = page;
        else if (botId) botHistory = page;
        else mainHistory = page;
        if (!group.value && saved.meta?.group) {
          group.value = saved.meta.group;
          syncEditFromGroup(false);
        }
        hydrated.value = true;
        if (showHistory(page)) await restoreScroll(showing, page.top);
      }
    } else if (page) {
      // A live refresh can supersede the request without superseding the view's scroll restoration.
      if (showHistory(page)) await restoreScroll(showing, page.top);
      else await nextTick();
      if (!current()) return;
    }

    const follow = stick.stickToBottom.value;
    const last = page?.messages.at(-1)?.seq || 0;
    const prevRunningCount = runningMembers.value.length;
    const prevTop = transcript.value?.scrollTop ?? 0;
    const prevShownCount = shown.value.length;

    let result;
    let delta = null;
    let usedIncremental = false;
    let replaceCache = false;

    if (last > 0 && !options.forceFull) {
      usedIncremental = true;
      const revParam = page?.updateRev > 0 ? `&updatedAfter=${page.updateRev}` : "";
      result = await groupPage(id, `after=${last}${revParam}`, scope, signal);
      if (!current()) return;
      // Fall back to a full page if history was truncated/compacted or lastSeq moved backwards.
      if (Number.isSafeInteger(result.lastSeq) && result.lastSeq < last) {
        usedIncremental = false;
        replaceCache = true;
        result = await groupPage(id, `limit=${CHAT_PAGE_SIZE}`, scope, signal);
        if (!current()) return;
      }
    } else {
      replaceCache = true;
      result = await groupPage(id, `limit=${CHAT_PAGE_SIZE}`, scope, signal);
      if (!current()) return;
      // If more than a page arrived while away, fetch the gap rather than splicing two disjoint windows.
      if (last && result.hasMore && result.messages[0]?.seq > last) {
        delta = await groupPage(id, `after=${last}`, scope, signal);
        if (!current()) return;
      }
    }

    retryHistory.reset();
    const stickNow = scroll || (follow && stick.stickToBottom.value && !page?.loadingOlder);
    if (!page) {
      page = shallowReactive({ topic: selection, botId, messages: [], taskStatus: {}, taskMeta: {}, olderReferences: [], hasMore: false, loadingOlder: false, olderError: "", top: undefined, updateRev: 0 });
      if (selection?.taskId) topicHistory = page;
      else if (botId) botHistory = page;
      else mainHistory = page;
    }

    if (usedIncremental) {
      const incoming = result.messages || [];
      const merged = incoming.length ? mergeMessages(page.messages, incoming) : page.messages;
      setPageMessages(page, merged);
      if (Number.isSafeInteger(result.updateRev)) page.updateRev = Math.max(page.updateRev || 0, result.updateRev);
      if (result.taskStatus) page.taskStatus = { ...page.taskStatus, ...result.taskStatus };
      if (result.taskMeta) page.taskMeta = { ...page.taskMeta, ...result.taskMeta };
    } else {
      const recent = delta ? mergeMessages(result.messages || [], delta.messages || []) : (result.messages || []);
      const prefix = !replaceCache && result.hasMore ? page.messages.filter((row) => row.seq < (recent[0]?.seq ?? Infinity)) : [];
      setPageMessages(page, [...prefix, ...recent]);
      if (!prefix.length) page.hasMore = !!result.hasMore;
      const nextRev = Math.max(Number.isSafeInteger(result.updateRev) ? result.updateRev : 0, Number.isSafeInteger(delta?.updateRev) ? delta.updateRev : 0);
      page.updateRev = nextRev;
      page.taskStatus = { ...(prefix.length ? page.taskStatus : {}), ...result.taskStatus, ...delta?.taskStatus };
      page.taskMeta = { ...(prefix.length ? page.taskMeta : {}), ...result.taskMeta, ...delta?.taskMeta };
    }

    if ((delta || result).group) {
      group.value = (delta || result).group;
      syncEditFromGroup(false);
    }
    if (focusedBotId.value && group.value && !group.value.employees.some((e) => e.id === focusedBotId.value)) {
      focusedBotId.value = "";
      if (viewMode.value === "bot") viewMode.value = "main";
    }

    reconcileFallbackOutbox(page.messages);
    hydrated.value = true;
    const opened = showHistory(page);
    if (!key) {
      if (!settled) { settled = true; baseSeq = lastSeq.value; }
    }
    void markRead();

    if (cache) {
      const rowsToCache = usedIncremental ? (result.messages || []) : page.messages.slice(-CHAT_PAGE_SIZE);
      if (rowsToCache.length || replaceCache) {
        void cache.put(cacheSessionId, rowsToCache, replaceCache, {
          group: group.value,
          taskStatus: page.taskStatus,
          taskMeta: page.taskMeta,
        });
      }
    }

    const addedCount = Math.max(0, shown.value.length - prevShownCount);
    const grew = (page.messages.at(-1)?.seq ?? 0) > last || runningMembers.value.length > prevRunningCount;
    const stayed = !transcript.value || transcript.value.scrollTop >= prevTop - 4;
    if (opened || scroll) {
      await restoreScroll(opened ? showing : current, opened && !scroll ? page.top : undefined);
    } else if (grew) {
      if (stickNow && stayed) {
        pinVirtualTail();
        await stick.scrollToBottom();
        scrollTop = transcript.value?.scrollTop ?? 0;
      } else if (addedCount > 0) {
        void stick.notifyNewMessages(addedCount);
      }
    }
  } catch (e) {
    hydrated.value = true;
    if (!current()) return;
    retryHistory.failed(e);
    if (selection?.taskId && [400, 403, 404].includes(e.status)) exitTask(true);
    else if (botId && [400, 403, 404].includes(e.status)) exitBot();
    throw e;
  } finally { if (current()) historyLoading.value = false; }
}

async function loadOlder() {
  const page = history.value, el = transcript.value, id = props.groupId, before = page?.messages[0]?.seq;
  if (!page?.hasMore || page.loadingOlder || switching.value || !el || !before) return;
  const current = () => props.groupId === id && history.value === page && transcript.value === el && !switching.value;
  const scope = page.topic?.taskId ? { taskId: page.topic.taskId } : page.botId ? { employeeId: page.botId } : {};
  page.loadingOlder = true;
  page.olderError = "";
  try {
    const result = await groupPage(id, `before=${before}&limit=${CHAT_PAGE_SIZE}`, scope);
    if (!current() || page.messages[0]?.seq !== before) return;
    const apply = () => {
      setPageMessages(page, mergeMessages(result.messages || [], page.messages));
      page.taskStatus = { ...result.taskStatus, ...page.taskStatus };
      page.taskMeta = { ...result.taskMeta, ...page.taskMeta };
      page.hasMore = (result.messages?.length || 0) > 0 && !!result.hasMore;
    };
    if (stick.stickToBottom.value) {
      apply();
      pinVirtualTail();
      void stick.scrollToBottom();
      await nextTick();
    } else {
      await stick.preservePosition(apply);
    }
    if (current()) scrollTop = el.scrollTop;
  } catch (e) {
    if (current()) page.olderError = e.message || "加载失败";
  } finally { page.loadingOlder = false; }
}

function onScroll() {
  if (adjustingVirtualScroll) return;
  const top = transcript.value?.scrollTop ?? 0, movedUp = top < scrollTop;
  scrollTop = top;
  if (virtualActive.value) scheduleVirtualSync();
  if (movedUp && top <= 160 && !history.value?.olderError) void loadOlder();
}

function jumpToBottom() {
  pinVirtualTail();
  void nextTick(() => {
    void stick.jumpToBottom("smooth");
  });
}

// Open and visible: everything loaded so far is read (one marker per user on the server).
let readSeq = 0;
const readReceipts = liveRead(async (signal, id, force = false) => {
  const last = messages.value.at(-1)?.seq || 0;
  if (document.hidden || !props.active || last < 1 || (!force && last <= readSeq) || unmounted) return;
  try {
    const res = await props.api(`/groups/${id}/read`, "POST", { through: last }, { signal });
    if (props.groupId !== id || signal.aborted) return;
    readSeq = Math.max(last, res?.seq || 0);
    emit("read", id, res?.unread || 0, readSeq);
  } catch { /* Next visible refresh retries the same confirmed cursor. */ }
});
function markRead(force = false) {
  if (props.groupId && !unmounted) return readReceipts(props.groupId, props.groupId, force);
}

// Only a contiguous main-history row can bypass the scoped, permission-checked HTTP projection.
function applyMessage(event) {
  if (!event || event.data?.groupId !== props.groupId) return;
  if (event.data?.messageUpdated) {
    scheduleRevisionRefresh(false);
    return;
  }
  const row = event.chatRow, page = mainHistory;
  if (!props.active || document.hidden || historyKey.value || !page || page !== history.value ||
      !group.value || !row || row.seq !== event.data.messageSeq || row.seq > (page.messages.at(-1)?.seq || 0) + 1) {
    scheduleRevisionRefresh(false);
    return;
  }
  if (row.seq <= (page.messages.at(-1)?.seq || 0)) return;
  const follow = stick.stickToBottom.value && !page.loadingOlder;
  setPageMessages(page, [...page.messages, row]);
  reconcileFallbackOutbox(page.messages);
  void getCacheHandle(props.groupId, "")?.put(groupCacheKey(props.groupId, ""), [row]);
  if (follow) {
    pinVirtualTail();
    void stick.scrollToBottom();
  } else void stick.notifyNewMessages(1);
  void nextTick(markRead);
}
watch(() => props.messageEvent, applyMessage, { flush: "sync" });

// 500ms throttled revision refresh + document.hidden / inactive suspension.
const REVISION_THROTTLE_MS = 500;
let revisionTimer = null;
let lastRevisionRunAt = 0;
let pendingHiddenRefresh = false;
let pendingInactiveRefresh = false;
let refreshWorkPending = false;

function triggerRevisionRefresh() {
  if (!props.groupId) return;
  if (!props.active) {
    pendingInactiveRefresh = true;
    return;
  }
  if (typeof document !== "undefined" && document.hidden) {
    pendingHiddenRefresh = true;
    return;
  }
  lastRevisionRunAt = Date.now();
  void run(() => load(false, { incremental: true }));
  const hasWaitingTask = Object.values(taskStatus.value || {}).includes("waiting");
  if (refreshWorkPending && (work.value || stageMode.value === "town" || hasWaitingTask)) void run(loadWork);
  refreshWorkPending = false;
}

function scheduleRevisionRefresh(refreshWork = true) {
  refreshWorkPending ||= refreshWork;
  if (!props.groupId) return;
  if (!props.active) {
    pendingInactiveRefresh = true;
    return;
  }
  if (typeof document !== "undefined" && document.hidden) {
    pendingHiddenRefresh = true;
    return;
  }
  const elapsed = Date.now() - lastRevisionRunAt;
  if (elapsed >= REVISION_THROTTLE_MS && !revisionTimer) {
    triggerRevisionRefresh();
    return;
  }
  if (revisionTimer) return;
  revisionTimer = setTimeout(() => {
    revisionTimer = null;
    triggerRevisionRefresh();
  }, Math.max(0, REVISION_THROTTLE_MS - elapsed));
}

const visibility = () => {
  if (!document.hidden) {
    void markRead();
    if (pendingHiddenRefresh) {
      pendingHiddenRefresh = false;
      triggerRevisionRefresh();
    }
  }
};
const onGroupFocus = () => {
  if (!document.hidden && props.active && props.groupId) {
    const loadedLast = mainHistory?.messages.at(-1)?.seq || messages.value.at(-1)?.seq || 0;
    const summaryLast = Number(props.groupSummary?.lastSeq) || 0;
    if (pendingHiddenRefresh || summaryLast > loadedLast) {
      pendingHiddenRefresh = false;
      triggerRevisionRefresh();
    } else if ((Number(props.groupSummary?.unread) || 0) > 0) {
      const curLast = messages.value.at(-1)?.seq || 0;
      if (curLast > 0 && (curLast > readSeq || (summaryLast > 0 && curLast >= summaryLast))) void markRead(true);
    } else {
      void markRead();
    }
  }
};
watch(
  () => [props.active, props.groupId, props.groupSummary?.lastSeq || 0, props.groupSummary?.unread || 0],
  ([isActive, id, summaryLast, summaryUnread]) => {
    if (unmounted || !isActive || !id || document.hidden) return;
    const loadedLast = mainHistory?.messages.at(-1)?.seq || messages.value.at(-1)?.seq || 0;
    if (summaryLast > loadedLast) {
      scheduleRevisionRefresh(false);
    } else if (summaryUnread > 0) {
      const curLast = messages.value.at(-1)?.seq || 0;
      if (curLast > 0 && (curLast > readSeq || (summaryLast > 0 && curLast >= summaryLast))) {
        void markRead(true);
      }
    }
  },
  { flush: "post" },
);

function onPanelKeydown(event) {
  if (!panel.value || event.key !== "Escape") return;
  if (isImeEvent(event)) return;
  if (typeof document !== "undefined" && document.querySelector(".vega-lightbox")) return;
  event.preventDefault();
  event.stopPropagation();
  panel.value = false;
}

watch(panel, (open) => {
  if (typeof document !== "undefined") {
    if (open) document.addEventListener("keydown", onPanelKeydown, true);
    else document.removeEventListener("keydown", onPanelKeydown, true);
  }
  if (open) {
    returnToMapFullscreen = false;
    work.value = false;
    mapFullscreen.value = false;
    syncEditFromGroup(false);
    if (!directory.value.length) void loadDirectory();
  }
});

async function loadDirectory() {
  try { directory.value = (await props.api("/groups/directory")).filter((u) => u.id !== props.user?.id); } catch { directory.value = []; }
}

function quoteMessage(quote) {
  quoted.value = quote;
  input.value?.focus();
}

function refillMessage(message) {
  if (readonly.value || !message) return;
  const text = String(message.displayText || message.text || "");
  if (text) draft.value = draft.value ? `${draft.value}\n${text}` : text;
  if (message.quote && !quoted.value) quoted.value = message.quote;
  if (message.taskRefs?.length) {
    for (const refItem of message.taskRefs) addTaskRef(refItem);
  }
  void nextTick(() => input.value?.focus());
}

async function rememberGroupMessage(message) {
  const employeeId = message?.author?.kind === "employee" ? message.author.id : "";
  if (readonly.value || !employeeId || !canOpen(message.author) || !message?.text) return false;
  const claim = String(message.displayText || message.text).replace(/\s+/g, " ").trim();
  const short = [...claim].slice(0, 200).join("");
  try {
    await props.api(`/employees/${employeeId}`, "POST", {
      action: "memory_propose",
      claim: short,
      memoryKind: "preference",
      memoryScene: "group",
      source: "ui",
    });
    showNotice(`已保存到「${message.author?.name || "热心市民"}」的记忆`);
    return true;
  } catch (e) {
    error.value = e?.message || String(e);
    return false;
  }
}

async function revealSeqInDom(seq) {
  const idx = shown.value.findIndex((row) => row.message.seq === seq || row.message.foldedSeqs?.includes(seq));
  if (idx < 0) return null;
  if (virtualActive.value) {
    vStart.value = Math.max(0, idx - VIRTUAL_OVERSCAN);
    vEnd.value = Math.min(shown.value.length, idx + VIRTUAL_OVERSCAN + 20);
  }
  await nextTick();
  const targetSeq = shown.value[idx]?.message.seq ?? seq;
  return transcript.value?.querySelector(`[data-message-seq="${targetSeq}"]`) || null;
}

async function jumpTo(seq) {
  const root = transcript.value, id = props.groupId, page = history.value;
  const current = () => props.groupId === id && transcript.value === root && history.value === page;
  if (!page || !root || !Number.isSafeInteger(seq) || seq < 1 || seq === Number.MAX_SAFE_INTEGER) return;
  await run(async () => {
    let target = await revealSeqInDom(seq);
    if (!target) {
      const result = await groupPage(id, `before=${seq + 1}&limit=1`);
      if (!current()) return;
      const source = result.messages.find((row) => row.seq === seq);
      if (source) {
        page.olderReferences = mergeMessages(page.olderReferences, [source]);
        if (result.taskStatus) page.taskStatus = { ...page.taskStatus, ...result.taskStatus };
        if (result.taskMeta) page.taskMeta = { ...page.taskMeta, ...result.taskMeta };
      }
      target = await revealSeqInDom(seq);
    }
    if (!current()) return;
    if (!target) throw Error("原消息暂不可见或已不存在");
    stick.unlock();
    target.scrollIntoView({ block: "center", behavior: "instant" });
    target.focus({ preventScroll: true });
    scrollTop = root.scrollTop;
    scheduleVirtualSync();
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
  const id = props.groupId, target = composer.value;
  error.value = "";
  try {
    const items = await readAttachments(picked, target.attachments, { csrf: props.csrf, signal: ctx.signal, onProgress: ctx.onProgress });
    if (props.groupId === id) target.attachments.push(...items);
  } catch (e) {
    if (!isUploadAborted(e)) error.value = e?.message || String(e);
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

async function send() {
  const target = composer.value, id = props.groupId, topicTaskId = activeTopic.value?.taskId, targetBot = !topicTaskId ? activeBot.value : null;
  const original = target.text, rawText = original.trim(), items = [...target.attachments], quote = target.quote, refs = [...(target.taskRefs || [])];
  if ((!rawText && !items.length) || readonly.value || uploading.value || switching.value) return;
  error.value = "";
  const text = targetBot ? commandTextForBot(rawText, targetBot.name, items.length > 0) : rawText;
  const payload = attachmentPayload(items);
  const draftMsg = {
    role: "user",
    text,
    ...payload,
    quote,
    topicTaskId,
    ...(refs.length ? { taskRefs: refs } : {}),
    ...(props.user ? { author: { kind: "user", id: props.user.id, name: props.user.name || props.user.username || "我", avatar: props.user.avatar || "" } } : {}),
    afterSeq: lastSeq.value,
    _groupId: id,
  };
  try {
    const promise = outboxCtrl.enqueue(draftMsg);
    target.text = "";
    clearAttachments(target.attachments);
    target.quote = undefined;
    target.taskRefs = [];
    touchDraftPersist();
    pinVirtualTail();
    void stick.scrollToBottom({ force: true });
    if (!switching.value && composer.value === target) input.value?.focus();
    return promise;
  } catch (e) {
    error.value = e?.message || String(e);
  }
}

function retryMessage(message) {
  return outboxCtrl.retry(message);
}

function runQuickAction(action) {
  const command = String(action?.command || "").trim();
  if (!command || readonly.value || switching.value) return;
  error.value = "";
  const id = props.groupId;
  const draftMsg = {
    role: "user",
    text: command,
    ...(action.quote ? { quote: action.quote } : {}),
    ...(props.user ? { author: { kind: "user", id: props.user.id, name: props.user.name || props.user.username || "我", avatar: props.user.avatar || "" } } : {}),
    afterSeq: lastSeq.value,
    _groupId: id,
  };
  try {
    const promise = outboxCtrl.enqueue(draftMsg);
    pinVirtualTail();
    void stick.scrollToBottom({ force: true });
    return promise;
  } catch (e) {
    error.value = e?.message || String(e);
  }
}

function keydown(event) {
  if (isImeEvent(event) || hasActionModifier(event)) return;
  if (event.key === "Enter" && !event.shiftKey && !matchMedia("(pointer: coarse)").matches) {
    event.preventDefault();
    void send();
  }
}

async function change(fn, after) {
  return await run(async () => { const result = await fn(); await after?.(result); emit("changed"); return result; });
}

async function saveInfo() {
  if (savingInfo.value || !edit.value.name.trim()) return;
  savingInfo.value = true;
  try {
    await change(
      () => props.api(`/groups/${props.groupId}/update`, "POST", edit.value),
      async () => {
        editDirty.value = false;
        await load(false, { incremental: true });
        syncEditFromGroup(true);
        showNotice("群信息已保存");
      },
    );
  } finally { savingInfo.value = false; }
}

async function addUsers() {
  if (invitingUsers.value || !inviteSelected.value.length) return;
  const ids = [...inviteSelected.value];
  invitingUsers.value = true;
  try {
    await change(
      () => props.api(`/groups/${props.groupId}/users`, "POST", { userIds: ids }),
      async () => {
        inviteSelected.value = [];
        await load(false, { incremental: true });
        showNotice(`已邀请 ${ids.length} 位用户入群`);
      },
    );
  } finally { invitingUsers.value = false; }
}

async function addEmployees() {
  if (invitingEmployees.value || !bringSelected.value.length) return;
  const ids = [...bringSelected.value];
  invitingEmployees.value = true;
  try {
    await change(
      async () => {
        const failed = [];
        for (const employeeId of ids) {
          try {
            await props.api(`/groups/${props.groupId}/employees`, "POST", { employeeId });
          } catch (e) {
            failed.push(e?.message || String(e));
          }
        }
        if (failed.length === ids.length) throw Error(failed[0]);
        if (failed.length) error.value = `部分邀请失败：${failed[0]}`;
        return ids.length - failed.length;
      },
      async (added) => {
        bringSelected.value = [];
        await load(false, { incremental: true });
        if (added > 0) showNotice(`已邀请 ${added} 位热心市民入群`);
      },
    );
  } finally { invitingEmployees.value = false; }
}

async function removeEmployee(e) {
  if (removingEmployeeIds.value.has(e.id)) return;
  if (!confirm(`将热心市民「${e.name}」移出群聊？`)) return;
  const next = new Set(removingEmployeeIds.value);
  next.add(e.id);
  removingEmployeeIds.value = next;
  try {
    await change(
      () => props.api(`/groups/${props.groupId}/employees/${e.id}/delete`, "POST", {}),
      async () => {
        await load(false, { incremental: true });
        showNotice(`已移出「${e.name}」`);
      },
    );
  } finally {
    const after = new Set(removingEmployeeIds.value);
    after.delete(e.id);
    removingEmployeeIds.value = after;
  }
}

async function toggleAdmin(u) {
  if (!u?.id || updatingAdminIds.value.has(u.id)) return;
  const grant = !isGroupAdmin(u.id);
  const promptText = grant
    ? `将 ${u.name} 设为群管理员？管理员拥有与群主相同的群管理权限。`
    : u.id === props.user?.id
      ? "取消你自己的群管理员身份？取消后将不再拥有群管理权限。"
      : `取消 ${u.name} 的群管理员身份？`;
  if (!confirm(promptText)) return;
  const next = new Set(updatingAdminIds.value);
  next.add(u.id);
  updatingAdminIds.value = next;
  try {
    await change(
      () => props.api(`/groups/${props.groupId}/users/${encodeURIComponent(u.id)}/admin`, "POST", { admin: grant }),
      async (updated) => {
        if (updated?.id === props.groupId) group.value = updated;
        await load(false, { incremental: true });
        showNotice(grant ? `已将 ${u.name} 设为群管理员` : `已取消 ${u.name} 的群管理员身份`);
      },
    );
  } finally {
    const after = new Set(updatingAdminIds.value);
    after.delete(u.id);
    updatingAdminIds.value = after;
  }
}

async function toggleEmployeeAdminEdit(e) {
  if (!e?.id || !e.mine || togglingAdminEditIds.value.has(e.id)) return;
  const allow = e.allowAdminEdit === false;
  const next = new Set(togglingAdminEditIds.value);
  next.add(e.id);
  togglingAdminEditIds.value = next;
  try {
    await change(
      () => props.api(`/groups/${props.groupId}/employees/${encodeURIComponent(e.id)}/admin-edit`, "POST", { allowAdminEdit: allow }),
      async (updated) => {
        if (updated?.id === props.groupId) group.value = updated;
        if (capBot.value?.id === e.id) capBot.value = { ...capBot.value, allowAdminEdit: allow };
        await load(false, { incremental: true });
        showNotice(allow ? `已开放「${e.name}」给群主/管理员协作编辑` : `已将「${e.name}」设为仅自己可编辑`);
      },
    );
  } finally {
    const after = new Set(togglingAdminEditIds.value);
    after.delete(e.id);
    togglingAdminEditIds.value = after;
  }
}

async function removeUser(u) {
  if (removingUserIds.value.has(u.id)) return;
  if (!confirm(`将 ${u.name} 移出群聊？这位用户邀请入群的热心市民也会离开。`)) return;
  const next = new Set(removingUserIds.value);
  next.add(u.id);
  removingUserIds.value = next;
  try {
    await change(
      () => props.api(`/groups/${props.groupId}/users/${u.id}/delete`, "POST", {}),
      async () => {
        await load(false, { incremental: true });
        showNotice(`已移出 ${u.name}`);
      },
    );
  } finally {
    const after = new Set(removingUserIds.value);
    after.delete(u.id);
    removingUserIds.value = after;
  }
}

async function stop(e) {
  if (!e?.id || stoppingIds.value.has(e.id)) return;
  const id = e.id;
  const next = new Set(stoppingIds.value);
  next.add(id);
  stoppingIds.value = next;
  clearTimeout(stoppingTimers.get(id));
  stoppingTimers.set(id, setTimeout(() => {
    clearStoppingId(id);
  }, 10000));
  try {
    await props.api(`/groups/${props.groupId}/cancel`, "POST", { employeeId: id });
    if (!runningMembers.value.some((m) => m.id === id)) {
      clearStoppingId(id);
    }
  } catch (err) {
    clearStoppingId(id);
    if (!err?.aborted) error.value = err?.message || "停止回复失败";
  }
}

async function stopAllRunning() {
  const targets = stoppableRunningMembers.value.filter((e) => !stoppingIds.value.has(e.id));
  if (!targets.length) return;
  await Promise.all(targets.map((e) => stop(e)));
}

async function leave() {
  if (leaving.value || dissolving.value) return;
  const mine = group.value.employees.filter((e) => e.mine).length;
  if (!confirm(`退出群聊「${group.value.name}」？${mine ? "你邀请入群的热心市民也会离开。" : ""}${group.value.users.length === 1 ? "你是最后一位成员，群聊会被解散。" : ""}`)) return;
  leaving.value = true;
  try {
    await change(() => props.api(`/groups/${props.groupId}/users/${props.user.id}/delete`, "POST", {}), () => emit("closed"));
  } finally { leaving.value = false; }
}

async function dissolve() {
  if (dissolving.value || leaving.value) return;
  if (!confirm(`解散群聊「${group.value.name}」？群消息和热心市民的群内对话会删除；已派出的任务保留，结果会发到对应的私聊。`)) return;
  dissolving.value = true;
  try {
    await change(() => props.api(`/groups/${props.groupId}/delete`, "POST", {}), () => emit("closed"));
  } finally { dissolving.value = false; }
}

async function create() {
  if (creating.value || !form.value.name.trim()) return;
  creating.value = true;
  try {
    await run(async () => {
      const created = await props.api("/groups", "POST", form.value);
      form.value = { name: "", bulletin: "", users: [], employees: [] };
      emit("changed");
      emit("created", created.id, created);
    });
  } finally { creating.value = false; }
}

function exitBot() {
  focusedBotId.value = "";
  if (viewMode.value === "bot") chooseView("main");
}
function focusBot(employeeId) {
  if (!employeeId) return;
  if (topic.value) emit("task-change", null);
  returnToMapFullscreen = false;
  mapFullscreen.value = false;
  focusedBotId.value = employeeId;
  draftBucket.value.getBot(employeeId);
  chooseView("bot");
  void nextTick(() => input.value?.focus());
}
function selectBot(employeeId) {
  if (!employeeId) return;
  if (focusedBotId.value === employeeId && viewMode.value === "bot" && !topic.value) {
    exitBot();
    return;
  }
  focusBot(employeeId);
}
function openGroupMemberChat(employeeId) {
  if (!employeeId || !group.value?.employees?.some((e) => e.id === employeeId)) return;
  panel.value = false;
  if (stageMode.value === "town") {
    pixelTownRef.value?.openNpcDrawer?.(employeeId);
    return;
  }
  focusBot(employeeId);
}
function toggleMapFullscreen() {
  if (!work.value || topic.value) return;
  mapFullscreen.value = !mapFullscreen.value;
}
const groupArtifactFocus = ref(null);
let groupArtifactFocusSeq = 0;
function exitTask(replace = false) {
  groupArtifactFocus.value = null;
  if (!topic.value) return;
  if (replace && topicHistory?.topic.taskId === topic.value.taskId) {
    if (history.value === topicHistory && !mainHistory) {
      history.value = null;
      messages.value = [];
    }
    topicHistory = undefined;
  }
  emit("task-change", null, replace);
}
function selectTopic(selection) {
  const same = topic.value?.taskId === selection.taskId && topic.value?.employeeId === selection.employeeId;
  const target = selection?.target;
  if (target?.view === "artifacts") {
    groupArtifactFocus.value = {
      ...target,
      employeeId: selection.employeeId,
      taskId: selection.taskId,
      tick: ++groupArtifactFocusSeq,
    };
    if (same) {
      work.value = true;
      panel.value = false;
      if (viewMode.value !== "topic") chooseView("topic");
      return;
    }
    emit("task-change", { employeeId: selection.employeeId, taskId: selection.taskId, title: selection.title });
    return;
  }
  groupArtifactFocus.value = null;
  if (same) chooseView(viewMode.value === "topic" ? (focusedBotId.value ? "bot" : "main") : "topic");
  else emit("task-change", selection);
}
let returnToMapFullscreen = false;
function showTask(selection) {
  topicTitle.value = selection?.title || "";
  if (selection) {
    draftBucket.value.getTopic(selection.taskId);
    panel.value = false;
    work.value = true;
    if (mapFullscreen.value) {
      returnToMapFullscreen = true;
      mapFullscreen.value = false;
    }
  } else if (returnToMapFullscreen) {
    returnToMapFullscreen = false;
    if (work.value) mapFullscreen.value = true;
  }
  chooseView(selection ? "topic" : (focusedBotId.value ? "bot" : "main"));
}
function openTask(message, taskId, target) {
  const meta = taskMeta.value[taskId] || workTaskLookup.value.get(taskId);
  const employeeId = meta?.employeeId || (message.author?.kind === "employee" ? message.author.id : undefined);
  const author = group.value?.employees.find((e) => e.id === employeeId);
  if (!author) { error.value = "这位热心市民已离开群聊。需要跟进任务时，请联系对应的归属用户"; return; }
  selectTopic({
    employeeId: author.id,
    taskId,
    title: meta?.title || message.tasks?.find((task) => task.id === taskId)?.title,
    ...(target?.view ? { target } : {}),
  });
}

// 工作面板: the group's tasks by member, fetched when work panel is open or pixel town stage is active.
let workReq = 0;
const workReads = liveRead(fetchWork);
function loadWork() { return workReads(props.groupId); }
async function fetchWork(signal) {
  if (!props.groupId || (!work.value && stageMode.value !== "town")) return;
  const id = props.groupId;
  const req = ++workReq;
  workLoading.value = true;
  try {
    const result = await props.api(`/groups/${id}/tasks?stepSummaries=1&chatSummaries=1`, "GET", undefined, { signal, priority: "low" });
    if (props.groupId === id && req === workReq) workMembers.value = result.members || [];
  } finally {
    if (req === workReq) workLoading.value = false;
  }
}
function toggleWork() {
  if (work.value && workMode.value === "territory") {
    work.value = false;
    mapFullscreen.value = false;
    return;
  }
  workMode.value = mapModePref.selectMode("territory", props.user);
  work.value = true;
  panel.value = false;
  if (topic.value) exitTask();
}
function toggleStarMap() {
  if (work.value && workMode.value === "star") {
    work.value = false;
    mapFullscreen.value = false;
    return;
  }
  workMode.value = mapModePref.selectMode("star", props.user);
  work.value = true;
  panel.value = false;
  if (topic.value) exitTask();
}
function toggleTaskPanel() {
  if (work.value && workMode.value === "list") {
    work.value = false;
    mapFullscreen.value = false;
    return;
  }
  workMode.value = mapModePref.selectMode("list", props.user);
  mapFullscreen.value = false;
  work.value = true;
  panel.value = false;
  if (topic.value) exitTask();
}

watch(() => groupMapUserKey(props.user), () => {
  workMode.value = mapModePref.syncUser(props.user);
}, { flush: "sync" });
watch(topic, (selection, prev) => {
  if (selection && prev && selection.taskId === prev.taskId && selection.employeeId === prev.employeeId) return;
  showTask(selection);
}, { immediate: true, flush: "sync" });
watch([() => props.groupId, historyKey], ([id], [previousId]) => {
  retryHistory.reset();
  if (id !== previousId) {
    savedInactiveScroll = null;
    pendingInactiveRefresh = false;
    pendingHiddenRefresh = false;
    clearTimeout(revisionTimer);
    revisionTimer = null;
    historyRequest++;
    if (typeof workReq === "number") workReq++;
    if (typeof clearAllStoppingIds === "function") clearAllStoppingIds();
    historyLoading.value = false;
    hydrated.value = false;
    history.value = mainHistory = topicHistory = botHistory = null;
    messages.value = [];
    resetVirtualWindow();
    readSeq = 0; settled = false; baseSeq = 0; newFrom.value = seenSeq(props.user?.id, id); markGone.value = false;
    group.value = null; editDirty.value = false; edit.value = { name: "", bulletin: "", manualOnlyEmployeeIds: [] };
    inviteSelected.value = []; bringSelected.value = [];
    panel.value = false; work.value = roomy(); workMode.value = mapModePref.syncGroup(props.user); returnToMapFullscreen = false; mapFullscreen.value = false; workMembers.value = []; focusedBotId.value = "";
    showTask(topic.value);
    if (!id) {
      form.value = { name: "", bulletin: "", users: [], employees: [] };
      void loadDirectory();
    }
  }
  if (id) {
    if (props.active) void run(() => load(false));
    else pendingInactiveRefresh = true;
  }
});
watch(work, (open) => { if (!open) { returnToMapFullscreen = false; mapFullscreen.value = false; exitTask(); } });
watch([work, () => props.groupId], ([open, id]) => {
  if (!id || !open) return;
  if (props.active) void run(loadWork);
  else {
    pendingInactiveRefresh = true;
    refreshWorkPending = true;
  }
}, { immediate: true });
watch(
  () => [props.groupId, Object.values(taskStatus.value || {}).filter((st) => st === "waiting").length],
  ([id, waitingCount]) => {
    if (id && waitingCount > 0 && !work.value && stageMode.value !== "town" && (props.myEmployees || []).length) {
      void run(loadWork);
    }
  },
);

const groupCredCollapsed = ref(false);
/** Group chats strictly allow ONLY the bot's owner (`member.mine && task.canSubmitCredential`) to input credentials. */
const ownedCredentialTask = computed(() => {
  if (readonly.value) return null;
  const candidates = [];
  for (const member of workMembers.value || []) {
    if (!member?.mine) continue;
    for (const task of member.tasks || []) {
      if (task?.status === "waiting" && task.waitingAssist?.kind === "credential" && task.canSubmitCredential) {
        candidates.push({ member, task });
      }
    }
  }
  if (!candidates.length) return null;
  if (activeTopic.value?.taskId) {
    const hit = candidates.find((item) => item.task.id === activeTopic.value.taskId);
    if (hit) return hit;
  }
  candidates.sort((a, b) => (b.task.waitingAssist?.capturedAt || b.task.createdAt || 0) - (a.task.waitingAssist?.capturedAt || a.task.createdAt || 0));
  return candidates[0];
});
watch(() => ownedCredentialTask.value?.task?.id || "", () => { groupCredCollapsed.value = false; });

function onGroupCredentialSubmitted(res) {
  showNotice(
    res?.mode === "skip"
      ? "已跳过凭据录入，正在继续任务"
      : res?.mode === "existing"
        ? `已选用密码本凭据「${res.name || ""}」，正在继续任务`
        : `凭据「${res?.name || ""}」已加密存入你的密码本，正在继续任务`,
  );
  void run(loadWork);
  emit("changed");
}

async function onTownCredentialSubmitted(res) {
  onGroupCredentialSubmitted(res);
  await loadTownTaskDetail();
}
watch(() => props.revision, () => { scheduleRevisionRefresh(); });
watch([viewMode, historyKey], () => { error.value = ""; });

// Modern Office Studio full-screen primary stage ("town" default vs "classic"), per-user style pref & TaskDetail modal overlay.
const stageModePref = createGroupStageModeController(props.user);
const officeStylePref = createOfficeStyleController(props.user);
const stageMode = ref(stageModePref.getMode());
const officeStyle = ref(officeStylePref.getStyle());
const stripCollapsed = ref(loadTownStripCollapsed(props.user));

function setOfficeStyle(nextStyle) {
  officeStyle.value = officeStylePref.selectStyle(nextStyle, props.user);
}

function setStageMode(nextMode) {
  const mode = stageModePref.selectMode(nextMode, props.user);
  stageMode.value = mode;
  if (mode === "town") {
    panel.value = false;
  } else {
    closeTownTask();
  }
}

function toggleStageMode() {
  setStageMode(stageMode.value === "town" ? "classic" : "town");
}

function toggleStripCollapsed() {
  stripCollapsed.value = !stripCollapsed.value;
  saveTownStripCollapsed(props.user, stripCollapsed.value);
}

watch(() => groupMapUserKey(props.user), () => {
  stageMode.value = stageModePref.syncUser(props.user);
  officeStyle.value = officeStylePref.syncUser(props.user);
  stripCollapsed.value = loadTownStripCollapsed(props.user);
}, { flush: "sync" });

watch(() => props.groupId, (id) => {
  stageMode.value = stageModePref.syncGroup(props.user);
  officeStyle.value = officeStylePref.syncGroup(props.user);
  groupArtifactFocus.value = null;
  closeTownTask();
  closeCapabilities();
  if (id && stageMode.value === "town") void run(loadWork);
});

watch([stageMode, () => props.groupId], ([mode, id]) => {
  if (id && mode === "town") void run(loadWork);
}, { immediate: true });

watch(
  [() => props.groupId, () => props.active, stageMode, stripCollapsed],
  ([id, isActive, mode, collapsed]) => {
    const wantTown = !!id && isActive && (mode === "town" || !collapsed);
    emit("town-subscribe", wantTown ? id : "none");
  },
  { immediate: true },
);

// Town TaskDetail modal overlay (used when clicking urgent [!], Board, NPC Drawer, Trophy or Street Strip alerts)
const townTaskKey = ref(null); // { employeeId, taskId, title?, returnLabel? }
const townTaskDetail = ref(null);
const townTaskLoading = ref(false);
const townTaskError = ref("");
let townTaskReq = 0;

const townTaskChainTasks = computed(() => {
  if (!townTaskDetail.value?.chainId || !townTaskKey.value) return [];
  const memberTasks = (workMembers.value || []).find((m) => m.id === townTaskKey.value.employeeId)?.tasks || [];
  const merged = new Map(memberTasks.map((t) => [t.id, t]));
  merged.set(townTaskDetail.value.id, townTaskDetail.value);
  return chainTasks([...merged.values()], townTaskDetail.value.chainId);
});

const townTaskOwned = computed(() =>
  Boolean(townTaskKey.value && (workMembers.value || []).some((m) => m.mine && m.id === townTaskKey.value.employeeId)),
);

const townTaskPath = (key) =>
  `/groups/${encodeURIComponent(props.groupId)}/tasks/${encodeURIComponent(key.employeeId)}/${encodeURIComponent(key.taskId)}`;

const townDetails = liveRead(fetchTownDetail);
function loadTownTaskDetail() {
  return townDetails(townTaskKey.value ? townTaskPath(townTaskKey.value) : "");
}
async function fetchTownDetail(signal) {
  const key = townTaskKey.value;
  const req = ++townTaskReq;
  if (!key || !props.groupId) {
    townTaskDetail.value = null;
    townTaskError.value = "";
    townTaskLoading.value = false;
    return;
  }
  const existing = (workMembers.value || []).find((m) => m.id === key.employeeId)?.tasks?.find((t) => t.id === key.taskId);
  if (existing && (!townTaskDetail.value || townTaskDetail.value.id !== key.taskId)) {
    townTaskDetail.value = existing;
  }
  townTaskLoading.value = true;
  townTaskError.value = "";
  try {
    const task = await props.api(townTaskPath(key), "GET", undefined, { signal, priority: "high" });
    if (!signal.aborted && req === townTaskReq && townTaskKey.value?.taskId === key.taskId) {
      townTaskDetail.value = task;
    }
  } catch (e) {
    if (!signal.aborted && req === townTaskReq) {
      townTaskError.value = e?.message || "加载任务详情失败";
      if ([403, 404].includes(e?.status)) closeTownTask();
    }
  } finally {
    if (req === townTaskReq) townTaskLoading.value = false;
  }
}

function openTownTask(selection) {
  if (!selection?.taskId) return;
  let employeeId = selection.employeeId;
  if (!employeeId) {
    const ownerMember = (workMembers.value || []).find((m) => (m.tasks || []).some((t) => t.id === selection.taskId));
    employeeId = ownerMember?.id;
  }
  if (!employeeId && selection.message?.author?.kind === "employee") {
    employeeId = selection.message.author.id;
  }
  if (!employeeId) {
    const meta = taskMeta.value[selection.taskId] || workTaskLookup.value.get(selection.taskId);
    employeeId = meta?.employeeId;
  }
  if (!employeeId) {
    error.value = "未找到该任务对应的热心市民";
    return;
  }
  const returnLabel = typeof selection.returnLabel === "string"
    ? selection.returnLabel
    : (selection.preserveReturn ? (townTaskKey.value?.returnLabel || "") : "");
  const artifactTarget = selection?.target?.view === "artifacts"
    ? { ...selection.target, taskId: selection.taskId, tick: ++groupArtifactFocusSeq }
    : null;
  townTaskKey.value = { employeeId, taskId: selection.taskId, title: selection.title || "", returnLabel, artifactTarget };
  void loadTownTaskDetail();
}

function openTownAlertByEmployee(employeeId) {
  if (!employeeId) return;
  const member = (workMembers.value || []).find((m) => m.id === employeeId);
  const urgent = (member?.tasks || []).find((t) => needsAttention(t.status)) || member?.tasks?.[0];
  if (urgent) {
    openTownTask({ employeeId, taskId: urgent.id, title: taskDisplayTitle(urgent) });
  } else {
    selectBot(employeeId);
  }
}

const capBot = ref(null);
function openCapabilities(bot) {
  if (!bot?.id || readonly.value) return;
  const full = (group.value?.employees || []).find((item) => item.id === bot.id) || bot;
  if (!canConfigureBot(full)) return;
  capBot.value = {
    id: full.id,
    name: full.name || "热心市民",
    avatar: full.avatar || "",
    mine: Boolean(full.mine),
    ownerName: full.ownerName || "",
    allowAdminEdit: full.allowAdminEdit !== false,
  };
}
function closeCapabilities() {
  capBot.value = null;
}
watch(
  () => group.value?.employees,
  (list) => {
    if (!capBot.value || !Array.isArray(list)) return;
    const live = list.find((item) => item.id === capBot.value.id);
    if (!live || !canConfigureBot(live)) {
      capBot.value = null;
      return;
    }
    const nextAllow = live.allowAdminEdit !== false;
    if (capBot.value.allowAdminEdit !== nextAllow || capBot.value.name !== live.name) {
      capBot.value = { ...capBot.value, name: live.name || capBot.value.name, allowAdminEdit: nextAllow };
    }
  },
);

function closeTownTask() {
  townDetails.cancel();
  townTaskReq++;
  townTaskKey.value = null;
  townTaskDetail.value = null;
  townTaskError.value = "";
  townTaskLoading.value = false;
}

async function controlTownTask(action, text) {
  const key = townTaskKey.value;
  const isAttentionAction = action === "approve" || action === "reject" || action === "answer";
  if (!key || readonly.value || !(townTaskDetail.value?.canControl || (isAttentionAction && townTaskDetail.value?.canApprove))) return false;
  if (action === "remove" && !confirm("永久删除此任务记录？")) return false;
  if (action === "redispatch" && !confirm("重新派发为新任务？此前外部操作不会回滚。")) return false;
  if (action === "seal" && !confirm("封存此任务？封存后不能再恢复、续做或重新派发，只能查看或删除。")) return false;
  townTaskError.value = "";
  try {
    const result = await props.api(townTaskPath(key), "POST", {
      action: action === "reject" ? "approve" : action,
      ...(action === "approve" || action === "reject" ? { approved: action === "approve" } : {}),
      ...(action === "answer" && text?.assistChoice ? { text: text.text, assistChoice: text.assistChoice } : action === "annotate" ? { review: text } : action === "rename_chain" ? { chainTitle: text } : text ? { text } : {}),
      ...(action === "redispatch" ? { confirmed: true } : {}),
      ...(action === "seal" ? { manual: true } : {}),
    });
    if (action === "stop") {
      showNotice(stopTaskFeedbackMessage(result));
    }
    if (townTaskKey.value?.taskId === key.taskId) {
      if (action === "remove") closeTownTask();
      else if (action === "redispatch" && result?.id) openTownTask({ employeeId: key.employeeId, taskId: result.id, preserveReturn: true });
      else await loadTownTaskDetail();
    }
    void run(loadWork);
    return action === "annotate" ? result : true;
  } catch (e) {
    if (action === "annotate") throw e;
    if (!e?.aborted) townTaskError.value = e?.message || (action === "stop" ? "停止任务失败，请稍后重试" : "操作失败");
    return false;
  }
}

function selectTownChainTask(taskId) {
  const member = (workMembers.value || []).find((m) => (m.tasks || []).some((t) => t.id === taskId));
  openTownTask({ employeeId: member?.id || townTaskKey.value?.employeeId, taskId, preserveReturn: true });
}

watch(workMembers, (next, previous) => {
  const key = townTaskKey.value;
  if (!key) return;
  const summary = (members) => members.find(m => m.id === key.employeeId)?.tasks?.find(t => t.id === key.taskId);
  if (JSON.stringify(summary(next)) !== JSON.stringify(summary(previous))) void loadTownTaskDetail();
});

watch(topic, (sel) => {
  if (sel?.taskId && stageMode.value === "town") {
    openTownTask(sel);
  }
});

function onStageShortcut(event) {
  if (!props.groupId || !props.active || isImeEvent(event)) return;
  if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && String(event.key).toLowerCase() === "w") {
    event.preventDefault();
    event.stopPropagation();
    toggleStageMode();
    return;
  }
  if (event.key === "Escape" && capBot.value) {
    if (typeof document !== "undefined" && document.querySelector(".group-cap-modal .skill-detail")) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    event.stopPropagation();
    closeCapabilities();
    return;
  }
  if (event.key === "Escape" && townTaskKey.value) {
    if (typeof document !== "undefined" && document.querySelector(".vega-lightbox, .annotation-dialog[open], .town-task-modal [role='menu']")) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    event.stopPropagation();
    closeTownTask();
  }
}

let savedInactiveScroll = null;
watch(() => props.active, async (isActive, wasActive) => {
  if (wasActive && !isActive) {
    savedInactiveScroll = stick.saveScrollPosition();
    return;
  }
  if (isActive && wasActive === false) {
    if (savedInactiveScroll != null) {
      await stick.restoreScrollPosition(savedInactiveScroll);
    } else {
      pinVirtualTail();
      await stick.scrollToBottom({ force: true });
    }
    if (virtualActive.value) scheduleVirtualSync();
    const loadedLast = mainHistory?.messages.at(-1)?.seq || messages.value.at(-1)?.seq || 0;
    const summaryLast = Number(props.groupSummary?.lastSeq) || 0;
    const summaryUnread = Number(props.groupSummary?.unread) || 0;
    if (props.groupId && !history.value) {
      pendingInactiveRefresh = false;
      void run(() => load(false));
      if (work.value || stageMode.value === "town") void run(loadWork);
    } else if (pendingInactiveRefresh || summaryLast > loadedLast) {
      pendingInactiveRefresh = false;
      triggerRevisionRefresh();
    } else {
      const curLast = messages.value.at(-1)?.seq || 0;
      const force = summaryUnread > 0 && curLast > 0 && (curLast > readSeq || (summaryLast > 0 && curLast >= summaryLast));
      void markRead(force);
    }
  }
});

onMounted(() => {
  document.addEventListener("visibilitychange", visibility);
  window.addEventListener("pageshow", visibility);
  window.addEventListener("focus", onGroupFocus);
  window.addEventListener("keydown", onStageShortcut, true);
  if (props.groupId) void run(() => load(false));
  else void loadDirectory();
});
onBeforeUnmount(() => {
  unmounted = true;
  historyReads.cancel();
  retryHistory.reset();
  workReads.cancel();
  readReceipts.cancel();
  historyRequest++;
  workReq++;
  townDetails.cancel();
  townTaskReq++;
  clearAllStoppingIds();
  clearTimeout(errorTimer);
  clearTimeout(noticeTimer);
  clearTimeout(revisionTimer);
  if (virtualRaf && typeof cancelAnimationFrame === "function") cancelAnimationFrame(virtualRaf);
  document.removeEventListener("visibilitychange", visibility);
  window.removeEventListener("pageshow", visibility);
  window.removeEventListener("focus", onGroupFocus);
  document.removeEventListener("keydown", onPanelKeydown, true);
  window.removeEventListener("keydown", onStageShortcut, true);
  emit("town-subscribe", "none");
});
</script>
<template>
  <section class="group-workspace" :data-town-theme="theme === 'ink-dark' ? 'dark' : 'light'">
    <template v-if="!groupId">
      <PageHeader title="发起群聊" subtitle="与同事和热心市民一起协作，在群里 @ 对应成员即可请对方回应。" back="返回" @back="emit('cancel')" />
      <div class="page-scroll create-page">
        <p v-if="error" class="banner error" role="alert"><span>{{ error }}</span><button class="icon" aria-label="关闭" @click="error = ''"><Icon name="close" :size="14" /></button></p>
        <form class="card create-card" @submit.prevent="create">
          <div class="form-grid">
            <label>群名<input v-model="form.name" required maxlength="40" :disabled="creating" placeholder="例如：发布小组、周报协作" autofocus /></label>
            <label>群公告<textarea v-model="form.bulletin" rows="5" maxlength="4000" :disabled="creating" placeholder="写清分工和协作方式，例如：研发助手负责写代码；测试助手负责验证，发现问题 @研发助手 修复；发布前 @我 确认。"></textarea><small class="hint">热心市民会按群公告中的分工处理消息。</small></label>
            <fieldset><legend>邀请用户</legend><label v-for="u in directory" :key="u.id" class="check"><input v-model="form.users" type="checkbox" :value="u.id" :disabled="creating" />{{ u.name }}</label><small v-if="!directory.length" class="hint">{{ noUsersHint }}</small></fieldset>
            <fieldset><legend>邀请我的热心市民</legend><label v-for="e in myEmployees" :key="e.id" class="check"><input v-model="form.employees" type="checkbox" :value="e.id" :disabled="creating" />{{ e.name }}</label><small v-if="!myEmployees?.length" class="hint">{{ noEmployeesHint }}</small></fieldset>
            <p class="hint">每位用户只能邀请自己名下的热心市民。其他用户入群后，可以在右上角「群成员与公告」中邀请各自名下的热心市民。</p>
          </div>
          <div class="actions end"><button type="button" class="ghost" :disabled="creating" @click="emit('cancel')">取消</button><button class="primary" :disabled="creating || !form.name.trim()" :aria-busy="creating">{{ creating ? '正在创建…' : '创建群聊' }}</button></div>
        </form>
      </div>
    </template>
    <template v-else>
      <div v-if="stageMode === 'town'" class="town-stage-wrap">
        <GroupPixelTown
          ref="pixelTownRef"
          :api="api"
          :csrf="csrf"
          :user="user"
          :group="displayGroup"
          :group-id="groupId"
          :my-employees="myEmployees"
          :office-style="officeStyle"
          :work-members="workMembers"
          :work-loading="workLoading"
          :messages="mergedRows"
          :avatars="avatars"
          :task-status="taskStatus"
          :work-task-lookup="workTaskLookup"
          :town-event="townEvent"
          :employee-event="employeeEvent"
          :readonly="readonly"
          :active="active && stageMode === 'town'"
          :task-detail-open="Boolean(townTaskKey || capBot)"
          @switch-classic="setStageMode('classic')"
          @update:office-style="setOfficeStyle"
          @open-panel="panel = !panel"
          @open-task="openTownTask"
          @open-capabilities="openCapabilities"
          @open-employee="openGroupMemberChat($event)"
          @open-private-employee="emit('open-employee', $event)"
          @refresh-group="run(() => load(false, { incremental: true }))"
          @refresh-work="run(loadWork)"
          @notice="showNotice"
          @error="error = $event"
        />
        <p v-if="error" class="town-banner error" role="alert"><span>{{ error }}</span><button class="icon" aria-label="关闭" @click="error = ''"><Icon name="close" :size="14" /></button></p>
        <p v-if="notice" class="town-banner notice" role="status"><span>{{ notice }}</span><button class="icon" aria-label="关闭" @click="notice = ''"><Icon name="close" :size="14" /></button></p>
      </div>
      <template v-else>
        <PageHeader :title="groupDisplayName || '群聊'" :subtitle="group ? `${group.users.length} 位用户 · ${group.employees.length} 位热心市民` : ''">
          <template #title-extra><span v-if="group" class="header-avatar"><GroupAvatar :group="group" /></span></template>
          <button type="button" class="sm town-enter-btn" aria-label="进入全屏工作室" title="进入全屏工作室 (Alt+W)" @click="setStageMode('town')"><Icon name="home" :size="15" /><span class="hide-mobile">工作室空间</span></button>
          <button type="button" class="sm" :class="{ active: panel }" :aria-expanded="panel" aria-label="群成员与公告" title="群成员与公告" @click="panel = !panel"><Icon name="users" :size="15" /><span class="hide-mobile">群成员与公告</span></button>
          <button type="button" class="sm" :class="{ active: work && workMode === 'territory' }" :aria-expanded="work && workMode === 'territory'" aria-label="疆域图" title="疆域图" @click="toggleWork"><Icon name="globe" :size="15" /><span class="hide-mobile">疆域图</span></button>
          <button type="button" class="sm" :class="{ active: work && workMode === 'star' }" :aria-expanded="work && workMode === 'star'" aria-label="星空图" title="星空图" @click="toggleStarMap"><Icon name="sparkles" :size="15" /><span class="hide-mobile">星空图</span></button>
          <button type="button" class="sm" :class="{ active: work && workMode === 'list' }" :aria-expanded="work && workMode === 'list'" aria-label="任务面板" title="传统任务面板" @click="toggleTaskPanel"><Icon name="tasks" :size="15" /><span class="hide-mobile">任务面板</span></button>
        </PageHeader>
        <p v-if="error" class="banner error" role="alert"><span>{{ error }}</span><button class="icon" aria-label="关闭" @click="error = ''"><Icon name="close" :size="14" /></button></p>
        <p v-if="notice" class="banner notice" role="status"><span>{{ notice }}</span><button class="icon" aria-label="关闭" @click="notice = ''"><Icon name="close" :size="14" /></button></p>
      </template>
      <div class="group-body" :class="{ 'town-overlay-host': stageMode === 'town' }">
        <section
          v-if="stageMode === 'classic'"
          class="group-chat"
          :class="{ 'with-work': work && !!group && !panel, collapsed: mapFullscreen && mapMode, 'is-dragging': dragging && !readonly }"
          @dragenter="!readonly && dragenter($event)"
          @dragover="!readonly && dragover($event)"
          @dragleave="!readonly && dragleave($event)"
          @drop="!readonly && drop($event)"
        >
          <TownStreetStrip
            :api="api"
            :user="user"
            :group-id="groupId"
            :group-name="groupDisplayName"
            :office-style="officeStyle"
            :town-event="townEvent"
            :collapsed="stripCollapsed"
            :active="active && !(mapFullscreen && mapMode)"
            :initial-citizen-count="displayGroup?.employees?.length || 0"
            @toggle-collapse="toggleStripCollapsed"
            @enter-town="setStageMode('town')"
            @select-npc="selectBot"
            @select-alert="openTownAlertByEmployee"
          />
          <nav v-if="topic" class="group-chat-tabs" aria-label="群聊视图">
            <button type="button" :aria-pressed="!activeTopic && !activeBotId" :aria-busy="historyLoading && switching && !historyKey" @click="chooseView('main')">{{ historyLoading && switching && !historyKey ? '加载主聊天…' : '主聊天' }}</button>
            <button type="button" class="topic-tab" :aria-pressed="activeTopic?.taskId === topic.taskId" :aria-busy="historyLoading && switching && historyKey.startsWith('topic:')" :title="topicTitle" @click="chooseView('topic')"><span>{{ historyLoading && switching && historyKey.startsWith('topic:') ? '加载话题…' : '话题' }}</span><span v-if="topicTitle" class="topic-title">{{ topicTitle }}</span></button>
          </nav>
          <nav v-else-if="focusedBot" class="group-chat-tabs bot-filter-tabs" aria-label="治所指令视图">
            <button type="button" :aria-pressed="!activeBotId" :aria-busy="historyLoading && switching && !historyKey" @click="exitBot">主聊天</button>
            <button type="button" class="bot-tab" :aria-pressed="activeBotId === focusedBot.id" :aria-busy="historyLoading && switching && historyKey.startsWith('bot:')" @click="chooseView('bot')">
              <span class="bot-tab-avatar"><EmployeeAvatar :employee-id="focusedBot.id" :name="focusedBot.name" :avatar="focusedBot.avatar" /></span>
              <span class="topic-title">{{ historyLoading && switching && historyKey.startsWith('bot:') ? '加载治所消息…' : `${focusedBot.name} · 治所` }}</span>
            </button>
            <button type="button" class="icon sm bot-tab-close" aria-label="退出治所过滤" title="返回全部群聊" @click="exitBot"><Icon name="close" :size="13" /></button>
          </nav>
          <div class="chat-stage">
            <div ref="transcript" class="chat-scroll" aria-live="polite" :aria-busy="historyLoading && !history" @scroll.passive="onScroll">
              <div class="chat-column">
                <div v-if="!activeTopic && !activeBotId && group?.bulletin" class="group-bulletin"><Icon name="inbox" :size="14" /><div><strong>群公告</strong><p>{{ group.bulletin }}</p></div></div>
                <div v-if="history?.hasMore" class="older-messages"><button type="button" class="ghost sm" :disabled="history.loadingOlder || switching" :title="history.olderError || undefined" @click="loadOlder">{{ history.loadingOlder ? '正在加载更早消息…' : history.olderError ? '加载失败，点击重试' : '加载更早消息' }}</button></div>
                <p v-if="hydrated && activeTopic && !shown.length" class="group-notice">还没有关联消息，可以直接在此开始讨论。</p>
                <p v-else-if="hydrated && activeBot && !shown.length" class="group-notice">还没有与「{{ activeBot.name }}」相关的群聊消息，直接在下方输入指令即可发号施令。</p>
                <div v-if="virtualTopHeight > 0" class="virtual-spacer" :style="{ height: virtualTopHeight + 'px' }" aria-hidden="true"></div>
                <div ref="listEl" class="chat-list">
                  <div v-for="{ message, index, key, continued, groupPos, cards, topicContext } in renderedRows" :key="key" class="chat-row" :data-v-key="key">
                    <p v-if="newAt > 0 && index === newAt" :class="markGone ? 'chat-new gone' : 'chat-new'" role="separator" aria-label="新消息"><span>新</span></p>
                    <p v-if="message.notice" class="group-notice" :data-message-seq="message.seq">{{ message.text }}</p>
                    <ChatMessage
                      v-else
                      :message="message"
                      :pending-group-choice="pendingChoices.has(message.seq)"
                      :continued="continued"
                      :group-pos="groupPos"
                      :avatars="avatars"
                      :mood-weather="message.author?.kind === 'employee' && lastBotAvatarIndexById.get(message.author.id) === index ? weatherByEmployee.get(message.author.id) : ''"
                      :hidden-task-ids="cards?.hiddenTaskIds"
                      :hide-step-output="cards?.hideStepOutput"
                      :hide-delivery-versions="readonly && !canOpen(message.author)"
                      :topic-context="topicContext"
                      :archive-task="activeTopicArchive"
                      :viewer-id="user?.id"
                      :group-id="groupId"
                      :report-api="readonly ? undefined : api"
                      :task-status="taskStatus"
                      :task-by-id="chatTaskLookup"
                      :load-step-output="onLoadStepOutput"
                      :open-author="canChatMember(message.author)"
                      :mention-author="!readonly"
                      :employee-id="message.author?.id"
                      :name="message.author?.name"
                      :quotable="!readonly"
                      :rememberable="!readonly && canOpen(message.author)"
                      :remember-action="rememberGroupMessage"
                      @quote="quoteMessage"
                      @refill="refillMessage"
                      @jump="jumpTo"
                      @task="(id, target) => openTask(message, id, target)"
                      @retry="retryMessage"
                      @quick-action="runQuickAction"
                      @author="openGroupMemberChat($event)"
                      @mention="mentionMember"
                    />
                  </div>
                </div>
                <div v-if="virtualBottomHeight > 0" class="virtual-spacer" :style="{ height: virtualBottomHeight + 'px' }" aria-hidden="true"></div>
                <article v-for="e in runningMembers" :key="'typing-' + e.id" class="chat-message assistant chat-typing" role="status" :aria-label="e.name + ' 正在回复'">
                  <span class="chat-avatar" aria-hidden="true"><PressMention :name="e.name" :disabled="readonly" @press="mentionMember"><EmployeeAvatar :employee-id="e.id" :name="e.name" :avatar="e.avatar" /></PressMention></span>
                  <div class="chat-content">
                    <div class="chat-heading"><strong>{{ e.name }}</strong><span>正在回复</span><button v-if="canStop(e) && !readonly" type="button" class="ghost sm stop-reply" :disabled="stoppingIds.has(e.id)" :aria-busy="stoppingIds.has(e.id)" @click="stop(e)"><Icon name="stop" :size="12" />{{ stoppingIds.has(e.id) ? '停止中…' : '停止' }}</button></div>
                    <div class="chat-bubble"><span class="typing-dots" aria-hidden="true"><i></i><i></i><i></i></span></div>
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
          <div v-if="runningMembers.length && !readonly" class="replying-bar" role="status" aria-live="polite">
            <span class="dot info pulse" aria-hidden="true"></span>
            <span class="replying-text truncate">{{ runningMembers.map((e) => e.name).join('、') }} 正在回复…</span>
            <div v-if="stoppableRunningMembers.length" class="replying-actions">
              <button
                v-for="e in stoppableRunningMembers"
                :key="'bar-stop-' + e.id"
                type="button"
                class="sm danger stop-bar-btn"
                :disabled="stoppingIds.has(e.id)"
                :aria-busy="stoppingIds.has(e.id)"
                @click="stop(e)"
              ><Icon name="stop" :size="12" />{{ stoppingIds.has(e.id) ? '停止中…' : (stoppableRunningMembers.length > 1 ? `停止 ${e.name}` : '停止回复') }}</button>
              <button v-if="stoppableRunningMembers.length > 1" type="button" class="sm danger stop-bar-btn" :disabled="stoppableRunningMembers.every((e) => stoppingIds.has(e.id))" @click="stopAllRunning">全部停止</button>
            </div>
          </div>
          <section v-if="ownedCredentialTask && !readonly" class="group-cred-dock" aria-label="安全凭据录入">
            <header class="group-cred-head">
              <div class="group-cred-title">
                <Icon name="lock" :size="14" />
                <strong>「{{ ownedCredentialTask.member.name }}」需要你录入凭据</strong>
                <span class="badge ok">仅归属用户可见</span>
              </div>
              <button type="button" class="ghost sm" @click="groupCredCollapsed = !groupCredCollapsed">
                <Icon :name="groupCredCollapsed ? 'arrow-up' : 'down'" :size="13" />
                {{ groupCredCollapsed ? '展开录入框' : '收起' }}
              </button>
            </header>
            <div v-if="!groupCredCollapsed" class="group-cred-body">
              <p v-if="ownedCredentialTask.task.waiting" class="group-cred-q">{{ ownedCredentialTask.task.waiting }}</p>
              <CredentialAssistForm
                :api="api"
                :task="ownedCredentialTask.task"
                :employee-id="ownedCredentialTask.member.id"
                :employee-name="ownedCredentialTask.member.name"
                :group-id="groupId"
                :can-submit="true"
                :compact="true"
                @submitted="onGroupCredentialSubmitted"
                @open-settings="emit('open-settings', $event)"
              />
            </div>
          </section>
          <p v-if="readonly" class="readonly-note"><Icon name="lock" :size="14" />只读账号只能查看群聊。</p>
          <form v-else class="chat-composer" :class="{ dragging }" @paste="paste" @submit.prevent="send">
            <div v-if="activeBot && !activeTopic" class="bot-command-pill">
              <span class="bot-command-badge">发令给 @{{ activeBot.name }}</span>
              <span class="bot-command-tip">已过滤该成员全部消息，发送自动 @</span>
              <button type="button" class="icon sm" aria-label="取消指定成员" @click="exitBot"><Icon name="close" :size="12" /></button>
            </div>
            <ComposerTaskRefs :refs="taskRefs" @open="openRefTask" @remove="removeTaskRef" />
            <ComposerQuote v-if="quoted" :quote="quoted" @jump="jumpTo" @remove="quoted = undefined" />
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
            <div class="composer-row">
              <input ref="fileInput" type="file" hidden multiple @change="upload" />
              <button type="button" class="icon attach" aria-label="添加附件" title="附件（支持拖拽或粘贴任意文件）" :disabled="uploading" @click="fileInput.click()"><Icon name="paperclip" /></button>
              <MentionTextarea ref="input" v-model="draft" class="composer-input" :members="members" :tasks="groupTasks" :auto-grow="true" rows="1" maxlength="20000" :placeholder="activeTopic ? '回复当前任务话题，输入 # 可引用任务…' : activeBot ? `直接对「${activeBot.name}」发号施令…` : '输入消息，可 @ 热心市民、# 引用任务或 / 命令…'" @keydown="keydown" @pick-task="addTaskRef" />
              <button class="primary send" :disabled="(!draft.trim() && !files.length) || uploading || switching" :aria-label="uploading ? '正在上传附件' : '发送'" :title="uploading ? '正在上传附件，请稍候…' : '发送'"><span v-if="uploading" class="spinner send-spinner" aria-hidden="true"></span><Icon v-else name="send" :size="18" /></button>
            </div>
            <p class="composer-hint">{{ activeTopic ? '发送到当前任务话题，同步显示在主聊天 · # 引用任务 · /new 用新任务执行' : activeBot ? `直达「${activeBot.name}」治所 · 发送自动 @ · /new 用新任务执行` : '回复消息、@ 热心市民或 # 引用任务 · /new 用新任务执行 · 支持拖拽/粘贴附件' }} · Enter 发送 · Shift + Enter 换行</p>
          </form>
        </section>
        <template v-if="stageMode === 'classic'">
          <GroupWork v-if="work && group" :active="active && stageMode === 'classic'" :group="group" :members="workMembers" :loading="workLoading" :api="api" :csrf="csrf" :group-id="groupId" :focus="taskFocus" :artifact-focus="groupArtifactFocus" :focused-bot-id="focusedBotId" :fullscreen="mapFullscreen" :map-kind="workMode" @select="selectTopic" @select-bot="selectBot" @toggle-fullscreen="toggleMapFullscreen" @exit="exitTask" @title="topicTitle = $event" @open="emit('open-task', $event)" @inspect="emit('inspect', $event)" @changed="run(loadWork)" @notice="showNotice" @quote-task="quoteTask" @open-browser="emit('open-browser', $event)" @open-settings="emit('open-settings', $event)" @close="work = false" />
        </template>
        <div
          v-if="panel && group"
          class="group-panel-backdrop"
          :class="{ 'over-town': stageMode === 'town' }"
          aria-hidden="true"
          @click="panel = false"
        ></div>
        <aside v-if="panel && group" class="group-panel" :class="{ 'over-town': stageMode === 'town' }" aria-label="群成员与公告">
          <div class="panel-head">
            <h3>群成员与公告</h3>
            <button type="button" class="icon sm" aria-label="关闭群成员面板" title="关闭 (Esc)" @click="panel = false"><Icon name="close" :size="14" /></button>
          </div>
          <section>
            <h3>群公告</h3>
            <form v-if="canManageGroup && !readonly" class="form-grid" @submit.prevent="saveInfo">
              <label>群名<input v-model="edit.name" required maxlength="40" :disabled="savingInfo" @input="editDirty = true" /></label>
              <label>公告<textarea v-model="edit.bulletin" rows="6" maxlength="4000" :disabled="savingInfo" placeholder="写清分工和协作方式" @input="editDirty = true"></textarea></label>
              <fieldset v-if="group.employees?.length" class="manual-only">
                <legend>仅接受用户点名派单</legend>
                <small class="hint">勾选后，旁白和其他成员不能自动指派新任务。用户仍可直接 @ 并交代工作。</small>
                <label v-for="person in group.employees" :key="person.id">
                  <input v-model="edit.manualOnlyEmployeeIds" type="checkbox" :value="person.id" :disabled="savingInfo" @change="editDirty = true" />
                  {{ person.name }}<small v-if="group.bulletinManualIds?.includes(person.id)">公告也限制了自动派单</small>
                </label>
              </fieldset>
              <div class="actions end">
                <span v-if="editDirty" class="dirty-tag">未保存修改</span>
                <button v-if="editDirty" type="button" class="ghost sm" :disabled="savingInfo" @click="resetEditInfo">还原</button>
                <button class="sm primary" :disabled="savingInfo || !edit.name.trim()" :aria-busy="savingInfo">{{ savingInfo ? '保存中…' : '保存' }}</button>
              </div>
            </form>
            <p v-else class="bulletin-text">{{ group.bulletin || '群主或管理员还没有写公告。' }}</p>
          </section>
          <section>
            <h3>用户 · {{ group.users.length }}</h3>
            <ul class="member-list">
              <li v-for="u in group.users" :key="u.id">
                <span class="member-avatar"><UserAvatar :user-id="u.id" :name="u.name" :avatar="u.avatar" /></span>
                <span class="member-name" :title="u.name"><span class="member-label truncate">{{ u.name }}</span><small v-if="u.id === group.creatorId">群主</small><small v-else-if="isGroupAdmin(u.id)" class="role-admin">管理员</small><small v-if="u.id === user?.id">我</small></span>
                <span v-if="canManageGroup && !readonly && (u.id !== group.creatorId || u.id !== user?.id)" class="member-row-actions">
                  <button v-if="u.id !== group.creatorId" type="button" class="ghost sm member-admin-btn" :class="{ active: isGroupAdmin(u.id) }" :disabled="updatingAdminIds.has(u.id)" :aria-label="isGroupAdmin(u.id) ? '取消 ' + u.name + ' 的管理员' : '将 ' + u.name + ' 设为管理员'" :title="isGroupAdmin(u.id) ? '取消群管理员' : '设为群管理员（与群主同权）'" @click="toggleAdmin(u)"><Icon name="shield" :size="13" /><span>{{ isGroupAdmin(u.id) ? '取消管理' : '设为管理' }}</span></button>
                  <button v-if="u.id !== user?.id" type="button" class="icon sm" :disabled="removingUserIds.has(u.id)" :aria-label="'移出 ' + u.name" title="移出群聊" @click="removeUser(u)"><Icon name="close" :size="14" /></button>
                </span>
              </li>
            </ul>
            <div v-if="!readonly" class="invite-box">
              <fieldset v-if="invitable.length" class="invite-checklist">
                <legend>邀请用户（可多选）</legend>
                <div class="invite-options">
                  <label v-for="u in invitable" :key="u.id" class="check"><input v-model="inviteSelected" type="checkbox" :value="u.id" :disabled="invitingUsers" /><span class="truncate">{{ u.name }}</span></label>
                </div>
                <div class="actions end">
                  <button type="button" class="sm primary" :disabled="!inviteSelected.length || invitingUsers" :aria-busy="invitingUsers" @click="addUsers">{{ invitingUsers ? '邀请中…' : `邀请所选${inviteSelected.length ? ` (${inviteSelected.length})` : ''}` }}</button>
                </div>
              </fieldset>
              <p v-else class="hint">{{ noUsersHint }}</p>
            </div>
          </section>
          <section>
            <h3>热心市民 · {{ group.employees.length }}</h3>
            <ul class="member-list">
              <li v-for="e in group.employees" :key="e.id">
                <span class="member-avatar" title="长按 @ 它"><PressMention :name="e.name" :disabled="readonly" @press="mentionMember"><EmployeeAvatar :employee-id="e.id" :name="e.name" :avatar="e.avatar" /></PressMention></span>
                <button type="button" class="link member-name" :title="'在群里 @' + e.name + ' 对话'" @click="openGroupMemberChat(e.id)"><span class="member-label truncate">{{ e.name }}</span><small>{{ e.mine ? (e.sleeping ? '我的 · 睡眠中' : '我的') : ((e.ownerName || '其他用户') + '的' + (e.sleeping ? ' · 睡眠中' : '')) }}</small></button>
                <span v-if="!readonly && (e.mine || canConfigureBot(e) || canManageGroup)" class="member-row-actions">
                  <button
                    v-if="e.mine"
                    type="button"
                    class="ghost sm member-collab-btn"
                    :class="{ active: e.allowAdminEdit !== false }"
                    :disabled="togglingAdminEditIds.has(e.id)"
                    :aria-pressed="e.allowAdminEdit !== false"
                    :title="e.allowAdminEdit !== false ? '当前允许群主/管理员编辑此热心市民的工作原则、技能与 MCP，点击改为仅自己可编辑' : '当前仅自己可编辑，点击开放给群主/管理员编辑工作原则、技能与 MCP'"
                    @click="toggleEmployeeAdminEdit(e)"
                  ><Icon :name="e.allowAdminEdit !== false ? 'edit' : 'lock'" :size="12" /><span>{{ e.allowAdminEdit !== false ? '协作可改' : '仅我可改' }}</span></button>
                  <button v-if="canConfigureBot(e)" type="button" class="ghost sm member-cap-btn" :aria-label="'配置 ' + e.name + ' 的工作原则、技能与 MCP'" title="工作原则 / 技能 / MCP 配置" @click="openCapabilities(e)"><Icon name="settings" :size="13" /><span>配置</span></button>
                  <button v-if="e.mine || canManageGroup" type="button" class="icon sm" :disabled="removingEmployeeIds.has(e.id)" :aria-label="'移出 ' + e.name" title="移出群聊" @click="removeEmployee(e)"><Icon name="close" :size="14" /></button>
                </span>
              </li>
            </ul>
            <div v-if="!readonly" class="invite-box">
              <fieldset v-if="available.length" class="invite-checklist">
                <legend>邀请我的热心市民（可多选）</legend>
                <div class="invite-options">
                  <label v-for="e in available" :key="e.id" class="check"><input v-model="bringSelected" type="checkbox" :value="e.id" :disabled="invitingEmployees" /><span class="truncate">{{ e.name }}</span></label>
                </div>
                <div class="actions end">
                  <button type="button" class="sm primary" :disabled="!bringSelected.length || invitingEmployees" :aria-busy="invitingEmployees" @click="addEmployees">{{ invitingEmployees ? '邀请中…' : `邀请所选${bringSelected.length ? ` (${bringSelected.length})` : ''}` }}</button>
                </div>
              </fieldset>
              <p v-else class="hint">{{ noEmployeesHint }}</p>
            </div>
            <p class="hint">只能邀请你名下的热心市民，其他群成员也可以在这里邀请各自名下的热心市民。你可以请其他用户名下的热心市民派单、查询、补充、续做或停止任务，但不能管理长期记忆；密码本仍按适用范围取用。</p>
          </section>
          <section class="panel-actions">
            <button type="button" class="ghost sm danger-text" :disabled="leaving || dissolving" :aria-busy="leaving" @click="leave"><Icon name="logout" :size="14" />{{ leaving ? '正在退出…' : '退出群聊' }}</button>
            <button v-if="canManageGroup && !readonly" type="button" class="ghost sm danger-text" :disabled="dissolving || leaving" :aria-busy="dissolving" @click="dissolve"><Icon name="trash" :size="14" />{{ dissolving ? '正在解散…' : '解散群聊' }}</button>
          </section>
        </aside>
      </div>
      <div v-if="townTaskKey" class="town-task-backdrop" :data-town-theme="theme === 'ink-dark' ? 'dark' : 'light'" role="presentation" @click.self="closeTownTask">
        <section class="town-task-modal" role="dialog" aria-modal="true" aria-label="任务详情与战术支援">
          <header class="town-task-head">
            <div class="town-task-title">
              <button
                v-if="townTaskKey.returnLabel"
                type="button"
                class="sm ghost town-task-back-btn"
                :aria-label="townTaskKey.returnLabel"
                :title="`${townTaskKey.returnLabel} (Esc)`"
                @click="closeTownTask"
              >
                <Icon name="back" :size="14" />
                <span>{{ townTaskKey.returnLabel }}</span>
              </button>
              <span v-else aria-hidden="true">📜</span>
              <h3>{{ townTaskDetail ? taskDisplayTitle(townTaskDetail) : (townTaskKey.title || "任务详情") }}</h3>
            </div>
            <div class="town-task-head-actions">
              <button
                v-if="townTaskOwned"
                type="button"
                class="sm ghost"
                @click="emit('open-task', { employeeId: townTaskKey.employeeId, taskId: townTaskKey.taskId })"
              >
                <Icon name="external" :size="13" />
                <span>在市民页打开</span>
              </button>
              <button
                type="button"
                class="icon sm"
                :aria-label="townTaskKey.returnLabel || '关闭任务详情'"
                :title="townTaskKey.returnLabel ? `${townTaskKey.returnLabel} (Esc)` : '关闭 (Esc)'"
                @click="closeTownTask"
              >
                <Icon name="close" :size="15" />
              </button>
            </div>
          </header>
          <p v-if="townTaskError" class="banner error" role="alert">
            <span>{{ townTaskError }}</span>
            <button type="button" class="sm" :disabled="townTaskLoading" @click="loadTownTaskDetail">重试</button>
          </p>
          <div class="town-task-body">
            <div v-if="townTaskLoading && !townTaskDetail" class="town-task-loading">正在加载任务详情…</div>
            <TaskDetail
              v-else-if="townTaskDetail"
              :task="townTaskDetail"
              :chain-tasks="townTaskChainTasks"
              :act="controlTownTask"
              :readonly="!townTaskDetail.canControl || readonly"
              :can-approve="!!townTaskDetail.canApprove && !readonly"
              :employee-id="townTaskKey.employeeId"
              :group-id="groupId"
              :api="api"
              :csrf="csrf"
              :can-open-browser="true"
              :can-operate-browser="!!townTaskDetail.canOperateBrowser && !readonly"
              :can-open-all-tabs="townTaskOwned"
              :can-submit-credential="townTaskOwned && !!townTaskDetail.canSubmitCredential && !readonly"
              :artifact-target="townTaskKey.artifactTarget"
              :loading-artifacts="townTaskLoading"
              @inspect="emit('inspect', { employeeId: townTaskKey.employeeId, taskId: townTaskKey.taskId, session: $event })"
              @select-task="selectTownChainTask"
              @quote-task="quoteTask({ ...$event, memberId: townTaskKey.employeeId }); closeTownTask()"
              @open-browser="emit('open-browser', $event)"
              @open-settings="emit('open-settings', $event)"
              @credential-submitted="onTownCredentialSubmitted"
            />
          </div>
        </section>
      </div>
      <div v-if="capBot" class="town-task-backdrop group-cap-backdrop" :data-town-theme="theme === 'ink-dark' ? 'dark' : 'light'" role="presentation" @click.self="closeCapabilities">
        <section class="town-task-modal group-cap-modal" role="dialog" aria-modal="true" :aria-label="capBot.name + ' 工作原则、技能与 MCP 配置'">
          <header class="town-task-head">
            <div class="town-task-title">
              <span class="cap-modal-avatar"><EmployeeAvatar :employee-id="capBot.id" :name="capBot.name" :avatar="capBot.avatar" /></span>
              <h3>{{ capBot.name }} · 工作原则 / 技能 / MCP</h3>
              <span v-if="!capBot.mine" class="badge">{{ capBot.ownerName ? capBot.ownerName + '的热心市民' : '群管理员协作' }}</span>
            </div>
            <div class="town-task-head-actions">
              <button
                v-if="capBot.mine && !readonly"
                type="button"
                class="ghost sm member-collab-btn"
                :class="{ active: capBot.allowAdminEdit !== false }"
                :disabled="togglingAdminEditIds.has(capBot.id)"
                :aria-pressed="capBot.allowAdminEdit !== false"
                :title="capBot.allowAdminEdit !== false ? '当前允许群主/管理员协作编辑，点击关闭' : '当前仅自己可编辑，点击开放给群主/管理员'"
                @click="toggleEmployeeAdminEdit(capBot)"
              >
                <Icon :name="capBot.allowAdminEdit !== false ? 'edit' : 'lock'" :size="12" />
                <span>{{ capBot.allowAdminEdit !== false ? '群主/管理员可改' : '仅自己可改' }}</span>
              </button>
              <button type="button" class="icon sm" aria-label="关闭配置" title="关闭 (Esc)" @click="closeCapabilities">
                <Icon name="close" :size="15" />
              </button>
            </div>
          </header>
          <div class="town-task-body group-cap-body">
            <EmployeeCapabilities
              :key="groupId + ':' + capBot.id"
              :api="api"
              :employee-id="capBot.id"
              :group-id="groupId"
              @error="error = $event"
              @notice="showNotice"
            />
          </div>
        </section>
      </div>
    </template>
  </section>
</template>
<style scoped>
.group-workspace { position: relative; display: flex; flex-direction: column; flex: 1; min-width: 0; min-height: 0; }
.group-cred-dock { flex: none; width: calc(100% - clamp(16px, 5%, 48px)); max-width: 772px; min-width: 0; margin: 0 auto 8px; padding: 10px 12px; border: 1px solid var(--warn-border); border-radius: var(--r-lg); background: var(--warn-soft); box-shadow: var(--sh-sm); display: flex; flex-direction: column; gap: 8px; max-height: min(68vh, 600px); overflow: hidden; }
.group-cred-head { flex: none; display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; min-width: 0; }
.group-cred-head > button { flex: none; }
.group-cred-title { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 8px; flex: 1 1 0; min-width: 0; color: var(--warn); font-size: 12.5px; line-height: 1.4; }
.group-cred-title :deep(.icon-svg) { flex: none; }
.group-cred-title strong { min-width: 0; overflow-wrap: anywhere; word-break: break-word; }
.group-cred-body { flex: 1 1 auto; min-height: 0; min-width: 0; overflow-y: auto; overflow-x: hidden; display: flex; flex-direction: column; gap: 8px; }
.group-cred-q { flex: none; margin: 0; padding: 0 2px; color: var(--text-2); font-size: 12px; line-height: 18px; white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word; max-height: 90px; overflow-y: auto; }
@media (max-width: 767px) { .group-cred-dock { width: calc(100% - 16px); margin: 0 8px 6px; } }
.town-stage-wrap { position: relative; display: flex; flex-direction: column; flex: 1; min-width: 0; min-height: 0; overflow: hidden; }
.town-banner { position: absolute; top: 56px; left: 50%; z-index: 44; transform: translateX(-50%); display: inline-flex; align-items: center; gap: 8px; padding: 6px 14px; border: 1px solid rgba(15, 23, 42, 0.1); border-radius: 999px; font-size: 12px; font-weight: 600; box-shadow: 0 8px 24px rgba(15, 23, 42, 0.14); backdrop-filter: blur(12px) saturate(140%); }
.town-banner.error { background: rgba(254, 242, 242, 0.94); color: #b91c1c; border-color: rgba(220, 38, 38, 0.34); }
.town-banner.notice { background: rgba(255, 255, 255, 0.9); color: #15181e; }
[data-town-theme="dark"] .town-banner.notice { background: rgba(18, 24, 41, 0.9); color: #eef2ff; border-color: rgba(148, 174, 240, 0.2); box-shadow: 0 10px 30px rgba(2, 5, 14, 0.52); }
.town-enter-btn { border-color: rgba(40, 96, 225, 0.3) !important; background: var(--accent-soft) !important; color: var(--accent-text) !important; font-weight: 600; }
[data-town-theme="dark"] .town-enter-btn { border-color: rgba(122, 162, 255, 0.36) !important; background: rgba(122, 162, 255, 0.16) !important; color: #c7d9ff !important; }
.group-body.town-overlay-host { flex: 0; min-height: 0; }
.group-panel.over-town { position: absolute; top: 0; right: 0; bottom: 0; z-index: 52; box-shadow: -12px 0 36px rgba(15, 23, 42, 0.22); }
.town-task-backdrop { position: fixed; inset: 0; z-index: 64; display: grid; place-items: center; padding: 18px; background: rgba(15, 23, 42, 0.36); backdrop-filter: blur(10px); }
.town-task-backdrop[data-town-theme="dark"] { background: rgba(5, 8, 18, 0.64); }
.town-task-modal { display: flex; flex-direction: column; width: min(880px, 100%); max-height: min(88vh, 790px); overflow: hidden; border: 1px solid rgba(15, 23, 42, 0.1); border-radius: 18px; background: var(--surface); color: var(--text); box-shadow: 0 24px 68px rgba(15, 23, 42, 0.2), 0 4px 16px rgba(15, 23, 42, 0.06); }
.town-task-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 12px 16px; border-bottom: 1px solid rgba(15, 23, 42, 0.08); background: rgba(248, 250, 252, 0.92); color: #15181e; }
[data-town-theme="dark"] .town-task-modal { border-color: rgba(148, 174, 240, 0.18); box-shadow: 0 28px 72px rgba(2, 5, 14, 0.68); }
[data-town-theme="dark"] .town-task-head { background: rgba(15, 20, 36, 0.94); color: #eef2ff; border-bottom-color: rgba(148, 174, 240, 0.14); }
.town-task-title { display: flex; align-items: center; gap: 8px; flex: 1; min-width: 0; }
.town-task-title h3 { margin: 0; font-size: 14.5px; font-weight: 800; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.town-task-back-btn { flex: none; display: inline-flex; align-items: center; gap: 4px; padding: 0 10px 0 6px; border: 1px solid rgba(15, 23, 42, 0.12); border-radius: 999px; background: rgba(255, 255, 255, 0.86); color: #1f2937; font-size: 12.5px; font-weight: 600; white-space: nowrap; }
.town-task-back-btn:hover { border-color: rgba(40, 96, 225, 0.35); background: #ffffff; color: #1c4cbc; }
[data-town-theme="dark"] .town-task-back-btn { border-color: rgba(148, 174, 240, 0.22); background: rgba(30, 41, 66, 0.85); color: #e2e8f0; }
[data-town-theme="dark"] .town-task-back-btn:hover { border-color: rgba(122, 162, 255, 0.48); background: rgba(40, 56, 90, 0.95); color: #ffffff; }
.town-task-head-actions { display: flex; align-items: center; gap: 6px; flex: none; }
.town-task-body { flex: 1; min-height: 0; overflow-y: auto; display: flex; flex-direction: column; }
.town-task-loading { padding: 36px; text-align: center; color: var(--muted); font-size: 13px; }
.group-workspace :deep(.page-header .actions button.active) { border-color: color-mix(in srgb, var(--accent) 55%, var(--border-strong)); background: var(--accent-soft); color: var(--accent-text); }
.group-workspace :deep(.page-header .actions button.active:hover:not(:disabled)) { border-color: var(--accent); background: color-mix(in srgb, var(--accent-soft) 78%, var(--accent) 22%); color: var(--accent-text); }
.header-avatar { display: inline-grid; width: 24px; height: 24px; border-radius: 6px; overflow: hidden; }
.group-body { display: flex; flex: 1; min-height: 0; }
.group-chat { position: relative; display: flex; flex-direction: column; flex: 1; min-width: 0; min-height: 0; background: var(--chat-surface, var(--surface)); }
.group-chat.with-work .chat-column { padding: 14px 18px 8px; }
.group-chat.with-work .chat-composer { width: calc(100% - 28px); margin: 0 auto 10px; }
.group-chat.with-work .replying-bar { width: calc(100% - 28px); }
.group-chat.collapsed { display: none; }
.group-chat-tabs { display: flex; flex: none; align-items: center; gap: 6px; padding: 6px 12px; border-bottom: 1px solid var(--border); }
.group-chat-tabs button { min-height: 28px; padding: 0 8px; border-color: transparent; background: transparent; font-size: 12px; }
.group-chat-tabs button[aria-pressed="true"] { background: var(--accent-soft); color: var(--accent-text); }
.bot-tab { display: inline-flex; align-items: center; gap: 6px; min-width: 0; max-width: 24rem; }
.bot-tab-avatar { display: inline-grid; flex: none; width: 18px; height: 18px; border-radius: 5px; overflow: hidden; }
.bot-tab-close { margin-left: auto; color: var(--muted); }
.bot-command-pill { display: flex; align-items: center; gap: 6px; margin: 0 2px 4px; padding: 3px 6px 3px 8px; border-radius: 8px; background: var(--accent-soft); color: var(--accent-text); font-size: 11px; }
.bot-command-badge { font-weight: 700; white-space: nowrap; }
.bot-command-tip { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--muted); }
.topic-tab { justify-content: start; min-width: 0; max-width: 42rem; }
.topic-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 400; }
.chat-stage { position: relative; display: flex; flex-direction: column; flex: 1; min-height: 0; min-width: 0; }
.chat-scroll { flex: 1; min-height: 0; overflow-x: hidden; overflow-y: auto; overflow-anchor: none; scrollbar-width: thin; }
.chat-column { max-width: 820px; margin: 0 auto; padding: 16px 24px 8px; }
.chat-list { display: block; }
.chat-list > .chat-row:first-child :deep(.chat-message.continued) { margin-top: 0; }
.chat-row { display: block; }
.virtual-spacer { width: 100%; pointer-events: none; }
.older-messages { display: flex; justify-content: center; margin-bottom: 12px; }
.group-bulletin { display: flex; gap: 8px; margin: 0 0 16px; padding: 10px 12px; border-radius: var(--r-md); background: var(--surface-2); color: var(--text-2); font-size: 12px; }
.group-bulletin p { white-space: pre-wrap; margin: 2px 0 0; }
.group-notice { margin: 0 auto 14px; max-width: 80%; color: var(--muted); font-size: 11px; text-align: center; }
.jump-bottom-btn { position: absolute; left: 50%; bottom: 12px; z-index: 12; transform: translateX(-50%); display: inline-flex; align-items: center; gap: 5px; min-height: 30px; padding: 0 13px; border: 1px solid var(--border-light, var(--border-strong)); border-radius: 999px; background: var(--bg-float, var(--surface)); color: var(--accent-text); box-shadow: var(--sh-lg); font-size: 12px; font-weight: 500; animation: rise-in .15s ease; }
.jump-bottom-btn:hover:not(:disabled) { border-color: var(--accent); background: var(--accent-softer); color: var(--accent); }
.drop-overlay { position: absolute; inset: 8px; z-index: 25; display: grid; place-items: center; border: 2px dashed var(--accent); border-radius: var(--r-lg); background: color-mix(in srgb, var(--accent-soft) 72%, transparent); pointer-events: none; }
.drop-overlay-card { display: inline-flex; align-items: center; gap: 8px; padding: 10px 16px; border-radius: var(--r-md); background: var(--bg-float, var(--surface)); color: var(--accent-text); box-shadow: var(--sh-sm); font-size: 13px; font-weight: 600; }
.replying-bar { display: flex; align-items: center; gap: 8px; flex: none; width: calc(100% - 48px); max-width: 772px; margin: 0 auto 6px; padding: 5px 10px; border: 1px solid var(--border); border-radius: 10px; background: var(--surface-2); color: var(--text-2); font-size: 12px; }
.replying-text { flex: 1; min-width: 0; }
.replying-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; flex: none; }
.stop-bar-btn { min-height: 24px; padding: 0 8px; font-size: 11.5px; }
.chat-typing { display: flex; align-items: flex-start; gap: var(--chat-gap); margin: 0 0 16px; }
.chat-typing .chat-avatar { display: grid; place-items: center; flex: none; width: var(--chat-avatar); height: var(--chat-avatar); border-radius: 12px; background: var(--accent-soft); }
.chat-typing .chat-content { display: grid; gap: 4px; min-width: 0; max-width: min(100% - var(--chat-avatar) - var(--chat-gap), 76%, 580px); }
.chat-typing .chat-heading { display: flex; align-items: center; gap: 8px; min-height: 20px; color: var(--muted); font-size: 11px; }
.chat-typing .chat-heading strong { color: var(--text-2); font-size: 12px; font-weight: 600; }
.chat-typing .chat-bubble { justify-self: start; padding: 9px 13px; border-radius: 4px 14px 14px 14px; background: var(--assistant-bubble-bg, var(--surface-2)); box-shadow: var(--assistant-bubble-shadow, none); }
.stop-reply { min-height: 22px; padding: 0 6px; color: var(--danger); font-size: 11px; }
.typing-dots { display: flex; align-items: center; gap: 4px; height: 23px; }
.typing-dots i { width: 6px; height: 6px; border-radius: 50%; background: var(--muted); animation: typing 1.2s ease-in-out infinite; }
.typing-dots i:nth-child(2) { animation-delay: .15s; }
.typing-dots i:nth-child(3) { animation-delay: .3s; }
@media (prefers-reduced-motion: reduce) { .typing-dots i { animation: none; opacity: .7; } }
@keyframes typing { 0%, 60%, 100% { opacity: .3; transform: translateY(0); } 30% { opacity: 1; transform: translateY(-2px); } }
.readonly-note { display: flex; align-items: center; justify-content: center; gap: 6px; padding: 12px; border-top: 1px solid var(--border); color: var(--muted); font-size: 12px; }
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
.composer-input :deep(textarea) { min-height: 36px; padding: 8px 6px; border: 0; background: transparent; box-shadow: none; resize: none; font-size: 14px; line-height: 1.45; }
.composer-input :deep(textarea:focus), .composer-input :deep(textarea:focus-visible) { box-shadow: none; outline: none; }
.send { width: 36px; min-height: 36px; padding: 0; border-radius: 10px; }
.attach { width: 36px; min-height: 36px; color: var(--muted); }
.attachments { display: flex; flex-wrap: wrap; gap: 6px; padding: 2px 4px 6px; }
.attachment-chip { display: inline-flex; align-items: center; gap: 5px; max-width: 220px; min-height: 28px; padding: 2px 4px 2px 6px; border: 1px solid var(--border); border-radius: 8px; background: var(--surface-2); font-size: 11.5px; color: var(--text-2); }
.attachment-chip.has-thumb { padding-left: 3px; }
.attach-thumb-btn { display: inline-flex; flex: none; padding: 0; min-height: 0; border: 0; border-radius: 5px; overflow: hidden; background: transparent; cursor: zoom-in; }
.attach-thumb { display: block; width: 26px; height: 26px; object-fit: cover; border-radius: 5px; }
.attach-file-icon { display: inline-flex; flex: none; color: var(--muted); }
.attach-name { min-width: 0; max-width: 140px; }
.attach-remove { display: inline-flex; align-items: center; justify-content: center; flex: none; width: 20px; min-height: 20px; padding: 0; border: 0; border-radius: 5px; background: transparent; color: var(--muted); }
.attach-remove:hover:not(:disabled) { background: var(--surface-3); color: var(--danger); }
.composer-hint { padding: 0 8px; color: var(--faint); font-size: 11px; }
.group-panel-backdrop { display: none; }
.group-panel { display: grid; grid-template-columns: minmax(0, 1fr); align-content: start; gap: 18px; flex: none; width: min(440px, 92vw); padding: 16px; overflow-x: hidden; overflow-y: auto; border-left: 1px solid var(--border); background: var(--panel-veil, var(--surface)); }
.group-panel > section { min-width: 0; }
.panel-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: -8px; min-width: 0; }
.panel-head h3 { margin: 0; font-size: 14px; }
.group-panel section > h3 { margin: 0 0 8px; font-size: 13px; }
.dirty-tag { margin-right: auto; color: var(--warn); font-size: 11px; }
.manual-only { display: grid; gap: 6px; border: 1px solid var(--border); border-radius: var(--r-md); min-width: 0; }
.manual-only label { display: flex; align-items: center; gap: 6px; overflow-wrap: anywhere; }
.manual-only input { width: auto; }
.bulletin-text { white-space: pre-wrap; color: var(--text-2); font-size: 12px; }
.member-list { display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px; margin: 0; padding: 0; list-style: none; }
.member-list li { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 8px; min-height: 34px; min-width: 0; }
.member-avatar { display: grid; flex: none; width: 26px; height: 26px; overflow: hidden; border-radius: 8px; background: var(--accent-soft); font-size: 12px; }
.member-name { display: flex; align-items: center; justify-content: flex-start; gap: 6px; flex: 1 1 120px; min-width: 0; padding: 0; border: 0; background: none; color: var(--text); font-size: 13px; font-weight: 500; text-align: left; }
.member-label { min-width: 0; }
.member-name small { flex: none; color: var(--muted); font-size: 11px; font-weight: 400; white-space: nowrap; }
.member-name small.role-admin { color: var(--accent-text); font-weight: 500; }
.member-row-actions { display: inline-flex; align-items: center; gap: 4px; flex: none; margin-left: auto; }
.member-admin-btn { flex: none; gap: 3px; height: 24px; padding: 0 7px; font-size: 11px; white-space: nowrap; }
.member-admin-btn.active { color: var(--accent-text); background: var(--accent-soft); }
.member-cap-btn { flex: none; gap: 3px; height: 24px; padding: 0 7px; font-size: 11px; white-space: nowrap; }
.member-collab-btn { flex: none; gap: 3px; height: 24px; padding: 0 7px; font-size: 11px; white-space: nowrap; color: var(--muted); }
.member-collab-btn.active { color: var(--accent-text); background: var(--accent-soft); }
.group-cap-backdrop { z-index: 68; }
.group-cap-modal { width: min(960px, 100%); }
.group-cap-body { padding: 0; }
.group-cap-body :deep(.capabilities) { padding: 16px 20px 24px; }
.cap-modal-avatar { display: inline-grid; flex: none; width: 24px; height: 24px; overflow: hidden; border-radius: 7px; background: var(--accent-soft); }
button.member-name { cursor: pointer; }
button.member-name:hover { text-decoration: underline; }
.invite-box { margin-top: 8px; }
.invite-checklist { display: grid; gap: 8px; }
.invite-options { display: grid; gap: 5px; max-height: 150px; overflow-y: auto; }
.invite-options .check { font-size: 12.5px; }
.panel-actions { display: flex; gap: 8px; flex-wrap: wrap; }
.danger-text { color: var(--danger); }
fieldset { display: grid; gap: 4px; min-width: 0; margin: 0; padding: 8px 10px; border: 1px solid var(--border); border-radius: var(--r-md); }
legend { padding: 0 4px; color: var(--text-2); font-size: 12px; }
@media (min-width: 1100px) {
  .group-body:has(.group-panel) > :deep(.group-work:not(.fullscreen)) { max-width: calc(100% - 620px); }
}
@media (max-width: 1099px) {
  .group-panel { position: absolute; z-index: 20; top: 52px; right: 0; bottom: 0; box-shadow: var(--sh-lg, 0 8px 30px rgba(0,0,0,.15)); }
  .group-workspace { position: relative; }
}
@media (max-width: 767px) {
  .town-banner { top: calc(max(8px, env(safe-area-inset-top, 0px)) + 96px); max-width: calc(100vw - 24px); }
  .chat-column { padding: 12px 12px 4px; }
  .replying-bar { width: calc(100% - 16px); margin: 0 8px 6px; }
  .chat-composer { width: calc(100% - 16px); margin: 0 8px max(8px, env(safe-area-inset-bottom, 0px)); border-radius: 12px; }
  .composer-input :deep(textarea) { font-size: 16px; }
  .attach, .send { width: 40px; min-height: 40px; }
  .composer-hint { display: none; }
  .group-panel-backdrop {
    display: block;
    position: fixed;
    inset: 0;
    z-index: 51;
    background: rgba(15, 23, 42, 0.36);
    backdrop-filter: blur(2px);
    animation: fade-in .15s ease;
  }
  [data-town-theme="dark"] .group-panel-backdrop {
    background: rgba(4, 7, 16, 0.56);
  }
  .group-panel {
    position: fixed;
    top: var(--app-top, 0px);
    right: 0;
    bottom: 0;
    z-index: 52;
    width: min(400px, 94vw);
    padding-top: max(16px, env(safe-area-inset-top, 0px));
    padding-right: max(16px, env(safe-area-inset-right, 0px));
    padding-bottom: max(16px, env(safe-area-inset-bottom, 0px));
  }
  .town-task-backdrop {
    padding: 0;
  }
  .town-task-modal {
    width: 100%;
    height: var(--app-height, 100dvh);
    max-height: var(--app-height, 100dvh);
    border: 0;
    border-radius: 0;
  }
  .town-task-head {
    padding-top: max(12px, env(safe-area-inset-top, 0px));
    padding-left: max(14px, env(safe-area-inset-left, 0px));
    padding-right: max(14px, env(safe-area-inset-right, 0px));
  }
  .town-task-body {
    padding-bottom: env(safe-area-inset-bottom, 0px);
  }
}
@media (pointer: coarse) {
  .panel-head .icon.sm,
  .town-task-head .icon.sm {
    width: 40px;
    min-width: 40px;
    min-height: 40px;
  }
  .town-task-back-btn {
    min-height: 38px;
    padding: 0 12px 0 8px;
  }
}
</style>
