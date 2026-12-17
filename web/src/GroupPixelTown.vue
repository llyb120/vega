<script setup vapor>
import { liveRead } from "./live-read.js";
import {
  computed,
  defineVaporAsyncComponent,
  inject,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  shallowRef,
  watch,
} from "vue";
import Icon from "./Icon.vue";
import EmployeeAvatar from "./EmployeeAvatar.vue";
import { theme } from "./theme.js";
import {
  OFFICE_ENGINE_STYLES,
  OFFICE_ENGINE_STYLE_META,
  generateOfficeLayout,
} from "../../shared/office-layout";
import { TOWN_RESIDENTS, pickResidentLine } from "../../shared/town-residents";
import { DEFAULT_VIVIDNESS_TIER, computeTownClock } from "../../shared/town-types";
import { resolveTownAvatar } from "./chibi-locomotion.js";
import { groupMapUserKey } from "./group-map-pref.js";
import {
  DEFAULT_OFFICE_STYLE,
  createOfficeStyleController,
  normalizeOfficeStyle,
} from "./town-stage-pref.js";
import {
  OFFICE_CAMERA_PRESETS,
  RESIDENT_MODE_OPTIONS,
  VIVIDNESS_OPTIONS,
  buildGroupEmployeesSignature,
  formatOfficeFloorplanLabel,
  formatTownEntryLoadingText,
  formatTownHour,
  getDayPhaseInfo,
  getWeatherInfo,
  resolveGroupDisplayName,
  shouldRefetchSnapshotForEmployees,
  townSnapshotCache,
} from "./town-ui.js";
import { needsAttention } from "./task-status";
import { taskDisplayTitle } from "./conversation.js";
import { isImeEvent } from "./mention.js";

const TownNpcDrawer = defineVaporAsyncComponent(() => import("./TownNpcDrawer.vue"));
const TownBoardModal = defineVaporAsyncComponent(() => import("./TownBoardModal.vue"));
const TownTavernModal = defineVaporAsyncComponent(() => import("./TownTavernModal.vue"));
const TownChronicleModal = defineVaporAsyncComponent(() => import("./TownChronicleModal.vue"));
const TownTrophyModal = defineVaporAsyncComponent(() => import("./TownTrophyModal.vue"));
const TownMapModal = defineVaporAsyncComponent(() => import("./TownMapModal.vue"));

const props = defineProps({
  api: Function,
  csrf: String,
  user: Object,
  group: Object,
  groupId: String,
  myEmployees: { type: Array, default: () => [] },
  officeStyle: { type: String, default: "" },
  workMembers: { type: Array, default: () => [] },
  workLoading: Boolean,
  messages: { type: Array, default: () => [] },
  avatars: Object,
  taskStatus: Object,
  workTaskLookup: Object,
  townEvent: Object,
  employeeEvent: Object,
  readonly: Boolean,
  active: { type: Boolean, default: true },
  taskDetailOpen: { type: Boolean, default: false },
});

const emit = defineEmits([
  "switch-classic",
  "update:office-style",
  "open-panel",
  "open-task",
  "open-capabilities",
  "open-employee",
  "open-private-employee",
  "refresh-group",
  "refresh-work",
  "notice",
  "error",
]);

const openNavigation = inject("openNavigation", null);

function resolveResidentModeFromTown(t) {
  if (!t) return "auto";
  if (t.residentMode === "auto" || t.residentMode === "all" || t.residentMode === "off") return t.residentMode;
  return t.showResidents === false ? "off" : "auto";
}

const stageEl = ref(null);
const stageCanvas = ref(null);
const initialCachedSnapshot = props.groupId ? townSnapshotCache.get(props.groupId) : null;
const loading = ref(!initialCachedSnapshot);
const switchingStyle = ref(false);
const loadError = ref("");

// Per-user office render style ("25d" | "pixel", default "25d")
const officeStylePref = createOfficeStyleController(props.user);
const initialStyle = normalizeOfficeStyle(props.officeStyle, null) || officeStylePref.getStyle();
const requestedStyle = ref(initialStyle);
const activeEngineStyle = ref(initialStyle);
const stage25dReady = ref(typeof Image === "undefined" || initialStyle !== "25d");
const stage25dLoadPct = ref(stage25dReady.value ? 100 : 0);

const activePreset = ref("overview");

// Low-frequency UI state (NEVER 60fps Canvas coordinates!)
const snapshot = shallowRef(initialCachedSnapshot);
const npcs = shallowRef(
  Array.isArray(initialCachedSnapshot?.npcs) ? initialCachedSnapshot.npcs.map((n) => ({ ...n })) : [],
);
const trophies = shallowRef(
  Array.isArray(initialCachedSnapshot?.trophies) ? [...initialCachedSnapshot.trophies] : [],
);
const unreadChronicle = ref(Boolean(initialCachedSnapshot?.unreadChronicle));
const activeWorldEvent = shallowRef(initialCachedSnapshot?.town?.activeEvent || null);
const latestBoardReactions = shallowRef(null);

const initClock = computeTownClock(Date.now());
const townHour = ref(initClock.townHour);
const townDay = ref(
  Number.isFinite(initialCachedSnapshot?.town?.townDay)
    ? initialCachedSnapshot.town.townDay
    : initClock.townDay,
);
const dayPhase = ref(initClock.dayPhase);
const weather = ref(initialCachedSnapshot?.town?.weather || "partly_cloudy");
const vividness = ref(initialCachedSnapshot?.town?.vividness || DEFAULT_VIVIDNESS_TIER);
const residentMode = ref(resolveResidentModeFromTown(initialCachedSnapshot?.town)); // "auto" | "all" | "off"
const budgetInfo = shallowRef(initialCachedSnapshot?.town?.budget || null);
const savingSettings = ref(false);
const scheduledRest = ref(
  initialCachedSnapshot?.town?.scheduledRest === "nap" || initialCachedSnapshot?.town?.scheduledRest === "sleep"
    ? initialCachedSnapshot.town.scheduledRest
    : "none",
); // "none" | "nap" | "sleep"
const wakingAll = ref(false);
const wakingNpcId = ref("");

// Minimal Glass HUD popovers & Quick-Dispatch Bar
const topHudRef = ref(null);
const bottomHudRef = ref(null);
let hudObserver = null;
const alertPopoverOpen = ref(false);
const settingsPopoverOpen = ref(false);
const quickDraft = ref("");
const quickPosting = ref(false);
const landscapeDockExpanded = ref(false);
const isCompactViewport = ref(typeof window !== "undefined" && window.innerWidth <= 767);
const mobileDrawerSheetHeight = ref(0);

// Active Overlay / Modal state
const selectedNpcId = ref("");
const drawerInitialTab = ref("chat");
const drawerInitialDraft = ref("");
const activeModal = ref(""); // "" | "map" | "board" | "tavern" | "chronicle" | "trophy"
const mapModalKind = ref("territory"); // "territory" | "star"
const boardInitialAssignees = ref([]);
const boardInitialPrompt = ref("");

const anyModalOpen = computed(() => Boolean(activeModal.value) || Boolean(props.taskDetailOpen));

function computeDeskTier(count) {
  const n = Number.isFinite(Number(count)) ? Math.max(1, Math.floor(Number(count))) : 4;
  return Math.max(4, Math.min(12, Math.ceil(n / 2) * 2));
}

const layoutCitizenCount = computed(() => {
  const snapCount = Array.isArray(npcs.value) ? npcs.value.length : 0;
  const matchedGroup =
    props.group && (!props.group.id || !props.groupId || props.group.id === props.groupId)
      ? props.group
      : null;
  const groupCount = Array.isArray(matchedGroup?.employees) ? matchedGroup.employees.length : 0;
  return Math.max(1, snapCount || groupCount || 4);
});

const currentLayout = shallowRef(
  generateOfficeLayout(props.groupId || "default-group", 0, layoutCitizenCount.value),
);

const VIEWPORT_HEARTBEAT_MS = 60_000;
const VIEWPORT_REQUEST_TIMEOUT_MS = 30_000;
const VIEWPORT_RETRY_DELAY_MS = 1_200;
let engine = null;
let preFocusCamera = null;
let mountToken = 0;
let snapshotToken = 0;
let snapshotFetchInFlight = false;
let snapshotFetchGroupId = "";
let lastGroupEmployeesGroupId = props.groupId || "";
let lastGroupEmployeesSig = buildGroupEmployeesSignature(props.group, props.groupId);
let npcsMovementDirty = false;
let lastViewportPayloadKey = "";
let lastTownEventSeq = props.townEvent?.__townQueue ? (Number(props.townEvent.seq) || 0) : 0;
const recentBubbleIds = new Set();
let pendingPaintRaf = 0;
let pendingPaintTimer = 0;
let pendingPaintResolve = null;
let disposed = false;
let clockTimer = 0;
let viewportHeartbeatTimer = 0;
let viewportRetryTimer = 0;

const groupName = computed(() => resolveGroupDisplayName(props.group, snapshot.value));
const entryLoadingText = computed(() => formatTownEntryLoadingText(groupName.value));
const phaseInfo = computed(() => getDayPhaseInfo(dayPhase.value));
const weatherInfo = computed(() => getWeatherInfo(weather.value));
const clockText = computed(() => formatTownHour(townHour.value));
const floorplanLabel = computed(() => formatOfficeFloorplanLabel(currentLayout.value));
const quickPlaceholder = computed(() =>
  props.readonly
    ? "只读模式 · 点击空间设施或同事自由探索工作室"
    : isCompactViewport.value
      ? "发任务给团队，@同事直派…"
      : "发布任务给团队，回车自动分单，@指定同事…",
);

const residentModeDesc = computed(
  () => RESIDENT_MODE_OPTIONS.find((opt) => opt.id === residentMode.value)?.desc || "",
);
const styleOptions = computed(() =>
  OFFICE_ENGINE_STYLES.map((id) => ({
    ...OFFICE_ENGINE_STYLE_META[id],
  })),
);

const mergedEmployees = computed(() => {
  const byId = new Map();
  for (const e of props.group?.employees || []) {
    const isSleeping = Boolean(e.sleeping);
    byId.set(e.id, {
      employeeId: e.id,
      id: e.id,
      name: e.name,
      avatar: e.avatar || "",
      ownerId: e.ownerId || "",
      mine: Boolean(e.mine),
      sleeping: isSleeping,
      moodWeather: e.moodWeather || "",
      zone: isSleeping ? "bedroom" : "plaza",
      activity: isSleeping ? "sleep" : "idle",
      priority: isSleeping ? "sleeping" : "autonomous",
      restState: isSleeping ? "sleep" : "none",
    });
  }
  for (const n of npcs.value || []) {
    const prev = byId.get(n.employeeId) || {};
    byId.set(n.employeeId, {
      ...prev,
      ...n,
      id: n.employeeId,
    });
  }
  return [...byId.values()];
});

const currentGroupEmployeeIds = computed(() => {
  const ids = new Set();
  for (const e of props.group?.employees || []) {
    if (e?.id) ids.add(e.id);
  }
  for (const n of npcs.value || []) {
    if (n?.employeeId) ids.add(n.employeeId);
  }
  return ids;
});

const ownedEmployeeIds = computed(() => {
  const ids = new Set();
  for (const e of props.myEmployees || []) {
    if (e?.id && e.mine) ids.add(e.id);
  }
  return ids;
});

function formatUnreadBadge(count) {
  return count > 99 ? "99+" : String(count);
}

// Live SSE-updated owned bots with unread 1v1 messages (current group first, then other owned bots).
const unreadChatBots = computed(() => {
  const inGroup = currentGroupEmployeeIds.value;
  const items = [];
  for (const e of props.myEmployees || []) {
    if (!e?.id || !e.mine) continue;
    const unreadCount = Math.max(0, Number(e.unread) || 0);
    if (unreadCount <= 0) continue;
    const name = e.name || "热心市民";
    const attention = Math.max(0, Number(e.attentionTasks) || 0);
    const running = Math.max(0, Number(e.inProgressTasks ?? e.runningTasks) || 0);
    const titleParts = [`点击打开与「${name}」的对话`, `${unreadCount} 条未读`];
    if (attention > 0) titleParts.push(`${attention} 项待处理`);
    if (running > 0) titleParts.push(`${running} 项运行中`);
    items.push({
      id: e.id,
      name,
      avatar: e.avatar || "",
      unread: unreadCount,
      badge: formatUnreadBadge(unreadCount),
      attentionTasks: attention,
      runningTasks: running,
      inCurrentGroup: inGroup.has(e.id),
      title: titleParts.join(" · "),
    });
  }
  items.sort((a, b) => {
    if (a.inCurrentGroup !== b.inCurrentGroup) return a.inCurrentGroup ? -1 : 1;
    const aAttn = a.attentionTasks > 0 ? 1 : 0;
    const bAttn = b.attentionTasks > 0 ? 1 : 0;
    if (aAttn !== bAttn) return bAttn - aAttn;
    if (a.unread !== b.unread) return b.unread - a.unread;
    return a.name.localeCompare(b.name, "zh-CN");
  });
  return items;
});

const selectedNpc = computed(() => {
  if (!selectedNpcId.value) return null;
  return mergedEmployees.value.find((n) => n.employeeId === selectedNpcId.value) || null;
});

const runningCount = computed(() =>
  mergedEmployees.value.filter(
    (n) =>
      n.priority === "task_running" ||
      n.priority === "task_attention" ||
      Boolean(
        n.task &&
          (n.task.status === "running" ||
            n.task.status === "recovering" ||
            n.task.status === "queued" ||
            n.task.needsAttention),
      ),
  ).length,
);

const restingCount = computed(() =>
  mergedEmployees.value.filter(
    (n) => !n.sleeping && (n.restState === "nap" || n.restState === "sleep"),
  ).length,
);

const sleepingOrRestingCount = computed(() =>
  mergedEmployees.value.filter(
    (n) => Boolean(n.sleeping) || n.restState === "nap" || n.restState === "sleep",
  ).length,
);

// Strictly real EmployeeTasks in waiting/approval state — NEVER casual B-track side quests!
const urgentItems = computed(() => {
  const list = [];
  const seen = new Set();
  for (const member of props.workMembers || []) {
    for (const task of member.tasks || []) {
      if (needsAttention(task.status)) {
        seen.add(task.id);
        list.push({
          taskId: task.id,
          employeeId: member.id,
          employeeName: member.name || "成员",
          employeeAvatar: member.avatar || "",
          title: taskDisplayTitle(task),
          status: task.status,
        });
      }
    }
  }
  for (const n of mergedEmployees.value) {
    if (n.task?.needsAttention && n.task.taskId && !seen.has(n.task.taskId)) {
      seen.add(n.task.taskId);
      list.push({
        taskId: n.task.taskId,
        employeeId: n.employeeId,
        employeeName: n.name,
        employeeAvatar: n.avatar,
        title: n.task.title || "等待你处理",
        status: n.task.status || "waiting",
      });
    }
  }
  return list;
});

watch(
  () => urgentItems.value.length,
  (count) => {
    if (count === 0) alertPopoverOpen.value = false;
  },
);

const budgetPercent = computed(() => {
  const b = budgetInfo.value;
  if (!b || !b.dailyCap) return 0;
  return Math.min(100, Math.round((b.usedTokens / b.dailyCap) * 100));
});

