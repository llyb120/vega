<script>
// Persist per-group territory map view state across unmount/remount (e.g. opening a task detail and returning,
// closing/reopening the work panel, or switching groups) so the map returns to the exact pre-entry state.
const savedGroupViewState = new Map();
// Cache base jigsaw piece Path2D objects so repeat tile flips skip re-parsing cubic Bezier strings
const jigsawPathCache = new Map();
const JIGSAW_PATH_CACHE_MAX = 512;
</script>
<script setup vapor>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import Icon from "./Icon.vue";
import { theme } from "./theme.js";
import { taskDisplayTitle } from "./conversation.js";
import { resolveChainTitle } from "../../shared/task-chain";
import { isEnded, isRunningTask, isWaitingTask, needsAttention, planProgress, shortTime, taskLabel } from "./task-status.js";
import { getMangaAvatarBackdropCss } from "./avatar-assets.js";
import { getPixelAvatarImageUrl, initMangaAvatarAssets } from "./pixel-avatar.js";
import { createMapCamera } from "./use-map-camera.js";
import {
  DETAIL_ZOOM_ENTER,
  DETAIL_ZOOM_EXIT,
  SQUARE_SIZE,
  LIFECYCLE_TERRITORY_TINTS,
  bannerCounterScale,
  buildJunColorMap,
  buildProvinces,
  capitalNodeId,
  computeGroupRealmLayout,
  computeJunAreas,
  computeProvinceBannerAnchors,
  fitCartographicText,
  groupSeedOffset,
  hash2,
  indexJigsawCoverage,
  joint,
  junIdOf,
  junLabelCounterScale,
  mapEdgeLabel,
  mapStateLabel,
  mapStateOf,
  pieceOutline,
  resolveZoomLod,
} from "./group-map-engine.js";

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
const viewportEl = ref(null);
const panLayerEl = ref(null);
const svgEl = ref(null);
const tooltipEl = ref(null);
const renameInputEl = ref(null);
const activeFilter = ref("all");
const focusedChainId = ref("");
const focusedChainName = ref("");
const zoomLod = ref("overview");
const renameModal = ref(null);
const showCuts = ref(true);
const beaconsExpanded = ref(false);
const statusNote = ref("");
const mapMode = computed(() => (theme.value === "ink-dark" ? "dark" : "light"));
const pageHidden = ref(typeof document !== "undefined" ? Boolean(document.hidden) : false);
const offscreenPaused = ref(false);
const manualPaused = ref(false);
const animationsPaused = computed(() => !props.active || pageHidden.value || offscreenPaused.value || manualPaused.value);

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
let isInteracting = false;
let lastBannerScaleStr = "";
let lastJunScaleStr = "";
let cachedStageRect = null;
let lastObservedSize = { width: 0, height: 0 };
let tooltipRaf = 0;
let tooltipPos = { x: 0, y: 0 };
let hoveredNodeId = "";
let hoveredNodes = { tiles: new Map(), hits: new Map() };
let hoveredJunId = "";
let hoveredJuns = { tiles: new Map(), labels: new Map() };
let activeHoverEl = null;

const PAN_OVERSCAN = 260;
const camera = createMapCamera({
  minScale: 0.35,
  maxScale: 2.4,
  flyMinScale: 0.45,
  flyMaxScale: 2.2,
  wheelMode: "step",
  wheelCommitDelay: 110,
  inertiaPointers: "touch",
  snapToDevicePixel: false,
  isActive: () => props.active && !manualPaused.value,
  onGesture: () => applyGestureTransform(),
  onCommit: () => applyTransform(true),
  onGestureStart: (kind) => {
    cancelActiveFlip();
    if (kind === "drag" || kind === "pinch") hideTooltip();
  },
  onInteractingChange: (active) => {
    isInteracting = active;
    stageEl.value?.classList.toggle("is-interacting", active);
  },
  onDraggingChange: (dragging) => {
    viewportEl.value?.classList.toggle("dragging", dragging);
  },
  onTouch: () => hideTooltip(),
});
const cam = camera.cam;
const committedCam = { x: 0, y: 0, scale: 1 };
let cachedWorldRoot = null;
let cachedSquareCuts = null;
let cachedBannerScalers = [];
let cachedJunScalers = [];
let cachedSeamBounds = null; // { seed, x0, x1, y0, y1 }
let hasFittedOnce = false;
let hasPlayedEntrance = false;
let hasDeferredInitialLoad = false;
let lastGroupId = "";
let previousCells = new Map();
let previousTaskSnapshot = new Map(); // taskId -> { status, title, cx, cy, provinceId }
let lastLayout = null;
let lastTopologyKey = "";
let lastRenderStructKey = "";
let lastPieces = [];
let lastPiecesKey = "";
let pendingRender = false;
let pendingRefit = false;
let pendingFocusSync = false;
let noteTimer;
let resizeObserver;
let intersectionObserver;
let unsubscribeMangaAvatars = null;
let activeFlipCancel = null;
let flipToken = 0;

function createEmptyRenderIndex() {
  return {
    mode: "light",
    provById: new Map(),
    tasksByProv: new Map(),
    taskById: new Map(),
    junAreas: new Map(),
    capitals: new Map(),
    taskTiles: new Map(),
    junLabels: new Map(),
    roads: [],
  };
}
let renderIndex = createEmptyRenderIndex();

function measureViewportRect() {
  const r = camera.measureViewportRect();
  if (r) cachedStageRect = r;
  return r;
}

function getViewportRect(force = false) {
  const r = camera.getViewportRect(force);
  if (r) cachedStageRect = r;
  return r;
}

function markViewportRectDirty() {
  camera.markViewportRectDirty();
}

function cancelActiveFlip() {
  flipToken++;
  if (activeFlipCancel) {
    activeFlipCancel();
    activeFlipCancel = null;
  }
}

function svgSnapshotStyles(mode, lod = zoomLod.value) {
  const dark = mode === "dark";
  const overview = lod === "overview";
  const vars = dark
    ? `--rm-bg-void:#0b111c;--rm-bg-fog:rgba(148,163,184,0.028);--rm-ink-border:#05080f;--rm-road-base:#94a3b8;--rm-road-glow:#60a5fa;--rm-road-retry:#fbbf24;--rm-road-relay:#f472b6;--rm-warn:#f59e0b;`
    : `--rm-bg-void:#eef2f7;--rm-bg-fog:rgba(100,116,139,0.055);--rm-ink-border:#1e293b;--rm-road-base:#64748b;--rm-road-glow:#2860e1;--rm-road-retry:#d97706;--rm-road-relay:#be185d;--rm-warn:#c2510c;`;
  return `
    svg { ${vars} font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
    * { animation: none !important; transition: none !important; }
    .region-fog { fill: var(--rm-bg-fog); stroke: none; }
    .region-tile.dimmed, .city-hit.dimmed, .capital-hit.dimmed, .jun-label-hit.dimmed { opacity: 0.2; }
    .capital-bevel.dimmed { opacity: 0.18; }
    .city-hit.dimmed .beacon-brief-pill { display: none; }
    .region-tile.tile-cancelled { opacity: 0.72; }
    .city-hit.city-cancelled { opacity: 0.78; }
    ${overview ? `.city-hit, .road-detail, .capital-plate-wrap { opacity: 0 !important; } .xian-seam { opacity: 0.14; } .terrain-inset { opacity: 0.32; } .jun-label-hit { opacity: 1; }` : `.jun-label-hit { opacity: 0 !important; }`}
    .jun-rename-btn { opacity: 0; }
    .jun-inner-ribbon { fill: none; stroke-width: 11; stroke-linejoin: round; stroke-linecap: round; opacity: 0.24; }
    .zhou-inner-ribbon { fill: none; stroke-width: 22; stroke-linejoin: round; stroke-linecap: round; opacity: 0.26; }
    .xian-seam { fill: none; stroke-width: 1.05; stroke-dasharray: 2.5 4.5; stroke-linejoin: round; }
    .jun-border { fill: none; stroke-width: 1.8; stroke-linejoin: round; stroke-linecap: round; }
    .zhou-shadow { fill: none; stroke: rgba(0, 0, 0, 0.22); stroke-width: 6.5; stroke-linejoin: round; stroke-linecap: round; }
    .zhou-ink { fill: none; stroke: var(--rm-ink-border); stroke-width: 4.4; stroke-linejoin: round; stroke-linecap: round; }
    .zhou-core { fill: none; stroke-linejoin: round; stroke-linecap: round; }
    .zhou-interstate-dots { fill: none; stroke: #fef9c3; stroke-width: 1.4; stroke-dasharray: 4 5; stroke-linejoin: round; stroke-linecap: round; opacity: 0.94; }
    .march-road-under { fill: none; stroke: ${dark ? "rgba(0,0,0,0.28)" : "rgba(255,255,255,0.78)"}; stroke-width: 5.2; stroke-linecap: round; }
    .march-road { fill: none; stroke: var(--rm-road-base); stroke-width: 2.4; stroke-linecap: round; }
    .march-road.active { stroke: var(--rm-road-glow); stroke-width: 3; stroke-dasharray: 7 5; }
    .march-road.retry { stroke: var(--rm-road-retry); stroke-dasharray: 4 4; }
    .march-road.relay { stroke: var(--rm-road-relay); stroke-width: 2.6; stroke-dasharray: 6 4; }
    .march-road.dimmed { opacity: 0.14; }
    .beacon-ring { fill: none; stroke: var(--rm-warn); stroke-width: 2.4; opacity: 0.85; }
    .marching-ring { fill: none; stroke: var(--rm-road-glow); stroke-width: 2.3; opacity: 0.82; }
    .marching-ring-inner { fill: none; stroke: var(--rm-road-glow); stroke-width: 1.5; stroke-dasharray: 4 3; opacity: 0.72; }
    .capital-focus-ring { fill: none; stroke-width: 2.8; stroke-dasharray: 6 4; opacity: 0.92; }
    .capital-pulse-ring { fill: none; stroke-width: 2.2; opacity: 0.85; }
  `;
}

function serializeSvgSnapshot(svg, w, h, mode, { baseOnly = false } = {}) {
  const copy = svg.cloneNode(true);
  copy.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  copy.setAttribute("viewBox", `${PAN_OVERSCAN} ${PAN_OVERSCAN} ${w} ${h}`);
  copy.setAttribute("width", String(w));
  copy.setAttribute("height", String(h));
  copy.removeAttribute("style");
  const root = copy.querySelector("#worldRoot");
  if (root) {
    root.removeAttribute("clip-path");
    if (baseOnly) {
      for (const el of [...root.querySelectorAll('[data-layer="content"]')]) el.remove();
    }
  }
  copy.prepend(svgNode("style", {}, svgSnapshotStyles(mode)));
  return new XMLSerializer().serializeToString(copy);
}

async function rasterizeSvgSnapshot(svgMarkup, w, h, bgColor) {
  const img = new Image();
  img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svgMarkup);
  await img.decode();
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d");
  if (!ctx) return c;
  ctx.fillStyle = bgColor;
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(img, 0, 0);
  return c;
}

function getCachedPiecePath(d) {
  let p = jigsawPathCache.get(d);
  if (!p) {
    p = new Path2D(d);
    if (jigsawPathCache.size >= JIGSAW_PATH_CACHE_MAX) jigsawPathCache.clear();
    jigsawPathCache.set(d, p);
  }
  return p;
}

/** Crisp 2-pass translucent offset drop shadow replacing expensive per-tile ctx.shadowBlur Gaussian passes. */
function drawLayeredTileShadow(ctx, path, offsetY, baseAlpha, isDark) {
  const rgb = isDark ? "0,0,0" : "15,23,42";
  ctx.fillStyle = `rgba(${rgb},${(baseAlpha * 0.36).toFixed(3)})`;
  ctx.save();
  ctx.translate(0, offsetY * 1.18);
  ctx.fill(path);
  ctx.restore();
  ctx.fillStyle = `rgba(${rgb},${(baseAlpha * 0.62).toFixed(3)})`;
  ctx.save();
  ctx.translate(0, offsetY * 0.62);
  ctx.fill(path);
  ctx.restore();
}

function clampTileCopyRect(cx, cy, r, w, h) {
  const sx = Math.max(0, Math.floor(cx - r));
  const sy = Math.max(0, Math.floor(cy - r));
  const ex = Math.min(w, Math.ceil(cx + r));
  const ey = Math.min(h, Math.ceil(cy + r));
  return { sx, sy, sw: Math.max(0, ex - sx), sh: Math.max(0, ey - sy) };
}

function disposeCanvas(c) {
  if (!c) return;
  c.width = 0;
  c.height = 0;
}

async function playJigsawFlip({ token, oldMarkup, newMarkup, relevantPieces, origin, w, h, mode }) {
  const vp = viewportEl.value;
  if (!props.active || animationsPaused.value || !vp || !relevantPieces.length) return;
  const bgColor = mode === "dark" ? "#0b111c" : "#eef2f7";
  let oldBmp, newBmp;
  try {
    [oldBmp, newBmp] = await Promise.all([
      rasterizeSvgSnapshot(oldMarkup, w, h, bgColor),
      rasterizeSvgSnapshot(newMarkup, w, h, bgColor),
    ]);
  } catch {
    return;
  }
  if (!props.active || animationsPaused.value || token !== flipToken || !vp.isConnected) {
    disposeCanvas(oldBmp);
    disposeCanvas(newBmp);
    return;
  }

  const s = cam.scale;
  const m = new DOMMatrix([s, 0, 0, s, cam.x, cam.y]);
  const tiles = [];
  for (const { x, y, d } of relevantPieces) {
    const cx = cam.x + (x + 0.5) * SQUARE_SIZE * s;
    const cy = cam.y + (y + 0.5) * SQUARE_SIZE * s;
    const r = SQUARE_SIZE * s * 0.84;
    if (cx + r < 0 || cy + r < 0 || cx - r > w || cy - r > h) continue;
    const box = clampTileCopyRect(cx, cy, r, w, h);
    if (box.sw <= 0 || box.sh <= 0) continue;
    const path = new Path2D();
    path.addPath(getCachedPiecePath(d), m);
    const delay = origin
      ? Math.hypot((x + 0.5) * SQUARE_SIZE - origin.cx, (y + 0.5) * SQUARE_SIZE - origin.cy) * 1.65
      : 0;
    tiles.push({ path, cx, cy, sx: box.sx, sy: box.sy, sw: box.sw, sh: box.sh, delay, t: 0 });
  }
  if (!tiles.length) {
    disposeCanvas(oldBmp);
    disposeCanvas(newBmp);
    return;
  }

  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  canvas.className = "jigsaw-flip-canvas";
  canvas.style.cssText = "position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:12";
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    disposeCanvas(oldBmp);
    disposeCanvas(newBmp);
    return;
  }
  ctx.shadowBlur = 0;

  const face = (img, tile) => {
    ctx.clip(tile.path);
    ctx.drawImage(img, tile.sx, tile.sy, tile.sw, tile.sh, tile.sx, tile.sy, tile.sw, tile.sh);
  };
  for (let i = 0; i < tiles.length; i++) {
    ctx.save();
    face(oldBmp, tiles[i]);
    ctx.restore();
  }
  vp.appendChild(canvas);

  let rafId = 0;
  let stopped = false;
  const cleanup = () => {
    if (stopped) return;
    stopped = true;
    cancelAnimationFrame(rafId);
    canvas.remove();
    disposeCanvas(oldBmp);
    disposeCanvas(newBmp);
    disposeCanvas(canvas);
  };
  activeFlipCancel = cleanup;

  const duration = 1020;
  const start = performance.now();
  let maxDelay = 0;
  for (let i = 0; i < tiles.length; i++) if (tiles[i].delay > maxDelay) maxDelay = tiles[i].delay;
  const end = maxDelay + duration;
  const isDark = mode === "dark";
  const socketFill = isDark ? "#262a31" : "#cfd7e3";
  const edgeFill = isDark ? "#343a46" : "#bfc9d8";
  const shadowAlphaMax = isDark ? 0.56 : 0.24;
  // Pre-allocated scratch list reused across frames (zero per-frame GC churn)
  const airborne = [];

  const paint = (now) => {
    if (stopped || !props.active || animationsPaused.value || token !== flipToken || !canvas.isConnected) {
      cleanup();
      if (activeFlipCancel === cleanup) activeFlipCancel = null;
      return;
    }
    const elapsed = now - start;
    if (elapsed >= end) {
      cleanup();
      if (activeFlipCancel === cleanup) activeFlipCancel = null;
      return;
    }
    ctx.clearRect(0, 0, w, h);
    airborne.length = 0;
    ctx.fillStyle = socketFill;
    for (let i = 0; i < tiles.length; i++) {
      const tile = tiles[i];
      const t = (elapsed - tile.delay) / duration;
      if (t >= 1) continue;
      if (t <= 0) {
        ctx.save();
        face(oldBmp, tile);
        ctx.restore();
      } else {
        ctx.fill(tile.path);
        tile.t = t;
        airborne.push(tile);
      }
    }
    for (let i = 0; i < airborne.length; i++) {
      const v = airborne[i];
      const t = v.t;
      const { path, cx, cy } = v;
      const turn = Math.min(1, Math.max(0, (t - 0.18) / 0.48));
      const height = Math.min(1, t / 0.18) * (1 - Math.min(1, Math.max(0, (t - 0.7) / 0.19)) ** 2.6);
      const impact = t > 0.89 ? Math.sin(((t - 0.89) / 0.11) * Math.PI) : 0;
      ctx.save();
      ctx.translate(cx, cy - 33 * s * height);
      ctx.scale(Math.max(0.022, Math.abs(Math.cos(Math.PI * turn))) * (1 + 0.05 * impact), 1 + 0.04 * height - 0.045 * impact);
      ctx.translate(-cx, -cy);
      if (height > 0.015) {
        drawLayeredTileShadow(ctx, path, 9 * height, shadowAlphaMax * height, isDark);
      }
      ctx.fillStyle = edgeFill;
      ctx.fill(path);
      face(turn < 0.5 ? oldBmp : newBmp, v);
      ctx.restore();
    }
    rafId = requestAnimationFrame(paint);
  };
  rafId = requestAnimationFrame(paint);
}

function collectEntrancePieces(pieces, layout, seedOffset) {
  const byKey = new Map(pieces.map((p) => [p.key, p]));
  const coverBox = (x0, y0, x1, y1) => {
    const gx0 = Math.floor(x0 / SQUARE_SIZE);
    const gx1 = Math.floor(x1 / SQUARE_SIZE);
    const gy0 = Math.floor(y0 / SQUARE_SIZE);
    const gy1 = Math.floor(y1 / SQUARE_SIZE);
    for (let gy = gy0; gy <= gy1; gy++) {
      for (let gx = gx0; gx <= gx1; gx++) {
        const key = `${gx}:${gy}`;
        if (!byKey.has(key)) byKey.set(key, { key, x: gx, y: gy, d: pieceOutline(gx, gy, seedOffset), owners: [] });
      }
    }
  };
  if (layout?.coords) {
    for (const pos of layout.coords.values()) {
      coverBox(pos.cx - 88, pos.cy - 44, pos.cx + 88, pos.cy + 66);
    }
  }
  if (layout?.bannerAnchors) {
    const bScale = bannerCounterScale(cam.scale);
    for (const a of layout.bannerAnchors.values()) {
      const cx = a.x + a.ox * bScale;
      const cy = a.y + a.oy * bScale;
      const hw = (a.bw * 0.55) * bScale;
      const hh = 22 * bScale;
      coverBox(cx - hw, cy - hh, cx + hw, cy + hh);
    }
  }
  if (renderIndex.junAreas?.size) {
    const jScale = junLabelCounterScale(cam.scale);
    for (const a of renderIndex.junAreas.values()) {
      const hw = ((a.inscribedW || 120) * 0.52) * jScale;
      const hh = ((a.inscribedH || 74) * 0.52) * jScale;
      coverBox(a.cx - hw, a.cy - hh, a.cx + hw, a.cy + hh);
    }
  }
  return [...byKey.values()];
}

async function playJigsawEntrance({ token, baseMarkup, fullMarkup, pieces, w, h, mode, seedOffset }) {
  const vp = viewportEl.value;
  const svg = svgEl.value;
  if (!props.active || !vp || !svg || !pieces.length) return;
  const bgColor = mode === "dark" ? "#0b111c" : "#eef2f7";
  svg.style.visibility = "hidden";
  const restoreSvg = () => {
    if (svg.style.visibility === "hidden") svg.style.visibility = "";
  };
  activeFlipCancel = restoreSvg;

  let baseBmp, fullBmp;
  try {
    [baseBmp, fullBmp] = await Promise.all([
      rasterizeSvgSnapshot(baseMarkup, w, h, bgColor),
      rasterizeSvgSnapshot(fullMarkup, w, h, bgColor),
    ]);
  } catch {
    restoreSvg();
    return;
  }
  if (!props.active || animationsPaused.value || token !== flipToken || !vp.isConnected) {
    disposeCanvas(baseBmp);
    disposeCanvas(fullBmp);
    restoreSvg();
    return;
  }

  const s = cam.scale;
  const m = new DOMMatrix([s, 0, 0, s, cam.x, cam.y]);
  const visible = [];
  let sumX = 0;
  let sumY = 0;
  for (const { key, x, y, d } of pieces) {
    const cx = cam.x + (x + 0.5) * SQUARE_SIZE * s;
    const cy = cam.y + (y + 0.5) * SQUARE_SIZE * s;
    const r = SQUARE_SIZE * s * 0.88;
    if (cx + r < 0 || cy + r < 0 || cx - r > w || cy - r > h) continue;
    const box = clampTileCopyRect(cx, cy, r, w, h);
    if (box.sw <= 0 || box.sh <= 0) continue;
    const path = new Path2D();
    path.addPath(getCachedPiecePath(d), m);
    visible.push({ key, x, y, path, cx, cy, sx: box.sx, sy: box.sy, sw: box.sw, sh: box.sh });
    sumX += cx;
    sumY += cy;
  }
  if (!visible.length) {
    disposeCanvas(baseBmp);
    disposeCanvas(fullBmp);
    restoreSvg();
    return;
  }

  const midX = sumX / visible.length;
  const midY = sumY / visible.length;
  const dists = new Float64Array(visible.length);
  let maxDist = 1;
  for (let i = 0; i < visible.length; i++) {
    const d = Math.hypot(visible[i].cx - midX, visible[i].cy - midY);
    dists[i] = d;
    if (d > maxDist) maxDist = d;
  }
  const spread = Math.min(340, 120 + visible.length * 16);
  const tiles = visible.map((t, i) => {
    const radial = (dists[i] / maxDist) * spread;
    const jitter = (hash2(`drop:${t.key}`, seedOffset) - 0.5) * 44;
    return { ...t, delay: Math.max(0, radial + jitter), settled: false, t: 0, lift: 0 };
  });
  // Pre-sort once by cy so airborne tiles are automatically depth-ordered every frame without per-frame sorting!
  tiles.sort((a, b) => a.cy - b.cy);

  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  canvas.className = "jigsaw-entrance-canvas";
  canvas.style.cssText = "position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:12";
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    disposeCanvas(baseBmp);
    disposeCanvas(fullBmp);
    restoreSvg();
    return;
  }
  ctx.shadowBlur = 0;

  const ground = baseBmp.getContext("2d");
  if (!ground) {
    disposeCanvas(baseBmp);
    disposeCanvas(fullBmp);
    disposeCanvas(canvas);
    restoreSvg();
    return;
  }
  baseBmp.className = "jigsaw-entrance-ground";
  baseBmp.style.cssText = canvas.style.cssText;
  vp.append(baseBmp, canvas);
  restoreSvg();

  const duration = 480;
  let maxDelay = 0;
  for (let i = 0; i < tiles.length; i++) if (tiles[i].delay > maxDelay) maxDelay = tiles[i].delay;
  const end = maxDelay + duration;
  const isDark = mode === "dark";
  const socketFill = isDark ? "rgba(30, 41, 59, 0.52)" : "rgba(148, 163, 184, 0.24)";
  const edgeFill = isDark ? "#334155" : "#cbd5e1";
  const shadowAlphaMax = isDark ? 0.52 : 0.22;

  let rafId = 0;
  let stopped = false;
  let fallbackTimer = 0;
  const cleanup = () => {
    if (stopped) return;
    stopped = true;
    cancelAnimationFrame(rafId);
    clearTimeout(fallbackTimer);
    baseBmp.remove();
    canvas.remove();
    disposeCanvas(baseBmp);
    disposeCanvas(fullBmp);
    disposeCanvas(canvas);
    restoreSvg();
    if (activeFlipCancel === cleanup) activeFlipCancel = null;
  };
  activeFlipCancel = cleanup;
  fallbackTimer = setTimeout(cleanup, Math.ceil(end) + 180);

  let start = 0;
  const drawFace = (layer, tile) => {
    layer.clip(tile.path);
    layer.drawImage(fullBmp, tile.sx, tile.sy, tile.sw, tile.sh, tile.sx, tile.sy, tile.sw, tile.sh);
  };
  // Pre-allocated scratch list reused across all frames (zero GC churn)
  const airborne = [];

  const paint = (now) => {
    if (stopped || !props.active || animationsPaused.value || token !== flipToken || !canvas.isConnected) {
      cleanup();
      return;
    }
    if (!start) start = now;
    const elapsed = now - start;
    if (elapsed >= end) {
      cleanup();
      return;
    }
    ctx.clearRect(0, 0, w, h);

    airborne.length = 0;
    ctx.fillStyle = socketFill;
    ctx.globalAlpha = 1;
    for (let i = 0; i < tiles.length; i++) {
      const tile = tiles[i];
      if (tile.settled) continue;
      const t = (elapsed - tile.delay) / duration;
      if (t >= 1) {
        ground.save();
        drawFace(ground, tile);
        ground.restore();
        tile.settled = true;
      } else if (t <= 0) {
        if (ctx.globalAlpha !== 1) ctx.globalAlpha = 1;
        ctx.fill(tile.path);
      } else {
        const dropPhase = t < 0.84 ? t / 0.84 : 1;
        const inv = 1 - dropPhase;
        const lift = inv * inv * inv;
        if (lift > 0.02) {
          ctx.globalAlpha = lift;
          ctx.fill(tile.path);
        }
        tile.t = t;
        tile.lift = lift;
        airborne.push(tile);
      }
    }
    ctx.globalAlpha = 1;

    for (let i = 0; i < airborne.length; i++) {
      const tile = airborne[i];
      const { path, cx, cy, t, lift } = tile;
      const settle = t > 0.84 ? Math.sin(((t - 0.84) / 0.16) * Math.PI) : 0;
      const alpha = t < 0.22 ? t / 0.22 : 1;
      const dy = -88 * s * lift;
      const scaleX = 1 + 0.13 * lift + 0.024 * settle;
      const scaleY = 1 + 0.13 * lift - 0.028 * settle;

      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.translate(cx, cy + dy);
      ctx.scale(scaleX, scaleY);
      ctx.translate(-cx, -cy);

      if (lift > 0.015) {
        drawLayeredTileShadow(ctx, path, 16 * lift, shadowAlphaMax * lift, isDark);
        ctx.fillStyle = edgeFill;
        ctx.save();
        ctx.translate(0, 2.4 * lift);
        ctx.fill(path);
        ctx.restore();
      }

      drawFace(ctx, tile);
      ctx.restore();
    }
    rafId = requestAnimationFrame(paint);
  };
  rafId = requestAnimationFrame(paint);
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

