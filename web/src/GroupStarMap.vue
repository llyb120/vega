<script setup vapor>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import Icon from "./Icon.vue";
import { taskDisplayTitle } from "./conversation.js";
import { resolveChainTitle } from "../../shared/task-chain";
import { isEnded, isRunningTask, isWaitingTask, needsAttention, planProgress, shortTime, taskLabel } from "./task-status.js";
import {
  DETAIL_ZOOM_ENTER,
  DETAIL_ZOOM_EXIT,
  bannerCounterScale,
  buildProvinces,
  capitalNodeId,
  computeGroupRealmLayout,
  computeJunAreas,
  computeProvinceBannerAnchors,
  fitCartographicText,
  groupSeedOffset,
  junIdOf,
  junLabelCounterScale,
  mapEdgeLabel,
  mapStateLabel,
  mapStateOf,
  resolveZoomLod,
} from "./group-map-engine.js";
import {
  STAR_CLASSES,
  STAR_SPACE_THEMES,
  buildGroupSkyConstellations,
  buildGroupStarCatalog,
  buildHyperlanes,
  buildSpaceLayers,
  buildStarJunColorMap,
  buildStarRoutes,
  computeStarFitCamera,
  computeStarSectorZoomCamera,
  disposeSpaceLayers,
  fogSitePosition,
  hashStarStr,
  paintSpace,
  resolveEmpireStarPalette,
  resolveStarLodVisibility,
  resolveStarOverviewClickAction,
  resolveStarZoomLod,
  starMetaForNode,
} from "./group-star-map-engine.js";

const props = defineProps({
  group: Object,
  members: { type: Array, default: () => [] },
  loading: Boolean,
  focusedBotId: { type: String, default: "" },
  fullscreen: Boolean,
  active: { type: Boolean, default: true },
  renameChain: Function,
});

const emit = defineEmits(["select-task", "select-bot", "toggle-fullscreen", "open-search", "close"]);

const stageEl = ref(null);
const spaceCanvasEl = ref(null);
const viewportEl = ref(null);
const panLayerEl = ref(null);
const svgEl = ref(null);
const tooltipEl = ref(null);
const renameInputEl = ref(null);

const activeFilter = ref("all");
const focusedChainId = ref("");
const focusedChainName = ref("");
const showGrid = ref(false);
const beaconsExpanded = ref(false);
const statusNote = ref("");
const renameModal = ref(null);
const zoomLod = ref("overview");
const starLod = ref("mid");
const pageHidden = ref(typeof document !== "undefined" ? Boolean(document.hidden) : false);
const offscreenPaused = ref(false);
const manualPaused = ref(false);

const animationsPaused = computed(() => !props.active || pageHidden.value || offscreenPaused.value || manualPaused.value);
const lodVisibility = computed(() => resolveStarLodVisibility(starLod.value));

const tooltip = ref({
  show: false,
  prov: "",
  stateText: "",
  stateKind: "",
  title: "",
  intel: "",
  meta: "",
  hint: "",
});
let tooltipVisible = false;
let lastTooltipKey = "";
let lastTooltipTransform = "";
let lastLayerTransform = "";
let lastBannerScaleStr = "";
let lastJunScaleStr = "";
let windowPointersBound = false;

// Camera & interaction state (non-reactive for 60fps gestures)
const PAN_OVERSCAN = 260;
const cam = { x: 0, y: 0, scale: 1 };
const committedCam = { x: 0, y: 0, scale: 1 };
const activePointers = new Map(); // pointerId -> { x, y, type }
let dragPointerId = null;
let dragPointerType = "mouse";
let dragMoved = false;
let dragStart = { x: 0, y: 0, camX: 0, camY: 0 };
let pinchStart = null;
let velocity = { vx: 0, vy: 0, lastX: 0, lastY: 0, lastT: 0 };
let suppressClickUntil = 0;
let lastTouchAt = 0;
let pointerInteracting = false;
let inertiaInteracting = false;
let wheelInteracting = false;
let inertiaRaf = 0;
let cameraAnimRaf = 0;
let cameraAnimTimer = 0;
let spaceRepaintRaf = 0;
let wheelCommitTimer = 0;
let tooltipRaf = 0;
let tooltipPos = { x: 0, y: 0 };
let noteTimer = 0;
let revealTimer = 0;
let revealToken = 0;

let spaceLayers = null;
let lastSpaceSeed = NaN;
let resizeObserver = null;
let intersectionObserver = null;
let cachedBgVoid = STAR_SPACE_THEMES.deep.bgVoid;
let cachedStageRect = null;
let cachedViewportRect = null;
let viewportRectDirty = true;
let lastObservedSize = { width: 0, height: 0 };
let lastCompensatedScale = NaN;
let lastPaintedCam = null;

let cachedWorldRoot = null;
let cachedBannerScalers = [];
let cachedJunScalers = [];
let cachedCapitalScalers = [];
let hoveredNodeId = "";
let hoveredNodes = { cells: new Map(), hits: new Map() };
let hoveredJunId = "";
let hoveredJuns = { cells: new Map(), labels: new Map() };
let activeHoverEl = null;

let hasFittedOnce = false;
let hasPlayedReveal = false;
let hasDeferredInitialLoad = false;
let lastGroupId = "";
let previousCells = new Map();
let previousTaskSnapshot = new Map(); // taskId -> { status, title }
let lastLayout = null;
let lastTopologyKey = "";
let lastRenderStructKey = "";
let layoutPersisted = false;
let pendingRender = false;
let pendingRefit = false;
let pendingFocusSync = false;

function createEmptyRenderIndex() {
  return {
    provById: new Map(),
    empPalById: new Map(),
    tasksByProv: new Map(),
    taskById: new Map(),
    junAreas: new Map(),
    capitals: new Map(),
    taskCells: new Map(),
    junLabels: new Map(),
    lanes: [],
    routes: [],
  };
}
let renderIndex = createEmptyRenderIndex();

// =========================================================================
// Helpers: Seeds, Cell Persistence, Task Formatting & Stats
// =========================================================================
function safeSvgId(raw) {
  return String(raw || "").replace(/[^a-zA-Z0-9_-]/g, "_");
}

function ensureSpaceLayers(groupId) {
  const seed = hashStarStr(`space:${groupId || "default"}`);
  if (spaceLayers && lastSpaceSeed === seed) return;
  disposeSpaceLayers(spaceLayers);
  spaceLayers = buildSpaceLayers({ theme: "deep", seed });
  lastSpaceSeed = seed;
  lastPaintedCam = null;
}

function loadPersistedCells(groupId) {
  const map = new Map();
  if (!groupId || typeof localStorage === "undefined") return map;
  try {
    const raw = JSON.parse(localStorage.getItem(`vega:group-map-cells:${groupId}`) || "null");
    if (raw && typeof raw === "object") {
      for (const [k, v] of Object.entries(raw)) {
        if (v && Number.isInteger(v.q) && Number.isInteger(v.r)) map.set(k, { q: v.q, r: v.r });
      }
    }
  } catch {}
  return map;
}

function persistCells(groupId, cells) {
  if (!groupId || typeof localStorage === "undefined") return;
  try {
    const obj = {};
    for (const [k, v] of cells.entries()) obj[k] = { q: v.q, r: v.r };
    localStorage.setItem(`vega:group-map-cells:${groupId}`, JSON.stringify(obj));
  } catch {}
}

function taskNote(task) {
  if (task.status === "waiting") return task.waiting || "等待补充信息";
  if (task.status === "approval") return task.approval || "等待主公确认";
  if (task.status === "failed") return task.error || task.summary || "任务受挫，点开查看详情";
  if (task.status === "stopped") return task.summary || "任务已手动停止，可点开分支重做";
  if (task.status === "cancelled") return task.summary || "任务已取消";
  if (task.status === "sealed") return task.summary || "任务已封存归档（只读）";
  return task.summary || task.progress?.at(-1)?.text || task.queueReason || "点击进入任务话题";
}

function requesterLabel(task) {
  if (!task.requester) return "";
  return task.requester.kind === "employee" ? `热心市民「${task.requester.name}」` : task.requester.name || "";
}

function svgNode(tag, attrs = {}, text = null) {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v !== undefined && v !== null) el.setAttribute(k, String(v));
  }
  if (text !== null) el.textContent = text;
  return el;
}

function measureVisualUnits(str) {
  const s = String(str || "");
  let sum = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.codePointAt(i) || 0;
    if (code > 0xffff) i++;
    if (code <= 0x20) sum += 0.36;
    else if (code <= 0x7e) sum += code >= 65 && code <= 90 ? 0.66 : 0.54;
    else sum += 1;
  }
  return sum;
}

function setTransientNote(text) {
  clearTimeout(noteTimer);
  statusNote.value = text;
  if (text) {
    noteTimer = setTimeout(() => {
      if (statusNote.value === text) statusNote.value = "";
    }, 3800);
  }
}

// =========================================================================
// Reactive Data Derivations (Real Vega Group & Tasks)
// =========================================================================
const provinces = computed(() =>
  buildProvinces(props.members, props.group?.employees, props.group?.running),
);

function compactEdgeText(val, max = 160) {
  if (!val) return "";
  const raw =
    typeof val === "string"
      ? val
      : typeof val === "object"
        ? val.summary || val.content || val.text || val.title || val.evidence || ""
        : "";
  const s = String(raw || "").trim();
  return s.length > max ? s.slice(0, max) : s;
}

const flatStarTaskCache = new WeakMap();

const starCatalog = computed(() => {
  const groupKey = props.group?.id || "";
  const rawTasks = [];
  for (const member of props.members || []) {
    for (const task of member.tasks || []) {
      rawTasks.push({
        id: task.id,
        provinceId: member.id,
        chainId: task.chainId,
        chainSeq: task.chainSeq,
        createdAt: task.createdAt,
      });
    }
  }
  return buildGroupStarCatalog({
    groupKey,
    provinces: provinces.value,
    tasks: rawTasks,
  });
});

const flatTasks = computed(() => {
  const out = [];
  const groupKey = props.group?.id || "";
  const catalog = starCatalog.value;
  for (const member of props.members || []) {
    const pid = member.id;
    for (const task of member.tasks || []) {
      const hit = task && typeof task === "object" ? flatStarTaskCache.get(task) : null;
      if (hit && hit.provinceId === pid && hit.groupKey === groupKey && hit.catalog === catalog) {
        out.push(hit.entry);
        continue;
      }
      const fullTitle = taskDisplayTitle(task);
      const assigned = catalog.byTaskId.get(String(task.id));
      const fallback = assigned ? null : starMetaForNode(task.id, groupKey);
      const starName = assigned?.starName || fallback.starName;
      const spectralClass = assigned?.spectralClass || fallback.spectralClass;
      const mapState = mapStateOf(task.status);
      const entry = {
        id: task.id,
        status: task.status,
        createdAt: task.createdAt,
        finishedAt: task.finishedAt,
        chainId: task.chainId,
        chainSeq: task.chainSeq,
        chainTitle: task.chainTitle || "",
        parentId: task.parentId,
        edgeKind: task.edgeKind,
        canControl: Boolean(task.canControl),
        requester: task.requester && { id: task.requester.id, kind: task.requester.kind, name: task.requester.name },
        progressBar: mapState === "marching" ? planProgress(task.plan) : null,
        plan: Array.isArray(task.plan)
          ? task.plan.map((s) => ({
              content: compactEdgeText(s?.content, 120),
              text: compactEdgeText(s?.text, 120),
              status: String(s?.status || ""),
            }))
          : undefined,
        progress:
          Array.isArray(task.progress) && task.progress.length
            ? task.progress.slice(-2).map((p) => ({
                content: compactEdgeText(p?.content, 120),
                text: compactEdgeText(p?.text, 120),
              }))
            : undefined,
        summary: compactEdgeText(task.summary, 160),
        result: compactEdgeText(task.result, 160),
        completion: compactEdgeText(task.completion, 160),
        waiting: compactEdgeText(task.waiting, 160),
        approval: compactEdgeText(task.approval, 160),
        error: compactEdgeText(task.error, 160),
        queueReason: compactEdgeText(task.queueReason, 160),
        branchLabel: compactEdgeText(task.branchLabel, 80),
        provinceId: pid,
        fullTitle,
        shortTitle: fullTitle.length > 13 ? fullTitle.slice(0, 12) + "…" : fullTitle,
        intel: taskNote(task),
        mapState,
        starName,
        spectralClass,
        realmId: assigned?.realmId || "",
        realmName: assigned?.realmName || "",
        asterismId: assigned?.asterismId || "",
        asterismName: assigned?.asterismName || "",
      };
      if (task && typeof task === "object") flatStarTaskCache.set(task, { provinceId: pid, groupKey, catalog, entry });
      out.push(entry);
    }
  }
  return out;
});

// Compact fingerprints deduplicate no-op revision bumps without JSON.stringify overhead on derived palettes
const appearanceKey = computed(() => {
  const parts = [];
  for (const p of provinces.value) {
    parts.push(
      `P:${p.id}\x1f${p.name}\x1f${p.hex}\x1f${p.mine ? 1 : 0}\x1f${p.ownerName}\x1f${p.sleeping ? 1 : 0}\x1f${p.running ? 1 : 0}\x1f${p.endedHidden}\x1f${p.seed.q},${p.seed.r}`,
    );
  }
  for (const t of flatTasks.value) {
    let planSig = "";
    if (t.plan) {
      for (let i = 0; i < t.plan.length; i++) {
        const s = t.plan[i];
        planSig += `${s.status}:${s.content || s.text}\x1e`;
      }
    }
    let progSig = "";
    if (t.progress) {
      for (let i = 0; i < t.progress.length; i++) {
        const p = t.progress[i];
        progSig += `${p.content || p.text}\x1e`;
      }
    }
    const pct = t.progressBar ? `${t.progressBar.done}/${t.progressBar.total}/${t.progressBar.percent}` : "";
    const req = t.requester ? `${t.requester.kind}:${t.requester.id}:${t.requester.name}` : "";
    parts.push(
      `T:${t.id}\x1f${t.provinceId}\x1f${t.status}\x1f${t.createdAt || 0}\x1f${t.chainId || ""}\x1f${t.chainSeq ?? ""}\x1f${t.chainTitle}\x1f${t.parentId || ""}\x1f${t.edgeKind || ""}\x1f${t.branchLabel}\x1f${t.fullTitle}\x1f${t.intel}\x1f${t.summary}\x1f${t.result}\x1f${t.completion}\x1f${t.waiting}\x1f${t.approval}\x1f${t.error}\x1f${t.queueReason}\x1f${t.canControl ? 1 : 0}\x1f${req}\x1f${pct}\x1f${progSig}\x1f${planSig}`,
    );
  }
  return parts.join("\n");
});

const renderStructKey = computed(() => {
  const parts = [`G:${props.group?.id || ""}`];
  for (const p of provinces.value) {
    parts.push(
      `P:${p.id}\x1f${p.name}\x1f${p.hex}\x1f${p.mine ? 1 : 0}\x1f${p.ownerName}\x1f${p.sleeping ? 1 : 0}\x1f${p.running ? 1 : 0}\x1f${p.seed.q},${p.seed.r}`,
    );
  }
  for (const t of flatTasks.value) {
    const req = t.requester ? `${t.requester.kind}:${t.requester.id}:${t.requester.name}` : "";
    parts.push(
      `T:${t.id}\x1f${t.provinceId}\x1f${t.status}\x1f${t.createdAt || 0}\x1f${t.chainId || ""}\x1f${t.chainSeq ?? ""}\x1f${t.chainTitle}\x1f${t.parentId || ""}\x1f${t.edgeKind || ""}\x1f${t.fullTitle}\x1f${t.canControl ? 1 : 0}\x1f${req}`,
    );
  }
  return parts.join("\n");
});

const topologyKey = computed(() => {
  const parts = [`G:${props.group?.id || ""}`];
  for (const p of provinces.value) parts.push(`${p.id}:${p.seed.q},${p.seed.r}`);
  const sorted = flatTasks.value.slice().sort((a, b) => String(a.id).localeCompare(String(b.id)));
  for (const t of sorted) {
    parts.push(
      `${t.id}|${t.provinceId}|${t.chainId || ""}|${t.chainSeq ?? ""}|${t.parentId || ""}|${t.createdAt || 0}|${t.requester?.kind || ""}|${t.requester?.id || ""}`,
    );
  }
  return parts.join("\n");
});

const junMetaById = computed(() => {
  const grouped = new Map();
  for (const t of flatTasks.value) {
    const jid = junIdOf(t);
    if (!grouped.has(jid)) grouped.set(jid, []);
    grouped.get(jid).push(t);
  }
  const map = new Map();
  for (const [jid, list] of grouped.entries()) {
    const title = resolveChainTitle(list, (t) => t.fullTitle);
    const controllableTask = list.find((t) => t.canControl) || null;
    map.set(jid, {
      junId: jid,
      chainId: list.find((t) => t.chainId)?.chainId || "",
      title,
      count: list.length,
      isChain: list.length > 1,
      controllableTask,
    });
  }
  return map;
});

const junNameOf = (task) => junMetaById.value.get(junIdOf(task))?.title || task.fullTitle;

const focusedChainMeta = computed(() => {
  if (!focusedChainId.value) return null;
  return junMetaById.value.get(focusedChainId.value) || null;
});

const stats = computed(() => {
  let active = 0;
  let attention = 0;
  let waiting = 0;
  let ended = 0;
  const juns = new Set();
  for (const t of flatTasks.value) {
    juns.add(junIdOf(t));
    if (isRunningTask(t.status)) active++;
    else if (needsAttention(t.status)) attention++;
    else if (isWaitingTask(t.status)) waiting++;
    else if (isEnded(t.status)) ended++;
  }
  return { all: flatTasks.value.length, active, attention, waiting, ended, juns: juns.size };
});

const beaconTasks = computed(() => {
  const provById = new Map(provinces.value.map((p) => [p.id, p]));
  return flatTasks.value
    .filter((t) => t.mapState === "beacon")
    .map((t) => ({ task: t, prov: provById.get(t.provinceId) }));
});

const visibleBeacons = computed(() => (beaconsExpanded.value ? beaconTasks.value : beaconTasks.value.slice(0, 3)));
const totalEndedHidden = computed(() => provinces.value.reduce((sum, p) => sum + (p.endedHidden || 0), 0));

// =========================================================================
// Viewport Measurement, Space Canvas Paint & Camera Transforms
// =========================================================================
function measureViewportRect() {
  const vp = viewportEl.value;
  if (!vp) return null;
  const r = vp.getBoundingClientRect();
  cachedViewportRect = { left: r.left, top: r.top, width: r.width, height: r.height };
  viewportRectDirty = false;
  if (stageEl.value) {
    const sr = stageEl.value.getBoundingClientRect();
    cachedStageRect = { left: sr.left, top: sr.top, width: sr.width, height: sr.height };
  }
  return cachedViewportRect;
}

function getViewportRect(force = false) {
  if (force || viewportRectDirty || !cachedViewportRect || cachedViewportRect.width <= 0) {
    return measureViewportRect();
  }
  return cachedViewportRect;
}

function markViewportRectDirty() {
  viewportRectDirty = true;
}

function isGestureInteracting() {
  return pointerInteracting || inertiaInteracting || wheelInteracting;
}

function syncInteractingClass() {
  stageEl.value?.classList.toggle("is-interacting", isGestureInteracting());
}

function setPointerInteracting(active) {
  if (pointerInteracting === active) return;
  pointerInteracting = active;
  syncInteractingClass();
}

function repaintSpaceCanvas(force = false) {
  const cv = spaceCanvasEl.value;
  if (!cv || !spaceLayers) return;
  const rect = getViewportRect();
  const width = Math.round(rect?.width || cv.clientWidth || 0);
  const height = Math.round(rect?.height || cv.clientHeight || 0);
  if (width <= 0 || height <= 0) return;

  if (
    !force &&
    lastPaintedCam &&
    lastPaintedCam.width === width &&
    lastPaintedCam.height === height &&
    Math.abs(lastPaintedCam.x - cam.x) < 0.05 &&
    Math.abs(lastPaintedCam.y - cam.y) < 0.05 &&
    Math.abs(lastPaintedCam.scale - cam.scale) < 0.0002
  ) {
    return;
  }

  paintSpace(cv, cam, spaceLayers, { width, height, bgVoid: cachedBgVoid, theme: "deep" });
  lastPaintedCam = { x: cam.x, y: cam.y, scale: cam.scale, width, height };
}

function syncZoomLod() {
  const forceDetail = !!focusedChainId.value;
  const nextZoom = resolveZoomLod(cam.scale, zoomLod.value, forceDetail);
  const nextStar = resolveStarZoomLod(cam.scale, starLod.value, forceDetail);
  if (nextZoom !== zoomLod.value || nextStar !== starLod.value) {
    const enteredOverview = nextZoom === "overview" && zoomLod.value !== "overview";
    zoomLod.value = nextZoom;
    starLod.value = nextStar;
    if (enteredOverview) lastJunScaleStr = "";
    clearHoveredNode();
    clearHoveredJun();
    hideTooltip();
  }
}

function estimatePlateTextWidth(text, fontSize = 11) {
  let units = 0;
  for (const ch of String(text || "")) {
    units += ch.charCodeAt(0) > 255 ? 1.04 : ch === " " || ch === "·" ? 0.45 : 0.62;
  }
  return Math.ceil(units * fontSize);
}

function rectOverlapArea(a, b, pad = 0) {
  const ox = Math.min(a.maxX, b.maxX + pad) - Math.max(a.minX, b.minX - pad);
  if (ox <= 0) return 0;
  const oy = Math.min(a.maxY, b.maxY + pad) - Math.max(a.minY, b.minY - pad);
  return oy > 0 ? ox * oy : 0;
}

/** Smooth, capped counter-scale for capital star nameplates so text stays crisp & readable across mid & macro zoom. */
function capitalPlateCounterScale(scale) {
  const s = Number.isFinite(scale) && scale > 0 ? scale : 1;
  if (s >= 0.96) return 1;
  return Math.min(1.58, Math.pow(0.96 / Math.max(0.35, s), 0.78));
}

function syncZoomCompensation(scale = cam.scale, force = false) {
  if (!force && Number.isFinite(lastCompensatedScale) && Math.abs(scale - lastCompensatedScale) < 0.0005 && (zoomLod.value !== "overview" || lastJunScaleStr !== "")) {
    return;
  }
  lastCompensatedScale = scale;
  if (cachedBannerScalers.length) {
    const inv = bannerCounterScale(scale).toFixed(4);
    if (force || inv !== lastBannerScaleStr) {
      lastBannerScaleStr = inv;
      for (let i = 0; i < cachedBannerScalers.length; i++) {
        const item = cachedBannerScalers[i];
        if (item.el.isConnected) {
          item.el.setAttribute("transform", `scale(${inv}) translate(${item.ox}, ${item.oy})`);
        }
      }
    }
  }
  // Skip rewriting hidden sector labels in detail/micro LOD or when scale >= 0.88 (always 1.0000)
  if (cachedJunScalers.length && (zoomLod.value === "overview" || force)) {
    const junScale = junLabelCounterScale(scale).toFixed(4);
    if (force || junScale !== lastJunScaleStr) {
      lastJunScaleStr = junScale;
      for (let i = 0; i < cachedJunScalers.length; i++) {
        const item = cachedJunScalers[i];
        if (!item.el.isConnected) continue;
        item.el.setAttribute(
          "transform",
          item.angleDeg ? `scale(${junScale}) rotate(${item.angleDeg})` : `scale(${junScale})`,
        );
      }
    }
  }
  if (cachedCapitalScalers.length) {
    const capScale = capitalPlateCounterScale(scale).toFixed(4);
    for (const item of cachedCapitalScalers) {
      if (item.el.isConnected) {
        item.el.setAttribute(
          "transform",
          `translate(${item.ax}, ${item.ay}) scale(${capScale}) translate(${item.ox}, ${item.oy})`,
        );
      }
    }
  }
}

function setPanLayerTransform(value) {
  if (value === lastLayerTransform) return;
  const layer = panLayerEl.value;
  if (!layer) return;
  lastLayerTransform = value;
  layer.style.transform = value;
}

function cancelSpaceRepaint() {
  if (spaceRepaintRaf) {
    cancelAnimationFrame(spaceRepaintRaf);
    spaceRepaintRaf = 0;
  }
}

function scheduleSpaceRepaint() {
  if (spaceRepaintRaf) return;
  spaceRepaintRaf = requestAnimationFrame(() => {
    spaceRepaintRaf = 0;
    if (!props.active || animationsPaused.value) return;
    repaintSpaceCanvas();
  });
}

/** Commit crisp vector camera into SVG #starWorldRoot and reset overscanned GPU pan layer. */
function applyTransform(forcePaint = false) {
  cancelSpaceRepaint();
  syncZoomLod();
  if (cachedWorldRoot?.isConnected) {
    cachedWorldRoot.setAttribute(
      "transform",
      `translate(${(cam.x + PAN_OVERSCAN).toFixed(1)}, ${(cam.y + PAN_OVERSCAN).toFixed(1)}) scale(${cam.scale.toFixed(4)})`,
    );
  }
  committedCam.x = cam.x;
  committedCam.y = cam.y;
  committedCam.scale = cam.scale;
  setPanLayerTransform("translate3d(0px, 0px, 0px)");
  syncZoomCompensation(cam.scale, forcePaint);
  repaintSpaceCanvas(forcePaint);
}