function syncLayout(groupId, citizenCount, { pushToEngine = true } = {}) {
  const safeGid = String(groupId || props.groupId || "default-group").trim() || "default-group";
  const safeCount = Math.max(1, Number.isFinite(Number(citizenCount)) ? Math.floor(Number(citizenCount)) : 4);
  const cur = currentLayout.value;
  const sameLayout =
    cur &&
    cur.groupId === safeGid &&
    cur.layoutSeed === 0 &&
    (cur.desks?.length || 0) === computeDeskTier(safeCount);
  if (sameLayout) return cur;

  const next = generateOfficeLayout(safeGid, 0, safeCount);
  currentLayout.value = next;
  if (pushToEngine && engine) {
    engine.setLayout(next);
  }
  return next;
}

function syncWallClock(day) {
  const clock = computeTownClock(Date.now());
  townHour.value = clock.townHour;
  dayPhase.value = clock.dayPhase;
  if (typeof day === "number" && Number.isFinite(day)) townDay.value = day;
}

function scheduleClockTick() {
  clearTimeout(clockTimer);
  if (disposed) return;
  const now = new Date();
  const delayMs = Math.max(250, (60 - now.getSeconds()) * 1000 - now.getMilliseconds() + 60);
  clockTimer = setTimeout(() => {
    syncWallClock();
    scheduleClockTick();
  }, delayMs);
}

function syncSnapshotCache(gid = props.groupId, extra = {}) {
  const targetGid = String(gid || "").trim();
  const base = snapshot.value;
  if (!targetGid || !base) return;
  if (base.groupId && base.groupId !== targetGid) return;
  const cachedSnap = {
    ...base,
    groupId: targetGid,
    groupName: groupName.value || base.groupName || "",
    npcs: Array.isArray(npcs.value) ? npcs.value.map((n) => ({ ...n })) : [],
    trophies: Array.isArray(trophies.value) ? [...trophies.value] : [],
    unreadChronicle: Boolean(unreadChronicle.value),
    ...(extra.latestChronicle !== undefined ? { latestChronicle: extra.latestChronicle } : {}),
    town: base.town
      ? {
          ...base.town,
          groupId: targetGid,
          townDay: townDay.value,
          weather: weather.value,
          vividness: vividness.value,
          residentMode: residentMode.value,
          showResidents: residentMode.value !== "off",
          scheduledRest: scheduledRest.value,
          activeEvent: activeWorldEvent.value,
          budget: budgetInfo.value || base.town.budget,
        }
      : base.town,
  };
  townSnapshotCache.set(targetGid, cachedSnap);
}

function applySnapshotData(snap, { persistCache = true } = {}) {
  if (!snap) return;
  snapshot.value = snap;
  if (snap.town) {
    syncWallClock(snap.town.townDay);
    weather.value = snap.town.weather || "partly_cloudy";
    scheduledRest.value = snap.town.scheduledRest === "nap" || snap.town.scheduledRest === "sleep"
      ? snap.town.scheduledRest
      : "none";
    vividness.value = snap.town.vividness || DEFAULT_VIVIDNESS_TIER;
    residentMode.value = resolveResidentModeFromTown(snap.town);
    activeWorldEvent.value = snap.town.activeEvent || null;
    budgetInfo.value = snap.town.budget || null;
  } else {
    syncWallClock();
  }
  npcs.value = Array.isArray(snap.npcs) ? snap.npcs.map((n) => ({ ...n })) : [];
  npcsMovementDirty = false;
  trophies.value = Array.isArray(snap.trophies) ? [...snap.trophies] : [];
  unreadChronicle.value = Boolean(snap.unreadChronicle);

  const targetGid = snap.groupId || props.groupId;
  if (persistCache && targetGid) {
    syncSnapshotCache(targetGid);
  }
  syncLayout(targetGid, layoutCitizenCount.value, { pushToEngine: true });
  engine?.setResidentMode(residentMode.value);
  const resolvedName = resolveGroupDisplayName(props.group, snap);
  engine?.applySnapshot(resolvedName ? { ...snap, groupName: resolvedName } : snap);
}

const snapshotReads = liveRead(readSnapshot);
function fetchSnapshot() { return snapshotReads(props.groupId); }
async function readSnapshot(signal) {
  if (!props.api || !props.groupId) return;
  const targetGroupId = props.groupId;
  const reqToken = ++snapshotToken;
  snapshotFetchInFlight = true;
  snapshotFetchGroupId = targetGroupId;
  loading.value = !snapshot.value;
  loadError.value = "";
  try {
    const snap = await props.api(`/groups/${encodeURIComponent(targetGroupId)}/town/snapshot`, "GET", undefined, { signal });
    if (disposed || reqToken !== snapshotToken) return;
    if (snap) {
      applySnapshotData(snap);
    }
    if (!isViewportHeartbeatActive()) {
      void reportViewport({ hidden: true, mode: "town" }, { force: true });
    }
  } catch (e) {
    if (!disposed && reqToken === snapshotToken) loadError.value = e?.message || "加载工作室状态失败";
  } finally {
    if (reqToken === snapshotToken) {
      snapshotFetchInFlight = false;
    }
    if (!disposed && reqToken === snapshotToken) loading.value = false;
  }
}

function isViewportHeartbeatActive() {
  return (
    !disposed
    && Boolean(props.active)
    && !anyModalOpen.value
    && !(typeof document !== "undefined" && document.hidden)
  );
}

function getCurrentViewportSummary() {
  if (engine && typeof engine.getViewportSummary === "function") {
    return engine.getViewportSummary();
  }
  return {
    focusedNpcId: selectedNpcId.value || null,
    hidden: !isViewportHeartbeatActive(),
    mode: "town",
  };
}

function buildLiveSnapshotForEngine() {
  const base = snapshot.value;
  if (!base) return null;
  const liveNpcs = npcs.value?.length ? npcs.value : base.npcs;
  return {
    ...base,
    groupName: groupName.value || base.groupName || "",
    npcs: liveNpcs,
    town: base.town
      ? {
          ...base.town,
          weather: weather.value,
          vividness: vividness.value,
          residentMode: residentMode.value,
          showResidents: residentMode.value !== "off",
          scheduledRest: scheduledRest.value,
          activeEvent: activeWorldEvent.value,
        }
      : base.town,
  };
}

function clearViewportRetry() {
  clearTimeout(viewportRetryTimer);
  viewportRetryTimer = 0;
}

async function reportViewport(summary, { force = false, allowDuringUnmount = false, isRetry = false } = {}) {
  if ((disposed && !allowDuringUnmount) || !props.api || !props.groupId) return;
  const targetGroupId = props.groupId;
  const payload = {
    ...summary,
    focusedNpcId: selectedNpcId.value || null,
    hidden: summary?.hidden !== undefined
      ? Boolean(summary.hidden)
      : (!props.active || anyModalOpen.value || (typeof document !== "undefined" && document.hidden)),
    mode: summary?.mode || "town",
  };
  const key = `${targetGroupId}|${JSON.stringify(payload)}`;
  if (!force && key === lastViewportPayloadKey) return;
  clearViewportRetry();
  try {
    await props.api(
      `/groups/${encodeURIComponent(targetGroupId)}/town/viewport`,
      "POST",
      payload,
      { timeout: VIEWPORT_REQUEST_TIMEOUT_MS },
    );
    if (!disposed && props.groupId === targetGroupId) lastViewportPayloadKey = key;
  } catch (err) {
    // Do not poison lastViewportPayloadKey on transient errors so retries/heartbeats succeed.
    // After an HTTP/2 ping failure or brief network blip, retry once on a fresh connection.
    const online = typeof navigator === "undefined" || navigator.onLine !== false;
    if (!disposed && !allowDuringUnmount && !isRetry && online && props.groupId === targetGroupId && err?.network && !err?.aborted) {
      clearViewportRetry();
      viewportRetryTimer = setTimeout(() => {
        viewportRetryTimer = 0;
        if (disposed || props.groupId !== targetGroupId) return;
        const nextSummary = isViewportHeartbeatActive()
          ? getCurrentViewportSummary()
          : { hidden: true, mode: "town" };
        void reportViewport(nextSummary, { force: true, isRetry: true });
      }, VIEWPORT_RETRY_DELAY_MS);
    }
  }
}

function syncViewportHeartbeat() {
  clearInterval(viewportHeartbeatTimer);
  viewportHeartbeatTimer = 0;
  if (!isViewportHeartbeatActive() || !props.groupId) return;
  viewportHeartbeatTimer = setInterval(() => {
    if (!isViewportHeartbeatActive()) {
      syncViewportHeartbeat();
      return;
    }
    void reportViewport(getCurrentViewportSummary(), { force: true });
  }, VIEWPORT_HEARTBEAT_MS);
}

function isCompactMobileViewport() {
  return typeof window !== "undefined" && window.innerWidth <= 767;
}

function computeTopHudInsetPx() {
  const rectH = topHudRef.value?.getBoundingClientRect?.().height;
  if (Number.isFinite(rectH) && rectH > 0) return Math.round(rectH + 8);
  return isCompactMobileViewport() ? 96 : 56;
}

function syncPixelHudInsets() {
  if (!engine?.setHudInsets || !stageEl.value || !topHudRef.value || !bottomHudRef.value) return;
  const stage = stageEl.value.getBoundingClientRect();
  if (!stage.height) return;
  const top = Math.ceil(topHudRef.value.getBoundingClientRect().bottom - stage.top) + 6;
  const bottom = Math.ceil(stage.bottom - bottomHudRef.value.getBoundingClientRect().top) + 6;
  engine.setHudInsets({ top, bottom });
}

function syncEngineViewportInsets() {
  if (!engine || typeof engine.setViewportInsets !== "function") return;
  if (selectedNpcId.value && isCompactMobileViewport()) {
    const fallbackBottom = Math.round((typeof window !== "undefined" ? window.innerHeight : 844) * 0.58);
    const bottom = mobileDrawerSheetHeight.value > 0 ? mobileDrawerSheetHeight.value : fallbackBottom;
    engine.setViewportInsets({
      top: computeTopHudInsetPx(),
      right: 0,
      bottom,
      left: 0,
    });
  } else {
    engine.setViewportInsets({ top: 0, right: 0, bottom: 0, left: 0 });
  }
}

function onDrawerSheetHeight(heightPx) {
  const next = Number.isFinite(Number(heightPx)) ? Math.max(0, Math.round(Number(heightPx))) : 0;
  const prev = mobileDrawerSheetHeight.value;
  mobileDrawerSheetHeight.value = next;
  syncEngineViewportInsets();
  if (selectedNpcId.value && next > 0 && isCompactMobileViewport() && (prev <= 0 || Math.abs(next - prev) >= 12)) {
    engine?.flyToNpc(selectedNpcId.value);
  }
}

function openNpcDrawer(empId, opts = {}) {
  if (!empId) return;
  if (npcsMovementDirty) {
    npcsMovementDirty = false;
    npcs.value = (npcs.value || []).slice();
  }
  const wasClosed = !selectedNpcId.value;
  alertPopoverOpen.value = false;
  settingsPopoverOpen.value = false;
  landscapeDockExpanded.value = false;
  activeModal.value = "";
  if (wasClosed && engine && typeof engine.getCamera === "function") {
    preFocusCamera = engine.getCamera();
  }
  selectedNpcId.value = empId;
  drawerInitialTab.value = opts.tab || "chat";
  drawerInitialDraft.value = opts.draft || "";
  if (isCompactMobileViewport() && mobileDrawerSheetHeight.value <= 0) {
    mobileDrawerSheetHeight.value = Math.round(window.innerHeight * 0.58);
  }
  syncEngineViewportInsets();
  engine?.setSelectedNpcId(empId);
  engine?.setFocusedNpcId(empId);
  engine?.flyToNpc(empId);
}

function closeNpcDrawer() {
  selectedNpcId.value = "";
  mobileDrawerSheetHeight.value = 0;
  drawerInitialDraft.value = "";
  engine?.setSelectedNpcId(null);
  engine?.setFocusedNpcId(null);
  engine?.setViewportInsets?.({ top: 0, right: 0, bottom: 0, left: 0 });
  if (preFocusCamera) {
    const cam = preFocusCamera;
    preFocusCamera = null;
    engine?.restoreCamera?.(cam);
  }
}

function openTownMap(kind = "territory") {
  alertPopoverOpen.value = false;
  settingsPopoverOpen.value = false;
  mapModalKind.value = kind === "star" ? "star" : "territory";
  activeModal.value = "map";
  emit("refresh-work");
}

function onMapSelectBot(employeeId) {
  activeModal.value = "";
  if (employeeId) {
    openNpcDrawer(employeeId);
  }
}

function openBoard(opts = {}) {
  alertPopoverOpen.value = false;
  settingsPopoverOpen.value = false;
  boardInitialAssignees.value = opts.assigneeIds ? [...opts.assigneeIds] : [];
  boardInitialPrompt.value = opts.prompt || "";
  activeModal.value = "board";
}

function openTavern() {
  alertPopoverOpen.value = false;
  settingsPopoverOpen.value = false;
  activeModal.value = "tavern";
}

function openChronicle() {
  alertPopoverOpen.value = false;
  settingsPopoverOpen.value = false;
  activeModal.value = "chronicle";
}

function openTrophyShelf() {
  alertPopoverOpen.value = false;
  settingsPopoverOpen.value = false;
  activeModal.value = "trophy";
}

function applyCameraPreset(presetId) {
  if (!selectedNpcId.value) preFocusCamera = null;
  activePreset.value = presetId || "overview";
  engine?.flyToPreset(activePreset.value);
}

function handleZoneSelect(zoneObj) {
  if (!zoneObj) return;
  switch (zoneObj.action) {
    case "territory_map":
      openTownMap("territory");
      return;
    case "star_map":
      openTownMap("star");
      return;
    case "tavern":
      openTavern();
      return;
    case "board":
    case "desks":
      openBoard();
      return;
    case "trophies":
      openTrophyShelf();
      return;
    case "lounge":
      applyCameraPreset("lounge");
      return;
    case "bedroom":
      applyCameraPreset("bedroom");
      emit(
        "notice",
        sleepingOrRestingCount.value > 0
          ? `🌙 温馨卧室 · 当前有 ${sleepingOrRestingCount.value} 位同事正在休息`
          : "🛏️ 温馨卧室 · 午休与夜间会自动休息，有任务不会打断",
      );
      return;
    default:
      if (zoneObj.zone) engine?.flyToZone(zoneObj.zone);
  }
}

function handleResidentSelect(actor) {
  const id = actor?.id || "";
  if (id === "resident:guild_maid") openBoard();
  else if (id === "resident:tavern_keeper") openTavern();
  else if (id === "resident:postman") openChronicle();
}

function handleTrophySelect(trophy) {
  if (trophy?.source === "real_task" && trophy.taskId) {
    const memberId =
      trophy.employeeIds?.[0] ||
      (props.workMembers || []).find((m) => (m.tasks || []).some((t) => t.id === trophy.taskId))?.id;
    if (memberId) {
      emit("open-task", { employeeId: memberId, taskId: trophy.taskId, title: trophy.subtitle || trophy.title });
      return;
    }
  }
  openTrophyShelf();
}

function handleAlertPointerClick(actor) {
  const empId = actor?.id;
  if (!empId) return;
  const hit = urgentItems.value.find((u) => u.employeeId === empId);
  if (hit) {
    emit("open-task", { employeeId: hit.employeeId, taskId: hit.taskId, title: hit.title });
    return;
  }
  const npc = mergedEmployees.value.find((n) => n.employeeId === empId);
  if (npc?.task?.taskId) {
    emit("open-task", { employeeId: empId, taskId: npc.task.taskId, title: npc.task.title });
  } else {
    openNpcDrawer(empId, { tab: "tasks" });
  }
}

