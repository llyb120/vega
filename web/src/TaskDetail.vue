<script setup vapor>
import { computed, defineVaporAsyncComponent, nextTick, onBeforeUnmount, ref, shallowRef, useId, watch } from "vue";
import Icon from "./Icon.vue";
import MessageText from "./MessageText.vue";
import ReportReading from "./ReportReading.vue";
import { fileVerificationAssets, verificationAnchored } from "./verification-media.js";
import StepOutputTimeline from "./StepOutputTimeline.vue";
import DeliveryVersions from "./DeliveryVersions.vue";
import HostAcceptancePanel from "./HostAcceptancePanel.vue";
import { isFinalDeliveryVersionStatus } from "../../shared/delivery-version-history";
import { displayDeliveryReviewLabel, displayDeliveryReviewReason } from "../../shared/delivery-review-mode";
import DraftReportActions from "./DraftReportActions.vue";
import ConversationArtifacts from "./ConversationArtifacts.vue";
import ArtifactAnnotations from "./ArtifactAnnotations.vue";
import { DELIVERY } from "../../shared/artifact-annotations";
import FileCard from "./FileCard.vue";
import PreviewCard from "./PreviewCard.vue";
import TaskAssistCard from "./TaskAssistCard.vue";
import { inlineTaskAssist, partialTaskAssist } from "../../shared/task-assist";
import RequirementHistory from "./RequirementHistory.vue";
import TaskChainTree from "./TaskChainTree.vue";
import ScheduleRunHistory from "./ScheduleRunHistory.vue";
import { deliveryReviewLabel, deliveryReviewReasonText, isPendingDeliveryReview } from "../../shared/delivery-review-mode";
import { safeExternalUrl } from "../../shared/task-assist";
import { resolveStepOutputIndex, stepOutputTimeline } from "../../shared/step-output.js";
import { formatBeijing } from "../../shared/time";
import { scheduleRules } from "../../shared/schedule-supplements";
import { formatRepeatLabel } from "../../shared/schedule-calendar";
import {
  formatScheduleStatsSummary,
  isEnded,
  isPartialDelivery,
  isRunningTask,
  isScheduleRun,
  isScheduleTemplate,
  planProgress,
  planStepGateLabel,
  scheduleAuditActionLabel,
  scheduleAuditSourceLabel,
  scheduleRunStatusLabel,
  scheduleRunStatusTone,
  scheduleTemplateStatusLabel,
  scheduleTemplateStatusTone,
  taskLabel,
  taskTone,
} from "./task-status";
import { canPreviewHtml, deliveryVersionPath, exportTitleOf } from "./export-meta.js";
import { previewHtml, submitHtmlPreviewForm } from "./html-preview.js";
import { exportResult } from "./export-result.js";
import { readFrozenVersion,captureFrozenAppendix,frozenVersionDocument } from "./version-export.js";
import { formatChunkLoadError } from "./chunk-recovery.js";
import { filesArchiveBase } from "./markdown.js";
import { deliveryView, parseTaskResultSections, taskExportMarkdown } from "./task-result-format.js";
const BrowserView = defineVaporAsyncComponent(() => import("./BrowserView.vue"));
const props = defineProps({ stageHistory: Boolean, continuous: Boolean, task: Object, chainTasks: { type: Array, default: () => [] }, activeScheduleRun: Object, act: Function, readonly: Boolean, canApprove: { type: Boolean, default: undefined }, back: Boolean, backLabel:String, saveMemory: Function, employeeId: String, groupId: String, api: Function, csrf: String, clients: Array, handoff: Function, canOpenBrowser: Boolean, canOperateBrowser: { type: Boolean, default: undefined }, canOpenAllTabs: { type: Boolean, default: undefined }, canSubmitCredential: Boolean, canManageSchedule: Boolean, initialView: { type: String, default: "detail" }, artifactTarget: { type: Object, default: null }, loadingArtifacts: Boolean });
const emit = defineEmits(["inspect", "back", "select-task", "quote-task", "open-browser", "open-settings", "edit-schedule", "schedule-changed", "credential-submitted"]);
const busy = ref(false), activeAction = ref(""), scheduleBusy = ref(""), scheduleError = ref(""), exportOpen = ref(false), exporting = ref(false), exportError = ref(""), exportWrap = ref(null), settleSelected = ref([]), settling = ref(false), settledIds = ref([]), settleFeedback = ref(""), settleFeedbackError = ref(false), clientId = ref("");
let settleNoticeTimer = 0, artifactHighlightTimer = 0;
const canShowBrowser = computed(() => !!props.canOpenBrowser && !!props.api && !!props.employeeId);
const effectiveCanOperateBrowser = computed(() =>
  props.canOperateBrowser !== undefined ? !!props.canOperateBrowser : !!props.canOpenBrowser && !props.readonly,
);
const effectiveCanOpenAllTabs = computed(() =>
  props.canOpenAllTabs !== undefined ? !!props.canOpenAllTabs : !props.groupId && !!props.canOpenBrowser,
);
const canHandleAttention = computed(() => (props.canApprove !== undefined ? props.canApprove : !props.readonly && props.task?.canApprove !== false && props.task?.canControl !== false));
const reviewPending = computed(() => isPendingDeliveryReview(props.task));
const reviewLabel = computed(() => displayDeliveryReviewLabel(props.task.deliveryReviewStatus));
const reviewReason = computed(() => displayDeliveryReviewReason(props.task.deliveryReviewReason));
const liveVersion = computed(() => {
  const latest = props.task.deliveryVersions?.at(-1);
  const failedDraft = !showPartial.value && ["review_paused", "waiting"].includes(props.task.status) &&
    ["review_unavailable", "review_gaps"].includes(props.task.deliveryReviewStatus) && ["gaps", "unavailable", "reviewing"].includes(latest?.status);
  const activeDraft = (props.task.status === "running" || reviewPending.value) && ["reviewing", "gaps"].includes(latest?.status);
  return !props.task.supplementPending && (activeDraft || failedDraft) ? latest : null;
});
const showPartial = computed(() => !reviewPending.value && (props.task.partialReport?.kind === "draft" || (props.task.status === "approval" && !!props.task.partialDelivery) ||
  (props.task.status === "stopped" && !!(props.task.reviewHold?.refs?.length || props.task.hasReviewDraft || props.task.partialReport?.text)) ||
  (props.task.status === "review_paused" && (!!props.task.unverifiedDraftVersion || props.task.waitingAssist?.reviewDraft)) ||
  (props.task.status === "waiting" && (!!props.task.unverifiedDraftVersion || props.task.waitingAssist?.reviewDraft || partialTaskAssist(props.task)))));
const draft = ref(null), draftLoading = ref(false), draftError = ref(""), confirmUnverifiedDraft = ref(false);
// Private task projections do not carry group-specific permission flags.
const canDecideFinalOffer = computed(() => props.task.canControl !== false && props.task.canDecideFinalOffer !== false);
const specializedHold = computed(() => Boolean(props.task.reviewHold?.verifier || props.task.reviewHold?.decision || props.task.reviewHold?.replyTooLong || props.task.reviewHold?.repair));
const retiredDraft = computed(() => !props.task.hostAcceptance && !specializedHold.value && !partialTaskAssist(props.task) &&
  (reviewPending.value || props.task.deliveryReviewReason?.includes("retired_independent_review") ||
   ["review_unavailable", "review_gaps"].includes(props.task.deliveryReviewStatus) ||
   props.task.waitingAssist?.reviewDraft && props.task.waitingAssist?.quickActions?.some(action=>(action.reply||action.label)==="重试复核")) &&
  // A genuine user choice/form (including an old coding decision) stays actionable.
  (!["choice","form","credential","approval"].includes(props.task.waitingAssist?.kind) ||
    props.task.deliveryReviewReason?.includes("retired_independent_review"))
);
// Preserve exact historic user acceptance and new explicit objection offers,
 // never give an unreviewed provisional/migrated pending draft a bypass.
const canAcceptUnverifiedOffer = computed(() => Boolean(
  ["waiting","review_paused"].includes(props.task.status) && props.task.unverifiedDraftVersion &&
  !props.readonly && props.act && canDecideFinalOffer.value && !reviewPending.value && props.task.deliveryReviewStatus !== "pending_review" &&
  !props.task.deliveryReviewReason?.some(code=>code === "retired_independent_review" || code === "private_provisional") &&
  (!props.task.hostAcceptance || props.task.hostAcceptance.kind === "host_partial")
));
const unverifiedDraftReady = computed(() => canAcceptUnverifiedOffer.value &&
  !!draft.value?.text && draft.value.unverifiedVersion === props.task.unverifiedDraftVersion);
watch([() => props.task.id, () => props.task.status, () => props.task.unverifiedDraftVersion, () => props.task.hostAcceptance?.digest], () => { confirmUnverifiedDraft.value = false; });
let draftRequest = 0;
async function loadPartialReport() {
  const request = ++draftRequest;
  const { task, employeeId, groupId, api } = props;
  draft.value = task.partialReport || null;
  draftLoading.value = false;
  draftError.value = "";
  if ((!showPartial.value && !reviewPending.value) || draft.value || !canHandleAttention.value || !api || !employeeId) return;
  const employee = encodeURIComponent(employeeId), id = encodeURIComponent(task.id);
  const path = groupId ? "/groups/" + encodeURIComponent(groupId) + "/tasks/" + employee + "/" + id
    : "/employees/" + employee + "/tasks/" + id + "?stepSummaries=1";
  draftLoading.value = true;
  try {
    const now = await api(path);
    if (request === draftRequest && now?.id === task.id && now.status === task.status &&
        now.waiting === task.waiting && now.approval === task.approval) draft.value = now.partialReport || null;
  } catch {
    if (request === draftRequest) draftError.value = "报告加载失败";
  } finally {
    if (request === draftRequest) draftLoading.value = false;
  }
}
watch([showPartial, reviewPending, canHandleAttention, () => props.employeeId, () => props.groupId, () => props.task.id,
  () => props.task.waiting, () => props.task.approval, () => props.task.partialOfferVersion, () => props.task.unverifiedDraftVersion, () => props.task.partialReport?.text], loadPartialReport, { immediate: true });
const latestRequirement = computed(() => props.task?.requirementHistory?.at(-1) || null);
const showRequirementsTab = computed(() => Boolean(latestRequirement.value));
const hasRequirementQuestion = computed(() => Boolean(latestRequirement.value?.question && props.task?.status === "waiting"));
const matchesArtifactTarget = (target) => !!target && (!target.taskId || target.taskId === props.task?.id);
const resolveInitialView = () => {
  if (matchesArtifactTarget(props.artifactTarget)) return "artifacts";
  if (props.initialView === "browser" && canShowBrowser.value) return "browser";
  if (props.initialView === "requirements" && showRequirementsTab.value) return "requirements";
  if (props.initialView === "artifacts") return "artifacts";
  return "detail";
};
const activeView = ref(resolveInitialView());
const detailRoot = ref(null);
function selectView(view) {
  if (view === activeView.value) return;
  if (window.matchMedia("(max-width: 767px), (max-width: 1023px) and (max-height: 500px)").matches && detailRoot.value?.parentElement) {
    detailRoot.value.parentElement.scrollTop = 0;
  }
  activeView.value = view;
}
const canShowStages = computed(() => props.stageHistory && props.task.continuousDelivery === true && props.employeeId && props.api && !props.groupId &&
  !props.task.group && !props.task.schedule && !props.task.scheduleTemplateId && !props.task.spawnedFromScheduleTemplateId);
