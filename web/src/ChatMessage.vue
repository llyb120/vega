<script setup vapor>
import { displayDeliveryReviewLabel, displayDeliveryReviewReason } from "../../shared/delivery-review-mode";
import { displayDeliveryVersionStatusLabel } from "../../shared/delivery-version-history";
import ChatDeliveryGaps from "./ChatDeliveryGaps.vue";
import { hostDeliveryIssues } from "./host-coverage-display.js";
import { ordinaryDeliveryBody, deliveryMarkerHeading, modelDeliveryTail } from "../../shared/delivery-receipt-marker";
import { finalChatNoticeBody } from "../../shared/chat-version-cards";
import { availableChatStickerImage } from "../../shared/employee-stickers";
import { stepOutputTitle } from "../../shared/step-output.js";
import MessageText from "./MessageText.vue";
import ReportReading from "./ReportReading.vue";
import { fileVerificationAssets,versionVerificationAssets,verificationAnchored } from "./verification-media.js";
import UserMessage from "./UserMessage.vue";
import EmployeeAvatar from "./EmployeeAvatar.vue";
import UserAvatar from "./UserAvatar.vue";
import Icon from "./Icon.vue";
import MoodWeather from "./MoodWeather.vue";
import FileCard from "./FileCard.vue";
import PreviewCard from "./PreviewCard.vue";
import DraftReportActions from "./DraftReportActions.vue";
import StepOutput from "./StepOutput.vue";
import ArtifactAnnotations from "./ArtifactAnnotations.vue";
import TaskAssistCard from "./TaskAssistCard.vue";
import { inlineTaskAssist } from "../../shared/task-assist";
import { DELIVERY } from "../../shared/artifact-annotations";
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { deliveryReviewLabel, deliveryReviewReasonText, isPendingDeliveryReview } from "../../shared/delivery-review-mode";
import { taskDisplayStatus, taskLabel, taskTone, shortTime } from "./task-status";
import { cleanTaskTitle, taskDisplayTitle } from "./conversation";
import { chainEdgeLabel } from "../../shared/task-chain";
import PressMention from "./PressMention.vue";
import { canPreviewHtml, deliveryVersionPath, publicationTaskPath, exportTitleOf } from "./export-meta.js";
import { previewHtml,submitHtmlPreviewForm } from "./html-preview.js";
import { readFrozenVersion,captureFrozenAppendix,captureFreshFrozenAppendix,frozenVersionDocument,matchesAcceptedPublication } from "./version-export.js";
import { taskExportMarkdown } from "./task-result-format.js";
import { exportResult } from "./export-result.js";
import { formatChunkLoadError } from "./chunk-recovery.js";
import { openImageFromEvent } from "./image-lightbox.js";
import { filesArchiveBase } from "./markdown.js";
import { quoteOf, chatReceiptText } from "../../shared/chat-quote";
import {
  deliveryVersionKindLabel,
  deliveryVersionStatusLabel,
  deliveryVersionStatusTone,
  displayDeliveryVersionBody,
  entriesFromMessage,
  formatDeliveryVersionHeading,
  isHistoryDeliveryVersionMessage,
  isFinalDeliveryVersionStatus,
} from "../../shared/delivery-version-history";
const props = defineProps({
  message: Object,
  name: String,
  avatar: String,
  avatars: Object,
  employeeId: String,
  groupId: String,
  taskStatus: Object,
  tasks: Array,
  taskById: Object,
  hiddenTaskIds: Set,
  hideStepOutput: Boolean,
  hideDeliveryVersions: Boolean,
  topicContext: Object,
  archiveTask: Object,
  loadStepOutput: Function,
  loadTask: Function,
  reportApi: Function,
  publicationApi: Function, // Read-only exact publication GET; never used by mutation actions.
  canAcceptInterim: Boolean,
  canAnswer: Boolean,
  quotable: Boolean,
  pendingGroupChoice: Boolean,
  rememberable: Boolean,
  rememberAction: Function,
  continued: Boolean,
  groupPos: String,
  viewerId: String,
  openAuthor: Boolean,
  mentionAuthor: Boolean,
  selfTint: Object,
  moodWeather: String,
  visibleBubbleCount: { type: Number, default: 0 },
});
const emit = defineEmits(["quote", "jump", "task", "retry", "remember", "author", "mention", "refill", "quick-action"]);
const naturalChoiceBusy=ref(false),naturalChoiceDone=ref(false),naturalChoiceError=ref("");
const naturalChoice=computed(()=>!props.groupId&&props.reportApi&&props.message?.rsiNaturalChoice?.owner===props.viewerId?props.message.rsiNaturalChoice:null);
watch(()=>naturalChoice.value?.id,()=>{naturalChoiceBusy.value=false;naturalChoiceDone.value=false;naturalChoiceError.value="";});
async function answerNaturalChoice(option){
 const choice=naturalChoice.value,employee=props.employeeId;
 if(!choice||choice.resolved||naturalChoiceBusy.value||naturalChoiceDone.value||!employee)return;
 naturalChoiceBusy.value=true;naturalChoiceError.value="";
 try{
  await props.reportApi("/employees/"+encodeURIComponent(employee)+"/rsi-control-choice","POST",{decision:choice.id,option:option.token});
  if(naturalChoice.value?.id===choice.id&&props.employeeId===employee)naturalChoiceDone.value=true;
 }catch(e){if(naturalChoice.value?.id===choice.id)naturalChoiceError.value=e?.message||"选择已变化，请重新说明。";}
 finally{if(naturalChoice.value?.id===choice.id)naturalChoiceBusy.value=false;}
}
// In a group, long-pressing an employee's avatar @mentions it in the composer (mentionAuthor); a tap still opens it.
const pressable = computed(() => props.mentionAuthor && sender.value.kind === "employee");
const cardEl = ref(null);
const exportEl = ref(null), exportOpen = ref(false), exporting = ref(false), exportError = ref("");
const copied = ref(false), rememberState = ref("idle");
let copyTimer = null, rememberTimer = null;

function lookupAvatar(id, fallback = "") {
  if (id && props.avatars) {
    const resolved = props.avatars instanceof Map ? props.avatars.get(id) : props.avatars[id];
    if (resolved) return resolved;
  }
  return fallback || "";
}

// Task links show the employee's live task status (the copy stored in the message is a snapshot from when it was written).
// In a group every message carries its author (a user or an employee, avatar filled in by avatars Map or the author snapshot);
// only the viewer's own messages sit on the right. A private chat has no authors: user messages are mine, the rest the employee's.
const archiveRow = computed(() => props.message.archiveRow);
const failedStickerSources = ref([]);
const stickerIdentity = computed(() => JSON.stringify([props.employeeId, props.message.origin, props.message.seq, props.message.at, props.message.sticker?.role, props.message.sticker?.kind, props.message.sticker?.variant]));
watch(stickerIdentity, () => { failedStickerSources.value = []; });
const sticker = computed(() => {
  const m = props.message;
  if (props.groupId || m.role !== "assistant" || m.error || !m.sticker) return;
  return availableChatStickerImage(m.sticker, failedStickerSources.value);
});
function onStickerError(event) {
  const src = event.currentTarget?.getAttribute("src");
  if (event.currentTarget?.dataset.stickerMessage === stickerIdentity.value && src && src === sticker.value?.src && !failedStickerSources.value.includes(src)) {
    failedStickerSources.value = [...failedStickerSources.value, src];
  }
}
const mine = computed(() => props.message.role === "user" && (!props.message.author || props.message.author.id === props.viewerId));
const source = computed(() => props.quotable && currentVersionVisible.value && quoteOf(props.message));
const replyLabel = computed(() => props.message.author ? "回复" : "引用");
const quoteName = computed(() => props.message.quote?.author?.name || (props.message.quote?.role === "user" ? "我" : props.name));
// Earlier step outputs were saved inside the chat body; present them as cards without rewriting history.
const legacyOutput = computed(() => {
  const prefix = "**步骤产物（任务未完成）**\n\n", text = String(props.message.text || "");
  if (props.message.stepOutput !== true || !text.startsWith(prefix)) return;
  const rest = text.slice(prefix.length), split = rest.indexOf("\n\n");
  return { label: split < 0 ? "历史步骤产物" : rest.slice(0, split), text: split < 0 ? rest : rest.slice(split + 2) };
});
const loadedStep = ref(null), stepLoading = ref(false), stepError = ref("");
const stepOutput = computed(() => loadedStep.value || (typeof props.message.stepOutput === "object" ? props.message.stepOutput : legacyOutput.value));
const receipt = computed(() => {
  const m = props.message;
  if (!(m.delivery || m.archiveRow?.delivery) || m.role !== "assistant" || m.displayText || m.deliveryQuality) return null;
  const match = /^\*\*(已交付|部分交付)\*\*\r?\n\r?\n/.exec(m.text || "");
  if (!match) return null;
  return { label: match[1], partial: match[1] === "部分交付", body: chatReceiptText(m).slice(match[0].length) };
});
// A finished task may only cover part of the request. Keep live status changes
// (including deletion) but don't label an accepted partial result as complete.
const deliveryLabel = (id, status) => {
  const task = taskInfoOf(id);
  if (status !== "done" || props.message.tasks?.[0]?.id !== id ||
      !(props.message.delivery || props.message.archiveRow?.delivery) ||
      !(props.message.deliveryQuality || receipt.value || props.message.deliveryVersion)) return taskLabel(task?.status === status ? task : status);
  const partial = props.message.deliveryQuality === "partial" || receipt.value?.partial;
  const review = props.message.deliveryReviewStatus || props.message.deliveryVersion?.status;
  if (["skipped_by_setting", "skipped_low_risk"].includes(review)) return (partial ? "部分交付" : "已交付") + "·未复核";
  if (["host_checked", "host_partial"].includes(review)) return partial || review === "host_partial" ? "部分交付" : "已交付";
  if (review === "program_validated") return (partial ? "部分交付" : "已交付") + "·程序校验";
  return partial ? "部分交付" : taskLabel(status);
};
const groupChoice = computed(() => {
  const m = props.message, choice = m.groupChoice;
  if (props.pendingGroupChoice && props.groupId && props.quotable && source.value && props.viewerId &&
      m.groupEvent === "reply" && m.role === "assistant" && choice?.requesterId === props.viewerId &&
      choice.options?.length) return choice;
});
const bodyText = computed(() => {
  if (legacyOutput.value) return "步骤产物已保存。";
  const m = props.message;
  let text = receipt.value?.body ?? chatReceiptText(m);
  // The host's private presentation marker is redundant in a receipt. Strip
  // only the exact host-marked chat suffix; authored report wording remains.
  if (!m.displayText && ["host_checked","host_partial"].includes(m.deliveryReviewStatus)) {
    const stripped = modelDeliveryTail(m);
    if (stripped !== m && text === m.text) text = stripped.text;
  }
  if (groupChoice.value && text === m.text) return text.slice(0, groupChoice.value.bodyEnd).trim();
  // The live card already carries this exact status. Keep the stored marker
  // for exports, other clients and bubbles shown without their task card.
  if (m.taskNoticeId && m.deliveryQuality && !m.displayText && footerTasks.value.length === 1 &&
      statusOf(footerTasks.value[0]) === "done") {
    const heading = ["host_checked","host_partial"].includes(m.deliveryReviewStatus)
      ? deliveryMarkerHeading(m.deliveryQuality, m.deliveryReviewStatus)
      : (m.deliveryQuality === "partial" ? "部分交付" : "已交付") + (m.deliveryReviewStatus === "skipped_by_setting" ? "·未复核" : "");
    const marker = "\n\n**" + heading + "**";
    if (text === marker.trim()) text = "";
    else if (text?.endsWith(marker)) text = text.slice(0, -marker.length);
  }
  return ordinaryDeliveryBody(m,text);
});
const ordinaryTailHidden = computed(() => ordinaryDeliveryBody(props.message, chatReceiptText(props.message)) !== chatReceiptText(props.message));
const replyExpanded = ref(false);
const longDeliveryReceipt = computed(() => {
  const m = props.message;
  return m.role === "assistant" && !!m.delivery && (m.conclusion === "success" || !!m.deliveryQuality) && !m.error && !m.streaming;
});
function splitReceiptBody(text, terminalReceipt) {
  const body = String(text || "");
  const action = terminalReceipt ? body.indexOf("\n\n**下一步**：") : -1;
  // Keep the host's canonical next action (and following caveats) visible.
  // The full original stays in bodyText/activeVersionBody for copy and history.
  return action > 0 && body.length > 800
    ? { lead: body.slice(0, action), tail: body.slice(action + 2) }
    : { lead: body, tail: "" };
}
const receiptParts = computed(() => splitReceiptBody(bodyText.value, longDeliveryReceipt.value));
const longReply = computed(() => {
  const m = props.message;
  return m.role === "assistant" && (longDeliveryReceipt.value || !m.delivery && !m.deliveryVersion) && !m.error && !m.streaming &&
    !legacyOutput.value && receiptParts.value.lead.length > 800;
});
const versionCard = computed(() => props.message.chatVersionCard);
const isHistoryVersionCard = computed(() => Boolean(versionCard.value) || isHistoryDeliveryVersionMessage(props.message));
const versionEntries = computed(() => versionCard.value?.entries || (isHistoryVersionCard.value ? entriesFromMessage(props.message) : []));
const selectedVersionId = ref("");
watch(() => [props.message?.seq, props.message?.clientMessageId], () => { replyExpanded.value = false; });
watch(() => `${props.message?.seq ?? ""}\0${props.message?.clientMessageId ?? ""}`, () => { selectedVersionId.value = ""; });
const activeVersionIndex = computed(() => {
  const list = versionEntries.value;
  if (!list.length) return -1;
  if (selectedVersionId.value) {
    const idx = list.findIndex((entry) => entry.id === selectedVersionId.value);
    if (idx >= 0) return idx;
  }
  return list.length - 1;
});
const activeVersion = computed(() => (activeVersionIndex.value >= 0 ? versionEntries.value[activeVersionIndex.value] : null));
const currentVersionVisible = computed(() => !versionCard.value ||
  (activeVersion.value?.id === versionCard.value.latestId && !props.message.chatVersionPeerOnly));