function parseMentionedEmployeeIds(text) {
  const ids = [];
  for (const emp of mergedEmployees.value) {
    if (emp.sleeping || !emp.name) continue;
    if (text.includes(`@${emp.name}`)) {
      ids.push(emp.employeeId);
    }
  }
  return ids;
}

async function submitQuickDispatch() {
  const text = quickDraft.value.trim();
  if (!text || props.readonly || quickPosting.value || !props.api || !props.groupId) return;
  quickPosting.value = true;
  try {
    const targetEmployeeIds = parseMentionedEmployeeIds(text);
    const payload = {
      text,
      ...(targetEmployeeIds.length ? { targetEmployeeIds } : {}),
    };
    await props.api(`/groups/${encodeURIComponent(props.groupId)}/town/board-post`, "POST", payload);
    quickDraft.value = "";
    emit("refresh-group");
    emit("refresh-work");
    emit("notice", targetEmployeeIds.length ? "任务已直派给指定同事" : "任务已发往看板，团队正自动认领");
  } catch (e) {
    emit("error", e?.message || "发布任务失败");
  } finally {
    quickPosting.value = false;
  }
}

function onQuickKeydown(event) {
  if (isImeEvent(event)) return;
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    void submitQuickDispatch();
  }
}

function destroyEngine() {
  hudObserver?.disconnect();
  hudObserver = null;
  if (engine) {
    try {
      engine.destroy();
    } catch {}
    engine = null;
  }
}

const engineCallbacks = {
  onSelectNpc(actor) {
    if (actor?.id) openNpcDrawer(actor.id);
  },
  onSelectResident(actor) {
    handleResidentSelect(actor);
  },
  onSelectZone(zoneObj) {
    handleZoneSelect(zoneObj);
  },
  onSelectEmpty() {
    if (selectedNpcId.value) closeNpcDrawer();
  },
  onSelectTrophy(trophy) {
    handleTrophySelect(trophy);
  },
  onClickAlertPointer(actor) {
    handleAlertPointerClick(actor);
  },
  onViewportChange(summary) {
    void reportViewport(summary);
  },
  onAssetLoadState(state) {
    if (!state || activeEngineStyle.value !== "25d") return;
    stage25dReady.value = Boolean(state.ready);
    if (Number.isFinite(state.pct)) {
      stage25dLoadPct.value = Math.max(0, Math.min(100, Math.round(state.pct)));
    }
  },
};

function cancelPendingPaint() {
  if (pendingPaintRaf && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(pendingPaintRaf);
  }
  pendingPaintRaf = 0;
  if (pendingPaintTimer) {
    clearTimeout(pendingPaintTimer);
  }
  pendingPaintTimer = 0;
  if (pendingPaintResolve) {
    const resolve = pendingPaintResolve;
    pendingPaintResolve = null;
    resolve();
  }
}

function waitForNextPaint() {
  cancelPendingPaint();
  if (
    typeof requestAnimationFrame !== "function"
    || (typeof document !== "undefined" && document.hidden)
  ) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    pendingPaintResolve = resolve;
    pendingPaintRaf = requestAnimationFrame(() => {
      pendingPaintRaf = 0;
      pendingPaintTimer = setTimeout(() => {
        pendingPaintTimer = 0;
        pendingPaintResolve = null;
        resolve();
      }, 0);
    });
  });
}

async function mountOfficeEngine(targetStyle) {
  if (disposed) return;
  const token = ++mountToken;
  let desired = normalizeOfficeStyle(targetStyle, DEFAULT_OFFICE_STYLE);

  cancelPendingPaint();
  destroyEngine();
  switchingStyle.value = true;
  if (desired === "pixel") {
    stage25dReady.value = true;
    stage25dLoadPct.value = 100;
  } else if (typeof Image !== "undefined") {
    stage25dReady.value = false;
    stage25dLoadPct.value = 0;
  }

  try {
    let factory = null;
    const resolved = desired;

    if (resolved === "25d") {
      const { createOfficeEngine25D } = await import("./office-engine-25d.js");
      if (disposed || token !== mountToken) return;
      factory = createOfficeEngine25D;
    } else if (resolved === "pixel") {
      const { createOfficeEnginePixel } = await import("./office-engine-pixel.js");
      if (disposed || token !== mountToken) return;
      factory = createOfficeEnginePixel;
    }

    activeEngineStyle.value = resolved;
    await nextTick();
    if (disposed || token !== mountToken || !factory) return;
    await waitForNextPaint();
    if (disposed || token !== mountToken || !factory) return;

    const layout = syncLayout(props.groupId, layoutCitizenCount.value, { pushToEngine: false });
    const matchedGroupEmployees =
      props.group && (!props.group.id || !props.groupId || props.group.id === props.groupId) && Array.isArray(props.group.employees)
        ? props.group.employees
        : [];
    const options = {
      layout,
      groupId: props.groupId || layout.groupId,
      groupName: groupName.value,
      layoutSeed: 0,
      citizenCount: layoutCitizenCount.value,
      initialEmployees: matchedGroupEmployees.length ? matchedGroupEmployees : (npcs.value || []),
      residentMode: residentMode.value,
      showResidents: residentMode.value !== "off",
      residents: TOWN_RESIDENTS,
      pickResidentLine,
      resolveTownAvatar,
      callbacks: engineCallbacks,
    };

    if (!stageCanvas.value) return;
    engine = factory(stageCanvas.value, options);

    if (disposed || token !== mountToken) {
      destroyEngine();
      return;
    }

    activePreset.value = "overview";
    engine.setResidentMode(residentMode.value);
    const liveSnap = buildLiveSnapshotForEngine();
    if (liveSnap) {
      engine.applySnapshot(liveSnap);
    }
    if (resolved === "25d") {
      const loadState = engine.getAssetLoadState?.();
      if (loadState) {
        stage25dReady.value = Boolean(loadState.ready);
        if (Number.isFinite(loadState.pct)) {
          stage25dLoadPct.value = Math.max(0, Math.min(100, Math.round(loadState.pct)));
        }
      } else if (typeof Image === "undefined") {
        stage25dReady.value = true;
        stage25dLoadPct.value = 100;
      }
    }
    if (selectedNpcId.value) {
      engine.setSelectedNpcId(selectedNpcId.value);
      engine.setFocusedNpcId(selectedNpcId.value);
    }
    if (resolved === "pixel") {
      syncPixelHudInsets();
      if (typeof ResizeObserver !== "undefined") {
        hudObserver = new ResizeObserver(syncPixelHudInsets);
        hudObserver.observe(topHudRef.value);
        hudObserver.observe(bottomHudRef.value);
      }
    }
    syncEngineViewportInsets();
    engine.resize();
    if (selectedNpcId.value && isCompactMobileViewport()) {
      engine.flyToNpc(selectedNpcId.value);
    }
    if (!props.active || anyModalOpen.value) {
      engine.pause();
    } else {
      lastViewportPayloadKey = "";
      void reportViewport(getCurrentViewportSummary(), { force: true });
      syncViewportHeartbeat();
    }
  } catch (e) {
    if (!disposed && token === mountToken) {
      stage25dReady.value = true;
      loadError.value = e?.message || "工作室视图引擎初始化失败";
    }
  } finally {
    if (!disposed && token === mountToken) {
      switchingStyle.value = false;
    }
  }
}

function selectOfficeStyle(style) {
  const normalized = officeStylePref.selectStyle(style, props.user);
  requestedStyle.value = normalized;
  emit("update:office-style", normalized);
  if (normalized === activeEngineStyle.value && engine) return;
  preFocusCamera = null;
  lastViewportPayloadKey = "";
  void mountOfficeEngine(normalized);
}

async function updateTownSetting(patch) {
  if (props.readonly || savingSettings.value) return;
  savingSettings.value = true;
  const body = { ...patch };
  if (patch.residentMode) {
    residentMode.value = patch.residentMode;
    body.showResidents = patch.residentMode !== "off";
    engine?.setResidentMode(patch.residentMode);
  }
  if (patch.vividness) {
    vividness.value = patch.vividness;
  }
  try {
    const res = await props.api(`/groups/${encodeURIComponent(props.groupId)}/town/settings`, "POST", body);
    if (res) {
      if (res.vividness) vividness.value = res.vividness;
      residentMode.value = resolveResidentModeFromTown(res);
      engine?.setResidentMode(residentMode.value);
      if (res.budget) budgetInfo.value = res.budget;
      syncSnapshotCache(props.groupId);
    }
    if (isViewportHeartbeatActive()) {
      void reportViewport(getCurrentViewportSummary(), { force: true });
    }
    emit("notice", "工作室设置已更新");
  } catch (e) {
    emit("error", e?.message || "更新工作室设置失败");
  } finally {
    savingSettings.value = false;
  }
}

function resetTownCamera() {
  settingsPopoverOpen.value = false;
  preFocusCamera = null;
  activePreset.value = "overview";
  engine?.resetCamera(true);
}

function jumpToUrgent(item) {
  alertPopoverOpen.value = false;
  engine?.flyToNpc(item.employeeId);
  emit("open-task", { employeeId: item.employeeId, taskId: item.taskId, title: item.title });
}

function openUnreadEmployee(employeeId) {
  if (!employeeId || !ownedEmployeeIds.value.has(employeeId)) return;
  alertPopoverOpen.value = false;
  settingsPopoverOpen.value = false;
  activeModal.value = "";
  emit("open-private-employee", employeeId);
}

function onChronicleOpenTask(payload) {
  const taskId = payload?.taskId || payload?.id;
  if (!taskId) return;
  emit("open-task", {
    employeeId: payload?.employeeId || "",
    taskId,
    title: payload?.title || "",
    returnLabel: "返回晨报",
  });
}

function onChronicleOpenChat(payload) {
  const employeeId = typeof payload === "string" ? payload : payload?.employeeId;
  if (!employeeId) return;
  const draft = typeof payload === "object" && payload ? payload.draft || "" : "";
  activeModal.value = "";
  if (currentGroupEmployeeIds.value.has(employeeId)) {
    openNpcDrawer(employeeId, { tab: "chat", ...(draft ? { draft } : {}) });
    return;
  }
  if (ownedEmployeeIds.value.has(employeeId)) {
    emit("open-private-employee", employeeId);
  }
}

function onChronicleFocusNpc(payload) {
  const employeeId = typeof payload === "string" ? payload : payload?.employeeId;
  activeModal.value = "";
  if (!employeeId) return;
  alertPopoverOpen.value = false;
  settingsPopoverOpen.value = false;
  engine?.flyToNpc(employeeId);
}

function onChronicleMarkedRead() {
  unreadChronicle.value = false;
  if (snapshot.value) {
    snapshot.value = { ...snapshot.value, unreadChronicle: false };
  }
  syncSnapshotCache(props.groupId);
}

function upsertTrophy(trophy) {
  if (!trophy?.id) return;
  const list = [...(trophies.value || [])];
  const idx = list.findIndex((t) => t.id === trophy.id);
  if (idx >= 0) list[idx] = trophy;
  else list.push(trophy);
  trophies.value = list;
  syncSnapshotCache(props.groupId);
  engine?.triggerConfetti();
}

function sameNpcTask(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.taskId === b.taskId
    && a.status === b.status
    && a.title === b.title
    && Boolean(a.needsAttention) === Boolean(b.needsAttention)
  );
}

function forwardBubbleDeduped(bubble, groupId) {
  if (!bubble || !bubble.actorId) return;
  const bid = bubble.id ? String(bubble.id) : "";
  if (bid) {
    if (recentBubbleIds.has(bid)) return;
    recentBubbleIds.add(bid);
    if (recentBubbleIds.size > 48) {
      const oldest = recentBubbleIds.values().next().value;
      if (oldest !== undefined) recentBubbleIds.delete(oldest);
    }
  }
  engine?.applyEvent({ type: "npc_bubble", data: { groupId: groupId || props.groupId, bubble } });
}

function mergeNpcIntents(intents) {
  if (!Array.isArray(intents) || !intents.length) return;
  const curList = npcs.value || [];
  const selId = selectedNpcId.value;
  let needsReactiveUpdate = false;
  for (let i = 0; i < intents.length; i++) {
    const intent = intents[i];
    if (!intent?.employeeId) continue;
    let cur = null;
    for (let j = 0; j < curList.length; j++) {
      if (curList[j].employeeId === intent.employeeId) {
        cur = curList[j];
        break;
      }
    }
    if (!cur) {
      needsReactiveUpdate = true;
      break;
    }
    if (
      Number.isFinite(intent.stateVersion)
      && Number.isFinite(cur.stateVersion)
      && intent.stateVersion < cur.stateVersion
    ) {
      continue;
    }
    const nextTask = intent.task !== undefined ? (intent.task || undefined) : cur.task;
    const nextSleeping = intent.sleeping !== undefined ? Boolean(intent.sleeping) : Boolean(cur.sleeping);
    const nextRest = intent.restState !== undefined ? (intent.restState || "none") : (cur.restState || "none");
    const nextBed = intent.bedId !== undefined ? (intent.bedId || null) : (cur.bedId || null);
    const nextWake = intent.wakeOverrideUntil !== undefined ? (intent.wakeOverrideUntil || null) : (cur.wakeOverrideUntil || null);
    if (
      Boolean(cur.sleeping) !== nextSleeping
      || cur.priority !== intent.priority
      || (cur.restState || "none") !== nextRest
      || (cur.bedId || null) !== nextBed
      || (cur.wakeOverrideUntil || null) !== nextWake
      || (intent.task !== undefined && !sameNpcTask(cur.task, nextTask))
      || (selId === intent.employeeId && (
        cur.zone !== intent.zone
        || cur.activity !== intent.activity
        || (intent.moodWeather && cur.moodWeather !== intent.moodWeather)
      ))
    ) {
      needsReactiveUpdate = true;
      break;
    }
  }
  if (needsReactiveUpdate) {
    const byId = new Map(curList.map((n) => [n.employeeId, { ...n }]));
    for (let i = 0; i < intents.length; i++) {
      const intent = intents[i];
      if (!intent?.employeeId) continue;
      const cur = byId.get(intent.employeeId) || { employeeId: intent.employeeId };
      if (
        Number.isFinite(intent.stateVersion)
        && Number.isFinite(cur.stateVersion)
        && intent.stateVersion < cur.stateVersion
      ) {
        continue;
      }
      byId.set(intent.employeeId, {
        ...cur,
        ...(intent.sleeping !== undefined ? { sleeping: Boolean(intent.sleeping) } : {}),
        zone: intent.zone,
        slotId: intent.slotId,
        activity: intent.activity,
        priority: intent.priority,
        stateVersion: intent.stateVersion,
        companionId: intent.companionId,
        ...(intent.moodWeather ? { moodWeather: intent.moodWeather } : {}),
        ...(intent.task !== undefined ? { task: intent.task || undefined } : {}),
        ...(intent.restState !== undefined ? { restState: intent.restState || "none" } : {}),
        ...(intent.bedId !== undefined ? { bedId: intent.bedId || null } : {}),
        ...(intent.wakeOverrideUntil !== undefined ? { wakeOverrideUntil: intent.wakeOverrideUntil || null } : {}),
      });
    }
    npcsMovementDirty = false;
    const nextNpcs = [...byId.values()];
    npcs.value = nextNpcs;
    if (snapshot.value) {
      snapshot.value = { ...snapshot.value, npcs: nextNpcs };
    }
  } else {
    for (let i = 0; i < intents.length; i++) {
      const intent = intents[i];
      if (!intent?.employeeId) continue;
      for (let j = 0; j < curList.length; j++) {
        const cur = curList[j];
        if (cur.employeeId === intent.employeeId) {
          if (
            Number.isFinite(intent.stateVersion)
            && Number.isFinite(cur.stateVersion)
            && intent.stateVersion < cur.stateVersion
          ) {
            break;
          }
          if (
            cur.zone !== intent.zone
            || cur.slotId !== intent.slotId
            || cur.activity !== intent.activity
            || cur.stateVersion !== intent.stateVersion
            || cur.companionId !== intent.companionId
            || (intent.moodWeather && cur.moodWeather !== intent.moodWeather)
          ) {
            cur.zone = intent.zone;
            cur.slotId = intent.slotId;
            cur.activity = intent.activity;
            cur.stateVersion = intent.stateVersion;
            cur.companionId = intent.companionId;
            if (intent.moodWeather) cur.moodWeather = intent.moodWeather;
            npcsMovementDirty = true;
          }
          break;
        }
      }
    }
    if (npcsMovementDirty && snapshot.value && snapshot.value.npcs !== curList) {
      snapshot.value = { ...snapshot.value, npcs: curList };
    }
  }
  syncSnapshotCache(props.groupId);
}