/**
 * Pure GPU-composited pan/zoom during active drag, pinch, inertia, and wheel gestures:
 * updates .star-pan-layer synchronously via translate3d/scale (zero-frame latency, zero SVG
 * DOM rebakes) while rAF-coalescing deep-space canvas repaints to at most once per frame.
 */
function applyGestureTransform(immediateCanvas = false) {
  syncZoomLod();
  const layer = panLayerEl.value;
  if (!layer) {
    applyTransform();
    return;
  }
  const ds = cam.scale / (committedCam.scale || 1);
  const tx = cam.x - committedCam.x * ds + PAN_OVERSCAN * (1 - ds);
  const ty = cam.y - committedCam.y * ds + PAN_OVERSCAN * (1 - ds);
  const rect = getViewportRect();
  const vpW = rect?.width || 1000;
  const vpH = rect?.height || 700;
  const margin = 24;
  const left = -PAN_OVERSCAN + tx;
  const top = -PAN_OVERSCAN + ty;
  const right = left + (vpW + PAN_OVERSCAN * 2) * ds;
  const bottom = top + (vpH + PAN_OVERSCAN * 2) * ds;
  if (left > -margin || top > -margin || right < vpW + margin || bottom < vpH + margin || ds > 1.9 || ds < 0.55) {
    applyTransform();
    return;
  }
  if (Math.abs(ds - 1) >= 0.0005) syncZoomCompensation(cam.scale);
  setPanLayerTransform(
    Math.abs(ds - 1) < 0.0005
      ? `translate3d(${tx.toFixed(1)}px, ${ty.toFixed(1)}px, 0)`
      : `translate3d(${tx.toFixed(1)}px, ${ty.toFixed(1)}px, 0) scale(${ds.toFixed(4)})`,
  );
  if (immediateCanvas) {
    cancelSpaceRepaint();
    repaintSpaceCanvas();
  } else {
    scheduleSpaceRepaint();
  }
}

function stopCameraAnim() {
  if (cameraAnimRaf) {
    cancelAnimationFrame(cameraAnimRaf);
    cameraAnimRaf = 0;
  }
  if (cameraAnimTimer) {
    clearTimeout(cameraAnimTimer);
    cameraAnimTimer = 0;
  }
}

function stopInertia() {
  stopCameraAnim();
  if (inertiaRaf) {
    cancelAnimationFrame(inertiaRaf);
    inertiaRaf = 0;
  }
  if (inertiaInteracting) {
    inertiaInteracting = false;
    syncInteractingClass();
  }
}

function syncSvgAnimationPlayback() {
  const svg = svgEl.value;
  if (!svg) return;
  try {
    if (animationsPaused.value) svg.pauseAnimations?.();
    else svg.unpauseAnimations?.();
  } catch {}
}

function getCameraInsets(rect) {
  const hasBeacons = beaconTasks.value.length > 0;
  return {
    top: stats.value.all > 0 ? 64 : 48,
    right: 64,
    bottom: rect.width < 768 ? 52 : 68,
    left: hasBeacons && rect.width > 980 ? 316 : 48,
  };
}

function animateCameraTo(target, { duration = 280 } = {}) {
  stopInertia();
  clearTimeout(wheelCommitTimer);
  wheelCommitTimer = 0;
  if (wheelInteracting) {
    wheelInteracting = false;
    syncInteractingClass();
  }
  clearSvgHover();
  const rect = getViewportRect();
  if (!rect || rect.width <= 0 || rect.height <= 0 || !target) return;

  const targetScale = Math.min(2.4, Math.max(0.35, target.scale));
  const reducedMotion = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  const distMove = Math.hypot(target.x - cam.x, target.y - cam.y);
  const scaleDiff = Math.abs(targetScale - cam.scale);

  if (reducedMotion || duration <= 0 || (distMove < 1.5 && scaleDiff < 0.005)) {
    cam.x = target.x;
    cam.y = target.y;
    cam.scale = targetScale;
    applyTransform(true);
    return;
  }

  const vw = rect.width;
  const vh = rect.height;
  const s0 = cam.scale || 1;
  const s1 = targetScale;
  const wx0 = (vw / 2 - cam.x) / s0;
  const wy0 = (vh / 2 - cam.y) / s0;
  const wx1 = (vw / 2 - target.x) / s1;
  const wy1 = (vh / 2 - target.y) / s1;
  const startAt = performance.now();

  const finishAnim = () => {
    stopCameraAnim();
    if (!props.active) return;
    cam.x = target.x;
    cam.y = target.y;
    cam.scale = s1;
    applyTransform(true);
  };

  const step = () => {
    if (!props.active) {
      stopCameraAnim();
      return;
    }
    const rawT = Math.min(1, Math.max(0, (performance.now() - startAt) / duration));
    if (rawT >= 1) {
      finishAnim();
      return;
    }
    const eased = 1 - Math.pow(1 - rawT, 3);
    const s = s0 * Math.pow(s1 / s0, eased);
    const wx = wx0 + (wx1 - wx0) * eased;
    const wy = wy0 + (wy1 - wy0) * eased;
    cam.scale = s;
    cam.x = vw / 2 - wx * s;
    cam.y = vh / 2 - wy * s;
    applyGestureTransform(true);
    cameraAnimRaf = requestAnimationFrame(step);
  };
  cameraAnimRaf = requestAnimationFrame(step);
  // Guarantee completion even if rAF is throttled (background tab / headless virtual-time)
  cameraAnimTimer = setTimeout(finishAnim, duration + 64);
}

function zoomToSector(area) {
  if (!area) return;
  const rect = getViewportRect(true);
  if (!rect || rect.width <= 0 || rect.height <= 0) return;
  const insets = {
    ...getCameraInsets(rect),
    minScale: DETAIL_ZOOM_ENTER + 0.14,
    maxScale: 1.85,
  };
  const target = computeStarSectorZoomCamera(area, rect.width, rect.height, insets);
  animateCameraTo(target, { duration: 280 });
}

function fitCamera(layout, { lockFit = !(props.loading && flatTasks.value.length === 0), commit = true } = {}) {
  stopCameraAnim();
  const rect = getViewportRect(true);
  if (!rect || rect.width <= 0 || rect.height <= 0) return false;
  const insets = {
    ...getCameraInsets(rect),
    minScale: 0.38,
    maxScale: 1.04,
  };
  const fitted = computeStarFitCamera(layout?.coords, rect.width, rect.height, insets);
  cam.x = fitted.x;
  cam.y = fitted.y;
  cam.scale = fitted.scale;
  if (lockFit) hasFittedOnce = true;
  lastPaintedCam = null;
  if (commit) {
    applyTransform(true);
  } else {
    cancelSpaceRepaint();
    syncZoomLod();
    committedCam.x = cam.x;
    committedCam.y = cam.y;
    committedCam.scale = cam.scale;
    setPanLayerTransform("translate3d(0px, 0px, 0px)");
  }
  return true;
}

function flyTo(x, y, targetScale = 1.24) {
  stopInertia();
  const rect = getViewportRect();
  if (!rect || rect.width <= 0 || rect.height <= 0) return;
  cam.scale = Math.min(2.4, Math.max(0.35, targetScale));
  cam.x = rect.width / 2 - x * cam.scale;
  cam.y = rect.height / 2 - y * cam.scale;
  applyTransform();
}

function flyToTask(taskId) {
  const pos = lastLayout?.coords.get(taskId);
  if (pos) flyTo(pos.cx, pos.cy, Math.max(cam.scale, DETAIL_ZOOM_ENTER + 0.14));
}

function zoomBy(factor) {
  stopInertia();
  clearTimeout(wheelCommitTimer);
  wheelCommitTimer = 0;
  if (wheelInteracting) {
    wheelInteracting = false;
    syncInteractingClass();
  }
  const rect = getViewportRect();
  if (!rect || rect.width <= 0 || rect.height <= 0) return;
  const mx = rect.width / 2;
  const my = rect.height / 2;
  const next = Math.min(2.4, Math.max(0.35, cam.scale * factor));
  cam.x = mx - (mx - cam.x) * (next / cam.scale);
  cam.y = my - (my - cam.y) * (next / cam.scale);
  cam.scale = next;
  applyTransform();
}

function toggleZoomLod() {
  stopInertia();
  clearTimeout(wheelCommitTimer);
  wheelCommitTimer = 0;
  if (wheelInteracting) {
    wheelInteracting = false;
    syncInteractingClass();
  }
  const rect = getViewportRect();
  if (!rect || rect.width <= 0 || rect.height <= 0) return;
  if (zoomLod.value === "overview") {
    const mx = rect.width / 2;
    const my = rect.height / 2;
    const next = Math.min(2.4, Math.max(DETAIL_ZOOM_ENTER + 0.16, cam.scale * 1.35));
    cam.x = mx - (mx - cam.x) * (next / cam.scale);
    cam.y = my - (my - cam.y) * (next / cam.scale);
    cam.scale = next;
    applyTransform();
  } else {
    focusedChainId.value = "";
    focusedChainName.value = "";
    syncFilterAndFocus();
    if (lastLayout) {
      fitCamera(lastLayout);
      if (cam.scale >= DETAIL_ZOOM_EXIT) {
        const curRect = getViewportRect();
        if (!curRect) return;
        const mx = curRect.width / 2;
        const my = curRect.height / 2;
        const next = Math.min(0.88, DETAIL_ZOOM_EXIT - 0.14);
        cam.x = mx - (mx - cam.x) * (next / cam.scale);
        cam.y = my - (my - cam.y) * (next / cam.scale);
        cam.scale = next;
        applyTransform();
      }
    }
  }
}

function resetFit() {
  stopInertia();
  focusedChainId.value = "";
  focusedChainName.value = "";
  if (lastLayout && syncFilterAndFocus()) {
    fitCamera(lastLayout);
  } else {
    renderWorld({ refit: true });
  }
}

// =========================================================================
// Filter, Chain Focus, Rename Chain & Navigation Emits
// =========================================================================
function matchesFilter(task) {
  if (!task) return false;
  if (focusedChainId.value && task.chainId !== focusedChainId.value) return false;
  if (activeFilter.value === "all") return true;
  if (activeFilter.value === "active") return isRunningTask(task.status);
  if (activeFilter.value === "attention") return needsAttention(task.status);
  if (activeFilter.value === "waiting") return isWaitingTask(task.status);
  if (activeFilter.value === "ended") return isEnded(task.status);
  return true;
}

function setFilter(next) {
  if (activeFilter.value === next) return;
  activeFilter.value = next;
  if (!syncFilterAndFocus()) renderWorld({ refit: false });
}

function focusChain(chainId, chainName) {
  if (!chainId) return;
  if (focusedChainId.value === chainId) {
    focusedChainId.value = "";
    focusedChainName.value = "";
  } else {
    focusedChainId.value = chainId;
    focusedChainName.value = chainName || junMetaById.value.get(chainId)?.title || chainId;
  }
  if (!syncFilterAndFocus()) renderWorld({ refit: false });
}

function exitChainFocus() {
  if (!focusedChainId.value) return;
  focusedChainId.value = "";
  focusedChainName.value = "";
  if (!syncFilterAndFocus()) renderWorld({ refit: false });
}

function openTask(task) {
  if (performance.now() < suppressClickUntil) return;
  hideTooltip();
  emit("select-task", { employeeId: task.provinceId, taskId: task.id, title: task.fullTitle });
}

function selectBot(provinceId) {
  if (performance.now() < suppressClickUntil) return;
  hideTooltip();
  emit("select-bot", provinceId);
}

function toggleFullscreen() {
  emit("toggle-fullscreen");
}

async function openRenameChainModal(junId) {
  const meta = junMetaById.value.get(junId);
  if (!meta?.controllableTask || !props.renameChain) return;
  hideTooltip();
  renameModal.value = {
    junId,
    chainId: meta.chainId,
    employeeId: meta.controllableTask.provinceId,
    taskId: meta.controllableTask.id,
    count: meta.count,
    draft: meta.title || "",
    saving: false,
    error: "",
  };
  await nextTick();
  renameInputEl.value?.focus();
  renameInputEl.value?.select();
}

function closeRenameChainModal() {
  renameModal.value = null;
}

async function submitRenameChain() {
  const modal = renameModal.value;
  if (!modal || modal.saving || !props.renameChain) return;
  const nextTitle = String(modal.draft || "").replace(/\s+/g, " ").trim();
  if (!nextTitle || [...nextTitle].length > 80) {
    modal.error = "需求名称需要 1–80 字";
    return;
  }
  modal.saving = true;
  modal.error = "";
  try {
    const ok = await props.renameChain({
      employeeId: modal.employeeId,
      taskId: modal.taskId,
      chainId: modal.chainId,
      chainTitle: nextTitle,
    });
    if (ok !== false) {
      if (focusedChainId.value && focusedChainId.value === modal.chainId) {
        focusedChainName.value = nextTitle;
      }
      renameModal.value = null;
      setTransientNote(`已统一星区名称「${nextTitle}」`);
    }
  } catch (e) {
    modal.error = e?.message || String(e);
  } finally {
    if (renameModal.value) renameModal.value.saving = false;
  }
}

// Fast in-place visual sync for filters & chain focus (avoids full SVG wipe)
function syncFilterAndFocus() {
  syncZoomLod();
  if (!cachedWorldRoot?.isConnected || !renderIndex.provById.size) return false;
  const chainDimmed = !!focusedChainId.value;
  const matchById = new Map();

  for (const [taskId, entry] of renderIndex.taskCells.entries()) {
    const matched = matchesFilter(entry.task);
    matchById.set(taskId, matched);
    const dimmed = !matched;
    entry.cellEl?.classList.toggle("dimmed", dimmed);
    for (const ov of entry.overlays || []) {
      ov.el.setAttribute("opacity", dimmed ? "0.14" : ov.normalOpacity);
    }
    entry.starEl?.classList.toggle("dimmed", dimmed);
  }

  for (const cap of renderIndex.capitals.values()) {
    cap.cellEl?.classList.toggle("dimmed", chainDimmed);
    cap.hitEl?.classList.toggle("dimmed", chainDimmed);
  }

  for (const entry of renderIndex.junLabels.values()) {
    const anyMatch = entry.area.tasks.some((t) => matchById.get(t.id));
    entry.g?.classList.toggle("dimmed", !anyMatch);
  }

  for (const lane of renderIndex.lanes) {
    let dimmed = false;
    if (lane.fog) {
      dimmed = chainDimmed || activeFilter.value !== "all";
    } else if (chainDimmed || activeFilter.value !== "all") {
      const mFrom = matchById.get(lane.fromId);
      const mTo = matchById.get(lane.toId);
      dimmed = !mFrom && !mTo;
    }
    lane.el?.classList.toggle("dimmed", dimmed);
  }

  for (const route of renderIndex.routes) {
    let dimmed = false;
    if (route.isRelay) {
      const targetMatch = route.taskIds.length ? matchById.get(route.taskIds[0]) : true;
      dimmed = chainDimmed || !targetMatch;
    } else {
      dimmed = route.taskIds.length > 0 && route.taskIds.every((id) => !matchById.get(id));
    }
    route.mainEl?.classList.toggle("dimmed", dimmed);
    if (route.glowGroupEl) route.glowGroupEl.setAttribute("opacity", dimmed ? "0.18" : "1");
    route.tagEl?.classList.toggle("dimmed", dimmed);
    if (route.fleetEl) route.fleetEl.setAttribute("display", dimmed ? "none" : "");
  }
  return true;
}

// Fast in-place sync when focusedBotId changes
function syncFocusedBot() {
  if (!cachedWorldRoot?.isConnected || !renderIndex.capitals.size) return false;
  for (const [provId, entry] of renderIndex.capitals.entries()) {
    const focused = props.focusedBotId === provId;
    const pal = entry.empPal;
    entry.cellEl?.classList.toggle("selected-bot", focused);
    entry.hitEl?.classList.toggle("active", focused);
    entry.bannerG?.classList.toggle("focused", focused);
    if (entry.empireCore) {
      entry.empireCore.setAttribute("stroke-width", focused ? "3.2" : "2.2");
    }
    if (entry.focusRing) {
      entry.focusRing.setAttribute("display", focused ? "" : "none");
    }
    if (entry.plateRects?.length) {
      for (const rect of entry.plateRects) {
        rect.setAttribute("stroke", focused ? "#ffffff" : pal.border);
        rect.setAttribute("stroke-width", focused ? "1.8" : "1.1");
      }
    }
    if (entry.plateSub) {
      const realmPrefix = entry.realmName ? `${entry.realmName}母星` : "母星";
      entry.plateSub.textContent = focused
        ? "已选中 · 发号施令中"
        : `${realmPrefix} · ${entry.taskCount} 星系 · 点击发令`;
    }
  }
  return true;
}

// =========================================================================
// Hover & Tooltip (Container-Relative, XSS-Safe Declarative Rendering)
// =========================================================================
function setHoveredNode(id) {
  if (hoveredNodeId === id) return;
  if (hoveredNodeId) clearHoveredNode(hoveredNodeId);
  hoveredNodeId = id;
  hoveredNodes.cells.get(id)?.classList.add("is-hovered");
  hoveredNodes.hits.get(id)?.classList.add("is-hovered");
}

function clearHoveredNode(id = hoveredNodeId) {
  if (!id) return;
  hoveredNodes.cells.get(id)?.classList.remove("is-hovered");
  hoveredNodes.hits.get(id)?.classList.remove("is-hovered");
  if (hoveredNodeId === id) hoveredNodeId = "";
}

function setHoveredJun(jid) {
  if (hoveredJunId === jid) return;
  if (hoveredJunId) clearHoveredJun(hoveredJunId);
  hoveredJunId = jid;
  for (const cell of hoveredJuns.cells.get(jid) || []) cell.classList.add("is-chain-hovered");
  hoveredJuns.labels.get(jid)?.classList.add("is-hovered");
}

function clearHoveredJun(jid = hoveredJunId) {
  if (!jid) return;
  for (const cell of hoveredJuns.cells.get(jid) || []) cell.classList.remove("is-chain-hovered");
  hoveredJuns.labels.get(jid)?.classList.remove("is-hovered");
  if (hoveredJunId === jid) hoveredJunId = "";
}

function commitTooltipTransform() {
  tooltipRaf = 0;
  const el = tooltipEl.value;
  if (!el) return;
  const next = `translate3d(${tooltipPos.x}px, ${tooltipPos.y}px, 0)`;
  if (next === lastTooltipTransform) return;
  lastTooltipTransform = next;
  el.style.transform = next;
}

function positionTooltip(e, immediate = false) {
  const sr = cachedStageRect || stageEl.value?.getBoundingClientRect();
  if (!sr || sr.width <= 0 || sr.height <= 0) return;
  const tw = 286;
  const th = 162;
  let x = e.clientX - sr.left + 16;
  let y = e.clientY - sr.top + 14;
  if (x + tw > sr.width - 10) x = Math.max(10, e.clientX - sr.left - tw - 16);
  if (y + th > sr.height - 10) y = Math.max(10, e.clientY - sr.top - th - 14);
  const nx = Math.round(Math.max(10, Math.min(sr.width - tw - 10, x)));
  const ny = Math.round(Math.max(10, Math.min(sr.height - th - 10, y)));
  if (!immediate && nx === tooltipPos.x && ny === tooltipPos.y) return;
  tooltipPos.x = nx;
  tooltipPos.y = ny;
  if (immediate) {
    if (tooltipRaf) {
      cancelAnimationFrame(tooltipRaf);
      tooltipRaf = 0;
    }
    commitTooltipTransform();
  } else if (!tooltipRaf) {
    tooltipRaf = requestAnimationFrame(commitTooltipTransform);
  }
}

function showTaskTooltip(task, prov, e) {
  positionTooltip(e, true);
  const ttKey = `task:${task.id}:${task.status}:${task.intel}:${task.fullTitle}`;
  if (tooltipVisible && lastTooltipKey === ttKey) return;
  lastTooltipKey = ttKey;
  tooltipVisible = true;
  const req = requesterLabel(task);
  const when = shortTime(task.createdAt);
  const seqStr = task.chainSeq ? ` · #${task.chainSeq}` : "";
  const sectorName = task.chainId ? junNameOf(task) : "";
  const skyLoc = task.realmName
    ? task.asterismName && task.asterismName !== task.realmName
      ? `${task.realmName}·${task.asterismName}`
      : task.realmName
    : "";
  tooltip.value = {
    show: true,
    prov: [task.starName, task.spectralClass.cls, skyLoc, `${prov?.name || "星域"}${seqStr}`].filter(Boolean).join(" · "),
    stateText: mapStateLabel(task.status),
    stateKind: task.mapState,
    title: task.fullTitle,
    intel: task.intel,
    meta: [sectorName ? `星区：${sectorName}` : "", req ? `${req} 发起` : "", when].filter(Boolean).join(" · ") || "群聊任务",
    hint: "点击进入任务话题 ›",
  };
}

function showCapitalTooltip(prov, provTasks, e) {
  positionTooltip(e, true);
  const isFocused = props.focusedBotId === prov.id;
  const cap = starCatalog.value.byProvinceId.get(String(prov.id));
  const starName = cap?.starName || starMetaForNode(capitalNodeId(prov.id), props.group?.id || "").starName;
  const realmPart = cap?.realmName ? `${cap.realmName} · ` : "";
  const ttKey = `cap:${prov.id}:${prov.running ? 1 : 0}:${prov.sleeping ? 1 : 0}:${isFocused ? 1 : 0}:${provTasks.length}:${starName}:${cap?.realmName || ""}`;
  if (tooltipVisible && lastTooltipKey === ttKey) return;
  lastTooltipKey = ttKey;
  tooltipVisible = true;
  let activeCnt = 0;
  let beaconCnt = 0;
  for (let i = 0; i < provTasks.length; i++) {
    const st = provTasks[i].status;
    if (isRunningTask(st)) activeCnt++;
    else if (needsAttention(st)) beaconCnt++;
  }
  tooltip.value = {
    show: true,
    prov: `${starName}母星 · ${realmPart}${prov.mine ? "我的热心市民" : `${prov.ownerName || "群成员"}的热心市民`}`,
    stateText: prov.running ? "回复中" : prov.sleeping ? "睡眠中" : "驻守中",
    stateKind: prov.running ? "marching" : "captured",
    title: `${prov.name}星域 · 指挥母星`,
    intel: provTasks.length
      ? `辖 ${provTasks.length} 座星系（进行中 ${activeCnt}，待处理 ${beaconCnt}）。点击母星可在左侧过滤该成员全部对话并直接发号施令。`
      : "尚未派发群聊任务。点击母星可直接在左侧对该成员发号施令，开辟首个星系。",
    meta: isFocused ? "当前已选中该成员" : "点击母星快速筛选对话",
    hint: isFocused ? "再次点击返回全群 ›" : "点击发号施令 ›",
  };
}

function showJunTooltip(area, prov, e) {
  if (!area.isChain && area.tasks?.[0]) {
    showTaskTooltip(area.tasks[0], prov, e);
    return;
  }
  positionTooltip(e, true);
  const meta = junMetaById.value.get(area.junId);
  const junSky = starCatalog.value.byJunId.get(area.junId);
  const skyTag = junSky?.asterismName
    ? `${junSky.realmName}·${junSky.asterismName}`
    : junSky?.realmName || "";
  const title = meta?.title || area.tasks[0]?.fullTitle || "";
  const ttKey = `jun:${area.junId}:${title}:${area.counts.total}:${area.dominantState}`;
  if (tooltipVisible && lastTooltipKey === ttKey) return;
  lastTooltipKey = ttKey;
  tooltipVisible = true;
  const parts = [];
  if (area.counts.beacon) parts.push(`${area.counts.beacon} 待处理`);
  if (area.counts.marching) parts.push(`${area.counts.marching} 进行中`);
  if (area.counts.captured) parts.push(`${area.counts.captured} 已完成`);
  tooltip.value = {
    show: true,
    prov: `${prov?.name || "星域"} · ${skyTag ? `${skyTag} ` : ""}星区 (${area.counts.total} 星系)`,
    stateText: area.counts.beacon
      ? "待处理"
      : area.counts.marching
        ? "进行中"
        : area.counts.captured === area.counts.total
          ? "已完成"
          : `${area.counts.captured}/${area.counts.total}`,
    stateKind: area.dominantState,
    title,
    intel: parts.length ? `包含 ${area.counts.total} 个关联任务（${parts.join(" · ")}）。` : `包含 ${area.counts.total} 个关联任务。`,
    meta: "星区任务链",
    hint: "点击放大查看星系明细 ›",
  };
}

function hideTooltip() {
  if (tooltipRaf) {
    cancelAnimationFrame(tooltipRaf);
    tooltipRaf = 0;
  }
  if (tooltipVisible) {
    tooltipVisible = false;
    lastTooltipKey = "";
    tooltip.value.show = false;
  }
}

function resolveHoverEl(target) {
  if (!(target instanceof Element)) return null;
  let el = target.closest("[data-hit-kind]");
  if (!el || !cachedWorldRoot?.contains(el)) return null;
  const kind = el.getAttribute("data-hit-kind");
  if (kind === "jun-rename") {
    el = el.parentElement?.closest('[data-hit-kind="jun-label"]') || null;
    if (!el) return null;
  }
  if (el.getAttribute("data-hit-kind") === "route-tag") return null;
  return el;
}

