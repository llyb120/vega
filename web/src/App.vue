<script setup vapor>
import {
  computed,
  defineVaporAsyncComponent,
  nextTick,
  onBeforeUnmount,
  onMounted,
  provide,
  ref,
  shallowReactive,
  shallowRef,
  watch,
} from "vue";
import { ONBOARDING_OFFER_MS } from "../../shared/onboarding";
import { shownLocally, rememberShownLocally } from "./tutorial-presentation";
import PrincipleEditor from "./PrincipleEditor.vue";
import { principleIssue } from "../../shared/work-principles";
import BotSharing from "./BotSharing.vue";
import BotExperience from "./BotExperience.vue";
import BotSharedSettings from "./BotSharedSettings.vue";
import ResourcesView from "./ResourcesView.vue";
import { SseSocket } from "./sse-socket.js";
import { formatBeijing } from "../../shared/time";
import { isRunningTask, isWaitingTask, needsAttention } from "./task-status";
import { stopTaskFeedbackMessage } from "./stop-task-state.js";
import EmployeeChat from "./EmployeeChat.vue";
import { clearChatCache, pruneChatCache } from "./chat-cache.js";
import { mergeMessages } from "./chat-history.js";
import { markSeen, seenSeq } from "./seen.js";
import EmployeeHeader from "./EmployeeHeader.vue";
import {useWorkspaceUpdates} from "./use-workspace-updates.js";
import AppSidebar from "./AppSidebar.vue";
const OnboardingIntro = defineVaporAsyncComponent(() => import("./OnboardingIntro.vue"));
const OnboardingGuide = defineVaporAsyncComponent(() => import("./OnboardingGuide.vue"));
import PageHeader from "./PageHeader.vue";
import ThemeSwitch from "./ThemeSwitch.vue";
import Icon from "./Icon.vue";
import GlobalCommandPalette from "./GlobalCommandPalette.vue";
import { attachmentPayload, isImage, isUploadAborted, readAttachments, setUploadCsrf, useAttachmentInput } from "./attachments.js";
import { setPreviewCsrf } from "./export-meta.js";
import { mentionSignature } from "./markdown.js";
import { clearAllOutboxes, useOutbox } from "./use-outbox.js";
import { useStickBottom } from "./use-stick-bottom.js";
import { openImageLightbox } from "./image-lightbox.js";
import { notifyBrowserTaskEvent } from "./notifications.js";
import { hasActionModifier, isImeEvent } from "./mention.js";
import { mergeChatSnapshot, useUnread } from "./unread.js";
import { ADMIN_PAGES, EMPLOYEE_TABS, parseRoute, formatRoute } from "./router.js";
import { BUILD_TITLE, BUILD_VERSION } from "./build-info.js";

const SettingsView = defineVaporAsyncComponent(() => import("./SettingsView.vue"));
const WorkspaceFilesView = defineVaporAsyncComponent(() => import("./WorkspaceFilesView.vue"));
const ClientAuthorization = defineVaporAsyncComponent(() => import("./ClientAuthorization.vue"));
const TokenStatsView = defineVaporAsyncComponent(() => import("./TokenStatsView.vue"));
const ConversationTimeline = defineVaporAsyncComponent(() => import("./ConversationTimeline.vue"));
const ExperiencesView = defineVaporAsyncComponent(() => import("./ExperiencesView.vue"));
const EmployeeSessionView = defineVaporAsyncComponent(() => import("./EmployeeSessionView.vue"));
const EmployeeTasks = defineVaporAsyncComponent(() => import("./EmployeeTasks.vue"));
const MatterWorkspace = defineVaporAsyncComponent(() => import("./MatterWorkspace.vue"));
const BotArtifactWorkspace = defineVaporAsyncComponent(() => import("./BotArtifactWorkspace.vue"));
const EmployeeSchedule = defineVaporAsyncComponent(() => import("./EmployeeSchedule.vue"));
const EmployeeMemories = defineVaporAsyncComponent(() => import("./EmployeeMemories.vue"));
const EmployeeCapabilities = defineVaporAsyncComponent(() => import("./EmployeeCapabilities.vue"));
const EmployeeSettings = defineVaporAsyncComponent(() => import("./EmployeeSettings.vue"));
const EmployeeSummonOverlay = defineVaporAsyncComponent(() => import("./EmployeeSummonOverlay.vue"));
const EmployeeCopyModal = defineVaporAsyncComponent(() => import("./EmployeeCopyModal.vue"));
const GroupChat = defineVaporAsyncComponent(() => import("./GroupChat.vue"));
const DebugSessions = defineVaporAsyncComponent(() => import("./DebugSessions.vue"));
const BrowserView = defineVaporAsyncComponent(() => import("./BrowserView.vue"));
const Accounts = defineVaporAsyncComponent(() => import("./Accounts.vue"));
const confirm = window.confirm.bind(window);
// Keep the request in the URL across login and reload; the verifier remains exclusively in the client.
const clientAuthorization = ref(new URL(window.location.href).searchParams.get("client_authorization") || "");
const narrow = ref(false),
  wide = ref(false),
  navigationOpen = ref(false),
  navigation = ref(null),
  menuButton = ref(null),
  imageInput = ref(null),
  onlineClients = ref([]),
  clientListReady = ref(false);
const localConnected = computed(() => onlineClients.value.length > 0);
const clientStatus = computed(() => !clientListReady.value ? "客户端状态同步中" : localConnected.value ? `客户端在线 · ${onlineClients.value.length} 台` : "无在线客户端");
const mobileTitles = {
  chat: "对话",
  employee: "热心市民",
  group: "群聊",
  debug: "调试会话",
  browser: "浏览器",
  experiences: "经验图谱",
  account: "账号",
  workspace: "文件管理",
  resources: "资源",
  usage: "Token 统计",
  settings: "设置",
};
function closeNavigation() {
  if (!navigationOpen.value) return;
  navigationOpen.value = false;
  nextTick(() => [...document.querySelectorAll("[data-nav-trigger]")].find((el) => el.getClientRects().length)?.focus());
}
async function openNavigation() {
  navigationOpen.value = true;
  await nextTick();
  (navigation.value?.querySelector(".close-navigation") || navigation.value?.querySelector("button"))?.focus();
}
provide("openNavigation", openNavigation);
let cachedMentionSig = "";
let cachedMentionPeople = [];
const mentionPeople = computed(() => {
  const next = employees.value.map((e) => ({ id: e.id, name: e.name }));
  const sig = mentionSignature(next);
  if (sig === cachedMentionSig) return cachedMentionPeople;
  cachedMentionSig = sig;
  cachedMentionPeople = next;
  return next;
});
provide("mentions", { people: mentionPeople, open: (id) => { if (employees.value.some((e) => e.id === id)) void chooseEmployee(id); } });
function navigationKey(event) {
  if (!navigationOpen.value) return;
  if (event.key === "Escape") {
    event.preventDefault();
    closeNavigation();
    return;
  }
  if (event.key !== "Tab") return;
  const controls = [
    ...navigation.value.querySelectorAll(
      "button:not(:disabled),a[href],input,select",
    ),
  ].filter((el) => el.getClientRects().length);
  const first = controls[0],
    last = controls.at(-1);
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last?.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first?.focus();
  }
}
onMounted(() => {
  const media = window.matchMedia("(max-width: 767px)"),
    full = window.matchMedia("(min-width: 1100px)"),
    wideMedia = window.matchMedia("(min-width: 1280px)"),
    viewport = window.visualViewport;
  let layoutRaf = 0;
  let lastAppHeight = "";
  let lastAppTop = "";
  const applyLayout = () => {
    layoutRaf = 0;
    narrow.value = media.matches;
    wide.value = wideMedia.matches;
    if (full.matches) closeNavigation();
    if (!viewport || viewport.scale === 1) {
      const nextHeight = `${Math.round(viewport?.height || window.innerHeight)}px`;
      const nextTop = `${Math.round(viewport?.offsetTop || 0)}px`;
      if (nextHeight !== lastAppHeight) {
        lastAppHeight = nextHeight;
        document.documentElement.style.setProperty("--app-height", nextHeight);
      }
      if (nextTop !== lastAppTop) {
        lastAppTop = nextTop;
        document.documentElement.style.setProperty("--app-top", nextTop);
      }
    }
  };
  const scheduleLayout = () => {
    if (layoutRaf) return;
    if (typeof requestAnimationFrame === "function") layoutRaf = requestAnimationFrame(applyLayout);
    else applyLayout();
  };
  applyLayout();
  media.addEventListener("change", scheduleLayout);
  full.addEventListener("change", scheduleLayout);
  wideMedia.addEventListener("change", scheduleLayout);
  window.addEventListener("resize", scheduleLayout, { passive: true });
  viewport?.addEventListener("resize", scheduleLayout, { passive: true });
  viewport?.addEventListener("scroll", scheduleLayout, { passive: true });
  onBeforeUnmount(() => {
    if (layoutRaf && typeof cancelAnimationFrame === "function") cancelAnimationFrame(layoutRaf);
    layoutRaf = 0;
    media.removeEventListener("change", scheduleLayout);
    full.removeEventListener("change", scheduleLayout);
    wideMedia.removeEventListener("change", scheduleLayout);
    window.removeEventListener("resize", scheduleLayout);
    viewport?.removeEventListener("resize", scheduleLayout);
    viewport?.removeEventListener("scroll", scheduleLayout);
    document.documentElement.style.removeProperty("--app-height");
    document.documentElement.style.removeProperty("--app-top");
  });
});
const user = ref(null),
  csrfToken = ref(""),
  setupRequired = ref(false),
  username = ref(""),
  password = ref(""),
  setupToken = ref(""),
  authBusy = ref(false),
  // Until /auth/me answers, show neither login nor shell so a refresh doesn't flash the login page.
  authChecking = ref(true);
const isAdmin = computed(() => user.value?.role === "admin"),
  canExecute = computed(() => !!user.value && user.value.role !== "viewer");
const botCreation = ref(null);
const canCreateBot = computed(() =>
  botCreation.value ? Boolean(botCreation.value.canCreate) : canExecute.value,
);
const botCreateBlockedInfo = computed(() => {
  const status = botCreation.value;
  const reason = status?.reason || (!canExecute.value ? "viewer" : "");
  if (reason === "viewer" || !canExecute.value) {
    return {
      title: "只读账号不能创建热心市民",
      desc: "其他用户共享给你的热心市民会出现在这里。",
    };
  }
  if (reason === "user_disabled") {
    return {
      title: "当前账号已停用",
      desc: "无法创建新的热心市民。",
    };
  }
  if (reason === "policy_denied" || reason === "user_denied") {
    return {
      title: "当前账号暂无创建热心市民权限",
      desc: "管理员暂未开放你的新建热心市民权限；你仍可继续使用已有热心市民或使用共享给你的热心市民，如需新增请联系管理员。",
    };
  }
  if (reason === "user_quota_full") {
    const used = status?.used ?? employees.value.length;
    const limit = status?.limit ?? used;
    return {
      title: `已达到热心市民数量上限（${used} / ${limit}）`,
      desc: "你名下的热心市民数量已满；如需新建，可先删除闲置热心市民释放名额，或联系管理员调高上限。",
    };
  }
  if (reason === "global_quota_full") {
    const used = status?.globalUsed ?? "";
    const limit = status?.globalLimit ?? "";
    const suffix = limit !== "" ? `（${used} / ${limit}）` : "";
    return {
      title: `全站热心市民总数已达上限${suffix}`,
      desc: "站点热心市民总配额已满，请联系管理员清理闲置热心市民或调高全站上限。",
    };
  }
  return {
    title: "当前暂无法创建热心市民",
    desc: "请联系管理员检查热心市民创建策略与配额设置。",
  };
});
function isAllowedSettingsSub(sub) {
  if (!sub) return true;
  if (isAdmin.value) return true;
  if (canExecute.value) {
    return ["providers", "scenes", "vault", "external-mcp", "principles", "triggers"].includes(sub);
  }
  return ["vault", "external-mcp", "principles"].includes(sub);
}
const canWriteCurrent = computed(
  () =>
    canExecute.value &&
    !!current.value?.employeeId &&
    !sessionLoading.value &&
    !current.value?.taskId &&
    (!current.value ||
      (current.value.ownerId
        ? current.value.ownerId === user.value?.id
        : isAdmin.value)),
);
const authenticated = ref(false),
  error = ref(""),
  notice = ref(""),
  view = ref("employee");
watch(view, closeNavigation);
const onboarding = ref(null), onboardingReady = ref(false), onboardingBusy = ref(false);
const onboardingScope = ref(0);

const ALERT_DISMISS_MS = 6000;
let noticeTimer, errorTimer, employeeErrorTimer;
let errorToastHovered = false;
function scheduleErrorDismiss(text = error.value) {
  clearTimeout(errorTimer);
  errorTimer = undefined;
  if (text && authenticated.value && !errorToastHovered) {
    errorTimer = setTimeout(() => { if (error.value === text) error.value = ""; }, ALERT_DISMISS_MS);
  }
}
function pauseErrorToast() {
  errorToastHovered = true;
  clearTimeout(errorTimer);
  errorTimer = undefined;
}
function resumeErrorToast() {
  errorToastHovered = false;
  scheduleErrorDismiss();
}
watch(notice, (text) => {
  clearTimeout(noticeTimer);
  if (text) noticeTimer = setTimeout(() => { if (notice.value === text) notice.value = ""; }, ALERT_DISMISS_MS);
});
watch(error, (text) => {
  scheduleErrorDismiss(text);
});
// Large read-only lists use shallowRef (was: const sessions = ref([])).
const sessions = shallowRef([]),
  current = ref(null),
  messages = shallowRef([]),
  newFrom = ref(0),
  sessionLoading = ref(false),
  folds = ref([]),
  running = ref({}),
  composer = ref({ text: "", attachments: [] }),
  draft = computed({
    get: () => composer.value.text,
    set: (text) => { composer.value.text = text; },
  }),
  attachments = computed({
    get: () => composer.value.attachments,
    set: (items) => { composer.value.attachments = items; },
  }),
  sending = ref(false);
// shortcut: drafts live only in this page; add persistence if reload recovery is required.
const drafts = new Map([["", composer.value]]);
function restoreDraft() {
  const id = current.value?.id || "";
  composer.value = drafts.get(id) || { text: "", attachments: [] };
  drafts.set(id, composer.value);
}
const contextBudget = ref(null);
const live = ref(""),
  thinking = ref(""),
  model = ref(""),
  activeTools = ref([]),
  transcript = ref(null),
  project = ref(""),

  config = ref({}),
  tokenBudget = ref(null);
const circuitBreakerBannerText = computed(() => {
  if (!isAdmin.value) {
    return "系统每日预算已达上限，大模型调用已暂停，请联系管理员手动恢复。";
  }
  if (tokenBudget.value?.trippedMetric === "cost") {
    return "今日费用预算已达上限，全站大模型调用已熔断，请手动启动后恢复。";
  }
  if (tokenBudget.value?.trippedMetric === "tokens") {
    return "今日 Token 预算已达上限，全站大模型调用已熔断，请手动启动后恢复。";
  }
  return "每日预算已触发熔断，全站大模型调用已暂停。";
});
const sharingPanel = ref(null);
const employee = ref({
    tasks: [],
    memories: [],
    runs: [],
  }),
  employeeTab = ref("chat"),
  employeeTaskFilter = ref("active"),
  employeeTaskFocus = ref(""),
  employeeIntentAnchor = ref(""),
  employeeMatterLocation = ref(null),
  employeeArtifactFocus = ref(null),
  employeeFocusedTask = ref(null),
  employeeScheduleEditTaskId = ref(""),
  employeeSaving = ref(false),
  employeeRsiSaving = ref(false),
  employeeSleepSaving = ref(false),
  employeeSleepScheduleSaving = ref(false),
  employeeDeleting = ref(false), employeeResetting = ref(""), employeeLeaving = ref(false),
  employeeMenu = ref(null),
  debugRevision = ref(0),
  employees = shallowRef([]),
  selectedEmployee = ref(""),
  selectedEmployeeSummary = computed(() =>
    selectedEmployee.value ? employees.value.find((e) => e.id === selectedEmployee.value) || null : null,
  ),
  selectedChatTaskId = ref(""),
  selectedChatTopicMeta = ref(null),
  selectedChatTopicTick = ref(0),
  employeeTaskArtifactFocus = ref(null),
  employeeTaskReturn = ref(null),
  // 群聊: the viewer's groups (sidebar), the open one ("" with view "group" = the create form) and its live revision.
  legacyGroups = ref(false),
  groups = shallowRef([]),
  selectedGroup = ref(""),
  selectedGroupSummary = computed(() =>
    selectedGroup.value ? groups.value.find((g) => g.id === selectedGroup.value) || null : null,
  ),
  selectedGroupTask = ref(null),
  groupRevision = ref(0),
  groupMessageEvent = shallowRef(null),
  employeeEvent = ref(null),
  employeeComposers = ref({}),
  creatingEmployee = ref(false),
  copyModalOpen = ref(false),
  summonedEmployee = ref(null),
  newEmployeeName = ref(""),
  newEmployeeInstruction = ref([]),
  employeeSession = ref(""),
  employeeSessionVersion = ref(0),
  matterRecordSession = ref(""),
  employeeChatVersion = ref(0),
  employeeChatEpoch = ref(0),
  employeeScheduleVersion = ref(0),
  employeeIntentRevision = ref(0),
  workspaceUpdateRevision = ref(0),
  employeeFinishedLimit = ref(50),
  employeeIncludeAllTasks = ref(false),
  loadingMoreHistory = ref(false),
  employeeError = ref(""),
  taskText = ref(""),
  memoryText = ref(""),
  memoryID = ref(""),
  importance = ref(1),
  activeTaskCount = ref(null);
const employeeMatterAnchor=computed(()=>employeeMatterLocation.value?.employee===selectedEmployee.value?employeeMatterLocation.value.anchor:"");
watch(selectedEmployee, () => {
  copyModalOpen.value = false;
  employeeIntentAnchor.value = "";
  employeeArtifactFocus.value=null;
});
watch(employeeTab, (tab, previous) => {
  if (tab === "intent" && previous !== "intent") {
    // Original records request a heavy full task snapshot. On a quick return
    // that response is discarded by the tab check below anyway; cancel it
    // so a mobile connection is free for the selected matter's read.
    if(previous==="tasks")employeeFetchController?.abort();
    const focus = previous === "tasks" ? employeeTaskFocus.value : previous === "chat" ? selectedChatTaskId.value : "";
    if (focus) employeeIntentAnchor.value = focus;
    // The tab normally consumes the already-authorized compact task list.
    // Only a still-pending initial list needs to be refreshed.
    if (user.value && selectedEmployee.value && !Array.isArray(employee.value.tasks) &&
        (typeof routeReady === "undefined" || routeReady)) void refreshEmployee(false, { skipList: true });
  }
  if (user.value && selectedEmployee.value && (typeof routeReady === "undefined" || routeReady) && tab === "tasks" && previous !== "tasks") void refreshEmployee(false, { skipList: true });
});
watch(employeeError, (text) => {
  clearTimeout(employeeErrorTimer);
  if (text) employeeErrorTimer = setTimeout(() => { if (employeeError.value === text) employeeError.value = ""; }, ALERT_DISMISS_MS);
});
watch([employeeTab, selectedEmployee, view, creatingEmployee, employeeSession], () => {
  employeeError.value = "";
});

let eventsSocket,
  eventsReady = false,
  eventsWasConnected = false,
  eventGeneration = 0,
  eventReconnect,
  eventRetryDelay = 500,
  eventsWatchdog,
  eventCursor = "",
  lastEventAt = 0,
  eventQueue = Promise.resolve(),
  closed = false,
  sessionRequest = 0,
  employeeRefreshTimer;
const EVENT_SILENCE_MS = 120000;
const visitedEmployeeTabs = ref(new Set(["chat"]));
function markEmployeeTabVisited(tab) {
  if (!tab || tab === "browser" || visitedEmployeeTabs.value.has(tab)) return;
  const next = new Set(visitedEmployeeTabs.value);
  next.add(tab);
  visitedEmployeeTabs.value = next;
}
function resetEmployeeVisitedTabs(initialTab = employeeTab.value) {
  visitedEmployeeTabs.value = new Set(initialTab && initialTab !== "browser" ? [initialTab] : []);
}
watch(employeeTab, (tab) => { markEmployeeTabVisited(tab); }, { immediate: true });
watch(selectedEmployee, () => {
  resetEmployeeVisitedTabs(employeeTab.value);
  selectedChatTaskId.value = "";
  selectedChatTopicMeta.value = null;
  employeeTaskArtifactFocus.value = null;
  employeeTaskReturn.value = null;
});
const continuousChat = computed(() => !!employee.value.canManage || (employee.value.mine === false && !employee.value.readOnly));
const selectedChatTopic = computed(() => {
  const id = selectedChatTaskId.value;
  if (!id) return null;
  const task = employeeTaskById.value?.get(id);
  const title = task
    ? String(task.title || task.text || "").replace(/\s+/g, " ").trim()
    : (selectedChatTopicMeta.value?.id === id ? selectedChatTopicMeta.value.title : "");
  return { taskId: id, title: title || id, openTick: selectedChatTopicTick.value };
});
let chatArtifactFocusSeq = 0, chatMatterNavigationSeq=0, chatMatterNavigation=null;
// The source may be a genuine child execution, never a route anchor. A
// delayed source resolution must not replace another BOT/tab or click.
function cancelChatMatterNavigation(){
  chatMatterNavigationSeq++;chatMatterNavigation?.abort();chatMatterNavigation=null;
}
watch([view,selectedEmployee,employeeTab,employeeTaskFocus,employeeSession,selectedChatTaskId],cancelChatMatterNavigation,{flush:"sync"});
function visibleChatMatterSource(){
  return employeeWorkspaceActive.value&&chatVisible.value&&!creatingEmployee.value&&!employee.value.readOnly&&
    employee.value.id===selectedEmployee.value&&employeeTabs.value.some(([id])=>id==="chat");
}
async function openChatMatterSource(taskId){
  const bot=selectedEmployee.value,actor=user.value?.id,fromTab=employeeTab.value;
  if(!bot||!actor||!visibleChatMatterSource())return;
  const seq=++chatMatterNavigationSeq;
  chatMatterNavigation?.abort();const request=chatMatterNavigation=new AbortController();
  const current=()=>seq===chatMatterNavigationSeq&&!request.signal.aborted&&selectedEmployee.value===bot&&user.value?.id===actor&&employeeTab.value===fromTab&&visibleChatMatterSource();
  try{
    const result=await api("/employees/"+encodeURIComponent(bot)+"/matters?view=directory&from="+encodeURIComponent(taskId),"GET",undefined,{signal:request.signal,priority:"high"});
    if(!current())return;
    // The exact authorized historical/native catalogue returns a canonical
    // matter root or null. Do not guess it from the child, active list,
    // title, current selection, or another BOT's task record.
    if(result?.focused===null){await openEmployeeTask(taskId,undefined,current);return;}
    const focus=result?.focused;
    if(typeof focus?.id!=="string"||!focus.id||typeof focus?.anchor!=="string"||!focus.anchor||focus.anchor.length>128||/[\u0000-\u001f\/]/.test(focus.anchor))throw Error("Invalid matter source");
    openArtifactMatter(focus);
  }catch(e){if(current())toast("暂时无法打开这条事项记录");}
  finally{if(chatMatterNavigation===request)chatMatterNavigation=null;}
}
function setChatTopic(taskId) {
  const next = typeof taskId === "string" ? taskId : "";
  selectedChatTaskId.value = next;
  if (next) selectedChatTopicTick.value++;
  else selectedChatTopicMeta.value = null;
}
function openChatTaskTopic(id, meta) {
  const taskId = typeof id === "string" ? id : id?.taskId || id?.id || "";
  if(meta?.view!=="matter")cancelChatMatterNavigation();
  if (!taskId) { setChatTopic("");return; }
  // Exact original references, approvals and assist open the established
  // secondary record rather than silently changing the user's chat topic.
  if(meta?.view==="artifacts"||meta?.view==="detail"){
    void openEmployeeTask(taskId,meta);return;
  }
  if(meta?.view==="matter"){
    void openChatMatterSource(taskId);return;
  }
  if (meta?.title) selectedChatTopicMeta.value = { id: taskId, title: String(meta.title) };
  employeeTab.value = "chat";
  setChatTopic(taskId);
}
function onEmployeeTagChanged(id,tag){
  if(id!==selectedEmployee.value||employee.value.id!==id||typeof tag!=="string")return;
  employee.value={...employee.value,taskTag:tag};
  void refreshEmployee(false,{skipList:true,fresh:true});
}

const paletteOpen = ref(false);
const takeoverRequests = ref([]);
function enqueueTakeover(req) {
  if (!req?.id || takeoverRequests.value.some((item) => item.id === req.id)) return;
  takeoverRequests.value = [...takeoverRequests.value, { ...req, busy: false }];
}
function resolveTakeover(req, accepted) {
  if (!req || req.busy) return;
  req.busy = true;
  takeoverRequests.value = takeoverRequests.value.filter((item) => item.id !== req.id);
  background(api("/employee/takeover", "POST", { id: req.id, accepted: !!accepted }));
  toast(accepted ? "已允许热心市民控制 Chrome" : "已拒绝接管 Chrome 请求");
}
const isRunning = computed(
  () => current.value && running.value[current.value.id],
);
const stoppingSession = ref(false);
let stoppingSessionTimer = 0;
watch([isRunning, () => current.value?.id], ([active, id], [, prevId]) => {
  if (!active || id !== prevId) {
    clearTimeout(stoppingSessionTimer);
    stoppingSessionTimer = 0;
    stoppingSession.value = false;
  }
});
async function cancelCurrentSession() {
  const sessionId = current.value?.id;
  if (!sessionId || stoppingSession.value) return false;
  stoppingSession.value = true;
  clearTimeout(stoppingSessionTimer);
  stoppingSessionTimer = setTimeout(() => {
    stoppingSessionTimer = 0;
    stoppingSession.value = false;
  }, 10000);
  try {
    await api(`/sessions/${encodeURIComponent(sessionId)}/cancel`, "POST", {});
    toast("已发送停止请求");
    if (!isRunning.value) {
      clearTimeout(stoppingSessionTimer);
      stoppingSessionTimer = 0;
      stoppingSession.value = false;
    }
    return true;
  } catch (e) {
    clearTimeout(stoppingSessionTimer);
    stoppingSessionTimer = 0;
    stoppingSession.value = false;
    if (!e?.aborted) error.value = e?.message || "停止失败，请稍后重试";
    return false;
  }
}
const rootSessions = computed(() =>
  sessions.value.filter((s) => !s.phaseRole),
);
const rootSession = computed(() => {
  let session = current.value;
  const seen = new Set();
  while (session?.phaseRole && session.stageSource && !seen.has(session.id)) {
    seen.add(session.id);
    session = sessions.value.find((s) => s.id === session.stageSource);
  }
  return session || current.value;
});
const stagePath = computed(() => {
  const path = rootSession.value ? [rootSession.value] : [];
  const seen = new Set(path.map((s) => s.id));
  while (path.length) {
    const child = sessions.value.find(
      (s) => s.phaseRole && s.stageSource === path.at(-1).id && !seen.has(s.id),
    );
    if (!child) break;
    path.push(child);
    seen.add(child.id);
  }
  return path;
});
const conversationTitle = computed(
  () => rootSession.value?.title || current.value?.title || "对话",
);