async function handleWakeNpc(payload) {
  const empId = typeof payload === "string" ? payload : payload?.employeeId;
  const destination = typeof payload === "object" && payload?.destination === "coffee" ? "coffee" : "desk";
  if (props.readonly || !props.api || !props.groupId || !empId || wakingNpcId.value) return;
  const gid = props.groupId;
  const targetName = mergedEmployees.value.find((n) => n.employeeId === empId)?.name || "同事";
  wakingNpcId.value = empId;
  try {
    const res = await props.api(
      `/groups/${encodeURIComponent(gid)}/town/npcs/${encodeURIComponent(empId)}/wake`,
      "POST",
      { destination },
    );
    if (disposed || gid !== props.groupId || !res) return;
    if (res.intent) {
      mergeNpcIntents([res.intent]);
      engine?.applyEvent({ type: "npc_intent", data: { groupId: gid, intents: [res.intent] } });
    }
    if (res.bubble) {
      forwardBubbleDeduped(res.bubble, gid);
    }
    if (res.manualSleeping) {
      emit("notice", res.message || `${targetName} 当前处于手动休眠模式，请在私聊页手动解除`);
    } else if (res.woken) {
      emit("notice", destination === "coffee" ? `☕ 已叫醒 ${targetName} 去咖啡吧提神` : `☀️ 已叫醒 ${targetName} 回来干活`);
    } else if (res.alreadyAwake) {
      emit("notice", `${targetName} 已经醒着啦`);
    }
  } catch (e) {
    if (!disposed) emit("error", e?.message || "叫醒同事失败");
  } finally {
    if (wakingNpcId.value === empId) wakingNpcId.value = "";
  }
}

async function wakeAllResting() {
  if (props.readonly || !props.api || !props.groupId || wakingAll.value || restingCount.value === 0) return;
  const gid = props.groupId;
  wakingAll.value = true;
  try {
    const res = await props.api(`/groups/${encodeURIComponent(gid)}/town/wake-all`, "POST", { destination: "desk" });
    if (disposed || gid !== props.groupId || !res) return;
    if (Array.isArray(res.intents) && res.intents.length) {
      mergeNpcIntents(res.intents);
      engine?.applyEvent({ type: "npc_intent", data: { groupId: gid, intents: res.intents } });
    }
    if (Array.isArray(res.bubbles)) {
      for (const b of res.bubbles) forwardBubbleDeduped(b, gid);
    }
    const count = Array.isArray(res.wokenIds) ? res.wokenIds.length : 0;
    const skipped = Array.isArray(res.skippedManualSleepingIds) ? res.skippedManualSleepingIds.length : 0;
    if (count > 0) {
      emit("notice", skipped > 0 ? `☀️ 已叫醒 ${count} 位同事干活（${skipped} 位手动休眠已跳过）` : `☀️ 已叫醒 ${count} 位同事回来干活`);
    } else if (skipped > 0) {
      emit("notice", `当前仅剩 ${skipped} 位手动休眠同事，需在私聊页手动解除`);
    } else {
      emit("notice", "大家已经都醒着啦");
    }
  } catch (e) {
    if (!disposed) emit("error", e?.message || "全部叫醒失败");
  } finally {
    wakingAll.value = false;
  }
}

// Live SSE Town Event Handler (ZERO reconnect when switching 2.5D / Pixel; drains lossless queue in order!)
function handleTownEvent(ev) {
  if (!ev) return;
  const gid = ev.data?.groupId || ev.groupId;
  if (gid && gid !== props.groupId) return;

  if (ev.type === "town_snapshot" && ev.data) {
    applySnapshotData(ev.data);
    return;
  }

  if (ev.type === "npc_intent" && ev.data) {
    syncWallClock(ev.data.townDay);
    if (ev.data.weather) weather.value = ev.data.weather;
    if (ev.data.scheduledRest !== undefined) {
      scheduledRest.value = ev.data.scheduledRest === "nap" || ev.data.scheduledRest === "sleep"
        ? ev.data.scheduledRest
        : "none";
    }
    if (Array.isArray(ev.data.intents) && ev.data.intents.length) {
      mergeNpcIntents(ev.data.intents);
    } else {
      syncSnapshotCache(props.groupId);
    }
    engine?.applyEvent(ev);
    return;
  }

  if (ev.type === "npc_bubble") {
    const bubble = ev.data?.bubble || ev.data;
    if (bubble?.id && recentBubbleIds.has(String(bubble.id))) return;
    if (bubble?.id) {
      recentBubbleIds.add(String(bubble.id));
      if (recentBubbleIds.size > 48) {
        const oldest = recentBubbleIds.values().next().value;
        if (oldest !== undefined) recentBubbleIds.delete(oldest);
      }
    }
    engine?.applyEvent(ev);
    return;
  }

  if (ev.type === "npc_encounter_script" && ev.data?.script) {
    engine?.playEncounterScript(ev.data.script);
    return;
  }

  if (ev.type === "board_reactions" && ev.data?.reactions) {
    latestBoardReactions.value = ev.data.reactions;
    engine?.triggerBoardReactions(ev.data.reactions);
    return;
  }

  if (ev.type === "town_event" && ev.data) {
    if ("event" in ev.data) {
      activeWorldEvent.value = ev.data.event || null;
    }
    if (ev.data.weather) weather.value = ev.data.weather;
    syncWallClock(ev.data.townDay);
    syncSnapshotCache(props.groupId);
    engine?.applyEvent(ev);
    if (ev.data.event?.effect === "fireworks") engine?.triggerFireworks();
    else if (ev.data.event?.effect === "confetti") engine?.triggerConfetti();
    return;
  }

  if (ev.type === "town_chronicle" && ev.data?.chronicle) {
    unreadChronicle.value = true;
    if (snapshot.value) {
      snapshot.value = {
        ...snapshot.value,
        latestChronicle: ev.data.chronicle,
        unreadChronicle: true,
      };
    }
    syncSnapshotCache(props.groupId, { latestChronicle: ev.data.chronicle });
    engine?.applyEvent(ev);
    return;
  }

  if (ev.type === "town_side_quest") {
    return;
  }

  if (ev.type === "town_trophy" && ev.data?.trophy) {
    upsertTrophy(ev.data.trophy);
    engine?.applyEvent(ev);
  }
}

watch(() => props.townEvent, (ev) => {
  if (!ev) return;
  if (ev.__townQueue && Array.isArray(ev.events)) {
    for (let i = 0; i < ev.events.length; i++) {
      const item = ev.events[i];
      const seq = Number(item?.__townSeq) || 0;
      if (seq > lastTownEventSeq) {
        lastTownEventSeq = seq;
        handleTownEvent(item);
      }
    }
    return;
  }
  handleTownEvent(ev);
});

watch(() => props.officeStyle, (nextPropStyle) => {
  const normalized = normalizeOfficeStyle(nextPropStyle, null);
  if (!normalized || normalized === requestedStyle.value) return;
  requestedStyle.value = normalized;
  officeStylePref.selectStyle(normalized, props.user);
  if (normalized !== activeEngineStyle.value || !engine) {
    void mountOfficeEngine(normalized);
  }
});

watch(() => groupMapUserKey(props.user), (nextKey, prevKey) => {
  if (prevKey && nextKey !== prevKey) {
    townSnapshotCache.clear();
  }
  if (normalizeOfficeStyle(props.officeStyle, null)) return;
  const synced = officeStylePref.syncUser(props.user);
  if (synced !== requestedStyle.value) {
    requestedStyle.value = synced;
    void mountOfficeEngine(synced);
  }
});

watch(() => props.groupId, (gid, prevGid) => {
  if (prevGid && snapshot.value) {
    syncSnapshotCache(prevGid);
  }
  snapshotReads.cancel();
  snapshotToken++;
  snapshotFetchInFlight = false;
  snapshotFetchGroupId = "";
  lastGroupEmployeesGroupId = gid || "";
  lastGroupEmployeesSig = buildGroupEmployeesSignature(props.group, gid);
  clearViewportRetry();
  lastViewportPayloadKey = "";
  lastTownEventSeq = props.townEvent?.__townQueue ? (Number(props.townEvent.seq) || 0) : 0;
  recentBubbleIds.clear();
  npcsMovementDirty = false;
  wakingAll.value = false;
  wakingNpcId.value = "";
  preFocusCamera = null;
  selectedNpcId.value = "";
  mobileDrawerSheetHeight.value = 0;
  landscapeDockExpanded.value = false;
  engine?.setViewportInsets?.({ top: 0, right: 0, bottom: 0, left: 0 });
  activeModal.value = "";
  quickDraft.value = "";
  latestBoardReactions.value = null;
  activePreset.value = "overview";
  loadError.value = "";

  const cached = gid ? townSnapshotCache.get(gid) : null;
  if (cached) {
    loading.value = false;
    applySnapshotData(cached, { persistCache: false });
  } else {
    scheduledRest.value = "none";
    snapshot.value = null;
    npcs.value = [];
    trophies.value = [];
    unreadChronicle.value = false;
    activeWorldEvent.value = null;
    syncLayout(gid, layoutCitizenCount.value, { pushToEngine: true });
  }
  syncViewportHeartbeat();
  void fetchSnapshot();
});

watch(groupName, (nextName) => {
  engine?.setGroupName?.(nextName);
});

watch(
  () => buildGroupEmployeesSignature(props.group, props.groupId),
  (nextSig) => {
    const gid = props.groupId || "";
    if (!gid) {
      lastGroupEmployeesGroupId = "";
      lastGroupEmployeesSig = null;
      return;
    }
    const prevSig = lastGroupEmployeesGroupId === gid ? lastGroupEmployeesSig : null;
    lastGroupEmployeesGroupId = gid;
    if (nextSig === null) return;
    lastGroupEmployeesSig = nextSig;
    const snapshotSig =
      snapshot.value && (!snapshot.value.groupId || snapshot.value.groupId === gid)
        ? buildGroupEmployeesSignature({ employees: snapshot.value.npcs })
        : null;
    if (
      shouldRefetchSnapshotForEmployees({
        groupId: gid,
        prevSig,
        nextSig,
        snapshotInFlight: snapshotFetchInFlight && snapshotFetchGroupId === gid,
        snapshotSig,
      })
    ) {
      void fetchSnapshot();
    }
  },
);

watch(
  [() => props.active, anyModalOpen],
  ([isActive, modalOpen]) => {
    syncViewportHeartbeat();
    if (!engine) {
      if (!isActive || modalOpen) {
        void reportViewport({ hidden: true, mode: "town" }, { force: true });
      }
      return;
    }
    if (isActive && !modalOpen) {
      // engine.resume() emits onViewportChange; force heartbeat so idle/deduped state always wakes backend
      engine.resume();
      if (!(typeof document !== "undefined" && document.hidden)) {
        void reportViewport(getCurrentViewportSummary(), { force: true });
      }
    } else {
      // engine.pause() already emits onViewportChange({ ..., hidden: true }) -> reportViewport()
      engine.pause();
    }
  },
);

function onVisibilityChange() {
  syncViewportHeartbeat();
  if (!document.hidden) {
    syncWallClock();
    scheduleClockTick();
    if (isViewportHeartbeatActive()) {
      void reportViewport(getCurrentViewportSummary(), { force: true });
    }
  } else {
    void reportViewport({ hidden: true, mode: "town" }, { force: true });
  }
}

function onViewportResize() {
  if (typeof window === "undefined") return;
  isCompactViewport.value = window.innerWidth <= 767;
  if (window.innerHeight > 500) {
    landscapeDockExpanded.value = false;
  }
  syncPixelHudInsets();
  syncEngineViewportInsets();
}

function closePopoversOnOutside(e) {
  const target = e.target;
  if (landscapeDockExpanded.value && !(target instanceof Element && target.closest(".hud-bc"))) {
    landscapeDockExpanded.value = false;
  }
  if (!alertPopoverOpen.value && !settingsPopoverOpen.value) return;
  if (target instanceof Element && target.closest(".hud-tr")) return;
  alertPopoverOpen.value = false;
  settingsPopoverOpen.value = false;
}

onMounted(() => {
  syncWallClock();
  scheduleClockTick();
  onViewportResize();
  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("resize", onViewportResize, { passive: true });
  void fetchSnapshot();
  void mountOfficeEngine(requestedStyle.value);
  syncViewportHeartbeat();
  document.addEventListener("pointerdown", closePopoversOnOutside);
});

onBeforeUnmount(() => {
  if (props.groupId && snapshot.value) {
    syncSnapshotCache(props.groupId);
  }
  if (props.groupId) {
    void reportViewport({ hidden: true, mode: "classic" }, { force: true, allowDuringUnmount: true });
  }
  disposed = true;
  mountToken++;
  snapshotReads.cancel();
  snapshotToken++;
  snapshotFetchInFlight = false;
  cancelPendingPaint();
  clearTimeout(clockTimer);
  clearViewportRetry();
  clearInterval(viewportHeartbeatTimer);
  viewportHeartbeatTimer = 0;
  document.removeEventListener("visibilitychange", onVisibilityChange);
  window.removeEventListener("resize", onViewportResize);
  document.removeEventListener("pointerdown", closePopoversOnOutside);
  destroyEngine();
});

defineExpose({ openNpcDrawer });
</script>