function clearSvgHover() {
  activeHoverEl = null;
  clearHoveredNode();
  clearHoveredJun();
  hideTooltip();
}

function activateSvgHover(el, e) {
  if (el === activeHoverEl) return;
  activeHoverEl = el;
  if (!el) {
    clearHoveredNode();
    clearHoveredJun();
    hideTooltip();
    return;
  }
  if (!cachedStageRect || viewportRectDirty) getViewportRect(true);
  const kind = el.getAttribute("data-hit-kind");
  if (kind === "capital-cell" || kind === "capital-star" || kind === "banner") {
    const provId = el.getAttribute("data-hit-id") || el.getAttribute("data-map-bot-id") || el.getAttribute("data-empire-banner-id");
    const prov = provId ? renderIndex.provById.get(provId) : null;
    if (!prov) {
      clearSvgHover();
      return;
    }
    clearHoveredJun();
    setHoveredNode(capitalNodeId(prov.id));
    showCapitalTooltip(prov, renderIndex.tasksByProv.get(prov.id) || [], e);
    return;
  }
  if (kind === "task-cell" || kind === "star-hit") {
    const taskId = el.getAttribute("data-hit-id") || el.getAttribute("data-map-task-id");
    const task = taskId ? renderIndex.taskById.get(taskId) : null;
    if (!task) {
      clearSvgHover();
      return;
    }
    const prov = renderIndex.provById.get(task.provinceId);
    const jid = junIdOf(task);
    const area = renderIndex.junAreas.get(jid);
    if (zoomLod.value === "overview" && area) {
      clearHoveredNode();
      setHoveredJun(jid);
      showJunTooltip(area, prov, e);
    } else {
      clearHoveredJun();
      setHoveredNode(task.id);
      showTaskTooltip(task, prov, e);
    }
    return;
  }
  if (kind === "jun-label") {
    const jid = el.getAttribute("data-map-jun-id");
    const area = jid ? renderIndex.junAreas.get(jid) : null;
    if (!area) {
      clearSvgHover();
      return;
    }
    clearHoveredNode();
    setHoveredJun(jid);
    showJunTooltip(area, renderIndex.provById.get(area.provinceId), e);
  }
}

function onSvgClick(e) {
  if (performance.now() < suppressClickUntil) return;
  const el = e.target instanceof Element ? e.target.closest("[data-hit-kind]") : null;
  if (!el || !cachedWorldRoot?.contains(el)) return;
  const kind = el.getAttribute("data-hit-kind");

  if (kind === "jun-rename") {
    e.stopPropagation();
    const jid = el.getAttribute("data-rename-jun-id");
    if (jid) void openRenameChainModal(jid);
    return;
  }
  if (kind === "route-tag") {
    e.stopPropagation();
    const chainId = el.getAttribute("data-hit-chain-id");
    const taskId = el.getAttribute("data-hit-task-id");
    const task = taskId ? renderIndex.taskById.get(taskId) : null;
    if (chainId) focusChain(chainId, task ? junNameOf(task) : "");
    return;
  }
  if (kind === "capital-cell" || kind === "capital-star" || kind === "banner") {
    const provId = el.getAttribute("data-hit-id") || el.getAttribute("data-map-bot-id") || el.getAttribute("data-empire-banner-id");
    if (provId) selectBot(provId);
    return;
  }
  if (kind === "task-cell" || kind === "star-hit") {
    const taskId = el.getAttribute("data-hit-id") || el.getAttribute("data-map-task-id");
    const task = taskId ? renderIndex.taskById.get(taskId) : null;
    if (!task) return;
    if (zoomLod.value === "overview") {
      const area = renderIndex.junAreas.get(junIdOf(task));
      if (resolveStarOverviewClickAction(area) === "zoom-sector") {
        zoomToSector(area);
        return;
      }
    }
    openTask(task);
    return;
  }
  if (kind === "jun-label") {
    const jid = el.getAttribute("data-map-jun-id");
    const area = jid ? renderIndex.junAreas.get(jid) : null;
    const action = resolveStarOverviewClickAction(area);
    if (action === "zoom-sector") {
      zoomToSector(area);
      return;
    }
    if (action === "open-task" && area?.tasks?.[0]) {
      openTask(area.tasks[0]);
    }
  }
}

function onSvgMouseOver(e) {
  if (isGestureInteracting()) return;
  const el = resolveHoverEl(e.target);
  if (!el && !activeHoverEl) return;
  activateSvgHover(el, e);
}

function onSvgMouseMove(e) {
  if (!isGestureInteracting() && activeHoverEl && tooltipVisible) positionTooltip(e);
}

function onSvgMouseLeave() {
  clearSvgHover();
}

// Fast in-place patch for streaming progress/plan/intel revisions (preserves SMIL fleets & orbital animations)
function patchVolatileTaskDetails(provList, taskList) {
  if (!cachedWorldRoot?.isConnected || !renderIndex.taskCells.size) return false;
  const provById = new Map(provList.map((p) => [p.id, p]));
  const tasksByProv = new Map(provList.map((p) => [p.id, []]));
  const taskById = new Map();
  for (let i = 0; i < taskList.length; i++) {
    const t = taskList[i];
    tasksByProv.get(t.provinceId)?.push(t);
    taskById.set(t.id, t);
  }
  renderIndex.provById = provById;
  renderIndex.tasksByProv = tasksByProv;
  renderIndex.taskById = taskById;

  for (const [taskId, entry] of renderIndex.taskCells.entries()) {
    const nextTask = taskById.get(taskId);
    if (!nextTask) return false;
    entry.task = nextTask;
    if (nextTask.mapState === "marching") {
      const pct = nextTask.progressBar ? Math.min(100, Math.max(0, nextTask.progressBar.percent)) : 0;
      if ((pct > 0) !== Boolean(entry.barFillEl)) return false;
      if (entry.barFillEl) {
        const wStr = ((64 * pct) / 100).toFixed(1);
        if (entry.barFillEl.getAttribute("width") !== wStr) entry.barFillEl.setAttribute("width", wStr);
      }
    } else if (nextTask.mapState === "beacon" && entry.beaconTextEl) {
      const brief = nextTask.intel.length > 14 ? nextTask.intel.slice(0, 13) + "…" : nextTask.intel;
      const nextText = `⚠ ${brief}`;
      if (entry.beaconTextEl.textContent !== nextText) entry.beaconTextEl.textContent = nextText;
    }
  }

  for (let i = 0; i < renderIndex.routes.length; i++) {
    const r = renderIndex.routes[i];
    if (r.isRelay || !r.tagTextEl) continue;
    const targetTask = taskById.get(r.toId);
    if (!targetTask) continue;
    const parentTask = taskById.get(r.fromId);
    const nextLabel = mapEdgeLabel(r.kind, parentTask ? { task: targetTask, parentTask } : { task: targetTask });
    if (nextLabel && nextLabel !== r.lastLabel) {
      r.lastLabel = nextLabel;
      r.tagTextEl.textContent = nextLabel;
      if (r.tagRectEl) {
        const pw = Math.max(30, Math.min(82, Math.ceil(measureVisualUnits(nextLabel) * 9.2 + 12)));
        r.tagRectEl.setAttribute("x", (-pw / 2).toFixed(1));
        r.tagRectEl.setAttribute("width", pw.toFixed(1));
      }
    }
  }

  if (tooltipVisible && hoveredNodeId && taskById.has(hoveredNodeId)) {
    const t = taskById.get(hoveredNodeId);
    const prov = provById.get(t.provinceId);
    const ttKey = `task:${t.id}:${t.status}:${t.intel}:${t.fullTitle}`;
    if (ttKey !== lastTooltipKey) {
      lastTooltipKey = ttKey;
      const req = requesterLabel(t);
      const when = shortTime(t.createdAt);
      const seqStr = t.chainSeq ? ` · #${t.chainSeq}` : "";
      const sectorName = t.chainId ? junNameOf(t) : "";
      tooltip.value = {
        show: true,
        prov: `${t.starName} · ${t.spectralClass.cls} · ${prov?.name || "星域"}${seqStr}`,
        stateText: mapStateLabel(t.status),
        stateKind: t.mapState,
        title: t.fullTitle,
        intel: t.intel,
        meta: [sectorName ? `星区：${sectorName}` : "", req ? `${req} 发起` : "", when].filter(Boolean).join(" · ") || "群聊任务",
        hint: "点击进入任务话题 ›",
      };
    }
  }
  return true;
}