const requirementCard = computed(() => versionCard.value?.kind === "requirement");
const historicalMedia = computed(() => currentVersionVisible.value ? null : activeVersion.value?.media);
const activeVersionSettled = computed(() => Boolean(activeVersion.value?.settled || props.message.deliveryVersionSettled));
const activeVersionKind = computed(() => requirementCard.value ? "需求理解" : (activeVersion.value ? deliveryVersionKindLabel(activeVersion.value.number, activeVersion.value.status) : ""));
const activeReviewSettled = computed(() => !versionCard.value && activeVersionSettled.value);
const pendingReviewCard = computed(() => !requirementCard.value && activeVersion.value?.status === "reviewing" && !activeReviewSettled.value &&
  ((currentVersionVisible.value && props.message.deliveryVersion?.id === activeVersion.value.id && props.message.deliveryReviewStatus === "pending_review") ||
    activeVersion.value.deliveryReviewReason?.includes("private_provisional")));
const activeVersionStatusText = computed(() => {
  const version = activeVersion.value;
  if (!version) return "";
  if(requirementCard.value) return currentVersionVisible.value ? "最新版" : "历史版本";
  if (pendingReviewCard.value) return displayDeliveryReviewLabel("pending_review");
  if (version.hostAcceptance?.kind === "host_gaps") return "待补证 · 原稿保留";
  if (version.hostAcceptance?.kind === "host_partial" || version.status === "host_partial")
    return version.status === "host_partial" ? "部分交付" : version.status === "accepted" ? "已接受部分交付" : "部分交付待确认";
  if (version.status === "host_checked") return "已交付";
  if (!activeReviewSettled.value && deliveryReviewReasonText(version.deliveryReviewReason)) {
    if (version.status === "gaps") return deliveryReviewLabel("review_gaps");
    if (version.status === "unavailable") return deliveryReviewLabel("review_unavailable");
  }
  return displayDeliveryVersionStatusLabel(version, activeReviewSettled.value);
});
const reviewState = computed(() => requirementCard.value ? undefined : isHistoryVersionCard.value
  ? pendingReviewCard.value ? "pending_review" : activeVersion.value?.status === "gaps" ? "review_gaps" : activeVersion.value?.status === "unavailable" ? "review_unavailable" : activeVersion.value?.status
  : props.message.deliveryReviewStatus || props.message.deliveryVersion?.status);
const reviewReason = computed(() => requirementCard.value ? "" : displayDeliveryReviewReason(isHistoryVersionCard.value
  ? activeVersion.value?.deliveryReviewReason || (pendingReviewCard.value && currentVersionVisible.value ? props.message.deliveryReviewReason : undefined)
  : props.message.deliveryVersion?.deliveryReviewReason || props.message.deliveryReviewReason));
const chatAcceptance = computed(() => {
  const m=props.message;
  if(m.role!=="assistant" || requirementCard.value || !(m.topicTaskId || m.tasks?.[0]?.id))return;
  const version=isHistoryVersionCard.value?activeVersion.value:m.deliveryVersion;
  if(!version?.id || !(isHistoryVersionCard.value || m.delivery || m.archiveRow?.delivery || m.progress))return;
  return version.hostAcceptance;
});
const chatIssues = computed(() => hostDeliveryIssues(chatAcceptance.value));
const activeVersionStatusTone = computed(() => requirementCard.value ? "info" : (activeVersion.value ? deliveryVersionStatusTone(activeVersion.value.status, activeReviewSettled.value) : "neutral"));
const activeVersionOriginalStatus = computed(() => (activeVersion.value ? deliveryVersionStatusLabel(activeVersion.value.status, false) : ""));
const activeVersionBody = computed(() => {
  const v=activeVersion.value;
  if(!v)return "";
  if(requirementCard.value)return String(v.text||"").replace(/^\*\*需求理解 · V\d+\*\*\s*/, "");
  if(v.manifestOnly)return "此版正文保存在交付历史中，可查看对应版本。";
  if(versionCard.value && isFinalDeliveryVersionStatus(v.status)) {
    // The version-card header already labels this receipt. Do not remove a
    // similarly named title from the actual report or double-strip history.
    return currentVersionVisible.value ? finalChatNoticeBody(bodyText.value,props.message.deliveryVersion) : v.text;
  }
  return displayDeliveryVersionBody(v.text, activeVersionSettled.value);
});
// Terminal notices now live inside the latest-position card. Preserve the
// ordinary receipt's long-summary/next-action UI on the selected exact version.
const terminalVersionReceipt = computed(() => Boolean(versionCard.value && activeVersion.value &&
  !activeVersion.value.manifestOnly && isFinalDeliveryVersionStatus(activeVersion.value.status)));
const versionReceiptParts = computed(() => splitReceiptBody(activeVersionBody.value, terminalVersionReceipt.value));
const longVersionReceipt = computed(() => terminalVersionReceipt.value && versionReceiptParts.value.lead.length > 800);
const versionExpanded = ref(false);
watch(() => activeVersion.value?.id, () => { versionExpanded.value = false; });
function selectVersionFromJump(event) {
  const seq=event.detail?.seq;
  if(!Number.isSafeInteger(seq))return;
  const entry=versionEntries.value.findLast(v=>v.seq===seq);
  if(entry)selectedVersionId.value=entry.id===versionEntries.value.at(-1)?.id?"":entry.id;
}


function stepVersion(delta) {
  const list = versionEntries.value;
  if (list.length <= 1) return;
  const cur = activeVersionIndex.value;
  const next = Math.max(0, Math.min(list.length - 1, cur + delta));
  if (next === cur) return;
  const el = cardEl.value;
  const scroller = el?.closest?.(".chat-scroll, .drawer-chat-scroll, .log-scroll") || null;
  const beforeTop = el ? el.getBoundingClientRect().top : null;
  const target = list[next];
  selectedVersionId.value = next === list.length - 1 ? "" : (target?.id || "");
  if (scroller && el && beforeTop !== null) {
    void nextTick(() => {
      if (!el.isConnected || !scroller.isConnected) return;
      const diff = el.getBoundingClientRect().top - beforeTop;
      if (Math.abs(diff) > 0.5) scroller.scrollTop = Math.max(0, scroller.scrollTop + diff);
    });
  }
}

const copyableText = computed(() => {
  if (isHistoryVersionCard.value && activeVersion.value) {
    const heading = requirementCard.value ? "**需求理解 · V"+activeVersion.value.number+"**" : "**" + formatDeliveryVersionHeading(activeVersion.value.number, activeVersion.value.status, activeVersionSettled.value) + "**";
    return [heading, activeVersionBody.value].filter(Boolean).join("\n\n").trim();
  }
  return String(props.message.delivery ? bodyText.value : props.message.displayText || props.message.text || "").trim();
});
const canRefill = computed(() => mine.value && props.quotable && Boolean(copyableText.value || props.message.images?.length || props.message.files?.length));
const sender = computed(() => props.message.author
  ? { kind: props.message.author.kind, id: props.message.author.id, name: props.message.author.name, avatar: lookupAvatar(props.message.author.id, props.message.author.avatar) }
  : { kind: "employee", id: props.employeeId, name: props.name, avatar: lookupAvatar(props.employeeId, props.avatar) });
const ownAuthorAvatar = computed(() => props.message.author ? lookupAvatar(props.message.author.id, props.message.author.avatar) : "");
// My own bubbles take the color of the employee I am talking to (the chat view passes it); their replies stay neutral.
const tint = computed(() => (mine.value && !props.message.error ? props.selfTint : undefined));
const statusOf = (task) => props.taskStatus?.[task.id] ?? (props.tasks ? "unavailable" : task.status);
const taskLinkUnavailable = status => status === "deleted" || status === "unavailable";
const displayStatusOf = (task) => {
  const raw = statusOf(task), info = taskInfoOf(task.id);
  return info?.status === raw ? taskDisplayStatus(info) : raw;
};
const taskInfoOf = (taskId) => {
  if (!taskId) return undefined;
  if (props.taskById) return typeof props.taskById.get === "function" ? props.taskById.get(taskId) : props.taskById[taskId];
  return (props.tasks || []).find((task) => task.id === taskId);
};
const attachedTasks = computed(() => (props.message.tasks || []).filter((task) => !props.hiddenTaskIds?.has(task.id)));
const topicStatus = computed(() => props.topicContext ? (props.taskStatus?.[props.topicContext.id] ?? props.topicContext.status) : "");
const topicDeleted = computed(() => topicStatus.value === "deleted");
const topicTitle = computed(() => cleanTaskTitle(props.topicContext?.title) || (topicDeleted.value ? "已删除的任务" : "关联任务"));
const showTopicHeader = computed(() => !!props.topicContext && !props.continued);
const promotedTopicTask = computed(() => showTopicHeader.value && attachedTasks.value.some((task) => task.id === props.topicContext.id));
const footerTasks = computed(() => promotedTopicTask.value ? attachedTasks.value.filter((task) => task.id !== props.topicContext.id) : attachedTasks.value);
const resolvedTaskMap = computed(() => {
  const map = new Map();
  for (const refItem of props.message.taskRefs || []) {
    if (refItem?.id && !map.has(refItem.id)) map.set(refItem.id, taskInfoOf(refItem.id));
  }
  for (const task of footerTasks.value) {
    if (task?.id && !map.has(task.id)) map.set(task.id, taskInfoOf(task.id));
  }
  return map;
});
const bubbleStyle = computed(() => {
  const topicColor = props.topicContext?.color && !props.message.error ? { "--topic-color": props.topicContext.color } : undefined;
  if (!tint.value && !topicColor) return undefined;
  return { ...tint.value, ...topicColor };
});
const groupPosClass = computed(() => (props.groupPos ? "pos-" + props.groupPos : ""));
const stepTask = computed(() => typeof props.message.stepOutput === "object" && !props.message.stepOutput?.legacy ? props.message.tasks?.[0] : undefined);
const canOpenStep = computed(() => !!stepTask.value && !taskLinkUnavailable(statusOf(stepTask.value)));
const showStepLink = computed(() => !props.hideStepOutput && !!stepOutput.value && (canOpenStep.value || (stepOutput.value.omitted && !loadedStep.value)));
const stepLinkLabel = computed(() => stepOutputTitle(stepOutput.value, stepOutput.value?.label || ""));
const versionLink = computed(() => {
  const message = props.message;
  const version = isHistoryVersionCard.value ? activeVersion.value : message.deliveryVersion;
  const taskId = message.tasks?.[0]?.id || message.topicTaskId;
  if (requirementCard.value || archiveRow.value && !props.reportApi || props.hideDeliveryVersions || message.role !== "assistant" || !version?.id || !taskId ||
      !Number.isSafeInteger(version.number) || version.number < 1 || taskLinkUnavailable(statusOf({ id: taskId }))) return null;
  return { taskId, versionId: version.id, number: version.number };
});
const quickActions = computed(() => {
  if (!currentVersionVisible.value || !props.quotable || props.message.role !== "assistant" || !Array.isArray(props.message.quickActions)) return [];
  return props.message.quickActions.filter((action) => action && typeof action.label === "string" && typeof action.command === "string" && action.label.trim() && action.command.trim());
});
const quickActionUsed = ref(false);
watch(() => [props.message?.seq, props.message?.clientMessageId], () => { quickActionUsed.value = false; });
function triggerQuickAction(action) {
  if (quickActionUsed.value) return;
  quickActionUsed.value = true;
  emit("quick-action", action);
}
const hasBubbleLinks = computed(() => versionLink.value || showStepLink.value || footerTasks.value.length > 0 || quickActions.value.length > 0);
const bubbleSegments = computed(() => {
  const m = props.message;
  if (
    props.groupId ||
    m.role !== "assistant" ||
    m.error ||
    m.delivery ||
    ordinaryTailHidden.value ||
    m.deliveryVersion ||
    isHistoryVersionCard.value ||
    legacyOutput.value ||
    receipt.value ||
    m.images?.length ||
    m.files?.length ||
    m.preview ||
    stepOutput.value ||
    hasBubbleLinks.value ||
    choiceTask.value ||
    naturalChoice.value ||
    canReviewDraft.value ||
    offered.value ||
    archiveRow.value?.tasks?.length ||
    !Array.isArray(m.bubbleParts) ||
    m.bubbleParts.length < 2 ||
    m.bubbleParts.length > 3
  ) {
    return null;
  }
  const clean = m.bubbleParts.map((part) => String(part || "").trim()).filter(Boolean);
  return clean.length >= 2 ? clean : null;
});
const shownBubbleSegments = computed(() => {
  const all = bubbleSegments.value;
  if (!all) return null;
  const limit = props.visibleBubbleCount > 0 ? Math.min(all.length, props.visibleBubbleCount) : all.length;
  return all.slice(0, limit);
});
const allBubblesShown = computed(() => {
  const all = bubbleSegments.value;
  if (!all || !shownBubbleSegments.value) return true;
  return shownBubbleSegments.value.length >= all.length;
});
function segmentPosClass(idx, total) {
  if (total <= 1) return "";
  if (idx === 0) return "seg-first";
  if (idx === total - 1) return "seg-last";
  return "seg-middle";
}
async function openStep() {
  if (canOpenStep.value) {
    const out = stepOutput.value;
    emit("task", stepTask.value.id, {
      view: "artifacts",
      ...(out?.step != null ? { step: out.step } : {}),
      ...(out?.label ? { label: out.label } : {}),
      ...(out?.revisionFamily&&{revisionFamily:out.revisionFamily}),
      ...(Number.isSafeInteger(out?.index) && out.index >= 0 ? { index: out.index } : {}),
      ...(Number.isSafeInteger(out?.at) && out.at > 0 ? { at: out.at } : {}),
    });
    return;
  }
  if (!props.loadStepOutput || stepLoading.value) return;
  stepLoading.value = true; stepError.value = "";
  try { loadedStep.value = await props.loadStepOutput(props.message.seq, props.message); }
  catch (error) {
    if (typeof props.message.stepOutput === "object" && !props.message.stepOutput.omitted) loadedStep.value = props.message.stepOutput;
    else stepError.value = error?.message || String(error);
  }
  finally { stepLoading.value = false; }
}
const loadedLinkedTask = ref(null);
const linkedTask = computed(() => {
  const id = props.message.tasks?.[0]?.id;
  const task = taskInfoOf(id);
  return task && !task.reportOmitted ? task : loadedLinkedTask.value?.id === id ? loadedLinkedTask.value : task;
});
// Bubble text stays brief; export always pulls the live task's full result, never the truncated delivery summary.
const exportMarkdown = computed(() => {
  const task = linkedTask.value;
  if (!task) return "";
  return taskExportMarkdown(task);
});
const linkedTaskId = computed(() => linkedTask.value?.id || props.message.tasks?.[0]?.id);
const linkedTaskSnapshot = computed(() => props.message.tasks?.[0]);
// Waiting/approval notices used the same delivery flag as actual reports. Never
// offer the task's future report on an earlier help bubble, even after it finishes.
const reportReceipt = computed(() => props.message.delivery && (
  !["waiting","approval","failed"].includes(linkedTaskSnapshot.value?.status) ||
  props.message.hasDeliverable || props.message.deliveryQuality || props.message.inlineReport || receipt.value));