<template>
  <section
    ref="stageEl"
    class="office-stage"
    :data-town-theme="theme === 'ink-dark' ? 'dark' : 'light'"
    :data-office-style="activeEngineStyle"
    :aria-label="groupName ? `${groupName} 多视角实时空间` : '多视角实时空间'"
  >
    <!-- Dedicated 2.5D Vector & Flat Pixel Canvas -->
    <canvas
      :key="activeEngineStyle === 'pixel' ? 'pixel' : '25d'"
      ref="stageCanvas"
      class="stage-surface stage-canvas"
      :class="{ 'is-pixel': activeEngineStyle === 'pixel' }"
    ></canvas>

    <!-- 2.5D Illustrated Studio Loading Curtain (fades out cleanly once active assets settle; HUD stays usable) -->
    <div
      v-if="activeEngineStyle === '25d'"
      class="stage-25d-curtain"
      :class="{ 'is-ready': stage25dReady }"
      :aria-hidden="stage25dReady ? 'true' : undefined"
      role="status"
      aria-live="polite"
    >
      <div class="curtain-card">
        <div class="curtain-icon-wrap" aria-hidden="true">
          <svg class="curtain-studio-svg" viewBox="0 0 48 48" fill="none">
            <rect class="curtain-frame" x="6" y="10" width="36" height="28" rx="7" stroke="currentColor" stroke-width="2.2" />
            <path class="curtain-roof" d="M12 29L20.5 20.5L26.5 26.5L32 21L36 25" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" />
            <circle class="curtain-sun" cx="31.5" cy="17" r="2.6" fill="currentColor" />
          </svg>
        </div>
        <p class="curtain-title">正在布置漫画工作室…</p>
        <p v-if="groupName" class="curtain-sub truncate">{{ groupName }}</p>
        <div class="curtain-progress-track" aria-hidden="true">
          <span class="curtain-progress-fill" :style="{ width: Math.max(12, stage25dLoadPct) + '%' }"></span>
        </div>
      </div>
    </div>

    <!-- Loading / Style Switch Pill -->
    <div
      v-if="((loading && !snapshot) || switchingStyle) && !(activeEngineStyle === '25d' && !stage25dReady)"
      class="stage-loading-pill"
      role="status"
    >
      <span class="spinner" aria-hidden="true"></span>
      <span>{{ switchingStyle && snapshot ? `切换至 ${OFFICE_ENGINE_STYLE_META[requestedStyle]?.shortLabel || "工作室"} 视角…` : entryLoadingText }}</span>
    </div>

    <p v-if="loadError" class="stage-error-toast" role="alert">
      <span>{{ loadError }}</span>
      <button type="button" class="mini-close" @click="loadError = ''">×</button>
    </p>

    <!-- UNIFIED TOP GLASS HUD: Zero-Collision Desktop Row + Responsive Mobile/Landscape 2-Row Rail -->
    <header ref="topHudRef" class="hud-top-shell">
      <!-- TOP-LEFT GLASS HUD: Studio Plaque (Immutable Deterministic Per-Group Layout) -->
      <div class="hud-corner hud-tl">
        <div class="tl-row">
          <div
            class="glass-pill studio-status-pill"
            :title="`${floorplanLabel} · 第 ${townDay} 日 · ${phaseInfo.label} · ${weatherInfo.label}`"
          >
            <button
              v-if="openNavigation"
              type="button"
              class="mobile-nav-btn"
              data-nav-trigger
              aria-label="打开导航"
              @click="openNavigation"
            >
              <Icon name="menu" :size="16" />
            </button>
            <span class="plaque-star studio-glyph" aria-hidden="true">✦</span>
            <span v-if="groupName" class="plaque-name truncate">{{ groupName }}</span>
            <span v-if="groupName" class="plaque-sep hide-compact" aria-hidden="true">·</span>
            <span class="plaque-clock hide-compact">{{ clockText }}</span>
            <span class="plaque-weather hide-compact" :title="weatherInfo.label">{{ weatherInfo.icon }} {{ weatherInfo.short }}</span>
            <span v-if="runningCount > 0" class="active-task-chip" title="正在执行中的真实任务">
              <span class="active-dot" aria-hidden="true"></span>
              {{ runningCount }}
            </span>
          </div>
        </div>
      </div>

      <!-- SECONDARY CONTROLS: Inline right on desktop >= 1120px; scrollable Row 2 rail on narrow/mobile/landscape -->
      <div class="hud-corner hud-secondary-rail" aria-label="视觉引擎与快捷镜头">
        <div class="hud-secondary-scroll">
          <!-- 2-Way Segmented Engine Switcher -->
          <div class="glass-seg style-switcher" role="radiogroup" aria-label="工作室视觉引擎">
            <button
              v-for="opt in styleOptions"
              :key="opt.id"
              type="button"
              class="seg-pill-btn"
              :class="{ active: activeEngineStyle === opt.id }"
              :aria-pressed="activeEngineStyle === opt.id"
              :title="opt.desc"
              @click="selectOfficeStyle(opt.id)"
            >
              {{ opt.shortLabel }}
            </button>
          </div>

          <!-- Compact Camera Preset Pills (inline on desktop, scrollable in Row 2 rail on mobile & landscape!) -->
          <div class="glass-seg preset-switcher" role="group" aria-label="快捷镜头">
            <button
              v-for="preset in OFFICE_CAMERA_PRESETS"
              :key="preset.id"
              type="button"
              class="seg-pill-btn preset-btn"
              :class="{ active: activePreset === preset.id }"
              :aria-pressed="activePreset === preset.id"
              :title="preset.title"
              @click="applyCameraPreset(preset.id)"
            >
              {{ preset.label }}
            </button>
          </div>

          <!-- Compact Wake-All Pill (ONLY rendered when at least 1 employee is in scheduled nap/sleep & !readonly) -->
          <button
            v-if="restingCount > 0 && !readonly"
            type="button"
            class="glass-pill wake-all-pill"
            :disabled="wakingAll"
            :title="`叫醒正在休息的 ${restingCount} 位同事回来干活`"
            @click="wakeAllResting"
          >
            <span aria-hidden="true">{{ wakingAll ? "⏳" : "☀️" }}</span>
            <span>{{ wakingAll ? "叫醒中…" : `叫醒 ${restingCount} 人` }}</span>
          </button>
        </div>
      </div>

      <!-- TOP-RIGHT PRIMARY ACTIONS: Real-Only Urgent [!], Chronicle, Settings (ALWAYS fits Row 1!) -->
      <div class="hud-corner hud-tr">
        <div class="hud-btn-group">
          <!-- Real-Task Urgent [!] Pill (ONLY when real waiting/approval tasks > 0) -->
          <div v-if="urgentItems.length > 0" class="popover-anchor">
            <button
              type="button"
              class="glass-pill urgent-pill"
              :aria-expanded="alertPopoverOpen"
              title="等待你审批或支援的真实任务"
              @click="alertPopoverOpen = !alertPopoverOpen; settingsPopoverOpen = false"
            >
              <span class="urgent-tag">[!]</span>
              <span>{{ urgentItems.length }}</span>
            </button>

            <div v-if="alertPopoverOpen" class="hud-popover alert-popover" role="region" aria-label="待处理真实任务">
              <header class="pop-head">
                <strong>🚨 需要支援 ({{ urgentItems.length }})</strong>
                <div class="pop-head-right">
                  <small>点击直达任务详情</small>
                  <button type="button" class="pop-close-btn" aria-label="关闭提醒" @click="alertPopoverOpen = false">
                    <Icon name="close" :size="14" />
                  </button>
                </div>
              </header>
              <ul class="urgent-list">
                <li v-for="item in urgentItems" :key="item.employeeId + ':' + item.taskId">
                  <button type="button" class="urgent-row" @click="jumpToUrgent(item)">
                    <span class="urgent-dot">[!]</span>
                    <div class="urgent-copy">
                      <strong>{{ item.employeeName }}</strong>
                      <span class="truncate">{{ item.title }}</span>
                    </div>
                    <Icon name="right" :size="13" />
                  </button>
                </li>
              </ul>
            </div>
          </div>

          <!-- Morning Chronicle -->
          <button
            type="button"
            class="glass-pill news-pill"
            aria-label="翻阅工作室晨报"
            title="翻阅《工作室晨报》"
            @click="openChronicle"
          >
            <span class="studio-glyph glyph-news" aria-hidden="true">📰</span>
            <span class="hide-sm">晨报</span>
            <span v-if="unreadChronicle" class="unread-dot" aria-label="有未读晨报"></span>
          </button>

          <!-- Settings Popover -->
          <div class="popover-anchor">
            <button
              type="button"
              class="glass-pill icon-only-pill"
              :class="{ active: settingsPopoverOpen }"
              :aria-expanded="settingsPopoverOpen"
              aria-label="工作室设置"
              title="工作室设置"
              @click="settingsPopoverOpen = !settingsPopoverOpen; alertPopoverOpen = false"
            >
              <span v-if="activeEngineStyle === 'pixel'" class="studio-glyph glyph-settings" aria-hidden="true"></span>
              <Icon v-else name="settings" :size="15" />
            </button>

            <div v-if="settingsPopoverOpen" class="hud-popover settings-popover" role="region" aria-label="工作室设置">
              <header class="pop-head">
                <strong>⚙️ 工作室设置</strong>
                <div class="pop-head-right">
                  <small>活态 · 角色 · 视图</small>
                  <button type="button" class="pop-close-btn" aria-label="关闭设置" @click="settingsPopoverOpen = false">
                    <Icon name="close" :size="14" />
                  </button>
                </div>
              </header>

              <div class="pop-studio-meta">
                <span class="truncate">{{ floorplanLabel }}</span>
                <span aria-hidden="true">·</span>
                <span>第 {{ townDay }} 日</span>
                <span aria-hidden="true">·</span>
                <span class="mono">{{ clockText }}</span>
                <span>{{ weatherInfo.icon }} {{ weatherInfo.short }}</span>
              </div>

              <div class="setting-block">
                <span class="setting-label">空间活态剧场（离屏自动 0 Token）</span>
                <div class="tier-grid">
                  <button
                    v-for="opt in VIVIDNESS_OPTIONS"
                    :key="opt.id"
                    type="button"
                    class="tier-chip"
                    :class="{ active: vividness === opt.id }"
                    :title="opt.desc"
                    :disabled="readonly || savingSettings"
                    @click="updateTownSetting({ vividness: opt.id })"
                  >
                    <strong>{{ opt.label }}</strong>
                    <small>{{ opt.capLabel || (opt.cap > 0 ? `${Math.round(opt.cap / 1000)}K/日` : "0 消耗") }}</small>
                  </button>
                </div>
                <div v-if="budgetInfo && budgetInfo.dailyCap > 0" class="budget-meter">
                  <div class="budget-row">
                    <span>今日剧场配额</span>
                    <span>{{ Math.round((budgetInfo.usedTokens || 0) / 1000) }}K / {{ Math.round(budgetInfo.dailyCap / 1000) }}K</span>
                  </div>
                  <div class="budget-track">
                    <i :style="{ width: budgetPercent + '%' }"></i>
                  </div>
                  <small v-if="!budgetInfo.hasLightweightModel" class="budget-warn">
                    未配置 lightweight 轻量模型，当前自动以零 Token 生活剧集模板演绎。
                  </small>
                </div>
              </div>

              <div class="setting-block">
                <span class="setting-label">常驻角色（咖啡师老麦 / 行政星璃 / 内勤阿羽）</span>
                <div class="seg-row" role="radiogroup" aria-label="常驻角色显示模式">
                  <button
                    v-for="opt in RESIDENT_MODE_OPTIONS"
                    :key="opt.id"
                    type="button"
                    class="seg-btn"
                    :class="{ active: residentMode === opt.id }"
                    :disabled="readonly || savingSettings"
                    @click="updateTownSetting({ residentMode: opt.id })"
                  >
                    {{ opt.label }}
                  </button>
                </div>
                <small class="setting-hint">{{ residentModeDesc }}</small>
              </div>

              <div class="setting-actions">
                <button
                  type="button"
                  class="pop-action-row"
                  @click="settingsPopoverOpen = false; emit('open-panel')"
                >
                  <Icon name="users" :size="14" />
                  <span>群成员、公告与邀请同事</span>
                  <Icon name="right" :size="13" class="row-trail" />
                </button>
                <button type="button" class="pop-action-row" @click="resetTownCamera">
                  <Icon name="refresh" :size="14" />
                  <span>重置镜头视角</span>
                </button>
                <button
                  type="button"
                  class="pop-action-row subtle"
                  @click="settingsPopoverOpen = false; emit('switch-classic')"
                >
                  <Icon name="panel" :size="14" />
                  <span>切换传统分栏视图</span>
                  <kbd class="kbd-mini">Alt+W</kbd>
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- WORLD EVENT BANNER ROW (below plaque on desktop, below Row 2 on portrait, hidden in short landscape) -->
      <div v-if="activeWorldEvent" class="hud-corner hud-event-row">
        <div class="world-event-pill" role="status">
          <span aria-hidden="true">✨</span>
          <strong class="truncate">{{ activeWorldEvent.title }}</strong>
          <small v-if="activeWorldEvent.announcement" class="truncate hide-sm">{{ activeWorldEvent.announcement }}</small>
        </div>
      </div>
    </header>

    <!-- BOTTOM-CENTER GLASS HUD: Linear-Style Quick-Dispatch Bar + Subtle Micro-Chips -->
    <div
      ref="bottomHudRef"
      class="hud-corner hud-bc"
      :class="{ 'has-unread': unreadChatBots.length > 0 }"
      :data-dock-expanded="landscapeDockExpanded ? '1' : '0'"
    >
      <div class="quick-bar-row">
        <form class="quick-dispatch-bar" @submit.prevent="submitQuickDispatch">
          <input
            v-model="quickDraft"
            type="text"
            class="quick-input"
            :disabled="readonly || quickPosting"
            maxlength="2000"
            :placeholder="quickPlaceholder"
            aria-label="快速发布任务给团队"
            @keydown="onQuickKeydown"
          />
          <button
            v-if="!readonly"
            type="submit"
            class="send-micro"
            :class="{ muted: !quickDraft.trim() }"
            :disabled="quickPosting || !quickDraft.trim()"
            aria-label="发布任务"
            title="发布任务 (Enter)"
          >
            <span v-if="quickPosting" class="spinner mini-spin" aria-hidden="true"></span>
            <span v-else-if="activeEngineStyle === 'pixel'" class="studio-glyph glyph-send" aria-hidden="true"></span>
            <Icon v-else name="send" :size="14" />
          </button>
        </form>
        <button
          type="button"
          class="glass-pill landscape-dock-toggle"
          :class="{ active: landscapeDockExpanded }"
          :aria-expanded="landscapeDockExpanded"
          aria-label="展开工作室快捷入口"
          @click="landscapeDockExpanded = !landscapeDockExpanded"
        >
          <span>快捷</span>
          <span v-if="unreadChatBots.length > 0" class="landscape-unread-dot">{{ unreadChatBots.length }}</span>
          <Icon name="down" :size="12" class="landscape-toggle-chevron" />
        </button>
      </div>

      <nav class="micro-chip-row" :class="{ 'is-expanded': landscapeDockExpanded }" aria-label="工作室快捷入口">
        <div class="dock-static-chips">
          <button type="button" class="micro-chip" @click="landscapeDockExpanded = false; openBoard()">
            <span class="studio-glyph glyph-board" aria-hidden="true">📋</span>
            <span>看板</span>
          </button>
          <button type="button" class="micro-chip" @click="landscapeDockExpanded = false; openTavern()">
            <span class="studio-glyph glyph-chat" aria-hidden="true">💬</span>
            <span class="chip-label-full">群聊记录</span>
            <span class="chip-label-short">群聊</span>
          </button>
          <button type="button" class="micro-chip" @click="landscapeDockExpanded = false; openTownMap('territory')">
            <span class="studio-glyph glyph-map" aria-hidden="true">🗺️</span>
            <span class="chip-label-full">疆域图</span>
            <span class="chip-label-short">疆域</span>
          </button>
          <button type="button" class="micro-chip" @click="landscapeDockExpanded = false; openTownMap('star')">
            <span class="studio-glyph glyph-star" aria-hidden="true">✨</span>
            <span>星图</span>
          </button>
          <button type="button" class="micro-chip" @click="landscapeDockExpanded = false; openTrophyShelf()">
            <span class="studio-glyph glyph-trophy" aria-hidden="true">🏆</span>
            <span class="chip-label-full">荣誉架</span>
            <span class="chip-label-short">荣誉</span>
          </button>
        </div>

        <span v-if="unreadChatBots.length > 0" class="dock-divider" aria-hidden="true"></span>

        <div
          v-if="unreadChatBots.length > 0"
          class="unread-bot-strip"
          role="group"
          aria-label="有未读消息的同事"
        >
          <button
            v-for="bot in unreadChatBots"
            :key="bot.id"
            type="button"
            class="unread-bot-chip"
            :class="{ 'has-attention': bot.attentionTasks > 0 }"
            :title="bot.title"
            :aria-label="bot.title"
            @click="landscapeDockExpanded = false; openUnreadEmployee(bot.id)"
          >
            <span class="unread-bot-avatar" aria-hidden="true">
              <EmployeeAvatar :employee-id="bot.id" :name="bot.name" :avatar="bot.avatar" />
              <span v-if="bot.attentionTasks > 0" class="unread-bot-alert"></span>
            </span>
            <span class="unread-bot-name">{{ bot.name }}</span>
            <span class="unread-bot-count">{{ bot.badge }}</span>
          </button>
        </div>
      </nav>
    </div>

    <!-- ACTIVE TOWN OVERLAYS (hidden without unmounting while TaskDetail is open so there is never a stacked modal or double blur) -->
    <div v-show="!taskDetailOpen" class="town-overlays-layer">
      <!-- STRATEGY ROOM & STAR WHITEBOARD MODAL -->
      <TownMapModal
        v-if="activeModal === 'map'"
        :api="api"
        :group="group"
        :group-id="groupId"
        :members="workMembers"
        :loading="workLoading"
        :initial-kind="mapModalKind"
        :focused-bot-id="selectedNpcId"
        :suspended="taskDetailOpen"
        @close="activeModal = ''"
        @select-task="emit('open-task', { ...$event, returnLabel: mapModalKind === 'star' ? '返回星图' : '返回疆域图' })"
        @select-bot="onMapSelectBot"
        @refresh-work="emit('refresh-work')"
      />

      <!-- IN-GROUP @-CHAT & COLLEAGUE SLIDE-OVER DRAWER (3 clean tabs: 对话 | 委托 | 手记与关系) -->
      <TownNpcDrawer
        v-if="selectedNpc"
        :api="api"
        :csrf="csrf"
        :user="user"
        :group="group"
        :group-id="groupId"
        :group-name="groupName"
        :npc="selectedNpc"
        :work-members="workMembers"
        :trophies="trophies"
        :group-messages="messages"
        :avatars="avatars"
        :task-status="taskStatus"
        :work-task-lookup="workTaskLookup"
        :employee-event="employeeEvent"
        :initial-tab="drawerInitialTab"
        :initial-draft="drawerInitialDraft"
        :readonly="readonly"
        :waking="wakingNpcId === selectedNpc.employeeId"
        @close="closeNpcDrawer"
        @sheet-height-change="onDrawerSheetHeight"
        @fly-to="engine?.flyToNpc($event)"
        @open-task="emit('open-task', { ...$event, returnLabel: '返回同事面板' })"
        @open-capabilities="emit('open-capabilities', $event)"
        @select-npc="openNpcDrawer($event)"
        @trophy-claimed="upsertTrophy"
        @group-message-sent="emit('refresh-group')"
        @wake-npc="handleWakeNpc"
        @employee-updated="emit('refresh-group'); fetchSnapshot()"
        @notice="emit('notice', $event)"
        @error="emit('error', $event)"
      />

      <!-- REAL TASK BOARD MODAL -->
      <TownBoardModal
        v-if="activeModal === 'board'"
        :api="api"
        :group-id="groupId"
        :employees="mergedEmployees"
        :work-members="workMembers"
        :trophies="trophies"
        :latest-board-reactions="latestBoardReactions"
        :initial-assignee-ids="boardInitialAssignees"
        :initial-prompt="boardInitialPrompt"
        :readonly="readonly"
        @close="activeModal = ''"
        @open-task="emit('open-task', { ...$event, returnLabel: '返回任务看板' })"
        @posted="emit('refresh-group'); emit('refresh-work')"
        @trophy-claimed="upsertTrophy"
        @notice="emit('notice', $event)"
      />

      <!-- COFFEE BAR GROUP CHAT LOG MODAL -->
      <TownTavernModal
        v-if="activeModal === 'tavern'"
        :api="api"
        :group-id="groupId"
        :group-name="groupName"
        :employees="mergedEmployees"
        :messages="messages"
        :avatars="avatars"
        :viewer-id="user?.id"
        :task-status="taskStatus"
        :work-task-lookup="workTaskLookup"
        :readonly="readonly"
        @close="activeModal = ''"
        @send-group-message="emit('refresh-group')"
        @open-classic="activeModal = ''; emit('switch-classic')"
        @open-task="emit('open-task', { ...$event, returnLabel: '返回群聊记录' })"
        @open-employee="openNpcDrawer($event)"
      />

      <!-- STUDIO MORNING CHRONICLE MODAL -->
      <TownChronicleModal
        v-if="activeModal === 'chronicle'"
        :api="api"
        :group-id="groupId"
        :group-name="groupName"
        :employees="mergedEmployees"
        @close="activeModal = ''"
        @open-task="onChronicleOpenTask"
        @open-chat="onChronicleOpenChat"
        @focus-npc="onChronicleFocusNpc"
        @marked-read="onChronicleMarkedRead"
      />

      <!-- STUDIO TROPHY DISPLAY SHELF MODAL -->
      <TownTrophyModal
        v-if="activeModal === 'trophy'"
        :api="api"
        :group-id="groupId"
        :trophies="trophies"
        :employees="mergedEmployees"
        :work-members="workMembers"
        :readonly="readonly"
        @close="activeModal = ''"
        @open-task="emit('open-task', { ...$event, returnLabel: '返回荣誉架' })"
        @claimed="upsertTrophy"
        @notice="emit('notice', $event)"
      />
    </div>
  </section>