// =========================================================================
// Core 9-Layer Stellaris SVG Renderer
// =========================================================================
function renderWorld({ refit = false, reveal = false, gained = new Set() } = {}) {
  const svg = svgEl.value;
  if (!svg) return;

  const provList = provinces.value;
  const taskList = flatTasks.value;
  const seedOffset = groupSeedOffset(props.group?.id);

  if (!provList.length) {
    svg.innerHTML = "";
    cachedWorldRoot = null;
    cachedBannerScalers = [];
    cachedJunScalers = [];
    lastBannerScaleStr = "";
    lastJunScaleStr = "";
    cachedCapitalScalers = [];
    activeHoverEl = null;
    renderIndex = createEmptyRenderIndex();
    lastLayout = null;
    lastTopologyKey = "";
    lastRenderStructKey = "";
    layoutPersisted = false;
    repaintSpaceCanvas();
    return;
  }

  const tasksLoading = Boolean(props.loading && taskList.length === 0);
  if (!lastLayout || lastTopologyKey !== topologyKey.value) {
    lastLayout = computeGroupRealmLayout({ provinces: provList, tasks: taskList, seedOffset, previousCells });
    lastTopologyKey = topologyKey.value;
    layoutPersisted = false;
  }
  if (!tasksLoading && !layoutPersisted) {
    previousCells = lastLayout.cellAssignments;
    persistCells(props.group?.id, previousCells);
    layoutPersisted = true;
  }
  const layout = lastLayout;

  // Deterministic sector color order by earliest createdAt so adding new tasks preserves existing colors
  const firstByJun = new Map();
  for (const t of taskList) {
    const jid = junIdOf(t);
    const createdAt = t.createdAt || 0;
    const prev = firstByJun.get(jid);
    if (!prev || createdAt < prev.createdAt) firstByJun.set(jid, { jid, createdAt });
  }
  const orderedJunIds = [...firstByJun.values()]
    .sort((a, b) => a.createdAt - b.createdAt || String(a.jid).localeCompare(String(b.jid)))
    .map((item) => item.jid);
  const junColors = buildStarJunColorMap(orderedJunIds);

  const empPalById = new Map();
  provList.forEach((prov, idx) => {
    empPalById.set(prov.id, resolveEmpireStarPalette(prov, idx));
  });

  const { byProv, byJun, junBorders, interstate } = layout.borders;
  const provById = new Map(provList.map((p) => [p.id, p]));
  const tasksByProv = new Map(provList.map((p) => [p.id, []]));
  const taskById = new Map();
  for (const t of taskList) {
    tasksByProv.get(t.provinceId)?.push(t);
    taskById.set(t.id, t);
  }

  const junAreas = computeJunAreas(layout, taskList);
  const bannerAnchors = computeProvinceBannerAnchors(layout, provList);

  hoveredNodes = { cells: new Map(), hits: new Map() };
  hoveredJuns = { cells: new Map(), labels: new Map() };
  hoveredNodeId = "";
  hoveredJunId = "";
  activeHoverEl = null;
  cachedBannerScalers = [];
  cachedJunScalers = [];
  lastBannerScaleStr = "";
  lastJunScaleStr = "";
  cachedCapitalScalers = [];
  lastCompensatedScale = NaN;
  lastPaintedCam = null;

  renderIndex = {
    provById,
    empPalById,
    tasksByProv,
    taskById,
    junAreas,
    capitals: new Map(),
    taskCells: new Map(),
    junLabels: new Map(),
    lanes: [],
    routes: [],
  };

  // Build SVG tree completely detached, then mount atomically via replaceChildren
  const defs = svgNode("defs");

  // Namespaced <defs> IDs (star-*) so zero collision with GroupTerritoryMap.vue!
  const neon = svgNode("filter", { id: "star-neon", x: "-20%", y: "-20%", width: "140%", height: "140%" });
  neon.appendChild(svgNode("feGaussianBlur", { stdDeviation: "3.2" }));
  defs.appendChild(neon);

  const tacGrid = svgNode("pattern", { id: "star-tacGrid", width: "84", height: "84", patternUnits: "userSpaceOnUse" });
  tacGrid.appendChild(svgNode("path", { d: "M84 0H0V84", fill: "none", stroke: "rgba(120,190,255,0.11)", "stroke-width": "1" }));
  tacGrid.appendChild(svgNode("circle", { cx: "0", cy: "0", r: "1.3", fill: "rgba(120,190,255,0.34)" }));
  defs.appendChild(tacGrid);

  const hatchMarching = svgNode("pattern", {
    id: "star-hatch-marching",
    width: "12",
    height: "12",
    patternUnits: "userSpaceOnUse",
    patternTransform: "rotate(-45)",
  });
  hatchMarching.appendChild(
    svgNode("line", {
      x1: "0",
      y1: "0",
      x2: "0",
      y2: "12",
      stroke: "#5ce1e6",
      "stroke-width": "1.6",
      "stroke-opacity": "0.3",
    }),
  );
  defs.appendChild(hatchMarching);

  // Spectral star radial glows
  for (const sc of STAR_CLASSES) {
    const rg = svgNode("radialGradient", { id: `star-glow-${sc.code}` });
    rg.appendChild(svgNode("stop", { offset: "0", "stop-color": sc.body, "stop-opacity": "0.96" }));
    rg.appendChild(svgNode("stop", { offset: "0.28", "stop-color": sc.glow, "stop-opacity": "0.45" }));
    rg.appendChild(svgNode("stop", { offset: "1", "stop-color": sc.glow, "stop-opacity": "0" }));
    defs.appendChild(rg);
  }

  // Empire capital radial glows & outer clipPaths
  for (const prov of provList) {
    const empPal = empPalById.get(prov.id);
    const safeId = safeSvgId(prov.id);
    const cg = svgNode("radialGradient", { id: `star-glow-cap-${safeId}` });
    cg.appendChild(svgNode("stop", { offset: "0", "stop-color": "#ffffff", "stop-opacity": "0.95" }));
    cg.appendChild(svgNode("stop", { offset: "0.32", "stop-color": empPal.border, "stop-opacity": "0.52" }));
    cg.appendChild(svgNode("stop", { offset: "1", "stop-color": empPal.glow, "stop-opacity": "0" }));
    defs.appendChild(cg);

    const pb = byProv.get(prov.id);
    if (pb?.cellPaths.length) {
      const cp = svgNode("clipPath", { id: `star-clip-zhou-${safeId}` });
      cp.appendChild(svgNode("path", { d: pb.cellPaths.join(" ") }));
      defs.appendChild(cp);
    }
  }

  // Sector clipPaths (single compound path per clipPath)
  for (const [jid, jb] of byJun.entries()) {
    if (!jb.cellPaths?.length || jb.isCapital) continue;
    const cp = svgNode("clipPath", { id: `star-clip-jun-${safeSvgId(jid)}` });
    cp.appendChild(svgNode("path", { d: jb.cellPaths.join(" ") }));
    defs.appendChild(cp);
  }

  // Arrow markers (namespaced)
  const addArrow = (id, color) => {
    const m = svgNode("marker", {
      id,
      viewBox: "0 0 10 10",
      refX: "8",
      refY: "5",
      markerWidth: "5",
      markerHeight: "5",
      orient: "auto-start-reverse",
    });
    m.appendChild(svgNode("path", { d: "M 0 1 L 10 5 L 0 9 z", fill: color }));
    defs.appendChild(m);
  };
  addArrow("star-arr-main", "#7ab0ff");
  addArrow("star-arr-attack", "#5ce1e6");
  addArrow("star-arr-retry", "#f59e0b");
  addArrow("star-arr-relay", "#f472b6");

  const root = svgNode("g", { id: "starWorldRoot" });
  cachedWorldRoot = root;

  if (refit || !hasFittedOnce) {
    fitCamera(layout, { lockFit: !tasksLoading, commit: false });
  } else {
    cancelSpaceRepaint();
    syncZoomLod();
    committedCam.x = cam.x;
    committedCam.y = cam.y;
    committedCam.scale = cam.scale;
    setPanLayerTransform("translate3d(0px, 0px, 0px)");
  }
  root.setAttribute(
    "transform",
    `translate(${(cam.x + PAN_OVERSCAN).toFixed(1)}, ${(cam.y + PAN_OVERSCAN).toFixed(1)}) scale(${cam.scale.toFixed(4)})`,
  );

  // Compute galactic centroid for radial reveal delays (safe on empty shapes)
  const allShapes = [...layout.coords.values()];
  const center = allShapes.length
    ? {
        x: allShapes.reduce((s, v) => s + v.cx, 0) / allShapes.length,
        y: allShapes.reduce((s, v) => s + v.cy, 0) / allShapes.length,
      }
    : { x: 0, y: 0 };
  const delayOf = (x, y) => `${((Math.hypot(x - center.x, y - center.y) / 520) * 0.5).toFixed(2)}s`;

  // ── Layer 0: Tactical Coordinate Grid ───────────────────────────────────
  root.appendChild(
    svgNode("rect", {
      x: -4800,
      y: -4800,
      width: 9600,
      height: 9600,
      fill: "url(#star-tacGrid)",
      class: "tac-grid",
    }),
  );

  // ── Layer 0.5: Group-Varied Background Constellations & Named Bright Stars ─
  const constellationLayer = svgNode("g", {
    "data-layer": "constellations",
    class: "star-constellation-layer",
    "pointer-events": "none",
  });
  const groupKey = props.group?.id || "";
  const catalog = starCatalog.value;
  const sky = buildGroupSkyConstellations(groupKey, layout.coords, {
    excludeStarNames: catalog.usedStarNames,
  });

  for (const c of sky.constellations) {
    const cg = svgNode("g", {
      class: "star-constellation",
      "data-constellation-id": c.id,
      "data-constellation-name": c.name,
      "data-ring": c.ring,
    });
    if (c.lines.length) {
      const lineD = c.lines.map((l) => `M ${l.x1} ${l.y1} L ${l.x2} ${l.y2}`).join(" ");
      cg.appendChild(svgNode("path", { d: lineD, class: "constellation-line" }));
    }
    for (const st of c.stars) {
      cg.appendChild(
        svgNode("circle", {
          cx: st.x,
          cy: st.y,
          r: st.primary ? "7.2" : "4.2",
          fill: `url(#star-glow-${st.spectral})`,
          class: "constellation-star-glow",
        }),
      );
      if (st.primary && st.mag <= 1.2) {
        cg.appendChild(
          svgNode("path", {
            d: `M ${st.x} ${(st.y - 5.5).toFixed(1)} L ${(st.x + 1.1).toFixed(1)} ${(st.y - 1.1).toFixed(1)} L ${(st.x + 5.5).toFixed(1)} ${st.y} L ${(st.x + 1.1).toFixed(1)} ${(st.y + 1.1).toFixed(1)} L ${st.x} ${(st.y + 5.5).toFixed(1)} L ${(st.x - 1.1).toFixed(1)} ${(st.y + 1.1).toFixed(1)} L ${(st.x - 5.5).toFixed(1)} ${st.y} L ${(st.x - 1.1).toFixed(1)} ${(st.y - 1.1).toFixed(1)} Z`,
            fill: st.body,
            class: "constellation-star-spark",
          }),
        );
      }
      cg.appendChild(
        svgNode("circle", {
          cx: st.x,
          cy: st.y,
          r: st.primary ? "2.1" : "1.35",
          fill: st.body,
          class: "constellation-star-dot",
        }),
      );
      cg.appendChild(
        svgNode(
          "text",
          {
            x: (st.x + 5.5).toFixed(1),
            y: (st.y - 4.2).toFixed(1),
            class: `constellation-star-name ${st.primary ? "is-primary" : "is-secondary"}`,
          },
          st.name,
        ),
      );
    }
    cg.appendChild(
      svgNode(
        "text",
        {
          x: c.labelX,
          y: c.labelY,
          "text-anchor": "middle",
          class: "constellation-title",
        },
        c.name,
      ),
    );
    cg.appendChild(
      svgNode(
        "text",
        {
          x: c.labelX,
          y: (c.labelY + 10.5).toFixed(1),
          "text-anchor": "middle",
          class: "constellation-subtitle",
        },
        c.latin,
      ),
    );
    constellationLayer.appendChild(cg);
  }

  for (const fs of sky.fieldStars) {
    const fg = svgNode("g", {
      class: "star-field-named",
      "data-field-star": fs.name,
      "data-ring": fs.ring,
      transform: `translate(${fs.x}, ${fs.y})`,
    });
    fg.appendChild(
      svgNode("circle", {
        r: fs.mag <= 1.0 ? "7.8" : "5.2",
        fill: `url(#star-glow-${fs.spectral})`,
        class: "field-star-glow",
      }),
    );
    fg.appendChild(
      svgNode("circle", {
        r: fs.mag <= 1.0 ? "1.9" : "1.3",
        fill: fs.body,
        class: "field-star-dot",
      }),
    );
    fg.appendChild(
      svgNode(
        "text",
        {
          x: "6",
          y: "3",
          class: `field-star-name ${fs.mag <= 1.0 ? "is-bright" : ""}`,
        },
        fs.name,
      ),
    );
    constellationLayer.appendChild(fg);
  }
  root.appendChild(constellationLayer);

  // ── Layer 1: Unsurveyed Frontier Voronoi Fog + Diamond Probes (merged compound <path> nodes) ─
  const fogLayer = svgNode("g", { "data-layer": "fog" });
  const fogNearPaths = [];
  const fogFadePaths = [];
  const probePaths = [];
  for (let i = 0; i < layout.fogShapes.length; i++) {
    const f = layout.fogShapes[i];
    if (f.fade) {
      fogFadePaths.push(f.d);
    } else {
      fogNearPaths.push(f.d);
      const site = fogSitePosition(f, seedOffset);
      if (site) {
        const sx = site.x;
        const sy = site.y;
        probePaths.push(
          `M${sx.toFixed(1)} ${(sy - 5).toFixed(1)}L${(sx + 5).toFixed(1)} ${sy.toFixed(1)} ${sx.toFixed(1)} ${(sy + 5).toFixed(1)} ${(sx - 5).toFixed(1)} ${sy.toFixed(1)}Z`,
        );
      }
    }
  }
  if (fogNearPaths.length) {
    fogLayer.appendChild(svgNode("path", { d: fogNearPaths.join(" "), class: "cell-fog", opacity: "1" }));
  }
  if (fogFadePaths.length) {
    fogLayer.appendChild(svgNode("path", { d: fogFadePaths.join(" "), class: "cell-fog", opacity: "0.48" }));
  }
  if (probePaths.length) {
    fogLayer.appendChild(
      svgNode("path", {
        d: probePaths.join(" "),
        class: "star-fog-probe",
        fill: "rgba(8,14,24,0.9)",
        stroke: "rgba(150,185,225,0.52)",
        "stroke-width": "1",
      }),
    );
  }
  root.appendChild(fogLayer);

  // ── Layer 2: Territory Cells (Bot Capitals + Sector-Colored Tasks) ──────
  const cellLayer = svgNode("g", { "data-layer": "cells" });
  const chainDimmed = !!focusedChainId.value;

  for (const prov of provList) {
    const cid = capitalNodeId(prov.id);
    const shape = layout.coords.get(cid);
    if (!shape) continue;
    const empPal = empPalById.get(prov.id);
    const isFocusedBot = props.focusedBotId === prov.id;
    const cellEl = svgNode("path", {
      d: shape.d,
      fill: empPal.fillTint,
      stroke: empPal.border,
      "stroke-width": isFocusedBot ? "1.6" : "0.7",
      "stroke-opacity": isFocusedBot ? "0.85" : "0.35",
      class: `star-cell capital-cell rv-cell ${chainDimmed ? "dimmed" : ""} ${isFocusedBot ? "selected-bot" : ""}`,
      style: `--d:${delayOf(shape.cx, shape.cy)}`,
      "data-hit-kind": "capital-cell",
      "data-hit-id": prov.id,
    });
    hoveredNodes.cells.set(cid, cellEl);
    cellLayer.appendChild(cellEl);
    const capInfo = catalog.byProvinceId.get(String(prov.id));
    renderIndex.capitals.set(prov.id, {
      prov,
      empPal,
      realmName: capInfo?.realmName || "",
      taskCount: (tasksByProv.get(prov.id) || []).length,
      cellEl,
      hitEl: null,
      focusRing: null,
      empireCore: null,
      bannerG: null,
      plateRects: null,
      plateSub: null,
    });
  }

  for (const task of taskList) {
    const shape = layout.coords.get(task.id);
    if (!shape) continue;
    const jid = junIdOf(task);
    const junArea = junAreas.get(jid);
    const isChainCell = Boolean(junArea?.isChain);
    const jPal = junColors.get(jid) || { fill: "rgba(59, 130, 246, 0.16)", ribbon: "#3b82f6", stroke: "#7ab0ff", star: "#9cc8ff", label: "#cfe4ff" };
    const st = task.mapState;
    const isAdvancing = st === "marching";
    const dimmed = !matchesFilter(task);
    const fillCol =
      st === "failed"
        ? "rgba(239, 68, 68, 0.18)"
        : st === "sealed"
          ? "rgba(51, 65, 85, 0.24)"
          : st === "stopped" || st === "cancelled"
            ? "rgba(100, 116, 139, 0.13)"
            : jPal.fill;

    const cellEl = svgNode("path", {
      d: shape.d,
      fill: fillCol,
      stroke: fillCol,
      "stroke-width": "0.65",
      class: `star-cell rv-cell ${isChainCell ? "is-chain" : "is-single"} ${dimmed ? "dimmed" : ""} ${st === "cancelled" ? "is-dormant" : ""} ${isAdvancing ? "tile-marching" : ""}`,
      style: `--d:${delayOf(shape.cx, shape.cy)}`,
      "data-hit-kind": "task-cell",
      "data-hit-id": task.id,
      "data-jun-id": jid,
    });
    hoveredNodes.cells.set(task.id, cellEl);
    if (!hoveredJuns.cells.has(jid)) hoveredJuns.cells.set(jid, []);
    hoveredJuns.cells.get(jid).push(cellEl);
    cellLayer.appendChild(cellEl);
    const overlays = [];
    if (isAdvancing) {
      const hatchEl = svgNode("path", {
        d: shape.d,
        fill: "url(#star-hatch-marching)",
        class: "star-marching-hatch",
        "pointer-events": "none",
        opacity: dimmed ? "0.14" : "1",
      });
      cellLayer.appendChild(hatchEl);
      overlays.push({ el: hatchEl, normalOpacity: "1" });
      const frontierEl = svgNode("path", {
        d: shape.d,
        fill: "none",
        class: "star-marching-frontier",
        stroke: "#5ce1e6",
        "stroke-width": "2.1",
        "stroke-dasharray": "7 5",
        "stroke-linejoin": "round",
        "pointer-events": "none",
        opacity: dimmed ? "0.14" : "0.9",
      });
      cellLayer.appendChild(frontierEl);
      overlays.push({ el: frontierEl, normalOpacity: "0.9" });
    }
    renderIndex.taskCells.set(task.id, { task, cellEl, overlays, starEl: null, barFillEl: null, beaconTextEl: null });
  }
  root.appendChild(cellLayer);

  // ── Layer 3: Glowing Clipped Inner Territory Ribbons ────────────────────
  const ribbonLayer = svgNode("g", { "pointer-events": "none", "data-layer": "ribbons" });
  for (const [jid, jb] of byJun.entries()) {
    if (!jb.outer?.length || jb.isCapital) continue;
    const jPal = junColors.get(jid);
    if (!jPal) continue;
    const g = svgNode("g", { "clip-path": `url(#star-clip-jun-${safeSvgId(jid)})` });
    g.appendChild(svgNode("path", { d: jb.outer.join(" "), class: "jun-ribbon", stroke: jPal.ribbon }));
    ribbonLayer.appendChild(g);
  }
  for (const prov of provList) {
    const pb = byProv.get(prov.id);
    if (!pb?.outer?.length) continue;
    const empPal = empPalById.get(prov.id);
    const g = svgNode("g", { "clip-path": `url(#star-clip-zhou-${safeSvgId(prov.id)})` });
    g.appendChild(svgNode("path", { d: pb.outer.join(" "), class: "empire-ribbon", stroke: empPal.ribbon }));
    ribbonLayer.appendChild(g);
  }
  root.appendChild(ribbonLayer);

  // ── Layer 4: Hyperlanes (Voronoi Adjacent Stars & Frontier Probes) ──────
  const laneLayer = svgNode("g", { "data-layer": "hyperlanes" });
  const lanes = buildHyperlanes(layout.coords, layout.fogShapes, { seedOffset });
  for (const lane of lanes) {
    let dimmed = false;
    if (lane.fog) {
      dimmed = chainDimmed || activeFilter.value !== "all";
    } else if (chainDimmed || activeFilter.value !== "all") {
      const tFrom = taskById.get(lane.fromId);
      const tTo = taskById.get(lane.toId);
      dimmed = (!tFrom || !matchesFilter(tFrom)) && (!tTo || !matchesFilter(tTo));
    }
    const el = svgNode("path", {
      d: `M ${lane.x1.toFixed(1)} ${lane.y1.toFixed(1)} L ${lane.x2.toFixed(1)} ${lane.y2.toFixed(1)}`,
      class: `star-lane rv-lane ${lane.fog ? "fog" : ""} ${dimmed ? "dimmed" : ""}`,
      pathLength: "1",
      style: `--d:${delayOf((lane.x1 + lane.x2) / 2, (lane.y1 + lane.y2) / 2)}`,
    });
    laneLayer.appendChild(el);
    renderIndex.lanes.push({ ...lane, el });
  }
  root.appendChild(laneLayer);

  // ── Layer 5: 3-Tier Shared Fractal Borders (merged compound jun-border path) ─
  const borderLayer = svgNode("g", { "data-layer": "borders" });
  if (junBorders.length) {
    borderLayer.appendChild(
      svgNode("path", {
        d: junBorders.join(" "),
        class: "star-jun-border",
        stroke: "rgba(200,225,255,0.42)",
      }),
    );
  }
  for (const prov of provList) {
    const pb = byProv.get(prov.id);
    if (!pb?.outer?.length) continue;
    const empPal = empPalById.get(prov.id);
    const outerD = pb.outer.join(" ");
    const isFocusedBot = props.focusedBotId === prov.id;
    // Concentric multi-stroke luminous empire glow (zero SVG feGaussianBlur re-rasterization cost)
    borderLayer.appendChild(
      svgNode("path", {
        d: outerD,
        class: "star-empire-glow star-empire-glow-outer",
        stroke: empPal.border,
      }),
    );
    borderLayer.appendChild(
      svgNode("path", {
        d: outerD,
        class: "star-empire-glow star-empire-glow-mid",
        stroke: empPal.border,
      }),
    );
    borderLayer.appendChild(
      svgNode("path", {
        d: outerD,
        class: "star-empire-glow star-empire-glow-inner",
        stroke: empPal.border,
      }),
    );
    const empireCore = svgNode("path", {
      d: outerD,
      class: "star-empire-core",
      stroke: empPal.border,
      "stroke-width": isFocusedBot ? "3.2" : "2.2",
    });
    borderLayer.appendChild(empireCore);
    const capEntry = renderIndex.capitals.get(prov.id);
    if (capEntry) capEntry.empireCore = empireCore;
  }
  if (interstate.length) {
    borderLayer.appendChild(svgNode("path", { d: interstate.join(" "), class: "star-inter-dots" }));
  }
  root.appendChild(borderLayer);

  // ── Layer 6: Directed Bézier Task-Chain Routes & Cross-Empire Wormholes ─
  const routeLayer = svgNode("g", { "data-layer": "routes" });
  const routes = buildStarRoutes(layout.coords, provList, {
    tasks: taskList,
    relays: layout.relays,
    seedOffset,
  });

  // Also connect active root tasks directly from their bot capital star so single-task jumps animate
  const routeList = [...routes];
  for (const task of taskList) {
    if (task.parentId && layout.coords.has(task.parentId)) continue;
    if (task.mapState !== "marching" && task.mapState !== "beacon") continue;
    const cid = capitalNodeId(task.provinceId);
    const fromPos = layout.coords.get(cid);
    const toPos = layout.coords.get(task.id);
    if (!fromPos || !toPos) continue;
    const dx = toPos.cx - fromPos.cx;
    const dy = toPos.cy - fromPos.cy;
    const dist = Math.hypot(dx, dy) || 1;
    const x1 = fromPos.cx + (dx / dist) * 18;
    const y1 = fromPos.cy + (dy / dist) * 18;
    const x2 = toPos.cx - (dx / dist) * 20;
    const y2 = toPos.cy - (dy / dist) * 20;
    const mx0 = (x1 + x2) / 2;
    const my0 = (y1 + y2) / 2;
    const curve = task.mapState === "beacon" ? 20 : 14;
    const cpx = mx0 + (-dy / dist) * curve;
    const cpy = my0 + (dx / dist) * curve;
    const d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} Q ${cpx.toFixed(1)} ${cpy.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
    const launchKind = task.mapState === "beacon" ? "retry" : "attack";
    routeList.push({
      id: `launch:${cid}->${task.id}`,
      fromId: cid,
      toId: task.id,
      provinceId: task.provinceId,
      chainId: task.chainId || "",
      junId: junIdOf(task),
      kind: launchKind,
      isRelay: false,
      active: true,
      label: mapEdgeLabel(launchKind, { task }),
      taskIds: [task.id],
      d,
      mx: 0.25 * x1 + 0.5 * cpx + 0.25 * x2,
      my: 0.25 * y1 + 0.5 * cpy + 0.25 * y2,
    });
  }

  for (const r of routeList) {
    const targetTask = taskById.get(r.toId);
    const parentTask = taskById.get(r.fromId);
    const targetState = targetTask?.mapState || "";
    const isRetry = r.kind === "retry";
    const isRelay = r.isRelay;
    const isBeaconRoute = !isRelay && (isRetry || targetState === "beacon");
    const isAttackRoute = !isRelay && !isBeaconRoute && (r.kind === "attack" || (r.active && targetState === "marching"));
    const jPal = junColors.get(r.junId);
    const empPal = empPalById.get(r.provinceId);
    const stroke = isRelay
      ? "var(--star-relay)"
      : isBeaconRoute
        ? "#f59e0b"
        : isAttackRoute
          ? "var(--star-accent)"
          : jPal?.stroke || empPal?.border || "#7ab0ff";
    let dimmed = false;
    if (isRelay) {
      dimmed = chainDimmed || (targetTask ? !matchesFilter(targetTask) : false);
    } else {
      dimmed = r.taskIds.length > 0 && r.taskIds.every((id) => !matchesFilter(taskById.get(id)));
    }

    // Concentric multi-stroke luminous route glow (zero SVG filter cost)
    const glowGroupEl = svgNode("g", {
      class: "star-route-glow-group",
      opacity: dimmed ? "0.18" : "1",
    });
    glowGroupEl.appendChild(svgNode("path", { d: r.d, class: "star-route-glow star-route-glow-outer", stroke }));
    glowGroupEl.appendChild(svgNode("path", { d: r.d, class: "star-route-glow star-route-glow-inner", stroke }));
    routeLayer.appendChild(glowGroupEl);

    const mainEl = svgNode("path", {
      d: r.d,
      class: `star-route rv-soft ${isRelay ? "relay" : r.active ? "active" : ""} ${isAttackRoute ? "attack" : ""} ${isRetry ? "retry" : ""} ${dimmed ? "dimmed" : ""}`,
      stroke,
      "marker-end": isRelay
        ? "url(#star-arr-relay)"
        : isBeaconRoute
          ? "url(#star-arr-retry)"
          : isAttackRoute
            ? "url(#star-arr-attack)"
            : "url(#star-arr-main)",
    });
    routeLayer.appendChild(mainEl);

    // Moving fleet chevron along active routes
    let fleetEl = null;
    if (r.active) {
      fleetEl = svgNode("g", {
        class: `star-fleet ${isAttackRoute ? "attack" : ""}`,
        ...(dimmed ? { display: "none" } : {}),
      });
      fleetEl.appendChild(
        svgNode("path", {
          d: isAttackRoute ? "M-6.4 -4.2L6.4 0 -6.4 4.2 -3 0Z" : "M-5 -3.6L5 0 -5 3.6 -2.4 0Z",
          fill: isAttackRoute ? "#e0fcff" : stroke,
          ...(isAttackRoute ? { stroke: "#5ce1e6", "stroke-width": "1.1", "stroke-linejoin": "round" } : {}),
        }),
      );
      fleetEl.appendChild(
        svgNode("animateMotion", {
          dur: isRelay ? "3.2s" : isAttackRoute ? "2.2s" : "2.6s",
          repeatCount: "indefinite",
          path: r.d,
          rotate: "auto",
        }),
      );
      routeLayer.appendChild(fleetEl);
    }

    const label = r.label || mapEdgeLabel(r.kind, { task: targetTask, parentTask });
    const units = measureVisualUnits(label);
    const pw = Math.max(30, Math.min(82, Math.ceil(units * 9.2 + 12)));
    const clickableChain = Boolean(r.chainId);
    const tagEl = svgNode("g", {
      transform: `translate(${r.mx.toFixed(1)}, ${r.my.toFixed(1)})`,
      class: `star-route-tag rv-soft ${clickableChain ? "clickable" : ""} ${dimmed ? "dimmed" : ""}`,
      ...(clickableChain
        ? {
            "data-hit-kind": "route-tag",
            "data-hit-chain-id": r.chainId,
            "data-hit-task-id": r.toId,
          }
        : {}),
    });
    const tagRectEl = svgNode("rect", {
      x: (-pw / 2).toFixed(1),
      y: "-7.5",
      width: pw.toFixed(1),
      height: "15",
      rx: "2.5",
      stroke,
      "stroke-opacity": "0.52",
      "stroke-width": "0.95",
    });
    tagEl.appendChild(tagRectEl);
    const tagTextEl = svgNode(
      "text",
      {
        "text-anchor": "middle",
        y: "3.1",
        "font-size": "8.8",
        "font-weight": "600",
        fill: stroke,
        "fill-opacity": "0.88",
      },
      label,
    );
    tagEl.appendChild(tagTextEl);
    routeLayer.appendChild(tagEl);

    renderIndex.routes.push({ ...r, glowGroupEl, mainEl, fleetEl, tagEl, tagRectEl, tagTextEl, lastLabel: label });
  }
  root.appendChild(routeLayer);

  // ── Precompute Layer 8 Sector Label Geometry (Reused for Layer 7a Capital Plate Avoidance & Layer 8) ──
  const junLabelSpecs = [];
  for (const [jid, area] of junAreas.entries()) {
    if (!Number.isFinite(area.cx) || !Number.isFinite(area.cy)) continue;
    const jPal = junColors.get(jid);
    if (!jPal) continue;
    const meta = junMetaById.value.get(jid);
    const title = meta?.title || area.tasks[0]?.fullTitle || "";
    const st = area.dominantState;
    const showBadge = area.isChain || ["beacon", "marching", "failed", "sealed", "stopped"].includes(st);
    const { lines, fontSize } = fitCartographicText(title, area, showBadge);
    if (!lines.length) continue;

    const canRename = Boolean(meta?.controllableTask && props.renameChain);
    const lineHeight = fontSize * 1.22;
    const textBlockH = (lines.length - 1) * lineHeight + fontSize;
    const badgeGap = 7;
    const bh = 18;
    const totalBlockH = showBadge ? textBlockH + badgeGap + bh : textBlockH;
    const firstY = -totalBlockH / 2 + fontSize * 0.85;
    const badgeY = showBadge ? totalBlockH / 2 - bh / 2 : textBlockH / 2 + 12;

    let badgeText = "";
    let badgeBg = "rgba(7, 14, 26, 0.86)";
    let badgeStroke = jPal.stroke;
    let badgeColor = jPal.label;
    if (showBadge) {
      if (area.counts.beacon > 0) {
        badgeText = area.isChain ? `⚠ ${area.counts.beacon} 待处理 · ${area.counts.total} 星系` : "⚠ 待处理";
        badgeBg = "#ffb347";
        badgeStroke = "#fde68a";
        badgeColor = "#1a1005";
      } else if (area.counts.marching > 0) {
        const allDeferred = area.tasks.every((t) => t.status === "deferred");
        badgeText = area.isChain
          ? `⚔ ${allDeferred ? "等待外部" : "进攻中"} · ${area.counts.total} 星系`
          : allDeferred
            ? "⚔ 等待外部"
            : "⚔ 进攻中";
        badgeBg = "rgba(8, 145, 178, 0.95)";
        badgeStroke = "#67e8f9";
        badgeColor = "#f0fdfa";
      } else if (st === "failed") {
        badgeText = area.isChain ? `! 受挫 · ${area.counts.total} 星系` : "! 受挫";
        badgeBg = "#dc2626";
        badgeStroke = "#fca5a5";
        badgeColor = "#ffffff";
      } else if (st === "sealed") {
        badgeText = area.isChain ? `封存 · ${area.counts.total} 星系` : "已封存";
        badgeBg = "rgba(30, 41, 59, 0.9)";
        badgeStroke = "#64748b";
        badgeColor = "#cbd5e1";
      } else if (st === "stopped") {
        badgeText = area.isChain ? `已停止 · ${area.counts.total} 星系` : "已停止";
        badgeBg = "rgba(30, 41, 59, 0.88)";
        badgeStroke = "#64748b";
        badgeColor = "#cbd5e1";
      } else if (area.isChain) {
        badgeText =
          area.counts.captured > 0 && area.counts.captured < area.counts.total
            ? `${area.counts.captured}/${area.counts.total} 星系`
            : `${area.counts.total} 星系`;
      }
    }
    const bw = showBadge ? Math.max(50, Math.ceil(measureVisualUnits(badgeText) * 9.8 + 18)) : 0;

    const textHalfW =
      Math.max(...lines.map((l) => estimatePlateTextWidth(l, fontSize * (area.isChain ? 1.12 : 1.08)))) * 0.5 +
      fontSize * 0.28 +
      5;
    const rawMinX = Math.min(-textHalfW, showBadge ? -bw * 0.5 - 3 : 0);
    const rawMaxX = Math.max(textHalfW, showBadge ? bw * 0.5 + (canRename ? 23 : 3) : canRename ? 10 : 0);
    const rawMinY = firstY - fontSize * 0.95 - 4;
    const rawMaxY = showBadge
      ? badgeY + bh * 0.5 + 4
      : canRename
        ? badgeY + 9
        : firstY + (lines.length - 1) * lineHeight + fontSize * 0.35 + 4;

    let localBounds = { minX: rawMinX, maxX: rawMaxX, minY: rawMinY, maxY: rawMaxY };
    if (area.angleDeg) {
      const rad = (area.angleDeg * Math.PI) / 180;
      const cos = Math.cos(rad);
      const sin = Math.sin(rad);
      const corners = [
        [rawMinX, rawMinY],
        [rawMaxX, rawMinY],
        [rawMinX, rawMaxY],
        [rawMaxX, rawMaxY],
      ];
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (const [cx0, cy0] of corners) {
        const rx = cx0 * cos - cy0 * sin;
        const ry = cx0 * sin + cy0 * cos;
        if (rx < minX) minX = rx;
        if (rx > maxX) maxX = rx;
        if (ry < minY) minY = ry;
        if (ry > maxY) maxY = ry;
      }
      localBounds = { minX, maxX, minY, maxY };
    }

    junLabelSpecs.push({
      jid,
      area,
      jPal,
      st,
      showBadge,
      lines,
      fontSize,
      canRename,
      lineHeight,
      firstY,
      badgeY,
      badgeText,
      badgeBg,
      badgeStroke,
      badgeColor,
      bw,
      bh,
      localBounds,
    });
  }

  // Deterministic collision-free nameplate anchor per capital evaluated across macro & mid counter-scaled bounds
  const capitalPlateLayoutById = new Map();
  {
    const testScales = [0.44, 0.52, 0.76, 1.0];
    const bannerRectsByScale = new Map();
    const junRectsByScale = new Map();
    for (const sc of testScales) {
      const jScale = junLabelCounterScale(sc);
      const bScale = bannerCounterScale(sc);
      junRectsByScale.set(
        sc,
        junLabelSpecs.map((spec) => ({
          minX: spec.area.cx + spec.localBounds.minX * jScale,
          maxX: spec.area.cx + spec.localBounds.maxX * jScale,
          minY: spec.area.cy + spec.localBounds.minY * jScale,
          maxY: spec.area.cy + spec.localBounds.maxY * jScale,
        })),
      );
      const bList = [];
      for (const prov of provList) {
        const anchor = bannerAnchors.get(prov.id);
        if (!anchor || !Number.isFinite(anchor.x) || !Number.isFinite(anchor.y)) continue;
        const empireTitle = prov.name.endsWith("星域") ? prov.name : `${prov.name}星域`;
        const bHalfW = (estimatePlateTextWidth(empireTitle, 22) * 0.5 + 14) * bScale;
        const bx = anchor.x + anchor.ox * bScale;
        const by = anchor.y + anchor.oy * bScale;
        bList.push({ minX: bx - bHalfW, maxX: bx + bHalfW, minY: by - 22 * bScale, maxY: by + 18 * bScale });
      }
      bannerRectsByScale.set(sc, bList);
    }

    const otherCapitalGlyphs = provList
      .map((p) => {
        const pos = layout.coords.get(capitalNodeId(p.id));
        return pos ? { id: p.id, minX: pos.cx - 24, maxX: pos.cx + 24, minY: pos.cy - 24, maxY: pos.cy + 24 } : null;
      })
      .filter(Boolean);
    const taskGlyphBoxes = taskList
      .map((t) => {
        const pos = layout.coords.get(t.id);
        return pos ? { minX: pos.cx - 14, maxX: pos.cx + 14, minY: pos.cy - 14, maxY: pos.cy + 14 } : null;
      })
      .filter(Boolean);

    const placedCapitalPlates = new Map(testScales.map((sc) => [sc, []]));
    const orderedProvs = [...provList].sort((a, b) => String(a.id).localeCompare(String(b.id)));

    for (const prov of orderedProvs) {
      const cid = capitalNodeId(prov.id);
      const pos = layout.coords.get(cid);
      if (!pos) continue;
      const capAssigned = catalog.byProvinceId.get(String(prov.id));
      const capMeta = capAssigned || starMetaForNode(cid, groupKey);
      const provTasks = tasksByProv.get(prov.id) || [];
      const isFocusedBot = props.focusedBotId === prov.id;
      const capTitle = prov.name.length > 9 ? prov.name.slice(0, 8) + "…" : prov.name;
      const capLabel = `${capMeta.starName} · ${capTitle}`;
      const realmPrefix = capAssigned?.realmName ? `${capAssigned.realmName}母星` : "母星";
      const subLabel = isFocusedBot ? "已选中 · 发号施令中" : `${realmPrefix} · ${provTasks.length} 星系 · 点击发令`;
      const compactW = Math.max(96, Math.min(180, estimatePlateTextWidth(capLabel, 13.2) + 20));
      const compactH = 23;
      const fullPlateW = Math.max(122, compactW, Math.min(216, estimatePlateTextWidth(subLabel, 8.8) + 20));
      const sideAx = 22 + Math.ceil(Math.max(0, fullPlateW - compactW) * 0.5);
      const halfW = compactW * 0.5;
      const mildX = Number((compactW * 0.3).toFixed(1));
      const fullX = Number(halfW.toFixed(1));

      const candidates = [
        { ax: 0, ay: 19, ox: 0, oy: 0, dir: "below", pref: 90 },
        { ax: 0, ay: -20, ox: 0, oy: -compactH, dir: "above", pref: 66 },
        { ax: 8, ay: 19, ox: mildX, oy: 0, dir: "below", pref: 62 },
        { ax: -8, ay: 19, ox: -mildX, oy: 0, dir: "below", pref: 62 },
        { ax: 14, ay: 19, ox: fullX, oy: 0, dir: "below", pref: 54 },
        { ax: -14, ay: 19, ox: -fullX, oy: 0, dir: "below", pref: 54 },
        { ax: sideAx, ay: 0, ox: fullX, oy: -compactH * 0.5, dir: "side", pref: 50 },
        { ax: -sideAx, ay: 0, ox: -fullX, oy: -compactH * 0.5, dir: "side", pref: 50 },
        { ax: 8, ay: -20, ox: mildX, oy: -compactH, dir: "above", pref: 46 },
        { ax: -8, ay: -20, ox: -mildX, oy: -compactH, dir: "above", pref: 46 },
        { ax: 14, ay: -20, ox: fullX, oy: -compactH, dir: "above", pref: 42 },
        { ax: -14, ay: -20, ox: -fullX, oy: -compactH, dir: "above", pref: 42 },
        // Extended radial escape slots (only selected when close slots overlap macro counter-scaled labels)
        { ax: 0, ay: 34, ox: 0, oy: 0, dir: "below", pref: 22 },
        { ax: 0, ay: -34, ox: 0, oy: -compactH, dir: "above", pref: 20 },
        { ax: 24, ay: 28, ox: fullX, oy: 0, dir: "below", pref: 18 },
        { ax: -24, ay: 28, ox: -fullX, oy: 0, dir: "below", pref: 18 },
        { ax: 24, ay: -28, ox: fullX, oy: -compactH, dir: "above", pref: 16 },
        { ax: -24, ay: -28, ox: -fullX, oy: -compactH, dir: "above", pref: 16 },
        { ax: sideAx + 14, ay: 0, ox: fullX, oy: -compactH * 0.5, dir: "side", pref: 14 },
        { ax: -(sideAx + 14), ay: 0, ox: -fullX, oy: -compactH * 0.5, dir: "side", pref: 14 },
        { ax: 0, ay: 52, ox: 0, oy: 0, dir: "below", pref: 4 },
        { ax: 0, ay: -52, ox: 0, oy: -compactH, dir: "above", pref: 4 },
        { ax: sideAx + 30, ay: 24, ox: fullX, oy: 0, dir: "below", pref: 2 },
        { ax: -(sideAx + 30), ay: 24, ox: -fullX, oy: 0, dir: "below", pref: 2 },
      ];

      const makeRectAtScale = (cand, sc) => {
        const cs = capitalPlateCounterScale(sc);
        return {
          minX: pos.cx + cand.ax + (-halfW + cand.ox) * cs,
          maxX: pos.cx + cand.ax + (halfW + cand.ox) * cs,
          minY: pos.cy + cand.ay + cand.oy * cs,
          maxY: pos.cy + cand.ay + (compactH + cand.oy) * cs,
        };
      };

      let best = candidates[0];
      let bestScore = -Infinity;
      for (const cand of candidates) {
        let score = cand.pref;
        for (const sc of testScales) {
          const rect = makeRectAtScale(cand, sc);
          for (const jr of junRectsByScale.get(sc)) {
            const ov = rectOverlapArea(rect, jr, 7);
            if (ov > 0) score -= 18000 + ov * 14;
          }
          for (const br of bannerRectsByScale.get(sc)) {
            const ov = rectOverlapArea(rect, br, 6);
            if (ov > 0) score -= 12000 + ov * 10;
          }
          for (const pr of placedCapitalPlates.get(sc)) {
            const ov = rectOverlapArea(rect, pr, 6);
            if (ov > 0) score -= 14000 + ov * 12;
          }
          for (const cg of otherCapitalGlyphs) {
            if (cg.id === prov.id) continue;
            const ov = rectOverlapArea(rect, cg, 4);
            if (ov > 0) score -= 10000 + ov * 10;
          }
          for (const tg of taskGlyphBoxes) {
            const ov = rectOverlapArea(rect, tg, 2);
            if (ov > 0) score -= 380 + ov * 0.7;
          }
        }
        if (score > bestScore) {
          bestScore = score;
          best = cand;
        }
      }

      for (const sc of testScales) {
        placedCapitalPlates.get(sc).push(makeRectAtScale(best, sc));
      }
      capitalPlateLayoutById.set(prov.id, {
        ...best,
        capLabel,
        subLabel,
        compactW,
        compactH,
        fullPlateW,
      });
    }
  }

  // ── Layer 7: Star Systems & Bot Capital Star Systems ────────────────────
  const starLayer = svgNode("g", { "data-layer": "stars" });

  // 7a. Bot Capital Star Systems (指挥母星系)
  const initCapScale = capitalPlateCounterScale(cam.scale).toFixed(4);
  for (const prov of provList) {
    const cid = capitalNodeId(prov.id);
    const pos = layout.coords.get(cid);
    if (!pos) continue;
    const empPal = empPalById.get(prov.id);
    const isFocusedBot = props.focusedBotId === prov.id;
    const safeId = safeSvgId(prov.id);
    const plateLayout = capitalPlateLayoutById.get(prov.id);
    if (!plateLayout) continue;

    const capAssigned = catalog.byProvinceId.get(String(prov.id));
    const g = svgNode("g", {
      transform: `translate(${pos.cx.toFixed(1)}, ${pos.cy.toFixed(1)})`,
      class: `capital-star-hit ${chainDimmed ? "dimmed" : ""} ${isFocusedBot ? "active" : ""}`,
      "data-map-bot-id": prov.id,
      "data-hit-kind": "capital-star",
      ...(capAssigned ? { "data-star-name": capAssigned.starName, "data-star-realm": capAssigned.realmId } : {}),
    });
    hoveredNodes.hits.set(cid, g);

    const glyph = svgNode("g", { class: "star-glyph rv-star", style: `--d:${delayOf(pos.cx, pos.cy)}` });

    // Capital nebula glow
    glyph.appendChild(svgNode("circle", { r: "34", fill: `url(#star-glow-cap-${safeId})`, opacity: prov.sleeping ? "0.55" : "0.95" }));

    // Focus selection ring (toggled cleanly by syncFocusedBot)
    const focusRing = svgNode("circle", {
      r: "24",
      fill: "none",
      stroke: "#ffffff",
      "stroke-width": "1.8",
      "stroke-dasharray": "6 4",
      class: "star-orbit",
      ...(isFocusedBot ? {} : { display: "none" }),
    });
    glyph.appendChild(focusRing);

    // Running pulse ring
    if (prov.running) {
      glyph.appendChild(
        svgNode("circle", {
          r: "20",
          fill: "none",
          stroke: empPal.border,
          "stroke-width": "2",
          class: "star-pulse-ring",
        }),
      );
    }

    // Dual astrolabe command ring
    glyph.appendChild(
      svgNode("circle", {
        r: "16",
        fill: "none",
        stroke: empPal.border,
        "stroke-width": "1.2",
        "stroke-opacity": "0.68",
        "stroke-dasharray": "4 3",
        class: "star-orbit rev",
      }),
    );

    // Radiant 4-point capital star flare & core
    glyph.appendChild(
      svgNode("path", {
        d: "M0 -22L2.6 -2.6 22 0 2.6 2.6 0 22 -2.6 2.6 -22 0 -2.6 -2.6Z",
        fill: "#ffffff",
        opacity: prov.sleeping ? "0.55" : "0.92",
      }),
    );
    glyph.appendChild(
      svgNode("circle", {
        r: "7.5",
        fill: "#ffffff",
        stroke: empPal.border,
        "stroke-width": "2.2",
      }),
    );
    glyph.appendChild(
      svgNode("circle", {
        r: "3.2",
        fill: empPal.crest,
      }),
    );

    // Status corner pip for sleeping / running bots
    if (prov.sleeping) {
      glyph.appendChild(svgNode("circle", { cx: "16", cy: "-14", r: "7.2", fill: "#475569", stroke: "#0b1422", "stroke-width": "1.2" }));
      glyph.appendChild(svgNode("text", { x: "16", y: "-10.8", "text-anchor": "middle", fill: "#e2e8f0", "font-size": "8.5", "font-weight": "800" }, "眠"));
    } else if (prov.running) {
      glyph.appendChild(svgNode("circle", { cx: "16", cy: "-14", r: "7.2", fill: empPal.border, stroke: "#04121a", "stroke-width": "1.2" }));
      glyph.appendChild(svgNode("text", { x: "16", y: "-10.8", "text-anchor": "middle", fill: "#04121a", "font-size": "8.5", "font-weight": "800" }, "令"));
    }

    g.appendChild(glyph);

    // Stellaris Capital Nameplate (collision-free anchor, counter-scaled across macro/mid/micro; compact 1-line in far views)
    const capPlateWrap = svgNode("g", {
      class: `capital-plate-wrap ${plateLayout.dir === "above" ? "is-above" : ""}`,
      transform: `translate(${plateLayout.ax}, ${plateLayout.ay}) scale(${initCapScale}) translate(${plateLayout.ox}, ${plateLayout.oy})`,
    });
    cachedCapitalScalers.push({
      el: capPlateWrap,
      ax: plateLayout.ax,
      ay: plateLayout.ay,
      ox: plateLayout.ox,
      oy: plateLayout.oy,
    });
    const capPlateInner = svgNode("g", { class: "capital-plate-inner" });
    const { capLabel, subLabel, compactW, compactH, fullPlateW } = plateLayout;

    const compactRect = svgNode("rect", {
      x: (-compactW / 2).toFixed(1),
      y: "0",
      width: compactW.toFixed(1),
      height: String(compactH),
      rx: "3.5",
      class: "capital-star-plate capital-plate-bg-compact",
      fill: "rgba(6, 13, 25, 0.94)",
      stroke: isFocusedBot ? "#ffffff" : empPal.border,
      "stroke-width": isFocusedBot ? "1.8" : "1.15",
    });
    capPlateInner.appendChild(compactRect);

    const fullRect = svgNode("rect", {
      x: (-fullPlateW / 2).toFixed(1),
      y: "0",
      width: fullPlateW.toFixed(1),
      height: "30",
      rx: "4",
      class: "capital-star-plate capital-plate-bg-full",
      fill: "rgba(7, 14, 26, 0.92)",
      stroke: isFocusedBot ? "#ffffff" : empPal.border,
      "stroke-width": isFocusedBot ? "1.8" : "1.1",
    });
    capPlateInner.appendChild(fullRect);

    capPlateInner.appendChild(
      svgNode(
        "text",
        {
          x: "0",
          y: "15.5",
          "text-anchor": "middle",
          class: "capital-plate-title",
          fill: "#f1f7ff",
          "font-size": "13",
          "font-weight": "800",
          "letter-spacing": "0.04em",
        },
        capLabel,
      ),
    );
    const plateSub = svgNode(
      "text",
      {
        x: "0",
        y: "25.5",
        "text-anchor": "middle",
        class: "capital-plate-sub",
        fill: empPal.text,
        "font-size": "8.8",
        "font-weight": "700",
      },
      subLabel,
    );
    capPlateInner.appendChild(plateSub);
    capPlateWrap.appendChild(capPlateInner);
    g.appendChild(capPlateWrap);

    const capEntry = renderIndex.capitals.get(prov.id);
    if (capEntry) {
      capEntry.hitEl = g;
      capEntry.focusRing = focusRing;
      capEntry.plateRects = [compactRect, fullRect];
      capEntry.plateSub = plateSub;
    }
    starLayer.appendChild(g);
  }

  // 7b. Task Star Systems (任务星系)
  for (const task of taskList) {
    const pos = layout.coords.get(task.id);
    if (!pos) continue;
    const empPal = empPalById.get(task.provinceId) || { border: "#5aa9ff" };
    const jPal = junColors.get(junIdOf(task)) || { stroke: "#7ab0ff", label: "#cfe4ff" };
    const sc = task.spectralClass;
    const st = task.mapState;
    const dimmed = !matchesFilter(task);
    const fresh = gained.has(task.id);
    const isDormant = st === "stopped" || st === "cancelled" || st === "sealed";
    const isRoot = task.chainSeq === 1 || !task.parentId;

    const isUrgent = st === "beacon" || st === "marching";
    const g = svgNode("g", {
      transform: `translate(${pos.cx.toFixed(1)}, ${pos.cy.toFixed(1)})`,
      class: `star-hit ${dimmed ? "dimmed" : ""} ${isDormant ? "is-dormant" : ""} ${isUrgent ? "is-urgent" : ""} ${st === "marching" ? "is-marching" : ""}`,
      "data-map-task-id": task.id,
      "data-hit-kind": "star-hit",
      "data-star-name": task.starName,
      ...(task.realmId ? { "data-star-realm": task.realmId } : {}),
      ...(task.asterismId ? { "data-star-asterism": task.asterismId } : {}),
    });
    hoveredNodes.hits.set(task.id, g);
    const taskEntry = renderIndex.taskCells.get(task.id);
    if (taskEntry) taskEntry.starEl = g;

    const glyph = svgNode("g", { class: "star-glyph rv-star", style: `--d:${delayOf(pos.cx, pos.cy)}` });

    // Colonization / completion shockwave on live updates
    if (fresh) {
      glyph.appendChild(svgNode("circle", { r: "84", fill: "none", stroke: empPal.border, class: "star-shockwave" }));
      glyph.appendChild(
        svgNode("circle", { r: "52", fill: "none", stroke: "#ffffff", class: "star-shockwave", style: "animation-delay:.18s" }),
      );
    }

    // Spectral star glow & core
    const glowR = st === "marching" ? 28 : st === "camped" || isDormant ? 16 : 26;
    const glowOp = st === "camped" ? "0.45" : isDormant ? "0.34" : "1";
    glyph.appendChild(svgNode("circle", { r: glowR, fill: `url(#star-glow-${sc.code})`, opacity: glowOp }));
    if (st === "marching") {
      glyph.appendChild(svgNode("circle", { r: "22", fill: "rgba(92, 225, 230, 0.14)" }));
    }

    if (st === "camped") {
      glyph.appendChild(
        svgNode("circle", { r: "5.2", fill: "none", stroke: "#8aa2bd", "stroke-width": "1.35", "stroke-dasharray": "2 2.4" }),
      );
    } else if (isDormant) {
      glyph.appendChild(
        svgNode("circle", {
          r: "4.8",
          fill: st === "sealed" ? "#64748b" : "#94a3b8",
          stroke: st === "sealed" ? "#9f1239" : "#475569",
          "stroke-width": "1.4",
          opacity: st === "cancelled" ? "0.65" : "0.85",
        }),
      );
    } else {
      if (isRoot) {
        glyph.appendChild(
          svgNode("path", {
            d: "M0 -17L1.9 -1.9 17 0 1.9 1.9 0 17 -1.9 1.9 -17 0 -1.9 -1.9Z",
            fill: sc.body,
            opacity: "0.85",
          }),
        );
      }
      glyph.appendChild(
        svgNode("circle", {
          r: isRoot ? "5.6" : "4.6",
          fill: sc.body,
          stroke: st === "failed" ? "#f87171" : st === "marching" ? "var(--star-accent)" : jPal.stroke,
          "stroke-width": st === "marching" ? "1.8" : "1.45",
        }),
      );
    }

    // Status-specific Stellaris orbitals & badges
    if (st === "captured") {
      glyph.appendChild(
        svgNode("circle", {
          r: "11.5",
          fill: "none",
          stroke: jPal.stroke,
          "stroke-opacity": "0.52",
          "stroke-width": "0.9",
          "stroke-dasharray": "1.5 3",
        }),
      );
      const orbit = svgNode("g", { class: "star-orbit" });
      orbit.appendChild(svgNode("circle", { cx: "11.5", cy: "0", r: "2.2", fill: "#7fe7c4", stroke: "#04121a", "stroke-width": "0.6" }));
      glyph.appendChild(orbit);
      if (isRoot) {
        glyph.appendChild(svgNode("circle", { r: "17.5", fill: "none", stroke: jPal.stroke, "stroke-opacity": "0.3", "stroke-width": "0.8" }));
        const orbit2 = svgNode("g", { class: "star-orbit rev" });
        orbit2.appendChild(svgNode("circle", { cx: "17.5", cy: "0", r: "1.7", fill: "#ffd98a" }));
        glyph.appendChild(orbit2);
      }
    } else if (st === "beacon") {
      glyph.appendChild(svgNode("circle", { r: "15", fill: "none", stroke: "var(--star-warn)", "stroke-width": "2", class: "star-pulse-ring" }));
      glyph.appendChild(
        svgNode("circle", { r: "15", fill: "none", stroke: "var(--star-warn)", "stroke-width": "1.2", class: "star-pulse-ring", style: "animation-delay:.9s" }),
      );
      const badge = svgNode("g", { transform: "translate(13 -13)" });
      badge.appendChild(svgNode("path", { d: "M0 -8L8 0 0 8 -8 0Z", fill: "var(--star-warn)", stroke: "#1a1005", "stroke-width": "1" }));
      badge.appendChild(svgNode("text", { y: "3.4", "text-anchor": "middle", "font-size": "10", "font-weight": "800", fill: "#1a1005" }, "!"));
      glyph.appendChild(badge);
    } else if (st === "marching") {
      // Active assault / conquest lock-on: dual pulsing radar waves + rotating tactical reticle + "攻" emblem
      glyph.appendChild(
        svgNode("circle", {
          r: "16",
          fill: "none",
          stroke: "var(--star-accent)",
          "stroke-width": "2.1",
          class: "star-marching-ring star-pulse-ring",
        }),
      );
      glyph.appendChild(
        svgNode("circle", {
          r: "16",
          fill: "none",
          stroke: "var(--star-accent)",
          "stroke-width": "1.2",
          class: "star-marching-ring star-pulse-ring",
          style: "animation-delay:.95s",
        }),
      );
      const reticle = svgNode("g", { class: "star-marching-reticle star-orbit" });
      reticle.appendChild(
        svgNode("circle", {
          r: "14.5",
          fill: "none",
          stroke: "var(--star-accent)",
          "stroke-width": "1.6",
          "stroke-dasharray": "5 3.5",
        }),
      );
      reticle.appendChild(
        svgNode("path", {
          d: "M 0 -18.5 L 0 -12.5 M 0 12.5 L 0 18.5 M -18.5 0 L -12.5 0 M 12.5 0 L 18.5 0",
          stroke: "var(--star-accent)",
          "stroke-width": "1.6",
          "stroke-linecap": "round",
        }),
      );
      glyph.appendChild(reticle);
      const badge = svgNode("g", { transform: "translate(14 -14)", class: "star-marching-badge" });
      badge.appendChild(
        svgNode("circle", {
          r: "8",
          fill: "#0284c7",
          stroke: "#e0f2fe",
          "stroke-width": "1.4",
        }),
      );
      badge.appendChild(
        svgNode(
          "text",
          { y: "3.2", "text-anchor": "middle", "font-size": "9.2", "font-weight": "800", fill: "#ffffff" },
          "攻",
        ),
      );
      glyph.appendChild(badge);
    } else if (st === "failed") {
      glyph.appendChild(svgNode("circle", { r: "13", fill: "none", stroke: "#ef4444", "stroke-width": "1.4", "stroke-dasharray": "3 2.5" }));
      const badge = svgNode("g", { transform: "translate(13 -13)" });
      badge.appendChild(svgNode("circle", { r: "7.4", fill: "#dc2626", stroke: "#04121a", "stroke-width": "1" }));
      badge.appendChild(svgNode("text", { y: "3.4", "text-anchor": "middle", "font-size": "10", "font-weight": "900", fill: "#ffffff" }, "!"));
      glyph.appendChild(badge);
    } else if (st === "sealed") {
      const badge = svgNode("g", { transform: "translate(13 -13)" });
      badge.appendChild(svgNode("rect", { x: "-7", y: "-7", width: "14", height: "14", rx: "2.5", fill: "#6b1d28", stroke: "#cbd5e1", "stroke-width": "1" }));
      badge.appendChild(svgNode("text", { y: "3.2", "text-anchor": "middle", "font-size": "8.8", "font-weight": "800", fill: "#f8fafc" }, "封"));
      glyph.appendChild(badge);
    } else if (st === "stopped") {
      const badge = svgNode("g", { transform: "translate(13 -13)" });
      badge.appendChild(svgNode("circle", { r: "7", fill: "#475569", stroke: "#0a1320", "stroke-width": "1" }));
      badge.appendChild(svgNode("text", { y: "3", "text-anchor": "middle", "font-size": "8.5", "font-weight": "800", fill: "#e2e8f0" }, "停"));
      glyph.appendChild(badge);
    } else if (st === "cancelled") {
      const badge = svgNode("g", { transform: "translate(13 -13)" });
      badge.appendChild(svgNode("circle", { r: "7", fill: "#475569", stroke: "#0a1320", "stroke-width": "1" }));
      badge.appendChild(svgNode("text", { y: "3", "text-anchor": "middle", "font-size": "8.5", "font-weight": "800", fill: "#cbd5e1" }, "撤"));
      glyph.appendChild(badge);
    }

    // Chain sequence badge (#seq) — wrapped for explicit LOD & test inspection
    if (task.chainSeq) {
      const seqG = svgNode("g", { class: "star-chain-seq-badge" });
      seqG.appendChild(svgNode("circle", { cx: "-14", cy: "-12", r: "8", fill: "#0a1320", stroke: jPal.stroke, "stroke-width": "1.2" }));
      seqG.appendChild(
        svgNode("text", { x: "-14", y: "-8.6", "text-anchor": "middle", fill: jPal.label, "font-size": "9", "font-weight": "800" }, `#${task.chainSeq}`),
      );
      glyph.appendChild(seqG);
    }
    g.appendChild(glyph);

    // Deterministic Chinese Star Name + Clean Task Title + Status Indicators (wrapped for semantic zoom LOD)
    const starLabelWrap = svgNode("g", { class: "star-label-wrap" });
    starLabelWrap.appendChild(
      svgNode(
        "text",
        {
          x: "0",
          y: "25",
          "text-anchor": "middle",
          "font-size": "8.8",
          "font-weight": "700",
          fill: isDormant ? "rgba(148,163,184,0.62)" : "rgba(160,194,232,0.82)",
          "letter-spacing": "0.14em",
          class: "star-map-text rv-soft",
          style: `--d:${delayOf(pos.cx, pos.cy)}`,
        },
        task.starName,
      ),
    );
    starLabelWrap.appendChild(
      svgNode(
        "text",
        {
          x: "0",
          y: "39",
          "text-anchor": "middle",
          "font-size": "11.2",
          "font-weight": "700",
          fill: st === "camped" || isDormant ? "#9fb4cc" : "#f2f7fd",
          class: "star-map-text rv-soft",
          style: `--d:${delayOf(pos.cx, pos.cy)}`,
          ...(st === "cancelled" ? { "text-decoration": "line-through" } : {}),
        },
        task.shortTitle,
      ),
    );

    // Progress bar for actively attacking / deferred tasks
    if (st === "marching") {
      starLabelWrap.appendChild(
        svgNode("rect", {
          x: "-32",
          y: "45",
          width: "64",
          height: "4",
          rx: "2",
          class: "star-marching-bar-track",
          fill: "rgba(92, 225, 230, 0.22)",
          stroke: "rgba(92, 225, 230, 0.45)",
          "stroke-width": "0.6",
        }),
      );
      const pct = task.progressBar ? Math.min(100, Math.max(0, task.progressBar.percent)) : 0;
      if (pct > 0) {
        const barFillEl = svgNode("rect", {
          x: "-32",
          y: "45",
          width: ((64 * pct) / 100).toFixed(1),
          height: "4",
          rx: "2",
          class: "star-marching-bar-fill",
          fill: "var(--star-accent)",
        });
        starLabelWrap.appendChild(barFillEl);
        if (taskEntry) taskEntry.barFillEl = barFillEl;
      }
    }

    // Urgent warning brief pill for waiting/approval stars
    if (st === "beacon") {
      const brief = task.intel.length > 14 ? task.intel.slice(0, 13) + "…" : task.intel;
      const briefG = svgNode("g", { class: "star-beacon-pill" });
      briefG.appendChild(
        svgNode("rect", { x: "-66", y: "46", width: "132", height: "18", rx: "2.5", fill: "var(--star-warn)", stroke: "#1a1005", "stroke-width": "1" }),
      );
      const beaconTextEl = svgNode("text", { x: "0", y: "58.4", "text-anchor": "middle", fill: "#1a1005", "font-size": "9.6", "font-weight": "800" }, `⚠ ${brief}`);
      briefG.appendChild(beaconTextEl);
      if (taskEntry) taskEntry.beaconTextEl = beaconTextEl;
      starLabelWrap.appendChild(briefG);
    }
    g.appendChild(starLabelWrap);

    starLayer.appendChild(g);
  }
  root.appendChild(starLayer);

  // ── Layer 8: Paradox-Style Sector Labels (Anchored Inside Own Polygon) & Empire Watermarks ─
  const labelLayer = svgNode("g", { "data-layer": "labels" });
  const initBannerScale = bannerCounterScale(cam.scale).toFixed(4);
  const initJunScale = junLabelCounterScale(cam.scale).toFixed(4);

  // Render wrapped sector labels for ALL junAreas (chains AND single tasks), reusing precomputed specs
  for (const spec of junLabelSpecs) {
    const {
      jid,
      area,
      jPal,
      st,
      showBadge,
      lines,
      fontSize,
      canRename,
      lineHeight,
      firstY,
      badgeY,
      badgeText,
      badgeBg,
      badgeStroke,
      badgeColor,
      bw,
      bh,
    } = spec;

    const anyMatch = area.tasks.some((t) => matchesFilter(t));
    const isMutedState = st === "sealed" || st === "cancelled" || st === "stopped";
    const textFill = isMutedState ? "#cbd5e1" : jPal.label;

    const isUrgentArea = st === "marching" || st === "beacon";
    const g = svgNode("g", {
      transform: `translate(${area.cx.toFixed(1)}, ${area.cy.toFixed(1)})`,
      class: `star-jun-label ${!anyMatch ? "dimmed" : ""} ${area.isChain ? "is-chain" : "is-single"} ${isUrgentArea ? "is-urgent" : ""}`,
      "data-map-jun-id": jid,
      "data-hit-kind": "jun-label",
      ...(area.chainId ? { "data-map-chain-id": area.chainId } : {}),
    });
    hoveredJuns.labels.set(jid, g);
    renderIndex.junLabels.set(jid, { area, g });

    const rotG = svgNode("g", {
      class: "jun-label-scaler",
      transform: area.angleDeg ? `scale(${initJunScale}) rotate(${area.angleDeg})` : `scale(${initJunScale})`,
    });
    cachedJunScalers.push({ el: rotG, angleDeg: area.angleDeg || 0 });
    g.appendChild(rotG);

    for (let i = 0; i < lines.length; i++) {
      const y = firstY + i * lineHeight;
      rotG.appendChild(
        svgNode(
          "text",
          {
            x: "0",
            y: y.toFixed(1),
            "text-anchor": "middle",
            class: "jun-title-text",
            fill: textFill,
            stroke: "#040810",
            "stroke-width": (fontSize * 0.2).toFixed(1),
            "stroke-linejoin": "round",
            "paint-order": "stroke fill",
            "font-size": fontSize,
            "font-weight": area.isChain ? "800" : "700",
            "letter-spacing": area.isChain ? "0.04em" : "0.02em",
            ...(st === "cancelled" ? { "text-decoration": "line-through" } : {}),
          },
          lines[i],
        ),
      );
    }

    if (showBadge) {
      const badgeG = svgNode("g", { transform: `translate(0, ${badgeY.toFixed(1)})`, class: "star-jun-meta-pill" });
      badgeG.appendChild(
        svgNode("rect", {
          x: (-bw / 2).toFixed(1),
          y: (-bh / 2).toFixed(1),
          width: bw.toFixed(1),
          height: bh,
          rx: "3",
          fill: badgeBg,
          stroke: badgeStroke,
          "stroke-width": "1.1",
        }),
      );
      badgeG.appendChild(
        svgNode(
          "text",
          {
            x: "0",
            y: "3.4",
            "text-anchor": "middle",
            fill: badgeColor,
            "font-size": "9.6",
            "font-weight": "800",
          },
          badgeText,
        ),
      );
      if (canRename) {
        const editG = svgNode("g", {
          transform: `translate(${(bw / 2 + 12).toFixed(1)}, 0)`,
          class: "star-jun-rename",
          "data-rename-jun-id": jid,
          "data-hit-kind": "jun-rename",
        });
        editG.appendChild(svgNode("circle", { r: "8.5", fill: "rgba(9, 17, 29, 0.94)", stroke: jPal.stroke, "stroke-width": "1.1" }));
        editG.appendChild(svgNode("text", { y: "3.2", "text-anchor": "middle", fill: jPal.label, "font-size": "9.5", "font-weight": "800" }, "✎"));
        editG.appendChild(svgNode("title", {}, "调整星区统一需求名称"));
        badgeG.appendChild(editG);
      }
      rotG.appendChild(badgeG);
    } else if (canRename) {
      const editG = svgNode("g", {
        transform: `translate(0, ${(badgeY - 2).toFixed(1)})`,
        class: "star-jun-rename",
        "data-rename-jun-id": jid,
        "data-hit-kind": "jun-rename",
      });
      editG.appendChild(svgNode("circle", { r: "8.5", fill: "rgba(9, 17, 29, 0.94)", stroke: jPal.stroke, "stroke-width": "1.1" }));
      editG.appendChild(svgNode("text", { y: "3.2", "text-anchor": "middle", fill: jPal.label, "font-size": "9.5", "font-weight": "800" }, "✎"));
      editG.appendChild(svgNode("title", {}, "调整星区统一需求名称"));
      rotG.appendChild(editG);
    }

    labelLayer.appendChild(g);
  }

  // Empire Watermarks positioned geometrically via computeProvinceBannerAnchors (NO hardcoded "ops")
  for (const prov of provList) {
    const anchor = bannerAnchors.get(prov.id);
    if (!anchor || !Number.isFinite(anchor.x) || !Number.isFinite(anchor.y)) continue;
    const empPal = empPalById.get(prov.id);
    const provTasks = tasksByProv.get(prov.id) || [];
    const isFocusedBot = props.focusedBotId === prov.id;
    const { x: bx, y: by, ox, oy } = anchor;

    const g = svgNode("g", {
      transform: `translate(${bx.toFixed(1)}, ${by.toFixed(1)})`,
      class: `empire-watermark rv-soft ${isFocusedBot ? "focused" : ""}`,
      style: "--d:.42s",
      "data-empire-banner-id": prov.id,
      "data-hit-kind": "banner",
    });
    const scaler = svgNode("g", {
      transform: `scale(${initBannerScale}) translate(${ox}, ${oy})`,
    });
    cachedBannerScalers.push({ el: scaler, ox, oy });

    const empireTitle = prov.name.endsWith("星域") ? prov.name : `${prov.name}星域`;
    const capAssigned = catalog.byProvinceId.get(String(prov.id));
    const empireSub = capAssigned?.realmName
      ? `${capAssigned.realmName} · ${provTasks.length} 星系`
      : `EMPIRE · ${provTasks.length} 星系`;
    scaler.appendChild(
      svgNode(
        "text",
        {
          y: "-4",
          "text-anchor": "middle",
          "font-size": "18",
          "font-weight": "800",
          fill: empPal.border,
          "fill-opacity": isFocusedBot ? "0.98" : "0.86",
          "letter-spacing": "0.24em",
          class: "star-map-text empire-watermark-title",
        },
        empireTitle,
      ),
    );
    scaler.appendChild(
      svgNode(
        "text",
        {
          y: "10",
          "text-anchor": "middle",
          "font-size": "8.8",
          "font-weight": "700",
          fill: empPal.text,
          "fill-opacity": "0.82",
          "letter-spacing": "0.22em",
          class: "star-map-text",
        },
        empireSub,
      ),
    );
    g.appendChild(scaler);
    const capEntry = renderIndex.capitals.get(prov.id);
    if (capEntry) capEntry.bannerG = g;
    labelLayer.appendChild(g);
  }
  root.appendChild(labelLayer);

  // Subtle initial scan reveal animation
  const reducedMotion = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (reveal && !reducedMotion && !animationsPaused.value) {
    const token = ++revealToken;
    clearTimeout(revealTimer);
    root.classList.add("reveal");
    revealTimer = setTimeout(() => {
      if (token === revealToken && root.isConnected) root.classList.remove("reveal");
    }, 2200);
  }

  // Single atomic mount of the completed detached SVG tree
  if (typeof svg.replaceChildren === "function") {
    svg.replaceChildren(defs, root);
  } else {
    svg.innerHTML = "";
    svg.appendChild(defs);
    svg.appendChild(root);
  }
  lastRenderStructKey = renderStructKey.value;
  lastCompensatedScale = cam.scale;
  lastBannerScaleStr = initBannerScale;
  lastJunScaleStr = initJunScale;
  repaintSpaceCanvas(true);
  syncSvgAnimationPlayback();
}