function cellsMapEqual(a, b) {
  if (a === b) return true;
  if (!a || !b || a.size !== b.size) return false;
  for (const [k, av] of a.entries()) {
    const bv = b.get(k);
    if (!bv || av.q !== bv.q || av.r !== bv.r) return false;
  }
  return true;
}

function persistCells(groupId, cells) {
  if (!groupId || typeof localStorage === "undefined") return;
  try {
    const obj = {};
    for (const [k, v] of cells.entries()) obj[k] = { q: v.q, r: v.r };
    localStorage.setItem(`vega:group-map-cells:${groupId}`, JSON.stringify(obj));
  } catch {}
}

function saveViewState(gid = lastGroupId || props.group?.id || "") {
  if (!gid || !hasFittedOnce || !lastLayout) return;
  const rect = lastObservedSize.width > 0 && lastObservedSize.height > 0 ? lastObservedSize : getViewportRect();
  const vpW = Math.round(rect?.width || 0);
  const vpH = Math.round(rect?.height || 0);
  savedGroupViewState.set(gid, {
    x: cam.x,
    y: cam.y,
    scale: cam.scale,
    zoomLod: zoomLod.value,
    activeFilter: activeFilter.value,
    focusedChainId: focusedChainId.value,
    focusedChainName: focusedChainName.value,
    showCuts: showCuts.value,
    beaconsExpanded: beaconsExpanded.value,
    vpW,
    vpH,
    hasPlayedEntrance,
    // previousTaskSnapshot is replaced immutably on each commit, so sharing reference avoids cloning Map per pan
    previousTaskSnapshot,
  });
}

function restoreViewState(gid) {
  const saved = gid ? savedGroupViewState.get(gid) : null;
  if (!saved) return false;
  const rect = getViewportRect();
  const curW = Math.round(rect?.width || lastObservedSize.width || 0);
  const curH = Math.round(rect?.height || lastObservedSize.height || 0);
  const dx = saved.vpW > 0 && curW > 0 ? (curW - saved.vpW) / 2 : 0;
  const dy = saved.vpH > 0 && curH > 0 ? (curH - saved.vpH) / 2 : 0;
  cam.x = saved.x + dx;
  cam.y = saved.y + dy;
  cam.scale = saved.scale;
  if (curW > 0 && curH > 0) lastObservedSize = { width: curW, height: curH };
  else if (saved.vpW > 0 && saved.vpH > 0) lastObservedSize = { width: saved.vpW, height: saved.vpH };
  zoomLod.value = saved.zoomLod;
  activeFilter.value = saved.activeFilter;
  focusedChainId.value = saved.focusedChainId;
  focusedChainName.value = saved.focusedChainName;
  showCuts.value = saved.showCuts;
  beaconsExpanded.value = saved.beaconsExpanded;
  hasFittedOnce = true;
  hasPlayedEntrance = Boolean(saved.hasPlayedEntrance);
  if (saved.previousTaskSnapshot instanceof Map) {
    previousTaskSnapshot = new Map(saved.previousTaskSnapshot);
  }
  return true;
}

function taskNote(task) {
  if (task.status === "waiting") return task.waiting || "等待补充信息";
  if (task.status === "approval") return task.approval || "等待主公确认";
  if (task.status === "failed") return task.error || task.summary || "执行受挫，点开查看详情";
  if (task.status === "stopped") return task.summary || "任务已手动停止，可点开分支重做";
  if (task.status === "cancelled") return task.summary || "任务已取消";
  if (task.status === "sealed") return task.summary || "任务已封存归档（只读）";
  return task.summary || task.progress?.at(-1)?.text || task.queueReason || "点击进入任务话题";
}

function requesterLabel(task) {
  if (!task.requester) return "";
  return task.requester.kind === "employee" ? `热心市民「${task.requester.name}」` : task.requester.name || "";
}

const provinces = computed(() =>
  buildProvinces(props.members, props.group?.employees, props.group?.running),
);

function textVisualUnits(str) {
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

function truncateVisualText(raw, maxUnits) {
  const text = String(raw || "").replace(/\s+/g, " ").trim();
  if (!text) return "";
  if (textVisualUnits(text) <= maxUnits) return text;
  let acc = 0;
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const code = text.codePointAt(i) || 0;
    const ch = code > 0xffff ? text.slice(i, i + 2) : text[i];
    if (code > 0xffff) i++;
    const u = code <= 0x20 ? 0.36 : code <= 0x7e ? (code >= 65 && code <= 90 ? 0.66 : 0.54) : 1;
    if (acc + u > maxUnits - 0.85) {
      const cleaned = out
        .replace(/\s*[（(\[【][^）)\]】]{0,4}$/, "")
        .replace(/[\s（(\[【:：\-·/、，,;；]+$/, "")
        .trimEnd();
      return (cleaned || out.trimEnd()) + "…";
    }
    out += ch;
    acc += u;
  }
  return out;
}

// WeakMap cache reuses normalized flat task objects when an upstream revision keeps the same task object ref
const flatTaskCache = new WeakMap();

const flatTasks = computed(() => {
  const out = [];
  for (const member of props.members || []) {
    const pid = member.id;
    for (const task of member.tasks || []) {
      const hit = task && typeof task === "object" ? flatTaskCache.get(task) : null;
      if (hit && hit.provinceId === pid) {
        out.push(hit.entry);
        continue;
      }
      const fullTitle = taskDisplayTitle(task);
      const compactPlan = Array.isArray(task.plan) && task.plan.length
        ? task.plan.map((s) => ({
            content: String(s?.content || ""),
            text: String(s?.text || ""),
            status: String(s?.status || ""),
          }))
        : null;
      const lastProgress = Array.isArray(task.progress) && task.progress.length ? task.progress[task.progress.length - 1] : null;
      const latestProgressText = typeof lastProgress === "string"
        ? lastProgress
        : String(lastProgress?.text || lastProgress?.content || "");
      const compactResult = String(task.result || "").replace(/\s+/g, " ").trim().slice(0, 120);
      const compactCompletion = String(task.completion || "").replace(/\s+/g, " ").trim().slice(0, 120);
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
        branchLabel: task.branchLabel || "",
        title: task.title || "",
        text: task.text || "",
        summary: task.summary || "",
        result: compactResult,
        completion: compactCompletion,
        waiting: task.waiting || "",
        approval: task.approval || "",
        error: task.error || "",
        queueReason: task.queueReason || "",
        plan: compactPlan,
        progress: latestProgressText ? [{ text: latestProgressText }] : null,
        canControl: Boolean(task.canControl),
        requester: task.requester && { id: task.requester.id, kind: task.requester.kind, name: task.requester.name },
        progressBar: mapState === "marching" ? planProgress(task.plan) : null,
        provinceId: pid,
        fullTitle,
        shortTitle: truncateVisualText(fullTitle, 11),
        intel: taskNote(task),
        mapState,
      };
      if (task && typeof task === "object") flatTaskCache.set(task, { provinceId: pid, entry });
      out.push(entry);
    }
  }
  return out;
});

const isAwaitingInitialTasks = () => Boolean(props.loading && flatTasks.value.length === 0);

// Compact structural fingerprints avoid serializing huge derived light/dark palette objects on every chat revision.
const appearanceKey = computed(() => {
  const parts = [];
  for (const p of provinces.value) {
    parts.push(
      `P:${p.id}\x1f${p.name}\x1f${p.short}\x1f${p.hex}\x1f${p.pixel?.role || ""}\x1f${p.mine ? 1 : 0}\x1f${p.ownerName}\x1f${p.sleeping ? 1 : 0}\x1f${p.running ? 1 : 0}\x1f${p.endedHidden}\x1f${p.seed.q},${p.seed.r}`,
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
    const progTxt = t.progress?.[0]?.text || "";
    const pct = t.progressBar ? `${t.progressBar.done}/${t.progressBar.total}/${t.progressBar.percent}` : "";
    const req = t.requester ? `${t.requester.kind}:${t.requester.id}:${t.requester.name}` : "";
    parts.push(
      `T:${t.id}\x1f${t.provinceId}\x1f${t.status}\x1f${t.createdAt || 0}\x1f${t.chainId || ""}\x1f${t.chainSeq ?? ""}\x1f${t.chainTitle}\x1f${t.parentId || ""}\x1f${t.edgeKind || ""}\x1f${t.branchLabel}\x1f${t.fullTitle}\x1f${t.intel}\x1f${t.summary}\x1f${t.result}\x1f${t.completion}\x1f${t.waiting}\x1f${t.approval}\x1f${t.error}\x1f${t.queueReason}\x1f${t.canControl ? 1 : 0}\x1f${req}\x1f${pct}\x1f${progTxt}\x1f${planSig}`,
    );
  }
  return parts.join("\n");
});

const renderStructKey = computed(() => {
  const parts = [`G:${props.group?.id || ""}\x1fM:${mapMode.value}`];
  for (const p of provinces.value) {
    parts.push(
      `P:${p.id}\x1f${p.name}\x1f${p.short}\x1f${p.hex}\x1f${p.pixel?.role || ""}\x1f${p.mine ? 1 : 0}\x1f${p.ownerName}\x1f${p.sleeping ? 1 : 0}\x1f${p.running ? 1 : 0}\x1f${p.seed.q},${p.seed.r}`,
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
    const explicit = list.some((t) => Boolean(t.chainTitle));
    const controllableTask = list.find((t) => t.canControl) || null;
    map.set(jid, {
      junId: jid,
      chainId: list.find((t) => t.chainId)?.chainId || "",
      title,
      explicit,
      count: list.length,
      isChain: list.length > 1,
      controllableTask,
    });
  }
  return map;
});

const junNameOf = (task) => {
  const info = junMetaById.value.get(junIdOf(task));
  return info?.title || task.fullTitle;
};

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
  return {
    all: flatTasks.value.length,
    active,
    attention,
    waiting,
    ended,
    juns: juns.size,
  };
});

const beaconTasks = computed(() => {
  const provById = new Map(provinces.value.map((p) => [p.id, p]));
  return flatTasks.value
    .filter((t) => t.mapState === "beacon")
    .map((t) => ({ task: t, prov: provById.get(t.provinceId) }));
});

const visibleBeacons = computed(() =>
  beaconsExpanded.value ? beaconTasks.value : beaconTasks.value.slice(0, 3),
);

const totalEndedHidden = computed(() =>
  provinces.value.reduce((sum, p) => sum + (p.endedHidden || 0), 0),
);

function setTransientNote(text) {
  clearTimeout(noteTimer);
  statusNote.value = text;
  if (text) {
    noteTimer = setTimeout(() => {
      if (statusNote.value === text) statusNote.value = "";
    }, 5200);
  }
}

function svgNode(tag, attrs = {}, text = null) {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  if (text !== null) el.textContent = text;
  return el;
}

function frameBounds() {
  const rect = getViewportRect();
  const vpW = rect?.width || 1200;
  const vpH = rect?.height || 800;
  return {
    x: (-cam.x - PAN_OVERSCAN) / cam.scale,
    y: (-cam.y - PAN_OVERSCAN) / cam.scale,
    width: (vpW + PAN_OVERSCAN * 2) / cam.scale,
    height: (vpH + PAN_OVERSCAN * 2) / cam.scale,
  };
}

function drawSeams(g, seedOffset, force = false) {
  const b = frameBounds();
  const visX0 = Math.floor(b.x / SQUARE_SIZE);
  const visX1 = Math.ceil((b.x + b.width) / SQUARE_SIZE);
  const visY0 = Math.floor(b.y / SQUARE_SIZE);
  const visY1 = Math.ceil((b.y + b.height) / SQUARE_SIZE);
  if (
    !force &&
    cachedSeamBounds &&
    cachedSeamBounds.seed === seedOffset &&
    visX0 >= cachedSeamBounds.x0 + 1 &&
    visX1 <= cachedSeamBounds.x1 - 1 &&
    visY0 >= cachedSeamBounds.y0 + 1 &&
    visY1 <= cachedSeamBounds.y1 - 1
  ) {
    return;
  }
  const pad = 2;
  const x0 = visX0 - pad;
  const x1 = visX1 + pad;
  const y0 = visY0 - pad;
  const y1 = visY1 + pad;
  cachedSeamBounds = { seed: seedOffset, x0, x1, y0, y1 };
  let d = "";
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const start = `M${x * SQUARE_SIZE} ${y * SQUARE_SIZE}`;
      d += start + joint(x, y, true, seedOffset) + start + joint(x, y, false, seedOffset);
    }
  }
  for (const p of g.children) p.setAttribute("d", d);
}

function syncZoomLod() {
  const next = resolveZoomLod(cam.scale, zoomLod.value, !!focusedChainId.value);
  if (zoomLod.value !== next) {
    zoomLod.value = next;
    clearSvgHover();
    if (next === "overview") lastJunScaleStr = "";
  }
}