const canLazyLoadExport = computed(() =>
  Boolean(
    props.message.delivery &&
    props.loadTask &&
    linkedTaskId.value &&
    linkedTaskSnapshot.value &&
    !taskLinkUnavailable(statusOf(linkedTaskSnapshot.value)),
  ),
);
const archiveTaskId = computed(() =>
  linkedTaskId.value ||
  props.message.topicTaskId ||
  (props.message.taskRefs?.length === 1 ? props.message.taskRefs[0]?.id : undefined) ||
  props.message.quote?.taskId ||
  props.topicContext?.id ||
  props.archiveTask?.id || archiveRow.value?.archiveTaskId || archiveRow.value?.tasks?.[0]?.id,
);
const archiveEmployeeId = computed(() => {
  const taskId = archiveTaskId.value;
  if (!taskId) return "";
  const resolved = taskInfoOf(taskId);
  if (resolved?.employeeId) return resolved.employeeId;
  if (props.topicContext?.id === taskId && props.topicContext?.employeeId) return props.topicContext.employeeId;
  if (props.archiveTask?.id === taskId && props.archiveTask?.employeeId) return props.archiveTask.employeeId;
  if (props.message.taskRefs?.length === 1 && props.message.taskRefs[0]?.id === taskId && props.message.taskRefs[0]?.employeeId) {
    return props.message.taskRefs[0].employeeId;
  }
  return (!props.message.author || props.message.author.kind === "employee") ? props.employeeId : "";
});
const archiveBase = computed(() => filesArchiveBase(archiveEmployeeId.value, archiveTaskId.value));
// Both the full-version reader and the quick HTML/PDF actions use one
// exact scoped GET. Cached display content is not an export authorization.
const selectedReportVersion=computed(()=>requirementCard.value?null:
  isHistoryVersionCard.value?activeVersion.value:props.message.deliveryVersion);
const versionDetail = ref(null), versionReadError = ref(""), versionReadBusy = ref(false);
let versionReadRequest,versionEpoch=0,pendingPreviewTab,appendixRequest;
function resetVersionRead() {
  versionEpoch++;
  pendingPreviewTab?.close();pendingPreviewTab=undefined;
  versionReadRequest?.controller.abort();
  versionReadRequest=undefined;
  appendixRequest?.abort();appendixRequest=undefined;
  versionDetail.value=null;
  versionReadError.value="";
  versionReadBusy.value=false;
  exportOpen.value=false;
  exportError.value="";
}
const exactVersionPath=computed(()=>versionLink.value && archiveEmployeeId.value && archiveTaskId.value===versionLink.value.taskId ?
  deliveryVersionPath({employeeId:archiveEmployeeId.value,taskId:versionLink.value.taskId,groupId:props.groupId},versionLink.value.versionId):"");
const canReadExactVersion=computed(()=>Boolean(props.reportApi && exactVersionPath.value && (!currentVersionVisible.value||archiveRow.value)));
const exactExportVersion=computed(()=>{
  const v=selectedReportVersion.value;
  if(!v?.id||!isFinalDeliveryVersionStatus(v.status)||versionLink.value?.versionId!==v.id||!exactVersionPath.value)return;
  const task=linkedTask.value;
  const records=(task?.deliveryVersions||[]).filter(r=>r.id===v.id);
  if(records.length>1)return;
  const live=records[0]?.hostAcceptance?.digest,recorded=v.hostAcceptance?.digest;
  if(live&&recorded&&live!==recorded)return;
  const digest=recorded||live;
  return {id:v.id,hostAcceptance:digest?{digest}:undefined};
});
watch([()=>selectedReportVersion.value?.id,()=>selectedReportVersion.value?.hostAcceptance?.digest,
  ()=>selectedReportVersion.value?.status,()=>exactExportVersion.value?.hostAcceptance?.digest,exactVersionPath,
  linkedTaskId,archiveEmployeeId,()=>props.groupId,()=>props.reportApi,()=>props.publicationApi,()=>props.loadTask,()=>props.employeeId,()=>props.viewerId,
  ()=>props.message.seq,currentVersionVisible,canReadExactVersion,()=>statusOf({id:archiveTaskId.value})],resetVersionRead,{flush:"sync"});
onBeforeUnmount(resetVersionRead);
// Missing IDs must not compare equal: ordinary task/step notices have no
// selected version or detail. Keep the exact-version body gated by its read path.
const showExactVersionDetail = computed(() => Boolean(canReadExactVersion.value && versionDetail.value &&
  selectedReportVersion.value && versionDetail.value.id === selectedReportVersion.value.id));
function readVersion(version,path=exactVersionPath.value,api=props.reportApi){
  if(versionReadRequest){
    if(versionReadRequest.api===api&&versionReadRequest.path===path&&versionReadRequest.id===version.id&&
      versionReadRequest.digest===version.hostAcceptance?.digest)return versionReadRequest.promise;
    throw Error("版本读取范围已变化，请重新打开报告。");
  }
  const controller=new AbortController(),epoch=versionEpoch;
  const request={controller,promise:null,api,path,id:version.id,digest:version.hostAcceptance?.digest};versionReadRequest=request;
  versionReadBusy.value=true;versionReadError.value="";
  request.promise=(async()=>{
    try{
      const d=await readFrozenVersion(api,path,version,controller.signal);
      if(epoch!==versionEpoch||path!==exactVersionPath.value||controller.signal.aborted)return;
      return d;
    }catch(error){
      if(epoch===versionEpoch&&!controller.signal.aborted){
        versionDetail.value=null;versionReadError.value=error?.message||"读取版本失败";throw error;
      }
    }finally{
      if(versionReadRequest===request){versionReadBusy.value=false;versionReadRequest=undefined;}
    }
  })();
  return request.promise;
}
async function readExactVersion(){
  if(!canReadExactVersion.value||versionReadBusy.value)return;
  if(versionDetail.value){versionDetail.value=null;return;}
  const epoch=versionEpoch;
  try{
    const d=await readVersion(exactExportVersion.value||selectedReportVersion.value);
    if(d&&epoch===versionEpoch&&canReadExactVersion.value)versionDetail.value=d;
  }catch{/* reader's scoped error is already displayed */}
}

// Verification movies follow the immutable selected version, never its neighboring
// family's latest files. A lost historical read capability must also remove
// a previously visible player; the playback route rechecks server authorization.
const videoScope=computed(()=>({employeeId:archiveEmployeeId.value,taskId:archiveTaskId.value,groupId:props.groupId}));
const historicalVideoAllowed=computed(()=>archiveRow.value
  ? canReadExactVersion.value&&!versionReadError.value
  : !versionCard.value||currentVersionVisible.value||(canReadExactVersion.value&&!versionReadError.value));
const historyVideoAssets=computed(()=>!requirementCard.value&&historicalVideoAllowed.value
  ? versionVerificationAssets(activeVersion.value,videoScope.value)
  : []);
const exactDetailVideoAssets=computed(()=>showExactVersionDetail.value
  ? versionVerificationAssets(activeVersion.value,videoScope.value,versionDetail.value.files)
  : []);
const bodyVideoAssets=computed(()=>props.message.deliveryVersion?.id
  ? versionVerificationAssets(props.message.deliveryVersion,videoScope.value)
  : fileVerificationAssets(props.message.files,archiveBase.value));
const displayedFiles=computed(()=>{
  const files=(currentVersionVisible.value?props.message.files:historicalMedia.value?.files)||[];
  if(!isHistoryVersionCard.value)return files;
  return files.flatMap(file=>{
    if(!file.verificationMedia)return [file];
    if(!historicalVideoAllowed.value)return [];
    // Even a movie attached outside the body uses its own version archive,
    // and must not resolve to an unselected version or a live capture URL.
    const bound=historyVideoAssets.value.find(a=>a.sourceUrl===file.verificationMedia.sourceUrl&&a.digest===file.verificationMedia.digest&&a.size===file.size);
    return bound?[{...file,url:bound.src.replace(/\?inline=1$/,"")}]:[{...file,verificationMedia:undefined}];
  });
});