// =========================================================================
// Diffing & Live Updates
// =========================================================================
function diffAndRender(refit = false) {
  if (!props.active) {
    pendingRender = true;
    if (refit) pendingRefit = true;
    return;
  }
  pendingRender = false;
  pendingRefit = false;
  pendingFocusSync = false;

  const gid = props.group?.id || "";
  if (gid !== lastGroupId) {
    lastGroupId = gid;
    hasFittedOnce = false;
    hasPlayedReveal = false;
    hasDeferredInitialLoad = false;
    zoomLod.value = "overview";
    starLod.value = "mid";
    focusedChainId.value = "";
    focusedChainName.value = "";
    renameModal.value = null;
    previousCells = loadPersistedCells(gid);
    previousTaskSnapshot = new Map();
    lastLayout = null;
    lastTopologyKey = "";
    lastRenderStructKey = "";
    layoutPersisted = false;
    lastCompensatedScale = NaN;
    lastPaintedCam = null;
    ensureSpaceLayers(gid);
  }

  const nextTasks = flatTasks.value;
  const tasksLoading = Boolean(props.loading && nextTasks.length === 0);
  hasDeferredInitialLoad = tasksLoading;
  const hadBaseline = !tasksLoading && previousTaskSnapshot.size > 0;
  const gained = new Set();
  const addedIds = new Set();
  const capturedIds = new Set();
  const statusChangedIds = new Set();
  let removedCount = 0;
  let removedTitle = "";

  if (hadBaseline) {
    const nextIds = new Set(nextTasks.map((t) => t.id));
    for (const [oldId, oldSnap] of previousTaskSnapshot.entries()) {
      if (!nextIds.has(oldId)) {
        removedCount++;
        if (!removedTitle) removedTitle = oldSnap.title;
      }
    }
    for (const t of nextTasks) {
      const prev = previousTaskSnapshot.get(t.id);
      if (!prev) {
        addedIds.add(t.id);
        gained.add(t.id);
      } else if (prev.status !== t.status) {
        statusChangedIds.add(t.id);
        if (t.mapState === "captured" && mapStateOf(prev.status) !== "captured") {
          capturedIds.add(t.id);
          gained.add(t.id);
        }
      }
    }
  }

  const shouldReveal = !hasPlayedReveal && provinces.value.length > 0 && !tasksLoading;
  // Fast zero-wipe patch path when streaming task progress/plan/intel without structural or status changes
  if (
    !refit &&
    hasFittedOnce &&
    !shouldReveal &&
    !tasksLoading &&
    gained.size === 0 &&
    addedIds.size === 0 &&
    statusChangedIds.size === 0 &&
    removedCount === 0 &&
    cachedWorldRoot?.isConnected &&
    lastRenderStructKey === renderStructKey.value &&
    lastTopologyKey === topologyKey.value &&
    patchVolatileTaskDetails(provinces.value, nextTasks)
  ) {
    return;
  }
  if (shouldReveal) hasPlayedReveal = true;

  renderWorld({ refit: refit || !hasFittedOnce, reveal: shouldReveal, gained });

  if (!tasksLoading && provinces.value.length > 0) {
    const freshSnap = new Map();
    for (const t of nextTasks) {
      freshSnap.set(t.id, { status: t.status, title: t.shortTitle });
    }
    previousTaskSnapshot = freshSnap;
  }

  if (addedIds.size) {
    const first = nextTasks.find((t) => addedIds.has(t.id));
    setTransientNote(addedIds.size > 1 ? `已开拓 ${addedIds.size} 座新星系` : `新星系「${first?.shortTitle || ""}」已上线`);
  } else if (capturedIds.size) {
    const first = nextTasks.find((t) => capturedIds.has(t.id));
    setTransientNote(capturedIds.size > 1 ? `${capturedIds.size} 座星系已完成` : `已完成「${first?.shortTitle || ""}」`);
  } else if (removedCount) {
    setTransientNote(removedCount > 1 ? `已移除 ${removedCount} 座星系` : `已移除「${removedTitle}」`);
  } else if (statusChangedIds.size) {
    const first = nextTasks.find((t) => statusChangedIds.has(t.id));
    if (first) setTransientNote(`${taskLabel(first.status)} · 「${first.shortTitle}」`);
  }
}