/** Keep province banners at constant crisp screen size and keep overview labels legible when zoomed out. */
function syncZoomCompensation(scale = cam.scale, force = false) {
  const bScale = bannerCounterScale(scale).toFixed(4);
  if (force || bScale !== lastBannerScaleStr) {
    lastBannerScaleStr = bScale;
    for (let i = 0; i < cachedBannerScalers.length; i++) {
      const entry = cachedBannerScalers[i];
      if (entry.el.isConnected) {
        entry.el.setAttribute("transform", `scale(${bScale}) translate(${entry.ox}, ${entry.oy})`);
      }
    }
  }
  // Skip rewriting up to 100 overview label transforms when hidden in detail LOD or unchanged (scale >= 0.88 is always 1.0000).
  if (zoomLod.value === "overview" || force) {
    const jScale = junLabelCounterScale(scale).toFixed(4);
    if (force || jScale !== lastJunScaleStr) {
      lastJunScaleStr = jScale;
      for (let i = 0; i < cachedJunScalers.length; i++) {
        const entry = cachedJunScalers[i];
        if (!entry.el.isConnected) continue;
        entry.el.setAttribute(
          "transform",
          entry.angleDeg ? `scale(${jScale}) rotate(${entry.angleDeg})` : `scale(${jScale})`,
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

/** Commit camera into SVG #worldRoot and reset GPU pan-layer to identity (crisp vector rendering at rest). */
function applyTransform(updateSeams = true) {
  syncZoomLod();
  const root = cachedWorldRoot?.isConnected ? cachedWorldRoot : svgEl.value?.querySelector("#worldRoot");
  if (root) {
    cachedWorldRoot = root;
    root.setAttribute(
      "transform",
      `translate(${(cam.x + PAN_OVERSCAN).toFixed(1)}, ${(cam.y + PAN_OVERSCAN).toFixed(1)}) scale(${cam.scale.toFixed(3)})`,
    );
  }
  committedCam.x = cam.x;
  committedCam.y = cam.y;
  committedCam.scale = cam.scale;
  syncZoomCompensation(cam.scale);
  setPanLayerTransform("translate3d(0px, 0px, 0px)");
  if (updateSeams && showCuts.value) {
    const cuts = cachedSquareCuts?.isConnected ? cachedSquareCuts : svgEl.value?.querySelector("#squareCuts");
    if (cuts) {
      cachedSquareCuts = cuts;
      drawSeams(cuts, groupSeedOffset(props.group?.id));
    }
  }
  if (hasFittedOnce) saveViewState();
}

/**
 * Pure GPU-composited transform during active touch pan / pinch / inertia:
 * moves the overscanned .pan-layer via translate3d/scale with ZERO SVG CPU re-rasterization per frame.
 * Silently rebakes into #worldRoot only when travel approaches the overscan margin or extreme zoom ratio.
 */
function applyGestureTransform() {
  syncZoomLod();
  const layer = panLayerEl.value;
  const vp = viewportEl.value;
  if (!layer || !vp) {
    applyTransform(false);
    return;
  }
  const ds = cam.scale / (committedCam.scale || 1);
  const tx = cam.x - committedCam.x * ds + PAN_OVERSCAN * (1 - ds);
  const ty = cam.y - committedCam.y * ds + PAN_OVERSCAN * (1 - ds);
  const rect = getViewportRect();
  const vpW = rect?.width || 1000;
  const vpH = rect?.height || 700;
  const margin = 24;
  // Exact 4-edge coverage check: only rebake if an actual overscan edge approaches the visible viewport or zoom ratio gets extreme.
  const left = -PAN_OVERSCAN + tx;
  const top = -PAN_OVERSCAN + ty;
  const right = left + (vpW + PAN_OVERSCAN * 2) * ds;
  const bottom = top + (vpH + PAN_OVERSCAN * 2) * ds;
  if (left > -margin || top > -margin || right < vpW + margin || bottom < vpH + margin || ds > 2.2 || ds < 0.52) {
    applyTransform(true);
    return;
  }
  if (Math.abs(ds - 1) >= 0.0005) syncZoomCompensation(cam.scale);
  setPanLayerTransform(
    Math.abs(ds - 1) < 0.0005
      ? `translate3d(${tx.toFixed(1)}px, ${ty.toFixed(1)}px, 0)`
      : `translate3d(${tx.toFixed(1)}px, ${ty.toFixed(1)}px, 0) scale(${ds.toFixed(4)})`,
  );
}

function stopCameraAnim() {
  camera.stopCameraAnim();
}

function stopInertia() {
  camera.stopInertia();
}

function fitCamera(layout, { commit = true } = {}) {
  const vp = viewportEl.value;
  if (!vp || !layout) return false;
  const rect = getViewportRect(true);
  if (!rect || rect.width < 40 || rect.height < 40) return false;
  lastObservedSize = { width: rect.width, height: rect.height };
  const shapes = [...layout.coords.values()];
  if (!shapes.length) return false;
  const hasBeacons = beaconTasks.value.length > 0;
  const leftSafe = hasBeacons && rect.width > 980 ? 310 : 40;
  const rightSafe = 44;
  const topSafe = 86;
  const bottomSafe = 68;
  const availW = Math.max(240, rect.width - leftSafe - rightSafe);
  const availH = Math.max(200, rect.height - topSafe - bottomSafe);
  let rawMinX = Infinity;
  let rawMaxX = -Infinity;
  let rawMinY = Infinity;
  let rawMaxY = -Infinity;
  for (let i = 0; i < shapes.length; i++) {
    const s = shapes[i];
    const bb = s.bbox || s._bbox;
    if (bb && Number.isFinite(bb.minX)) {
      if (bb.minX < rawMinX) rawMinX = bb.minX;
      if (bb.maxX > rawMaxX) rawMaxX = bb.maxX;
      if (bb.minY < rawMinY) rawMinY = bb.minY;
      if (bb.maxY > rawMaxY) rawMaxY = bb.maxY;
    } else if (s.allPts) {
      for (let k = 0; k < s.allPts.length; k++) {
        const v = s.allPts[k];
        if (v.x < rawMinX) rawMinX = v.x;
        if (v.x > rawMaxX) rawMaxX = v.x;
        if (v.y < rawMinY) rawMinY = v.y;
        if (v.y > rawMaxY) rawMaxY = v.y;
      }
    }
  }
  if (!Number.isFinite(rawMinX)) return false;
  const minX = rawMinX - 36;
  const maxX = rawMaxX + 36;
  const minY = rawMinY - 62;
  const maxY = rawMaxY + 52;
  const w = Math.max(120, maxX - minX);
  const h = Math.max(120, maxY - minY);
  const scale = Math.min(1.08, Math.max(0.42, Math.min(availW / w, availH / h)));
  cam.scale = scale;
  cam.x = leftSafe + availW / 2 - ((minX + maxX) / 2) * scale;
  cam.y = topSafe + availH / 2 - ((minY + maxY) / 2) * scale;
  if (commit) {
    applyTransform();
  } else {
    syncZoomLod();
    committedCam.x = cam.x;
    committedCam.y = cam.y;
    committedCam.scale = cam.scale;
    setPanLayerTransform("translate3d(0px, 0px, 0px)");
  }
  return true;
}

function flyTo(x, y, targetScale = 1.15) {
  const rect = getViewportRect();
  if (!rect) return;
  if (props.active && rect.width > 0 && rect.height > 0) {
    lastObservedSize = { width: rect.width, height: rect.height };
  }
  camera.flyTo(x, y, targetScale, { instant: true });
}

function animateCameraTo(targetWorldX, targetWorldY, targetScale, { centerX, centerY, duration = 280 } = {}) {
  const rect = getViewportRect();
  if (!rect) return;
  if (props.active && rect.width > 0 && rect.height > 0) {
    lastObservedSize = { width: rect.width, height: rect.height };
  }
  camera.flyTo(targetWorldX, targetWorldY, targetScale, { centerX, centerY, duration });
}

function flyToTask(taskId) {
  const pos = lastLayout?.coords.get(taskId);
  if (pos) flyTo(pos.cx, pos.cy, Math.max(cam.scale, DETAIL_ZOOM_ENTER + 0.16));
}

function isMultiTaskJun(area) {
  return Boolean(area && (area.isChain || (area.tasks?.length || 0) > 1));
}

function flyToJun(area) {
  if (camera.isClickSuppressed()) return;
  const rect = getViewportRect();
  if (!rect || !area) return;
  cancelActiveFlip();
  stopInertia();
  clearSvgHover();

  let minX = area.bounds?.minX ?? Infinity;
  let maxX = area.bounds?.maxX ?? -Infinity;
  let minY = area.bounds?.minY ?? Infinity;
  let maxY = area.bounds?.maxY ?? -Infinity;
  for (const t of area.tasks || []) {
    const pos = lastLayout?.coords.get(t.id);
    if (!pos) continue;
    minX = Math.min(minX, pos.cx - 74);
    maxX = Math.max(maxX, pos.cx + 74);
    minY = Math.min(minY, pos.cy - 48);
    maxY = Math.max(maxY, pos.cy + (t.mapState === "beacon" ? 64 : t.mapState === "marching" ? 50 : 42));
  }
  if (!Number.isFinite(minX) || !Number.isFinite(maxX) || !Number.isFinite(minY) || !Number.isFinite(maxY)) {
    minX = area.cx - 90;
    maxX = area.cx + 90;
    minY = area.cy - 90;
    maxY = area.cy + 90;
  }

  const worldPad = 26;
  const blockW = Math.max(120, maxX - minX + worldPad * 2);
  const blockH = Math.max(120, maxY - minY + worldPad * 2);

  const hasBeacons = beaconTasks.value.length > 0;
  const leftSafe = hasBeacons && rect.width > 980 ? 296 : 44;
  const rightSafe = 54;
  const topSafe = 80;
  const bottomSafe = 66;
  const availW = Math.max(220, rect.width - leftSafe - rightSafe);
  const availH = Math.max(180, rect.height - topSafe - bottomSafe);

  const fitScale = Math.min(availW / blockW, availH / blockH);
  const minDetailScale = DETAIL_ZOOM_ENTER + 0.1;
  const targetScale = Math.min(1.75, Math.max(minDetailScale, fitScale));
  const midX = (minX + maxX) * 0.5;
  const midY = (minY + maxY) * 0.5;

  animateCameraTo(midX, midY, targetScale, {
    centerX: leftSafe + availW / 2,
    centerY: topSafe + availH / 2,
    duration: 280,
  });
}

function toggleZoomLod() {
  cancelActiveFlip();
  stopInertia();
  const rect = getViewportRect();
  if (!rect) return;
  if (zoomLod.value === "overview") {
    const mx = rect.width / 2;
    const my = rect.height / 2;
    const next = Math.max(DETAIL_ZOOM_ENTER + 0.16, cam.scale * 1.35);
    cam.x = mx - (mx - cam.x) * (next / cam.scale);
    cam.y = my - (my - cam.y) * (next / cam.scale);
    cam.scale = Math.min(2.4, next);
    applyTransform(true);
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
        applyTransform(true);
      }
    }
  }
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
      setTransientNote(`已统一需求名称「${nextTitle}」`);
    }
  } catch (e) {
    modal.error = e?.message || String(e);
  } finally {
    if (renameModal.value) renameModal.value.saving = false;
  }
}

function openTask(task) {
  if (camera.isClickSuppressed()) return;
  cancelActiveFlip();
  stopInertia();
  if (props.active) {
    const rect = getViewportRect(true);
    if (rect && rect.width > 0 && rect.height > 0) {
      lastObservedSize = { width: rect.width, height: rect.height };
    }
  }
  if (camera.isWheelInteracting()) {
    camera.clearWheelCommitTimer();
    if (hasFittedOnce && lastLayout) applyTransform(false);
  } else if (hasFittedOnce) {
    syncZoomLod();
    saveViewState();
  }
  hideTooltip();
  emit("select-task", { employeeId: task.provinceId, taskId: task.id, title: task.fullTitle });
}

function selectBot(provinceId) {
  if (camera.isClickSuppressed()) return;
  cancelActiveFlip();
  stopInertia();
  if (hasFittedOnce) {
    syncZoomLod();
    saveViewState();
  }
  hideTooltip();
  emit("select-bot", provinceId);
}

function toggleFullscreen() {
  emit("toggle-fullscreen");
}

function syncFilterAndFocus() {
  syncZoomLod();
  if (!cachedWorldRoot?.isConnected || !renderIndex.provById.size) return false;
  const chainDimmed = !!focusedChainId.value;
  for (const cap of renderIndex.capitals.values()) {
    cap.tile?.classList.toggle("dimmed", chainDimmed);
    cap.bevel?.classList.toggle("dimmed", chainDimmed);
    cap.hitG?.classList.toggle("dimmed", chainDimmed);
  }
  const matchById = new Map();
  for (const [taskId, entry] of renderIndex.taskTiles.entries()) {
    const matched = matchesFilter(entry.task);
    matchById.set(taskId, matched);
    const dimmed = !matched;
    entry.tile.classList.toggle("dimmed", dimmed);
    for (const ov of entry.overlays) {
      ov.el.setAttribute("opacity", dimmed ? "0.18" : ov.normalOpacity);
    }
    entry.cityHit?.classList.toggle("dimmed", dimmed);
  }
  for (const road of renderIndex.roads) {
    let dimmed;
    if (road.isRelay) {
      const targetId = road.taskIds[0];
      dimmed = chainDimmed || (targetId ? !(matchById.get(targetId) ?? false) : false);
    } else {
      dimmed = road.taskIds.every((id) => !(matchById.get(id) ?? false));
    }
    road.underEl.classList.toggle("dimmed", dimmed);
    road.roadEl.classList.toggle("dimmed", dimmed);
    road.pillEl?.setAttribute("opacity", dimmed ? "0.16" : road.normalOpacity || "0.86");
  }
  for (const { area, g } of renderIndex.junLabels.values()) {
    const anyMatch = area.tasks.some((t) => matchById.get(t.id) ?? matchesFilter(t));
    g.classList.toggle("dimmed", !anyMatch);
  }
  return true;
}

function syncFocusedBot() {
  if (!cachedWorldRoot?.isConnected || !renderIndex.capitals.size) return false;
  const mode = renderIndex.mode;
  for (const [provId, cap] of renderIndex.capitals.entries()) {
    const isFocusedBot = props.focusedBotId === provId;
    const { prov, pal, taskCount } = cap;
    if (cap.tile) {
      cap.tile.classList.toggle("selected-bot", isFocusedBot);
      cap.tile.setAttribute("stroke", isFocusedBot ? pal.border : pal.capitalStroke);
      cap.tile.setAttribute("stroke-width", isFocusedBot ? "2.4" : "1.4");
    }
    if (cap.zhouCore) {
      cap.zhouCore.setAttribute("stroke-width", isFocusedBot ? "3.2" : "2.2");
    }
    if (cap.bannerG) {
      cap.bannerG.classList.toggle("focused", isFocusedBot);
      cap.bannerRect.setAttribute(
        "fill",
        isFocusedBot
          ? pal.crest
          : mode === "dark"
            ? "rgba(12, 18, 30, 0.96)"
            : "rgba(255, 255, 255, 0.96)",
      );
      cap.bannerRect.setAttribute("stroke-width", isFocusedBot ? "2.6" : "2");
      cap.bannerCircle.setAttribute("fill", isFocusedBot ? "#ffffff" : pal.crest);
      cap.bannerShort.setAttribute("fill", isFocusedBot ? pal.crest : "#fff");
      cap.bannerLabel.setAttribute("fill", isFocusedBot ? "#ffffff" : pal.text);
    }
    if (cap.hitG) {
      cap.hitG.classList.toggle("active", isFocusedBot);
      if (cap.ringEl) {
        cap.ringEl.remove();
        cap.ringEl = null;
      }
      if (isFocusedBot) {
        const ring = svgNode("circle", {
          cx: 0,
          cy: -14,
          r: 36,
          class: "capital-focus-ring",
          stroke: pal.border,
        });
        cap.hitG.insertBefore(ring, cap.ringBefore);
        cap.ringEl = ring;
      } else if (prov.running) {
        const ring = svgNode("circle", {
          cx: 0,
          cy: -14,
          r: 33,
          class: "capital-pulse-ring",
          stroke: pal.border,
        });
        cap.hitG.insertBefore(ring, cap.ringBefore);
        cap.ringEl = ring;
      }
      cap.daisOuter.setAttribute("stroke-width", isFocusedBot ? "2" : "1.35");
      cap.daisOuter.setAttribute("stroke-opacity", isFocusedBot ? "0.95" : "0.62");
      cap.compassTicks.setAttribute("fill-opacity", isFocusedBot ? "0.9" : "0.65");
      if (cap.portraitRimEl) {
        cap.portraitRimEl.setAttribute("stroke-width", isFocusedBot ? "2.4" : "1.85");
      }
      cap.plateRect.classList.toggle("focused-plate", isFocusedBot);
      cap.plateRect.setAttribute(
        "fill",
        isFocusedBot
          ? pal.crest
          : mode === "dark"
            ? "rgba(12, 18, 30, 0.96)"
            : "rgba(255, 255, 255, 0.96)",
      );
      cap.plateRect.setAttribute("stroke-width", isFocusedBot ? "2.2" : "1.7");
      cap.plateTitle.setAttribute("fill", isFocusedBot ? "#ffffff" : mode === "dark" ? "#f8fafc" : "#15181e");
      cap.plateSub.setAttribute("fill", isFocusedBot ? "rgba(255,255,255,0.88)" : pal.text);
      cap.plateSub.textContent = isFocusedBot ? "已选中 · 发号施令中" : `治所 · ${taskCount} 城 · 点击发令`;
    }
  }
  return true;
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
  saveViewState();
}

function exitChainFocus() {
  focusedChainId.value = "";
  focusedChainName.value = "";
  if (!syncFilterAndFocus()) renderWorld({ refit: false });
  saveViewState();
}

function setHoveredNode(id) {
  if (hoveredNodeId === id) return;
  if (hoveredNodeId) clearHoveredNode(hoveredNodeId);
  hoveredNodeId = id;
  hoveredNodes.tiles.get(id)?.classList.add("is-hovered");
  hoveredNodes.hits.get(id)?.classList.add("is-hovered");
}

function clearHoveredNode(id) {
  if (id && hoveredNodeId !== id) return;
  const target = id || hoveredNodeId;
  if (!target) return;
  hoveredNodes.tiles.get(target)?.classList.remove("is-hovered");
  hoveredNodes.hits.get(target)?.classList.remove("is-hovered");
  if (hoveredNodeId === target) hoveredNodeId = "";
}

function setHoveredJun(jid) {
  if (hoveredJunId === jid) return;
  if (hoveredJunId) clearHoveredJun(hoveredJunId);
  hoveredJunId = jid;
  for (const tile of hoveredJuns.tiles.get(jid) || []) tile.classList.add("is-chain-hovered");
  hoveredJuns.labels.get(jid)?.classList.add("is-hovered");
}

function clearHoveredJun(jid) {
  if (jid && hoveredJunId !== jid) return;
  const target = jid || hoveredJunId;
  if (!target) return;
  for (const tile of hoveredJuns.tiles.get(target) || []) tile.classList.remove("is-chain-hovered");
  hoveredJuns.labels.get(target)?.classList.remove("is-hovered");
  if (hoveredJunId === target) hoveredJunId = "";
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
  const rect = getViewportRect() || cachedStageRect || stageEl.value?.getBoundingClientRect();
  if (!rect) return;
  cachedStageRect = rect;
  const relX = e.clientX - rect.left;
  const relY = e.clientY - rect.top;
  const maxW = Math.max(12, rect.width - 296);
  const maxH = Math.max(12, rect.height - 178);
  const nx = Math.round(Math.max(12, Math.min(maxW, relX + 16)));
  const ny = Math.round(Math.max(12, Math.min(maxH, relY + 14)));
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

function showTaskTooltip(task, prov, e, force = false) {
  if (performance.now() - camera.getLastTouchAt() < 650) return;
  cachedStageRect = getViewportRect() || stageEl.value?.getBoundingClientRect() || null;
  positionTooltip(e, true);
  const ttKey = `task:${task.id}:${task.status}:${task.intel}:${task.fullTitle}`;
  if (!force && tooltipVisible && lastTooltipKey === ttKey) return;
  lastTooltipKey = ttKey;
  tooltipVisible = true;
  tooltip.value = {
    show: true,
    prov: `${prov?.name || "热心市民"} · ${junNameOf(task)}${task.chainSeq ? ` · #${task.chainSeq}` : ""}`,
    stateText: mapStateLabel(task.status),
    stateKind: task.mapState,
    title: task.fullTitle,
    intel: task.intel,
    meta: [requesterLabel(task) ? `${requesterLabel(task)} 发起` : "", shortTime(task.createdAt)].filter(Boolean).join(" · "),
    hint: "点击打开任务话题 ›",
  };
}

function junStateLabel(area) {
  if (area.counts.beacon > 0) return `待处理 ${area.counts.beacon}`;
  if (area.counts.marching > 0) return `进行中 ${area.counts.marching}`;
  if (area.dominantState === "failed") return "受挫";
  if (area.dominantState === "camped") return "等待中";
  if (area.dominantState === "sealed") return "已封存";
  if (area.dominantState === "stopped") return "已停止";
  if (area.dominantState === "cancelled") return "已取消";
  return area.isChain ? `已完成 ${area.counts.captured}/${area.counts.total}` : "已完成";
}

function showJunTooltip(area, prov, e) {
  if (performance.now() - camera.getLastTouchAt() < 650) return;
  if (!isMultiTaskJun(area) && area.tasks[0]) {
    showTaskTooltip(area.tasks[0], prov, e);
    return;
  }
  cachedStageRect = getViewportRect() || stageEl.value?.getBoundingClientRect() || null;
  positionTooltip(e, true);
  const title = junMetaById.value.get(area.junId)?.title || area.tasks[0]?.fullTitle || "";
  const ttKey = `jun:${area.junId}:${title}:${area.tasks.length}:${area.dominantState}`;
  if (tooltipVisible && lastTooltipKey === ttKey) return;
  lastTooltipKey = ttKey;
  tooltipVisible = true;
  const preview = area.tasks
    .slice(0, 3)
    .map((t) => `${t.chainSeq ? `#${t.chainSeq} ` : ""}${t.shortTitle}（${mapStateLabel(t.status)}）`)
    .join("；");
  const extra = area.tasks.length > 3 ? ` 等共 ${area.tasks.length} 个任务` : "";
  let latestAt = 0;
  for (let i = 0; i < area.tasks.length; i++) {
    const ca = area.tasks[i].createdAt || 0;
    if (ca > latestAt) latestAt = ca;
  }
  tooltip.value = {
    show: true,
    prov: `${prov?.name || "热心市民"} · 任务链（${area.tasks.length} 城）`,
    stateText: junStateLabel(area),
    stateKind: area.dominantState,
    title,
    intel: preview + extra,
    meta: latestAt ? `最近更新 ${shortTime(latestAt)}` : "",
    hint: `点击放大查看 ${area.tasks.length} 个任务 ›`,
  };
}

function showCapitalTooltip(prov, provTasks, e) {
  if (performance.now() - camera.getLastTouchAt() < 650) return;
  cachedStageRect = getViewportRect() || stageEl.value?.getBoundingClientRect() || null;
  positionTooltip(e, true);
  const isFocused = props.focusedBotId === prov.id;
  const ttKey = `cap:${prov.id}:${prov.running ? 1 : 0}:${prov.sleeping ? 1 : 0}:${isFocused ? 1 : 0}:${provTasks.length}`;
  if (tooltipVisible && lastTooltipKey === ttKey) return;
  lastTooltipKey = ttKey;
  tooltipVisible = true;
  let running = 0;
  let attention = 0;
  let done = 0;
  for (let i = 0; i < provTasks.length; i++) {
    const st = provTasks[i].status;
    if (isRunningTask(st)) running++;
    else if (needsAttention(st)) attention++;
    else if (st === "done") done++;
  }
  tooltip.value = {
    show: true,
    prov: `${prov.name}州 · 治所${prov.mine ? " · 我的" : prov.ownerName ? ` · ${prov.ownerName}的` : ""}`,
    stateText: prov.sleeping ? "睡眠中" : prov.running ? "正在回复" : isFocused ? "发令中" : "在线",
    stateKind: prov.sleeping ? "stopped" : prov.running || isFocused ? "marching" : "captured",
    title: `${prov.name} · 州治所`,
    intel: provTasks.length
      ? `管辖 ${provTasks.length} 个任务：进行中 ${running} · 待处理 ${attention} · 已完成 ${done}`
      : "暂无任务，点击治所即可直接发号施令。",
    meta: isFocused ? "当前群聊已过滤至该成员相关消息" : "点击将过滤群聊并自动 @ 该成员",
    hint: isFocused ? "点击退出过滤 ›" : "点击直达发令 ›",
  };
}

function moveTooltip(e) {
  if (!tooltipVisible) return;
  positionTooltip(e, false);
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
  if (el.getAttribute("data-hit-kind") === "jun-rename") {
    el = el.parentElement?.closest('[data-hit-kind="jun-label"]') || null;
  }
  if (el && el.getAttribute("data-hit-kind") === "road-pill") return null;
  return el;
}

function clearSvgHover() {
  activeHoverEl = null;
  clearHoveredNode();
  clearHoveredJun();
  hideTooltip();
}

function activateSvgHover(el, e) {
  if (!el) {
    if (activeHoverEl) clearSvgHover();
    return;
  }
  if (el === activeHoverEl) return;
  clearHoveredNode();
  clearHoveredJun();
  activeHoverEl = el;
  const kind = el.getAttribute("data-hit-kind");
  if (kind === "capital-tile" || kind === "capital-hit" || kind === "banner") {
    const provId =
      kind === "capital-tile"
        ? el.getAttribute("data-hit-id")
        : kind === "capital-hit"
          ? el.getAttribute("data-map-bot-id")
          : el.getAttribute("data-province-banner-id");
    const prov = provId ? renderIndex.provById.get(provId) : null;
    if (!prov) {
      clearSvgHover();
      return;
    }
    if (kind !== "banner") setHoveredNode(capitalNodeId(provId));
    showCapitalTooltip(prov, renderIndex.tasksByProv.get(provId) || [], e);
    return;
  }
  if (kind === "task-tile") {
    const taskId = el.getAttribute("data-hit-id");
    const task = taskId ? renderIndex.taskById.get(taskId) : null;
    if (!task) {
      clearSvgHover();
      return;
    }
    const prov = renderIndex.provById.get(task.provinceId);
    const jid = junIdOf(task);
    const area = renderIndex.junAreas.get(jid);
    if (zoomLod.value === "overview" && area) {
      setHoveredJun(jid);
      showJunTooltip(area, prov, e);
    } else {
      setHoveredNode(task.id);
      showTaskTooltip(task, prov, e);
    }
    return;
  }
  if (kind === "city-hit") {
    const taskId = el.getAttribute("data-map-task-id");
    const task = taskId ? renderIndex.taskById.get(taskId) : null;
    if (!task) {
      clearSvgHover();
      return;
    }
    const prov = renderIndex.provById.get(task.provinceId);
    setHoveredNode(task.id);
    showTaskTooltip(task, prov, e);
    return;
  }
  if (kind === "jun-label") {
    const jid = el.getAttribute("data-map-jun-id");
    const area = jid ? renderIndex.junAreas.get(jid) : null;
    if (!area) {
      clearSvgHover();
      return;
    }
    const prov = renderIndex.provById.get(area.provinceId);
    setHoveredJun(jid);
    showJunTooltip(area, prov, e);
  }
}

function onSvgClick(e) {
  if (camera.isClickSuppressed()) return;
  const el = e.target instanceof Element ? e.target.closest("[data-hit-kind]") : null;
  if (!el || !cachedWorldRoot?.contains(el)) return;
  const kind = el.getAttribute("data-hit-kind");
  if (kind === "jun-rename") {
    e.stopPropagation();
    const jid = el.getAttribute("data-rename-jun-id");
    if (jid) void openRenameChainModal(jid);
    return;
  }
  if (kind === "road-pill") {
    e.stopPropagation();
    const chainId = el.getAttribute("data-hit-chain-id");
    const taskId = el.getAttribute("data-hit-task-id");
    const task = taskId ? renderIndex.taskById.get(taskId) : null;
    if (chainId) focusChain(chainId, task ? junNameOf(task) : "");
    return;
  }
  if (kind === "capital-tile") {
    const provId = el.getAttribute("data-hit-id");
    if (provId) selectBot(provId);
    return;
  }
  if (kind === "capital-hit") {
    const provId = el.getAttribute("data-map-bot-id");
    if (provId) selectBot(provId);
    return;
  }
  if (kind === "banner") {
    const provId = el.getAttribute("data-province-banner-id");
    if (provId) selectBot(provId);
    return;
  }
  if (kind === "task-tile") {
    const taskId = el.getAttribute("data-hit-id");
    const task = taskId ? renderIndex.taskById.get(taskId) : null;
    if (!task) return;
    if (zoomLod.value === "overview") {
      const area = renderIndex.junAreas.get(junIdOf(task));
      if (isMultiTaskJun(area)) {
        flyToJun(area);
        return;
      }
    }
    openTask(task);
    return;
  }
  if (kind === "city-hit") {
    const taskId = el.getAttribute("data-map-task-id");
    const task = taskId ? renderIndex.taskById.get(taskId) : null;
    if (task) openTask(task);
    return;
  }
  if (kind === "jun-label") {
    const jid = el.getAttribute("data-map-jun-id");
    const area = jid ? renderIndex.junAreas.get(jid) : null;
    if (!area) return;
    if (isMultiTaskJun(area)) {
      flyToJun(area);
      return;
    }
    if (area.tasks[0]) openTask(area.tasks[0]);
  }
}

function onSvgMouseOver(e) {
  if (isInteracting) return;
  const el = resolveHoverEl(e.target);
  if (!el && !activeHoverEl) return;
  activateSvgHover(el, e);
}

function onSvgMouseEnter(e) {
  if (isInteracting || e.target === svgEl.value) return;
  const el = resolveHoverEl(e.target);
  if (el) activateSvgHover(el, e);
}

function onSvgMouseMove(e) {
  if (!isInteracting && activeHoverEl && tooltipVisible) moveTooltip(e);
}

function onSvgMouseLeave() {
  clearSvgHover();
}

function matchesFilter(task) {
  if (focusedChainId.value && task.chainId !== focusedChainId.value) return false;
  if (activeFilter.value === "all") return true;
  if (activeFilter.value === "active") return isRunningTask(task.status);
  if (activeFilter.value === "attention") return needsAttention(task.status);
  if (activeFilter.value === "waiting") return isWaitingTask(task.status);
  if (activeFilter.value === "ended") return isEnded(task.status);
  return true;
}

function drawPatternDefs(defs, mode) {
  const addHatch = (id, stroke, opacity, angle = 45, step = 10, cross = false) => {
    const p = svgNode("pattern", {
      id,
      width: step,
      height: step,
      patternUnits: "userSpaceOnUse",
      patternTransform: `rotate(${angle})`,
    });
    p.appendChild(svgNode("line", { x1: 0, y1: 0, x2: 0, y2: step, stroke, "stroke-width": 1.6, "stroke-opacity": opacity }));
    if (cross) {
      p.appendChild(svgNode("line", { x1: 0, y1: 0, x2: step, y2: 0, stroke, "stroke-width": 1.2, "stroke-opacity": opacity * 0.8 }));
    }
    defs.appendChild(p);
  };
  addHatch("hatch-marching", mode === "dark" ? "#60a5fa" : "#2860e1", mode === "dark" ? 0.28 : 0.2, -45, 11);
  addHatch("hatch-stopped", mode === "dark" ? "#94a3b8" : "#64748b", mode === "dark" ? 0.28 : 0.22, 45, 11);
  addHatch("hatch-cancelled", mode === "dark" ? "#78716c" : "#94a3b8", mode === "dark" ? 0.24 : 0.22, -45, 13);
  addHatch("hatch-sealed", mode === "dark" ? "#475569" : "#475569", mode === "dark" ? 0.34 : 0.24, 45, 11, true);
  addHatch("hatch-failed", mode === "dark" ? "#f87171" : "#dc2626", mode === "dark" ? 0.28 : 0.2, -45, 10);
}

function buildTopoFeatures(defs, layout, mode, seedOffset, taskById, junColors) {
  const topo = svgNode("g", {
    id: "watershed",
    fill: "none",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
  });
  const fallbackMountainColor = mode === "dark" ? "#94a3b8" : "#64748b";
  for (const [id, shape] of layout.coords.entries()) {
    const r1 = hash2(`topo-kind:${id}`, seedOffset);
    const ox = (hash2(`topo-x:${id}`, seedOffset) - 0.5) * 66;
    const oy = (hash2(`topo-y:${id}`, seedOffset) - 0.5) * 52;
    const x = shape.cx + ox;
    const y = shape.cy + oy;
    if (r1 < 0.36) {
      const bend = "M-13 5 C-6 6 -5 0 0 -1 S8 0 13 -5";
      const mark = svgNode("g", { transform: `translate(${x.toFixed(1)} ${y.toFixed(1)})` });
      mark.appendChild(svgNode("path", { d: bend, stroke: mode === "dark" ? "#65bfc9" : "#60a5b4", "stroke-width": 3.8 }));
      mark.appendChild(svgNode("path", { d: bend, stroke: "#d4f0e9", "stroke-width": 1 }));
      topo.appendChild(mark);
    } else {
      const s = 0.72 + hash2(`topo-s:${id}`, seedOffset) * 0.36;
      const task = taskById?.get(id);
      const mountainColor = (task && junColors?.get(junIdOf(task))?.[mode]?.stroke) || fallbackMountainColor;
      topo.appendChild(
        svgNode("path", {
          transform: `translate(${x.toFixed(1)} ${y.toFixed(1)}) scale(${s.toFixed(2)})`,
          d: "M-17 9 L-5 -9 L-2 -6 L2 -14 L20 9 M2 -14 L5 -3 L8 -1 L13 7",
          fill: mountainColor,
          "fill-opacity": 0.38,
          stroke: mountainColor,
          "stroke-width": 1.35,
        }),
      );
    }
  }
  defs.appendChild(topo);
}

function refreshCapitalPortraits() {
  if (!cachedWorldRoot?.isConnected || !renderIndex.capitals.size) return;
  for (const cap of renderIndex.capitals.values()) {
    if (!cap.portraitImgEl) continue;
    const nextUrl = getPixelAvatarImageUrl(cap.portraitRole, cap.portraitHex, cap.portraitTheme);
    if (nextUrl && cap.portraitImgEl.getAttribute("href") !== nextUrl) {
      cap.portraitImgEl.setAttribute("href", nextUrl);
    }
  }
}

function patchVolatileTaskDetails(provList, taskList) {
  if (!cachedWorldRoot?.isConnected || !renderIndex.taskTiles.size) return false;
  const mode = renderIndex.mode;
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

  for (const [taskId, entry] of renderIndex.taskTiles.entries()) {
    const nextTask = taskById.get(taskId);
    if (!nextTask) return false;
    entry.task = nextTask;
    if (nextTask.mapState === "marching" && entry.cityHit) {
      const pct = nextTask.progressBar ? Math.min(100, Math.max(0, nextTask.progressBar.percent)) : 0;
      const wStr = String((96 * pct) / 100);
      if (pct > 0) {
        if (!entry.barFillEl) {
          const fillEl = svgNode("rect", {
            x: -48,
            y: 35,
            width: wStr,
            height: 4.5,
            rx: 2.25,
            class: "marching-bar-fill",
            fill: mode === "dark" ? "#4c8dff" : "#2860e1",
          });
          entry.cityHit.appendChild(fillEl);
          entry.barFillEl = fillEl;
        } else if (entry.barFillEl.getAttribute("width") !== wStr) {
          entry.barFillEl.setAttribute("width", wStr);
        }
      } else if (entry.barFillEl) {
        entry.barFillEl.remove();
        entry.barFillEl = null;
      }
    } else if (nextTask.mapState === "beacon" && entry.beaconTextEl) {
      const brief = nextTask.intel.length > 14 ? nextTask.intel.slice(0, 13) + "…" : nextTask.intel;
      const nextText = `🔥 ${brief}`;
      if (entry.beaconTextEl.textContent !== nextText) entry.beaconTextEl.textContent = nextText;
    }
  }

  // Refresh dynamic route-pill labels (active plan steps / summaries / progress snippets) in place
  for (let i = 0; i < renderIndex.roads.length; i++) {
    const road = renderIndex.roads[i];
    if (road.isRelay || !road.pillTextEl || !road.targetTaskId) continue;
    const t = taskById.get(road.targetTaskId);
    if (!t) continue;
    const parentTask = road.parentTaskId ? taskById.get(road.parentTaskId) || null : null;
    const rawLabel = String(mapEdgeLabel(road.edgeKind, parentTask ? { task: t, parentTask } : { task: t }) || "")
      .replace(/\s+/g, " ")
      .trim();
    const displayLabel = truncateVisualText(rawLabel, 7);
    if (displayLabel && displayLabel !== road.lastDisplayLabel) {
      road.lastDisplayLabel = displayLabel;
      road.pillTextEl.textContent = displayLabel;
      if (road.pillRectEl) {
        const pw = Math.max(32, Math.min(88, Math.ceil(textVisualUnits(displayLabel) * 9.0 + 13)));
        road.pillRectEl.setAttribute("x", (-pw / 2).toFixed(1));
        road.pillRectEl.setAttribute("width", pw.toFixed(1));
      }
    }
  }

  // Keep open task tooltip fresh if hovering the updated task
  if (tooltipVisible && hoveredNodeId && taskById.has(hoveredNodeId)) {
    const t = taskById.get(hoveredNodeId);
    const prov = provById.get(t.provinceId);
    const ttKey = `task:${t.id}:${t.status}:${t.intel}:${t.fullTitle}`;
    if (ttKey !== lastTooltipKey) {
      lastTooltipKey = ttKey;
      tooltip.value = {
        show: true,
        prov: `${prov?.name || "热心市民"} · ${junNameOf(t)}${t.chainSeq ? ` · #${t.chainSeq}` : ""}`,
        stateText: mapStateLabel(t.status),
        stateKind: t.mapState,
        title: t.fullTitle,
        intel: t.intel,
        meta: [requesterLabel(t) ? `${requesterLabel(t)} 发起` : "", shortTime(t.createdAt)].filter(Boolean).join(" · "),
        hint: "点击打开任务话题 ›",
      };
    }
  }
  return true;
}

function renderWorld({ refit = false, deferCommit = false } = {}) {
  const svg = svgEl.value;
  if (!svg) return;

  const provList = provinces.value;
  const taskList = flatTasks.value;
  const mode = mapMode.value;
  const seedOffset = groupSeedOffset(props.group?.id);
  const awaitingTasks = deferCommit || Boolean(props.loading && taskList.length === 0);

  if (!provList.length) {
    svg.innerHTML = "";
    cachedWorldRoot = null;
    activeHoverEl = null;
    renderIndex = createEmptyRenderIndex();
    lastLayout = null;
    lastTopologyKey = "";
    lastRenderStructKey = "";
    lastBannerScaleStr = "";
    lastJunScaleStr = "";
    lastPieces = [];
    lastPiecesKey = "";
    return;
  }

  if (!lastLayout || lastTopologyKey !== topologyKey.value || awaitingTasks) {
    lastLayout = computeGroupRealmLayout({ provinces: provList, tasks: taskList, seedOffset, previousCells });
    if (awaitingTasks) {
      lastTopologyKey = "";
    } else {
      lastTopologyKey = topologyKey.value;
      previousCells = lastLayout.cellAssignments;
      persistCells(props.group?.id, previousCells);
    }
  }
  const layout = lastLayout;

  const junColors = buildJunColorMap(taskList, provList);
  const { byProv, byJun, xianSeams, junBorders, interstate } = layout.borders;
  const provById = new Map(provList.map((p) => [p.id, p]));
  const tasksByProv = new Map(provList.map((p) => [p.id, []]));
  const taskById = new Map();
  for (const t of taskList) {
    tasksByProv.get(t.provinceId)?.push(t);
    taskById.set(t.id, t);
  }

  // Re-index jigsaw pieces only when occupied tile keys change
  const piecesKey = `${seedOffset}|${[...layout.coords.entries()].map(([id, s]) => `${id}:${s.key}`).join(",")}`;
  if (piecesKey !== lastPiecesKey) {
    lastPiecesKey = piecesKey;
    lastPieces = indexJigsawCoverage(layout.coords, seedOffset);
  }

  // Build full SVG tree detached before atomic commit to eliminate incremental live-DOM layout invalidations
  const defs = svgNode("defs");
  drawPatternDefs(defs, mode);

  for (const [jid, jb] of byJun.entries()) {
    if (!jb.cellPaths.length) continue;
    const cp = svgNode("clipPath", { id: `clip-jun-${jid.replace(/[^a-zA-Z0-9_-]/g, "_")}` });
    cp.appendChild(svgNode("path", { d: jb.cellPaths.join(" ") }));
    defs.appendChild(cp);
  }
  for (const prov of provList) {
    const pb = byProv.get(prov.id);
    if (!pb?.cellPaths.length) continue;
    const safeId = prov.id.replace(/[^a-zA-Z0-9_-]/g, "_");
    const cp = svgNode("clipPath", { id: `clip-zhou-${safeId}` });
    cp.appendChild(svgNode("path", { d: pb.cellPaths.join(" ") }));
    defs.appendChild(cp);

    // Refined luminous radial gradient + inner clip for each bot's 治所 (capital) tile
    const pal = prov[mode];
    const capShape = layout.coords.get(capitalNodeId(prov.id));
    if (capShape) {
      const capClip = svgNode("clipPath", { id: `clip-capital-${safeId}` });
      capClip.appendChild(svgNode("path", { d: capShape.d }));
      defs.appendChild(capClip);

      const grad = svgNode("radialGradient", {
        id: `grad-capital-${safeId}`,
        cx: "50%",
        cy: "46%",
        r: "62%",
      });
      grad.appendChild(svgNode("stop", { offset: "0%", "stop-color": pal.capitalCore || pal.capitalFill }));
      grad.appendChild(svgNode("stop", { offset: "62%", "stop-color": pal.capitalFill }));
      grad.appendChild(svgNode("stop", { offset: "100%", "stop-color": pal.capitalEdge || pal.capitalFill }));
      defs.appendChild(grad);
    }
  }

  const addMarker = (id, color) => {
    const m = svgNode("marker", {
      id,
      viewBox: "0 0 10 10",
      refX: 8,
      refY: 5,
      markerWidth: 5.5,
      markerHeight: 5.5,
      orient: "auto-start-reverse",
    });
    m.appendChild(svgNode("path", { d: "M 0 1 L 10 5 L 0 9 z", fill: color }));
    defs.appendChild(m);
  };
  addMarker("arr-base", mode === "dark" ? "#94a3b8" : "#64748b");
  addMarker("arr-active", mode === "dark" ? "#60a5fa" : "#2860e1");
  addMarker("arr-retry", mode === "dark" ? "#fbbf24" : "#d97706");
  addMarker("arr-relay", mode === "dark" ? "#f472b6" : "#be185d");
  const capitalPortraitClip = svgNode("clipPath", { id: "clip-capital-portrait" });
  capitalPortraitClip.appendChild(svgNode("circle", { cx: 0, cy: -4, r: 24.8 }));
  defs.appendChild(capitalPortraitClip);
  buildTopoFeatures(defs, layout, mode, seedOffset, taskById, junColors);

  const root = svgNode("g", { id: "worldRoot" });
  cachedWorldRoot = root;
  cachedSquareCuts = null;
  cachedBannerScalers = [];
  cachedJunScalers = [];
  cachedSeamBounds = null;
  lastBannerScaleStr = "";
  lastJunScaleStr = "";
  activeHoverEl = null;
  hoveredNodeId = "";
  hoveredNodes = { tiles: new Map(), hits: new Map() };
  hoveredJunId = "";
  hoveredJuns = { tiles: new Map(), labels: new Map() };
  const junAreas = computeJunAreas(layout, taskList);
  const bannerAnchors = computeProvinceBannerAnchors(layout, provList);
  layout.bannerAnchors = bannerAnchors;
  renderIndex = {
    mode,
    provById,
    tasksByProv,
    taskById,
    junAreas,
    capitals: new Map(),
    taskTiles: new Map(),
    junLabels: new Map(),
    roads: [],
  };

  if (refit || !hasFittedOnce) {
    const fitted = fitCamera(layout, { commit: false });
    if (fitted && !awaitingTasks) {
      hasFittedOnce = true;
      saveViewState();
    }
  } else {
    syncZoomLod();
    committedCam.x = cam.x;
    committedCam.y = cam.y;
    committedCam.scale = cam.scale;
    setPanLayerTransform("translate3d(0px, 0px, 0px)");
  }
  root.setAttribute(
    "transform",
    `translate(${(cam.x + PAN_OVERSCAN).toFixed(1)}, ${(cam.y + PAN_OVERSCAN).toFixed(1)}) scale(${cam.scale.toFixed(3)})`,
  );

  // Layer 1: Surrounding Unclaimed Voronoi Hinterland (merged into 2 compound <path> nodes instead of ~100+)
  const fogLayer = svgNode("g");
  const fogNearPaths = [];
  const fogFadePaths = [];
  for (let i = 0; i < layout.fogShapes.length; i++) {
    const f = layout.fogShapes[i];
    if (f.fade) fogFadePaths.push(f.d);
    else fogNearPaths.push(f.d);
  }
  if (fogNearPaths.length) {
    fogLayer.appendChild(svgNode("path", { d: fogNearPaths.join(" "), class: "region-fog", opacity: "0.85" }));
  }
  if (fogFadePaths.length) {
    fogLayer.appendChild(svgNode("path", { d: fogFadePaths.join(" "), class: "region-fog", opacity: "0.42" }));
  }
  root.appendChild(fogLayer);

  // Layer 2: Occupied Territories (Capitals + Task Counties)
  const tileLayer = svgNode("g", { id: "county-colors", "data-layer": "content" });

  // 2a. Capital tiles (州治直辖区)
  for (const prov of provList) {
    const cid = capitalNodeId(prov.id);
    const shape = layout.coords.get(cid);
    if (!shape) continue;
    const pal = prov[mode];
    const isFocusedBot = props.focusedBotId === prov.id;
    const dimmed = !!focusedChainId.value;
    const safeProvId = prov.id.replace(/[^a-zA-Z0-9_-]/g, "_");
    const path = svgNode("path", {
      d: shape.d,
      fill: `url(#grad-capital-${safeProvId})`,
      stroke: isFocusedBot ? pal.border : pal.capitalStroke,
      "stroke-width": isFocusedBot ? 2.4 : 1.4,
      style: `--tile-hover:${pal.capitalHoverFill};--tile-hover-stroke:${pal.border};`,
      class: `region-tile capital-tile ${dimmed ? "dimmed" : ""} ${isFocusedBot ? "selected-bot" : ""}`,
      "data-hit-kind": "capital-tile",
      "data-hit-id": prov.id,
    });
    hoveredNodes.tiles.set(cid, path);
    tileLayer.appendChild(path);

    // Sculpted inlaid inner bevel around the 治所 perimeter (clean & refined, zero dots)
    const capBevel = svgNode("g", {
      "clip-path": `url(#clip-capital-${safeProvId})`,
      "pointer-events": "none",
      class: `capital-bevel ${dimmed ? "dimmed" : ""}`,
    });
    capBevel.appendChild(
      svgNode("path", {
        d: shape.d,
        fill: "none",
        stroke: pal.border,
        "stroke-width": 12,
        "stroke-opacity": mode === "dark" ? 0.2 : 0.14,
      }),
    );
    capBevel.appendChild(
      svgNode("path", {
        d: shape.d,
        fill: "none",
        stroke: mode === "dark" ? pal.text : "#ffffff",
        "stroke-width": 2.4,
        "stroke-opacity": mode === "dark" ? 0.28 : 0.68,
      }),
    );
    tileLayer.appendChild(capBevel);
    renderIndex.capitals.set(prov.id, {
      prov,
      pal,
      taskCount: (tasksByProv.get(prov.id) || []).length,
      tile: path,
      bevel: capBevel,
      zhouCore: null,
      bannerG: null,
      bannerRect: null,
      bannerCircle: null,
      bannerShort: null,
      bannerLabel: null,
      hitG: null,
      ringEl: null,
      ringBefore: null,
      daisOuter: null,
      compassTicks: null,
      plateRect: null,
      plateTitle: null,
      plateSub: null,
    });
  }

  // 2b. Task county tiles (任务城池)
  for (const task of taskList) {
    const shape = layout.coords.get(task.id);
    if (!shape) continue;
    const jid = junIdOf(task);
    const jPal = junColors.get(jid)[mode];
    const isChainTile = Boolean(junMetaById.value.get(jid)?.isChain);
    const st = task.mapState;
    const isAdvancing = st === "marching";
    const lifecycleTint = LIFECYCLE_TERRITORY_TINTS[st]?.[mode];
    const fillCol = lifecycleTint ? lifecycleTint.fill : jPal.fill;
    const hoverFill = lifecycleTint ? lifecycleTint.hoverFill : jPal.hoverFill;
    const hoverStroke = isAdvancing ? (mode === "dark" ? "#60a5fa" : "#2860e1") : jPal.stroke;
    const dimmed = !matchesFilter(task);

    const path = svgNode("path", {
      d: shape.d,
      fill: fillCol,
      stroke: fillCol,
      "stroke-width": 0.9,
      "fill-opacity": isAdvancing ? (mode === "dark" ? "0.62" : "0.66") : st === "camped" ? "0.58" : "1",
      style: `--tile-hover:${hoverFill};--tile-hover-stroke:${hoverStroke};`,
      class: `region-tile ${isChainTile ? "is-chain" : "is-single"} ${dimmed ? "dimmed" : ""} ${st === "cancelled" ? "tile-cancelled" : ""} ${isAdvancing ? "tile-marching" : ""}`,
      "data-hit-kind": "task-tile",
      "data-hit-id": task.id,
    });
    hoveredNodes.tiles.set(task.id, path);
    if (!hoveredJuns.tiles.has(jid)) hoveredJuns.tiles.set(jid, []);
    hoveredJuns.tiles.get(jid).push(path);
    tileLayer.appendChild(path);

    const overlays = [];
    // Distinct cartographic hatch overlay for actively marching (under-attack) & ended lifecycle territories
    if (isAdvancing) {
      const hatchEl = svgNode("path", {
        d: shape.d,
        fill: "url(#hatch-marching)",
        "pointer-events": "none",
        opacity: dimmed ? "0.18" : "1",
      });
      tileLayer.appendChild(hatchEl);
      overlays.push({ el: hatchEl, normalOpacity: "1" });
      const frontierEl = svgNode("path", {
        d: shape.d,
        fill: "none",
        class: "marching-frontier-outline",
        stroke: mode === "dark" ? "#60a5fa" : "#2860e1",
        "stroke-width": 2.2,
        "stroke-dasharray": "6 4",
        "pointer-events": "none",
        opacity: dimmed ? "0.18" : "0.88",
      });
      tileLayer.appendChild(frontierEl);
      overlays.push({ el: frontierEl, normalOpacity: "0.88" });
    } else if (["stopped", "cancelled", "sealed", "failed"].includes(st)) {
      const hatchEl = svgNode("path", {
        d: shape.d,
        fill: `url(#hatch-${st})`,
        "pointer-events": "none",
        opacity: dimmed ? "0.18" : "1",
      });
      tileLayer.appendChild(hatchEl);
      overlays.push({ el: hatchEl, normalOpacity: "1" });
    }
    renderIndex.taskTiles.set(task.id, { task, tile: path, overlays, cityHit: null, barFillEl: null, beaconTextEl: null });
  }
  root.appendChild(tileLayer);

  // Layer 3: Clipped Inner Border Shading Ribbons (Paradox / Civ VI map feel)
  const ribbonLayer = svgNode("g", { "pointer-events": "none", "data-layer": "content" });
  const sealedJunIds = new Set();
  for (const [jid, area] of junAreas.entries()) {
    if (area.counts.total > 0 && area.counts.sealed === area.counts.total) sealedJunIds.add(jid);
  }
  for (const [jid, jb] of byJun.entries()) {
    if (!jb.outer.length || jb.isCapital) continue;
    const jPal = junColors.get(jid)?.[mode];
    if (!jPal) continue;
    const safeId = jid.replace(/[^a-zA-Z0-9_-]/g, "_");
    const g = svgNode("g", { "clip-path": `url(#clip-jun-${safeId})` });
    g.appendChild(
      svgNode("path", {
        d: jb.outer.join(" "),
        class: "jun-inner-ribbon",
        stroke: sealedJunIds.has(jid) ? (mode === "dark" ? "#1e293b" : "#64748b") : jPal.ribbon,
      }),
    );
    ribbonLayer.appendChild(g);
  }
  for (const prov of provList) {
    const pb = byProv.get(prov.id);
    if (!pb?.outer.length) continue;
    const pal = prov[mode];
    const safeId = prov.id.replace(/[^a-zA-Z0-9_-]/g, "_");
    const g = svgNode("g", { "clip-path": `url(#clip-zhou-${safeId})` });
    g.appendChild(svgNode("path", { d: pb.outer.join(" "), class: "zhou-inner-ribbon", stroke: pal.ribbon }));
    ribbonLayer.appendChild(g);
  }
  root.appendChild(ribbonLayer);

  // Layer 3b: World-aligned Jigsaw Puzzle Seams (single stroke on coarse-pointer mobile to halve SVG geometry cost)
  const coarsePointer = typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
  const cuts = svgNode("g", {
    id: "squareCuts",
    fill: "none",
    opacity: showCuts.value ? "0.62" : "0",
    "pointer-events": "none",
    "aria-hidden": "true",
  });
  if (!coarsePointer) {
    cuts.append(
      svgNode("path", {
        transform: "translate(1.2 1.2)",
        stroke: "#fff",
        "stroke-opacity": mode === "dark" ? 0.09 : 0.92,
        "stroke-width": 1.9,
      }),
    );
  }
  cuts.append(
    svgNode("path", {
      stroke: mode === "dark" ? "#cbd5e1" : "#64748b",
      "stroke-opacity": mode === "dark" ? 0.22 : 0.44,
      "stroke-width": mode === "dark" ? 1.5 : 1.65,
    }),
  );
  root.appendChild(cuts);
  cachedSquareCuts = cuts;
  if (showCuts.value) drawSeams(cuts, seedOffset, true);

  // Layer 3c: Conquered Topographic Watershed Inset (single merged clipPath + single <use href="#watershed">)
  const topoLayer = svgNode("g", { "pointer-events": "none", "data-layer": "content" });
  const capturedPaths = [];
  for (const task of taskList) {
    if (task.mapState !== "captured") continue;
    const shape = layout.coords.get(task.id);
    if (shape?.d) capturedPaths.push(shape.d);
  }
  if (capturedPaths.length) {
    const mergedClip = svgNode("clipPath", { id: "clip-captured-watershed" });
    mergedClip.appendChild(svgNode("path", { d: capturedPaths.join(" ") }));
    defs.appendChild(mergedClip);
    const inset = svgNode("g", {
      "clip-path": "url(#clip-captured-watershed)",
      "pointer-events": "none",
      class: "terrain-inset",
    });
    inset.appendChild(svgNode("use", { href: "#watershed" }));
    topoLayer.appendChild(inset);
  }
  root.appendChild(topoLayer);

  // Layer 4: Crisp 3-Tier Fractal Borders (grouped into minimal compound <path> nodes for fast SVG paint)
  const borderLayer = svgNode("g", { "data-layer": "content" });
  const fallbackSeamStroke = mode === "dark" ? "#94a3b8" : "#64748b";
  const seamOpacity = mode === "dark" ? "0.45" : "0.52";
  const seamsByStroke = new Map();
  for (let i = 0; i < xianSeams.length; i++) {
    const s = xianSeams[i];
    const strokeCol = junColors.get(s.junId)?.[mode]?.stroke || fallbackSeamStroke;
    let bucket = seamsByStroke.get(strokeCol);
    if (!bucket) {
      bucket = [];
      seamsByStroke.set(strokeCol, bucket);
    }
    bucket.push(s.pathStr);
  }
  for (const [strokeCol, parts] of seamsByStroke.entries()) {
    borderLayer.appendChild(
      svgNode("path", {
        d: parts.join(" "),
        class: "xian-seam",
        stroke: strokeCol,
        "stroke-opacity": seamOpacity,
      }),
    );
  }
  if (junBorders.length) {
    borderLayer.appendChild(
      svgNode("path", {
        d: junBorders.join(" "),
        class: "jun-border",
        stroke: mode === "dark" ? "rgba(226, 232, 240, 0.52)" : "rgba(30, 41, 59, 0.38)",
      }),
    );
  }
  for (const prov of provList) {
    const pb = byProv.get(prov.id);
    if (!pb?.outer.length) continue;
    const pal = prov[mode];
    const outerD = pb.outer.join(" ");
    const isFocusedBot = props.focusedBotId === prov.id;
    borderLayer.appendChild(svgNode("path", { d: outerD, class: "zhou-shadow" }));
    borderLayer.appendChild(svgNode("path", { d: outerD, class: "zhou-ink" }));
    const zhouCore = svgNode("path", {
      d: outerD,
      class: "zhou-core",
      stroke: pal.border,
      "stroke-width": isFocusedBot ? 3.2 : 2.2,
    });
    borderLayer.appendChild(zhouCore);
    const capEntry = renderIndex.capitals.get(prov.id);
    if (capEntry) capEntry.zhouCore = zhouCore;
  }
  if (interstate.length) {
    const interD = interstate.join(" ");
    borderLayer.appendChild(svgNode("path", { d: interD, class: "zhou-ink" }));
    borderLayer.appendChild(svgNode("path", { d: interD, class: "zhou-interstate-dots" }));
  }

  // Province Banners (州印铭牌 — constant screen size regardless of map zoom, placed in open coastal fog)
  const provinceBannerLayer = svgNode("g", { id: "province-banners", "data-layer": "content" });
  const initBannerScale = bannerCounterScale(cam.scale).toFixed(4);
  for (const prov of provList) {
    const anchor = bannerAnchors.get(prov.id);
    if (!anchor) continue;
    const pal = prov[mode];
    const { x: bx, y: by, ox, oy, bw, labelText } = anchor;
    const isFocusedBot = props.focusedBotId === prov.id;

    const g = svgNode("g", {
      transform: `translate(${bx.toFixed(1)}, ${by.toFixed(1)})`,
      class: `province-banner ${isFocusedBot ? "focused" : ""}`,
      "data-province-banner-id": prov.id,
      "data-hit-kind": "banner",
      style: "cursor:pointer",
    });
    const scaler = svgNode("g", {
      class: "banner-scaler",
      transform: `scale(${initBannerScale}) translate(${ox}, ${oy})`,
    });
    cachedBannerScalers.push({ el: scaler, ox, oy });
    const bannerRect = svgNode("rect", {
      x: -bw / 2,
      y: -15,
      width: bw,
      height: 30,
      rx: 15,
      fill: isFocusedBot
        ? pal.crest
        : mode === "dark"
          ? "rgba(12, 18, 30, 0.96)"
          : "rgba(255, 255, 255, 0.96)",
      stroke: pal.border,
      "stroke-width": isFocusedBot ? 2.6 : 2,
    });
    scaler.appendChild(bannerRect);
    const bannerCircle = svgNode("circle", { cx: -bw / 2 + 18, cy: 0, r: 9.5, fill: isFocusedBot ? "#ffffff" : pal.crest });
    scaler.appendChild(bannerCircle);
    const bannerShort = svgNode(
      "text",
      {
        x: -bw / 2 + 18,
        y: 3.5,
        "text-anchor": "middle",
        fill: isFocusedBot ? pal.crest : "#fff",
        "font-size": 10.5,
        "font-weight": 800,
      },
      prov.short,
    );
    scaler.appendChild(bannerShort);
    const bannerLabel = svgNode(
      "text",
      {
        x: -bw / 2 + 34,
        y: 4,
        fill: isFocusedBot ? "#ffffff" : pal.text,
        "font-size": 12,
        "font-weight": 800,
      },
      labelText,
    );
    scaler.appendChild(bannerLabel);
    g.appendChild(scaler);
    const capEntry = renderIndex.capitals.get(prov.id);
    if (capEntry) {
      capEntry.bannerG = g;
      capEntry.bannerRect = bannerRect;
      capEntry.bannerCircle = bannerCircle;
      capEntry.bannerShort = bannerShort;
      capEntry.bannerLabel = bannerLabel;
    }
    provinceBannerLayer.appendChild(g);
  }
  root.appendChild(borderLayer);

  // Layer 5: Marching Routes & Cross-Province Relays
  const roadLayer = svgNode("g", { "data-layer": "content" });
  const placedRoadPillRects = [];
  const landmarkObstacles = [];
  for (const shape of layout.coords.values()) {
    landmarkObstacles.push(
      { minX: shape.cx - 66, maxX: shape.cx + 66, minY: shape.cy + 10, maxY: shape.cy + 42 },
      { minX: shape.cx - 24, maxX: shape.cx + 24, minY: shape.cy - 34, maxY: shape.cy + 8 },
    );
  }
  const rectOverlap = (a, b) => {
    const ox = Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX);
    if (ox <= 0) return 0;
    const oy = Math.min(a.maxY, b.maxY) - Math.max(a.minY, b.minY);
    return oy > 0 ? ox * oy : 0;
  };
  function drawRoad({ from, to, kind, label, active, dimmed, chainId = "", taskId = "", taskIds = [], isRelayRoad = false }) {
    const dx = to.cx - from.cx;
    const dy = to.cy - from.cy;
    const dist = Math.hypot(dx, dy) || 1;
    const x1 = from.cx + (dx / dist) * 32;
    const y1 = from.cy + (dy / dist) * 32;
    const x2 = to.cx - (dx / dist) * 38;
    const y2 = to.cy - (dy / dist) * 38;
    const mx = (x1 + x2) / 2;
    const my = (y1 + y2) / 2;
    const nx = -dy / dist;
    const ny = dx / dist;
    const curve = kind === "retry" ? 22 : kind === "relay" ? -20 : 14;
    const cx = mx + nx * curve;
    const cy = my + ny * curve;
    const d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
    const isRetry = kind === "retry";
    const isRelay = kind === "relay";
    const detailCls = isRelay ? "" : "road-detail";

    const underEl = svgNode("path", { d, class: `march-road-under ${detailCls} ${dimmed ? "dimmed" : ""}` });
    const roadEl = svgNode("path", {
      d,
      class: `march-road ${detailCls} ${isRelay ? "relay" : active ? "active" : ""} ${isRetry ? "retry" : ""} ${dimmed ? "dimmed" : ""}`,
      "marker-end": isRelay ? "url(#arr-relay)" : isRetry ? "url(#arr-retry)" : active ? "url(#arr-active)" : "url(#arr-base)",
    });
    roadLayer.appendChild(underEl);
    roadLayer.appendChild(roadEl);

    const rawLabel = String(label || "").replace(/\s+/g, " ").trim();
    const displayLabel = truncateVisualText(rawLabel, 7);
    const normalOpacity = active || isRetry || isRelay ? "0.9" : "0.82";
    let pillG = null;
    let pillRectEl = null;
    let pillTextEl = null;
    if (displayLabel) {
      const ph = 15.5;
      const pw = Math.max(32, Math.min(88, Math.ceil(textVisualUnits(displayLabel) * 9.0 + 13)));
      const bezPt = (t) => {
        const u = 1 - t;
        return {
          x: u * u * x1 + 2 * u * t * cx + t * t * x2,
          y: u * u * y1 + 2 * u * t * cy + t * t * y2,
        };
      };
      const basePt = bezPt(0.5);
      const candidates = [
        { x: basePt.x, y: basePt.y, bias: 0 },
        { x: basePt.x + nx * 12, y: basePt.y + ny * 12, bias: 18 },
        { x: basePt.x - nx * 12, y: basePt.y - ny * 12, bias: 22 },
        { ...bezPt(0.42), bias: 28 },
        { ...bezPt(0.58), bias: 28 },
        { x: basePt.x + nx * 20, y: basePt.y + ny * 20, bias: 40 },
        { x: basePt.x - nx * 20, y: basePt.y - ny * 20, bias: 44 },
      ];
      let bestPos = candidates[0];
      let bestCost = Infinity;
      let bestRect = null;
      for (let ci = 0; ci < candidates.length; ci++) {
        const cand = candidates[ci];
        if (cand.bias >= bestCost) break;
        const rect = {
          minX: cand.x - pw / 2 - 2,
          maxX: cand.x + pw / 2 + 2,
          minY: cand.y - ph / 2 - 2,
          maxY: cand.y + ph / 2 + 2,
        };
        let cost = cand.bias;
        for (let oi = 0; oi < landmarkObstacles.length; oi++) {
          cost += rectOverlap(rect, landmarkObstacles[oi]) * 4;
          if (cost >= bestCost) break;
        }
        if (cost < bestCost) {
          for (let pi = 0; pi < placedRoadPillRects.length; pi++) {
            cost += rectOverlap(rect, placedRoadPillRects[pi]) * 3;
            if (cost >= bestCost) break;
          }
        }
        if (cost < bestCost) {
          bestCost = cost;
          bestPos = cand;
          bestRect = rect;
          if (bestCost === 0) break;
        }
      }
      if (bestRect) placedRoadPillRects.push(bestRect);

      const pillAttrs = {
        transform: `translate(${bestPos.x.toFixed(1)}, ${bestPos.y.toFixed(1)})`,
        class: "road-pill road-detail",
        style: chainId ? "cursor:pointer" : "pointer-events:none",
        opacity: dimmed ? "0.16" : normalOpacity,
      };
      if (chainId) {
        pillAttrs["data-hit-kind"] = "road-pill";
        pillAttrs["data-hit-chain-id"] = chainId;
        if (taskId) pillAttrs["data-hit-task-id"] = taskId;
      }
      pillG = svgNode("g", pillAttrs);
      const accentStroke = isRelay
        ? mode === "dark"
          ? "#f472b6"
          : "#be185d"
        : isRetry
          ? mode === "dark"
            ? "#fbbf24"
            : "#d97706"
          : active
            ? mode === "dark"
              ? "#60a5fa"
              : "#2860e1"
            : mode === "dark"
              ? "#94a3b8"
              : "#64748b";
      const textCol = isRelay
        ? mode === "dark"
          ? "#f9a8d4"
          : "#9d174d"
        : isRetry
          ? mode === "dark"
            ? "#fcd34d"
            : "#b45309"
          : active
            ? mode === "dark"
              ? "#93c5fd"
              : "#1d4ed8"
            : mode === "dark"
              ? "rgba(203, 213, 225, 0.88)"
              : "rgba(71, 85, 105, 0.88)";
      pillRectEl = svgNode("rect", {
        x: (-pw / 2).toFixed(1),
        y: (-ph / 2).toFixed(1),
        width: pw.toFixed(1),
        height: ph.toFixed(1),
        rx: (ph / 2).toFixed(2),
        fill: mode === "dark" ? "rgba(15, 23, 42, 0.8)" : "rgba(248, 250, 252, 0.86)",
        stroke: accentStroke,
        "stroke-width": 0.9,
        "stroke-opacity": isRelay || isRetry || active ? 0.56 : 0.36,
      });
      pillG.appendChild(pillRectEl);
      pillTextEl = svgNode(
        "text",
        { "text-anchor": "middle", y: 3, "font-size": 8.8, "font-weight": 600, fill: textCol },
        displayLabel,
      );
      pillG.appendChild(pillTextEl);
      if (rawLabel && rawLabel !== displayLabel) {
        pillG.appendChild(svgNode("title", {}, rawLabel));
      }
      roadLayer.appendChild(pillG);
    }
    renderIndex.roads.push({
      underEl,
      roadEl,
      pillEl: pillG,
      pillRectEl,
      pillTextEl,
      lastDisplayLabel: displayLabel,
      edgeKind: kind,
      targetTaskId: taskIds[0] || "",
      parentTaskId: taskIds[1] || "",
      normalOpacity,
      taskIds,
      isRelay: isRelayRoad || isRelay,
    });
  }

  for (const task of taskList) {
    if (!layout.coords.has(task.id)) continue;
    const st = task.mapState;
    if (task.parentId && layout.coords.has(task.parentId)) {
      const from = layout.coords.get(task.parentId);
      const to = layout.coords.get(task.id);
      const parentTask = taskById.get(task.parentId) || null;
      const edgeKind = task.edgeKind || "follow_up";
      drawRoad({
        from,
        to,
        kind: edgeKind,
        label: mapEdgeLabel(edgeKind, { task, parentTask }),
        active: st === "marching" || st === "beacon",
        dimmed: !matchesFilter(task) && !matchesFilter(parentTask || task),
        chainId: task.chainId || "",
        taskId: task.id,
        taskIds: [task.id, task.parentId],
      });
    } else if (st === "marching" || st === "beacon" || st === "camped") {
      // Active root tasks show an animated marching dashed route directly from their bot's 治所 (capital)!
      const capShape = layout.coords.get(capitalNodeId(task.provinceId));
      const to = layout.coords.get(task.id);
      if (capShape && to) {
        const launchKind = st === "beacon" ? "retry" : "attack";
        drawRoad({
          from: capShape,
          to,
          kind: launchKind,
          label: mapEdgeLabel(launchKind, { task }),
          active: st === "marching" || st === "beacon",
          dimmed: !matchesFilter(task),
          taskIds: [task.id],
        });
      }
    }
  }
  for (const rel of layout.relays) {
    const from = layout.coords.get(rel.fromId);
    const to = layout.coords.get(rel.toId);
    if (!from || !to) continue;
    const targetTask = taskById.get(rel.toId);
    drawRoad({
      from,
      to,
      kind: "relay",
      label: rel.label,
      active: true,
      dimmed: !!focusedChainId.value || (targetTask ? !matchesFilter(targetTask) : false),
      taskIds: targetTask ? [targetTask.id] : [],
      isRelayRoad: true,
    });
  }
  root.appendChild(roadLayer);

  // Layer 6: Landmarks — Capitals (治所) & Task Cities (城池)
  const landmarkLayer = svgNode("g", { "data-layer": "content" });

  // 6a. Bot State Capitals (治所)
  for (const prov of provList) {
    const cid = capitalNodeId(prov.id);
    const pos = layout.coords.get(cid);
    if (!pos) continue;
    const pal = prov[mode];
    const provTasks = tasksByProv.get(prov.id) || [];
    const isFocusedBot = props.focusedBotId === prov.id;
    const dimmed = !!focusedChainId.value;

    const g = svgNode("g", {
      transform: `translate(${pos.cx.toFixed(1)}, ${pos.cy.toFixed(1)})`,
      class: `capital-hit ${dimmed ? "dimmed" : ""} ${isFocusedBot ? "active" : ""}`,
      "data-map-bot-id": prov.id,
      "data-hit-kind": "capital-hit",
    });
    hoveredNodes.hits.set(cid, g);

    // Active command halo or replying pulse
    let ringEl = null;
    if (isFocusedBot) {
      ringEl = svgNode("circle", {
        cx: 0,
        cy: -14,
        r: 36,
        class: "capital-focus-ring",
        stroke: pal.border,
      });
      g.appendChild(ringEl);
    } else if (prov.running) {
      ringEl = svgNode("circle", {
        cx: 0,
        cy: -14,
        r: 33,
        class: "capital-pulse-ring",
        stroke: pal.border,
      });
      g.appendChild(ringEl);
    }

    // Bot's own 64×64 pixel citizen standing on a refined cartographic compass dais (罗盘御台)
    const glyph = svgNode("g", { class: "city-glyph capital-pixel-glyph", transform: "translate(0, -14)" });
    // Soft dais floor medallion
    const daisOuter = svgNode("ellipse", {
      cx: 0,
      cy: 21,
      rx: 29,
      ry: 10.5,
      fill: mode === "dark" ? "rgba(15, 23, 42, 0.56)" : "rgba(255, 255, 255, 0.84)",
      stroke: pal.border,
      "stroke-width": isFocusedBot ? 2 : 1.35,
      "stroke-opacity": isFocusedBot ? 0.95 : 0.62,
    });
    glyph.appendChild(daisOuter);
    glyph.appendChild(
      svgNode("ellipse", {
        cx: 0,
        cy: 21,
        rx: 22.5,
        ry: 7.5,
        fill: "none",
        stroke: pal.border,
        "stroke-width": 0.9,
        "stroke-opacity": 0.36,
      }),
    );
    // Subtle 4-point cardinal compass ticks on the dais rim (E/W/N/S)
    const compassTicks = svgNode("path", {
      d: "M -34 21 L -28 19.3 L -28 22.7 Z M 34 21 L 28 19.3 L 28 22.7 Z M 0 9 L -2 12 L 2 12 Z M 0 33.5 L -2 30.5 L 2 30.5 Z",
      fill: pal.border,
      "fill-opacity": isFocusedBot ? 0.9 : 0.65,
    });
    glyph.appendChild(compassTicks);
    // Ground contact shadow right beneath the pixel citizen's boots
    glyph.appendChild(
      svgNode("ellipse", {
        cx: 0,
        cy: 21.5,
        rx: 15,
        ry: 4.5,
        fill: "rgba(0,0,0,0.22)",
      }),
    );

    const portraitSize = 50;
    const portraitY = -29;
    const avatarTheme = mode === "dark" ? "ink-dark" : "light";
    const portraitRole = prov.pixel?.role || "";
    const portraitHex = prov.pixel?.hex || prov.hex || "#3878fb";
    const portraitUrl = getPixelAvatarImageUrl(portraitRole, portraitHex, avatarTheme);
    const portraitWrap = svgNode("g", {
      class: "capital-portrait-wrap",
      ...(prov.sleeping ? { opacity: "0.7" } : {}),
    });
    const portraitRimEl = svgNode("circle", {
      cx: 0,
      cy: -4,
      r: 25.5,
      fill: getMangaAvatarBackdropCss(portraitHex, avatarTheme),
      stroke: pal.border,
      "stroke-width": isFocusedBot ? 2.4 : 1.85,
    });
    portraitWrap.appendChild(portraitRimEl);
    const portraitImgEl = svgNode("image", {
      ...(portraitUrl ? { href: portraitUrl } : {}),
      x: (-portraitSize / 2).toFixed(2),
      y: portraitY.toFixed(2),
      width: portraitSize,
      height: portraitSize,
      preserveAspectRatio: "xMidYMid slice",
      "clip-path": "url(#clip-capital-portrait)",
    });
    portraitWrap.appendChild(portraitImgEl);
    portraitWrap.appendChild(
      svgNode("circle", {
        cx: 0,
        cy: -4,
        r: 24.8,
        fill: "none",
        stroke: mode === "dark" ? "rgba(255, 255, 255, 0.22)" : "rgba(255, 255, 255, 0.72)",
        "stroke-width": 1.1,
      }),
    );
    glyph.appendChild(portraitWrap);

    if (prov.sleeping) {
      glyph.appendChild(svgNode("circle", { cx: 22, cy: -20, r: 7.5, fill: "#64748b", stroke: "#fff", "stroke-width": 1.4 }));
      glyph.appendChild(
        svgNode("text", { x: 22, y: -16.8, "text-anchor": "middle", fill: "#fff", "font-size": 8.5, "font-weight": 800 }, "眠"),
      );
    } else if (prov.running) {
      glyph.appendChild(svgNode("circle", { cx: 22, cy: -20, r: 7.5, fill: pal.crest, stroke: "#fff", "stroke-width": 1.4 }));
      glyph.appendChild(
        svgNode("text", { x: 22, y: -16.8, "text-anchor": "middle", fill: "#fff", "font-size": 8.5, "font-weight": 800 }, "令"),
      );
    }
    g.appendChild(glyph);

    // Capital Nameplate (shown in detail LOD so subtitle text never renders too small in overview)
    const capTitle = prov.name.length > 9 ? prov.name.slice(0, 8) + "…" : prov.name;
    const plateW = Math.max(126, Math.min(172, capTitle.length * 12 + 56));
    const plateWrap = svgNode("g", { class: "capital-plate-wrap" });
    const plateRect = svgNode("rect", {
      x: -plateW / 2,
      y: 14,
      width: plateW,
      height: 29,
      rx: 8,
      class: `capital-plate ${isFocusedBot ? "focused-plate" : ""}`,
      fill: isFocusedBot
        ? pal.crest
        : mode === "dark"
          ? "rgba(12, 18, 30, 0.96)"
          : "rgba(255, 255, 255, 0.96)",
      stroke: pal.border,
      "stroke-width": isFocusedBot ? 2.2 : 1.7,
    });
    plateWrap.appendChild(plateRect);
    const plateTitle = svgNode(
      "text",
      {
        x: 0,
        y: 27,
        "text-anchor": "middle",
        fill: isFocusedBot ? "#ffffff" : mode === "dark" ? "#f8fafc" : "#15181e",
        "font-size": 11.5,
        "font-weight": 800,
      },
      capTitle,
    );
    plateWrap.appendChild(plateTitle);
    const plateSub = svgNode(
      "text",
      {
        x: 0,
        y: 39,
        "text-anchor": "middle",
        fill: isFocusedBot ? "rgba(255,255,255,0.88)" : pal.text,
        "font-size": 9.5,
        "font-weight": 700,
      },
      isFocusedBot ? "已选中 · 发号施令中" : `治所 · ${provTasks.length} 城 · 点击发令`,
    );
    plateWrap.appendChild(plateSub);
    g.appendChild(plateWrap);

    const capEntry = renderIndex.capitals.get(prov.id);
    if (capEntry) {
      capEntry.hitG = g;
      capEntry.ringEl = ringEl;
      capEntry.ringBefore = glyph;
      capEntry.daisOuter = daisOuter;
      capEntry.compassTicks = compassTicks;
      capEntry.portraitRimEl = portraitRimEl;
      capEntry.portraitImgEl = portraitImgEl;
      capEntry.portraitRole = portraitRole;
      capEntry.portraitHex = portraitHex;
      capEntry.portraitTheme = avatarTheme;
      capEntry.plateRect = plateRect;
      capEntry.plateTitle = plateTitle;
      capEntry.plateSub = plateSub;
    }
    landmarkLayer.appendChild(g);
  }

  // 6b. Task Cities (任务城池)
  for (const task of taskList) {
    const pos = layout.coords.get(task.id);
    if (!pos) continue;
    const jPal = junColors.get(junIdOf(task))[mode];
    const st = task.mapState;
    const lifecycleTint = LIFECYCLE_TERRITORY_TINTS[st]?.[mode];
    const dimmed = !matchesFilter(task);

    const g = svgNode("g", {
      transform: `translate(${pos.cx.toFixed(1)}, ${pos.cy.toFixed(1)})`,
      class: `city-hit ${dimmed ? "dimmed" : ""} ${st === "cancelled" ? "city-cancelled" : ""}`,
      "data-map-task-id": task.id,
      "data-hit-kind": "city-hit",
    });
    hoveredNodes.hits.set(task.id, g);
    const taskEntry = renderIndex.taskTiles.get(task.id);
    if (taskEntry) taskEntry.cityHit = g;

    if (st === "beacon") {
      g.appendChild(svgNode("circle", { cx: 0, cy: -10, r: 28, class: "beacon-ring" }));
    } else if (st === "marching") {
      g.appendChild(svgNode("circle", { cx: 0, cy: -10, r: 29, class: "marching-ring" }));
      g.appendChild(svgNode("circle", { cx: 0, cy: -10, r: 24, class: "marching-ring-inner" }));
    }

    const glyph = svgNode("g", { class: "city-glyph", transform: "translate(0, -10)" });
    const castleFill = lifecycleTint
      ? lifecycleTint.castle
      : st === "camped"
        ? mode === "dark"
          ? "#475569"
          : "#64748b"
        : jPal.castle;
    const castleHoverFill = lifecycleTint
      ? lifecycleTint.castleHover
      : st === "camped"
        ? mode === "dark"
          ? "#64748b"
          : "#475569"
        : jPal.castleHover;
    const castleStroke = mode === "dark" ? "#0f172a" : "#ffffff";

    glyph.appendChild(svgNode("ellipse", { cx: 0, cy: 17, rx: 22, ry: 7, fill: "rgba(15,23,42,0.16)" }));

    if (st === "camped") {
      // War tent (排队中)
      glyph.appendChild(
        svgNode("path", {
          d: "M -18 14 L 0 -12 L 18 14 Z",
          class: "city-castle",
          style: `--castle-hover:${castleHoverFill};`,
          fill: castleFill,
          stroke: castleStroke,
          "stroke-width": 2,
          "stroke-linejoin": "round",
        }),
      );
      glyph.appendChild(svgNode("path", { d: "M -5 14 L 0 2 L 5 14 Z", fill: castleStroke, opacity: 0.55 }));
    } else if (st === "marching") {
      // Active siege / under-construction stronghold (进攻中 — visually distinct from completed peaceful castle!)
      glyph.appendChild(
        svgNode("path", {
          d: "M -20 15 L -20 -1 L -13 -1 L -13 -7 L -5 -7 L -5 1 L 5 1 L 5 -7 L 13 -7 L 13 -1 L 20 -1 L 20 15 Z",
          class: "city-castle",
          style: `--castle-hover:${castleHoverFill};`,
          fill: castleFill,
          stroke: mode === "dark" ? "#93c5fd" : "#1d4ed8",
          "stroke-width": 2,
          "stroke-linejoin": "round",
          "stroke-dasharray": "4 2",
        }),
      );
      // Assault war banner
      glyph.appendChild(
        svgNode("path", {
          d: "M 0 1 L 0 -24 L 15 -19 L 0 -13",
          fill: "#2860e1",
          stroke: "#ffffff",
          "stroke-width": 1.4,
          "stroke-linejoin": "round",
        }),
      );
      glyph.appendChild(svgNode("path", { d: "M -4 15 L -4 7 A 4 4 0 0 1 4 7 L 4 15 Z", fill: castleStroke, opacity: 0.8 }));
    } else if (st === "cancelled") {
      // Abandoned ruins (撤军弃城)
      glyph.appendChild(
        svgNode("path", {
          d: "M -18 14 L -18 -2 L -11 -2 L -11 4 L -4 -6 L 4 2 L 10 -4 L 18 4 L 18 14 Z",
          class: "city-castle",
          style: `--castle-hover:${castleHoverFill};`,
          fill: castleFill,
          stroke: castleStroke,
          "stroke-width": 1.8,
          "stroke-linejoin": "round",
          opacity: 0.78,
        }),
      );
    } else if (st === "stopped") {
      // Halted camp bastion (休兵停驻)
      glyph.appendChild(
        svgNode("path", {
          d: "M -17 15 L -17 -4 L -10 -4 L -10 -8 L 10 -8 L 10 -4 L 17 -4 L 17 15 Z",
          class: "city-castle",
          style: `--castle-hover:${castleHoverFill};`,
          fill: castleFill,
          stroke: castleStroke,
          "stroke-width": 2,
          "stroke-linejoin": "round",
        }),
      );
      glyph.appendChild(svgNode("rect", { x: -4.5, y: 3, width: 3.2, height: 8, rx: 1, fill: castleStroke, opacity: 0.85 }));
      glyph.appendChild(svgNode("rect", { x: 1.3, y: 3, width: 3.2, height: 8, rx: 1, fill: castleStroke, opacity: 0.85 }));
    } else if (st === "sealed") {
      // Sealed archive fortress (已封存)
      glyph.appendChild(
        svgNode("path", {
          d: "M -19 15 L -19 -5 L -12 -11 L 12 -11 L 19 -5 L 19 15 Z",
          class: "city-castle",
          style: `--castle-hover:${castleHoverFill};`,
          fill: castleFill,
          stroke: mode === "dark" ? "#64748b" : "#cbd5e1",
          "stroke-width": 1.8,
          "stroke-linejoin": "round",
        }),
      );
      glyph.appendChild(svgNode("rect", { x: -5, y: 3, width: 10, height: 12, rx: 2, fill: mode === "dark" ? "#94a3b8" : "#cbd5e1", opacity: 0.55 }));
    } else if (st === "failed") {
      // Breached tower (攻城受挫)
      glyph.appendChild(
        svgNode("path", {
          d: "M -18 15 L -18 -7 L -10 -7 L -7 -1 L -2 -10 L 5 -3 L 10 -9 L 18 -4 L 18 15 Z",
          class: "city-castle",
          style: `--castle-hover:${castleHoverFill};`,
          fill: castleFill,
          stroke: castleStroke,
          "stroke-width": 2,
          "stroke-linejoin": "round",
        }),
      );
      glyph.appendChild(svgNode("path", { d: "M -4 15 L -4 6 A 4 4 0 0 1 4 6 L 4 15 Z", fill: castleStroke, opacity: 0.72 }));
    } else if (task.chainSeq === 1 || !task.parentId) {
      // Primary castle (主城)
      glyph.appendChild(
        svgNode("path", {
          d: "M -22 15 L -22 -4 L -16 -4 L -16 -9 L -10 -9 L -10 -4 L -6 -4 L -6 -16 L 6 -16 L 6 -4 L 10 -4 L 10 -9 L 16 -9 L 16 -4 L 22 -4 L 22 15 Z",
          class: "city-castle",
          style: `--castle-hover:${castleHoverFill};`,
          fill: castleFill,
          stroke: castleStroke,
          "stroke-width": 2,
          "stroke-linejoin": "round",
        }),
      );
      glyph.appendChild(svgNode("path", { d: "M -4 15 L -4 6 A 4 4 0 0 1 4 6 L 4 15 Z", fill: castleStroke, opacity: 0.78 }));
    } else {
      // County fortress (分城)
      glyph.appendChild(
        svgNode("path", {
          d: "M -17 15 L -17 -6 L -11 -6 L -11 -11 L -5 -11 L -5 -6 L 5 -6 L 5 -11 L 11 -11 L 11 -6 L 17 -6 L 17 15 Z",
          class: "city-castle",
          style: `--castle-hover:${castleHoverFill};`,
          fill: castleFill,
          stroke: castleStroke,
          "stroke-width": 2,
          "stroke-linejoin": "round",
        }),
      );
      glyph.appendChild(svgNode("rect", { x: -3.5, y: 4, width: 7, height: 11, rx: 3.5, fill: castleStroke, opacity: 0.75 }));
    }

    // Status emblem above city
    if (st === "beacon") {
      glyph.appendChild(
        svgNode("path", {
          d: "M 0 -32 C 4 -26, 8 -23, 8 -18 C 8 -13.5, 4.5 -10, 0 -10 C -4.5 -10, -8 -13.5, -8 -18 C -8 -23, -3 -26, 0 -32 Z",
          fill: "#ef4444",
          stroke: "#fef08a",
          "stroke-width": 1.6,
        }),
      );
    } else if (st === "captured") {
      glyph.appendChild(
        svgNode("path", {
          d: "M 0 -16 L 0 -30 L 13 -25.5 L 0 -21",
          fill: "#16a34a",
          stroke: "#fff",
          "stroke-width": 1.4,
          "stroke-linejoin": "round",
        }),
      );
    } else if (st === "marching") {
      glyph.appendChild(svgNode("circle", { cx: 14, cy: -16, r: 7.5, fill: "#2860e1", stroke: "#fff", "stroke-width": 1.6 }));
      glyph.appendChild(
        svgNode("text", { x: 14, y: -12.5, "text-anchor": "middle", fill: "#fff", "font-size": 9, "font-weight": 800 }, "攻"),
      );
    } else if (st === "sealed") {
      glyph.appendChild(
        svgNode("rect", { x: -8.5, y: -28, width: 17, height: 17, rx: 3.5, fill: "#6b1d28", stroke: "#e2e8f0", "stroke-width": 1.3 }),
      );
      glyph.appendChild(
        svgNode("text", { x: 0, y: -16, "text-anchor": "middle", fill: "#f8fafc", "font-size": 10, "font-weight": 900 }, "封"),
      );
    } else if (st === "stopped") {
      glyph.appendChild(svgNode("circle", { cx: 14, cy: -14, r: 7.5, fill: "#64748b", stroke: "#fff", "stroke-width": 1.5 }));
      glyph.appendChild(
        svgNode("text", { x: 14, y: -10.5, "text-anchor": "middle", fill: "#fff", "font-size": 8.8, "font-weight": 800 }, "停"),
      );
    } else if (st === "cancelled") {
      glyph.appendChild(svgNode("circle", { cx: 14, cy: -12, r: 7.5, fill: "#64748b", stroke: "#fff", "stroke-width": 1.4 }));
      glyph.appendChild(
        svgNode("text", { x: 14, y: -8.5, "text-anchor": "middle", fill: "#fff", "font-size": 8.8, "font-weight": 800 }, "撤"),
      );
    } else if (st === "failed") {
      glyph.appendChild(svgNode("circle", { cx: 14, cy: -15, r: 8, fill: "#dc2626", stroke: "#fef2f2", "stroke-width": 1.5 }));
      glyph.appendChild(
        svgNode("text", { x: 14, y: -11.3, "text-anchor": "middle", fill: "#fff", "font-size": 10.5, "font-weight": 900 }, "!"),
      );
    }

    if (task.chainSeq) {
      glyph.appendChild(
        svgNode("circle", {
          cx: -19,
          cy: -14,
          r: 9,
          fill: mode === "dark" ? "#0f172a" : "#ffffff",
          stroke: jPal.stroke,
          "stroke-width": 1.5,
        }),
      );
      glyph.appendChild(
        svgNode("text", { x: -19, y: -10.5, "text-anchor": "middle", fill: jPal.label, "font-size": 9.5, "font-weight": 800 }, `#${task.chainSeq}`),
      );
    }
    g.appendChild(glyph);

    // City Nameplate (adapted to visual width & cell cavity, centered inside the cell)
    const prog = task.progressBar;
    const minPlateW = st === "marching" ? 116 : 94;
    const maxPlateW = pos.inscribedW ? Math.max(minPlateW, Math.min(144, Math.round(pos.inscribedW * 0.96))) : 144;
    const maxTitleUnits = Math.max(6.5, (maxPlateW - 20) / 11.2);
    const displayCityTitle = truncateVisualText(task.fullTitle, Math.min(11, maxTitleUnits));
    const labelUnits = textVisualUnits(displayCityTitle);
    const plateW = Math.max(minPlateW, Math.min(maxPlateW, Math.ceil(labelUnits * 11.2 + 20)));
    const plateH = st === "marching" ? 34 : 25;
    const plateStroke =
      st === "beacon"
        ? "#d97706"
        : st === "marching"
          ? "#2860e1"
          : st === "failed"
            ? "#dc2626"
            : st === "sealed"
              ? mode === "dark"
                ? "#475569"
                : "#64748b"
              : mode === "dark"
                ? "rgba(148,163,184,0.34)"
                : "rgba(100,116,139,0.3)";
    const plateFill =
      st === "sealed"
        ? mode === "dark"
          ? "rgba(15, 20, 30, 0.94)"
          : "rgba(241, 245, 249, 0.95)"
        : mode === "dark"
          ? "rgba(12, 18, 30, 0.92)"
          : "rgba(255, 255, 255, 0.96)";
    g.appendChild(
      svgNode("rect", {
        x: (-plateW / 2).toFixed(1),
        y: 12,
        width: plateW,
        height: plateH,
        rx: 7,
        class: "city-plate",
        fill: plateFill,
        stroke: plateStroke,
        "stroke-width": st === "beacon" || st === "failed" ? 1.6 : 1.1,
        ...(st === "stopped" || st === "cancelled" ? { "stroke-dasharray": "4 2.5" } : {}),
      }),
    );
    g.appendChild(
      svgNode(
        "text",
        {
          x: 0,
          y: st === "marching" ? 27.3 : 28.3,
          "text-anchor": "middle",
          fill:
            st === "cancelled" || st === "sealed"
              ? mode === "dark"
                ? "#94a3b8"
                : "#64748b"
              : mode === "dark"
                ? "#f8fafc"
                : "#15181e",
          "font-size": 11,
          "font-weight": 700,
          ...(st === "cancelled" ? { "text-decoration": "line-through" } : {}),
        },
        displayCityTitle,
      ),
    );

    if (st === "marching") {
      g.appendChild(
        svgNode("rect", {
          x: -48,
          y: 35,
          width: 96,
          height: 4.5,
          rx: 2.25,
          class: "marching-bar-track",
          fill: mode === "dark" ? "#2a3750" : "#d6e2f7",
        }),
      );
      const pct = prog ? Math.min(100, Math.max(0, prog.percent)) : 0;
      if (pct > 0) {
        const barFillEl = svgNode("rect", {
          x: -48,
          y: 35,
          width: (96 * pct) / 100,
          height: 4.5,
          rx: 2.25,
          class: "marching-bar-fill",
          fill: mode === "dark" ? "#4c8dff" : "#2860e1",
        });
        g.appendChild(barFillEl);
        if (taskEntry) taskEntry.barFillEl = barFillEl;
      }
    }

    if (st === "beacon") {
      const brief = task.intel.length > 14 ? task.intel.slice(0, 13) + "…" : task.intel;
      const briefG = svgNode("g", { class: "beacon-brief-pill" });
      briefG.appendChild(
        svgNode("rect", { x: -68, y: 41, width: 136, height: 19, rx: 9.5, fill: "#f59e0b", stroke: "#fef3c7", "stroke-width": 1.1 }),
      );
      const beaconTextEl = svgNode(
        "text",
        { x: 0, y: 53.5, "text-anchor": "middle", fill: "#111827", "font-size": 9.8, "font-weight": 800 },
        `🔥 ${brief}`,
      );
      briefG.appendChild(beaconTextEl);
      if (taskEntry) taskEntry.beaconTextEl = beaconTextEl;
      g.appendChild(briefG);
    }

    landmarkLayer.appendChild(g);
  }
  root.appendChild(landmarkLayer);

  // Layer 7: Paradox-Style Cartographic Requirement Labels (visible when zoomed out in Overview LOD)
  const junLabelLayer = svgNode("g", { id: "jun-labels", "data-layer": "content" });
  const initJunScale = junLabelCounterScale(cam.scale).toFixed(4);
  for (const [jid, area] of junAreas.entries()) {
    const jPal = junColors.get(jid)?.[mode];
    if (!jPal) continue;
    const meta = junMetaById.value.get(jid);
    const title = meta?.title || area.tasks[0]?.fullTitle || "";
    const st = area.dominantState;
    const showBadge = area.isChain || ["beacon", "marching", "failed", "sealed", "stopped"].includes(st);
    const { lines, fontSize } = fitCartographicText(title, area, showBadge);
    if (!lines.length) continue;

    const anyMatch = area.tasks.some((t) => matchesFilter(t));
    const dimmed = !anyMatch;
    const isMutedState = st === "sealed" || st === "cancelled" || st === "stopped";
    const textFill = isMutedState
      ? mode === "dark"
        ? "#cbd5e1"
        : "#334155"
      : mode === "dark"
        ? "#f8fafc"
        : jPal.label;
    const haloStroke = mode === "dark" ? "rgba(11, 17, 28, 0.9)" : "rgba(255, 255, 255, 0.9)";

    const g = svgNode("g", {
      transform: `translate(${area.cx.toFixed(1)}, ${area.cy.toFixed(1)})`,
      class: `jun-label-hit ${dimmed ? "dimmed" : ""} ${area.isChain ? "is-chain" : "is-single"}`,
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

    const lineHeight = fontSize * 1.22;
    const bh = 19;
    const badgeGap = 6;
    const textVisH = (lines.length - 1) * lineHeight + fontSize;
    const totalVisH = showBadge ? textVisH + badgeGap + bh : textVisH;
    const topY = -totalVisH / 2;
    const firstY = topY + fontSize * 0.85;

    for (let i = 0; i < lines.length; i++) {
      const y = firstY + i * lineHeight;
      rotG.appendChild(
        svgNode(
          "text",
          {
            x: 0,
            y: y.toFixed(1),
            "text-anchor": "middle",
            class: "jun-title-text",
            fill: textFill,
            stroke: haloStroke,
            "stroke-width": (fontSize * 0.17).toFixed(1),
            "stroke-linejoin": "round",
            "paint-order": "stroke fill",
            "font-size": fontSize,
            "font-weight": area.isChain ? 800 : 700,
            "letter-spacing": area.isChain ? "0.03em" : "0.01em",
            ...(st === "cancelled" ? { "text-decoration": "line-through" } : {}),
          },
          lines[i],
        ),
      );
    }

    // Compact cartographic status / city-count pill symmetrically centered below title lines
    const badgeY = topY + textVisH + badgeGap + bh / 2;
    const canRename = Boolean(meta?.controllableTask && props.renameChain);
    if (showBadge) {
      let badgeText = "";
      let badgeBg = mode === "dark" ? "rgba(15, 23, 42, 0.86)" : "rgba(255, 255, 255, 0.9)";
      let badgeStroke = jPal.stroke;
      let badgeColor = mode === "dark" ? "#e2e8f0" : jPal.label;

      if (area.counts.beacon > 0) {
        badgeText = area.isChain ? `🔥 ${area.counts.beacon} 待处理 · ${area.counts.total} 城` : "🔥 待处理";
        badgeBg = "#f59e0b";
        badgeStroke = "#fef3c7";
        badgeColor = "#111827";
      } else if (area.counts.marching > 0) {
        const allDeferred = area.tasks.every((t) => t.status === "deferred");
        badgeText = area.isChain
          ? `⚔ ${allDeferred ? "等待外部" : "进行中"} · ${area.counts.total} 城`
          : allDeferred
            ? "⚔ 等待外部"
            : "⚔ 执行中";
        badgeBg = mode === "dark" ? "rgba(37, 99, 235, 0.92)" : "#2860e1";
        badgeStroke = mode === "dark" ? "#93c5fd" : "#dbeafe";
        badgeColor = "#ffffff";
      } else if (st === "failed") {
        badgeText = area.isChain ? `! 受挫 · ${area.counts.total} 城` : "! 受挫";
        badgeBg = "#dc2626";
        badgeStroke = "#fee2e2";
        badgeColor = "#ffffff";
      } else if (st === "sealed") {
        badgeText = area.isChain ? `封存 · ${area.counts.total} 城` : "已封存";
        badgeBg = mode === "dark" ? "rgba(30, 41, 59, 0.9)" : "#e2e8f0";
        badgeStroke = "#64748b";
        badgeColor = mode === "dark" ? "#cbd5e1" : "#334155";
      } else if (st === "stopped") {
        badgeText = area.isChain ? `已停止 · ${area.counts.total} 城` : "已停止";
        badgeBg = mode === "dark" ? "rgba(30, 41, 59, 0.88)" : "#f1f5f9";
        badgeStroke = "#64748b";
        badgeColor = mode === "dark" ? "#cbd5e1" : "#475569";
      } else if (area.isChain) {
        badgeText =
          area.counts.captured > 0 && area.counts.captured < area.counts.total
            ? `${area.counts.captured}/${area.counts.total} 城`
            : `${area.counts.total} 城`;
      }

      const bw = Math.max(46, Math.ceil(textVisualUnits(badgeText) * 10.6 + 18));
      const badgeG = svgNode("g", { transform: `translate(0, ${badgeY.toFixed(1)})`, class: "jun-meta-pill" });
      badgeG.appendChild(
        svgNode("rect", {
          x: (-bw / 2).toFixed(1),
          y: (-bh / 2).toFixed(1),
          width: bw.toFixed(1),
          height: bh,
          rx: bh / 2,
          fill: badgeBg,
          stroke: badgeStroke,
          "stroke-width": 1.25,
        }),
      );
      badgeG.appendChild(
        svgNode(
          "text",
          {
            x: 0,
            y: 3.5,
            "text-anchor": "middle",
            fill: badgeColor,
            "font-size": 10,
            "font-weight": 800,
          },
          badgeText,
        ),
      );
      if (canRename) {
        const editX = bw / 2 + 13;
        const editG = svgNode("g", {
          transform: `translate(${editX.toFixed(1)}, 0)`,
          class: "jun-rename-btn",
          "data-rename-jun-id": jid,
          "data-hit-kind": "jun-rename",
        });
        editG.appendChild(
          svgNode("circle", {
            cx: 0,
            cy: 0,
            r: 9.5,
            fill: mode === "dark" ? "rgba(15, 23, 42, 0.94)" : "rgba(255, 255, 255, 0.96)",
            stroke: jPal.stroke,
            "stroke-width": 1.2,
          }),
        );
        editG.appendChild(
          svgNode(
            "text",
            { x: 0, y: 3.4, "text-anchor": "middle", fill: jPal.label, "font-size": 10, "font-weight": 800 },
            "✎",
          ),
        );
        editG.appendChild(svgNode("title", {}, "调整统一需求名称"));
        badgeG.appendChild(editG);
      }
      rotG.appendChild(badgeG);
    }

    junLabelLayer.appendChild(g);
  }
  root.appendChild(junLabelLayer);
  root.appendChild(provinceBannerLayer);
  // Single atomic mount of the completed detached SVG tree
  if (typeof svg.replaceChildren === "function") {
    svg.replaceChildren(defs, root);
  } else {
    svg.innerHTML = "";
    svg.appendChild(defs);
    svg.appendChild(root);
  }
  lastRenderStructKey = renderStructKey.value;
  lastBannerScaleStr = initBannerScale;
  lastJunScaleStr = initJunScale;
  syncSvgAnimationPlayback();
}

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
  let restoredFromSaved = false;
  if (gid !== lastGroupId) {
    if (lastGroupId) saveViewState(lastGroupId);
    cancelActiveFlip();
    lastGroupId = gid;
    previousCells = loadPersistedCells(gid);
    lastLayout = null;
    lastTopologyKey = "";
    lastPiecesKey = "";
    hasDeferredInitialLoad = false;
    if (restoreViewState(gid)) {
      restoredFromSaved = true;
    } else {
      hasFittedOnce = false;
      hasPlayedEntrance = false;
      activeFilter.value = "all";
      focusedChainId.value = "";
      focusedChainName.value = "";
      previousTaskSnapshot = new Map();
    }
  }

  const nextTasks = flatTasks.value;
  const awaitingTasks = Boolean(props.loading && nextTasks.length === 0);
  if (awaitingTasks) hasDeferredInitialLoad = true;
  if (focusedChainId.value && nextTasks.length > 0 && !junMetaById.value.has(focusedChainId.value)) {
    focusedChainId.value = "";
    focusedChainName.value = "";
  }
  const effectiveRefit = refit && !restoredFromSaved;
  const hadBaseline = !awaitingTasks && (previousTaskSnapshot.size > 0 || hasFittedOnce);
  const addedIds = new Set();
  const capturedIds = new Set();
  const statusChangedIds = new Set();
  const removedIds = new Set();
  const vanishedShapes = [];
  const nextIds = new Set(nextTasks.map((t) => t.id));

  if (hadBaseline) {
    for (const t of nextTasks) {
      const prev = previousTaskSnapshot.get(t.id);
      if (!prev) {
        addedIds.add(t.id);
      } else if (prev.status !== t.status) {
        if (t.status === "done") capturedIds.add(t.id);
        else statusChangedIds.add(t.id);
      }
    }
    for (const [oldId, prev] of previousTaskSnapshot.entries()) {
      if (!nextIds.has(oldId)) {
        removedIds.add(oldId);
        vanishedShapes.push(prev);
      }
    }
  }

  const changedIds = new Set([...addedIds, ...capturedIds, ...statusChangedIds, ...removedIds]);
  // Fast zero-wipe patch path for streaming progress/plan/intel updates when structure & statuses are unchanged
  if (
    !effectiveRefit &&
    hasFittedOnce &&
    !awaitingTasks &&
    changedIds.size === 0 &&
    hasPlayedEntrance &&
    cachedWorldRoot?.isConnected &&
    lastRenderStructKey === renderStructKey.value &&
    lastTopologyKey === topologyKey.value &&
    patchVolatileTaskDetails(provinces.value, nextTasks)
  ) {
    return;
  }
  const svg = svgEl.value;
  const vp = viewportEl.value;
  const mode = mapMode.value;
  const reducedMotion = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  const vpRect = getViewportRect();
  const vpW = Math.round(vpRect?.width || vp?.clientWidth || 0);
  const vpH = Math.round(vpRect?.height || vp?.clientHeight || 0);
  const canCanvas =
    !reducedMotion &&
    !!svg &&
    vpW > 40 &&
    vpH > 40 &&
    typeof Path2D !== "undefined" &&
    typeof DOMMatrix !== "undefined" &&
    typeof XMLSerializer !== "undefined";
  const canFlip = hadBaseline && !restoredFromSaved && !!cachedWorldRoot && changedIds.size > 0 && !effectiveRefit && canCanvas;

  let oldMarkup = "";
  let beforePieces = [];
  let snapW = 0;
  let snapH = 0;
  if (canFlip) {
    cancelActiveFlip();
    stopInertia();
    applyTransform(true);
    snapW = vpW;
    snapH = vpH;
    beforePieces = [...lastPieces];
    oldMarkup = serializeSvgSnapshot(svg, snapW, snapH, mode);
  } else {
    cancelActiveFlip();
  }

  renderWorld({ refit: effectiveRefit || !hasFittedOnce, deferCommit: awaitingTasks });

  // Entrance jigsaw drop-in animation when entering the territory map (once data is ready)
  const shouldPlayEntrance =
    !hasPlayedEntrance &&
    !canFlip &&
    canCanvas &&
    lastPieces.length > 0 &&
    (!props.loading || nextTasks.length > 0);
  if (shouldPlayEntrance) {
    hasPlayedEntrance = true;
    applyTransform(true);
    const seedOffset = groupSeedOffset(props.group?.id);
    const entrancePieces = collectEntrancePieces(lastPieces, lastLayout, seedOffset);
    if (entrancePieces.length) {
      const baseMarkup = serializeSvgSnapshot(svg, vpW, vpH, mode, { baseOnly: true });
      const fullMarkup = serializeSvgSnapshot(svg, vpW, vpH, mode);
      const token = ++flipToken;
      void playJigsawEntrance({ token, baseMarkup, fullMarkup, pieces: entrancePieces, w: vpW, h: vpH, mode, seedOffset });
    }
  } else if (canFlip && oldMarkup && svg) {
    // Trigger unified 3D jigsaw tile-flip transition for ALL territory changes (add, status change, seal, stop, cancel, fail, delete)
    const relevantMap = new Map();
    for (const p of [...beforePieces, ...lastPieces]) {
      if (p.owners.some((id) => changedIds.has(id))) relevantMap.set(p.key, p);
    }
    const relevantPieces = [...relevantMap.values()];
    if (relevantPieces.length) {
      const firstAddedOrChanged = [...addedIds, ...capturedIds, ...statusChangedIds].find((id) => lastLayout?.coords.has(id));
      const origin = firstAddedOrChanged
        ? lastLayout.coords.get(firstAddedOrChanged)
        : vanishedShapes.find((v) => v.cx || v.cy) || null;
      const newMarkup = serializeSvgSnapshot(svg, snapW, snapH, mode);
      const token = ++flipToken;
      void playJigsawFlip({ token, oldMarkup, newMarkup, relevantPieces, origin, w: snapW, h: snapH, mode });
    }
  }

  if (!awaitingTasks) {
    hasDeferredInitialLoad = false;
    // Update snapshot with fresh geometries so future deletions can show vanishing ghost
    const freshSnap = new Map();
    for (const t of nextTasks) {
      const shape = lastLayout?.coords.get(t.id);
      freshSnap.set(t.id, {
        status: t.status,
        title: t.shortTitle,
        cx: shape?.cx || 0,
        cy: shape?.cy || 0,
        provinceId: t.provinceId,
      });
    }
    previousTaskSnapshot = freshSnap;
    saveViewState(gid);
  }

  // Announce meaningful territory lifecycle events using clear Vega status labels
  if (addedIds.size) {
    const first = nextTasks.find((t) => addedIds.has(t.id));
    setTransientNote(addedIds.size > 1 ? `新增 ${addedIds.size} 个任务` : `新增任务「${first?.shortTitle || ""}」`);
  } else if (capturedIds.size) {
    const first = nextTasks.find((t) => capturedIds.has(t.id));
    setTransientNote(capturedIds.size > 1 ? `${capturedIds.size} 个任务已完成` : `已完成「${first?.shortTitle || ""}」`);
  } else if (vanishedShapes.length) {
    setTransientNote(
      vanishedShapes.length > 1
        ? `已删除 ${vanishedShapes.length} 个任务，领地已退还`
        : `已删除「${vanishedShapes[0].title}」，领地已退还`,
    );
  } else if (statusChangedIds.size) {
    const first = nextTasks.find((t) => statusChangedIds.has(t.id));
    if (first) setTransientNote(`${taskLabel(first.status)} · 「${first.shortTitle}」`);
  }
}

function zoomBy(factor) {
  const rect = getViewportRect();
  if (!rect) return;
  if (props.active && rect.width > 0 && rect.height > 0) {
    lastObservedSize = { width: rect.width, height: rect.height };
  }
  camera.zoomBy(factor);
}

function resetFit() {
  cancelActiveFlip();
  stopInertia();
  focusedChainId.value = "";
  focusedChainName.value = "";
  if (lastLayout && syncFilterAndFocus()) {
    fitCamera(lastLayout);
  } else {
    renderWorld({ refit: true });
  }
}

function setFilter(next) {
  if (activeFilter.value === next) return;
  activeFilter.value = next;
  if (!syncFilterAndFocus()) renderWorld({ refit: false });
  saveViewState();
}

watch(
  [appearanceKey, mapMode, () => props.focusedBotId, () => props.group?.id, () => props.loading],
  ([appearance, mode, bot, group, loading], [prevAppearance, prevMode, prevBot, prevGroup]) => {
    const structuralChange =
      appearance !== prevAppearance ||
      mode !== prevMode ||
      group !== prevGroup ||
      (!loading && (hasDeferredInitialLoad || !hasPlayedEntrance || !hasFittedOnce));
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

function syncSvgAnimationPlayback() {
  const svg = svgEl.value;
  if (!svg) return;
  try {
    if (animationsPaused.value) svg.pauseAnimations?.();
    else svg.unpauseAnimations?.();
  } catch {}
}

function onVisibilityChange() {
  pageHidden.value = Boolean(document.hidden);
}

function pause() {
  if (manualPaused.value) return;
  manualPaused.value = true;
  cancelActiveFlip();
  camera.resetInteraction();
  clearSvgHover();
  syncSvgAnimationPlayback();
}

function resume() {
  if (!manualPaused.value) return;
  manualPaused.value = false;
  syncSvgAnimationPlayback();
  if (props.active && pendingRender) {
    diffAndRender(pendingRefit);
  }
}

defineExpose({ pause, resume });

watch(animationsPaused, (paused) => {
  if (paused) cancelActiveFlip();
  syncSvgAnimationPlayback();
});

watch(
  [() => props.active, () => props.fullscreen],
  ([isActive, isFullscreen], [wasActive, wasFullscreen]) => {
    if (wasActive && !isActive) {
      cancelActiveFlip();
      camera.resetInteraction();
      clearSvgHover();
      if (hasFittedOnce && lastLayout) applyTransform(false);
      else saveViewState();
      return;
    }
    if (!wasActive && isActive) {
      offscreenPaused.value = false;
      markViewportRectDirty();
      nextTick(() => {
        if (!props.active) return;
        const prevW = lastObservedSize.width;
        const prevH = lastObservedSize.height;
        const rect = measureViewportRect();
        const gid = props.group?.id || lastGroupId;
        let persistedChanged = false;
        if (gid) {
          const persisted = loadPersistedCells(gid);
          if (persisted.size > 0 && !cellsMapEqual(previousCells, persisted)) {
            previousCells = persisted;
            lastLayout = null;
            lastTopologyKey = "";
            lastPiecesKey = "";
            persistedChanged = true;
          }
        }
        const needsRender = pendingRender || persistedChanged || (!hasFittedOnce && provinces.value.length > 0);
        const needsFocus = pendingFocusSync;
        pendingRender = false;
        pendingRefit = false;
        pendingFocusSync = false;
        if (rect) lastObservedSize = { width: rect.width, height: rect.height };
        if (hasFittedOnce && rect && prevW > 0 && prevH > 0) {
          const dx = (rect.width - prevW) / 2;
          const dy = (rect.height - prevH) / 2;
          if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
            cam.x += dx;
            cam.y += dy;
          }
        }
        if (needsRender) {
          diffAndRender(!hasFittedOnce);
        } else {
          if (needsFocus) syncFocusedBot();
          if (lastLayout) applyTransform(true);
        }
      });
      return;
    }
    if (wasActive && isActive && isFullscreen !== wasFullscreen) {
      markViewportRectDirty();
      // Wait one frame for explicit fullscreen layout transition then refit cleanly
      requestAnimationFrame(() => {
        if (!props.active) return;
        const rect = measureViewportRect();
        if (rect) lastObservedSize = { width: rect.width, height: rect.height };
        if (lastLayout) fitCamera(lastLayout);
      });
    }
  },
);

watch(showCuts, (visible) => {
  const cuts = cachedSquareCuts?.isConnected ? cachedSquareCuts : svgEl.value?.querySelector("#squareCuts");
  if (cuts) {
    cachedSquareCuts = cuts;
    if (visible) drawSeams(cuts, groupSeedOffset(props.group?.id), !cachedSeamBounds);
    cuts.setAttribute("opacity", visible ? "0.62" : "0");
  }
  saveViewState();
});

watch(beaconsExpanded, () => {
  saveViewState();
});

onMounted(() => {
  const vp = viewportEl.value;
  if (vp) {
    camera.attach(vp);
  }
  const svg = svgEl.value;
  if (svg) {
    svg.addEventListener("click", onSvgClick);
    svg.addEventListener("mouseover", onSvgMouseOver);
    svg.addEventListener("mouseenter", onSvgMouseEnter);
    svg.addEventListener("mousemove", onSvgMouseMove);
    svg.addEventListener("mouseleave", onSvgMouseLeave);
  }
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
        markViewportRectDirty();
        return;
      }
      if (!props.active) {
        markViewportRectDirty();
        return;
      }
      const prevW = lastObservedSize.width;
      const prevH = lastObservedSize.height;
      measureViewportRect();
      const widthChanged = Math.abs(width - prevW) > 1;
      const majorHeightChanged = Math.abs(height - prevH) > 1 && performance.now() - camera.getLastTouchAt() > 1000;
      if (!widthChanged && !majorHeightChanged) return;
      lastObservedSize = { width, height };
      if (!lastLayout) return;
      if (!hasFittedOnce) {
        if (fitCamera(lastLayout) && !isAwaitingInitialTasks()) {
          hasFittedOnce = true;
          saveViewState();
        }
      } else if (prevW > 0 && prevH > 0) {
        cam.x += (width - prevW) / 2;
        cam.y += (height - prevH) / 2;
        applyTransform(true);
      }
    });
    resizeObserver.observe(vp);
  }
  unsubscribeMangaAvatars = initMangaAvatarAssets(() => {
    refreshCapitalPortraits();
  });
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
  if (tooltipRaf) cancelAnimationFrame(tooltipRaf);
  cancelActiveFlip();
  if (hasFittedOnce) {
    syncZoomLod();
    saveViewState();
  }
  camera.detach();
  const svg = svgEl.value;
  if (svg) {
    svg.removeEventListener("click", onSvgClick);
    svg.removeEventListener("mouseover", onSvgMouseOver);
    svg.removeEventListener("mouseenter", onSvgMouseEnter);
    svg.removeEventListener("mousemove", onSvgMouseMove);
    svg.removeEventListener("mouseleave", onSvgMouseLeave);
  }
  document.removeEventListener("visibilitychange", onVisibilityChange);
  intersectionObserver?.disconnect();
  intersectionObserver = null;
  resizeObserver?.disconnect();
  unsubscribeMangaAvatars?.();
  unsubscribeMangaAvatars = null;
});
</script>

