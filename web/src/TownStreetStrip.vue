<script setup vapor>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import Icon from "./Icon.vue";
import { theme } from "./theme.js";
import { generateOfficeLayout } from "../../shared/office-layout";
import { TOWN_RESIDENTS, pickResidentLine } from "../../shared/town-residents";
import { computeTownClock } from "../../shared/town-types";
import { resolveTownAvatar } from "./chibi-locomotion.js";
import { loadOfficeStyle, normalizeOfficeStyle } from "./town-stage-pref.js";
import {
  formatOfficeFloorplanLabel,
  formatTownHour,
  getDayPhaseInfo,
  getWeatherInfo,
} from "./town-ui.js";

const props = defineProps({
  api: Function,
  user: Object,
  groupId: String,
  groupName: { type: String, default: "" },
  officeStyle: { type: String, default: "" },
  townEvent: Object,
  collapsed: Boolean,
  active: { type: Boolean, default: true },
  initialCitizenCount: { type: Number, default: 0 },
});

const emit = defineEmits(["toggle-collapse", "enter-town", "select-npc", "select-alert"]);

function resolveInitialCitizenCount(raw) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 4;
}

const initClock = computeTownClock(Date.now());
const canvasEl = ref(null);
const snapshot = shallowRef(null);
const townHour = ref(initClock.townHour);
const dayPhase = ref(initClock.dayPhase);
const weather = ref("sun");
const citizenCount = ref(resolveInitialCitizenCount(props.initialCitizenCount));
const activeCount = ref(0);
const urgentNpcs = shallowRef([]);

const VIEWPORT_HEARTBEAT_MS = 60_000;
const VIEWPORT_REQUEST_TIMEOUT_MS = 12_000;
const VIEWPORT_RETRY_DELAY_MS = 1_200;
let engine = null;
let mountToken = 0;
let snapshotToken = 0;
let disposed = false;
let clockTimer = 0;
let viewportHeartbeatTimer = 0;
let viewportRetryTimer = 0;
let lastViewportPayloadKey = "";
let lastTownEventSeq = props.townEvent?.__townQueue ? (Number(props.townEvent.seq) || 0) : 0;

// Classic strip renders pixel for "pixel" and 2.5D vector for "25d".
const effectiveStripStyle = computed(() => {
  const pref = normalizeOfficeStyle(props.officeStyle, null) || loadOfficeStyle(props.user);
  return pref === "pixel" ? "pixel" : "25d";
});

const currentLayout = shallowRef(
  generateOfficeLayout(props.groupId || "default-group", 0, citizenCount.value),
);

const phaseInfo = computed(() => getDayPhaseInfo(dayPhase.value));
const weatherInfo = computed(() => getWeatherInfo(weather.value));
const clockText = computed(() => formatTownHour(townHour.value));
const floorplanLabel = computed(() => formatOfficeFloorplanLabel(currentLayout.value));
const displayGroupName = computed(() =>
  String(props.groupName || snapshot.value?.groupName || "").trim(),
);