// =========================================================================
// Pointer Pan (Threshold-Based From Anywhere), Pinch-Zoom & Wheel Zoom
// =========================================================================
function startPinch() {
  const pts = [...activePointers.values()];
  if (pts.length < 2) return;
  const rect = getViewportRect(true);
  if (!rect) return;
  const [a, b] = pts;
  pinchStart = {
    dist: Math.max(12, Math.hypot(b.x - a.x, b.y - a.y)),
    midX: (a.x + b.x) / 2 - rect.left,
    midY: (a.y + b.y) / 2 - rect.top,
    camX: cam.x,
    camY: cam.y,
    scale: cam.scale,
    left: rect.left,
    top: rect.top,
  };
  dragMoved = true;
  stopInertia();
  hideTooltip();
  setPointerInteracting(true);
  viewportEl.value?.classList.add("dragging");
}

function startInertia() {
  stopInertia();
  const speed = Math.hypot(velocity.vx, velocity.vy);
  if (speed < 0.16) {
    setPointerInteracting(false);
    applyTransform();
    return;
  }
  pointerInteracting = false;
  inertiaInteracting = true;
  syncInteractingClass();
  let vx = Math.max(-2.6, Math.min(2.6, velocity.vx));
  let vy = Math.max(-2.6, Math.min(2.6, velocity.vy));
  let prev = performance.now();
  const step = (now) => {
    if (!props.active) {
      stopInertia();
      return;
    }
    const dt = Math.min(32, Math.max(4, now - prev));
    prev = now;
    cam.x += vx * dt;
    cam.y += vy * dt;
    const decay = Math.pow(0.915, dt / 16);
    vx *= decay;
    vy *= decay;
    applyGestureTransform(true);
    if (Math.hypot(vx, vy) < 0.04) {
      inertiaRaf = 0;
      inertiaInteracting = false;
      syncInteractingClass();
      applyTransform();
      return;
    }
    inertiaRaf = requestAnimationFrame(step);
  };
  inertiaRaf = requestAnimationFrame(step);
}

function attachWindowPointerListeners() {
  if (windowPointersBound) return;
  windowPointersBound = true;
  window.addEventListener("pointermove", onPointerMove, { passive: true });
  window.addEventListener("pointerup", onPointerUp);
  window.addEventListener("pointercancel", onPointerUp);
}

function detachWindowPointerListeners() {
  if (!windowPointersBound) return;
  windowPointersBound = false;
  window.removeEventListener("pointermove", onPointerMove);
  window.removeEventListener("pointerup", onPointerUp);
  window.removeEventListener("pointercancel", onPointerUp);
}

function onPointerDown(e) {
  if (!props.active || manualPaused.value) return;
  if (e.pointerType === "mouse" && e.button !== 0) return;
  if (e.pointerType === "touch") {
    lastTouchAt = performance.now();
    hideTooltip();
  }
  stopInertia();
  if (activePointers.size === 0 && viewportRectDirty) getViewportRect(true);
  const pType = e.pointerType || "mouse";
  const existing = activePointers.get(e.pointerId);
  if (existing) {
    existing.x = e.clientX;
    existing.y = e.clientY;
    existing.type = pType;
  } else {
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: pType });
  }
  attachWindowPointerListeners();

  if (activePointers.size === 1) {
    pinchStart = null;
    dragPointerId = e.pointerId;
    dragPointerType = pType;
    dragMoved = false;
    dragStart.x = e.clientX;
    dragStart.y = e.clientY;
    dragStart.camX = cam.x;
    dragStart.camY = cam.y;
    velocity.vx = 0;
    velocity.vy = 0;
    velocity.lastX = e.clientX;
    velocity.lastY = e.clientY;
    velocity.lastT = performance.now();
  } else if (activePointers.size === 2) {
    startPinch();
  }
}

function onPointerMove(e) {
  const ptr = activePointers.get(e.pointerId);
  if (!ptr) return;
  if (e.pointerType === "touch") lastTouchAt = performance.now();
  ptr.x = e.clientX;
  ptr.y = e.clientY;

  if (activePointers.size >= 2 && pinchStart) {
    const it = activePointers.values();
    const a = it.next().value;
    const b = it.next().value;
    if (!a || !b) return;
    const curDist = Math.max(12, Math.hypot(b.x - a.x, b.y - a.y));
    const curMidX = (a.x + b.x) / 2 - pinchStart.left;
    const curMidY = (a.y + b.y) / 2 - pinchStart.top;
    const nextScale = Math.min(2.4, Math.max(0.35, pinchStart.scale * (curDist / pinchStart.dist)));
    const ratio = nextScale / pinchStart.scale;
    cam.scale = nextScale;
    cam.x = curMidX - (pinchStart.midX - pinchStart.camX) * ratio;
    cam.y = curMidY - (pinchStart.midY - pinchStart.camY) * ratio;
    applyGestureTransform();
    return;
  }

  if (e.pointerId !== dragPointerId) return;
  const dx = e.clientX - dragStart.x;
  const dy = e.clientY - dragStart.y;
  const threshold = dragPointerType === "touch" ? 8 : 4;
  if (!dragMoved && dx * dx + dy * dy > threshold * threshold) {
    dragMoved = true;
    hideTooltip();
    setPointerInteracting(true);
    viewportEl.value?.classList.add("dragging");
    try {
      viewportEl.value?.setPointerCapture?.(e.pointerId);
    } catch {}
  }
  if (dragMoved) {
    const now = performance.now();
    const dt = now - velocity.lastT;
    if (dt > 0) {
      const ivx = (e.clientX - velocity.lastX) / dt;
      const ivy = (e.clientY - velocity.lastY) / dt;
      velocity.vx = velocity.vx * 0.45 + ivx * 0.55;
      velocity.vy = velocity.vy * 0.45 + ivy * 0.55;
      velocity.lastX = e.clientX;
      velocity.lastY = e.clientY;
      velocity.lastT = now;
    }
    cam.x = dragStart.camX + dx;
    cam.y = dragStart.camY + dy;
    applyGestureTransform();
  }
}

function onPointerUp(e) {
  const released = activePointers.get(e.pointerId);
  if (!released) return;
  const wasTouch = released.type === "touch";
  if (wasTouch) lastTouchAt = performance.now();
  try {
    if (viewportEl.value?.hasPointerCapture?.(e.pointerId)) {
      viewportEl.value.releasePointerCapture(e.pointerId);
    }
  } catch {}
  activePointers.delete(e.pointerId);
  if (activePointers.size === 0) detachWindowPointerListeners();

  if (activePointers.size >= 2) {
    startPinch();
    return;
  }

  if (activePointers.size === 1) {
    pinchStart = null;
    const [[remId, rem]] = activePointers.entries();
    dragPointerId = remId;
    dragPointerType = rem.type;
    dragStart.x = rem.x;
    dragStart.y = rem.y;
    dragStart.camX = cam.x;
    dragStart.camY = cam.y;
    velocity.vx = 0;
    velocity.vy = 0;
    velocity.lastX = rem.x;
    velocity.lastY = rem.y;
    velocity.lastT = performance.now();
    applyTransform();
    return;
  }

  const wasPinch = !!pinchStart;
  const wasDragging = dragMoved;
  pinchStart = null;
  dragPointerId = null;
  dragMoved = false;
  viewportEl.value?.classList.remove("dragging");

  if (wasDragging || wasPinch) {
    suppressClickUntil = performance.now() + 140;
    const freshVelocity = performance.now() - velocity.lastT < 90;
    if (wasTouch && !wasPinch && freshVelocity) {
      startInertia();
    } else {
      setPointerInteracting(false);
      applyTransform();
    }
  } else {
    setPointerInteracting(false);
  }
}

function onWheel(e) {
  if (!props.active) return;
  e.preventDefault();
  stopInertia();
  const rect = getViewportRect(!wheelInteracting && viewportRectDirty);
  if (!rect || rect.width <= 0 || rect.height <= 0) return;
  if (!wheelInteracting) {
    wheelInteracting = true;
    syncInteractingClass();
  }
  const mx = e.clientX - rect.left;
  const my = e.clientY - rect.top;
  const next = Math.min(2.4, Math.max(0.35, cam.scale * (e.deltaY < 0 ? 1.1 : 0.9)));
  cam.x = mx - (mx - cam.x) * (next / cam.scale);
  cam.y = my - (my - cam.y) * (next / cam.scale);
  cam.scale = next;
  applyGestureTransform();
  clearTimeout(wheelCommitTimer);
  wheelCommitTimer = setTimeout(() => {
    wheelCommitTimer = 0;
    wheelInteracting = false;
    syncInteractingClass();
    applyTransform();
  }, 55);
}

function onTouchMove(e) {
  if (activePointers.size > 0 || e.touches.length >= 2) e.preventDefault();
}

function onGestureStart(e) {
  e.preventDefault();
}

function onVisibilityChange() {
  pageHidden.value = Boolean(document.hidden);
}

function onKeydown(e) {
  if (!props.active || e.defaultPrevented) return;
  if (e.key === "Escape" && focusedChainId.value && !renameModal.value) {
    const target = e.target instanceof Element ? e.target : document.activeElement;
    if (target instanceof Element && target.closest("input, textarea, select, [contenteditable]")) return;
    e.preventDefault();
    exitChainFocus();
  }
}

function resetActiveInteraction() {
  cancelSpaceRepaint();
  stopInertia();
  clearTimeout(wheelCommitTimer);
  wheelCommitTimer = 0;
  pointerInteracting = false;
  inertiaInteracting = false;
  wheelInteracting = false;
  syncInteractingClass();
  activePointers.clear();
  detachWindowPointerListeners();
  pinchStart = null;
  dragPointerId = null;
  dragMoved = false;
  viewportEl.value?.classList.remove("dragging");
  clearSvgHover();
}

function pause() {
  if (manualPaused.value) return;
  manualPaused.value = true;
  resetActiveInteraction();
  syncSvgAnimationPlayback();
}

function resume() {
  if (!manualPaused.value) return;
  manualPaused.value = false;
  syncSvgAnimationPlayback();
  if (props.active) {
    if (pendingRender) diffAndRender(pendingRefit);
    else repaintSpaceCanvas();
  }
}

defineExpose({ pause, resume });

// =========================================================================
// Reactive Watchers & Lifecycle
// =========================================================================
watch(animationsPaused, (paused) => {
  if (paused) cancelSpaceRepaint();
  syncSvgAnimationPlayback();
});

watch(
  [appearanceKey, () => props.focusedBotId, () => props.group?.id, () => props.loading],
  ([appearance, bot, groupId, loading], [prevAppearance, prevBot, prevGroupId]) => {
    const structuralChange =
      appearance !== prevAppearance ||
      groupId !== prevGroupId ||
      (!loading && (!hasPlayedReveal || !hasFittedOnce || hasDeferredInitialLoad));
    if (structuralChange) {
      diffAndRender(false);
    } else if (bot !== prevBot) {
      if (!props.active) {
        pendingFocusSync = true;
      } else if (!syncFocusedBot()) {
        diffAndRender(false);
      }
    }
  },
  { flush: "post" },
);

watch(
  [() => props.active, () => props.fullscreen],
  ([isActive, isFullscreen], [wasActive, wasFullscreen]) => {
    if (!isActive) {
      resetActiveInteraction();
      cancelSpaceRepaint();
      // Release offscreen space layers and canvas backing buffer while hidden (v-show) to save RAM/compositor cost;
      // ensureSpaceLayers + repaintSpaceCanvas rebuilds them automatically when returning to active.
      if (spaceLayers) {
        disposeSpaceLayers(spaceLayers);
        spaceLayers = null;
        lastSpaceSeed = NaN;
      }
      if (spaceCanvasEl.value) {
        spaceCanvasEl.value.width = 0;
        spaceCanvasEl.value.height = 0;
      }
      lastPaintedCam = null;
      return;
    }

    // Explicit fullscreen toggle while already active: resize canvas & refit immediately after DOM flush
    if (wasActive && isFullscreen !== wasFullscreen) {
      viewportRectDirty = true;
      lastCompensatedScale = NaN;
      lastPaintedCam = null;
      nextTick(() => {
        if (!props.active) return;
        const rect = measureViewportRect();
        if (rect && rect.width > 0 && rect.height > 0) {
          lastObservedSize = { width: rect.width, height: rect.height };
        }
        if (lastLayout) fitCamera(lastLayout);
        else repaintSpaceCanvas(true);
      });
      return;
    }

    // Returning from hidden/TaskDetail/TerritoryMap: preserve user's camera unless viewport genuinely shifted
    if (!wasActive) {
      offscreenPaused.value = false;
      viewportRectDirty = true;
      lastPaintedCam = null;
      nextTick(() => {
        if (!props.active) return;
        const gid = props.group?.id || "";
        ensureSpaceLayers(gid);
        const persisted = loadPersistedCells(gid);
        if (persisted.size) {
          let cellsChanged = persisted.size !== previousCells.size;
          if (!cellsChanged) {
            for (const [k, v] of persisted.entries()) {
              const cur = previousCells.get(k);
              if (!cur || cur.q !== v.q || cur.r !== v.r) {
                cellsChanged = true;
                break;
              }
            }
          }
          if (cellsChanged) {
            previousCells = persisted;
            lastLayout = null;
            lastTopologyKey = "";
            layoutPersisted = false;
            pendingRender = true;
          }
        }
        const rect = measureViewportRect();
        const needsRender = pendingRender || (!hasFittedOnce && provinces.value.length > 0);
        const sizeShifted =
          !!rect &&
          rect.width > 0 &&
          lastObservedSize.width > 0 &&
          (Math.abs(rect.width - lastObservedSize.width) > 24 || Math.abs(rect.height - lastObservedSize.height) > 160);
        const needsRefit = pendingRefit || sizeShifted;
        const needsFocus = pendingFocusSync;
        pendingRender = false;
        pendingRefit = false;
        pendingFocusSync = false;
        if (rect && rect.width > 0 && rect.height > 0) {
          lastObservedSize = { width: rect.width, height: rect.height };
        }
        if (needsRender) {
          diffAndRender(needsRefit);
        } else {
          if (needsFocus) syncFocusedBot();
          if (needsRefit && lastLayout) fitCamera(lastLayout);
          else applyTransform(true);
        }
        syncSvgAnimationPlayback();
      });
    }
  },
);

onMounted(() => {
  if (stageEl.value && typeof getComputedStyle === "function") {
    const cssBg = getComputedStyle(stageEl.value).getPropertyValue("--star-bg-void").trim();
    if (cssBg) cachedBgVoid = cssBg;
  }
  ensureSpaceLayers(props.group?.id);

  const vp = viewportEl.value;
  if (vp) {
    vp.addEventListener("pointerdown", onPointerDown);
    vp.addEventListener("wheel", onWheel, { passive: false });
    vp.addEventListener("touchmove", onTouchMove, { passive: false });
    vp.addEventListener("gesturestart", onGestureStart, { passive: false });
  }
  const svg = svgEl.value;
  if (svg) {
    svg.addEventListener("click", onSvgClick);
    svg.addEventListener("mouseover", onSvgMouseOver);
    svg.addEventListener("mousemove", onSvgMouseMove);
    svg.addEventListener("mouseleave", onSvgMouseLeave);
  }
  window.addEventListener("resize", markViewportRectDirty, { passive: true });
  window.addEventListener("keydown", onKeydown);
  document.addEventListener("visibilitychange", onVisibilityChange);
  if (stageEl.value && typeof IntersectionObserver !== "undefined") {
    intersectionObserver = new IntersectionObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (!entry) return;
      offscreenPaused.value = props.active ? !entry.isIntersecting : false;
    });
    intersectionObserver.observe(stageEl.value);
  }

  if (vp && typeof ResizeObserver !== "undefined") {
    resizeObserver = new ResizeObserver((entries) => {
      const { width, height } = entries[0]?.contentRect || {};
      if (!width || !height) {
        viewportRectDirty = true;
        return;
      }
      measureViewportRect();
      const widthChanged = Math.abs(width - lastObservedSize.width) > 24;
      const majorHeightChanged =
        Math.abs(height - lastObservedSize.height) > 160 && performance.now() - lastTouchAt > 1000;
      if (!props.active) {
        if (widthChanged || majorHeightChanged) pendingRefit = true;
        return;
      }
      if (widthChanged || majorHeightChanged) {
        lastObservedSize = { width, height };
        lastCompensatedScale = NaN;
        lastPaintedCam = null;
        if (lastLayout) fitCamera(lastLayout);
        else repaintSpaceCanvas(true);
      } else {
        lastPaintedCam = null;
        repaintSpaceCanvas(true);
      }
    });
    resizeObserver.observe(vp);
  }

  if (props.active) {
    const rect = measureViewportRect();
    if (rect) lastObservedSize = { width: rect.width, height: rect.height };
    diffAndRender(true);
  } else {
    pendingRender = true;
    pendingRefit = true;
  }
});