const canExport = computed(() => currentVersionVisible.value && reportReceipt.value && (!!exactExportVersion.value || !!exportMarkdown.value || canLazyLoadExport.value));
const canPreview = computed(() => currentVersionVisible.value && reportReceipt.value && (!!exactExportVersion.value || canPreviewHtml(exportMarkdown.value) || (!exportMarkdown.value && canLazyLoadExport.value)));
const exportTitle = computed(() => exportTitleOf(linkedTask.value?.text || props.message.tasks?.[0]?.title));
// Delivery bubbles contain a short receipt. Fetch the full report and its current
// annotation version only when requested, including for historical messages.
const reportTask = ref(null), initialImage = ref(null);
const canReviewReport = computed(() => {
  const snapshot = linkedTaskSnapshot.value;
  return currentVersionVisible.value && props.reportApi && props.employeeId && props.message.delivery && snapshot?.id &&
    (snapshot.status === "done" || receipt.value) && statusOf(snapshot) === "done";
});
// Use the live task for the labels and the bound reply. Earlier messages
// for the same task must never pick up a later question's buttons.
const answering = ref(false), answeredNotice = ref(""), choiceError = ref("");
const choiceTask = computed(() => {
  const m = props.message;
  if (!currentVersionVisible.value || archiveRow.value || (isHistoryVersionCard.value && !requirementCard.value && (activeVersionSettled.value || activeVersion.value?.seq !== m.seq)) || !m.taskNoticeId || !props.reportApi || !props.employeeId || m.role !== "assistant" ||
      answeredNotice.value === m.taskNoticeId || linkedTaskSnapshot.value?.status !== "waiting") return;
  const t = taskInfoOf(linkedTaskId.value);
  if (!inlineTaskAssist(t) || !(props.groupId ? t.canApprove : props.canAnswer) ||
      t.canApprove === false || t.canControl === false ||
      (props.groupId && t.employeeId !== props.employeeId) ||
      t.waitingNoticeId !== m.taskNoticeId) return;
  return t;
});
async function answerChoice(payload) {
  const task = choiceTask.value, notice = props.message.taskNoticeId;
  if (answering.value || !task) return;
  answering.value = true;
  choiceError.value = "";
  try {
    await props.reportApi(reportPath(task.id, true), "POST", { id: task.id, action: "answer", ...payload });
    answeredNotice.value = notice;
  } catch (error) {
    if (props.message.taskNoticeId === notice) choiceError.value = error?.message || "未能提交选择，请查看最新任务状态。";
  } finally { answering.value = false; }
}
watch(() => props.message.taskNoticeId, () => { choiceError.value = ""; });
const acceptingInterim = ref(false), acceptedVersion = ref(""), interimError = ref("");
const activeInterimVersion = computed(() => (isHistoryVersionCard.value ? activeVersion.value?.interimVersion : props.message.interimVersion));
const canReviewDraft = computed(() => {
  const t = linkedTask.value;
  if (!currentVersionVisible.value || !t?.unverifiedDraftVersion || isPendingDeliveryReview(t) || !["waiting", "review_paused"].includes(t.status) ||
      linkedTaskSnapshot.value?.status !== t.status || t.canControl === false || t.canDecideFinalOffer === false) return false;
  if (isHistoryVersionCard.value && (activeVersionSettled.value || activeVersionIndex.value !== versionEntries.value.length - 1)) return false;
  const version = versionLink.value?.versionId;
  if (version && t.reviewHold?.versionId && version !== t.reviewHold.versionId) return false;
  return props.groupId ? t.canControl && t.canDecideFinalOffer : props.canAcceptInterim;
});
const draftVersion = computed(() => {
  if (!versionLink.value) return;
  const version = isHistoryVersionCard.value ? activeVersion.value : props.message.deliveryVersion;
  if (version && (!currentVersionVisible.value || !isFinalDeliveryVersionStatus(version.status))) return version;
});
const offered = computed(() => {
  const t = linkedTask.value, v = activeInterimVersion.value;
  return currentVersionVisible.value && props.reportApi && v && props.message.progress && t?.interimDelivery?.version === v && !t?.interimDelivery?.previewOnly &&
    ["running", "waiting"].includes(t.status) && (props.groupId ? t.canControl : props.canAcceptInterim) && acceptedVersion.value !== v;
});
async function acceptInterim() {
  if (!offered.value || acceptingInterim.value) return;
  const id = linkedTaskId.value, version = activeInterimVersion.value;
  acceptingInterim.value = true; interimError.value = "";
  try {
    await props.reportApi(reportPath(id, true), "POST", { id, action: "accept_interim", text: version });
    acceptedVersion.value = version;
  } catch (error) { interimError.value = error?.message || "未能接受这版，请查看最新任务状态。"; }
  finally { acceptingInterim.value = false; }
}
function reportPath(id, control = false) {
  const member = encodeURIComponent(props.employeeId), task = encodeURIComponent(id);
  if (props.groupId) return `/groups/${encodeURIComponent(props.groupId)}/tasks/${member}/${task}`;
  return `/employees/${member}/` + (control ? "control" : "tasks/" + task);
}
watch([() => props.groupId, () => props.employeeId, () => props.viewerId, () => props.message.seq,
  linkedTaskId], () => { loadedLinkedTask.value = null; });
async function openReport(image) {
  if (exporting.value || !canReviewReport.value) return;
  exporting.value = true;
  exportOpen.value = false;
  exportError.value = "";
  try {
    const task = await props.reportApi(reportPath(linkedTaskId.value));
    if (task?.id !== linkedTaskId.value || task.status !== "done") throw Error("任务已变化，请重新打开报告。");
    if (props.groupId && !task.canControl && !task.artifactReviews?.some(r => r.target === DELIVERY && r.notes.length)) {
      throw Error("需要群任务操作权限才能添加批注。");
    }
    initialImage.value = image || null;
    reportTask.value = task;
  } catch (error) {
    exportError.value = error?.message || String(error);
  } finally {
    exporting.value = false;
  }
}
function actOnReport(action, review) {
  const id = reportTask.value.id;
  return props.reportApi(reportPath(id, true), "POST", { id, action, review });
}
function reportSubmitted(result) {
  reportTask.value = null;
  if (result.id) emit("task", result.id);
}
function exportSnapshot(){
  const epoch=versionEpoch,id=versionLink.value?.taskId||linkedTaskId.value,version=exactExportVersion.value,task=linkedTask.value;
  // The chat list deliberately strips completion/result/deliverable. A cached
  // detail from some earlier click is not a fresh authorization to append it.
  const listed=taskInfoOf(id),compact=!listed||listed.reportOmitted===true||task?.reportOmitted===true;
  const routeGroup=props.groupId,readerEmployee=props.employeeId;
  const appendixTask=compact&&listed?{...listed,result:undefined,completion:undefined,deliverable:undefined}:compact?undefined:task;
  const titleTask=compact?listed:task,knownGroup=routeGroup||listed?.group?.groupId||(!compact?task?.group?.groupId:undefined);
  const scope=()=>epoch===versionEpoch&&currentVersionVisible.value&&reportReceipt.value&&id===(versionLink.value?.taskId||linkedTaskId.value);
  const params={title:exportTitleOf(titleTask?.text||props.message.tasks?.[0]?.title),request:titleTask?.text,
    markdown:exportMarkdown.value,archiveBase:archiveBase.value,employeeId:archiveEmployeeId.value||props.employeeId,
    taskId:id,groupId:knownGroup,shouldPublish:scope};
  return {scope,params,version,task,versioned:!!selectedReportVersion.value?.id,
    path:exactVersionPath.value,api:props.publicationApi||props.reportApi,loadTask:props.loadTask,
    compact,routeGroup,readerEmployee,listedStatus:listed?.status,listedDigest:listed?.hostAcceptance?.digest,
    detailScope:{employeeId:params.employeeId,taskId:id,groupId:knownGroup},
    appendix:captureFrozenAppendix(appendixTask,version)};
}
async function resolveExportTask(snap){
  const digest=snap.version?.hostAcceptance?.digest;
  if(snap.versioned&&!snap.version)throw Error("无法确认本版报告，未读取其他版本。");
  if(snap.params.markdown&&(!digest||matchesAcceptedPublication(snap.task,snap.version)))return snap.params;
  if(!snap.loadTask||!snap.params.taskId){
    if(digest)throw Error("无法确认本版报告，未读取其他版本。");
    return snap.params;
  }
  const fresh=await snap.loadTask(snap.params.taskId);
  if(!snap.scope()||fresh?.id!==snap.params.taskId)return;
  if(digest&&!matchesAcceptedPublication(fresh,snap.version))throw Error("所选交付版本已变化，请重新打开报告。");
  loadedLinkedTask.value=fresh;
  return {...snap.params,title:exportTitleOf(fresh.text||snap.params.title),request:fresh.text,
    markdown:taskExportMarkdown(fresh),groupId:snap.params.groupId||fresh.group?.groupId};
}
const appendixUnavailable="> 本次保留所选冻结报告；未能核对同一版本另存的验证记录。";
async function readCompactAppendix(snap,d){
  if(!snap.compact)return {appendix:snap.appendix};
  const limited={appendix:snap.appendix,notice:appendixUnavailable};
  const digest=snap.version?.hostAcceptance?.digest;
  // Do not query the live task if the list already identifies a newer run,
  // or if this older publication has no immutable accepted digest at all.
  if(!digest||snap.listedStatus&&snap.listedStatus!=="done"||
    snap.listedDigest&&snap.listedDigest!==digest)return limited;
  const scope=snap.detailScope;
  if(!scope.employeeId||!scope.taskId||!snap.scope())return limited;
  // Existing private task loader is bound to its employee. A group must use
  // its original group/member/task detail route, never the private loader.
  const read=snap.routeGroup
    ? (snap.api&&(signal=>snap.api(publicationTaskPath({employeeId:scope.employeeId,taskId:scope.taskId,groupId:snap.routeGroup}),"GET",undefined,{signal})))
    : (snap.loadTask&&snap.readerEmployee===scope.employeeId&&(signal=>snap.loadTask(scope.taskId,{signal})));
  if(!read)return limited;
  const controller=appendixRequest=new AbortController();
  try {
    const full=await read(controller.signal);
    if(controller.signal.aborted||!snap.scope())return;
    const listed=taskInfoOf(scope.taskId);
    if(listed?.status&&listed.status!=="done"||listed?.hostAcceptance?.digest&&listed.hostAcceptance.digest!==digest)return limited;
    const appendix=captureFreshFrozenAppendix(full,snap.version,scope);
    return appendix?{appendix}:limited;
  }catch(error){
    if(controller.signal.aborted||!snap.scope())return;
    // A late access denial is stronger than our previous successful GET.
    // Fail closed instead of publishing a potentially revoked snapshot.
    const status=error?.status??error?.statusCode;
    if(status===401||status===403)throw Error("当前访问权限已变化，无法导出本版报告。");
    if(status===404){
      // Some membership/record revocations deliberately look like not-found.
      // Reauthorize this same immutable version on this exceptional path;
      // no fallback to a different task or version.
      const current=await readVersion(snap.version,snap.path,snap.api);
      if(!snap.scope()||!current)return;
      if(current.text!==d.text)throw Error("本版报告已变化，请重新打开。");
      return {...limited,reauthorized:current};
    }else if(!(error?.network||error?.timeout||status>=500)){
      // An adapter without trustworthy error classification might have
      // rejected access. Do not treat that uncertainty as permission.
      throw Error("未能确认本版补充记录的访问权限，请重新打开报告。");
    }
    return limited;
  }finally{if(appendixRequest===controller)appendixRequest=undefined;}
}
async function staticExport(snap){
  if(!snap.versioned)return resolveExportTask(snap);
  if(!snap.version)throw Error("无法确认本版报告，未读取其他版本。");
  if(!snap.api){
    // Some already-authorized read-only integrations only provide a full
    // task reader. Retain that export, but only from the identical accepted
    // publication digest and version. No fallback after a denied version GET.
    if(!snap.loadTask||!snap.params.taskId||snap.routeGroup||snap.readerEmployee!==snap.detailScope.employeeId)throw Error("当前无法读取所选版本。");
    const fresh=await snap.loadTask(snap.params.taskId);
    if(!snap.scope())return;
    if(!captureFreshFrozenAppendix(fresh,snap.version,snap.detailScope))throw Error("所选交付版本已变化，请重新打开报告。");
    return {...snap.params,title:exportTitleOf(fresh.text||snap.params.title),request:fresh.text,
      markdown:taskExportMarkdown(fresh),referenceNotice:"本次未读取冻结的来源关联，未附结论级依据编号。"};
  }
  const d=await readVersion(snap.version,snap.path,snap.api);
  if(!snap.scope()||!d)return;
  if(!canPreviewHtml(d.text))throw Error("该版本暂无可导出的完整结果");
  const supplement=await readCompactAppendix(snap,d);
  if(!snap.scope()||!supplement)return;
  return {...snap.params,...frozenVersionDocument(supplement.reauthorized||d,snap.version,supplement.appendix,supplement.notice)};
}
async function runExport(format) {
  if (exporting.value) return;
  const snap=exportSnapshot();
  exporting.value = true;
  exportError.value = "";
  try {
    // Document/spreadsheet export retains its existing data and layout path.
    const params=await (["html","pdf"].includes(format)?staticExport(snap):resolveExportTask(snap));
    if(!snap.scope()||!params)return;
    if (!params.markdown) throw Error("该任务暂无可导出的完整结果");
    await exportResult(format,params);
    if(snap.scope())exportOpen.value = false;
  } catch (error) {
    if(snap.scope())exportError.value = formatChunkLoadError(error);
  } finally {
    exporting.value = false;
  }
}
async function runPreview() {
  if (exporting.value || !canPreview.value) return;
  const snap=exportSnapshot();
  exporting.value = true;
  exportError.value = "";
  let tab;
  try {
    // Reserve the popup while the tap still grants activation. Native form
    // submission in that tab also works when mobile freezes its opener.
    if(snap.versioned||!snap.params.markdown){
      tab=window.open("","_blank");
      pendingPreviewTab=tab;
      if(!tab)throw Error("浏览器拦截了预览窗口，请允许弹出窗口后重试。");
      tab.opener=null;tab.document.title="正在打开报告";tab.document.body.textContent="正在读取所选版本…";
    }
    const params=await staticExport(snap);
    if(!snap.scope()||!params){tab?.close();return;}
    if (!canPreviewHtml(params.markdown)) throw Error("该交付内容暂不支持 HTML 预览");
    if(tab?.closed)return;
    const hooks=tab?{submitForm:(fields,options)=>submitHtmlPreviewForm(fields,{...options,target:"_self",ownerDocument:tab.document})}:undefined;
    await previewHtml(params,hooks);
    if(pendingPreviewTab===tab)pendingPreviewTab=undefined;
    if(snap.scope())exportOpen.value = false;
  } catch (error) {
    tab?.close();
    if(pendingPreviewTab===tab)pendingPreviewTab=undefined;
    if(snap.scope())exportError.value = error?.message || String(error);
  } finally {
    exporting.value = false;
  }
}