</template>

<style scoped>
.office-stage {
  position: relative;
  flex: 1;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background: #e6edf4;
  user-select: none;
}
.office-stage[data-town-theme="dark"] {
  background: #0d1321;
}
.office-stage[data-office-style="25d"] {
  background: #f3efe7;
}
.office-stage[data-office-style="25d"][data-town-theme="dark"] {
  background: #161b26;
}

.stage-25d-curtain {
  position: absolute;
  inset: 0;
  z-index: 15;
  display: grid;
  place-items: center;
  padding: 24px;
  background: #f3efe7;
  color: #2d2226;
  opacity: 1;
  visibility: visible;
  transition: opacity 220ms ease-out, visibility 220ms ease-out;
}
.stage-25d-curtain.is-ready {
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
}
.curtain-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  width: min(260px, calc(100% - 32px));
  padding: 22px 24px 20px;
  border-radius: 18px;
  border: 1px solid rgba(45, 34, 38, 0.08);
  background: rgba(255, 253, 249, 0.78);
  box-shadow: 0 12px 32px rgba(45, 34, 38, 0.06);
  text-align: center;
}
.curtain-icon-wrap {
  display: grid;
  place-items: center;
  width: 48px;
  height: 48px;
  border-radius: 14px;
  background: rgba(40, 96, 225, 0.09);
  color: #2860e1;
  animation: curtainStudioFloat 2s ease-in-out infinite;
}
.curtain-studio-svg {
  width: 30px;
  height: 30px;
}
.curtain-title {
  margin: 2px 0 0;
  font-size: 13.5px;
  font-weight: 600;
  letter-spacing: 0.01em;
  color: #2d2226;
}
.curtain-sub {
  margin: 0;
  max-width: 100%;
  font-size: 11.5px;
  font-weight: 500;
  color: rgba(45, 34, 38, 0.56);
}
.curtain-progress-track {
  width: 156px;
  height: 4px;
  margin-top: 4px;
  border-radius: 999px;
  background: rgba(45, 34, 38, 0.09);
  overflow: hidden;
}
.curtain-progress-fill {
  display: block;
  height: 100%;
  border-radius: 999px;
  background: linear-gradient(90deg, #3878fb, #60a5fa);
  transition: width 180ms ease-out;
}
@keyframes curtainStudioFloat {
  0%, 100% {
    transform: translateY(0);
    opacity: 0.92;
  }
  50% {
    transform: translateY(-2.5px);
    opacity: 1;
  }
}
@media (prefers-reduced-motion: reduce) {
  .stage-25d-curtain {
    transition: opacity 100ms ease-out, visibility 100ms ease-out;
  }
  .curtain-icon-wrap {
    animation: none;
  }
}

.town-overlays-layer {
  display: contents;
}

.stage-surface {
  position: absolute;
  inset: 0;
  display: block;
  width: 100%;
  height: 100%;
  touch-action: none;
}
.stage-canvas.is-pixel {
  image-rendering: pixelated;
}

/* Loading & Error Toasts */
.stage-loading-pill {
  position: absolute;
  top: 50%;
  left: 50%;
  z-index: 25;
  transform: translate(-50%, -50%);
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 9px 16px;
  border: 1px solid rgba(15, 23, 42, 0.1);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.86);
  color: #15181e;
  font-size: 12.5px;
  font-weight: 600;
  box-shadow: 0 10px 30px rgba(15, 23, 42, 0.14);
  backdrop-filter: blur(12px) saturate(140%);
}
.stage-error-toast {
  position: absolute;
  top: 58px;
  left: 50%;
  z-index: 35;
  transform: translateX(-50%);
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 6px 13px;
  border: 1px solid rgba(220, 38, 38, 0.35);
  border-radius: 999px;
  background: rgba(254, 242, 242, 0.92);
  color: #b91c1c;
  font-size: 12px;
  font-weight: 600;
  box-shadow: 0 8px 24px rgba(185, 28, 28, 0.15);
  backdrop-filter: blur(12px);
}
.mini-close {
  border: 0;
  background: transparent;
  color: inherit;
  min-height: 20px;
  padding: 0 4px;
  font-weight: 700;
}

/* Apple / Linear Translucent Glass HUD Layout */
.hud-top-shell {
  position: absolute;
  top: max(12px, env(safe-area-inset-top, 0px));
  left: max(12px, env(safe-area-inset-left, 0px));
  right: max(12px, env(safe-area-inset-right, 0px));
  z-index: 38;
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: 6px;
  pointer-events: none;
}
.hud-corner {
  position: absolute;
  z-index: 20;
  pointer-events: none;
}
.hud-top-shell > .hud-corner {
  position: relative;
  top: auto;
  right: auto;
  bottom: auto;
  left: auto;
  z-index: auto;
}
.hud-corner > * {
  pointer-events: auto;
}
.hud-tl {
  order: 1;
  margin-right: auto;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 6px;
  flex: 0 1 auto;
  min-width: 0;
  max-width: 440px;
}
.tl-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: nowrap;
  max-width: 100%;
  min-width: 0;
}
.hud-secondary-rail {
  order: 2;
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  min-width: 0;
}
.hud-secondary-scroll {
  display: flex;
  align-items: center;
  gap: 6px;
  width: fit-content;
  max-width: 100%;
}
.hud-secondary-scroll > * {
  flex: none;
}
.hud-tr {
  order: 3;
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 6px;
}
.hud-event-row {
  order: 4;
  flex: 1 0 100%;
  display: flex;
  align-items: flex-start;
  min-width: 0;
}
.hud-bc {
  left: 50%;
  bottom: max(14px, env(safe-area-inset-bottom, 0px));
  transform: translateX(-50%);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 7px;
  width: min(620px, calc(100% - 32px));
  transition: width 0.2s ease;
}
.hud-bc.has-unread {
  width: min(820px, calc(100% - 32px));
}
.chip-label-short {
  display: none;
}

/* Shared Glass Pill & Segmented Control */
.glass-pill {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 34px;
  min-height: 34px;
  padding: 0 12px;
  border: 1px solid rgba(15, 23, 42, 0.1);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.78);
  color: #15181e;
  font-size: 12.5px;
  font-weight: 600;
  box-shadow: 0 4px 16px rgba(15, 23, 42, 0.08), 0 1px 2px rgba(15, 23, 42, 0.04);
  backdrop-filter: blur(14px) saturate(140%);
  transition: background 0.15s ease, border-color 0.15s ease, transform 0.14s ease, box-shadow 0.15s ease;
}
button.glass-pill:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.94);
  border-color: rgba(40, 96, 225, 0.28);
  box-shadow: 0 6px 20px rgba(15, 23, 42, 0.11);
  transform: translateY(-1px);
}
button.glass-pill.active {
  background: rgba(235, 241, 255, 0.94);
  border-color: rgba(40, 96, 225, 0.42);
  color: #1c4cbc;
}

.glass-seg {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  height: 34px;
  padding: 3px;
  border: 1px solid rgba(15, 23, 42, 0.1);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.76);
  box-shadow: 0 4px 16px rgba(15, 23, 42, 0.08), 0 1px 2px rgba(15, 23, 42, 0.04);
  backdrop-filter: blur(14px) saturate(140%);
}
.seg-pill-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 26px;
  min-height: 26px;
  padding: 0 10px;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: #525b6d;
  font-size: 12px;
  font-weight: 600;
  transition: background 0.14s ease, color 0.14s ease, box-shadow 0.14s ease;
}
.seg-pill-btn:hover:not(:disabled) {
  background: rgba(15, 23, 42, 0.05);
  color: #15181e;
}
.seg-pill-btn.active {
  background: #ffffff;
  color: #1c4cbc;
  box-shadow: 0 1px 4px rgba(15, 23, 42, 0.12);
}
.preset-btn {
  padding: 0 9px;
  font-size: 11.5px;
  font-weight: 500;
}
.wake-all-pill {
  padding: 0 11px;
  border-color: rgba(217, 119, 6, 0.34);
  background: rgba(255, 249, 235, 0.88);
  color: #92400e;
  font-size: 12px;
  font-weight: 600;
}
button.wake-all-pill:hover:not(:disabled) {
  background: rgba(254, 243, 199, 0.96);
  border-color: rgba(217, 119, 6, 0.56);
  color: #78350f;
}
button.wake-all-pill:disabled {
  opacity: 0.62;
  cursor: not-allowed;
}

/* Top-Left Status & Floorplan Pills */
.studio-status-pill {
  max-width: 100%;
  padding: 0 12px;
}
.mobile-nav-btn {
  display: none;
  flex: 0 0 auto;
  width: 40px;
  height: 40px;
  min-width: 40px;
  min-height: 40px;
  margin-left: -6px;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: inherit;
}
.plaque-star {
  color: #2860e1;
  font-size: 12px;
  flex: none;
}
.plaque-name {
  font-weight: 700;
  max-width: 148px;
}
.plaque-sep {
  opacity: 0.36;
  flex: none;
}
.plaque-clock {
  font-family: var(--mono);
  font-size: 11.5px;
  color: #475569;
  flex: none;
}
.plaque-weather {
  font-size: 12px;
  color: #525b6d;
  flex: none;
}
.active-task-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 7px;
  border-radius: 999px;
  background: rgba(22, 131, 74, 0.12);
  color: #15803d;
  font-size: 11px;
  font-weight: 700;
  flex: none;
}
.active-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #16a34a;
}

.world-event-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  padding: 4px 12px;
  border: 1px solid rgba(217, 119, 6, 0.26);
  border-radius: 999px;
  background: rgba(255, 251, 235, 0.86);
  color: #92400e;
  font-size: 11.5px;
  box-shadow: 0 4px 16px rgba(15, 23, 42, 0.08);
  backdrop-filter: blur(12px);
}
.world-event-pill small {
  color: #b45309;
  font-size: 11px;
}