onBeforeUnmount(() => {
  clearTimeout(noteTimer);
  clearTimeout(revealTimer);
  clearTimeout(wheelCommitTimer);
  cancelSpaceRepaint();
  if (tooltipRaf) cancelAnimationFrame(tooltipRaf);
  stopInertia();

  const vp = viewportEl.value;
  if (vp) {
    vp.removeEventListener("pointerdown", onPointerDown);
    vp.removeEventListener("wheel", onWheel);
    vp.removeEventListener("touchmove", onTouchMove);
    vp.removeEventListener("gesturestart", onGestureStart);
  }
  const svg = svgEl.value;
  if (svg) {
    svg.removeEventListener("click", onSvgClick);
    svg.removeEventListener("mouseover", onSvgMouseOver);
    svg.removeEventListener("mousemove", onSvgMouseMove);
    svg.removeEventListener("mouseleave", onSvgMouseLeave);
  }
  detachWindowPointerListeners();
  window.removeEventListener("resize", markViewportRectDirty);
  window.removeEventListener("keydown", onKeydown);
  document.removeEventListener("visibilitychange", onVisibilityChange);

  intersectionObserver?.disconnect();
  intersectionObserver = null;
  resizeObserver?.disconnect();
  resizeObserver = null;
  disposeSpaceLayers(spaceLayers);
  spaceLayers = null;
  lastSpaceSeed = NaN;
});
</script>

<template>
  <div
    ref="stageEl"
    class="star-stage"
    :class="{ 'is-paused': animationsPaused }"
    data-map-mode="dark"
    :data-zoom-lod="zoomLod"
    :data-star-lod="starLod"
    :data-show-routes="lodVisibility.showRoutes ? '1' : '0'"
    :data-grid="showGrid ? '' : undefined"
  >
    <!-- Pre-rendered Parallax Starfield & Spiral Nebula Canvas -->
    <canvas ref="spaceCanvasEl" class="star-space-canvas" aria-hidden="true"></canvas>

    <!-- Minimal Floating HUD (Excludes prototype topbar & bottom command-dock) -->
    <div class="star-hud-chrome">
      <div class="star-hud-row">
        <div class="star-hud-left">
          <div v-if="stats.all" class="star-filter-strip" role="tablist" aria-label="星系状态筛选">
            <button type="button" role="tab" class="star-filter-btn" :class="{ active: activeFilter === 'all' }" :aria-selected="activeFilter === 'all'" @click="setFilter('all')">
              全星域 <span class="cnt">{{ stats.all }}</span>
            </button>
            <button type="button" role="tab" class="star-filter-btn" :class="{ active: activeFilter === 'active' }" :aria-selected="activeFilter === 'active'" @click="setFilter('active')">
              <i class="star-dot info"></i>进行中 <span class="cnt">{{ stats.active }}</span>
            </button>
            <button type="button" role="tab" class="star-filter-btn" :class="{ active: activeFilter === 'attention' }" :aria-selected="activeFilter === 'attention'" @click="setFilter('attention')">
              <i class="star-dot warn"></i>待处理 <span class="cnt">{{ stats.attention }}</span>
            </button>
            <button type="button" role="tab" class="star-filter-btn" :class="{ active: activeFilter === 'waiting' }" :aria-selected="activeFilter === 'waiting'" @click="setFilter('waiting')">
              <i class="star-dot muted"></i>等待中 <span class="cnt">{{ stats.waiting }}</span>
            </button>
            <button type="button" role="tab" class="star-filter-btn" :class="{ active: activeFilter === 'ended' }" :aria-selected="activeFilter === 'ended'" @click="setFilter('ended')">
              <i class="star-dot ok"></i>已结束 <span class="cnt">{{ stats.ended }}</span>
            </button>
          </div>
        </div>

        <div class="star-hud-actions">
          <button type="button" class="star-hud-btn" title="搜索任务与内容 (Ctrl+K)" aria-label="搜索任务" @click="emit('open-search')">
            <Icon name="search" :size="13" />
            <span class="btn-label">搜索</span>
            <kbd class="shortcut-kbd">Ctrl K</kbd>
          </button>
          <button
            type="button"
            class="star-hud-btn primary-toggle"
            :class="{ active: fullscreen }"
            :title="fullscreen ? '展开群聊窗口' : '收起群聊，全屏显示星空图'"
            :aria-pressed="fullscreen"
            @click="toggleFullscreen"
          >
            <Icon :name="fullscreen ? 'panel' : 'maximize'" :size="13" />
            <span>{{ fullscreen ? "显示群聊" : "全屏显示" }}</span>
          </button>
          <button type="button" class="star-hud-btn" title="收起工作面板" aria-label="收起工作面板" @click="emit('close')">
            <Icon name="close" :size="14" />
          </button>
        </div>
      </div>

      <!-- Urgent Distress Signals Outliner (待我处理) -->
      <div v-if="beaconTasks.length" class="star-outliner">
        <div class="star-outliner-head">ALERTS / 待决信号</div>
        <div v-for="item in visibleBeacons" :key="item.task.id" class="star-alert">
          <span class="star-alert-icon">!</span>
          <div class="star-alert-body">
            <div class="star-alert-kicker">{{ item.task.starName }} · {{ item.prov?.name }} · {{ taskLabel(item.task.status) }}</div>
            <div class="star-alert-title">{{ item.task.fullTitle }}</div>
            <div class="star-alert-desc">{{ item.task.intel }}</div>
          </div>
          <div class="star-alert-actions">
            <button type="button" class="star-mini-btn" @click="flyToTask(item.task.id)">定位</button>
            <button type="button" class="star-mini-btn primary" @click="openTask(item.task)">查看</button>
          </div>
        </div>
        <button v-if="beaconTasks.length > 3" type="button" class="star-hud-btn star-beacon-more" @click="beaconsExpanded = !beaconsExpanded">
          {{ beaconsExpanded ? "收起多余信号" : `还有 ${beaconTasks.length - 3} 个待决信号` }}
        </button>
      </div>
    </div>

    <!-- Focused Chain Banner -->
    <div v-if="focusedChainId" class="star-route-banner">
      <span>航道聚焦：{{ focusedChainMeta?.title || focusedChainName }}</span>
      <button
        v-if="focusedChainMeta?.controllableTask && renameChain"
        type="button"
        class="star-route-rename-btn"
        @click="openRenameChainModal(focusedChainId)"
      >
        调整需求名
      </button>
      <button type="button" @click="exitChainFocus">显示全星域</button>
    </div>

    <!-- Inline Rename Chain Unified Name Card (matches GroupWork Escape guard class .rename-chain-card) -->
    <form v-if="renameModal" class="rename-chain-card star-rename-card" @submit.prevent="submitRenameChain" @keydown.esc.prevent.stop="closeRenameChainModal">
      <div class="rename-head">
        <strong>调整星区统一需求名</strong>
        <button type="button" class="rename-close" aria-label="关闭" @click="closeRenameChainModal">×</button>
      </div>
      <p class="rename-hint">保存后将整体同步到该任务链的全部 {{ renameModal.count }} 个任务。</p>
      <div class="rename-row">
        <input
          ref="renameInputEl"
          v-model="renameModal.draft"
          type="text"
          maxlength="80"
          placeholder="输入简洁明确的需求名称（1–80 字）"
          :disabled="renameModal.saving"
          @keydown.esc.prevent="closeRenameChainModal"
        />
        <button type="submit" class="star-mini-btn primary" :disabled="renameModal.saving">{{ renameModal.saving ? "保存中…" : "保存" }}</button>
      </div>
      <p v-if="renameModal.error" class="rename-error" role="alert">{{ renameModal.error }}</p>
    </form>

    <!-- Main Interactive SVG Viewport (Overscanned GPU Pan Layer) -->
    <div ref="viewportEl" class="star-viewport">
      <div ref="panLayerEl" class="star-pan-layer">
        <svg ref="svgEl" class="star-world-svg" xmlns="http://www.w3.org/2000/svg"></svg>
      </div>
      <div v-if="loading && !provinces.length" class="star-empty">
        <span class="spinner" aria-hidden="true"></span>
        <span>正在测绘星域航图…</span>
      </div>
      <div v-else-if="!provinces.length" class="star-empty">
        <strong>星域尚无驻守成员</strong>
        <p>请在右上角「群成员与公告」中邀请热心市民加入，每位成员将在此建立母星并开辟星系航道。</p>
      </div>
    </div>

    <!-- Hover Intel Tooltip (Container-Relative, Escaped Declarative DOM) -->
    <div ref="tooltipEl" class="intel-tooltip star-intel-tooltip" :class="{ show: tooltip.show }">
      <div class="tt-head">
        <span class="tt-prov">{{ tooltip.prov }}</span>
        <span class="tt-state" :class="tooltip.stateKind">{{ tooltip.stateText }}</span>
      </div>
      <div class="tt-title">{{ tooltip.title }}</div>
      <div class="tt-intel">{{ tooltip.intel }}</div>
      <div class="tt-foot">
        <span>{{ tooltip.meta }}</span>
        <span class="tt-hint">{{ tooltip.hint }}</span>
      </div>
    </div>

    <!-- Bottom-Right Zoom, Grid & Legend Controls -->
    <div class="star-map-controls">
      <div class="star-zoom-box">
        <button type="button" title="放大" aria-label="放大" @click="zoomBy(1.16)">+</button>
        <button type="button" title="缩小" aria-label="缩小" @click="zoomBy(0.86)">−</button>
        <button type="button" title="重置视角" aria-label="重置视角" @click="resetFit">1:1</button>
        <button
          type="button"
          class="lod-toggle-btn"
          :class="{ active: zoomLod === 'overview' }"
          :title="zoomLod === 'overview' ? '当前：星区全览（点击放大查看星系明细）' : '当前：星系明细（点击缩小查看星区全览）'"
          @click="toggleZoomLod"
        >
          {{ zoomLod === "overview" ? "全览" : "明细" }}
        </button>
        <button
          type="button"
          class="grid-toggle-btn"
          :class="{ active: showGrid }"
          :aria-pressed="showGrid"
          title="切换战术坐标网格"
          aria-label="切换战术网格"
          @click="showGrid = !showGrid"
        >
          网格
        </button>
      </div>
      <div class="star-legend-card">
        <span v-if="statusNote" class="star-legend-item status-note" role="status">{{ statusNote }}</span>
        <span v-else-if="!stats.all && provinces.length" class="star-legend-item">点击母星发号施令 · 新任务自动开拓星系</span>
        <span class="star-legend-item"><i class="lg-line"></i>帝国疆域</span>
        <span class="star-legend-item"><i class="lg-line thin"></i>超空间航道</span>
        <span class="star-legend-item"><i class="lg-line dash"></i>跨星域委派</span>
        <span class="star-legend-item"><i class="star-dot info"></i>进攻中</span>
        <span class="star-legend-item"><i class="star-dot warn"></i>待处理</span>
        <button v-if="totalEndedHidden" type="button" class="star-legend-link" @click="emit('open-search')">
          另有 {{ totalEndedHidden }} 星系已归档
        </button>
      </div>
    </div>

    <!-- Accessible Hidden Index for Keyboard / Automated E2E Testing -->
    <div class="sr-map-index" aria-label="星空图星系索引">
      <button v-for="p in provinces" :key="'star-cap-' + p.id" type="button" :data-bot-id="p.id" @click="selectBot(p.id)">
        {{ p.name }} 母星
      </button>
      <button v-for="t in flatTasks" :key="'star-task-' + t.id" type="button" :data-task-id="t.id" @click="openTask(t)">
        {{ t.fullTitle }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.star-stage {
  --star-bg-void: #03060c;
  --star-hud-bg: rgba(9, 17, 29, 0.84);
  --star-hud-solid: #0a1320;
  --star-hud-border: rgba(120, 170, 220, 0.28);
  --star-hud-border-2: rgba(120, 190, 255, 0.54);
  --star-hud-hover: rgba(120, 190, 255, 0.14);
  --star-text: #e8f1fb;
  --star-text-2: #a9bfd6;
  --star-muted: #7690ad;
  --star-shadow: 0 12px 32px rgba(0, 0, 0, 0.58);
  --star-accent: #5ce1e6;
  --star-accent-2: #3b82f6;
  --star-warn: #ffb347;
  --star-warn-soft: rgba(255, 179, 71, 0.14);
  --star-warn-border: rgba(255, 179, 71, 0.58);
  --star-ok: #3fe0a8;
  --star-ok-soft: rgba(63, 224, 168, 0.14);
  --star-relay: #f472b6;
  --star-lane: rgba(140, 185, 235, 0.18);

  /* Isolate dark-only Stellaris canvas & controls from Vega's global light-theme tokens */
  color-scheme: dark;
  --bg: #03060c;
  --surface: #0a1320;
  --surface-2: #0f1b2e;
  --surface-3: #16253d;
  --border: rgba(120, 170, 220, 0.24);
  --border-strong: rgba(120, 170, 220, 0.36);
  --text: #e8f1fb;
  --text-2: #a9bfd6;
  --muted: #7690ad;
  --faint: #57708d;
  --accent: #5ce1e6;
  --accent-ring: rgba(92, 225, 230, 0.28);
  --btn-bg: var(--star-hud-solid);
  --btn-border: var(--star-hud-border);
  --btn-color: var(--star-text-2);
  --btn-hover-bg: var(--star-hud-hover);
  --btn-hover-border: var(--star-hud-border-2);
  --btn-active-bg: rgba(92, 225, 230, 0.2);
  --input-bg: #060d18;
  --input-border: var(--star-hud-border);
  --input-hover-border: var(--star-hud-border-2);
  --input-focus-border: var(--star-accent);
  --input-disabled-bg: #0b1424;

  position: relative;
  flex: 1;
  min-width: 0;
  min-height: 0;
  width: 100%;
  height: 100%;
  overflow: hidden;
  overscroll-behavior: none;
  touch-action: none;
  container-type: inline-size;
  color: var(--star-text);
  background: var(--star-bg-void);
}

.star-space-canvas {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  display: block;
  pointer-events: none;
  transform: translateZ(0);
  contain: strict;
}

.star-viewport {
  position: absolute;
  inset: 0;
  overflow: hidden;
  cursor: grab;
  user-select: none;
  -webkit-user-select: none;
  -webkit-touch-callout: none;
  touch-action: none;
  overscroll-behavior: none;
  contain: layout style paint;
}
.star-viewport.dragging {
  cursor: grabbing;
}
.star-pan-layer {
  position: absolute;
  inset: -260px;
  transform-origin: 0 0;
  will-change: transform;
  contain: layout style;
}
.star-world-svg {
  width: 100%;
  height: 100%;
  display: block;
  touch-action: none;
}

.star-empty {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 24px;
  text-align: center;
  color: var(--star-text);
  pointer-events: none;
}
.star-empty p {
  max-width: 340px;
  margin: 0;
  color: var(--star-text-2);
  font-size: 12.5px;
  line-height: 1.6;
}
.star-empty .spinner {
  border-color: rgba(120, 170, 220, 0.28);
  border-top-color: var(--star-accent);
}

/* ── Minimal Floating HUD ───────────────────────────────────────────────── */
.star-hud-chrome {
  position: absolute;
  top: 10px;
  left: 12px;
  right: 12px;
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 8px;
  pointer-events: none;
  z-index: 20;
  contain: layout style;
}
.star-hud-row {
  width: 100%;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  pointer-events: none;
}
.star-hud-left {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1 1 auto;
  pointer-events: auto;
}
.star-hud-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  flex: none;
  flex-wrap: nowrap;
  pointer-events: auto;
}

.star-filter-strip {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  border: 1px solid var(--star-hud-border);
  background: var(--star-hud-bg);
  backdrop-filter: blur(12px);
  box-shadow: var(--star-shadow);
  clip-path: polygon(8px 0, 100% 0, 100% calc(100% - 8px), calc(100% - 8px) 100%, 0 100%, 0 8px);
}
.star-filter-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  min-height: 26px;
  padding: 0 9px;
  border: 0;
  border-radius: 3px;
  background: transparent;
  color: var(--star-text-2);
  font-size: 11.5px;
  font-weight: 600;
  white-space: nowrap;
}
.star-filter-btn:hover {
  background: var(--star-hud-hover);
  color: var(--star-text);
}
.star-filter-btn.active {
  background: linear-gradient(135deg, var(--star-accent), var(--star-accent-2));
  color: #04121a;
}
.star-filter-btn .cnt {
  font-family: var(--mono);
  font-size: 10.5px;
  opacity: 0.85;
  font-variant-numeric: tabular-nums;
}

.star-dot {
  width: 6.5px;
  height: 6.5px;
  border-radius: 50%;
  flex: none;
  display: inline-block;
}
.star-dot.warn {
  background: var(--star-warn);
  box-shadow: 0 0 8px var(--star-warn);
}
.star-dot.info {
  background: var(--star-accent);
  box-shadow: 0 0 8px var(--star-accent);
}
.star-dot.ok {
  background: var(--star-ok);
  box-shadow: 0 0 8px var(--star-ok);
}
.star-dot.muted {
  background: var(--star-muted);
}

.star-hud-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 30px;
  min-height: 30px;
  padding: 0 9px;
  border: 1px solid var(--star-hud-border);
  border-radius: 5px;
  background: var(--star-hud-bg);
  backdrop-filter: blur(10px);
  color: var(--star-text-2);
  font-size: 11.5px;
  font-weight: 600;
  box-shadow: var(--star-shadow);
  white-space: nowrap;
}
.star-hud-btn:hover {
  color: var(--star-text);
  border-color: var(--star-hud-border-2);
  background: var(--star-hud-solid);
}
.star-hud-btn.primary-toggle.active {
  background: linear-gradient(135deg, var(--star-accent), var(--star-accent-2));
  border-color: var(--star-accent);
  color: #04121a;
}
.shortcut-kbd {
  padding: 1px 4px;
  border: 1px solid var(--star-hud-border);
  border-radius: 3px;
  background: rgba(255, 255, 255, 0.05);
  color: var(--star-muted);
  font-size: 9.5px;
  line-height: 1.2;
}