async function copyMessage() {
  const text = copyableText.value;
  if (!text) return;
  let ok = false;
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      ok = true;
    }
  } catch {}
  if (!ok && typeof document !== "undefined") {
    try {
      const area = document.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "");
      area.style.cssText = "position:fixed;top:-9999px;left:-9999px;opacity:0;";
      document.body.appendChild(area);
      area.select();
      ok = document.execCommand("copy");
      area.remove();
    } catch {}
  }
  if (ok) {
    copied.value = true;
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => { copied.value = false; }, 1800);
  }
}

watch(() => [props.message?.seq, props.message?.clientMessageId], () => {
  clearTimeout(rememberTimer);
  rememberState.value = "idle";
});

async function onRememberClick() {
  if (rememberState.value !== "idle" || !props.message?.text) return;
  rememberState.value = "saving";
  const applyResult = async (result) => {
    try {
      const value = result && typeof result.then === "function" ? await result : result;
      rememberState.value = value === false ? "idle" : "saved";
    } catch {
      rememberState.value = "idle";
    }
  };
  if (typeof props.rememberAction === "function") {
    try {
      await applyResult(props.rememberAction(props.message));
    } catch {
      rememberState.value = "idle";
    }
    return;
  }
  let settled = false;
  const settle = (result) => {
    if (settled) return;
    settled = true;
    clearTimeout(rememberTimer);
    void applyResult(result);
  };
  emit("remember", props.message, settle);
  if (!settled) {
    rememberTimer = setTimeout(() => {
      if (!settled && rememberState.value === "saving") rememberState.value = "saved";
    }, 240);
  }
}

function onExportOutside(event) {
  if (!exportOpen.value) return;
  if (exportEl.value && exportEl.value.contains(event.target)) return;
  exportOpen.value = false;
}
function onExportKeydown(event) {
  if (!exportOpen.value || event.key !== "Escape") return;
  event.preventDefault();
  event.stopPropagation();
  exportOpen.value = false;
}
watch(exportOpen, (open) => {
  if (typeof document === "undefined") return;
  if (open) {
    document.addEventListener("pointerdown", onExportOutside, true);
    document.addEventListener("keydown", onExportKeydown, true);
  } else {
    document.removeEventListener("pointerdown", onExportOutside, true);
    document.removeEventListener("keydown", onExportKeydown, true);
  }
});