const catalogModels = ref([]);
const browserAssistTarget = ref(null);
let browserAssistSeq = 0;
let modelsLoaded = false;
let modelsInFlight = null;
async function loadModels(force = false) {
  if (!isAdmin.value && !canExecute.value) {
    catalogModels.value = [];
    modelsLoaded = false;
    return;
  }
  if (modelsLoaded && !force) return;
  if (modelsInFlight && !force) return modelsInFlight;
  const endpoint = isAdmin.value ? "/providers/models" : "/me/providers/models";
  const req = api(endpoint)
    .then((list) => {
      if (isAdmin.value || canExecute.value) {
        catalogModels.value = Array.isArray(list) ? list : [];
        modelsLoaded = true;
      }
    })
    .finally(() => {
      if (modelsInFlight === req) modelsInFlight = null;
    });
  modelsInFlight = req;
  return req;
}
watch([view, isAdmin, canExecute, authenticated], ([nextView, admin, exec, authed]) => {
  if (authed && (admin || exec) && nextView === "settings" && !modelsLoaded) {
    background(loadModels());
  }
}, { immediate: true });
let activityAt = Date.now(),
  presenceTimer,
  presenceActive = false,
  presenceInFlight = false;
const PRESENCE_INTERVAL_MS = 30000;
const userActive = () => (activityAt = Date.now());
function schedulePresence(delay = PRESENCE_INTERVAL_MS) {
  clearTimeout(presenceTimer);
  if (!presenceActive || document.hidden || !authenticated.value || !isAdmin.value || user.value?.cloudIsolated) return;
  presenceTimer = setTimeout(sendPresence, delay);
}
function sendPresence() {
  if (!presenceActive || presenceInFlight || document.hidden || !authenticated.value || !isAdmin.value || user.value?.cloudIsolated) return;
  presenceInFlight = true;
  void api("/employee/activity", "POST", {
    idleMs: Date.now() - activityAt,
  }).catch(() => {}).finally(() => {
    presenceInFlight = false;
    schedulePresence();
  });
}
function onPresenceVisibility() {
  if (document.hidden) clearTimeout(presenceTimer);
  else schedulePresence(1000);
}
function stopPresence() {
  presenceActive = false;
  clearTimeout(presenceTimer);
  window.removeEventListener("pointerdown", userActive);
  window.removeEventListener("keydown", userActive);
  document.removeEventListener("visibilitychange", onPresenceVisibility);
}
function startPresence() {
  stopPresence();
  if (user.value?.cloudIsolated) return;
  presenceActive = true;
  window.addEventListener("pointerdown", userActive, { passive: true });
  window.addEventListener("keydown", userActive);
  document.addEventListener("visibilitychange", onPresenceVisibility);
  schedulePresence();
}
onBeforeUnmount(stopPresence);
const employeeTaskById = computed(() => {
  const map = new Map();
  for (const task of employee.value.tasks || []) {
    if (task?.id) map.set(task.id, task);
  }
  return map;
});
const paletteTasks = computed(() => {
  const empId = employee.value.id || selectedEmployee.value || "";
  const empName = employee.value.name || "";
  return (employee.value.tasks || []).map((task) => ({
    ...task,
    employeeId: task.employeeId || empId,
    employeeName: task.employeeName || empName,
  }));
});
// 面板自带的任务只覆盖当前 Bot 的近期任务，输入关键词时再对自有 Bot 扇出全文检索（限并发、可取消）。
async function searchPaletteTasks(q, signal) {
  const targets = [...new Map(myEmployees.value.filter((entry) => entry?.id).map((entry) => [entry.id, entry])).values()];
  const run = async (entry) => {
    const query = new URLSearchParams({ q, status: "all", includeSilent: "1", limit: "40" });
    const res = await api(`/employees/${encodeURIComponent(entry.id)}/tasks/search?${query}`, "GET", undefined, { signal, priority: "low", timeout: 15000 });
    return (res?.hits || []).map((hit) => ({ ...hit, employeeId: entry.id, employeeName: entry.name || "" }));
  };
  const hits = [];
  for (let i = 0; i < targets.length; i += 4) {
    if (signal?.aborted) break;
    for (const list of await Promise.all(targets.slice(i, i + 4).map((entry) => run(entry).catch(() => [])))) hits.push(...list);
  }
  hits.sort((a, b) => (b.score || 0) - (a.score || 0) || (b.finishedAt || b.createdAt || 0) - (a.finishedAt || a.createdAt || 0));
  return hits.slice(0, 40);
}
const activeTasks = computed(() =>
  (employee.value.tasks || []).filter((t) => !ended(t.status)),
);
const historyTasks = computed(() =>
  (employee.value.tasks || []).filter((t) => ended(t.status)).toReversed(),
);
// All attention displays share the server's currently authorized request
// projection. A waiting status/creator alone cannot prove a live obligation.
const personalAttentionEntry = computed(()=>employees.value.find(row=>row.id===employee.value.id));
const personalAttentionIds = computed(()=>new Set(personalAttentionEntry.value?.attentionRequestIds||[]));
const personalAttentionCount = computed(()=>personalAttentionEntry.value?.needsAttention||0);
const personalTaskAttention = task => canExecute.value&&!employee.value.readOnly&&
  (task.status==="waiting"||task.status==="approval")&&personalAttentionIds.value.has(task.id);