/* ── Outliner Alerts (待决信号) ─────────────────────────────────────────── */
.star-outliner {
  display: flex;
  flex-direction: column;
  gap: 6px;
  width: min(304px, 100%);
  pointer-events: auto;
}
.star-outliner-head {
  font-family: var(--mono);
  font-size: 9.5px;
  letter-spacing: 0.16em;
  color: var(--star-muted);
  padding-left: 2px;
  text-shadow: 0 1px 6px #000;
}
.star-alert {
  position: relative;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 10px 7px 12px;
  border: 1px solid var(--star-warn-border);
  background: var(--star-hud-bg);
  backdrop-filter: blur(12px);
  box-shadow: var(--star-shadow);
  clip-path: polygon(0 0, calc(100% - 9px) 0, 100% 9px, 100% 100%, 9px 100%, 0 calc(100% - 9px));
}
.star-alert::before {
  content: "";
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 3px;
  background: var(--star-warn);
  box-shadow: 0 0 10px var(--star-warn);
}
.star-alert-icon {
  position: relative;
  width: 24px;
  height: 24px;
  flex: none;
  display: grid;
  place-items: center;
  border: 1px solid var(--star-warn);
  color: var(--star-warn);
  background: var(--star-warn-soft);
  font-size: 12px;
  font-weight: 800;
  clip-path: polygon(50% 0, 100% 50%, 50% 100%, 0 50%);
}
.star-alert-body {
  min-width: 0;
  flex: 1;
}
.star-alert-kicker {
  font-family: var(--mono);
  font-size: 9.5px;
  color: var(--star-warn);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.star-alert-title {
  font-size: 11.5px;
  font-weight: 700;
  color: var(--star-text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.star-alert-desc {
  font-size: 10.5px;
  color: var(--star-text-2);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.star-alert-actions {
  display: flex;
  flex-direction: column;
  gap: 3px;
  flex: none;
}
.star-mini-btn {
  height: 22px;
  min-height: 22px;
  padding: 0 8px;
  border: 1px solid var(--star-hud-border);
  border-radius: 3px;
  background: var(--star-hud-solid);
  color: var(--star-text-2);
  font-size: 10.5px;
  font-weight: 700;
  white-space: nowrap;
}
.star-mini-btn:hover {
  border-color: var(--star-accent);
  color: var(--star-accent);
}
.star-mini-btn.primary {
  background: var(--star-warn);
  border-color: var(--star-warn);
  color: #1a1005;
}
.star-beacon-more {
  align-self: flex-start;
  height: 25px;
  min-height: 25px;
  font-size: 11px;
}

/* ── Route Focus Banner & Rename Card ───────────────────────────────────── */
.star-route-banner {
  position: absolute;
  top: 52px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 23;
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 5px 14px;
  border: 1px solid var(--star-accent);
  background: var(--star-hud-bg);
  backdrop-filter: blur(12px);
  box-shadow: var(--star-shadow), 0 0 20px rgba(92, 225, 230, 0.18);
  font-size: 11.5px;
  font-weight: 600;
  clip-path: polygon(9px 0, calc(100% - 9px) 0, 100% 50%, calc(100% - 9px) 100%, 9px 100%, 0 50%);
}
.star-route-banner button {
  height: 22px;
  min-height: 22px;
  padding: 0 9px;
  border: 0;
  border-radius: 3px;
  background: var(--star-accent);
  color: #04121a;
  font-size: 10.5px;
  font-weight: 700;
}
.star-route-banner button.star-route-rename-btn {
  background: var(--star-hud-solid);
  color: var(--star-text);
  border: 1px solid var(--star-hud-border);
}
.star-route-banner button.star-route-rename-btn:hover {
  border-color: var(--star-accent);
  color: var(--star-accent);
}

.star-rename-card {
  position: absolute;
  top: 58px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 35;
  display: flex;
  flex-direction: column;
  gap: 6px;
  width: min(390px, calc(100% - 28px));
  padding: 11px 13px;
  border: 1px solid var(--star-hud-border-2);
  border-radius: 6px;
  background: var(--star-hud-solid);
  box-shadow: var(--star-shadow);
  pointer-events: auto;
}
.rename-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12.5px;
  color: var(--star-text);
}
.rename-close {
  width: 22px;
  height: 22px;
  min-height: 22px;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--star-muted);
  font-size: 16px;
  line-height: 1;
}
.rename-close:hover {
  color: var(--star-text);
}
.rename-hint {
  margin: 0;
  font-size: 11px;
  color: var(--star-muted);
  line-height: 1.45;
}
.rename-row {
  display: flex;
  align-items: center;
  gap: 6px;
}
.rename-row input {
  flex: 1;
  min-width: 0;
  height: 30px;
  padding: 0 9px;
  border: 1px solid var(--star-hud-border);
  border-radius: 4px;
  background: #060d18;
  color: var(--star-text);
  font-size: 12px;
  transition: none;
}
.rename-row input::placeholder {
  color: var(--star-muted);
}
.rename-row input:focus {
  outline: none;
  border-color: var(--star-accent);
  box-shadow: 0 0 0 2px rgba(92, 225, 230, 0.26);
}
.rename-error {
  margin: 0;
  font-size: 11px;
  color: #f87171;
}

/* ── Hover Intel Tooltip ────────────────────────────────────────────────── */
.star-intel-tooltip {
  position: absolute;
  top: 0;
  left: 0;
  pointer-events: none;
  width: 286px;
  padding: 11px 13px;
  z-index: 30;
  border: 1px solid var(--star-hud-border-2);
  background: var(--star-hud-solid);
  box-shadow: var(--star-shadow);
  opacity: 0;
  will-change: transform, opacity;
  transition: opacity 0.12s;
  clip-path: polygon(0 0, calc(100% - 11px) 0, 100% 11px, 100% 100%, 11px 100%, 0 calc(100% - 11px));
}
.star-intel-tooltip.show {
  opacity: 1;
}
.tt-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  margin-bottom: 4px;
}
.tt-prov {
  font-family: var(--mono);
  font-size: 10px;
  letter-spacing: 0.04em;
  color: var(--star-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tt-state {
  padding: 1px 7px;
  font-size: 10px;
  font-weight: 700;
  border: 1px solid transparent;
  flex: none;
}
.tt-state.beacon {
  background: var(--star-warn-soft);
  color: var(--star-warn);
  border-color: var(--star-warn-border);
}
.tt-state.marching {
  background: rgba(92, 225, 230, 0.14);
  color: var(--star-accent);
  border-color: rgba(92, 225, 230, 0.4);
}
.tt-state.captured {
  background: var(--star-ok-soft);
  color: var(--star-ok);
  border-color: rgba(63, 224, 168, 0.4);
}
.tt-state.failed {
  background: rgba(239, 68, 68, 0.18);
  color: #fca5a5;
  border-color: rgba(239, 68, 68, 0.45);
}
.tt-state.camped,
.tt-state.stopped,
.tt-state.cancelled,
.tt-state.sealed {
  background: var(--star-hud-hover);
  color: var(--star-text-2);
}
.tt-title {
  font-size: 12.5px;
  font-weight: 700;
  margin-bottom: 4px;
  line-height: 1.35;
  color: var(--star-text);
}
.tt-intel {
  font-size: 11px;
  color: var(--star-text-2);
  line-height: 1.5;
  margin-bottom: 7px;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.tt-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-family: var(--mono);
  font-size: 10px;
  color: var(--star-muted);
}
.tt-hint {
  color: var(--star-accent);
  font-weight: 700;
  flex: none;
}

/* ── Bottom-Right Map Controls & Legend ─────────────────────────────────── */
.star-map-controls {
  position: absolute;
  right: 12px;
  bottom: 12px;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 6px;
  z-index: 18;
  pointer-events: none;
  contain: layout style;
}
.star-zoom-box {
  pointer-events: auto;
  display: flex;
  flex-direction: column;
  border: 1px solid var(--star-hud-border);
  border-radius: 5px;
  overflow: hidden;
  background: var(--star-hud-bg);
  backdrop-filter: blur(10px);
  box-shadow: var(--star-shadow);
}
.star-zoom-box button {
  width: 34px;
  height: 30px;
  min-height: 30px;
  padding: 0;
  border: 0;
  border-radius: 0;
  border-bottom: 1px solid var(--star-hud-border);
  background: transparent;
  color: var(--star-text-2);
  font-size: 14px;
  font-weight: 700;
}
.star-zoom-box button:last-child {
  border-bottom: 0;
}
.star-zoom-box button:hover {
  background: var(--star-hud-hover);
  color: var(--star-accent);
}
.star-zoom-box button.lod-toggle-btn,
.star-zoom-box button.grid-toggle-btn {
  font-size: 10px;
}
.star-zoom-box button.lod-toggle-btn {
  color: var(--star-accent);
}
.star-zoom-box button.lod-toggle-btn.active,
.star-zoom-box button.grid-toggle-btn.active {
  background: rgba(92, 225, 230, 0.18);
  color: var(--star-accent);
}

.star-legend-card {
  pointer-events: auto;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 9px;
  padding: 5px 10px;
  border: 1px solid var(--star-hud-border);
  border-radius: 5px;
  background: var(--star-hud-bg);
  backdrop-filter: blur(10px);
  box-shadow: var(--star-shadow);
  font-size: 10.5px;
  color: var(--star-text-2);
  max-width: calc(100cqi - 24px);
}
.star-legend-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  white-space: nowrap;
}
.star-legend-item.status-note {
  color: var(--star-accent);
  font-weight: 700;
}
.lg-line {
  width: 16px;
  height: 0;
  border-top: 2px solid var(--star-accent);
  flex: none;
}
.lg-line.thin {
  border-top-width: 1px;
  border-color: var(--star-text-2);
}
.lg-line.dash {
  border-top-style: dashed;
  border-color: var(--star-relay);
}
.star-legend-link {
  height: auto;
  min-height: 0;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--star-accent);
  font-size: 10.5px;
  font-weight: 600;
  text-decoration: underline;
}

/* Visually hidden accessible index */
.sr-map-index {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

/* ── Scoped SVG Star Map Layers ─────────────────────────────────────────── */
.star-stage :deep(.tac-grid) {
  pointer-events: none;
}
.star-stage:not([data-grid]) :deep(.tac-grid) {
  display: none;
}

.star-stage :deep(.cell-fog) {
  fill: rgba(120, 170, 220, 0.018);
  stroke: rgba(120, 170, 220, 0.085);
  stroke-width: 0.8;
  stroke-dasharray: 2 7;
  stroke-linejoin: round;
  pointer-events: none;
}

.star-stage :deep(.star-cell) {
  cursor: pointer;
  transition: fill-opacity 0.16s, opacity 0.2s;
}
.star-stage :deep(.star-cell:hover),
.star-stage :deep(.star-cell.is-hovered),
.star-stage :deep(.star-cell.is-chain-hovered) {
  fill-opacity: 0.36;
}
.star-stage :deep(.star-cell.dimmed) {
  opacity: 0.16;
}
.star-stage :deep(.star-cell.is-dormant) {
  opacity: 0.56;
}

.star-stage :deep(.jun-ribbon) {
  fill: none;
  stroke-width: 12;
  stroke-linejoin: round;
  stroke-linecap: round;
  opacity: 0.3;
  pointer-events: none;
}
.star-stage :deep(.empire-ribbon) {
  fill: none;
  stroke-width: 28;
  stroke-linejoin: round;
  stroke-linecap: round;
  opacity: 0.24;
  pointer-events: none;
}

.star-stage :deep(.star-lane) {
  fill: none;
  stroke: var(--star-lane);
  stroke-width: 1;
  pointer-events: none;
}
.star-stage :deep(.star-lane.fog) {
  stroke-dasharray: 2 6;
}

.star-stage :deep(.star-jun-border) {
  fill: none;
  stroke-width: 1.2;
  stroke-linejoin: round;
  stroke-linecap: round;
  stroke-dasharray: 5 4;
  pointer-events: none;
}
.star-stage :deep(.star-empire-glow) {
  fill: none;
  stroke-linejoin: round;
  stroke-linecap: round;
  pointer-events: none;
}
.star-stage :deep(.star-empire-glow-outer) {
  stroke-width: 14;
  opacity: 0.1;
}
.star-stage :deep(.star-empire-glow-mid) {
  stroke-width: 8.5;
  opacity: 0.2;
}
.star-stage :deep(.star-empire-glow-inner) {
  stroke-width: 4.5;
  opacity: 0.34;
}
.star-stage :deep(.star-empire-core) {
  fill: none;
  stroke-linejoin: round;
  stroke-linecap: round;
  pointer-events: none;
}
.star-stage :deep(.star-inter-dots) {
  fill: none;
  stroke: #ffffff;
  stroke-width: 1.3;
  stroke-dasharray: 3 6;
  stroke-linejoin: round;
  stroke-linecap: round;
  pointer-events: none;
  opacity: 0.72;
}

.star-stage :deep(.star-route-glow-group) {
  pointer-events: none;
}
.star-stage :deep(.star-route-glow) {
  fill: none;
  stroke-linecap: round;
  pointer-events: none;
}
.star-stage :deep(.star-route-glow-outer) {
  stroke-width: 9;
  opacity: 0.11;
}
.star-stage :deep(.star-route-glow-inner) {
  stroke-width: 4.8;
  opacity: 0.24;
}
.star-stage :deep(.star-route) {
  fill: none;
  stroke-width: 1.9;
  stroke-linecap: round;
  pointer-events: none;
}
.star-stage :deep(.star-route.retry) {
  stroke-dasharray: 4 4;
}
.star-stage :deep(.star-route-tag rect) {
  fill: rgba(6, 12, 22, 0.84);
}
.star-stage :deep(.star-route-tag.clickable) {
  cursor: pointer;
}
.star-stage :deep(.star-route-tag.clickable:hover) {
  opacity: 1 !important;
}

/* ── Group-Varied Background Constellations & Named Bright Stars (Subtle Backdrop) ── */
.star-stage :deep(.star-constellation-layer) {
  pointer-events: none;
}
.star-stage :deep(.constellation-line) {
  fill: none;
  stroke: rgba(154, 198, 248, 0.44);
  stroke-width: 0.9;
  stroke-dasharray: 3 3.5;
  stroke-linecap: round;
  pointer-events: none;
}
.star-stage :deep(.constellation-star-glow),
.star-stage :deep(.field-star-glow) {
  opacity: 0.36;
  pointer-events: none;
}
.star-stage :deep(.constellation-star-dot),
.star-stage :deep(.constellation-star-spark),
.star-stage :deep(.field-star-dot) {
  opacity: 0.62;
  pointer-events: none;
}
.star-stage :deep(.constellation-title) {
  fill: rgba(172, 210, 250, 0.82);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.18em;
  paint-order: stroke;
  stroke: #03060c;
  stroke-width: 2.6px;
  stroke-linejoin: round;
  pointer-events: none;
}
.star-stage :deep(.constellation-subtitle) {
  fill: rgba(132, 174, 224, 0.56);
  font-size: 6.8px;
  font-weight: 600;
  letter-spacing: 0.22em;
  paint-order: stroke;
  stroke: #03060c;
  stroke-width: 2px;
  stroke-linejoin: round;
  pointer-events: none;
}
.star-stage :deep(.constellation-star-name),
.star-stage :deep(.field-star-name) {
  fill: rgba(178, 214, 250, 0.78);
  font-size: 8.2px;
  font-weight: 600;
  letter-spacing: 0.08em;
  paint-order: stroke;
  stroke: #03060c;
  stroke-width: 2.2px;
  stroke-linejoin: round;
  pointer-events: none;
}

.star-stage :deep(.star-hit),
.star-stage :deep(.capital-star-hit),
.star-stage :deep(.empire-watermark),
.star-stage :deep(.star-jun-label) {
  cursor: pointer;
}
.star-stage[data-zoom-lod="overview"] :deep(.star-jun-label.is-chain),
.star-stage[data-zoom-lod="overview"] :deep(.star-cell.is-chain) {
  cursor: zoom-in;
}
.star-stage :deep(.star-hit.dimmed .star-beacon-pill) {
  display: none;
}
.star-stage[data-zoom-lod="detail"] :deep(.star-hit.is-dormant) {
  opacity: 0.72;
}
.star-stage :deep(.star-glyph) {
  transform-box: fill-box;
  transform-origin: center;
  transition: transform 0.16s ease, opacity 0.2s ease;
}
.star-stage :deep(.star-hit:hover .star-glyph),
.star-stage :deep(.star-hit.is-hovered .star-glyph),
.star-stage :deep(.capital-star-hit:hover .star-glyph),
.star-stage :deep(.capital-star-hit.is-hovered .star-glyph) {
  transform: scale(1.16);
}
.star-stage :deep(.star-map-text) {
  paint-order: stroke;
  stroke: #040810;
  stroke-width: 3.2px;
  stroke-linejoin: round;
}
.star-stage :deep(.star-jun-rename) {
  opacity: 0;
  transition: opacity 0.16s ease;
  cursor: pointer;
}
.star-stage :deep(.star-jun-label:hover .star-jun-rename),
.star-stage :deep(.star-jun-label.is-hovered .star-jun-rename) {
  opacity: 1;
}
.star-stage :deep(.star-jun-label:hover .jun-title-text),
.star-stage :deep(.star-jun-label.is-hovered .jun-title-text) {
  filter: brightness(1.1);
}

/* ── 3-Tier Paradox-Style Semantic Zoom LOD (macro / mid / micro) ────────── */
@media (prefers-reduced-motion: no-preference) {
  .star-stage :deep([data-layer="routes"]),
  .star-stage :deep([data-layer="hyperlanes"]),
  .star-stage :deep(.star-route),
  .star-stage :deep(.star-route-glow-group),
  .star-stage :deep(.star-fleet),
  .star-stage :deep(.star-route-tag),
  .star-stage :deep(.star-lane),
  .star-stage :deep(.star-fog-probe),
  .star-stage :deep(.star-hit),
  .star-stage :deep(.star-label-wrap),
  .star-stage :deep(.capital-plate-wrap),
  .star-stage :deep(.star-jun-label),
  .star-stage :deep(.empire-watermark),
  .star-stage :deep(.constellation-line),
  .star-stage :deep(.constellation-title),
  .star-stage :deep(.constellation-subtitle),
  .star-stage :deep(.constellation-star-name),
  .star-stage :deep(.field-star-name) {
    transition: opacity 0.2s ease, visibility 0s linear 0s;
  }
  .star-stage[data-zoom-lod="overview"] :deep([data-layer="routes"]),
  .star-stage[data-zoom-lod="overview"] :deep([data-layer="hyperlanes"]),
  .star-stage[data-zoom-lod="overview"] :deep(.star-route),
  .star-stage[data-zoom-lod="overview"] :deep(.star-route-glow-group),
  .star-stage[data-zoom-lod="overview"] :deep(.star-fleet),
  .star-stage[data-zoom-lod="overview"] :deep(.star-route-tag),
  .star-stage[data-zoom-lod="overview"] :deep(.star-lane),
  .star-stage[data-zoom-lod="overview"] :deep(.star-fog-probe),
  .star-stage[data-zoom-lod="overview"] :deep(.star-hit),
  .star-stage[data-zoom-lod="overview"] :deep(.star-label-wrap) {
    transition: opacity 0.2s ease, visibility 0s linear 0.2s;
  }
}

/* Overview LOD (macro & mid): cleanly hide ALL routes, glows, arrows, fleets, tags, hyperlanes, fog probes & individual task stars/badges */
.star-stage[data-zoom-lod="overview"] :deep([data-layer="routes"]),
.star-stage[data-zoom-lod="overview"] :deep(.star-route),
.star-stage[data-zoom-lod="overview"] :deep(.star-route-glow-group),
.star-stage[data-zoom-lod="overview"] :deep(.star-fleet),
.star-stage[data-zoom-lod="overview"] :deep(.star-route-tag),
.star-stage[data-zoom-lod="overview"] :deep([data-layer="hyperlanes"]),
.star-stage[data-zoom-lod="overview"] :deep(.star-lane),
.star-stage[data-zoom-lod="overview"] :deep(.star-fog-probe),
.star-stage[data-zoom-lod="overview"] :deep(.star-hit),
.star-stage[data-zoom-lod="overview"] :deep(.star-label-wrap) {
  opacity: 0 !important;
  visibility: hidden;
  pointer-events: none;
}

/* Macro LOD (zoomed far out): Empire watermarks, chain headers, compact capital nameplates & outer sky constellations frame the galaxy cleanly */
.star-stage[data-star-lod="macro"] :deep(.empire-watermark) {
  opacity: 1;
}
.star-stage[data-star-lod="macro"] :deep(.empire-watermark-title) {
  fill-opacity: 0.96;
}
.star-stage[data-star-lod="macro"] :deep(.star-jun-label.is-chain) {
  opacity: 0.94;
}
.star-stage[data-star-lod="macro"] :deep(.star-jun-label.is-single) {
  opacity: 0.42;
}
.star-stage[data-star-lod="macro"] :deep(.star-jun-label.is-single.is-urgent:not(.dimmed)) {
  opacity: 0.96;
}
.star-stage[data-star-lod="macro"] :deep(.capital-plate-wrap) {
  opacity: 0.94;
  pointer-events: auto;
}
.star-stage[data-star-lod="macro"] :deep(.capital-plate-bg-full),
.star-stage[data-star-lod="macro"] :deep(.capital-plate-sub) {
  display: none;
}
.star-stage[data-star-lod="macro"] :deep(.capital-star-hit .star-glyph) {
  opacity: 0.95;
}
.star-stage[data-star-lod="macro"] :deep(.constellation-line) {
  opacity: 0.48;
}
.star-stage[data-star-lod="macro"] :deep(.constellation-title) {
  opacity: 0.76;
}
.star-stage[data-star-lod="macro"] :deep(.constellation-subtitle) {
  opacity: 0.52;
}
.star-stage[data-star-lod="macro"] :deep(.constellation-star-name) {
  opacity: 0;
}
.star-stage[data-star-lod="macro"] :deep(.field-star-name) {
  opacity: 0;
}
.star-stage[data-star-lod="macro"] :deep(.field-star-name.is-bright) {
  opacity: 0.38;
}

/* Mid LOD (default overview): Clean wrapped sector titles inside polygons + crisp compact capital nameplates + empires + delicate background constellations */
.star-stage[data-star-lod="mid"] :deep(.empire-watermark) {
  opacity: 0.92;
}
.star-stage[data-star-lod="mid"] :deep(.star-jun-label) {
  opacity: 1;
}
.star-stage[data-star-lod="mid"] :deep(.capital-plate-wrap) {
  opacity: 0.98;
  pointer-events: auto;
}
.star-stage[data-star-lod="mid"] :deep(.capital-plate-bg-full),
.star-stage[data-star-lod="mid"] :deep(.capital-plate-sub) {
  display: none;
}
.star-stage[data-star-lod="mid"] :deep(.capital-star-hit .star-glyph) {
  opacity: 0.95;
}
.star-stage[data-star-lod="mid"] :deep(.constellation-line) {
  opacity: 0.4;
}
.star-stage[data-star-lod="mid"] :deep(.constellation-title) {
  opacity: 0.64;
}
.star-stage[data-star-lod="mid"] :deep(.constellation-subtitle) {
  opacity: 0.42;
}
.star-stage[data-star-lod="mid"] :deep(.constellation-star-name.is-primary) {
  opacity: 0.52;
}
.star-stage[data-star-lod="mid"] :deep(.constellation-star-name.is-secondary) {
  opacity: 0;
}
.star-stage[data-star-lod="mid"] :deep(.field-star-name) {
  opacity: 0.48;
}

/* Micro LOD (zoomed in / detail): Star systems, #seq badges, hyperlanes, routes, subtle route tags & full 2-line capital plates reveal cleanly */
.star-stage[data-star-lod="micro"] :deep(.star-jun-label) {
  opacity: 0 !important;
  visibility: hidden;
  pointer-events: none;
}
.star-stage[data-star-lod="micro"] :deep(.capital-plate-bg-compact) {
  display: none;
}
.star-stage[data-star-lod="micro"] :deep(.capital-plate-title) {
  font-size: 11.4px;
  transform: translateY(-1.2px);
}
.star-stage[data-star-lod="micro"] :deep(.capital-plate-wrap.is-above .capital-plate-inner) {
  transform: translateY(-7px);
}
.star-stage[data-star-lod="micro"] :deep([data-layer="routes"]),
.star-stage[data-star-lod="micro"] :deep([data-layer="hyperlanes"]),
.star-stage[data-star-lod="micro"] :deep(.star-route),
.star-stage[data-star-lod="micro"] :deep(.star-route-glow-group),
.star-stage[data-star-lod="micro"] :deep(.star-fleet),
.star-stage[data-star-lod="micro"] :deep(.star-lane),
.star-stage[data-star-lod="micro"] :deep(.star-fog-probe),
.star-stage[data-star-lod="micro"] :deep(.star-hit),
.star-stage[data-star-lod="micro"] :deep(.star-label-wrap),
.star-stage[data-star-lod="micro"] :deep(.capital-plate-wrap),
.star-stage[data-star-lod="micro"] :deep(.star-route-tag) {
  visibility: visible;
}
.star-stage[data-star-lod="micro"] :deep(.star-hit),
.star-stage[data-star-lod="micro"] :deep(.star-label-wrap),
.star-stage[data-star-lod="micro"] :deep(.capital-plate-wrap) {
  opacity: 1;
  pointer-events: auto;
}
.star-stage[data-star-lod="micro"] :deep(.star-route-tag) {
  opacity: 0.84;
  pointer-events: auto;
}
.star-stage[data-star-lod="micro"] :deep(.star-hit .star-glyph),
.star-stage[data-star-lod="micro"] :deep(.capital-star-hit .star-glyph) {
  opacity: 1;
}
.star-stage[data-star-lod="micro"] :deep(.empire-watermark) {
  opacity: 0.62;
}
.star-stage[data-star-lod="micro"] :deep(.constellation-line) {
  opacity: 0.26;
}
.star-stage[data-star-lod="micro"] :deep(.constellation-title) {
  opacity: 0.44;
}
.star-stage[data-star-lod="micro"] :deep(.constellation-subtitle) {
  opacity: 0.3;
}
.star-stage[data-star-lod="micro"] :deep(.constellation-star-name.is-primary) {
  opacity: 0.58;
}
.star-stage[data-star-lod="micro"] :deep(.constellation-star-name.is-secondary) {
  opacity: 0.44;
}
.star-stage[data-star-lod="micro"] :deep(.field-star-name) {
  opacity: 0.52;
}

/* Filter & chain-focus dimming (placed after LOD rules so dimmed states always stay legible without leaking in overview) */
.star-stage[data-zoom-lod="detail"] :deep(.star-hit.dimmed),
.star-stage :deep(.capital-star-hit.dimmed),
.star-stage[data-star-lod="macro"] :deep(.star-jun-label.dimmed),
.star-stage[data-star-lod="mid"] :deep(.star-jun-label.dimmed),
.star-stage[data-star-lod="micro"] :deep(.star-route-tag.dimmed) {
  opacity: 0.16;
}
.star-stage[data-zoom-lod="detail"] :deep(.star-route.dimmed),
.star-stage[data-zoom-lod="detail"] :deep(.star-lane.dimmed) {
  opacity: 0.14;
}

/* ── Animations (Always live during pan/zoom; paused ONLY when inactive or reduced-motion) ── */
@media (prefers-reduced-motion: no-preference) {
  .star-stage :deep(.star-route.active) {
    stroke-dasharray: 9 6;
    animation: sm-flow 1.3s steps(24, end) infinite;
  }
  .star-stage :deep(.star-route.active.attack) {
    stroke-width: 2.5;
    animation-duration: 1.15s;
  }
  .star-stage :deep(.star-marching-frontier) {
    animation: sm-frontier-march 1.4s steps(20, end) infinite;
  }
  .star-stage :deep(.star-route.relay) {
    stroke-dasharray: 7 5;
    stroke-width: 2.1;
    animation: sm-flow 1.7s steps(32, end) infinite;
  }
  .star-stage :deep(.star-pulse-ring) {
    transform-box: fill-box;
    transform-origin: center;
    animation: sm-ring 2.1s ease-out infinite;
  }
  .star-stage :deep(.star-orbit) {
    transform-box: fill-box;
    transform-origin: center;
    animation: sm-spin 11s linear infinite;
  }
  .star-stage :deep(.star-orbit.rev) {
    animation-duration: 17s;
    animation-direction: reverse;
  }
  .star-stage :deep(.star-shockwave) {
    transform-box: fill-box;
    transform-origin: center;
    animation: sm-shock 1.25s cubic-bezier(0.15, 0.8, 0.3, 1) forwards;
    pointer-events: none;
  }
  .star-stage :deep(.reveal .rv-cell) {
    animation: sm-rv-fade 0.8s ease-out backwards;
    animation-delay: var(--d, 0s);
  }
  .star-stage :deep(.reveal .rv-star) {
    animation: sm-rv-pop 0.55s cubic-bezier(0.2, 1.45, 0.4, 1) backwards;
    animation-delay: var(--d, 0s);
  }
  .star-stage :deep(.reveal .rv-lane) {
    stroke-dasharray: 1;
    stroke-dashoffset: 1;
    animation: sm-rv-draw 0.85s ease-out backwards;
    animation-delay: var(--d, 0s);
  }
  .star-stage :deep(.reveal .rv-soft) {
    animation: sm-rv-fade 0.75s ease-out backwards;
    animation-delay: var(--d, 0s);
  }
  .star-stage.is-paused :deep(*) {
    animation-play-state: paused !important;
  }
}

.star-stage.is-interacting .star-filter-strip,
.star-stage.is-interacting .star-hud-btn,
.star-stage.is-interacting .star-alert,
.star-stage.is-interacting .star-route-banner,
.star-stage.is-interacting .star-zoom-box,
.star-stage.is-interacting .star-legend-card {
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
  background: var(--star-hud-solid);
}

@keyframes sm-flow {
  from { stroke-dashoffset: 30; }
  to { stroke-dashoffset: 0; }
}
@keyframes sm-frontier-march {
  from { stroke-dashoffset: 24; }
  to { stroke-dashoffset: 0; }
}
@keyframes sm-ring {
  0% { transform: scale(0.7); opacity: 0.95; }
  100% { transform: scale(2.25); opacity: 0; }
}
@keyframes sm-spin {
  to { transform: rotate(360deg); }
}
@keyframes sm-shock {
  0% { transform: scale(0.2); opacity: 1; stroke-width: 7; }
  100% { transform: scale(1); opacity: 0; stroke-width: 0.6; }
}
@keyframes sm-rv-fade {
  from { opacity: 0; }
}
@keyframes sm-rv-pop {
  from { opacity: 0; transform: scale(0.15); }
}
@keyframes sm-rv-draw {
  from { stroke-dashoffset: 1; }
  to { stroke-dashoffset: 0; }
}

@container (max-width: 980px) {
  .shortcut-kbd,
  .btn-label {
    display: none;
  }
}
@media (max-width: 960px) {
  .shortcut-kbd,
  .btn-label {
    display: none;
  }
}
@media (max-width: 767px), (pointer: coarse) {
  .star-filter-strip,
  .star-hud-btn,
  .star-alert,
  .star-route-banner,
  .star-zoom-box,
  .star-legend-card {
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
    background: var(--star-hud-solid);
  }
}
@media (max-width: 767px) {
  .star-hud-chrome {
    top: 8px;
    left: 8px;
    right: 8px;
    gap: 6px;
  }
  .star-filter-strip {
    max-width: calc(100vw - 16px);
    overflow-x: auto;
    scrollbar-width: none;
  }
  .star-outliner {
    width: 100%;
  }
  .star-zoom-box button {
    width: 38px;
    height: 36px;
    min-height: 36px;
    font-size: 16px;
  }
  .star-legend-card {
    display: none;
  }
}
</style>