const multipleStages = computed(() => canShowStages.value && !!props.task.chainId);
const currentOnly = ref(matchesArtifactTarget(props.artifactTarget));
function openStageSource(id) {
  if (id === props.task.id) activeView.value = "detail";
  else emit("select-task", id);
}
const browserTarget = ref(null), assistDismissed = ref(false);
const pendingArtifactTarget = ref(matchesArtifactTarget(props.artifactTarget) ? props.artifactTarget : null);
const highlightedArtifactKey = ref("");
const artifactsStepsEl = ref(null);
let browserTargetSeq = 0;
const suggestions = computed(() => props.task.memorySuggestions || []);
watch(() => props.task.id, () => {
  annotationTargets.value = null;
  activeAction.value = "";
  scheduleBusy.value = "";
  scheduleError.value = "";
  exportOpen.value = false;
  exportError.value = "";
  clientId.value = "";
  settledIds.value = [];
  settleFeedback.value = "";
  settleFeedbackError.value = false;
  activeView.value = resolveInitialView();
  currentOnly.value = matchesArtifactTarget(props.artifactTarget);
  pendingArtifactTarget.value = matchesArtifactTarget(props.artifactTarget) ? props.artifactTarget : null;
  highlightedArtifactKey.value = "";
  clearTimeout(artifactHighlightTimer);
  browserTarget.value = null;
  assistDismissed.value = false;
});
watch(() => props.artifactTarget, (target) => {
  if (!matchesArtifactTarget(target)) return;
  activeView.value = "artifacts";
  currentOnly.value = true;
  pendingArtifactTarget.value = target;
});
watch(canShowBrowser, (ok) => { if (!ok && activeView.value === "browser") activeView.value = "detail"; });
watch(showRequirementsTab, (ok) => { if (!ok && activeView.value === "requirements") activeView.value = "detail"; });
const hasAssistBrowser = computed(() => props.task.status === "waiting" && !!props.task.waitingAssist?.browser);
const defaultOpenUrl = computed(() => safeExternalUrl(props.task.waitingAssist?.browser?.url) || "");
const effectiveBrowserTarget = computed(() => {
  if (browserTarget.value) return browserTarget.value;
  if (!assistDismissed.value && hasAssistBrowser.value) {
    const browser = props.task.waitingAssist.browser;
    return {
      taskId: props.task.id,
      taskTitle: props.task.title || props.task.text,
      tabTag: browser.tabTag || "",
      url: browser.url || "",
      title: browser.title || "",
      kind: props.task.waitingAssist?.kind || "browser_action",
    };
  }
  return null;
});
function taskBrowserApi(path, method = "GET", data) {
  const base = props.groupId
    ? `/groups/${encodeURIComponent(props.groupId)}/tasks/${encodeURIComponent(props.employeeId)}/${encodeURIComponent(props.task.id)}/chrome`
    : `/employees/${encodeURIComponent(props.employeeId)}/tasks/${encodeURIComponent(props.task.id)}/chrome`;
  return props.api(path.replace(/^\/chrome/, base), method, data);
}
function openTaskBrowser(payload) {
  if (!canShowBrowser.value) {
    emit("open-browser", payload);
    return;
  }
  assistDismissed.value = false;
  if (payload) {
    browserTarget.value = { ...payload, seq: ++browserTargetSeq };
  }
  activeView.value = "browser";
}
function openEmployeeAllTabs() {
  const browser = props.task.waitingAssist?.browser;
  emit("open-browser", {
    employeeId: props.employeeId,
    taskId: props.task.id,
    taskTitle: props.task.title || props.task.text,
    tabTag: browser?.tabTag || "",
    url: browser?.url || "",
    title: browser?.title || "",
    kind: props.task.waitingAssist?.kind || "browser_action",
  });
}
async function completeTaskAssist({ reply }) {
  if (!canHandleAttention.value || !reply) return;
  await submitAnswer(reply);
  browserTarget.value = null;
  assistDismissed.value = true;
  activeView.value = "detail";
}
watch(suggestions, (rows) => {
  const done = new Set(settledIds.value);
  settleSelected.value = rows.filter((item) => !done.has(item.id)).map((item) => item.id);
}, { immediate: true });
function toggleSettle(id) {
  settleSelected.value = settleSelected.value.includes(id) ? settleSelected.value.filter((x) => x !== id) : [...settleSelected.value, id];
}
async function settleMemories() {
  if (!props.saveMemory || settling.value || !settleSelected.value.length) return;
  const targets = suggestions.value.filter((row) => settleSelected.value.includes(row.id));
  if (!targets.length) return;
  settling.value = true;
  settleFeedback.value = "";
  settleFeedbackError.value = false;
  clearTimeout(settleNoticeTimer);
  try {
    let settled = [];
    if (targets.length > 1 && props.api && props.employeeId && !props.groupId) {
      const rest = targets.slice(0, -1);
      const last = targets[targets.length - 1];
      const basePath = `/employees/${encodeURIComponent(props.employeeId)}`;
      const headResults = await Promise.allSettled(
        rest.map((item) =>
          props.api(basePath, "POST", {
            action: "memory_propose",
            source: "ui",
            id: item.id,
            claim: item.claim,
            memoryKind: item.kind,
          }).then(() => item.id),
        ),
      );
      const tailResult = await Promise.allSettled([
        Promise.resolve(props.saveMemory({
          id: last.id,
          claim: last.claim,
          memoryKind: last.kind,
          source: "ui",
        })).then((ok) => {
          if (ok === false) throw Error("写入失败");
          return last.id;
        }),
      ]);
      settled = [...headResults, ...tailResult];
    } else {
      settled = await Promise.allSettled(
        targets.map((item) =>
          Promise.resolve(props.saveMemory({
            id: item.id,
            claim: item.claim,
            memoryKind: item.kind,
            source: "ui",
          })).then((ok) => {
            if (ok === false) throw Error("写入失败");
            return item.id;
          }),
        ),
      );
    }
    const okIds = settled.filter((r) => r.status === "fulfilled").map((r) => r.value);
    const failCount = settled.length - okIds.length;
    if (okIds.length) {
      const done = new Set([...settledIds.value, ...okIds]);
      settledIds.value = [...done];
      settleSelected.value = settleSelected.value.filter((id) => !done.has(id));
    }
    if (failCount === 0) {
      settleFeedbackError.value = false;
      settleFeedback.value = `已成功写入 ${okIds.length} 条记忆`;
    } else if (okIds.length > 0) {
      settleFeedbackError.value = true;
      settleFeedback.value = `已写入 ${okIds.length} 条记忆，${failCount} 条写入失败，可重试`;
    } else {
      settleFeedbackError.value = true;
      settleFeedback.value = "记忆写入失败，请重试";
    }
    settleNoticeTimer = setTimeout(() => { settleFeedback.value = ""; }, 4500);
  } finally { settling.value = false; }
}
function onExportOutside(event) {
  if (exportOpen.value && exportWrap.value && !exportWrap.value.contains(event.target)) {
    exportOpen.value = false;
  }
}
function onExportEscape(event) {
  if (event.key === "Escape" && exportOpen.value) {
    event.preventDefault();
    exportOpen.value = false;
  }
}
function detachExportListeners() {
  document.removeEventListener("pointerdown", onExportOutside, true);
  window.removeEventListener("keydown", onExportEscape, true);
}
watch(exportOpen, (open) => {
  if (open) {
    document.addEventListener("pointerdown", onExportOutside, true);
    window.addEventListener("keydown", onExportEscape, true);
  } else {
    detachExportListeners();
  }
});
onBeforeUnmount(() => {
  clearTimeout(settleNoticeTimer);
  detachExportListeners();
});
const ended = computed(() => isEnded(props.task.status));
const isTemplate = computed(() => isScheduleTemplate(props.task));
const isChildRun = computed(() => isScheduleRun(props.task));
const templatePaused = computed(() => isTemplate.value && props.task.status === "stopped");
const activeChildId = computed(() => props.activeScheduleRun?.id || props.task?.scheduleStats?.activeRunId || "");
const activeChildStatus = computed(() => props.activeScheduleRun?.status || props.task?.scheduleStats?.activeRunStatus || "");
const hasActiveChild = computed(() => Boolean(activeChildId.value && activeChildStatus.value && !isEnded(activeChildStatus.value)));
const activeChildDeferred = computed(() => hasActiveChild.value && activeChildStatus.value === "deferred");
const activeChildNextCheckAt = computed(() => {
  const raw = props.activeScheduleRun?.nextCheckAt || props.task?.scheduleStats?.activeRunNextCheckAt || 0;
  return Number.isFinite(Number(raw)) && Number(raw) > 0 ? Number(raw) : 0;
});
const activeChildWaitCount = computed(() => {
  const raw = props.activeScheduleRun?.waitCount ?? props.task?.scheduleStats?.activeRunWaitCount ?? 0;
  return Number.isFinite(Number(raw)) && Number(raw) > 0 ? Number(raw) : 0;
});
const activeChildHandoffPending = computed(() =>
  Boolean(props.activeScheduleRun?.waitYieldToNextCycle || props.task?.scheduleStats?.activeRunHandoffPending),
);
const activeChildCheckpoint = computed(() =>
  String(props.activeScheduleRun?.checkpoint || props.task?.scheduleStats?.activeRunCheckpoint || "").trim(),
);
const activeChildArchiveBase = computed(() => filesArchiveBase(props.employeeId, activeChildId.value || props.task?.id));
const childNextCheckAt = computed(() => {
  const raw = props.task?.nextCheckAt || 0;
  return Number.isFinite(Number(raw)) && Number(raw) > 0 ? Number(raw) : 0;
});
const childWaitCount = computed(() => {
  const raw = props.task?.waitCount || 0;
  return Number.isFinite(Number(raw)) && Number(raw) > 0 ? Number(raw) : 0;
});
const standingRules = computed(() => {
  const { active, archived } = scheduleRules(props.task?.scheduleSupplements || []);
  return { active, archived: [...(props.task?.scheduleSupplementHistory || []), ...archived] };
});
const scheduleAuditRows = computed(() =>
  Array.isArray(props.task?.scheduleAudit) ? [...props.task.scheduleAudit].reverse() : [],
);
function auditStatusLabel(status, recurring) {
  if (!status) return "";
  if (recurring && status === "deferred") return "待触发";
  if (recurring && status === "stopped") return "已暂停";
  return taskLabel(status);
}
function formatAuditSide(side, recurring) {
  if (!side) return "";
  const parts = [];
  if ("repeat" in side) {
    parts.push(side.repeat ? formatRepeatLabel(side.repeat) : "仅一次");
  }
  if (side.dueAt && (!side.repeat || !parts.length)) {
    parts.push(formatBeijing(side.dueAt));
  }
  if (!parts.length && side.status) {
    parts.push(auditStatusLabel(side.status, recurring));
  }
  return parts.join(" · ");
}
function formatAuditTransition(entry) {
  if (!entry) return "";
  const recurring = Boolean(entry.before?.repeat || entry.after?.repeat || isTemplate.value);
  const beforeHasRepeat = Boolean(entry.before && "repeat" in entry.before);
  const afterHasRepeat = Boolean(entry.after && "repeat" in entry.after);
  if (beforeHasRepeat || afterHasRepeat) {
    const bRep = beforeHasRepeat ? (entry.before.repeat ? formatRepeatLabel(entry.before.repeat) : "仅一次") : "";
    const aRep = afterHasRepeat ? (entry.after.repeat ? formatRepeatLabel(entry.after.repeat) : "仅一次") : "";
    if (bRep && aRep && bRep !== aRep) return `${bRep} → ${aRep}`;
    if (bRep && aRep && bRep === aRep) {
      if (entry.before?.dueAt && entry.after?.dueAt && entry.before.dueAt !== entry.after.dueAt) {
        return `${aRep}（${formatBeijing(entry.before.dueAt)} → ${formatBeijing(entry.after.dueAt)}）`;
      }
      if (entry.before?.status && entry.after?.status && entry.before.status !== entry.after.status) {
        return `${auditStatusLabel(entry.before.status, recurring)} → ${auditStatusLabel(entry.after.status, recurring)}`;
      }
      return aRep;
    }
    if (!bRep && aRep) return aRep;
    if (bRep && !aRep) return `${bRep} → 无`;
  }
  if (entry.before?.dueAt && entry.after?.dueAt && entry.before.dueAt !== entry.after.dueAt) {
    return `${formatBeijing(entry.before.dueAt)} → ${formatBeijing(entry.after.dueAt)}`;
  }
  if (entry.before?.status && entry.after?.status && entry.before.status !== entry.after.status) {
    return `${auditStatusLabel(entry.before.status, recurring)} → ${auditStatusLabel(entry.after.status, recurring)}`;
  }
  const bText = formatAuditSide(entry.before, recurring);
  const aText = formatAuditSide(entry.after, recurring);
  if (bText && aText && bText !== aText) return `${bText} → ${aText}`;
  return aText || bText || "";
}
const canControlSchedule = computed(() =>
  isTemplate.value &&
  !props.readonly &&
  !props.groupId &&
  props.task.status !== "sealed" &&
  !!props.api &&
  !!props.employeeId &&
  (props.canManageSchedule !== false),
);
const displayStatusLabel = computed(() =>
  isTemplate.value
    ? scheduleTemplateStatusLabel(props.task, props.activeScheduleRun)
    : isChildRun.value
      ? scheduleRunStatusLabel(props.task)
      : taskLabel(props.task),
);
const displayStatusTone = computed(() =>
  isTemplate.value
    ? scheduleTemplateStatusTone(props.task, props.activeScheduleRun)
    : isChildRun.value
      ? scheduleRunStatusTone(props.task)
      : taskTone(props.task),
);
const displayPulse = computed(() =>
  isTemplate.value
    ? Boolean(activeChildStatus.value && isRunningTask(activeChildStatus.value))
    : isRunningTask(props.task),
);
const repeatRuleLabel = computed(() => (props.task?.schedule?.repeat ? formatRepeatLabel(props.task.schedule.repeat) : ""));
const scheduleStatsText = computed(() => formatScheduleStatsSummary(props.task?.scheduleStats));
const childTriggerLabel = computed(() =>
  props.task?.scheduleTrigger === "manual"
    ? "手动触发"
    : props.task?.scheduleTrigger === "queued_catchup"
      ? "顺延补跑"
      : "",
);
const resumable = computed(() => !isTemplate.value && activeAction.value !== "stop" && props.task.status === "failed");
const progress = computed(() => planProgress(props.task.plan));
const annotationTargets = ref(null), initialImage = ref(null);
function openAnnotations(targets, image) {
  initialImage.value = image || null;
  annotationTargets.value = targets;
}
const canAnnotate = computed(() => !props.readonly && !!props.act && !isTemplate.value &&
  !["cancelled", "sealed"].includes(props.task.status) && (props.task.status !== "approval" || !!props.task.partialDelivery));
function noteCount(targets) {
  return (props.task.artifactReviews || []).reduce((count, r) => count + (targets.includes(r.target) ? r.notes.length : 0), 0);
}
const annotateDeliveryImage = computed(() => props.task.status === "done" && canAnnotate.value
  ? image => openAnnotations([DELIVERY], image) : undefined);
const deliveryNotes = computed(() => noteCount([DELIVERY]));
function annotated(result) {
  annotationTargets.value = null;
  if (result.id) emit("select-task", result.id);
  else if (result.quoteTask) emit("quote-task", { task: props.task, intent: props.task.status === "done" ? "follow_up" : "retry", annotated: true });
}
// The report on this page is the accepted task result, not the newest
// draft in the artifacts tab. Its frozen host digest identifies the exact
// published version. Never fall back to an arbitrary version/last index.
const currentReportVersion = computed(() => {
  const a=props.task?.hostAcceptance;
  if(props.task?.status!=="done" || a?.factsVersion!==1 || a.semantic!=="not_performed" ||
    typeof a.digest!=="string" || !a.digest)return null;
  const matches=(props.task.deliveryVersions||[]).filter(v=>typeof v.id==="string" && v.id &&
    isFinalDeliveryVersionStatus(v.status) && v.hostAcceptance?.digest===a.digest);
  return matches.length===1?matches[0]:null;
});
// A frozen publication is loaded only when its report is actually read.
const readingDetail=shallowRef(null),readingBody=ref(null);let readingRequest,readingEpoch=0,pendingReportPreview;
function resetReading(){readingEpoch++;pendingReportPreview?.close();pendingReportPreview=undefined;readingRequest?.controller.abort();readingRequest=undefined;readingDetail.value=null;}
watch([()=>props.employeeId,()=>props.groupId,()=>props.task?.id,()=>props.api,()=>currentReportVersion.value?.id,
  ()=>props.task?.hostAcceptance?.digest,()=>props.task?.summary,()=>props.task?.status,()=>props.task?.deliverable,()=>props.task?.result,()=>props.task?.completion,()=>props.task?.caveats,activeView],resetReading,{flush:"sync"});