onBeforeUnmount(() => {
  clearTimeout(copyTimer);
  clearTimeout(rememberTimer);
  if (typeof document !== "undefined") {
    document.removeEventListener("pointerdown", onExportOutside, true);
    document.removeEventListener("keydown", onExportKeydown, true);
  }
});
</script>
<template>
  <article ref="cardEl" class="chat-message" :class="[mine ? 'user' : 'assistant', { continued, authored: !!message.author }, groupPosClass]" :data-message-seq="message.seq" tabindex="-1" @vega-select-version="selectVersionFromJump">
    <span v-if="!mine && continued" class="chat-avatar spacer" aria-hidden="true"></span>
    <span v-else-if="!mine" class="chat-avatar-wrap">
      <button v-if="openAuthor" type="button" class="chat-avatar author-link" :aria-label="groupId ? '在群里 @' + sender.name + ' 对话' : '打开和 ' + sender.name + ' 的聊天'" :title="groupId ? '在群里 @' + sender.name + ' 对话' : '打开和 ' + sender.name + ' 的聊天'" @click="emit('author', sender.id)"><PressMention :name="sender.name" :disabled="!pressable" @press="emit('mention', $event)"><EmployeeAvatar :employee-id="sender.id" :name="sender.name" :avatar="sender.avatar" /></PressMention></button>
      <span v-else class="chat-avatar" aria-hidden="true"><UserAvatar v-if="sender.kind === 'user'" :user-id="sender.id" :name="sender.name" :avatar="sender.avatar" /><PressMention v-else :name="sender.name" :disabled="!pressable" @press="emit('mention', $event)"><EmployeeAvatar :employee-id="sender.id" :name="sender.name" :avatar="sender.avatar" /></PressMention></span>
      <MoodWeather v-if="moodWeather && sender.kind === 'employee'" :weather="moodWeather" class="avatar-weather" />
    </span>
    <div class="chat-content">
      <div class="chat-heading">
        <button v-if="!mine && !continued && openAuthor" type="button" class="author-name" @click="emit('author', sender.id)">{{ sender.name }}</button>
        <strong v-else-if="!mine && !continued">{{ sender.name }}</strong>
        <span v-if="!mine && !continued && sender.kind === 'user' && message.author" class="author-tag">用户</span>
        <time v-if="message.at" :title="archiveRow?.origin">{{ shortTime(message.at) }}</time>
        <button v-if="copyableText" type="button" class="chat-reply" :class="{ done: copied }" :aria-label="copied ? '已复制' : '复制消息'" :title="copied ? '已复制' : '复制'" @click="copyMessage"><Icon :name="copied ? 'check' : 'copy'" :size="13" /><span class="reply-label">{{ copied ? '已复制' : '复制' }}</span></button>
        <button v-if="canRefill" type="button" class="chat-reply" aria-label="重新编辑这条消息" title="回填到输入框重新编辑" @click="emit('refill', message)"><Icon name="edit" :size="13" /><span class="reply-label">重新编辑</span></button>
        <button v-if="source" type="button" class="chat-reply" :aria-label="replyLabel + '这条消息'" :title="replyLabel" @click="emit('quote', source)"><Icon name="reply" :size="13" /><span class="reply-label">{{ replyLabel }}</span></button>
        <button v-if="currentVersionVisible && rememberable && !mine && message.text" type="button" class="chat-reply" :class="{ done: rememberState === 'saved' }" :disabled="rememberState !== 'idle'" :aria-busy="rememberState === 'saving'" :aria-label="rememberState === 'saved' ? '已记住这句' : '记住这句'" :title="rememberState === 'saved' ? '已记住' : '记住这句'" @click="onRememberClick"><span v-if="rememberState === 'saving'" class="spinner mini-spinner" aria-hidden="true"></span><Icon v-else :name="rememberState === 'saved' ? 'check' : 'memory'" :size="13" /><span class="reply-label">{{ rememberState === 'saving' ? '保存中…' : rememberState === 'saved' ? '已记住' : '记住' }}</span></button>
      </div>
      <button v-if="message.quote" type="button" class="chat-quote" :aria-label="'跳转到 ' + quoteName + ' 的消息：' + message.quote.text" @click="emit('jump', message.quote.seq)"><Icon name="reply" :size="12" /><strong>{{ quoteName }}</strong><span>{{ message.quote.text }}</span></button>
      <div v-if="message.taskRefs?.length" class="chat-task-refs">
        <button v-for="ref in message.taskRefs" :key="ref.id" type="button" class="chat-task-ref" @click="emit('task', ref.id)">
          <Icon :name="(ref.scheduleTemplateId || ref.isScheduleTemplate || resolvedTaskMap.get(ref.id)?.scheduleTemplateId) ? 'repeat' : 'tasks'" :size="12" />
          <span v-if="ref.runSeq || resolvedTaskMap.get(ref.id)?.runSeq" class="ref-seq">定时 #{{ ref.runSeq || resolvedTaskMap.get(ref.id).runSeq }}</span>
          <span v-else-if="ref.chainSeq" class="ref-seq">#{{ ref.chainSeq }}</span>
          <span class="ref-title">{{ taskDisplayTitle(resolvedTaskMap.get(ref.id) || ref) || ref.id }}</span>
        </button>
      </div>
      <template v-if="shownBubbleSegments">
        <div
          v-for="(segment, segIdx) in shownBubbleSegments"
          :key="segIdx"
          class="chat-bubble chat-bubble-segment"
          :class="[{ 'has-topic': segIdx === 0 && !!topicContext?.color }, segmentPosClass(segIdx, shownBubbleSegments.length)]"
          :style="segIdx === 0 ? bubbleStyle : undefined"
        >
          <button v-if="segIdx === 0 && showTopicHeader" type="button" class="chat-topic-header" :class="{ 'chat-task-link': promotedTopicTask }" :data-task-id="promotedTopicTask ? topicContext.id : undefined" :disabled="taskLinkUnavailable(topicStatus)" :title="topicContext.title || topicTitle" :aria-label="(topicDeleted ? '任务已删除：' : topicStatus === 'unavailable' ? '任务状态待确认：' : '查看任务话题：') + topicTitle" @click="emit('task', topicContext.id)">
            <i class="topic-dot" :style="{ background: topicContext.color }" aria-hidden="true"></i>
            <span class="chat-link-text">{{ topicTitle }}</span>
            <span v-if="topicStatus" :class="['badge', taskTone(topicStatus)]">{{ deliveryLabel(topicContext.id, topicStatus) }}</span>
            <Icon v-if="!taskLinkUnavailable(topicStatus)" name="right" :size="13" />
          </button>
          <MessageText :text="segment" :archive-base="archiveBase" />
        </div>
        <div v-if="!allBubblesShown" class="chat-bubble seg-typing" aria-hidden="true">
          <span class="seg-typing-dots"><i></i><i></i><i></i></span>
        </div>
      </template>
      <div v-else class="chat-bubble" :class="{ failed: message.error, tinted: !!tint, 'has-topic': !!topicContext?.color && !message.error }" :style="bubbleStyle" :role="message.error ? 'alert' : undefined">
        <button v-if="showTopicHeader" type="button" class="chat-topic-header" :class="{ 'chat-task-link': promotedTopicTask }" :data-task-id="promotedTopicTask ? topicContext.id : undefined" :disabled="taskLinkUnavailable(topicStatus)" :title="topicContext.title || topicTitle" :aria-label="(topicDeleted ? '任务已删除：' : topicStatus === 'unavailable' ? '任务状态待确认：' : '查看任务话题：') + topicTitle" @click="emit('task', topicContext.id)">
          <i class="topic-dot" :style="{ background: topicContext.color }" aria-hidden="true"></i>
          <span class="chat-link-text">{{ topicTitle }}</span>
          <span v-if="topicStatus" :class="['badge', taskTone(topicStatus)]">{{ deliveryLabel(topicContext.id, topicStatus) }}</span>
          <Icon v-if="!taskLinkUnavailable(topicStatus)" name="right" :size="13" />
        </button>
        <div v-if="groupId && message.historicalRead && message.groupEvent === 'reply'" class="chat-receipt" role="note">
          <Icon name="clock" :size="14" />历史任务记录 · 本轮未重新实测
        </div>
        <div v-if="receipt && currentVersionVisible" class="chat-receipt" :class="{ partial: receipt.partial }">
          <Icon :name="receipt.partial ? 'alert' : 'check'" :size="14" />{{ receipt.label }}
          <span v-if="message.files?.length">{{ message.files.length }} 个文件</span>
          <span v-if="message.preview?.url">网页预览</span>
        </div>
        <UserMessage v-if="message.role === 'user' && message.text" :text="message.displayText || message.text" />
        <div v-else-if="isHistoryVersionCard && activeVersion" class="chat-version-card" :data-version-id="activeVersion.id" :data-version-number="activeVersion.number">
          <div class="chat-vh-bar">
            <div class="chat-vh-meta">
              <strong class="chat-vh-title">第 {{ activeVersion.number }} 版 · {{ activeVersionKind }}</strong>
              <span
                :class="['chat-vh-status', 'tone-' + activeVersionStatusTone]"
                :title="activeVersionSettled && activeVersionOriginalStatus !== activeVersionStatusText ? `原状态：${activeVersionOriginalStatus} · 已结算` : activeVersionStatusText"
              >{{ activeVersionStatusText }}</span>
            </div>
            <div
              v-if="versionEntries.length > 1"
              class="chat-vh-nav"
              role="group"
              aria-label="切换历史版本"
              @keydown.left.prevent="stepVersion(-1)"
              @keydown.right.prevent="stepVersion(1)"
            >
              <button type="button" class="chat-vh-btn" :disabled="activeVersionIndex <= 0" aria-label="上一版" title="上一版" @click="stepVersion(-1)"><Icon name="back" :size="13" /></button>
              <span class="chat-vh-count" aria-live="polite">{{ activeVersionIndex + 1 }}/{{ versionEntries.length }}</span>
              <button type="button" class="chat-vh-btn" :disabled="activeVersionIndex >= versionEntries.length - 1" aria-label="下一版" title="下一版" @click="stepVersion(1)"><Icon name="right" :size="13" /></button>
            </div>
          </div>
          <p v-if="reviewReason && !chatAcceptance" class="chat-review-reason">{{ reviewReason }}</p>
          <div v-if="activeVersionBody" class="chat-vh-body">
            <div :class="['chat-reply-fold', { collapsed: longVersionReceipt && !versionExpanded }]">
              <MessageText :text="versionReceiptParts.lead" :verification-media="historyVideoAssets" :archive-base="archiveBase" :report="!requirementCard" :annotate-image="canReviewReport ? openReport : undefined" />
            </div>
            <button v-if="longVersionReceipt" class="chat-bubble-link chat-report-toggle" type="button" :aria-expanded="versionExpanded" @click="versionExpanded = !versionExpanded">
              {{ versionExpanded ? "收起正文" : `展开正文 · ${versionReceiptParts.lead.length} 字符` }}
            </button>
            <MessageText v-if="versionReceiptParts.tail" :text="versionReceiptParts.tail" :verification-media="historyVideoAssets" :archive-base="archiveBase" :report="true" :annotate-image="canReviewReport ? openReport : undefined" />
          </div>
          <ChatDeliveryGaps v-if="chatIssues" :issues="chatIssues" :can-see-version="!!versionLink" />
        </div>
        <template v-else-if="bodyText">
          <p v-if="displayDeliveryReviewLabel(reviewState) && !['skipped_by_setting','host_checked','host_partial','host_gaps'].includes(reviewState)" class="chat-review-state" role="note">{{ displayDeliveryReviewLabel(reviewState) }}<small v-if="reviewReason">{{ reviewReason }}</small></p>
          <div :class="['chat-reply-fold', { collapsed: longReply && !replyExpanded }]">
            <MessageText :annotate-image="canReviewReport ? openReport : undefined" :text="receiptParts.lead" :verification-media="bodyVideoAssets" :report="!!(message.delivery || archiveRow?.delivery)" :streaming="message.streaming" :archive-base="archiveBase" />
          </div>
          <button v-if="longReply" class="chat-bubble-link chat-report-toggle" type="button" :aria-expanded="replyExpanded" @click="replyExpanded = !replyExpanded">
            {{ replyExpanded ? "收起正文" : `展开正文 · ${receiptParts.lead.length} 字符` }}
          </button>
          <MessageText v-if="receiptParts.tail" :text="receiptParts.tail" :verification-media="bodyVideoAssets" :report="true" :archive-base="archiveBase" />
          <ChatDeliveryGaps v-if="chatIssues" :issues="chatIssues" :can-see-version="!!versionLink" />
          <p v-if="['host_checked','host_partial','host_gaps'].includes(reviewState) && !footerTasks.length && !promotedTopicTask" class="chat-review-state" role="note">{{ reviewState === 'host_gaps' ? '待补证 · 原稿保留' : reviewState === 'host_partial' ? '部分交付' : '已交付' }}</p>
        </template>
        <div v-if="archiveRow?.tasks?.length" class="chat-bubble-links">
          <span v-for="task in archiveRow.tasks" :key="task.id" class="archived-task">
            <Icon name="tasks" :size="13" />{{ task.title }}
          </span>
        </div>
        <img v-for="(image, index) in (currentVersionVisible ? message.images : historicalMedia?.images) || []" :key="index" :src="image.url || (image.blobId ? `/api/blobs/${image.blobId}` : `data:${image.mime};base64,${image.data}`)" alt="消息附图" title="点击查看大图" loading="lazy" decoding="async" @click="openImageFromEvent($event, $event.currentTarget.closest('.chat-bubble'))" />
        <FileCard v-for="(file, index) in displayedFiles" :key="'f' + index" :file="file" :download-only="verificationAnchored(file,isHistoryVersionCard?activeVersionBody:bodyText)" :annotate-image="canReviewReport ? openReport : undefined" />
        <PreviewCard v-if="currentVersionVisible ? message.preview : historicalMedia?.preview" :preview="currentVersionVisible ? message.preview : historicalMedia?.preview" />
        <template v-if="showStepLink && stepOutput">
          <FileCard v-for="(file, index) in stepOutput.files || []" :key="'sf' + (file.url || file.blobId || index)" :file="file" />
          <PreviewCard v-if="stepOutput.preview" :preview="stepOutput.preview" />
        </template>
        <div v-if="groupChoice" class="chat-decisions" role="group" aria-label="选择本次请求的范围">
          <button v-for="option in groupChoice.options" :key="option.key" type="button" class="chat-decision"
            :disabled="quickActionUsed" @click="triggerQuickAction({ command: option.key, quote: source })">
            <strong>{{ option.key }}. {{ option.label }}</strong>
          </button>
        </div>
        <div v-if="naturalChoice" class="chat-decisions" role="group" aria-label="选择要调整的持续委托">
          <template v-if="!naturalChoice.resolved&&!naturalChoiceDone">
            <button v-for="option in naturalChoice.options" :key="option.token" type="button" class="chat-decision" :disabled="naturalChoiceBusy" @click="answerNaturalChoice(option)">{{option.label}}</button>
          </template>
          <span v-else class="chat-review-state">该选择已处理或失效。</span>
          <p v-if="naturalChoiceError" role="alert" class="chat-export-error">{{naturalChoiceError}}</p>
        </div>
        <TaskAssistCard v-if="choiceTask" :key="message.taskNoticeId" :task="choiceTask" compact question-shown bind-question :archive-base="archiveBase"
          :busy="answering" @submit="answerChoice" @open-settings="emit('task', choiceTask.id,{view:'detail'})" />
        <p v-if="choiceTask && choiceError" class="chat-export-error" role="alert">{{ choiceError }}</p>
        <button v-if="canReviewDraft" type="button" class="chat-bubble-link" @click="emit('task', linkedTaskId,{view:'detail'})">查看原稿并重新校验</button>
        <button v-if="offered" type="button" class="chat-bubble-link" :disabled="acceptingInterim" @click="acceptInterim">接受这版并停止补证</button>
        <p v-if="interimError" class="chat-export-error" role="alert">{{ interimError }}</p>
        <div v-if="hasBubbleLinks" class="chat-bubble-links">
          <button v-if="versionLink && !archiveRow" type="button" class="chat-bubble-link chat-version-link" @click="emit('task', versionLink.taskId, { view: 'artifacts', versionId: versionLink.versionId })">
            <Icon name="layers" :size="14" />
            <span class="chat-link-text">查看第 {{ versionLink.number }} 版</span>
            <Icon name="right" :size="13" />
          </button>
          <button v-if="canReadExactVersion" type="button" class="chat-bubble-link" :disabled="versionReadBusy" @click="readExactVersion">
            <Icon name="file" :size="14" />{{ versionDetail ? "收起本版全文" : versionReadBusy ? "正在读取…" : "查看本版全文与附件" }}
          </button>
          <p v-if="versionReadError" role="alert">{{ versionReadError }}</p>
          <div v-if="showExactVersionDetail" class="chat-vh-body">
            <ReportReading :text="versionDetail?.text || ''" :detail="versionDetail" :version-id="versionLink?.versionId" :api="reportApi" :employee-id="archiveEmployeeId" :task-id="versionLink?.taskId" :group-id="groupId" :archive-base="archiveBase" :verification-media="exactDetailVideoAssets" />
            <a v-for="(file, index) in versionDetail?.files || []" :key="index" class="chat-bubble-link"
              :href="'/api' + exactVersionPath + '/files/' + index" :download="file.name">{{ file.name }}</a>
          </div>
          <button v-if="showStepLink" type="button" class="chat-bubble-link chat-step-output" :aria-label="'查看步骤产物：' + (stepLinkLabel || '任务详情')" :disabled="!canOpenStep && (!loadStepOutput || stepLoading)" @click="openStep">
            <Icon name="file" :size="13" />
            <span class="chat-link-text">步骤产物<template v-if="stepOutput.step"> · 第 {{ stepOutput.step }} 步</template>：{{ stepLinkLabel }}<template v-if="!canOpenStep && stepLoading">（正在读取…）</template></span>
            <Icon name="right" :size="13" />
          </button>
          <button v-for="task in footerTasks" :key="task.id" type="button" class="chat-bubble-link chat-task-link" :data-task-id="task.id" :disabled="taskLinkUnavailable(statusOf(task))" :aria-label="(statusOf(task) === 'deleted' ? '任务已删除：' : statusOf(task) === 'unavailable' ? '任务状态待确认：' : '查看任务：') + task.title" @click="emit('task', task.id,{view:'matter'})">
            <Icon :name="(task.scheduleTemplateId || task.isScheduleTemplate || resolvedTaskMap.get(task.id)?.scheduleTemplateId || resolvedTaskMap.get(task.id)?.schedule?.repeat) ? 'repeat' : 'tasks'" :size="13" />
            <span v-if="task.runSeq || resolvedTaskMap.get(task.id)?.runSeq" class="chat-chain-tag">定时 #{{ task.runSeq || resolvedTaskMap.get(task.id).runSeq }}</span>
            <span v-else-if="resolvedTaskMap.get(task.id)?.chainSeq" class="chat-chain-tag">#{{ resolvedTaskMap.get(task.id).chainSeq }}<template v-if="resolvedTaskMap.get(task.id)?.edgeKind"> {{ chainEdgeLabel(resolvedTaskMap.get(task.id).edgeKind) }}</template></span>
            <span class="chat-link-text">任务：{{ taskDisplayTitle(resolvedTaskMap.get(task.id) || task) }}</span>
            <span v-if="statusOf(task)" :class="['badge', taskTone(displayStatusOf(task))]">{{ deliveryLabel(task.id, statusOf(task)) }}</span>
            <Icon v-if="!taskLinkUnavailable(statusOf(task))" name="right" :size="13" />
          </button>
          <div v-if="quickActions.length" class="chat-quick-actions">
            <button v-for="(action, idx) in quickActions" :key="idx" type="button" :class="['chat-quick-action', action.tone === 'primary' ? 'primary' : '']" :disabled="quickActionUsed" @click="triggerQuickAction(action)">
              <Icon name="plus" :size="13" />
              <span>{{ quickActionUsed ? "已发起" : action.label }}</span>
            </button>
          </div>
        </div>
      </div>
      <img v-if="sticker && currentVersionVisible && allBubblesShown" :key="stickerIdentity + sticker.src" :data-sticker-message="stickerIdentity" class="chat-sticker" :src="sticker.src" :alt="sticker.alt" width="112" height="112"
        loading="lazy" decoding="async" @error="onStickerError" />
      <StepOutput v-if="!hideStepOutput && stepOutput && !showStepLink" :output="stepOutput" :readonly="!!archiveRow" :archive-base="archiveBase" :employee-id="employeeId" :task-id="linkedTaskId" :group-id="groupId || linkedTask?.group?.groupId" :initially-open="!!loadedStep" />
      <p v-if="!hideStepOutput && stepError" class="chat-step-error" role="alert">{{ stepError }}</p>
      <div v-if="message.sendStatus" class="chat-send-status" :role="message.sendStatus === 'failed' ? 'alert' : 'status'">
        <span v-if="message.sendStatus === 'sending'"><span class="spinner" aria-hidden="true"></span>发送中…</span>
        <span v-else-if="message.sendStatus === 'failed'" class="chat-send-failed">
          <span v-if="message.sendError" class="chat-send-error" :title="message.sendError">{{ message.sendError }}</span>
          <button type="button" :disabled="!quotable" :title="message.sendError || '点击重发'" aria-label="重发这条消息" @click="emit('retry', message)">{{ message.sendError ? '点击重发' : '发送未确认 · 点击重发' }}</button>
        </span>
        <span v-else>已送达</span>
      </div>
      <DraftReportActions v-if="reportApi && archiveEmployeeId && (draftVersion || (canReviewDraft && !versionLink))"
        :key="draftVersion?.id || linkedTask?.unverifiedDraftVersion" :version="draftVersion"
        :draft-id="draftVersion ? undefined : linkedTask?.unverifiedDraftVersion" :api="reportApi"
        :task-id="versionLink?.taskId || linkedTaskId" :employee-id="archiveEmployeeId" :group-id="groupId"
        :title="linkedTask?.title || linkedTaskSnapshot?.title || linkedTask?.text" />
      <div v-else-if="canExport || canReviewReport" ref="exportEl" class="chat-export">
        <div class="chat-export-actions">
          <button v-if="canReviewReport" type="button" class="chat-export-toggle annotate" :disabled="exporting" @click="openReport()"><Icon name="edit" :size="14" />批注报告</button>
          <button v-if="canExport" type="button" class="chat-export-toggle" :aria-expanded="exportOpen" :disabled="exporting" @click="exportOpen = !exportOpen"><Icon name="download" :size="14" />导出完整结果</button>
          <button v-if="canPreview" type="button" class="chat-export-toggle chat-export-preview" :disabled="exporting" title="在新窗口打开 HTML 预览" @click="runPreview"><Icon name="external" :size="14" />HTML 预览</button>
        </div>
        <div v-if="exportOpen" class="chat-export-menu" role="menu">
          <button type="button" role="menuitem" :disabled="exporting" @click="runExport('html')">HTML</button>
          <button type="button" role="menuitem" :disabled="exporting" @click="runExport('pdf')">PDF</button>
          <button type="button" role="menuitem" :disabled="exporting" @click="runExport('docx')">DOCX</button>
          <button type="button" role="menuitem" :disabled="exporting" @click="runExport('xlsx')">XLSX</button>
        </div>
        <p v-if="exportError" class="chat-export-error" role="alert">{{ exportError }}</p>
        <ArtifactAnnotations v-if="reportTask" :initial-image="initialImage" :task="reportTask" :targets="[DELIVERY]" :employee-id="employeeId"
          :readonly="!!groupId && !reportTask.canControl" :act="actOnReport" @close="reportTask = null" @submitted="reportSubmitted" />
      </div>
    </div>
    <span v-if="mine && message.author && continued" class="chat-avatar spacer" aria-hidden="true"></span>
    <span v-else-if="mine && message.author" class="chat-avatar" aria-hidden="true"><UserAvatar :user-id="message.author.id" :name="message.author.name" :avatar="ownAuthorAvatar" /></span>
  </article>