/* Top-Right Controls */
.hud-btn-group {
  display: flex;
  align-items: center;
  gap: 6px;
}
.popover-anchor {
  position: relative;
}
.icon-only-pill {
  width: 34px;
  padding: 0;
  justify-content: center;
}
.urgent-pill {
  border-color: rgba(220, 38, 38, 0.45);
  background: rgba(220, 38, 38, 0.92);
  color: #ffffff;
  font-weight: 700;
  box-shadow: 0 4px 16px rgba(220, 38, 38, 0.28);
}
button.urgent-pill:hover:not(:disabled) {
  background: #b91c1c;
  border-color: rgba(254, 202, 202, 0.6);
  color: #ffffff;
}
.urgent-tag {
  font-family: var(--mono);
  font-size: 11px;
  font-weight: 800;
}
.unread-dot {
  position: absolute;
  top: 5px;
  right: 6px;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #dc2626;
  box-shadow: 0 0 0 2px rgba(255, 255, 255, 0.92);
}

/* Sleek Modern Glass Popovers */
.hud-popover {
  position: absolute;
  top: calc(100% + 8px);
  right: 0;
  z-index: 50;
  width: 300px;
  max-width: calc(100vw - 24px);
  max-height: calc(var(--app-height, 100dvh) - 76px - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px));
  overflow-y: auto;
  overscroll-behavior: contain;
  -webkit-overflow-scrolling: touch;
  padding: 13px;
  border: 1px solid rgba(15, 23, 42, 0.1);
  border-radius: 16px;
  background: rgba(255, 255, 255, 0.94);
  color: #15181e;
  box-shadow: 0 18px 46px rgba(15, 23, 42, 0.16), 0 2px 8px rgba(15, 23, 42, 0.06);
  backdrop-filter: blur(14px) saturate(140%);
  display: grid;
  align-content: start;
  gap: 12px;
}
.pop-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding-bottom: 8px;
  border-bottom: 1px solid rgba(15, 23, 42, 0.08);
  font-size: 12.5px;
}
.pop-head-right {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
}
.pop-head small {
  font-size: 11px;
  color: #64748b;
}
.pop-close-btn {
  display: none;
  place-items: center;
  flex: none;
  width: 36px;
  height: 36px;
  min-width: 36px;
  min-height: 36px;
  padding: 0;
  border: 1px solid rgba(15, 23, 42, 0.1);
  border-radius: 10px;
  background: rgba(15, 23, 42, 0.04);
  color: #475569;
}
.pop-studio-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px;
  padding: 6px 9px;
  border-radius: 10px;
  background: rgba(15, 23, 42, 0.04);
  color: #475569;
  font-size: 11px;
  font-weight: 500;
}
.urgent-list {
  display: grid;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
  max-height: 240px;
  overflow-y: auto;
}
.urgent-row {
  width: 100%;
  justify-content: flex-start;
  gap: 8px;
  padding: 8px 10px;
  border: 1px solid rgba(220, 38, 38, 0.24);
  border-radius: 10px;
  background: rgba(254, 242, 242, 0.82);
  color: #15181e;
  text-align: left;
}
.urgent-row:hover {
  background: rgba(254, 226, 226, 0.9);
  border-color: rgba(220, 38, 38, 0.4);
}
.urgent-dot {
  padding: 1px 5px;
  border-radius: 5px;
  background: #dc2626;
  color: #fff;
  font-size: 10px;
  font-weight: 800;
}
.urgent-copy {
  flex: 1;
  min-width: 0;
  display: grid;
  font-size: 12px;
}
.urgent-copy span {
  font-size: 11px;
  color: #64748b;
}
.setting-block {
  display: grid;
  gap: 6px;
}
.setting-label {
  font-size: 11px;
  font-weight: 600;
  color: #475569;
}
.setting-hint {
  font-size: 10.5px;
  color: #64748b;
  line-height: 1.4;
}
.tier-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
}
.tier-chip {
  display: grid;
  justify-items: start;
  gap: 1px;
  padding: 7px 9px;
  border: 1px solid rgba(15, 23, 42, 0.1);
  border-radius: 10px;
  background: rgba(248, 250, 252, 0.72);
  color: #15181e;
  text-align: left;
}
.tier-chip strong {
  font-size: 11.5px;
  font-weight: 600;
}
.tier-chip small {
  font-size: 10px;
  color: #64748b;
}
.tier-chip.active {
  border-color: rgba(40, 96, 225, 0.45);
  background: rgba(235, 241, 255, 0.85);
  color: #1c4cbc;
}
.tier-chip.active small {
  color: #2860e1;
}
.budget-meter {
  display: grid;
  gap: 4px;
  padding: 7px 9px;
  border-radius: 9px;
  background: rgba(15, 23, 42, 0.04);
  font-size: 10.5px;
}
.budget-row {
  display: flex;
  justify-content: space-between;
  font-weight: 600;
  color: #334155;
}
.budget-track {
  height: 4px;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.1);
  overflow: hidden;
}
.budget-track i {
  display: block;
  height: 100%;
  background: #2860e1;
}
.budget-warn {
  color: #b45309;
  font-size: 10px;
}
.seg-row {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 3px;
  padding: 2px;
  border: 1px solid rgba(15, 23, 42, 0.08);
  border-radius: 10px;
  background: rgba(15, 23, 42, 0.05);
}
.seg-btn {
  min-height: 26px;
  padding: 0 6px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: #525b6d;
  font-size: 11.5px;
  font-weight: 600;
}
.seg-btn.active {
  background: #ffffff;
  color: #15181e;
  box-shadow: 0 1px 3px rgba(15, 23, 42, 0.12);
}
.setting-actions {
  display: grid;
  gap: 3px;
  padding-top: 8px;
  border-top: 1px solid rgba(15, 23, 42, 0.08);
}
.pop-action-row {
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: 8px;
  width: 100%;
  min-height: 32px;
  padding: 0 8px;
  border: 0;
  border-radius: 9px;
  background: transparent;
  color: #15181e;
  font-size: 12px;
  font-weight: 500;
  text-align: left;
}
.pop-action-row:hover {
  background: rgba(15, 23, 42, 0.05);
}
.pop-action-row.subtle {
  color: #525b6d;
}
.row-trail {
  margin-left: auto;
  opacity: 0.5;
}
.kbd-mini {
  margin-left: auto;
  padding: 1px 5px;
  border: 1px solid rgba(15, 23, 42, 0.14);
  border-radius: 5px;
  background: rgba(15, 23, 42, 0.04);
  color: #525b6d;
  font-size: 10px;
}