onBeforeUnmount(resetReading);
function loadReading(recheck=false,includeEmpty=false){
  const v=currentReportVersion.value,a=props.task?.hostAcceptance,digest=a?.digest;
  if(!includeEmpty&&Array.isArray(a?.facts)&&!a.omittedCount&&!a.facts.some(f=>f?.proofRef))return;
  if(!v||!digest||!props.api||!props.employeeId||!props.task?.id)return;
  if(readingRequest)return readingRequest.promise;
  if(readingDetail.value&&!recheck)return readingDetail.value;
  const controller=new AbortController(),epoch=readingEpoch;
  const path=deliveryVersionPath({employeeId:props.employeeId,groupId:props.groupId,taskId:props.task.id},v.id);
  const req={controller,promise:null};readingRequest=req;
  req.promise=(async()=>{
    try{
      const d=await readFrozenVersion(props.api,path,v,controller.signal);
      if(epoch===readingEpoch&&!controller.signal.aborted&&d?.id===v.id&&typeof d.text==="string"&&d.hostAcceptance?.digest===digest){
        readingDetail.value=d;return d;
      }
    }catch{}finally{if(readingRequest===req)readingRequest=undefined;}
    if(epoch===readingEpoch)readingDetail.value=null;
    return null;
  })();
  return req.promise;
}
watch([()=>currentReportVersion.value?.id,activeView,readingBody],()=>{if(readingBody.value?.open)void loadReading();},{flush:"post"});
const reportCausalPanelId=useId(), reportCausalEl=ref(null), reportCausalView=ref("");
const reportCausalOpen=computed(()=>!!reportCausalView.value);
const reportCausalLoading=ref(false), reportCausalUnavailable=ref(""), reportCausal=shallowRef(null);
let reportCausalRequest;
function closeReportCausal() {
  reportCausalRequest?.abort();reportCausalRequest=undefined;
  reportCausalView.value="";reportCausalLoading.value=false;
  reportCausalUnavailable.value="";reportCausal.value=null;
}
watch([()=>props.employeeId,()=>props.groupId,()=>props.api,()=>props.task?.id,()=>props.task?.status,
  ()=>props.task?.hostAcceptance?.digest,()=>props.task?.summary,()=>props.task?.deliverable,()=>props.task?.result,
  ()=>currentReportVersion.value?.id,activeView],closeReportCausal,{flush:"sync"});
onBeforeUnmount(closeReportCausal);
async function openReportCausal(view = "graph") {
  if(reportCausalLoading.value || reportCausal.value)return;
  reportCausalUnavailable.value="";
  reportCausalView.value=view;
  const version=currentReportVersion.value, digest=props.task?.hostAcceptance?.digest;
  if(!version){
    reportCausalUnavailable.value=digest
      ? "无法确认当前报告对应的冻结版本，未读取其他版本的依据。"
      : "本版未留存可定位的证据关系，不会从其他版本或执行记录重建。";
  } else if(!props.employeeId||!props.task?.id||!props.api){
    reportCausalUnavailable.value="当前无法读取本版核对详情。";
  } else {
    const controller=new AbortController(),signal=controller.signal;
    reportCausalRequest=controller;reportCausalLoading.value=true;
    try {
      const detail=await loadReading(true,true);
      if(signal.aborted||reportCausalRequest!==controller)return;
      if(detail?.id!==version.id || typeof detail.text!=="string" ||
        detail.hostAcceptance?.digest!==digest || currentReportVersion.value?.id!==version.id){
        reportCausalUnavailable.value="本版冻结证据不可读取或与当前报告不符，未显示其他版本的记录。";
      } else {
        // Keep only the exact authorized presentation fields. The original
        // per-proof ACL is still enforced by HostAcceptancePanel's GET.
        reportCausal.value={versionId:version.id,acceptance:detail.hostAcceptance,index:detail.hostCausalIndex,issues:detail.hostCoverageIssues,requirementSources:detail.hostRequirementSources,requirementClaims:detail.hostRequirementClaims,requirementAssertions:detail.hostRequirementAssertions,reportCitations:detail.hostReportCitations,reportCitationGaps:detail.hostReportCitationGaps};
      }
    } catch {
      if(!signal.aborted&&reportCausalRequest===controller)reportCausalUnavailable.value="未能读取本版核对详情。记录可能已不可用，或当前无权查看。";
    } finally {
      if(reportCausalRequest===controller)reportCausalLoading.value=false;
    }
  }
  if(reportCausalOpen.value){
    await nextTick();
    reportCausalEl.value?.scrollIntoView?.({block:"nearest"});
  }
}