<template>
  <div ref="stageEl" class="realm-stage" :class="{ 'is-paused': animationsPaused }" :data-map-mode="mapMode" :data-zoom-lod="zoomLod">
    <!-- Floating Top HUD & Urgent Beacon Stack (flow-stacked so beacons never collide with wrapped HUD) -->
    <div class="hud-chrome">
      <header class="hud-top">
        <div class="hud-group hud-left">
          <div class="hud-glass realm-badge">
            <span class="realm-crest">图</span>
            <div class="realm-meta">
              <div class="realm-name">{{ group?.name || "群聊疆域图" }}</div>
              <div class="realm-sub">{{ provinces.length }} 州 · {{ stats.juns }} 郡 · {{ stats.all }} 城</div>
            </div>
          </div>

          <div v-if="stats.all" class="hud-glass filter-bar" role="tablist" aria-label="任务筛选">
            <button type="button" role="tab" class="filter-btn" :class="{ active: activeFilter === 'all' }" :aria-selected="activeFilter === 'all'" @click="setFilter('all')">
              全部 <span class="cnt">{{ stats.all }}</span>
            </button>
            <button type="button" role="tab" class="filter-btn" :class="{ active: activeFilter === 'active' }" :aria-selected="activeFilter === 'active'" @click="setFilter('active')">
              <i class="dot info"></i>进行中 <span class="cnt">{{ stats.active }}</span>
            </button>
            <button type="button" role="tab" class="filter-btn" :class="{ active: activeFilter === 'attention' }" :aria-selected="activeFilter === 'attention'" @click="setFilter('attention')">
              <i class="dot warn"></i>待我处理 <span class="cnt">{{ stats.attention }}</span>
            </button>
            <button type="button" role="tab" class="filter-btn" :class="{ active: activeFilter === 'waiting' }" :aria-selected="activeFilter === 'waiting'" @click="setFilter('waiting')">
              <i class="dot muted"></i>等待中 <span class="cnt">{{ stats.waiting }}</span>
            </button>
            <button type="button" role="tab" class="filter-btn" :class="{ active: activeFilter === 'ended' }" :aria-selected="activeFilter === 'ended'" @click="setFilter('ended')">
              <i class="dot ok"></i>已结束 <span class="cnt">{{ stats.ended }}</span>
            </button>
          </div>
        </div>

        <div class="hud-group hud-actions">
          <button type="button" class="hud-btn" title="搜索任务与内容 (Ctrl+K)" aria-label="搜索任务" @click="emit('open-search')">
            <Icon name="search" :size="13" />
            <span class="btn-label">搜索</span>
            <kbd class="shortcut-kbd">Ctrl K</kbd>
          </button>
          <button
            type="button"
            class="hud-btn primary-toggle"
            :class="{ active: fullscreen }"
            :title="fullscreen ? '展开群聊窗口' : '收起群聊，全屏显示疆域图'"
            :aria-pressed="fullscreen"
            @click="toggleFullscreen"
          >
            <Icon :name="fullscreen ? 'panel' : 'maximize'" :size="13" />
            <span>{{ fullscreen ? "显示群聊" : "全屏显示" }}</span>
          </button>
          <button type="button" class="hud-btn" title="全览居中" aria-label="全览居中" @click="resetFit">
            <svg class="fit-svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
              <circle cx="12" cy="12" r="7" />
              <path d="M12 2v4M12 18v4M2 12h4M18 12h4" />
            </svg>
          </button>
          <button type="button" class="hud-btn" title="收起工作面板" aria-label="收起工作面板" @click="emit('close')">
            <Icon name="close" :size="14" />
          </button>
        </div>
      </header>

      <!-- Urgent Tasks (待我处理) -->
      <div v-if="beaconTasks.length" class="beacon-stack">
        <div v-for="item in visibleBeacons" :key="item.task.id" class="beacon-toast">
          <span class="beacon-flame-icon">🔥</span>
          <div class="beacon-body">
            <div class="beacon-kicker">{{ item.prov?.name }} · {{ taskLabel(item.task.status) }}</div>
            <div class="beacon-title">{{ item.task.fullTitle }}</div>
            <div class="beacon-desc">{{ item.task.intel }}</div>
          </div>
          <div class="beacon-actions">
            <button type="button" class="mini-btn" @click="flyToTask(item.task.id)">定位</button>
            <button type="button" class="mini-btn primary" @click="openTask(item.task)">查看</button>
          </div>
        </div>
        <button v-if="beaconTasks.length > 3" type="button" class="hud-btn beacon-more" @click="beaconsExpanded = !beaconsExpanded">
          {{ beaconsExpanded ? "收起多余提醒" : `还有 ${beaconTasks.length - 3} 个待处理任务` }}
        </button>
      </div>
    </div>

    <!-- Focused Chain Banner -->
    <div v-if="focusedChainId" class="route-banner">
      <span>进军路线聚焦：{{ focusedChainMeta?.title || focusedChainName }}</span>
      <button
        v-if="focusedChainMeta?.controllableTask && renameChain"
        type="button"
        class="route-rename-btn"
        @click="openRenameChainModal(focusedChainId)"
      >
        调整需求名
      </button>
      <button type="button" @click="exitChainFocus">显示全境</button>
    </div>

    <!-- Rename Chain Unified Requirement Name Dialog -->
    <form v-if="renameModal" class="rename-chain-card hud-glass" @submit.prevent="submitRenameChain" @keydown.esc.prevent.stop="closeRenameChainModal">
      <div class="rename-head">
        <strong>调整任务链统一需求名</strong>
        <button type="button" class="rename-close" aria-label="关闭" @click="closeRenameChainModal">×</button>
      </div>
      <p class="rename-hint">保存后将整体同步到该任务链的全部 {{ renameModal.count }} 个任务，缩小全览时优先展示此名称。</p>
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
        <button type="submit" class="mini-btn primary" :disabled="renameModal.saving">{{ renameModal.saving ? "保存中…" : "保存" }}</button>
      </div>
      <p v-if="renameModal.error" class="rename-error" role="alert">{{ renameModal.error }}</p>
    </form>

    <!-- Main Interactive SVG Viewport -->
    <div ref="viewportEl" class="map-viewport">
      <div ref="panLayerEl" class="pan-layer">
        <svg ref="svgEl" class="world-svg" xmlns="http://www.w3.org/2000/svg"></svg>
      </div>
      <div v-if="loading && !provinces.length" class="map-empty">
        <span class="spinner" aria-hidden="true"></span>
        <span>正在测绘疆域版图…</span>
      </div>
      <div v-else-if="!provinces.length" class="map-empty">
        <strong>群里还没有热心市民</strong>
        <p>请在右上角「群成员与公告」中邀请热心市民加入，每位成员将在此建立州治并开疆拓土。</p>
      </div>
    </div>

    <!-- Hover Intel Tooltip -->
    <div
      ref="tooltipEl"
      class="intel-tooltip"
      :class="{ show: tooltip.show }"
    >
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

    <!-- Right-Bottom Zoom & Legend -->
    <div class="map-controls">
      <div class="zoom-box">
        <button type="button" title="放大" @click="zoomBy(1.16)">+</button>
        <button type="button" title="缩小" @click="zoomBy(0.86)">−</button>
        <button type="button" title="重置视角" @click="resetFit">1:1</button>
        <button
          type="button"
          class="lod-toggle-btn"
          :class="{ active: zoomLod === 'overview' }"
          :title="zoomLod === 'overview' ? '当前：需求全览（点击放大查看具体任务）' : '当前：任务明细（点击缩小查看需求全览）'"
          @click="toggleZoomLod"
        >
          {{ zoomLod === "overview" ? "全览" : "明细" }}
        </button>
      </div>
      <div class="legend-card">
        <span v-if="statusNote" class="legend-item status-note" role="status">{{ statusNote }}</span>
        <span v-else-if="!stats.all && provinces.length" class="legend-item">点击治所发号施令 · 新任务即开疆拓土</span>
        <label class="legend-item cuts-toggle" title="显示或隐藏方块拼缝">
          <input v-model="showCuts" type="checkbox" />拼缝
        </label>
        <span class="legend-item">🏛 治所</span>
        <span class="legend-item">━━ 州界</span>
        <span class="legend-item"><i class="dot info"></i>进攻中</span>
        <span class="legend-item"><i class="dot warn"></i>待处理</span>
        <span class="legend-item"><i class="dot relay"></i>跨州委派</span>
        <button v-if="totalEndedHidden" type="button" class="legend-link" @click="emit('open-search')">
          另有 {{ totalEndedHidden }} 城已归档
        </button>
      </div>
    </div>

    <!-- Accessible keyboard / DOM triggers for screen readers & automated tests -->
    <div class="sr-map-index" aria-label="疆域城池索引">
      <button v-for="p in provinces" :key="'cap-' + p.id" type="button" :data-bot-id="p.id" @click="selectBot(p.id)">
        {{ p.name }} 治所
      </button>
      <button v-for="t in flatTasks" :key="t.id" type="button" :data-task-id="t.id" @click="openTask(t)">
        {{ t.fullTitle }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.realm-stage {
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
  color: var(--rm-text);
  background:
    radial-gradient(ellipse 74% 64% at 50% 42%, rgba(255, 255, 255, 0.78) 0%, rgba(255, 255, 255, 0) 68%),
    radial-gradient(ellipse 88% 76% at 16% 12%, rgba(40, 96, 225, 0.05) 0%, transparent 56%),
    radial-gradient(ellipse 84% 72% at 86% 88%, rgba(99, 102, 241, 0.048) 0%, transparent 58%),
    radial-gradient(ellipse at 50% 50%, transparent 56%, rgba(100, 116, 139, 0.13) 100%),
    var(--rm-bg-void);
}

.realm-stage[data-map-mode="light"] {
  --rm-bg-void: #eef2f7;
  --rm-bg-fog: rgba(100, 116, 139, 0.055);
  --rm-fog-stroke: rgba(100, 116, 139, 0.14);
  --rm-hud-bg: rgba(255, 255, 255, 0.88);
  --rm-hud-solid: #ffffff;
  --rm-hud-border: rgba(148, 163, 184, 0.34);
  --rm-hud-hover: rgba(40, 96, 225, 0.07);
  --rm-plate-hover: #f5f8ff;
  --rm-text: #15181e;
  --rm-text-2: #4a5060;
  --rm-muted: #7a8090;
  --rm-shadow: 0 6px 20px rgba(15, 23, 42, 0.08), 0 1px 3px rgba(15, 23, 42, 0.05);
  --rm-accent: #2860e1;
  --rm-warn: #c2510c;
  --rm-warn-soft: #fff4e5;
  --rm-warn-border: #eab367;
  --rm-ok: #15803d;
  --rm-ok-soft: #e6f6ec;
  --rm-road-base: #64748b;
  --rm-road-glow: #2860e1;
  --rm-road-retry: #d97706;
  --rm-road-relay: #be185d;
  --rm-ink-border: #1e293b;
}

.realm-stage[data-map-mode="dark"] {
  --rm-bg-void: #0b111c;
  --rm-bg-fog: rgba(148, 163, 184, 0.028);
  --rm-fog-stroke: rgba(148, 163, 184, 0.09);
  --rm-hud-bg: rgba(15, 22, 36, 0.88);
  --rm-hud-solid: #131c2e;
  --rm-hud-border: rgba(148, 163, 184, 0.22);
  --rm-hud-hover: rgba(255, 255, 255, 0.08);
  --rm-plate-hover: #17233a;
  --rm-text: #f1f5f9;
  --rm-text-2: #cbd5e1;
  --rm-muted: #8b9bb4;
  --rm-shadow: 0 10px 28px rgba(0, 0, 0, 0.48);
  --rm-accent: #4c8dff;
  --rm-warn: #f59e0b;
  --rm-warn-soft: rgba(245, 158, 11, 0.18);
  --rm-warn-border: rgba(245, 158, 11, 0.58);
  --rm-ok: #22c55e;
  --rm-ok-soft: rgba(34, 197, 94, 0.18);
  --rm-road-base: #94a3b8;
  --rm-road-glow: #60a5fa;
  --rm-road-retry: #fbbf24;
  --rm-road-relay: #f472b6;
  --rm-ink-border: #05080f;
  background:
    radial-gradient(ellipse at 50% 48%, rgba(255, 255, 255, 0.05), transparent 62%),
    radial-gradient(ellipse at 50% 50%, transparent 55%, rgba(0, 0, 0, 0.18) 100%),
    var(--rm-bg-void);
}

.map-viewport {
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
.map-viewport.dragging { cursor: grabbing; }
.pan-layer {
  position: absolute;
  inset: -260px;
  transform-origin: 0 0;
  will-change: transform;
  contain: layout style;
}
.world-svg { width: 100%; height: 100%; display: block; touch-action: none; }

.map-empty {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 24px;
  text-align: center;
  color: var(--rm-text-2);
  pointer-events: none;
}
.map-empty p { max-width: 340px; margin: 0; color: var(--rm-muted); font-size: 12.5px; line-height: 1.6; }

/* Floating Top HUD & Flow-Stacked Beacons */
.hud-chrome {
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
.hud-top {
  width: 100%;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  pointer-events: none;
}
.hud-group {
  display: flex;
  align-items: center;
  gap: 6px;
  pointer-events: auto;
  flex-wrap: wrap;
}
.hud-left { min-width: 0; flex: 1 1 auto; }
.hud-actions { justify-content: flex-end; flex: none; flex-wrap: nowrap; }
.hud-glass {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 5px 9px;
  border-radius: 11px;
  border: 1px solid var(--rm-hud-border);
  background: var(--rm-hud-bg);
  backdrop-filter: blur(12px);
  box-shadow: var(--rm-shadow);
}
.realm-badge { padding: 5px 10px; }
.realm-crest {
  width: 26px;
  height: 26px;
  border-radius: 7px;
  display: grid;
  place-items: center;
  flex: none;
  background: linear-gradient(135deg, #2860e1, #4f46e5);
  color: #fff;
  font-weight: 800;
  font-size: 12px;
}
.realm-meta { min-width: 0; }
.realm-name { font-size: 12.5px; font-weight: 700; line-height: 1.2; max-width: 170px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.realm-sub { font-size: 10.5px; color: var(--rm-muted); white-space: nowrap; }

.filter-bar { gap: 2px; padding: 3px; }
.filter-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 26px;
  min-height: 26px;
  padding: 0 8px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--rm-text-2);
  font-size: 11.5px;
  font-weight: 600;
  white-space: nowrap;
}
.filter-btn:hover { background: var(--rm-hud-hover); }
.filter-btn.active { background: var(--rm-accent); color: #fff; }
.filter-btn .cnt { font-size: 10.5px; opacity: 0.8; font-variant-numeric: tabular-nums; }

.dot { width: 6.5px; height: 6.5px; border-radius: 50%; flex: none; display: inline-block; }
.dot.warn { background: var(--rm-warn); box-shadow: 0 0 6px var(--rm-warn); }
.dot.info { background: var(--rm-accent); }
.dot.ok { background: var(--rm-ok); }
.dot.muted { background: var(--rm-muted); }
.dot.relay { background: var(--rm-road-relay); }

.hud-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 30px;
  min-height: 30px;
  padding: 0 9px;
  border: 1px solid var(--rm-hud-border);
  border-radius: 9px;
  background: var(--rm-hud-bg);
  backdrop-filter: blur(10px);
  color: var(--rm-text-2);
  font-size: 11.5px;
  font-weight: 600;
  box-shadow: var(--rm-shadow);
  white-space: nowrap;
}
.hud-btn:hover { color: var(--rm-text); border-color: var(--rm-accent); }
.hud-btn.primary-toggle.active {
  background: var(--rm-accent);
  border-color: var(--rm-accent);
  color: #fff;
}
.shortcut-kbd {
  padding: 1px 4px;
  border: 1px solid var(--rm-hud-border);
  border-radius: 4px;
  background: var(--rm-hud-solid);
  color: var(--rm-muted);
  font-size: 9.5px;
  line-height: 1.2;
}

/* Urgent Beacon Stack */
.beacon-stack {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-width: 300px;
  pointer-events: auto;
}
.beacon-toast {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 10px;
  border-radius: 11px;
  border: 1px solid var(--rm-warn-border);
  border-left: 4px solid var(--rm-warn);
  background: var(--rm-hud-bg);
  backdrop-filter: blur(12px);
  box-shadow: var(--rm-shadow);
}
.beacon-flame-icon {
  width: 24px;
  height: 24px;
  border-radius: 7px;
  display: grid;
  place-items: center;
  background: var(--rm-warn-soft);
  color: var(--rm-warn);
  flex: none;
  font-size: 12px;
}
.beacon-body { min-width: 0; flex: 1; }
.beacon-kicker { font-size: 10px; font-weight: 700; color: var(--rm-warn); }
.beacon-title { font-size: 11.5px; font-weight: 700; color: var(--rm-text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.beacon-desc { font-size: 10.5px; color: var(--rm-text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.beacon-actions { display: flex; gap: 4px; flex: none; }
.mini-btn {
  height: 24px;
  min-height: 24px;
  padding: 0 7px;
  border-radius: 6px;
  border: 1px solid var(--rm-hud-border);
  background: var(--rm-hud-solid);
  color: var(--rm-text);
  font-size: 10.5px;
  font-weight: 600;
}
.mini-btn.primary { background: var(--rm-warn); border-color: var(--rm-warn); color: #fff; }
.beacon-more { align-self: flex-start; height: 26px; min-height: 26px; font-size: 11px; }

/* Campaign Route Banner */
.route-banner {
  position: absolute;
  top: 56px;
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 12px;
  border-radius: 999px;
  border: 1px solid var(--rm-accent);
  background: var(--rm-hud-bg);
  backdrop-filter: blur(12px);
  box-shadow: var(--rm-shadow);
  z-index: 21;
  font-size: 11.5px;
  font-weight: 600;
}
.route-banner button {
  height: 22px;
  min-height: 22px;
  padding: 0 8px;
  border-radius: 999px;
  border: 0;
  background: var(--rm-accent);
  color: #fff;
  font-size: 10.5px;
  font-weight: 600;
}

.route-banner button.route-rename-btn {
  background: var(--rm-hud-solid);
  color: var(--rm-text);
  border: 1px solid var(--rm-hud-border);
}
.route-banner button.route-rename-btn:hover {
  border-color: var(--rm-accent);
  color: var(--rm-accent);
}

/* Chain Unified Name Editor */
.rename-chain-card {
  position: absolute;
  top: 60px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 35;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 6px;
  width: min(390px, calc(100% - 28px));
  padding: 11px 13px;
  pointer-events: auto;
}
.rename-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12.5px;
  color: var(--rm-text);
}
.rename-close {
  width: 22px;
  height: 22px;
  min-height: 22px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--rm-muted);
  font-size: 16px;
  line-height: 1;
}
.rename-close:hover { background: var(--rm-hud-hover); color: var(--rm-text); }
.rename-hint { margin: 0; font-size: 11px; color: var(--rm-muted); line-height: 1.45; }
.rename-row { display: flex; align-items: center; gap: 6px; }
.rename-row input {
  flex: 1;
  min-width: 0;
  height: 30px;
  padding: 0 9px;
  border: 1px solid var(--rm-hud-border);
  border-radius: 7px;
  background: var(--rm-hud-solid);
  color: var(--rm-text);
  font-size: 12px;
}
.rename-row input:focus { outline: none; border-color: var(--rm-accent); }
.rename-error { margin: 0; font-size: 11px; color: #dc2626; }

/* Right-Bottom Controls */
.map-controls {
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
.zoom-box {
  pointer-events: auto;
  display: flex;
  flex-direction: column;
  border-radius: 9px;
  overflow: hidden;
  border: 1px solid var(--rm-hud-border);
  background: var(--rm-hud-bg);
  backdrop-filter: blur(10px);
  box-shadow: var(--rm-shadow);
}
.zoom-box button {
  width: 32px;
  height: 30px;
  min-height: 30px;
  padding: 0;
  border: 0;
  border-radius: 0;
  border-bottom: 1px solid var(--rm-hud-border);
  background: transparent;
  font-size: 14px;
  font-weight: 700;
  color: var(--rm-text-2);
}
.zoom-box button:last-child { border-bottom: 0; font-size: 10.5px; }
.zoom-box button:hover { background: var(--rm-hud-hover); color: var(--rm-text); }
.zoom-box button.lod-toggle-btn { font-size: 10px; font-weight: 700; color: var(--rm-accent); }
.zoom-box button.lod-toggle-btn.active { background: var(--rm-hud-hover); }

.legend-card {
  pointer-events: auto;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 9px;
  padding: 5px 10px;
  border-radius: 9px;
  border: 1px solid var(--rm-hud-border);
  background: var(--rm-hud-bg);
  backdrop-filter: blur(10px);
  font-size: 10.5px;
  color: var(--rm-text-2);
  max-width: calc(100vw - 28px);
}
.legend-item { display: inline-flex; align-items: center; gap: 4px; white-space: nowrap; }
.legend-item.status-note { color: var(--rm-accent); font-weight: 700; }
.cuts-toggle { cursor: pointer; }
.cuts-toggle input { width: auto; height: auto; margin: 0; }
.legend-link {
  height: auto;
  min-height: 0;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--rm-accent);
  font-size: 10.5px;
  font-weight: 600;
  text-decoration: underline;
}

/* Hover Tooltip */
.intel-tooltip {
  position: absolute;
  top: 0;
  left: 0;
  pointer-events: none;
  width: 276px;
  padding: 10px 12px;
  border-radius: 11px;
  border: 1px solid var(--rm-hud-border);
  background: var(--rm-hud-solid);
  box-shadow: var(--rm-shadow);
  z-index: 30;
  opacity: 0;
  will-change: transform, opacity;
  transition: opacity 0.12s;
}
.intel-tooltip.show { opacity: 1; }
.tt-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; margin-bottom: 4px; }
.tt-prov { font-size: 10.5px; font-weight: 700; color: var(--rm-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tt-state { padding: 1px 7px; border-radius: 999px; font-size: 10px; font-weight: 700; flex: none; }
.tt-state.beacon { background: var(--rm-warn-soft); color: var(--rm-warn); }
.tt-state.marching { background: rgba(59, 130, 246, 0.18); color: var(--rm-accent); }
.tt-state.captured { background: var(--rm-ok-soft); color: var(--rm-ok); }
.tt-state.camped, .tt-state.stopped, .tt-state.cancelled { background: var(--rm-hud-hover); color: var(--rm-muted); }
.tt-state.sealed { background: rgba(100, 116, 139, 0.16); color: #475569; }
.realm-stage[data-map-mode="dark"] .tt-state.sealed { background: rgba(148, 163, 184, 0.16); color: #94a3b8; }
.tt-state.failed { background: rgba(220, 38, 38, 0.16); color: #dc2626; }
.tt-title { font-size: 12.5px; font-weight: 700; margin-bottom: 4px; line-height: 1.35; color: var(--rm-text); }
.tt-intel { font-size: 11px; color: var(--rm-text-2); line-height: 1.48; margin-bottom: 6px; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.tt-foot { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: 10.5px; color: var(--rm-muted); }
.tt-hint { color: var(--rm-accent); font-weight: 600; flex: none; }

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

/* SVG Cartographic Layers */
.realm-stage :deep(.region-fog) { fill: var(--rm-bg-fog); stroke: none; }
.realm-stage :deep(.region-tile) { transition: opacity 0.2s; cursor: pointer; }
.realm-stage :deep(.region-tile:hover),
.realm-stage :deep(.region-tile.is-hovered),
.realm-stage :deep(.region-tile.is-chain-hovered) { fill: var(--tile-hover); stroke: var(--tile-hover-stroke); }
.realm-stage :deep(.region-tile.dimmed) { opacity: 0.2; }
.realm-stage :deep(.capital-bevel.dimmed) { opacity: 0.18; }
.realm-stage :deep(.city-hit.dimmed .beacon-brief-pill) { display: none; }
.realm-stage :deep(.region-tile.tile-cancelled) { opacity: 0.72; }

.realm-stage :deep(.jun-inner-ribbon) { fill: none; stroke-width: 11; stroke-linejoin: round; stroke-linecap: round; opacity: 0.24; pointer-events: none; }
.realm-stage :deep(.zhou-inner-ribbon) { fill: none; stroke-width: 22; stroke-linejoin: round; stroke-linecap: round; opacity: 0.26; pointer-events: none; }

.realm-stage :deep(.xian-seam) { fill: none; stroke-width: 1.05; stroke-dasharray: 2.5 4.5; stroke-linejoin: round; pointer-events: none; }
.realm-stage :deep(.jun-border) { fill: none; stroke-width: 1.8; stroke-linejoin: round; stroke-linecap: round; pointer-events: none; }
.realm-stage :deep(.zhou-shadow) { fill: none; stroke: rgba(0, 0, 0, 0.22); stroke-width: 6.5; stroke-linejoin: round; stroke-linecap: round; pointer-events: none; }
.realm-stage :deep(.zhou-ink) { fill: none; stroke: var(--rm-ink-border); stroke-width: 4.4; stroke-linejoin: round; stroke-linecap: round; pointer-events: none; }
.realm-stage :deep(.zhou-core) { fill: none; stroke-linejoin: round; stroke-linecap: round; pointer-events: none; }
.realm-stage :deep(.zhou-interstate-dots) { fill: none; stroke: #fef9c3; stroke-width: 1.4; stroke-dasharray: 4 5; stroke-linejoin: round; stroke-linecap: round; pointer-events: none; opacity: 0.94; }

.realm-stage :deep(.march-road-under) { fill: none; stroke: rgba(0, 0, 0, 0.28); stroke-width: 5.2; stroke-linecap: round; pointer-events: none; }
.realm-stage[data-map-mode="light"] :deep(.march-road-under) { stroke: rgba(255, 255, 255, 0.78); }
.realm-stage :deep(.march-road) { fill: none; stroke: var(--rm-road-base); stroke-width: 2.4; stroke-linecap: round; pointer-events: none; }
.realm-stage :deep(.march-road.active) { stroke: var(--rm-road-glow); stroke-width: 3; stroke-dasharray: 7 5; }
.realm-stage :deep(.march-road.retry) { stroke: var(--rm-road-retry); stroke-dasharray: 4 4; }
.realm-stage :deep(.march-road.relay) { stroke: var(--rm-road-relay); stroke-width: 2.6; stroke-dasharray: 6 4; }
.realm-stage :deep(.march-road.dimmed) { opacity: 0.14; }

.realm-stage :deep(.beacon-ring) { fill: none; stroke: var(--rm-warn); stroke-width: 2.4; opacity: 0.85; }
.realm-stage :deep(.marching-ring) { fill: none; stroke: var(--rm-accent); stroke-width: 2.3; opacity: 0.82; }
.realm-stage :deep(.marching-ring-inner) { fill: none; stroke: var(--rm-accent); stroke-width: 1.5; stroke-dasharray: 4 3; opacity: 0.72; }
.realm-stage :deep(.expand-ring) { fill: none; stroke-width: 2.6; opacity: 0.9; }
.realm-stage :deep(.capital-focus-ring) { fill: none; stroke-width: 2.8; stroke-dasharray: 6 4; opacity: 0.92; }
.realm-stage :deep(.capital-pulse-ring) { fill: none; stroke-width: 2.2; opacity: 0.85; }

.realm-stage :deep(.city-hit),
.realm-stage :deep(.capital-hit),
.realm-stage :deep(.jun-label-hit) { cursor: pointer; }
.realm-stage[data-zoom-lod="overview"] :deep(.region-tile.is-chain),
.realm-stage[data-zoom-lod="overview"] :deep(.jun-label-hit.is-chain) { cursor: zoom-in; }
.realm-stage :deep(.road-pill) { transition: opacity 0.16s ease; }
.realm-stage :deep(.road-pill[data-hit-kind="road-pill"]:hover) { opacity: 1 !important; }
@media (prefers-reduced-motion: no-preference) {
  .realm-stage :deep(.city-hit),
  .realm-stage :deep(.capital-hit),
  .realm-stage :deep(.capital-plate-wrap),
  .realm-stage :deep(.jun-label-hit),
  .realm-stage :deep(.road-detail),
  .realm-stage :deep(.xian-seam) { transition: opacity 0.18s ease; }
}
.realm-stage :deep(.city-hit.dimmed),
.realm-stage :deep(.capital-hit.dimmed),
.realm-stage :deep(.jun-label-hit.dimmed) { opacity: 0.2; }
.realm-stage :deep(.jun-rename-btn) { opacity: 0; transition: opacity 0.16s ease; cursor: pointer; }
.realm-stage :deep(.jun-label-hit:hover .jun-rename-btn),
.realm-stage :deep(.jun-label-hit.is-hovered .jun-rename-btn) { opacity: 1; }
.realm-stage :deep(.jun-label-hit:hover .jun-title-text),
.realm-stage :deep(.jun-label-hit.is-hovered .jun-title-text) { filter: brightness(1.06); }
.realm-stage[data-zoom-lod="overview"] :deep(.city-hit) { opacity: 0 !important; pointer-events: none; }
.realm-stage[data-zoom-lod="overview"] :deep(.road-detail) { opacity: 0 !important; pointer-events: none; }
.realm-stage[data-zoom-lod="overview"] :deep(.capital-plate-wrap) { opacity: 0 !important; pointer-events: none; }
.realm-stage[data-zoom-lod="overview"] :deep(.xian-seam) { opacity: 0.14; }
.realm-stage[data-zoom-lod="overview"] :deep(.terrain-inset) { opacity: 0.32; transition: opacity 0.18s ease; }
.realm-stage[data-zoom-lod="detail"] :deep(.jun-label-hit) { opacity: 0 !important; pointer-events: none; }
.realm-stage :deep(.city-hit.city-cancelled) { opacity: 0.78; }
.realm-stage :deep(.city-hit:hover .city-castle),
.realm-stage :deep(.city-hit.is-hovered .city-castle) { fill: var(--castle-hover); }
.realm-stage :deep(.city-hit:hover .city-plate),
.realm-stage :deep(.city-hit.is-hovered .city-plate) { stroke: var(--rm-accent); fill: var(--rm-plate-hover); }
.realm-stage :deep(.capital-hit:hover .capital-plate:not(.focused-plate)),
.realm-stage :deep(.capital-hit.is-hovered .capital-plate:not(.focused-plate)) { fill: var(--rm-plate-hover); }
.realm-stage :deep(.piece-lid.turning) { filter: drop-shadow(2px 4px 2px rgba(15, 23, 42, 0.22)); }

@media (prefers-reduced-motion: no-preference) {
  .realm-stage :deep(.beacon-ring),
  .realm-stage :deep(.marching-ring),
  .realm-stage :deep(.capital-pulse-ring) {
    transform-box: fill-box;
    transform-origin: center;
    animation: rm-ring-pulse 2s ease-out infinite;
  }
  .realm-stage :deep(.marching-frontier-outline) {
    animation: rm-march-dash 1.4s steps(20, end) infinite;
  }
  .realm-stage :deep(.expand-ring) {
    transform-box: fill-box;
    transform-origin: center;
    animation: rm-ring-pulse 1.2s ease-out 2 forwards;
  }
  .realm-stage :deep(.march-road.active) {
    animation: rm-march-dash 1.2s steps(24, end) infinite;
  }
  .realm-stage :deep(.march-road.relay) {
    --dash-cycle: 20;
    animation: rm-march-dash 1.6s steps(32, end) infinite;
  }
  .realm-stage :deep(.vanishing-tile) {
    transform-box: fill-box;
    transform-origin: center;
    animation: rm-vanish 1.15s ease-out forwards;
  }
  .realm-stage :deep(.tile-expanding) {
    animation: rm-expand-flash 1.2s ease-out;
  }
  .realm-stage :deep(.tile-status-shift) {
    animation: rm-status-pulse 0.9s ease-out;
  }
  .realm-stage[data-zoom-lod="overview"] :deep(.city-hit .beacon-ring),
  .realm-stage[data-zoom-lod="overview"] :deep(.city-hit .marching-ring),
  .realm-stage[data-zoom-lod="overview"] :deep(.road-detail.march-road),
  .realm-stage.is-interacting :deep(.beacon-ring),
  .realm-stage.is-interacting :deep(.marching-ring),
  .realm-stage.is-interacting :deep(.capital-pulse-ring),
  .realm-stage.is-interacting :deep(.marching-frontier-outline),
  .realm-stage.is-interacting :deep(.march-road),
  .realm-stage.is-paused :deep(.beacon-ring),
  .realm-stage.is-paused :deep(.marching-ring),
  .realm-stage.is-paused :deep(.capital-pulse-ring),
  .realm-stage.is-paused :deep(.marching-frontier-outline),
  .realm-stage.is-paused :deep(.march-road),
  .realm-stage.is-paused :deep(.expand-ring),
  .realm-stage.is-paused :deep(.vanishing-tile),
  .realm-stage.is-paused :deep(.tile-expanding),
  .realm-stage.is-paused :deep(.tile-status-shift) {
    animation-play-state: paused;
  }
}

.realm-stage.is-interacting .hud-glass,
.realm-stage.is-interacting .hud-btn,
.realm-stage.is-interacting .beacon-toast,
.realm-stage.is-interacting .route-banner,
.realm-stage.is-interacting .zoom-box,
.realm-stage.is-interacting .legend-card {
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
}
.realm-stage.is-interacting .hud-glass,
.realm-stage.is-interacting .hud-btn:not(.active),
.realm-stage.is-interacting .beacon-toast,
.realm-stage.is-interacting .route-banner,
.realm-stage.is-interacting .zoom-box,
.realm-stage.is-interacting .legend-card {
  background: var(--rm-hud-solid);
}

@keyframes rm-march-dash {
  from { stroke-dashoffset: var(--dash-cycle, 24); }
  to { stroke-dashoffset: 0; }
}
@keyframes rm-ring-pulse {
  0% { transform: scale(0.88); opacity: 0.9; }
  100% { transform: scale(1.48); opacity: 0; }
}
@keyframes rm-vanish {
  0% { opacity: 0.88; transform: scale(1); }
  100% { opacity: 0; transform: scale(0.84); }
}
@keyframes rm-expand-flash {
  0% { filter: brightness(1.38); }
  100% { filter: brightness(1); }
}
@keyframes rm-status-pulse {
  0% { filter: brightness(1.28); }
  100% { filter: brightness(1); }
}

@container (max-width: 1060px) {
  .shortcut-kbd, .btn-label { display: none; }
}
@media (max-width: 960px) {
  .shortcut-kbd, .btn-label { display: none; }
}
@media (max-width: 767px), (pointer: coarse) {
  /* Disable expensive multi-pass backdrop blur over the live map on mobile GPUs */
  .hud-glass,
  .hud-btn,
  .beacon-toast,
  .route-banner,
  .zoom-box,
  .legend-card {
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
    background: var(--rm-hud-solid);
  }
}
@media (max-width: 767px) {
  .hud-chrome { top: 8px; left: 8px; right: 8px; gap: 6px; }
  .realm-badge { padding: 4px 8px; }
  .realm-name { max-width: 112px; font-size: 12px; }
  .filter-bar { max-width: calc(100vw - 16px); overflow-x: auto; scrollbar-width: none; }
  .beacon-stack { max-width: 100%; }
  .zoom-box button { width: 38px; height: 36px; min-height: 36px; font-size: 16px; }
  .legend-card { display: none; }
}
</style>