/* Bottom-Center Quick-Dispatch Bar + Subtle Micro-Chips */
.quick-bar-row {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-width: 0;
}
.quick-dispatch-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1;
  min-width: 0;
  width: 100%;
  height: 42px;
  padding: 0 6px 0 16px;
  border: 1px solid rgba(15, 23, 42, 0.11);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.82);
  color: #15181e;
  box-shadow: 0 10px 30px rgba(15, 23, 42, 0.12), 0 1px 3px rgba(15, 23, 42, 0.05);
  backdrop-filter: blur(14px) saturate(140%);
  transition: border-color 0.15s ease, box-shadow 0.15s ease, background 0.15s ease;
}
.landscape-dock-toggle {
  display: none;
  flex: none;
  gap: 4px;
  padding: 0 11px;
  font-size: 12px;
  white-space: nowrap;
}
.landscape-toggle-chevron {
  transform: rotate(180deg);
  transition: transform 0.16s ease;
}
.landscape-dock-toggle.active .landscape-toggle-chevron {
  transform: rotate(0deg);
}
.landscape-unread-dot {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 17px;
  height: 17px;
  padding: 0 4px;
  border-radius: 999px;
  background: var(--danger, #dc2626);
  color: #ffffff;
  font-size: 10.5px;
  font-weight: 700;
  line-height: 1;
}
.quick-dispatch-bar:focus-within {
  background: rgba(255, 255, 255, 0.96);
  border-color: rgba(40, 96, 225, 0.52);
  box-shadow: 0 12px 34px rgba(15, 23, 42, 0.14), 0 0 0 3px rgba(40, 96, 225, 0.16);
}
.quick-input {
  flex: 1;
  min-width: 0;
  height: 100%;
  border: 0;
  background: transparent;
  color: inherit;
  font-size: 13px;
  outline: none;
  box-shadow: none;
  user-select: text;
}
.quick-input::placeholder {
  color: rgba(71, 85, 105, 0.68);
}
.quick-input:focus {
  outline: none;
  box-shadow: none;
}
.send-micro {
  display: inline-grid;
  place-items: center;
  width: 30px;
  height: 30px;
  min-height: 30px;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: #2860e1;
  color: #ffffff;
  flex: none;
  transition: background 0.14s ease, transform 0.14s ease;
}
.send-micro:hover:not(:disabled) {
  background: #1f51c4;
}
.send-micro.muted {
  background: rgba(15, 23, 42, 0.08);
  color: #64748b;
  opacity: 0.72;
}
.mini-spin {
  width: 12px;
  height: 12px;
  border-width: 1.5px;
  border-color: rgba(255, 255, 255, 0.35);
  border-top-color: #ffffff;
}

.micro-chip-row {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  width: 100%;
  min-width: 0;
  flex-wrap: nowrap;
}
.dock-static-chips {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: none;
}
.dock-divider {
  width: 1px;
  height: 16px;
  flex: none;
  border-radius: 999px;
  background: rgba(15, 23, 42, 0.14);
}
.unread-bot-strip {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  flex: 0 1 auto;
  flex-wrap: nowrap;
  overflow-x: auto;
  overflow-y: hidden;
  scrollbar-width: none;
  -ms-overflow-style: none;
  -webkit-overflow-scrolling: touch;
  padding: 2px 1px;
}
.unread-bot-strip::-webkit-scrollbar {
  display: none;
}
.micro-chip {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
  height: 26px;
  min-height: 26px;
  padding: 0 10px;
  border: 1px solid rgba(15, 23, 42, 0.09);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.72);
  color: #334155;
  font-size: 11.5px;
  font-weight: 500;
  white-space: nowrap;
  box-shadow: 0 2px 10px rgba(15, 23, 42, 0.06);
  backdrop-filter: blur(14px) saturate(150%);
  transition: background 0.14s ease, border-color 0.14s ease, color 0.14s ease, transform 0.14s ease;
}
.micro-chip:hover {
  background: rgba(255, 255, 255, 0.95);
  border-color: rgba(40, 96, 225, 0.3);
  color: #1c4cbc;
  transform: translateY(-1px);
}
.micro-chip:focus-visible,
.unread-bot-chip:focus-visible {
  outline: 2px solid #2860e1;
  outline-offset: 2px;
}
.unread-bot-chip {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: none;
  height: 26px;
  min-height: 26px;
  padding: 0 5px 0 4px;
  border: 1px solid rgba(15, 23, 42, 0.11);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.84);
  color: #1e293b;
  font-size: 11.5px;
  font-weight: 600;
  white-space: nowrap;
  cursor: pointer;
  box-shadow: 0 2px 10px rgba(15, 23, 42, 0.07);
  backdrop-filter: blur(14px) saturate(150%);
  transition: background 0.14s ease, border-color 0.14s ease, color 0.14s ease, transform 0.14s ease, box-shadow 0.14s ease;
}
.unread-bot-chip:hover {
  background: rgba(255, 255, 255, 0.98);
  border-color: rgba(40, 96, 225, 0.38);
  color: #1c4cbc;
  transform: translateY(-1px);
}
.unread-bot-chip.has-attention {
  border-color: rgba(217, 119, 6, 0.44);
  background: rgba(255, 251, 235, 0.9);
  color: #78350f;
  box-shadow: 0 2px 10px rgba(217, 119, 6, 0.14), 0 0 0 1px rgba(217, 119, 6, 0.12);
}
.unread-bot-chip.has-attention:hover {
  background: rgba(254, 243, 199, 0.98);
  border-color: rgba(217, 119, 6, 0.68);
  color: #713f12;
}
.unread-bot-avatar {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  flex: none;
  border-radius: 999px;
  overflow: visible;
}
.unread-bot-alert {
  position: absolute;
  right: -1px;
  bottom: -1px;
  width: 6.5px;
  height: 6.5px;
  border-radius: 999px;
  background: var(--warn, #d97706);
  box-shadow: 0 0 0 1.5px rgba(255, 255, 255, 0.94);
  pointer-events: none;
}
.unread-bot-name {
  max-width: 72px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  line-height: 1;
}
.unread-bot-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  min-width: 17px;
  height: 17px;
  padding: 0 4.5px;
  border-radius: 999px;
  background: var(--danger, #dc2626);
  color: #ffffff;
  font-size: 10.5px;
  font-weight: 700;
  line-height: 1;
  font-variant-numeric: tabular-nums;
}

/* Harmonized Vega Starlight Dark Glass Theme (ink-dark) */
[data-town-theme="dark"] .stage-25d-curtain {
  background: #161b26;
  color: #eef2ff;
}
[data-town-theme="dark"] .curtain-card {
  border-color: rgba(148, 174, 240, 0.14);
  background: rgba(24, 31, 48, 0.76);
  box-shadow: 0 14px 36px rgba(3, 6, 16, 0.42);
}
[data-town-theme="dark"] .curtain-icon-wrap {
  background: rgba(122, 162, 255, 0.14);
  color: #7aa2ff;
}
[data-town-theme="dark"] .curtain-title {
  color: #eef2ff;
}
[data-town-theme="dark"] .curtain-sub {
  color: rgba(203, 213, 240, 0.65);
}
[data-town-theme="dark"] .curtain-progress-track {
  background: rgba(148, 174, 240, 0.16);
}
[data-town-theme="dark"] .curtain-progress-fill {
  background: linear-gradient(90deg, #60a5fa, #93c5fd);
}
[data-town-theme="dark"] .glass-pill,
[data-town-theme="dark"] .glass-seg,
[data-town-theme="dark"] .quick-dispatch-bar,
[data-town-theme="dark"] .stage-loading-pill {
  background: rgba(17, 23, 39, 0.78);
  color: #eef2ff;
  border-color: rgba(148, 174, 240, 0.16);
  box-shadow: 0 8px 28px rgba(3, 6, 16, 0.46), inset 0 1px 0 rgba(255, 255, 255, 0.05);
}
[data-town-theme="dark"] button.glass-pill:hover:not(:disabled) {
  background: rgba(25, 34, 58, 0.92);
  border-color: rgba(122, 162, 255, 0.38);
  color: #ffffff;
}
[data-town-theme="dark"] button.glass-pill.active {
  background: rgba(40, 62, 114, 0.78);
  border-color: rgba(122, 162, 255, 0.5);
  color: #c7d9ff;
}
[data-town-theme="dark"] .seg-pill-btn {
  color: #9aa6c4;
}
[data-town-theme="dark"] .seg-pill-btn:hover:not(:disabled) {
  background: rgba(148, 174, 240, 0.1);
  color: #eef2ff;
}
[data-town-theme="dark"] .seg-pill-btn.active {
  background: rgba(122, 162, 255, 0.22);
  color: #dce7ff;
  box-shadow: inset 0 0 0 1px rgba(122, 162, 255, 0.34);
}
[data-town-theme="dark"] .plaque-star {
  color: #7aa2ff;
}
[data-town-theme="dark"] .plaque-clock {
  color: #a5b8e4;
}
[data-town-theme="dark"] .plaque-weather {
  color: #cbd5f0;
}
[data-town-theme="dark"] .active-task-chip {
  background: rgba(74, 222, 128, 0.16);
  color: #86efac;
}
[data-town-theme="dark"] .active-dot {
  background: #4ade80;
}
[data-town-theme="dark"] .world-event-pill {
  background: rgba(34, 28, 22, 0.86);
  border-color: rgba(245, 196, 105, 0.3);
  color: #fde68a;
}
[data-town-theme="dark"] .world-event-pill small {
  color: rgba(253, 230, 138, 0.74);
}
[data-town-theme="dark"] .glass-pill.urgent-pill {
  background: rgba(220, 38, 38, 0.92);
  border-color: rgba(248, 113, 113, 0.5);
  color: #ffffff;
}
[data-town-theme="dark"] .unread-dot {
  box-shadow: 0 0 0 2px rgba(17, 23, 39, 0.9);
}
[data-town-theme="dark"] .hud-popover {
  background: rgba(18, 24, 41, 0.93);
  color: #eef2ff;
  border-color: rgba(148, 174, 240, 0.18);
  box-shadow: 0 22px 54px rgba(2, 5, 14, 0.66), inset 0 1px 0 rgba(255, 255, 255, 0.05);
}
[data-town-theme="dark"] .pop-head {
  border-bottom-color: rgba(148, 174, 240, 0.12);
}
[data-town-theme="dark"] .pop-head small,
[data-town-theme="dark"] .setting-hint,
[data-town-theme="dark"] .tier-chip small {
  color: #94a3c4;
}
[data-town-theme="dark"] .setting-label {
  color: #b4c3e6;
}
[data-town-theme="dark"] .tier-chip {
  background: rgba(255, 255, 255, 0.04);
  border-color: rgba(148, 174, 240, 0.14);
  color: #eef2ff;
}
[data-town-theme="dark"] .tier-chip.active {
  background: rgba(122, 162, 255, 0.18);
  border-color: rgba(122, 162, 255, 0.45);
  color: #dce7ff;
}
[data-town-theme="dark"] .tier-chip.active small {
  color: #a9c4ff;
}
[data-town-theme="dark"] .budget-meter {
  background: rgba(255, 255, 255, 0.04);
}
[data-town-theme="dark"] .budget-row {
  color: #cbd5f0;
}
[data-town-theme="dark"] .budget-track {
  background: rgba(148, 174, 240, 0.16);
}
[data-town-theme="dark"] .budget-track i {
  background: #7aa2ff;
}
[data-town-theme="dark"] .budget-warn {
  color: #fbbf24;
}
[data-town-theme="dark"] .seg-row {
  background: rgba(255, 255, 255, 0.04);
  border-color: rgba(148, 174, 240, 0.14);
}
[data-town-theme="dark"] .seg-btn {
  color: #9aa6c4;
}
[data-town-theme="dark"] .seg-btn.active {
  background: rgba(122, 162, 255, 0.22);
  color: #dce7ff;
}
[data-town-theme="dark"] .setting-actions {
  border-top-color: rgba(148, 174, 240, 0.12);
}
[data-town-theme="dark"] .pop-action-row {
  color: #eef2ff;
}
[data-town-theme="dark"] .pop-action-row:hover {
  background: rgba(148, 174, 240, 0.1);
}
[data-town-theme="dark"] .pop-action-row.subtle {
  color: #9aa6c4;
}
[data-town-theme="dark"] .kbd-mini {
  background: rgba(255, 255, 255, 0.05);
  border-color: rgba(148, 174, 240, 0.18);
  color: #a5b8e4;
}
[data-town-theme="dark"] .urgent-row {
  background: rgba(220, 38, 38, 0.14);
  border-color: rgba(248, 113, 113, 0.34);
  color: #eef2ff;
}
[data-town-theme="dark"] .urgent-copy span {
  color: #cbd5f0;
}
[data-town-theme="dark"] .wake-all-pill {
  background: rgba(120, 53, 15, 0.42);
  border-color: rgba(251, 191, 36, 0.38);
  color: #fde68a;
}
[data-town-theme="dark"] button.wake-all-pill:hover:not(:disabled) {
  background: rgba(146, 64, 14, 0.58);
  border-color: rgba(253, 224, 71, 0.58);
  color: #fef3c7;
}
[data-town-theme="dark"] .quick-dispatch-bar:focus-within {
  background: rgba(22, 30, 50, 0.94);
  border-color: rgba(122, 162, 255, 0.54);
  box-shadow: 0 14px 36px rgba(2, 5, 14, 0.58), 0 0 0 3px rgba(122, 162, 255, 0.16);
}
[data-town-theme="dark"] .quick-input::placeholder {
  color: rgba(154, 166, 196, 0.65);
}
[data-town-theme="dark"] .micro-chip {
  background: rgba(17, 23, 39, 0.72);
  border-color: rgba(148, 174, 240, 0.14);
  color: #cbd5f0;
  box-shadow: 0 4px 14px rgba(3, 6, 16, 0.38);
}
[data-town-theme="dark"] .micro-chip:hover {
  background: rgba(28, 38, 64, 0.92);
  border-color: rgba(122, 162, 255, 0.4);
  color: #dce7ff;
}
[data-town-theme="dark"] .dock-divider {
  background: rgba(148, 174, 240, 0.22);
}
[data-town-theme="dark"] .unread-bot-chip {
  background: rgba(20, 28, 48, 0.84);
  border-color: rgba(148, 174, 240, 0.22);
  color: #e2e8f0;
  box-shadow: 0 4px 14px rgba(3, 6, 16, 0.42);
}
[data-town-theme="dark"] .unread-bot-chip:hover {
  background: rgba(30, 42, 72, 0.96);
  border-color: rgba(122, 162, 255, 0.48);
  color: #ffffff;
}
[data-town-theme="dark"] .unread-bot-chip.has-attention {
  background: rgba(92, 45, 14, 0.62);
  border-color: rgba(251, 191, 36, 0.48);
  color: #fef3c7;
  box-shadow: 0 4px 14px rgba(3, 6, 16, 0.42), 0 0 0 1px rgba(251, 191, 36, 0.16);
}
[data-town-theme="dark"] .unread-bot-chip.has-attention:hover {
  background: rgba(120, 53, 15, 0.8);
  border-color: rgba(253, 224, 71, 0.66);
  color: #fffbeb;
}
[data-town-theme="dark"] .unread-bot-alert {
  background: #fbbf24;
  box-shadow: 0 0 0 1.5px rgba(20, 28, 48, 0.94);
}
[data-town-theme="dark"] .micro-chip:focus-visible,
[data-town-theme="dark"] .unread-bot-chip:focus-visible {
  outline-color: #7aa2ff;
}
[data-town-theme="dark"] .pop-studio-meta {
  background: rgba(255, 255, 255, 0.05);
  color: #b4c3e6;
}
[data-town-theme="dark"] .pop-close-btn {
  background: rgba(255, 255, 255, 0.06);
  border-color: rgba(148, 174, 240, 0.18);
  color: #cbd5f0;
}
[data-town-theme="dark"] .send-micro.muted {
  background: rgba(148, 174, 240, 0.14);
  color: #94a3c4;
}

@media (max-width: 1119px), (max-height: 500px) {
  .hud-top-shell {
    top: max(8px, env(safe-area-inset-top, 0px));
    left: max(8px, env(safe-area-inset-left, 0px));
    right: max(8px, env(safe-area-inset-right, 0px));
    align-items: center;
    gap: 6px;
  }
  .hud-tl {
    order: 1;
    flex: 1 1 0%;
    min-width: 0;
    max-width: none;
    margin-right: 0;
  }
  .hud-tr {
    order: 2;
    flex: 0 0 auto;
  }
  .hud-secondary-rail {
    order: 3;
    flex: 1 0 100%;
    min-width: 0;
    max-width: 100%;
  }
  .hud-secondary-scroll {
    overflow-x: auto;
    overflow-y: hidden;
    scrollbar-width: none;
    -ms-overflow-style: none;
    -webkit-overflow-scrolling: touch;
    padding: 1px 18px 2px 0;
    mask-image: linear-gradient(90deg, #000 0%, #000 calc(100% - 18px), transparent 100%);
    -webkit-mask-image: linear-gradient(90deg, #000 0%, #000 calc(100% - 18px), transparent 100%);
  }
  .hud-secondary-scroll::-webkit-scrollbar {
    display: none;
  }
}
@media (max-width: 1020px) {
  .hide-compact {
    display: none;
  }
}
@media (max-width: 767px) {
  .hide-sm {
    display: none;
  }
  .chip-label-full {
    display: none;
  }
  .chip-label-short {
    display: inline;
  }
  .mobile-nav-btn {
    display: inline-grid;
    place-items: center;
  }
  .studio-status-pill {
    height: 40px;
    min-height: 40px;
    padding: 0 10px 0 6px;
  }
  .hud-tr .glass-pill {
    height: 40px;
    min-height: 40px;
  }
  .hud-tr .icon-only-pill,
  .hud-tr .news-pill {
    width: 40px;
    min-width: 40px;
    padding: 0;
    justify-content: center;
  }
  .plaque-name {
    max-width: none;
  }
  .hud-popover {
    position: fixed;
    top: auto;
    left: max(10px, env(safe-area-inset-left, 0px));
    right: max(10px, env(safe-area-inset-right, 0px));
    bottom: max(10px, env(safe-area-inset-bottom, 0px));
    width: auto;
    max-width: none;
    max-height: calc(var(--app-height, 100dvh) - 64px - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px));
    padding-bottom: max(14px, env(safe-area-inset-bottom, 0px));
    border-radius: 18px;
    z-index: 55;
  }
  .pop-close-btn {
    display: inline-grid;
  }
  .hud-bc,
  .hud-bc.has-unread {
    bottom: max(10px, env(safe-area-inset-bottom, 0px));
    left: max(8px, env(safe-area-inset-left, 0px));
    right: max(8px, env(safe-area-inset-right, 0px));
    transform: none;
    width: auto;
  }
  .quick-dispatch-bar {
    height: 46px;
    min-height: 46px;
    padding: 0 3px 0 14px;
  }
  .quick-input {
    font-size: 16px;
  }
  .send-micro {
    width: 40px;
    height: 40px;
    min-height: 40px;
  }
  .micro-chip-row {
    flex-direction: column;
    align-items: stretch;
    gap: 6px;
  }
  .dock-static-chips {
    display: grid;
    grid-template-columns: repeat(5, minmax(0, 1fr));
    width: 100%;
    max-width: 100%;
    gap: 5px;
    overflow: visible;
    padding: 0;
  }
  .dock-divider {
    display: none;
  }
  .unread-bot-strip {
    max-width: 100%;
    margin: 0 auto;
  }
  .micro-chip {
    width: 100%;
    min-width: 0;
    height: 40px;
    min-height: 40px;
    padding: 0 4px;
    justify-content: center;
    gap: 3px;
    font-size: 11.5px;
  }
  .unread-bot-chip {
    height: 40px;
    min-height: 40px;
    padding: 0 9px 0 6px;
    font-size: 12px;
  }
  .unread-bot-avatar {
    width: 20px;
    height: 20px;
  }
  .unread-bot-count {
    min-width: 18px;
    height: 18px;
    font-size: 11px;
  }
}
@media (pointer: coarse) {
  .glass-pill {
    height: 40px;
    min-height: 40px;
  }
  .icon-only-pill {
    width: 40px;
    min-width: 40px;
  }
  .news-pill {
    min-width: 40px;
  }
  .glass-seg {
    height: 40px;
    padding: 2px;
  }
  .seg-pill-btn {
    height: 34px;
    min-height: 34px;
    min-width: 40px;
    padding: 0 10px;
  }
  .preset-btn {
    min-width: 40px;
    padding: 0 10px;
  }
  .quick-input {
    font-size: 16px;
  }
  .send-micro {
    width: 40px;
    height: 40px;
    min-height: 40px;
  }
  .pop-action-row {
    min-height: 42px;
    font-size: 13px;
  }
  .seg-btn {
    min-height: 36px;
  }
  .tier-chip,
  .urgent-row {
    min-height: 44px;
  }
  .pop-close-btn {
    display: inline-grid;
    width: 40px;
    height: 40px;
    min-width: 40px;
    min-height: 40px;
  }
  .kbd-mini {
    display: none;
  }
}
@media (max-height: 500px) {
  .hud-top-shell {
    top: max(6px, env(safe-area-inset-top, 0px));
    row-gap: 4px;
  }
  .hud-top-shell .glass-pill,
  .hud-top-shell .glass-seg {
    height: 32px;
    min-height: 32px;
  }
  .hud-top-shell .icon-only-pill {
    width: 32px;
    min-width: 32px;
  }
  .hud-top-shell .news-pill {
    width: auto;
    min-width: 32px;
  }
  .hud-top-shell .mobile-nav-btn {
    width: 32px;
    height: 32px;
    min-width: 32px;
    min-height: 32px;
  }
  .hud-top-shell .seg-pill-btn {
    height: 26px;
    min-height: 26px;
    min-width: 34px;
  }
  .hud-secondary-rail .glass-pill,
  .hud-secondary-rail .glass-seg {
    height: 30px;
    min-height: 30px;
  }
  .hud-secondary-rail .seg-pill-btn {
    height: 24px;
    min-height: 24px;
  }
  .hud-event-row {
    display: none;
  }
  .hud-popover {
    position: fixed;
    top: calc(max(6px, env(safe-area-inset-top, 0px)) + 38px);
    right: max(10px, env(safe-area-inset-right, 0px));
    left: auto;
    bottom: auto;
    width: min(340px, calc(100vw - 84px));
    max-width: calc(100vw - 20px);
    max-height: calc(var(--app-height, 100dvh) - 52px - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px));
    border-radius: 16px;
    z-index: 55;
  }
  .hud-bc,
  .hud-bc.has-unread {
    bottom: max(6px, env(safe-area-inset-bottom, 0px));
    left: 50%;
    right: auto;
    transform: translateX(-50%);
    width: min(640px, calc(100% - 20px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px)));
    gap: 4px;
  }
  .quick-dispatch-bar {
    height: 38px;
    min-height: 38px;
    padding: 0 3px 0 12px;
  }
  .send-micro {
    width: 32px;
    height: 32px;
    min-height: 32px;
  }
  .landscape-dock-toggle {
    display: inline-flex;
    height: 38px;
    min-height: 38px;
    padding: 0 11px;
  }
  .micro-chip-row {
    display: none;
  }
  .micro-chip-row.is-expanded {
    display: flex;
    position: absolute;
    left: 0;
    right: 0;
    bottom: calc(100% + 6px);
    flex-direction: row;
    align-items: center;
    justify-content: flex-start;
    gap: 6px;
    padding: 6px 8px;
    border: 1px solid rgba(15, 23, 42, 0.1);
    border-radius: 16px;
    background: rgba(255, 255, 255, 0.92);
    box-shadow: 0 10px 30px rgba(15, 23, 42, 0.16);
    backdrop-filter: blur(14px) saturate(140%);
    overflow-x: auto;
    scrollbar-width: none;
  }
  .micro-chip-row.is-expanded::-webkit-scrollbar {
    display: none;
  }
  [data-town-theme="dark"] .micro-chip-row.is-expanded {
    background: rgba(18, 24, 41, 0.94);
    border-color: rgba(148, 174, 240, 0.18);
    box-shadow: 0 12px 34px rgba(2, 5, 14, 0.62);
  }
  .micro-chip-row.is-expanded .dock-static-chips {
    display: inline-flex;
    width: auto;
    flex: none;
  }
  .micro-chip-row.is-expanded .micro-chip {
    width: auto;
    height: 32px;
    min-height: 32px;
    padding: 0 10px;
  }
  .micro-chip-row.is-expanded .unread-bot-chip {
    height: 32px;
    min-height: 32px;
  }
}
</style>

<style scoped src="./office-pixel-hud.css"></style>