</template>
<style scoped>
.chat-sticker {
  display: block;
  width: min(112px, 30vw);
  height: auto;
  aspect-ratio: 1;
  margin: 5px 0 2px;
  object-fit: contain;
  filter: drop-shadow(0 2px 3px rgb(28 34 51 / 12%));
}
.chat-report-toggle { margin-top: 6px; }
.chat-reply-fold { min-width: 0; max-width: 100%; }
.chat-reply-fold.collapsed { position: relative; max-height: 220px; overflow: hidden; }
.chat-reply-fold.collapsed::after { content: ""; position: absolute; right: 0; bottom: 0; left: 0; height: 48px; background: linear-gradient(to bottom, transparent, var(--assistant-bubble-bg, var(--surface-2))); pointer-events: none; }
.chat-receipt { display: flex; align-items: center; flex-wrap: wrap; gap: 5px; margin: 1px 0 6px; color: var(--accent); font-size: 12px; font-weight: 650; }
.chat-receipt.partial { color: var(--warn); }
.chat-bubble:has(.chat-receipt) :deep(.preview-card) { flex-wrap: wrap; }
.chat-bubble:has(.chat-receipt) :deep(.preview-meta) { min-width: min(125px, 100%); }
.chat-bubble:has(.chat-receipt) :deep(.preview-open) { margin-left: auto; }
.chat-receipt span { padding-left: 8px; margin-left: 3px; border-left: 1px solid var(--border); color: var(--text-2); font-weight: 450; }
.chat-message { position: relative; display: flex; align-items: flex-start; gap: var(--chat-gap); margin: 0 0 18px; min-width: 0; outline: none; }
.chat-message:hover, .chat-message:focus-within { z-index: 4; }
.chat-message.user { justify-content: flex-end; }
/* Consecutive messages from the same sender and task pack tightly into one visual block while staying individual bubbles. */
.chat-message.continued { margin-top: -14px; }
.archived-task { display: flex; align-items: center; gap: 6px; font-size: 13px; opacity: .86; }
.chat-avatar.spacer { height: 0; background: none; }
.chat-avatar-wrap { position: relative; flex: none; width: var(--chat-avatar); height: var(--chat-avatar); }
.chat-avatar { display: grid; place-items: center; flex: none; width: var(--chat-avatar); height: var(--chat-avatar); overflow: hidden; border-radius: 12px; background: var(--accent-soft); color: var(--accent-text); font-size: 16px; font-weight: 600; }
.avatar-weather { position: absolute; right: -5px; bottom: -5px; z-index: 2; }
/* One shrinkable column: grid items default to an automatic minimum of their min-content width, so a single
   nowrap child (a long task title, URL or code line) would otherwise widen the track past the screen.
   Leave breathing room on the opposite side so long replies never stretch edge-to-edge. */