function syncWallClock() {
  const clock = computeTownClock(Date.now());
  townHour.value = clock.townHour;
  dayPhase.value = clock.dayPhase;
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

function computeDeskTier(count) {
  const n = Number.isFinite(Number(count)) ? Math.max(1, Math.floor(Number(count))) : 4;
  return Math.max(4, Math.min(12, Math.ceil(n / 2) * 2));
}

function syncLayout(groupId, count, { pushToEngine = true } = {}) {
  const safeGid = String(groupId || props.groupId || "default-group").trim() || "default-group";
  const safeCount = Math.max(1, Number.isFinite(Number(count)) ? Math.floor(Number(count)) : 4);
  const cur = currentLayout.value;
  if (
    cur &&
    cur.groupId === safeGid &&
    cur.layoutSeed === 0 &&
    (cur.desks?.length || 0) === computeDeskTier(safeCount)
  ) {
    return cur;
  }
  const next = generateOfficeLayout(safeGid, 0, safeCount);
  currentLayout.value = next;
  if (pushToEngine && engine) {
    engine.setLayout(next);
  }
  return next;
}

function syncHudFromSnapshot(snap) {
  if (!snap) return;
  syncWallClock();
  if (snap.town?.weather) {
    weather.value = snap.town.weather;
  }
  const npcs = snap.npcs || [];
  if (npcs.length > 0) citizenCount.value = npcs.length;
  activeCount.value = npcs.filter((n) => n.priority === "task_running" || n.priority === "task_attention").length;
  urgentNpcs.value = npcs.filter((n) => n.priority === "task_attention" || n.task?.needsAttention);
  syncLayout(snap.groupId || props.groupId, citizenCount.value, { pushToEngine: true });
}

function isStripViewportVisible() {
  return (
    !disposed
    && Boolean(props.active)
    && !props.collapsed
    && !(typeof document !== "undefined" && document.hidden)
  );
}

function getStripViewportSummary() {
  if (engine && typeof engine.getViewportSummary === "function") {
    const summary = engine.getViewportSummary();
    const visible = isStripViewportVisible();
    return {
      ...summary,
      hidden: !visible,
      mode: visible ? (summary?.mode || "strip") : "classic",
    };
  }
  const visible = isStripViewportVisible();
  return {
    hidden: !visible,
    mode: visible ? "strip" : "classic",
  };
}

function clearViewportRetry() {
  clearTimeout(viewportRetryTimer);
  viewportRetryTimer = 0;
}

async function reportViewport(summary, { force = false, allowDuringUnmount = false, isRetry = false } = {}) {
  if ((disposed && !allowDuringUnmount) || !props.api || !props.groupId) return;
  const targetGroupId = props.groupId;
  const visible = !allowDuringUnmount && isStripViewportVisible();
  const hidden = summary?.hidden !== undefined ? Boolean(summary.hidden) : !visible;
  const mode = hidden ? "classic" : (summary?.mode || "strip");
  const payload = {
    ...summary,
    hidden,
    mode,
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
    // Keep lastViewportPayloadKey untouched on transient failure so subsequent heartbeats retry cleanly.
    // After an HTTP/2 ping failure or brief network blip, retry once on a fresh connection.
    const online = typeof navigator === "undefined" || navigator.onLine !== false;
    if (!disposed && !allowDuringUnmount && !isRetry && online && props.groupId === targetGroupId && err?.network && !err?.aborted) {
      clearViewportRetry();
      viewportRetryTimer = setTimeout(() => {
        viewportRetryTimer = 0;
        if (disposed || props.groupId !== targetGroupId) return;
        void reportViewport(getStripViewportSummary(), { force: true, isRetry: true });
      }, VIEWPORT_RETRY_DELAY_MS);
    }
  }
}

function syncViewportHeartbeat() {
  clearInterval(viewportHeartbeatTimer);
  viewportHeartbeatTimer = 0;
  if (!isStripViewportVisible() || !props.groupId) return;
  viewportHeartbeatTimer = setInterval(() => {
    if (!isStripViewportVisible()) {
      syncViewportHeartbeat();
      return;
    }
    void reportViewport(getStripViewportSummary(), { force: true });
  }, VIEWPORT_HEARTBEAT_MS);
}

async function fetchSnapshot() {
  if (!props.api || !props.groupId) return;
  const reqToken = ++snapshotToken;
  try {
    const snap = await props.api(`/groups/${encodeURIComponent(props.groupId)}/town/snapshot`);
    if (disposed || reqToken !== snapshotToken) return;
    if (snap) {
      snapshot.value = snap;
      syncHudFromSnapshot(snap);
      engine?.applySnapshot(snap);
    }
    if (!isStripViewportVisible()) {
      void reportViewport({ hidden: true, mode: "classic" }, { force: true });
    }
  } catch {}
}

function destroyEngine() {
  if (engine) {
    try {
      engine.destroy();
    } catch {}
    engine = null;
  }
}

async function mountEngine() {
  if (disposed || props.collapsed) return;
  const token = ++mountToken;
  const style = effectiveStripStyle.value;
  destroyEngine();

  try {
    let factory = null;
    if (style === "pixel") {
      const mod = await import("./office-engine-pixel.js");
      factory = mod.createOfficeEnginePixel;
    } else {
      const mod = await import("./office-engine-25d.js");
      factory = mod.createOfficeEngine25D;
    }

    await nextTick();
    if (disposed || props.collapsed || token !== mountToken || !canvasEl.value || !factory) return;

    const layout = syncLayout(props.groupId, citizenCount.value, { pushToEngine: false });
    engine = factory(canvasEl.value, {
      layout,
      groupId: props.groupId || layout.groupId,
      groupName: displayGroupName.value,
      layoutSeed: 0,
      citizenCount: citizenCount.value,
      stripMode: true,
      residents: TOWN_RESIDENTS,
      pickResidentLine,
      resolveTownAvatar,
      showResidents: snapshot.value?.town?.showResidents ?? true,
      residentMode: snapshot.value?.town?.residentMode ?? "auto",
      callbacks: {
        onSelectNpc(actor) {
          if (actor?.id) emit("select-npc", actor.id);
        },
        onClickAlertPointer(actor) {
          if (actor?.id) emit("select-alert", actor.id);
        },
        onSelectZone() {
          emit("enter-town");
        },
        onSelectResident() {
          emit("enter-town");
        },
        onViewportChange(summary) {
          void reportViewport(summary);
        },
      },
    });

    if (disposed || token !== mountToken) {
      destroyEngine();
      return;
    }

    if (snapshot.value) engine.applySnapshot(snapshot.value);
    engine.resize();
    if (!props.active) {
      engine.pause();
    } else if (isStripViewportVisible()) {
      lastViewportPayloadKey = "";
      void reportViewport(getStripViewportSummary(), { force: true });
      syncViewportHeartbeat();
    }
  } catch {}
}

watch(() => props.collapsed, (isCollapsed) => {
  if (isCollapsed) {
    mountToken++;
    destroyEngine();
    syncViewportHeartbeat();
    void reportViewport({ hidden: true, mode: "classic" }, { force: true });
  } else {
    syncViewportHeartbeat();
    if (isStripViewportVisible()) {
      void reportViewport(getStripViewportSummary(), { force: true });
    }
    void mountEngine();
  }
});

watch(() => props.active, (isActive) => {
  syncViewportHeartbeat();
  if (!engine) {
    void reportViewport(isStripViewportVisible() ? getStripViewportSummary() : { hidden: true, mode: "classic" }, { force: true });
    return;
  }
  if (isActive) {
    engine.resume();
    if (isStripViewportVisible()) {
      void reportViewport(getStripViewportSummary(), { force: true });
    }
  } else {
    engine.pause();
  }
});

watch(effectiveStripStyle, () => {
  if (!props.collapsed) {
    lastViewportPayloadKey = "";
    void mountEngine();
  }
});

watch(displayGroupName, (nextName) => {
  engine?.setGroupName?.(nextName);
});

watch(() => props.groupId, (gid) => {
  snapshotToken++;
  clearViewportRetry();
  lastViewportPayloadKey = "";
  lastTownEventSeq = props.townEvent?.__townQueue ? (Number(props.townEvent.seq) || 0) : 0;
  snapshot.value = null;
  citizenCount.value = resolveInitialCitizenCount(props.initialCitizenCount);
  syncLayout(gid, citizenCount.value, { pushToEngine: true });
  syncViewportHeartbeat();
  if (gid && isStripViewportVisible()) {
    void reportViewport(getStripViewportSummary(), { force: true });
  }
  void fetchSnapshot();
});

function handleTownEvent(ev) {
  if (!ev || (ev.data?.groupId && ev.data.groupId !== props.groupId)) return;
  if (ev.type === "town_side_quest") return;
  if (ev.type === "town_snapshot" && ev.data) {
    snapshot.value = ev.data;
    syncHudFromSnapshot(ev.data);
    engine?.applySnapshot(ev.data);
    return;
  }
  if (ev.type === "npc_intent" && ev.data) {
    syncWallClock();
    if (ev.data.weather) weather.value = ev.data.weather;
  }
  if (ev.type === "town_event" && ev.data) {
    syncWallClock();
    if (ev.data.weather) weather.value = ev.data.weather;
  }
  engine?.applyEvent(ev);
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

function onVisibilityChange() {
  syncViewportHeartbeat();
  if (!document.hidden) {
    syncWallClock();
    scheduleClockTick();
    if (isStripViewportVisible()) {
      void reportViewport(getStripViewportSummary(), { force: true });
    }
  } else {
    void reportViewport({ hidden: true, mode: "classic" }, { force: true });
  }
}

onMounted(() => {
  syncWallClock();
  scheduleClockTick();
  document.addEventListener("visibilitychange", onVisibilityChange);
  void fetchSnapshot();
  if (!props.collapsed) void mountEngine();
  syncViewportHeartbeat();
  if (isStripViewportVisible()) {
    void reportViewport(getStripViewportSummary(), { force: true });
  }
});

onBeforeUnmount(() => {
  if (props.groupId) {
    void reportViewport({ hidden: true, mode: "classic" }, { force: true, allowDuringUnmount: true });
  }
  disposed = true;
  mountToken++;
  snapshotToken++;
  clearTimeout(clockTimer);
  clearViewportRetry();
  clearInterval(viewportHeartbeatTimer);
  viewportHeartbeatTimer = 0;
  document.removeEventListener("visibilitychange", onVisibilityChange);
  destroyEngine();
});
</script>

<template>
  <section
    class="town-street-strip"
    :class="{ collapsed }"
    :data-town-theme="theme === 'ink-dark' ? 'dark' : 'light'"
    :aria-label="displayGroupName ? `${displayGroupName} 实景伴随条` : '空间实景伴随条'"
  >
    <header class="strip-bar">
      <div class="strip-meta">
        <span class="strip-badge truncate" :title="displayGroupName || undefined">✦ {{ displayGroupName || "空间" }}</span>
        <span class="strip-floorplan truncate hide-strip-mobile">{{ floorplanLabel }}</span>
        <span class="strip-sep hide-strip-mobile" aria-hidden="true">·</span>
        <span class="strip-clock hide-strip-mobile">{{ phaseInfo.icon }} {{ clockText }}</span>
        <span class="strip-weather hide-strip-mobile">{{ weatherInfo.icon }} {{ weatherInfo.short }}</span>
        <span v-if="activeCount > 0" class="strip-active">
          <span class="strip-active-dot" aria-hidden="true"></span>
          {{ activeCount }}
        </span>
        <button
          v-if="urgentNpcs.length"
          type="button"
          class="strip-urgent-btn"
          :aria-label="`${urgentNpcs.length} 项待处理任务`"
          @click="emit('select-alert', urgentNpcs[0].employeeId)"
        >
          <span>[!] {{ urgentNpcs.length }}</span>
          <span class="hide-strip-mobile"> 待处理</span>
        </button>
      </div>
      <div class="strip-actions">
        <button type="button" class="strip-btn primary-glass" title="切回全屏工作室 (Alt+W)" @click="emit('enter-town')">
          <span>全屏</span><span class="hide-strip-mobile">工作室</span>
        </button>
        <button
          type="button"
          class="strip-btn"
          :aria-expanded="!collapsed"
          @click="emit('toggle-collapse')"
        >
          <Icon :name="collapsed ? 'down' : 'arrow-up'" :size="12" />
          <span>{{ collapsed ? "展开" : "收起" }}</span>
        </button>
      </div>
    </header>
    <div v-if="!collapsed" class="strip-canvas-wrap">
      <canvas
        :key="effectiveStripStyle"
        ref="canvasEl"
        class="strip-canvas"
        :class="{ 'is-pixel': effectiveStripStyle === 'pixel' }"
      ></canvas>
    </div>
  </section>
</template>

<style scoped>
.town-street-strip {
  flex: none;
  border-bottom: 1px solid rgba(15, 23, 42, 0.09);
  background: rgba(248, 250, 252, 0.88);
  color: #15181e;
  backdrop-filter: blur(14px);
}
.strip-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 36px;
  padding: 4px 12px;
  background: rgba(255, 255, 255, 0.72);
}
.strip-meta {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  flex-wrap: nowrap;
  overflow: hidden;
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
}
.strip-badge {
  flex: none;
  max-width: 180px;
  padding: 2px 8px;
  border: 1px solid rgba(40, 96, 225, 0.22);
  border-radius: 999px;
  background: rgba(40, 96, 225, 0.09);
  color: #1c4cbc;
  font-size: 11px;
  font-weight: 600;
}
.strip-floorplan {
  max-width: 150px;
  color: #334155;
  font-weight: 600;
}
.strip-sep {
  opacity: 0.36;
  flex: none;
}
.strip-clock {
  flex: none;
  font-family: var(--mono);
  font-size: 11.5px;
  color: #475569;
}
.strip-weather {
  color: #64748b;
  overflow: hidden;
  text-overflow: ellipsis;
}
.strip-active {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
  padding: 1px 7px;
  border-radius: 999px;
  background: rgba(22, 131, 74, 0.12);
  color: #15803d;
  font-size: 11px;
  font-weight: 600;
}
.strip-active-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #16a34a;
}
.strip-urgent-btn {
  flex: none;
  min-height: 22px;
  padding: 0 8px;
  border: 1px solid rgba(220, 38, 38, 0.35);
  border-radius: 999px;
  background: #dc2626;
  color: #ffffff;
  font-size: 11px;
  font-weight: 600;
}
.strip-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: none;
}
.strip-btn {
  min-height: 24px;
  padding: 0 9px;
  border: 1px solid rgba(15, 23, 42, 0.12);
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.85);
  color: #334155;
  font-size: 11.5px;
  font-weight: 500;
}
.strip-btn:hover {
  background: #ffffff;
  border-color: rgba(15, 23, 42, 0.22);
  color: #15181e;
}
.strip-btn.primary-glass {
  border-color: rgba(40, 96, 225, 0.32);
  background: #2860e1;
  color: #ffffff;
  font-weight: 600;
}
.strip-btn.primary-glass:hover {
  background: #1f51c4;
  border-color: #1f51c4;
  color: #ffffff;
}
.strip-canvas-wrap {
  position: relative;
  height: 162px;
  width: 100%;
  overflow: hidden;
  background: #e6edf4;
}
.strip-canvas {
  display: block;
  width: 100%;
  height: 100%;
}
.strip-canvas.is-pixel {
  image-rendering: pixelated;
}