const attentionTasks = computed(() => activeTasks.value.filter(personalTaskAttention));
// A reminder reflects this reader's live request; never repeat the initiating prompt.
const attentionExpanded=ref(false);
watch([selectedEmployee,()=>attentionTasks.value.map(t=>t.id).join("|")],()=>{attentionExpanded.value=false;});
const attentionReason=t=>t.status==="approval"?"等待你确认":({credential:"等待你授权",qr_login:"等待你登录",verification:"等待你核验",browser_action:"等待你操作网页"})[t.waitingAssist?.kind]||"等待你补充";
function attentionCaption(t){const title=typeof t.title==="string"?t.title.trim():"";return title&&title!==String(t.text||"").trim()&&Array.from(title).length<=28&&!/[\r\n\/\\]|https?:|@|[a-f0-9]{16}/i.test(title)?title:"";}
function openAttentionTask(t){if(!attentionTasks.value.some(x=>x.id===t.id))return;attentionExpanded.value=false;void openChatMatterSource(t.id);}
const runningTasks = computed(() => activeTasks.value.filter((task) => isRunningTask(task)));
const waitingTasks = computed(() => activeTasks.value.filter((task) => isWaitingTask(task)||needsAttention(task)&&!personalTaskAttention(task)));
const visibleEmployeeTasks = computed(() =>
  employeeTaskFilter.value === "history" ? historyTasks.value
    : employeeTaskFilter.value === "attention" ? attentionTasks.value
    : employeeTaskFilter.value === "waiting" ? waitingTasks.value
    : runningTasks.value,
);
const employeeStatus = computed(() =>
  employee.value.sleeping ? "睡眠中"
    : personalAttentionCount.value ? "需要关注"
    : runningTasks.value.length ? "正在工作"
    : waitingTasks.value.length ? "等待中"
    : "随时待命",
);
const employeeTabs = computed(() => {
  const bot = employee.value;
  if (bot.readOnly) return [["intent", "事项"], ["artifacts","产物"], ["intentions","意图"], ...(bot.mine === false ? [["settings", "设置"]] : [])];
  return [
    ["chat", "对话"],
    ["intent", "事项"],
    ["artifacts","产物"],
    ["intentions","意图"],
    ...(bot.mine ? [["schedule", "日程表"]] : []),
    ...(bot.canManage || bot.canAccessBrowser ? [["browser", "浏览器"]] : []),
    ...(bot.mine ? [["memories", "记忆"]] : []),
    ...(bot.mine || bot.canEditSkills || bot.canEditMcp ? [["capabilities", "技能 / MCP"]] : []),
    ["experience", "经历"],
    ...(bot.canManage ? [["sharing", "共享"]] : []),
    ...(bot.mine === false || bot.canEditSettings || bot.canEditPrinciples || bot.canManage ? [["settings", "设置"]] : []),
  ];
});
watch([
  employeeTab,
  () => employee.value.mine,
  () => employee.value.readOnly,
  () => employee.value.canEditSettings,
  () => employee.value.canEditPrinciples,
  () => employee.value.canEditSkills,
  () => employee.value.canEditMcp,
  () => employee.value.canAccessBrowser,
], () => {
  if (employee.value.id !== selectedEmployee.value) return;
  if (employee.value.mine === false && employeeTab.value !== "tasks" && !employeeTabs.value.some(([tab]) => tab === employeeTab.value)) {
    employeeTab.value = employee.value.readOnly ? "intent" : "chat";
  }
});
async function openBotAlert(alert) {
  const id = selectedEmployee.value;
  await api("/employees/" + id + "/alerts", "POST", { id: alert.id, at: alert.at });
  if (id !== selectedEmployee.value) return;
  await openEmployeeTask(alert.taskId);
  await refreshEmployee(true);
}
const employeeTone = computed(() =>
  employee.value.sleeping ? "idle"
    : personalAttentionCount.value ? "warn"
    : runningTasks.value.length ? "info"
    : waitingTasks.value.length ? "idle"
    : "ok",
);
const scheduledTaskCount = computed(() =>
  (employee.value.tasks || []).filter((t) => !!t.schedule && !t.rsi && !t.scheduleTemplateId && !ended(t.status)).length,
);
const employeeCounts = computed(() => ({ tasks: personalAttentionCount.value || activeTasks.value.length, attention: personalAttentionCount.value, schedule: scheduledTaskCount.value, memories: employee.value.memories?.length || 0 }));
function defaultTaskFilter() {
  if (runningTasks.value.length) return "active";
  if (attentionTasks.value.length) return "attention";
  if (waitingTasks.value.length) return "waiting";
  return "active";
}
function showTasks(filter = "") {
  employeeTaskFilter.value = filter || defaultTaskFilter();
  employeeIntentAnchor.value = filter === "attention" ? attentionTasks.value[0]?.id || "" : "";
  employeeTaskFocus.value = "";
  employeeTab.value = "intent";
}
const employeeGroups = computed(() => [
  { key: "mine", entries: employees.value.filter(e => e.mine) },
  { key: "shared", label: "我的朋友", entries: employees.value.filter(e => !e.mine) },
].filter(g => g.entries.length));
const myEmployees = computed(() => employees.value.filter((employee) => employee.mine));
const labels = {
  queued: "排队中",
  running: "执行中",
  recovering: "自动恢复中",
  deferred: "等外部结果",
  waiting: "需要信息",
  approval: "需要确认",
  done: "已完成",
  failed: "失败",
  cancelled: "已取消",
  stopped: "已停止",
  sealed: "已封存",
  pending: "待执行",
  in_progress: "执行中",
  completed: "已完成",
  blocked: "受阻",
};
function ended(s) {
  return ["done", "failed", "cancelled", "stopped", "sealed"].includes(s);
}
function date(at) {
  return formatBeijing(at);
}
function isChatSend(path, method, data) {
  return method === "POST" && /^\/employees\/[^/]+\/messages$/.test(path) && !!data?.clientMessageId;
}
function isControlOrCancel(path, method) {
  return method === "POST" && (
    /\/(?:control|cancel)(?:\?|$)/.test(path) ||
    /^\/groups\/[^/]+\/tasks\/[^/]+\/[^/?]+(?:\?|$)/.test(path)
  );
}
async function httpApi(path, method = "GET", data, options) {
  const normalizedMethod = String(method || "GET").toUpperCase();
  if (normalizedMethod !== "GET" && normalizedMethod !== "POST") {
    throw Error(`Unsupported HTTP method: ${normalizedMethod}`);
  }
  let response, result, timer;
  let timedOut = false;
  const callerSignal = options?.signal;
  const chatRead = normalizedMethod === "GET" && /\/(?:chat|messages)\?after=/.test(path);
  const priority = options?.priority ?? (chatRead || isChatSend(path, normalizedMethod, data) || isControlOrCancel(path, normalizedMethod)
    ? "high" : /\/debug\/sessions|\?before=|\/read$/.test(path) ? "low" : "auto");
  const timeout = options?.timeout ?? (
    chatRead ? 18000
      : path.endsWith("/read") ? 15000
      : path === "/events" ? 45000
      : path === "/employee/activity" ? 20000
      : isControlOrCancel(path, normalizedMethod) ? 60000
      : (normalizedMethod === "GET" || isChatSend(path, normalizedMethod, data)) ? 90000
      : 0
  );
  // Older mobile WebViews support AbortController but not AbortSignal.timeout / AbortSignal.any.
  const controller = (timeout || callerSignal) ? new AbortController() : undefined;
  const onCallerAbort = () => controller?.abort();
  try {
    if (callerSignal) {
      if (callerSignal.aborted) {
        controller?.abort();
        throw Object.assign(Error("请求已取消"), { aborted: true, name: "AbortError" });
      }
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
    if (controller && timeout) timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeout);
    response = await fetch(`/api${path}`, {
      method: normalizedMethod, priority,
      credentials: "same-origin",
      signal: controller?.signal,
      headers: {
        ...(normalizedMethod !== "GET" && csrfToken.value
          ? { "X-CSRF-Token": csrfToken.value }
          : {}),
        ...(data !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    if (callerSignal?.aborted) throw Object.assign(Error("请求已取消"), { aborted:true, name:"AbortError" });
    if (response.status === 401 && authenticated.value) resetLogin();
    result = await response.json();
  } catch (err) {
    if (callerSignal?.aborted || err?.aborted) {
      throw Object.assign(Error("请求已取消"), { aborted: true, name: "AbortError" });
    }
    if (timedOut) {
      throw Object.assign(Error("请求超时，请稍后重试"), { network: true, timeout: true, status: response?.status });
    }
    throw Object.assign(Error("网络暂时不可用，请稍后重试"), { network: true, status: response?.status });
  } finally {
    clearTimeout(timer);
    if (callerSignal) callerSignal.removeEventListener("abort", onCallerAbort);
  }
  if (!response.ok)
    throw Object.assign(Error(
      result.data?.error ||
        result.statusMessage ||
        result.message ||
        (typeof result.error === "string" ? result.error : "") ||
        response.statusText,
    ), {
      status: response.status,
      code: result.data?.code || result.code || "",
      data: result.data ?? result,
    });
  return result;
}
const inspectedSession = computed(() => view.value === "debug" ? pageSub.value : view.value === "group" ? selectedGroupTask.value?.session : employeeSession.value);
const groupWorkspaceActive = computed(() => view.value === "group" && !selectedGroupTask.value?.session);
const employeeWorkspaceActive = computed(() => view.value === "employee" && !inspectedSession.value);
// Keep the original conversation beside a reversible workspace panel on
// an actually wide host. A shared read-only viewer never gains a chat.
const conversationSurface = ref(null), conversationWidth = ref(0), panelRatio = ref(null), panelDrag = ref(null);
// Auxiliary tools use the same right-hand surface, not a second workspace.
const auxiliaryPanel = computed(() => employeeTabs.value.find(([id]) => id === employeeTab.value && ["schedule","browser","memories"].includes(id)));
const workspacePanelOpen = computed(() => ["intent","artifacts","intentions"].includes(employeeTab.value) || !!auxiliaryPanel.value);
const desktopSplit = computed(() => workspacePanelOpen.value && !employee.value.readOnly &&
  employeeTabs.value.some(([id])=>id==="chat") && conversationWidth.value >= 920);
const panelMin = 430, chatMin = 420, splitGap = 8;
const panelMax = computed(() => Math.max(panelMin,conversationWidth.value-chatMin-splitGap));
// Golden split of the actual usable workspace, excluding the divider.
// Keep the user's already adjusted ratio and both minimum usable pane widths.
const goldenPanelShare = (Math.sqrt(5)-1)/2;
const panelWidth = computed(() => Math.round(Math.min(panelMax.value,Math.max(panelMin,
  panelRatio.value===null?(conversationWidth.value-splitGap)*goldenPanelShare:conversationWidth.value*panelRatio.value))));
const chatVisible = computed(() => employeeTab.value === "chat" || desktopSplit.value);
const chatCompact = computed(() => narrow.value || desktopSplit.value&&conversationWidth.value-panelWidth.value-splitGap<610);
watch(conversationSurface,(el,_old,onCleanup)=>{
  if(!el)return;
  const measure=()=>{const width=el.getBoundingClientRect().width;if(width>0)conversationWidth.value=width;};
  measure();
  if(typeof ResizeObserver!=="undefined"){const observer=new ResizeObserver(measure);observer.observe(el);onCleanup(()=>observer.disconnect());}
},{flush:"post"});
// A same-tab Bot switch resets visited tabs even if the split remains
// true. Keep chat visited for this actual authorization, not a former Bot.
watch([desktopSplit,()=>visitedEmployeeTabs.value.has("chat")],([value,visited])=>{
  if(value&&!visited)markEmployeeTabVisited("chat");
  if(!value)panelDrag.value=null;
},{flush:"sync"});
// Width change, view hide or a fresh permission/session incarnation can
// also invalidate a pending left-chat source; tab/Bot watchers remain.
watch([chatVisible,employeeWorkspaceActive,()=>employee.value.readOnly,employeeChatEpoch],cancelChatMatterNavigation,{flush:"sync"});
function resizeWorkspacePanel(width){
  if(!desktopSplit.value||conversationWidth.value<=0)return;
  panelRatio.value=Math.min(panelMax.value,Math.max(panelMin,width))/conversationWidth.value;
}
function startPanelDrag(event){
  if(event.button!==0||!desktopSplit.value)return;
  event.preventDefault();panelDrag.value=event.pointerId;
  event.currentTarget.setPointerCapture(event.pointerId);
}
function movePanelDrag(event){
  if(panelDrag.value===event.pointerId&&desktopSplit.value)resizeWorkspacePanel(conversationSurface.value.getBoundingClientRect().right-event.clientX-splitGap/2);
}
function endPanelDrag(event){if(panelDrag.value===event.pointerId)panelDrag.value=null;}
function panelResizeKey(event){
  const sizes={ArrowLeft:panelWidth.value+32,ArrowRight:panelWidth.value-32,Home:panelMin,End:panelMax.value};
  if(!(event.key in sizes))return;event.preventDefault();resizeWorkspacePanel(sizes[event.key]);
}
function closeWorkspacePanel(){
  if(!desktopSplit.value)return;
  const bot=selectedEmployee.value;void employeeTabChanged("chat");
  void nextTick(()=>{if(selectedEmployee.value===bot&&employeeTab.value==="chat")document.querySelector('.employee-header [aria-current="page"]')?.focus({preventScroll:true});});
}
const {state:workspaceUpdates,seen:seenWorkspaceUpdate}=useWorkspaceUpdates({
  scope:()=>employeeWorkspaceActive.value&&!creatingEmployee.value&&user.value&&selectedEmployee.value&&employee.value.id===selectedEmployee.value&&selectedEmployeeSummary.value?
    {bot:selectedEmployee.value,key:JSON.stringify([user.value.id,user.value.role,selectedEmployee.value,employee.value.mine,employee.value.readOnly,employeeChatEpoch.value])}:undefined,
  revision:workspaceUpdateRevision,api,currentTab:()=>employeeTab.value
});

// This flag belongs to this window only. Seeing another device's active
// progress is not permission to open a dialog here.
const tutorialWindow = ref(false), tutorialSettled = ref(false), tutorialExamplesWindow=ref(false);
const tutorialDraft = computed(() => {
  const c = employeeComposers.value[selectedEmployee.value];
  return !!(c?.text?.length || c?.attachments?.length || c?.taskRefs?.length || c?.quote || newEmployeeName.value.length || newEmployeeInstruction.value.length);
});
const safeAutoLesson = computed(() => authenticated.value && onboardingReady.value && tutorialSettled.value
  && !clientAuthorization.value && !paletteOpen.value && employeeWorkspaceActive.value && (!creatingEmployee.value || !selectedEmployee.value) && !employeeSession.value && !employeeTaskFocus.value && !selectedChatTaskId.value
  && (employeeTab.value === "chat" || employee.value.readOnly && employeeTab.value === "intent")
  && !navigationOpen.value && !takeoverRequests.value.length && !attentionTasks.value.length && !tutorialDraft.value);
const showOnboarding = computed(() => authenticated.value && onboardingReady.value && tutorialWindow.value
  && onboarding.value?.status === "active" && !takeoverRequests.value.length);
const showTutorialExamples=computed(()=>authenticated.value&&view.value==="settings"&&tutorialExamplesWindow.value&&!tutorialWindow.value&&!takeoverRequests.value.length);
function openTutorialExamples(){
  if(view.value!=="settings"||tutorialWindow.value||takeoverRequests.value.length)return;
  tutorialExamplesWindow.value=true;closeNavigation();
}
watch(view, next=>{if(next!=="settings")tutorialExamplesWindow.value=false;});
watch(()=>takeoverRequests.value.length,n=>{if(n)tutorialExamplesWindow.value=false;});
let localDismissed=false, pendingDismiss=null, pendingReplay=false, introRevision=0;
// Reopening elsewhere can produce identical lesson/status fields. Only the
// server's exact consumed claim receipt identifies our displayed reservation.
function ownPresentation(state,revision){
  return state?.status==="active"&&state.autoPresented&&state.revision===revision+1&&state.presentedOfferRevision===revision;
}
let autoTimer=0, autoNotBefore=0, autoErrors=0, autoOpening=null;
function activeEditor(allowGuide=false) {
  const el=document.activeElement;
  // Detect focused controls, never inspect their values (especially a password).
  // The empty welcome form itself autofocuses its name; an actual draft is guarded above.
  const editing=el?.matches('input:not([type=button]),textarea,select,[contenteditable=true]') && !el.matches('.create-card input[autofocus]');
  const blocking=[...document.querySelectorAll('[aria-modal="true"]:not([inert]),dialog[open],.chat-cred-dock')]
    .some(node=>!allowGuide || !node.classList.contains("onboarding-guide"));
  return !!(editing || blocking);
}
function safeForOffer(allowGuide=false) {
  return safeAutoLesson.value && document.visibilityState==="visible" && !activeEditor(allowGuide) && !localDismissed;
}
function clearAutoOpening() {
  if (!autoOpening) return;
  clearTimeout(autoOpening.timer);
  autoOpening.resolve(false);
  autoOpening=null;
}
function clearAutoOfferState() {
  clearTimeout(autoTimer); autoTimer=0; autoNotBefore=0; autoErrors=0; pendingReplay=false;
  clearAutoOpening();
}
function offerSeenHere() {return shownLocally(user.value?.id,onboarding.value?.curriculumVersion);}
function queueAutoOffer() {
  clearTimeout(autoTimer); autoTimer=0;
  // Normal landing/focus changes are safe opportunities, not a polling loop.
  if(!safeForOffer() || onboardingBusy.value || tutorialWindow.value || onboarding.value?.autoPresented!==false || onboarding.value.status!=="active" || offerSeenHere() || autoErrors>1) return;
  autoTimer=window.setTimeout(()=>{autoTimer=0;void claimAutoOffer();},Math.max(0,autoNotBefore-performance.now()));
}
function onOfferEnvironmentChange() {
  if(autoOpening && !safeForOffer(true)) { tutorialWindow.value=false; autoOpening.resolve(false); }
  queueAutoOffer();
}
function canOpenTutorial() {return !autoOpening || (safeForOffer() && performance.now()<autoOpening.deadline);}
function tutorialPresentation(shown) {
  if(autoOpening) autoOpening.resolve(!!shown && safeForOffer(true) && performance.now()<autoOpening.deadline);
}
async function claimAutoOffer() {
  if(onboardingBusy.value || !safeForOffer() || tutorialWindow.value || onboarding.value?.autoPresented!==false || onboarding.value.status!=="active" || offerSeenHere()) return;
  const scope=onboardingScope.value, owner=user.value?.id, deadline=performance.now()+ONBOARDING_OFFER_MS;
  const same=()=>scope===onboardingScope.value && owner===user.value?.id;
  const change=(action,revision,timeout=10000)=>api("/auth/onboarding","POST",{action,revision},{timeout});
  onboardingBusy.value=true;
  let leaseRevision=0, shown=false;
  try {
    const r=await change("claim",onboarding.value.revision);
    if(!same()) return;
    onboarding.value=r.onboarding || null;
    if(!r.applied || !r.onboarding?.offerUntil) {
      // Another device may own an unshown offer. Revisit once its lease could
      // have expired, without comparing clocks across client and server.
      autoNotBefore=performance.now()+(r.onboarding?.offerUntil?ONBOARDING_OFFER_MS:0);
      return;
    }
    leaseRevision=r.onboarding.revision;
    if(safeForOffer() && performance.now()<deadline && !pendingReplay) {
      const receipt=new Promise(resolve=>{
        autoOpening={deadline,resolve,timer:window.setTimeout(()=>{tutorialWindow.value=false;resolve(false);},Math.max(0,deadline-performance.now()))};
      });
      introRevision=leaseRevision; tutorialWindow.value=true;
      shown=await receipt;
      if(!same()) return;
      // OnboardingGuide acknowledges only a successfully opened, visible
      // modal after a paint. Do not consume a user's offer for loading a chunk.
      shown=shown && safeForOffer(true) && performance.now()<deadline;
    }
    if(!shown) {tutorialWindow.value=false;await nextTick();if(!same()) return;}
    else {
      // The real dialog was visible across a paint. A lost request/response
      // cannot turn that observation into "not shown". Preserve the current
      // modal, and suppress only automatic re-opening on this account/device.
      rememberShownLocally(owner,onboarding.value?.curriculumVersion);
      clearTimeout(autoOpening?.timer);
    }
    // A dismissal before the paint receipt may itself record the user's
    // explicit action under the claim revision. Don't release that CAS first.
    if(!shown&&pendingDismiss?.revision===leaseRevision)return;
    let settled;
    try {settled=await change(shown?"present":"release",leaseRevision);}
    catch(error) {
      if(!same()) return;
      const left=deadline-performance.now();
      // Repeat the same CAS once, never claim a new revision to repair an ACK.
      // If the first write actually happened, its current presented state is
      // the successful idempotent observation, not a second presentation.
      if(!shown || left<100 || !(error?.network || error?.status>=500 || error?.status===408 || error?.status===429)) throw error;
      settled=await change("present",leaseRevision,Math.min(4000,left));
    }
    if(!same()) return;
    // Never associate another device's current active lesson with this
    // local window or queued dismissal; the receipt belongs to this claim.
    if(shown&&introRevision===leaseRevision&&ownPresentation(settled.onboarding,leaseRevision)){
      introRevision=settled.onboarding.revision;
      if(pendingDismiss?.revision===leaseRevision)pendingDismiss.revision=introRevision;
    }
    onboarding.value=settled.onboarding || null;
    leaseRevision=0;
    if(shown && onboarding.value?.autoPresented) autoErrors=0;
    if(!shown || onboarding.value?.status!=="active") tutorialWindow.value=false;
    autoNotBefore=onboarding.value?.offerUntil?performance.now()+ONBOARDING_OFFER_MS:0;
    if(!shown && safeForOffer()) {autoNotBefore=performance.now()+ONBOARDING_OFFER_MS;autoErrors++;}
  } catch {
    if(!same()) return;
    // Do not interrupt a real lesson merely because its progress ACK is
    // uncertain. The next explicit progress/dismissal action can settle the
    // account state; this browser's visible-receipt suppresses another prompt.
    if(!shown) tutorialWindow.value=false;
    autoErrors++; autoNotBefore=performance.now()+ONBOARDING_OFFER_MS;
    if(!shown && leaseRevision && !pendingDismiss) {
      try {
        const r=await change("release",leaseRevision);
        if(same()) onboarding.value=r.onboarding || null;
      } catch {}
    }
  } finally {
    if(same()) {
      clearAutoOpening(); onboardingBusy.value=false;
      if(pendingDismiss) {const pending=pendingDismiss;pendingDismiss=null;pendingReplay=false;void onboardingAction(pending.action,undefined,pending.revision);}
      else if(pendingReplay) {pendingReplay=false;void onboardingAction("restart");}
      else queueAutoOffer();
    }
  }
}
async function onboardingAction(action,lessonId,expectedRevision) {
  // Close immediately even if saving is slow; never trap someone in a tutorial.
  const dismissal=action==="pause" || action==="skip" || action==="finish-intro";
  const dismissalRevision=dismissal?(expectedRevision??introRevision):null;
  if (dismissal) {
    // A user deliberately dismissed an actually open window, even if its
    // first presentation ACK has not completed yet.
    if(tutorialWindow.value && document.querySelector(".onboarding-guide[open]")) rememberShownLocally(user.value?.id,onboarding.value?.curriculumVersion);
    tutorialWindow.value=false; localDismissed=true; autoOpening?.resolve(false);
    if(action==="finish-intro"){
      const focusedOwner=user.value?.id;
      void nextTick().then(()=>{
        if(focusedOwner===user.value?.id&&employeeWorkspaceActive.value&&employeeTab.value==="chat"&&!creatingEmployee.value&&!takeoverRequests.value.length)
          document.querySelector('textarea[aria-label="发给热心市民的消息"]')?.focus?.({preventScroll:true});
      });
    }
  }
  if (!authenticated.value) return;
  if(dismissal&&!(dismissalRevision>0))return;
  if (onboardingBusy.value) {
    if(dismissal) pendingDismiss={action,revision:dismissalRevision};
    else if(action==="restart") {pendingReplay=true;tutorialWindow.value=false;autoOpening?.resolve(false);}
    return;
  }
  const scope=onboardingScope.value, owner=user.value?.id;
  onboardingBusy.value=true;
  try {
    const change=revision => api("/auth/onboarding","POST",{action,revision,...(action==="go"?{lessonId}:{})},{timeout:10000});
    const originalRevision=dismissal?dismissalRevision:onboarding.value?.revision??0;
    let r=await change(originalRevision);
    if(scope!==onboardingScope.value || owner!==user.value?.id) return;
    // An ACK can be lost after a real present write; recover only that
    // exact receipt. A competing same-lesson restart has no such proof.
    if(!r.applied && r.onboarding && (action==="restart" || dismissal&&ownPresentation(r.onboarding,originalRevision))) {
      r=await change(r.onboarding.revision);
      if(scope!==onboardingScope.value || owner!==user.value?.id) return;
    }
    onboarding.value=r.onboarding || null;
    if(dismissal&&!r.applied&&r.onboarding?.status==="active")toast("教学进度暂未保存，可在设置重试。不影响工作。");
    if((action==="restart" || action==="resume") && r.applied) {localDismissed=false;introRevision=r.onboarding.revision;tutorialWindow.value=true;closeNavigation();}
    if(onboarding.value?.status!=="active") tutorialWindow.value=false;
  } catch {
    if(scope===onboardingScope.value && owner===user.value?.id) toast("教学进度暂未保存，可在设置重试。不影响工作。");
  } finally {
    if(scope===onboardingScope.value) {
      onboardingBusy.value=false;
      if(pendingDismiss) {const next=pendingDismiss;pendingDismiss=null;void onboardingAction(next.action,undefined,next.revision);}
      else if(pendingReplay) {pendingReplay=false;void onboardingAction("restart");}
    }
  }
}
watch([safeAutoLesson,()=>onboarding.value?.autoPresented], onOfferEnvironmentChange,{flush:"post"});
onMounted(()=>{
  document.addEventListener("visibilitychange",onOfferEnvironmentChange);
  document.addEventListener("focusout",queueAutoOffer);
});
onBeforeUnmount(()=>{
  document.removeEventListener("visibilitychange",onOfferEnvironmentChange);
  document.removeEventListener("focusout",queueAutoOffer);
  onboardingScope.value++;clearAutoOfferState();
});
function reopenOnboarding() {
  if(onboarding.value?.status==="paused") return onboardingAction("resume");
  if(onboarding.value?.status==="active" && onboarding.value.autoPresented) {
    localDismissed=false;introRevision=onboarding.value.revision;tutorialWindow.value=true;closeNavigation();return;
  }
  return onboardingAction("restart");
}

const groupWorkspaceMounted = ref(false);
const employeeWorkspaceMounted = ref(false);
watch(groupWorkspaceActive, (active) => { if (active) groupWorkspaceMounted.value = true; }, { immediate: true, flush: "sync" });
watch(employeeWorkspaceActive, (active) => { if (active) employeeWorkspaceMounted.value = true; }, { immediate: true, flush: "sync" });
const inspectedModel = ref("");
watch(inspectedSession, () => { inspectedModel.value = ""; }, { flush: "sync" });
// Token streams and per-tool detail are pushed only for the conversations on screen.
// EmployeeChat renders persisted messages (not raw STREAM deltas), so exclude employee.chatSession.
const subscribedSessions = computed(() => [...new Set([current.value?.id, inspectedSession.value, matterRecordSession.value].filter(Boolean))]);
// A successful authorized chat GET may lazily create a new owner/member DM
// after the Bot summary was loaded. Bind even an empty DM before its first
// reply arrives; a late list/detail snapshot must not erase that binding.
const confirmedEmployeeChat = shallowRef(null);
watch([() => user.value?.id, selectedEmployee, employeeChatEpoch], () => { confirmedEmployeeChat.value = null; }, { flush: "sync" });
const selectedChatSession = computed(() => confirmedEmployeeChat.value ? confirmedEmployeeChat.value.session :
  ((employee.value?.id === selectedEmployee.value ? employee.value?.chatSession : "") ||
    selectedEmployeeSummary.value?.chatSession || ""));
function bindEmployeeChatSession(userId, employeeId, session, epoch, reset = false) {
  if (epoch !== employeeChatEpoch.value || userId !== user.value?.id || employeeId !== selectedEmployee.value ||
      employee.value?.id !== employeeId || typeof session !== "string") return;
  confirmedEmployeeChat.value = { session };
  if (employee.value.chatSession !== session) employee.value.chatSession = session;
  const row = selectedEmployeeSummary.value;
  if (row && (row.chatSession !== session || reset)) {
    // Preserve no unread/receipt watermarks from a replaced conversation.
    if (row.chatSession) unread.resetSession(row.chatSession);
    row.chatSession = session;
  }
}
function onEmployeeChatReceived(employeeId, session, seq, epoch) {
  if (epoch !== employeeChatEpoch.value || employeeId !== selectedEmployee.value ||
      !session || confirmedEmployeeChat.value?.session !== session || selectedChatSession.value !== session) return;
  unread.received(employeeId, session, seq);
}
const focusedChat = computed(() => {
  if (view.value === "group" && selectedGroup.value && !selectedGroupTask.value?.session) return "g:" + selectedGroup.value;
  if (view.value === "employee" && !employeeSession.value && selectedChatSession.value) return "s:" + selectedChatSession.value;
  return "";
});
let subscribedKey = "";
let subscribeSeq = 0, subscribingGeneration = -1;
// All API calls are plain HTTP; the SSE stream only pushes events.
function api(path, method = "GET", data, options) {
  return httpApi(path, method, data, options);
}
function dispatchEvent(value) {
  eventQueue = eventQueue
    .then(() => handleEvent(value))
    .catch((e) => { if (!e.network && !e.aborted) error.value = e.message; });
}
function reconnectEvents(generation) {
  if (generation !== eventGeneration || closed || !authenticated.value) return;
  clearTimeout(eventReconnect);
  const delay = eventRetryDelay * (0.75 + Math.random() * 0.5);
  eventRetryDelay = Math.min(eventRetryDelay * 2, 10000);
  eventReconnect = setTimeout(() => {
    if (generation === eventGeneration) connectEvents();
  }, delay);
}
function currentSubscriptionKey() {
  const s = subscribedSessions.value.join(",");
  return [s, focusedChat.value].join("|");
}
function syncEventSubscriptions() {
  if (!eventsReady || !eventsSocket || closed || !authenticated.value) return;
  const ids = subscribedSessions.value;
  const key = currentSubscriptionKey();
  if (key === subscribedKey || subscribingGeneration === eventGeneration) return;
  const generation = eventGeneration;
  const channel = eventsSocket.channel;
  if (!channel) {
    connectEvents();
    return;
  }
  const seq = ++subscribeSeq;
  subscribingGeneration = generation;
  subscribedKey = key;
  void httpApi("/events/subscribe", "POST", { channel, sessions: ids, chat: focusedChat.value }, { timeout: 30000 })
    .then(() => {
      if (generation !== eventGeneration) return;
      subscribingGeneration = -1;
      if (eventsReady && currentSubscriptionKey() !== subscribedKey) {
        syncEventSubscriptions();
      }
    })
    .catch((e) => {
      if (generation !== eventGeneration || seq !== subscribeSeq || closed || !authenticated.value) return;
      subscribingGeneration = -1;
      if (e?.status === 401) {
        resetLogin();
        return;
      }
      if (e?.status === 403) return syncEventSubscriptions();
      // 404 (channel closed) or transient error: fall back to full reconnect with since cursor.
      subscribedKey = "";
      connectEvents();
    });
}
function connectEvents() {
  if (closed || !authenticated.value || navigator.onLine === false) return;
  const generation = ++eventGeneration;
  clearTimeout(eventReconnect);
  clearTimeout(eventsWatchdog);
  eventsReady = false;
  subscribedKey = "";
  eventsSocket?.close();
  void httpApi("/events", "POST", {})
    .then(({ ticket }) => {
      if (generation !== eventGeneration) return;
      const url = new URL("/api/events", window.location.href);
      url.searchParams.set("ticket", ticket);
      if (eventCursor) url.searchParams.set("since", eventCursor);
      if (subscribedSessions.value.length) url.searchParams.set("sessions", subscribedSessions.value.join(","));
      if (focusedChat.value) url.searchParams.set("chat", focusedChat.value);
      openEventSocket(url, generation);
    })
    .catch((e) => {
      if (generation !== eventGeneration || closed) return;
      if (e.status === 401 || e.status === 403) {
        error.value = "实时通道认证失效，请重新登录";
        return;
      }
      reconnectEvents(generation);
    });
}
/**
 * Armed from network handlers only: background tabs throttle chained timers to once a minute, but a timer set
 * by a message handler is not chained. The stream sends `: keepalive` every 15s and a heartbeat event every 20s.
 */
function watchSilence(ws, generation) {
  clearTimeout(eventsWatchdog);
  eventsWatchdog = setTimeout(() => {
    if (generation === eventGeneration) ws.close();
  }, EVENT_SILENCE_MS);
}
function openEventSocket(url, generation) {
  const ws = new SseSocket(url, { post: false });
  eventsSocket = ws;
  let readyAt = 0;
  watchSilence(ws, generation);
  ws.onactivity = () => {
    if (generation !== eventGeneration) return;
    lastEventAt = Date.now();
    watchSilence(ws, generation);
  };
  ws.onmessage = ({ value }) => {
    if (generation !== eventGeneration) return;
    if (!value) {
      error.value = "实时消息无效";
      return;
    }
    lastEventAt = Date.now();
    watchSilence(ws, generation);
    if (Number.isSafeInteger(value.seq)) {
      const [epoch, seq] = eventCursor.split(":");
      const next = typeof value.epoch === "string" ? value.epoch : epoch;
      if (next && (next !== epoch || value.seq > Number(seq))) eventCursor = next + ":" + value.seq;
    }
    if (value.type === "ready") {
      const reconnect = eventsWasConnected;
      eventsReady = true;
      eventsWasConnected = true;
      readyAt = Date.now();
      subscribedKey = [url.searchParams.get("sessions") || "", url.searchParams.get("chat") || ""].join("|");
      // 订阅会话或焦点对话变了就原地 POST /api/events/subscribe 更新（0 重连切换；404/失败回退重连）。
      if (currentSubscriptionKey() !== subscribedKey) {
        syncEventSubscriptions();
      }
      // Missed events were replayed in order; only a page outside the replay window reloads its state.
      if ((reconnect || url.searchParams.has("since")) && !value.replayed)
        void (async () => {
          inspectedModel.value = "";
          if (view.value === "group" && selectedGroup.value) groupRevision.value++;
          const recovery = [
            bootstrap(),
            current.value && view.value === "chat" ? refreshCurrent() : null,
            view.value === "employee" && !employeeSession.value ? loadEmployee(true) : refreshEmployeeList(),
          ];
          employeeSessionVersion.value++;
          if (typeof employeeChatVersion !== "undefined") employeeChatVersion.value++;
          if (typeof employeeScheduleVersion !== "undefined") employeeScheduleVersion.value++;
          await Promise.all(recovery);
        })().catch((e) => {
          if (generation !== eventGeneration) return;
          if (e.network) ws.close();
          else if (!e.aborted) error.value = e.message;
        });
      // Replay can omit a lifecycle frame already overtaken on another data
      // lane. The visible persisted chat still reconciles once on reconnect.
      if ((reconnect || url.searchParams.has("since")) && value.replayed) {
        if (view.value === "employee" && !employeeSession.value) employeeChatVersion.value++;
        if (view.value === "group" && selectedGroup.value && !selectedGroupTask.value?.session) groupRevision.value++;
      }
      return;
    }
    if (value.type === "heartbeat" || value.type === "pong") {
      if (readyAt && Date.now() - readyAt >= 30000) eventRetryDelay = 500;
      return;
    }
    if (value.type === "error") {
      // Protocol noise (e.g. unknown frames on an older server) is not actionable for the user.
      if (/只接收订阅与心跳/.test(value.reason || "")) return;
      error.value = value.reason;
      return;
    }
    dispatchEvent(value);
  };
  ws.onerror = () => { if (generation === eventGeneration) ws.close(); };
  ws.onclose = (event) => {
    if (generation !== eventGeneration) return;
    eventsReady = false;
    subscribedKey = "";
    clearTimeout(eventsWatchdog);
    if (event.code === 4401) {
      resetLogin();
      error.value = "登录已过期或被撤销，请重新登录";
      return;
    }
    if (event.code === 4429) eventRetryDelay = 30000;
    // 4403 是服务端明确拒绝（站点还没换成本次版本、被撤销或权限不足）：静默热重试只会把问题藏起来。
    if (event.code === 4403) {
      error.value = event.reason || "实时通道被服务端拒绝，请刷新页面；若持续如此，站点可能还没更新到当前版本";
      eventRetryDelay = 30000;
    }
    reconnectEvents(generation);
  };
}
watch(focusedChat, syncEventSubscriptions);
watch(subscribedSessions, (ids, previous) => {
  if (ids.join(",") === previous?.join(",")) return;
  if (eventsReady) syncEventSubscriptions();
});
function recoverEvents() {
  if (document.hidden || !authenticated.value || closed) return;
  const wakeSilenceMs = Math.min(EVENT_SILENCE_MS, 45000);
  if (!eventsReady || Date.now() - lastEventAt > wakeSilenceMs) connectEvents();
}
onMounted(() => {
  window.addEventListener("online", recoverEvents);
  document.addEventListener("visibilitychange", recoverEvents);
});
onBeforeUnmount(() => {
  clearTimeout(stoppingSessionTimer);
  window.removeEventListener("online", recoverEvents);
  document.removeEventListener("visibilitychange", recoverEvents);
});
async function attempt(fn) {
  error.value = "";
  notice.value = "";
  try {
    return await fn();
  } catch (e) {
    if (e?.aborted) return;
    error.value = e.message;
  }
}
function toast(text) {
  notice.value = text;
}
function applyBootstrapData(b) {
  if (!b) return;
  legacyGroups.value = b.legacyGroups === true;
  sessions.value = (b.sessions || []).filter((session) => !session.taskId);
  running.value = b.running || {};
  onlineClients.value = b.clients || [];
  clientListReady.value = true;
  config.value = b.config || {};
  if (typeof tokenBudget !== "undefined" && b.tokenBudget !== undefined) tokenBudget.value = b.tokenBudget || null;
  if (b.botCreation !== undefined) botCreation.value = b.botCreation || null;
  user.value = { ...b.user, avatar: b.avatar || "", cloudIsolated: b.cloudIsolated };
  if (b.cloudError) error.value = b.cloudError;
  if (!project.value || (b.cloudIsolated && project.value !== b.cwd && !project.value.startsWith(b.cwd + "/"))) project.value = b.cwd;
}
function applyGroupsData(list) {
  const previous = new Map(groups.value.map(g => [g.id, g]));
  groups.value = (list || []).map(row => shallowReactive({ ...mergeChatSnapshot(previous.get(row.id), row) }));
}
let groupListTimer;
function scheduleGroupList() {
  if (groupListTimer) return;
  groupListTimer = setTimeout(() => {
    groupListTimer = undefined;
    if (authenticated.value) background(loadGroupsSoon());
  }, 750);
}
function cancelGroupList() {
  clearTimeout(groupListTimer);
  groupListTimer = undefined;
}
onBeforeUnmount(cancelGroupList);
function applyEmployeesData(list) {
  const rows = list || [];
  if (user.value?.id) void pruneChatCache(user.value.id, rows.map((entry) => entry.id));
  employees.value = mergeEmployeeList(rows).map((row) => shallowReactive({ ...row }));
  activeTaskCount.value = rows.reduce((count, item) => count + (item.activeTasks || 0), 0);
}
// Coalesce recipient-scoped reads, not model or task work. Never install
// a delayed badge response after supersession, revoke or account change.
let attentionGeneration=0;
const attentionRefreshes = new Map();
function disposeAttentionRefresh(state){
  if(state?.timer)clearTimeout(state.timer);
  state?.controller?.abort();
}
function resetAttentionRefreshes(){
  attentionGeneration++;
  for(const state of attentionRefreshes.values())disposeAttentionRefresh(state);
  attentionRefreshes.clear();
}
onBeforeUnmount(resetAttentionRefreshes);
function cancelAttentionRefresh(id) {
  const key=(user.value?.id||"")+":"+id;
  disposeAttentionRefresh(attentionRefreshes.get(key));
  attentionRefreshes.delete(key);
}
function queueAttentionRefresh(id) {
  const owner=user.value?.id,entry=employees.value.find(row=>row.id===id),generation=attentionGeneration;
  if(!authenticated.value||!owner||!entry||entry.readOnly)return;
  const key=owner+":"+id;
  let state=attentionRefreshes.get(key);
  if(state){state.again=true;return;}
  state={again:false,timer:null,controller:null,retried:false};
  attentionRefreshes.set(key,state);
  const valid=()=>attentionGeneration===generation&&authenticated.value&&user.value?.id===owner&&attentionRefreshes.get(key)===state;
  const run=async()=>{
    if(!valid())return;
    state.timer=null;state.again=false;state.controller=new AbortController();
    try {
      const result=await api("/employees/"+encodeURIComponent(id)+"/matter-attention","GET",undefined,{priority:"low",signal:state.controller.signal});
      if(!valid()||state.again)return;
      const current=employees.value.find(row=>row.id===id);
      if(current&&!current.readOnly&&Number.isSafeInteger(result.needsAttention)&&result.needsAttention>=0&&Array.isArray(result.attentionRequestIds)){
        current.needsAttention=result.needsAttention;current.attentionRequestIds=result.attentionRequestIds;
      }
    } catch(e) {
      if(valid()&&[403,404,409].includes(e?.status)){
        const current=employees.value.find(row=>row.id===id);if(current){current.needsAttention=0;current.attentionRequestIds=[];}
        if(e.status===409&&!state.retried){state.retried=true;state.again=true;}
      }
    } finally {
      if(valid()){
        state.controller=null;
        if(state.again)state.timer=setTimeout(run,400);
        else attentionRefreshes.delete(key);
      }
    }
  };
  state.timer=setTimeout(run,400);
}
async function refreshEmployeeList() {
  if (!user.value) return;
  const owner = user.value.id;
  const list = await api("/employees", "GET", undefined, { priority: "low" });
  if (user.value?.id !== owner) return;
  applyEmployeesData(list);
}
async function bootstrap() {
  const owner = user.value?.id;
  const [b] = await Promise.all([api("/bootstrap"), loadGroups()]);
  if (!owner || user.value?.id !== owner) return;
  applyBootstrapData(b);
  return b;
}
async function loadGroups() {
  const owner = user.value?.id;
  try {
    const list = await api("/groups", "GET", undefined, { priority: "low" });
    if (owner && user.value?.id === owner) applyGroupsData(list);
  } catch (e) { if (!e.network && !e.aborted) error.value = e.message; }
}
function openGroup(id = "", task = null) {
  if (!legacyGroups.value || (id && !groups.value.some(g => g.id === id)) || (!id && user.value?.role === "viewer")) {
    view.value = "employee";
    return;
  }
  selectedGroup.value = id;
  selectedGroupTask.value = task;
  creatingEmployee.value = false;
  view.value = "group";
  closeNavigation();
}
function groupCreated(id, created) {
  const gid = typeof id === "string" ? id : created?.id || "";
  if (created && typeof created === "object" && created.id && !groups.value.some((g) => g.id === created.id)) {
    groups.value = [shallowReactive({ ...created }), ...groups.value];
  }
  openGroup(gid);
}
async function groupClosed() {
  selectedGroup.value = "";
  selectedGroupTask.value = null;
  groupWorkspaceMounted.value = false;
  await loadGroups();
  view.value = "employee";
}
async function enter(result) {
  resetAttentionRefreshes();
  const tutorialEntryScope=++onboardingScope.value;
  clearAutoOfferState(); tutorialWindow.value=false; tutorialExamplesWindow.value=false; tutorialSettled.value=false; localDismissed=false; pendingDismiss=null; introRevision=0;
  onboardingReady.value = false;
  onboardingBusy.value = false;
  onboarding.value = result.onboarding || null;
  user.value = result.user;
  if (result.eventCursor) eventCursor = result.eventCursor;
  setupRequired.value = false;
  csrfToken.value = result.csrfToken;
  setUploadCsrf(result.csrfToken);
  setPreviewCsrf(result.csrfToken);
  closed = false;
  authenticated.value = true;

  // Parse the target route first so we only fetch what the landing view needs.
  let route = parseRoute(window.location.href);
  routeReady = false;
  try {
    const pending = JSON.parse(
      sessionStorage.getItem("vega:provider-login:" + user.value.id) || "null",
    );
    if (isAdmin.value && pending?.expires > Date.now()) route = { view: "settings" };
  } catch {}

  // Single-RTT /api/auth/me?bootstrap=1 provides bootstrap, employees & groups; fall back if missing.
  const missing = [];
  if (result.bootstrap) applyBootstrapData(result.bootstrap);
  else missing.push(api("/bootstrap").then(applyBootstrapData));
  if (Array.isArray(result.groups)) applyGroupsData(result.groups);
  else missing.push(loadGroups());
  if (Array.isArray(result.employees)) applyEmployeesData(result.employees);
  else missing.push(refreshEmployeeList());
  if (missing.length) await Promise.all(missing);

  if (isAdmin.value) startPresence();

  if (route.view === "group" && !legacyGroups.value) route = { view: "employee" };
  if (ADMIN_PAGES.includes(route.view) && !isAdmin.value) route = { view: "employee" };
  if (route.view === "settings" && !isAllowedSettingsSub(route.sub)) route = { view: "settings" };

  const defaultEmpId = employees.value[0]?.id || "";
  if (route.view === "employee" && !route.creating) {
    const id = employees.value.some((e) => e.id === route.employee) ? route.employee : defaultEmpId;
    if (route.session && route.employee !== id) toast("这条执行记录所在的热心市民暂时不可查看。");
    selectedEmployee.value = id;
    creatingEmployee.value = false;
    view.value = "employee";
    if (id) {
      prepareEmployee(id);
      if (employee.value.readOnly) {
        employeeSession.value = "";
        employeeTaskFocus.value = route.task || "";
        employeeTab.value = route.task ? "tasks" : route.tab === "settings" ? "settings" : ["artifacts","intentions"].includes(route.tab) ? route.tab : "intent";
      } else if (route.session && route.employee === id) {
        employeeSession.value = route.session;
        employeeTab.value = "chat";
      } else if (route.task) {
        employeeSession.value = "";
        employeeTaskFocus.value = route.task;
        employeeTab.value = "tasks";
      } else {
        employeeSession.value = "";
        employeeTaskFocus.value = "";
        employeeTab.value = route.tab === "tasks" ? "intent" : route.tab && EMPLOYEE_TABS.includes(route.tab) ? route.tab : "chat";
      }
      if (route.tab==="intent" && route.employee===id) {
        employeeMatterLocation.value={employee:id,anchor:route.matter||""};
        if(route.matter)employeeIntentAnchor.value=route.matter;
      }
      resetEmployeeVisitedTabs(employeeTab.value);
    }
  } else {
    selectedEmployee.value = defaultEmpId;
    if (route.view === "group") {
      openGroup(route.group, route.groupTask);
    } else if (route.view === "chat") {
      view.value = "chat";
      if (!route.session || !sessions.value.some((s) => s.id === route.session)) current.value = null;
    } else if (route.view === "employee" && route.creating && canCreateBot.value) {
      creatingEmployee.value = true;
      employeeSession.value = "";
      view.value = "employee";
    } else {
      view.value = route.view;
    }
  }
  setPageTab(route.sub);

  // Base data & landing view are ready: release splash immediately so EmployeeChat/GroupChat can paint from IDB.
  authChecking.value = false;
  onboardingReady.value = true;

  // Fetch only the landing view's detail concurrently (non-employee routes never block on refreshEmployee).
  let detailPromise = Promise.resolve();
  if (route.view === "chat" && route.session) {
    const session = sessions.value.find((s) => s.id === route.session);
    if (session) detailPromise = attempt(() => selectSession(session));
  } else if (route.view === "employee" && !creatingEmployee.value && selectedEmployee.value && !employeeSession.value) {
    const landingId = selectedEmployee.value;
    detailPromise = refreshEmployee(false, { skipList: true }).then(async () => {
      if (selectedEmployee.value !== landingId || view.value !== "employee") return;
      if (route.task) {
        await openEmployeeTask(route.task);
      } else if (route.tab && route.tab !== "tasks" && !employeeTabs.value.some(([tab]) => tab === employeeTab.value)) {
        employeeTab.value = employee.value.readOnly ? "intent" : "chat";
        resetEmployeeVisitedTabs(employeeTab.value);
      }
    });
  }

  // First subscribedSessions is now settled for the landing route — open a single SSE stream.
  void connectEvents();

  await detailPromise;
  if(tutorialEntryScope===onboardingScope.value) tutorialSettled.value=true;
  routeReady = true;
  syncRoute(true);
  closed = false;
}
async function login() {
  if (authBusy.value) return;
  authBusy.value = true;
  await attempt(async () => {
    const result = await api(
      setupRequired.value ? "/auth/setup" : "/auth/login",
      "POST",
      {
        username: username.value,
        password: password.value,
        ...(setupRequired.value ? { setupToken: setupToken.value } : {}),
      },
    );
    password.value = "";
    setupToken.value = "";
    await enter(result);
  });
  authBusy.value = false;
}
function resetLogin() {
  resetAttentionRefreshes();
  onboardingScope.value++;
  clearAutoOfferState(); tutorialWindow.value=false; tutorialExamplesWindow.value=false; tutorialSettled.value=false; localDismissed=false; pendingDismiss=null; introRevision=0;
  onboarding.value = null;
  onboardingReady.value = false;
  onboardingBusy.value = false;
  routeReady = false;
  if (typeof clearAllOutboxes === "function") clearAllOutboxes();
  if (typeof sessionFetchController !== "undefined") { sessionFetchController?.abort(); sessionFetchController = null; }
  if (typeof employeeFetchController !== "undefined") { employeeFetchController?.abort(); employeeFetchController = null; }
  if (typeof cancelUpload === "function") cancelUpload();
  void clearChatCache(user.value?.id);
  employeeLoadVersion++;
  try {
    sessionStorage.removeItem("vega:provider-login:" + user.value?.id);
    sessionStorage.removeItem("vega:session:" + user.value?.id);
  } catch {}
  closeNavigation();
  if (typeof paletteOpen !== "undefined") paletteOpen.value = false;
  if (typeof takeoverRequests !== "undefined") takeoverRequests.value = [];
  if (typeof errorToastHovered !== "undefined") errorToastHovered = false;
  summonedEmployee.value = null;
  clientListReady.value = false;
  stopPresence();
  clearTimeout(employeeRefreshTimer);
  employeeRefreshTimer = undefined;
  if (typeof employeeRefreshPending !== "undefined") employeeRefreshPending = false;
  if (typeof employeeRefreshSkipList !== "undefined") employeeRefreshSkipList = true;
  closed = true;
  eventGeneration++;
  clearTimeout(eventReconnect);
  clearTimeout(eventsWatchdog);
  eventsSocket?.close();
  eventsSocket = null;
  eventsReady = false;
  eventsWasConnected = false;
  eventCursor = "";
  if (typeof subscribedKey !== "undefined") subscribedKey = "";
  if (typeof subscribeSeq !== "undefined") subscribeSeq++;
  authenticated.value = false;
  tutorialExamplesWindow.value=false;
  user.value = null;
  csrfToken.value = "";
  setUploadCsrf("");
  setPreviewCsrf("");
  password.value = "";
  setupToken.value = "";
  current.value = null;
  onlineClients.value = [];
  sessionRequest++;
  sessionLoading.value = false;
  sessions.value = [];
  messages.value = [];
  folds.value = [];
  running.value = {};
  config.value = {};
  if (typeof tokenBudget !== "undefined") tokenBudget.value = null;
  botCreation.value = null;
  copyModalOpen.value = false;
  catalogModels.value = [];
  if (typeof modelsLoaded !== "undefined") modelsLoaded = false;
  if (typeof modelsInFlight !== "undefined") modelsInFlight = null;
  activeTaskCount.value = null;
  employeeMatterLocation.value=null;
  employeeArtifactFocus.value=null;
  employeeTab.value = "chat";
  if (typeof employeeFocusedTask !== "undefined") employeeFocusedTask.value = null;
  if (typeof employeeScheduleEditTaskId !== "undefined") employeeScheduleEditTaskId.value = "";
  if (typeof resetEmployeeVisitedTabs === "function") resetEmployeeVisitedTabs("chat");
  if (typeof employeeFinishedLimit !== "undefined") employeeFinishedLimit.value = 50;
  if (typeof employeeIncludeAllTasks !== "undefined") employeeIncludeAllTasks.value = false;
  if (typeof loadingMoreHistory !== "undefined") loadingMoreHistory.value = false;
  creatingEmployee.value = false;
  newEmployeeName.value = "";
  newEmployeeInstruction.value = [];
  employee.value = { tasks: [], memories: [], runs: [] };
  taskText.value = "";
  memoryText.value = "";
  memoryID.value = "";
  employeeSession.value = "";
  employees.value = [];
  selectedEmployee.value = "";
  legacyGroups.value = false;
  groups.value = [];
  selectedGroup.value = "";
  selectedGroupTask.value = null;
  if (typeof groupWorkspaceMounted !== "undefined") groupWorkspaceMounted.value = false;
  if (typeof employeeWorkspaceMounted !== "undefined") employeeWorkspaceMounted.value = false;
  employeeEvent.value = null;
  groupMessageEvent.value = null;
  cancelGroupList();
  unread.clear();
  employeeComposers.value = {};
  employeeError.value = "";
  if (typeof revokeChatPreviews === "function") {
    for (const item of drafts.values()) revokeChatPreviews(item?.attachments);
  }
  drafts.clear();
  restoreDraft();
  view.value = "chat";
}
async function logout() {
  // Signing out is not a safe opportunity for an automatic lesson.
  tutorialSettled.value=false; tutorialWindow.value=false; autoOpening?.resolve(false);
  try {
    await api("/auth/logout", "POST", {});
  } finally {
    resetLogin();
  }
}
onMounted(() => {
  window.addEventListener("popstate", routeChanged);
  void checkAuth();
  // Overlap route code download with authentication. Never prefetch account data here.
  const landing = parseRoute(window.location.href);
  if (landing.view === "group") void import("./GroupChat.vue").catch(() => {});
  else if (landing.view === "workspace") void import("./WorkspaceFilesView.vue").catch(() => {});
  else if (landing.view === "debug") void import("./DebugSessions.vue").catch(() => {});
  else if (landing.session && landing.view === "employee") void import("./EmployeeSessionView.vue").catch(() => {});
});
async function checkAuth(delay = 1000) {
  try {
    const result = await api("/auth/me?bootstrap=1&compact=1");
    setupRequired.value = result.setupRequired;
    if (result.user) await attempt(() => enter(result));
    authChecking.value = false;
  } catch (e) {
    // Network failure is not "logged out": keep the splash and retry instead of showing login.
    if (!e.network) {
      error.value = e.message;
      authChecking.value = false;
      return;
    }
    setTimeout(() => checkAuth(Math.min(delay * 2, 10000)), delay);
  }
}
onBeforeUnmount(() => window.removeEventListener("popstate", routeChanged));
let sessionFetchController = null;
const chatScroll = useStickBottom(transcript);
const {
  showJumpButton: chatShowJumpButton,
  unreadCount: chatUnreadCount,
  jumpToBottom: jumpChatToBottom,
} = chatScroll;
const chatOutbox = useOutbox({
  key: () => (current.value?.id ? "chat:" + current.value.id : ""),
  readonly: () => !canWriteCurrent.value,
  canSend: () => authenticated.value && !!csrfToken.value,
  send: async (entry) => {
    const id = entry.sessionId;
    const path = running.value[id] ? "steer" : "messages";
    return await api(`/sessions/${id}/${path}`, "POST", entry.payload);
  },
  onSent: async (entry, result, ctx) => {
    if (current.value?.id === entry.sessionId) {
      await refreshCurrent();
      await scrollBottom();
    }
    const bucket = chatOutbox.store.bucket(ctx.key);
    const idx = bucket.items.indexOf(entry);
    if (idx >= 0) {
      bucket.items.splice(idx, 1);
      if (typeof revokeChatPreviews === "function") revokeChatPreviews(entry._previews);
    }
  },
  onError: (err) => {
    if (err && !err.aborted) error.value = err.message;
  },
});
const { items: chatOutboxItems } = chatOutbox;
async function selectSession(session) {
  if (session.taskId) {
    if (session.employeeId && session.employeeId !== selectedEmployee.value && employees.value.some((e) => e.id === session.employeeId)) {
      // chooseEmployee sets the workspace synchronously; do not wait for its refresh before opening the record.
      void chooseEmployee(session.employeeId, session.taskId);
    }
    openEmployee(session.id);
    return;
  }
  const request = ++sessionRequest;
  sessionFetchController?.abort();
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  sessionFetchController = controller;
  closeNavigation();
  current.value = session;
  // 「新」分界：记住进来之前看到的位置，之后到达的算新消息。
  newFrom.value = seenSeq(user.value.id, session.id);
  try {
    sessionStorage.setItem("vega:session:" + user.value.id, session.id);
  } catch {}
  messages.value = [];
  folds.value = [];
  contextBudget.value = null;
  resetLive();
  activeTools.value = [];
  restoreDraft();
  view.value = "chat";
  sessionLoading.value = true;
  try {
    const v = await api(`/sessions/${session.id}?limit=60`, "GET", undefined, controller ? { signal: controller.signal } : undefined);
    if (request !== sessionRequest) return;
    current.value = v.session;
    messages.value = v.messages || [];
    folds.value = v.folds || [];
    contextBudget.value = v.context;
    running.value[session.id] = v.running;
    await scrollBottom({ force: true });
  } catch (e) {
    if (e?.aborted) return;
    throw e;
  } finally {
    if (request === sessionRequest) sessionLoading.value = false;
  }
}
async function newSession() {
  await attempt(async () => {
    const s = await api("/sessions", "POST", { cwd: project.value });
    await Promise.all([bootstrap(), selectSession(s)]);
  });
}
async function removeSession(s) {
  if (!confirm("删除该会话及其 Stage 和消息？此操作不可撤销。")) return;
  await attempt(async () => {
    await api(`/sessions/${s.id}/delete`, "POST", {});
    if (typeof chatOutbox !== "undefined") chatOutbox.store.clear("chat:" + s.id);
    let selected = current.value;
    const seen = new Set();
    while (selected && !seen.has(selected.id) && selected.id !== s.id) {
      seen.add(selected.id);
      selected = sessions.value.find((item) => item.id === selected.stageSource);
    }
    if (selected?.id === s.id) {
      if (typeof sessionFetchController !== "undefined") { sessionFetchController?.abort(); sessionFetchController = null; }
      current.value = null;
      sessionRequest++;
      messages.value = [];
      folds.value = [];
      contextBudget.value = null;
      resetLive();
      activeTools.value = [];
      restoreDraft();
    }
    await bootstrap();
    for (const id of drafts.keys())
      if (id && !sessions.value.some((session) => session.id === id)) drafts.delete(id);
  });
}
async function send() {
  if (!canWriteCurrent.value) return;
  if (sending.value || (!draft.value.trim() && !attachments.value.length))
    return;
  if (uploading.value) return;
  const pending = composer.value,
    items = [...pending.attachments],
    payload = { text: pending.text, ...attachmentPayload(items) },
    account = csrfToken.value,
    request = sessionRequest;
  let session = current.value;
  if (!session) {
    sending.value = true;
    await attempt(async () => {
      session = await api("/sessions", "POST", { cwd: project.value });
      if (csrfToken.value !== account) return;
      drafts.set(session.id, pending);
      if (drafts.get("") === pending) drafts.delete("");
      if (!current.value && request === sessionRequest)
        await Promise.all([bootstrap(), selectSession(session)]);
      else await bootstrap();
    });
    sending.value = false;
    if (!session || csrfToken.value !== account) return;
  }
  const id = session.id;
  // Clear composer immediately for 0ms optimistic enqueue; outbox owns retries & preview cleanup.
  pending.text = "";
  pending.attachments = [];
  const optimisticImages = items.filter(isImage).map((item) => ({
    name: item.name,
    mime: item.mime,
    data: item.data,
    previewUrl: item.previewUrl || "",
  }));
  const optimisticFiles = items.filter((item) => !isImage(item)).map((item) => ({
    name: item.name,
    size: item.size,
    mime: item.mime,
    url: item.url,
    blobId: item.blobId,
  }));
  void scrollBottom({ force: true });
  try {
    void chatOutbox.enqueue({
      sessionId: id,
      text: payload.text,
      images: optimisticImages,
      files: optimisticFiles,
      payload,
      _previews: items,
      afterSeq: messages.value.at(-1)?.seq || 0,
    });
  } catch (e) {
    error.value = e.message;
  }
}
let chatComposing = false;
let chatCompositionGuardUntil = 0;
function onChatCompositionStart() { chatComposing = true; }
function onChatCompositionEnd() { chatComposing = false; chatCompositionGuardUntil = Date.now() + 50; }
function messageKey(event) {
  if (
    event.key !== "Enter" ||
    chatComposing ||
    isImeEvent(event, chatCompositionGuardUntil) ||
    event.shiftKey ||
    hasActionModifier(event)
  )
    return;
  if (narrow.value || window.matchMedia("(pointer: coarse)").matches) return;
  event.preventDefault();
  void send();
}
const {
  uploading,
  progress: uploadProgress,
  queuedCount: uploadQueuedCount,
  dragging: chatDragging,
  upload,
  paste,
  dragenter: chatDragEnter,
  dragover: chatDragOver,
  dragleave: chatDragLeave,
  drop: chatDrop,
  cancelUpload,
  remove: removeChatAttachment,
  revokeAll: revokeChatPreviews,
} = useAttachmentInput(async (picked, { signal, onProgress } = {}) => {
  const target = composer.value,
    id = current.value?.id || "",
    account = csrfToken.value;
  await attempt(async () => {
    try {
      const items = await readAttachments(picked, target.attachments, { signal, onProgress });
      if (csrfToken.value !== account || drafts.get(id) !== target) {
        revokeChatPreviews(items);
        return;
      }
      target.attachments.push(...items);
    } catch (err) {
      if (isUploadAborted(err)) return;
      throw err;
    }
  });
});
function scrollBottom(opts = {}) {
  if (typeof chatScroll !== "undefined") {
    return chatScroll.scrollToBottom(opts);
  }
  return nextTick().then(() => {
    if (transcript.value)
      transcript.value.scrollTop = transcript.value.scrollHeight;
  });
}
/** Only messages after the newest one held are fetched; a shrunk history (cleared) reloads in full. */
async function refreshCurrent() {
  if (!current.value) return;
  const id = current.value.id,
    request = sessionRequest,
    last = messages.value.at(-1)?.seq,
    prevLen = messages.value.length;
  const data = await api(`/sessions/${id}` + (last ? `?after=${last}` : "?limit=60"));
  if (current.value?.id !== id || request !== sessionRequest) return;
  if (last && Number.isSafeInteger(data.lastSeq) && data.lastSeq < last) {
    messages.value = [];
    return refreshCurrent();
  }
  current.value = data.session;
  const nextMessages = last ? mergeMessages(messages.value, data.messages || []) : data.messages || [];
  messages.value = nextMessages;
  folds.value = data.folds || [];
  if (data.context) contextBudget.value = data.context;
  running.value[current.value.id] = data.running;
  const added = nextMessages.length - prevLen;
  if (last && added > 0 && typeof chatScroll !== "undefined" && !chatScroll.stickToBottom.value) {
    void chatScroll.notifyNewMessages(added);
  }
}
// 会话在屏幕上时把看到的位置记在本机，切走再回来只标出这之后的。
watch(messages, (rows) => { if (user.value && current.value && rows.length) markSeen(user.value.id, current.value.id, rows.at(-1).seq); });
// 切开这个会话再回来：上次的分界不再出现。
watch(() => view.value, (next) => { if (next === "chat" && user.value && current.value) newFrom.value = seenSeq(user.value.id, current.value.id); });
/** Runs fn at most once at a time; calls made meanwhile collapse into one trailing run. */
function coalesced(fn) {
  let running = null, again = false;
  return function run() {
    if (running) { again = true; return running; }
    running = (async () => {
      try { do { again = false; await fn(); } while (again); }
      finally { running = null; }
    })();
    return running;
  };
}
function background(promise) {
  promise.catch((e) => { if (!e?.network && !e?.aborted) error.value = e.message; });
}
const refreshCurrentSoon = coalesced(() => refreshCurrent()),
  bootstrapSoon = coalesced(() => bootstrap()),
  loadGroupsSoon = coalesced(() => loadGroups()),
  refreshEmployeeSoon = coalesced(() => refreshEmployee(true, { skipList: true })),
  refreshEmployeeListSoon = coalesced(() => (typeof refreshEmployeeList === "function" ? refreshEmployeeList() : Promise.resolve()));
/** Streamed tokens are buffered and painted once per frame (hidden tabs: every 250ms). */
let pendingLive = "", pendingThinking = "", liveFrame = 0, liveTimer, liveEpoch = 0;
function nearBottom() {
  if (typeof chatScroll !== "undefined") return chatScroll.stickToBottom.value;
  const el = transcript.value;
  return !el || el.scrollHeight - el.scrollTop - el.clientHeight < 120;
}
function flushLive() {
  if (liveFrame && typeof cancelAnimationFrame === "function") cancelAnimationFrame(liveFrame);
  clearTimeout(liveTimer);
  liveFrame = 0;
  liveTimer = undefined;
  if (!pendingLive && !pendingThinking) return;
  const follow = nearBottom();
  if (pendingLive) live.value += pendingLive;
  if (pendingThinking) thinking.value += pendingThinking;
  pendingLive = pendingThinking = "";
  if (follow) void scrollBottom();
}
function scheduleLive() {
  if (liveFrame || liveTimer) return;
  if (typeof requestAnimationFrame === "function" && document.visibilityState !== "hidden")
    liveFrame = requestAnimationFrame(flushLive);
  // rAF never fires in a hidden tab; the timer also covers a frame that is dropped.
  liveTimer = setTimeout(flushLive, 250);
}
function resetLive() {
  pendingLive = pendingThinking = "";
  flushLive();
  live.value = "";
  thinking.value = "";
  model.value = "";
  liveEpoch++;
}
/** Event handlers never wait for the network: refreshes are coalesced and run in the background. */
function handleEvent(event) {
  if (event.session && event.session === inspectedSession.value) {
    if (event.type === "message_start") inspectedModel.value = event.data?.model || "";
    else if (["message_end", "scene", "error", "done"].includes(event.type)) inspectedModel.value = "";
  }
  if (view.value === "debug" && ["started", "message_end", "tool_end", "done", "employee_changed"].includes(event.type)) debugRevision.value++;
  if (event.session && event.session === selectedChatSession.value) {
    employeeEvent.value = event;
    // Belt-and-suspenders: bump only the private-chat revision so EmployeeSchedule/EmployeeSessionView don't thrash.
    if (!event.chatRow && ["user", "steer"].includes(event.type)) {
      if (typeof employeeChatVersion !== "undefined") employeeChatVersion.value++;
      else employeeSessionVersion.value++;
    }
    unread.onEvent(event);
    return;
  }
  unread.onEvent(event);
  if (event.type === "group_changed") {
    const targetGroup = event.data?.groupId;
    const targetOpen = !!selectedGroup.value && (!targetGroup || targetGroup === selectedGroup.value);
    // A persisted row does not invalidate all work panels or the group directory.
    if (targetGroup && Number.isSafeInteger(event.data?.messageSeq)) {
      const g = groups.value.find((g) => g.id === targetGroup);
      const seq = event.data.messageSeq;
      if (targetOpen) groupMessageEvent.value = event;
      if (event.data.messageUpdated) return;
      if (g && seq <= g.lastSeq) return;
      if (g && g.lastSeq + 1 === seq && event.chatRow?.seq === seq) {
        g.lastSeq = seq;
        g.lastAt = event.chatRow.at;
        g.lastText = event.chatRow.text.slice(0, 60);
        if (event.data.unreadDelta && !(g.readSeq >= seq)) {
          g.lastUnreadSeq = Math.max(g.lastUnreadSeq || 0, seq);
          g.unread = Math.min(100, (g.unread || 0) + 1);
        }
        return;
      }
      if (g && g.lastSeq + 1 === seq) {
        g.lastSeq = seq;
        if (event.data.unreadDelta && !(g.readSeq >= seq)) {
          g.lastUnreadSeq = Math.max(g.lastUnreadSeq || 0, seq);
          g.unread = Math.min(100, (g.unread || 0) + 1);
        }
      } else if (g && event.data.unreadDelta && !(g.readSeq >= seq)) {
        g.lastUnreadSeq = Math.max(g.lastUnreadSeq || 0, seq);
      }
      scheduleGroupList();
      return;
    }
    // Fire groupRevision concurrently with loadGroupsSoon so GroupChat doesn't wait a full RTT for the sidebar list.
    if (targetOpen) groupRevision.value++;
    background(loadGroupsSoon().then(() => {
      if (view.value !== "group" || !selectedGroup.value) return;
      if (targetGroup && targetGroup !== selectedGroup.value) return;
      if (!groups.value.some((g) => g.id === selectedGroup.value)) {
        toast("你已不在这个群聊中（被移出或群聊已解散）");
        selectedGroup.value = "";
        selectedGroupTask.value = null;
        view.value = "employee";
      }
    }));
    return;
  }
  if (event.type === "clients_changed") {
    background(bootstrapSoon());
    if (view.value === "employee") background(refreshEmployeeSoon());
    return;
  }
  if (event.type === "execution_changed") {
    background(bootstrapSoon());
    if (event.session === current.value?.id) background(refreshCurrentSoon());
    return;
  }
  if (event.type === "bot_policy_changed") {
    background(bootstrapSoon());
    return;
  }
  if (event.type === "token_budget_changed") {
    if (typeof tokenBudget !== "undefined") {
      tokenBudget.value = event.data && typeof event.data === "object" ? { ...event.data } : null;
    }
    return;
  }
  if (event.type === "config_changed") {
    if (typeof modelsLoaded !== "undefined") modelsLoaded = false;
    const shouldLoadModels = view.value === "settings" && (isAdmin.value || canExecute.value);
    background(shouldLoadModels ? Promise.all([bootstrapSoon(), loadModels(true)]) : bootstrapSoon());
    return;
  }
  if (event.type === "context_budget" && event.session === current.value?.id) {
    contextBudget.value = event.data;
    return;
  }
  if (event.type === "task_notice" && event.data) {
    notifyBrowserTaskEvent(event.data, {
      context: {
        view: view.value,
        selectedEmployee: selectedEmployee.value,
        selectedGroup: selectedGroup.value,
        creatingEmployee: creatingEmployee.value,
      },
      onClick: (payload) => {
        if (payload.scope === "group" && payload.groupId) {
          openGroup(payload.groupId);
        } else if (payload.employeeId) {
          void chooseEmployee(payload.employeeId, payload.taskId || "");
        }
      },
    });
    return;
  }
  if (event.type === "employee_takeover") {
    if (typeof enqueueTakeover === "function" && event.data?.id) {
      enqueueTakeover({
        id: event.data.id,
        text: String(event.data.text || ""),
        employeeId: event.data.employeeId || "",
        employeeName: event.data.employeeName || "",
      });
    }
    if (event.data?.id) {
      notifyBrowserTaskEvent(
        {
          taskId: event.data.id,
          status: "takeover",
          kind: "assist",
          scope: "employee",
          employeeId: event.data.employeeId || "",
          employeeName: event.data.employeeName || "",
          title: String(event.data.text || ""),
        },
        {
          context: {
            view: view.value,
            selectedEmployee: selectedEmployee.value,
            selectedGroup: selectedGroup.value,
            creatingEmployee: creatingEmployee.value,
          },
          onClick: (payload) => {
            if (payload.employeeId) void chooseEmployee(payload.employeeId, payload.taskId || "");
          },
        },
      );
    }
    return;
  }
  if (event.type === "flow_changed") {
    if (event.session === inspectedSession.value || event.session === matterRecordSession.value) employeeSessionVersion.value++;
    if (view.value === "debug") debugRevision.value++;
    return;
  }
  if (event.taskId) {
    if (
      ["started", "message_end", "compacted", "error", "done", "user", "steer"].includes(
        event.type,
      )
    ) {
      if (event.session === inspectedSession.value || event.session === matterRecordSession.value)
        employeeSessionVersion.value++;
      queueEmployeeRefresh({ skipList: true });
    }
    return;
  }
  const selected = event.session === current.value?.id;
  if (event.type === "started") running.value[event.session] = true;
  if (event.type === "bot_share_changed") {
    const id = event.data?.employeeId;
    if (event.data?.member) {
      if (id === selectedEmployee.value && employee.value.mine) sharingPanel.value?.applyChange(event.data.member);
      return;
    }
    if (id) {
      cancelAttentionRefresh(id);
      const row=employees.value.find(entry=>entry.id===id);
      if(row){row.needsAttention=0;row.attentionRequestIds=[];}
      void clearChatCache(user.value?.id, id);
    }
    if (id === selectedEmployee.value) {
      employeeChatEpoch.value++;
      employee.value = { tasks: [], memories: [], runs: [] };
      employeeSession.value = "";
    }
    void loadEmployee(true, true, { fresh: true });
    return;
  }
  if (event.type === "employee_changed") {
    if(event.data?.deleted||event.data?.reset)cancelAttentionRefresh(event.data.employeeId);
    // Another page reset this employee: its cached chat and any open task session are gone.
    if (event.data?.reset) {
      const resetEntry = employees.value.find((e) => e.id === event.data.employeeId);
      if (resetEntry?.chatSession) unread.resetSession(resetEntry.chatSession);
      if (employee.value?.id === event.data.employeeId) employee.value.chatSession = "";
      void clearChatCache(user.value?.id, event.data.employeeId);
      if (event.data.employeeId === selectedEmployee.value) {
        employeeChatEpoch.value++;
        employeeSession.value = "";
        if (typeof employeeChatVersion !== "undefined") employeeChatVersion.value++;
      }
    }
    const forCurrent = !event.data?.employeeId || event.data.employeeId === selectedEmployee.value;
    if (forCurrent) {
      workspaceUpdateRevision.value++;
      if(["intent","artifacts","intentions"].includes(employeeTab.value))employeeIntentRevision.value++;
      if (employeeSession.value) employeeSessionVersion.value++;
      if (typeof employeeScheduleVersion !== "undefined") employeeScheduleVersion.value++;
    }
    const sleepPatch = {};
    if (typeof event.data?.sleeping === "boolean") sleepPatch.sleeping = event.data.sleeping;
    if (event.data && "sleepSchedule" in event.data) sleepPatch.sleepSchedule = event.data.sleepSchedule;
    if (event.data && "sleepSource" in event.data) sleepPatch.sleepSource = event.data.sleepSource;
    if (event.data && "sleepWakeUntil" in event.data) sleepPatch.sleepWakeUntil = event.data.sleepWakeUntil;
    const hasSleepPatch = Object.keys(sleepPatch).length > 0;
    const metaPatch = {};
    if (typeof event.data?.name === "string" && event.data.name) metaPatch.name = event.data.name;
    if (typeof event.data?.avatar === "string") metaPatch.avatar = event.data.avatar;
    const hasMetaPatch = Object.keys(metaPatch).length > 0;
    if (forCurrent && (hasSleepPatch || hasMetaPatch) && employee.value?.id && (!event.data?.employeeId || employee.value.id === event.data.employeeId)) {
      const currentPatch = { ...sleepPatch };
      if ("avatar" in metaPatch) currentPatch.avatar = metaPatch.avatar;
      if ("name" in metaPatch && employeeTab.value !== "settings") currentPatch.name = metaPatch.name;
      if (Object.keys(currentPatch).length > 0) Object.assign(employee.value, currentPatch);
    }
    let patchedSidebar = false;
    if (typeof event.data?.activeTasks === "number" && event.data?.employeeId) {
      // Keep the sidebar row live: its count and "working" avatar follow task status without refetching /api/employees.
      const idx = employees.value.findIndex((e) => e.id === event.data.employeeId);
      if (idx >= 0) {
        const entry = employees.value[idx];
        const updated = {
          ...entry,
          ...metaPatch,
          activeTasks: event.data.activeTasks,
          runningTasks: event.data.runningTasks ?? entry.runningTasks,
          inProgressTasks: event.data.inProgressTasks ?? entry.inProgressTasks,
          attentionTasks: event.data.attentionTasks ?? entry.attentionTasks,
          waitingTasks: event.data.waitingTasks ?? entry.waitingTasks,
          ...sleepPatch,
        };
        const wrap = typeof shallowReactive === "function" ? shallowReactive : (row) => row;
        const nextList = employees.value.slice();
        nextList[idx] = wrap(updated);
        employees.value = nextList;
        // Aggregate waiting count must not replace user-specific attention.
        if (updated.readOnly || event.data.attentionTasks===0 || event.data.reset) {
          cancelAttentionRefresh(updated.id);nextList[idx].needsAttention=0;nextList[idx].attentionRequestIds=[];
        } else if (event.data.attentionTasks>0 || updated.needsAttention) queueAttentionRefresh(updated.id);
        patchedSidebar = true;
      }
      if (hasMetaPatch) patchEmployeeGroupsMeta(event.data.employeeId, metaPatch);
      activeTaskCount.value = employees.value.reduce((count, e) => count + (e.activeTasks || 0), 0);
    } else if ((hasSleepPatch || hasMetaPatch) && event.data?.employeeId && !event.data?.created && !event.data?.copied && !event.data?.deleted) {
      const idx = employees.value.findIndex((e) => e.id === event.data.employeeId);
      if (idx >= 0) {
        const wrap = typeof shallowReactive === "function" ? shallowReactive : (row) => row;
        const nextList = employees.value.slice();
        nextList[idx] = wrap({ ...employees.value[idx], ...metaPatch, ...sleepPatch });
        employees.value = nextList;
        patchedSidebar = true;
      }
      if (hasMetaPatch) patchEmployeeGroupsMeta(event.data.employeeId, metaPatch);
    }
    if (forCurrent) {
      queueEmployeeRefresh({ skipList: patchedSidebar });
    } else if (!patchedSidebar) {
      background(refreshEmployeeListSoon());
    }
    if (event.data?.deleted || event.data?.created || event.data?.copied || (!patchedSidebar && !event.data?.reset)) {
      background(bootstrapSoon());
    }
    return;
  }
  if (event.type === "employee_error") {
    employeeError.value = typeof event.data === 'string' ? event.data : event.data?.message;
    return;
  }
  if (!selected) {
    if (event.type === "done") {
      running.value[event.session] = false;
      background(bootstrapSoon());
    }
    return;
  }
  if (event.type === "text_delta") {
    pendingLive += event.data;
    return scheduleLive();
  }
  if (event.type === "thinking_delta") {
    pendingThinking += event.data;
    return scheduleLive();
  }
  flushLive();
  switch (event.type) {
    case "message_start":
      resetLive();
      model.value = event.data.model;
      if (nearBottom()) void scrollBottom();
      break;
    case "tool_start":
      activeTools.value.push(event.data);
      break;
    case "tool_parallel": {
      const ids = new Set(event.data?.ids || []);
      if (ids.size >= 2) {
        const existingBatchId = activeTools.value.find((t) => ids.has(t.id) && t.batchId)?.batchId;
        const batchId = existingBatchId || `live-${[...ids].sort().join(",")}`;
        activeTools.value = activeTools.value.map((t) =>
          ids.has(t.id) ? { ...t, parallel: true, batchId, batchSize: Math.max(t.batchSize || 0, ids.size) } : t,
        );
      }
      break;
    }
    case "tool_end":
      activeTools.value = activeTools.value.filter(
        (t) => t.id !== event.data.call.id,
      );
      break;
    case "error":
      error.value = event.data;
      break;
    case "retry":
      toast(`模型请求重试 ${event.data.attempt}，尚未重放任何工具`);
      break;
    case "scene":
      model.value = "";
      toast(`当前场景：${event.data.scene}`);
      break;
    case "user":
    case "steer": {
      // Another tab/device persisted the user's message: pull it in before the reply streams.
      const follow = nearBottom();
      background(refreshCurrentSoon().then(() => {
        if (follow && selectedNow(event.session)) return scrollBottom();
      }));
      break;
    }
    case "message_end":
    case "compacted": {
      // The streamed text stays until the stored message replaces it, unless a new message started meanwhile.
      const epoch = liveEpoch, follow = nearBottom();
      background(refreshCurrentSoon().then(() => {
        if (epoch !== liveEpoch || !selectedNow(event.session)) return;
        resetLive();
        if (follow) return scrollBottom();
      }));
      break;
    }
    case "done": {
      running.value[event.session] = false;
      resetLive();
      activeTools.value = [];
      const follow = nearBottom();
      background(Promise.all([refreshCurrentSoon(), bootstrapSoon()]).then(() => {
        if (follow && selectedNow(event.session)) return scrollBottom();
      }));
      break;
    }
  }
}
function selectedNow(session) {
  return current.value?.id === session;
}
let employeeLoadVersion = 0;
let employeeLoadEpoch = 0;
let employeeFetchController = null;
let employeeInFlightKey = "";
let employeeInFlightPromise = null;
let employeeInFlightEpoch = 0;
function mergeEmployeeList(list) {
  const previous = new Map(employees.value.map(row => [row.id, row]));
  return list.map(row => mergeChatSnapshot(previous.get(row.id), row));
}
function prepareEmployee(id) {
  const entry = employees.value.find((item) => item.id === id);
  if (!entry) return;
  employeeComposers.value[id] ||= { text: "", attachments: [], taskRefs: [], focusTick: 0 };
  if (employee.value.id !== id)
    employee.value = { ...entry, canManage: false, tasks: undefined, memories: [], runs: [] };
}
async function loadEmployee(passive = false, forceReplace = false, opts = {}) {
  if (!user.value) return;
  const owner = user.value.id;
  const includeOutputs = employeeTab.value === "tasks";
  const skipList = opts?.skipList === true && !!selectedEmployee.value && employees.value.some((entry) => entry.id === selectedEmployee.value);
  const fresh = opts?.fresh === true;
  if (fresh) employeeLoadEpoch++;
  const epoch = employeeLoadEpoch;
  const finishedLimit = typeof employeeFinishedLimit !== "undefined" ? employeeFinishedLimit.value : 50;
  const includeAllTasks = typeof employeeIncludeAllTasks !== "undefined" && employeeIncludeAllTasks.value;
  const dedupKey = `${epoch}:${owner}:${selectedEmployee.value}:${includeOutputs ? 1 : 0}:${skipList ? 1 : 0}:${finishedLimit}:${includeAllTasks ? 1 : 0}`;
  if (!forceReplace && !fresh && employeeInFlightPromise && employeeInFlightKey === dedupKey && employeeInFlightEpoch === epoch) {
    return employeeInFlightPromise;
  }
  const request = ++employeeLoadVersion;
  employeeFetchController?.abort();
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  employeeFetchController = controller;
  const reqOpts = controller ? { signal: controller.signal } : undefined;
  const wrapRow = typeof shallowReactive === "function" ? (row) => shallowReactive({ ...row }) : (row) => row;
  const run = (async () => {
    let id = selectedEmployee.value;
    if (!skipList) {
      let list;
      try {
        list = await api("/employees", "GET", undefined, reqOpts);
      } catch (e) {
        if (e?.aborted) return;
        throw e;
      }
      if (user.value?.id !== owner || request !== employeeLoadVersion || epoch < employeeLoadEpoch) return;
      const visibleIds = new Set(list.map((entry) => entry.id));
      void pruneChatCache(owner, [...visibleIds]);
      for (const cid of Object.keys(employeeComposers.value || {})) {
        if (!visibleIds.has(cid)) delete employeeComposers.value[cid];
      }
      employees.value = mergeEmployeeList(list).map(wrapRow);
      activeTaskCount.value = list.reduce((count, item) => count + (item.activeTasks || 0), 0);
      const prevSelected = selectedEmployee.value;
      id = list.find((entry) => entry.id === prevSelected)?.id || list[0]?.id || "";
      if (id !== prevSelected) {
        employeeTaskFocus.value = "";
        if (!id) employeeTab.value = "chat";
      }
      selectedEmployee.value = id;
    }
    if (!id) {
      employee.value = { tasks: [], memories: [], runs: [] };
      employeeSession.value = "";
      return;
    }
    prepareEmployee(id);
    if (employee.value.readOnly && !["settings","intent","artifacts","intentions"].includes(employeeTab.value) && !includeOutputs) {
      employeeTab.value = "intent";
      return await loadEmployee(passive, forceReplace, { skipList: true, fresh: true });
    }
    const params = [];
    if (!includeOutputs) params.push("stepSummaries=1", "chatSummaries=1");
    if (includeAllTasks) params.push("includeAllTasks=1");
    else if (finishedLimit > 50) params.push("finishedLimit=" + finishedLimit);
    let data;
    try {
      data = await api(`/employees/${id}${params.length ? "?" + params.join("&") : ""}`, "GET", undefined, reqOpts);
    } catch (e) {
      if (e?.aborted) return;
      if (skipList && (e?.status === 403 || e?.status === 404)) {
        if (user.value?.id === owner && request === employeeLoadVersion && epoch === employeeLoadEpoch) {
          return await loadEmployee(passive, forceReplace, { skipList: false, fresh });
        }
        return;
      }
      throw e;
    }
    if (user.value?.id !== owner || selectedEmployee.value !== id || request !== employeeLoadVersion || epoch < employeeLoadEpoch || includeOutputs !== (employeeTab.value === "tasks")) return;
    // A direct settings link starts from the compact sidebar row. Mount the editor only
    // with the full profile, then keep its server snapshot current alongside local drafts.
    if (forceReplace || data.mine === false || employeeTab.value !== "settings" || employee.value.id !== id || !employee.value.canManage) employee.value = data;
    else {
      employee.value.name = data.name;
      employee.value.instruction = data.instruction;
      employee.value.instructionItems = data.instructionItems;
      employee.value.tasks = data.tasks;
      employee.value.totalFinishedTasks = data.totalFinishedTasks;
      employee.value.hasMoreFinishedTasks = data.hasMoreFinishedTasks;
      employee.value.busy = data.busy;
      employee.value.chatRunning = data.chatRunning;
      employee.value.executionClients = data.executionClients;
      employee.value.execution = data.execution;
      employee.value.avatar = data.avatar;
      employee.value.runtime = data.runtime;
      employee.value.sleeping = data.sleeping;
      employee.value.sleepSchedule = data.sleepSchedule;
      employee.value.sleepSource = data.sleepSource;
      employee.value.sleepWakeUntil = data.sleepWakeUntil;
      employee.value.canManage = data.canManage;
      employee.value.canConfigure = data.canConfigure;
      if (!data.canManage) {
        delete employee.value.rsiEnabled;
        delete employee.value.experimentalAlignment;
        employeeTab.value = "chat";
      } else {
        employee.value.rsiEnabled = data.rsiEnabled === true;
        employee.value.experimentalAlignment = data.experimentalAlignment === true;
      }
    }
    patchEmployeeMetaInLists(id, { name: data.name, avatar: data.avatar || "" });
    if (typeof employeeFocusedTask !== "undefined" && typeof employeeTaskFocus !== "undefined") {
      const focusedId = employeeTaskFocus.value || employeeFocusedTask.value?.id || "";
      if (focusedId && Array.isArray(data?.tasks)) {
        if (data.tasks.some((entry) => entry.id === focusedId)) {
          if (employeeFocusedTask.value?.id === focusedId) employeeFocusedTask.value = null;
        } else if (employeeTaskFocus.value === focusedId) {
          const fetchEpoch = employeeLoadEpoch;
          void api(`/employees/${encodeURIComponent(id)}/tasks/${encodeURIComponent(focusedId)}`)
            .then((freshTask) => {
              if (selectedEmployee.value === id && employeeTaskFocus.value === focusedId && fetchEpoch === employeeLoadEpoch) {
                employeeFocusedTask.value = freshTask?.id === focusedId ? freshTask : null;
              }
            })
            .catch((err) => {
              if (selectedEmployee.value === id && employeeTaskFocus.value === focusedId && (err?.status === 403 || err?.status === 404)) {
                employeeFocusedTask.value = null;
                employeeTaskFocus.value = "";
              }
            });
        }
      }
    }
  })();
  const tracked = run.finally(() => {
    if (employeeInFlightPromise === tracked) {
      employeeInFlightPromise = null;
      employeeInFlightKey = "";
      employeeInFlightEpoch = 0;
    }
  });
  employeeInFlightKey = dedupKey;
  employeeInFlightPromise = tracked;
  employeeInFlightEpoch = epoch;
  return tracked;
}

function employeeApi(path, method = "GET", data) {
  if (!selectedEmployee.value) throw Error("请先创建一位热心市民");
  return api(path.replace(/^\/employee(?=\/|$)/, `/employees/${selectedEmployee.value}`), method, data);
}
// Each live browser instance keeps the authorization it mounted with.
const employeeBrowserApi = computed(() => {
  const bot=selectedEmployee.value, viewer=user.value?.id, epoch=employeeChatEpoch.value;
  return (path, method = "GET", data) => {
    if(!bot || selectedEmployee.value!==bot || employee.value.id!==bot || user.value?.id!==viewer ||
       employeeChatEpoch.value!==epoch || employeeTab.value!=="browser" || !employeeWorkspaceActive.value ||
       employee.value.readOnly || !(employee.value.canManage || employee.value.canAccessBrowser))
      throw Error("浏览器会话已切换");
    return api(path.replace(/^\/chrome/, `/employees/${bot}/chrome`), method, data);
  };
});
async function chooseEmployee(id, taskId = "") {
  const changed = selectedEmployee.value !== id;
  selectedEmployee.value = id;
  prepareEmployee(id);
  if (changed) {
    if (typeof employeeFinishedLimit !== "undefined") employeeFinishedLimit.value = 50;
    if (typeof employeeIncludeAllTasks !== "undefined") employeeIncludeAllTasks.value = false;
    if (typeof loadingMoreHistory !== "undefined") loadingMoreHistory.value = false;
    if (typeof employeeFocusedTask !== "undefined") employeeFocusedTask.value = null;
    if (typeof employeeScheduleEditTaskId !== "undefined") employeeScheduleEditTaskId.value = "";
  }
  employeeSession.value = "";
  employeeEvent.value = null;
  employeeTab.value = taskId ? "tasks" : employee.value.readOnly ? "intent" : "chat";
  if (changed && typeof resetEmployeeVisitedTabs === "function") resetEmployeeVisitedTabs(employeeTab.value);
  const task = taskId && employee.value.tasks?.find((entry) => entry.id === taskId);
  employeeTaskFilter.value = !task ? "active" : ended(task.status) ? "history" : ["waiting", "approval"].includes(task.status) ? "attention" : ["running", "recovering"].includes(task.status) ? "active" : "waiting";
  employeeTaskFocus.value = taskId;
  memoryID.value = "";
  taskText.value = "";
  employeeError.value = "";
  creatingEmployee.value = false;
  view.value = "employee";
  closeNavigation();
  await refreshEmployee(false, { skipList: employees.value.some((entry) => entry.id === id) });
}
async function createEmployee() {
  if (employeeSaving.value) return;
  employeeSaving.value = true;
  employeeError.value = "";
  try {
    const created = await api("/employees", "POST", { name: newEmployeeName.value, instructionItems: newEmployeeInstruction.value, cwd: project.value });
    newEmployeeName.value = "";
    newEmployeeInstruction.value = [];
    summonedEmployee.value = created;
    background(bootstrapSoon());
    await chooseEmployee(created.id);
  } catch (err) {
    if (err?.aborted) return;
    if (err?.status === 403 || err?.status === 409) {
      const snap = err?.data?.botCreation || err?.data?.snapshot;
      if (snap && typeof snap === "object") botCreation.value = snap;
      else background(bootstrapSoon());
    }
    employeeError.value = err?.message || "创建热心市民失败";
    error.value = employeeError.value;
  } finally { employeeSaving.value = false; }
}
function onEmployeeCopied(res) {
  const copiedToSelf = Boolean(res?.employee?.ownerId && res.employee.ownerId === user.value?.id);
  if (copiedToSelf) {
    background(Promise.all([refreshEmployeeListSoon(), bootstrapSoon()]));
    toast(`已将「${res.employee.name}」克隆到你的热心市民列表`);
  } else if (res?.employee?.targetUsername) {
    background(bootstrapSoon());
    toast(`已将「${res.employee.name}」复制给 ${res.employee.targetUsername}`);
  }
}
function onSettingsSaved(nextConfig) {
  config.value = nextConfig;
  modelsLoaded = false;
  if (isAdmin.value || canExecute.value) background(loadModels(true));
}
function onTokenBudgetUpdated(nextBudget) {
  tokenBudget.value = nextBudget || null;
}
function finishSummon(openSettings = false) {
  const targetId = summonedEmployee.value?.id;
  summonedEmployee.value = null;
  if (openSettings && targetId && selectedEmployee.value === targetId && employee.value.canManage) {
    employeeTab.value = "settings";
  }
}
async function deleteEmployee() {
  if (employeeDeleting.value || !employee.value.id) return;
  const id = employee.value.id, name = employee.value.name, owner = user.value.id;
  const cantRecreate = ["policy_denied", "user_denied", "viewer"].includes(botCreation.value?.reason || "");
  const extraWarn = cantRecreate ? "\n\n注意：当前账号暂无新建热心市民权限，删除后如需新增需联系管理员。" : "";
  if (!confirm(`永久删除「${name}」？\n\n将彻底清理这位热心市民的定时任务、任务、会话、记忆、技能/MCP，以及「设置 → 密码本」里仅授权给这位热心市民的条目；历史 Token 统计记录会保留。项目文件不会删除；已提交的外部作业不会自动取消。此操作不可撤销。${extraWarn}`)) return;
  employeeDeleting.value = true;
  try {
    await api(`/employees/${id}/delete?confirmed=true`, "POST", {});
    employeeLoadVersion++;
    void clearChatCache(owner, id);
    delete employeeComposers.value[id];
    if (selectedEmployee.value === id) {
      selectedEmployee.value = "";
      employee.value = { tasks: [], memories: [], runs: [] };
      employeeSession.value = "";
      employeeTab.value = "chat";
    }
    await loadEmployee();
    background(bootstrapSoon());
    toast(`已删除「${name}」`);
  } catch (error) { employeeError.value = error.message; }
  finally { employeeDeleting.value = false; }
}
const EMPLOYEE_RESETS = {
  chat: { path: "chat/clear", ask: (name) => `清空「${name}」的全部聊天记录？\n\n对话消息将永久删除，任务和记忆不受影响。此操作不可撤销。`, done: (name) => `已清空「${name}」的聊天记录` },
  all: { path: "reset", ask: (name) => `重置「${name}」？\n\n将停止正在进行的对话和任务，并永久删除：全部聊天记录、所有任务记录及其执行会话、任务交付与进度。\n\n保留：记忆、工作原则、热心市民设置、密码本和浏览器登录。已提交的外部作业不会自动撤销。此操作不可撤销。`, done: (name) => `已重置「${name}」` },
};
/** 清空聊天 (scope chat) and 重置热心市民 (scope all) share one flow: confirm, call, drop this employee's cached chat. */
async function resetEmployee(scope) {
  if (employeeResetting.value || employeeDeleting.value || !employee.value.id) return;
  const id = employee.value.id, name = employee.value.name, owner = user.value.id, reset = EMPLOYEE_RESETS[scope];
  if (!confirm(reset.ask(name))) return;
  employeeResetting.value = scope;
  try {
    await api(`/employees/${id}/${reset.path}?confirmed=true`, "POST", {});
    await clearChatCache(owner, id);
    employeeChatVersion.value++;
    if (scope === "all") {
      employeeSessionVersion.value++;
      employeeScheduleVersion.value++;
    }
    employeeEvent.value = null;
    if (scope === "all") await loadEmployee();
    toast(reset.done(name));
  } catch (error) { employeeError.value = error.message; }
  finally { employeeResetting.value = ""; }
}
async function employeeTaskAction(task, action, text) {
  if (action === "remove" && !confirm("永久删除此任务记录？")) return false;
  if (action === "redispatch" && !confirm("重新派发为新任务？此前外部操作不会回滚。")) return false;
  if (action === "seal" && !confirm("封存此任务？封存后不能再恢复、续做或重新派发，只能查看或删除。")) return false;
  const payload = {
    id: task.id,
    action: action === "reject" ? "approve" : action,
    ...(action === "approve" || action === "reject" ? { approved: action === "approve" } : {}),
    ...(action === "answer" && (text?.assistChoice || text?.expectedPrompt !== undefined) ? { text: text.text, assistChoice: text.assistChoice, expectedPrompt: text.expectedPrompt } : action === "annotate" ? { review: text } : text ? { text } : {}),
    ...(action === "redispatch" ? { confirmed: true } : {}),
    ...(action === "seal" ? { manual: true } : {}),
  };
  if (action === "annotate") {
    const result = await control(payload, { fresh: true });
    if (!result) throw new Error(error.value || "批注未提交，请重试。");
    return result;
  }
  const ok = await attempt(async () => {
    const res = await control(payload, action === "stop" ? { forceReplace: false, skipList: true, fresh: true } : { fresh: true });
    return res !== false;
  });
  return ok === true;
}
async function handoffTask(task, clientId) {
  const owner = selectedEmployee.value;
  return attempt(async () => {
    await api(`/employees/${encodeURIComponent(owner)}/tasks/${encodeURIComponent(task.id)}/handoff`, "POST", { action: "to-local", clientId });
    if (selectedEmployee.value === owner) { await loadEmployee(); toast("任务已交到所选客户端；已停止的任务可点击重新执行"); }
    return true;
  });
}
function quoteTaskInChat({ task, intent, annotated }) {
  const id = selectedEmployee.value;
  if (!id || !task?.id) return;
  prepareEmployee(id);
  if (narrow.value || annotated || (continuousChat.value && task.continuousDelivery === true)) {
    // The task topic has its own draft. Display the main composer receiving this reference.
    setChatTopic("");
    }
  const composer = employeeComposers.value[id];
  const current = composer.taskRefs || [];
  composer.taskRefs = [
    ...current.filter((item) => item.id !== task.id),
    { id: task.id, title: task.text || task.id, status: task.status, chainId: task.chainId, chainSeq: task.chainSeq, ...(intent ? { intent } : {}) },
  ].slice(-5);
  composer.focusTick = (composer.focusTick || 0) + 1;
  employeeTab.value = "chat";
}
async function openEmployeeTask(id,meta,stillCurrent=()=>true) {
  if(!stillCurrent())return;
  const owner = selectedEmployee.value, fromView = view.value, fromTab = employeeTab.value, fromFocus = employeeTaskFocus.value;
  let task = employee.value.tasks?.find((entry) => entry.id === id);
  let fetchedSingle = false;
  if (!task) {
    if (typeof api === "function" && owner) {
      try {
        const one = await api(`/employees/${encodeURIComponent(owner)}/tasks/${encodeURIComponent(id)}`);
        if (!stillCurrent() || selectedEmployee.value !== owner || view.value !== fromView || employeeTab.value !== fromTab || employeeTaskFocus.value !== fromFocus) return;
        if (one && one.id === id) {
          task = one;
          fetchedSingle = true;
        }
      } catch {}
    }
    if (!task) {
      if(!stillCurrent())return;
      await refreshEmployee(false, { skipList: true });
      if (!stillCurrent() || selectedEmployee.value !== owner || view.value !== fromView || employeeTab.value !== fromTab || employeeTaskFocus.value !== fromFocus) return;
      task = employee.value.tasks?.find((entry) => entry.id === id);
      if (!task && employee.value.hasMoreFinishedTasks && typeof employeeIncludeAllTasks !== "undefined" && !employeeIncludeAllTasks.value) {
        employeeIncludeAllTasks.value = true;
        await refreshEmployee(false, { skipList: true });
        if (!stillCurrent() || selectedEmployee.value !== owner || view.value !== fromView || employeeTab.value !== fromTab || employeeTaskFocus.value !== fromFocus) return;
        task = employee.value.tasks?.find((entry) => entry.id === id);
      }
    }
  }
  if(!stillCurrent())return;
  if (!task) {
    if (employeeTaskFocus.value === id) employeeTaskFocus.value = "";
    if (typeof employeeFocusedTask !== "undefined" && employeeFocusedTask.value?.id === id) employeeFocusedTask.value = null;
    toast("这条任务记录已不存在");
    return;
  }
  if (typeof employeeFocusedTask !== "undefined") employeeFocusedTask.value = fetchedSingle ? task : null;
  employeeTaskFilter.value = ended(task.status) ? "history" : ["waiting", "approval"].includes(task.status) ? "attention" : ["running", "recovering"].includes(task.status) ? "active" : "waiting";
  if(fromTab!== "tasks")employeeTaskReturn.value={employee:owner,tab:fromTab};
  employeeTaskArtifactFocus.value=meta?.view==="artifacts"?{...meta,taskId:id,tick:++chatArtifactFocusSeq}:null;
  employeeTaskFocus.value = id;
  employeeTab.value = "tasks";
}
function openMatterArtifacts(matter){
  if(!selectedEmployee.value||!matter?.id||!matter?.anchor)return;
  employeeArtifactFocus.value={id:matter.id,anchor:matter.anchor,title:matter.title};
  employeeTab.value="artifacts";
}
function openArtifactMatter(matter){
  if(!selectedEmployee.value||!matter?.anchor)return;
  employeeIntentAnchor.value=matter.anchor;
  employeeMatterLocation.value={employee:selectedEmployee.value,anchor:matter.anchor};
  employeeTab.value="intent";
}
function selectEmployeeTask(id) {
  if (!id && employeeTab.value === "tasks") {
    const returning=employeeTaskReturn.value;
    if(returning?.employee===selectedEmployee.value&&employeeTabs.value.some(([tab])=>tab===returning.tab)){
      employeeTab.value=returning.tab;
    }else{
      employeeIntentAnchor.value = employeeTaskFocus.value || employeeIntentAnchor.value;
      employeeTab.value = "intent";
    }
    employeeTaskReturn.value=null;
  }
  if(employeeTaskArtifactFocus.value?.taskId!==id)employeeTaskArtifactFocus.value=null;
  employeeTaskFocus.value = id || "";
  if (!id) {
    if (typeof employeeFocusedTask !== "undefined") employeeFocusedTask.value = null;
    return;
  }
  const existing = employee.value.tasks?.find((entry) => entry.id === id);
  if (existing) {
    if (typeof employeeFocusedTask !== "undefined") employeeFocusedTask.value = null;
    return;
  }
  if (typeof employeeFocusedTask !== "undefined" && employeeFocusedTask.value?.id === id) return;
  const owner = selectedEmployee.value;
  if (!owner || typeof api !== "function") return;
  void api(`/employees/${encodeURIComponent(owner)}/tasks/${encodeURIComponent(id)}`)
    .then((one) => {
      if (selectedEmployee.value !== owner || employeeTaskFocus.value !== id) return;
      if (one?.id === id) {
        if (typeof employeeFocusedTask !== "undefined") employeeFocusedTask.value = one;
      } else {
        employeeTaskFocus.value = "";
        if (typeof employeeFocusedTask !== "undefined") employeeFocusedTask.value = null;
        toast("这条任务记录已不存在");
      }
    })
    .catch(() => {
      if (selectedEmployee.value === owner && employeeTaskFocus.value === id) {
        employeeTaskFocus.value = "";
        if (typeof employeeFocusedTask !== "undefined") employeeFocusedTask.value = null;
        toast("这条任务记录已不存在");
      }
    });
}
function editEmployeeSchedule(templateTaskId) {
  if (!templateTaskId) return;
  if (typeof employeeScheduleEditTaskId !== "undefined") employeeScheduleEditTaskId.value = templateTaskId;
  employeeTab.value = "schedule";
}
function onEmployeeScheduleChanged(payload) {
  if (typeof employeeScheduleVersion !== "undefined") employeeScheduleVersion.value++;
  if (payload?.action === "pause") toast("定时会话已暂停");
  else if (payload?.action === "enable") toast("定时会话已重新启用");
  else if (payload?.action === "run_now") toast("已触发立即执行");
  else if (payload?.action === "delete") {
    if (employeeTaskFocus.value === payload.taskId) {
      employeeTaskFocus.value = "";
      if (typeof employeeFocusedTask !== "undefined") employeeFocusedTask.value = null;
    }
    toast("定时会话已删除");
  }
  void refreshEmployee(false, { skipList: true });
}
/** A task link in a group chat: open it on the (own) employee that runs it. */
async function openEmployeeTaskOf({ employeeId, taskId }) {
  if (!employees.value.some((entry) => entry.id === employeeId)) { toast("你没有权限查看这位热心市民"); return; }
  if (selectedEmployee.value !== employeeId || view.value !== "employee") {
    await chooseEmployee(employeeId, taskId);
    if (view.value !== "employee" || employeeTab.value !== "tasks" || employeeTaskFocus.value !== taskId) return;
  }
  if (selectedEmployee.value === employeeId) await openEmployeeTask(taskId);
}
function openGroupEmployee(id) {
  if (employees.value.some((entry) => entry.id === id)) void chooseEmployee(id);
}
async function employeeTabChanged(id) {
  if(id==="artifacts")employeeArtifactFocus.value=null;
  if(id!=="tasks"){employeeTaskArtifactFocus.value=null;employeeTaskReturn.value=null;}
  employeeTab.value = id;
  if (id === "tasks" && !employeeTaskFocus.value) {
    const current = employeeTaskFilter.value;
    const empty =
      (current === "active" && !runningTasks.value.length) ||
      (current === "attention" && !attentionTasks.value.length) ||
      (current === "waiting" && !waitingTasks.value.length);
    if (empty) employeeTaskFilter.value = defaultTaskFilter();
  }
}
async function chooseEmployeeTasks(id) {
  const changed = selectedEmployee.value !== id;
  selectedEmployee.value = id;
  prepareEmployee(id);
  if (changed) {
    employeeFinishedLimit.value = 50;
    employeeIncludeAllTasks.value = false;
    loadingMoreHistory.value = false;
  }
  employeeSession.value = "";
  employeeEvent.value = null;
  employeeTab.value = "intent";
  employeeTaskFilter.value = "attention";
  employeeTaskFocus.value = "";
  memoryID.value = "";
  taskText.value = "";
  employeeError.value = "";
  creatingEmployee.value = false;
  view.value = "employee";
  closeNavigation();
  if (changed) resetEmployeeVisitedTabs("intent");
  await refreshEmployee(false, { skipList: employees.value.some((entry) => entry.id === id) });
}
async function loadMoreEmployeeHistory() {
  if (loadingMoreHistory.value || !selectedEmployee.value) return;
  loadingMoreHistory.value = true;
  try {
    const total = Number(employee.value.totalFinishedTasks) || 0;
    const nextLimit = employeeFinishedLimit.value + 100;
    if (nextLimit >= 500 || (total > 0 && nextLimit >= total)) {
      employeeIncludeAllTasks.value = true;
    } else {
      employeeFinishedLimit.value = nextLimit;
    }
    await loadEmployee(true, false, { skipList: true });
  } catch (e) {
    if (!e?.aborted && !e?.network) employeeError.value = e.message;
  } finally {
    loadingMoreHistory.value = false;
  }
}
async function openAssistBrowser(payload) {
  const targetEmployee = payload?.employeeId || selectedEmployee.value;
  if (!targetEmployee) return;
  if (targetEmployee !== selectedEmployee.value || view.value !== "employee") {
    if (!employees.value.some((entry) => entry.id === targetEmployee)) {
      toast("你没有权限查看这位热心市民的浏览器");
      return;
    }
    await chooseEmployee(targetEmployee);
    if (selectedEmployee.value !== targetEmployee) return;
  }
  if (!employee.value.canManage && !employee.value.canAccessBrowser) {
    toast("你没有权限查看这位热心市民的浏览器");
    return;
  }
  browserAssistTarget.value = {
    employeeId: targetEmployee,
    taskId: payload?.taskId || "",
    taskTitle: payload?.taskTitle || "",
    tabTag: payload?.tabTag || "",
    url: payload?.url || "",
    title: payload?.title || "",
    kind: payload?.kind || "browser_action",
    seq: ++browserAssistSeq,
  };
  employeeSession.value = "";
  view.value = "employee";
  employeeTab.value = "browser";
}
function returnFromBrowserAssist(taskId) {
  browserAssistTarget.value = null;
  if (taskId) void openEmployeeTask(taskId);
}
async function completeAssistFromBrowser({ taskId, reply }) {
  if (!taskId) return;
  let task = employee.value.tasks?.find((entry) => entry.id === taskId);
  if (!task) {
    await refreshEmployee();
    task = employee.value.tasks?.find((entry) => entry.id === taskId);
  }
  if (!task) {
    browserAssistTarget.value = null;
    toast("这条任务记录已不存在");
    return;
  }
  const ok = await employeeTaskAction(task, "answer", reply);
  if (ok) {
    browserAssistTarget.value = null;
    await openEmployeeTask(taskId);
  }
}
function openControl(area) {
  if (["account", "workspace", "resources", "usage"].includes(area)) { view.value = area; return; }
  if (area === "tutorial") return openAssistSettings("principles");
  const tab = { bot: "settings", privatePrinciples: "settings", skills: "capabilities", mcp: "capabilities",
    schedule: "schedule", sharing: "sharing", memories: "memories", browser: "browser", tasks: "tasks", experience: "experience" }[area];
  if (tab && employeeTabs.value.some(([id]) => id === tab)) return employeeTabChanged(tab);
  const sub = { principles: "principles", scenes: "scenes", scheduler: "scheduler", budget: "token-budget",
    triggers: "triggers", externalMcp: "external-mcp", vault: "vault", providers: "providers" }[area];
  if (sub) return openAssistSettings(sub);
  toast("当前没有此项设置权限");
}
function openAssistSettings(sub) {
  if (sub === "scenes" && !isAdmin.value && !canExecute.value) {
    toast("只读账号无法配置场景模型");
    return;
  }
  if (sub === "token-budget" && !isAdmin.value) {
    toast("仅管理员可管理预算与熔断设置");
    return;
  }
  view.value = "settings";
  setPageTab(sub);
}
function onCredentialSubmitted(res) {
  toast(
    res?.mode === "skip"
      ? "已跳过凭据录入，正在继续任务"
      : res?.mode === "existing"
        ? `已选用密码本凭据「${res.name || ""}」，正在继续任务`
        : `凭据「${res?.name || ""}」已加密存入你的密码本，正在继续任务`,
  );
  void refreshEmployee(false, { skipList: true });
}
function openEmployee(session = "") {
  employeeSession.value = session;
  view.value = "employee";
  closeNavigation();
  if (!session) void refreshEmployee(false, { skipList: employees.value.some((entry) => entry.id === selectedEmployee.value) });
}
async function refreshEmployee(passive = false, opts = {}) {
  try {
    await loadEmployee(passive, false, opts);
  } catch (e) {
    if (!e.network && !e.aborted) employeeError.value = e.message;
  }
}
const EMPLOYEE_REFRESH_THROTTLE_MS = 600;
let employeeRefreshPending = false;
let employeeRefreshSkipList = true;
let employeeRefreshLastAt = 0;
function flushQueuedEmployeeRefresh() {
  if (!employeeRefreshPending || document.hidden || !authenticated.value) return;
  employeeRefreshPending = false;
  const skipList = employeeRefreshSkipList;
  employeeRefreshSkipList = true;
  employeeRefreshLastAt = Date.now();
  if (view.value === "employee" && !employeeSession.value) {
    void refreshEmployee(true, { skipList });
  }
}
function queueEmployeeRefresh(opts = {}) {
  if (view.value !== "employee" || employeeSession.value) return;
  employeeRefreshSkipList = employeeRefreshSkipList && (opts?.skipList !== false);
  if (typeof document !== "undefined" && document.hidden) {
    employeeRefreshPending = true;
    return;
  }
  if (employeeRefreshTimer) return;
  const elapsed = Date.now() - employeeRefreshLastAt;
  const delay = Math.max(500, EMPLOYEE_REFRESH_THROTTLE_MS - elapsed);
  employeeRefreshTimer = setTimeout(() => {
    employeeRefreshTimer = undefined;
    if (typeof document !== "undefined" && document.hidden) {
      employeeRefreshPending = true;
      return;
    }
    const skipList = employeeRefreshSkipList;
    employeeRefreshSkipList = true;
    employeeRefreshPending = false;
    employeeRefreshLastAt = Date.now();
    if (view.value === "employee" && !employeeSession.value) {
      void refreshEmployee(true, { skipList });
    }
  }, delay);
}
function onEmployeeRefreshVisibility() {
  if (!document.hidden) flushQueuedEmployeeRefresh();
}
onMounted(() => document.addEventListener("visibilitychange", onEmployeeRefreshVisibility));
onBeforeUnmount(() => document.removeEventListener("visibilitychange", onEmployeeRefreshVisibility));
async function employeeAction(data) {
  const result = await employeeApi("/employee", "POST", data);
  await loadEmployee(false, false, { skipList: true, fresh: true });
  return result;
}
async function control(data, opts = {}) {
  const isStop = data?.action === "stop";
  let result;
  try {
    result = await employeeApi("/employee/control", "POST", data);
  } catch (e) {
    if (e?.aborted) return false;
    error.value = e?.message || (isStop ? "停止任务失败，请稍后重试" : "操作失败，请稍后重试");
    return false;
  }
  employeeLoadEpoch++;
  if (data?.action === "remove") {
    if (typeof employeeFocusedTask !== "undefined" && employeeFocusedTask.value?.id === data.id) {
      employeeFocusedTask.value = null;
    }
    if (employeeTaskFocus.value === data.id) employeeTaskFocus.value = "";
  }
  const loadOpts = {
    skipList: isStop ? (opts.skipList !== false) : (opts.skipList === true),
    fresh: true,
  };
  try {
    await loadEmployee(false, opts.forceReplace === true, loadOpts);
  } catch (e) {
    if (!e?.aborted && !e?.network) error.value = e?.message || "刷新任务状态失败";
  }
  if (isStop) {
    toast(stopTaskFeedbackMessage(result));
  }
  return result ?? true;
}
async function saveMemory(data) {
  return attempt(async () => {
    await employeeAction({ action: "memory_propose", source: "ui", ...data });
    return true;
  });
}
function forgetMemory(m) {
  return attempt(() => employeeAction({ action: "memory_forget", id: m.id }));
}
function resolveMemory(data) {
  return attempt(() => employeeAction({ action: "memory_resolve", ...data }));
}
function pinMemory(m, pinned = true) {
  return attempt(() => employeeAction({ action: "memory_pin", id: m.id, pinned }));
}
/** Ranked server-side (relevance + usefulness + scope/scene); does not refetch the whole employee. */
function memorySearch(data) {
  return attempt(() => employeeApi("/employee", "POST", { action: "memory_search", ...data }));
}
async function saveEmployeeSettings(payload) {
  if (employeeSaving.value) return;
  employeeSaving.value = true;
  const nextName = payload && typeof payload === "object" && "name" in payload ? payload.name : employee.value.name;
  try { await attempt(async () => {
    const ok = await control({
      action: "settings",
      name: nextName,
      ...(payload?.instructionItems && { instructionItems: payload.instructionItems, expectedInstructionItems: payload.expectedInstructionItems }),
      ...(typeof payload?.experimentalAlignment === "boolean" ? { experimentalAlignment: payload.experimentalAlignment } : {}),
    }, { forceReplace: true });
    if (ok !== false) toast("热心市民的设置已保存");
  }); } finally { employeeSaving.value = false; }
}
function patchEmployeeGroupsMeta(id, patch) {
  if (!id || !patch || !groups.value.length) return;
  const hasName = typeof patch.name === "string" && patch.name.length > 0;
  const hasAvatar = typeof patch.avatar === "string";
  if (!hasName && !hasAvatar) return;
  const wrap = typeof shallowReactive === "function" ? shallowReactive : (row) => row;
  let groupsTouched = false;
  const nextGroups = groups.value.map((g) => {
    if (!Array.isArray(g.employees) || !g.employees.some((e) => e.id === id)) return g;
    let empTouched = false;
    const nextEmps = g.employees.map((e) => {
      if (e.id !== id) return e;
      const nextName = hasName ? patch.name : e.name;
      const nextAvatar = hasAvatar ? patch.avatar : (e.avatar || "");
      if (nextName === e.name && nextAvatar === (e.avatar || "")) return e;
      empTouched = true;
      return { ...e, ...(hasName ? { name: nextName } : {}), ...(hasAvatar ? { avatar: nextAvatar } : {}) };
    });
    if (!empTouched) return g;
    groupsTouched = true;
    return wrap({ ...g, employees: nextEmps });
  });
  if (groupsTouched) {
    groups.value = nextGroups;
    if (selectedGroup.value) groupRevision.value++;
  }
}
function patchEmployeeMetaInLists(id, patch) {
  if (!id || !patch) return;
  const hasName = typeof patch.name === "string" && patch.name.length > 0;
  const hasAvatar = typeof patch.avatar === "string";
  if (!hasName && !hasAvatar) return;
  const wrap = typeof shallowReactive === "function" ? shallowReactive : (row) => row;
  const idx = employees.value.findIndex((e) => e.id === id);
  if (idx >= 0) {
    const entry = employees.value[idx];
    const nextName = hasName ? patch.name : entry.name;
    const nextAvatar = hasAvatar ? patch.avatar : (entry.avatar || "");
    if (nextName !== entry.name || nextAvatar !== (entry.avatar || "")) {
      const nextList = employees.value.slice();
      nextList[idx] = wrap({
        ...entry,
        ...(hasName ? { name: nextName } : {}),
        ...(hasAvatar ? { avatar: nextAvatar } : {}),
      });
      employees.value = nextList;
    }
  }
  patchEmployeeGroupsMeta(id, patch);
}
function onEmployeeAvatarChanged(payload) {
  const id = payload?.employeeId;
  if (!id || typeof payload?.avatar !== "string") return;
  if (employee.value?.id === id) {
    employee.value.avatar = payload.avatar;
  }
  patchEmployeeMetaInLists(id, { avatar: payload.avatar });
}
function onUserAvatarChanged(nextAvatar) {
  if (!user.value) return;
  const avatar = typeof nextAvatar === "string" ? nextAvatar : "";
  const uid = user.value.id;
  if ((user.value.avatar || "") !== avatar) {
    user.value = { ...user.value, avatar };
  }
  if (uid && groups.value.length) {
    const wrap = typeof shallowReactive === "function" ? shallowReactive : (row) => row;
    let touched = false;
    const nextGroups = groups.value.map((g) => {
      if (!Array.isArray(g.users) || !g.users.some((u) => u.id === uid)) return g;
      let userTouched = false;
      const nextUsers = g.users.map((u) => {
        if (u.id !== uid || (u.avatar || "") === avatar) return u;
        userTouched = true;
        return { ...u, avatar };
      });
      if (!userTouched) return g;
      touched = true;
      return wrap({ ...g, users: nextUsers });
    });
    if (touched) {
      groups.value = nextGroups;
      if (selectedGroup.value) groupRevision.value++;
    }
  }
}
function applySharedSettings(id, changes) {
  if (id !== employee.value.id || !(employee.value.canEditSettings || employee.value.canEditPrinciples)) return;
  Object.assign(employee.value, changes);
  if (changes.name || typeof changes.avatar === "string") {
    patchEmployeeMetaInLists(id, { name: changes.name, avatar: changes.avatar });
  }
  if ("sleeping" in changes) syncEmployeeSleepToList(id);
}
async function leaveEmployeeShare(id = employee.value.id, name = employee.value.name) {
  if (employeeLeaving.value || !id || id !== selectedEmployee.value || employee.value.mine !== false) return;
  const label = name || "这位热心市民";
  if (!confirm(`确定要退回「${label}」的共享吗？\n\n退回后，你将无法再访问这位热心市民，需要原主人重新共享才能恢复访问。\n此操作不会删除热心市民，也不会影响其他成员。`)) return;
  const viewerId = user.value?.id;
  if (!viewerId) return;
  employeeLeaving.value = true;
  try {
    await api(`/employees/${encodeURIComponent(id)}/sharing`, "POST", { userId: viewerId, access: "revoked" });
  } catch (error) {
    employeeError.value = error.message;
    employeeLeaving.value = false;
    return;
  }
  try {
    if (user.value?.id !== viewerId) return;
    employeeLoadVersion++;
    void clearChatCache(viewerId, id);
    delete employeeComposers.value[id];
    employees.value = employees.value.filter((entry) => entry.id !== id);
    if (selectedEmployee.value === id) {
      selectedEmployee.value = "";
      employee.value = { tasks: [], memories: [], runs: [] };
      employeeSession.value = "";
      employeeTab.value = "chat";
      employeeTaskFocus.value = "";
    }
    toast(`已退回「${label}」的共享`);
    await loadEmployee(false, false, { fresh: true });
  } catch (error) {
    employeeError.value = error.message;
  } finally {
    employeeLeaving.value = false;
  }
}
function syncEmployeeSleepToList(id) {
  const idx = employees.value.findIndex((e) => e.id === id);
  if (idx < 0) return;
  const nextList = employees.value.slice();
  nextList[idx] = shallowReactive({
    ...nextList[idx],
    sleeping: !!employee.value.sleeping,
    sleepSchedule: employee.value.sleepSchedule,
    sleepSource: employee.value.sleepSource,
    sleepWakeUntil: employee.value.sleepWakeUntil,
  });
  employees.value = nextList;
}
async function toggleEmployeeRsi(next) {
  const id = employee.value.id;
  if (!id || id !== selectedEmployee.value || !employee.value.canManage || employeeRsiSaving.value) return;
  employeeRsiSaving.value = true;
  try {
    const saved = await control({ action: "settings", rsiEnabled: next }, { skipList: true });
    if (!saved || id !== selectedEmployee.value || id !== employee.value.id || !employee.value.canManage) return;
    if (saved.rsiEnabled !== next) {
      error.value = "未能确认 RSI 模式状态，请刷新后重试";
      return;
    }
    employee.value.rsiEnabled = saved.rsiEnabled;
    toast(next ? "已开启 RSI 模式" : "已关闭 RSI 模式");
  } finally {
    employeeRsiSaving.value = false;
  }
}
async function toggleEmployeeSleep(next) {
  if (employeeSleepSaving.value || employeeSleepScheduleSaving.value || employeeDeleting.value || !employee.value.id) return;
  const id = employee.value.id;
  employeeSleepSaving.value = true;
  try { await attempt(async () => {
    const ok = await control({ action: "settings", sleeping: !!next }, { forceReplace: true, skipList: true });
    if (ok === false) return;
    syncEmployeeSleepToList(id);
    if (next) {
      toast("已开启睡眠模式，所有功能已暂停");
    } else if (Number(employee.value.sleepWakeUntil) > Date.now()) {
      toast("已叫醒热心市民，本时段内不再自动休眠");
    } else {
      toast("已叫醒热心市民");
    }
  }); } finally { employeeSleepSaving.value = false; }
}
async function saveEmployeeSleepSchedule(sleepSchedule) {
  if (employeeSleepScheduleSaving.value || employeeSleepSaving.value || employeeDeleting.value || !employee.value.id) return;
  const id = employee.value.id;
  const wasSleeping = !!employee.value.sleeping;
  employeeSleepScheduleSaving.value = true;
  try { await attempt(async () => {
    const ok = await control({ action: "settings", sleepSchedule }, { forceReplace: true, skipList: true });
    if (ok === false) return;
    syncEmployeeSleepToList(id);
    if (!wasSleeping && employee.value.sleeping) {
      toast("已保存睡眠时段，热心市民已自动进入睡眠");
    } else if (wasSleeping && !employee.value.sleeping) {
      toast("已保存睡眠时段，热心市民已自动唤醒");
    } else if (!sleepSchedule?.enabled) {
      toast("已关闭定时睡眠");
    } else {
      toast("已保存睡眠时段");
    }
  }); } finally { employeeSleepScheduleSaving.value = false; }
}

function openPaletteTask({ taskId, employeeId, groupId }) {
  if (!taskId) return;
  if (groupId && employeeId) {
    openGroup(groupId, { employeeId, taskId });
    return;
  }
  if (employeeId) {
    void openEmployeeTaskOf({ employeeId, taskId });
    return;
  }
  void openEmployeeTask(taskId);
}
function navigateFromPalette(pageId) {
  if (!pageId) return;
  if (pageId === "create-employee") {
    if (canCreateBot.value) {
      creatingEmployee.value = true;
      openEmployee();
    } else {
      toast(botCreateBlockedInfo.value.title);
    }
    return;
  }
  if (pageId === "create-group") {
    if (user.value?.role !== "viewer") openGroup("");
    return;
  }
  if (ADMIN_PAGES.includes(pageId) && !isAdmin.value) return;
  view.value = pageId;
}
function onGlobalShortcut(event) {
  if (!authenticated.value || clientAuthorization.value || showOnboarding.value) return;
  if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && String(event.key).toLowerCase() === "k") {
    event.preventDefault();
    event.stopPropagation();
    paletteOpen.value = !paletteOpen.value;
    return;
  }
}
function onGlobalEscape(event) {
  if (event.defaultPrevented || event.key !== "Escape") return;
  if (!authenticated.value || paletteOpen.value || navigationOpen.value) return;
  if (typeof document !== "undefined" && document.querySelector(".vega-lightbox")) return;
  if (takeoverRequests.value.length) {
    event.preventDefault();
    resolveTakeover(takeoverRequests.value[0], false);
  }
}
onMounted(() => {
  window.addEventListener("keydown", onGlobalShortcut, true);
  window.addEventListener("keydown", onGlobalEscape);
});

onBeforeUnmount(() => {
  closed = true;
  eventGeneration++;
  window.removeEventListener("keydown", onGlobalShortcut, true);
  window.removeEventListener("keydown", onGlobalEscape);
  sessionFetchController?.abort();
  employeeFetchController?.abort();
  clearTimeout(noticeTimer);
  clearTimeout(errorTimer);
  clearTimeout(employeeErrorTimer);
  clearTimeout(employeeRefreshTimer);
  clearTimeout(eventReconnect);
  clearTimeout(eventsWatchdog);
  eventsSocket?.close();
});
// 路由: the address bar mirrors the open page and its tab (router.js); refresh, links and back/forward restore it.
// User navigation pushes; restoring a route and falling back from unknown or forbidden ids replace.
// Each page remembers its own tab for this visit; only a selected task is routed inside a group.

const pageTabs = ref({});
const pageKey = computed(() => view.value === "group" ? "group:" + selectedGroup.value : view.value);
const pageSub = computed(() => pageTabs.value[pageKey.value] || "");
function setPageTab(tab) { pageTabs.value = { ...pageTabs.value, [pageKey.value]: tab || "" }; }
const routePath = computed(() => user.value ? formatRoute({
  view: view.value, employee: selectedEmployee.value, creating: creatingEmployee.value, tab: employeeTab.value, task: employeeTaskFocus.value,
  matter: employeeMatterAnchor.value, session: view.value === "employee" ? employeeSession.value : current.value?.id, group: selectedGroup.value, groupTask: selectedGroupTask.value, sub: pageSub.value,
}) : "");
let routeReady = false, routing = 0, matterBackPending=false;
watch([view, pageSub, employeeTab, selectedEmployee], () => {
  if (authenticated.value && routeReady) error.value = "";
});
function syncRoute(replace) {
  if (clientAuthorization.value) return;
  const path = routePath.value;
  if (routeReady && path && path !== window.location.pathname + window.location.search) {
    const previous=parseRoute(window.location.href),next=parseRoute(path);
    const currentMatter=previous.view==="employee"&&previous.employee===next.employee&&previous.tab==="intent";
    const openingMatter=!replace&&next.view==="employee"&&next.tab==="intent"&&next.matter;
    // Returning from another tab restores the remembered matter, but it
    // must still have a real directory entry behind it. Do not jump from a
    // restored detail straight to Settings on device/browser Back.
    if(openingMatter&&!currentMatter)window.history.pushState(null,"",formatRoute({...next,matter:undefined}));
    const fromDirectory=openingMatter&&(!currentMatter||!previous.matter);
    window.history[replace ? "replaceState" : "pushState"](fromDirectory?{matterFromDirectory:next.employee}:null, "", path);
  }
}
watch(routePath, () => syncRoute(routing > 0));
function clearInvalidMatterAnchor(){
  if(employeeTab.value!=="intent")return;
  employeeMatterLocation.value={employee:selectedEmployee.value,anchor:""};
  employeeIntentAnchor.value="";
  syncRoute(true);
}
function navigateMatterAnchor(anchor) {
  if(!selectedEmployee.value||employeeTab.value!=="intent")return;
  // A page-local Back button never navigates to Settings. When the
  // preceding list entry was created by this exact UI, wait for popstate.
  if(!anchor&&window.history.state?.matterFromDirectory===selectedEmployee.value){if(!matterBackPending){matterBackPending=true;window.history.back();}return;}
  employeeMatterLocation.value={employee:selectedEmployee.value,anchor:anchor||""};
  if(!anchor)syncRoute(true);
}

function setGroupTask(task, replace = false) {
  selectedGroupTask.value = task;
  if (replace) syncRoute(true);
}
function navigateRecord(session = "") {
  if (view.value !== "group") return openEmployee(session);
  const { employeeId, taskId } = selectedGroupTask.value;
  setGroupTask({ employeeId, taskId, ...(session ? { session } : {}) });
}
function closeClientAuthorization() {
  clientAuthorization.value = "";
  window.history.replaceState(null, "", routePath.value || "/");
}
async function applyRoute(route) {
  routing++;
  try {
    if (route.view === "group" && route.group && !groups.value.some((g) => g.id === route.group)) route = { view: "employee" };
    if (ADMIN_PAGES.includes(route.view) && !isAdmin.value) route = { view: "employee" };
    // 非管理员不可访问调度设置；只读账号不可访问服务商、场景模型与触发器。
    if (route.view === "settings" && !isAllowedSettingsSub(route.sub)) route = { view: "settings" };
    if (route.view === "group") openGroup(route.group, route.groupTask);
    else if (route.view === "chat") {
      const session = route.session && sessions.value.find((s) => s.id === route.session);
      if (session) await attempt(() => selectSession(session));
      else { current.value = null; view.value = "chat"; }
    } else if (route.view !== "employee") view.value = route.view;
    else if (route.creating && canCreateBot.value) { creatingEmployee.value = true; openEmployee(); }
    else {
      const id = employees.value.some((e) => e.id === route.employee) ? route.employee : selectedEmployee.value;
      // Never attach a record URL to a default or unrelated Bot when
      // its original Bot is no longer present in this viewer's directory.
      const record = route.employee === id ? route.session : "";
      const taskId = route.session ? "" : route.task || "";
      if (id && (id !== selectedEmployee.value || creatingEmployee.value || employee.value.id !== id)) await chooseEmployee(id, taskId);
      else if (!record || view.value !== "employee" || employee.value.readOnly) { creatingEmployee.value = false; employeeSession.value = ""; employeeTaskFocus.value = taskId; employeeTab.value = taskId ? "tasks" : employee.value.readOnly ? "intent" : "chat"; view.value = "employee"; }
      if (route.session && !record) toast("这条执行记录所在的热心市民暂时不可查看。");
      if (id && selectedEmployee.value === id) {
        if (record && !employee.value.readOnly) openEmployee(record);
        else if (route.task) await openEmployeeTask(route.task);
        else if (route.tab === "tasks") employeeTab.value = "intent";
        else if (employeeTabs.value.some(([tab]) => tab === route.tab)) employeeTab.value = route.tab;
        if(route.tab==="intent" && route.employee===id){
          employeeMatterLocation.value={employee:id,anchor:route.matter||""};
          employeeIntentAnchor.value=route.matter||"";
        }

      }
    }
    setPageTab(route.sub);
  } finally {
    await nextTick();
    routing--;
  }
}
function routeChanged() {
  matterBackPending=false;
  closeNavigation();
  if (user.value && routeReady) void applyRoute(parseRoute(window.location.href));
}
// Last, once all the state it reads exists.
const unread = useUnread(
  () => ({ api, view, creatingEmployee, employeeSession, employeeTab, selectedEmployee, selectedGroup, employees, employee, groups, background }),
  { incremental: true, confirmRead: true },
);
</script>

<template>
  <div v-if="authChecking" class="auth-splash" aria-busy="true"></div>
  <main v-else-if="!authenticated" class="login">
    <aside class="login-aside" aria-hidden="true">
      <div class="login-brand">
        <span class="brand-mark">V</span>
        <span class="login-brand-text">
          <span>Vega · 织女星计划</span>
          <span v-if="BUILD_VERSION" class="login-brand-version" :title="BUILD_TITLE">{{ BUILD_VERSION }}</span>
        </span>
      </div>
      <div class="login-pitch">
        <h1>把目标交给热心市民，<br />你只处理需要决定的事。</h1>
        <ul>
          <li><Icon name="chat" />用对话交代工作，热心市民会拆分任务并持续推进。</li>
          <li><Icon name="hand" />需要审批或补充信息时，第一时间出现在你面前。</li>
          <li><Icon name="globe" />独立的浏览器与记忆，随时可以接手查看。</li>
        </ul>
      </div>
      <p class="login-foot">Vega · 织女星计划</p>
    </aside>
    <div class="login-main">
      <ThemeSwitch size="md" class="login-theme-toggle" />
      <form class="login-card" @submit.prevent="login">
        <header>
          <span class="brand-mark">V</span>
          <h2>{{ setupRequired ? "创建管理员账号" : "登录 Vega · 织女星计划" }}</h2>
          <p>{{ setupRequired ? "首次使用：用初始化令牌创建第一个管理员。" : "登录你的工作台" }}</p>
        </header>
        <label v-if="setupRequired" for="setup-token">初始化令牌<input id="setup-token" v-model="setupToken" type="password" required minlength="16" autocomplete="off" placeholder="服务端日志或 VEGA_TOKEN 中的初始化令牌" /><span class="hint">令牌只用于创建首个管理员，创建后不能替代账号登录。</span></label>
        <label for="username">用户名<input id="username" v-model="username" required minlength="3" maxlength="64" autocomplete="username" pattern="[a-zA-Z0-9][a-zA-Z0-9_.\-]{2,63}" autocapitalize="none" spellcheck="false" placeholder="用户名" /></label>
        <label for="password">密码<input id="password" v-model="password" type="password" required :minlength="setupRequired ? 12 : 1" maxlength="128" :autocomplete="setupRequired ? 'new-password' : 'current-password'" :placeholder="setupRequired ? '至少 12 个字符' : '密码'" /></label>
        <button class="primary" :disabled="authBusy"><span v-if="authBusy" class="spinner"></span>{{ authBusy ? "正在验证…" : setupRequired ? "创建管理员并登录" : "登录" }}</button>
        <p v-if="error" class="error" role="alert">{{ error }}</p>
      </form>
    </div>
  </main>
  <ClientAuthorization v-else-if="clientAuthorization" :request-id="clientAuthorization" :api="api" :user="user" @done="closeClientAuthorization" @switch-account="logout" />
  <div v-else class="shell">
    <button v-if="navigationOpen" class="navigation-backdrop" aria-label="关闭导航" tabindex="-1" @click="closeNavigation"></button>
    <aside
      id="navigation"
      ref="navigation"
      :class="['sidebar', { 'mobile-open': navigationOpen }]"
      :role="navigationOpen ? 'dialog' : undefined"
      :aria-modal="navigationOpen ? true : undefined"
      aria-label="导航"
      :inert="narrow && !navigationOpen"
      @keydown="navigationKey"
    >
      <AppSidebar
        :user="user"
        :is-admin="isAdmin"
        :can-execute="canExecute"
        :can-create-bot="canCreateBot"
        :bot-creation="botCreation"
        :show-tutorial="onboardingReady && onboarding && ['active', 'paused'].includes(onboarding.status)"
        :groups="employeeGroups"
        :legacy-groups="legacyGroups"
        :chats="groups"
        :selected-group="selectedGroup"
        :selected-employee="selectedEmployee"
        :view="view"
        :creating="view === 'employee' && creatingEmployee"
        :open="navigationOpen"
        :client-ready="clientListReady"
        :client-status="clientStatus"
        :clients="onlineClients"
        :sessions="rootSessions"
        :running="running"
        :current-root="rootSession?.id"
        @choose="chooseEmployee"
        @open-tasks="chooseEmployeeTasks"
        @open-group="openGroup"
        @create="if (canCreateBot) { creatingEmployee = true; openEmployee(); }"
        @navigate="closeNavigation(); view = $event"
        @logout="logout"
        @close="closeNavigation"
        @expand="openNavigation"
        @select-session="(s) => { closeNavigation(); attempt(() => selectSession(s)); }"
        @remove-session="removeSession"
        @notify-feedback="toast($event)"
        @tutorial="reopenOnboarding"
      />
    </aside>
    <section class="workspace" :inert="navigationOpen">
      <div v-if="tokenBudget?.tripped" class="circuit-breaker-banner" role="alert">
        <Icon name="alert" :size="15" />
        <span>{{ circuitBreakerBannerText }}</span>
        <button v-if="isAdmin && !(view === 'settings' && pageSub === 'token-budget')" type="button" class="sm primary" @click="openAssistSettings('token-budget')">前往设置 · 手动启动</button>
      </div>
      <OnboardingIntro v-if="showOnboarding" :can-open="canOpenTutorial" @presentation="tutorialPresentation" @action="onboardingAction" />
      <OnboardingGuide v-if="showTutorialExamples" @close="tutorialExamplesWindow=false" />
      <template v-if="view === 'chat'">
        <PageHeader :title="conversationTitle" :subtitle="current ? (current.cwd || project) : '随时开始一个新对话'">
          <template #title-extra><span v-if="current?.phaseRole" class="pill">阶段记录</span><span v-if="isRunning" class="pill green"><span class="dot ok pulse"></span>执行中</span></template>
          <select v-if="stagePath.length > 1" class="stage-switch" aria-label="切换会话 Stage" :value="current?.id" @change="selectSession(stagePath.find((s) => s.id === $event.target.value))">
            <option :value="stagePath[0].id">主对话</option>
            <option v-for="(stage, i) in stagePath.slice(1)" :key="stage.id" :value="stage.id">Stage {{ i + 1 }} · {{ stage.title }}</option>
          </select>
          <button v-if="canExecute" class="primary sm" @click="openEmployee()"><Icon name="users" :size="15" /><span class="hide-mobile">交给热心市民</span></button>
        </PageHeader>
        <div class="chat-transcript-stage">
          <div ref="transcript" :key="current?.id ?? 'none'" class="transcript" aria-live="polite">
            <div v-if="sessionLoading" class="context-note">正在加载会话…</div>
            <div v-if="!sessionLoading && !messages.length && !chatOutboxItems.length && !live" class="welcome">
              <h1>今天想完成什么？</h1>
              <p>从一个问题开始。Vega 可以分析项目、探索网页，或把任务交给热心市民。</p>
              <div v-if="canWriteCurrent" class="suggestions">
                <button @click="draft = '分析当前项目结构，提出最小改进方案'"><Icon name="code" /><span>分析一个项目<small>梳理结构，找到最小改进路径</small></span></button>
                <button @click="draft = '请用 Chrome 查看当前标签页'"><Icon name="globe" /><span>探索网页<small>查看当前页面并提取有效信息</small></span></button>
                <button v-if="isAdmin" @click="openEmployee()"><Icon name="users" /><span>交给热心市民<small>创建可持续推进的独立任务</small></span></button>
              </div>
            </div>
            <ConversationTimeline :key="current?.id ?? 'none'" :messages="messages" :new-from="newFrom" :running="!!isRunning" :live="live" :thinking="thinking" :active-tools="activeTools" :model="model" />
            <section v-for="item in chatOutboxItems" :key="item.clientMessageId" class="conversation-turn outbox-turn">
              <article class="message user outbox-message" :class="{ failed: item.sendStatus === 'failed' }">
                <p v-if="item.text" class="outbox-text">{{ item.text }}</p>
                <div v-if="item.images?.length" class="outbox-images">
                  <img
                    v-for="(img, n) in item.images"
                    :key="n"
                    :src="img.previewUrl || ('data:' + img.mime + ';base64,' + img.data)"
                    :alt="img.name || '用户附图'"
                    title="点击查看大图"
                    loading="lazy"
                    decoding="async"
                    @click="openImageLightbox({ src: img.previewUrl || ('data:' + img.mime + ';base64,' + img.data), alt: img.name || '用户附图' })"
                  />
                </div>
                <div v-if="item.files?.length" class="outbox-files">
                  <span v-for="(file, n) in item.files" :key="'f' + n" class="outbox-file-chip"><Icon name="file" :size="12" />{{ file.name }}</span>
                </div>
                <div class="outbox-meta">
                  <span v-if="item.sendStatus === 'failed'" class="outbox-status failed" role="alert">发送失败{{ item.sendError ? ' · ' + item.sendError : '' }}</span>
                  <span v-else class="outbox-status">发送中…</span>
                  <template v-if="item.sendStatus === 'failed'">
                    <button type="button" class="sm ghost outbox-retry" @click="chatOutbox.retry(item)"><Icon name="refresh" :size="12" />重试</button>
                    <button type="button" class="sm ghost" @click="chatOutbox.remove(item)">移除</button>
                  </template>
                </div>
              </article>
            </section>
          </div>
          <button
            v-if="chatShowJumpButton"
            type="button"
            class="jump-bottom-pill"
            aria-label="回到底部"
            @click="jumpChatToBottom('smooth')"
          >
            <Icon name="down" :size="14" />
            <span>{{ chatUnreadCount > 0 ? `${chatUnreadCount} 条新消息` : "回到底部" }}</span>
          </button>
        </div>
        <p v-if="!canWriteCurrent" class="context-note">历史会话仅供查阅；需要继续工作时，请交给热心市民，由对应的任务管理执行会话。</p>
        <div v-if="canWriteCurrent" class="composer-wrap">
          <form
            class="composer"
            :class="{ dragging: chatDragging }"
            @paste="paste"
            @dragenter="chatDragEnter"
            @dragover="chatDragOver"
            @dragleave="chatDragLeave"
            @drop="chatDrop"
            @submit.prevent="send"
          >
            <div v-if="chatDragging" class="drop-hint" aria-live="polite"><Icon name="upload" :size="15" />松开以上传附件</div>
            <div v-if="attachments.length" class="attachments">
              <div v-for="(item, i) in attachments" :key="i" class="attachment-chip" :class="{ 'is-thumb': isImage(item) }">
                <img
                  v-if="isImage(item)"
                  class="attachment-thumb"
                  :src="item.previewUrl || ('data:' + item.mime + ';base64,' + item.data)"
                  :alt="item.name"
                  title="点击查看大图"
                  loading="lazy"
                  decoding="async"
                  @click="openImageLightbox({ src: item.previewUrl || ('data:' + item.mime + ';base64,' + item.data), alt: item.name })"
                />
                <Icon v-else name="file" :size="12" />
                <span class="attachment-name truncate">{{ item.name }}</span>
                <button type="button" class="icon attachment-remove" :title="'移除 ' + item.name" :aria-label="'移除 ' + item.name" @click="removeChatAttachment(attachments, i)"><Icon name="close" :size="12" /></button>
              </div>
            </div>
            <div v-if="uploading" class="upload-progress-row" role="status" aria-live="polite">
              <span class="upload-progress-label">正在读取附件{{ uploadQueuedCount > 1 ? `（队列 ${uploadQueuedCount}）` : "" }} · {{ uploadProgress }}%</span>
              <span class="upload-progress-bar"><i :style="{ width: uploadProgress + '%' }"></i></span>
              <button type="button" class="sm ghost" @click="cancelUpload">取消</button>
            </div>
            <textarea
              v-model="draft"
              class="chat-draft"
              aria-label="消息"
              :placeholder="isRunning ? '补充当前任务的约束，不会重开任务…' : '输入消息，Enter 发送…'"
              rows="2"
              enterkeyhint="enter"
              @compositionstart="onChatCompositionStart"
              @compositionend="onChatCompositionEnd"
              @keydown="messageKey"
            ></textarea>
            <div class="composer-bottom">
              <button type="button" class="attach icon" aria-label="添加附件" title="附件（支持拖拽或粘贴任意文件）" @click="imageInput.click()"><Icon name="paperclip" /></button>
              <input ref="imageInput" type="file" multiple hidden @change="upload" />
              <span class="hint">Enter 发送 · Shift + Enter 换行</span>
              <button v-if="isRunning" type="button" class="danger-text" :disabled="stoppingSession" :aria-busy="stoppingSession" @click="cancelCurrentSession"><Icon name="stop" :size="14" />{{ stoppingSession ? '停止中…' : '停止' }}</button>
              <button class="primary" :disabled="sending || uploading || (!draft.trim() && !attachments.length)">{{ uploading ? `上传中 ${uploadProgress}%…` : sending ? "提交中…" : isRunning ? "补充约束" : "发送" }}<Icon name="send" :size="14" /></button>
            </div>
          </form>
        </div>
      </template>
      <div v-if="groupWorkspaceMounted" v-show="groupWorkspaceActive" class="workspace-keep-pane">
        <GroupChat :api="api" :csrf="csrfToken" :user="user" :can-execute="canExecute" :group-id="selectedGroup" :group-summary="selectedGroupSummary" :selected-task="selectedGroupTask" :my-employees="myEmployees" :revision="groupRevision" :message-event="groupMessageEvent" :active="groupWorkspaceActive" @task-change="setGroupTask" @changed="loadGroupsSoon()" @employee-created="refreshEmployeeListSoon(); bootstrapSoon()" @created="groupCreated" @closed="groupClosed" @cancel="view = 'employee'" @open-employee="openGroupEmployee" @open-task="openEmployeeTaskOf" @open-browser="openAssistBrowser" @open-settings="openAssistSettings" @inspect="setGroupTask($event)" @read="unread.groupRead" />
      </div>
      <section v-if="employeeWorkspaceMounted" v-show="employeeWorkspaceActive" class="employee-workspace" :aria-busy="employeeDeleting || employeeLeaving">
        <template v-if="(creatingEmployee || !employees.length)">
          <PageHeader :title="canCreateBot ? '召唤热心市民' : '热心市民'" :subtitle="canCreateBot ? '取个名字，交代工作方向，就可以开始了。' : ''" :back="employees.length ? '返回' : ''" @back="creatingEmployee = false" />
          <div class="page-scroll create-page">
            <p v-if="employeeError" class="banner error" role="alert"><span>{{ employeeError }}</span><button class="icon" aria-label="关闭错误提示" @click="employeeError = ''"><Icon name="close" :size="14" /></button></p>
            <div v-if="!canCreateBot" class="empty-state">
              <Icon name="users" :size="28" />
              <strong>{{ botCreateBlockedInfo.title }}</strong>
              <span>{{ botCreateBlockedInfo.desc }}</span>
              <button v-if="employees.length" type="button" class="sm" @click="creatingEmployee = false">返回已有热心市民</button>
            </div>
            <form v-else class="card create-card" @submit.prevent="createEmployee">
              <div class="create-head">
                <span class="create-icon" aria-hidden="true"><Icon name="users" :size="22" /></span>
                <div class="create-head-text">
                  <div class="create-head-title">
                    <h3>你想交代哪些工作？</h3>
                    <span v-if="botCreation?.limit != null" class="badge info">已创建 {{ botCreation.used }} / {{ botCreation.limit }}</span>
                  </div>
                  <p class="hint">创建后可在「共享」中邀请成员。私聊按人分开，任务和记忆共用。</p>
                </div>
              </div>
              <div class="form-grid">
                <label>热心市民的名字<input v-model="newEmployeeName" required maxlength="80" placeholder="例如：研发助手、运营搭档" autofocus /></label>
                <div><h3>私有工作原则（可选）</h3><PrincipleEditor v-model="newEmployeeInstruction" :disabled="employeeSaving" /></div>
              </div>
              <ul class="create-facts">
                <li><Icon name="check" :size="14" />创建后即可接活，无需设置启用或工作时间</li>
                <li><Icon name="check" :size="14" />独立的记忆、任务列表和浏览器会自动准备</li>
              </ul>
              <div class="actions end"><button v-if="employees.length" type="button" class="ghost" @click="creatingEmployee = false">取消</button><button class="primary summon-submit-btn" :disabled="employeeSaving || !!principleIssue(newEmployeeInstruction)"><span v-if="!employeeSaving" class="summon-btn-star" aria-hidden="true">✦</span>{{ employeeSaving ? '正在召唤…' : '召唤热心市民' }}</button></div>
            </form>
          </div>
        </template>
        <template v-else>
          <EmployeeHeader
            :active="employeeWorkspaceActive"
            :employee="employee"
            :status="employeeStatus"
            :tone="employeeTone"
            :working="employeeWorkspaceActive && !employee.sleeping && activeTasks.some((task) => task.status === 'running')"
            :tabs="employeeTabs"
            :tab="employeeTab === 'tasks' ? 'intent' : employeeTab"
            :counts="employeeCounts"
            :updates="workspaceUpdates"
            :deleting="employeeDeleting"
            @tab="employeeTabChanged"
            @copy="copyModalOpen = true"
            @delete="deleteEmployee"
            @menu="openNavigation"
          />
          <p v-if="employeeError" class="banner error" role="alert"><span>{{ employeeError }}</span><button class="icon" aria-label="关闭错误提示" @click="employeeError = ''"><Icon name="close" :size="14" /></button></p>
          <div ref="conversationSurface" v-show="employeeTab==='chat'||workspacePanelOpen" class="employee-conversation-surface" :class="{'desktop-workspace-split':desktopSplit}" :style="{'--workspace-panel-width':panelWidth+'px'}">
          <div
            v-if="!employee.readOnly && (visitedEmployeeTabs.has('chat')||desktopSplit) && selectedEmployee && employee.id === selectedEmployee"
            v-show="chatVisible"
            class="employee-chat-layout"
          >
            <div class="chat-main">
              <div v-if="attentionTasks.length" class="attention-notice">
               <button type="button" class="attention-strip" :aria-expanded="attentionTasks.length>1?attentionExpanded:undefined" @click="attentionTasks.length>1?attentionExpanded=!attentionExpanded:openAttentionTask(attentionTasks[0])">
                <Icon name="hand" :size="15"/><span><strong>{{ personalAttentionCount }} 项需要关注</strong><span v-if="attentionTasks.length===1" class="truncate">{{attentionReason(attentionTasks[0])}}{{attentionCaption(attentionTasks[0])?' · '+attentionCaption(attentionTasks[0]):''}}</span></span><Icon :name="attentionTasks.length>1?'down':'right'" :size="14"/>
               </button>
               <ul v-if="attentionExpanded&&attentionTasks.length>1" class="attention-choices"><li v-for="(t,i) in attentionTasks" :key="t.id"><button type="button" @click="openAttentionTask(t)"><span>{{attentionCaption(t)||'事项 '+(i+1)}}</span><small>{{attentionReason(t)}}</small><Icon name="right" :size="14"/></button></li></ul>
              </div>
              <EmployeeChat
                :compact="chatCompact"
                :shared="employee.mine === false" :tag="employee.taskTag" :has-history="employee.hasHistory"
                :continuous="continuousChat"
                :key="user.id + ':' + selectedEmployee + ':' + employeeChatEpoch"
                :api="api"
                :user-id="user.id"
                :employee-id="selectedEmployee"
                :chat-epoch="employeeChatEpoch"
                :name="employee.name"
                :avatar="employee.avatar"
                :readonly="!canExecute || !!employee.readOnly"
                :sleeping="!!employee.sleeping"
                :sleep-source="employee.sleepSource"
                :sleep-schedule="employee.sleepSchedule"
                :can-manage="!!employee.canManage"
                :active="employeeWorkspaceActive && !creatingEmployee && chatVisible"
                :summary="selectedEmployeeSummary"
                :composer="employeeComposers[selectedEmployee]"
                :revision="employeeChatVersion"
                :event="employeeEvent"
                @received="onEmployeeChatReceived"
                @chat-session="bindEmployeeChatSession"
                @tag-changed="onEmployeeTagChanged"
                :tasks="employee.tasks"
                :task-by-id="employeeTaskById"
                :selected-task="selectedChatTopic"
                :remember="employee.mine && canExecute ? saveMemory : undefined"
                @task="openChatTaskTopic"
                @exit-topic="setChatTopic('')"
                @open-control="openControl"
                @open-settings="(sub) => sub ? openAssistSettings(sub) : (employeeTab = 'settings')"
                @wake="toggleEmployeeSleep(false)"
                @credential-submitted="onCredentialSubmitted"
              />
            </div>
          </div>
            <div v-if="desktopSplit" class="workspace-split-divider" :class="{dragging:panelDrag!==null}" role="separator" tabindex="0" aria-orientation="vertical"
              aria-label="调整对话与工作区宽度" :aria-valuemin="panelMin" :aria-valuemax="panelMax" :aria-valuenow="panelWidth"
              @pointerdown="startPanelDrag" @pointermove="movePanelDrag" @pointerup="endPanelDrag" @pointercancel="endPanelDrag" @lostpointercapture="endPanelDrag" @keydown="panelResizeKey"></div>
            <div v-show="workspacePanelOpen" class="employee-workspace-panel" :class="{'employee-auxiliary-panel':!!auxiliaryPanel}">
              <div v-if="desktopSplit && auxiliaryPanel" class="auxiliary-panel-heading">
                <span>{{ auxiliaryPanel[1] }}</span>
                <button type="button" class="icon sm" aria-label="关闭右侧工作区" title="收起右侧工作区" @click="closeWorkspacePanel()"><Icon name="close" :size="18"/></button>
              </div>
          <details v-if="employee.readOnly && employeeTab === 'intent' && employee.alerts?.length" class="bot-alerts">
            <summary>任务通知 · {{ employee.alerts.filter(a => !a.read).length }} 条未读</summary>
            <button v-for="alert in employee.alerts" :key="alert.id" type="button" class="ghost" @click="openBotAlert(alert)">
              <strong>{{ alert.read ? '' : '● ' }}{{ alert.title }}</strong>
              <span>{{ alert.text }}</span>
            </button>
          </details>
          <div v-if="visitedEmployeeTabs.has('intent') && selectedEmployee && employee.id === selectedEmployee && user && selectedEmployeeSummary&&employeeTabs.some(([id])=>id==='intent')" v-show="employeeTab === 'intent'" class="employee-tab-pane">
            <div class="matter-page">
              <MatterWorkspace
                :key="user.id + ':' + selectedEmployee + ':' + Boolean(employee.mine) + ':' + Boolean(employee.readOnly) + ':' + user.role + ':' + employeeChatEpoch"
                :employee-id="selectedEmployee" :api="api"
                :tasks="employee.tasks" :admin="isAdmin" :record-revision="employeeSessionVersion" @inspect-session="matterRecordSession=$event" :active="employeeWorkspaceActive && employeeTab === 'intent'" :live-revision="employeeIntentRevision" @seen-update="seenWorkspaceUpdate"
                :side-panel="desktopSplit" :preferred-task-id="employeeMatterAnchor || employeeIntentAnchor" :route-anchor="employeeMatterAnchor" :read-only="!canExecute || !!employee.readOnly"
                @close="closeWorkspacePanel()" @open-chat="employeeTab = 'chat'"
                @select-anchor="employeeIntentAnchor = $event" @navigate-anchor="navigateMatterAnchor" @invalid-anchor="clearInvalidMatterAnchor" @open-artifacts="openMatterArtifacts"
                @refresh-list="refreshEmployee(false, { fresh: true })"
                @open-task="openEmployeeTask"
              />
            </div>
          </div>
          <div v-if="['artifacts','intentions'].includes(employeeTab)&&employeeWorkspaceActive&&selectedEmployee&&employee.id===selectedEmployee&&user&&selectedEmployeeSummary&&employeeTabs.some(([id])=>id===employeeTab)" class="employee-tab-pane">
            <BotArtifactWorkspace :key="employeeTab+':'+user.id+':'+selectedEmployee+':'+Boolean(employee.mine)+':'+Boolean(employee.readOnly)+':'+user.role+':'+employeeChatEpoch"
              :employee-id="selectedEmployee" :api="api" :tasks="employee.tasks" :focus="employeeTab==='artifacts'?employeeArtifactFocus:undefined" :read-only="!canExecute || !!employee.readOnly"
              :side-panel="desktopSplit" :mode="employeeTab" :live-revision="employeeIntentRevision" @seen-update="seenWorkspaceUpdate"
              @close="closeWorkspacePanel()" @clear-focus="employeeArtifactFocus=null" @open-matter="openArtifactMatter" @open-task="openEmployeeTask"/>
          </div>
          <div v-if="employeeWorkspaceActive && employeeTab === 'browser' && selectedEmployee && employee.id === selectedEmployee && user && !employee.readOnly && (employee.canManage || employee.canAccessBrowser)" class="employee-browser"><BrowserView :key="user.id + ':' + selectedEmployee + ':' + employeeChatEpoch" :compact="desktopSplit && panelWidth < 768" :api="employeeBrowserApi" :employee-id="selectedEmployee" :csrf="csrfToken" :active="employeeWorkspaceActive && employeeTab === 'browser'" :target-tab="browserAssistTarget?.employeeId === selectedEmployee ? browserAssistTarget : null" :on-return-task="returnFromBrowserAssist" :on-complete-assist="completeAssistFromBrowser" :on-dismiss-target="() => { browserAssistTarget = null; }" /></div>
          <div v-if="employee.mine && visitedEmployeeTabs.has('schedule') && selectedEmployee && employee.id === selectedEmployee && user && !employee.readOnly" v-show="employeeTab === 'schedule'" class="employee-tab-pane">
            <EmployeeSchedule
              :key="user.id + ':' + selectedEmployee + ':' + employeeChatEpoch"
              :api="api"
              :employee-id="selectedEmployee"
              :can-manage="!!employee.mine && canExecute"
              :sleeping="!!employee.sleeping"
              :revision="employeeScheduleVersion"
              :edit-task-id="employeeScheduleEditTaskId"
              @edit-consumed="employeeScheduleEditTaskId = ''"
              @open-task="openEmployeeTask"
              @inspect="openEmployee($event)"
              @changed="refreshEmployee(false, { skipList: true })"
              @error="employeeError = $event"
              @notice="toast"
            />
          </div>
          <div v-if="employee.mine && visitedEmployeeTabs.has('memories') && selectedEmployee && employee.id === selectedEmployee && user && !employee.readOnly" v-show="employeeTab === 'memories'" class="employee-tab-pane employee-memory-pane"><EmployeeMemories :key="user.id + ':' + selectedEmployee + ':' + employeeChatEpoch" :memories="employee.memories || []" :can-manage="!!employee.mine && canExecute" :save="saveMemory" :forget="forgetMemory" :resolve="resolveMemory" :pin="pinMemory" :search="memorySearch" /></div>
            </div>
          </div>

          <div v-if="employeeTab === 'sharing' && employee.canManage" class="employee-tab-pane">
            <div class="page-scroll">
              <BotSharing ref="sharingPanel" :key="selectedEmployee" :api="api" :employee="employee" />
            </div>
          </div>
          <div v-if="employeeTab === 'experience' && !employee.readOnly && employee.id === selectedEmployee" class="employee-tab-pane">
            <div class="page-scroll">
              <BotExperience :key="user.id + ':' + selectedEmployee" :api="api" :employee-id="selectedEmployee" :name="employee.name" :avatar="employee.avatar" :viewer="user" :owner="employee.mine" />
            </div>
          </div>
          <div v-if="employeeTab === 'settings' && employee.mine === false && selectedEmployee && employee.id === selectedEmployee" class="page-scroll">
            <BotSharedSettings :key="selectedEmployee" :api="api" :employee="employee" :leaving="employeeLeaving" @changed="applySharedSettings" @leave="leaveEmployeeShare" />
          </div>
          <div v-if="visitedEmployeeTabs.has('tasks') && selectedEmployee" v-show="employeeTab === 'tasks'" class="employee-tab-pane">
            <EmployeeTasks
              :continuous="continuousChat"
              :key="selectedEmployee"
              :employee-id="selectedEmployee"
              :api="api"
              :csrf="csrfToken"
              :running="runningTasks"
              :attention="attentionTasks"
              :waiting="waitingTasks"
              :history="historyTasks"
              :focused-task="employeeFocusedTask"
              :has-more-history="!!employee.hasMoreFinishedTasks"
              :total-history="employee.totalFinishedTasks ?? historyTasks.length"
              :loading-more-history="loadingMoreHistory"
              :filter="employeeTaskFilter"
              :focus="employeeTaskFocus"
              :single-record="!!employeeTaskFocus"
              :artifact-target="employeeTaskArtifactFocus"
              :readonly="!canExecute || !!employee.readOnly"
              :can-edit-tags="!!employee.mine && canExecute"
              :active-tag="employee.taskTag"
              :can-manage-schedule="!!employee.mine && canExecute"
              :act="employeeTaskAction"
              :clients="employee.executionClients || []"
              :handoff="employee.canManage && canExecute ? handoffTask : undefined"
              :can-open-browser="!!(employee.canManage || employee.canAccessBrowser)"
              :can-submit-credential="!!employee.canManage && canExecute"
              :save-memory="employee.mine ? saveMemory : undefined"
              @filter="employeeTaskFilter = $event"
              @select="selectEmployeeTask"
              @inspect="openEmployee($event)"
              @chat="employeeTab = 'chat'"
              @quote-task="quoteTaskInChat"
              @open-browser="openAssistBrowser"
              @open-settings="openAssistSettings"
              @edit-schedule="editEmployeeSchedule"
              @schedule-changed="onEmployeeScheduleChanged"
              @credential-submitted="onCredentialSubmitted"
              @changed="refreshEmployee(true, { skipList: true })"
              @load-more-history="loadMoreEmployeeHistory"
            />
          </div>
          <div v-if="(employee.mine || employee.canEditSkills || employee.canEditMcp) && visitedEmployeeTabs.has('capabilities') && selectedEmployee" v-show="employeeTab === 'capabilities'" class="employee-tab-pane"><EmployeeCapabilities :key="user.id + ':' + selectedEmployee + ':' + Boolean(employee.canEditSkills) + ':' + Boolean(employee.canEditMcp)" :api="api" :employee-id="selectedEmployee" @error="employeeError = $event" @notice="toast" /></div>
          <div v-if="visitedEmployeeTabs.has('settings') && employee.canManage && selectedEmployee" v-show="employeeTab === 'settings'" class="employee-tab-pane">
            <EmployeeSettings
              :key="selectedEmployee"
              :employee="employee"
              :api="api"
              :saving="employeeSaving"
              :rsi-saving="employeeRsiSaving"
              :sleep-saving="employeeSleepSaving"
              :sleep-schedule-saving="employeeSleepScheduleSaving"
              :deleting="employeeDeleting"
              :resetting="employeeResetting"
              @save="saveEmployeeSettings"
              @toggle-rsi="toggleEmployeeRsi"
              @toggle-sleep="toggleEmployeeSleep"
              @save-sleep-schedule="saveEmployeeSleepSchedule"
              @copy="copyModalOpen = true"
              @delete="deleteEmployee"
              @reset="resetEmployee"
              @avatar="onEmployeeAvatarChanged"
              @cancel="employeeTab = 'chat'"
            />
          </div>
        </template>
      </section>
      <Accounts v-if="view === 'account'" :api="api" :user="user" @error="error = $event" @notice="notice = $event" @signed-out="resetLogin" @avatar="onUserAvatarChanged" @changed="attempt(bootstrap)" />
      <DebugSessions v-else-if="view === 'debug' && isAdmin" :api="api" :revision="debugRevision" :tab="pageSub" :model="inspectedModel" @tab="setPageTab" />
      <EmployeeSessionView v-else-if="(view === 'employee' || view === 'group') && inspectedSession" :api="api" :session-id="inspectedSession" :employee-id="view === 'group' ? selectedGroupTask?.employeeId : selectedEmployee" :task-id="view === 'group' ? selectedGroupTask?.taskId : undefined" :back-label="view === 'group' ? '返回群任务' : ''" :revision="employeeSessionVersion" :model="inspectedModel" :admin="isAdmin" @back="navigateRecord()" @open="navigateRecord($event)" />
      <WorkspaceFilesView v-else-if="view === 'workspace'" :api="api" :csrf="csrfToken" :can-execute="canExecute" :container-admin="isAdmin && user.cloudIsolated" :user-id="user.id" @error="error = $event" @notice="notice = $event" />
      <ResourcesView v-else-if="view === 'resources'" />
      <TokenStatsView v-else-if="view === 'usage'" :api="api" :admin="isAdmin" :self-id="user.id" :token-budget="tokenBudget" @open-budget="openAssistSettings('token-budget')" />
      <BrowserView v-else-if="view === 'browser' && isAdmin" :api="api" :csrf="csrfToken" :active="view === 'browser'" />
      <ExperiencesView v-else-if="view === 'experiences'" :api="api" :tab="pageSub" @tab="setPageTab" />
      <SettingsView v-else-if="view === 'settings'" :api="api" :config="config" :user-id="user.id" :models="catalogModels" :tab="pageSub" :admin="isAdmin" :can-execute="canExecute" :employees="myEmployees" :token-budget="tokenBudget" @restart-tutorial="onboardingAction('restart')" @open-tutorial-examples="openTutorialExamples" @tab="setPageTab" @saved="onSettingsSaved" @budget-updated="onTokenBudgetUpdated" @error="error = $event" @notice="notice = $event" />
    </section>
    <div v-if="takeoverRequests.length" class="takeover-stack" role="alertdialog" aria-modal="false" aria-label="热心市民申请控制 Chrome">
      <div class="takeover-card">
        <div class="takeover-head">
          <Icon name="globe" :size="16" />
          <strong>{{ takeoverRequests[0].employeeName ? `${takeoverRequests[0].employeeName} 申请控制 Chrome` : "热心市民申请控制 Chrome" }}</strong>
          <span v-if="takeoverRequests.length > 1" class="count warn">{{ takeoverRequests.length }}</span>
          <button type="button" class="icon sm" aria-label="拒绝并关闭" @click="resolveTakeover(takeoverRequests[0], false)"><Icon name="close" :size="14" /></button>
        </div>
        <p v-if="takeoverRequests[0].text" class="takeover-body">{{ takeoverRequests[0].text }}</p>
        <div class="takeover-actions">
          <button type="button" class="sm ghost" :disabled="takeoverRequests[0].busy" @click="resolveTakeover(takeoverRequests[0], false)">拒绝 (Esc)</button>
          <button type="button" class="sm primary" :disabled="takeoverRequests[0].busy" @click="resolveTakeover(takeoverRequests[0], true)">允许控制</button>
        </div>
      </div>
    </div>
    <div class="toasts" aria-live="polite">
      <div
        v-if="error"
        class="toast error"
        role="alert"
        @mouseenter="pauseErrorToast"
        @mouseleave="resumeErrorToast"
        @focusin="pauseErrorToast"
        @focusout="resumeErrorToast"
      ><Icon name="alert" :size="16" /><span>{{ error }}</span><button type="button" class="icon" aria-label="关闭错误" @click="error = ''"><Icon name="close" :size="14" /></button></div>
      <div v-if="notice" class="toast notice" role="status"><Icon name="check" :size="16" /><span>{{ notice }}</span><button type="button" class="icon" aria-label="关闭提示" @click="notice = ''"><Icon name="close" :size="14" /></button></div>
    </div>
    <GlobalCommandPalette
      :open="paletteOpen"
      :employees="employees"
      :groups="legacyGroups ? groups : []"
      :tasks="paletteTasks"
      :search-tasks-remote="searchPaletteTasks"
      :is-admin="isAdmin"
      :can-execute="canExecute"
      :can-create-bot="canCreateBot"
      :selected-employee-id="selectedEmployee"
      :selected-group-id="selectedGroup"
      :current-view="view"
      :bind-global-shortcut="false"
      @update:open="paletteOpen = $event"
      @close="paletteOpen = false"
      @select-employee="(id) => chooseEmployee(id)"
      @select-group="(id) => openGroup(id)"
      @select-task="openPaletteTask"
      @navigate="navigateFromPalette"
    />
    <EmployeeSummonOverlay v-if="summonedEmployee" :employee="summonedEmployee" @close="finishSummon(false)" @customize="finishSummon(true)" />
    <EmployeeCopyModal
      v-if="copyModalOpen"
      :open="copyModalOpen"
      :employee="employee"
      :current-user="user"
      :api="api"
      :csrf-token="csrfToken"
      @close="copyModalOpen = false"
      @copied="onEmployeeCopied"
    />
  </div>
</template>

<style scoped>
.workspace-keep-pane { display: flex; flex-direction: column; flex: 1; min-width: 0; min-height: 0; overflow: hidden; }
.employee-workspace { display: flex; flex-direction: column; flex: 1; min-width: 0; min-height: 0; overflow: hidden; }
.employee-workspace > .banner { flex: none; }
.employee-workspace > .page-scroll { padding: 20px 24px; }
.employee-conversation-surface { flex:1;display:flex;min-width:0;min-height:0;overflow:hidden; }
.employee-workspace-panel { flex:1;display:flex;flex-direction:column;min-width:0;min-height:0;overflow:hidden; }
.desktop-workspace-split .employee-workspace-panel { flex:0 0 var(--workspace-panel-width); width:var(--workspace-panel-width); }
.employee-auxiliary-panel { container:employee-auxiliary / inline-size; --mobile-gutter:12px; --mobile-control:36px; --mobile-segment:34px; }
.auxiliary-panel-heading { display:flex; flex:none; min-height:40px; align-items:center; justify-content:space-between; gap:8px; border-bottom:1px solid var(--border); padding:3px 12px; color:var(--text-2); font-size:13px; font-weight:500; }
.auxiliary-panel-heading button { min-width:34px; min-height:32px; }
.employee-memory-pane { padding:0; }

.desktop-workspace-split .employee-chat-layout { flex:1 1 0; }
.workspace-split-divider { position:relative;flex:0 0 8px;min-height:0;cursor:col-resize;touch-action:none;user-select:none;outline:none; }
.workspace-split-divider::before { content:"";position:absolute;inset:0 auto 0 3px;width:1px;background:var(--border); }
.workspace-split-divider:hover::before,.workspace-split-divider.dragging::before,.workspace-split-divider:focus-visible::before { width:2px;background:var(--accent); }
.workspace-split-divider:focus-visible { background:var(--accent-soft); }
.employee-tab-pane { display: flex; flex-direction: column; flex: 1; min-width: 0; min-height: 0; overflow: hidden; }
.matter-page { display:flex; flex:1; min-width:0; min-height:0; overflow:hidden; }
.employee-chat-layout { position: relative; display: flex; flex: 1; min-height: 0; min-width: 0; }
.chat-main { position: relative; display: flex; flex-direction: column; flex: 1; min-width: 0; min-height: 0; }
.chat-transcript-stage { position: relative; display: flex; flex-direction: column; flex: 1; min-width: 0; min-height: 0; }
.jump-bottom-pill { position: absolute; left: 50%; bottom: 14px; z-index: 15; transform: translateX(-50%); display: inline-flex; align-items: center; gap: 6px; min-height: 32px; padding: 0 14px; border: 1px solid var(--border-strong); border-radius: 999px; background: var(--surface); color: var(--text); font-size: 12px; font-weight: 500; box-shadow: var(--sh-md); }
.jump-bottom-pill:hover { border-color: var(--accent); color: var(--accent-text); }
.outbox-turn { margin-top: 8px; }
.outbox-message { display: grid; gap: 6px; opacity: .88; }
.outbox-message.failed { opacity: 1; border-color: var(--danger-border); }
.outbox-text { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.outbox-images { display: flex; flex-wrap: wrap; gap: 6px; }
.outbox-images img { width: 72px; height: 72px; object-fit: cover; border-radius: 8px; cursor: zoom-in; }
.outbox-files { display: flex; flex-wrap: wrap; gap: 6px; }
.outbox-file-chip { display: inline-flex; align-items: center; gap: 4px; padding: 2px 8px; border-radius: 999px; background: var(--surface-2); font-size: 11px; color: var(--text-2); }
.outbox-meta { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 11.5px; }
.outbox-status { color: var(--muted); }
.outbox-status.failed { color: var(--danger); }
.outbox-retry { color: var(--accent-text); }
.composer.dragging { border-color: var(--accent); background: var(--accent-softer); box-shadow: 0 0 0 3px var(--accent-ring); }
.drop-hint { display: flex; align-items: center; justify-content: center; gap: 6px; padding: 6px 10px; margin-bottom: 6px; border: 1px dashed var(--accent); border-radius: var(--r-md); color: var(--accent-text); font-size: 12px; font-weight: 500; }
.attachment-chip { display: inline-flex; align-items: center; gap: 6px; max-width: 220px; min-height: 28px; padding: 2px 6px 2px 8px; border: 1px solid var(--border); border-radius: 999px; background: var(--surface-2); font-size: 11.5px; color: var(--text-2); }
.attachment-chip.is-thumb { padding-left: 3px; border-radius: 10px; }
.attachment-thumb { width: 28px; height: 28px; border-radius: 7px; object-fit: cover; flex: none; cursor: zoom-in; }
.attachment-name { min-width: 0; }
.attachment-remove { width: 20px; min-height: 20px; padding: 0; border-radius: 50%; }
.upload-progress-row { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; font-size: 11.5px; color: var(--muted); }
.upload-progress-label { flex: none; }
.upload-progress-bar { flex: 1; height: 5px; border-radius: 999px; background: var(--surface-3); overflow: hidden; }
.upload-progress-bar > i { display: block; height: 100%; border-radius: inherit; background: var(--accent); transition: width .12s ease; }
.takeover-stack { position: fixed; top: calc(var(--app-top, 0px) + 14px); left: 50%; z-index: 65; transform: translateX(-50%); width: min(480px, calc(100vw - 24px)); pointer-events: auto; }
.takeover-card { display: grid; gap: 8px; padding: 12px 14px; border: 1px solid var(--warn-border); border-radius: var(--r-lg); background: var(--surface); box-shadow: var(--sh-lg); animation: rise-in .14s ease; }
.takeover-head { display: flex; align-items: center; gap: 8px; color: var(--warn); font-size: 13px; }
.takeover-head strong { flex: 1; min-width: 0; color: var(--text); }
.takeover-body { margin: 0; color: var(--text-2); font-size: 12.5px; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 160px; overflow-y: auto; }
.takeover-actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; }
.attention-strip { display: flex; align-items: center; justify-content: flex-start; gap: 10px; flex: none; width: calc(100% - 24px); max-width: 796px; height: auto; min-height: 44px; margin: 10px auto 0; padding: 8px 12px; border: 1px solid var(--warn-border); border-radius: var(--r-lg); background: var(--warn-soft); color: var(--warn); text-align: left; }
.attention-notice{flex:none;width:calc(100% - 24px);max-width:796px;margin:6px auto 0;min-width:0}
.attention-notice .attention-strip{width:100%;max-width:none;margin:0;min-height:40px;border:0;border-radius:8px;padding:5px 10px}
.attention-notice .attention-strip>span{display:flex;align-items:baseline;gap:9px;overflow:hidden}.attention-strip strong{flex:none}
.attention-choices{list-style:none;margin:2px 0 0;padding:0 8px;max-height:180px;overflow:auto}
.attention-choices button{width:100%;height:auto;min-height:40px;display:flex;align-items:center;gap:6px;border:0;border-bottom:1px solid var(--border);border-radius:0;background:var(--surface);color:var(--text-2);text-align:start}
.attention-choices button span{flex:1;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}.attention-choices small{flex:none}
.attention-strip:hover:not(:disabled) { border-color: var(--warn); background: var(--warn-soft); }
.attention-strip > span { display: grid; flex: 1; min-width: 0; gap: 1px; }
.attention-strip strong { font-size: 13px; }
.attention-strip span span { color: var(--text-2); font-size: 12px; font-weight: 400; }
.employee-browser { display: flex; flex-direction: column; flex: 1; min-height: 0; min-width: 0; }
.create-page { display: grid; align-content: start; justify-items: center; }
.create-card { display: grid; gap: 18px; width: 100%; max-width: 600px; margin-top: 8px; padding: 24px; box-shadow: var(--sh-sm); }
.create-head { display: flex; align-items: center; gap: 12px; }
.create-head-text { min-width: 0; flex: 1; }
.create-head-title { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.create-icon { display: grid; place-items: center; flex: none; width: 44px; height: 44px; border-radius: 12px; background: var(--accent-soft); color: var(--accent); }
.create-head h3 { font-size: 18px; }
.create-facts { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; color: var(--text-2); font-size: 12px; }
.create-facts li { display: flex; align-items: center; gap: 8px; }
.create-facts .icon-svg { color: var(--ok); }
.summon-submit-btn { position: relative; gap: 6px; padding: 0 16px; background: linear-gradient(135deg, #2b64e8 0%, #3878fb 55%, #5b5ef0 100%); border-color: #2b64e8; box-shadow: 0 2px 10px rgb(40 96 225 / 26%); }
.summon-submit-btn:hover:not(:disabled) { background: linear-gradient(135deg, #2155cf 0%, #2f6ae8 55%, #4e51df 100%); border-color: #2155cf; box-shadow: 0 4px 16px rgb(40 96 225 / 34%); }
.summon-btn-star { color: #ffe48a; font-size: 13px; line-height: 1; }
.create-page .empty-state { width: 100%; max-width: 600px; }
.circuit-breaker-banner { display: flex; align-items: center; gap: 8px; flex: none; flex-wrap: wrap; padding: 8px 16px; border-bottom: 1px solid var(--danger-border); background: var(--danger-soft); color: var(--danger); font-size: 12.5px; font-weight: 500; line-height: 1.5; }
.circuit-breaker-banner > span { flex: 1 1 220px; min-width: 0; }
@media (max-width: 767px) {
  .employee-workspace > .page-scroll { padding: 12px; }
  .create-card { padding: 16px; margin-top: 0; }
  .attention-strip { width: calc(100% - 2 * var(--mobile-gutter)); min-height: var(--mobile-control); gap: 6px; margin-top: 6px; padding: 4px 8px; border-radius: var(--mobile-radius); }
  .attention-strip strong { flex: none; font-size: 12px; }
  .attention-strip span span { min-width: 0; }
  .attention-strip > span { display: flex; align-items: center; gap: 8px; }
  .circuit-breaker-banner { padding: 8px 12px; }
}
</style>

<style scoped>
.bot-alerts { padding: 10px 16px; max-height: 30vh; overflow: auto; border-bottom: 1px solid var(--border); }
.bot-alerts summary { cursor: pointer; font-size: 13px; }
.bot-alerts button { display: grid; justify-content: start; text-align: left; width: 100%; min-height: 44px; height: auto; white-space: pre-wrap; overflow-wrap: anywhere; }
.bot-alerts button span { color: var(--muted); font-size: 12px; }
</style>