.chat-content { position: relative; display: grid; grid-template-columns: minmax(0, 1fr); gap: 4px; min-width: 0; max-width: min(100% - var(--chat-avatar) - var(--chat-gap), 76%, 580px); }
.chat-content > * { min-width: 0; }
.user .chat-content { justify-items: end; max-width: min(82%, 580px); }
.user.authored .chat-content { max-width: min(100% - var(--chat-avatar) - var(--chat-gap), 76%, 580px); }
.user .chat-content > * { max-width: 100%; }
.chat-heading { display: flex; align-items: center; gap: 8px; min-height: 20px; color: var(--muted); font-size: 11px; }
.chat-heading time { flex: none; white-space: nowrap; }
.user .chat-heading { justify-content: flex-end; }
.user .chat-heading time { order: 1; }
.chat-message.continued .chat-heading { position: absolute; top: -14px; left: 8px; z-index: 3; min-height: 0; padding: 0 6px; border: 1px solid var(--border-light, var(--border)); border-radius: 999px; background: var(--bg-float, var(--surface)); box-shadow: var(--sh-sm); line-height: 18px; white-space: nowrap; opacity: 0; pointer-events: none; transition: opacity .12s; }
.chat-message.user.continued .chat-heading { left: auto; right: 8px; max-width: none; }
.chat-message.continued:hover .chat-heading, .chat-message.continued:focus-within .chat-heading { opacity: 1; pointer-events: auto; }
.chat-message.continued .chat-heading:empty { display: none; }
.chat-heading strong { color: var(--text-2); font-size: 12px; font-weight: 600; }
.author-tag { padding: 0 6px; border-radius: 999px; background: var(--surface-3); color: var(--muted); font-size: 11px; }
.chat-send-status { color: var(--muted); font-size: 11px; }
.chat-send-status > span { display: flex; align-items: center; gap: 5px; }
.chat-send-status .chat-send-failed { flex-wrap: wrap; justify-content: flex-end; gap: 4px 8px; }
.chat-send-error { color: var(--danger); font-size: 11.5px; line-height: 1.4; overflow-wrap: anywhere; }
.chat-send-status .spinner { width: 11px; height: 11px; }
.chat-send-status button { min-height: 28px; padding: 2px 4px; border: 0; background: transparent; color: var(--danger); font-size: 12px; }
.chat-reply { gap: 3px; min-height: 20px; padding: 0 4px; border: 0; background: transparent; color: var(--muted); font-size: 11px; font-weight: 400; opacity: 0; }
.chat-message:hover .chat-reply, .chat-message:focus-within .chat-reply, .chat-reply:focus-visible, .chat-reply.done { opacity: 1; }
.chat-reply:hover:not(:disabled) { background: var(--surface-2); color: var(--accent); }
.chat-reply.done { color: var(--ok); }
.chat-reply:disabled { opacity: .85; cursor: default; }
.mini-spinner { width: 11px; height: 11px; border-width: 1.5px; }
.chat-bubble { justify-self: start; min-width: 0; max-width: 100%; padding: 9px 13px; border-radius: 4px 14px 14px 14px; background: var(--assistant-bubble-bg, var(--surface-2)); box-shadow: var(--assistant-bubble-shadow, none); line-height: 1.65; overflow-wrap: anywhere; }
.chat-bubble-segment { animation: rise-in .14s ease-out; }
.chat-bubble-segment.seg-first { border-radius: 4px 14px 14px 4px; }
.chat-bubble-segment.seg-middle { border-radius: 4px 14px 14px 4px; }
.chat-bubble-segment.seg-last { border-radius: 4px 14px 14px 14px; }
.seg-typing { padding: 7px 11px; border-radius: 4px 14px 14px 14px; }
.seg-typing-dots { display: flex; align-items: center; gap: 4px; height: 19px; }
.seg-typing-dots i { width: 5px; height: 5px; border-radius: 50%; background: var(--muted); animation: seg-typing 1.1s ease-in-out infinite; }
.seg-typing-dots i:nth-child(2) { animation-delay: .15s; }
.seg-typing-dots i:nth-child(3) { animation-delay: .3s; }
@keyframes seg-typing { 0%, 60%, 100% { opacity: .3; transform: translateY(0); } 30% { opacity: 1; transform: translateY(-2px); } }
@media (prefers-reduced-motion: reduce) { .chat-bubble-segment { animation: none; } .seg-typing-dots i { animation: none; opacity: .7; } }
.chat-bubble.has-topic { border-radius: 6px 14px 14px 6px; box-shadow: inset 3px 0 var(--topic-color); }
/* Stacked bubbles use explicit groupPos classes (pos-first/pos-middle/pos-last) to avoid expensive :has() sibling invalidation. */
.chat-message.continued:not(.pos-first):not(.pos-middle):not(.pos-last):not(.pos-single) .chat-bubble { border-radius: 2px 6px 14px 14px; }
.chat-message.continued:not(.pos-first):not(.pos-middle):not(.pos-last):not(.pos-single) .chat-bubble.has-topic { border-radius: 0 6px 14px 6px; }
.chat-message.pos-first .chat-bubble { border-radius: 4px 14px 6px 2px; }
.chat-message.pos-middle .chat-bubble { border-radius: 2px 6px 6px 2px; }
.chat-message.pos-last .chat-bubble { border-radius: 2px 6px 14px 14px; }
.chat-message.pos-first .chat-bubble.has-topic { border-radius: 6px 14px 6px 0; }
.chat-message.pos-middle .chat-bubble.has-topic { border-radius: 0 6px 6px 0; }
.chat-message.pos-last .chat-bubble.has-topic { border-radius: 0 6px 14px 6px; }
.user .chat-bubble { justify-self: end; border-radius: 14px 4px 14px 14px; background: var(--bubble-bg, var(--accent-soft)); color: var(--user-bubble-text, #13254f); box-shadow: var(--user-bubble-shadow, none); }
.user .chat-bubble.tinted { background: var(--bubble-tint-bg); color: var(--bubble-tint-ink); box-shadow: none; }
.user .chat-bubble.has-topic { border-radius: 14px 6px 6px 14px; box-shadow: inset -3px 0 var(--topic-color); }
.user .chat-bubble.tinted.has-topic { box-shadow: inset -3px 0 var(--topic-color), inset -4px 0 rgb(255 255 255 / 24%); }
.chat-message.user.continued:not(.pos-first):not(.pos-middle):not(.pos-last):not(.pos-single) .chat-bubble { border-radius: 6px 2px 14px 14px; }
.chat-message.user.continued:not(.pos-first):not(.pos-middle):not(.pos-last):not(.pos-single) .chat-bubble.has-topic { border-radius: 6px 0 6px 14px; }
.chat-message.user.pos-first .chat-bubble { border-radius: 14px 4px 2px 6px; }
.chat-message.user.pos-middle .chat-bubble { border-radius: 6px 2px 2px 6px; }
.chat-message.user.pos-last .chat-bubble { border-radius: 6px 2px 14px 14px; }
.chat-message.user.pos-first .chat-bubble.has-topic { border-radius: 14px 6px 0 6px; }
.chat-message.user.pos-middle .chat-bubble.has-topic { border-radius: 6px 0 0 6px; }
.chat-message.user.pos-last .chat-bubble.has-topic { border-radius: 6px 0 6px 14px; }
/* A colored bubble keeps its links and mentions readable instead of accent-blue on the same color. */
.chat-bubble.tinted :deep(a), .chat-bubble.tinted :deep(.mention) { color: inherit; text-decoration: underline; }
.chat-bubble.failed { background: var(--danger-soft); box-shadow: inset 3px 0 var(--danger); }
.chat-topic-header { display: flex; align-items: center; justify-content: flex-start; gap: 6px; width: calc(100% + 10px); min-width: 0; height: auto; min-height: 24px; margin: -2px -5px 0; padding: 2px 5px; border: 0; border-radius: 6px; background: transparent; color: var(--text-2); font-size: 12px; font-weight: 500; line-height: 1.4; text-align: left; }
.chat-topic-header:not(:last-child) { margin-bottom: 7px; padding-bottom: 6px; border-bottom: 1px solid color-mix(in srgb, var(--border) 85%, transparent); border-radius: 6px 6px 0 0; }
.chat-topic-header:hover:not(:disabled) { background: var(--accent-softer); color: var(--accent); }
.chat-topic-header:hover:not(:disabled) .chat-link-text { text-decoration: underline; text-underline-offset: 2px; }
.chat-topic-header:disabled { color: var(--muted); opacity: .75; }
.chat-topic-header > .badge, .chat-topic-header > .icon-svg { flex: none; }
.chat-topic-header > .icon-svg:last-child { color: var(--faint); }
.topic-dot { flex: none; width: 7px; height: 7px; border-radius: 50%; }
.user .chat-topic-header { color: inherit; }
.user .chat-topic-header:not(:last-child) { border-bottom-color: var(--user-bubble-divider, rgb(19 37 79 / 12%)); }
.user .chat-topic-header:hover:not(:disabled) { background: var(--user-bubble-hover, rgb(19 37 79 / 6%)); color: inherit; }
/* Tinted user bubbles always use saturated/dark fills with white ink, so task headers, badges and links adapt to dark surfaces. */
.user .chat-bubble.tinted .chat-topic-header { color: inherit; }
.user .chat-bubble.tinted .chat-topic-header:not(:last-child) { border-bottom-color: rgb(255 255 255 / 22%); }
.user .chat-bubble.tinted .chat-topic-header:hover:not(:disabled) { background: rgb(255 255 255 / 14%); color: inherit; }
.user .chat-bubble.tinted .chat-topic-header:disabled { color: rgb(255 255 255 / 68%); }
.user .chat-bubble.tinted .chat-topic-header > .icon-svg:last-child { color: rgb(255 255 255 / 72%); }
.user .chat-bubble.tinted .topic-dot { box-shadow: 0 0 0 1.5px rgb(255 255 255 / 72%); }
.user .chat-bubble.tinted .badge { background: rgb(15 18 28 / 38%); color: #fff; box-shadow: inset 0 0 0 1px rgb(255 255 255 / 26%); }
.user .chat-bubble.tinted .badge.warn { background: color-mix(in srgb, #f59e0b 24%, rgb(15 18 28 / 50%)); color: #fde68a; box-shadow: inset 0 0 0 1px rgb(253 230 138 / 38%); }
.user .chat-bubble.tinted .badge.ok { background: color-mix(in srgb, #10b981 24%, rgb(15 18 28 / 50%)); color: #a7f3d0; box-shadow: inset 0 0 0 1px rgb(167 243 208 / 36%); }
.user .chat-bubble.tinted .badge.info { background: color-mix(in srgb, #60a5fa 26%, rgb(15 18 28 / 50%)); color: #dbeafe; box-shadow: inset 0 0 0 1px rgb(219 234 254 / 36%); }
.user .chat-bubble.tinted .badge.danger { background: color-mix(in srgb, #f87171 26%, rgb(15 18 28 / 50%)); color: #fecaca; box-shadow: inset 0 0 0 1px rgb(254 202 202 / 38%); }
.user .chat-bubble.tinted .chat-bubble-links:not(:first-child) { border-top-color: rgb(255 255 255 / 22%); }
.user .chat-bubble.tinted .chat-bubble-link { color: inherit; }
.user .chat-bubble.tinted .chat-bubble-link:hover:not(:disabled) { background: rgb(255 255 255 / 14%); color: inherit; }
.user .chat-bubble.tinted .chat-bubble-link:disabled { color: rgb(255 255 255 / 68%); }
.user .chat-bubble.tinted .chat-bubble-link > .icon-svg:last-child { color: rgb(255 255 255 / 72%); }
.user .chat-bubble.tinted .chat-chain-tag { background: rgb(255 255 255 / 18%); color: #fff; }
.chat-message:focus .chat-bubble { outline: 2px solid var(--accent); outline-offset: 2px; }
.chat-bubble :deep(.message-text) { font-size: 14px; }
.chat-bubble :deep(.code-block) { margin-left: -4px; margin-right: -4px; }
.author-link { padding: 0; border: 0; cursor: pointer; }
.author-link:hover:not(:disabled) { background: var(--accent-soft); filter: brightness(1.05); }
.author-name { height: auto; min-height: 0; padding: 0; border: 0; background: transparent; color: var(--text-2); font-size: 12px; font-weight: 600; }
.author-name:hover:not(:disabled) { background: transparent; color: var(--accent-text); text-decoration: underline; }
.chat-bubble img { display: block; max-width: 100%; max-height: 360px; margin-top: 6px; border-radius: var(--r-md); cursor: zoom-in; }
.chat-quote { display: flex; justify-content: start; justify-self: start; gap: 5px; max-width: min(100%, 28rem); height: auto; min-height: 24px; padding: 2px 6px; border: 0; border-radius: 6px; background: transparent; color: var(--text-2); font-size: 12px; font-weight: 400; line-height: 18px; text-align: left; white-space: nowrap; }
.user .chat-quote { justify-self: end; }
.chat-quote:hover:not(:disabled) { background: var(--surface-2); color: var(--text-2); }
.chat-quote strong { max-width: 40%; }
.chat-quote strong, .chat-quote span { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.chat-task-refs { display: flex; flex-wrap: wrap; gap: 4px; max-width: 100%; }
.user .chat-task-refs { justify-content: flex-end; }
.chat-task-ref { display: inline-flex; align-items: center; gap: 4px; max-width: min(100%, 22rem); height: auto; min-height: 22px; padding: 2px 7px; border: 1px solid var(--border); border-radius: 999px; background: var(--surface); color: var(--text-2); font-size: 11.5px; font-weight: 400; }
.chat-task-ref:hover:not(:disabled) { border-color: var(--accent); color: var(--accent-text); }
.chat-task-ref .ref-seq { flex: none; color: var(--muted); font-weight: 600; font-variant-numeric: tabular-nums; }
.chat-task-ref .ref-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chat-chain-tag { flex: none; padding: 0 4px; border-radius: 4px; background: var(--surface-3); color: var(--text-2); font-size: 10.5px; font-weight: 600; font-variant-numeric: tabular-nums; }
.chat-bubble-links { display: grid; grid-template-columns: minmax(0, 1fr); gap: 2px; min-width: 0; }
.chat-bubble-links:not(:first-child) { margin-top: 7px; padding-top: 6px; border-top: 1px solid var(--border); }
.chat-bubble-link { display: flex; align-items: center; justify-content: flex-start; gap: 5px; width: calc(100% + 8px); min-width: 0; height: auto; min-height: 24px; margin: 0 -4px; padding: 2px 4px; border: 0; border-radius: 6px; background: transparent; color: var(--accent-text); font-size: 12px; font-weight: 500; line-height: 1.45; text-align: left; }
.chat-bubble-link:hover:not(:disabled) { background: var(--accent-softer); color: var(--accent); }
.chat-bubble-link:hover:not(:disabled) .chat-link-text { text-decoration: underline; text-underline-offset: 2px; }
.chat-bubble-link:disabled { color: var(--muted); opacity: .75; }
.chat-bubble-link > .icon-svg { flex: none; opacity: .85; }
.chat-bubble-link > .icon-svg:last-child { color: var(--faint); }
.chat-bubble-link > .badge { flex: none; }
.chat-review-state, .chat-review-reason { margin:0 0 5px; padding:5px 8px; border-left:2px solid var(--border-strong); color:var(--text-2); font-size:12px; overflow-wrap:anywhere; }
.chat-review-state small { display:block; margin-top:4px; }
.chat-version-card { display: grid; grid-template-columns: minmax(0, 1fr); gap: 5px; min-width: 0; max-width: 100%; }
.chat-vh-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px 8px; min-width: 0; max-width: 100%; }
.chat-vh-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; min-width: 0; max-width: 100%; flex: 1 1 auto; }
.chat-vh-title { min-width: 0; max-width: 100%; color: var(--text); font-size: 13px; font-weight: 650; line-height: 1.35; overflow-wrap: anywhere; }
.chat-vh-status { flex: 0 1 auto; max-width: 100%; padding: 1px 6px; border-radius: 999px; background: var(--surface-3); color: var(--text-2); font-size: 11px; font-weight: 550; line-height: 1.45; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.chat-vh-status.tone-ok { background: var(--ok-soft, color-mix(in srgb, var(--ok) 14%, transparent)); color: var(--ok); }
.chat-vh-status.tone-warn { background: var(--warn-soft, color-mix(in srgb, var(--warn) 14%, transparent)); color: var(--warn); }
.chat-vh-status.tone-info { background: var(--accent-softer); color: var(--accent-text); }
.chat-vh-status.tone-danger { background: var(--danger-soft); color: var(--danger); }
.chat-vh-nav { flex: none; display: inline-flex; align-items: center; gap: 2px; margin-left: auto; max-width: 100%; padding: 1px; border: 1px solid var(--border); border-radius: 999px; background: var(--surface); }
.chat-vh-btn { display: inline-flex; align-items: center; justify-content: center; width: 22px; height: 22px; min-width: 22px; min-height: 22px; padding: 0; border: 0; border-radius: 999px; background: transparent; color: var(--text-2); }
.chat-vh-btn:hover:not(:disabled) { background: var(--accent-softer); color: var(--accent); }
.chat-vh-btn:disabled { opacity: .35; cursor: default; }
.chat-vh-count { padding: 0 4px; color: var(--text-2); font-size: 11px; font-weight: 600; font-variant-numeric: tabular-nums; white-space: nowrap; }
.chat-vh-body { min-width: 0; max-width: 100%; overflow-anchor: none; }
.chat-vh-body :deep(.message-text) { font-size: 13.5px; line-height: 1.55; }
.chat-vh-body :deep(.markdown > :first-child), .chat-vh-body :deep(p:first-child) { margin-top: 0; }
.chat-vh-body :deep(.markdown > :last-child), .chat-vh-body :deep(p:last-child) { margin-bottom: 0; }
.chat-version-link { justify-self: start; width: auto; max-width: 100%; margin: 0; padding-inline: 7px; background: var(--accent-softer); font-variant-numeric: tabular-nums; }
.chat-decisions { display: flex; flex-wrap: wrap; gap: 8px; margin: 10px 0 4px; }
.chat-decision { display: grid; gap: 4px; min-height: 36px; height: auto; padding: 8px 12px; text-align: left; white-space: normal; overflow-wrap: anywhere; border: 1px solid var(--border); border-radius: 10px; background: var(--surface); color: var(--text-1); }
.chat-decision span { color: var(--text-2); font-size: 12px; line-height: 1.5; }
.chat-decision:hover:not(:disabled), .chat-decision:focus-visible { border-color: var(--accent); background: var(--accent-soft); }
.chat-quick-actions { display: flex; flex-wrap: wrap; gap: 6px; padding-top: 2px; }
.chat-quick-action { display: inline-flex; align-items: center; gap: 5px; min-height: 28px; padding: 0 10px; border: 1px solid var(--border); border-radius: 999px; background: var(--surface); color: var(--text-1); font-size: 12px; font-weight: 550; }
.chat-quick-action.primary { border-color: var(--accent); background: var(--accent-soft); color: var(--accent-text); }
.chat-quick-action:hover:not(:disabled) { border-color: var(--accent); background: var(--accent); color: #fff; }
.chat-quick-action:disabled { opacity: .6; cursor: default; }
.chat-link-text { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.chat-step-error { margin: 0; color: var(--danger); font-size: 12px; }
.chat-export { display: grid; justify-items: start; gap: 4px; width: 100%; }
.chat-export-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.chat-export-toggle { gap: 6px; min-height: 30px; padding: 0 8px; border-color: var(--border); background: var(--surface); color: var(--text-2); font-size: 12px; font-weight: 500; }
.chat-export-toggle:hover:not(:disabled) { border-color: var(--accent); background: var(--accent-softer); color: var(--accent); }
.chat-export-menu { display: flex; flex-wrap: wrap; gap: 4px; }
.chat-export-menu button { min-height: 28px; padding: 0 10px; border-color: var(--border); background: var(--surface); font-size: 12px; }
.chat-export-error { margin: 0; color: var(--danger); font-size: 12px; }
.chat-bubble :deep(.markdown-table) { max-width: 100%; }
.chat-bubble :deep(.markdown-body img) { max-width: 100%; max-height: 360px; height: auto; }
@media (hover: none), (pointer: coarse) {
  .chat-reply { opacity: .78; min-width: 36px; min-height: 36px; padding: 0 8px; }
  .reply-label { display: none; }
  .chat-message.continued { margin-top: 2px; }
  .chat-message.continued .chat-heading {
    position: static;
    align-self: flex-start;
    padding: 0;
    border: 0;
    border-radius: 0;
    background: transparent;
    box-shadow: none;
    opacity: .78;
    pointer-events: auto;
  }
  .chat-message.user.continued .chat-heading { align-self: flex-end; }
  .chat-message.continued .chat-reply { min-height: 36px; }
  .chat-bubble-link, .chat-topic-header { min-height: 38px; padding-top: 4px; padding-bottom: 4px; }
  .chat-vh-btn { width: 28px; height: 28px; min-width: 28px; min-height: 28px; }
  .chat-export-toggle, .chat-export-menu button { min-height: 38px; }
}
@media (max-width: 767px) {
  .chat-message { margin-bottom: 12px; }
  .chat-heading { gap: 4px; min-width: 0; }
  .chat-heading time { font-variant-numeric: tabular-nums; }
  .chat-avatar { border-radius: var(--mobile-radius); }
  .chat-avatar.author-link { min-height: var(--chat-avatar); }
  .chat-heading .reply-label { display: none; }
  .chat-heading strong, .chat-heading .author-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  /* Use the gaps on either side of the heading as part of the tap target. */
  .chat-message .chat-heading .chat-reply { flex: none; width: 34px; min-width: 34px; min-height: 34px; padding: 0; margin-block: -4px; }
  .chat-reply :deep(.icon-svg) { width: 15px; height: 15px; }
  .chat-bubble { padding: 9px 12px; }
  .chat-bubble :deep(.message-text) { font-size: 15px; }
  .chat-quick-action, .chat-decision, .chat-export-menu button, .chat-export-toggle, .chat-vh-btn { min-height: var(--mobile-control); }
  .chat-vh-btn { min-width: var(--mobile-control); }
  .chat-message.continued { margin-top: -12px; }
  .chat-message.continued .chat-heading { top: -16px; }
  .chat-content { max-width: min(100% - var(--chat-avatar) - var(--chat-gap), 580px); }
  .user .chat-content { max-width: 84%; }
  .user.authored .chat-content { max-width: min(100% - var(--chat-avatar) - var(--chat-gap), 78%); }
}
@media (max-width: 767px) and (hover: none), (max-width: 767px) and (pointer: coarse) {
  .chat-message.continued { margin-top: 2px; }
}
</style>