.town-street-strip[data-town-theme="dark"] {
  border-bottom-color: rgba(148, 174, 240, 0.14);
  background: rgba(15, 20, 36, 0.9);
  color: #eef2ff;
}
[data-town-theme="dark"] .strip-bar {
  background: rgba(18, 24, 41, 0.85);
}
[data-town-theme="dark"] .strip-badge {
  border-color: rgba(122, 162, 255, 0.32);
  background: rgba(122, 162, 255, 0.14);
  color: #a9c4ff;
}
[data-town-theme="dark"] .strip-floorplan {
  color: #dce5fa;
}
[data-town-theme="dark"] .strip-clock {
  color: #a5b8e4;
}
[data-town-theme="dark"] .strip-weather {
  color: #94a3c4;
}
[data-town-theme="dark"] .strip-active {
  background: rgba(74, 222, 128, 0.16);
  color: #86efac;
}
[data-town-theme="dark"] .strip-btn {
  background: rgba(255, 255, 255, 0.05);
  border-color: rgba(148, 174, 240, 0.18);
  color: #cbd5f0;
}
[data-town-theme="dark"] .strip-btn:hover {
  background: rgba(148, 174, 240, 0.12);
  color: #ffffff;
}
[data-town-theme="dark"] .strip-btn.primary-glass {
  background: #3b6ef5;
  border-color: rgba(122, 162, 255, 0.45);
  color: #ffffff;
}
[data-town-theme="dark"] .strip-canvas-wrap {
  background: #0d1321;
}

@media (max-width: 767px) {
  .hide-strip-mobile {
    display: none;
  }
  .strip-bar {
    min-height: 44px;
    gap: 6px;
    padding: 4px max(10px, env(safe-area-inset-right, 0px)) 4px max(10px, env(safe-area-inset-left, 0px));
  }
  .strip-meta {
    gap: 6px;
    overflow: visible;
  }
  .strip-badge {
    max-width: 128px;
  }
  .strip-urgent-btn {
    flex: 0 0 auto;
    min-height: 36px;
    padding: 0 10px;
    font-size: 12px;
  }
  .strip-btn {
    min-height: 36px;
    padding: 0 11px;
    font-size: 12px;
  }
  .strip-canvas-wrap {
    height: 128px;
  }
}

@media (pointer: coarse) {
  .strip-bar {
    padding-left: max(10px, env(safe-area-inset-left, 0px));
    padding-right: max(10px, env(safe-area-inset-right, 0px));
  }
  .strip-urgent-btn {
    flex: 0 0 auto;
    min-height: 38px;
    padding: 0 10px;
  }
  .strip-btn {
    min-height: 38px;
    padding: 0 11px;
  }
}
</style>