const stepOutputEntries = computed(() => stepOutputTimeline(props.task.stepOutputs, props.task.id, props.task));
const stepIcon = { completed: "check", in_progress: "play", blocked: "alert" };
const delivery = computed(() => deliveryView(props.task, parseTaskResultSections(props.task)));
const parsedResult = computed(() => delivery.value.sections);
watch([()=>currentReportVersion.value?.id,activeView,()=>delivery.value.lead,()=>parsedResult.value.mainContent],()=>{
  if(activeView.value==="detail"&&delivery.value.lead&&!parsedResult.value.mainContent)void loadReading();
},{immediate:true,flush:"post"});
const artifacts = computed(() => {
  const seen = new Set();
  const files = (props.task.deliverableFiles || []).filter(file => {
    const key = file.blobId || file.url;
    if (!key) return true;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { files, count: files.length + Number(!!props.task.preview?.url) };
});
const artifactTabCount = computed(() => (props.task?.stepOutputs?.length || 0) + artifacts.value.count + (props.task?.deliveryVersions?.length || 0));
const showArtifactsTab = computed(() => !isTemplate.value || artifactTabCount.value > 0 || activeView.value === "artifacts");
watch([activeView, pendingArtifactTarget, stepOutputEntries, () => props.loadingArtifacts], ([view, target, entries, loading]) => {
  if (view !== "artifacts" || !target || target.versionId) return;
  const rawIndex = resolveStepOutputIndex(props.task?.stepOutputs, target);
  if (rawIndex < 0) {
    if (!loading && entries.length && target.index == null && target.at == null) {
      pendingArtifactTarget.value = null;
    }
    return;
  }
  const entryIdx = entries.findIndex((item) => item.index === rawIndex);
  if (entryIdx < 0) return;
  const key = entries[entryIdx].key;
  pendingArtifactTarget.value = null;
  highlightedArtifactKey.value = key;
  clearTimeout(artifactHighlightTimer);
  artifactHighlightTimer = setTimeout(() => {
    if (highlightedArtifactKey.value === key) highlightedArtifactKey.value = "";
  }, 2600);
  void nextTick(() => {
    const root = artifactsStepsEl.value?.$el || artifactsStepsEl.value;
    const el = root?.querySelector?.(`[data-output-index="${rawIndex}"] .step-output`) || root?.querySelectorAll?.(".step-output")?.[entryIdx];
    el?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
  });
}, { immediate: true });
onBeforeUnmount(() => { clearTimeout(artifactHighlightTimer); });
const exportMarkdown = computed(() => taskExportMarkdown(props.task, delivery.value));
const archiveBase = computed(() => filesArchiveBase(props.employeeId, props.task?.id));
const canExport = computed(() => !!exportMarkdown.value);
const hasStageReport = computed(() => canShowStages.value && props.task.status === "done" &&
  (props.task.result || props.task.summary || canExport.value));
const canPreview = computed(() => canPreviewHtml(exportMarkdown.value));
// Capture the clicked publication before any permission read: selection A can
// change while its version request is in flight. Never resume by reading live B.
function exportSnapshot(){
  const epoch=readingEpoch,version=currentReportVersion.value,appendix=captureFrozenAppendix(props.task,version);
  const params={title:exportTitleOf(props.task.title||props.task.text),request:props.task.text,markdown:exportMarkdown.value,
    archiveBase:archiveBase.value,employeeId:props.employeeId,taskId:props.task.id,
    groupId:props.groupId||props.task.group?.groupId,csrf:props.csrf||undefined};
  const scope=()=>epoch===readingEpoch&&params.markdown===exportMarkdown.value;
  return {params,scope,addReading(d){return {...params,shouldPublish:scope,...(d&&frozenVersionDocument(d,version,appendix))};}};
}
async function runExport(format) {
  if(exporting.value)return;
  const snap=exportSnapshot();exporting.value=true;exportError.value="";
  try{
    let d;
    if(["html","pdf"].includes(format))d=await loadReading(true);
    if(!snap.scope())return;
    if(d===null)throw Error("本版依据不可读取，请重新打开报告。");
    await exportResult(format,snap.addReading(d));
    if(snap.scope())exportOpen.value=false;
  }catch(e){if(snap.scope())exportError.value=formatChunkLoadError(e);}
  finally{exporting.value=false;}
}
async function runPreview(){
  if(exporting.value||!canPreview.value)return;
  const snap=exportSnapshot();exporting.value=true;exportError.value="";
  let tab;
  try{
    const read=loadReading(true);
    if(read?.then){
      // Reserve a real target on the tap; publish via a native form within
      // that window, not another window.open after the authorization request.
      tab=window.open("","_blank");pendingReportPreview=tab;
      if(!tab)throw Error("浏览器拦截了预览窗口，请允许弹出窗口后重试。");
      tab.opener=null;tab.document.title="正在打开报告";tab.document.body.textContent="正在读取所选版本…";
    }
    const d=read?.then?await read:read;
    if(!snap.scope()){tab?.close();return;}
    if(d===null)throw Error("本版依据不可读取，请重新打开报告。");
    if(tab?.closed)return;
    const hooks=tab?{submitForm:(fields,options)=>submitHtmlPreviewForm(fields,{...options,target:"_self",ownerDocument:tab.document})}:undefined;
    await previewHtml(snap.addReading(d),hooks);
    if(pendingReportPreview===tab)pendingReportPreview=undefined;
    if(snap.scope())exportOpen.value=false;
  }catch(e){tab?.close();if(pendingReportPreview===tab)pendingReportPreview=undefined;if(snap.scope())exportError.value=e?.message||String(e);}
  finally{exporting.value=false;}
}
async function moveToClient() {
  if (busy.value || !clientId.value || !props.handoff) return;
  busy.value = true;
  try { await props.handoff(clientId.value); }
  finally { busy.value = false; }
}
async function submitAnswer(text) {
  if (busy.value) return;
  busy.value = true;
  try { await props.act("answer", text); }
  finally { busy.value = false; }
}
async function run(action, value) {
  if (busy.value) return;
  busy.value = true;
  activeAction.value = action;
  try { await props.act(action, value); }
  finally {
    busy.value = false;
    activeAction.value = "";
  }
}
async function renameChainTitle(nextTitle) {
  if (busy.value || props.readonly || !props.act || !nextTitle) return;
  busy.value = true;
  try { await props.act("rename_chain", nextTitle); }
  finally { busy.value = false; }
}
async function runScheduleAction(action) {
  if (!canControlSchedule.value || scheduleBusy.value || busy.value) return;
  const base = `/employees/${encodeURIComponent(props.employeeId)}/schedules/${encodeURIComponent(props.task.id)}`;
  scheduleError.value = "";
  if (action === "delete") {
    const label = props.task.title || props.task.text || "该定时任务";
    if (!window.confirm(`删除定时规则「${label}」及其历史执行记录？此操作不可撤销。`)) return;
  }
  scheduleBusy.value = action;
  try {
    if (action === "toggle") {
      await props.api(`${base}/update`, "POST", { enabled: templatePaused.value });
      emit("schedule-changed", { action: templatePaused.value ? "enable" : "pause", taskId: props.task.id });
    } else if (action === "run_now") {
      const res = await props.api(`${base}/run`, "POST", {});
      emit("schedule-changed", { action: "run_now", taskId: props.task.id, runTaskId: res?.runTaskId || "" });
    } else if (action === "delete") {
      await props.api(`${base}/delete`, "POST", {});
      emit("schedule-changed", { action: "delete", taskId: props.task.id });
    }
  } catch (e) {
    scheduleError.value = e?.message || "定时操作失败";
  } finally {
    scheduleBusy.value = "";
  }
}
</script>
<template>
  <article ref="detailRoot" class="task-detail" :class="{ 'browser-mode': activeView === 'browser' && canShowBrowser }" :data-task-id="task.id" tabindex="-1" :aria-busy="busy">
    <div v-if="back || canShowBrowser || showRequirementsTab || showArtifactsTab" class="task-view-bar">
      <button v-if="back" type="button" class="ghost sm detail-back" :title="backLabel||'返回任务列表'" :aria-label="backLabel||'返回任务列表'" @click="emit('back')"><Icon name="back" :size="18" /><span>{{backLabel?'返回':'全部任务'}}</span></button>
      <div v-if="canShowBrowser || showRequirementsTab || showArtifactsTab" class="segmented task-view-tabs" role="tablist" aria-label="任务页面">
        <button type="button" role="tab" :class="{ selected: activeView === 'detail' }" :aria-selected="activeView === 'detail'" @click="selectView('detail')"><Icon name="tasks" :size="14" />详情</button>
        <button v-if="showRequirementsTab" type="button" role="tab" :class="{ selected: activeView === 'requirements' }" :aria-selected="activeView === 'requirements'" @click="selectView('requirements')"><Icon name="layers" :size="14" />意图<span v-if="latestRequirement?.version" class="tab-count">V{{ latestRequirement.version }}</span><span v-if="hasRequirementQuestion" class="tab-dot" aria-hidden="true"></span></button>
        <button v-if="showArtifactsTab" type="button" role="tab" :class="{ selected: activeView === 'artifacts' }" :aria-selected="activeView === 'artifacts'" @click="selectView('artifacts')"><Icon name="file" :size="14" />产物<span v-if="artifactTabCount && !multipleStages" class="tab-count">{{ artifactTabCount }}</span></button>
        <button v-if="canShowBrowser" type="button" role="tab" :class="{ selected: activeView === 'browser' }" :aria-selected="activeView === 'browser'" @click="selectView('browser')"><Icon name="globe" :size="14" />浏览器<span v-if="hasAssistBrowser" class="tab-dot" aria-hidden="true"></span></button>
      </div>
    </div>
    <div v-if="activeView === 'browser' && canShowBrowser" class="task-browser-pane">
      <BrowserView
        :key="(groupId || '') + ':' + employeeId + ':' + task.id"
        :api="taskBrowserApi"
        :employee-id="employeeId"
        :task-id="task.id"
        :csrf="csrf"
        :compact="true"
        :can-operate="effectiveCanOperateBrowser"
        :target-tab="effectiveBrowserTarget"
        :default-open-url="defaultOpenUrl"
        :on-return-task="() => { activeView = 'detail'; }"
        :on-complete-assist="canHandleAttention && effectiveCanOperateBrowser ? completeTaskAssist : undefined"
        :on-dismiss-target="() => { browserTarget = null; assistDismissed = true; }"
        :on-open-all-tabs="effectiveCanOpenAllTabs ? openEmployeeAllTabs : undefined"
      />
    </div>
    <template v-else-if="activeView === 'requirements' && showRequirementsTab">
      <section class="task-requirements-pane" aria-label="任务意图">
        <RequirementHistory
          :key="task.id"
          :task="task"
          :archive-base="archiveBase"
          :readonly="readonly || busy"
          :act="act"
          standalone
        />
        <TaskAssistCard
          v-if="task.status === 'waiting' && !task.partialReviewRequired"
          :task="task"
          :bind-question="inlineTaskAssist(task)||!!task.legacyDraftContinuation"
          :archive-base="archiveBase"
          :api="api"
          :employee-id="employeeId"
          :group-id="groupId"
          :readonly="!canHandleAttention"
          :busy="busy"
          :can-open-browser="canOpenBrowser"
          :can-submit-credential="canSubmitCredential"
          @submit="submitAnswer"
          @open-browser="openTaskBrowser"
          @open-settings="emit('open-settings', $event)"
          @credential-submitted="emit('credential-submitted', $event)"
        >
          <template #default><MessageText :text="draft?.reviewMessage || task.waiting" :archive-base="archiveBase" decision-tables /></template>
        </TaskAssistCard>
      </section>
    </template>
    <template v-else-if="activeView === 'artifacts'">
      <section class="task-artifacts-pane" aria-label="任务产物">
        <div v-if="multipleStages" class="segmented stage-filter" role="group" aria-label="产物范围">
          <button type="button" :class="{ selected: !currentOnly }" :aria-pressed="!currentOnly" @click="currentOnly = false">全部阶段</button>
          <button type="button" :class="{ selected: currentOnly }" :aria-pressed="currentOnly" @click="currentOnly = true">本阶段{{ task.chainSeq ? ' · ' + task.chainSeq : '' }}</button>
        </div>
        <ConversationArtifacts v-if="multipleStages && !currentOnly" :key="task.id" :employee-id="employeeId" :task="task" :chain-tasks="chainTasks" :api="api" @source="openStageSource" />
        <template v-else>
          <DeliveryVersions v-if="task.deliveryVersions?.length" :versions="task.deliveryVersions" :title="task.title || task.text" :csrf="csrf"
            :task-id="task.id" :employee-id="employeeId" :api="api" :group-id="groupId"
            :target-version="pendingArtifactTarget?.versionId" :target-tick="pendingArtifactTarget?.tick" />
          <button v-if="hasStageReport" type="button" class="link" @click="activeView = 'detail'">
            {{ task.chainSeq ? '阶段 ' + task.chainSeq + ' · ' : '' }}查看结论报告
          </button>
          <p v-if="loadingArtifacts && !stepOutputEntries.length" class="detail-note artifacts-state" role="status">正在加载产物…</p>
          <section v-if="artifacts.count" class="detail-section deliverable-artifacts">
            <h3>交付产物<span class="plan-count">{{ artifacts.count }}</span></h3>
            <div class="deliverable-cards">
              <PreviewCard v-if="task.preview?.url" :preview="task.preview" />
              <FileCard v-for="(file, index) in artifacts.files" :key="file.blobId || file.url || index" :file="file" :download-only="verificationAnchored(file, [delivery?.lead,parsedResult?.mainContent,draft?.text].filter(Boolean).join('\n'))" :annotate-image="annotateDeliveryImage" />
            </div>
          </section>
          <StepOutputTimeline
            v-if="stepOutputEntries.length"
            ref="artifactsStepsEl"
            :entries="stepOutputEntries"
            :highlighted-key="highlightedArtifactKey"
            :can-annotate="canAnnotate"
            :note-count="noteCount"
            :archive-base="archiveBase"
            :employee-id="employeeId"
            :task-id="task?.id"
            :group-id="groupId || task?.group?.groupId"
            :csrf="csrf"
            @annotate="(index, image) => openAnnotations([index], image)"
          />
          <div v-if="!loadingArtifacts && !artifactTabCount && !hasStageReport" class="artifacts-empty">
            <Icon name="file" :size="20" />
            <p v-if="task.result">暂无步骤产物或交付附件；最终交付正文可在「详情」页查看。</p>
            <p v-else>该任务暂未产出步骤产物或交付文件。</p>
            <button v-if="task.result" type="button" class="ghost sm" @click="activeView = 'detail'">查看交付详情</button>
          </div>
        </template>
      </section>
    </template>
    <template v-else>
    <div v-if="isChildRun" class="schedule-run-crumb" role="navigation" aria-label="所属定时规则">
      <span class="crumb-tag">
        <Icon name="repeat" :size="13" />
        <strong>定时执行 · 第 #{{ task.runSeq || "?" }} 次</strong>
      </span>
      <span v-if="childTriggerLabel" class="crumb-pill">{{ childTriggerLabel }}</span>
      <span v-if="task.silent && task.status === 'done'" class="crumb-pill silent"><Icon name="eye-off" :size="11" />静默巡检</span>
      <button type="button" class="link sm crumb-parent" @click="emit('select-task', task.scheduleTemplateId)">
        <span>所属定时规则{{ task.templateTitle ? `「${task.templateTitle}」` : "" }}</span>
        <Icon name="right" :size="13" />
      </button>
    </div>
    <header class="detail-head">
      <div class="detail-badges">
        <span v-if="task.tag" class="badge"># {{ task.tag }}</span>
        <span v-if="task.creatorName" class="detail-note">创建人 · {{ task.creatorName }}</span>
        <span v-if="task.status !== 'done' || !isPartialDelivery(task)" :class="['badge', displayStatusTone]"><span :class="['dot', displayStatusTone, { pulse: displayPulse }]" aria-hidden="true"></span>{{ displayStatusLabel }}</span>
        <span v-if="isPartialDelivery(task)" class="badge warn" title="该任务以部分交付方式完成，存在未覆盖或未验证项">部分交付</span>
        <span v-if="reviewLabel && (task.status === 'done' || ['review_unavailable','review_gaps'].includes(task.deliveryReviewStatus) && !reviewPending)" :class="['badge', ['program_validated','host_checked'].includes(task.deliveryReviewStatus) ? 'info' : 'warn']" :title="reviewReason || reviewLabel">{{ reviewLabel }}</span>
        <span v-if="isTemplate && repeatRuleLabel" class="badge info"><Icon name="repeat" :size="12" />{{ repeatRuleLabel }}</span>
        <span v-if="task.execution" class="badge"><Icon :name="task.execution.localAgent || task.execution.localBrowser ? 'laptop' : 'server'" :size="12" />文件系统 {{ task.execution?.localAgent ? (task.execution.clientName || '已绑定设备') : (clients?.length ? '云端（可本机协同）' : '云端') }} · 浏览器 {{ task.execution?.localBrowser ? (task.execution.browserClientName || task.execution.clientName || '已绑定设备') : '云端' }}</span>
        <time class="detail-time">{{ formatBeijing(task.scheduleFiredAt || task.createdAt) }}</time>
      </div>
      <h2 v-if="task.title" class="detail-title">{{ task.title }}</h2>
      <h2 v-else class="sr-only">任务详情</h2>
      <MessageText :text="task.text" />
      <RequirementHistory v-if="task.requirementHistory?.length" :key="task.id" :task="task"
        :archive-base="archiveBase" :readonly="readonly || busy" :act="act" />
      <p v-if="task.status === 'recovering' && task.recovery?.waitClient" class="detail-note" role="status"><Icon name="laptop" :size="14" />等待本机客户端上线后自动继续执行{{ task.recovery?.reason ? '（' + task.recovery.reason + '）' : '' }}</p>
      <p v-else-if="task.status === 'queued' && task.queueReason" class="detail-note" role="status"><Icon name="clock" :size="14" />{{ task.queueReason }}</p>
      <div v-if="task.handoffState?.note || task.handoffState?.error" class="detail-note handoff-note" role="status">
        <Icon :name="task.handoffState?.error ? 'alert' : 'server'" :size="14" />
        <MessageText class="handoff-note-body" :text="task.handoffState?.error || task.handoffState.note" :archive-base="archiveBase" />
      </div>
      <div v-if="!readonly && handoff && !isTemplate && !task.execution?.localAgent && !['running', 'done', 'sealed'].includes(task.status) && clients?.length" class="handoff">
        <label>交到本机 <select v-model="clientId" aria-label="选择执行客户端"><option value="">选择在线客户端</option><option v-for="client in clients" :key="client.id" :value="client.id">{{ (client.name || '客户端') + ' · ' + String(client.id).slice(0, 8) }}</option></select></label>
        <button type="button" class="sm" :disabled="busy || !clientId" @click="moveToClient">交接</button>
        <span class="detail-note">已开始的任务会复制云端工作区；同名冲突保留两份。已停止的任务交接后不会自动恢复，可点击重新执行。</span>
      </div>
    </header>

    <section v-if="isChildRun && task.status === 'deferred'" class="schedule-child-wait" role="status" aria-label="本轮异步等待状态">
      <div class="child-wait-head">
        <Icon name="clock" :size="14" />
        <strong>本轮等待外部结果</strong>
        <span v-if="childWaitCount" class="crumb-pill">第 {{ childWaitCount }} 次等待</span>
        <span v-if="task.waitYieldToNextCycle" class="crumb-pill handoff">触及周期边界 · 将交接至下轮</span>
      </div>
      <p v-if="childNextCheckAt" class="child-wait-meta">
        {{ task.waitYieldToNextCycle ? "预计周期边界交接：" : "预计复查时间：" }}{{ formatBeijing(childNextCheckAt) }}
      </p>
      <p class="child-wait-hint">仅影响本次执行，不改动模板周期。</p>
    </section>

    <section v-if="isTemplate" class="schedule-template-panel" aria-label="定时规则控制">
      <div class="schedule-meta-grid">
        <div class="schedule-meta-cell">
          <span class="meta-k">重复周期</span>
          <strong class="meta-v"><Icon name="repeat" :size="13" />{{ repeatRuleLabel }}</strong>
        </div>
        <div class="schedule-meta-cell">
          <span class="meta-k">下次周期触发（系统调度）</span>
          <strong class="meta-v">
            <Icon name="clock" :size="13" />
            <template v-if="task.status === 'deferred' && task.schedule?.dueAt">{{ formatBeijing(task.schedule.dueAt) }}</template>
            <template v-else-if="templatePaused">已暂停</template>
            <template v-else-if="task.status === 'deferred'">待本轮收口</template>
            <template v-else>{{ taskLabel(task.status) }}</template>
          </strong>
        </div>
        <div class="schedule-meta-cell">
          <span class="meta-k">执行统计</span>
          <strong class="meta-v">{{ scheduleStatsText }}</strong>
        </div>
      </div>

      <div
        v-if="activeChildDeferred"
        class="schedule-active-banner deferred"
      >
        <div class="banner-main">
          <div class="banner-top">
            <span class="banner-head">
              <Icon name="clock" :size="14" />
              <strong>本轮等待外部结果（不影响模板周期）</strong>
              <span v-if="activeChildWaitCount" class="banner-pill">第 {{ activeChildWaitCount }} 次等待</span>
              <span v-if="activeChildHandoffPending" class="banner-pill handoff">触及周期边界 · 将交接至下轮</span>
            </span>
            <button type="button" class="link sm banner-link" @click="emit('select-task', activeChildId)">查看本次运行<Icon name="right" :size="13" /></button>
          </div>
          <span v-if="activeChildNextCheckAt" class="banner-meta">
            {{ activeChildHandoffPending ? "预计交接时刻：" : "预计复查时间：" }}{{ formatBeijing(activeChildNextCheckAt) }}
          </span>
          <div v-if="activeChildCheckpoint" class="banner-checkpoint">
            <span class="banner-checkpoint-label">恢复点</span>
            <MessageText class="banner-checkpoint-body" :text="activeChildCheckpoint" :archive-base="activeChildArchiveBase" />
          </div>
        </div>
      </div>
      <button
        v-else-if="hasActiveChild"
        type="button"
        class="schedule-active-banner"
        :class="taskTone(activeChildStatus)"
        @click="emit('select-task', activeChildId)"
      >
        <span :class="['dot', taskTone(activeChildStatus), { pulse: isRunningTask(activeChildStatus) }]" aria-hidden="true"></span>
        <span>当前有一轮执行正在进行（{{ taskLabel(activeChildStatus) }}）</span>
        <span class="banner-link">查看本次运行<Icon name="right" :size="13" /></span>
      </button>

      <details v-if="standingRules.active.length" class="schedule-supplements">
        <summary>已生效的长期补充指令（{{ standingRules.active.length }} 条，后续每次触发自动继承）</summary>
        <p class="hint">要整体更新，请在定时模板上发送「替换全部长期补充：」并写明完整新要求。普通补充会继续累加。</p>
        <ol>
          <li v-for="(item, idx) in standingRules.active" :key="idx">{{ item }}</li>
        </ol>
      </details>

      <details v-if="standingRules.archived.length" class="schedule-supplements">
        <summary>已被覆盖的长期补充（{{ standingRules.archived.length }} 条，仅供查阅）</summary>
        <ol>
          <li v-for="(item, idx) in standingRules.archived" :key="idx">{{ item }}</li>
        </ol>
      </details>

      <details v-if="scheduleAuditRows.length" class="schedule-audit">
        <summary>定时规则变更记录（{{ scheduleAuditRows.length }} 条）</summary>
        <ol class="schedule-audit-list">
          <li v-for="(entry, idx) in scheduleAuditRows" :key="`${entry.at || 0}:${entry.action || ''}:${idx}`" class="schedule-audit-item">
            <div class="audit-row-top">
              <time class="audit-time">{{ formatBeijing(entry.at) }}</time>
              <span class="audit-badge action" :class="{ blocked: entry.action === 'chat_overwrite_blocked' }">{{ scheduleAuditActionLabel(entry.action) }}</span>
              <span class="audit-badge source">{{ scheduleAuditSourceLabel(entry.source) }}</span>
              <span v-if="entry.actorName || entry.actorId" class="audit-actor">{{ entry.actorName || entry.actorId }}</span>
            </div>
            <p v-if="formatAuditTransition(entry)" class="audit-diff">{{ formatAuditTransition(entry) }}</p>
            <p v-if="entry.note" class="audit-note">{{ entry.note }}</p>
          </li>
        </ol>
      </details>

      <div v-if="canControlSchedule" class="schedule-controls">
        <button
          type="button"
          class="sm"
          :class="templatePaused ? 'primary' : ''"
          :disabled="!!scheduleBusy || busy"
          @click="runScheduleAction('toggle')"
        >
          <Icon :name="templatePaused ? 'play' : 'pause'" :size="13" />
          <span>{{ scheduleBusy === 'toggle' ? '处理中…' : templatePaused ? '重新启用' : '暂停定时' }}</span>
        </button>
        <button
          type="button"
          class="sm"
          :disabled="!!scheduleBusy || busy || hasActiveChild"
          :title="hasActiveChild ? '当前已有运行中的子任务，待其完成后可再次触发' : '立即创建一轮新的独立执行（不影响原有定时节奏）'"
          @click="runScheduleAction('run_now')"
        >
          <Icon name="zap" :size="13" />
          <span>{{ scheduleBusy === 'run_now' ? '触发中…' : '立即执行' }}</span>
        </button>
        <button
          type="button"
          class="sm ghost"
          :disabled="!!scheduleBusy || busy"
          @click="emit('edit-schedule', task.id)"
        >
          <Icon name="edit" :size="13" />
          <span>编辑规则</span>
        </button>
        <button
          type="button"
          class="sm danger-text"
          :disabled="!!scheduleBusy || busy || hasActiveChild"
          :title="hasActiveChild ? '请先停止正在运行的执行后再删除' : '删除此定时规则及历史执行记录'"
          @click="runScheduleAction('delete')"
        >
          <Icon name="trash" :size="13" />
          <span>{{ scheduleBusy === 'delete' ? '删除中…' : '删除定时' }}</span>
        </button>
      </div>
      <p v-if="scheduleError" class="schedule-err" role="alert">{{ scheduleError }}</p>
    </section>

    <ScheduleRunHistory
      v-if="isTemplate && api && employeeId && !groupId"
      :api="api"
      :employee-id="employeeId"
      :template-id="task.id"
      :stats="task.scheduleStats"
      :active-run="activeScheduleRun"
      :current-id="task.id"
      @select-run="emit('select-task', $event)"
      @inspect="emit('inspect', $event)"
    />

    <details v-if="continuous && chainTasks.length > 1" class="detail-section conversation-history">
      <summary>查看对话记录（{{ chainTasks.length }}）</summary>
      <TaskChainTree :tasks="chainTasks" :current-id="task.id" :can-rename="!readonly && !!act" @select="emit('select-task', $event)" @rename="renameChainTitle" />
    </details>
    <TaskChainTree v-else-if="chainTasks.length > 1" :tasks="chainTasks" :current-id="task.id" :can-rename="!readonly && !!act" @select="emit('select-task', $event)" @rename="renameChainTitle" />

    <section v-if="reviewPending" class="detail-section" aria-label="历史复核已停用">
      <h3>历史复核已停用 · 原稿未验收</h3>
      <p>原稿仍保留。此版本未完成独立语义复核；不会继续后台复核。</p>
      <div v-if="canHandleAttention && act" class="actions">
        <button type="button" :disabled="busy" @click="run('answer', '重新校验原稿')">重新校验原稿</button>
      </div>
    </section>
    <HostAcceptancePanel v-if="task.hostAcceptance && task.status !== 'done'" :acceptance="task.hostAcceptance"
      :version-id="task.deliveryVersions?.at(-1)?.hostAcceptance?.digest === task.hostAcceptance.digest ? task.deliveryVersions.at(-1).id : undefined"
      :employee-id="employeeId" :task-id="task.id" :group-id="groupId" :api="api" />
    <DeliveryVersions v-if="liveVersion && (canHandleAttention || reviewPending || ['review_unavailable','review_gaps'].includes(task.deliveryReviewStatus)) && api" :versions="[liveVersion]" :title="task.title || task.text"
      :task-id="task.id" :employee-id="employeeId" :api="api" :group-id="groupId" :csrf="csrf"
      :target-version="liveVersion.id" inline />
    <section v-else-if="showPartial && canHandleAttention" class="detail-section draft-report">
      <h3><Icon name="file" :size="16" />{{ task.partialOfferVersion ? '部分交付版本' : '未验收草稿' }} <span>尚未交付</span></h3>
      <p v-if="draftLoading" role="status">正在加载报告…</p>
      <p v-else-if="draftError" role="alert">{{ draftError }} <button type="button" class="sm" @click="loadPartialReport">重试</button></p>
      <details v-else-if="draft?.text" :open="retiredDraft || unverifiedDraftReady || (task.status !== 'review_paused' && (!task.waitingAssist?.reviewDraft || !['choice', 'form'].includes(task.waitingAssist.kind)))">
        <summary>查看报告正文<span v-if="draft.refs?.length"> · #{{ draft.refs.join("、#") }}</span></summary>
        <p v-if="draft.summary">{{ draft.summary }}</p>
        <div class="result-box" tabindex="0"><MessageText :text="draft.text" :archive-base="archiveBase" report :verification-media="fileVerificationAssets(draft.files,archiveBase)" /></div>
        <section v-if="draft.caveats?.length" aria-label="这一版的限制"><strong>这一版的限制</strong>
          <ul><li v-for="caveat in draft.caveats" :key="caveat">{{ caveat }}</li></ul>
        </section>
        <ul v-if="draft.files?.length"><li v-for="file in draft.files" :key="file.path"><a :href="file.url" target="_blank" rel="noopener">{{ file.name }}</a></li></ul>
      </details>
      <p v-else>当前没有可预览的独立报告正文。请核对下面的成果说明与未覆盖项，也可以要求先补充报告。</p>
      <DraftReportActions v-if="draft?.text && (!task.unverifiedDraftVersion || draft.unverifiedVersion === task.unverifiedDraftVersion)"
        :draft="draft" :employee-id="employeeId" :task-id="task.id" :group-id="groupId" :title="task.title || task.text" :csrf="csrf" />
      <p v-if="retiredDraft" class="hint">历史独立复核已退役，原稿尚未完成语义复核。可在下方重新校验原稿，不会执行独立模型复核。</p>
      <div v-if="canAcceptUnverifiedOffer" class="actions">
        <button type="button" :disabled="busy || !unverifiedDraftReady" :aria-expanded="confirmUnverifiedDraft" @click="confirmUnverifiedDraft = !confirmUnverifiedDraft">接受本版为部分交付</button>
      </div>
      <div v-if="confirmUnverifiedDraft && unverifiedDraftReady" class="unverified-draft-confirm" role="alert">
        <p>确认接受此版的已知限制和未核实内容。此操作不是语义复核通过，也不会批准其他操作。</p>
        <button type="button" class="primary sm" :disabled="busy" @click="run('accept_unverified_draft',task.unverifiedDraftVersion)">确认接受部分交付</button>
        <button type="button" class="sm" :disabled="busy" @click="confirmUnverifiedDraft = false">取消</button>
      </div>
    </section>
    <section v-if="task.interimDelivery && ['running','waiting','review_paused'].includes(task.status) && !task.supplementPending && (task.interimDelivery.revision == null || task.interimDelivery.revision === (task.revision || 0))"
      class="attention-block" aria-label="阶段交付">
      <h3>{{ task.interimDelivery.retainedAfterFailure ? '上一次已复核的阶段结论' : task.interimDelivery.previewOnly ? '阶段摘录（尚未验收）' : '初步结论' }}</h3>
      <p v-for="f in task.interimDelivery.facts" :key="f.text">{{ f.text }}</p>
      <strong>还没核实</strong>
      <ul><li v-for="limit in task.interimDelivery.limits" :key="limit">{{ limit }}</li></ul>
      <p>{{ task.interimDelivery.retainedAfterFailure ? '本次终审未给出可用判定，这些仍是阶段结论，不是最终交付。' : reviewPending ? '历史独立复核已停用；以上仅为阶段结论。' : task.status === 'running' ? '后台继续补证，有新结论会再交付。' : '补证已暂停，可查看下方提示。' }}</p>
      <button v-if="!readonly && act && !task.interimDelivery.previewOnly" type="button" :disabled="busy" @click="run('accept_interim', task.interimDelivery.version)">{{ task.status === 'review_paused' ? '接受这版阶段结论' : '接受这版并停止补证' }}</button>
    </section>
    <section v-if="task.status === 'review_paused' && !reviewPending" class="detail-section" aria-label="核查暂停">
      <h3>核查暂停</h3>
      <MessageText :text="draft?.reviewMessage || task.waiting" :archive-base="archiveBase" />
      <div v-if="canHandleAttention && act" class="actions">
        <button type="button" :disabled="busy" @click="run('answer', specializedHold ? '重新核查' : '重新校验原稿')">{{ specializedHold ? '重新核查' : '重新校验原稿' }}</button>
      </div>
    </section>
    <section v-if="task.status === 'approval'" class="attention-block">
      <h3><Icon name="alert" :size="16" />需要你确认</h3>
      <MessageText :text="task.partialReviewRequired ? '这张旧卡尚未满足交付条件。可继续原任务，保留已有报告并重新校验材料与证据。' : task.approval" :archive-base="archiveBase" decision-tables />
      <div v-if="task.partialOfferVersion && !readonly && act && canDecideFinalOffer" class="actions">
        <button type="button" class="primary" :disabled="busy || draft?.version !== task.partialOfferVersion" @click="run('accept_partial',task.partialOfferVersion)"><Icon name="check" :size="16" />接受这版部分交付</button>
        <button type="button" :disabled="busy" @click="run('reject',task.partialOfferVersion)">继续原任务</button>
      </div>
      <div v-else-if="!task.partialOfferVersion && canHandleAttention" class="actions">
        <button v-if="!task.partialReviewRequired" type="button" class="primary" :disabled="busy" @click="run('approve')"><Icon name="check" :size="16" />{{ task.partialDelivery ? '接受部分交付' : '批准执行' }}</button>
        <button type="button" :disabled="busy" @click="run('reject')">{{ task.partialDelivery ? '继续原任务' : '驳回' }}</button>
      </div>
    </section>
    <section v-if="task.status === 'waiting' && retiredDraft" class="attention-block" aria-label="历史原稿">
      <h3>历史原稿 · 待宿主检查</h3>
      <p>旧复核不再执行。重新校验保留原稿、原有缺口及证据；不会自动标记为语义复核通过。</p>
      <button v-if="canHandleAttention && canDecideFinalOffer && act" type="button" :disabled="busy" @click="run('answer','重新校验原稿')">重新校验原稿</button>
    </section>
    <section v-else-if="task.status === 'waiting' && task.partialReviewRequired" class="attention-block">
      <h3>部分交付仍需检查</h3>
      <p>可查看已保留的草稿。继续原任务后，可在不重做已完成工作的情况下检查原有成果。</p>
      <button v-if="canHandleAttention" type="button" :disabled="busy" @click="run('answer','请保留现有正文，按原要求检查材料和证据后再展示可交付版本。')">继续原任务</button>
    </section>
    <TaskAssistCard
      v-else-if="task.status === 'waiting'"
      :task="task"
      :bind-question="inlineTaskAssist(task)||!!task.legacyDraftContinuation"
      :archive-base="archiveBase"
      :api="api"
      :employee-id="employeeId"
      :group-id="groupId"
      :readonly="!canHandleAttention"
      :busy="busy"
      :can-open-browser="canOpenBrowser"
      :can-submit-credential="canSubmitCredential"
      @submit="submitAnswer"
      @open-browser="openTaskBrowser"
      @open-settings="emit('open-settings', $event)"
      @credential-submitted="emit('credential-submitted', $event)"
    >
      <template #default><MessageText :text="draft?.reviewMessage || task.waiting" :archive-base="archiveBase" decision-tables /></template>
    </TaskAssistCard>

    <section v-if="task.result || artifacts.count || (task.status === 'done' && (canExport || delivery.lead))" class="detail-section delivery-panel" :class="{ partial: delivery.partial }">
      <div class="result-head">
        <h3 class="delivery-title"><Icon :name="task.status === 'failed' || delivery.partial ? 'alert' : 'file'" :size="16" />{{ task.status === 'failed' ? '失败原因' : task.status === 'done' ? '交付结果' : '任务结果' }}</h3>
        <div ref="exportWrap" class="result-export">
          <button v-if="task.status === 'done'" type="button" class="ghost sm report-causal-link" :aria-expanded="reportCausalOpen" :aria-controls="reportCausalOpen ? reportCausalPanelId : undefined" @click="reportCausalOpen ? closeReportCausal() : openReportCausal()"><Icon name="layers" :size="14" />{{ reportCausalOpen ? '收起核对详情' : '查看证据推导图' }}</button>
          <button v-if="(task.status === 'done' && canAnnotate) || deliveryNotes" type="button" class="ghost sm annotate" :disabled="busy" @click="openAnnotations([DELIVERY])"><Icon name="edit" :size="14" />批注{{ deliveryNotes ? ' · ' + deliveryNotes : '' }}</button>
          <template v-if="canExport">
          <button type="button" class="ghost sm" :aria-expanded="exportOpen" :disabled="exporting" @click="exportOpen = !exportOpen"><Icon name="download" :size="14" />导出</button>
          <button v-if="canPreview" type="button" class="ghost sm result-preview" :disabled="exporting" title="在新窗口打开 HTML 预览" @click="runPreview"><Icon name="external" :size="14" />报告预览</button>
          <div v-if="exportOpen" class="result-export-menu" role="menu">
            <button type="button" role="menuitem" :disabled="exporting" @click="runExport('html')">HTML</button>
            <button type="button" role="menuitem" :disabled="exporting" @click="runExport('pdf')">PDF</button>
            <button type="button" role="menuitem" :disabled="exporting" @click="runExport('docx')">DOCX</button>
            <button type="button" role="menuitem" :disabled="exporting" @click="runExport('xlsx')">XLSX</button>
          </div>
          </template>
        </div>
      </div>
      <p v-if="exportError" class="export-error" role="alert">{{ exportError }}</p>
      <div class="result-box" :class="{ failed: task.status === 'failed' }">
        <ReportReading v-if="delivery.lead && !parsedResult.mainContent" class="delivery-lead" :detail="readingDetail" :version-id="currentReportVersion?.id" :api="api" :employee-id="employeeId" :task-id="task.id" :group-id="groupId" :text="delivery.lead" :annotate-image="annotateDeliveryImage" :archive-base="archiveBase" :verification-media="fileVerificationAssets(artifacts.files,archiveBase)" />
        <MessageText v-else-if="delivery.lead" class="delivery-lead" :text="delivery.lead" report :annotate-image="annotateDeliveryImage" :archive-base="archiveBase" :verification-media="fileVerificationAssets(artifacts.files,archiveBase)" />
        <div v-if="delivery.partial" class="delivery-caveats">
          <strong><Icon name="alert" :size="14" />未覆盖或待验证</strong>
          <ul v-if="delivery.caveats.length">
            <li v-for="item in delivery.caveats" :key="item"><MessageText class="caveat-item" :text="item" :archive-base="archiveBase" /></li>
          </ul>
          <p v-else>本次仅完成部分要求，具体范围请核对执行计划和验证证据。</p>
        </div>
        <div v-if="artifacts.count" class="deliverable-artifacts">
          <h4>交付产物 <span>{{ artifacts.count }}</span></h4>
          <div class="deliverable-cards">
            <PreviewCard v-if="task.preview?.url" :preview="task.preview" />
            <FileCard v-for="(file, index) in artifacts.files" :key="file.blobId || file.url || index" :file="file" :download-only="verificationAnchored(file, [delivery?.lead,parsedResult?.mainContent,draft?.text].filter(Boolean).join('\n'))" :annotate-image="annotateDeliveryImage" />
          </div>
        </div>
        <details v-if="parsedResult.mainContent" ref="readingBody" class="result-evidence result-body" :open="!delivery.lead" @toggle="$event.currentTarget.open && loadReading()">
          <summary class="result-evidence-summary">
            <span class="result-evidence-label">交付正文</span>
          </summary>
          <div class="result-evidence-body">
            <ReportReading class="delivery-body" :text="parsedResult.mainContent" :detail="readingDetail" :version-id="currentReportVersion?.id" :api="api" :employee-id="employeeId" :task-id="task.id" :group-id="groupId" :annotate-image="annotateDeliveryImage" :archive-base="archiveBase" :verification-media="fileVerificationAssets(artifacts.files,archiveBase)" />
          </div>
        </details>
        <details v-if="parsedResult.evidenceContent" class="result-evidence" :open="!parsedResult.mainContent">
          <summary class="result-evidence-summary">
            <span class="result-evidence-label">验证证据</span>
            <span v-if="parsedResult.evidenceCount > 1" class="result-evidence-count">{{ parsedResult.evidenceCount }} 项</span>
          </summary>
          <div class="result-evidence-body">
            <MessageText :text="parsedResult.evidenceContent" report :annotate-image="annotateDeliveryImage" :archive-base="archiveBase" />
          </div>
        </details>
        <div v-if="task.status === 'done' && (task.hostAcceptance || reportCausalOpen)" ref="reportCausalEl" :id="reportCausalPanelId" class="report-causal-panel">
          <p v-if="reportCausalLoading" class="detail-note" role="status">正在读取本版核对详情…</p>
          <p v-else-if="reportCausalUnavailable" class="detail-note" role="status">
            {{ reportCausalUnavailable }}
            <button v-if="currentReportVersion && api" type="button" class="sm ghost" @click="openReportCausal(reportCausalView)">重试</button>
          </p>
          <HostAcceptancePanel v-if="task.hostAcceptance" :compact="!reportCausalOpen" :acceptance="reportCausal?.acceptance || task.hostAcceptance"
            :causal-index="reportCausal?.index" :coverage-issues="reportCausal?.issues" :requirement-sources="reportCausal?.requirementSources" :requirement-claims="reportCausal?.requirementClaims" :requirement-assertions="reportCausal?.requirementAssertions" :report-citations="reportCausal?.reportCitations" :report-citation-gaps="reportCausal?.reportCitationGaps"
            :version-detail="!!reportCausal" :open-causal="!!reportCausal && reportCausalView === 'graph'"
            :load-detail="currentReportVersion && !reportCausalOpen ? openReportCausal : undefined"
            :version-id="reportCausal?.versionId || currentReportVersion?.id"
            :employee-id="employeeId" :task-id="task.id" :group-id="groupId" :api="api" />
        </div>
      </div>
    </section>

    <section v-if="task.progress?.length" class="detail-section">
      <h3>最新进展</h3>
      <MessageText class="progress-latest" :text="task.progress.at(-1).text" :archive-base="archiveBase" />
      <details v-if="task.progress.length > 1" class="progress-history"><summary>全部进展（{{ task.progress.length }}）</summary><ol><li v-for="(item, i) in task.progress" :key="i"><MessageText :text="item.text" :archive-base="archiveBase" /></li></ol></details>
    </section>

    <section v-if="progress" class="detail-section">
      <h3>执行计划<span class="plan-count">{{ progress.done }}/{{ progress.total }}</span></h3>
      <div class="plan-bar" role="progressbar" :aria-valuenow="progress.percent" aria-valuemin="0" aria-valuemax="100" :aria-label="`任务进度 ${progress.percent}%`"><span :style="{ width: progress.percent + '%' }"></span></div>
      <ol class="plan">
        <li v-for="(step, index) in task.plan" :key="index" :class="step.status"><span class="step-mark" :title="taskLabel(step.status)"><Icon v-if="stepIcon[step.status]" :name="stepIcon[step.status]" :size="12" /></span><span class="step-text">{{ step.content }}<span v-if="planStepGateLabel(step.gate)" class="step-gate">{{ planStepGateLabel(step.gate) }}</span></span></li>
      </ol>
    </section>

    <StepOutputTimeline
      v-if="stepOutputEntries.length"
      :entries="stepOutputEntries"
      :can-annotate="canAnnotate"
      :note-count="noteCount"
      :archive-base="archiveBase"
      :employee-id="employeeId"
      :task-id="task?.id"
      :group-id="groupId || task?.group?.groupId"
      :csrf="csrf"
      @annotate="(index, image) => openAnnotations([index], image)"
    />

    <section v-if="!readonly && task.status === 'done' && suggestions.length && saveMemory" class="detail-section settle">
      <h3>沉淀为记忆</h3>
      <p class="detail-note">勾选跨任务仍有用的稳定主张，确认后写入记忆库。</p>
      <ul class="settle-list">
        <li v-for="item in suggestions" :key="item.id">
          <label><input type="checkbox" :checked="settleSelected.includes(item.id)" :disabled="settling || settledIds.includes(item.id)" @change="toggleSettle(item.id)" />
            <span class="settle-kind">{{ item.kind }}</span>
            <span>{{ item.claim }}</span>
            <em v-if="settledIds.includes(item.id)" class="settled-ok">已写入</em>
            <em v-else-if="item.status === 'draft'">待确认</em>
          </label>
        </li>
      </ul>
      <div class="actions">
        <button type="button" class="primary sm" :disabled="settling || !settleSelected.length" @click="settleMemories">{{ settling ? '正在写入…' : `写入所选记忆 (${settleSelected.length})` }}</button>
        <span v-if="settleFeedback" class="settle-feedback" :class="{ err: settleFeedbackError }" role="status">{{ settleFeedback }}</span>
      </div>
    </section>

    <section v-if="!isTemplate && scheduleAuditRows.length" class="detail-section">
      <details class="schedule-audit">
        <summary>定时规则变更记录（{{ scheduleAuditRows.length }} 条）</summary>
        <ol class="schedule-audit-list">
          <li v-for="(entry, idx) in scheduleAuditRows" :key="`${entry.at || 0}:${entry.action || ''}:${idx}`" class="schedule-audit-item">
            <div class="audit-row-top">
              <time class="audit-time">{{ formatBeijing(entry.at) }}</time>
              <span class="audit-badge action" :class="{ blocked: entry.action === 'chat_overwrite_blocked' }">{{ scheduleAuditActionLabel(entry.action) }}</span>
              <span class="audit-badge source">{{ scheduleAuditSourceLabel(entry.source) }}</span>
              <span v-if="entry.actorName || entry.actorId" class="audit-actor">{{ entry.actorName || entry.actorId }}</span>
            </div>
            <p v-if="formatAuditTransition(entry)" class="audit-diff">{{ formatAuditTransition(entry) }}</p>
            <p v-if="entry.note" class="audit-note">{{ entry.note }}</p>
          </li>
        </ol>
      </details>
    </section>

    <section v-if="task.recovery?.attempts || task.checkpoint" class="detail-section meta-list">
      <p v-if="task.recovery?.attempts" class="meta-item"><Icon name="refresh" :size="14" /><span>自动恢复 {{ task.recovery.attempts }} 次 · {{ task.recovery.reason }}</span></p>
      <div v-if="task.checkpoint" class="meta-checkpoint">
        <div class="meta-checkpoint-head"><Icon name="clock" :size="14" /><span>恢复点</span></div>
        <MessageText class="meta-checkpoint-body" :text="task.checkpoint" :archive-base="archiveBase" />
      </div>
    </section>
    <p v-if="isChildRun && task.silent && task.status === 'done' && !task.result && !task.deliverableFiles?.length && !task.preview" class="detail-note silent-run-note"><Icon name="eye-off" :size="14" />本次定时巡检未发现需要汇报的变更（静默结束）。可点击下方「执行记录」核查具体检查步骤。</p>
    <p v-else-if="!isTemplate && !(isChildRun && task.status === 'deferred') && !task.result && !canExport && !delivery.lead && !task.plan?.length && !task.checkpoint && !task.progress?.length && !task.deliverableFiles?.length && !task.preview && !['approval', 'waiting', 'review_paused'].includes(task.status)" class="detail-note">任务开始后，进度会显示在这里。</p>
    </template>

    <footer v-if="!(activeView === 'browser' && canShowBrowser)" class="detail-foot">
      <button v-if="task.workSession" type="button" @click="emit('inspect', task.workSession)"><Icon name="code" :size="15" />{{ isTemplate ? '历史执行记录' : '执行记录' }}</button>
      <button v-if="task.legacyWorkSession" type="button" @click="emit('inspect', task.legacyWorkSession)"><Icon name="clock" :size="15" />旧版执行记录</button>
      <button v-if="task.computerSession" type="button" @click="emit('inspect', task.computerSession)"><Icon name="globe" :size="15" />浏览器记录</button>
      <span class="spacer"></span>
      <span v-if="isTemplate && task.status === 'deferred'" class="hint">每次到点都会创建独立执行记录，历史上下文互不干扰。</span>
      <span v-else-if="isChildRun && task.status === 'deferred'" class="hint">仅影响本次执行，不改动模板周期；无需在此等待，热心市民会按恢复点继续检查。</span>
      <span v-else-if="task.status === 'deferred'" class="hint">无需在此等待，热心市民会按恢复点继续检查。</span>
      <template v-if="!readonly">
        <button v-if="!ended || (isTemplate && hasActiveChild) || activeAction === 'stop'" type="button" :class="{ stopping: activeAction === 'stop' }" :disabled="busy" :aria-busy="activeAction === 'stop'" @click="run('stop')"><span v-if="activeAction === 'stop'" class="spinner stop-spinner" aria-hidden="true"></span><Icon v-else name="stop" :size="14" />{{ activeAction === 'stop' ? '停止中…' : (isTemplate ? (hasActiveChild ? '停止定时与当前执行' : '停止定时') : '停止任务') }}</button>
        <button v-if="resumable" type="button" class="primary" :disabled="busy" @click="run('resume')"><Icon name="play" :size="14" />继续任务</button>
        <button v-if="!isTemplate && task.status === 'done'" type="button" class="primary" :disabled="busy" @click="emit('quote-task', { task, intent: 'follow_up' })"><Icon name="reply" :size="14" />{{ continuous ? '继续对话' : '基于此交付继续' }}</button>
        <button v-if="!isTemplate && (['cancelled', 'stopped'].includes(task.status) || resumable)" type="button" :class="{ primary: ['cancelled', 'stopped'].includes(task.status) }" :disabled="busy" @click="emit('quote-task', { task, intent: 'retry' })"><Icon name="refresh" :size="14" />{{ continuous ? '重新尝试' : '重新执行' }}</button>
        <button v-if="!ended || task.status === 'done' || isTemplate" type="button" :disabled="busy" @click="emit('quote-task', { task })"><Icon name="reply" :size="14" />引用</button>
        <button v-if="!isTemplate && ended && task.status !== 'sealed'" type="button" :disabled="busy" @click="run('redispatch')"><Icon name="refresh" :size="14" />重新派发</button>
        <button v-if="task.status !== 'sealed' && task.status !== 'running' && !reviewPending && !(isTemplate && hasActiveChild)" type="button" :disabled="busy" title="封存后禁止恢复、续做或重新派发" @click="run('seal')"><Icon name="lock" :size="14" />封存</button>
        <button v-if="ended && !canControlSchedule" type="button" class="danger-text" :disabled="busy" @click="run('remove')"><Icon name="trash" :size="14" />删除记录</button>
      </template>
    </footer>
    <ArtifactAnnotations v-if="annotationTargets" :initial-image="initialImage" :task="task" :targets="annotationTargets" :employee-id="employeeId"
      :readonly="!canAnnotate" :act="act" @close="annotationTargets = null" @submitted="annotated" />
  </article>
</template>
<style scoped>
.task-detail { display: flex; flex-direction: column; gap: 16px; min-width: 0; max-width: 100%; min-height: 100%; padding: 20px 24px 0; outline: none; overflow-wrap: anywhere; }
/* Allow prose and long identifiers to wrap while the existing Markdown table
 * and code block keep their own horizontal scrollers. */
.task-detail :deep(.markdown-body) { min-width: 0; overflow-wrap: anywhere; }
.task-detail.browser-mode { flex: 1 1 0; height: 100%; min-height: 400px; padding: 0; gap: 0; overflow: hidden; }
.task-detail:not(:has(> .detail-foot button, > .detail-foot .hint)) { padding-bottom: 20px; }
.task-detail.browser-mode:not(:has(> .detail-foot button, > .detail-foot .hint)) { padding-bottom: 0; }
.task-view-bar { display: flex; align-items: center; gap: 10px; flex: none; flex-wrap: wrap; }
.task-detail.browser-mode .task-view-bar { padding: 8px 16px; border-bottom: 1px solid var(--border); background: var(--surface); }
.task-view-tabs { display: inline-flex; width: auto; max-width: 100%; overflow-x: auto; scrollbar-width: none; }
.task-view-tabs > button { flex: 0 0 auto; gap: 5px; padding: 0 12px; white-space: nowrap; }
.tab-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--warn); flex: none; }
.tab-count { display: inline-flex; align-items: center; justify-content: center; min-width: 17px; height: 17px; padding: 0 5px; border-radius: 999px; background: var(--surface-3); color: var(--text-2); font-size: 11px; font-weight: 600; font-variant-numeric: tabular-nums; line-height: 1; }
.task-view-tabs > button.selected .tab-count { background: var(--accent-soft); color: var(--accent-text); }
.stage-filter { align-self: start; }
.task-requirements-pane { display: flex; flex-direction: column; gap: 14px; min-width: 0; }
.task-artifacts-pane { display: flex; flex-direction: column; gap: 16px; min-width: 0; }
.task-artifacts-pane :deep(.step-output.targeted) { border-color: var(--accent); box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 22%, transparent); transition: border-color .2s, box-shadow .2s; }
.artifacts-empty { display: grid; justify-items: center; gap: 8px; padding: 36px 16px; border: 1px dashed var(--border); border-radius: var(--r-lg); background: var(--surface-2); color: var(--muted); font-size: 13px; text-align: center; }
.artifacts-empty p { margin: 0; line-height: 1.6; }
.artifacts-state { padding: 8px 0; }
.task-browser-pane { display: flex; flex-direction: column; flex: 1; min-width: 0; min-height: 0; overflow: hidden; }
.detail-back { align-self: flex-start; margin: -4px 0 -4px -8px; color: var(--text-2); }
.task-detail.browser-mode .detail-back { margin: 0 0 0 -6px; }
.detail-head { display: grid; min-width: 0; grid-template-columns: minmax(0, 1fr); gap: 10px; }
.detail-title { margin: 0; font-size: 16px; font-weight: 600; line-height: 1.4; }
.detail-badges { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; }
.detail-badges > .badge { min-width: 0; max-width: 100%; white-space: normal; overflow-wrap: anywhere; }
.detail-time { margin-left: auto; color: var(--muted); font-size: 12px; }
.detail-note { display: flex; align-items: center; gap: 6px; color: var(--muted); font-size: 12px; }
.handoff-note { align-items: flex-start; }
.handoff-note .icon-svg { flex: none; margin-top: 2px; }
.handoff-note-body { min-width: 0; flex: 1; font-size: inherit; line-height: 1.55; }
.handoff-note-body :deep(.markdown-body) { overflow-wrap: anywhere; }
.handoff-note-body :deep(.markdown-body p) { margin: 0 0 4px; }
.handoff-note-body :deep(.markdown-body > :last-child) { margin-bottom: 0; }
.handoff-note-body :deep(.markdown-body ul),
.handoff-note-body :deep(.markdown-body ol) { margin: 0 0 4px; padding-left: 18px; }
.handoff { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.handoff label { display: flex; align-items: center; gap: 6px; font-size: 12px; }
.handoff select { width: auto; min-width: 160px; }
.draft-report h3 { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.draft-report h3 span, .draft-report p { font-size: 12px; color: var(--muted); font-weight: 400; }
.draft-report summary { color: var(--accent); font-size: 13px; cursor: pointer; padding: 8px 0; }
.draft-report .result-box { max-height: min(52vh, 640px); overflow: auto; }
.attention-block { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; padding: 14px 16px; border: 1px solid var(--warn-border); border-radius: var(--r-lg); background: var(--warn-soft); }
.attention-block h3 { display: flex; align-items: center; gap: 6px; color: var(--warn); font-size: 13px; }
.attention-block textarea { width: 100%; background-color: var(--input-bg, var(--surface)); }
.detail-section { display: grid; min-width: 0; grid-template-columns: minmax(0, 1fr); gap: 8px; }
.detail-section h3 { display: flex; align-items: center; gap: 8px; color: var(--muted); font-size: 12px; font-weight: 600; letter-spacing: .02em; }
.plan-count { color: var(--text-2); font-weight: 500; }
.progress-latest { padding: 10px 12px; border-left: 3px solid var(--accent); border-radius: 0 var(--r-md) var(--r-md) 0; background: var(--accent-softer); line-height: 1.6; }
.progress-history summary { color: var(--muted); font-size: 12px; }
.progress-history ol { margin: 6px 0 0; padding-left: 20px; color: var(--text-2); font-size: 12px; line-height: 1.6; }
.progress-history .markdown { font-size: inherit; }
.plan-bar { height: 4px; overflow: hidden; border-radius: 2px; background: var(--surface-3); }
.plan-bar span { display: block; height: 100%; border-radius: 2px; background: var(--accent); transition: width .3s; }
.plan { display: grid; gap: 2px; margin: 0; padding: 0; list-style: none; }
.plan li { display: flex; align-items: flex-start; gap: 10px; padding: 5px 0; color: var(--text-2); line-height: 1.5; }
.step-text { flex: 1; min-width: 0; }
.step-gate { display: inline-flex; align-items: center; margin-left: 6px; padding: 0 5px; border: 1px solid var(--border); border-radius: 999px; background: var(--surface-2); color: var(--muted); font-size: 10.5px; font-weight: 500; line-height: 1.5; vertical-align: baseline; }
.step-mark { display: grid; place-items: center; flex: none; width: 18px; height: 18px; margin-top: 1px; border: 1.5px solid var(--border-strong); border-radius: 50%; color: #fff; }
.plan li.completed { color: var(--muted); }
.plan li.completed .step-mark { border-color: var(--ok); background: var(--ok); }
.plan li.in_progress { color: var(--text); font-weight: 500; }
.plan li.in_progress .step-mark { border-color: var(--accent); background: var(--accent); }
.plan li.blocked .step-mark { border-color: var(--warn); background: var(--warn); }
.result-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.result-export { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; }
.report-causal-link { max-width: 100%; white-space: normal; }
.report-causal-panel { min-width: 0; overflow-wrap: anywhere; }
.result-export-menu { display: flex; flex-wrap: wrap; gap: 4px; }
.result-export-menu button { min-height: 28px; padding: 0 10px; border-color: var(--border); background: var(--surface); font-size: 12px; }
.export-error { margin: 0; color: var(--danger); font-size: 12px; }
.delivery-panel { min-width: 0; }
.delivery-title, .delivery-caveats > strong { display: inline-flex; align-items: center; gap: 6px; }
.delivery-title :deep(svg) { color: var(--accent); }
.partial .delivery-title :deep(svg) { color: var(--warn); }
.delivery-lead { font-size: 15px; line-height: 1.7; font-weight: 550; }
.delivery-caveats { padding: 10px 12px; border-radius: var(--r-md); background: var(--warn-soft); font-size: 13px; line-height: 1.6; }
.delivery-caveats > strong { color: var(--warn); }
.delivery-caveats ul { margin: 4px 0 0; padding-left: 18px; }
.delivery-caveats p { margin: 4px 0 0; }
.delivery-caveats .caveat-item { font-size: inherit; line-height: inherit; }
.delivery-caveats .caveat-item :deep(.markdown-body p) { margin: 0 0 4px; }
.delivery-caveats .caveat-item :deep(.markdown-body > :last-child) { margin-bottom: 0; }
.result-box > * + * { margin-top: 12px; }
.result-box > .delivery-body:not(:first-child) { padding-top: 12px; border-top: 1px solid var(--border); }
.result-body > .result-evidence-body :deep(.markdown) { font-size: 13.5px; line-height: 1.65; color: var(--text); }
.deliverable-artifacts h4 { margin: 0 0 7px; font-size: 12px; color: var(--text-2); }
.deliverable-artifacts h4 span { color: var(--muted); font-weight: 500; }
.deliverable-cards { display: grid; gap: 8px; grid-template-columns: repeat(auto-fit, minmax(min(240px, 100%), 1fr)); }
.deliverable-cards :deep(.file-card), .deliverable-cards :deep(.preview-card) { margin-top: 0; min-height: 48px; max-width: none; min-width: 0; }
.deliverable-cards :deep(.preview-card) { grid-column: 1 / -1; background: var(--accent-softer); border-color: var(--accent-soft); }
.deliverable-cards :deep(.file-name), .deliverable-cards :deep(.preview-title) { white-space: normal; overflow-wrap: anywhere; }
.deliverable-cards :deep(.file-name) { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
.deliverable-cards :deep(.file-card:hover .file-name), .deliverable-cards :deep(.file-card:focus-visible .file-name) { -webkit-line-clamp: unset; }
.deliverable-cards :deep(.file-video-wrap) { min-width: 0; max-width: 100%; }
.result-box { padding: 12px 14px; border: 1px solid var(--border); border-radius: var(--r-lg); background: var(--surface); overflow-x: auto; }
.result-box.failed { border-color: var(--danger-border); background: var(--danger-soft); }
.result-box :deep(.markdown-table) { max-width: 100%; }
.result-box :deep(.markdown-body img) { max-width: 100%; height: auto; }
.result-evidence { margin-top: 12px; border: 1px solid var(--border); border-radius: var(--r-md); background: var(--surface-2); overflow: hidden; }
.result-evidence:first-child { margin-top: 0; }
.result-evidence-summary { display: flex; align-items: center; gap: 6px; padding: 8px 12px; color: var(--text-2); font-size: 12px; font-weight: 600; cursor: pointer; user-select: none; list-style: none; }
.result-evidence-summary::-webkit-details-marker { display: none; }
.result-evidence-summary::before { content: "▸"; font-size: 10px; color: var(--muted); }
.result-evidence[open] > .result-evidence-summary::before { content: "▾"; }
.result-evidence-summary:hover { color: var(--text); }
.result-evidence-count { margin-left: auto; padding: 1px 6px; border-radius: 999px; background: var(--surface-3); color: var(--muted); font-size: 11px; font-weight: 500; font-variant-numeric: tabular-nums; }
.result-evidence-body { padding: 10px 12px; border-top: 1px solid var(--border); background: color-mix(in srgb, var(--surface) 64%, var(--surface-2)); color: var(--text-2); }
.result-evidence-body :deep(.markdown) { font-size: 12.5px; line-height: 1.6; }
.result-evidence-body :deep(.markdown-body ul), .result-evidence-body :deep(.markdown-body ol) { margin: 0; padding-left: 18px; }
.result-evidence-body :deep(.markdown-body li) { margin: 4px 0; }
.result-evidence-body :deep(.markdown-body li:first-child) { margin-top: 0; }
.result-evidence-body :deep(.markdown-body li:last-child) { margin-bottom: 0; }
.stop-spinner { width: 12px; height: 12px; border-width: 1.8px; }
.meta-list { gap: 6px; }
.meta-list > .meta-item { display: flex; align-items: flex-start; gap: 6px; margin: 0; color: var(--muted); font-size: 12px; line-height: 1.55; }
.meta-list .icon-svg { flex: none; margin-top: 2px; }
.meta-checkpoint { display: grid; grid-template-columns: minmax(0, 1fr); gap: 4px; padding: 10px 12px; border: 1px solid var(--border); border-radius: var(--r-md); background: var(--surface-2); }
.meta-checkpoint-head { display: flex; align-items: center; gap: 6px; color: var(--muted); font-size: 12px; font-weight: 600; line-height: 1.4; }
.meta-checkpoint-head .icon-svg { margin-top: 0; }
.meta-checkpoint-body { min-width: 0; color: var(--text-2); font-size: 12px; line-height: 1.6; }
.meta-checkpoint-body :deep(.markdown-body) { overflow-wrap: anywhere; }
.meta-checkpoint-body :deep(.markdown-body p) { margin: 0 0 6px; }
.meta-checkpoint-body :deep(.markdown-body > :last-child) { margin-bottom: 0; }
.meta-checkpoint-body :deep(.markdown-body ul),
.meta-checkpoint-body :deep(.markdown-body ol) { margin: 0 0 6px; padding-left: 18px; }
.meta-checkpoint-body :deep(.markdown-body pre) { overflow-x: auto; max-width: 100%; }
.detail-foot { position: sticky; bottom: 0; z-index: 1; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: auto; margin-inline: -24px; padding: 12px 24px max(12px, env(safe-area-inset-bottom, 0px)); border-top: 1px solid var(--border); background: var(--surface); }
.detail-foot:not(:has(button, .hint)) { display: none; }
.detail-foot > button { min-width: 0; max-width: 100%; white-space: normal; overflow-wrap: anywhere; }
.detail-foot .hint { min-width: 0; overflow-wrap: anywhere; }
.detail-foot .spacer { flex: 1; }
@media (max-width: 767px), (max-width: 1023px) and (max-height: 500px) {
  .task-detail { padding: var(--mobile-gutter) var(--mobile-gutter) 0; gap: var(--mobile-gutter); }
  .task-detail.browser-mode { min-height: 0; }
  .task-view-bar, .task-detail.browser-mode .task-view-bar {
    position: sticky;
    top: 0;
    z-index: 2;
    flex-wrap: nowrap;
    gap: 4px;
    margin: calc(-1 * var(--mobile-gutter)) calc(-1 * var(--mobile-gutter)) 0;
    min-height: 45px;
    padding: 2px var(--mobile-gutter);
    border-bottom: 1px solid var(--border);
    background: var(--surface);
  }
  .task-detail.browser-mode .task-view-bar { margin: 0; }
  .detail-back, .task-detail.browser-mode .detail-back {
    align-self: center;
    flex: none;
    min-width: var(--mobile-control);
    min-height: var(--mobile-control);
    margin: 0;
  }
  .task-view-bar:has(.task-view-tabs) .detail-back > span { display: none; }
  .task-view-tabs { container: task-tabs / inline-size; flex: 1; min-width: 0; border-radius: var(--mobile-radius); }
  .task-view-tabs > button { flex: 1 0 auto; min-height: var(--mobile-segment); padding: 0 4px; gap: 3px; font-size: 13px; }
  .tab-count { flex: none; padding-inline: 4px; }
  @container task-tabs (max-width: 325px) {
    .task-view-tabs:has(> :nth-child(4)) > button .icon-svg { display: none; }
  }
  @container task-tabs (max-width: 240px) {
    .task-view-tabs > button { padding-inline: 2px; }
    .task-view-tabs > button .icon-svg { display: none; }
  }
  .detail-head { gap: 6px; }
  .detail-title { grid-row: 1; }
  .detail-badges { gap: 4px 8px; }
  .detail-badges > .detail-note { display: block; max-width: 100%; }
  .detail-badges > .badge { height: auto; min-height: 20px; padding-block: 2px; line-height: 1.35; }
  .detail-time { margin: 0; white-space: nowrap; }

  .result-head { container: delivery-heading / inline-size; gap: 4px 8px; }
  .result-export { max-width: 100%; gap: 2px; }
  .result-export > button { min-height: var(--mobile-control); padding-inline: 4px; gap: 3px; font-size: 12px; }
  .result-export-menu { grid-column: 1 / -1; flex-basis: 100%; }
  @container delivery-heading (max-width: 310px) {
    .result-export > button { padding-inline: 2px; }
  }
  @container delivery-heading (max-width: 280px) {
    .result-export:has(> button:nth-of-type(4)) { display: grid; flex-basis: 100%; grid-template-columns: auto auto; column-gap: 8px; }
    .result-export > button { justify-content: flex-start; }
  }

  .task-detail:not(:has(> .detail-foot button, > .detail-foot .hint)) { padding-bottom: max(12px, env(safe-area-inset-bottom, 0px)); }
  .detail-foot {
    gap: 6px;
    margin-inline: calc(-1 * var(--mobile-gutter));
    padding: 8px var(--mobile-gutter) max(8px, env(safe-area-inset-bottom, 0px));
  }
  .detail-foot > button { min-height: var(--mobile-control); padding: 2px 5px; gap: 4px; font-size: 13px; }
  /* More actions share column edges and scroll with the task. */
  .detail-foot:has(> button:nth-of-type(4)) {
    container: footer-actions / inline-size;
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 86px), 1fr));
    align-items: stretch;
  }
  /* A completed task usually has five actions, or six with the execution log.
     Keep both rows balanced when the phone has room for three columns. */
  .detail-foot:has(> button:nth-of-type(5):last-of-type):has(> .primary),
  .detail-foot:has(> button:nth-of-type(6):last-of-type) {
    grid-template-columns: repeat(auto-fit, minmax(min(100%, clamp(86px, 30%, 130px)), 1fr));
  }
  @container footer-actions (min-width: 180px) {
    .detail-foot:has(> button:nth-of-type(5):last-of-type) > .primary { grid-column: span 2; }
  }
  @container footer-actions (max-width: 390px) {
    .detail-foot:has(> button:nth-of-type(6):last-of-type) > .primary { padding-inline: 2px; font-size: 12px; }
    .detail-foot:has(> button:nth-of-type(6):last-of-type) > .primary .icon-svg { display: none; }
  }
  .detail-foot:has(> button:nth-of-type(4), .hint), .task-detail:has(.assist-card) > .detail-foot { position: static; }
  .attention-block button, .handoff button, .schedule-controls button { min-height: var(--mobile-control); }
  .detail-foot .spacer { display: none; }
  .detail-foot .hint { grid-column: 1 / -1; flex-basis: 100%; }
}
.settle-list { margin: 0; padding: 0; list-style: none; display: grid; gap: 8px; }
.settle-list label { display: flex; gap: 8px; align-items: flex-start; line-height: 1.5; }
.settle-kind { flex: none; color: var(--muted); font-size: 12px; }
.settle em { color: var(--warn); font-style: normal; font-size: 12px; }
.settle em.settled-ok { color: var(--ok); }
.settle-feedback { color: var(--ok); font-size: 12px; }
.settle-feedback.err { color: var(--danger); }
.schedule-run-crumb { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 8px 12px; border: 1px solid var(--border); border-radius: var(--r-md); background: var(--surface-2); font-size: 12px; }
.crumb-tag { display: inline-flex; align-items: center; gap: 5px; color: var(--accent-text); }
.crumb-tag strong { font-weight: 600; }
.crumb-pill { display: inline-flex; align-items: center; gap: 3px; padding: 1px 7px; border-radius: 999px; background: var(--surface-3); color: var(--text-2); font-size: 11px; }
.crumb-pill.silent { color: var(--muted); }
.crumb-parent { display: inline-flex; align-items: center; gap: 3px; margin-left: auto; font-size: 12px; }
.schedule-template-panel { display: grid; gap: 10px; padding: 12px 14px; border: 1px solid var(--border); border-radius: var(--r-lg); background: var(--surface-2); }
.schedule-meta-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; }
.schedule-meta-cell { display: grid; gap: 3px; min-width: 0; }
.schedule-meta-cell .meta-k { color: var(--muted); font-size: 11px; font-weight: 500; }
.schedule-meta-cell .meta-v { display: inline-flex; align-items: center; gap: 5px; color: var(--text); font-size: 12.5px; font-weight: 600; font-variant-numeric: tabular-nums; }
.schedule-active-banner { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; width: 100%; height: auto; padding: 8px 10px; border: 1px solid color-mix(in srgb, var(--accent) 32%, var(--border)); border-radius: var(--r-md); background: var(--accent-softer); color: var(--text); font-size: 12px; font-weight: 500; text-align: left; }
.schedule-active-banner.warn { border-color: var(--warn-border); background: var(--warn-soft); color: var(--warn); }
.schedule-active-banner.deferred { align-items: flex-start; border-color: var(--border-strong); background: var(--surface); color: var(--text); font-weight: 400; }
.schedule-active-banner .banner-main { display: grid; gap: 4px; flex: 1; min-width: 0; }
.schedule-active-banner .banner-top { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; }
.schedule-active-banner .banner-head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; color: var(--text); }
.schedule-active-banner .banner-head strong { font-weight: 600; }
.schedule-active-banner .banner-pill { display: inline-flex; align-items: center; padding: 1px 6px; border-radius: 999px; background: var(--surface-3); color: var(--text-2); font-size: 11px; font-weight: 500; font-variant-numeric: tabular-nums; }
.schedule-active-banner .banner-pill.handoff, .crumb-pill.handoff { background: var(--warn-soft); color: var(--warn); }
.schedule-active-banner .banner-meta { color: var(--text-2); font-size: 11.5px; font-variant-numeric: tabular-nums; }
.schedule-active-banner .banner-checkpoint { display: grid; gap: 2px; margin-top: 2px; padding-top: 6px; border-top: 1px solid var(--border); color: var(--muted); font-size: 11.5px; line-height: 1.5; }
.schedule-active-banner .banner-checkpoint-label { color: var(--muted); font-size: 11px; font-weight: 600; }
.schedule-active-banner .banner-checkpoint-body { min-width: 0; color: var(--text-2); font-size: 11.5px; line-height: 1.55; }
.schedule-active-banner .banner-checkpoint-body :deep(.markdown-body) { overflow-wrap: anywhere; }
.schedule-active-banner .banner-checkpoint-body :deep(.markdown-body p) { margin: 0 0 4px; }
.schedule-active-banner .banner-checkpoint-body :deep(.markdown-body > :last-child) { margin-bottom: 0; }
.schedule-active-banner .banner-checkpoint-body :deep(.markdown-body ul),
.schedule-active-banner .banner-checkpoint-body :deep(.markdown-body ol) { margin: 0 0 4px; padding-left: 16px; }
.schedule-active-banner .banner-checkpoint-body :deep(.markdown-body pre) { overflow-x: auto; max-width: 100%; }
.schedule-active-banner .banner-link { display: inline-flex; align-items: center; gap: 2px; margin-left: auto; color: var(--accent-text); font-weight: 600; flex: none; }
.schedule-child-wait { display: grid; gap: 5px; padding: 10px 14px; border: 1px solid var(--border-strong); border-radius: var(--r-lg); background: var(--surface-2); font-size: 12px; }
.child-wait-head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; color: var(--text); }
.child-wait-head strong { font-weight: 600; }
.child-wait-meta { margin: 0; color: var(--text-2); font-variant-numeric: tabular-nums; }
.child-wait-hint { margin: 0; color: var(--muted); font-size: 11.5px; }
.schedule-supplements, .schedule-audit { font-size: 12px; color: var(--text-2); }
.schedule-supplements summary, .schedule-audit summary { cursor: pointer; color: var(--muted); }
.schedule-supplements li { white-space: pre-wrap; overflow-wrap: anywhere; }
.schedule-supplements ol { margin: 6px 0 0; padding-left: 18px; display: grid; gap: 4px; }
.schedule-audit-list { margin: 8px 0 0; padding: 0; list-style: none; display: grid; gap: 6px; }
.schedule-audit-item { display: grid; gap: 3px; padding: 7px 10px; border: 1px solid var(--border); border-radius: var(--r-md); background: var(--surface); }
.audit-row-top { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 11.5px; }
.audit-time { color: var(--muted); font-variant-numeric: tabular-nums; }
.audit-badge { display: inline-flex; align-items: center; padding: 1px 6px; border-radius: 999px; font-size: 11px; font-weight: 500; }
.audit-badge.action { background: var(--accent-soft); color: var(--accent-text); }
.audit-badge.action.blocked { background: var(--warn-soft); color: var(--warn); }
.audit-badge.source { background: var(--surface-3); color: var(--text-2); }
.audit-actor { color: var(--muted); font-size: 11px; }
.audit-diff { margin: 0; color: var(--text); font-size: 11.5px; font-variant-numeric: tabular-nums; }
.audit-note { margin: 0; color: var(--muted); font-size: 11.5px; line-height: 1.45; }
.schedule-controls { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; padding-top: 4px; border-top: 1px solid var(--border); }
.schedule-err { margin: 0; color: var(--danger); font-size: 12px; }
.unverified-draft-confirm { display: grid; gap: 8px; padding: 10px 12px; border: 1px solid var(--warn-border); border-radius: var(--r-md); background: color-mix(in srgb, var(--surface) 86%, transparent); }
.unverified-draft-confirm p { margin: 0; color: var(--text-2); font-size: 12px; line-height: 1.5; }
.silent-run-note { padding: 10px 12px; border: 1px dashed var(--border); border-radius: var(--r-md); background: var(--surface-2); }
</style>
